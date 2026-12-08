//! Windows HDR 显示器截屏适配：
//!
//! 开启 Windows HDR 后，DWM 在 16-bit 浮点 scRGB 缓冲里合成桌面（SDR 白色按系统设置里的
//! 「SDR 内容亮度」放大 `sdr_white_level / 1000` 倍，典型值 2.5×～5.0×）。传统 GDI `BitBlt`
//! 会直接把大于 1.0 的线性亮度截断成纯白，造成整屏过曝。
//!
//! 本模块对每块显示器单独检测：
//! 1. 先用 `QueryDisplayConfig` + `DisplayConfigGetDeviceInfo` 在 <1ms 内判断是否开启高级色彩并读取
//!    精确的 `SDRWhiteLevel`（未开启 HDR 的显示器直接返回 `None`，走零 D3D 占用的 GDI 快路径）。
//! 2. 对确认输出 HDR10（`DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020`）的显示器，通过 DXGI 1.5
//!    `IDXGIOutput5::DuplicateOutput1` 捕获真正的 `DXGI_FORMAT_R16G16B16A16_FLOAT` 浮点桌面帧，
//!    用完即释放 D3D11 设备（不常驻显存）。
//! 3. 按 `sdr_white_scale` 归一化，对 `[0, 1]` SDR 区域保持 1:1 精准色彩（白底仍是纯白 `#FFFFFF`），
//!    对 `> 1.0` 的真实 HDR 高光做保色相平滑滚降，再转 IEC 61966-2-1 sRGB 8-bit。

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use image::RgbaImage;
use windows::core::Interface;
use windows::Win32::Devices::Display::{
    DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig,
    DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
    DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL, DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
    DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO,
    DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SDR_WHITE_LEVEL,
    DISPLAYCONFIG_SOURCE_DEVICE_NAME, QDC_ONLY_ACTIVE_PATHS,
};
use windows::Win32::Foundation::{POINT, WIN32_ERROR};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020, DXGI_FORMAT_B8G8R8A8_UNORM,
    DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_MODE_ROTATION, DXGI_MODE_ROTATION_ROTATE180,
    DXGI_MODE_ROTATION_ROTATE270, DXGI_MODE_ROTATION_ROTATE90,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput, IDXGIOutput5, IDXGIOutput6,
    IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromPoint, MONITORINFOEXW, MONITOR_DEFAULTTONULL,
};

use crate::platform::PhysicalRect;

#[derive(Clone, Debug)]
pub struct DisplayHdrState {
    pub device_name: String,
    pub advanced_color_enabled: bool,
    /// `SDRWhiteLevel` 原始值（单位为 80 nits 的千分之一；如 3000 = 240 nits = scRGB 3.0）
    pub sdr_white_raw: u32,
}

impl DisplayHdrState {
    /// scRGB 浮点缓冲里 SDR 纯白（sRGB 1.0）对应的线性倍数。
    pub fn sdr_white_scale(&self) -> f32 {
        if self.sdr_white_raw == 0 {
            return 1.0;
        }
        (self.sdr_white_raw as f32 / 1000.0).clamp(1.0, 20.0)
    }
}

fn wide_to_string(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

/// 枚举当前所有活动显示器的高级色彩（HDR）状态与系统 SDR 白电平。
pub fn query_all_display_hdr() -> Vec<DisplayHdrState> {
    let mut num_paths = 0u32;
    let mut num_modes = 0u32;
    // SAFETY: 标准 DisplayConfig 两段式缓冲查询。
    unsafe {
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut num_paths, &mut num_modes)
            != WIN32_ERROR(0)
            || num_paths == 0
        {
            return Vec::new();
        }
        let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); num_paths as usize];
        let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); num_modes as usize];
        if QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut num_paths,
            paths.as_mut_ptr(),
            &mut num_modes,
            modes.as_mut_ptr(),
            None,
        ) != WIN32_ERROR(0)
        {
            return Vec::new();
        }
        paths.truncate(num_paths as usize);

        let mut out = Vec::with_capacity(paths.len());
        for path in &paths {
            let mut src_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                    size: std::mem::size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                    adapterId: path.sourceInfo.adapterId,
                    id: path.sourceInfo.id,
                },
                ..Default::default()
            };
            if DisplayConfigGetDeviceInfo(&mut src_name.header) != 0 {
                continue;
            }
            let device_name = wide_to_string(&src_name.viewGdiDeviceName);

            let mut color_info = DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
                    size: std::mem::size_of::<DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO>() as u32,
                    adapterId: path.targetInfo.adapterId,
                    id: path.targetInfo.id,
                },
                ..Default::default()
            };
            let color_ok = DisplayConfigGetDeviceInfo(&mut color_info.header) == 0;
            let advanced_color_enabled = if color_ok {
                // bit 1 = advancedColorEnabled
                (color_info.Anonymous.value & 0x2) != 0
            } else {
                false
            };

            let mut sdr_info = DISPLAYCONFIG_SDR_WHITE_LEVEL {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL,
                    size: std::mem::size_of::<DISPLAYCONFIG_SDR_WHITE_LEVEL>() as u32,
                    adapterId: path.targetInfo.adapterId,
                    id: path.targetInfo.id,
                },
                ..Default::default()
            };
            let sdr_white_raw = if DisplayConfigGetDeviceInfo(&mut sdr_info.header) == 0 {
                sdr_info.SDRWhiteLevel
            } else {
                1000
            };

            out.push(DisplayHdrState {
                device_name,
                advanced_color_enabled,
                sdr_white_raw,
            });
        }
        out
    }
}

fn monitor_device_name(bounds: PhysicalRect) -> Option<String> {
    let pt = POINT {
        x: bounds.x + (bounds.width as i32 / 2).max(1),
        y: bounds.y + (bounds.height as i32 / 2).max(1),
    };
    // SAFETY: 纯查询，按文档填写 cbSize。
    unsafe {
        let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONULL);
        if hmon.is_invalid() {
            return None;
        }
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if !GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _).as_bool() {
            return None;
        }
        Some(wide_to_string(&info.szDevice))
    }
}

/// 若 `bounds` 对应的显示器开启了 Windows HDR，则使用 DXGI 1.5 16-bit 浮点抓屏并做 SDR 白电平色调映射；
/// 非 HDR 显示器返回 `Ok(None)`（交给调用方继续走极速零显存的 GDI `BitBlt`）。
pub fn try_capture_hdr(bounds: PhysicalRect) -> windows::core::Result<Option<RgbaImage>> {
    let Some(dev_name) = monitor_device_name(bounds) else {
        return Ok(None);
    };
    let hdr_state = query_all_display_hdr()
        .into_iter()
        .find(|s| s.device_name.eq_ignore_ascii_case(&dev_name));
    let Some(state) = hdr_state else {
        return Ok(None);
    };
    if !state.advanced_color_enabled {
        return Ok(None);
    }

    let sdr_raw = state.sdr_white_raw;
    let sdr_scale = state.sdr_white_scale();
    capture_dxgi_hdr(&dev_name, bounds, sdr_raw, sdr_scale)
}

fn find_dxgi_output(
    dev_name: &str,
    bounds: PhysicalRect,
) -> windows::core::Result<Option<(IDXGIAdapter1, IDXGIOutput)>> {
    // SAFETY: 纯 DXGI 枚举，COM 对象由 windows-rs 自动 Release。
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
        let mut ai = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(ai) {
            ai += 1;
            let mut oi = 0u32;
            while let Ok(output) = adapter.EnumOutputs(oi) {
                oi += 1;
                let Ok(desc) = output.GetDesc() else {
                    continue;
                };
                let name = wide_to_string(&desc.DeviceName);
                let r = desc.DesktopCoordinates;
                let rect_matches = r.left == bounds.x
                    && r.top == bounds.y
                    && (r.right - r.left) == bounds.width as i32
                    && (r.bottom - r.top) == bounds.height as i32;
                if name.eq_ignore_ascii_case(dev_name) || rect_matches {
                    return Ok(Some((adapter, output)));
                }
            }
        }
    }
    Ok(None)
}

fn capture_dxgi_hdr(
    dev_name: &str,
    bounds: PhysicalRect,
    sdr_white_raw: u32,
    sdr_white_scale: f32,
) -> windows::core::Result<Option<RgbaImage>> {
    let t_total = Instant::now();
    let Some((adapter, output)) = find_dxgi_output(dev_name, bounds)? else {
        return Ok(None);
    };

    // 用 IDXGIOutput6 二次确认色彩空间确实是 HDR10（避免把 Windows 11 24H2 的纯 SDR 自动色彩管理 ACM 误判为 HDR）
    if let Ok(output6) = output.cast::<IDXGIOutput6>() {
        // SAFETY: 纯查询。
        if let Ok(desc1) = unsafe { output6.GetDesc1() } {
            if desc1.ColorSpace != DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020
                && sdr_white_scale <= 1.05
            {
                return Ok(None);
            }
        }
    }

    let output5: IDXGIOutput5 = output.cast()?;

    // SAFETY: 临时创建 D3D11 设备与桌面复制会话，函数返回时全部自动释放，不常驻显存。
    unsafe {
        let t_dev = Instant::now();
        let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        D3D11CreateDevice(
            Some(&adapter.cast()?),
            D3D_DRIVER_TYPE_UNKNOWN,
            Default::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            Some(&levels),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
        let device = device.ok_or_else(windows::core::Error::empty)?;
        let context = context.ok_or_else(windows::core::Error::empty)?;
        let device_ms = t_dev.elapsed().as_millis() as u64;

        let t_dupl = Instant::now();
        let formats = [DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_B8G8R8A8_UNORM];
        let dupl: IDXGIOutputDuplication = output5.DuplicateOutput1(&device, 0, &formats)?;
        let dupl_desc = dupl.GetDesc();
        let rotation = dupl_desc.Rotation;
        let dupl_ms = t_dupl.elapsed().as_millis() as u64;

        let t_acq = Instant::now();
        let mut attempts = 0u32;
        let mut best_staging: Option<(ID3D11Texture2D, D3D11_TEXTURE2D_DESC)> = None;
        let mut fmt_id = 0i32;

        for attempt in 0..6 {
            attempts += 1;
            let timeout_ms = if attempt == 0 { 120 } else { 50 };
            let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource: Option<IDXGIResource> = None;
            match dupl.AcquireNextFrame(timeout_ms, &mut frame_info, &mut resource) {
                Ok(()) => {
                    let copied = resource.and_then(|res| {
                        let tex: ID3D11Texture2D = res.cast().ok()?;
                        let mut desc = D3D11_TEXTURE2D_DESC::default();
                        tex.GetDesc(&mut desc);
                        let staging = create_staging(&device, &desc).ok()?;
                        context.CopyResource(&staging, &tex);
                        Some((staging, desc))
                    });
                    let _ = dupl.ReleaseFrame();

                    if let Some((staging, desc)) = copied {
                        fmt_id = desc.Format.0;
                        if frame_info.LastPresentTime != 0 {
                            best_staging = Some((staging, desc));
                            break;
                        }
                        // 首帧 LastPresentTime == 0 时直接单次 Map 顺手检查是否全黑，非黑则原地解码，避免二次 Map
                        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                        if context
                            .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                            .is_ok()
                        {
                            let is_black = looks_all_black_mapped(&mapped, &desc);
                            if !is_black {
                                let t_dec = Instant::now();
                                let decoded_img = decode_mapped(&mapped, &desc, sdr_white_raw, sdr_white_scale);
                                let decode_ms = t_dec.elapsed().as_millis() as u64;
                                context.Unmap(&staging, 0);
                                tracing::debug!(
                                    device = dev_name,
                                    format = fmt_id,
                                    sdr_scale = sdr_white_scale,
                                    attempts,
                                    device_ms,
                                    dupl_ms,
                                    acquire_ms = t_acq.elapsed().as_millis() as u64,
                                    decode_ms,
                                    total_ms = t_total.elapsed().as_millis() as u64,
                                    "HDR DXGI 抓屏完成"
                                );
                                return Ok(decoded_img.map(|i| apply_rotation(i, rotation)));
                            }
                            context.Unmap(&staging, 0);
                        }
                        best_staging = Some((staging, desc));
                    }
                }
                Err(err) if err.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                    if best_staging.is_some() {
                        break;
                    }
                }
                Err(err) => return Err(err),
            }
        }
        let acquire_ms = t_acq.elapsed().as_millis() as u64;

        let Some((staging, desc)) = best_staging else {
            return Ok(None);
        };

        let t_dec = Instant::now();
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        let decoded_img = decode_mapped(&mapped, &desc, sdr_white_raw, sdr_white_scale);
        context.Unmap(&staging, 0);
        let decode_ms = t_dec.elapsed().as_millis() as u64;

        tracing::debug!(
            device = dev_name,
            format = fmt_id,
            sdr_scale = sdr_white_scale,
            attempts,
            device_ms,
            dupl_ms,
            acquire_ms,
            decode_ms,
            total_ms = t_total.elapsed().as_millis() as u64,
            "HDR DXGI 抓屏完成"
        );

        Ok(decoded_img.map(|i| apply_rotation(i, rotation)))
    }
}

unsafe fn create_staging(
    device: &ID3D11Device,
    src: &D3D11_TEXTURE2D_DESC,
) -> windows::core::Result<ID3D11Texture2D> {
    let mut desc = *src;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
    desc.MiscFlags = 0;
    let mut staging: Option<ID3D11Texture2D> = None;
    unsafe {
        device.CreateTexture2D(&desc, None, Some(&mut staging))?;
    }
    staging.ok_or_else(windows::core::Error::empty)
}

/// 在极少数显卡驱动上，DuplicateOutput1 的首帧（LastPresentTime == 0）可能是未初始化的全黑帧；
/// 采样 5×5 网格分布像素快速判断，非黑即直接采用，避免静态桌面白等。
unsafe fn looks_all_black_mapped(
    mapped: &D3D11_MAPPED_SUBRESOURCE,
    desc: &D3D11_TEXTURE2D_DESC,
) -> bool {
    let pitch = mapped.RowPitch as usize;
    let base = mapped.pData as *const u8;
    let w = desc.Width as usize;
    let h = desc.Height as usize;
    let bpp = if desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT {
        8usize
    } else {
        4usize
    };
    for ry in 1..=5 {
        let y = (h * ry) / 6;
        let row = unsafe { std::slice::from_raw_parts(base.add(y * pitch), w * bpp) };
        for rx in 1..=5 {
            let x = (w * rx) / 6;
            let px = &row[x * bpp..x * bpp + bpp];
            let rgb_bytes = if bpp == 8 { &px[..6] } else { &px[..3] };
            if rgb_bytes.iter().any(|&b| b != 0) {
                return false;
            }
        }
    }
    true
}

#[derive(Copy, Clone)]
struct ReadOnlyPtr(*const u8);
impl ReadOnlyPtr {
    #[inline]
    fn as_ptr(self) -> *const u8 {
        self.0
    }
}
// SAFETY: 仅在 `decode_mapped` 的 `std::thread::scope` 内跨线程只读访问已 `Map` 的 staging 缓冲，
// 所有工作线程在 `scope` 返回、`Unmap` 之前必定全部 join。
unsafe impl Send for ReadOnlyPtr {}
unsafe impl Sync for ReadOnlyPtr {}

struct SdrF16Lut {
    sdr_white_raw: u32,
    /// 最大满足 `f16(bits) <= sdr_white_scale` 的非负半精度位模式（<= 0x7BFF）
    max_sdr_bits: u16,
    /// 直接查表：非负 f16 位模式 `0..32768` → 经 SDR 白电平归一化后的精确 sRGB u8（暗部零量化断层）
    table: Box<[u8; 32768]>,
}

fn sdr_f16_lut_for(sdr_white_raw: u32, sdr_white_scale: f32) -> Arc<SdrF16Lut> {
    static CACHE: OnceLock<Mutex<Option<Arc<SdrF16Lut>>>> = OnceLock::new();
    let lock = CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref cached) = *guard {
        if cached.sdr_white_raw == sdr_white_raw {
            return Arc::clone(cached);
        }
    }
    let scale = sdr_white_scale.max(1.0);
    let inv_white = 1.0 / scale;
    let mut table = vec![0u8; 32768];
    let mut max_sdr_bits = 0u16;
    for bits in 0..=0x7BFFu16 {
        let val = f16_bits_to_f32(bits);
        if val <= scale {
            max_sdr_bits = bits;
        }
        table[bits as usize] = linear_to_srgb_exact_u8(val * inv_white);
    }
    // 0x7C00..0x8000 是 +Inf/NaN，保持 0（也不会命中 fast path，因为 > max_sdr_bits）
    let built = Arc::new(SdrF16Lut {
        sdr_white_raw,
        max_sdr_bits,
        table: table.into_boxed_slice().try_into().unwrap(),
    });
    *guard = Some(Arc::clone(&built));
    built
}

#[inline]
fn decode_f16_row(
    src: &[u8],
    dst: &mut [u8],
    sdr_lut: &SdrF16Lut,
    f16_lut: &[f32; 65536],
    inv_white: f32,
) {
    let max_bits = sdr_lut.max_sdr_bits;
    let table = &sdr_lut.table;
    for (d, s) in dst.chunks_exact_mut(4).zip(src.chunks_exact(8)) {
        let rb = u16::from_le_bytes([s[0], s[1]]);
        let gb = u16::from_le_bytes([s[2], s[3]]);
        let bb = u16::from_le_bytes([s[4], s[5]]);
        // 绝大多数桌面像素处于 [0, sdr_white_scale]，非负 f16 按位序严格单调，三次 u16 比较即可直出精确 sRGB
        if rb <= max_bits && gb <= max_bits && bb <= max_bits {
            d[0] = table[rb as usize];
            d[1] = table[gb as usize];
            d[2] = table[bb as usize];
            d[3] = 255;
        } else {
            let r_raw = f16_lut[rb as usize];
            let g_raw = f16_lut[gb as usize];
            let b_raw = f16_lut[bb as usize];
            let (r, g, b) = tonemap_scrgb_pixel(r_raw, g_raw, b_raw, inv_white);
            d[0] = linear_to_srgb_exact_u8(r);
            d[1] = linear_to_srgb_exact_u8(g);
            d[2] = linear_to_srgb_exact_u8(b);
            d[3] = 255;
        }
    }
}

unsafe fn decode_mapped(
    mapped: &D3D11_MAPPED_SUBRESOURCE,
    desc: &D3D11_TEXTURE2D_DESC,
    sdr_white_raw: u32,
    sdr_white_scale: f32,
) -> Option<RgbaImage> {
    let w = desc.Width as usize;
    let h = desc.Height as usize;
    let pitch = mapped.RowPitch as usize;
    let base = ReadOnlyPtr(mapped.pData as *const u8);
    let mut out = vec![0u8; w * h * 4];

    if desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT {
        let sdr_lut = sdr_f16_lut_for(sdr_white_raw, sdr_white_scale);
        let f16_lut = f16_to_f32_lut();
        let inv_white = 1.0 / sdr_white_scale.max(1.0);
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(1, 8))
            .unwrap_or(4)
            .min(h.max(1));
        let rows_per_chunk = h.div_ceil(threads);
        let row_bytes_out = w * 4;
        let row_bytes_in = w * 8;

        std::thread::scope(|scope| {
            for (chunk_idx, dst_chunk) in out.chunks_mut(rows_per_chunk * row_bytes_out).enumerate() {
                let start_y = chunk_idx * rows_per_chunk;
                let sdr_lut_ref = &*sdr_lut;
                scope.spawn(move || {
                    let row_count = dst_chunk.len() / row_bytes_out;
                    for dy in 0..row_count {
                        let y = start_y + dy;
                        // SAFETY: y < h，每行只读 row_bytes_in 字节，落在已 Map 的 staging 纹理内。
                        let src = unsafe {
                            std::slice::from_raw_parts(base.as_ptr().add(y * pitch), row_bytes_in)
                        };
                        let dst = &mut dst_chunk[dy * row_bytes_out..(dy + 1) * row_bytes_out];
                        decode_f16_row(src, dst, sdr_lut_ref, f16_lut, inv_white);
                    }
                });
            }
        });
    } else if desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM {
        for y in 0..h {
            let src = unsafe { std::slice::from_raw_parts(base.0.add(y * pitch), w * 4) };
            let dst = &mut out[y * w * 4..(y + 1) * w * 4];
            crate::imaging::swap_rb_opaque(src, dst);
        }
    } else {
        return None;
    }

    RgbaImage::from_raw(desc.Width, desc.Height, out)
}

fn apply_rotation(img: RgbaImage, rotation: DXGI_MODE_ROTATION) -> RgbaImage {
    if rotation == DXGI_MODE_ROTATION_ROTATE90 {
        image::imageops::rotate270(&img)
    } else if rotation == DXGI_MODE_ROTATION_ROTATE180 {
        image::imageops::rotate180(&img)
    } else if rotation == DXGI_MODE_ROTATION_ROTATE270 {
        image::imageops::rotate90(&img)
    } else {
        img
    }
}

/// 将 scRGB 线性浮点像素归一化到 SDR 空间，并对 `> 1.0` 的真实 HDR 高光做保色相平滑滚降：
/// - 普通 SDR 桌面内容（白底、文字、UI 都在 `[0, 1]`）：零压缩 1:1 还原，不会发灰
/// - 真实 HDR 高光（视频/游戏峰值 `> 1.0`）：保持色相方向柔和向白色滚降，避免单通道截断偏色
#[inline]
pub fn tonemap_scrgb_pixel(r_scrgb: f32, g_scrgb: f32, b_scrgb: f32, inv_sdr_white: f32) -> (f32, f32, f32) {
    let mut r = (r_scrgb * inv_sdr_white).max(0.0);
    let mut g = (g_scrgb * inv_sdr_white).max(0.0);
    let mut b = (b_scrgb * inv_sdr_white).max(0.0);
    let max_c = r.max(g).max(b);
    if max_c > 1.0 {
        let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let inv_max = 1.0 / max_c;
        let nr = r * inv_max;
        let ng = g * inv_max;
        let nb = b * inv_max;
        let over = (max_c - 1.0) / (max_c + 1.0);
        let white_mix = (over * 0.85).min(0.75) * (luma * inv_max).clamp(0.0, 1.0);
        r = nr + (1.0 - nr) * white_mix;
        g = ng + (1.0 - ng) * white_mix;
        b = nb + (1.0 - nb) * white_mix;
    }
    (r, g, b)
}

/// IEEE 754 binary16 (half float) → f32，启动后缓存 65536 项查表，4K 屏转换仅需 ~10ms。
fn f16_to_f32_lut() -> &'static [f32; 65536] {
    static LUT: OnceLock<Box<[f32; 65536]>> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut arr = vec![0.0f32; 65536];
        for i in 0..65536u32 {
            arr[i as usize] = f16_bits_to_f32(i as u16);
        }
        arr.into_boxed_slice().try_into().unwrap()
    })
}

pub fn f16_bits_to_f32(bits: u16) -> f32 {
    let sign = u32::from(bits >> 15) << 31;
    let exp = u32::from((bits >> 10) & 0x1f);
    let mant = u32::from(bits & 0x03ff);
    if exp == 0 {
        if mant == 0 {
            return f32::from_bits(sign);
        }
        // 次正规数
        let mut m = mant;
        let mut e = -14i32;
        while (m & 0x0400) == 0 {
            m <<= 1;
            e -= 1;
        }
        m &= 0x03ff;
        let f_exp = ((e + 127) as u32) << 23;
        return f32::from_bits(sign | f_exp | (m << 13));
    }
    if exp == 31 {
        // Inf / NaN 统一压成 0，避免异常像素污染画面
        return 0.0;
    }
    let f_exp = (exp + (127 - 15)) << 23;
    f32::from_bits(sign | f_exp | (mant << 13))
}

#[inline]
fn linear_to_srgb_exact_u8(linear: f32) -> u8 {
    let c = linear.clamp(0.0, 1.0);
    let srgb = if c <= 0.003_130_8 {
        c * 12.92
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    };
    (srgb * 255.0).round().clamp(0.0, 255.0) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f16_decoder_handles_standard_scrgb_values() {
        assert_eq!(f16_bits_to_f32(0x0000), 0.0);
        assert!((f16_bits_to_f32(0x3C00) - 1.0).abs() < 1e-5); // 1.0 (80 nits)
        assert!((f16_bits_to_f32(0x4200) - 3.0).abs() < 1e-5); // 3.0 (240 nits)
        assert!((f16_bits_to_f32(0x3800) - 0.5).abs() < 1e-5); // 0.5
        assert_eq!(f16_bits_to_f32(0x7C00), 0.0); // +Inf clamped safe
    }

    #[test]
    fn tonemap_preserves_sdr_white_and_rolls_off_hdr_highlights() {
        // 典型 240 nits SDR 白电平（sdr_white_scale = 3.0）
        let inv = 1.0 / 3.0;
        // 1. 普通 SDR 纯白 (3.0, 3.0, 3.0) → 精准还原为 sRGB 255（不过曝、也不发灰）
        let (r, g, b) = tonemap_scrgb_pixel(3.0, 3.0, 3.0, inv);
        assert_eq!(linear_to_srgb_exact_u8(r), 255);
        assert_eq!(linear_to_srgb_exact_u8(g), 255);
        assert_eq!(linear_to_srgb_exact_u8(b), 255);

        // 2. 普通 SDR 18% 中灰 (0.54, 0.54, 0.54) → 精准还原为 linear 0.18 → sRGB 117
        let (r2, g2, b2) = tonemap_scrgb_pixel(0.54, 0.54, 0.54, inv);
        let mid = linear_to_srgb_exact_u8(r2);
        assert!((116..=118).contains(&mid), "mid={mid}");
        assert_eq!(mid, linear_to_srgb_exact_u8(g2));
        assert_eq!(mid, linear_to_srgb_exact_u8(b2));

        // 3. 强 HDR 橙色高光 (9.0, 3.6, 0.6) → 保留 r > g > b 色相，不截断成脏黄
        let (rh, gh, bh) = tonemap_scrgb_pixel(9.0, 3.6, 0.6, inv);
        assert!(rh <= 1.0 && gh <= 1.0 && bh <= 1.0);
        assert!(rh > gh && gh > bh);
    }

    #[test]
    fn fast_sdr_f16_lut_matches_exact_pipeline_including_dark_shadows_and_hdr() {
        // 模拟本机实测参数：276 nits（sdr_white_raw = 3450, scale = 3.45）
        let sdr_raw = 3450u32;
        let sdr_scale = 3.45f32;
        let inv_white = 1.0 / sdr_scale;
        let sdr_lut = sdr_f16_lut_for(sdr_raw, sdr_scale);
        let f16_lut = f16_to_f32_lut();

        // 测试像素：[纯黑, 暗灰#1E1E1E近似, SDR纯白, HDR高光, 负值超色域, +Inf异常]
        let samples: &[(u16, u16, u16)] = &[
            (0x0000, 0x0000, 0x0000), // (0, 0, 0)
            (0x29BA, 0x29BA, 0x29BA), // ~0.04474 -> /3.45 ≈ 0.01297 -> sRGB 30 (#1E1E1E)
            (0x42E6, 0x42E6, 0x42E6), // ~3.45 -> sRGB 255
            (0x4880, 0x4333, 0x38CD), // HDR 橙高光 (9.0, 3.6, 0.6)
            (0xBC00, 0x3C00, 0x0000), // 负值 scRGB (-1.0, 1.0, 0.0)
            (0x7C00, 0x7E00, 0xFC00), // +Inf, NaN, -Inf
        ];

        let mut src = Vec::with_capacity(samples.len() * 8);
        for &(r, g, b) in samples {
            src.extend_from_slice(&r.to_le_bytes());
            src.extend_from_slice(&g.to_le_bytes());
            src.extend_from_slice(&b.to_le_bytes());
            src.extend_from_slice(&0x3C00u16.to_le_bytes()); // alpha = 1.0
        }
        let mut dst = vec![0u8; samples.len() * 4];
        decode_f16_row(&src, &mut dst, &sdr_lut, f16_lut, inv_white);

        for (i, &(rb, gb, bb)) in samples.iter().enumerate() {
            let (er, eg, eb) = tonemap_scrgb_pixel(
                f16_bits_to_f32(rb),
                f16_bits_to_f32(gb),
                f16_bits_to_f32(bb),
                inv_white,
            );
            let exp = [
                linear_to_srgb_exact_u8(er),
                linear_to_srgb_exact_u8(eg),
                linear_to_srgb_exact_u8(eb),
                255,
            ];
            let got = &dst[i * 4..i * 4 + 4];
            assert_eq!(got, &exp, "pixel #{i} mismatch");
        }
        // 特别验证暗灰 #1E1E1E 精准落到 sRGB 30（无暗部量化断层）
        assert_eq!(dst[4], 30);
        // 特别验证 SDR 纯白精准落到 255
        assert_eq!(&dst[8..11], &[255, 255, 255]);
    }

    #[test]
    fn live_query_display_hdr_info() {
        let displays = query_all_display_hdr();
        for d in &displays {
            println!(
                "Display={} hdr_enabled={} sdr_white_raw={} scale={:.2} ({:.0} nits)",
                d.device_name,
                d.advanced_color_enabled,
                d.sdr_white_raw,
                d.sdr_white_scale(),
                d.sdr_white_scale() * 80.0
            );
        }
        assert!(!displays.is_empty());
    }

    #[test]
    #[ignore]
    fn live_hdr_capture_diagnostics() {
        crate::platform::init_process();
        let monitors = super::super::capture::list_monitors().unwrap();
        for m in &monitors {
            println!(
                "Monitor id={:?} name={} bounds={:?} scale={} primary={}",
                m.id, m.name, m.bounds, m.scale_factor, m.is_primary
            );
            let dev = monitor_device_name(m.bounds);
            println!("  monitor_device_name = {:?}", dev);
            if let Some(ref dev_name) = dev {
                match find_dxgi_output(dev_name, m.bounds) {
                    Ok(Some((_adapter, output))) => {
                        if let Ok(o6) = output.cast::<IDXGIOutput6>() {
                            if let Ok(d1) = unsafe { o6.GetDesc1() } {
                                println!(
                                    "  DXGIOutput6: color_space={:?} bpc={} max_lum={:.1} min_lum={:.4} max_full_lum={:.1}",
                                    d1.ColorSpace,
                                    d1.BitsPerColor,
                                    d1.MaxLuminance,
                                    d1.MinLuminance,
                                    d1.MaxFullFrameLuminance
                                );
                            }
                        }
                    }
                    Ok(None) => println!("  DXGIOutput: None"),
                    Err(e) => println!("  DXGIOutput err: {e}"),
                }
            }

            let t0 = std::time::Instant::now();
            match try_capture_hdr(m.bounds) {
                Ok(Some(img)) => {
                    let ms = t0.elapsed().as_millis();
                    let total = (img.width() as usize * img.height() as usize).max(1);
                    let mut sum_luma = 0.0f64;
                    let mut pure_white = 0usize;
                    let mut pure_black = 0usize;
                    for px in img.pixels() {
                        let r = px[0];
                        let g = px[1];
                        let b = px[2];
                        sum_luma += 0.2126 * f64::from(r)
                            + 0.7152 * f64::from(g)
                            + 0.0722 * f64::from(b);
                        if r == 255 && g == 255 && b == 255 {
                            pure_white += 1;
                        } else if r == 0 && g == 0 && b == 0 {
                            pure_black += 1;
                        }
                    }
                    println!(
                        "  HDR CAPTURE OK: {}x{} in {}ms | mean_luma={:.1} pure_white={:.1}% pure_black={:.1}%",
                        img.width(),
                        img.height(),
                        ms,
                        sum_luma / total as f64,
                        pure_white as f64 * 100.0 / total as f64,
                        pure_black as f64 * 100.0 / total as f64
                    );
                    if let Ok(out) = std::env::var("CHENOCR_SMOKE_OUT") {
                        let small = image::imageops::thumbnail(
                            &img,
                            (img.width() / 2).max(1),
                            (img.height() / 2).max(1),
                        );
                        small.save(&out).unwrap();
                        println!("  saved preview to {out}");
                    }
                }
                Ok(None) => println!("  HDR CAPTURE returned Ok(None) (not HDR / skipped)"),
                Err(err) => println!("  HDR CAPTURE ERR: {err:?}"),
            }
        }
    }
}
