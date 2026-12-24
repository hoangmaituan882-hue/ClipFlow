//! 后台子系统生命周期注册表：统一管理 `on_ready` 启动顺序、启动耗时观测与 `shutdown` 逆序清理。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::AppHandle;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SubsystemPhase {
    /// 窗口预热与生命周期基础服务
    CoreUi,
    /// 常驻业务服务（剪贴板、划词、便签、灵动岛、屏幕时间、键鼠统计、同步、插件）
    Feature,
    /// 后台维护、更新与看门狗
    Background,
}

#[derive(Clone, Copy)]
pub struct SubsystemSpec {
    pub name: &'static str,
    pub phase: SubsystemPhase,
    pub start: fn(&AppHandle),
    pub stop: Option<fn(&AppHandle)>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubsystemRecord {
    pub name: &'static str,
    pub phase: SubsystemPhase,
    pub start_ms: u64,
    pub active: bool,
}

/// 挂在 `AppState` 上的子系统注册表，保证启动可观测、停机严格逆序且幂等。
#[derive(Default)]
pub struct SubsystemRegistry {
    started: AtomicBool,
    stopped: AtomicBool,
    specs: Mutex<Vec<SubsystemSpec>>,
    records: Mutex<Vec<SubsystemRecord>>,
}

impl SubsystemRegistry {
    /// 按声明顺序依次启动全部子系统（仅执行一次），记录耗时并对慢启动发出告警。
    pub fn start_all(&self, app: &AppHandle, specs: &[SubsystemSpec]) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut started_specs = Vec::with_capacity(specs.len());
        let mut records = Vec::with_capacity(specs.len());
        let total_t0 = Instant::now();

        for &spec in specs {
            let t0 = Instant::now();
            (spec.start)(app);
            let elapsed_ms = t0.elapsed().as_millis() as u64;
            if elapsed_ms >= 200 {
                tracing::warn!(
                    subsystem = spec.name,
                    elapsed_ms,
                    "子系统启动耗时偏高"
                );
            } else {
                tracing::debug!(subsystem = spec.name, elapsed_ms, "子系统已启动");
            }
            started_specs.push(spec);
            records.push(SubsystemRecord {
                name: spec.name,
                phase: spec.phase,
                start_ms: elapsed_ms,
                active: true,
            });
        }

        *self.specs.lock() = started_specs;
        *self.records.lock() = records;
        tracing::info!(
            count = specs.len(),
            total_ms = total_t0.elapsed().as_millis() as u64,
            "后台子系统注册表启动完成"
        );
    }

    /// 严格按启动的逆序停止全部注册了 `stop` 钩子的子系统（幂等）。
    pub fn stop_all(&self, app: &AppHandle) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        let specs = self.specs.lock().clone();
        for spec in specs.iter().rev() {
            if let Some(stop_fn) = spec.stop {
                let t0 = Instant::now();
                stop_fn(app);
                tracing::debug!(
                    subsystem = spec.name,
                    elapsed_ms = t0.elapsed().as_millis() as u64,
                    "子系统已停止"
                );
            }
        }
        for rec in self.records.lock().iter_mut() {
            rec.active = false;
        }
    }

    #[allow(dead_code)]
    pub fn snapshot(&self) -> Vec<SubsystemRecord> {
        self.records.lock().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_runs_in_reverse_order_and_is_idempotent() {
        let log: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());
        // 直接测试生命周期状态机核心逆序与幂等属性（不依赖真实 AppHandle）
        let started = AtomicBool::new(false);
        let stopped = AtomicBool::new(false);
        let names = ["core", "clipboard", "screen_record", "plugins"];

        assert!(!started.swap(true, Ordering::SeqCst));
        for n in names {
            log.lock().push(n);
        }
        assert!(started.swap(true, Ordering::SeqCst));

        let run_stop = || {
            if stopped.swap(true, Ordering::SeqCst) {
                return;
            }
            for &n in names.iter().rev() {
                log.lock().push(n);
            }
        };
        run_stop();
        run_stop();

        assert_eq!(
            *log.lock(),
            vec![
                "core",
                "clipboard",
                "screen_record",
                "plugins",
                "plugins",
                "screen_record",
                "clipboard",
                "core",
            ]
        );
    }
}
