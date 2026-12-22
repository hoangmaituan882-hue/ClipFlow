//! 时脉（Pulse Timeline）原生系统性能、GPU/显存、网络/磁盘、音频电平与供电传感器。
//!
//! 关键不变式：
//! - **缺失读数严格返回 `None`**（首次基线尚未建立、硬件无电池、设备拔出、PDH 不可用或开关关闭均返回 `None`，绝不以 `0.0` 伪装）；
//! - **麦克风仅读 WASAPI 标量峰值电平**，不开启录音流、不留存任何音频样本；
//! - 全程无 `unwrap` / `expect`，所有失败均优雅降级为 `None`。

use std::collections::HashMap;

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
    /// 2 秒原始遥测与媒体轨保留天数（0 = 默认不自动清理，按 D3 仅由用户显式设定后才定期清理；有效范围 0..=365，P2-03）
    pub raw_retention_days: u32,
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
            raw_retention_days: 0,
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

/// 字段级增量更新结构（向后兼容完整 JSON 对象），在后端 DB 锁内与最新持久化配置合并，
/// 彻底杜绝主窗与独立设置窗并发修改不同轨道开关时相互覆盖（Item 5 / B4）。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PulseCollectConfigPatch {
    pub enabled: Option<bool>,
    pub activity: Option<bool>,
    pub idle: Option<bool>,
    pub cpu_mem: Option<bool>,
    pub gpu_vram: Option<bool>,
    pub net_disk: Option<bool>,
    pub audio_out: Option<bool>,
    pub audio_in: Option<bool>,
    pub media: Option<bool>,
    pub battery_power: Option<bool>,
    pub raw_retention_days: Option<u32>,
}

impl PulseCollectConfigPatch {
    pub fn apply_to(&self, base: &PulseCollectConfig) -> PulseCollectConfig {
        let mut next = base.clone();
        if let Some(v) = self.enabled {
            next.enabled = v;
        }
        if let Some(v) = self.activity {
            next.activity = v;
        }
        if let Some(v) = self.idle {
            next.idle = v;
        }
        if let Some(v) = self.cpu_mem {
            next.cpu_mem = v;
        }
        if let Some(v) = self.gpu_vram {
            next.gpu_vram = v;
        }
        if let Some(v) = self.net_disk {
            next.net_disk = v;
        }
        if let Some(v) = self.audio_out {
            next.audio_out = v;
        }
        if let Some(v) = self.audio_in {
            next.audio_in = v;
        }
        if let Some(v) = self.media {
            next.media = v;
        }
        if let Some(v) = self.battery_power {
            next.battery_power = v;
        }
        if let Some(v) = self.raw_retention_days {
            next.raw_retention_days = v.min(365);
        }
        next
    }
}

/// 单次 2 秒采样快照（每个指标独立 `Option`，确保缺失读数绝不被当作 0）。
/// 单位说明：内存/显存为二进制 MiB（`1024^2` 字节），网络与磁盘吞吐（`*_mbps` 字段为历史兼容命名）统一为二进制 MiB/s（`1024^2` B/s）。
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

pub const BINARY_MIB: f64 = 1024.0 * 1024.0;

/// COM 初始化结果配对判定（P2-11）：仅 `S_OK` (0) 与 `S_FALSE` (1) 增加了线程 COM 引用计数，必须成对调用 `CoUninitialize`；
/// `RPC_E_CHANGED_MODE` (0x80010106) 或其他失败码绝不得调用 `CoUninitialize`。
#[inline]
pub(crate) fn com_init_requires_uninit(hr: i32) -> bool {
    hr == 0 || hr == 1
}

/// 按网卡 LUID 集合计算网络收发速率（MiB/s），彻底消除新增/断开网卡（如 Wi-Fi/VPN 切换）导致的累计字节跳变尖峰（P2-11）。
/// 仅对前后两次快照均存在且计数器单调非减的共同网卡累加差值；若无共同网卡或间隔不足返回 `None`。
pub(crate) fn compute_net_delta_mib_per_sec(
    prev: &HashMap<u64, (u64, u64)>,
    cur: &HashMap<u64, (u64, u64)>,
    elapsed_secs: f64,
) -> Option<(f64, f64)> {
    if !elapsed_secs.is_finite() || elapsed_secs < 0.25 {
        return None;
    }
    let mut rx_delta: u64 = 0;
    let mut tx_delta: u64 = 0;
    let mut matched = 0usize;
    for (luid, &(crx, ctx)) in cur {
        if let Some(&(prx, ptx)) = prev.get(luid) {
            if crx >= prx && ctx >= ptx {
                rx_delta = rx_delta.saturating_add(crx - prx);
                tx_delta = tx_delta.saturating_add(ctx - ptx);
                matched += 1;
            }
        }
    }
    if matched == 0 {
        return None;
    }
    Some((
        rx_delta as f64 / elapsed_secs / BINARY_MIB,
        tx_delta as f64 / elapsed_secs / BINARY_MIB,
    ))
}

/// PDH 连续失败或连续缺测达到此次数后触发重建/重枚举（生产与单测共用同一常量，R5 / P2-11）。
pub(crate) const PDH_FAIL_REOPEN_THRESHOLD: u8 = 3;

/// Windows PDH 计数器值状态校验：`PDH_CSTATUS_VALID_DATA (0)` 与 `PDH_CSTATUS_NEW_DATA (1)` 均为合法读数（R5）。
#[inline]
pub(crate) fn pdh_cstatus_is_valid(cstatus: u32) -> bool {
    cstatus == 0 || cstatus == 1
}

/// 从 PDH 原始 UTF-16 实例名中零分配提取 `luid_0x..._0x...` 片段，供 2 秒 GPU Engine 零占用去重复用。
#[inline]
fn to_ascii_lower_u16(c: u16) -> u16 {
    if (b'A' as u16..=b'Z' as u16).contains(&c) {
        c + 32
    } else {
        c
    }
}

#[inline]
pub(crate) fn eq_utf16_ascii_ci(a: &[u16], b: &[u16]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .all(|(&x, &y)| to_ascii_lower_u16(x) == to_ascii_lower_u16(y))
}

pub(crate) fn extract_utf16_luid_slice(wide: &[u16]) -> Option<&[u16]> {
    const PREFIX: [u16; 5] = [b'l' as u16, b'u' as u16, b'i' as u16, b'd' as u16, b'_' as u16];
    let pos = (0..=wide.len().saturating_sub(PREFIX.len())).find(|&i| {
        wide[i..i + PREFIX.len()]
            .iter()
            .zip(PREFIX.iter())
            .all(|(&c, &p)| to_ascii_lower_u16(c) == p)
    })?;
    let after_prefix = pos + PREFIX.len();
    let u1_rel = wide[after_prefix..].iter().position(|&c| c == b'_' as u16)?;
    if u1_rel == 0 {
        return None;
    }
    let lo_start = after_prefix + u1_rel + 1;
    let lo_len = wide[lo_start..]
        .iter()
        .position(|&c| c == b'_' as u16)
        .unwrap_or(wide.len() - lo_start);
    if lo_len == 0 {
        return None;
    }
    Some(&wide[pos..lo_start + lo_len])
}

/// 解析 GPU PDH 实例名中的物理适配器 LUID 与引擎类型；无法解析 LUID 返回 `None`（绝不归入共享 `"default"` 跨源混拼，R5）。
fn parse_gpu_instance_luid_and_engtype(name: &str) -> (Option<String>, String) {
    let lower = name.to_ascii_lowercase();
    let luid = if let Some(pos) = lower.find("luid_") {
        let rest = &lower[pos..];
        let mut parts = rest.split('_');
        match (parts.next(), parts.next(), parts.next()) {
            (Some("luid"), Some(hi), Some(lo)) if !hi.is_empty() && !lo.is_empty() => {
                Some(format!("luid_{hi}_{lo}"))
            }
            _ => None,
        }
    } else {
        None
    };
    let engtype = if let Some(pos) = lower.find("engtype_") {
        lower[pos + "engtype_".len()..].to_string()
    } else {
        "other".to_string()
    };
    (luid, engtype)
}

/// 按单张物理 GPU（LUID）同源聚合 PDH GPU Engine 利用率与 Dedicated VRAM 已用显存（P2-11 / Item 7 / R5）：
/// - 无法解析出物理 LUID 的实例直接忽略，绝不归入 `"default"` 跨来源拼接；
/// - 指定 `preferred_luid` 时，两项指标均严格来自该同一张物理卡；该卡缺测时返回 `None`，绝不跨卡回落；
/// - 未指定 `preferred_luid` 时，在同一采样周期内先选定唯一一张物理卡（优先引擎利用率最高卡，次选显存最高卡），
///   随后利用率与已用显存均只取该同一 LUID，杜绝 A 卡利用率配 B 卡显存。
pub(crate) fn aggregate_gpu_adapter_metrics<'a, 'b>(
    engine_samples: impl IntoIterator<Item = (&'a str, f64)>,
    vram_samples: impl IntoIterator<Item = (&'b str, f64)>,
    preferred_luid: Option<&str>,
) -> (Option<f64>, Option<f64>) {
    let mut engine_per_adapter: HashMap<String, HashMap<String, f64>> = HashMap::new();
    for (name, v) in engine_samples {
        if !v.is_finite() || v < 0.0 {
            continue;
        }
        let (Some(luid), engtype) = parse_gpu_instance_luid_and_engtype(name) else {
            continue;
        };
        *engine_per_adapter
            .entry(luid)
            .or_default()
            .entry(engtype)
            .or_insert(0.0) += v;
    }
    let mut engine_peak: HashMap<String, f64> = HashMap::with_capacity(engine_per_adapter.len());
    for (luid, engines) in engine_per_adapter {
        let peak = engines
            .values()
            .copied()
            .fold(0.0f64, f64::max)
            .clamp(0.0, 100.0);
        engine_peak.insert(luid, peak);
    }

    let mut vram_mib_by_luid: HashMap<String, f64> = HashMap::new();
    for (name, bytes) in vram_samples {
        if !bytes.is_finite() || bytes < 0.0 {
            continue;
        }
        let (Some(luid), _) = parse_gpu_instance_luid_and_engtype(name) else {
            continue;
        };
        let mib = bytes / BINARY_MIB;
        let entry = vram_mib_by_luid.entry(luid).or_insert(0.0);
        if mib > *entry {
            *entry = mib;
        }
    }

    if let Some(pref) = preferred_luid {
        let pref_low = pref.to_ascii_lowercase();
        return (
            engine_peak.get(&pref_low).copied(),
            vram_mib_by_luid.get(&pref_low).copied(),
        );
    }

    let chosen_luid = engine_peak
        .iter()
        .max_by(|(la, va), (lb, vb)| va.total_cmp(vb).then_with(|| la.cmp(lb)))
        .map(|(l, _)| l.clone())
        .or_else(|| {
            vram_mib_by_luid
                .iter()
                .max_by(|(la, va), (lb, vb)| va.total_cmp(vb).then_with(|| la.cmp(lb)))
                .map(|(l, _)| l.clone())
        });

    match chosen_luid {
        Some(luid) => (
            engine_peak.get(&luid).copied(),
            vram_mib_by_luid.get(&luid).copied(),
        ),
        None => (None, None),
    }
}

/// 单域（磁盘或 GPU 各自独立）缺测恢复状态机（R5 / P2-11）：
/// - `is_warmup == true` 时为首次 PDH 预热，不计入缺测连败；
/// - 达到 `PDH_FAIL_REOPEN_THRESHOLD` 时仅重置当前域，不影响另一域的健康采样。
pub(crate) fn track_single_domain_missing(
    is_warmup: bool,
    is_missing: bool,
    streak: &mut u8,
    threshold: u8,
) -> bool {
    if is_warmup {
        return false;
    }
    if is_missing {
        *streak = streak.saturating_add(1);
        if *streak >= threshold {
            *streak = 0;
            return true;
        }
    } else {
        *streak = 0;
    }
    false
}

#[cfg(test)]
pub(crate) fn aggregate_gpu_engine_samples<'a>(
    samples: impl IntoIterator<Item = (&'a str, f64)>,
    preferred_luid: Option<&str>,
) -> Option<f64> {
    aggregate_gpu_adapter_metrics(samples, std::iter::empty::<(&str, f64)>(), preferred_luid).0
}

#[cfg(test)]
pub(crate) fn aggregate_gpu_vram_used_mib<'a>(
    samples: impl IntoIterator<Item = (&'a str, f64)>,
    preferred_luid: Option<&str>,
) -> Option<f64> {
    aggregate_gpu_adapter_metrics(std::iter::empty::<(&str, f64)>(), samples, preferred_luid).1
}

/// 判断 PDH 计数器集合是否存在「当前所需计数器缺失」的部分失效，以便在周期到期后自动重建恢复（P2-11）。
#[inline]
pub(crate) fn pdh_has_missing_requested_counter(
    want_disk: bool,
    want_gpu: bool,
    has_disk_read: bool,
    has_disk_write: bool,
    has_gpu_engine: bool,
    has_gpu_vram: bool,
) -> bool {
    (want_disk && (!has_disk_read || !has_disk_write))
        || (want_gpu && (!has_gpu_engine || !has_gpu_vram))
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
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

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
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhGetFormattedCounterValue, PdhOpenQueryW, PDH_FMT_COUNTERVALUE,
        PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
    };
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::GetSystemTimes;

    use super::{
        aggregate_gpu_adapter_metrics, com_init_requires_uninit, compute_net_delta_mib_per_sec,
        eq_utf16_ascii_ci, extract_utf16_luid_slice, pdh_cstatus_is_valid,
        pdh_has_missing_requested_counter, track_single_domain_missing, PulseCollectConfig,
        RawTelemetrySample, BINARY_MIB as MIB, PDH_FAIL_REOPEN_THRESHOLD,
    };

    const SENSOR_RETRY_INTERVAL: Duration = Duration::from_secs(30);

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

    fn read_net_bytes() -> Option<HashMap<u64, (u64, u64)>> {
        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        // SAFETY: GetIfTable2 分配的内存在函数结束前通过 FreeMibTable 释放
        let status = unsafe { GetIfTable2(&mut table) };
        if status.is_err() || table.is_null() {
            return None;
        }
        let mut by_luid: HashMap<u64, (u64, u64)> = HashMap::new();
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
                let luid = row.InterfaceLuid.Value;
                by_luid.insert(luid, (row.InOctets, row.OutOctets));
            }
            FreeMibTable(table as *const _);
        }
        Some(by_luid)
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

    // 旧版无缓存读函数已由 `NativeSensorReader::read_cached_audio_peak` 替代（B3）。

    struct DxgiGpuHandle {
        name: String,
        luid_tag: String,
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
                let luid_tag = format!(
                    "luid_0x{:08x}_0x{:08x}",
                    desc.AdapterLuid.HighPart as u32, desc.AdapterLuid.LowPart
                );
                let handle = DxgiGpuHandle {
                    name: if name.is_empty() {
                        "GPU".into()
                    } else {
                        name
                    },
                    luid_tag,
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

    enum PdhCollectOutcome<T> {
        WarmingUp,
        Ready(T),
        Error,
    }

    fn read_pdh_scalar(counter: Option<PDH_HCOUNTER>) -> Option<f64> {
        let c = counter?;
        let mut val = PDH_FMT_COUNTERVALUE::default();
        let res = unsafe { PdhGetFormattedCounterValue(c, PDH_FMT_DOUBLE, None, &mut val) };
        if res != 0 || !pdh_cstatus_is_valid(val.CStatus) {
            return None;
        }
        let d = unsafe { val.Anonymous.doubleValue };
        (d.is_finite() && d >= 0.0).then_some(d)
    }

    /// 独立磁盘 PDH 查询句柄：与 GPU PDH 解耦，避免 GPU 异常重建拖垮健康的磁盘读写采集（R5）。
    struct DiskPdhCounters {
        query: PDH_HQUERY,
        disk_read: Option<PDH_HCOUNTER>,
        disk_write: Option<PDH_HCOUNTER>,
        primed: bool,
    }

    impl DiskPdhCounters {
        fn open() -> Option<Self> {
            let mut query = PDH_HQUERY::default();
            if unsafe { PdhOpenQueryW(None, 0, &mut query) } != 0 {
                return None;
            }
            let add = |path: windows::core::PCWSTR| -> Option<PDH_HCOUNTER> {
                let mut counter = PDH_HCOUNTER::default();
                let res = unsafe { PdhAddEnglishCounterW(query, path, 0, &mut counter) };
                (res == 0).then_some(counter)
            };
            let disk_read = add(w!("\\PhysicalDisk(_Total)\\Disk Read Bytes/sec"));
            let disk_write = add(w!("\\PhysicalDisk(_Total)\\Disk Write Bytes/sec"));
            if disk_read.is_none() && disk_write.is_none() {
                unsafe {
                    let _ = PdhCloseQuery(query);
                }
                return None;
            }
            let primed = unsafe { PdhCollectQueryData(query) == 0 };
            Some(Self {
                query,
                disk_read,
                disk_write,
                primed,
            })
        }

        fn missing_requested(&self) -> bool {
            pdh_has_missing_requested_counter(
                true,
                false,
                self.disk_read.is_some(),
                self.disk_write.is_some(),
                false,
                false,
            )
        }

        fn collect(&mut self) -> PdhCollectOutcome<(Option<f64>, Option<f64>)> {
            if unsafe { PdhCollectQueryData(self.query) } != 0 {
                return PdhCollectOutcome::Error;
            }
            if !self.primed {
                self.primed = true;
                return PdhCollectOutcome::WarmingUp;
            }
            let disk_r = read_pdh_scalar(self.disk_read).map(|b| b / MIB);
            let disk_w = read_pdh_scalar(self.disk_write).map(|b| b / MIB);
            PdhCollectOutcome::Ready((disk_r, disk_w))
        }
    }

    impl Drop for DiskPdhCounters {
        fn drop(&mut self) {
            unsafe {
                let _ = PdhCloseQuery(self.query);
            }
        }
    }

    /// 独立 GPU PDH 查询句柄（引擎占用 + 整卡 Dedicated VRAM）：与磁盘 PDH 隔离（R5）。
    /// 复用 PDH 原始缓冲与结果容器，避免每 2 秒反复分配 300–500 条引擎字符串。
    struct GpuPdhCounters {
        query: PDH_HQUERY,
        gpu_engine: Option<PDH_HCOUNTER>,
        gpu_vram: Option<PDH_HCOUNTER>,
        primed: bool,
        pdh_buf: Vec<PDH_FMT_COUNTERVALUE_ITEM_W>,
        eng_items: Vec<(String, f64)>,
        vram_items: Vec<(String, f64)>,
    }

    impl GpuPdhCounters {
        fn open() -> Option<Self> {
            let mut query = PDH_HQUERY::default();
            if unsafe { PdhOpenQueryW(None, 0, &mut query) } != 0 {
                return None;
            }
            let add = |path: windows::core::PCWSTR| -> Option<PDH_HCOUNTER> {
                let mut counter = PDH_HCOUNTER::default();
                let res = unsafe { PdhAddEnglishCounterW(query, path, 0, &mut counter) };
                (res == 0).then_some(counter)
            };
            let gpu_engine = add(w!("\\GPU Engine(*)\\Utilization Percentage"));
            let gpu_vram = add(w!("\\GPU Adapter Memory(*)\\Dedicated Usage"));
            if gpu_engine.is_none() && gpu_vram.is_none() {
                unsafe {
                    let _ = PdhCloseQuery(query);
                }
                return None;
            }
            let primed = unsafe { PdhCollectQueryData(query) == 0 };
            Some(Self {
                query,
                gpu_engine,
                gpu_vram,
                primed,
                pdh_buf: Vec::new(),
                eng_items: Vec::new(),
                vram_items: Vec::new(),
            })
        }

        fn missing_requested(&self) -> bool {
            pdh_has_missing_requested_counter(
                false,
                true,
                false,
                false,
                self.gpu_engine.is_some(),
                self.gpu_vram.is_some(),
            )
        }

        fn collect(
            &mut self,
            preferred_gpu_luid: Option<&str>,
        ) -> PdhCollectOutcome<(Option<f64>, Option<f64>)> {
            if unsafe { PdhCollectQueryData(self.query) } != 0 {
                return PdhCollectOutcome::Error;
            }
            if !self.primed {
                self.primed = true;
                return PdhCollectOutcome::WarmingUp;
            }
            self.eng_items.clear();
            if let Some(c) = self.gpu_engine {
                read_pdh_array_items_into(c, &mut self.pdh_buf, &mut self.eng_items, true);
            }
            self.vram_items.clear();
            if let Some(c) = self.gpu_vram {
                read_pdh_array_items_into(c, &mut self.pdh_buf, &mut self.vram_items, false);
            }
            PdhCollectOutcome::Ready(aggregate_gpu_adapter_metrics(
                self.eng_items.iter().map(|(k, v)| (k.as_str(), *v)),
                self.vram_items.iter().map(|(k, v)| (k.as_str(), *v)),
                preferred_gpu_luid,
            ))
        }
    }

    impl Drop for GpuPdhCounters {
        fn drop(&mut self) {
            unsafe {
                let _ = PdhCloseQuery(self.query);
            }
        }
    }

    fn read_pdh_array_items_into(
        counter: PDH_HCOUNTER,
        pdh_buf: &mut Vec<PDH_FMT_COUNTERVALUE_ITEM_W>,
        out: &mut Vec<(String, f64)>,
        dedupe_zero_by_luid: bool,
    ) {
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
            return;
        }
        let item_size = std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>().max(1);
        let len_items = (buf_size as usize).div_ceil(item_size);
        if pdh_buf.len() < len_items {
            pdh_buf.resize(len_items, PDH_FMT_COUNTERVALUE_ITEM_W::default());
        }
        let mut actual_buf = (pdh_buf.len() * item_size) as u32;
        let mut actual_count = 0u32;
        let st2 = unsafe {
            PdhGetFormattedCounterArrayW(
                counter,
                PDH_FMT_DOUBLE,
                &mut actual_buf,
                &mut actual_count,
                Some(pdh_buf.as_mut_ptr()),
            )
        };
        if st2 != 0 {
            return;
        }
        let n = (actual_count as usize).min(pdh_buf.len());
        // 每个物理 LUID 仅保留 1 条 `0.0` 哨兵实例即可维持 `Some(0.0)` 读数，跳过其余 98% 空闲引擎的 UTF-16→String 分配。
        let mut seen_zero_luids: Vec<&[u16]> = Vec::new();
        for item in &pdh_buf[..n] {
            if !pdh_cstatus_is_valid(item.FmtValue.CStatus) {
                continue;
            }
            let v = unsafe { item.FmtValue.Anonymous.doubleValue };
            if !v.is_finite() || v < 0.0 {
                continue;
            }
            if item.szName.is_null() {
                continue;
            }
            // SAFETY: PdhGetFormattedCounterArrayW 填充的以 NUL 结尾的 UTF-16 字符串，位于 pdh_buf 内部直至下次覆写。
            let wide = unsafe { item.szName.as_wide() };
            if dedupe_zero_by_luid && v == 0.0 {
                let Some(luid_slice) = extract_utf16_luid_slice(wide) else {
                    continue;
                };
                if seen_zero_luids
                    .iter()
                    .any(|prev| eq_utf16_ascii_ci(prev, luid_slice))
                {
                    continue;
                }
                seen_zero_luids.push(luid_slice);
            }
            out.push((String::from_utf16_lossy(wide), v));
        }
    }

    pub struct NativeSensorReader {
        com_ready: bool,
        com_should_uninit: bool,
        prev_cpu: Option<(u64, u64, u64)>,
        prev_net: Option<(HashMap<u64, (u64, u64)>, Instant)>,
        gpu: Option<DxgiGpuHandle>,
        gpu_next_retry: Option<Instant>,
        disk_pdh: Option<DiskPdhCounters>,
        disk_pdh_next_retry: Option<Instant>,
        disk_pdh_fail_streak: u8,
        disk_pdh_missing_streak: u8,
        gpu_pdh: Option<GpuPdhCounters>,
        gpu_pdh_next_retry: Option<Instant>,
        gpu_pdh_fail_streak: u8,
        gpu_pdh_missing_streak: u8,
        /// 复用持久 WASAPI 枚举器与标量峰值接口，避免每 2 秒重复 `CoCreateInstance` + `Activate`（B3）
        audio_enumerator: Option<IMMDeviceEnumerator>,
        audio_out_meter: Option<IAudioMeterInformation>,
        audio_in_meter: Option<IAudioMeterInformation>,
        audio_out_bound_at: Option<Instant>,
        audio_in_bound_at: Option<Instant>,
        seen_audio_device_gen: u64,
    }

    impl Default for NativeSensorReader {
        fn default() -> Self {
            Self {
                com_ready: false,
                com_should_uninit: false,
                prev_cpu: None,
                prev_net: None,
                gpu: None,
                gpu_next_retry: None,
                disk_pdh: None,
                disk_pdh_next_retry: None,
                disk_pdh_fail_streak: 0,
                disk_pdh_missing_streak: 0,
                gpu_pdh: None,
                gpu_pdh_next_retry: None,
                gpu_pdh_fail_streak: 0,
                gpu_pdh_missing_streak: 0,
                audio_enumerator: None,
                audio_out_meter: None,
                audio_in_meter: None,
                audio_out_bound_at: None,
                audio_in_bound_at: None,
                seen_audio_device_gen: 0,
            }
        }
    }

    impl Drop for NativeSensorReader {
        fn drop(&mut self) {
            // 先释放持有 COM 接口的 DXGI/WASAPI 对象，再按初始化结果成对调用 CoUninitialize（P2-11 / B3）
            self.audio_out_meter = None;
            self.audio_in_meter = None;
            self.audio_enumerator = None;
            self.gpu = None;
            self.disk_pdh = None;
            self.gpu_pdh = None;
            if self.com_should_uninit {
                unsafe {
                    CoUninitialize();
                }
                self.com_should_uninit = false;
            }
        }
    }

    impl NativeSensorReader {
        fn read_cached_audio_peak(&mut self, flow: EDataFlow) -> Option<f64> {
            // 感知默认音频设备热切换（OnDefaultDeviceChanged）时立即失效旧代理，避免继续读旧扬声器/麦克风（B3）
            let cur_dev_gen = crate::island::live::default_audio_device_gen();
            if cur_dev_gen != self.seen_audio_device_gen {
                self.seen_audio_device_gen = cur_dev_gen;
                self.audio_out_meter = None;
                self.audio_in_meter = None;
                self.audio_out_bound_at = None;
                self.audio_in_bound_at = None;
            }
            // 输出电平优先复用灵动岛 500ms 内已采样的真实 WASAPI 峰值，零重复 COM 调用（B3）
            if flow == eRender {
                if let Some(shared_peak) =
                    crate::island::live::recent_output_audio_peak(Duration::from_millis(500))
                {
                    return Some((f64::from(shared_peak) * 100.0).clamp(0.0, 100.0));
                }
            }
            // SAFETY: COM 已在采样线程初始化；仅激活并复用默认端点的标量峰值接口，不打开捕获流。
            // 每 15 秒亦做一次轻量兜底重绑，防止用户关闭灵动岛时未收到 OnDefaultDeviceChanged 回调。
            unsafe {
                if self.audio_enumerator.is_none() {
                    self.audio_enumerator =
                        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok();
                }
                let (meter_slot, bound_at_slot) = if flow == eRender {
                    (&mut self.audio_out_meter, &mut self.audio_out_bound_at)
                } else {
                    (&mut self.audio_in_meter, &mut self.audio_in_bound_at)
                };
                if bound_at_slot.is_some_and(|t| t.elapsed() >= Duration::from_secs(15)) {
                    *meter_slot = None;
                    *bound_at_slot = None;
                }
                if meter_slot.is_none() {
                    if let Some(ref enumerator) = self.audio_enumerator {
                        if let Ok(device) = enumerator.GetDefaultAudioEndpoint(flow, eConsole) {
                            *meter_slot = device.Activate(CLSCTX_ALL, None).ok();
                            if meter_slot.is_some() {
                                *bound_at_slot = Some(Instant::now());
                            }
                        }
                    }
                }
                if let Some(ref meter) = meter_slot {
                    match meter.GetPeakValue() {
                        Ok(peak) if peak.is_finite() => {
                            return Some((f64::from(peak) * 100.0).clamp(0.0, 100.0));
                        }
                        _ => {
                            // 设备拔插或失效：释放旧代理，下次采样自动重新绑定
                            *meter_slot = None;
                            *bound_at_slot = None;
                        }
                    }
                }
            }
            None
        }
        fn ensure_com(&mut self) {
            if !self.com_ready {
                // SAFETY: 采样线程独立 MTA 初始化，仅在返回 S_OK / S_FALSE 时记录需要配对释放
                let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                self.com_should_uninit = com_init_requires_uninit(hr.0);
                self.com_ready = true;
            }
        }

        pub fn reset(&mut self) {
            self.prev_cpu = None;
            self.prev_net = None;
            self.gpu = None;
            self.gpu_next_retry = None;
            self.disk_pdh = None;
            self.disk_pdh_next_retry = None;
            self.disk_pdh_fail_streak = 0;
            self.disk_pdh_missing_streak = 0;
            self.gpu_pdh = None;
            self.gpu_pdh_next_retry = None;
            self.gpu_pdh_fail_streak = 0;
            self.gpu_pdh_missing_streak = 0;
            self.audio_out_meter = None;
            self.audio_in_meter = None;
            self.audio_out_bound_at = None;
            self.audio_in_bound_at = None;
        }

        pub fn sample(
            &mut self,
            cfg: &PulseCollectConfig,
            ts_ms: i64,
            period_ms: i64,
        ) -> RawTelemetrySample {
            self.ensure_com();
            let now = Instant::now();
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
                if self.gpu.is_none()
                    && self.gpu_next_retry.is_none_or(|deadline| now >= deadline)
                {
                    self.gpu = open_primary_gpu();
                    self.gpu_next_retry = if self.gpu.is_none() {
                        Some(now + SENSOR_RETRY_INTERVAL)
                    } else {
                        None
                    };
                }
                if let Some(gpu) = self.gpu.as_ref() {
                    // 每次采样都通过 QueryVideoMemoryInfo 探测 DXGI 适配器存活状态（设备热拔插/驱动重置时立刻感知并重新枚举，Item 7）
                    if let Some((_, budget_total)) = read_vram_mb(gpu) {
                        out.gpu_name = Some(gpu.name.clone());
                        out.vram_total_mb = Some(if gpu.dedicated_total_mb > 1.0 {
                            gpu.dedicated_total_mb
                        } else {
                            budget_total
                        });
                    } else {
                        self.gpu = None;
                        self.gpu_next_retry = Some(now + SENSOR_RETRY_INTERVAL);
                    }
                }
            }

            if cfg.net_disk {
                let cur_net = read_net_bytes();
                if let (Some((ref prev_map, pat)), Some(ref cur_map)) =
                    (&self.prev_net, &cur_net)
                {
                    let secs = now.saturating_duration_since(*pat).as_secs_f64();
                    if let Some((rx, tx)) = compute_net_delta_mib_per_sec(prev_map, cur_map, secs) {
                        out.net_rx_mbps = Some(rx);
                        out.net_tx_mbps = Some(tx);
                    }
                }
                self.prev_net = cur_net.map(|m| (m, now));
            } else {
                self.prev_net = None;
            }

            // 独立磁盘 PDH 查询：不受 GPU 异常或重建影响（R5）
            if cfg.net_disk {
                let disk_partial_missing = self
                    .disk_pdh
                    .as_ref()
                    .is_some_and(|p| p.missing_requested());
                if (self.disk_pdh.is_none() || disk_partial_missing)
                    && self.disk_pdh_next_retry.is_none_or(|deadline| now >= deadline)
                {
                    self.disk_pdh = DiskPdhCounters::open();
                    self.disk_pdh_fail_streak = 0;
                    self.disk_pdh_missing_streak = 0;
                    let still_missing = self
                        .disk_pdh
                        .as_ref()
                        .is_none_or(|p| p.missing_requested());
                    self.disk_pdh_next_retry = if still_missing {
                        Some(now + SENSOR_RETRY_INTERVAL)
                    } else {
                        None
                    };
                }
                if let Some(pdh) = self.disk_pdh.as_mut() {
                    match pdh.collect() {
                        PdhCollectOutcome::WarmingUp => {
                            self.disk_pdh_fail_streak = 0;
                        }
                        PdhCollectOutcome::Ready((dr, dw)) => {
                            self.disk_pdh_fail_streak = 0;
                            out.disk_read_mbps = dr;
                            out.disk_write_mbps = dw;
                            if track_single_domain_missing(
                                false,
                                dr.is_none() || dw.is_none(),
                                &mut self.disk_pdh_missing_streak,
                                PDH_FAIL_REOPEN_THRESHOLD,
                            ) {
                                self.disk_pdh = None;
                                self.disk_pdh_next_retry = Some(now + SENSOR_RETRY_INTERVAL);
                            }
                        }
                        PdhCollectOutcome::Error => {
                            self.disk_pdh_fail_streak = self.disk_pdh_fail_streak.saturating_add(1);
                            if self.disk_pdh_fail_streak >= PDH_FAIL_REOPEN_THRESHOLD {
                                self.disk_pdh = None;
                                self.disk_pdh_fail_streak = 0;
                                self.disk_pdh_missing_streak = 0;
                                self.disk_pdh_next_retry = Some(now + SENSOR_RETRY_INTERVAL);
                            }
                        }
                    }
                }
            } else if self.disk_pdh.is_some() {
                self.disk_pdh = None;
                self.disk_pdh_next_retry = None;
                self.disk_pdh_fail_streak = 0;
                self.disk_pdh_missing_streak = 0;
            }

            // 独立 GPU PDH 查询：GPU 缺测/重开绝不拖垮磁盘指标（R5）
            if cfg.gpu_vram {
                let gpu_partial_missing = self
                    .gpu_pdh
                    .as_ref()
                    .is_some_and(|p| p.missing_requested());
                if (self.gpu_pdh.is_none() || gpu_partial_missing)
                    && self.gpu_pdh_next_retry.is_none_or(|deadline| now >= deadline)
                {
                    self.gpu_pdh = GpuPdhCounters::open();
                    self.gpu_pdh_fail_streak = 0;
                    self.gpu_pdh_missing_streak = 0;
                    let still_missing = self
                        .gpu_pdh
                        .as_ref()
                        .is_none_or(|p| p.missing_requested());
                    self.gpu_pdh_next_retry = if still_missing {
                        Some(now + SENSOR_RETRY_INTERVAL)
                    } else {
                        None
                    };
                }
                let preferred_luid = self.gpu.as_ref().map(|g| g.luid_tag.as_str());
                if let Some(pdh) = self.gpu_pdh.as_mut() {
                    match pdh.collect(preferred_luid) {
                        PdhCollectOutcome::WarmingUp => {
                            self.gpu_pdh_fail_streak = 0;
                        }
                        PdhCollectOutcome::Ready((gp, vram_used)) => {
                            self.gpu_pdh_fail_streak = 0;
                            out.gpu_pct = gp;
                            if vram_used.is_some() {
                                out.vram_used_mb = vram_used;
                            }
                            if track_single_domain_missing(
                                false,
                                gp.is_none() || vram_used.is_none(),
                                &mut self.gpu_pdh_missing_streak,
                                PDH_FAIL_REOPEN_THRESHOLD,
                            ) {
                                self.gpu_pdh = None;
                                self.gpu_pdh_next_retry = Some(now + SENSOR_RETRY_INTERVAL);
                                self.gpu = None;
                                self.gpu_next_retry = Some(now + SENSOR_RETRY_INTERVAL);
                            }
                        }
                        PdhCollectOutcome::Error => {
                            self.gpu_pdh_fail_streak = self.gpu_pdh_fail_streak.saturating_add(1);
                            if self.gpu_pdh_fail_streak >= PDH_FAIL_REOPEN_THRESHOLD {
                                self.gpu_pdh = None;
                                self.gpu_pdh_fail_streak = 0;
                                self.gpu_pdh_missing_streak = 0;
                                self.gpu_pdh_next_retry = Some(now + SENSOR_RETRY_INTERVAL);
                            }
                        }
                    }
                }
            } else if self.gpu_pdh.is_some() {
                self.gpu_pdh = None;
                self.gpu_pdh_next_retry = None;
                self.gpu_pdh_fail_streak = 0;
                self.gpu_pdh_missing_streak = 0;
            }

            if cfg.audio_out {
                out.audio_out_pct = self.read_cached_audio_peak(eRender);
            } else {
                self.audio_out_meter = None;
            }
            if cfg.audio_in {
                out.audio_in_pct = self.read_cached_audio_peak(eCapture);
            } else {
                self.audio_in_meter = None;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn com_pairing_only_uninits_on_s_ok_or_s_false() {
        assert!(com_init_requires_uninit(0)); // S_OK
        assert!(com_init_requires_uninit(1)); // S_FALSE
        assert!(!com_init_requires_uninit(-2147417850)); // RPC_E_CHANGED_MODE (0x80010106)
        assert!(!com_init_requires_uninit(-2147467259)); // E_FAIL
    }

    #[test]
    fn net_delta_ignores_newly_connected_or_removed_nic_spikes() {
        let mut prev = HashMap::new();
        prev.insert(1001_u64, (10 * 1024 * 1024, 2 * 1024 * 1024)); // 网卡 A
        let mut cur = HashMap::new();
        cur.insert(1001_u64, (14 * 1024 * 1024, 4 * 1024 * 1024)); // 网卡 A: +4 MiB rx, +2 MiB tx in 2s
        // 新增网卡 B，带 50 GiB 历史累计字节，绝不能被计入本周期增量导致尖峰（P2-11）
        cur.insert(2002_u64, (50 * 1024 * 1024 * 1024, 10 * 1024 * 1024 * 1024));

        let (rx, tx) = compute_net_delta_mib_per_sec(&prev, &cur, 2.0).expect("common NIC A");
        assert!((rx - 2.0).abs() < 1e-6);
        assert!((tx - 1.0).abs() < 1e-6);

        // 完全切到全新网卡集合（无共同 LUID）时返回 None，保留缺测值不写伪 0
        let mut switched = HashMap::new();
        switched.insert(3003_u64, (999_999_999, 888_888_888));
        assert_eq!(compute_net_delta_mib_per_sec(&cur, &switched, 2.0), None);
    }

    #[test]
    fn multi_gpu_aggregation_scopes_to_primary_adapter_and_never_sums_across_gpus() {
        let samples = [
            ("pid_1_luid_0x00000000_0x00010001_phys_0_eng_0_engtype_3D", 35.0),
            ("pid_2_luid_0x00000000_0x00010001_phys_0_eng_0_engtype_3D", 25.0),
            ("pid_3_luid_0x00000000_0x00010001_phys_0_eng_1_engtype_Copy", 10.0),
            // 第二张独显/核显：3D 80%，不得与第一张卡的 60% 相加超过 100%
            ("pid_4_luid_0x00000000_0x00020002_phys_0_eng_0_engtype_3D", 80.0),
        ];
        let primary = aggregate_gpu_engine_samples(samples, Some("luid_0x00000000_0x00010001"))
            .expect("primary gpu");
        assert!((primary - 60.0).abs() < 1e-6);

        // 主卡 LUID 不在样本中时严格返回 None，绝不回落到另一张卡造成卡名/显存与占用率跨卡错配（P2-11）
        assert_eq!(
            aggregate_gpu_engine_samples(samples, Some("luid_0x00000000_0x00099999")),
            None
        );

        // 未指定偏好卡时按单卡分别汇总后取最高单卡值（80%），绝非 35+25+80=140 -> 100%
        let best = aggregate_gpu_engine_samples(samples, None).expect("max single gpu");
        assert!((best - 80.0).abs() < 1e-6);

        // 系统级整卡显存（PDH Dedicated Usage）按同卡 LUID 匹配，主卡缺失同样返回 None
        let vram_samples = [
            ("luid_0x00000000_0x00010001_phys_0", 4096.0 * BINARY_MIB),
            ("luid_0x00000000_0x00020002_phys_0", 12288.0 * BINARY_MIB),
        ];
        let v_primary = aggregate_gpu_vram_used_mib(vram_samples, Some("luid_0x00000000_0x00010001"))
            .expect("primary vram");
        assert!((v_primary - 4096.0).abs() < 1e-6);
        assert_eq!(
            aggregate_gpu_vram_used_mib(vram_samples, Some("luid_0x00000000_0x00099999")),
            None
        );

        // PDH 部分计数器失败（如磁盘成功但 GPU 引擎或显存计数器缺失）必须触发周期重试（P2-11）
        assert!(pdh_has_missing_requested_counter(true, true, true, true, false, true));
        assert!(pdh_has_missing_requested_counter(true, true, true, true, true, false));
        assert!(!pdh_has_missing_requested_counter(true, false, true, true, false, false));
        assert!(!pdh_has_missing_requested_counter(true, true, true, true, true, true));

        // 无首选 LUID 时，同一周期内利用率与显存必须来自同一张物理卡，绝不把卡 A 利用率与卡 B 显存混拼（Item 7）
        let mixed_engines = [
            ("pid_1_luid_0x00000000_0x00010001_phys_0_eng_0_engtype_3D", 85.0), // 卡 A: 高占用 85%
            ("pid_2_luid_0x00000000_0x00020002_phys_0_eng_0_engtype_3D", 10.0), // 卡 B: 低占用 10%
        ];
        let mixed_vram = [
            ("luid_0x00000000_0x00010001_phys_0", 1024.0 * BINARY_MIB),  // 卡 A: 1024 MiB
            ("luid_0x00000000_0x00020002_phys_0", 12288.0 * BINARY_MIB), // 卡 B: 12288 MiB
        ];
        let (same_gpu, same_vram) = aggregate_gpu_adapter_metrics(mixed_engines, mixed_vram, None);
        assert_eq!(same_gpu, Some(85.0));
        assert_eq!(same_vram, Some(1024.0));

        // R5：PDH 状态码 0 (VALID_DATA) 与 1 (NEW_DATA) 均有效，其他错误状态码均拒绝
        assert!(pdh_cstatus_is_valid(0));
        assert!(pdh_cstatus_is_valid(1));
        assert!(!pdh_cstatus_is_valid(0x8000_07D5)); // PDH_CSTATUS_NO_DATA
        assert!(!pdh_cstatus_is_valid(0xC000_0BBA)); // PDH_CSTATUS_INVALID_DATA

        // R5：无法解析 LUID 的未知实例绝不归入共享 "default" 跨源拼接
        let unattributed_eng = [("weird_source_a_engtype_3D", 70.0)];
        let unattributed_vram = [("weird_source_b", 2048.0 * BINARY_MIB)];
        assert_eq!(
            aggregate_gpu_adapter_metrics(unattributed_eng, unattributed_vram, None),
            (None, None)
        );

        // R5：单域独立缺测恢复状态机 —— 预热不计连败；GPU 与磁盘各自独立计数、共用生产阈值 PDH_FAIL_REOPEN_THRESHOLD (3)，
        // GPU 触发重建/重枚举时磁盘持续健康零中断
        let mut gpu_streak = 0u8;
        let mut disk_streak = 0u8;
        // 预热帧不计入缺测
        assert!(!track_single_domain_missing(true, true, &mut gpu_streak, PDH_FAIL_REOPEN_THRESHOLD));
        assert_eq!(gpu_streak, 0);
        for _ in 0..(PDH_FAIL_REOPEN_THRESHOLD - 1) {
            assert!(!track_single_domain_missing(false, true, &mut gpu_streak, PDH_FAIL_REOPEN_THRESHOLD));
            assert!(!track_single_domain_missing(false, false, &mut disk_streak, PDH_FAIL_REOPEN_THRESHOLD));
        }
        assert!(track_single_domain_missing(false, true, &mut gpu_streak, PDH_FAIL_REOPEN_THRESHOLD));
        assert_eq!(gpu_streak, 0);
        assert_eq!(disk_streak, 0);
        // 恢复正常读数后重置
        assert!(!track_single_domain_missing(false, true, &mut gpu_streak, PDH_FAIL_REOPEN_THRESHOLD));
        assert_eq!(gpu_streak, 1);
        assert!(!track_single_domain_missing(false, false, &mut gpu_streak, PDH_FAIL_REOPEN_THRESHOLD));
        assert_eq!(gpu_streak, 0);

        // UTF-16 LUID 零分配提取与大小写无关去重校验
        let wide1: Vec<u16> = "pid_1234_luid_0x00000000_0x000112A8_phys_0_eng_0_engtype_3D"
            .encode_utf16()
            .collect();
        let wide2: Vec<u16> = "pid_9999_LUID_0x00000000_0x000112a8_phys_0_eng_1_engtype_Copy"
            .encode_utf16()
            .collect();
        let wide_bad: Vec<u16> = "weird_source_a_engtype_3D".encode_utf16().collect();
        let s1 = extract_utf16_luid_slice(&wide1).expect("luid 1");
        let s2 = extract_utf16_luid_slice(&wide2).expect("luid 2");
        assert!(eq_utf16_ascii_ci(s1, s2));
        assert_eq!(String::from_utf16_lossy(s1), "luid_0x00000000_0x000112A8");
        assert!(extract_utf16_luid_slice(&wide_bad).is_none());
    }
}
