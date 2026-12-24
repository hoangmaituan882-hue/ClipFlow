//! 共享原生分层表面与 Direct2D / DirectWrite 渲染引擎。
//!
//! 为原生 HUD（Toast、划词浮钮、拖拽幽灵等）提供统一基础设施：
//! - [`LayeredSurface`]：隐藏 `WS_POPUP` 分层 HWND、32bpp 自上而下 BGRA DIB、`UpdateLayeredWindow` 与 UI 线程 `WM_TIMER`；
//! - [`with_d2d`]：UI 线程复用 `ID2D1Factory` / `ID2D1DCRenderTarget` / `IDWriteFactory`，96 DPI 1:1 物理像素，自动恢复 `D2DERR_RECREATE_TARGET`；
//! - 颜色/系统强调色、预乘 BGRA 转换、3-pass 盒式高斯模糊、D2D 柔和阴影与字体工具。

use std::{cell::RefCell, collections::HashMap, sync::OnceLock};

use windows::core::{w, Error as WinError, PCWSTR};
use windows::Win32::Foundation::{COLORREF, D2DERR_RECREATE_TARGET, E_INVALIDARG, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F, D2D1_PIXEL_FORMAT, D2D_RECT_F, D2D_SIZE_U};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateFactory, ID2D1Bitmap, ID2D1DCRenderTarget, ID2D1Factory, ID2D1SolidColorBrush,
    D2D1_BITMAP_PROPERTIES, D2D1_ELLIPSE, D2D1_FACTORY_TYPE_SINGLE_THREADED, D2D1_FEATURE_LEVEL_DEFAULT,
    D2D1_RENDER_TARGET_PROPERTIES, D2D1_RENDER_TARGET_TYPE_DEFAULT, D2D1_RENDER_TARGET_USAGE_NONE,
    D2D1_ROUNDED_RECT, D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE,
};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, IDWriteFactory, IDWriteFontCollection, IDWriteTextFormat,
    DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL,
    DWRITE_FONT_WEIGHT, DWRITE_FONT_WEIGHT_BOLD, DWRITE_FONT_WEIGHT_NORMAL,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject, AC_SRC_ALPHA,
    AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetWindowLongPtrW, KillTimer, RegisterClassExW,
    SetTimer, SetWindowDisplayAffinity, SetWindowLongPtrW, SetWindowPos, ShowWindow, UpdateLayeredWindow,
    GWL_EXSTYLE, HWND_TOPMOST, SWP_ASYNCWINDOWPOS, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE, ULW_ALPHA,
    WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WM_NCDESTROY, WM_TIMER, WNDCLASSEXW, WNDPROC,
    WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};
use windows_numerics::{Matrix3x2, Vector2};

use super::util::{handle_of, hwnd as to_hwnd, pcwstr, wide};
use crate::error::{AppError, AppResult};

const CLASS_NAME: PCWSTR = w!("DatoNativeHudSurface");
const DEFAULT_ACCENT_RGB: (u8, u8, u8) = (0, 122, 255);

#[derive(Clone, Copy, Default)]
struct WindowHooks {
    wndproc: WNDPROC,
    on_timer: Option<fn(HWND, usize)>,
}

struct D2dContext {
    factory: ID2D1Factory,
    rt: ID2D1DCRenderTarget,
    dw: IDWriteFactory,
}

thread_local! {
    static HOOKS: RefCell<HashMap<isize, WindowHooks>> = RefCell::new(HashMap::new());
    static D2D_CTX: RefCell<Option<D2dContext>> = const { RefCell::new(None) };
}

// ───────────────────────── 分层窗口表面 ─────────────────────────

/// 原生透明分层窗口表面（`WS_POPUP` + 自上而下 32bpp 预乘 BGRA DIB）。
/// 默认隐藏、置顶、不激活、不进任务栏且排除抓屏（`WDA_EXCLUDEFROMCAPTURE`）。须在 UI 线程使用。
pub struct LayeredSurface {
    hwnd: HWND,
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *mut u8,
    width: u32,
    height: u32,
    visible: bool,
}

impl LayeredSurface {
    /// 创建鼠标穿透（`WS_EX_TRANSPARENT`）分层表面；可选 `on_timer` 接收 UI 线程 `WM_TIMER`。
    #[allow(dead_code)]
    pub fn new(title: &str, on_timer: Option<fn(HWND, usize)>) -> AppResult<Self> {
        Self::new_with_proc(title, false, None, on_timer)
    }

    /// 创建可定制点击穿透与自定义 `WNDPROC` 的分层表面。
    pub fn new_with_proc(title: &str, clickable: bool, wndproc: WNDPROC, on_timer: Option<fn(HWND, usize)>) -> AppResult<Self> {
        register_class()?;
        let mut ex = WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
        if !clickable {
            ex |= WS_EX_TRANSPARENT;
        }
        let title_w = wide(title);
        // SAFETY: 窗口类已注册，title_w 以 NUL 结尾且在调用期间有效。
        let hwnd = unsafe { CreateWindowExW(ex, CLASS_NAME, pcwstr(&title_w), WS_POPUP, 0, 0, 0, 0, None, None, None, None) }?;
        // SAFETY: hwnd 刚创建；Win10 2004 以下不支持时静默降级。
        let _ = unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) };
        if wndproc.is_some() || on_timer.is_some() {
            HOOKS.with_borrow_mut(|m| { m.insert(hwnd.0 as isize, WindowHooks { wndproc, on_timer }); });
        }
        Ok(Self {
            hwnd, dc: HDC::default(), bitmap: HBITMAP::default(), previous: HGDIOBJ::default(),
            bits: std::ptr::null_mut(), width: 0, height: 0, visible: false,
        })
    }

    /// 按需重建自上而下 32bpp BGRA DIB 缓冲；尺寸未变且已分配时零开销复用。
    pub fn resize_dib(&mut self, w: u32, h: u32) -> AppResult<()> {
        if w == 0 || h == 0 || w > i32::MAX as u32 || h > i32::MAX as u32 {
            return Err(AppError::msg("分层表面 DIB 尺寸非法"));
        }
        let _ = (w as usize).checked_mul(h as usize).and_then(|px| px.checked_mul(4))
            .ok_or_else(|| AppError::msg("分层表面 DIB 尺寸溢出"))?;
        if self.width == w && self.height == h && !self.bits.is_null() && !self.dc.is_invalid() {
            return Ok(());
        }
        self.release_dib();
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32), // 负高度 = 自上而下
                biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        // SAFETY: info 描述合法 32bpp DIB；bits 与 HBITMAP 同生命周期并在 release_dib 释放。
        unsafe {
            let bitmap = CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0)?;
            if bits.is_null() {
                let _ = DeleteObject(bitmap.into());
                return Err(AppError::msg("创建分层表面 DIB 未返回有效像素指针"));
            }
            let dc = CreateCompatibleDC(None);
            if dc.is_invalid() {
                let _ = DeleteObject(bitmap.into());
                return Err(AppError::msg("创建分层表面内存 DC 失败"));
            }
            let prev = SelectObject(dc, bitmap.into());
            if prev.is_invalid() {
                let _ = DeleteDC(dc);
                let _ = DeleteObject(bitmap.into());
                return Err(AppError::msg("将分层表面 DIB 选入内存 DC 失败"));
            }
            (self.previous, self.dc, self.bitmap) = (prev, dc, bitmap);
        }
        (self.bits, self.width, self.height) = (bits.cast(), w, h);
        Ok(())
    }

    /// 释放 DIB 与内存 DC（窗口隐藏时归还像素内存）。
    pub fn release_dib(&mut self) {
        // SAFETY: dc / bitmap 均由本实例创建。
        unsafe {
            if !self.dc.is_invalid() {
                SelectObject(self.dc, self.previous);
                let _ = DeleteDC(self.dc);
            }
            if !self.bitmap.is_invalid() {
                let _ = DeleteObject(self.bitmap.into());
            }
        }
        (self.dc, self.bitmap, self.previous) = (HDC::default(), HBITMAP::default(), HGDIOBJ::default());
        (self.bits, self.width, self.height) = (std::ptr::null_mut(), 0, 0);
    }

    pub fn size(&self) -> (u32, u32) { (self.width, self.height) }
    pub fn hdc(&self) -> HDC { self.dc }
    pub fn is_visible(&self) -> bool { self.visible }
    #[allow(dead_code)]
    pub fn hwnd(&self) -> HWND { self.hwnd }
    pub fn hwnd_u64(&self) -> u64 { handle_of(self.hwnd) }

    /// 可写访问底层自上而下 32bpp 预乘 BGRA 像素缓冲；未分配返回 `None`。
    #[allow(dead_code)]
    pub fn pixels_mut(&mut self) -> Option<&mut [u8]> {
        if self.bits.is_null() || self.width == 0 || self.height == 0 {
            return None;
        }
        let len = (self.width as usize).checked_mul(self.height as usize)?.checked_mul(4)?;
        // SAFETY: bits 为 CreateDIBSection 分配且长度至少为 len，&mut self 保证独占。
        Some(unsafe { std::slice::from_raw_parts_mut(self.bits, len) })
    }

    /// 将当前 DIB 按物理坐标 `(x, y)` 与整体不透明度 `alpha` 提交给 DWM。
    pub fn present(&self, x: i32, y: i32, alpha: u8) -> AppResult<()> {
        if self.dc.is_invalid() || self.width == 0 || self.height == 0 {
            return Err(AppError::msg("分层表面尚未分配 DIB，无法提交"));
        }
        let (pt_dst, pt_src) = (POINT { x, y }, POINT { x: 0, y: 0 });
        let size = SIZE { cx: self.width as i32, cy: self.height as i32 };
        let blend = alpha_blend(alpha);
        // SAFETY: hwnd 与 dc 均由本实例持有，dc 选中 DIB 尺寸等于 size。
        unsafe { UpdateLayeredWindow(self.hwnd, None, Some(&pt_dst), Some(&size), Some(self.dc), Some(&pt_src), COLORREF(0), Some(&blend), ULW_ALPHA)?; }
        Ok(())
    }

    /// 原位提交当前 DIB（`pptDst = None`）：保留由异步线程移动的窗口坐标，仅刷新像素与整体不透明度。
    pub fn present_in_place(&self, alpha: u8) -> AppResult<()> {
        if self.dc.is_invalid() || self.width == 0 || self.height == 0 {
            return Err(AppError::msg("分层表面尚未分配 DIB，无法原位提交"));
        }
        let pt_src = POINT { x: 0, y: 0 };
        let size = SIZE { cx: self.width as i32, cy: self.height as i32 };
        let blend = alpha_blend(alpha);
        // SAFETY: pptDst 为 None 时系统保留当前窗口位置，dc 选中 DIB 尺寸等于 size。
        unsafe { UpdateLayeredWindow(self.hwnd, None, None, Some(&size), Some(self.dc), Some(&pt_src), COLORREF(0), Some(&blend), ULW_ALPHA)?; }
        Ok(())
    }

    /// 快路径提交（`hdcSrc = None`）：不重传像素，仅更新位置 `(x, y)` 与整体透明度 `alpha`。
    #[allow(dead_code)]
    pub fn present_pos_alpha(&self, x: i32, y: i32, alpha: u8) -> AppResult<()> {
        let (pt_dst, blend) = (POINT { x, y }, alpha_blend(alpha));
        // SAFETY: hdcSrc 为 None 时仅传 pptDst 与 pblend，符合 UpdateLayeredWindow 契约。
        unsafe { UpdateLayeredWindow(self.hwnd, None, Some(&pt_dst), None, None, None, COLORREF(0), Some(&blend), ULW_ALPHA)?; }
        Ok(())
    }

    /// 置顶显示但不激活窗口。
    pub fn show_no_activate(&mut self) {
        // SAFETY: hwnd 由本实例持有。
        unsafe {
            let _ = ShowWindow(self.hwnd, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(self.hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
        self.visible = true;
    }

    /// 隐藏窗口并释放 DIB 像素内存，保留 HWND 供复用。
    pub fn hide(&mut self) {
        // SAFETY: hwnd 由本实例持有。
        unsafe { let _ = ShowWindow(self.hwnd, SW_HIDE); }
        self.release_dib();
        self.visible = false;
    }

    /// 控制是否允许截屏捕获（`false` = `WDA_EXCLUDEFROMCAPTURE`）。
    pub fn set_capturable(&self, capturable: bool) {
        let affinity = if capturable { WDA_NONE } else { WDA_EXCLUDEFROMCAPTURE };
        // SAFETY: hwnd 由本实例持有。
        let _ = unsafe { SetWindowDisplayAffinity(self.hwnd, affinity) };
    }

    /// 动态切换鼠标穿透（`WS_EX_TRANSPARENT`）。
    #[allow(dead_code)]
    pub fn set_click_through(&self, click_through: bool) {
        // SAFETY: hwnd 由本实例持有。
        unsafe {
            let cur = GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE);
            let flag = WS_EX_TRANSPARENT.0 as isize;
            let next = if click_through { cur | flag } else { cur & !flag };
            if next != cur {
                let _ = SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, next);
                let _ = SetWindowPos(self.hwnd, None, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
            }
        }
    }

    /// 启动 UI 线程 `SetTimer`（投递 `WM_TIMER` 至本窗口）。
    pub fn set_timer(&self, id: usize, interval_ms: u32) -> bool {
        // SAFETY: hwnd 由本实例持有。
        unsafe { SetTimer(Some(self.hwnd), id, interval_ms, None) != 0 }
    }

    /// 停止指定 `id` 的定时器。
    pub fn kill_timer(&self, id: usize) {
        // SAFETY: hwnd 由本实例持有。
        let _ = unsafe { KillTimer(Some(self.hwnd), id) };
    }
}

impl Drop for LayeredSurface {
    fn drop(&mut self) {
        self.release_dib();
        if !self.hwnd.is_invalid() {
            // SAFETY: 先销毁窗口让 WM_NCDESTROY 正常派发给自定义 wndproc，再兜底清理 HOOKS。
            unsafe { let _ = DestroyWindow(self.hwnd); }
            HOOKS.with_borrow_mut(|m| { m.remove(&(self.hwnd.0 as isize)); });
        }
    }
}

/// 线程安全异步移动窗口位置（物理像素），不阻塞调用线程、不改尺寸与 Z 序。
pub fn move_hwnd_async(hwnd_raw: u64, x: i32, y: i32) {
    if hwnd_raw == 0 { return; }
    // SAFETY: SWP_ASYNCWINDOWPOS 支持跨线程安全投递，无效句柄由系统安全忽略。
    unsafe { let _ = SetWindowPos(to_hwnd(hwnd_raw), None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS); }
}

fn alpha_blend(alpha: u8) -> BLENDFUNCTION {
    BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: alpha, AlphaFormat: AC_SRC_ALPHA as u8 }
}

fn register_class() -> AppResult<()> {
    static REGISTERED: OnceLock<Result<(), String>> = OnceLock::new();
    REGISTERED.get_or_init(|| {
        // SAFETY: 取进程模块句柄并注册共享原生 HUD 窗口类。
        unsafe {
            let instance: HINSTANCE = GetModuleHandleW(None).map_err(|e| format!("取模块句柄失败：{e}"))?.into();
            let class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(surface_wnd_proc), hInstance: instance, lpszClassName: CLASS_NAME,
                ..Default::default()
            };
            if RegisterClassExW(&class) == 0 {
                return Err(format!("注册原生 HUD 窗口类失败：{}", WinError::from_thread()));
            }
        }
        Ok(())
    }).clone().map_err(AppError::Msg)
}

unsafe extern "system" fn surface_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let hooks = HOOKS.with_borrow(|m| m.get(&(hwnd.0 as isize)).copied());
    if msg == WM_NCDESTROY { HOOKS.with_borrow_mut(|m| { m.remove(&(hwnd.0 as isize)); }); }
    if let (WM_TIMER, Some(cb)) = (msg, hooks.and_then(|h| h.on_timer)) {
        cb(hwnd, wparam.0);
        return LRESULT(0);
    }
    if let Some(proc) = hooks.and_then(|h| h.wndproc) {
        // SAFETY: 回调遵循标准 WNDPROC 契约。
        return unsafe { proc(hwnd, msg, wparam, lparam) };
    }
    // SAFETY: 转发至默认窗口过程。
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

// ───────────────────────── Direct2D / DirectWrite 引擎 ─────────────────────────

fn create_dc_target(factory: &ID2D1Factory) -> windows::core::Result<ID2D1DCRenderTarget> {
    let props = D2D1_RENDER_TARGET_PROPERTIES {
        r#type: D2D1_RENDER_TARGET_TYPE_DEFAULT,
        pixelFormat: D2D1_PIXEL_FORMAT { format: DXGI_FORMAT_B8G8R8A8_UNORM, alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED },
        dpiX: 96.0, dpiY: 96.0, usage: D2D1_RENDER_TARGET_USAGE_NONE, minLevel: D2D1_FEATURE_LEVEL_DEFAULT,
    };
    // SAFETY: props 有效，factory 归当前 UI 线程所有；固定 96 DPI (1:1 物理像素) 与灰度文本 AA。
    let rt = unsafe { factory.CreateDCRenderTarget(&props)? };
    unsafe {
        rt.SetDpi(96.0, 96.0);
        rt.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
    }
    Ok(rt)
}

fn ensure_d2d() -> AppResult<(ID2D1DCRenderTarget, IDWriteFactory)> {
    D2D_CTX.with_borrow_mut(|slot| {
        if slot.is_none() {
            // SAFETY: UI 线程惰性初始化单线程 D2D 工厂与共享 DirectWrite 工厂。
            let factory: ID2D1Factory = unsafe { D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)? };
            let rt = create_dc_target(&factory)?;
            let dw: IDWriteFactory = unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)? };
            *slot = Some(D2dContext { factory, rt, dw });
        }
        let ctx = slot.as_ref().ok_or_else(|| AppError::msg("Direct2D 上下文初始化失败"))?;
        Ok((ctx.rt.clone(), ctx.dw.clone()))
    })
}

fn recreate_d2d_target() -> AppResult<ID2D1DCRenderTarget> {
    D2D_CTX.with_borrow_mut(|slot| {
        let ctx = slot.as_mut().ok_or_else(|| AppError::msg("Direct2D 上下文尚未初始化"))?;
        ctx.rt = create_dc_target(&ctx.factory)?;
        Ok(ctx.rt.clone())
    })
}

/// 获取当前 UI 线程共享的 `IDWriteFactory`（与 `with_d2d` 复用同一实例）。
pub fn ensure_dwrite() -> AppResult<IDWriteFactory> {
    ensure_d2d().map(|(_, dw)| dw)
}

/// 在 `surface` 的内存 DC 上执行一次 Direct2D / DirectWrite 绘制。
/// 完成 `BindDC` → `BeginDraw` → 清空透明 / 96 DPI / 灰度 AA / 单位矩阵 → `f` → `EndDraw`，
/// 遇 `D2DERR_RECREATE_TARGET` 自动重建渲染目标并重试一次，若 `f` panic 则清理失效上下文防污染。
pub fn with_d2d<F>(surface: &LayeredSurface, mut f: F) -> AppResult<()>
where
    F: FnMut(&ID2D1DCRenderTarget, &IDWriteFactory) -> windows::core::Result<()>,
{
    let ((w, h), dc) = (surface.size(), surface.hdc());
    if dc.is_invalid() || w == 0 || h == 0 {
        return Err(AppError::msg("分层表面尚未分配 DIB，无法启动 Direct2D 绘制"));
    }
    let (mut rt, dw) = ensure_d2d()?;
    let rect = RECT { left: 0, top: 0, right: w as i32, bottom: h as i32 };
    let transparent = D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 };
    let identity = Matrix3x2::identity();

    struct DrawGuard {
        ended: bool,
    }
    impl Drop for DrawGuard {
        fn drop(&mut self) {
            if !self.ended {
                // f unwinds inside BeginDraw: 丢弃处于未配对状态的 render target，避免后续全部 D2DERR_WRONG_STATE
                let _ = D2D_CTX.try_with(|slot| {
                    if let Ok(mut g) = slot.try_borrow_mut() {
                        *g = None;
                    }
                });
            }
        }
    }

    for attempt in 0..2 {
        // SAFETY: dc 已选中尺寸为 (w, h) 的有效 32bpp DIB。
        match unsafe { rt.BindDC(dc, &rect) } {
            Ok(()) => {}
            Err(e) if e.code() == D2DERR_RECREATE_TARGET && attempt == 0 => {
                rt = recreate_d2d_target()?;
                continue;
            }
            Err(e) => return Err(e.into()),
        }
        // SAFETY: rt 已绑定有效 DC，BeginDraw 与下方 EndDraw 严格成对。
        unsafe {
            rt.BeginDraw();
            rt.SetDpi(96.0, 96.0);
            rt.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
            rt.SetTransform(&identity);
            rt.Clear(Some(&transparent));
        }
        let mut guard = DrawGuard { ended: false };
        let draw_res = f(&rt, &dw);
        // SAFETY: 无论 f 成功或失败，均须配对结束绘制。
        let end_res = unsafe { rt.EndDraw(None, None) };
        guard.ended = true;
        if matches!(&end_res, Err(e) if e.code() == D2DERR_RECREATE_TARGET) {
            if attempt == 0 {
                rt = recreate_d2d_target()?;
                continue;
            }
            let _ = recreate_d2d_target();
        }
        draw_res?;
        end_res?;
        return Ok(());
    }
    Ok(())
}

// ───────────────────────── 像素、颜色与绘制工具 ─────────────────────────

/// 将直通 RGBA8 像素转换为预乘 BGRA8（按最短完整像素数安全转换）。
pub fn rgba_to_premul_bgra(rgba: &[u8], out: &mut [u8]) {
    for (src, dst) in rgba.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        match src[3] {
            0 => dst.copy_from_slice(&[0, 0, 0, 0]),
            255 => dst.copy_from_slice(&[src[2], src[1], src[0], 255]),
            a => {
                let a32 = u32::from(a);
                dst.copy_from_slice(&[mul_div_255(src[2], a32), mul_div_255(src[1], a32), mul_div_255(src[0], a32), a]);
            }
        }
    }
}

#[inline]
fn mul_div_255(c: u8, a: u32) -> u8 {
    let v = u32::from(c) * a + 128;
    ((v + (v >> 8)) >> 8) as u8
}

/// 从预乘 BGRA8 像素切片创建 96 DPI 的 Direct2D 位图。
pub fn create_bgra_bitmap(rt: &ID2D1DCRenderTarget, w: u32, h: u32, premul_bgra: &[u8]) -> windows::core::Result<ID2D1Bitmap> {
    let pitch = w.checked_mul(4).ok_or_else(|| WinError::from(E_INVALIDARG))?;
    let expected = (w as usize).checked_mul(h as usize).and_then(|px| px.checked_mul(4))
        .ok_or_else(|| WinError::from(E_INVALIDARG))?;
    if w == 0 || h == 0 || premul_bgra.len() < expected {
        return Err(WinError::from(E_INVALIDARG));
    }
    let props = D2D1_BITMAP_PROPERTIES {
        pixelFormat: D2D1_PIXEL_FORMAT { format: DXGI_FORMAT_B8G8R8A8_UNORM, alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED },
        dpiX: 96.0, dpiY: 96.0,
    };
    // SAFETY: 已校验 premul_bgra.len() >= w * h * 4 且 pitch = w * 4。
    unsafe { rt.CreateBitmap(D2D_SIZE_U { width: w, height: h }, Some(premul_bgra.as_ptr().cast()), pitch, &props) }
}

/// 构造 `D2D1_COLOR_F`（sRGB 0..=255 + 0.0..=1.0 透明度）。
#[inline]
pub fn d2d_color(r: u8, g: u8, b: u8, a: f32) -> D2D1_COLOR_F {
    D2D1_COLOR_F { r: f32::from(r) / 255.0, g: f32::from(g) / 255.0, b: f32::from(b) / 255.0, a: a.clamp(0.0, 1.0) }
}

/// 解析十六进制 RGB 颜色（支持 `#RRGGBB`、`RRGGBB`、`#RGB`、`#RRGGBBAA`）。
pub fn parse_hex_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let trimmed = hex.trim();
    let s = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if !s.is_ascii() {
        return None;
    }
    match s.len() {
        3 => {
            let b = s.as_bytes();
            let nibble = |c: u8| match c { b'0'..=b'9' => Some(c - b'0'), b'a'..=b'f' => Some(c - b'a' + 10), b'A'..=b'F' => Some(c - b'A' + 10), _ => None };
            Some((nibble(b[0])? * 17, nibble(b[1])? * 17, nibble(b[2])? * 17))
        }
        6 | 8 => {
            if s.len() == 8 { let _ = u8::from_str_radix(&s[6..8], 16).ok()?; }
            Some((u8::from_str_radix(&s[0..2], 16).ok()?, u8::from_str_radix(&s[2..4], 16).ok()?, u8::from_str_radix(&s[4..6], 16).ok()?))
        }
        _ => None,
    }
}

/// 读取 Windows DWM 强调色（`HKCU\Software\Microsoft\Windows\DWM\AccentColor`，ABGR），失败回退 `(0, 122, 255)`。
pub fn system_accent_rgb() -> (u8, u8, u8) {
    let (mut abgr, mut size) = (0u32, std::mem::size_of::<u32>() as u32);
    // SAFETY: 输出缓冲为栈上 u32，大小如实传入。
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER, w!("Software\\Microsoft\\Windows\\DWM"), w!("AccentColor"),
            RRF_RT_REG_DWORD, None, Some((&mut abgr as *mut u32).cast()), Some(&mut size),
        )
    };
    if status.is_err() {
        return DEFAULT_ACCENT_RGB;
    }
    ((abgr & 0xFF) as u8, ((abgr >> 8) & 0xFF) as u8, ((abgr >> 16) & 0xFF) as u8)
}

/// 在 Direct2D 中绘制多层抗锯齿柔和圆角矩形阴影（核心不透明度收敛于 `max_alpha`）。
pub fn draw_soft_shadow_rrect(
    rt: &ID2D1DCRenderTarget, rect: D2D_RECT_F, radius: f32, offset_y: f32, blur_px: f32, max_alpha: f32,
) -> windows::core::Result<()> {
    draw_soft_shadow_layers(rt, offset_y, blur_px, max_alpha, |spread, y_shift, brush| {
        let rr = D2D1_ROUNDED_RECT {
            rect: D2D_RECT_F { left: rect.left - spread, top: rect.top - spread + y_shift, right: rect.right + spread, bottom: rect.bottom + spread + y_shift },
            radiusX: radius + spread, radiusY: radius + spread,
        };
        // SAFETY: brush 由当前 rt 创建，rr 在栈上有效。
        unsafe { rt.FillRoundedRectangle(&rr, brush); }
    })
}

/// 在 Direct2D 中绘制多层抗锯齿柔和圆形阴影（核心不透明度收敛于 `max_alpha`）。
pub fn draw_soft_shadow_circle(
    rt: &ID2D1DCRenderTarget, cx: f32, cy: f32, radius: f32, offset_y: f32, blur_px: f32, max_alpha: f32,
) -> windows::core::Result<()> {
    draw_soft_shadow_layers(rt, offset_y, blur_px, max_alpha, |spread, y_shift, brush| {
        let ellipse = D2D1_ELLIPSE { point: Vector2 { X: cx, Y: cy + y_shift }, radiusX: radius + spread, radiusY: radius + spread };
        // SAFETY: brush 由当前 rt 创建，ellipse 在栈上有效。
        unsafe { rt.FillEllipse(&ellipse, brush); }
    })
}

fn draw_soft_shadow_layers<F>(rt: &ID2D1DCRenderTarget, offset_y: f32, blur_px: f32, max_alpha: f32, mut draw: F) -> windows::core::Result<()>
where
    F: FnMut(f32, f32, &ID2D1SolidColorBrush),
{
    if blur_px <= 0.0 || max_alpha <= 0.0 {
        return Ok(());
    }
    let steps = ((blur_px * 0.75).round() as usize).clamp(4, 16);
    let target_a = max_alpha.clamp(0.0, 0.99);
    let sum_w: f32 = (1..=steps).map(|i| { let t = (i as f32 - 0.5) / steps as f32; (-3.0 * t * t).exp() }).sum::<f32>().max(f32::EPSILON);
    let init = d2d_color(0, 0, 0, 0.0);
    // SAFETY: 在 BeginDraw 内创建单把纯色画刷并循环复用 SetColor。
    let brush = unsafe { rt.CreateSolidColorBrush(&init, None)? };
    for i in (1..=steps).rev() {
        let t = (i as f32 - 0.5) / steps as f32;
        let color = d2d_color(0, 0, 0, 1.0 - (1.0 - target_a).powf((-3.0 * t * t).exp() / sum_w));
        // SAFETY: brush 有效。
        unsafe { brush.SetColor(&color); }
        draw(blur_px * t, offset_y * (0.4 + 0.6 * t), &brush);
    }
    Ok(())
}

/// 快速 3-pass 可分离水平+垂直盒式模糊（RGBA8），`O(w * h)` 逼近高斯模糊。
pub fn box_blur_rgba(src: &[u8], w: u32, h: u32, radius: u32) -> Vec<u8> {
    let Some(expected) = (w as usize).checked_mul(h as usize).and_then(|px| px.checked_mul(4)) else { return Vec::new(); };
    if w == 0 || h == 0 { return Vec::new(); }
    if src.len() < expected { return src.to_vec(); }
    if radius == 0 { return src[..expected].to_vec(); }
    let (w_us, h_us, r) = (w as usize, h as usize, radius as usize);
    let (mut buf_a, mut buf_b, mut col_acc) = (src[..expected].to_vec(), vec![0u8; expected], vec![0u32; w_us * 4]);
    for _ in 0..3 {
        box_blur_h(&buf_a, &mut buf_b, w_us, h_us, r);
        box_blur_v(&buf_b, &mut buf_a, w_us, h_us, r, &mut col_acc);
    }
    buf_a
}

fn box_blur_h(src: &[u8], dst: &mut [u8], w: usize, h: usize, r: usize) {
    let (stride, diam, r1) = (w * 4, (r * 2 + 1) as u32, (r + 1) as u32);
    let half = diam / 2;
    for y in 0..h {
        let off = y * stride;
        let (row_in, row_out) = (&src[off..off + stride], &mut dst[off..off + stride]);
        let mut acc = [u32::from(row_in[0]) * r1, u32::from(row_in[1]) * r1, u32::from(row_in[2]) * r1, u32::from(row_in[3]) * r1];
        for k in 1..=r {
            let idx = k.min(w - 1) * 4;
            for (a, &v) in acc.iter_mut().zip(&row_in[idx..idx + 4]) { *a += u32::from(v); }
        }
        for (x, px_out) in row_out.chunks_exact_mut(4).enumerate() {
            let (add_idx, sub_idx) = ((x + r + 1).min(w - 1) * 4, x.saturating_sub(r) * 4);
            for (((out, a), &add_v), &sub_v) in px_out.iter_mut().zip(&mut acc)
                .zip(&row_in[add_idx..add_idx + 4]).zip(&row_in[sub_idx..sub_idx + 4])
            {
                *out = ((*a + half) / diam) as u8;
                *a = *a + u32::from(add_v) - u32::from(sub_v);
            }
        }
    }
}

fn box_blur_v(src: &[u8], dst: &mut [u8], w: usize, h: usize, r: usize, acc: &mut [u32]) {
    let (stride, diam, r1) = (w * 4, (r * 2 + 1) as u32, (r + 1) as u32);
    let half = diam / 2;
    for (slot, &val) in acc.iter_mut().zip(&src[..stride]) { *slot = u32::from(val) * r1; }
    for k in 1..=r {
        let off = k.min(h - 1) * stride;
        for (slot, &val) in acc.iter_mut().zip(&src[off..off + stride]) { *slot += u32::from(val); }
    }
    for y in 0..h {
        let out_off = y * stride;
        for (out_byte, &sum) in dst[out_off..out_off + stride].iter_mut().zip(acc.iter()) { *out_byte = ((sum + half) / diam) as u8; }
        let (add_off, sub_off) = ((y + r + 1).min(h - 1) * stride, y.saturating_sub(r) * stride);
        for ((slot, &add_v), &sub_v) in acc.iter_mut().zip(&src[add_off..add_off + stride]).zip(&src[sub_off..sub_off + stride]) {
            *slot = *slot + u32::from(add_v) - u32::from(sub_v);
        }
    }
}

/// 创建 DirectWrite 文本格式（96 DPI 下 `size_px` 等价于物理像素字号）。
pub fn create_text_format(dw: &IDWriteFactory, family: &str, size_px: f32, bold: bool) -> windows::core::Result<IDWriteTextFormat> {
    create_text_format_weight(dw, family, size_px, if bold { DWRITE_FONT_WEIGHT_BOLD } else { DWRITE_FONT_WEIGHT_NORMAL })
}

/// 按指定 `DWRITE_FONT_WEIGHT` 创建 DirectWrite 文本格式。
pub fn create_text_format_weight(dw: &IDWriteFactory, family: &str, size_px: f32, weight: DWRITE_FONT_WEIGHT) -> windows::core::Result<IDWriteTextFormat> {
    let fam_w = wide(family);
    // SAFETY: fam_w 以 NUL 结尾且调用期间有效；None 使用系统默认字体集，空 locale 走系统默认。
    unsafe { dw.CreateTextFormat(pcwstr(&fam_w), None::<&IDWriteFontCollection>, weight, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, size_px, w!("")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hex_rgb_variants() {
        assert_eq!(parse_hex_rgb("#FF8800"), Some((255, 136, 0)));
        assert_eq!(parse_hex_rgb("007aff"), Some((0, 122, 255)));
        assert_eq!(parse_hex_rgb("  #1a2B3c  "), Some((0x1a, 0x2b, 0x3c)));
        assert_eq!(parse_hex_rgb("#0f8"), Some((0, 255, 136)));
        assert_eq!(parse_hex_rgb("#11223380"), Some((0x11, 0x22, 0x33)));
        assert_eq!(parse_hex_rgb("#112233ZZ"), None);
        assert_eq!(parse_hex_rgb("#12345"), None);
        assert_eq!(parse_hex_rgb("not-hex"), None);
        assert_eq!(parse_hex_rgb("#红绿蓝"), None);
    }

    #[test]
    fn rgba_to_premul_bgra_conversion() {
        let src = [255, 128, 64, 255, 200, 100, 50, 0, 200, 100, 50, 128];
        let mut dst = [0xAAu8; 12];
        rgba_to_premul_bgra(&src, &mut dst);
        assert_eq!(&dst[0..4], &[64, 128, 255, 255]);
        assert_eq!(&dst[4..8], &[0, 0, 0, 0]);
        assert_eq!(dst[8], ((50u32 * 128 + 127) / 255) as u8);
        assert_eq!(dst[9], ((100u32 * 128 + 127) / 255) as u8);
        assert_eq!(dst[10], ((200u32 * 128 + 127) / 255) as u8);
        assert_eq!(dst[11], 128);
        let mut short = [0u8; 6];
        rgba_to_premul_bgra(&src, &mut short);
        assert_eq!(&short[0..4], &[64, 128, 255, 255]);
    }

    #[test]
    fn box_blur_rgba_properties() {
        let solid = [42u8, 128, 210, 255].repeat(8 * 6);
        assert_eq!(box_blur_rgba(&solid, 8, 6, 3), solid);
        let mut impulse = vec![0u8; 9 * 9 * 4];
        let center = (4 * 9 + 4) * 4;
        impulse[center] = 255;
        impulse[center + 3] = 255;
        assert_eq!(box_blur_rgba(&impulse, 9, 9, 0), impulse);
        let spread = box_blur_rgba(&impulse, 9, 9, 2);
        let (c_val, nl, nr, nu, nd) = (spread[center], spread[(4 * 9 + 3) * 4], spread[(4 * 9 + 5) * 4], spread[(3 * 9 + 4) * 4], spread[(5 * 9 + 4) * 4]);
        assert!(c_val > 0 && c_val < 255 && nl > 0 && nl < c_val);
        assert_eq!((nl, nu), (nr, nd));
        // 3 趟整数 H→V 量化在单像素脉冲上允许 ±1 舍入差
        assert!(nl.abs_diff(nu) <= 1, "nl={nl}, nu={nu}");
        assert!(box_blur_rgba(&[], 0, 0, 2).is_empty());
        assert_eq!(box_blur_rgba(&[1, 2, 3], 4, 4, 2).len(), 3);
    }
}
