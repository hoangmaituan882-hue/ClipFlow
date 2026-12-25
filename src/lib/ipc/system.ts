// 系统设置、快捷键、存储清理、MCP 与伴侣插件商店 IPC。

import type {
  AppInfo,
  CleanResult,
  DataDirInspect,
  HotkeyStatus,
  McpSelfTestResult,
  McpStatus,
  Permissions,
  SecretsStatus,
  Settings,
  StorageBreakdown,
  StorageFolderKey,
  StorageTarget,
  StorageUsage,
  VisualCapabilities,
} from '../types';
import { call } from './transport';

export const system = {
  /** 让某个浮层（截图遮罩、划词面板）拿键盘焦点，不激活整个应用（页面的 setFocus() 会把主窗口也带到最前面） */
  takeFocus: (label: string) => call<void>('window_take_focus', { label }),
  /** 调用方窗口是不是前台窗口 */
  /** 窗口的位置和所在屏的可用区域（逻辑像素）；null = 直接读 window.screenX / screen.avail* */
  placement: () =>
    call<{ x: number; y: number; width: number; height: number; workX: number; workY: number; workWidth: number; workHeight: number } | null>('window_placement'),
  /** 鼠标已经按在窗口边上：跟着鼠标改大小。false = 改用 Tauri 的 startResizeDragging */
  startResize: (direction: string, minWidth: number, minHeight: number, topInset: number) =>
    call<boolean>('window_start_resize', { direction, minWidth, minHeight, topInset }),
  isForeground: () => call<boolean>('window_is_foreground'),
  settings: () => call<Settings>('settings_get'),
  setSettings: (settings: Settings, base?: Settings | null) =>
    call<Settings>('settings_set', { settings, base: base ?? null }),
  resetSettings: () => call<Settings>('settings_reset'),
  visuals: () => call<VisualCapabilities>('visuals_get'),
  hotkeys: () => call<HotkeyStatus[]>('hotkeys_status'),
  suspendHotkeys: () => call<void>('hotkeys_suspend'),
  resumeHotkeys: () => call<HotkeyStatus[]>('hotkeys_resume'),
  validateHotkey: (accelerator: string) => call<void>('hotkey_validate', { accelerator }),
  secrets: () => call<SecretsStatus>('secrets_status'),
  setSecret: (key: 'deepl' | 'openai' | 'siliconflow', value: string | null) => call<void>('secret_set', { key, value }),
  dataDir: () => call<string>('data_dir'),
  appInfo: () => call<AppInfo>('app_info'),
  storageUsage: () => call<StorageUsage[]>('storage_usage'),
  storageBreakdown: () => call<StorageBreakdown>('storage_breakdown'),
  inspectDataDir: (dir: string | null) => call<DataDirInspect>('data_dir_inspect', { dir }),
  /** 换数据位置（dir 为 null = 移回默认位置）；mode 可选 migrate / use_existing */
  changeDataDir: (dir: string | null, mode?: 'migrate' | 'use_existing') =>
    call<string>('data_dir_change', { dir, mode }),
  /** olderThanDays 不传 = 不论新旧全清（置顶、收藏、有备注、已分组的不删） */
  storageClean: (targets: StorageTarget[], olderThanDays?: number) => call<CleanResult>('storage_clean', { targets, olderThanDays }),
  openFolder: (which: StorageFolderKey) => call<void>('open_data_folder', { which }),
  openUrl: (url: string) => call<void>('open_url', { url }),
  pickDirectory: () => call<string | null>('pick_directory'),
  showMain: (page?: string) => call<void>('show_main', { page: page ?? null }),
  mcpStatus: () => call<McpStatus>('mcp_status'),
  mcpRegenerateToken: () => call<McpStatus>('mcp_regenerate_token'),
  mcpSelfTest: () => call<McpSelfTestResult>('mcp_self_test'),
  memorySnapshot: () => call<import('../types').MemorySnapshot>('system_memory_snapshot'),
  reclaimMemory: (target: 'ocr' | 'windows' | 'all') =>
    call<import('../types').ReclaimResult>('system_reclaim_memory', { target }),
  reclaimModule: (moduleId: string, toolId?: string) =>
    call<import('../types').ModuleActionResult>('system_reclaim_module', { moduleId, toolId: toolId ?? null }),
  locateWindow: (windowId: string) =>
    call<import('../types').WindowLocateResult>('system_locate_window', { windowId }),
  closeWindow: (windowId: string) =>
    call<import('../types').ModuleActionResult>('system_close_window', { windowId }),
  toggleModule: (moduleId: string, enabled: boolean) =>
    call<import('../types').ModuleActionResult>('system_toggle_module', { moduleId, enabled }),
  quit: () => call<void>('quit_app'),
  hideToast: () => call<void>('toast_hide'),
  /** 右下角的 toast（截图遮罩关掉之后还要提示一句时用） */
  toast: (kind: 'success' | 'info' | 'error', message: string) => call<void>('toast_show', { kind, message }),
  /** 朗读（macOS 系统语音）；平台没做时报 "unsupported" */
  speak: (text: string, lang: string) => call<void>('speak', { text, lang }),
  speakStop: () => call<void>('speak_stop'),
  speakStatus: () => call<boolean>('speak_status'),
  /** 系统里装好的朗读声音（macOS）；别的平台为空 */
  speakVoices: () => call<{ id: string; name: string; lang: string; quality: number }[]>('speak_voices'),
  /** 要用户手动授予的系统权限（macOS）；别的平台两项都是 null */
  permissions: () => call<Permissions>('permissions_status'),
  /** 弹系统的授权引导并打开对应的系统设置页 */
  requestPermission: (which: keyof Permissions) => call<void>('permission_request', { which }),
  /** 这个平台的默认热键 */
  defaultHotkeys: () => call<Settings['hotkeys']>('hotkeys_defaults'),
  /** 当前窗口一次同时改位置和大小（逻辑像素） */
  /** 改窗口位置大小；`backdrop` 给了的话毛玻璃背板同时改成只铺窗口里的这一块（逻辑像素） */
  setBounds: (x: number, y: number, width: number, height: number, backdrop?: { x: number; y: number; width: number; height: number }) =>
    call<void>('window_set_bounds', { x, y, width, height, backdrop: backdrop ?? null }),
  /** 窗口只保留一块（逻辑像素）：外面不显示、点击穿透；null = 整个窗口 */
  setRegion: (rect: { x: number; y: number; width: number; height: number } | null) => call<void>('window_set_region', { rect }),
  /** 强制同步原生隐藏当前窗口（防止 Windows 浮窗残留透明吞点区域） */
  hideWindow: () => call<void>('window_hide'),
  /** 毛玻璃背板只铺窗口里的一块、`ms` 毫秒动画过去；`rect` 为 null = 铺满窗口 */
  backdrop: (rect: { x: number; y: number; width: number; height: number } | null, ms = 0) => call<void>('window_backdrop', { rect, ms }),
  /** 毛玻璃背板整体淡入（略放大）/ 淡出（略缩小，停在透明）：面板出场、收起时和页面动画一起走 */
  backdropFade: (visible: boolean, ms: number) => call<void>('window_backdrop_fade', { visible, ms }),
  /** 截图前换好实心底、画完了一帧（见 `useGlassSnapshot`） */
  glassSnapshotReady: () => call<void>('window_glass_snapshot_ready'),
};

/** 可选伴侣功能插件商店（GitHub Releases 拉取安装 + 本地导入/关联） */
export const plugins = {
  list: () => call<import('../types').PluginInfo[]>('plugins_list'),
  checkRemote: (id?: string) =>
    call<import('../types').PluginInfo[]>('plugins_check_remote', { id: id ?? null }),
  downloadInstall: (id: string) =>
    call<import('../types').PluginInfo>('plugins_download_install', { id }),
  pickExe: () => call<string | null>('plugins_pick_exe'),
  importLocal: (id: string, sourcePath: string) =>
    call<import('../types').PluginInfo>('plugins_import_local', { id, sourcePath }),
  linkLocal: (id: string, exePath: string) =>
    call<import('../types').PluginInfo>('plugins_link_local', { id, exePath }),
  launch: (id: string) => call<import('../types').PluginInfo>('plugins_launch', { id }),
  stop: (id: string) => call<import('../types').PluginInfo>('plugins_stop', { id }),
  openFolder: (id: string) => call<void>('plugins_open_folder', { id }),
  uninstall: (id: string, keepData = true) =>
    call<import('../types').PluginInfo>('plugins_uninstall', { id, keepData }),
};

