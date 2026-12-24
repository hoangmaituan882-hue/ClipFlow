// 截图、长截图、录屏、贴图、右键菜单与标注编辑器 IPC。

import { Channel } from '@tauri-apps/api/core';

import type { CaptureIntent, CaptureTables, EditorAction, EditorDoc, FinishAction, FormulaRegions, MediaAccess, MediaKind, PhysicalRect, PinInfo, PinText, PopItem, RecordEditInfo, RegionRect, RegionStyle, RegionTranslation, ScannedCode, SessionInfo } from '../types';
import { call, callRaw } from './transport';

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

