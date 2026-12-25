//! 原生 HUD 与专注计时共享平台数据结构与格式化辅助（不含任何平台句柄类型）。

/// 原生 Direct2D 专注浮窗小组件的渲染与定位规格（零 WebView2）。
#[derive(Clone, Debug, PartialEq)]
pub struct NativeFocusWidgetSpec {
    pub label: String,
    pub running: bool,
    pub paused: bool,
    pub auto_paused: bool,
    pub distracted: bool,
    pub overtime: bool,
    pub is_countdown: bool,
    pub base_focus_ms: i64,
    pub running_since_ms: i64,
    pub target_ms: i64,
    pub color_rgb: u32,
    pub dark: bool,
    pub click_through: bool,
    pub monitor_name: Option<String>,
    pub anchor_x: Option<f64>,
    pub anchor_y: Option<f64>,
    pub can_dock_island: bool,
}

/// 原生专注浮窗小组件派发的交互事件。
#[derive(Clone, Debug)]
pub enum FocusWidgetEvent {
    TogglePause,
    Finish,
    OpenReview,
    DockToIsland,
    HideWidget,
    Moved {
        monitor_name: String,
        norm_x: f64,
        norm_y: f64,
    },
}

#[cfg_attr(not(windows), allow(dead_code))]
impl NativeFocusWidgetSpec {
    pub fn elapsed_ms(&self, now_ms: i64) -> i64 {
        focus_elapsed_ms(
            self.running,
            self.paused,
            self.base_focus_ms,
            self.running_since_ms,
            now_ms,
        )
    }

    pub fn format_display(&self, now_ms: i64) -> (String, Option<f32>, bool) {
        let elapsed = self.elapsed_ms(now_ms);
        focus_format_display(elapsed, self.is_countdown, self.target_ms, self.overtime)
    }

    pub fn accent_rgb(&self, overtime: bool) -> (u8, u8, u8) {
        if self.auto_paused || self.distracted {
            (0xFF, 0x95, 0x00)
        } else if self.paused {
            (0x8E, 0x8E, 0x93)
        } else if overtime {
            (0x34, 0xC7, 0x59)
        } else if self.color_rgb != 0 {
            (
                ((self.color_rgb >> 16) & 0xFF) as u8,
                ((self.color_rgb >> 8) & 0xFF) as u8,
                (self.color_rgb & 0xFF) as u8,
            )
        } else {
            (0x38, 0xBD, 0xF8)
        }
    }

    pub fn ms_until_next_second(&self, now_ms: i64) -> u32 {
        let elapsed = self.elapsed_ms(now_ms);
        focus_ms_until_next_second(elapsed, self.is_countdown, self.target_ms)
    }
}

/// 供原生灵动岛胶囊直接渲染的专注计时槽位（0 WebView2、受控 1Hz 刷新）
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeIslandFocusSlot {
    pub label: String,
    pub running: bool,
    pub paused: bool,
    pub distracted: bool,
    pub overtime: bool,
    pub is_countdown: bool,
    /// 当前运行段锚点之前已累计的有效专注毫秒数（暂停时即为总专注毫秒数）
    pub base_focus_ms: i64,
    /// 当前运行段开始的 Epoch 毫秒时间戳（未运行时为 0）
    pub running_since_ms: i64,
    /// 倒计时目标毫秒数（正计时为 0）
    pub target_ms: i64,
    /// 分类强调色 0x00RRGGBB
    pub color_rgb: u32,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl NativeIslandFocusSlot {
    /// 计算指定 Epoch 毫秒时刻下的有效累计专注毫秒数。
    pub fn elapsed_ms(&self, now_ms: i64) -> i64 {
        focus_elapsed_ms(
            self.running,
            self.paused,
            self.base_focus_ms,
            self.running_since_ms,
            now_ms,
        )
    }

    /// 返回 `(显示时长文本, 倒计时进度 0..=1, 是否处于超时态)`。
    pub fn format_display(&self, now_ms: i64) -> (String, Option<f32>, bool) {
        let elapsed = self.elapsed_ms(now_ms);
        focus_format_display(elapsed, self.is_countdown, self.target_ms, self.overtime)
    }

    /// 语义状态点 RGB：暂停灰 / 分心琥珀 / 超时绿 / 分类强调色。
    pub fn dot_rgb(&self, overtime: bool) -> (u8, u8, u8) {
        if self.paused {
            (0x8E, 0x8E, 0x93)
        } else if self.distracted {
            (0xFF, 0x95, 0x00)
        } else if overtime {
            (0x34, 0xC7, 0x59)
        } else if self.color_rgb != 0 {
            (
                ((self.color_rgb >> 16) & 0xFF) as u8,
                ((self.color_rgb >> 8) & 0xFF) as u8,
                (self.color_rgb & 0xFF) as u8,
            )
        } else {
            (0x38, 0xBD, 0xF8)
        }
    }

    /// 距下一次整秒显示跳变的毫秒数（带 25ms 边界余量，避免早醒重绘同一秒）。
    pub fn ms_until_next_second(&self, now_ms: i64) -> u32 {
        let elapsed = self.elapsed_ms(now_ms);
        focus_ms_until_next_second(elapsed, self.is_countdown, self.target_ms)
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn focus_elapsed_ms(
    running: bool,
    paused: bool,
    base_focus_ms: i64,
    running_since_ms: i64,
    now_ms: i64,
) -> i64 {
    let delta = if running && !paused && running_since_ms > 0 {
        now_ms.saturating_sub(running_since_ms).max(0)
    } else {
        0
    };
    base_focus_ms.saturating_add(delta).max(0)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn focus_format_display(
    elapsed: i64,
    is_countdown: bool,
    target_ms: i64,
    overtime: bool,
) -> (String, Option<f32>, bool) {
    if is_countdown && target_ms > 0 {
        if elapsed <= target_ms {
            let rem_secs = (target_ms.saturating_sub(elapsed).saturating_add(999) / 1000) as u64;
            let prog = (elapsed as f32 / target_ms as f32).clamp(0.02, 1.0);
            (format_focus_hms(rem_secs), Some(prog), overtime)
        } else {
            let over_secs = (elapsed.saturating_sub(target_ms) / 1000) as u64;
            (format!("+{}", format_focus_hms(over_secs)), Some(1.0), true)
        }
    } else {
        (format_focus_hms((elapsed / 1000) as u64), None, overtime)
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn focus_ms_until_next_second(elapsed: i64, is_countdown: bool, target_ms: i64) -> u32 {
    let step_ms = if is_countdown && target_ms > 0 && elapsed < target_ms {
        let rem = (target_ms - elapsed) % 1000;
        if rem == 0 {
            1000
        } else {
            rem as u32
        }
    } else {
        let base = if is_countdown && target_ms > 0 {
            elapsed - target_ms
        } else {
            elapsed
        };
        1000 - (base.max(0) % 1000) as u32
    };
    step_ms.clamp(50, 1000) + 25
}

#[cfg_attr(not(windows), allow(dead_code))]
fn format_focus_hms(total_secs: u64) -> String {
    let (h, m, s) = (total_secs / 3600, (total_secs % 3600) / 60, total_secs % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

#[cfg(test)]
mod tests {
    use super::{NativeFocusWidgetSpec, NativeIslandFocusSlot};

    #[test]
    fn focus_slot_formats_stopwatch_countdown_overtime_and_colors() {
        let mut s = NativeIslandFocusSlot {
            label: "编码".into(),
            running: true,
            paused: false,
            distracted: false,
            overtime: false,
            is_countdown: true,
            base_focus_ms: 5_000,
            running_since_ms: 100_000,
            target_ms: 60_000,
            color_rgb: 0x0A84FF,
        };
        assert_eq!(s.format_display(100_000).0, "00:55");
        assert_eq!(s.format_display(155_000).0, "00:00");
        assert_eq!(s.format_display(160_000), ("+00:05".into(), Some(1.0), true));
        assert_eq!(s.ms_until_next_second(100_025), 1000);
        assert_eq!(s.dot_rgb(false), (0x0A, 0x84, 0xFF));
        assert_eq!(s.dot_rgb(true), (0x34, 0xC7, 0x59));
        s.distracted = true;
        assert_eq!(s.dot_rgb(true), (0xFF, 0x95, 0x00));
        s.paused = true;
        assert_eq!(s.dot_rgb(true), (0x8E, 0x8E, 0x93));
        assert_eq!(s.elapsed_ms(199_999), 5_000);
        s.is_countdown = false;
        s.paused = false;
        s.base_focus_ms = 3_661_000;
        s.running = false;
        assert_eq!(s.format_display(999_999), ("1:01:01".into(), None, false));
    }

    #[test]
    fn focus_widget_spec_accent_prioritizes_auto_pause_over_pause() {
        let mut w = NativeFocusWidgetSpec {
            label: "写作".into(),
            running: true,
            paused: true,
            auto_paused: true,
            distracted: false,
            overtime: false,
            is_countdown: false,
            base_focus_ms: 12_000,
            running_since_ms: 0,
            target_ms: 0,
            color_rgb: 0,
            dark: true,
            click_through: false,
            monitor_name: None,
            anchor_x: None,
            anchor_y: None,
            can_dock_island: true,
        };
        assert_eq!(w.accent_rgb(false), (0xFF, 0x95, 0x00));
        w.auto_paused = false;
        assert_eq!(w.accent_rgb(false), (0x8E, 0x8E, 0x93));
        w.paused = false;
        assert_eq!(w.accent_rgb(false), (0x38, 0xBD, 0xF8));
        assert_eq!(w.format_display(0), ("00:12".into(), None, false));
    }
}
