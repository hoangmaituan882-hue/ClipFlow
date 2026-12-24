//! 运行期设置原子读写锁、并发修改入口与跨窗口三路合并服务。
//!
//! 位于 `settings` 领域层（而非 `commands` 层），确保各领域模块修改设置时保持严格单向依赖，
//! 杜绝 `domain -> commands -> domain` 反向耦合。

use tauri::AppHandle;

use crate::error::AppResult;
use crate::state::state;

use super::Settings;

/// 设置一次只改一个：拖滑杆、取色时前端会连着发好几次，同时写同一个临时文件会互相
/// 踩掉（"系统找不到指定的文件"），前后比较也会错乱。
static SETTINGS_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// 在全局设置写锁保护下执行回调（供 `commands::system::settings_set` 与领域修改共用同一把锁）。
pub(crate) fn with_settings_lock<R>(f: impl FnOnce() -> R) -> R {
    let _guard = SETTINGS_LOCK.lock();
    f()
}

/// Rust 领域侧改设置（和界面保存走同一把锁，不会互相覆盖）。
pub(crate) fn update_settings_with(
    app: &AppHandle,
    f: impl FnOnce(&mut Settings),
) -> AppResult<Settings> {
    let st = state(app);
    with_settings_lock(|| {
        let mut next = st.settings();
        f(&mut next);
        st.update_settings(app, next)
    })
}

/// 跨窗口设置三路合并：仅把客户端相对其 `base` 快照真正修改过的字段写到服务端最新 `server` 上，
/// 未改动的字段保留服务端最新值，避免多窗口旧快照回退彼此的授权开关、抓帧目录或维护策略（Important 4）。
pub(crate) fn merge_json_three_way(
    server: &mut serde_json::Value,
    base: &serde_json::Value,
    next: &serde_json::Value,
) {
    if next == base {
        return;
    }
    match (server, base, next) {
        (
            serde_json::Value::Object(srv_map),
            serde_json::Value::Object(base_map),
            serde_json::Value::Object(next_map),
        ) => {
            for (k, next_v) in next_map {
                match base_map.get(k) {
                    Some(base_v) if base_v == next_v => {}
                    Some(base_v) => {
                        if let Some(srv_v) = srv_map.get_mut(k) {
                            merge_json_three_way(srv_v, base_v, next_v);
                        } else {
                            srv_map.insert(k.clone(), next_v.clone());
                        }
                    }
                    None => {
                        srv_map.insert(k.clone(), next_v.clone());
                    }
                }
            }
            for k in base_map.keys() {
                if !next_map.contains_key(k) {
                    srv_map.remove(k);
                }
            }
        }
        (srv, _, _) => {
            *srv = next.clone();
        }
    }
}
