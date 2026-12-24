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

pub struct LifecycleEntry<C> {
    pub name: &'static str,
    pub phase: SubsystemPhase,
    pub start: fn(&C),
    pub stop: Option<fn(&C)>,
}

impl<C> Clone for LifecycleEntry<C> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<C> Copy for LifecycleEntry<C> {}

pub type SubsystemSpec = LifecycleEntry<AppHandle>;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubsystemRecord {
    pub name: &'static str,
    pub phase: SubsystemPhase,
    pub start_ms: u64,
    pub active: bool,
}

struct RegistryInner<C> {
    stopped: bool,
    specs: Vec<LifecycleEntry<C>>,
    records: Vec<SubsystemRecord>,
}

/// 挂在 `AppState` 上的子系统注册表，保证启动可观测、半启动在途子系统原子回收、停机严格逆序且幂等。
pub struct LifecycleRegistry<C> {
    started: AtomicBool,
    inner: Mutex<RegistryInner<C>>,
}

impl<C> Default for LifecycleRegistry<C> {
    fn default() -> Self {
        Self {
            started: AtomicBool::new(false),
            inner: Mutex::new(RegistryInner {
                stopped: false,
                specs: Vec::new(),
                records: Vec::new(),
            }),
        }
    }
}

pub type SubsystemRegistry = LifecycleRegistry<AppHandle>;

impl<C> LifecycleRegistry<C> {
    /// 按声明顺序依次启动全部子系统（仅执行一次）；
    /// 启动前后在同一把锁下核验停机状态：若在途子系统返回时已触发停机，立即回收该子系统并中止后续启动。
    pub fn start_all(&self, ctx: &C, specs: &[LifecycleEntry<C>]) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let total_t0 = Instant::now();
        let mut started_count = 0usize;

        for &spec in specs {
            if self.inner.lock().stopped {
                tracing::info!(
                    subsystem = spec.name,
                    "检测到停机信号，中止后续子系统启动"
                );
                break;
            }
            let t0 = Instant::now();
            (spec.start)(ctx);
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

            let stopped_mid_flight = {
                let mut guard = self.inner.lock();
                if guard.stopped {
                    guard.records.push(SubsystemRecord {
                        name: spec.name,
                        phase: spec.phase,
                        start_ms: elapsed_ms,
                        active: false,
                    });
                    true
                } else {
                    guard.specs.push(spec);
                    guard.records.push(SubsystemRecord {
                        name: spec.name,
                        phase: spec.phase,
                        start_ms: elapsed_ms,
                        active: true,
                    });
                    false
                }
            };
            started_count += 1;

            if stopped_mid_flight {
                if let Some(stop_fn) = spec.stop {
                    let stop_t0 = Instant::now();
                    stop_fn(ctx);
                    tracing::debug!(
                        subsystem = spec.name,
                        elapsed_ms = stop_t0.elapsed().as_millis() as u64,
                        "已回收半启动在途子系统"
                    );
                }
                break;
            }
        }

        tracing::info!(
            count = started_count,
            total_ms = total_t0.elapsed().as_millis() as u64,
            "后台子系统注册表启动完成"
        );
    }

    /// 严格按启动的逆序停止全部已登记且带 `stop` 钩子的子系统（幂等）。
    pub fn stop_all(&self, ctx: &C) {
        let specs = {
            let mut guard = self.inner.lock();
            if guard.stopped {
                return;
            }
            guard.stopped = true;
            for rec in guard.records.iter_mut() {
                rec.active = false;
            }
            std::mem::take(&mut guard.specs)
        };
        for spec in specs.iter().rev() {
            if let Some(stop_fn) = spec.stop {
                let t0 = Instant::now();
                stop_fn(ctx);
                tracing::debug!(
                    subsystem = spec.name,
                    elapsed_ms = t0.elapsed().as_millis() as u64,
                    "子系统已停止"
                );
            }
        }
    }

    #[allow(dead_code)]
    pub fn snapshot(&self) -> Vec<SubsystemRecord> {
        self.inner.lock().records.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_starts_in_order_stops_in_reverse_and_is_idempotent() {
        type Log = Mutex<Vec<&'static str>>;
        let log: Log = Mutex::new(Vec::new());
        let reg: LifecycleRegistry<Log> = LifecycleRegistry::default();
        let specs: [LifecycleEntry<Log>; 3] = [
            LifecycleEntry {
                name: "core",
                phase: SubsystemPhase::CoreUi,
                start: |l: &Log| l.lock().push("start:core"),
                stop: Some(|l: &Log| l.lock().push("stop:core")),
            },
            LifecycleEntry {
                name: "clipboard",
                phase: SubsystemPhase::Feature,
                start: |l: &Log| l.lock().push("start:clipboard"),
                stop: None,
            },
            LifecycleEntry {
                name: "plugins",
                phase: SubsystemPhase::Feature,
                start: |l: &Log| l.lock().push("start:plugins"),
                stop: Some(|l: &Log| l.lock().push("stop:plugins")),
            },
        ];

        reg.start_all(&log, &specs);
        reg.start_all(&log, &specs); // 幂等
        assert_eq!(reg.snapshot().len(), 3);
        assert!(reg.snapshot().iter().all(|r| r.active));

        reg.stop_all(&log);
        reg.stop_all(&log); // 幂等
        assert!(reg.snapshot().iter().all(|r| !r.active));
        assert_eq!(
            *log.lock(),
            vec![
                "start:core",
                "start:clipboard",
                "start:plugins",
                "stop:plugins",
                "stop:core",
            ]
        );
    }

    #[test]
    fn registry_stops_in_flight_subsystem_and_aborts_remaining_when_stopped_midway() {
        struct Ctx {
            reg: LifecycleRegistry<Ctx>,
            log: Mutex<Vec<&'static str>>,
        }
        let ctx = Ctx {
            reg: LifecycleRegistry::default(),
            log: Mutex::new(Vec::new()),
        };
        let specs = [
            LifecycleEntry {
                name: "first",
                phase: SubsystemPhase::CoreUi,
                start: |c: &Ctx| c.log.lock().push("start:first"),
                stop: Some(|c: &Ctx| c.log.lock().push("stop:first")),
            },
            LifecycleEntry {
                name: "trigger_stop",
                phase: SubsystemPhase::Feature,
                start: |c: &Ctx| {
                    c.log.lock().push("start:trigger_stop");
                    c.reg.stop_all(c);
                },
                stop: Some(|c: &Ctx| c.log.lock().push("stop:trigger_stop")),
            },
            LifecycleEntry {
                name: "never_started",
                phase: SubsystemPhase::Background,
                start: |c: &Ctx| c.log.lock().push("start:never_started"),
                stop: Some(|c: &Ctx| c.log.lock().push("stop:never_started")),
            },
        ];

        ctx.reg.start_all(&ctx, &specs);
        assert_eq!(
            *ctx.log.lock(),
            vec![
                "start:first",
                "start:trigger_stop",
                "stop:first",
                "stop:trigger_stop",
            ]
        );
        assert_eq!(ctx.reg.snapshot().len(), 2);
        assert!(ctx.reg.snapshot().iter().all(|r| !r.active));
    }
}
