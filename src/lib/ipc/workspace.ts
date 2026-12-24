// 边缘便签、键鼠输入统计与灵动岛 IPC。

import type { InputHardwareSnapshot, InputReport, InputReportQuery, InputStatsTick, IslandSystemSnapshot, IslandVolumePayload, KnownAppEntry, KnownInputApp, LaunchOrigin, LogicalRect, LyricsData, MediaSnapshot, NewNoteInput, NoteColor, NoteImportResult, NoteItem, NoteQuery, NoteStats, NoteTrigger, NoteTriggerSpec, NotesExportFormat, UpdateNoteInput, VoiceTranscribeResult } from '../types';
import { call, callRaw } from './transport';

export const notes = {
  desktop: (id: string, action: 'read' | 'card' | 'remember' | 'square' | 'wide' | 'tall' | 'edit' | 'return' | 'detach') =>
    call<boolean>('notes_desktop', { id, action }),
  stackList: () => call<import('../types').NoteDesktopStack[]>('notes_stack_list'),
  stackGet: (id: string) => call<import('../types').NoteDesktopStack | null>('notes_stack_get', { id }),
  stackCreate: (input: import('../types').CreateNoteStackInput) =>
    call<import('../types').NoteDesktopStack>('notes_stack_create', { input }),
  stackUpdate: (input: import('../types').UpdateNoteStackInput) =>
    call<import('../types').NoteDesktopStack>('notes_stack_update', { input }),
  stackDelete: (id: string) => call<void>('notes_stack_delete', { id }),
  collectorStatus: () => call<import('../types').NoteCollectorState | null>('notes_collector_status'),
  collectorStart: (noteId: string, mode: import('../types').NoteCollectorMode) =>
    call<import('../types').NoteCollectorState>('notes_collector_start', { noteId, mode }),
  collectorStop: () => call<void>('notes_collector_stop'),
  collectorUndo: () => call<import('../types').NoteCollectorState | null>('notes_collector_undo'),
  stickerList: () => call<import('../types').CustomStickerAsset[]>('notes_sticker_list'),
  stickerImportFile: (applyCutout?: boolean) =>
    call<import('../types').CustomStickerAsset | null>('notes_sticker_import_file', {
      applyCutout: applyCutout ?? false,
    }),
  stickerImportClipboard: (applyCutout?: boolean) =>
    call<import('../types').CustomStickerAsset>('notes_sticker_import_clipboard', {
      applyCutout: applyCutout ?? false,
    }),
  stickerCutout: (assetId: string) =>
    call<import('../types').CustomStickerAsset>('notes_sticker_cutout', { assetId }),
  stickerDelete: (assetId: string) =>
    call<boolean>('notes_sticker_delete', { assetId }),
  cutoutStatus: () => call<import('../types').NoteCutoutStatus>('notes_cutout_status'),
  cutoutDownload: () => call<import('../types').NoteCutoutStatus>('notes_cutout_download'),
  openSourceFrame: (frameId: number, tsMs: number) =>
    call<void>('notes_open_source_frame', { frameId, tsMs }),
  list: (query?: NoteQuery) => call<NoteItem[]>('notes_list', { query: query ?? null }),
  get: (id: string) => call<NoteItem>('notes_get', { id }),
  stats: () => call<NoteStats>('notes_stats'),
  create: (input?: NewNoteInput) => call<NoteItem>('notes_create', { input: input ?? null }),
  update: (input: UpdateNoteInput) => call<NoteItem>('notes_update', { input }),
  setTodo: (input: import('../types').SetNoteTodoInput) => call<NoteItem>('notes_set_todo', { input }),
  setStatus: (ids: string[], status: 'active' | 'archived') => call<number>('notes_set_status', { ids, status }),
  reorder: (orderedIds: string[]) => call<void>('notes_reorder', { orderedIds }),
  remove: (ids: string[]) => call<number>('notes_delete', { ids }),
  openEditor: (id: string, origin?: LaunchOrigin) =>
    call<void>('notes_open_editor', { id, origin: origin ?? null }),
  closeEditor: (id: string, animated = false) =>
    call<void>('notes_close_editor', { id, animated }),
  switchEditor: (id: string) => call<NoteItem>('notes_editor_switch', { id }),
  openLast: () => call<void>('notes_open_last'),
  quickCreate: (opts?: {
    title?: string;
    body?: string;
    color?: NoteColor;
    openWindow?: boolean;
    origin?: LaunchOrigin;
  }) =>
    call<NoteItem>('notes_quick_create', {
      title: opts?.title ?? null,
      body: opts?.body ?? null,
      color: opts?.color ?? null,
      openWindow: opts?.openWindow ?? true,
      origin: opts?.origin ?? null,
    }),
  tearOff: (id: string, grabX: number, grabY: number) =>
    call<void>('notes_tear_off', { id, grabX, grabY }),
  startEditorDrag: (id: string) =>
    call<void>('notes_editor_start_drag', { id }),
  suppressDeckUntilLeave: () =>
    call<void>('notes_deck_suppress_until_leave'),
  syncNow: () => call<number>('notes_sync_now'),
  syncFolderNow: () => call<number>('notes_sync_folder_now'),
  openFolder: () => call<void>('notes_open_folder'),
  openManager: (noteId?: string) => call<void>('notes_open_manager', { noteId: noteId ?? null }),
  setDeckRects: (rects: LogicalRect[]) => call<void>('notes_deck_set_rects', { rects }),
  setDeckDragging: (dragging: boolean) => call<void>('notes_deck_set_dragging', { dragging }),
  setDockY: (ratio: number) => call<void>('notes_deck_set_dock_y', { ratio }),
  setDeckResting: (resting: boolean) => call<void>('notes_deck_set_resting', { resting }),
  exportNotes: (ids: string[], format: NotesExportFormat) => call<number>('notes_export', { ids, format }),
  importNotes: () => call<NoteImportResult>('notes_import'),
  listTriggers: (noteId?: string) => call<NoteTrigger[]>('notes_triggers_list', { noteId: noteId ?? null }),
  syncTriggers: (noteId: string, specs: NoteTriggerSpec[], expectedRevision: number) =>
    call<NoteTrigger[]>('notes_triggers_sync', { noteId, specs, expectedRevision }),
  triggerAction: (
    id: string,
    action: 'pause' | 'resume' | 'snooze' | 'complete' | 'rearm' | 'dismiss',
    deltaMs?: number,
  ) => call<NoteTrigger | null>('notes_trigger_action', { id, action, deltaMs: deltaMs ?? null }),
  knownApps: (refresh = false) => call<KnownAppEntry[]>('notes_known_apps', { refresh }),
  saveImageFiles: (paths: string[]) => call<string[]>('notes_save_image_files', { paths }),
  saveImageBytes: (bytes: Uint8Array, ext = 'png') =>
    callRaw<string>('notes_save_image_bytes', { ext }, bytes),
  pickImages: () => call<string[]>('notes_pick_images'),
  deleteImage: (relPath: string) => call<void>('notes_delete_image', { relPath }),
  copyImage: (relPath: string) => call<void>('notes_copy_image', { relPath }),
  dropPasteImage: (relPath: string) => call<void>('notes_drop_paste_image', { relPath }),
  saveAudioBytes: (bytes: Uint8Array, ext = 'wav') =>
    callRaw<string>('notes_save_audio_bytes', { ext }, bytes),
  deleteAudio: (relPath: string) => call<void>('notes_delete_audio', { relPath }),
  transcribeAudio: (relPath: string) =>
    call<VoiceTranscribeResult>('notes_transcribe_audio', { relPath }),
  polishTranscript: (text: string) => call<string>('notes_polish_transcript', { text }),
  listFolders: () => call<import('../types').NoteFolder[]>('notes_folders_list'),
  createFolder: (input: import('../types').NewFolderInput) =>
    call<import('../types').NoteFolder>('notes_folder_create', { input }),
  updateFolder: (input: import('../types').UpdateFolderInput) =>
    call<import('../types').NoteFolder>('notes_folder_update', { input }),
  deleteFolder: (id: string) => call<boolean>('notes_folder_delete', { id }),
  reorderFolders: (orderedIds: string[]) => call<void>('notes_folder_reorder', { orderedIds }),
  moveToFolder: (ids: string[], folderId: string | null) =>
    call<number>('notes_move_to_folder', { ids, folderId }),
};

export const inputStats = {
  report: (query: InputReportQuery) => call<InputReport>('input_stats_report', { query }),
  today: () => call<InputStatsTick>('input_stats_today'),
  clear: () => call<void>('input_stats_clear'),
  knownApps: () => call<KnownInputApp[]>('input_stats_known_apps'),
  hardware: () => call<InputHardwareSnapshot>('input_stats_hardware'),
  exportReport: (query: InputReportQuery, format: 'json' | 'csv') =>
    call<string | null>('input_stats_export', { query, format }),
};

export const island = {
  /** 上报灵动岛当前画出来的矩形（窗口逻辑像素），后端据此裁剪窗口与判定悬停 */
  setRegion: (rects: LogicalRect[], toolbar: LogicalRect[], canvasWidth: number) =>
    call<void>('island_set_region', { rects, toolbar, canvasWidth }),
  toolbarApps: () => call<import('../types').ToolbarApp[]>('island_toolbar_apps'),
  toolbarActivate: (handle: number) => call<void>('island_toolbar_activate', { handle }),
  windowsMenu: (search: boolean) => call<void>('island_windows_menu', { search }),
  recentActivity: () =>
    call<{ startMs: number; endMs: number; title: string; summary: string } | null>('island_recent_activity'),
  /** 当前正在播放的媒体快照 */
  mediaGet: () => call<MediaSnapshot | null>('island_media_get'),
  /** 当前播放曲目的封面 Data URL */
  mediaArt: () => call<string | null>('island_media_art'),
  /** 媒体控制：toggle / next / prev / seek */
  mediaControl: (action: 'toggle' | 'next' | 'prev' | 'seek', positionMs?: number) =>
    call<void>('island_media_control', { action, positionMs: positionMs ?? null }),
  /** 告诉后端需不需要推实时音量峰值（只在声波可见时开） */
  watchAudioLevels: (wanted: boolean) => call<void>('island_audio_levels_watch', { wanted }),
  /** 拉取一次系统状态快照 */
  systemGet: () => call<IslandSystemSnapshot>('island_system_get'),
  /** 开关 1Hz 系统状态监控推送（仅展开系统面板时开） */
  watchSystem: (wanted: boolean) => call<void>('island_system_watch', { wanted }),
  /** 直接调节默认输出设备主音量或静音 */
  setVolume: (level?: number | null, muted?: boolean | null) =>
    call<IslandVolumePayload>('island_volume_set', { level: level ?? null, muted: muted ?? null }),
  /** 进入问答 / 翻译 / 快捷待办输入时临时允许获取键盘焦点，退出立即恢复 WS_EX_NOACTIVATE */
  setFocusable: (focusable: boolean) => call<void>('island_set_focusable', { focusable }),
  /** 收起静置时让 WebView2 切入低内存目标（保持可见），有交互或媒体活动时立刻恢复 */
  setIdleMemory: (low: boolean) => call<void>('island_set_idle_memory', { low }),
  /** 收起态稳定静置后交接给 Windows 原生分层药丸（零 WebView2 驻留） */
  enterNativePill: (handoff?: { tickerKey?: string | null; pendingTodoCount?: number }) =>
    call<void>('island_enter_native_pill', { handoff: handoff ?? null }),
  /** 按曲目信息拉取同步歌词（LRCLIB，带后端缓存） */
  lyricsGet: (track: string, artist: string, album: string, durationMs: number) =>
    call<LyricsData | null>('island_lyrics_get', { track, artist, album, durationMs }),
  /** 把文件暂存托盘的本地文件路径写进系统剪贴板（CF_HDROP），可直接粘贴到任意程序 */
  copyFiles: (paths: string[]) => call<void>('island_copy_files', { paths }),
  /** 切换系统默认麦克风静音（一键闭麦） */
  setMicMute: (muted: boolean) => call<boolean>('island_mic_mute_set', { muted }),
  /** 开关防息屏 / 咖啡杯模式（SetThreadExecutionState） */
  setKeepAwake: (enabled: boolean) => call<boolean>('island_keep_awake_set', { enabled }),
  /** 将多个文件打包为 ZIP 并直接写入系统剪贴板 */
  zipFiles: (paths: string[]) => call<string>('island_zip_files', { paths }),
  /** 在系统文件管理器中定位显示文件 */
  revealFile: (path: string) => call<void>('island_reveal_file', { path }),
  /** 将本地图片直接贴图到桌面最上层 */
  pinFile: (path: string) => call<void>('island_pin_file', { path }),
  /** 将本地图片直接送入 OCR 识字（可选自动翻译） */
  ocrFile: (path: string, translate = false) => call<void>('island_ocr_file', { path, translate }),
  /** 获取灵动岛当前城市的天气快照（支持自动定位与 15 分钟本地缓存） */
  weatherGet: (force = false) => call<import('../types').WeatherSnapshot>('island_weather_get', { force }),
  /** 搜索全球及中国街道/区县/城市 */
  weatherSearchCity: (query: string) =>
    call<import('../types').WeatherPlace[]>('island_weather_search_city', { query }),
  /** 读取命令中心快照（Wi-Fi、蓝牙、勿扰模式、节电、亮度与音量；默认复用后端 15s 热缓存，force=true 强刷硬件） */
  controlsGet: (force = false) => call<import('../types').IslandControlsSnapshot>('island_controls_get', { force }),
  /** 切换 Wi-Fi 开关 */
  setWifi: (enabled: boolean) => call<boolean>('island_wifi_set', { enabled }),
  /** 获取可见 Wi-Fi 网络列表 */
  wifiList: () => call<import('../types').WifiNetworkList>('island_wifi_list'),
  /** 触发 Wi-Fi 扫描 */
  wifiScan: () => call<void>('island_wifi_scan'),
  /** 连接指定 Wi-Fi 网络 */
  wifiConnect: (ssid: string, password?: string | null) =>
    call<void>('island_wifi_connect', { ssid, password: password ?? null }),
  /** 断开当前 Wi-Fi */
  wifiDisconnect: () => call<void>('island_wifi_disconnect'),
  /** 忘记已保存的 Wi-Fi */
  wifiForget: (ssid: string) => call<void>('island_wifi_forget', { ssid }),
  /** 切换蓝牙开关 */
  setBluetooth: (enabled: boolean) => call<boolean>('island_bluetooth_set', { enabled }),
  /** 获取已配对蓝牙设备列表 */
  bluetoothList: () => call<import('../types').BtDevice[]>('island_bluetooth_list'),
  /** 连接或断开蓝牙音频设备 */
  bluetoothConnect: (id: string, connected: boolean) =>
    call<void>('island_bluetooth_connect', { id, connected }),
  /** 切换系统勿扰模式 */
  setDnd: (enabled: boolean) => call<boolean>('island_dnd_set', { enabled }),
  /** 调节屏幕亮度（0..=100） */
  setBrightness: (brightness: number) => call<number>('island_brightness_set', { brightness }),
  /** 打开系统设置页或通知中心 */
  openSystemPage: (page: 'wifi' | 'location' | 'bluetooth' | 'notifications' | 'batterysaver' | 'display' | 'apps-volume' | 'notification-center') =>
    call<void>('island_open_system_page', { page }),
  /** 列出默认播放设备上的按应用音频会话 */
  mixerList: () => call<import('../types').AudioAppSession[]>('island_mixer_list'),
  /** 调节指定应用的独立音量 / 静音 */
  mixerSet: (appId: string, level: number | null, muted: boolean | null) =>
    call<void>('island_mixer_set', { appId, level, muted }),
  /** 一键重置全部应用音量为 100% 并取消静音 */
  mixerReset: () => call<void>('island_mixer_reset'),
  /** 开关按应用分轨混音器的实时电平推送 */
  mixerWatch: (wanted: boolean) => call<void>('island_mixer_watch', { wanted }),
};

