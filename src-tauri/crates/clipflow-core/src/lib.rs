//! ClipFlow 纯业务逻辑核心 crate（零 Tauri / 零 Win32 / 零 UI 依赖）。
//!
//! 渐进式 Cargo Workspace 的首个独立子 crate：
//! - 放纯数据结构、纯状态机与纯算法；
//! - `cargo test -p clipflow-core` 秒级完成，不触发 Tauri / WebView2 链接。

pub mod convert;
pub mod privacy;
pub mod reminder;
pub mod tokenize;
