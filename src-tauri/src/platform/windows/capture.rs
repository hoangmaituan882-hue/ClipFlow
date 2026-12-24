//! 抓屏：GDI 从屏幕 DC 拷（见 `grab`）。xcap（Apache-2.0）只用来枚举显示器，录屏用它的 WGC 帧池。
//!
//! xcap 的 `x/y/width/height` 取自 `DEVMODEW`，是**物理像素**，正是我们要的坐标系。
//! 这些访问器每次都会走一遍 `EnumDisplaySettingsW`，所以只枚举一次就组装好 `MonitorInfo`。
//! 工作区（排除任务栏）xcap 不提供，用 `GetMonitorInfoW` 补。

use image::RgbaImage;
use windows::core::{IInspectable, Interface};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
    GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{HMODULE, POINT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BOX,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC;
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
    GetMonitorInfoW, MonitorFromPoint, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    MONITOR_DEFAULTTONULL, SRCCOPY,
};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowDisplayAffinity, IsWindowVisible, SetWindowDisplayAffinity, ShowWindowAsync, SW_HIDE,
    SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE, WINDOW_DISPLAY_AFFINITY,
};
use xcap::Monitor;

use super::util::hwnd;
use crate::error::{AppError, AppResult};
use crate::platform::{MonitorId, MonitorInfo, PhysicalRect, WindowHandle};

/// 屏幕上这一块现在的画面（划词按钮的玻璃珠透过去看到的那块）。
///
/// 只有几十个像素见方，用 GDI 直接从屏幕 DC 拷这一块，不到 1ms；WGC 只能整屏抓，4K 一次 60ms 太重。
/// `below`：上一颗按钮还摆在这儿的话，先把它排除出抓屏（WDA_EXCLUDEFROMCAPTURE 对 GDI 拷屏也生效），
/// 拷完恢复原来的设置，免得旧珠子连同投影被拍进新珠子里。
pub fn patch(rect: PhysicalRect, below: Option<WindowHandle>) -> Option<RgbaImage> {
    if rect.width == 0 || rect.height == 0 {
        return None;
    }
    enum Restore {
        Affinity(windows::Win32::Foundation::HWND, WINDOW_DISPLAY_AFFINITY),
        Hidden(windows::Win32::Foundation::HWND),
    }
    let restore = below.and_then(|w| {
        let h = hwnd(w.0);
        let mut old = 0u32;
        // SAFETY: h 是本进程的按钮窗口；先尝试 WDA_EXCLUDEFROMCAPTURE，Win10 分层穿透窗口返回错误时回退临时隐藏。
        unsafe {
            if GetWindowDisplayAffinity(h, &mut old).is_ok() {
                if old == WDA_EXCLUDEFROMCAPTURE.0 {
                    return None;
                }
                if SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE).is_ok() {
                    // 亲和性在 DWM 合成下一帧才生效
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    return Some(Restore::Affinity(h, WINDOW_DISPLAY_AFFINITY(old)));
                }
            }
            if IsWindowVisible(h).as_bool() {
                let _ = ShowWindowAsync(h, SW_HIDE);
                std::thread::sleep(std::time::Duration::from_millis(20));
                return Some(Restore::Hidden(h));
            }
            None
        }
    });
    let image = grab(rect);
    if let Some(r) = restore {
        // SAFETY: 同上。
        unsafe {
            match r {
                Restore::Affinity(h, old) => {
                    let _ = SetWindowDisplayAffinity(h, old);
                }
                Restore::Hidden(h) => {
                    let _ = ShowWindowAsync(h, SW_SHOWNOACTIVATE);
                }
            }
        }
    }
    match image {
        Ok(image) => Some(image),
        Err(err) => {
            tracing::debug!(?rect, "抓按钮底下的画面失败：{err}");
            None
        }
    }
}

/// 从屏幕 DC 拷出一块（虚拟桌面坐标，物理像素），转成不透明 RGBA。
///
/// 整屏截图也走这里，不用 WGC：WGC 要一个 D3D 设备，xcap 把它放在进程级的静态变量里，
/// 第一次抓屏之后主进程就一直多占 80～170MB（显卡驱动的用户态内存），待机也不释放。
/// GDI 抓 4K 一屏 30ms 左右，比 WGC 慢十来毫秒，画面一样。
fn grab(rect: PhysicalRect) -> windows::core::Result<RgbaImage> {
    let (w, h) = (rect.width as i32, rect.height as i32);
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    // SAFETY: 所有 GDI 对象都在本函数内创建并按相反顺序释放；DIB 是 32 位自上而下，
    // `bits` 指向 w*h*4 字节，在 DeleteObject 之前读完。
    unsafe {
        let screen = GetDC(None);
        let mem = CreateCompatibleDC(Some(screen));
        let mut bits = std::ptr::null_mut();
        let dib = match CreateDIBSection(Some(mem), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(dib) if !bits.is_null() => dib,
            other => {
                let _ = DeleteDC(mem);
                ReleaseDC(None, screen);
                return Err(other.err().unwrap_or_else(windows::core::Error::empty));
            }
        };
        let old = SelectObject(mem, dib.into());
        // 直接拷进 DIB，少一次 GetDIBits 的整屏拷贝。CAPTUREBLT：分层窗口（半透明的浮窗、菜单）也拷进来
        let copied = BitBlt(mem, 0, 0, w, h, Some(screen), rect.x, rect.y, SRCCOPY | CAPTUREBLT);
        let _ = GdiFlush();
        let image = copied.map(|()| {
            let src = std::slice::from_raw_parts(bits.cast::<u8>(), (w * h * 4) as usize);
            // BGRA → RGBA，alpha 没有语义，补成不透明
            let mut dst = vec![0u8; src.len()];
            crate::imaging::swap_rb_opaque(src, &mut dst);
            dst
        });
        SelectObject(mem, old);
        let _ = DeleteObject(dib.into());
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        RgbaImage::from_raw(rect.width, rect.height, image?).ok_or_else(windows::core::Error::empty)
    }
}

pub fn list_monitors() -> AppResult<Vec<MonitorInfo>> {
    Ok(enumerate()?.into_iter().map(|(_, info)| info).collect())
}

pub fn capture_all() -> AppResult<Vec<(MonitorInfo, RgbaImage)>> {
    let monitors = enumerate()?;
    let mut shots = Vec::with_capacity(monitors.len());
    for (_, info) in monitors {
        let image = capture_one(&info)?;
        shots.push((info, image));
    }
    Ok(shots)
}

pub fn capture_monitor(id: MonitorId) -> AppResult<RgbaImage> {
    let (_, info) = enumerate()?
        .into_iter()
        .find(|(_, info)| info.id == id)
        .ok_or_else(|| AppError::Capture(format!("显示器 {id} 已不存在")))?;
    capture_one(&info)
}

pub fn warm_up() {
    let started = std::time::Instant::now();
    // 第一次整屏 BitBlt 要多十几毫秒（DWM 那边准备回读），抓一块屏就够；抓完的图随即释放
    let result = enumerate().and_then(|monitors| {
        let (_, info) = monitors
            .first()
            .ok_or_else(|| AppError::Capture("没有显示器".into()))?;
        capture_one(info).map(|img| img.width())
    });
    match result {
        Ok(_) => tracing::debug!(
            elapsed_ms = started.elapsed().as_millis() as u64,
            "抓屏预热完成"
        ),
        Err(err) => tracing::warn!("抓屏预热失败，首次截图会慢一些：{err}"),
    }
}

/// 主屏排第一，其余按 x 再按 y。前端的显示顺序依赖这个稳定次序。
fn enumerate() -> AppResult<Vec<(Monitor, MonitorInfo)>> {
    let mut monitors = Vec::new();
    for monitor in Monitor::all()? {
        match describe(&monitor) {
            Ok(info) => monitors.push((monitor, info)),
            // 枚举过程中被拔掉的外接屏之类，跳过而不是整体失败
            Err(err) => tracing::warn!("跳过一块无法读取的显示器：{err}"),
        }
    }
    if monitors.is_empty() {
        return Err(AppError::Capture("没有可用的显示器".into()));
    }
    monitors.sort_by(|(_, a), (_, b)| {
        b.is_primary
            .cmp(&a.is_primary)
            .then(a.bounds.x.cmp(&b.bounds.x))
            .then(a.bounds.y.cmp(&b.bounds.y))
    });
    Ok(monitors)
}

/// 连续录屏（GIF / APNG / MP4、长截图用）：
/// - Windows HDR 显示器优先走 DXGI 1.5 16-bit 浮点桌面复制 + SDR 白电平色调映射，
///   既彻底解决 HDR 录制过曝发白，也避免启动 8-bit WGC 捕获路径干扰底层浏览器 MPO 动画。
/// - 普通 SDR 显示器自建 WGC 抓屏会话：新帧来了只记下来，到要用的那一拍才把**录制区域那一块**
///   通过可复用的中转贴图拷回内存并原地转 RGBA、补不透明，避免 xcap 每帧整屏 33MB 回拷导致整机发卡。
pub struct ScreenRecorder(ScreenRecorderImpl);

enum ScreenRecorderImpl {
    Hdr(super::hdr_capture::HdrDxgiRecorder),
    Wgc(WgcRecorder),
}

struct WgcRecorder {
    region: PhysicalRect,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    /// 帧池现在的大小（屏幕分辨率变了要跟着重建）
    pool_size: std::cell::Cell<SizeInt32>,
    winrt_device: IDirect3DDevice,
    arrived: std::sync::Arc<Arrived>,
    /// 最近用过的一帧（`latest` 取走的）：挪录制区域时直接从它拷出新位置，不用等画面变化
    last: Option<Direct3D11CaptureFrame>,
    /// 拷区域用的中转贴图（区域大小变了才重建）
    staging: std::cell::RefCell<Option<(ID3D11Texture2D, u32, u32)>>,
}

/// 系统给的新帧：只留最新的一帧（旧的马上还给帧池），录制线程到点来取
#[derive(Default)]
struct Arrived {
    frame: parking_lot::Mutex<Option<Direct3D11CaptureFrame>>,
    wake: parking_lot::Condvar,
}

/// 帧池几块缓冲：一块给 `Arrived` 存着的最新帧，一块给 `last`，剩下的给系统画下一帧
const POOL_BUFFERS: i32 = 3;

impl WgcRecorder {
    fn open(info: &MonitorInfo, region: PhysicalRect) -> windows::core::Result<Self> {
        let probe = POINT {
            x: info.bounds.x + info.bounds.width as i32 / 2,
            y: info.bounds.y + info.bounds.height as i32 / 2,
        };
        // SAFETY: 纯查询
        let hmon = unsafe { MonitorFromPoint(probe, MONITOR_DEFAULTTONEAREST) };
        let mut device = None;
        let mut context = None;
        // SAFETY: 按文档建一个带 BGRA 支持的硬件设备，出参都给了
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
        }
        let device: ID3D11Device = device.ok_or_else(windows::core::Error::empty)?;
        let context: ID3D11DeviceContext = context.ok_or_else(windows::core::Error::empty)?;
        let dxgi: IDXGIDevice = device.cast()?;
        // SAFETY: dxgi 是刚建的设备
        let winrt_device: IDirect3DDevice =
            unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()?;
        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        // SAFETY: hmon 是系统给的显示器句柄
        let item: GraphicsCaptureItem = unsafe { interop.CreateForMonitor(hmon)? };
        let pool_size = item.Size()?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            POOL_BUFFERS,
            pool_size,
        )?;
        let arrived = std::sync::Arc::new(Arrived::default());
        let sink = std::sync::Arc::downgrade(&arrived);
        pool.FrameArrived(
            &TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
                move |pool, _| {
                    let (Some(pool), Some(arrived)) = (pool.as_ref(), sink.upgrade()) else {
                        return Ok(());
                    };
                    // 只记下来，不拷：拷贝留到录制线程真要用的那一拍
                    if let Ok(frame) = pool.TryGetNextFrame() {
                        if let Some(old) = arrived.frame.lock().replace(frame) {
                            let _ = old.Close();
                        }
                        arrived.wake.notify_all();
                    }
                    Ok(())
                },
            ),
        )?;
        let session = pool.CreateCaptureSession(&item)?;
        // 这几样老系统上没有，设不上不要紧（黄框、鼠标由我们自己画）
        let _ = session.SetIsBorderRequired(false);
        let _ = session.SetIsCursorCaptureEnabled(false);
        session.StartCapture()?;
        Ok(Self {
            region,
            device,
            context,
            pool,
            session,
            pool_size: std::cell::Cell::new(pool_size),
            winrt_device,
            arrived,
            last: None,
            staging: std::cell::RefCell::new(None),
        })
    }

    fn next(&self, timeout: std::time::Duration) -> Option<RgbaImage> {
        let frame = self.wait_frame(std::time::Instant::now() + timeout)?;
        let image = self.copy_region(&frame);
        let _ = frame.Close();
        image
    }

    fn latest(&mut self, deadline: std::time::Instant) -> Option<RgbaImage> {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if !left.is_zero() {
            std::thread::sleep(left);
        }
        let frame = self.arrived.frame.lock().take()?;
        let image = self.copy_region(&frame);
        if let Some(old) = self.last.replace(frame) {
            let _ = old.Close();
        }
        image
    }

    fn set_region(&mut self, region: PhysicalRect) -> Option<RgbaImage> {
        self.region = region;
        self.last.as_ref().and_then(|frame| self.copy_region(frame))
    }

    fn wait_frame(&self, deadline: std::time::Instant) -> Option<Direct3D11CaptureFrame> {
        let mut slot = self.arrived.frame.lock();
        loop {
            if let Some(frame) = slot.take() {
                return Some(frame);
            }
            if self.arrived.wake.wait_until(&mut slot, deadline).timed_out() {
                return slot.take();
            }
        }
    }

    fn copy_region(&self, frame: &Direct3D11CaptureFrame) -> Option<RgbaImage> {
        match self.try_copy_region(frame) {
            Ok(image) => image,
            Err(err) => {
                tracing::debug!("录屏拷帧失败：{err}");
                None
            }
        }
    }

    fn try_copy_region(
        &self,
        frame: &Direct3D11CaptureFrame,
    ) -> windows::core::Result<Option<RgbaImage>> {
        // 屏幕分辨率变了：帧池按新大小重建，这一帧先不用（大小对不上）
        let size = frame.ContentSize()?;
        let pool_size = self.pool_size.get();
        if size.Width != pool_size.Width || size.Height != pool_size.Height {
            self.pool.Recreate(
                &self.winrt_device,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                POOL_BUFFERS,
                size,
            )?;
            self.pool_size.set(size);
            return Ok(None);
        }
        let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        // SAFETY: Surface 背后就是一张 D3D11 贴图
        let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: 查询贴图描述
        unsafe { texture.GetDesc(&mut desc) };
        let bounds = PhysicalRect::new(0, 0, desc.Width, desc.Height);
        let Some(r) = self.region.intersect(&bounds) else {
            return Ok(None);
        };
        let (w, h) = (r.width, r.height);
        let staging = self.staging_for(w, h, desc.Format)?;
        let src_box = D3D11_BOX {
            left: r.x as u32,
            top: r.y as u32,
            front: 0,
            right: r.x as u32 + w,
            bottom: r.y as u32 + h,
            back: 1,
        };
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        // SAFETY: 两张贴图都在本设备上、格式一致；box 在源贴图范围内；Map 完立刻 Unmap
        unsafe {
            self.context.CopySubresourceRegion(
                &staging,
                0,
                0,
                0,
                0,
                &texture,
                0,
                Some(&src_box),
            );
            self.context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        }
        let row = w as usize * 4;
        let mut out = vec![0u8; row * h as usize];
        // SAFETY: Map 成功后 pData 指向 h 行、每行 RowPitch 字节的可读内存
        unsafe {
            let src = mapped.pData as *const u8;
            for y in 0..h as usize {
                let line = std::slice::from_raw_parts(src.add(y * mapped.RowPitch as usize), row);
                let dst = &mut out[y * row..(y + 1) * row];
                for (d, s) in dst.chunks_exact_mut(4).zip(line.chunks_exact(4)) {
                    d[0] = s[2];
                    d[1] = s[1];
                    d[2] = s[0];
                    d[3] = 255;
                }
            }
            self.context.Unmap(&staging, 0);
        }
        Ok(RgbaImage::from_raw(w, h, out))
    }

    fn staging_for(
        &self,
        w: u32,
        h: u32,
        format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT,
    ) -> windows::core::Result<ID3D11Texture2D> {
        let mut slot = self.staging.borrow_mut();
        if let Some((tex, sw, sh)) = slot.as_ref() {
            if *sw == w && *sh == h {
                return Ok(tex.clone());
            }
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut tex = None;
        // SAFETY: 按描述建贴图
        unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut tex))? };
        let tex = tex.ok_or_else(windows::core::Error::empty)?;
        *slot = Some((tex.clone(), w, h));
        Ok(tex)
    }
}

impl Drop for WgcRecorder {
    fn drop(&mut self) {
        if let Some(frame) = self.last.take() {
            let _ = frame.Close();
        }
        if let Some(frame) = self.arrived.frame.lock().take() {
            let _ = frame.Close();
        }
        if let Err(err) = self.session.Close().and_then(|()| self.pool.Close()) {
            tracing::debug!("停止录屏失败：{err}");
        }
    }
}

impl ScreenRecorder {
    /// `region`：这块屏里要录的那一块（屏内物理像素）。
    pub fn start(id: MonitorId, region: PhysicalRect) -> AppResult<Self> {
        let (_, info) = enumerate()?
            .into_iter()
            .find(|(_, info)| info.id == id)
            .ok_or_else(|| AppError::Capture(format!("显示器 {id} 已不存在")))?;
        match super::hdr_capture::HdrDxgiRecorder::try_start(info.bounds, region) {
            Ok(Some(hdr)) => {
                tracing::info!(monitor = %info.name, "HDR 录屏启用 DXGI 1.5 浮点捕获");
                return Ok(Self(ScreenRecorderImpl::Hdr(hdr)));
            }
            Ok(None) => {}
            Err(err) => {
                tracing::warn!(monitor = %info.name, "HDR DXGI 录屏启动失败，回退 WGC：{err}");
            }
        }
        let wgc = WgcRecorder::open(&info, region)
            .map_err(|err| AppError::Capture(format!("开始录屏失败：{err}")))?;
        Ok(Self(ScreenRecorderImpl::Wgc(wgc)))
    }

    /// 录制中拖移动把手时原地更新选区，无需销毁重建底层采集会话；SDR WGC 可直接从上一帧拷出新位置。
    pub fn set_region(
        &mut self,
        _id: MonitorId,
        region: PhysicalRect,
    ) -> AppResult<Option<RgbaImage>> {
        match &mut self.0 {
            ScreenRecorderImpl::Hdr(hdr) => {
                hdr.set_region(region);
                Ok(None)
            }
            ScreenRecorderImpl::Wgc(wgc) => Ok(wgc.set_region(region)),
        }
    }

    /// 取一帧新画面（只有 `region` 那一块，不透明 RGBA）。画面没变化时等到超时返回 None。
    pub fn next(&self, timeout: std::time::Duration) -> Option<RgbaImage> {
        match &self.0 {
            ScreenRecorderImpl::Hdr(hdr) => hdr.next(timeout),
            ScreenRecorderImpl::Wgc(wgc) => wgc.next(timeout),
        }
    }

    /// 等到 `deadline`，取这期间最新的一帧画面（录制一拍只要一帧）。这期间画面没变化返回 None。
    pub fn latest(&mut self, deadline: std::time::Instant) -> Option<RgbaImage> {
        match &mut self.0 {
            ScreenRecorderImpl::Hdr(hdr) => {
                let wait = deadline.saturating_duration_since(std::time::Instant::now());
                hdr.next(wait.max(std::time::Duration::from_millis(1)))
            }
            ScreenRecorderImpl::Wgc(wgc) => wgc.latest(deadline),
        }
    }
}

/// 抓一整块显示器：开启了 Windows HDR 的屏幕优先走 DXGI 1.5 16-bit 浮点捕获 + SDR 白电平色调映射
/// （彻底解决 HDR 过曝发白）；未开启 HDR 的屏幕继续走零 D3D 占用的极速 GDI `BitBlt`。
fn capture_one(info: &MonitorInfo) -> AppResult<RgbaImage> {
    match super::hdr_capture::try_capture_hdr(info.bounds) {
        Ok(Some(img)) => return Ok(img),
        Ok(None) => {}
        Err(err) => {
            tracing::warn!(monitor = %info.name, "HDR DXGI 抓屏失败，回退 GDI：{err}");
        }
    }
    grab(info.bounds).map_err(|err| AppError::Capture(format!("抓屏失败：{err}")))
}

fn describe(monitor: &Monitor) -> AppResult<MonitorInfo> {
    let bounds = PhysicalRect::new(
        monitor.x()?,
        monitor.y()?,
        monitor.width()?,
        monitor.height()?,
    );
    Ok(MonitorInfo {
        id: MonitorId(u64::from(monitor.id()?)),
        name: monitor.name().unwrap_or_else(|_| "显示器".to_owned()),
        work_area: work_area(&bounds).unwrap_or(bounds),
        bounds,
        scale_factor: f64::from(monitor.scale_factor()?),
        is_primary: monitor.is_primary()?,
    })
}

fn work_area(bounds: &PhysicalRect) -> Option<PhysicalRect> {
    let probe = POINT {
        x: bounds.x + 1,
        y: bounds.y + 1,
    };
    // SAFETY: 纯查询，结构体按文档初始化了 cbSize。
    unsafe {
        let hmon = MonitorFromPoint(probe, MONITOR_DEFAULTTONULL);
        if hmon.is_invalid() {
            return None;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut info).as_bool() {
            return None;
        }
        let r = info.rcWork;
        Some(PhysicalRect::new(
            r.left,
            r.top,
            (r.right - r.left).max(0) as u32,
            (r.bottom - r.top).max(0) as u32,
        ))
    }
}

#[cfg(test)]
mod tests {
    /// 真机烟雾测试：需要物理显示器，默认忽略。
    /// `cargo test -- --ignored --nocapture` 打印各屏几何、缩放与抓屏耗时。
    /// 把抓到的画面存成 PNG 人眼看：`CHENOCR_SMOKE_OUT=路径 cargo test -- --ignored smoke_save`
    #[test]
    #[ignore]
    fn smoke_save() {
        crate::platform::init_process();
        let out = std::env::var("CHENOCR_SMOKE_OUT").unwrap();
        let shots = super::capture_all().unwrap();
        let (_, img) = &shots[0];
        let small = image::imageops::thumbnail(img, img.width() / 4, img.height() / 4);
        small.save(&out).unwrap();
        println!("saved {out}");
    }


    #[test]
    #[ignore]
    fn smoke_capture_all() {
        crate::platform::init_process();
        for _ in 0..3 {
            let started = std::time::Instant::now();
            let shots = super::capture_all().unwrap();
            for (info, img) in &shots {
                println!(
                    "{} {:?} scale={} img={}x{} work={:?}",
                    info.name,
                    info.bounds,
                    info.scale_factor,
                    img.width(),
                    img.height(),
                    info.work_area
                );
            }
            println!("capture_all {}ms", started.elapsed().as_millis());
        }
    }
}
