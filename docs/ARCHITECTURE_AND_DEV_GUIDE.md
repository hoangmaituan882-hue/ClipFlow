# ClipFlow（DATO-OCR）架构设计、开发文档与后续演进指南

> 本文档面向参与 ClipFlow（`DATO-OCR`）维护与功能扩展的工程师，基于 `v0.9-arch` 真实代码现状编写，涵盖**系统架构设计**、**开发与验证规范**以及**后续开发路线图**。
>
> 配套文档：
> - 插件开发协议：[docs/PLUGIN_DEVELOPMENT_GUIDE.md](PLUGIN_DEVELOPMENT_GUIDE.md)
> - UI 工程与动效设计：[docs/UI_ENGINEERING_DESIGN.md](UI_ENGINEERING_DESIGN.md)
> - 仓库工程纪律：[AGENTS.md](../AGENTS.md)

---

## 一、系统总体架构设计

ClipFlow 是一款基于 **Tauri v2（Rust）+ React 18 / TypeScript / Vite** 的桌面效率套件，核心理念是 **「原生引擎托底高频轻量态，WebView2 按需唤醒承载富交互，空闲彻底回收至纯 Rust 待机」**。

```mermaid
flowchart TB
  subgraph OS["操作系统层 (Windows / macOS)"]
    WinAPI["Win32 / Direct2D / DirectWrite / OLE / CoreAudio / UIA"]
    MacAPI["AppKit / CoreGraphics / Vision / ScreenCaptureKit"]
  end

  subgraph Platform["platform/ 跨平台边界层 (src-tauri/src/platform/)"]
    Facade["platform/mod.rs 统一抽象与无操作降级"]
    NativeHUD["native_hud.rs 共享 LayeredSurface + D2D/DW 渲染内核"]
    NativeViews["原生零 WebView2 视图<br/>native_toast / native_selbtn / native_ghost<br/>native_deck_pill / native_island_pill / native_capture"]
    Hooks["事件驱动系统钩子<br/>foreground_watch / selection_hook(位图门控) / backdrop"]
    Facade --> NativeHUD --> NativeViews
    Facade --> Hooks
  end

  subgraph Core["Rust 领域服务层 (src-tauri/src/)"]
    State["AppState (settings / visuals / paths / capture / db)"]
    Domains["领域模块<br/>capture · ocr · translate · clipboard · notes · island · screen_record · ai · sync · plugins"]
    Diag["diagnostics/ 真实内存追踪与模块控制<br/>PrivateWorkingSetSize / ri_phys_footprint · 9 模块归因 · 窗口定位与释放"]
    Lifecycle["lifecycle.rs + web_watch.rs + webview_env.rs<br/>窗口按需创建 / 闲置销毁 / 内存修剪 / 假死恢复"]
    DB["SQLite WAL 读写分离 (storage/)<br/>writer Mutex + reader pool (with_read) + FTS5"]
    Domains --> State
    Domains --> DB
    Domains --> Lifecycle
    Diag --> State
    Diag --> Lifecycle
  end

  subgraph UI["按需 WebView2 前端层 (src/)"]
    Entry["src/main.tsx (24 路由标签按需懒加载)"]
    IPC["src/lib/ipc/* + src/lib/events.ts (477 前端 / 478 后端命令 · 80 事件强契约)"]
    Views["重交互视图（用完闲置自动销毁）<br/>MainView · CaptureView · EditorView · IslandView<br/>NotesDeckView · NotesShelf · ScreenTimeWorkspace · YabbistirPanel"]
    Entry --> Views --> IPC
  end

  OS <--> Platform
  Platform <--> Core
  Core <--> IPC
```

### 1.1 目录与模块边界

| 目录 | 职责 | 关键约束 |
|---|---|---|
| `src-tauri/src/platform/` | 唯一允许出现 `#[cfg(windows)]` / `#[cfg(macos)]` / OS API 的隔离层 | 受 `scripts/verify.mjs` 静态扫描强门禁保护；历史白名单只减不增（当前 Win 10 / macOS 10） |
| `src-tauri/src/commands/` | 薄 Tauri `#[tauri::command]` 入口，仅做参数解析与权限/线程转发 | 业务逻辑下沉至领域模块；全部命令须在 `lib.rs` 注册并与前端 `src/lib/ipc/*` 100% 对齐 |
| `src-tauri/src/storage/` | SQLite WAL 数据层、Schema 迁移（当前至 v25）、FTS5 检索、孤儿文件清理 | 写操作走 `db.with(...)`，只读查询优先 `db.with_read(...)` 避免阻塞写入 |
| `src-tauri/src/settings/` | 按域拆分的配置结构（`capture`/`clipboard`/`notes`/`workspace`/`ai`/`translate`/`screen_record`） | 所有外部输入在 `settings/mod.rs::sanitized()` 集中校验与兜底 |
| `src-tauri/src/capture/` | 截图会话编排、`overlay.rs` 遮罩管理、原位翻译、录屏预处理 | 遵守 `CaptureHideGuard` 同步隐藏浮层规则，避免 Win10 HDR 黑条 |
| `src-tauri/src/island/` | 屏幕顶部灵动岛控制器、媒体/天气/音量/OSD 抑制（`RegisterHotKey` 无键盘低级钩子） | Windows 非工具栏收起态走原生 `native_island_pill`，40s 销毁 WebView2 |
| `src-tauri/src/notes/` | 边缘便签牌组、桌面纸卡、提醒触发器、目录双向同步（Obsidian） | Windows 收起态走原生 `native_deck_pill`，35s 销毁 WebView2 |
| `src-tauri/src/screen_record/` | 屏幕记忆采集、`ocr_pipeline/`（云/本地异步升级回填）、`pulse/` 遥测与时间线 | 锁屏/AFK 自动休眠；关闭时 Condvar 0Hz 挂起 |
| `src-tauri/src/diagnostics/` | 真实模块级内存采样、9 功能模块归因、工具/窗口释放与定位、模块热开关（`mod`/`modules`/`tools`/`actions`/`tests`） | 单文件全部 ≤ 800L；统一使用 `platform::is_window_visible`；严禁读取窗口标题或便签/剪贴板正文 |
| `src/lib/ipc/` & `src/lib/types/` | 按域拆分的前端 IPC 封装与 TypeScript 类型（禁用整包桶引入） | 禁止在新视图引入 `@/lib/ipc` 整包或 `@/ui/overlays` 非必要依赖，防止打包膨胀 |
| `src/views/` | 24 个多窗口/工作区 React 视图 + 懒加载面板与 CSS 拆分块 | 大面板与重样式须按需 `React.lazy()` + 独立 `styles/*.css` |

---

## 二、核心性能与内存架构（M1 → M4）

ClipFlow 的性能优化严格基于第一性原理：**把所有常驻成本打到 0 Hz CPU 与 0 常驻 WebView2**。

### 2.1 原生 Direct2D 分层表面引擎（`native_hud.rs`）

所有 Windows 原生轻量视图共享 [`platform/windows/native_hud.rs`](../src-tauri/src/platform/windows/native_hud.rs) 基础设施：

- **`LayeredSurface`**：`WS_POPUP | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST` + 自上而下 32bpp 预乘 BGRA DIB + `UpdateLayeredWindow`；**隐藏即调用 `release_dib()` 立即归还像素内存**，仅保留极轻 HWND 句柄复用。
- **`with_d2d` 共享上下文**：UI 线程懒初始化并复用单一 `ID2D1Factory` / `ID2D1DCRenderTarget` / `IDWriteFactory`（`ensure_dwrite()` 共享），固定 96 DPI 1:1 物理像素；内建 `D2DERR_RECREATE_TARGET` 断链自动重建并重试一次，以及 `DrawGuard` RAII 防 panic 污染 `BeginDraw` 状态。
- **零 WebView2 原生 HUD 家族**：
  - `native_toast.rs`：右下角最多 4 条堆叠轻提示，二分截断 2 行省略号，180ms/150ms 动画后立即 `KillTimer`。
  - `native_selbtn.rs`：划词浮钮（全部 5 种样式 + Rust 1:1 凸透镜色散折射 + `BrandMark` 矢量图标），直接消费 `&RgbaImage`，跳过 PNG + base64 编码与 WebView2 创建。
  - `native_ghost.rs`：剪贴板单选/多选叠放拖拽影子，支持 GIF 首帧安全解码（16 MiB 限额 + 帧合成）、路径逃逸/符号链接拦截、`present_in_place` 原位缩放与跨 DPI 锚定。
  - `tray.rs` + `effects.rs::sync_native_menu_theme`：托盘右键回归原生 Win32 菜单并同步 `uxtheme.dll` 深浅色，右键不再拉起 WebView2。

### 2.2 双态原生收起态 + 按需 WebView2 唤醒（`notes-deck` & `island`）

| 能力 | `notes-deck`（`native_deck_pill.rs`） | `island`（`native_island_pill.rs`） |
|---|---|---|
| **冷启动行为（Win）** | 直接进入原生边条，**0 WebView2 启动** | 非工具栏模式直接进入原生胶囊，**0 WebView2 启动** |
| **空闲轮询频率** | `notes-deck-watcher` 在 `WATCHER_WAKE_CV` 挂起（**0 Hz**；仅存在倒计时时 3s 定时刷新） | `island-watcher` 在 `WATCHER_WAKE_CV` 挂起（**0 Hz**；仅时钟整分/Ticker 切换时单次 `WM_TIMER`） |
| **原生直出能力** | Dots/Stack 双形态、置顶边、倒计时进度、逾期红点、400ms 脉冲、右键直接开管理器 | 贴顶凹肩 Bezier / 悬浮胶囊、经典双轨道 + 20×20 专辑封面、Ticker 滚轮切槽、1.2s 原生音量条、OLE `IDropTarget` 拖入唤醒 |
| **WebView2 保护门控** | `phase === 'resting' && !collapsing && !dragging && !dockHover && !nudge && !pulseColor && extendedIds.length === 0`（800ms 防抖） | `!toolbar && mode === 'collapsed' && !dropdown && !showingAsk/Voice/Banner && !pinned && !resizing && !fileDragOver && !recording && !taskInfo && !(lyricPill && playing) && !hasRunningQuickTimer`（3s 防抖） |
| **空闲销毁策略** | 返回原生态 **35s** 后销毁 WebView2 + `trim_process_memory()` | 返回原生态 **40s** 后销毁 WebView2 + `trim_process_memory()` |
| **全屏隐藏** | 事件驱动 `watch_foreground_changes`（`NATIVE_FS_SYNC_LOCK` 串行化，无轮询） | 同左，同时维护 `set_island_fullscreen_hint` |

### 2.3 Win32 / D2D 工程安全铁律（踩坑沉淀，新增原生窗口必守）

在 M2 / M3 多轮对抗审查中总结出 **6 条不可违背的铁律**：

1. **禁止跨 Win32 调用持有 `RefCell` 借用**：任何 `CreateWindowExW` / `ShowWindow` / `SetWindowPos` / `UpdateLayeredWindow` / `SetWindowDisplayAffinity` / `SetTimer` 都可能同步重入 `wndproc`。必须采用 **`CheckoutGuard`（`Option::take()` 移出到栈 + `thread_local! IN_USE: Cell<bool>` + `Drop` 归还并 `reconcile`）**，在 `show()` 中必须先拿到 `CheckoutGuard::enter()?` 再改静态原子状态。
2. **跨线程消息必须带代次（Generation）或读权威原子值**：`WM_APP_HIDE` 须校验 `SHOW_GEN` 防止滞后隐藏误杀新窗口；`WM_APP_CAPTURE_HIDE` 须读取权威 `HIDDEN_FOR_CAPTURE.load()` 而非把滞后 `wparam` 写回；`VISIBLE` 原子只在 UI 线程 `hide_inner()` 内清零。
3. **`WM_NCHITTEST` 必须符号扩展坐标**：多屏副屏可能为负坐标，必须使用 `(lparam.0 as i32) as i16 as i32` 与 `((lparam.0 as i32) >> 16) as i16 as i32`；透传区域返回 `HTTRANSPARENT as isize`，命中的透明边缘缝隙需绘制 `alpha = 1/255` 像素以确保 `ULW_ALPHA` 命中。
4. **`WM_NCDESTROY` 清理与重创建兜底**：`LayeredSurface::drop` 必须先 `DestroyWindow` 再移除 `HOOKS`，让自定义 `wndproc` 收到 `WM_NCDESTROY` 并归零 `SURFACE_HWND`；下次 `show()` 若发现 `SURFACE_HWND == 0` 须丢弃失效 `guard.state` 重建窗口。
5. **Direct2D `PushLayer`/`PopLayer` 与 `ManuallyDrop`**：`PopLayer()` 在 `Ok`/`Err` 路径都必须执行，且 `ManuallyDrop::into_inner(lp.geometricMask)` 必须在 `PopLayer()` **之后**释放。
6. **Tauri v2 后端事件监听**：监听 `app.emit_to(label, ...)` 发出的定向事件时，后端必须使用 `app.listen_any(...)` 而非 `app.listen(...)`（后者仅接收广播目标），且用 `AtomicBool::swap(true, AcqRel)` 保证全进程仅注册一次；切勿与 `when_ready` 重放叠加导致双触发（仅在 `!lifecycle::is_ready(label)` 时重放）。

### 2.4 后台唤醒与钩子最小化

- **零全局低级键盘钩子**：`island/osd_suppress.rs` 已彻底移除 `WH_KEYBOARD_LL`，改用隐藏窗口 `RegisterHotKey`（冲突时原子回滚降级至 WinEvent 层），并用 `PeekMessageW(PM_NOREMOVE)` + `HANDLE` 持锁串行化杜绝启动/停止死锁。
- **低级鼠标钩子门控**：`selection_hook.rs` 对 `WM_MOUSEMOVE` 无锁短路；`PointerDown` 派发受 `PopupDismissFlag` 位图门控（无活跃浮层时日常点击 0 UI 线程唤醒）；UIA `elements::warm_up` 仅在开启划词跟随时于双击/三击非本进程窗口触发。
- **后台线程全部事件化/条件变量化**：`otp-expire`、`ocr-reaper`、`latex-idle`、`window-release`、`tracker_loop`、`capture_worker`、`input_stats`、`island/weather`、`notes/folder_sync` 在空闲或禁用时均在 `Condvar`/`Notify` 上 **0 Hz 挂起**。

### 2.5 前端渲染与打包架构

- **CSS 级联安全懒拆分**：
  - `screen-time.css`（14,584L → 20 个有序核心 `@import` + 12 个懒加载子页样式，主包降至 **126.2 kB**，`reduced-motion.css` 严格末位）；
  - `island.css`（8,544L → **1,956L** 核心 + 14 个懒加载面板样式，首屏 CSS **< 15 kB**，减少 ~90%）；
  - `tokens.css` 补全 `--cn-font-sans` 与 `--cn-font-serif` 的 `:root:lang(ja)` 日文字体覆盖。
- **列表虚拟化与单菜单实例**：
  - `src/ui/overlays.tsx` 提供共享 `<FloatingContextMenu>`（Portal 锚定 `document.body` + 捕获阶段滚动关闭 + 左键点击穿透拦截 + 右键无缝切换目标），消除每卡片挂载一个 Radix `ContextMenu` 的开销；
  - `LibraryPage.tsx`（分组网格虚拟化 + `data-tip` 直挂）、`OcrHistoryPage.tsx`（列表虚拟化 + 后端 Migration 25 `ocr_records.thumb_path` 缩略图联查）、`YabColumnList.tsx`（多列剪贴板按列虚拟化 + O(1) 预计算偏移量驱动 `FluidSelectionPill`）。
- **零 rAF 强制回流**：动画画布（`ThoughtMatrix`、`MemoryRecallStage`）用 `ResizeObserver` 缓存尺寸；窗口裁剪（`regionSender.ts`）合并上限 + 拖拽释放立即收缩；字体预览（`NoteFontSettings`）按需加载避免 45 MB 瞬时解码峰值。

### 2.6 真实模块级内存追踪与控制架构（`diagnostics/` + macOS HIG 面板）

为彻底告别“只报总内存或虚构均分”的黑盒诊断，内存模块拆分为 `src-tauri/src/diagnostics/{mod,modules,tools,actions,tests}.rs`（单文件全部 ≤ 800 行）与前端 `src/views/main/Memory{PerformancePanel,SegmentBar,ModuleDrawer}.tsx`：

1. **真实 OS 进程口径（1:1 对齐系统监视器）**：
   - **Windows**：`platform/windows/webview_idle.rs` 优先通过 `K32GetProcessMemoryInfo` 读取 `PROCESS_MEMORY_COUNTERS_EX2::PrivateWorkingSetSize`（与任务管理器一致，杜绝多 WebView2 进程重复计入共享 `msedge.dll`），低版本安全回退至 `PROCESS_MEMORY_COUNTERS_EX`；`platform/windows/process.rs::list_job_children()` 以非创建方式扫描当前 Job Object 子进程，兜底纳入 `ffmpeg` 等临时子进程。
   - **macOS**：`platform/macos/process.rs` 通过 `proc_pid_rusage(RUSAGE_INFO_V4)` 读取 `ri_phys_footprint`（编译期断言结构体大小与偏移量，与活动监视器一致）。
2. **进程内无锁 O(1) 缓存统计与诚实归因**：
   - 7 处原生 D2D / 分层窗口（`native_island_pill` / `native_deck_pill` / `native_toast` / `native_selbtn` / `native_ghost` / `native_capture` / `backdrop`）以 `AtomicU64` 维护实时 `LIVE_BYTES`（隐藏或 `resize_dib` 失败立即归零）；业务侧同步采集 SQLite `sqlite3_memory_used()`、LaTeX ONNX 真实 `display_bytes()` 加载增量、OCR 缓存任务、AI 缓存图、灵动岛封面/歌词缓存与截屏会话缓冲。
   - **三条铁律**：唯一 OS PID 绝不重复累加；共享同一 WebView2 Renderer PID 的窗口只把真实占用归属主窗口、同 PID 其余窗口诚实标注「共用」；当进程内原生缓冲逻辑统计高于主进程当前 `working_set_bytes`（例如 `trim_process_memory()` 之后）时按比例封顶，保证 **9 大模块之和 ≤ 进程总内存**。
3. **可控闭环与安全边界**：
   - 新增 `system_reclaim_module`、`system_locate_window`、`system_close_window`、`system_toggle_module` 4 个命令，与 `system_reclaim_memory`（含 `cachesCleared` 回报）联动；
   - `close_window` 统一走预清理（`editor::close`、`PopupDismissFlag`、便签 `notes::close_editor_by_label` 按 `EDITOR_BINDINGS` 实时解绑）+ `win.destroy()`，避免触发 `CloseRequested` 拦截导致 `lifecycle::READY` 失步；
   - `locate_window` 对原生胶囊触发 400ms 高亮脉冲（0 WebView2 唤醒），对已隐藏的非显式可唤起窗口（如 `capture-*`、后台 `island`/`notes-deck`）拒绝复活；全路径统一通过 `platform::is_window_visible` 判断可见性。
4. **macOS HIG 界面克制**：
   - 对标 macOS 系统设置「储存空间」：顶部大字号等宽总内存 + 14px 语义分段条 + 9 模块稳定排序列表；点击模块展开 54px 左缩进下沉抽屉查看开关、工具/模型/缓存（支持按引擎卸载、清缓存与 `input_stats`/`lan_sync`/`webdav_sync` 独立开关）及自然语言窗口名；PID 与进程树折叠收进底部默认关闭的「技术详情」且不污染设置搜索。

---

## 三、本地开发与验证规范

### 3.1 环境准备（Windows 缓存隔离）

仓库所有构建产物与包缓存统一隔离在 `E:` 盘，**严禁在未加载 `env.ps1` 的情况下直接运行 `cargo` / `pnpm`**：

```powershell
# 在 DATO-OCR 根目录先导入父目录环境变量（缓存统一隔离在工作区外盘）
. '..\env.ps1'

# 日常开发：仅构建并更新本地调试版（自动跳过无变动的前端打包）
& '..\update-dev-app.ps1'
# 强制重建前端
& '..\update-dev-app.ps1' -ForceFrontend
```

> 常规迭代禁止调用 `build-portable.ps1` 或 `release.mjs`（开启 LTO 耗时长且影响本地调试节奏）。

### 3.2 分层验证门禁（L0 – L3）

提交代码前务必通过对应层级门禁（统一入口 `..\verify.ps1`）：

| 层级 | 命令 | 耗时 | 覆盖范围 |
|---|---|---|---|
| **L0** | `..\verify.ps1 L0` | < 5s | 跨平台边界（`platform/` 铁律）、文件规模门禁（新增 `.rs/.ts/.tsx/.css` 硬上限 1000L / 建议 ≤ 800L）、IPC/事件契约对齐、三语 i18n 键一致性、改动文件 ESLint |
| **L1** | `..\verify.ps1 L1` | 30–70s | L0 + `tsc --noEmit` + 关联 Vitest + `cargo check --lib` + 定向/全量 `cargo test --lib` |
| **L2** | `..\verify.ps1 L2` | ~2m | 合并前全量门禁：全仓 ESLint + 全量 Vitest + `vite build` + 包体积预算 + 全量 Rust 单元测试 |
| **L3** | `..\verify.ps1 L3 -Suite bench\|hw\|live` | 按需 | 真实环境验收：60s 磁盘压力（`bench`）、本地抓屏/OCR 硬件冒烟（`hw`）、在线翻译/AI 接口（`live`） |

### 3.3 高频开发 Checklist

- **新增一个 Tauri 命令**：
  1. 在 `src-tauri/src/commands/<domain>.rs` 编写薄命令；
  2. 在 `src-tauri/src/lib.rs` 的 `invoke_handler` 注册；
  3. 在 `src/lib/ipc/<domain>.ts` 添加类型化封装；
  4. 运行 `..\verify.ps1 L0` 确认 `check-ipc-contract.mjs` 通过。
- **新增一个前后端事件**：
  1. 在 `src-tauri/src/events.rs` 定义常量；
  2. 在 `src/lib/events.ts` 声明 payload 类型；
  3. 若后端也需监听 `emit_to` 事件，使用 `app.listen_any(...)` + `AtomicBool` 去重。
- **新增一个用户设置项**：
  1. 在 `src-tauri/src/settings/<domain>.rs` 加字段与默认值，并在 `settings/mod.rs::sanitized()` 做合法值白名单清洗；
  2. 在 `src/lib/types/core.ts` 同步前端类型；
  3. 在 `src/i18n/{zh-CN,en-US,ja-JP}.ts` 同步补全三语 key（遵循 macOS HIG 克制原则，不写多余解释副标题）；
  4. 在 `commands/system.rs::settings_set` 触发对应子系统的热生效函数（如 `reconfigure`）。
- **新增一个懒加载面板或样式文件**：
  1. 新 CSS 文件严格控制在 **≤ 800 行**，直接由对应的 `React.lazy()` 组件引入；
  2. 注意 CSS 注入顺序：若全局外层样式（如 `island-toolbar.css`）需要覆写懒加载组件内样式，须用更高特异性选择器，避免懒加载 `<style>` 后插导致级联反转。
- **Rust 代码红线**：
  - 非测试代码启用 `#![deny(clippy::unwrap_used, clippy::expect_used)]`；
  - `platform/` 之外严禁 `#[cfg(windows)]`、`#[cfg(macos)]` 或直接调用 OS crate；
  - 锁顺序纪律：切勿在持有业务 `Mutex`（如 `DECK` / `ISLAND` / `STATE`）期间执行 `DestroyWindow`、`join()`、COM `Drop` 或 `ForegroundWatchGuard` 销毁。

---

## 四、当前进度与后续开发路线图

### 4.1 `v0.9-arch` 已达成里程碑

| 阶段 | 核心交付 | 关键量化结果 |
|---|---|---|
| **P0 – P2.3** | 后端大模块拆分、IPC/平台/规模门禁、`SettingsPage`/`CaptureView`/`IslandView`/`Notes` 懒拆分 | 首屏 `index.html` 407 → 272 kB；`SettingsPage` −94%；`NotesShelfWorkspace` −30.9% |
| **M1** | WinRT `BACKDROPS` 泄漏修复、全后台线程 `Condvar` 0Hz 挂起、SQLite 读写分离与覆盖索引、60fps 零回流 | 后台空闲唤醒数降幅 > 90%；`Pulse`/`Frames`/`ThoughtMatrix` 消除无意义重绘与回流 |
| **M2** | 共享 `native_hud.rs` + 原生 Toast / 划词浮钮 / 拖拽影子 / 原生深色托盘菜单；移除 `WH_KEYBOARD_LL` | 消除 4 类高频微浮层 WebView2；Windows 平台白名单 11 → 10 |
| **M3 Wave 1** | `notes-deck` 原生 D2D 折叠边条（35s 销毁）、`screen-time.css` & `island.css` 级联安全懒拆分、3 大列表虚拟化 + OCR 缩略图 | `IslandView` 首屏 CSS **< 15 kB**（−90%）；`ScreenTime` 主 CSS **126.2 kB**；300 卡片页 Radix 菜单 300 → 1 |
| **M3 Wave 2** | `island` 原生 D2D 折叠胶囊（40s 销毁、0Hz 挂起、1.2s 原生音量条、OLE `IDropTarget` 拖入唤醒、140ms 悬停意图防误触） | `island` 与 `notes-deck` 双双实现空闲 0 WebView2 与 0Hz 轮询 |
| **M4** | 硬件 `ID2D1HwndRenderTarget` 原生截图选区层（`native_capture*.rs`）、`overlay_memory_mode` 策略与全仓 22 处 `webview_env::build_with_retry` | **关闭所有窗口后实现全功能 0 WebView2 常驻待机（~20–35 MB 纯 Rust）**；`verify:L2` 全绿（443/443 Rust 单测） |
| **Memory Tracker** | `PrivateWorkingSetSize` / `ri_phys_footprint` 真实采样、`diagnostics/` 拆分与 9 模块归因、窗口定位/关闭/模块开关、macOS HIG 界面与三语打磨 | `diagnostics/` 全文件 ≤ 800L；**450/450 Rust 单测** + **320/320 Vitest** + 3,197 × 3 i18n 全绿（`verify:L2` 11/11 PASS） |

### 4.2 已落地的 M4 零常驻 WebView2 待机架构要点

M4 打通了最后一个常驻阻塞点 `capture-{primary}`，实现全功能开启下的真正 **0 `msedgewebview2.exe` 待机**：

1. **硬件加速原生截图选区层（`src-tauri/src/platform/windows/native_capture.rs` + `native_capture_draw.rs`）**：
   - 使用不透明全屏 `WS_POPUP` HWND + 硬件 `ID2D1HwndRenderTarget`，会话启动时将 `Arc<RgbaImage>` 经 SSSE3 快速路径一次性上传为 GPU `ID2D1Bitmap`；
   - 4K 画面单帧渲染 **< 0.8 ms**（120–240Hz 跟手），首帧即带 6× 最近邻放大镜、智能窗口/UIA 元素吸附与滚轮层级穿透、完整 `FrameStyle`、自由套索与取色；`hide_all()` / `hide_monitor()` 立即释放全部 GPU 位图与渲染目标（空闲 0 VRAM）；
   - **0 WebView2 直出快路径**：`Esc` 取消、`C`/`Shift+C`/`P` 取色贴色、`F3` 极速 OCR、`Enter`/`Ctrl+C`/`Ctrl+S`/`F2` 长截图回车全程不启动任何 WebView2；
   - **无闪原子交接（`HandoffEdit`）**：普通截图框选松手时锁定选区画面，仅在当前操作屏按需拉起 `capture-{M}` WebView2，`CaptureView.tsx` 首帧以 `initialSelection` 进入 `editing` 标注态，在同一 UI 线程帧内与 `backdrop` 原子切换，隐藏原生选区层。
2. **遮罩内存策略设置项（`CaptureSettings.overlay_memory_mode`）**：
   - `idle_release`（Windows 默认）：空闲 45s 自动销毁 `capture-{primary}`（副屏 20s）；
   - `release_on_close`：截完 500ms 立即销毁，极速归零 WebView2；
   - `keep_alive`（macOS 默认）：保留传统常驻预热模式作为回退逃生舱。
3. **全仓 22 处 `webview_env::build_with_retry` 退进程 1–5s 竞态保护**：
   - 覆盖 `main` / `toast` / `capture-*` / `island` / `notes-*` / `clipboard` / `pin-*` / `ocr` / `ai` / `editor` / `recedit` / `popmenu` / `translate` / `spotlight` / `screen-time*` 全部窗口创建入口；当最后一个 WebView2 销毁后 1–5s 内立即新开窗口遇到退出中共享 `ENV` 报 `RPC_E_DISCONNECTED` / `ERROR_INVALID_STATE` 时，自动清空失效 `ENV` 并无感重试一次。

### 4.3 中长期演进方向（M4 与 Memory Tracker 之后）

1. **P3 平台白名单清零与 macOS 对等演进**：
   - 逐步将 `LEGACY_PLATFORM_ALLOWLIST`（当前 Win 10 / macOS 10 个文件，如 `island/{controls,live,mixer,osd_suppress}.rs`、`screen_record/pulse_sensors.rs`、`wm.rs`）迁入 `platform/windows/`，目标清零；
   - macOS 侧评估基于 CoreGraphics / `CALayer` 的轻量原生 Toast / SelBtn / 折叠胶囊对等实现，同步压低 macOS 待机内存。
2. **超大存量文件持续拆解（基于 `a2f0149` 真实行数盘点）**：
   - **Rust 端 Top 拆解目标**：
     - `src-tauri/src/notes/mod.rs`（**3,040L** → 拆出 `notes/deck.rs` 与 `notes/editor_motion.rs`）
     - `src-tauri/src/island/weather.rs`（**2,539L** → 拆出 provider / cache / render model）
     - `src-tauri/src/platform/mod.rs`（**1,991L** → 按子域拆出原生视图桥接与系统能力门面）
     - `src-tauri/src/mcp/tools.rs`（**1,944L** → 按领域分组拆出工具处理器）
     - `src-tauri/src/island/mod.rs`（**1,914L** → 拆出 `island/native_pill.rs` 编排层）与 `island/controls.rs`（**1,848L**）
     - `src-tauri/src/ocr/table.rs`（**1,768L**）与 `src-tauri/src/capture/region_translate.rs`（**1,712L**）
   - **前端 TSX Top 拆解目标**：
     - `src/views/clipboard-panel/yabbistir/YabbistirPanel.tsx`（**2,934L** → 键盘状态机与预览浮层 hooks）
     - `src/views/island/IslandView.tsx`（**2,699L** → 进一步抽取手势/缩放控制器）
     - `src/views/notes-editor/NoteEditorView.tsx`（**2,517L**）与 `src/views/notes/NoteRichEditor.tsx`（**1,999L**）
     - `src/views/capture/CaptureView.tsx`（**2,475L**）
     - `src/views/screen-time/assistant/AiAssistantWorkspace.tsx`（**2,254L**）、`storage/StorageWorkspace.tsx`（**1,924L**）、`calendar/DriftyCalendarPage.tsx`（**1,885L**）
     - `src/views/notes-deck/NotesDeckView.tsx`（**1,856L**）
   - **前端 CSS Top 拆解目标**：
     - `src/views/notes-manager/shelf/notes-shelf.css`（**4,167L**）
     - `src/views/input-stats/input-stats.css`（**3,200L**）
     - `src/views/main/main.css`（**2,776L** → 优先拆出 `memory-panel.css` 等按设置分区懒加载的样式块）
     - `src/views/screen-time/simple/simple.css`（**2,409L**）、`src/views/main/island-studio.css`（**2,384L**）、`src/views/clipboard-panel/yabbistir/yabbistir.css`（**2,301L**）
3. **高频轻浮层原生化（路线 C）与长期原生 UI 演进**：
   - **短期性价比路线（路线 C）**：复用现有 `native_hud.rs` / 硬件 Direct2D，把高频微窗 `pin-*`、`pin-color-*` 与 `popmenu` 原生化（几百行 Rust、零第三方 UI 框架依赖、视觉无感升级），进一步消灭日常交互中的瞬时 WebView2 唤醒；
   - **长期探索路线**：如需彻底移除 WebView2 实现全开多窗 < 60 MB，可先以独立 crate 做 GPUI Spike 验证（编译速度、Win32 毛玻璃/混合 DPI 挂载、中日文 TSF IME 与 1:1 复刻 `spotlight`），再决定是否推进全量迁移。
4. **自动化性能基准与 L3 回归守护**：
   - 在 `scripts/` 增加可重复的待机指标采集脚本（空闲 60s 后自动统计进程树数、Private Working Set、线程上下文切换次数、冷热 `F1` 到首帧耗时），纳入发版前 L3 验收基线，防止后续功能迭代引入隐性常驻 WebView2 或高频轮询回归。
5. **插件生态与可视商店深化**：
   - 基于 `docs/PLUGIN_DEVELOPMENT_GUIDE.md` 完善插件权限声明、签名校验与按需沙盒加载，确保未启用插件对启动与待机内存保持 0 开销。
