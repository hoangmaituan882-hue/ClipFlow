//! Tauri 窗口上的原生小动作。

use tauri::WebviewWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowDisplayAffinity, GetWindowLongPtrW, IsWindowVisible, IsZoomed,
    SetWindowDisplayAffinity, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE,
    HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE,
    SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WS_EX_NOACTIVATE,
};

use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUND,
    DWM_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::{
    CreateRectRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn,
};
use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

use super::util::{handle_of, hwnd};
use crate::error::AppResult;
pub use crate::platform::generic::{
    apply_theme, build_floating, cursor_in_window, frame_window, is_foreground, place_window, set_above_dock, start_resize_drag, window_effects, window_placement,
    OVER_DOCK_GAP,
};
use crate::platform::PhysicalRect;

// ───────────────────────── 毛玻璃背板 ─────────────────────────
//
// 为什么不用 Tauri 的 `set_effects(Acrylic)`：Win11 上它走 DWM 的系统背板（DWMSBT），背板永远铺满
// 整个矩形窗口，`SetWindowRgn` 也裁不掉。面板是圆角的，圆角外面就露出一块方的毛玻璃，看着像一圈
// 方方的阴影（用户报过）。系统圆角又只有 8px 一档。
//
// 改成自己在窗口最底下挂一层 Windows.UI.Composition 的视觉对象：画刷用系统给的"宿主背板"
// （就是亚克力用的那张已经模糊好的桌面），再用圆角矩形裁剪。半径随便设，边缘有抗锯齿，
// 网页内容盖在它上面（窗口本身是透明的）。

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use windows::core::Interface;
use windows::core::BOOL;
use windows::System::DispatcherQueueController;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::DWMWA_USE_HOSTBACKDROPBRUSH;
use windows::Win32::System::WinRT::Composition::ICompositorDesktopInterop;
use windows::Win32::System::WinRT::{
    CreateDispatcherQueueController, DispatcherQueueOptions, DQTAT_COM_NONE, DQTYPE_THREAD_CURRENT,
};
use windows::Win32::UI::WindowsAndMessaging::GetClientRect;
use windows::UI::Composition::Desktop::DesktopWindowTarget;
use windows::UI::Composition::{
    CompositionBorderMode, CompositionRoundedRectangleGeometry, Compositor, SpriteVisual,
};
use windows_numerics::{Vector2, Vector3};

struct Backdrop {
    // 目标一释放，挂在窗口上的视觉树就没了，所以得一直拿着
    _target: DesktopWindowTarget,
    geometry: CompositionRoundedRectangleGeometry,
    /// 背板本身：出场 / 收起时整体淡入淡出、缩放（`fade_backdrop`）
    visual: SpriteVisual,
    /// 背板的范围由页面指定（展开 / 收起动画期间），窗口变大小时不自动铺满
    manual: bool,
}

thread_local! {
    /// 合成器要求当前线程有 DispatcherQueue；两个都只建一次（都在 UI 线程上）
    static COMPOSITOR: RefCell<Option<(DispatcherQueueController, Compositor)>> = const { RefCell::new(None) };
    static BACKDROPS: RefCell<HashMap<isize, Backdrop>> = RefCell::new(HashMap::new());
    /// 背板默认铺满时四周留出的边（物理像素）：页面在这圈透明边里自己画阴影（翻译面板）
    static PADS: RefCell<HashMap<isize, f32>> = RefCell::new(HashMap::new());
}

/// 窗口销毁时清理特效表与 WinRT Composition 对象的子类 ID（"EFCL"）。
const EFFECTS_CLEANUP_ID: usize = 0x4546_434C;

/// 清理指定 HWND 在所有特效表里的条目，并释放挂在它上面的 `DesktopWindowTarget` / `SpriteVisual` COM 对象。
/// 必须在窗口所属 UI 线程调用（`WM_NCDESTROY` 与 `WindowEvent::Destroyed` 均满足）。
fn cleanup_hwnd(h: HWND) {
    let key = h.0 as isize;
    // 先把移除的 Backdrop 带出 RefMut 作用域再析构，防止 WinRT COM Release 重入时触发 RefCell 借用冲突
    let _removed = BACKDROPS.with(|b| b.borrow_mut().remove(&key));
    PADS.with(|p| {
        p.borrow_mut().remove(&key);
    });
    if let Some(m) = REGION_RECT.lock().as_mut() {
        m.remove(&key);
    }
    if let Some(m) = ROUND_RADIUS.lock().as_mut() {
        m.remove(&key);
    }
    if let Some(m) = BACKDROP_CLIP_RECT.lock().as_mut() {
        m.remove(&key);
    }
    if let Some(s) = BACKDROP_HIDDEN.lock().as_mut() {
        s.remove(&key);
    }
}

unsafe extern "system" fn effects_cleanup_proc(
    h: HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    id: usize,
    _data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::WM_NCDESTROY;

    if msg == WM_NCDESTROY {
        cleanup_hwnd(h);
        // SAFETY: 窗口销毁前卸载子类。
        unsafe {
            let _ = RemoveWindowSubclass(h, Some(effects_cleanup_proc), id);
            return DefSubclassProc(h, msg, wparam, lparam);
        }
    }
    // SAFETY: 原样交给下一层窗口过程。
    unsafe { DefSubclassProc(h, msg, wparam, lparam) }
}

fn ensure_cleanup_subclass(h: HWND) {
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Shell::SetWindowSubclass;
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

    // SAFETY: 仅在窗口所属 UI 线程挂载子类；重复挂载同一 id 只会更新，不会叠加。
    unsafe {
        if GetWindowThreadProcessId(h, None) == GetCurrentThreadId() {
            let _ = SetWindowSubclass(h, Some(effects_cleanup_proc), EFFECTS_CLEANUP_ID, 0);
        }
    }
}

/// 窗口销毁时兜底清理原生特效表与 WinRT Composition 背板对象（只能在 UI 线程调用）。
pub fn cleanup_window_effects(window: &tauri::Window) {
    if let Ok(h) = window.hwnd() {
        cleanup_hwnd(h);
    }
}

/// 背板"铺满"时的范围：整个窗口减去四周留给阴影的边
fn full_rect(h: HWND) -> (Vector2, Vector2) {
    let pad = PADS.with(|p| p.borrow().get(&(h.0 as isize)).copied()).unwrap_or(0.0);
    let size = client_size(h);
    (
        Vector2 { X: pad, Y: pad },
        Vector2 {
            X: (size.X - 2.0 * pad).max(1.0),
            Y: (size.Y - 2.0 * pad).max(1.0),
        },
    )
}

/// 背板铺满时四周留多少（物理像素）。挂背板（`set_backdrop`）之前设。只能在 UI 线程调用
pub fn set_backdrop_pad(window: &WebviewWindow, pad: u32) {
    let Ok(h) = window.hwnd() else { return };
    PADS.with(|p| {
        let mut p = p.borrow_mut();
        if pad == 0 {
            p.remove(&(h.0 as isize));
        } else {
            p.insert(h.0 as isize, pad as f32);
        }
    });
    if pad != 0 {
        ensure_cleanup_subclass(h);
    }
}

fn compositor() -> windows::core::Result<Compositor> {
    COMPOSITOR.with(|slot| {
        let mut slot = slot.borrow_mut();
        if let Some((_, c)) = slot.as_ref() {
            return Ok(c.clone());
        }
        // SAFETY: 结构体大小如实填写；控制器存进线程局部变量，和线程同生命周期。
        let controller = unsafe {
            CreateDispatcherQueueController(DispatcherQueueOptions {
                dwSize: std::mem::size_of::<DispatcherQueueOptions>() as u32,
                threadType: DQTYPE_THREAD_CURRENT,
                apartmentType: DQTAT_COM_NONE,
            })?
        };
        let compositor = Compositor::new()?;
        *slot = Some((controller, compositor.clone()));
        Ok(compositor)
    })
}

fn client_size(h: HWND) -> Vector2 {
    let mut rc = RECT::default();
    // SAFETY: h 是存活的窗口。
    let _ = unsafe { GetClientRect(h, &mut rc) };
    Vector2 {
        X: (rc.right - rc.left).max(1) as f32,
        Y: (rc.bottom - rc.top).max(1) as f32,
    }
}

/// 背板比面板四周各缩进这么多（物理像素）：背板的圆角裁剪打开了柔边（`CompositionBorderMode::Soft`，
/// 默认是硬边、圆角一级一级的台阶），缩进一点让模糊的边缘整个落在页面画的面板（抗锯齿的圆角）里面，
/// 不从面板边上透出来。
const BACKDROP_INSET: f32 = 1.0;

/// 把背板摆在 `offset` 起、`size` 大的范围里（已经是面板的范围），实际裁剪再往里缩一圈。
fn inset_rect(offset: Vector2, size: Vector2) -> (Vector2, Vector2) {
    (
        Vector2 {
            X: offset.X + BACKDROP_INSET,
            Y: offset.Y + BACKDROP_INSET,
        },
        Vector2 {
            X: (size.X - 2.0 * BACKDROP_INSET).max(1.0),
            Y: (size.Y - 2.0 * BACKDROP_INSET).max(1.0),
        },
    )
}

fn attach_backdrop(h: HWND, radius: f32) -> windows::core::Result<()> {
    let key = h.0 as isize;
    let (offset, size) = { let (o, z) = full_rect(h); inset_rect(o, z) };
    let r = (radius - BACKDROP_INSET).max(0.0);
    let corner = Vector2 { X: r, Y: r };
    let existing = BACKDROPS.with(|b| {
        b.borrow()
            .get(&key)
            .map(|bd| (bd.geometry.clone(), bd.manual))
    });
    if let Some((geometry, manual)) = existing {
        geometry.SetCornerRadius(corner)?;
        // 页面正在指定背板范围时只换圆角，范围不动
        if !manual {
            geometry.SetOffset(offset)?;
            geometry.SetSize(size)?;
        }
        return Ok(());
    }
    let on = BOOL(1);
    // SAFETY: 传入的指针和大小匹配一个 BOOL。
    unsafe {
        DwmSetWindowAttribute(
            h,
            DWMWA_USE_HOSTBACKDROPBRUSH,
            (&on as *const BOOL).cast(),
            std::mem::size_of::<BOOL>() as u32,
        )?;
    }
    let compositor = compositor()?;
    let interop: ICompositorDesktopInterop = compositor.cast()?;
    // SAFETY: h 是本线程创建的存活窗口。isTopmost = false：挂在网页内容下面。
    let target = unsafe { interop.CreateDesktopWindowTarget(h, false)? };
    let visual = compositor.CreateSpriteVisual()?;
    // 柔边：裁剪的边缘做抗锯齿。默认（继承到根上是硬边）圆角是一级一级的台阶
    visual.SetBorderMode(CompositionBorderMode::Soft)?;
    visual.SetRelativeSizeAdjustment(Vector2 { X: 1.0, Y: 1.0 })?;
    visual.SetBrush(&compositor.CreateHostBackdropBrush()?)?;
    let geometry = compositor.CreateRoundedRectangleGeometry()?;
    geometry.SetCornerRadius(corner)?;
    geometry.SetOffset(offset)?;
    geometry.SetSize(size)?;
    visual.SetClip(&compositor.CreateGeometricClipWithGeometry(&geometry)?)?;
    target.SetRoot(&visual)?;
    BACKDROPS.with(|b| {
        b.borrow_mut().insert(
            key,
            Backdrop {
                _target: target,
                geometry,
                visual,
                manual: false,
            },
        )
    });
    ensure_cleanup_subclass(h);
    Ok(())
}

// ───────────────────────── 窗口区域 ─────────────────────────
//
// 窗口区域（`SetWindowRgn`）只能整像素地裁，**没有抗锯齿**：以前为了让抓屏里背板也是圆角，把挂了背板的窗口
// 区域裁成圆角，结果截图里面板四角一级一级的台阶（用户报过好几次）。现在窗口区域只用来"只保留窗口里的一块"
// （`set_rect_region`，抽屉展开前的预留），不再裁圆角。
//
// 抓屏（WGC）里背板会无视裁剪、画成整块矩形：本程序自己截图时，抓屏前先让面板换成页面自己画的实心底、
// 把背板藏起来（`wm::GlassSnapshot`），冻结的画面里圆角全是页面画的、带抗锯齿。
// 命令可能在非 UI 线程调，所以用锁不用 thread_local。

/// 窗口里的一块：x, y, 宽, 高（物理像素，相对窗口左上角）
type LocalRect = (i32, i32, i32, i32);
/// 每个窗口当前要求保留的那一块；没有 = 整个窗口
static REGION_RECT: parking_lot::Mutex<Option<HashMap<isize, LocalRect>>> =
    parking_lot::Mutex::new(None);
/// Win10 退回系统亚克力时的圆角半径（物理像素）；`apply_region` 在裁矩形/背板范围时同步保留圆角
static ROUND_RADIUS: parking_lot::Mutex<Option<HashMap<isize, u32>>> =
    parking_lot::Mutex::new(None);
/// Win10 退回系统亚克力时的局部背板裁剪范围（`set_backdrop_rect`）：用于 400px 侧边预览等全高透明通道窗口
static BACKDROP_CLIP_RECT: parking_lot::Mutex<Option<HashMap<isize, LocalRect>>> =
    parking_lot::Mutex::new(None);
/// Win10 退回系统亚克力时由 `fade_backdrop(false)` 临时隐藏背板的窗口集合
static BACKDROP_HIDDEN: parking_lot::Mutex<Option<HashSet<isize>>> =
    parking_lot::Mutex::new(None);

fn intersect_rect(a: LocalRect, b: LocalRect) -> LocalRect {
    let x0 = a.0.max(b.0);
    let y0 = a.1.max(b.1);
    let x1 = (a.0 + a.2).min(b.0 + b.2);
    let y1 = (a.1 + a.3).min(b.1 + b.3);
    (x0, y0, (x1 - x0).max(0), (y1 - y0).max(0))
}

/// 按记下的"保留哪一块" + Win10 亚克力圆角/背板范围重设窗口区域
fn apply_region(h: HWND) {
    let key = h.0 as isize;
    let hidden = BACKDROP_HIDDEN
        .lock()
        .as_ref()
        .is_some_and(|s| s.contains(&key));
    let radius = ROUND_RADIUS
        .lock()
        .as_ref()
        .and_then(|m| m.get(&key).copied())
        .unwrap_or(0);
    let backdrop_rect = BACKDROP_CLIP_RECT
        .lock()
        .as_ref()
        .and_then(|m| m.get(&key).copied());
    let region_rect = REGION_RECT.lock().as_ref().and_then(|m| m.get(&key).copied());

    // 不让系统跟着重画（第三个参数 false）：重画会给这个无边框窗口画一遍非客户区，新露出来的地方闪过一帧
    // 老式的浅蓝标题栏（剪贴板面板打开筛选时放开顶上预留那截，屏幕下半截闪一下）。网页内容是 WebView2
    // 自己合成的，不需要系统重画
    // SAFETY: h 是存活的本进程窗口。SetWindowRgn 成功后区域归系统所有，失败才由我们释放。
    unsafe {
        if hidden {
            let rgn = CreateRectRgn(0, 0, 0, 0);
            if SetWindowRgn(h, Some(rgn), false) == 0 {
                let _ = DeleteObject(rgn.into());
            }
            return;
        }
        let effective = match (backdrop_rect, region_rect) {
            (Some(a), Some(b)) => Some(intersect_rect(a, b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let rect = match effective {
            Some(r) => r,
            None if radius > 0 => {
                let mut rc = RECT::default();
                if GetWindowRect(h, &mut rc).is_err() {
                    return;
                }
                (0, 0, (rc.right - rc.left).max(0), (rc.bottom - rc.top).max(0))
            }
            None => {
                let _ = SetWindowRgn(h, None, false);
                return;
            }
        };
        let (x, y, w, hh) = rect;
        let rgn = if radius > 0 && w > 0 && hh > 0 {
            let d = (radius * 2) as i32;
            CreateRoundRectRgn(x, y, x + w + 1, y + hh + 1, d, d)
        } else {
            CreateRectRgn(x, y, x + w, y + hh)
        };
        if SetWindowRgn(h, Some(rgn), false) == 0 {
            let _ = DeleteObject(rgn.into());
        }
    }
}

/// 毛玻璃背板：`Some(半径)`（物理像素）挂上或者更新半径和大小，`None` 去掉。只能在 UI 线程调用。
/// 挂不上返回 false（Win10 没有 `DWMWA_USE_HOSTBACKDROPBRUSH`，调用方退回系统亚克力）。
pub fn set_backdrop(window: &WebviewWindow, radius: Option<u32>) -> bool {
    let Ok(h) = window.hwnd() else { return false };
    let key = h.0 as isize;
    match radius {
        Some(r) => {
            // Win10 不支持 `DWMWA_USE_HOSTBACKDROPBRUSH`，直接返回 false 走系统亚克力 + 圆角区域降级，
            // 避免每次打开面板都在日志里刷一条无意义的 WARN。
            if !super::system_info::is_win11() {
                return false;
            }
            match attach_backdrop(h, r as f32) {
                Ok(()) => {
                    // `wm::set_glass` 挂背板之前把窗口区域清掉了：要求过只保留一块的，重新设上
                    apply_region(h);
                    true
                }
                Err(err) => {
                    tracing::warn!(label = window.label(), "毛玻璃背板设置失败：{err}");
                    false
                }
            }
        }
        None => {
            if let Some(m) = BACKDROP_CLIP_RECT.lock().as_mut() {
                m.remove(&key);
            }
            if let Some(s) = BACKDROP_HIDDEN.lock().as_mut() {
                s.remove(&key);
            }
            apply_region(h);
            let removed = BACKDROPS.with(|b| b.borrow_mut().remove(&key));
            if removed.is_some() {
                let off = BOOL(0);
                // SAFETY: 同上。
                unsafe {
                    let _ = DwmSetWindowAttribute(
                        h,
                        DWMWA_USE_HOSTBACKDROPBRUSH,
                        (&off as *const BOOL).cast(),
                        std::mem::size_of::<BOOL>() as u32,
                    );
                }
            }
            true
        }
    }
}

/// 窗口大小变了：背板的裁剪跟着变（视觉对象本身按比例铺满，不用管）。没挂背板返回 false。
/// 页面正在指定背板范围（动画期间）时不动它。
pub fn resize_backdrop(window: &WebviewWindow) -> bool {
    let Ok(h) = window.hwnd() else { return false };
    let state = BACKDROPS.with(|b| {
        b.borrow()
            .get(&(h.0 as isize))
            .map(|bd| (bd.geometry.clone(), bd.manual))
    });
    match state {
        Some((geometry, false)) => {
            let (_, size) = { let (o, z) = full_rect(h); inset_rect(o, z) };
            let _ = geometry.SetSize(size);
            true
        }
        Some((_, true)) => true,
        None => false,
    }
}

/// 背板只铺在窗口里的一块（物理像素 x, y, w, h），`ms` > 0 时用和页面一样的缓动曲线动画过去；
/// `None` = 恢复铺满整个窗口。面板在窗口里展开 / 收起时，背板跟着面板外框走，不然毛玻璃
/// 会先铺满整个新窗口，面板还没长到那里就露出一块空的毛玻璃。只能在 UI 线程调用。
pub fn set_backdrop_rect(window: &WebviewWindow, rect: Option<(f32, f32, f32, f32)>, ms: u32) {
    let Ok(h) = window.hwnd() else { return };
    let key = h.0 as isize;
    let geometry = BACKDROPS.with(|b| {
        let mut map = b.borrow_mut();
        let bd = map.get_mut(&key)?;
        bd.manual = rect.is_some();
        Some(bd.geometry.clone())
    });
    let Some(geometry) = geometry else {
        // Win10 退回系统亚克力：用圆角窗口区域把亚克力紧贴到面板/卡片的局部范围，避免全高透明通道露出一整条亚克力
        let has_win10_round = ROUND_RADIUS
            .lock()
            .as_ref()
            .is_some_and(|m| m.contains_key(&key));
        if has_win10_round || rect.is_none() {
            {
                let mut map = BACKDROP_CLIP_RECT.lock();
                let map = map.get_or_insert_with(HashMap::new);
                match rect {
                    Some((x, y, w, hh)) => {
                        map.insert(
                            key,
                            (
                                x.round() as i32,
                                y.round() as i32,
                                w.round().max(1.0) as i32,
                                hh.round().max(1.0) as i32,
                            ),
                        );
                    }
                    None => {
                        map.remove(&key);
                    }
                }
            }
            if rect.is_some() {
                ensure_cleanup_subclass(h);
            }
            apply_region(h);
        }
        return;
    };
    let (offset, size) = match rect {
        Some((x, y, w, hh)) => (
            Vector2 { X: x, Y: y },
            Vector2 {
                X: w.max(1.0),
                Y: hh.max(1.0),
            },
        ),
        None => full_rect(h),
    };
    let (offset, size) = inset_rect(offset, size);
    let result = (|| -> windows::core::Result<()> {
        let offset_name = windows::core::HSTRING::from("Offset");
        let size_name = windows::core::HSTRING::from("Size");
        geometry.StopAnimation(&offset_name)?;
        geometry.StopAnimation(&size_name)?;
        if ms == 0 {
            geometry.SetOffset(offset)?;
            geometry.SetSize(size)?;
            return Ok(());
        }
        let compositor = compositor()?;
        // 和页面里的 cubic-bezier(0.32, 0.72, 0, 1) 一样
        let ease = compositor.CreateCubicBezierEasingFunction(
            Vector2 { X: 0.32, Y: 0.72 },
            Vector2 { X: 0.0, Y: 1.0 },
        )?;
        let duration = windows::Foundation::TimeSpan {
            Duration: i64::from(ms) * 10_000,
        };
        for (name, value) in [(&offset_name, offset), (&size_name, size)] {
            let anim = compositor.CreateVector2KeyFrameAnimation()?;
            anim.InsertKeyFrameWithEasingFunction(1.0, value, &ease)?;
            anim.SetDuration(duration)?;
            geometry.StartAnimation(name, &anim)?;
        }
        Ok(())
    })();
    if let Err(err) = result {
        tracing::debug!("毛玻璃背板范围设置失败：{err}");
    }
}

/// 背板整体出场 / 收起：`visible` 时从透明、略小（0.96）放大淡入，否则淡出、略缩（0.98）并停在透明，
/// 下次出场从透明开始。缩放以面板（背板裁剪范围）的中心为原点，和页面里面板自己的出场动画同一套。
/// 系统背板是窗口底下的原生一层，页面的 CSS 动画带不动它，不一起动的话面板淡入时背后的毛玻璃是一下子出现的。
/// 只能在 UI 线程调用；没挂背板什么都不做。
pub fn fade_backdrop(window: &WebviewWindow, visible: bool, ms: u32) {
    let Ok(h) = window.hwnd() else { return };
    let key = h.0 as isize;
    let parts = BACKDROPS.with(|b| {
        b.borrow()
            .get(&key)
            .map(|bd| (bd.visual.clone(), bd.geometry.clone()))
    });
    let Some((visual, geometry)) = parts else {
        // Win10 退回系统亚克力：收起/量尺寸前先用空区域藏住亚克力，量完再放开，避免闪整条亚克力
        let has_win10_glass = ROUND_RADIUS
            .lock()
            .as_ref()
            .is_some_and(|m| m.contains_key(&key));
        if has_win10_glass || visible {
            let changed = {
                let mut set = BACKDROP_HIDDEN.lock();
                let set = set.get_or_insert_with(HashSet::new);
                if visible {
                    set.remove(&key)
                } else {
                    set.insert(key)
                }
            };
            if changed {
                if !visible {
                    ensure_cleanup_subclass(h);
                }
                apply_region(h);
            }
        }
        return;
    };
    let result = (|| -> windows::core::Result<()> {
        let at = geometry.Offset()?;
        let size = geometry.Size()?;
        visual.SetCenterPoint(Vector3 {
            X: at.X + size.X / 2.0,
            Y: at.Y + size.Y / 2.0,
            Z: 0.0,
        })?;
        let opacity_name = windows::core::HSTRING::from("Opacity");
        let scale_name = windows::core::HSTRING::from("Scale");
        visual.StopAnimation(&opacity_name)?;
        visual.StopAnimation(&scale_name)?;
        let (from, to) = if visible { ((0.0, 0.96), (1.0, 1.0)) } else { ((visual.Opacity()?, visual.Scale()?.X), (0.0, 0.98)) };
        let scale = |k: f32| Vector3 { X: k, Y: k, Z: 1.0 };
        if ms == 0 {
            visual.SetOpacity(to.0)?;
            visual.SetScale(scale(to.1))?;
            return Ok(());
        }
        let compositor = compositor()?;
        // 出场：cubic-bezier(0.22, 1, 0.36, 1)，快起慢收；收起：cubic-bezier(0.4, 0, 1, 1)，干脆利落
        let ease = if visible {
            compositor.CreateCubicBezierEasingFunction(Vector2 { X: 0.22, Y: 1.0 }, Vector2 { X: 0.36, Y: 1.0 })?
        } else {
            compositor.CreateCubicBezierEasingFunction(Vector2 { X: 0.4, Y: 0.0 }, Vector2 { X: 1.0, Y: 1.0 })?
        };
        let duration = windows::Foundation::TimeSpan {
            Duration: i64::from(ms) * 10_000,
        };
        let fade = compositor.CreateScalarKeyFrameAnimation()?;
        fade.InsertKeyFrame(0.0, from.0)?;
        fade.InsertKeyFrameWithEasingFunction(1.0, to.0, &ease)?;
        fade.SetDuration(duration)?;
        let grow = compositor.CreateVector3KeyFrameAnimation()?;
        grow.InsertKeyFrame(0.0, scale(from.1))?;
        grow.InsertKeyFrameWithEasingFunction(1.0, scale(to.1), &ease)?;
        grow.SetDuration(duration)?;
        // 动画开始前先落到起点：命令到的这一帧不会闪一下终点的样子
        visual.SetOpacity(from.0)?;
        visual.SetScale(scale(from.1))?;
        visual.StartAnimation(&opacity_name, &fade)?;
        visual.StartAnimation(&scale_name, &grow)?;
        Ok(())
    })();
    if let Err(err) = result {
        tracing::debug!("毛玻璃背板淡入淡出失败：{err}");
    }
}

// ───────────────────────── 面板滑入 / 滑出 ─────────────────────────
//
// 不开毛玻璃时面板是页面里的一张卡片，滑入滑出是页面自己的动画。开了毛玻璃，窗口就是面板本身
// （背板是窗口的一部分，页面带不动它），只能挪窗口：一个线程按帧 `SetWindowPos`。
//
// 面板是从任务栏上沿"长"出来的，不是从屏幕外飞进来：置顶窗口会画在任务栏上面，直接从屏幕底下
// 滑上来要先盖住任务栏再离开，很怪。所以起点就在停稳位置的正下方、紧贴工作区底边，滑动时用窗口
// 区域把超出那条线的部分裁掉。

/// 每开始一次滑动加一：旧的那次发现自己过期了就停手
static SLIDE_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn slides_windows(glass: bool) -> bool {
    glass
}

/// 滑入前 / 滑出后待的位置：顶边在工作区底边上（整个被裁掉，看不见）。
pub fn slide_start(rect: PhysicalRect, monitor: &crate::platform::MonitorInfo) -> PhysicalRect {
    PhysicalRect::new(rect.x, monitor.work_area.bottom(), rect.width, rect.height)
}

/// cubic-bezier(0.32, 0.72, 0, 1)，和页面里面板用的缓动（--cn-ease-sheet）一样。
fn ease_sheet(t: f64) -> f64 {
    let (x1, y1, x2, y2) = (0.32, 0.72, 0.0, 1.0);
    let bez = |a: f64, b: f64, u: f64| {
        3.0 * (1.0 - u).powi(2) * u * a + 3.0 * (1.0 - u) * u * u * b + u.powi(3)
    };
    // 二分找参数 u，使横坐标等于 t
    let (mut lo, mut hi) = (0.0, 1.0);
    for _ in 0..24 {
        let mid = (lo + hi) / 2.0;
        if bez(x1, x2, mid) < t {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    bez(y1, y2, (lo + hi) / 2.0)
}

/// 把窗口从现在的位置竖着滑到 `to`（屏幕物理像素），`ms` 毫秒。
pub fn slide_window(window: &WebviewWindow, to: PhysicalRect, ms: u32) {
    use std::sync::atomic::Ordering;
    let Ok(h) = window.hwnd() else { return };
    let mut rc = RECT::default();
    // SAFETY: h 是存活的 Tauri 窗口。
    if unsafe { GetWindowRect(h, &mut rc) }.is_err() {
        return;
    }
    let (x, from_y, to_y) = (to.x, rc.top, to.y);
    let (w, hh) = (to.width as i32, to.height as i32);
    // 两头里靠下的那个位置的顶边 = 面板"长出来"的那条线，线以下的部分裁掉
    let line = from_y.max(to_y);
    let handle = h.0 as isize;
    // 要求过"只保留窗口里的一块"（`set_rect_region`，剪贴板面板顶上给筛选面板的预留）：滑动时也只露那一块
    let keep = REGION_RECT.lock().as_ref().and_then(|m| m.get(&handle).copied());
    let (kx, ky, kw, kh) = keep.unwrap_or((0, 0, w, hh));
    let round_r = ROUND_RADIUS
        .lock()
        .as_ref()
        .and_then(|m| m.get(&handle).copied())
        .unwrap_or(0);
    let gen = SLIDE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let step = move |y: i32, last: bool| {
        let h = HWND(handle as *mut _);
        // SAFETY: 句柄来自本进程的窗口；窗口没了这些调用只是失败。区域设置成功后归系统所有。
        unsafe {
            if last && to_y < line {
                // 停稳在上面：整个窗口（或者要求保留的那一块）都要显示
                apply_region(h);
            } else {
                let bottom = (line - y).clamp(0, hh).min(ky + kh);
                let top_bottom = bottom.max(ky);
                let rgn = if round_r > 0 && top_bottom > ky {
                    let d = (round_r * 2) as i32;
                    CreateRoundRectRgn(kx, ky, kx + kw + 1, top_bottom + 1, d, d)
                } else {
                    CreateRectRgn(kx, ky, kx + kw, top_bottom)
                };
                if SetWindowRgn(h, Some(rgn), false) == 0 {
                    let _ = DeleteObject(rgn.into());
                }
            }
            let _ = SetWindowPos(
                h,
                None,
                x,
                y,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    };
    step(from_y, false);
    let _ = std::thread::Builder::new()
        .name("panel-slide".into())
        .spawn(move || {
            let started = std::time::Instant::now();
            let total = f64::from(ms.max(1));
            loop {
                if SLIDE_GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                let t = (started.elapsed().as_secs_f64() * 1000.0 / total).min(1.0);
                let y = from_y + (f64::from(to_y - from_y) * ease_sheet(t)).round() as i32;
                step(y, t >= 1.0);
                if t >= 1.0 {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(6));
            }
        });
}

pub fn native_handle(window: &WebviewWindow) -> AppResult<u64> {
    Ok(handle_of(window.hwnd()?))
}

pub fn set_exclude_from_capture(window: &WebviewWindow, exclude: bool) {
    let Ok(h) = window.hwnd() else { return };
    let affinity = if exclude {
        WDA_EXCLUDEFROMCAPTURE
    } else {
        WDA_NONE
    };
    // SAFETY: h 是存活的 Tauri 窗口。
    unsafe {
        let mut current = 0u32;
        if GetWindowDisplayAffinity(h, &mut current).is_ok() && current == affinity.0 {
            return;
        }
        // Win10 2004 以下不支持 EXCLUDE；Win10 上对开启了穿透的 WS_EX_LAYERED|WS_EX_TRANSPARENT 窗口
        //（如 toast、clip-ghost）切换抓屏亲和性会返回 ERROR_NOT_ENOUGH_MEMORY (0x80070008)，属 Win10 DWM 限制，降为 trace。
        if let Err(err) = SetWindowDisplayAffinity(h, affinity) {
            if err.code().0 as u32 == 0x8007_0008 && !super::system_info::is_win11() {
                tracing::trace!(label = window.label(), "Win10 透明穿透层跳过抓屏排除切换：{err}");
            } else {
                tracing::debug!(label = window.label(), "设置抓屏排除失败：{err}");
            }
        }
    }
}

/// Win10 顶层无边框窗口（主窗口、识字、编辑、AI）圆角子类 ID（"RN"）。
const WIN10_ROUND_ID: usize = 0x524E;
/// Win10 顶层窗口圆角半径（逻辑像素，与 Win11 系统默认 `DWMWCP_ROUND` 的 8dp 一致）。
const WIN10_FRAME_RADIUS_DP: f64 = 8.0;

/// 按当前 DPI 和最大化状态给 Win10 无边框主窗口裁圆角（最大化时自动恢复直角）。
unsafe fn apply_win10_frame_round(h: HWND) {
    use windows::Win32::UI::HiDpi::GetDpiForWindow;

    // SAFETY: h 是本进程的存活窗口；SetWindowRgn 成功后区域归系统所有。
    unsafe {
        if IsZoomed(h).as_bool() {
            let _ = SetWindowRgn(h, None, true);
            return;
        }
        let mut rc = RECT::default();
        if GetWindowRect(h, &mut rc).is_err() {
            return;
        }
        let w = rc.right - rc.left;
        let hh = rc.bottom - rc.top;
        if w <= 0 || hh <= 0 {
            return;
        }
        let dpi = GetDpiForWindow(h);
        let scale = if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 };
        let r = (WIN10_FRAME_RADIUS_DP * scale).round().max(1.0) as i32;
        let d = r * 2;
        let rgn = CreateRoundRectRgn(0, 0, w + 1, hh + 1, d, d);
        if SetWindowRgn(h, Some(rgn), true) == 0 {
            let _ = DeleteObject(rgn.into());
        }
    }
}

unsafe extern "system" fn win10_round_proc(
    h: HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    id: usize,
    _data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{WM_DPICHANGED, WM_NCDESTROY, WM_SIZE};

    if msg == WM_NCDESTROY {
        // SAFETY: 窗口销毁前卸载子类。
        unsafe {
            let _ = RemoveWindowSubclass(h, Some(win10_round_proc), id);
            return DefSubclassProc(h, msg, wparam, lparam);
        }
    }
    // SAFETY: 先让默认过程完成尺寸/DPI 更新，再按最新尺寸更新圆角区域。
    let res = unsafe { DefSubclassProc(h, msg, wparam, lparam) };
    if msg == WM_SIZE || msg == WM_DPICHANGED {
        unsafe { apply_win10_frame_round(h) };
    }
    res
}

fn attach_win10_round_subclass(h: HWND) {
    use windows::Win32::UI::Shell::SetWindowSubclass;

    // SAFETY: 在窗口所在 UI 线程调用；重复挂同一 id 只会更新不会叠加。
    if unsafe { SetWindowSubclass(h, Some(win10_round_proc), WIN10_ROUND_ID, 0) }.as_bool() {
        unsafe { apply_win10_frame_round(h) };
    }
}

fn detach_win10_round_subclass(h: HWND) {
    use windows::Win32::UI::Shell::RemoveWindowSubclass;

    // SAFETY: 在窗口所在 UI 线程调用；若未挂载则无害返回 false。
    let _ = unsafe { RemoveWindowSubclass(h, Some(win10_round_proc), WIN10_ROUND_ID) };
}

/// 窗口圆角：
/// - Win11（Build >= 22000）：使用 `DWMWA_WINDOW_CORNER_PREFERENCE` 系统圆角与原生阴影。
/// - Win10（Build < 22000）：不调用 Win11 专属 DWM 属性（消除 `0x80070057` 参数错误），
///   `rounded == true` 时通过 `WM_SIZE` / `WM_DPICHANGED` 子类自动维护 8dp 圆角区域并在最大化时还原直角。
pub fn set_rounded(window: &WebviewWindow, rounded: bool) {
    let Ok(h) = window.hwnd() else { return };
    if super::system_info::is_win11() {
        let pref: DWM_WINDOW_CORNER_PREFERENCE = if rounded {
            DWMWCP_ROUND
        } else {
            DWMWCP_DONOTROUND
        };
        // SAFETY: h 是存活的 Tauri 窗口；传入的是一个 4 字节枚举值及其大小。
        let result = unsafe {
            DwmSetWindowAttribute(
                h,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                std::ptr::from_ref(&pref).cast(),
                std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
            )
        };
        if let Err(err) = result {
            tracing::debug!(label = window.label(), "设置窗口圆角失败：{err}");
        }
    } else if rounded {
        attach_win10_round_subclass(h);
    } else {
        detach_win10_round_subclass(h);
    }
    if !rounded {
        suppress_nc_frame(h);
    }
}

/// 窗口激活 / 失去激活时（`WM_NCACTIVATE`），系统默认处理会在窗口外沿画一圈老式的 1px 窗框，
/// 直接画进窗口内容里：无边框窗口的客户区就是整个窗口，这圈线就压在面板边上，被窗口区域裁剪后
/// 剩下左、右、下三条白线和圆角（顶上那条落在裁掉的预留区里）。只有窗口改大小重画时才会消失，
/// 所以"有时有一圈白边、拖一下大小就没了"。毛玻璃面板没有窗框，这条消息直接吞掉：
/// 返回 TRUE 让激活照常进行，不交给默认处理去画框。
fn suppress_nc_frame(h: HWND) {
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{WM_NCACTIVATE, WM_NCDESTROY, WM_NCPAINT};

    unsafe extern "system" fn proc(
        h: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        id: usize,
        _data: usize,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            // SAFETY: 窗口销毁前卸载子类。
            unsafe {
                let _ = RemoveWindowSubclass(h, Some(proc), id);
                return DefSubclassProc(h, msg, wparam, lparam);
            }
        }
        if msg == WM_NCACTIVATE {
            return LRESULT(1);
        }
        // 非客户区也不画：窗口区域变了、露出新的一块时系统会来画，画出来是一帧老式标题栏
        if msg == WM_NCPAINT {
            return LRESULT(0);
        }
        // SAFETY: 原样交给下一层窗口过程。
        unsafe { DefSubclassProc(h, msg, wparam, lparam) }
    }
    // SAFETY: 在窗口所在的 UI 线程调用；同一个 id 重复挂只是更新，不会挂两层。
    if !unsafe { SetWindowSubclass(h, Some(proc), 0x4E43, 0) }.as_bool() {
        tracing::debug!("挂窗口子类失败，面板激活时可能画出系统窗框");
    }
}

/// 把窗口裁成圆角矩形（`radius` 物理像素，0 = 不裁）。毛玻璃面板用：系统圆角只有 8px 一档，
/// 用户要别的半径只能自己裁。窗口大小变了要重新裁（`wm::track_glass`）。
pub fn set_round_region(window: &WebviewWindow, radius: u32) {
    let Ok(h) = window.hwnd() else { return };
    let key = h.0 as isize;
    {
        let mut map = ROUND_RADIUS.lock();
        let map = map.get_or_insert_with(HashMap::new);
        if radius == 0 {
            map.remove(&key);
        } else {
            map.insert(key, radius);
        }
    }
    if radius == 0 {
        if let Some(m) = BACKDROP_CLIP_RECT.lock().as_mut() {
            m.remove(&key);
        }
        if let Some(s) = BACKDROP_HIDDEN.lock().as_mut() {
            s.remove(&key);
        }
    } else {
        ensure_cleanup_subclass(h);
    }
    apply_region(h);
}

/// 把窗口限制在一个矩形里（物理像素，相对窗口左上角）：外面的部分不显示、点击直接穿过去。`None` = 整个窗口。
pub fn set_rect_region(window: &WebviewWindow, rect: Option<(i32, i32, i32, i32)>) {
    let Ok(h) = window.hwnd() else { return };
    {
        let mut map = REGION_RECT.lock();
        let map = map.get_or_insert_with(HashMap::new);
        match rect {
            Some(r) => map.insert(h.0 as isize, r),
            None => map.remove(&(h.0 as isize)),
        };
    }
    if rect.is_some() {
        ensure_cleanup_subclass(h);
    }
    apply_region(h);
}

/// 把窗口裁剪为多个物理像素矩形的并集（L 形、多块浮层等）：
/// 区域外 100% 不可见且内核级点击/滚轮穿透，且完全不触碰 WS_EX_LAYERED，规避 Win10 透明 WebView2 变黑问题。
pub fn set_rects_region(window: &WebviewWindow, rects: &[(i32, i32, i32, i32)]) {
    use windows::Win32::Graphics::Gdi::{CombineRgn, RGN_OR};

    let Ok(h) = window.hwnd() else { return };
    // SAFETY: h 是本进程的存活窗口；SetWindowRgn 成功后区域归系统所有，失败时主动释放。
    unsafe {
        if rects.is_empty() {
            let empty = CreateRectRgn(0, 0, 0, 0);
            if SetWindowRgn(h, Some(empty), true) == 0 {
                let _ = DeleteObject(empty.into());
            }
            return;
        }
        let (x0, y0, w0, h0) = rects[0];
        let combined = CreateRectRgn(x0, y0, x0 + w0.max(1), y0 + h0.max(1));
        for &(x, y, w, hh) in &rects[1..] {
            let part = CreateRectRgn(x, y, x + w.max(1), y + hh.max(1));
            let _ = CombineRgn(Some(combined), Some(combined), Some(part), RGN_OR);
            let _ = DeleteObject(part.into());
        }
        if SetWindowRgn(h, Some(combined), true) == 0 {
            let _ = DeleteObject(combined.into());
        }
    }
}

/// 取消正在后台跑的面板滑入/滑出线程（收起窗口时调用，防止旧线程在隐藏后继续改区域/位置）。
pub fn stop_slide() {
    SLIDE_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}

/// 查询 Win32 真实可见性（绕过 tao 内部缓存，能准确发现被 `show_without_activate` 显示但未真正隐藏的浮窗）。
pub fn is_window_visible(window: &WebviewWindow) -> bool {
    let Ok(h) = window.hwnd() else { return false };
    // SAFETY: h 是存活的 Tauri 窗口。
    unsafe { IsWindowVisible(h).as_bool() }
}

/// 强制同步隐藏：同时清除 Win32 `WS_VISIBLE`、同步 tao 内部状态，并清理 Win10 `BACKDROP_HIDDEN` 防止下次弹出被裁成 0×0。
pub fn hide_window(window: &WebviewWindow) {
    if let Ok(h) = window.hwnd() {
        let key = h.0 as isize;
        if let Some(set) = BACKDROP_HIDDEN.lock().as_mut() {
            set.remove(&key);
        }
        // SAFETY: h 是存活的 Tauri 窗口。
        unsafe {
            let _ = ShowWindow(h, SW_HIDE);
        }
    }
    let _ = window.hide();
}

/// 截图收工：藏起来、缩成 1×1、网页内存目标降到 Low。
///
/// 只藏不缩的话 WebView2 还按整屏留着画面缓冲（4K 屏一个遮罩一百多 MB 显存），待机时一直占着；
/// 缩了之后上一张截图的纹理、像素数组还留在 GPU 缓存和 JS 堆里（又是一百多 MB），Low 让它们
/// 马上清掉。网页照常运行（不像 `IsVisible = false` 那样停帧），下次截图前就能先画好。
/// 下次截图 `overlay::arrange` 摆窗口时铺满整屏、`unpark_overlay` 把内存目标调回来。
pub fn park_overlay(window: &WebviewWindow) {
    hide_window(window);
    let _ = window.set_size(tauri::PhysicalSize::new(1, 1));
    super::webview_idle::park_suspend_overlay(window, true);
}

pub fn unpark_overlay(window: &WebviewWindow) {
    super::webview_idle::park_suspend_overlay(window, false);
}

/// 加上 `WS_EX_NOACTIVATE`：点击、显示都不会把它变成前台窗口。
/// WebView2 的页面本来就按屏幕刷新率刷新。
pub fn unlock_frame_rate(_window: &WebviewWindow) {}

/// 允许迷你无边框浮窗（如划词翻译悬浮球）突破 Windows 默认的 `SM_CXMINTRACK`（约 136~204px）最小宽度限制，
/// 避免 `SetWindowPos` 把正方形悬浮球窗口强行拉宽成横向椭圆。
const TINY_WINDOW_MIN_TRACK_ID: usize = 0x544E;

unsafe extern "system" fn allow_tiny_track_proc(
    h: HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    id: usize,
    _data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{MINMAXINFO, WM_GETMINMAXINFO, WM_NCDESTROY};

    if msg == WM_NCDESTROY {
        // SAFETY: 窗口销毁前卸载子类。
        unsafe {
            let _ = RemoveWindowSubclass(h, Some(allow_tiny_track_proc), id);
            return DefSubclassProc(h, msg, wparam, lparam);
        }
    }
    // SAFETY: 先执行默认过程与 tao 过程，再将 ptMinTrackSize 放宽到 1×1，彻底解除 SM_CXMINTRACK 钳制。
    let res = unsafe { DefSubclassProc(h, msg, wparam, lparam) };
    if msg == WM_GETMINMAXINFO && lparam.0 != 0 {
        unsafe {
            let mmi = &mut *(lparam.0 as *mut MINMAXINFO);
            mmi.ptMinTrackSize.x = 1;
            mmi.ptMinTrackSize.y = 1;
        }
        return windows::Win32::Foundation::LRESULT(0);
    }
    res
}

pub fn set_no_activate(window: &WebviewWindow) {
    use windows::Win32::UI::Shell::SetWindowSubclass;

    let Ok(h) = window.hwnd() else { return };
    // SAFETY: h 是存活的 Tauri 窗口；追加 WS_EX_NOACTIVATE 并放宽最小窗口追踪尺寸。
    unsafe {
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        SetWindowLongPtrW(h, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE.0 as isize);
        let _ = SetWindowSubclass(h, Some(allow_tiny_track_proc), TINY_WINDOW_MIN_TRACK_ID, 0);
    }
}

/// 动态切换无焦点浮窗是否允许接管键盘焦点（灵动岛问答 / 快捷输入时临时移除 `WS_EX_NOACTIVATE`）。
pub fn set_window_focusable(window: &WebviewWindow, focusable: bool) {
    use windows::Win32::UI::WindowsAndMessaging::SWP_FRAMECHANGED;

    let Ok(h) = window.hwnd() else { return };
    // SAFETY: h 是存活的 Tauri 窗口；修改 GWL_EXSTYLE 后立即 SWP_FRAMECHANGED 刷新缓存样式。
    unsafe {
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        let next = if focusable {
            ex & !(WS_EX_NOACTIVATE.0 as isize)
        } else {
            ex | (WS_EX_NOACTIVATE.0 as isize)
        };
        if next != ex {
            SetWindowLongPtrW(h, GWL_EXSTYLE, next);
            let _ = SetWindowPos(
                h,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

/// 把键盘焦点可靠交给窗口：
/// Windows 上非前台进程（如从 `WS_EX_NOACTIVATE` 的边缘便签牌组 / 划词按钮点击弹出窗口）
/// 直接调 `window.set_focus()`（底层 `SetForegroundWindow`）常被系统前台锁静默拦截，
/// 导致窗口弹出后未获焦、旋即触发失焦自动收起。先试 `window.set_focus()`，若未成为前台窗口，
/// 则通过 `focus_window`（`AttachThreadInput` + `BringWindowToTop` + `SetForegroundWindow`）
/// 提权激活，再补一次 `window.set_focus()` 让 WebView2 将 DOM 焦点切入页面。
pub fn take_focus(window: &WebviewWindow) -> AppResult<()> {
    let _ = window.set_focus();
    let h = hwnd(native_handle(window)?);
    // SAFETY: GetForegroundWindow 为纯只读查询。
    let is_fg = unsafe { GetForegroundWindow() == h };
    if !is_fg {
        let _ = super::input::focus_window(crate::platform::WindowHandle(handle_of(h)));
        let _ = window.set_focus();
    }
    Ok(())
}

/// 置顶显示但不激活（toast 不能抢走用户正在打字的窗口的焦点）。
pub fn show_without_activate(window: &WebviewWindow) -> AppResult<()> {
    let h = hwnd(native_handle(window)?);
    // SAFETY: h 是存活的 Tauri 窗口。
    unsafe {
        let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
        SetWindowPos(
            h,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        )?;
    }
    Ok(())
}

/// 一次同时改位置和大小（物理像素）。分两次调的话中间会多出一帧"挪了没变大"或"变大了没挪"，
/// 面板展开动画就会跳一下。
pub fn set_bounds(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> AppResult<()> {
    let h = hwnd(native_handle(window)?);
    // SAFETY: h 是存活的 Tauri 窗口。
    unsafe {
        SetWindowPos(
            h,
            None,
            x,
            y,
            width as i32,
            height as i32,
            SWP_NOZORDER | SWP_NOACTIVATE,
        )?;
    }
    Ok(())
}

/// 仅平移窗口位置（物理像素，不触碰尺寸与 Z 序），120Hz 动画/拖拽跟随零重排零闪烁。
pub fn move_window(window: &WebviewWindow, x: i32, y: i32) -> AppResult<()> {
    let h = hwnd(native_handle(window)?);
    // SAFETY: h 是存活的 Tauri 窗口。
    unsafe {
        SetWindowPos(
            h,
            None,
            x,
            y,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        )?;
    }
    Ok(())
}

/// 同上，单位是逻辑像素。
pub fn set_bounds_logical(
    window: &WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> AppResult<()> {
    let s = window.scale_factor()?;
    set_bounds(
        window,
        (x * s).round() as i32,
        (y * s).round() as i32,
        (width * s).round().max(1.0) as u32,
        (height * s).round().max(1.0) as u32,
    )
}

/// 见 `platform::set_overlay_capturable`。
pub fn set_overlay_capturable(window: &WebviewWindow, visible: bool) {
    set_exclude_from_capture(window, !visible);
}

/// 同上，给截图底图窗口（原生窗口，只有句柄）用。
pub fn set_hwnd_capturable(handle: u64, visible: bool) {
    let affinity = if visible {
        WDA_NONE
    } else {
        WDA_EXCLUDEFROMCAPTURE
    };
    // SAFETY: 句柄来自本进程创建的窗口。
    let _ = unsafe { SetWindowDisplayAffinity(hwnd(handle), affinity) };
}

/// 同步 Win32 原生上下文菜单（托盘右键菜单）的深浅色主题。
///
/// 通过 `uxtheme.dll` 序号导出：
/// - `#135` `SetPreferredAppMode`（Win10 1903+）：`None => 1 (AllowDark)`、`Some(true) => 2 (ForceDark)`、`Some(false) => 3 (ForceLight)`；
/// - `#136` `FlushMenuThemes()`：立即刷新菜单主题缓存。
/// 低版本系统或导出不可用时静默安全降级。
pub fn sync_native_menu_theme(dark: Option<bool>) {
    use std::sync::OnceLock;
    use windows::core::{w, PCSTR};
    use windows::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };

    type SetPreferredAppModeFn = unsafe extern "system" fn(i32) -> i32;
    type FlushMenuThemesFn = unsafe extern "system" fn();

    struct UxThemeMenuApi {
        set_mode: Option<SetPreferredAppModeFn>,
        flush: Option<FlushMenuThemesFn>,
    }

    let build = super::system_info::windows_build();
    if build < 17763 {
        return;
    }

    static API: OnceLock<UxThemeMenuApi> = OnceLock::new();
    let api = API.get_or_init(|| {
        // SAFETY: 动态解析 uxtheme.dll 稳定序号导出，缺失时返回 None 安全降级；
        // 模块句柄保留至进程退出以维持 uxtheme 内部 PreferredAppMode 状态。
        unsafe {
            let Ok(hmod) = LoadLibraryExW(w!("uxtheme.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) else {
                return UxThemeMenuApi {
                    set_mode: None,
                    flush: None,
                };
            };
            let set_mode = GetProcAddress(hmod, PCSTR(135usize as *const u8)).map(|p| {
                std::mem::transmute::<unsafe extern "system" fn() -> isize, SetPreferredAppModeFn>(
                    p,
                )
            });
            let flush = GetProcAddress(hmod, PCSTR(136usize as *const u8)).map(|p| {
                std::mem::transmute::<unsafe extern "system" fn() -> isize, FlushMenuThemesFn>(p)
            });
            UxThemeMenuApi { set_mode, flush }
        }
    });

    let arg: i32 = if build >= 18362 {
        match dark {
            None => 1,        // AllowDark
            Some(true) => 2,  // ForceDark
            Some(false) => 3, // ForceLight
        }
    } else {
        i32::from(dark != Some(false)) // Win10 1809 AllowDarkModeForApp(BOOL)
    };

    // SAFETY: 函数指针均来自 uxtheme.dll 对应序号导出。
    unsafe {
        if let Some(set_mode) = api.set_mode {
            let _ = set_mode(arg);
        }
        if let Some(flush) = api.flush {
            flush();
        }
    }
}
