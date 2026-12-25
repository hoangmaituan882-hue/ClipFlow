//! 5 分钟双门控（键鼠空闲 + 视觉静止）自动暂停探测器：
//! - 键鼠空闲 < 30s 时彻底休眠（0 抓屏、0 CPU）；
//! - 优先零开销消费 `screen_record/capture_worker.rs` 投递的 17×16 亮度网格与 dHash；
//! - 画面捕获关闭或指纹过期时，每 15s 抓前景显示器算 17×16 网格后立即释放像素（0 写盘、0 OCR）；
//! - 自动遮罩底行任务栏时钟/托盘与原生悬浮小组件区域，多屏静态时每 30s 补测 1 块副屏；
//! - 锁屏 / 隐私窗口 0 抓屏，回退纯 HID 空闲判定。

use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::platform::{self, ActiveWindowSample, MonitorInfo, PhysicalRect};
use crate::screen_record::dedupe;

const IDLE_VISUAL_GATE_MS: i64 = 30_000;
const SR_FRESH_TTL: Duration = Duration::from_secs(15);
const PRIMARY_PROBE_INTERVAL: Duration = Duration::from_secs(15);
const SECONDARY_PROBE_INTERVAL: Duration = Duration::from_secs(30);
const LUMA_DIFF_THRESHOLD: u8 = 18;
const CHANGED_CELLS_THRESHOLD: usize = 4;
const UNMASKED_HAMMING_THRESHOLD: u32 = 10;

#[derive(Clone, Debug)]
pub struct VisualFingerprint {
    pub ts_ms: i64,
    pub captured_mono: Instant,
    pub monitor_bounds: (i32, i32, i32, i32),
    pub hash: [u8; 32],
    pub grid: [u8; 272],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StasisEval {
    Active,
    StaticFallback,
    PendingBaseline,
    ActiveMotion,
    VerifiedStatic { since_mono: Instant, since_wall_ms: i64 },
}

static SR_INBOX: Mutex<Option<VisualFingerprint>> = Mutex::new(None);
static DETECTOR: Mutex<StasisDetector> = Mutex::new(StasisDetector::new());

/// O(1) 叶子锁投递入口：由 `screen_record/capture_worker.rs` 计算完 17×16 亮度网格后调用。
pub fn ingest_sr_fingerprint(
    ts_ms: i64,
    monitor_bounds: (i32, i32, i32, i32),
    hash: [u8; 32],
    grid: [u8; 272],
) {
    *SR_INBOX.lock() = Some(VisualFingerprint {
        ts_ms,
        captured_mono: Instant::now(),
        monitor_bounds,
        hash,
        grid,
    });
}

pub(crate) fn reset() {
    DETECTOR.lock().reset();
}

pub(crate) fn evaluate_global(
    sample: &ActiveWindowSample,
    forbid_capture: bool,
    idle_ms: i64,
    now_mono: Instant,
    now_wall: i64,
) -> StasisEval {
    if idle_ms < IDLE_VISUAL_GATE_MS {
        DETECTOR.lock().reset();
        return StasisEval::Active;
    }
    if sample.is_locked_or_inactive || forbid_capture {
        return StasisEval::StaticFallback;
    }

    let fg_rect = (sample.hwnd != 0)
        .then(|| platform::monitor_rect_for_window(sample.hwnd))
        .flatten();
    let sr_candidate = SR_INBOX.lock().clone().filter(|fp| {
        now_mono.saturating_duration_since(fp.captured_mono) < SR_FRESH_TTL
            && fg_rect.is_none_or(|r| rect_tuple(r) == fp.monitor_bounds)
    });

    let (my_gen, sr_fp, need_primary_probe) = {
        let mut det = DETECTOR.lock();
        let my_gen = det.reset_gen;
        if let Some(fp) = sr_candidate {
            let unseen = if det.last_sr_mono != Some(fp.captured_mono) {
                det.last_sr_mono = Some(fp.captured_mono);
                Some(fp)
            } else {
                None
            };
            (my_gen, unseen, false)
        } else {
            let due = det
                .last_probe_mono
                .is_none_or(|t| now_mono.saturating_duration_since(t) >= PRIMARY_PROBE_INTERVAL);
            if due {
                det.last_probe_mono = Some(now_mono);
            }
            (my_gen, None, due)
        }
    };

    let mut monitors_cache: Option<Vec<MonitorInfo>> = None;
    let cur_fp = if let Some(fp) = sr_fp {
        Some(fp)
    } else if need_primary_probe {
        if let Ok(monitors) = platform::list_monitors() {
            let probed = pick_foreground_monitor(&monitors, fg_rect)
                .and_then(|mon| probe_monitor_fingerprint(mon, now_mono, now_wall));
            monitors_cache = Some(monitors);
            probed
        } else {
            None
        }
    } else {
        None
    };

    let widget_rect = platform::native_focus_widget_rect();
    let island_pill_rect = platform::native_island_pill_rect();

    let sec_plan = {
        let mut det = DETECTOR.lock();
        if det.reset_gen != my_gen {
            return StasisEval::Active;
        }
        if let Some(cur) = cur_fp {
            if matches!(
                det.apply_primary_fingerprint(
                    cur,
                    idle_ms,
                    now_mono,
                    now_wall,
                    widget_rect,
                    island_pill_rect,
                ),
                StasisEval::ActiveMotion
            ) {
                return StasisEval::ActiveMotion;
            }
        }
        let primary_bounds_opt = det.baseline.as_ref().map(|b| b.monitor_bounds);
        let need_sec = primary_bounds_opt.and_then(|pb| {
            let due = det
                .last_secondary_probe_mono
                .is_none_or(|t| now_mono.saturating_duration_since(t) >= SECONDARY_PROBE_INTERVAL);
            if due {
                det.last_secondary_probe_mono = Some(now_mono);
                Some((pb, det.secondary_cursor))
            } else {
                None
            }
        });
        match need_sec {
            Some(plan) => Ok(plan),
            None => Err(det.current_eval()),
        }
    };

    let (primary_bounds, sec_cursor) = match sec_plan {
        Ok(plan) => plan,
        Err(eval) => return eval,
    };

    let monitors = monitors_cache.unwrap_or_else(|| platform::list_monitors().unwrap_or_default());
    let secondaries: Vec<&MonitorInfo> = monitors
        .iter()
        .filter(|m| rect_tuple(m.bounds) != primary_bounds)
        .collect();
    if secondaries.is_empty() {
        return DETECTOR.lock().current_eval();
    }

    let sec = secondaries[sec_cursor % secondaries.len()];
    let next_cursor = sec_cursor.wrapping_add(1);
    let sec_cur = probe_monitor_fingerprint(sec, now_mono, now_wall);
    let widget_rect2 = platform::native_focus_widget_rect();
    let island_pill_rect2 = platform::native_island_pill_rect();

    let mut det = DETECTOR.lock();
    if det.reset_gen != my_gen {
        return StasisEval::Active;
    }
    det.secondary_cursor = next_cursor;
    if let Some(sec_fp) = sec_cur {
        if det.apply_secondary_fingerprint(
            sec_fp,
            now_mono,
            now_wall,
            widget_rect2,
            island_pill_rect2,
        ) {
            return StasisEval::ActiveMotion;
        }
    }
    det.current_eval()
}

/// 生成 17×16 网格遮罩：始终屏蔽底行（`row == 15`，任务栏时钟/托盘）及与悬浮小组件/原生灵动岛重叠的网格。
pub(crate) fn build_ignore_mask(
    monitor_bounds: (i32, i32, i32, i32),
    widget_rect: Option<(i32, i32, i32, i32)>,
    island_pill_rect: Option<(i32, i32, i32, i32)>,
) -> [bool; 272] {
    let mut mask = [false; 272];
    for col in 0..17usize {
        mask[15 * 17 + col] = true;
    }
    for rect in [widget_rect, island_pill_rect].into_iter().flatten() {
        mask_rect_overlap(&mut mask, monitor_bounds, rect);
    }
    mask
}

fn mask_rect_overlap(
    mask: &mut [bool; 272],
    monitor_bounds: (i32, i32, i32, i32),
    rect: (i32, i32, i32, i32),
) {
    let (mx, my, mw, mh) = monitor_bounds;
    let (wx, wy, ww, wh) = rect;
    if mw <= 0 || mh <= 0 || ww <= 0 || wh <= 0 {
        return;
    }
    let (mx0, my0, mw64, mh64) = (i64::from(mx), i64::from(my), i64::from(mw), i64::from(mh));
    let (wx0, wy0) = (i64::from(wx), i64::from(wy));
    let ix0 = wx0.max(mx0);
    let iy0 = wy0.max(my0);
    let ix1 = wx0.saturating_add(i64::from(ww)).min(mx0.saturating_add(mw64));
    let iy1 = wy0.saturating_add(i64::from(wh)).min(my0.saturating_add(mh64));
    if ix1 <= ix0 || iy1 <= iy0 {
        return;
    }
    let (rx0, rx1, ry0, ry1) = (ix0 - mx0, ix1 - mx0, iy0 - my0, iy1 - my0);
    for row in 0..16usize {
        let cy0 = (row as i64 * mh64) / 16;
        let cy1 = (((row + 1) as i64 * mh64) / 16).max(cy0 + 1);
        if cy0 >= ry1 || cy1 <= ry0 {
            continue;
        }
        for col in 0..17usize {
            let cx0 = (col as i64 * mw64) / 17;
            let cx1 = (((col + 1) as i64 * mw64) / 17).max(cx0 + 1);
            if cx0 < rx1 && cx1 > rx0 {
                mask[row * 17 + col] = true;
            }
        }
    }
}

/// 比较两帧 17×16 网格在未遮罩区域是否发生有效视觉运动（过滤光标闪烁、时钟跳秒与悬浮窗重绘）。
pub(crate) fn is_visually_changed(
    prev: &VisualFingerprint,
    cur: &VisualFingerprint,
    mask: &[bool; 272],
) -> bool {
    let mut changed_cells = 0usize;
    for (i, &masked) in mask.iter().enumerate() {
        if !masked && prev.grid[i].abs_diff(cur.grid[i]) >= LUMA_DIFF_THRESHOLD {
            changed_cells += 1;
            if changed_cells >= CHANGED_CELLS_THRESHOLD {
                return true;
            }
        }
    }
    let mut unmasked_hamming = 0u32;
    for row in 0..16usize {
        let base = row * 17;
        for col in 0..16usize {
            let (l, r) = (base + col, base + col + 1);
            if mask[l] || mask[r] {
                continue;
            }
            let bit = row * 16 + col;
            let p_bit = (prev.hash[bit >> 3] >> (bit & 7)) & 1;
            let c_bit = (cur.hash[bit >> 3] >> (bit & 7)) & 1;
            if p_bit != c_bit {
                unmasked_hamming += 1;
                if unmasked_hamming > UNMASKED_HAMMING_THRESHOLD {
                    return true;
                }
            }
        }
    }
    false
}

pub(crate) struct StasisDetector {
    reset_gen: u64,
    baseline: Option<VisualFingerprint>,
    confirmed_static: bool,
    visual_static_since_mono: Option<Instant>,
    visual_static_since_wall_ms: Option<i64>,
    last_probe_mono: Option<Instant>,
    last_sr_mono: Option<Instant>,
    last_secondary_probe_mono: Option<Instant>,
    secondary_cursor: usize,
    secondary_baselines: Vec<VisualFingerprint>,
}

impl Default for StasisDetector {
    fn default() -> Self {
        Self::new()
    }
}

impl StasisDetector {
    pub(crate) const fn new() -> Self {
        Self {
            reset_gen: 0,
            baseline: None,
            confirmed_static: false,
            visual_static_since_mono: None,
            visual_static_since_wall_ms: None,
            last_probe_mono: None,
            last_sr_mono: None,
            last_secondary_probe_mono: None,
            secondary_cursor: 0,
            secondary_baselines: Vec::new(),
        }
    }

    pub(crate) fn reset(&mut self) {
        self.reset_gen = self.reset_gen.wrapping_add(1);
        self.baseline = None;
        self.confirmed_static = false;
        self.visual_static_since_mono = None;
        self.visual_static_since_wall_ms = None;
        self.last_probe_mono = None;
        self.last_sr_mono = None;
        self.last_secondary_probe_mono = None;
        self.secondary_cursor = 0;
        self.secondary_baselines.clear();
    }

    pub(crate) fn apply_primary_fingerprint(
        &mut self,
        cur: VisualFingerprint,
        idle_ms: i64,
        now_mono: Instant,
        now_wall: i64,
        widget_rect: Option<(i32, i32, i32, i32)>,
        island_pill_rect: Option<(i32, i32, i32, i32)>,
    ) -> StasisEval {
        match self.baseline.as_ref() {
            None => {
                let back = Duration::from_millis(idle_ms.max(0) as u64);
                self.visual_static_since_mono = Some(now_mono.checked_sub(back).unwrap_or(now_mono));
                self.visual_static_since_wall_ms = Some(now_wall.saturating_sub(idle_ms.max(0)));
                self.baseline = Some(cur);
                self.confirmed_static = false;
                StasisEval::PendingBaseline
            }
            Some(prev) => {
                let mask = build_ignore_mask(cur.monitor_bounds, widget_rect, island_pill_rect);
                let changed = prev.monitor_bounds != cur.monitor_bounds
                    || is_visually_changed(prev, &cur, &mask);
                if changed {
                    let motion_wall = if cur.ts_ms > 0 { cur.ts_ms.min(now_wall) } else { now_wall };
                    if prev.monitor_bounds != cur.monitor_bounds {
                        self.secondary_baselines.clear();
                        self.secondary_cursor = 0;
                    }
                    self.baseline = Some(cur);
                    self.confirmed_static = false;
                    self.visual_static_since_mono = Some(now_mono);
                    self.visual_static_since_wall_ms = Some(motion_wall);
                    StasisEval::ActiveMotion
                } else {
                    self.confirmed_static = true;
                    self.current_eval()
                }
            }
        }
    }

    pub(crate) fn apply_secondary_fingerprint(
        &mut self,
        sec_cur: VisualFingerprint,
        now_mono: Instant,
        now_wall: i64,
        widget_rect: Option<(i32, i32, i32, i32)>,
        island_pill_rect: Option<(i32, i32, i32, i32)>,
    ) -> bool {
        if let Some(prev_s) = self
            .secondary_baselines
            .iter_mut()
            .find(|b| b.monitor_bounds == sec_cur.monitor_bounds)
        {
            let mask = build_ignore_mask(sec_cur.monitor_bounds, widget_rect, island_pill_rect);
            if is_visually_changed(prev_s, &sec_cur, &mask) {
                *prev_s = sec_cur;
                self.confirmed_static = false;
                self.visual_static_since_mono = Some(now_mono);
                self.visual_static_since_wall_ms = Some(now_wall);
                return true;
            }
            return false;
        }
        if self.secondary_baselines.len() >= 8 {
            self.secondary_baselines.remove(0);
        }
        self.secondary_baselines.push(sec_cur);
        false
    }

    pub(crate) fn current_eval(&self) -> StasisEval {
        if self.baseline.is_none() {
            return StasisEval::StaticFallback;
        }
        if !self.confirmed_static {
            return StasisEval::PendingBaseline;
        }
        match (self.visual_static_since_mono, self.visual_static_since_wall_ms) {
            (Some(since_mono), Some(since_wall_ms)) => StasisEval::VerifiedStatic {
                since_mono,
                since_wall_ms,
            },
            _ => StasisEval::StaticFallback,
        }
    }
}

fn rect_tuple(r: PhysicalRect) -> (i32, i32, i32, i32) {
    (r.x, r.y, r.width as i32, r.height as i32)
}

fn pick_foreground_monitor(monitors: &[MonitorInfo], fg_rect: Option<PhysicalRect>) -> Option<&MonitorInfo> {
    if let Some(target) = fg_rect {
        if let Some(exact) = monitors.iter().find(|m| m.bounds == target) {
            return Some(exact);
        }
        let (cx, cy) = (target.x + (target.width as i32) / 2, target.y + (target.height as i32) / 2);
        if let Some(hit) = monitors.iter().find(|m| m.bounds.contains_point(cx, cy)) {
            return Some(hit);
        }
    }
    monitors.iter().find(|m| m.is_primary).or_else(|| monitors.first())
}

fn probe_monitor_fingerprint(mon: &MonitorInfo, now_mono: Instant, now_wall: i64) -> Option<VisualFingerprint> {
    let img = platform::capture_monitor(mon.id).ok()?;
    let grid = dedupe::compute_luma_grid_17x16(&img);
    let hash = dedupe::dhash_from_grid(&grid);
    drop(img);
    Some(VisualFingerprint {
        ts_ms: now_wall,
        captured_mono: now_mono,
        monitor_bounds: rect_tuple(mon.bounds),
        hash,
        grid,
    })
}
