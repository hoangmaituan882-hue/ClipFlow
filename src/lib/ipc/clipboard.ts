// 剪贴板、邮箱验证码、多端同步、自动更新与截图库 IPC。

import type { ClipDetail, ClipGroup, ClipItem, ClipPage, ClipQuery, ClipSourceApp, ClipStats, DavDevice, LibraryOcrStatus, MailCodeSettings, MailCodesStatus, ShotPage, ShotQuery, SmartSuggestion, SyncStatus, UpdateStatus } from '../types';
import { call } from './transport';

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
    command?: import('../events').YabPeekCommand | null,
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
    call<import('../events').YabPeekPayload | null>('clipboard_peek_yab_current'),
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
  ocrStatus: () => call<LibraryOcrStatus>('library_ocr_status'),
  ocrBackfillStart: (opts?: { shotIds?: number[] | null; groupKey?: string | null }) =>
    call<LibraryOcrStatus>('library_ocr_backfill_start', {
      shotIds: opts?.shotIds ?? null,
      groupKey: opts?.groupKey ?? null,
    }),
  ocrBackfillCancel: () => call<LibraryOcrStatus>('library_ocr_backfill_cancel'),
};

