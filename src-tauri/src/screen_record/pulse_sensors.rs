//! 时脉（Pulse Timeline）原生系统性能、GPU/显存、网络/磁盘、音频电平与供电传感器。
//!
//! 关键不变式：
//! - **缺失读数严格返回 `None`**（首次基线尚未建立、硬件无电池、设备拔出、PDH 不可用或开关关闭均返回 `None`，绝不以 `0.0` 伪装）；
//! - **麦克风仅读 WASAPI 标量峰值电平**，不开启录音流、不留存任何音频样本；
//! - 全程无 `unwrap` / `expect`，所有失败均优雅降级为 `None`。

use serde::{Deserialize, Serialize};

/// 每类采集器的逐项独立开关配置。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PulseCollectConfig {
    /// 遥测总开关
    pub enabled: bool,
    /// 前台应用与窗口上下文显示/记录联动
    pub activity: bool,
    /// 空闲 / 离开（AFK）检测显示/记录联动
    pub idle: bool,
    /// CPU 与内存采集
    pub cpu_mem: bool,
    /// GPU 占用与显存采集
    pub gpu_vram: bool,
    /// 网络吞吐与磁盘读写采集
    pub net_disk: bool,
    /// 音频输出电平（WASAPI 默认输出设备峰值）
    pub audio_out: bool,
    /// 音频输入 / 麦克风电平（仅读峰值，默认关闭保护隐私）
    pub audio_in: bool,
    /// 正在播放媒体记录（Windows SMTC）
    pub media: bool,
    /// 电池电量与供电状态
    pub battery_power: bool,
}

impl Default for PulseCollectConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            activity: true,
            idle: true,
            cpu_mem: true,
            gpu_vram: true,
            net_disk: true,
            audio_out: true,
            audio_in: false,
            media: true,
            battery_power: true,
        }
    }
}

impl PulseCollectConfig {
    pub fn any_hardware_enabled(&self) -> bool {
        self.enabled
            && (self.cpu_mem
                || self.gpu_vram
                || self.net_disk
                || self.audio_out
                || self.audio_in
                || self.media
                || self.battery_power)
    }
}

/// 单次 2 秒采样快照（每个指标独立 `Option`，确保缺失读数绝不被当作 0）。
#[derive(Clone, Debug, Default)]
pub struct RawTelemetrySample {
    pub ts_ms: i64,
    pub period_ms: i64,
    pub cpu_pct: Option<f64>,
    pub mem_used_mb: Option<f64>,
    pub mem_total_mb: Option<f64>,
    pub gpu_name: Option<String>,
    pub gpu_pct: Option<f64>,
    pub vram_used_mb: Option<f64>,
    pub vram_total_mb: Option<f64>,
    pub net_rx_mbps: Option<f64>,
    pub net_tx_mbps: Option<f64>,
    pub disk_read_mbps: Option<f64>,
    pub disk_write_mbps: Option<f64>,
    pub audio_out_pct: Option<f64>,
    pub audio_in_pct: Option<f64>,
    pub battery_pct: Option<f64>,
    pub power_state: Option<String>,
}

/// 正在播放的媒体观测（用于写入 `sr_media_spans`）。
#[derive(Clone, Debug)]
pub struct MediaObservation {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub app_id: String,
    pub playing: bool,
}

pub fn read_active_media() -> Option<MediaObservation> {
    let snap = crate::island::live::current_media()?;
    if !snap.active || !snap.playing || snap.title.trim().is_empty() {
        return None;
    }
    Some(MediaObservation {
        title: snap.title,
        artist: snap.artist,
        album: snap.album,
        app_id: snap.app_id,
        playing: snap.playing,
    })
}

#[cfg(windows)]
pub use imp::NativeSensorReader;

#[cfg(not(windows))]
#[derive(Default)]
pub struct NativeSensorReader;

#[cfg(not(windows))]
impl NativeSensorReader {
    pub fn reset(&mut self) {}
    pub fn sample(&mut self, _cfg: &PulseCollectConfig, ts_ms: i64, period_ms: i64) -> RawTelemetrySample {
        RawTelemetrySample {
            ts_ms,
            period_ms,
            ..Default::default()
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::time::Instant;

    use windows::core::{w, Interface};
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter3, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
        DXGI_MEMORY_SEGMENT_GROUP_LOCAL, DXGI_QUERY_VIDEO_MEMORY_INFO,
    };
    use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, eRender, EDataFlow, IMMDeviceEnumerator, MMDeviceEnumerator,
    };
    use windows::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIfTable2, MIB_IF_TABLE2};
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhGetFormattedCounterValue, PdhOpenQueryW, PDH_FMT_COUNTERVALUE,
        PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
    };
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::GetSystemTimes;

    use super::{PulseCollectConfig, RawTelemetrySample};

    const MIB: f64 = 1024.0 * 1024.0;

    fn filetime_u64(ft: FILETIME) -> u64 {
        ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
    }

    fn read_cpu_times() -> Option<(u64, u64, u64)> {
        let mut idle = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        // SAFETY: 标准只读 Win32 系统时间查询，输出写入栈上结构体
        unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)).ok()? };
        Some((filetime_u64(idle), filetime_u64(kernel), filetime_u64(user)))
    }

    fn read_memory_mb() -> Option<(f64, f64)> {
        let mut mem = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        // SAFETY: dwLength 已正确初始化
        unsafe { GlobalMemoryStatusEx(&mut mem).ok()? };
        if mem.ullTotalPhys == 0 {
            return None;
        }
        let total_mb = mem.ullTotalPhys as f64 / MIB;
        let used_mb = mem.ullTotalPhys.saturating_sub(mem.ullAvailPhys) as f64 / MIB;
        Some((used_mb, total_mb))
    }

    fn read_net_bytes() -> Option<(u64, u64)> {
        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        // SAFETY: GetIfTable2 分配的内存在函数结束前通过 FreeMibTable 释放
        let status = unsafe { GetIfTable2(&mut table) };
        if status.is_err() || table.is_null() {
            return None;
        }
        let mut rx: u64 = 0;
        let mut tx: u64 = 0;
        // SAFETY: table 非空且 NumEntries 为有效条目数
        unsafe {
            let count = (*table).NumEntries as usize;
            let first = (*table).Table.as_ptr();
            for i in 0..count {
                let row = &*first.add(i);
                if row.OperStatus != IfOperStatusUp || row.Type == 24 || row.Type == 131 {
                    continue;
                }
                // 跳过过滤型虚拟接口避免重复计数
                if (row.InterfaceAndOperStatusFlags._bitfield & 0x02) != 0 {
                    continue;
                }
                rx = rx.saturating_add(row.InOctets);
                tx = tx.saturating_add(row.OutOctets);
            }
            FreeMibTable(table as *const _);
        }
        Some((rx, tx))
    }

    fn read_power_status() -> (Option<f64>, Option<String>) {
        let mut status = SYSTEM_POWER_STATUS::default();
        // SAFETY: 输出写入栈上结构体
        if unsafe { GetSystemPowerStatus(&mut status) }.is_err() {
            return (None, None);
        }
        // BatteryFlag 含 128 = 无电池，255 = 未知；BatteryLifePercent == 255 = 未知
        let has_battery = status.BatteryFlag != 255
            && (status.BatteryFlag & 128) == 0
            && status.BatteryLifePercent <= 100;
        let battery_pct = has_battery.then_some(f64::from(status.BatteryLifePercent));
        let power_state = if has_battery && (status.BatteryFlag & 8) != 0 {
            Some("charging".to_string())
        } else if status.ACLineStatus == 1 {
            Some("ac".to_string())
        } else if status.ACLineStatus == 0 {
            Some("battery".to_string())
        } else {
            None
        };
        (battery_pct, power_state)
    }

    fn read_audio_peak_pct(flow: EDataFlow) -> Option<f64> {
        // SAFETY: COM 已在采样线程初始化；仅获取默认端点的标量峰值接口，不打开捕获流
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
            let device = enumerator.GetDefaultAudioEndpoint(flow, eConsole).ok()?;
            let meter: IAudioMeterInformation = device.Activate(CLSCTX_ALL, None).ok()?;
            let peak = meter.GetPeakValue().ok()?;
            if peak.is_finite() {
                Some((f64::from(peak) * 100.0).clamp(0.0, 100.0))
            } else {
                None
            }
        }
    }

    struct DxgiGpuHandle {
        name: String,
        adapter: IDXGIAdapter3,
        dedicated_total_mb: f64,
    }

    fn open_primary_gpu() -> Option<DxgiGpuHandle> {
        // SAFETY: 只读枚举 DXGI 硬件适配器
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
            let mut best: Option<(u64, DxgiGpuHandle)> = None;
            let mut idx = 0u32;
            while let Ok(adapter1) = factory.EnumAdapters1(idx) {
                idx += 1;
                let Ok(desc) = adapter1.GetDesc1() else {
                    continue;
                };
                if (desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32)) != 0 {
                    continue;
                }
                let Ok(adapter3) = adapter1.cast::<IDXGIAdapter3>() else {
                    continue;
                };
                let nul = desc
                    .Description
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(desc.Description.len());
                let name = String::from_utf16_lossy(&desc.Description[..nul])
                    .trim()
                    .to_string();
                let ded = desc.DedicatedVideoMemory as u64;
                let handle = DxgiGpuHandle {
                    name: if name.is_empty() {
                        "GPU".into()
                    } else {
                        name
                    },
                    adapter: adapter3,
                    dedicated_total_mb: ded as f64 / MIB,
                };
                let replace = match &best {
                    None => true,
                    Some((prev_ded, _)) => ded > *prev_ded,
                };
                if replace {
                    best = Some((ded, handle));
                }
            }
            best.map(|(_, h)| h)
        }
    }

    fn read_vram_mb(gpu: &DxgiGpuHandle) -> Option<(f64, f64)> {
        let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
        // SAFETY: QueryVideoMemoryInfo 只读查询本地显存占用
        unsafe {
            gpu.adapter
                .QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &mut info)
                .ok()?;
        }
        let used = info.CurrentUsage as f64 / MIB;
        let total = if gpu.dedicated_total_mb > 1.0 {
            gpu.dedicated_total_mb
        } else if info.Budget > 0 {
            info.Budget as f64 / MIB
        } else {
            return None;
        };
        Some((used.max(0.0), total))
    }

    struct PdhCounters {
        query: PDH_HQUERY,
        disk_read: Option<PDH_HCOUNTER>,
        disk_write: Option<PDH_HCOUNTER>,
        gpu_engine: Option<PDH_HCOUNTER>,
        primed: bool,
    }

    impl PdhCounters {
        fn open() -> Option<Self> {
            let mut query = PDH_HQUERY::default();
            // SAFETY: PdhOpenQueryW 创建查询句柄，Drop 时配对调用 PdhCloseQuery
            let st = unsafe { PdhOpenQueryW(None, 0, &mut query) };
            if st != 0 {
                return None;
            }
            let add = |path: windows::core::PCWSTR| -> Option<PDH_HCOUNTER> {
                let mut counter = PDH_HCOUNTER::default();
                let res = unsafe { PdhAddEnglishCounterW(query, path, 0, &mut counter) };
                (res == 0).then_some(counter)
            };
            let disk_read = add(w!("\\PhysicalDisk(_Total)\\Disk Read Bytes/sec"));
            let disk_write = add(w!("\\PhysicalDisk(_Total)\\Disk Write Bytes/sec"));
            let gpu_engine = add(w!("\\GPU Engine(*)\\Utilization Percentage"));
            if disk_read.is_none() && disk_write.is_none() && gpu_engine.is_none() {
                unsafe {
                    let _ = PdhCloseQuery(query);
                }
                return None;
            }
            // 首帧基线采集（PDH 速率/占比计数器需要两次采集差值，首帧不输出伪 0）
            let primed = unsafe { PdhCollectQueryData(query) == 0 };
            Some(Self {
                query,
                disk_read,
                disk_write,
                gpu_engine,
                primed,
            })
        }

        fn collect(
            &mut self,
            want_disk: bool,
            want_gpu: bool,
        ) -> (Option<f64>, Option<f64>, Option<f64>) {
            if unsafe { PdhCollectQueryData(self.query) } != 0 {
                return (None, None, None);
            }
            if !self.primed {
                self.primed = true;
                return (None, None, None);
            }
            let read_scalar = |counter: Option<PDH_HCOUNTER>| -> Option<f64> {
                let c = counter?;
                let mut val = PDH_FMT_COUNTERVALUE::default();
                let res = unsafe {
                    PdhGetFormattedCounterValue(c, PDH_FMT_DOUBLE, None, &mut val)
                };
                if res != 0 {
                    return None;
                }
                let d = unsafe { val.Anonymous.doubleValue };
                (d.is_finite() && d >= 0.0).then_some(d)
            };

            let disk_r = if want_disk {
                read_scalar(self.disk_read).map(|b| b / MIB)
            } else {
                None
            };
            let disk_w = if want_disk {
                read_scalar(self.disk_write).map(|b| b / MIB)
            } else {
                None
            };
            let gpu_pct = if want_gpu {
                self.gpu_engine.and_then(read_gpu_engine_pct)
            } else {
                None
            };
            (disk_r, disk_w, gpu_pct)
        }
    }

    impl Drop for PdhCounters {
        fn drop(&mut self) {
            unsafe {
                let _ = PdhCloseQuery(self.query);
            }
        }
    }

    fn read_gpu_engine_pct(counter: PDH_HCOUNTER) -> Option<f64> {
        let mut buf_size = 0u32;
        let mut item_count = 0u32;
        // SAFETY: 首次调用传空缓冲获取所需字节数
        let st = unsafe {
            PdhGetFormattedCounterArrayW(
                counter,
                PDH_FMT_DOUBLE,
                &mut buf_size,
                &mut item_count,
                None,
            )
        };
        if st != PDH_MORE_DATA || buf_size == 0 {
            return None;
        }
        let item_size = std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>().max(1);
        let len_items = (buf_size as usize).div_ceil(item_size);
        let mut buf = vec![PDH_FMT_COUNTERVALUE_ITEM_W::default(); len_items];
        let mut actual_buf = (buf.len() * item_size) as u32;
        let mut actual_count = 0u32;
        let st2 = unsafe {
            PdhGetFormattedCounterArrayW(
                counter,
                PDH_FMT_DOUBLE,
                &mut actual_buf,
                &mut actual_count,
                Some(buf.as_mut_ptr()),
            )
        };
        if st2 != 0 {
            return None;
        }
        // 取各物理 GPU 引擎（3D/Compute/Copy/Video）活跃利用率的峰值上限（更贴近任务管理器总览）
        let mut sum_3d = 0.0f64;
        let mut sum_other = 0.0f64;
        let mut any_valid = false;
        let n = (actual_count as usize).min(buf.len());
        for item in &buf[..n] {
            if item.FmtValue.CStatus != 0 {
                continue;
            }
            let v = unsafe { item.FmtValue.Anonymous.doubleValue };
            if !v.is_finite() || v < 0.0 {
                continue;
            }
            any_valid = true;
            let name = if !item.szName.is_null() {
                unsafe { item.szName.to_string().unwrap_or_default() }
            } else {
                String::new()
            };
            if name.contains("engtype_3D") {
                sum_3d += v;
            } else {
                sum_other = sum_other.max(v);
            }
        }
        any_valid.then_some(sum_3d.max(sum_other).clamp(0.0, 100.0))
    }

    pub struct NativeSensorReader {
        com_ready: bool,
        prev_cpu: Option<(u64, u64, u64)>,
        prev_net: Option<(u64, u64, Instant)>,
        gpu: Option<DxgiGpuHandle>,
        gpu_probed: bool,
        pdh: Option<PdhCounters>,
        pdh_probed: bool,
    }

    impl Default for NativeSensorReader {
        fn default() -> Self {
            Self {
                com_ready: false,
                prev_cpu: None,
                prev_net: None,
                gpu: None,
                gpu_probed: false,
                pdh: None,
                pdh_probed: false,
            }
        }
    }

    impl NativeSensorReader {
        fn ensure_com(&mut self) {
            if !self.com_ready {
                // SAFETY: 采样线程独立 MTA 初始化
                unsafe {
                    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                }
                self.com_ready = true;
            }
        }

        pub fn reset(&mut self) {
            self.prev_cpu = None;
            self.prev_net = None;
            self.pdh = None;
            self.pdh_probed = false;
        }

        pub fn sample(
            &mut self,
            cfg: &PulseCollectConfig,
            ts_ms: i64,
            period_ms: i64,
        ) -> RawTelemetrySample {
            self.ensure_com();
            let mut out = RawTelemetrySample {
                ts_ms,
                period_ms,
                ..Default::default()
            };

            if cfg.cpu_mem {
                let cur_cpu = read_cpu_times();
                out.cpu_pct = match (self.prev_cpu, cur_cpu) {
                    (Some((pi, pk, pu)), Some((ci, ck, cu))) => {
                        let idle = ci.saturating_sub(pi);
                        let total = ck.saturating_sub(pk).saturating_add(cu.saturating_sub(pu));
                        if total > 0 {
                            Some(((1.0 - idle as f64 / total as f64) * 100.0).clamp(0.0, 100.0))
                        } else {
                            None
                        }
                    }
                    _ => None,
                };
                self.prev_cpu = cur_cpu;

                if let Some((used, total)) = read_memory_mb() {
                    out.mem_used_mb = Some(used);
                    out.mem_total_mb = Some(total);
                }
            } else {
                self.prev_cpu = None;
            }

            if cfg.gpu_vram {
                if !self.gpu_probed {
                    self.gpu = open_primary_gpu();
                    self.gpu_probed = true;
                }
                if let Some(gpu) = self.gpu.as_ref() {
                    out.gpu_name = Some(gpu.name.clone());
                    if let Some((used, total)) = read_vram_mb(gpu) {
                        out.vram_used_mb = Some(used);
                        out.vram_total_mb = Some(total);
                    }
                }
            }

            if cfg.net_disk {
                let now = Instant::now();
                let cur_net = read_net_bytes();
                if let (Some((prx, ptx, pat)), Some((crx, ctx))) = (self.prev_net, cur_net) {
                    let secs = now.saturating_duration_since(pat).as_secs_f64();
                    if secs >= 0.25 && crx >= prx && ctx >= ptx {
                        out.net_rx_mbps = Some((crx - prx) as f64 / secs / MIB);
                        out.net_tx_mbps = Some((ctx - ptx) as f64 / secs / MIB);
                    }
                }
                self.prev_net = cur_net.map(|(rx, tx)| (rx, tx, now));
            } else {
                self.prev_net = None;
            }

            if cfg.net_disk || cfg.gpu_vram {
                if !self.pdh_probed {
                    self.pdh = PdhCounters::open();
                    self.pdh_probed = true;
                }
                if let Some(pdh) = self.pdh.as_mut() {
                    let (dr, dw, gp) = pdh.collect(cfg.net_disk, cfg.gpu_vram);
                    out.disk_read_mbps = dr;
                    out.disk_write_mbps = dw;
                    out.gpu_pct = gp;
                }
            } else if self.pdh.is_some() {
                self.pdh = None;
                self.pdh_probed = false;
            }

            if cfg.audio_out {
                out.audio_out_pct = read_audio_peak_pct(eRender);
            }
            if cfg.audio_in {
                out.audio_in_pct = read_audio_peak_pct(eCapture);
            }
            if cfg.battery_power {
                let (bat, pwr) = read_power_status();
                out.battery_pct = bat;
                out.power_state = pwr;
            }

            out
        }
    }
}
