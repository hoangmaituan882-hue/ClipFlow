# ClipFlow 伴侣插件开发规范与 AI 提示词文档

> 本文档面向 **人类开发者（含新手）** 与 **AI 编程助手（Claude / Codex / Gemini / Cursor 等）**，完整覆盖 **架构选型、极速编译与实时热重启调试、常用动效与 UI 范式、Rust + GPUI 0.3 实战、Go + MyGo 实战、宿主集成协议、GitHub 发布上架** 与 **开箱即用 AI 系统提示词**。
>
> - **官方标杆实现**：
>   - **全功能原生桌面端（推荐）**：[Day0](https://github.com/hoangmaituan882-hue/Day0)（Rust + GPUI 0.3 + Direct3D 11，日历/待办/屏幕时间复盘）
>   - **极轻悬浮窗小工具（备选）**：[ftop-win](https://github.com/hoangmaituan882-hue/ftop-win)（纯 Go + MyGo + Direct3D 11，~15–24 MB 内存系统监视器）
> - **ClipFlow 主仓**：[hoangmaituan882-hue/ClipFlow](https://github.com/hoangmaituan882-hue/ClipFlow)

---

## 一、设计哲学与技术栈选型

### 1.1 为什么采用「独立进程伴侣插件」
- **主包零捆绑**：插件托管在各自独立 GitHub 仓库，用户按需从插件商店下载并经 SHA-256 校验安装，不增加 ClipFlow 主包体积、启动时间与常驻内存。
- **独立生命周期与故障隔离**：插件独立进程运行，支持独立双击使用、随 ClipFlow 自动启动、侧边栏一键唤起与可选退出联动；单个插件异常不会影响主程序剪贴板、截图或 OCR。
- **实测资源透明**：ClipFlow 插件商店通过系统 API（Windows `GetProcessMemoryInfo`）每 3 秒实测并展示运行中插件的工作集内存，鼓励每个插件做到原生轻量。

### 1.2 双推荐原生技术栈对比

| 维度 | **路线 A：Rust + GPUI 0.3（首选推荐）** | **路线 B：Go + MyGo（极轻悬浮窗备选）** | 不推荐：Electron / 独立 WebView |
|---|---|---|---|
| **适用场景** | 完整桌面效率软件、多视图工作台、复杂表单/拖拽/本地数据库、需复用核心到移动端 | 极简悬浮条、系统状态监视窗、托盘小工具、高频数据仪表盘 | — |
| **典型内存** | ~55–85 MB（零浏览器内核） | **~15–24 MB**（配 24 MiB 软上限） | 180–350 MB+ |
| **渲染能力** | Direct3D 11 / Metal 原生 GPU，120fps 物理弹簧，静止 0% CPU | Direct3D 11 原生 GPU + Win11 Acrylic 亚克力材质，静止 0% CPU | DOM 重排 + 多进程合成开销 |
| **增量编译速度** | 配置 `debug = 0` + `lld-link` 后 **1.5–4 秒** | 纯 Go 零 CGO，增量编译 **0.5–1.5 秒** | 打包重、冷启慢 |
| **安装包体积** | 单二进制 ZIP ~8–15 MB | 单二进制 ~10–13 MB（不含大字体） | 80–150 MB+ |
| **宿主数据直连** | 零拷贝只读直连 SQLite WAL（`rusqlite`）、原生 Win32 API | 通过 `purego`/Win32 DLL 调用或本机 MCP 通信 | 需额外后端桥接 |
| **标杆参考** | [Day0](https://github.com/hoangmaituan882-hue/Day0) | [ftop-win](https://github.com/hoangmaituan882-hue/ftop-win) | — |

---

## 二、标准开发架构

### 2.1 路线 A：Rust + GPUI 0.3（Cargo Workspace 四层架构）
所有 Rust + GPUI 插件均应采用 **Workspace 分层架构**，将纯业务逻辑与 GPU 视图彻底解耦：

```text
<plugin-repo>/
├── Cargo.toml                       # Workspace 根配置 + 极速开发 Profile + 发版 ThinLTO Profile
├── rust-toolchain.toml              # 锁定稳定 Rust 版本（避免干扰本机其他项目）
├── .cargo/
│   └── config.toml                  # 并发度 jobs = 8（不写本机绝对路径，兼容 CI）
├── dev.ps1                          # 极速监听热重启脚本（保存 .rs 自动秒编并刷新窗口）
├── plugin.json                      # ClipFlow 插件商店元信息清单（放 main 分支根目录）
├── DESIGN.md                        # 本插件视觉/动效/渲染红线与可复用原语清单
├── crates/
│   ├── <plugin>-core/               # 【大脑层】纯 Rust：领域模型、SQLite 存储、算法/解析器、
│   │                                # ClipFlow 只读直连、备份/同步（严禁依赖 gpui 或窗口 crate）
│   ├── <plugin>-app/                # 【界面层】GPUI 0.3：Win32 单实例锁、无边框原生窗口、
│   │                                # 主题色板、弹簧动效原语、自定义控件与主视图
│   ├── <plugin>-ffi/                # 【可选】跨端 C-ABI / FFI 桥接（给 Flutter/Swift 移动端共用 core）
│   └── <plugin>-server/             # 【可选】无头自托管同步/备份服务（复用 core，零 GUI 依赖）
├── assets/                          # 图标（.ico / .png）、嵌入式资源
└── .github/
    └── workflows/
        └── release.yml              # 推送 v* Tag 自动编译、打 ZIP、算 SHA-256 并发布 Release
```

### 2.2 路线 B：Go + MyGo（纯 Go 轻量分层架构）
参考 `ftop-win`，保持无 CGO 纯 Go 结构，编译零配置、单文件可执行：

```text
<plugin-repo>/
├── go.mod                           # 依赖 github.com/egoist/mygo（零 CGO）
├── main.go                          # 内存控制、MyGo 窗口与托盘生命周期、采样循环、原生拖拽
├── dev.ps1                          # 监听 *.go 自动秒编热重启脚本（< 1s 刷新）
├── plugin.json                      # ClipFlow 插件商店元信息清单
├── config.json                      # （可选）默认配置文件模板
├── assets/                          # 应用图标（.ico / .png）与生成工具
├── fonts/                           # （可选）外部 CJK TTF 字体，运行时按需懒加载
├── rsrc_windows_amd64.syso          # （可选）嵌入 Windows EXE 图标资源
└── internal/
    ├── <domain>/                    # 【采集/业务层】纯 Go 数据采集、算法与单元测试（零 UI 依赖）
    └── panel/                       # 【渲染层】theme.go / motion.go / scene.go / layout / config.go / fonts.go
```

### 2.3 通用架构硬约束
1. **核心层零 GUI 依赖**：`<plugin>-core`（Rust）或 `internal/<domain>`（Go）严禁引入窗口/GPU 渲染库，确保核心逻辑可用 `cargo test` / `go test` 毫秒级独立回归。
2. **SQLite 演进幂等兼容**：新增字段一律带默认值（Rust `#[serde(default)]`），启动打开旧库时使用幂等 `ALTER TABLE ... ADD COLUMN ...` 自动平滑迁移。
3. **渲染与计算分离**：绘制函数禁止执行同步磁盘 I/O 或全表 SQL 扫描；耗时聚合应按版本号（如 `PRAGMA data_version`）或键签名做只读缓存，在后台线程计算完毕再推送 UI 重绘。
4. **开源许可合规**：插件及全部第三方依赖须使用与 **GPL-3.0 兼容** 的协议（MIT / Apache-2.0 / BSD / MPL-2.0 / GPL-3.0）。

---

## 三、与 ClipFlow 宿主的集成协议

宿主管理器实现位于主仓 `src-tauri/src/plugins/mod.rs`，插件与 ClipFlow 遵守以下确定性协议：

### 3.1 安装形态、目录与数据持久化
- **托管模式（商店下载 / 本地导入）**：安装在 `<ClipFlow数据目录>/plugins/<id>/`，包含 `<exe_name>`、`manifest.json`（由 ClipFlow 自动写入）、可选 `config.json` 与 `fonts/`。
- **本地关联模式（Link）**：ClipFlow 零拷贝直接启动开发者本机原路径 `.exe`，保留原工作目录与配置。
- **更新与卸载保护**：
  - 商店 ZIP 原地更新时，若目标目录已存在 `config.json`，ClipFlow 会**自动跳过覆盖**；
  - 卸载托管插件默认保留用户配置与数据；
  - **推荐存储约定**：插件自有数据库在**无同目录 `portable` 标记**时存放在系统标准目录（Windows `%APPDATA%\<AppName>\`，macOS `~/Library/Application Support/<AppName>/`），确保无论独立运行还是托管升级均共享同一份数据、零丢失；同目录存在 `portable` 文件时切换 `./data/` 便携模式。

### 3.2 环境变量与 ClipFlow 数据多级发现
ClipFlow 启动插件时自动设置工作目录为插件所在目录，并注入：

| 环境变量 | 说明 |
|---|---|
| `CLIPFLOW_DATA_DIR` | 当前活跃 ClipFlow 数据根目录（已适配便携版、自定义迁移目录与测试隔离目录） |
| `CLIPFLOW_DB_PATH` | 当前活跃 `chenocr.db` 绝对路径 |

独立启动（未通过 ClipFlow 拉起）时，按优先级回退探测 ClipFlow 数据：
1. 插件自身设置中的手动指定目录
2. 环境变量 `CLIPFLOW_DB_PATH` / `CLIPFLOW_DATA_DIR`
3. `%LOCALAPPDATA%\ClipFlow\runtime.json`（ClipFlow 启动自动写入 `{ "dataDir", "dbPath", "updatedAtMs" }`）
4. `%APPDATA%\ClipFlow\data-location.json` → 默认 `%APPDATA%\ClipFlow\chenocr.db`
5. 多候选探测时优先选包含目标表且 `(MAX(timestamp), max(mtime(db), mtime(wal)))` 最新的库。

### 3.3 访问 ClipFlow 数据的安全红线
- **只读直连 SQLite WAL（查询屏幕时间等高频统计）**：
  - **严禁直接写入 `chenocr.db`！**
  - 打开标志：`SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` + `PRAGMA query_only = ON;` + `PRAGMA busy_timeout = 5000;`。
  - Windows 若遇未 checkpoint 的 `-wal` 报 `SQLITE_READONLY_RECOVERY`，可安全降级为 `SQLITE_OPEN_READ_WRITE` 并**立刻执行 `PRAGMA query_only = ON;`**（仅建立 `-shm` 索引，仍零写入）。
  - 变更检测使用 `PRAGMA data_version`，无变化时零查询。
- **读写剪贴板 / OCR / 便签（通过本机 MCP）**：
  - 读取 `<CLIPFLOW_DATA_DIR>/mcp.json`（含 `{ "port", "token", "path": "/mcp" }`），请求 `http://127.0.0.1:<port>/mcp` 并带 `Authorization: Bearer <token>`，遵守用户在 ClipFlow 中的授权开关。

### 3.4 进程生命周期、单实例与优雅退出（必做）
1. **单实例互斥锁**：Windows 使用 `CreateMutexW("Local\\<PluginName>SingleInstanceMutex")`，若已存在则查找主窗口 `ShowWindow(SW_RESTORE / SW_SHOW)` + `SetForegroundWindow` 后退出，防止重复多开。
2. **主窗有效尺寸**：ClipFlow 的 `focus_process_window` 会跳过 `< 60×40px` 隐藏辅助窗，确保主窗为可见顶级窗。
3. **1 秒内响应 `WM_CLOSE`**：ClipFlow 停止插件或退出联动时，先发 `WM_CLOSE` 并等待 **1200ms**，超时才强杀。收到 `WM_CLOSE` 须在 1 秒内落盘状态、销毁系统托盘图标并退出。
4. **发布版无黑框**：Rust 加 `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`；Go 编译参数加 `-ldflags="-s -w -H=windowsgui"`。

---

## 四、极速编译、实时预览与新手调试工作流

让原生桌面插件做到**“改一行代码 → 1~3 秒自动看到窗口变化”**，核心秘诀在于：**跳过调试符号与优化开销 + 换掉慢速链接器 + 文件监听自动热重启 + 隔离测试数据**。

### 4.1 Rust + GPUI：把增量编译压到 1.5–4 秒
在 Workspace 根 `Cargo.toml` 固定以下 Profile（已在大规模 GPUI 与 Tauri 项目实测验证）：

```toml
[profile.dev]
opt-level = 0         # 自研代码跳过 LLVM 优化，增量最快
debug = 0             # 关键！关闭大 PDB 与行号表，链接提速 2–3× 且杜绝 incremental 膨胀至 10+ GB
incremental = true

[profile.dev.package."*"]
opt-level = 2         # 第三方图形/数据库依赖只编一次且预优化，开发态依然 120fps 丝滑
debug = 0

[profile.release]
opt-level = 3
lto = "thin"          # ThinLTO 相比全量单核 LTO 提速 2–3×，体积几乎持平
codegen-units = 1
strip = true
```

同时做两项关键配套：
1. **`.cargo/config.toml` 控制并发度**：
   ```toml
   [build]
   jobs = 8   # 防止 16 核/32 线程默认满并发触发 Windows 页面文件不足 (os error 1455)
   ```
2. **启用 LLD 链接器**：Windows 默认 MSVC `link.exe` 非常慢。优先挂载 `C:\Program Files\LLVM\bin\lld-link.exe` 或 Rust 工具链内置的 `rust-lld.exe`（通过环境变量 `CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER`），链接阶段可从十余秒降至 **~0.8–2 秒**。

### 4.2 Rust + GPUI 一键实时热重启脚本（`dev.ps1`）
在插件仓库根目录放入以下 `dev.ps1`，新手只需运行 `.\dev.ps1`，每次在编辑器按 `Ctrl+S` 保存 `.rs` 文件，就会在 **2 秒左右自动重编并无缝替换新窗口**：

```powershell
# 保存 crates/ 下任意 .rs 自动秒编并热重启窗口（按 Ctrl+C 退出）
param([switch]$Once)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

# 1. 自动启用极速链接器（优先 LLVM lld-link，其次 Rust 内置 rust-lld）
$llvmLld = 'C:\Program Files\LLVM\bin\lld-link.exe'
$rustLld = Join-Path ((& rustc --print sysroot).Trim()) 'lib\rustlib\x86_64-pc-windows-msvc\bin\rust-lld.exe'
if (Test-Path -LiteralPath $llvmLld) {
    $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = $llvmLld
} elseif (Test-Path -LiteralPath $rustLld) {
    $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = $rustLld
}

$BinName = 'my-plugin'                           # 改为你的二进制名
$ExePath = Join-Path $Root "target\debug\$BinName.exe"
$script:Child = $null

function Stop-App {
    if ($script:Child -and -not $script:Child.HasExited) {
        try { $null = $script:Child.CloseMainWindow() } catch {}
        Start-Sleep -Milliseconds 250
        if (-not $script:Child.HasExited) { Stop-Process -Id $script:Child.Id -Force -ErrorAction SilentlyContinue }
    }
    $script:Child = $null
}

function Build-And-Launch {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    Stop-App   # 关键：Windows 链接前必须先释放旧 exe 文件句柄，否则报 os error 5/32
    Write-Host "[Dev] 编译中 (lld-link + debug=0)..." -ForegroundColor Cyan
    & cargo build --bin $BinName
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[Dev] 编译失败，修复保存后将自动重试..." -ForegroundColor Red
        return $false
    }
    $sw.Stop()
    $script:Child = Start-Process -FilePath $ExePath -PassThru
    Write-Host ("[Dev] 已刷新窗口 ({0:N2}s) · PID={1}" -f $sw.Elapsed.TotalSeconds, $script:Child.Id) -ForegroundColor Green
    return $true
}

$null = Build-And-Launch
if ($Once) { exit 0 }

$watcher = New-Object System.IO.FileSystemWatcher
$watcher.Path = Join-Path $Root 'crates'
$watcher.Filter = '*.rs'
$watcher.IncludeSubdirectories = $true
$watcher.NotifyFilter = [System.IO.NotifyFilters]::LastWrite -bor [System.IO.NotifyFilters]::FileName
$watcher.EnableRaisingEvents = $true
$script:Dirty = $false; $script:LastChange = [DateTime]::MinValue
$onChange = { $script:Dirty = $true; $script:LastChange = [DateTime]::UtcNow }
$subs = @(
    Register-ObjectEvent $watcher Changed -Action $onChange
    Register-ObjectEvent $watcher Created -Action $onChange
    Register-ObjectEvent $watcher Renamed -Action $onChange
)

try {
    while ($true) {
        Start-Sleep -Milliseconds 120
        if ($script:Dirty -and (([DateTime]::UtcNow - $script:LastChange).TotalMilliseconds -ge 260)) {
            $script:Dirty = $false
            $null = Build-And-Launch
        }
    }
} finally {
    foreach ($s in $subs) { Unregister-Event -SubscriptionId $s.Id -ErrorAction SilentlyContinue }
    $watcher.Dispose(); Stop-App
}
```

### 4.3 Go + MyGo 一键实时热重启脚本（`< 1 秒` 刷新）
Go 编译天然飞快，开发期不要加 `-H=windowsgui`（这样可以保留终端实时看 `log.Printf` 输出），用以下 `dev.ps1` 保存即刷新：

```powershell
param([switch]$Once)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root
$ExePath = Join-Path $Root 'my-plugin-dev.exe'
$script:Child = $null

function Stop-App {
    if ($script:Child -and -not $script:Child.HasExited) {
        try { $null = $script:Child.CloseMainWindow() } catch {}
        Start-Sleep -Milliseconds 200
        if (-not $script:Child.HasExited) { Stop-Process -Id $script:Child.Id -Force -ErrorAction SilentlyContinue }
    }
    $script:Child = $null
}

function Build-And-Launch {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    Stop-App
    & go build -o $ExePath .
    if ($LASTEXITCODE -ne 0) { Write-Host "[Go Dev] 编译失败，等待下次保存..." -ForegroundColor Red; return }
    $sw.Stop()
    $script:Child = Start-Process -FilePath $ExePath -PassThru -NoNewWindow
    Write-Host ("[Go Dev] 已刷新 ({0:N2}s) · PID={1}" -f $sw.Elapsed.TotalSeconds, $script:Child.Id) -ForegroundColor Green
}

Build-And-Launch
if ($Once) { exit 0 }

$watcher = New-Object System.IO.FileSystemWatcher
$watcher.Path = $Root; $watcher.Filter = '*.go'; $watcher.IncludeSubdirectories = $true
$watcher.EnableRaisingEvents = $true
$script:Dirty = $false; $script:LastChange = [DateTime]::MinValue
$onChange = { $script:Dirty = $true; $script:LastChange = [DateTime]::UtcNow }
$subs = @(Register-ObjectEvent $watcher Changed -Action $onChange; Register-ObjectEvent $watcher Created -Action $onChange)
try {
    while ($true) {
        Start-Sleep -Milliseconds 100
        if ($script:Dirty -and (([DateTime]::UtcNow - $script:LastChange).TotalMilliseconds -ge 200)) {
            $script:Dirty = $false; Build-And-Launch
        }
    }
} finally {
    foreach ($s in $subs) { Unregister-Event -SubscriptionId $s.Id -ErrorAction SilentlyContinue }
    $watcher.Dispose(); Stop-App
}
```

### 4.4 新手高频调试技巧与避坑清单
- **用「本地关联」联调，别每次都传 GitHub**：在 ClipFlow「设置 → 插件商店」点 **「关联已有程序」** 直接指向你的 `target/debug/<plugin>.exe`（或 Go 的 dev exe），就能零拷贝实时测试侧边栏启动、窗口前置、环境变量注入与实时内存统计。
- **隔离测试数据防污染**：支持一个专属环境变量（如 `MYPLUGIN_DATA_DIR=./tmp-data`），调试危险迁移或首次引导动画时不影响自己日常数据。
- **逻辑先跑单测再开窗**：修改纯算法、SQLite 查询或解析器时，优先跑 `cargo test -p <id>-core` 或 `go test ./internal/...`（通常 < 1 秒），比开窗手动点快 10 倍。
- **Windows 杀毒软件白名单**：Windows Defender 实时扫描会拖慢 `target/` 与 `go build` 写入速度 2–5 倍，建议把开发工作区目录加入排除项。
- **定期清理 `incremental/`**：长期切换分支或改 Cargo 特性会残留旧增量哈希目录，可安全删除 `target/debug/incremental`（保留 `target/debug/deps` 就不用重编第三方依赖！）。
- **警惕环境变量漂移**：切勿在脚本里每次动态覆盖 `CARGO_PROFILE_*` 或无关 `RUSTFLAGS`，否则会触发 Cargo 缓存失效全量重编。

---

## 五、常用动效体系与桌面 UI 范式

为了让所有 ClipFlow 伴侣插件拥有一致、克制、跟手的原生桌面质感，推荐直接复用以下已验证的物理动效参数与交互范式：

### 5.1 临界阻尼弹簧参数速查表（Apple Fluid Interfaces 标准）
所有 UI 位移、展开、缩放尽量使用**物理弹簧**（支持任意时刻打断并继承当前速度反向运动），避免生硬的固定时长线性/缓动曲线：

| 预设名 | 响应周期 (Response) | 阻尼比 (Damping) | 适用场景 |
|---|---|---|---|
| `SPRING_CONTROL` | `320 ms` | `1.0`（临界阻尼零过冲） | 分段胶囊滑块、内联抽屉展开/收起、胶囊宽幅自适应、密度缩放 |
| `SPRING_OVER` | `220 ms` | `1.0` | 轻浮微胶囊显隐、悬停提示底条、刻度尺游标快速跟手 |
| `SPRING_REEL` | `380 ms` | `0.96`（极轻微弹性） | 菜单原地生长、编辑浮层入场、刻度尺展开 |
| `SPRING_PANEL` | `360 ms` | `1.0` | 左侧边栏、右侧抽屉、大面板推拉展开收起 |

### 5.2 五大高频可复用 UI 与动效范式
1. **固定内高零抽搐抽屉（展开/收起面板必用）**
   - 错误做法：动态改外框高度并在里面放 `.flex_1()` 子行 → 展开期间文字每帧重排剧烈抽搐。
   - 正确做法：外框 `.h(px(TOTAL_H * t)).overflow_hidden()` 只做裁切，内框永远锁定固定高度 `.h(px(TOTAL_H))` + `smoothstep(0.0, 0.58, t)` 淡入，所有子行写死像素高度：
   ```rust
   if drawer_t > 0.003 {
       div()
           .w_full()
           .h(px(TOTAL_H * drawer_t))
           .overflow_hidden()
           .child(
               div()
                   .relative()
                   .top(px((drawer_t - 1.0) * 8.0))
                   .w_full()
                   .h(px(TOTAL_H))
                   .pt(px(8.0))
                   .opacity(smoothstep(0.0, 0.58, drawer_t))
                   .child(fixed_inner_panel),
           )
   }
   ```
2. **逐位数字滚动（Apple `.numericText()` 效果）**
   - 时钟、计数、时长、CPU/内存读数跳变时，按位拆分字符并仅对发生变化的数位做上下滚动；**运动态与静止态必须使用完全相同的逐字符定宽槽位**，杜绝停帧瞬间因文本测量向上取整造成的 4–8px 横向坍缩。
3. **悬浮预览卡片的防闪烁意图延迟（Hover Intent）**
   - 冷打开延迟 **`90 ms`**（鼠标快速掠过不乱闪）；
   - 预览窗已打开时切换到相邻行 **`0 ms`** 瞬切（跟手顺滑）；
   - 离开后留 **`120 ms`** 宽容期（跨过 6–8px 行间距时不闪关再闪开）。
4. **高频实时指标平滑曲线（`FollowTrack`）与共享元素形变（`MorphKey`）**
   - 类似系统监视器或进度条这类每 0.5–1s 刷新的数据，推荐三阶零加加速度脉冲叠加曲线：`(1 + x + x²/2) * exp(-x)`（起止速度与加速度均为 0，新采样中途到来时直接叠加新脉冲，零卡顿、零接缝）；
   - 窗口尺寸跨档切换布局时，给同一语义元素（如 CPU 环、内存条）赋予稳定 `MorphKey`，自动在旧位置与新位置之间平滑滑移过渡。
5. **无干扰悬停微抓手 & 视口边界钳位**
   - 卡片顶/底拉伸热区平时完全透明，仅悬停时居中柔和浮现一根 `22×2.5px` 圆角微抓手；
   - 所有弹出菜单、编辑浮层、悬浮详情卡在渲染前必须按当前视口尺寸做边界钳位（留 `8–12px` 安全边距），窄屏/贴边永不截断。

### 5.3 Apple HIG + Less UI 审美与文案红线
- **文案极简克制**：删掉一切用户不看也能操作的解释长句与副标题；按钮直接写精确动词（如「创建日程」而非「提交」）；辅助说明收进 Tooltip；不要用 `a · b` 或 `a | b` 硬拼无关联词。
- **极少视觉噪音**：少用边框且绝不嵌套边框；不用彩色左边框当无意义装饰（除非像日历柔和卡片那样代表语义分类色）；无装饰性发光、渐变、脉冲圆点；颜色只用来表达语义。
- **确定性布局与零抖动**：亲密性分组；单视图最多一个主填充按钮；绝不嵌套弹窗；悬停/加载/选中态预留固定空间，**选中态绝不改变字重**（避免文字变粗引发横向抖动）。
- **零空闲功耗 & 无障碍**：动画收敛立即停帧，静止保持 **0% CPU**；所有自定义弹簧与过渡必须检查系统 `reduce_motion` 设置，开启减弱动效时直接呈现终态。

---

## 六、Rust + GPUI 0.3 开发实战与必避红线

总结自 `Day0` 数百次真机迭代的硬核避坑清单：

1. **`overflow_hidden()` 仅做矩形裁切**：GPUI 0.3 不会沿父容器 `rounded(R)` 裁切满宽有底色的子元素。凡贴边有 `bg(...)` 的顶栏/底栏必须显式补圆角（如外框 `rounded(16)` + 1px 边框，顶栏补 `.rounded_t(px(15.0))`）；PNG 圆角必须直接写在 `img(...).rounded(px(...)).object_fit(ObjectFit::Contain)` 上。
2. **禁止链式混用 `.track_scroll(&handle).overflow_y_scrollbar()`**：`gpui-component` 的 `overflow_y_scrollbar()` 会新建私有 `ScrollHandle` 覆盖外部句柄，导致程序化滚动与锚定缩放失效。正确写法为内层 `.id(...).size_full().overflow_y_scroll().track_scroll(&handle)`，外层 `relative()` 父容器追加 `.vertical_scrollbar(&handle)`；不同视图独立拆分 `ScrollHandle`。
3. **打开窗口必须 `.await` 且配置退出模式**：`cx.open_window(...)` 返回异步 `Task`，丢弃会导致进程空转无窗口；应用必须 `.with_quit_mode(QuitMode::LastWindowClosed)` 防止关窗残留后台进程。
4. **浮层与菜单必须加 `.occlude()`**：GPUI `absolute()` 浮层默认不拦截下方命中测试；所有下拉菜单、浮层及全屏遮罩层必须加 `.occlude()` 防止点击穿透到下方画布。
5. **`TitleBar` 内的自定义按钮必须 `.occlude()` + `window.prevent_default()`**：Windows 上标题栏内层挂了 `WindowControlArea::Drag`（`HTCAPTION`），未遮挡的普通 `div` 会被系统拖拽循环吞掉松手事件导致 `on_click` 失效。
6. **按需内嵌图标（`icon_assets!`）**：使用 `gpui_kit_assets::icon_assets!` 只打包实际用到的图标（避免塞入 1600+ 无用 SVG）；新增 `IconName::*` 时须同步登记，否则静默留白。
7. **列表渲染避免闭包重复捕获 `&mut Context<Self>`**：在渲染列表子项并绑 `cx.listener(...)` 时，改用 `for` 循环收集 `Vec<AnyElement>`，避开 `FnMut` 生命周期冲突。
8. **嵌套交互按钮双重阻断冒泡**：可点击卡片内的子按钮须同时在 `on_mouse_down` 与 `on_click` 调用 `cx.stop_propagation()`；绝对定位装饰层须排在交互节点之前置底。

---

## 七、Go + MyGo 原生 GPU 框架开发指南

当你要开发 **系统状态监视器、桌面悬浮工具条、极简歌词/倒计时 HUD、网速/剪贴板微组件** 等极致轻量伴侣插件（目标内存 **15–30 MB**，冷启动 **< 200ms**，编译 **< 1 秒**）时，推荐使用纯 Go + [MyGo](https://github.com/egoist/mygo)（Direct3D 11 原生 GPU 渲染，零 CGO）。

### 7.1 最小可运行窗口骨架（`main.go`）
```go
package main

import (
	"runtime"
	"runtime/debug"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

func main() {
	// 1. 极致内存控制：轻量桌面工具最多只需 2 个 P，收紧 GC 并设 24 MiB 软上限
	if runtime.NumCPU() > 2 {
		runtime.GOMAXPROCS(2)
	}
	debug.SetGCPercent(30)
	debug.SetMemoryLimit(24 << 20)

	var win *mygo.Window
	mygo.App.WhenReady(func() {
		win = mygo.NewWindow(mygo.WindowOptions{
			Title:         "MyWidget",
			Width:         420,
			Height:        180,
			MinWidth:      120,
			MinHeight:     34,
			Frameless:     true,
			Transparent:   true,
			DisableShadow: true,
			CornerRadius:  16,
			Vibrancy:      mygo.VibrancyAcrylic, // Win11 (Build >= 22621) 开亚克力，Win10 留空
			AlwaysOnTop:   true,
			Content: ui.View(func(c *ui.Context) {
				// 渲染内容与命中热区；需要动效时调 c.After(frameInterval)，静止不调即 0% CPU
			}),
		})

		win.OnHide(func() { go trimProcessMemory() })
		win.OnClosed(func() { mygo.App.Quit() })

		// 首次渲染稳定后释放一次性 GPU 着色器编译冷页
		time.AfterFunc(2500*time.Millisecond, trimProcessMemory)
	})

	mygo.App.Run()
}
```

### 7.2 MyGo 极致低内存与高性能关键实践（来自 `ftop-win` 实战）
1. **三步回收工作集内存（`trimProcessMemory`）**：
   - D3D11 首次编译着色器会留下十几 MB 一次性冷页；在启动 2.5 秒后与窗口隐藏时执行：`runtime.GC()` → `debug.FreeOSMemory()` → Win32 `SetProcessWorkingSetSize(GetCurrentProcess(), ^uintptr(0), ^uintptr(0))`，可将常驻工作集稳定压回 **15–24 MB**。
2. **窗口隐藏即暂停后台采样**：
   - 监听 `win.OnHide` / `win.OnShow` 维护 `hidden atomic.Bool`，窗口隐藏后后台采集 Goroutine 直接跳过高开销系统调用；唤醒时立刻补采一帧并 `win.Update(...)` 刷新。
3. **场景缓存（`SceneCache`）防 60fps 重算排版**：
   - 将窗口尺寸、主题、字号、语言与数据快照时间戳组合成 `sceneCacheKey`，缓存布局与 `MeasureText` 结果；60fps 动效帧只做轻量插值与 GPU 绘制，绝不每帧重跑布局与字宽测量。
4. **Win11 亚克力与 Win10 无边框兼容**：
   - 用 `ntdll.dll!RtlGetVersion` 判断 `Major > 10 || (Major == 10 && Build >= 22621)` 才启用 `mygo.VibrancyAcrylic`；
   - Win10 上用 `dwmapi.dll!DwmSetWindowAttribute(hwnd, DWMWA_NCRENDERING_POLICY=2, DWMNCRP_DISABLED=1)` 去掉残留非客户区硬边框。
5. **无边框原生拖拽 & 防误触**：
   - 点击空白画布或从可交互行拖出超过 `4 DIP` 时，调用 Win32 `ReleaseCapture()` + `SendMessageW(hwnd, WM_NCLBUTTONDOWN=0x00A1, HTCAPTION=2, 0)` 交给操作系统原生拖拽（丝滑零延迟、支持 Windows 贴边吸附）。
6. **大体积中文字体按需懒加载**：
   - 不要用 `//go:embed` 把几十 MB 的 TTF 字体编进二进制或全量读入内存！把字体放 `<exe>/fonts/*.ttf`，仅在用户选中该字体时通过 `os.ReadFile` + `ui.RegisterFont(data, family)` 懒加载一次。
7. **缩放紧贴内容（`HugSize` + `LockedChoice`）**：
   - 预设挡位切换或拖拽缩放松手时，在窗口平滑过渡期间锁定目标布局档位，避免中间过渡尺寸触发无关排版档位反复跳变。
8. **托盘清理防幽灵图标**：
   - 若使用了 `mygo.Tray`，必须在 `win.OnClosed`（对应 `WM_CLOSE`）中第一时间销毁托盘图标并调用 `mygo.App.Quit()`。

### 7.3 Go + MyGo 发布编译命令
```powershell
# 开发调试（保留控制台日志，编译 < 1s）
go build -o my-plugin.exe .

# 正式发布（隐藏黑框 + 剥离调试符号减小体积；若有 .ico 可先用 rsrc/goversioninfo 生成 rsrc_windows_amd64.syso）
go build -ldflags="-s -w -H=windowsgui" -o my-plugin.exe .
```

---

## 八、打包、发布与上架 ClipFlow 插件商店

### 8.1 仓库根目录 `plugin.json` 规范
放在插件 GitHub 仓库 `main` 分支根目录（ClipFlow 同时支持 GitHub Latest Release 与 `cdn.jsdelivr.net` / `raw.githubusercontent.com` 的 `plugin.json` 双源兜底）：

```json
{
  "id": "my-plugin",
  "name": "MyPlugin",
  "version": "0.1.0",
  "exeName": "my-plugin.exe",
  "assetName": "my-plugin-windows-x86_64.zip",
  "techStack": "Rust · GPUI 0.3 · Direct3D 11 Native GPU",
  "memoryFootprint": "~55–80 MB",
  "description": "一句话说清楚插件解决的核心问题、原生性能优势与和 ClipFlow 的联动能力。",
  "downloadUrl": "https://github.com/<owner>/<repo>/releases/download/v0.1.0/my-plugin-windows-x86_64.zip",
  "sizeBytes": 10485760,
  "sha256": "64位小写十六进制SHA-256校验和"
}
```

### 8.2 ZIP 压缩包与安全校验要求
- **`id` 命名**：仅允许小写英文字母、数字、`-`、`_`，长度 `1..=64`（严格防路径穿越）。
- **ZIP 内部结构**：使用标准 Store / Deflate 压缩，**根目录直接放 `<exeName>`**（切勿多包一层外层目录！）：
  ```text
  my-plugin-windows-x86_64.zip
  ├── my-plugin.exe
  ├── config.json        # （可选）首次安装默认配置，后续商店更新不会覆盖用户已有版本
  └── fonts/             # （可选）外部字体文件
  ```
- **安全与体积上限**：下载地址仅允许 `https://`；单包上限 `200 MB`；必须提供完整 64 位小写 SHA-256。

### 8.3 GitHub Actions 自动发布模板（`.github/workflows/release.yml`）
```yaml
name: Release Windows Companion Plugin

on:
  push:
    tags:
      - "v*"

permissions:
  contents: write

jobs:
  build-windows:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4

      # ── 路线 A：Rust + GPUI ──
      - uses: dtolnay/rust-toolchain@stable
      - uses: Swatinem/rust-cache@v2
      - name: Build Rust release binary
        run: cargo build --release --bin my-plugin

      # ── 路线 B：Go + MyGo（若使用 Go，替换上面三步为以下两步）──
      # - uses: actions/setup-go@v5
      #   with:
      #     go-version: '1.27'
      # - name: Build Go release binary
      #   run: go build -ldflags="-s -w -H=windowsgui" -o target/release/my-plugin.exe .

      - name: Package ZIP and compute SHA-256
        shell: pwsh
        run: |
          New-Item -ItemType Directory -Path dist -Force | Out-Null
          Copy-Item target/release/my-plugin.exe dist/my-plugin.exe
          # 若有外部字体或默认配置，一并拷贝进 dist/
          # if (Test-Path fonts) { Copy-Item fonts dist/fonts -Recurse }
          Compress-Archive -Path dist/* -DestinationPath my-plugin-windows-x86_64.zip -Force
          $hash = (Get-FileHash my-plugin-windows-x86_64.zip -Algorithm SHA256).Hash.ToLowerInvariant()
          $size = (Get-Item my-plugin-windows-x86_64.zip).Length
          Write-Host "SHA256=$hash"
          Write-Host "SIZE=$size"
          "$hash  my-plugin-windows-x86_64.zip" | Set-Content SHA256SUMS.txt -Encoding ASCII

      - name: Publish GitHub Release
        uses: softprops/action-gh-release@v2
        with:
          files: |
            my-plugin-windows-x86_64.zip
            SHA256SUMS.txt
          generate_release_notes: true
```

### 8.4 上架到 ClipFlow 官方插件商店（PR 改动清单）
发布首次 Release 并更新插件仓 `plugin.json` 后，向 `hoangmaituan882-hue/ClipFlow` 提交 PR（仅 3 处）：
1. **`src-tauri/src/plugins/mod.rs`**：在 `CATALOG` 常量数组追加一条 `PluginCatalogEntry`。
2. **`src/views/main/PluginsSettings.tsx`**：如需新增图标键，在 `PLUGIN_ICONS` 映射中注册 `lucide-react` 图标。
3. **`src/i18n/{zh-CN,en-US,ja-JP}.ts`**：在 `settings.plugins.items.<id>` 补充三语名称与简介（须通过 `pnpm check:i18n`）。

### 8.5 上架前自检清单
- [ ] 发布版双击无黑框，冷启动 < 500ms
- [ ] 静止状态 CPU 为 0%，工作集内存达标（Rust + GPUI < 90 MB；Go + MyGo < 30 MB）
- [ ] 重复启动自动聚焦已有窗口而非双开（单实例互斥锁）
- [ ] 收到 `WM_CLOSE` 在 1 秒内优雅落盘、清托盘图标并退出
- [ ] 已在 ClipFlow 插件商店通过「本地关联」「本地导入」「GitHub 安装」「侧边栏唤起」「停止」全流程测试
- [ ] 绝不写入 `chenocr.db`；自有存储支持便携标记与标准 `%APPDATA%` 路径
- [ ] ZIP 根目录直接包含 `<exeName>`，且 `plugin.json` 的 `sha256`、`sizeBytes`、`version` 与 Release 完全一致

---

## 九、AI 编程助手专用开发提示词（可直接复制使用）

将下方提示词完整复制给 Claude / Codex / Gemini / Cursor，并在末尾写明你的插件想法，即可让 AI 严格按照 ClipFlow 伴侣插件规范、极速热重启调试流程与原生 GPU 动效标准从 0 到 1 生成高质量插件：

<!-- CLIPFLOW_PLUGIN_PROMPT_START -->
你是一名精通 Rust + GPUI 0.3、Go + MyGo 原生 GPU 渲染与 macOS/Windows 桌面交互工程的资深产品设计师与架构师。请为 **ClipFlow** 生态从 0 到 1 设计并开发一款独立运行的原生伴侣插件（Companion Plugin），以独立 GitHub 仓库发布并接入 ClipFlow 插件商店。

### 一、技术栈选型与分层架构
1. **默认首选：Rust + GPUI 0.3**（适用完整桌面应用、多视图工作台、复杂交互与本地 SQLite，目标内存 < 90 MB，静止 0% CPU）：
   - 采用 Cargo Workspace 分层：`crates/<id>-core`（纯逻辑/模型/SQLite/ClipFlow 只读直连/单元测试，**严禁引入 `gpui` 或任何窗口依赖**）+ `crates/<id>-app`（GPUI 0.3 原生窗口、色板、弹簧动效、Win32 单实例锁）。
   - 根 `Cargo.toml` 必须配置极速编译 Profile：`[profile.dev]` 设 `opt-level = 0, debug = 0, incremental = true`；`[profile.dev.package."*"]` 设 `opt-level = 2, debug = 0`；`[profile.release]` 设 `opt-level = 3, lto = "thin", codegen-units = 1, strip = true`；`.cargo/config.toml` 设 `[build] jobs = 8`。
   - 入口顶部加 `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`。
2. **极轻备选：Go + MyGo**（`github.com/egoist/mygo`，纯 Go 零 CGO，适用极简悬浮窗/监视器/托盘小工具，目标内存 **15–24 MB**）：
   - 分层：`main.go`（窗口/托盘/内存控制）+ `internal/<domain>/`（纯 Go 逻辑与测试）+ `internal/panel/`（主题/动效/场景缓存/懒加载字体）。
   - 内存控制：`runtime.GOMAXPROCS(2)` + `debug.SetGCPercent(30)` + `debug.SetMemoryLimit(24 << 20)` + 启动 2.5s 后及隐藏窗口时执行 `runtime.GC()` + `debug.FreeOSMemory()` + `SetProcessWorkingSetSize(h, -1, -1)`；隐藏时暂停后台采样；大字体从 `<exe>/fonts/` 按需 `ui.RegisterFont` 懒加载；场景排版按 key 缓存避免 60fps 重跑 `MeasureText`；Win11（Build ≥ 22621）开 `mygo.VibrancyAcrylic`，Win10 关非客户区边框；无边框拖拽走 `ReleaseCapture` + `WM_NCLBUTTONDOWN(HTCAPTION)`。
3. **标配极速实时调试脚本（必交付 `dev.ps1`）**：
   - Rust 版 `dev.ps1` 自动挂载 `lld-link.exe` / `rust-lld.exe`，用 `FileSystemWatcher` 监听 `crates/*.rs`（260ms 防抖），保存自动关闭旧窗（防锁 exe）→ 1.5–4s 增量编译 → 拉起新窗；
   - Go 版 `dev.ps1` 监听 `*.go`（200ms 防抖），< 1s 重编刷新且开发期保留终端日志，发版再用 `-ldflags="-s -w -H=windowsgui"`。
   - 必须支持测试数据隔离环境变量（如 `<PLUGIN>_DATA_DIR`）方便新手调试。

### 二、ClipFlow 宿主集成协议
1. **环境变量与数据发现**：
   - 宿主启动插件时注入 `CLIPFLOW_DATA_DIR` 与 `CLIPFLOW_DB_PATH`。
   - 独立启动依次回退：插件自定义目录 → 环境变量 → `%LOCALAPPDATA%\ClipFlow\runtime.json` → `%APPDATA%\ClipFlow\data-location.json` → 默认 `%APPDATA%\ClipFlow\chenocr.db`。
2. **只读访问 `chenocr.db` / MCP 协议**：
   - 严禁写入 `chenocr.db`！用 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` + `PRAGMA query_only = ON` + `busy_timeout = 5000` 直读 WAL（Windows 遇 `SQLITE_READONLY_RECOVERY` 可降级 `READ_WRITE` 但必须立刻 `PRAGMA query_only = ON`），用 `PRAGMA data_version` 做增量缓存失效。
   - 若需读写剪贴板/OCR/便签，读取 `<CLIPFLOW_DATA_DIR>/mcp.json` 通过本机 `127.0.0.1` MCP + Bearer Token 调用。
3. **独立持久化与安全更新**：
   - 无 `portable` 标记时自有数据库存 `%APPDATA%\<AppName>\`（确保托管升级/卸载不丢数据）；同目录有 `portable` 文件则存 `./data/`；配置文件名使用 `config.json`（商店更新自动保留不覆盖）。
4. **生命周期规范**：
   - Windows 使用 `CreateMutexW("Local\\<AppName>SingleInstanceMutex")` 单实例，重复启动前置聚焦已有窗口后退出；
   - 收到 `WM_CLOSE` 必须在 1 秒内完成落盘、清理托盘图标并退出（宿主优雅等待 1200ms）。

### 三、常用动效体系、渲染避坑与 UI 审美红线
1. **物理动效标准**：
   - 临界阻尼弹簧：`SPRING_CONTROL`（320ms/d=1.0，胶囊滑块/抽屉/缩放）、`SPRING_OVER`（220ms/d=1.0，轻浮微胶囊/悬停）、`SPRING_REEL`（380ms/d=0.96，菜单/浮层入场）、`SPRING_PANEL`（360ms/d=1.0，侧栏/大面板），全程可打断；
   - 展开/收起抽屉用「固定内高 + 外框高度裁切」，严禁在动态高度内放 `.flex_1()`；
   - 悬停预览卡片采用冷开 `90ms` dwell / 已开 `0ms` 瞬切 / 离开 `120ms` 宽容期防闪烁；实时高频数值用三阶零加加速度曲线 `(1 + x + x²/2) * exp(-x)`；数字滚动动静统一逐字符槽位防横跳；
   - 动画收敛即停帧保证静止 **0% CPU**，并尊重系统 `reduce_motion`。
2. **GPUI 0.3 必避红线**（若选 Rust + GPUI）：
   - `overflow_hidden()` 仅矩形裁切，有底色的贴边子容器必须显式补圆角，PNG 圆角直接写在 `img(...).rounded(...)`；
   - 严禁链式混用 `.track_scroll(&handle).overflow_y_scrollbar()`，须拆内层 `.overflow_y_scroll().track_scroll(&handle)` 与外层 `.vertical_scrollbar(&handle)`；
   - 浮层、菜单与 `TitleBar` 内按钮须加 `.occlude()`（标题栏按钮另加 `window.prevent_default()`）；嵌套按钮在 `on_mouse_down` 与 `on_click` 调 `cx.stop_propagation()`；`cx.open_window(...).await` 必须 await 且配 `QuitMode::LastWindowClosed`；图标按需用 `icon_assets!` 登记。
3. **Apple HIG + Less UI 极简克制**：
   - 删掉所有冗余说明文案与副标题，按钮写精确动词；单视图单一主填充按钮；不嵌套弹窗；少边框不嵌套；无装饰性渐变/发光/脉冲点；选中态不改字重防抖动；支持浅色/深色主题与所有浮层视口边界钳位。

### 四、完整交付物
1. 零警告可编译运行的完整源码 + 核心层单元测试 + 一键实时热重启 `dev.ps1`。
2. 仓库根目录 `plugin.json`（含 `id`、`name`、`version`、`exeName`、`assetName`、`techStack`、`memoryFootprint`、`description`、`downloadUrl`、`sizeBytes`、`sha256`）与 `.github/workflows/release.yml`（根目录直出 `<exeName>` 的标准 Deflate ZIP）。
3. 简明 `README.md`、`DESIGN.md` 与接入 ClipFlow `src-tauri/src/plugins/mod.rs` 的 `PluginCatalogEntry` 片段。

### 五、工作方式
请先与我确认插件核心场景、推荐技术路线（Rust + GPUI 或 Go + MyGo）与最小 MVP 边界，给出目录结构与数据结构设计，确认后再分阶段实现并逐项验证（单元测试 + 实际编译运行 + 内存/CPU 检查）。

---
**我要开发的插件需求如下**：
> （在这里写下你想开发的伴侣插件名称、核心功能、偏好架构，以及是否需要联动 ClipFlow 剪贴板 / OCR / 屏幕时间）
<!-- CLIPFLOW_PLUGIN_PROMPT_END -->
