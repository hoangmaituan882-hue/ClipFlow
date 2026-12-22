// 与 Rust 侧序列化结构一一对应（serde rename_all = camelCase）。

export type NotePresetColor = 'yellow' | 'coral' | 'green' | 'blue' | 'purple';
/** 预设色名或自定义 `#RRGGBB` 十六进制颜色 */
export type NoteColor = NotePresetColor | (string & {});
export type NoteStatus = 'active' | 'archived';
export type NoteFontStyle =
  | 'yozai'
  | 'wenkai'
  | 'clawd-mono'
  | 'pinru'
  | 'allseto'
  | 'zhushi'
  | 'sans'
  | 'custom';
export type NoteDockEdge = 'right' | 'left' | 'bottom';
export type NoteDockStyle = 'dots' | 'stack';
export type NoteManagerLayout = 'shelf' | 'classic';
export type NoteFolderColor = 'coral' | 'blue' | 'rose' | 'yellow' | 'green' | 'purple' | 'slate' | (string & {});
export type NotesExportFormat = 'markdown' | 'text' | 'single' | 'stickies';

export interface NoteFolder {
  id: string;
  name: string;
  color: NoteFolderColor;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface NewFolderInput {
  name: string;
  color?: NoteFolderColor;
}

export interface UpdateFolderInput {
  id: string;
  name?: string;
  color?: NoteFolderColor;
}

export interface NotesSettings {
  enabled: boolean;
  dockEdge: NoteDockEdge;
  dockStyle: NoteDockStyle;
  fontStyle: NoteFontStyle;
  customFont: string;
  fontSize: number;
  fontWeight: number;
  defaultColor: NoteColor;
  defaultAppearance?: NoteAppearance | null;
  defaultNoteFont?: string;
  customPalette: string[];
  markdownPreview: boolean;
  cloudSync: boolean;
  notesFolder: string;
  hideInFullscreen: boolean;
  excludeFromCapture: boolean;
  dockYRatio: number;
  reminderSound: boolean;
  voiceAutoTranscribe: boolean;
  voiceAsrBaseUrl: string;
  voiceAsrModel: string;
  managerLayout?: NoteManagerLayout;
}

export interface VoiceTranscribeResult {
  text: string;
  model: string;
  provider: string;
}

export interface NoteDesktopStack {
  id: string;
  title: string;
  sourceFolderId: string | null;
  noteIds: string[];
  activeIndex: number;
  alwaysOnTop: boolean;
  contentMode: 'full' | 'todos' | 'next';
  updatedAt: number;
}

export interface CreateNoteStackInput {
  title?: string;
  sourceFolderId?: string | null;
  noteIds?: string[];
  activeIndex?: number;
  alwaysOnTop?: boolean;
  contentMode?: 'full' | 'todos' | 'next';
}

export interface UpdateNoteStackInput {
  id: string;
  title?: string;
  sourceFolderId?: string | null;
  noteIds?: string[];
  activeIndex?: number;
  alwaysOnTop?: boolean;
  contentMode?: 'full' | 'todos' | 'next';
  rememberWindow?: boolean;
}

export type NoteCollectorMode = 'paragraph' | 'quote' | 'todo';

export interface NoteCollectorState {
  active: boolean;
  noteId: string;
  noteTitle: string;
  mode: NoteCollectorMode;
  count: number;
  canUndo: boolean;
}

export interface SetNoteTodoInput {
  noteId: string;
  originalLineIndex: number;
  inlineIndex?: number;
  expectedRevision: number;
  expectedLineText: string;
  checked: boolean;
}

export type NoteStickerFrame = 'none' | 'polaroid' | 'circle';

export interface CustomStickerAsset {
  assetId: string;
  relPath: string;
  width: number;
  height: number;
}

export interface NoteCutoutStatus {
  modelReady: boolean;
  runtimeReady: boolean;
  downloading: boolean;
  modelSizeBytes: number;
}

export interface NoteSourceFrame {
  frameId: number;
  tsMs: number;
  appName: string;
  relPath?: string;
}

export interface NoteStickerConfig {
  source: 'builtin' | 'asset';
  assetId: string;
  anchor: 'tl' | 'tr' | 'bl' | 'br';
  offsetX: number;
  offsetY: number;
  scale: number;
  rotation: number;
  opacity: number;
  outline: boolean;
  textHalo: boolean;
  frame?: NoteStickerFrame;
}

export interface NoteAppearance {
  version: 1;
  paper?: { pattern: 'plain' | 'grid' | 'ruled' | 'dots' | 'fiber'; intensity: number };
  typography?: { fontSize?: number; fontWeight?: number; lineHeight?: number; inkColor?: string; inkMode?: 'auto' | 'custom' };
  sticker?: NoteStickerConfig | null;
  contextApps?: string[];
  sourceFrame?: NoteSourceFrame | null;
}

export interface NoteItem {
  revision: number;
  appearance?: NoteAppearance;
  id: string;
  title: string;
  body: string;
  color: NoteColor;
  font: string;
  status: NoteStatus;
  sortOrder: number;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  folderId?: string | null;
}

export interface NoteQuery {
  status?: 'all' | 'active' | 'archived';
  keyword?: string;
  folderId?: string;
}

export interface NoteStats {
  total: number;
  active: number;
  archived: number;
}

export interface NewNoteInput {
  appearance?: NoteAppearance;
  title?: string;
  body?: string;
  color?: NoteColor;
  font?: string;
  folderId?: string | null;
  insertTop?: boolean;
}

export interface UpdateNoteInput {
  expectedRevision?: number;
  appearance?: NoteAppearance;
  id: string;
  title?: string;
  body?: string;
  color?: NoteColor;
  font?: string;
  pinned?: boolean;
}

export interface NoteImportResult {
  imported: number;
  updated: number;
  skipped: number;
  ids: string[];
}

export type NoteTriggerKind = 'clock' | 'countdown' | 'pomodoro' | 'app';
export type NoteTriggerStatus = 'armed' | 'fired' | 'snoozed' | 'done' | 'dismissed';

export interface NoteTrigger {
  id: string;
  noteId: string;
  tokenKey: string;
  rawToken: string;
  linePreview: string;
  kind: NoteTriggerKind;
  fireAtMs: number | null;
  durationMs: number | null;
  remainingMs: number | null;
  paused: boolean;
  appKey: string | null;
  appLabel: string | null;
  appArmedAfterLeave: boolean;
  status: NoteTriggerStatus;
  firedAtMs: number | null;
  updatedAt: number;
}

export interface NoteTriggerSpec {
  tokenKey: string;
  rawToken: string;
  linePreview: string;
  kind: NoteTriggerKind;
  fireAtMs: number | null;
  durationMs: number | null;
  appKey: string | null;
  appLabel: string | null;
}

export interface NoteTriggerFiredPayload {
  trigger: NoteTrigger;
  target: 'widget' | 'deck';
  targetLabel: string | null;
  playSound: boolean;
}

export interface KnownAppEntry {
  appKey: string;
  displayName: string;
  aliases: string;
  lastSeenAt: number;
}

export interface LogicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DeckHoverPayload {
  inside: boolean;
  x: number;
  y: number;
}

export interface LaunchOrigin {
  x: number;
  y: number;
  width: number;
  height: number;
  inDeck?: boolean;
}

export interface DeckDockHoverPayload {
  active: boolean;
  noteId: string;
  color: NoteColor;
  y: number;
  edge: NoteDockEdge;
}

export interface DeckPulsePayload {
  color: NoteColor;
}

export type EditorMotionPhase =
  | 'morph-prep'
  | 'morph-in'
  | 'pop-prep'
  | 'pop-in'
  | 'tear-off'
  | 'dragging'
  | 'dock-hover'
  | 'dock-leave'
  | 'settle'
  | 'morph-out'
  | 'focus-pulse';

export interface EditorMotionPayload {
  targetLabel?: string;
  phase: EditorMotionPhase;
  scaleX: number;
  scaleY: number;
  durationMs: number;
  tiltDeg: number;
  originRight: boolean;
  edge: NoteDockEdge;
}
