// 所有 Rust command 的类型安全封装。组件里禁止直接调 invoke（规格 01 §3）。

import { Channel, invoke } from '@tauri-apps/api/core';

import type { AiContext, AppInfo, CaptureIntent, CaptureTables, ChatEvent, ChatRequest, ClipDetail, ClipGroup, ClipPage, ClipQuery, ClipSourceApp, ClipStats, DavDevice, EditorAction, EditorDoc, EngineStatus, FinishAction, FormulaRegions, HotkeyStatus, MailCodeSettings, MailCodesStatus, McpSelfTestResult, McpStatus, MediaAccess, MediaKind, RecordEditInfo, OcrJob, RegionStyle, SmartSuggestion, OcrPage, Permissions, PhysicalRect, PinInfo, PinText, RegionRect, ScannedCode, ProviderInfo, RegionTranslation, SecretsStatus, SessionInfo, Settings, ShotPage, SyncStatus, UpdateStatus, ShotQuery, TranslateRequest, TranslateResult, VisualCapabilities,
  PopItem,
  ClipItem,
  CleanResult,
  StorageTarget,
  StorageUsage,
  NoteColor,
  NoteImportResult,
  NoteItem,
  NoteQuery,
  NoteStats,
  NotesExportFormat,
  NewNoteInput,
  UpdateNoteInput,
  NoteTrigger,
  NoteTriggerSpec,
  InputHardwareSnapshot,
  InputReport,
  InputReportQuery,
  InputStatsTick,
  IslandSystemSnapshot,
  IslandVolumePayload,
  KnownAppEntry,
  KnownInputApp,
  LogicalRect,
  LaunchOrigin,
  LyricsData,
  MediaSnapshot,
  VoiceTranscribeResult,
  TranslateProbeResult,
  SiliconFlowProbeResult,
} from './types';

/** Rust 侧 AppError 的结构化形态。 */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

function normalize(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err && typeof err === 'object' && 'message' in err) {
    const e = err as { code?: string; message: string };
    return new AppError(e.code ?? 'error', e.message);
  }
  return new AppError('error', String(err));
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw normalize(err);
  }
}

/** 二进制请求：元数据走 x-meta 头（纯 ASCII JSON），正文是原始字节。 */
async function callRaw<T>(cmd: string, meta: unknown, body: Uint8Array): Promise<T> {
  try {
    return await invoke<T>(cmd, body, { headers: { 'x-meta': JSON.stringify(meta) } });
  } catch (err) {
    throw normalize(err);
  }
}

/** 前端异常写进 Rust 日志（隐藏窗口里的异常界面上看不见）。永不抛出。 */
export function reportError(scope: string, error: unknown): void {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  invoke('report_error', { scope, message }).catch(() => undefined);
}

// ───────────────────────── 截图 ─────────────────────────

export const capture = {
  start: (intent: CaptureIntent) => call<void>('capture_start', { intent }),
  sessionInfo: (monitorId: number) => call<SessionInfo | null>('capture_session_info', { monitorId }),
  overlayReady: (sessionId: number, monitorId: number) =>
    call<void>('capture_overlay_ready', { sessionId, monitorId }),
  windowChildren: (handle: number) => call<PhysicalRect[]>('capture_window_children', { handle }),
  finish: (
    meta: {
      sessionId: number;
      monitorId: number;
      rect: PhysicalRect;
      action: FinishAction;
      annotationAt: [number, number] | null;
      /** 自由选区的轮廓（本屏局部物理坐标），普通矩形选区为 null */
      shape?: [number, number][] | null;
    },
    annotationPng: Uint8Array,
  ) => callRaw<void>('capture_finish', meta, annotationPng),
  cancel: (sessionId: number) => call<void>('capture_cancel', { sessionId }),
  /** 截图工具条底下垫 / 撤掉系统的毛玻璃。rect：工具条在窗口里的位置（物理像素 x, y, 宽, 高），null = 撤掉 */
  /** 截图原位翻译：识别选区文字、整批翻译，返回每段的位置和译文。
   *  onLines：识别完、开始翻译前收到要翻的每一行的位置（物理像素 x, y, 宽, 高） */
  translateRegion: (request: { sessionId: number; monitorId: number; rect: PhysicalRect }, onLines?: (lines: [number, number, number, number][]) => void) => {
    const channel = new Channel<[number, number, number, number][]>();
    if (onLines) channel.onmessage = onLines;
    return call<RegionTranslation>('capture_translate', { request, onLines: channel });
  },
  writeText: (text: string) => call<void>('clipboard_write_text', { text }),
  readText: () => call<string>('clipboard_read_text'),
  /** 同时写纯文本和 HTML（表格粘贴到 Excel / Word 时保留合并单元格） */
  writeRich: (text: string, html: string) => call<void>('clipboard_write_rich', { text, html }),
  /** 识别选区里的二维码 / 条码 */
  scanCodes: (sessionId: number, monitorId: number, rect: PhysicalRect) => call<ScannedCode[]>('capture_scan_codes', { sessionId, monitorId, rect }),
  /** 这个遮罩收到了点击 / 按键，可页面上没有截图会话：没在截图的话后端把它收起来 */
  strayOverlay: () => call<void>('capture_overlay_stray'),
  /** 鼠标（屏幕物理坐标）下面的界面元素，由里到外（macOS 辅助功能） */
  elementsAt: (handle: number, x: number, y: number) => call<{ rect: PhysicalRect; role: string }[]>('capture_elements_at', { handle, x, y }),
  /** 鼠标附近的界面元素（同一行的其他格、其他行……），先存着 */
  elementsNear: (handle: number, x: number, y: number) => call<{ rect: PhysicalRect; role: string }[]>('capture_elements_near', { handle, x, y }),
  /** 鼠标下的颜色贴到屏幕上（本屏局部物理坐标），截图随之结束 */
  pinColor: (sessionId: number, monitorId: number, x: number, y: number, rgb: [number, number, number]) =>
    call<void>('capture_pin_color', { sessionId, monitorId, x, y, rgb }),
  /** 选区识别成表格 / 公式（AI） */
  structure: (sessionId: number, monitorId: number, rect: PhysicalRect, kind: 'table' | 'formula', engine: 'local' | 'ai' = 'local') =>
    call<string>('capture_structure', { sessionId, monitorId, rect, kind, engine }),
  /** 选区里看起来有没有表格（格子线） */
  detectStructure: (sessionId: number, monitorId: number, rect: PhysicalRect) =>
    call<'table' | 'formula' | null>('capture_detect_structure', { sessionId, monitorId, rect }),
  /** 本地认出选区里的每张表，原位显示用：每格的位置、样式，字抹掉的底图和原图 */
  table: (sessionId: number, monitorId: number, rect: PhysicalRect) => call<CaptureTables>('capture_table', { sessionId, monitorId, rect }),
  /** 选区里像公式的几块（表格不算），每块分别交给 AI */
  formulaRegions: (sessionId: number, monitorId: number, rect: PhysicalRect) => call<FormulaRegions>('capture_formula_regions', { sessionId, monitorId, rect }),
  /** 选区的底色、字色和原图（原位显示公式用） */
  regionStyle: (sessionId: number, monitorId: number, rect: PhysicalRect) => call<RegionStyle>('capture_region_style', { sessionId, monitorId, rect }),
};

export const gif = {
  /** 录制准备、录制中能点的区域（本屏局部物理坐标），别处鼠标穿透 */
  setRegions: (regions: PhysicalRect[]) => call<void>('gif_set_regions', { regions }),
  /** 进 / 出录制准备：不压暗、露出真实桌面、遮罩只在控制条这些地方收鼠标 */
  prep: (sessionId: number, monitorId: number, on: boolean) => call<void>('capture_record_prep', { sessionId, monitorId, on }),
  /** 录制中遮罩能不能被录进去（选区里有演示标注、按键显示时要能） */
  setCapturable: (on: boolean) => call<void>('gif_set_capturable', { on }),
  finish: () => call<void>('gif_finish'),
  cancel: () => call<void>('gif_cancel'),
  /** 录制中拖了把手：录制区域挪到 rect（本屏局部物理坐标） */
  moveTo: (rect: PhysicalRect) => call<void>('gif_move_to', { rect }),
  /** 播放时间用的字形（页面画好传过去） */
  glyphs: (png: string, chars: string, xs: number[], widths: number[]) => call<void>('record_glyphs', { png, chars, xs, widths }),
};

export const record = {
  /** 待剪辑的那段录制 */
  editInfo: () => call<RecordEditInfo>('record_edit_info'),
  /** 按剪辑保存（导出要一会儿） */
  editSave: (id: number, startMs: number, endMs: number, speed: number) => call<void>('record_edit_save', { id, startMs, endMs, speed }),
  editDiscard: (id: number) => call<void>('record_edit_discard', { id }),
  /** 麦克风 / 摄像头的授权状态 */
  mediaAccess: (kind: MediaKind) => call<MediaAccess>('media_access', { kind }),
  /** 还没问过就弹系统授权框，等用户点完 */
  mediaRequest: (kind: MediaKind) => call<MediaAccess>('media_request', { kind }),
};

export const longshot = {
  setRegions: (regions: PhysicalRect[]) => call<void>('longshot_set_regions', { regions }),
  finish: () => call<void>('longshot_finish'),
  abort: () => call<void>('longshot_abort'),
  undo: () => call<void>('longshot_undo'),
};

export const pin = {
  info: (label: string) => call<PinInfo>('pin_info', { label }),
  /** 图画好了，可以显示窗口了 */
  ready: (label: string) => call<void>('pin_ready', { label }),
  close: (label: string) => call<void>('pin_close', { label }),
  setBounds: (x: number, y: number, width: number, height: number) => call<void>('pin_set_bounds', { x, y, width, height }),
  /** 贴图里的文字和位置（第一次要时才识别） */
  text: (label: string) => call<PinText[]>('pin_text', { label }),
  scanCodes: (label: string) => call<ScannedCode[]>('pin_scan_codes', { label }),
  /** 旋转 / 翻转，返回新的尺寸 */
  transform: (label: string, op: 'rotateCw' | 'rotateCcw' | 'flipH' | 'flipV') => call<PinInfo>('pin_transform', { label, op }),
  edit: (label: string) => call<void>('pin_edit', { label }),
  closeAll: () => call<void>('pin_close_all'),
  copy: (label: string) => call<void>('pin_copy', { label }),
  save: (label: string) => call<void>('pin_save', { label }),
  ocr: (label: string, translate: boolean) => call<void>('pin_ocr', { label, translate }),
  /** 贴图看起来是表格还是公式（右下角的小提示） */
  detectStructure: (label: string) => call<'table' | 'formula' | null>('pin_detect_structure', { label }),
  /** 贴图里的每张表：认出来、量好每格（原位盖在图上像 Excel 一样改） */
  table: (label: string) => call<CaptureTables>('pin_table', { label }),
  /** 贴图里像公式的几块（表格不算） */
  formulaRegions: (label: string) => call<FormulaRegions>('pin_formula_regions', { label }),
  /** AI 认表格 / 公式；给了 `rect` 只认图里那一块 */
  structure: (label: string, kind: 'table' | 'formula', rect?: RegionRect, engine: 'local' | 'ai' = 'local') =>
    call<string>('pin_structure', { label, kind, rect: rect ?? null, engine }),
  regionStyle: (label: string) => call<RegionStyle>('pin_region_style', { label }),
};

/** 自己画的右键菜单（贴图用）：单独一个小窗口，菜单项交过去，选了哪项发 `popmenu-select` 回来 */
export const popmenu = {
  open: (owner: string, items: PopItem[]) => call<void>('popmenu_open', { owner, items }),
  items: () => call<{ seq: number; owner: string; items: PopItem[] } | null>('popmenu_items'),
  place: (width: number, height: number, margin: number, seq?: number) => call<void>('popmenu_place', { width, height, margin, seq }),
  pick: (id: string, seq?: number) => call<void>('popmenu_pick', { id, seq }),
  close: (seq?: number) => call<void>('popmenu_close', { seq }),
};

export const editor = {
  current: () => call<EditorDoc | null>('editor_current'),
  finish: (
    meta: {
      docId: string;
      action: EditorAction;
      annotationAt: [number, number] | null;
      crop?: { x: number; y: number; width: number; height: number } | null;
    },
    png: Uint8Array,
  ) => callRaw<void>('editor_finish', meta, png),
  close: () => call<void>('editor_close'),
  openShot: (id: number) => call<void>('editor_open_shot', { id }),
};

// ───────────────────────── 剪贴板 ─────────────────────────

export const clipboard = {
  /** 把一条图片记录贴到屏幕上 */
  pinImage: (id: number) => call<void>('clipboard_pin_image', { id }),
  /** GIF 卡片预览：数据目录里那份副本的相对路径（早先的记录现在补一份） */
  gifPreview: (id: number) => call<string | null>('clipboard_gif_preview', { id }),
  /** 来源应用图标的主色：{图标路径: '#rrggbb'}，算不出的没有 */
  iconColors: (icons: string[]) => call<Record<string, string>>('clipboard_icon_colors', { icons }),
  /** 文件卡片的大图标（系统给这个文件的图标），取不到是 null */
  fileIcon: (path: string) => call<string | null>('clipboard_file_icon', { path }),
  /** 智能推荐：根据打开面板前在用的窗口挑出接下来最可能要粘贴的几条 */
  /** `ai = false`：本机打分（快）；`ai = true`：用刚才那份上下文让 AI 模型挑（慢一些） */
  smartSuggest: (ai: boolean) => call<SmartSuggestion>('clipboard_smart_suggest', { ai }),
  /** 邮箱验证码：连没连上、存没存密码 */
  mailCodesStatus: () => call<MailCodesStatus>('mail_codes_status'),
  /** 存邮箱密码（授权码）；null = 清掉 */
  mailCodesSetPassword: (password: string | null) => call<void>('mail_codes_set_password', { password }),
  /** 用页面上填的账号连一次；password 为 null 用已存的 */
  mailCodesTest: (settings: MailCodeSettings, password: string | null) => call<void>('mail_codes_test', { settings, password }),
  /** 在大预览窗口里看一条图片（铺满当前屏，能缩放拖动） */
  previewOpen: (id: number) => call<void>('clipboard_preview_open', { id }),
  previewCurrent: () => call<number | null>('clipboard_preview_current'),
  previewClose: () => call<void>('clipboard_preview_close'),
  /** 按住 Shift 的悬浮预览：card 是卡片在面板页面里的位置（CSS 像素） */
  peekShow: (id: number, card: { x: number; y: number; width: number; height: number }) => call<void>('clipboard_peek_show', { id, card }),
  peekYabShow: (
    id: number | null,
    rowTop: number,
    rowHeight: number,
    columnIndex: number,
    visibleColumns: number,
    showsHints: boolean,
    command?: import('./events').YabPeekCommand | null,
  ) =>
    call<void>('clipboard_peek_yab_show', {
      id,
      command: command ?? null,
      rowTop,
      rowHeight,
      columnIndex,
      visibleColumns,
      showsHints,
    }),
  peekYabCurrent: () =>
    call<import('./events').YabPeekPayload | null>('clipboard_peek_yab_current'),
  peekHide: () => call<void>('clipboard_peek_hide'),
  peekCurrent: () => call<number | null>('clipboard_peek_current'),
  /** 拖卡片时的影子：开始跟着鼠标（grab 是鼠标按在卡片上的位置，CSS 像素）/ 收起 / 先建好窗口 */
  ghostStart: (items: ClipItem[], grab: { x: number; y: number }) => call<void>('clipboard_ghost_start', { items, grabX: grab.x, grabY: grab.y }),
  ghostEnd: () => call<void>('clipboard_ghost_end'),
  /** 系统原生拖拽（只有 macOS）：cards = 每条的卡片位置 [x, y, w, h]（没画出来的 null），grabbed = 手上那张的下标，grab = 鼠标按在它上面的点 */
  nativeDrag: (ids: number[], cards: ([number, number, number, number] | null)[], grabbed: number, grab: [number, number]) =>
    call<void>('clipboard_native_drag', { ids, cards, grabbed, grab }),
  ghostPrepare: () => call<void>('clipboard_ghost_prepare'),
  /** 多选复制：几条合成一份写进剪贴板 */
  copyMany: (ids: number[]) => call<void>('clipboard_copy_many', { ids }),
  /** 卡片拖出面板松手：粘贴到松手的位置（面板收起，在那儿点一下再粘贴） */
  dropPaste: (ids: number[]) => call<void>('clipboard_drop_paste', { ids }),
  query: (query: ClipQuery) => call<ClipPage>('clipboard_query', { query }),
  get: (id: number) => call<ClipDetail>('clipboard_get', { id }),
  stats: () => call<ClipStats>('clipboard_stats'),
  paste: (id: number, plain = false) => call<void>('clipboard_paste', { id, plain }),
  copy: (id: number, plain = false) => call<void>('clipboard_copy', { id, plain }),
  pasteText: (text: string, touch: number | null = null) => call<void>('clipboard_paste_text', { text, touch }),
  copyText: (text: string, touch: number | null = null) => call<void>('clipboard_copy_text', { text, touch }),
  pasteAsFile: (id: number, copyOnly = false) =>
    call<string>('clipboard_paste_as_file', { id, copyOnly }),
  convertImage: (id: number, format: 'jpeg' | 'png' | 'half', copyOnly = false, asFile = false) =>
    call<[number, number]>('clipboard_convert_image', { id, format, copyOnly, asFile }),
  resizeYabPanel: (columns: number, holdBackdrop = false) =>
    call<{ oldOffsetX: number; oldWidth: number; newWidth: number }>('clipboard_panel_resize_yab', {
      columns,
      holdBackdrop,
    }),
  remove: (ids: number[]) => call<void>('clipboard_delete', { ids }),
  setPinned: (id: number, value: boolean) => call<void>('clipboard_set_pinned', { id, value }),
  setFavorite: (id: number, value: boolean) => call<void>('clipboard_set_favorite', { id, value }),
  setNote: (id: number, note: string | null) => call<void>('clipboard_set_note', { id, note }),
  setGroup: (ids: number[], groupId: number | null) => call<void>('clipboard_set_group', { ids, groupId }),
  groups: () => call<ClipGroup[]>('clipboard_groups'),
  sourceApps: () => call<ClipSourceApp[]>('clipboard_source_apps'),
  createGroup: (name: string, color?: string) => call<number>('clipboard_create_group', { name, color: color ?? null }),
  setGroupColor: (id: number, color: string | null) => call<void>('clipboard_set_group_color', { id, color }),
  renameGroup: (id: number, name: string) => call<void>('clipboard_rename_group', { id, name }),
  deleteGroup: (id: number) => call<void>('clipboard_delete_group', { id }),
  clear: (scope: 'unpinned' | 'everything') => call<number>('clipboard_clear', { scope }),
  hidePanel: () => call<void>('clipboard_panel_hide'),
  open: (id: number) => call<void>('clipboard_open', { id }),
};

// ───────────────────────── 多端同步 ─────────────────────────

export const sync = {
  status: () => call<SyncStatus>('sync_status'),
  approve: (id: string, approve: boolean) => call<void>('sync_approve', { id, approve }),
  removePeer: (deviceId: string) => call<void>('sync_remove_peer', { deviceId }),
  join: (code: string, address?: string) => call<void>('sync_join', { code, address: address || null }),
  cancelJoin: () => call<void>('sync_cancel_join'),
  leave: () => call<void>('sync_leave'),
  regenerateCode: () => call<string>('sync_regenerate_code'),
  qr: (text: string) => call<string>('sync_qr', { text }),
  webdavConnect: (a: { url: string; user: string; password: string; folder: string; syncPassword: string }) =>
    call<void>('sync_webdav_connect', a),
  webdavDisconnect: () => call<void>('sync_webdav_disconnect'),
  webdavNow: () => call<void>('sync_webdav_now'),
  webdavDevices: () => call<DavDevice[]>('sync_webdav_devices'),
};

// ───────────────────────── 检查更新 ─────────────────────────

export const update = {
  status: () => call<UpdateStatus>('update_status'),
  check: () => call<UpdateStatus>('update_check'),
  install: () => call<void>('update_install'),
  skip: (version: string) => call<void>('update_skip', { version }),
};

// ───────────────────────── 截图库 / 识字 ─────────────────────────

export const library = {
  query: (query: ShotQuery) => call<ShotPage>('library_query', { query }),
  remove: (ids: number[]) => call<void>('library_delete', { ids }),
  setFavorite: (id: number, value: boolean) => call<void>('library_set_favorite', { id, value }),
  setNote: (id: number, note: string | null) => call<void>('library_set_note', { id, note }),
  copy: (id: number) => call<void>('library_copy', { id }),
  /** 多选复制：一张按图片，好几张按文件 */
  copyMany: (ids: number[]) => call<void>('library_copy_many', { ids }),
  /** 拖出窗口松手：粘贴到松手的位置 */
  dropPaste: (ids: number[]) => call<void>('library_drop_paste', { ids }),
  pin: (id: number) => call<void>('library_pin', { id }),
  saveAs: (id: number) => call<void>('library_save_as', { id }),
  reveal: (id: number) => call<void>('library_reveal', { id }),
  ocr: (id: number, translate = false) => call<void>('library_ocr', { id, translate }),
};

export const ocr = {
  /** 用 AI 把识字的图识别成表格（HTML）/ 公式（LaTeX + MathML） */
  structure: (jobId: string, kind: 'table' | 'formula', engine: 'local' | 'ai' = 'local') => call<string>('ocr_structure', { jobId, kind, engine }),
  /** 表格导出成 .xlsx（先问存哪），返回存好的路径；取消返回 null */
  exportXlsx: (rows: { text: string; header: boolean; rowSpan: number; colSpan: number }[][]) => call<string | null>('ocr_export_xlsx', { rows }),
  currentJob: () => call<OcrJob | null>('ocr_current_job'),
  rerun: (jobId: string, engine: string | null, upscale: boolean) =>
    call<void>('ocr_rerun', { jobId, engine, upscale }),
  saveText: (recordId: number, text: string) => call<void>('ocr_save_text', { recordId, text }),
  status: () => call<EngineStatus>('ocr_status'),
  /** 实测硅基流动 OCR 模型端到端视觉推理延迟 */
  siliconflowProbe: (model?: string, baseUrl?: string) =>
    call<SiliconFlowProbeResult>('ocr_siliconflow_probe', {
      model: model ?? null,
      baseUrl: baseUrl ?? null,
    }),
  /** 下载安装 PaddleOCR 引擎，进度看 `ocr-engine-download` 事件 */
  paddleInstall: () => call<void>('ocr_paddle_install'),
  paddleRemove: () => call<void>('ocr_paddle_remove'),
  /** 本地公式识别模型：下载（进度走 `ocr-latex-download`）/ 删掉 */
  latexInstall: () => call<void>('ocr_latex_install'),
  latexRemove: () => call<void>('ocr_latex_remove'),
  history: (query: { keyword?: string; offset: number; limit: number }) => call<OcrPage>('ocr_history', { query }),
  openRecord: (id: number) => call<void>('ocr_open_record', { id }),
  deleteRecord: (id: number) => call<void>('ocr_delete_record', { id }),
  /** 多选复制：全文按顺序拼起来 */
  copyMany: (ids: number[]) => call<void>('ocr_copy_many', { ids }),
  /** 拖出窗口松手：粘贴到松手的位置 */
  dropPaste: (ids: number[]) => call<void>('ocr_drop_paste', { ids }),
  fromClip: (id: number, translate = false) => call<void>('ocr_from_clip', { id, translate }),
};

export const translate = {
  text: (request: TranslateRequest) => call<TranslateResult>('translate_text', { request }),
  providers: () => call<ProviderInfo[]>('translate_providers'),
  /** 实测指定翻译源真实往返延迟（跳过限流等待与缓存） */
  probe: (provider: string) => call<TranslateProbeResult>('translate_probe', { provider }),
  /** 存 / 清掉某个翻译源要填的一项（密钥、应用 ID、区域……）；value 为 null = 清掉 */
  setField: (provider: string, field: string, value: string | null) => call<void>('translate_set_field', { provider, field, value }),
  detect: (text: string) => call<string>('translate_detect', { text }),
  popupText: () => call<string | null>('translate_popup_text'),
  /** 面板这会儿是不是输入翻译 */
  popupInput: () => call<boolean>('translate_popup_input'),
  /** 划词圆点的页面自己收到了点击（后端监听没认出来时） */
  buttonPressed: () => call<void>('selection_button_pressed'),
  /** 系统的语言（zh、en、ja……） */
  systemLanguage: () => call<string>('system_language'),
  /** 划词面板上方预留了多高（逻辑像素） */
  popupReserve: () => call<number>('translate_popup_reserve'),
  /** 设置页调面板外观时的预览：在主窗口旁边亮出真的面板 / 收起 */
  popupPreview: (show: boolean) => call<void>('translate_popup_preview', { show }),
};

// ───────────────────────── 系统 ─────────────────────────

export const ai = {
  /** 用户自己加进对话的图片（PNG / JPEG 的 data URL）放进内存图库，返回图库 id */
  attachImage: (data: string) => call<string>('ai_attach_image', { data }),
  /** 不要了的图从内存图库里放掉 */
  releaseImages: (ids: string[]) => call<void>('ai_release_images', { ids }),
  models: (providerId: string) => call<string[]>('ai_models', { providerId }),
  /** 开始一次回答；onEvent 收到一段段的回答，直到 done / error */
  chat: (request: ChatRequest, onEvent: (e: ChatEvent) => void) => {
    const channel = new Channel<ChatEvent>();
    channel.onmessage = onEvent;
    return call<void>('ai_chat', { request, onEvent: channel });
  },
  cancel: (id: string) => call<void>('ai_cancel', { id }),
  keys: () => call<Record<string, string>>('ai_keys'),
  setKey: (providerId: string, key: string | null) => call<void>('ai_set_key', { providerId, key }),
  open: (context: Omit<AiContext, 'seq'>) => call<void>('ai_open', { context: { ...context, seq: 0 } }),
  context: () => call<AiContext | null>('ai_context'),
};

export const notes = {
  desktop: (id: string, action: 'read' | 'card' | 'remember' | 'square' | 'wide' | 'tall' | 'edit' | 'return' | 'detach') =>
    call<boolean>('notes_desktop', { id, action }),
  stackList: () => call<import('./types').NoteDesktopStack[]>('notes_stack_list'),
  stackGet: (id: string) => call<import('./types').NoteDesktopStack | null>('notes_stack_get', { id }),
  stackCreate: (input: import('./types').CreateNoteStackInput) =>
    call<import('./types').NoteDesktopStack>('notes_stack_create', { input }),
  stackUpdate: (input: import('./types').UpdateNoteStackInput) =>
    call<import('./types').NoteDesktopStack>('notes_stack_update', { input }),
  stackDelete: (id: string) => call<void>('notes_stack_delete', { id }),
  collectorStatus: () => call<import('./types').NoteCollectorState | null>('notes_collector_status'),
  collectorStart: (noteId: string, mode: import('./types').NoteCollectorMode) =>
    call<import('./types').NoteCollectorState>('notes_collector_start', { noteId, mode }),
  collectorStop: () => call<void>('notes_collector_stop'),
  collectorUndo: () => call<import('./types').NoteCollectorState | null>('notes_collector_undo'),
  stickerList: () => call<import('./types').CustomStickerAsset[]>('notes_sticker_list'),
  stickerImportFile: (applyCutout?: boolean) =>
    call<import('./types').CustomStickerAsset | null>('notes_sticker_import_file', {
      applyCutout: applyCutout ?? false,
    }),
  stickerImportClipboard: (applyCutout?: boolean) =>
    call<import('./types').CustomStickerAsset>('notes_sticker_import_clipboard', {
      applyCutout: applyCutout ?? false,
    }),
  stickerCutout: (assetId: string) =>
    call<import('./types').CustomStickerAsset>('notes_sticker_cutout', { assetId }),
  stickerDelete: (assetId: string) =>
    call<boolean>('notes_sticker_delete', { assetId }),
  cutoutStatus: () => call<import('./types').NoteCutoutStatus>('notes_cutout_status'),
  cutoutDownload: () => call<import('./types').NoteCutoutStatus>('notes_cutout_download'),
  openSourceFrame: (frameId: number, tsMs: number) =>
    call<void>('notes_open_source_frame', { frameId, tsMs }),
  list: (query?: NoteQuery) => call<NoteItem[]>('notes_list', { query: query ?? null }),
  get: (id: string) => call<NoteItem>('notes_get', { id }),
  stats: () => call<NoteStats>('notes_stats'),
  create: (input?: NewNoteInput) => call<NoteItem>('notes_create', { input: input ?? null }),
  update: (input: UpdateNoteInput) => call<NoteItem>('notes_update', { input }),
  setTodo: (input: import('./types').SetNoteTodoInput) => call<NoteItem>('notes_set_todo', { input }),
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
  listFolders: () => call<import('./types').NoteFolder[]>('notes_folders_list'),
  createFolder: (input: import('./types').NewFolderInput) =>
    call<import('./types').NoteFolder>('notes_folder_create', { input }),
  updateFolder: (input: import('./types').UpdateFolderInput) =>
    call<import('./types').NoteFolder>('notes_folder_update', { input }),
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
  toolbarApps: () => call<import('./types').ToolbarApp[]>('island_toolbar_apps'),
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
  weatherGet: (force = false) => call<import('./types').WeatherSnapshot>('island_weather_get', { force }),
  /** 搜索全球及中国街道/区县/城市 */
  weatherSearchCity: (query: string) =>
    call<import('./types').WeatherPlace[]>('island_weather_search_city', { query }),
  /** 读取命令中心快照（Wi-Fi、蓝牙、勿扰模式、节电、亮度与音量；默认复用后端 15s 热缓存，force=true 强刷硬件） */
  controlsGet: (force = false) => call<import('./types').IslandControlsSnapshot>('island_controls_get', { force }),
  /** 切换 Wi-Fi 开关 */
  setWifi: (enabled: boolean) => call<boolean>('island_wifi_set', { enabled }),
  /** 获取可见 Wi-Fi 网络列表 */
  wifiList: () => call<import('./types').WifiNetworkList>('island_wifi_list'),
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
  bluetoothList: () => call<import('./types').BtDevice[]>('island_bluetooth_list'),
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
  mixerList: () => call<import('./types').AudioAppSession[]>('island_mixer_list'),
  /** 调节指定应用的独立音量 / 静音 */
  mixerSet: (appId: string, level: number | null, muted: boolean | null) =>
    call<void>('island_mixer_set', { appId, level, muted }),
  /** 一键重置全部应用音量为 100% 并取消静音 */
  mixerReset: () => call<void>('island_mixer_reset'),
  /** 开关按应用分轨混音器的实时电平推送 */
  mixerWatch: (wanted: boolean) => call<void>('island_mixer_watch', { wanted }),
};

export const screenRecord = {
  dayOverview: (dayKey?: string | null) =>
    call<import('./types').DayOverview>('screen_record_day_overview', { dayKey: dayKey ?? null }),
  weekOverview: (endDayKey?: string | null) =>
    call<import('./types').WeekOverview>('screen_record_week_overview', { endDayKey: endDayKey ?? null }),
  monthOverview: (year: number, month: number) =>
    call<import('./types').MonthOverview>('screen_record_month_overview', { year, month }),
  sidebarSummary: (dayKey?: string | null) =>
    call<import('./types').SidebarSummary>('screen_record_sidebar_summary', { dayKey: dayKey ?? null }),
  appsSummary: (dayKey?: string | null) =>
    call<import('./types').AppCardSummary[]>('screen_record_apps_summary', { dayKey: dayKey ?? null }),
  liveTick: () => call<import('./types').ScreenRecordLiveTick>('screen_record_live_tick'),
  setPaused: (paused: boolean) => call<boolean>('screen_record_set_paused', { paused }),
  setPrivacyBlur: (blur: boolean) => call<boolean>('screen_record_set_privacy_blur', { blur }),
  openWindow: (tab?: string | null) => call<void>('screen_record_open_window', { tab: tab ?? null }),
  openSimpleWindow: (section?: string | null) =>
    call<void>('screen_record_open_simple_window', { section: section ?? null }),
  toggleResumeWindow: () => call<void>('screen_record_toggle_resume_window'),
  openSettingsWindow: (section?: string | null) =>
    call<void>('screen_record_open_settings_window', { section: section ?? null }),
  simpleDay: (dayKey: string) =>
    call<import('./types').SimpleDayPayload>('screen_record_simple_day', { dayKey }),
  simpleThreads: (endDayKey: string, days = 7) =>
    call<import('./types').SimpleThreadsPayload>('screen_record_simple_threads', { endDayKey, days }),
  simpleThreadDetail: (
    threadKey: string,
    endDayKey: string,
    days = 0,
    beforeDayKey?: string | null,
    dayLimit = 14,
  ) =>
    call<import('./types').SimpleThreadDetailPayload>('screen_record_simple_thread_detail', {
      threadKey,
      endDayKey,
      days,
      beforeDayKey: beforeDayKey ?? null,
      dayLimit,
    }),
  simpleMomentDetail: (dayKey: string, momentId: number) =>
    call<import('./types').SimpleMomentDetailPayload>('screen_record_simple_moment_detail', {
      dayKey,
      momentId,
    }),
  simpleCanvas: (dayKey: string) =>
    call<import('./types').SimpleCanvasPayload>('screen_record_simple_canvas', { dayKey }),
  simpleSearch: (query: string, dayKey?: string | null, limit = 48) =>
    call<import('./types').SimpleSearchPayload>('screen_record_simple_search', {
      query,
      dayKey: dayKey ?? null,
      limit,
    }),
  simpleRenameThread: (threadKey: string, newName: string) =>
    call<void>('screen_record_simple_rename_thread', { threadKey, newName }),
  simpleMergeThread: (fromKey: string, intoKey: string) =>
    call<void>('screen_record_simple_merge_thread', { fromKey, intoKey }),
  simpleSetCategory: (threadKey: string, category: string) =>
    call<void>('screen_record_simple_set_category', { threadKey, category }),
  simpleMoveMoment: (sessionIds: number[], targetThreadKey: string | null, newThreadName?: string | null) =>
    call<void>('screen_record_simple_move_moment', {
      sessionIds,
      targetThreadKey,
      newThreadName: newThreadName ?? null,
    }),
  simpleNotThisThread: (sessionIds: number[]) =>
    call<void>('screen_record_simple_not_this_thread', { sessionIds }),
  simpleSplitMoment: (sessionId: number, beforeTsMs: number) =>
    call<number>('screen_record_simple_split_moment', { sessionId, beforeTsMs }),
  simpleDeleteMoment: (sessionIds: number[]) =>
    call<number>('screen_record_simple_delete_moment', { sessionIds }),
  simpleOpenPlace: (url?: string | null, exePath?: string | null) =>
    call<void>('screen_record_simple_open_place', { url: url ?? null, exePath: exePath ?? null }),
  simpleResumePalette: (endDayKey?: string | null, currentExeKey?: string | null) =>
    call<import('./types').SimpleResumePayload>('screen_record_simple_resume_palette', {
      endDayKey: endDayKey ?? null,
      currentExeKey: currentExeKey ?? null,
    }),
  simpleResumeThread: (
    threadKey: string,
    endDayKey?: string | null,
    singlePlaceIndex?: number | null,
  ) =>
    call<import('./types').SimpleResumeOutcome>('screen_record_simple_resume_thread', {
      threadKey,
      endDayKey: endDayKey ?? null,
      singlePlaceIndex: singlePlaceIndex ?? null,
    }),
  simplePolishHeadline: (dayKey: string) =>
    call<string>('screen_record_simple_polish_headline', { dayKey }),
  focusLastFlow: () => call<boolean>('screen_record_focus_last_flow'),
  addManualSession: (input: import('./types').ManualSessionInput) =>
    call<number>('screen_record_add_manual_session', { input }),
  listProjects: () => call<import('./types').SrProject[]>('screen_record_projects_list'),
  upsertProject: (input: import('./types').UpsertProjectInput) =>
    call<import('./types').SrProject>('screen_record_project_upsert', { input }),
  deleteProject: (id: string) => call<boolean>('screen_record_project_delete', { id }),
  listRules: () => call<import('./types').SrRule[]>('screen_record_rules_list'),
  createRule: (input: import('./types').UpsertRuleInput) =>
    call<import('./types').SrRule>('screen_record_rule_create', { input }),
  toggleRule: (id: number, enabled: boolean) => call<boolean>('screen_record_rule_toggle', { id, enabled }),
  deleteRule: (id: number) => call<boolean>('screen_record_rule_delete', { id }),
  updateApp: (input: import('./types').UpdateAppConfigInput) =>
    call<import('./types').SrApp>('screen_record_app_update', { input }),
  reclassifySession: (sessionId: number, stage?: import('./types').ScreenStage | null, projectId?: string | null) =>
    call<boolean>('screen_record_session_reclassify', {
      sessionId,
      stage: stage ?? null,
      projectId: projectId ?? null,
      clearProject: projectId === null,
    }),
  appDetail: (appId: number, dayKey?: string | null, rangeDays = 1) =>
    call<import('./types').AppDetailReport>('screen_record_app_detail', {
      appId,
      dayKey: dayKey ?? null,
      rangeDays,
    }),
  dayFrames: (opts?: {
    dayKey?: string | null;
    appId?: number | null;
    filter?: 'all' | 'starred' | 'noted';
    newestFirst?: boolean;
    limit?: number;
    offset?: number;
  }) =>
    call<import('./types').DayFramesSnapshot>('screen_record_day_frames', {
      dayKey: opts?.dayKey ?? null,
      appId: opts?.appId ?? null,
      filter: opts?.filter ?? 'all',
      newestFirst: opts?.newestFirst ?? true,
      limit: opts?.limit ?? 2000,
      offset: opts?.offset ?? 0,
    }),
  updateFrameNote: (frameId: number, note: string) =>
    call<boolean>('screen_record_update_frame_note', { frameId, note }),
  revealFrameInFolder: (frameId: number) =>
    call<void>('screen_record_reveal_frame_in_folder', { frameId }),
  searchFrames: (
    query: string,
    opts?: { appId?: number | null; dayKey?: string | null; starredOnly?: boolean; limit?: number },
  ) =>
    call<import('./types').SrFrameItem[]>('screen_record_search_frames', {
      query,
      appId: opts?.appId ?? null,
      dayKey: opts?.dayKey ?? null,
      starredOnly: opts?.starredOnly ?? false,
      limit: opts?.limit ?? 60,
    }),
  replayFrames: (endDayKey?: string | null, rangeDays = 1, appId?: number | null) =>
    call<import('./types').SrFrameItem[]>('screen_record_replay_frames', {
      endDayKey: endDayKey ?? null,
      rangeDays,
      appId: appId ?? null,
    }),
  exportReplayGif: (relPaths: string[], fps = 8) =>
    call<string>('screen_record_export_replay_gif', { relPaths, fps }),
  deleteAppFrames: (appId: number) => call<number>('screen_record_delete_app_frames', { appId }),
  deleteFrame: (frameId: number) => call<boolean>('screen_record_delete_frame', { frameId }),
  readMemoryMd: () => call<string>('screen_record_memory_read'),
  writeMemoryMd: (content: string) => call<string>('screen_record_memory_write', { content }),
  listEvents: (dayKey?: string | null, windowMins = 15, forceRebuild = false) =>
    call<import('./types').SrEventItem[]>('screen_record_events_list', {
      dayKey: dayKey ?? null,
      windowMins,
      forceRebuild,
    }),
  standupMd: (dayKey?: string | null) => call<string>('screen_record_standup_md', { dayKey: dayKey ?? null }),
  askMemory: (question: string, dayKey?: string | null) =>
    call<import('./types').AskMemoryReply>('screen_record_ask_memory', {
      question,
      dayKey: dayKey ?? null,
    }),
  askMemoryStream: (
    params: { runId: string; question: string; dayKey?: string | null },
    onEvent: (e: import('./types').RecallStreamEvent) => void,
  ) => {
    const channel = new Channel<import('./types').RecallStreamEvent>();
    channel.onmessage = onEvent;
    return call<void>('screen_record_ask_memory_stream', {
      runId: params.runId,
      question: params.question,
      dayKey: params.dayKey ?? null,
      onEvent: channel,
    });
  },
  askMemoryCancel: (runId: string) => call<void>('screen_record_ask_memory_cancel', { runId }),
  islandState: () => call<import('./types').IslandScreenTimePayload | null>('screen_record_island_state'),
  islandDashboard: (
    mode: import('./types').IslandScreenTimeMode,
    anchorDayKey?: string | null,
    mondayFirst = true,
  ) =>
    call<import('./types').IslandScreenTimeDashboard>('screen_record_island_dashboard', {
      mode,
      anchorDayKey: anchorDayKey ?? null,
      mondayFirst,
    }),
  islandRest: (minutes = 15) => call<number>('screen_record_island_rest', { minutes }),
  islandEndRest: () => call<void>('screen_record_island_end_rest'),
  islandNotDrift: (matchKind: string, pattern: string, label: string) =>
    call<import('./types').SrRule>('screen_record_island_not_drift', { matchKind, pattern, label }),
  dndStatus: () => call<import('./types').IslandDndStatus>('screen_record_dnd_status'),
  reminderSnooze: (kind: string, minutes?: number) =>
    call<boolean>('screen_record_reminder_snooze', { kind, minutes: minutes ?? null }),
  reminderHistory: () => call<import('./types').ReminderHistoryEntry[]>('screen_record_reminder_history'),
  reminderClearHistory: () => call<void>('screen_record_reminder_clear_history'),
  reminderPreview: (key: string) =>
    call<import('./types').IslandHealthReminderPayload>('screen_record_reminder_preview', { key }),
  periodReport: (kind: import('./types').ReportPeriodKind, anchorDayKey?: string | null) =>
    call<import('./types').PeriodReportPayload>('screen_record_period_report', {
      kind,
      anchorDayKey: anchorDayKey ?? null,
    }),
  weeklyPromptStatus: () =>
    call<import('./types').WeeklyPromptStatus>('screen_record_weekly_prompt_status'),
  weeklyPromptDismiss: (weekMondayKey: string) =>
    call<void>('screen_record_weekly_prompt_dismiss', { weekMondayKey }),
  saveReportPng: (pngBytes: number[], defaultName: string) =>
    call<string | null>('screen_record_save_report_png', { pngBytes, defaultName }),
  copyReportPng: (pngBytes: number[]) =>
    call<void>('screen_record_copy_report_png', { pngBytes }),
  storageOverview: () => call<import('./types').StorageOverview>('screen_record_storage_overview'),
  updateMaintenance: (policy: import('./types').MaintenancePolicyInput) =>
    call<import('./types').MaintenanceSettingsView>('screen_record_maintenance_update', { policy }),
  previewMaintenance: (policy: import('./types').MaintenancePolicyInput) =>
    call<import('./types').MaintenancePreview>('screen_record_maintenance_preview', { policy }),
  runMaintenance: (policy: import('./types').MaintenancePolicyInput) =>
    call<import('./types').ScreenRecordMaintenanceRun>('screen_record_maintenance_run', { policy }),
  setCaptureDir: (dir: string | null, migrateExisting = false) =>
    call<import('./types').SetCaptureDirResult>('screen_record_set_capture_dir', {
      dir,
      migrateExisting,
    }),
  openFramesDir: () => call<void>('screen_record_open_frames_dir'),
  clearCache: (kind: 'temp' | 'exports' | 'icons' | 'thumbs') =>
    call<import('./types').ClearCacheResult>('screen_record_clear_cache', { kind }),
  recompressLegacyPreview: (keepStarred = true) =>
    call<import('./types').LegacyRecompressPreview>('screen_record_recompress_legacy_preview', {
      keepStarred,
    }),
  recompressLegacyStatus: () =>
    call<import('./types').LegacyRecompressStatus>('screen_record_recompress_legacy_status'),
  recompressLegacyStart: (keepStarred = true) =>
    call<import('./types').LegacyRecompressStatus>('screen_record_recompress_legacy_start', {
      keepStarred,
    }),
  recompressLegacyCancel: () =>
    call<import('./types').LegacyRecompressStatus>('screen_record_recompress_legacy_cancel'),
  toggleFrameStar: (frameId: number, starred: boolean) =>
    call<boolean>('screen_record_toggle_frame_star', { frameId, starred }),
  // ScreenMemo 底层动态分段与 AI 归纳
  dynamicsDay: (dayKey?: string | null, planFirst = true) =>
    call<import('./types').DynamicsDaySnapshot>('screen_record_dynamics_day', {
      dayKey: dayKey ?? null,
      planFirst,
    }),
  dynamicsPlan: (dayKey?: string | null) =>
    call<number>('screen_record_dynamics_plan', { dayKey: dayKey ?? null }),
  dynamicsRun: (opts?: { dayKey?: string | null; segmentIds?: number[] | null; rebuild?: boolean }) =>
    call<import('./types').DynamicsBatchStatus>('screen_record_dynamics_run', {
      dayKey: opts?.dayKey ?? null,
      segmentIds: opts?.segmentIds ?? null,
      rebuild: opts?.rebuild ?? false,
    }),
  dynamicsCancel: () => call<void>('screen_record_dynamics_cancel'),
  dynamicsDelete: (segmentId: number) =>
    call<boolean>('screen_record_dynamics_delete', { segmentId }),
  dynamicsForceMerge: (segmentId: number) =>
    call<number | null>('screen_record_dynamics_force_merge', { segmentId }),
  dynamicsFrames: (segmentId: number) =>
    call<import('./types').SrFrameItem[]>('screen_record_dynamics_frames', { segmentId }),
  // 屏幕记忆 AI 助手
  aiConversations: () => call<import('./types').SrAiConversation[]>('screen_record_ai_conversations'),
  aiCreateConversation: (opts?: { title?: string | null; scopeKind?: string | null; scopeDayKey?: string | null }) =>
    call<import('./types').SrAiConversation>('screen_record_ai_create_conversation', {
      title: opts?.title ?? null,
      scopeKind: opts?.scopeKind ?? null,
      scopeDayKey: opts?.scopeDayKey ?? null,
    }),
  aiRenameConversation: (convId: string, title: string) =>
    call<boolean>('screen_record_ai_rename_conversation', { convId, title }),
  aiDeleteConversation: (convId: string) =>
    call<boolean>('screen_record_ai_delete_conversation', { convId }),
  aiMessages: (convId: string) =>
    call<import('./types').SrAiMessage[]>('screen_record_ai_messages', { convId }),
  aiSend: (
    params: {
      convId: string;
      content: string;
      scopeKind?: 'day' | 'week' | 'all';
      scopeDayKey?: string | null;
      attachedSegmentId?: number | null;
      attachedFrameId?: number | null;
    },
    onEvent: (e: import('./types').SrAiStreamEvent) => void,
  ) => {
    const channel = new Channel<import('./types').SrAiStreamEvent>();
    channel.onmessage = onEvent;
    return call<void>('screen_record_ai_send', {
      convId: params.convId,
      content: params.content,
      scopeKind: params.scopeKind ?? 'day',
      scopeDayKey: params.scopeDayKey ?? null,
      attachedSegmentId: params.attachedSegmentId ?? null,
      attachedFrameId: params.attachedFrameId ?? null,
      onEvent: channel,
    });
  },
  aiCancel: (convId: string) => call<void>('screen_record_ai_cancel', { convId }),
  // Phase A：近 7 天规则重算 / 计划日程 CRUD / 截帧复制与一键记为便签
  reclassifyRecent: (days = 7) => call<number>('screen_record_reclassify_recent', { days }),
  upsertCalendarEvent: (input: import('./types').UpsertCalendarEventInput) =>
    call<import('./types').SrCalendarEvent>('screen_record_calendar_upsert', { input }),
  deleteCalendarEvent: (id: string) => call<boolean>('screen_record_calendar_delete', { id }),
  copyFrameImage: (frameId: number) => call<void>('screen_record_copy_frame_image', { frameId }),
  frameToNote: (frameId: number) => call<import('./types').NoteItem>('screen_record_frame_to_note', { frameId }),
  // LUCI 风格 Life 本地 Markdown 手记
  lifeOverview: (days = 30) => call<import('./types').LifeOverview>('screen_record_life_overview', { days }),
  lifeRead: (relPath: string) => call<import('./types').LifeFileContent>('screen_record_life_read', { relPath }),
  lifeWrite: (relPath: string, content: string) =>
    call<import('./types').LifeFileContent>('screen_record_life_write', { relPath, content }),
  lifeGenerate: (dayKey?: string | null) =>
    call<import('./types').LifeFileContent>('screen_record_life_generate', { dayKey: dayKey ?? null }),
  lifeOpenFolder: () => call<string>('screen_record_life_open_folder'),
  // 时脉（Pulse Timeline）多轨遥测与 categories.json
  pulseRange: (startMs: number, endMs: number, maxPoints = 640) =>
    call<import('./types').PulseRangeSnapshot>('screen_record_pulse_range', {
      startMs,
      endMs,
      maxPoints,
    }),
  pulseConfigGet: () => call<import('./types').PulseCollectConfig>('screen_record_pulse_config_get'),
  pulseConfigSet: (config: Partial<import('./types').PulseCollectConfig>) =>
    call<import('./types').PulseCollectConfig>('screen_record_pulse_config_set', { config }),
  pulseRetentionPreview: (retentionDays: number) =>
    call<import('./types').PulseRetentionPreview>('screen_record_pulse_retention_preview', {
      retentionDays,
    }),
  pulseCategoriesGet: () =>
    call<import('./types').PulseCategoriesDocument>('screen_record_pulse_categories_get'),
  pulseCategoriesSave: (rawJson: string) =>
    call<import('./types').PulseCategoriesDocument>('screen_record_pulse_categories_save', { rawJson }),
  pulseCategoriesReset: () =>
    call<import('./types').PulseCategoriesDocument>('screen_record_pulse_categories_reset'),
  pulseCategoriesOpenFile: () => call<void>('screen_record_pulse_categories_open_file'),
  // AI 可用性检测 / 自定义 OCR 重识别 / 动态脏卡片重置 / 自然语言手动补录
  aiHealthSnapshot: () => call<import('./types').SrAiHealthReport>('screen_record_ai_health_snapshot'),
  probeAi: (scope?: 'all' | 'chat' | 'moments' | 'ocr') =>
    call<import('./types').SrAiHealthReport>('screen_record_probe_ai', { scope: scope ?? 'all' }),
  probeProvider: (providerId: string) =>
    call<import('./types').ProviderProbeResult>('screen_record_probe_provider', { providerId }),
  ocrQueueStats: () => call<import('./types').OcrQueueStats>('screen_record_ocr_queue_stats'),
  enqueueDayOcrUpgrade: (dayKey?: string | null) =>
    call<number>('screen_record_enqueue_day_ocr_upgrade', { dayKey: dayKey ?? null }),
  reocrFrame: (opts: { frameId: number; engineOverride?: string | null; modelOverride?: string | null }) =>
    call<import('./types').ReocrFrameResult>('screen_record_reocr_frame', {
      frameId: opts.frameId,
      engineOverride: opts.engineOverride ?? null,
      modelOverride: opts.modelOverride ?? null,
    }),
  localOcrStatus: (dayKey?: string | null) =>
    call<import('./types').LocalOcrBackfillStatus>('screen_record_local_ocr_status', {
      dayKey: dayKey ?? null,
    }),
  localOcrBackfillStart: (opts?: {
    scope?: 'day' | 'all' | 'search';
    dayKey?: string | null;
    includeFailed?: boolean;
    limit?: number | null;
  }) =>
    call<import('./types').LocalOcrBackfillStatus>('screen_record_local_ocr_backfill_start', {
      scope: opts?.scope ?? 'day',
      dayKey: opts?.dayKey ?? null,
      includeFailed: opts?.includeFailed ?? false,
      limit: opts?.limit ?? null,
    }),
  localOcrBackfillCancel: () =>
    call<import('./types').LocalOcrBackfillStatus>('screen_record_local_ocr_backfill_cancel'),
  dynamicsResetMalformed: (dayKey?: string | null) =>
    call<number>('screen_record_dynamics_reset_malformed', { dayKey: dayKey ?? null }),
  listDayGaps: (dayKey?: string | null, minGapMins = 5) =>
    call<import('./types').DayGapItem[]>('screen_record_list_day_gaps', {
      dayKey: dayKey ?? null,
      minGapMins,
    }),
  parseManualBackfill: (opts: {
    dayKey?: string | null;
    prompt: string;
    hintStartMs?: number | null;
    hintEndMs?: number | null;
  }) =>
    call<import('./types').ParseBackfillResult>('screen_record_parse_manual_backfill', {
      dayKey: opts.dayKey ?? null,
      prompt: opts.prompt,
      hintStartMs: opts.hintStartMs ?? null,
      hintEndMs: opts.hintEndMs ?? null,
    }),
  applyManualBackfill: (
    entries: import('./types').ManualBackfillDraft[],
    conflictPolicy: 'fill_gaps_only' | 'keep_both' = 'fill_gaps_only',
  ) =>
    call<import('./types').ApplyBackfillResult>('screen_record_apply_manual_backfill', {
      entries,
      conflictPolicy,
    }),
  updateManualSession: (input: import('./types').UpdateManualSessionInput) =>
    call<boolean>('screen_record_update_manual_session', { input }),
  deleteManualSessions: (sessionIds: number[]) =>
    call<number>('screen_record_delete_manual_sessions', { sessionIds }),
};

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
  /** 换数据位置（dir 为 null = 搬回默认位置）：返回新位置，随后应用会重启、在启动时搬数据 */
  changeDataDir: (dir: string | null) => call<string>('data_dir_change', { dir }),
  /** olderThanDays 不传 = 不论新旧全清（置顶、收藏、有备注、已分组的不删） */
  storageClean: (targets: StorageTarget[], olderThanDays?: number) => call<CleanResult>('storage_clean', { targets, olderThanDays }),
  openFolder: (which: 'data' | 'logs' | 'save') => call<void>('open_data_folder', { which }),
  openUrl: (url: string) => call<void>('open_url', { url }),
  pickDirectory: () => call<string | null>('pick_directory'),
  showMain: (page?: string) => call<void>('show_main', { page: page ?? null }),
  mcpStatus: () => call<McpStatus>('mcp_status'),
  mcpRegenerateToken: () => call<McpStatus>('mcp_regenerate_token'),
  mcpSelfTest: () => call<McpSelfTestResult>('mcp_self_test'),
  memorySnapshot: () => call<import('./types').MemorySnapshot>('system_memory_snapshot'),
  reclaimMemory: (target: 'ocr' | 'windows' | 'all') =>
    call<import('./types').ReclaimResult>('system_reclaim_memory', { target }),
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
  list: () => call<import('./types').PluginInfo[]>('plugins_list'),
  checkRemote: (id?: string) =>
    call<import('./types').PluginInfo[]>('plugins_check_remote', { id: id ?? null }),
  downloadInstall: (id: string) =>
    call<import('./types').PluginInfo>('plugins_download_install', { id }),
  pickExe: () => call<string | null>('plugins_pick_exe'),
  importLocal: (id: string, sourcePath: string) =>
    call<import('./types').PluginInfo>('plugins_import_local', { id, sourcePath }),
  linkLocal: (id: string, exePath: string) =>
    call<import('./types').PluginInfo>('plugins_link_local', { id, exePath }),
  launch: (id: string) => call<import('./types').PluginInfo>('plugins_launch', { id }),
  stop: (id: string) => call<import('./types').PluginInfo>('plugins_stop', { id }),
  openFolder: (id: string) => call<void>('plugins_open_folder', { id }),
  uninstall: (id: string, keepData = true) =>
    call<import('./types').PluginInfo>('plugins_uninstall', { id, keepData }),
};
