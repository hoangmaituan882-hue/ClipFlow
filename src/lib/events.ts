// Rust → 前端事件（名称与 src-tauri/src/events.rs 一致）。

import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect, useRef } from 'react';

import type {
  AiContext,
  ClipChanged,
  DataMigrationProgress,
  DeckDockHoverPayload,
  DeckHoverPayload,
  DeckPulsePayload,
  EditorDoc,
  EditorMotionPayload,
  FocusFinishResult,
  FocusTimerSnapshot,
  GifProgress,
  GifStateEvent,
  InputStatsTick,
  IslandAudioLevelPayload,
  IslandDevicePayload,
  IslandHoverPayload,
  IslandNoticePayload,
  IslandPowerPayload,
  IslandSystemSnapshot,
  IslandVolumePayload,
  LibraryOcrStatus,
  LongshotLive,
  LongshotProgress,
  LongshotStateEvent,
  MediaSnapshot,
  NoteTriggerFiredPayload,
  OcrJob,
  PaddleDownload,
  PopItem,
  Settings,
  ToastPayload,
  UpdateStatus,
  VisualCapabilities,
  WeatherAlertPayload,
  WeatherSnapshot,
} from './types';

export interface YabPeekCommand {
  title: string;
  extensionName: string;
  output: string;
}

export interface YabPeekPayload {
  id: number | null;
  command?: YabPeekCommand | null;
  showsHints: boolean;
  anchorY: number;
  laneHeight: number;
  side: 'right' | 'left' | 'above' | 'below' | 'over';
  pad: number;
}

export interface EventMap {
  'settings-changed': Settings;
  'visuals-changed': VisualCapabilities;
  'capture-session-start': { sessionId: number };
  'capture-session-end': null;
  'capture-hotkey': 'normal' | 'ocr' | 'longshot' | 'translate';
  /** 遮罩之间互相通知：哪块屏上已经有选区了（null = 没有） */
  'capture-active-monitor': { sessionId: number; monitorId: number | null };
  'longshot-state': LongshotStateEvent;
  'longshot-progress': LongshotProgress;
  /** 逐帧：视口伸出长图多少（还没并入的部分） */
  'longshot-live': LongshotLive;
  'gif-state': GifStateEvent;
  'gif-progress': GifProgress;
  /** 录制时按下了一个键（按键显示用）：⌘C、⏎…… */
  'record-key': string;
  /** 本程序要截图了：开着毛玻璃的面板换成实心底（true）/ 换回来（false），见 `useGlassSnapshot` */
  'glass-snapshot': boolean;
  /** 录制准备开始 / 结束：所有遮罩都不压暗、鼠标穿透（monitorId 是录制框所在的屏） */
  'record-prep': { active: boolean; monitorId: number };
  /** 录制准备时的鼠标（遮罩穿透了收不到）：位置（本屏局部物理坐标，不在这块屏上是 null）、按着的键、这一拍滚了多少 */
  'record-prep-pointer': { at: [number, number] | null; buttons: number; scroll: number };
  /** 自己画的右键菜单：要显示的菜单项（菜单窗口收）/ 选了哪一项（要菜单的窗口收） */
  'popmenu-items': { seq: number; owner: string; items: PopItem[] };
  'popmenu-select': string;
  /** 输入翻译那条输入框弹出来了（拿焦点、选中上次的字） */
  'spotlight-show': null;
  /** 自己画的菜单没选就关了（点别处、Esc） */
  'popmenu-closed': null;
  /** 贴图的鼠标穿透被（托盘菜单）取消了 */
  'pin-click-through': boolean;
  'clipboard-changed': ClipChanged;
  'clipboard-panel-show': {
    style: 'bottom' | 'yabbistir' | 'vertical';
    reserve: number;
    opensAbove?: boolean;
    panelHeight?: number;
    maxColumns?: number;
    pad?: number;
    targetKind?: 'explorer' | 'terminal' | 'browser' | 'editor' | 'other';
  };
  /** 大预览窗口要显示哪一条 */
  'clip-preview': number;
  /** 按住 Shift 的悬浮预览看哪一条（null = 收起） */
  'clip-peek': number | null;
  /** yabbistir 光标模式的侧边预览 */
  'clip-peek-yab': YabPeekPayload | null;
  /** 鼠标移入 / 离开 400px 侧边预览窗（保持悬停预览不关，支持滚轮与划词复制） */
  'clip-peek-hover': boolean;
  /** 拖卡片时的影子：拖着的那几条（空 = 收起），grab 是鼠标按在卡片上的位置 */
  'clip-ghost': { items: import('./types').ClipItem[]; grab: [number, number] };
  /** 拖卡片时鼠标下面是不是输入框 */
  'clip-ghost-target': boolean;
  /** 拖卡片时松开了鼠标（Rust 盯着鼠标键发的：面板让开后鼠标穿透，macOS 上页面收不到松开） */
  'clip-ghost-released': boolean;
  /** 拖卡片时鼠标出了开始拖的那个窗口 */
  'clip-ghost-left': null;
  /** 系统原生拖拽卡片开始了（macOS）：拖动图像截好了 */
  'clip-native-drag-begin': null;
  /** 系统原生拖拽卡片结束（macOS）：有没有程序收下、松手时在不在面板里 */
  'clip-native-drag-end': { accepted: boolean; inside: boolean; x: number; y: number };
  /** 多端同步的状态变了，重新拉一次 */
  'sync-changed': null;
  'update-status': UpdateStatus;
  'library-changed': null;
  'library-ocr-progress': LibraryOcrStatus;
  'ocr-job': OcrJob;
  'ocr-engine-download': PaddleDownload;
  /** 本地公式识别模型的下载进度 */
  'ocr-latex-download': PaddleDownload;
  'ocr-history-changed': null;
  toast: ToastPayload;
  navigate: string;
  'translate-request': { text: string; reserve?: number; preview?: boolean; input?: boolean };
  /** 在翻译面板外面按了鼠标；按在面板窗口上时是按下的点（相对窗口，CSS 像素），页面自己看是不是按在面板上 */
  'translate-outside': [number, number] | null;
  'translate-preview-closed': null;
  'selection-button-show': { generation: number; dark: boolean | null; backdrop: string | null; size?: number };
  'ai-context': AiContext;
  'editor-open': EditorDoc;
  /** 剪辑窗口：又录完一段要剪（这段的 id） */
  'record-edit': number;
  /** 边缘便签有增删改/归档/重排 */
  'notes-changed': unknown;
  'notes-patched': { noteId: string; revision: number; changedFields: string[]; sourceWindow: string };
  'notes-stack-changed': string;
  'notes-collector-changed': import('./types').NoteCollectorState | null;
  'notes-cutout-download': { stage: string; downloaded: number; total: number };
  'screen-time-locate-frame': { frameId: number; tsMs: number };
  /** 光标进出边缘牌组有效命中区 */
  'notes-deck-hover': DeckHoverPayload;
  /** 通知「所有笔记」窗口选中某条便签 */
  'notes-select': string;
  /** 桌面贴纸拖拽贴近右边缘时的磁吸接收槽状态 */
  'notes-deck-dock-hover': DeckDockHoverPayload;
  /** 便签收入右边缘牌组后的轻柔脉动反馈 */
  'notes-deck-pulse': DeckPulsePayload;
  /** 贴纸编辑窗的物理运动阶段 */
  'notes-editor-motion': EditorMotionPayload;
  /** 便签时间/上下文触发器状态变更 */
  'notes-triggers-changed': string;
  /** 单条便签触发器到期或命中目标应用 */
  'notes-trigger-fired': NoteTriggerFiredPayload;
  /** 键盘记录与鼠标里程实时心跳（每 2 秒节流广播） */
  'input-stats-tick': InputStatsTick;
  /** 光标进出灵动岛当前画出来的区域（Rust 侧轮询判定） */
  'island-hover': IslandHoverPayload;
  /** 从原生静息药丸唤醒灵动岛 WebView2 后指示目标动作 */
  'island-wake': { intent: 'hover' | 'expand' | 'ask' | 'drag' | 'banner'; tickerKey?: string | null };
  'island-apps-changed': null;
  /** 正在播放的媒体状态变更（Windows SMTC） */
  'island-media': MediaSnapshot;
  /** 系统主输出的实时音频峰值（0..1，仅前端看声波时推送） */
  'island-audio-level': IslandAudioLevelPayload;
  /** 系统主音量 / 静音状态变更 */
  'island-volume': IslandVolumePayload;
  /** 蓝牙外设连接 / 断开（含电量） */
  'island-device': IslandDevicePayload;
  /** 电源接入 / 拔出 / 低电量（笔记本） */
  'island-power': IslandPowerPayload;
  /** 系统状态监控快照（仅展开「系统状态」小组件时按 1Hz 推送） */
  'island-system': IslandSystemSnapshot;
  /** 从 ClipFlow 路由到灵动岛的状态通知 */
  'island-notice': IslandNoticePayload;
  /** 全局热键切换灵动岛悬浮 AI 问答 / 速算 / 翻译胶囊 */
  'island-ask-toggle': null;
  /** 灵动岛天气数据刷新完成 */
  'island-weather': WeatherSnapshot;
  /** 灵动岛天气主动提醒（2 小时短临降水 / 分级气象预警） */
  'island-weather-alert': WeatherAlertPayload;
  /** Wi-Fi 扫描完成或连接状态变更（命令中心自动刷新） */
  'island-wifi-changed': null;
  /** 按应用分轨混音实时电平峰值（仅在打开混音子页时按需推送） */
  'island-mixer-peaks': import('./types').MixerPeaksPayload;
  /** 屏幕时间实时心跳（应用/分期跃迁或节流刷新） */
  'screen-record-tick': import('./types').ScreenRecordLiveTick;
  /** 屏幕时间数据变更（支持按 scope 局部失效：frames/sessions/apps/rules/projects/events/life/storage/pulse/settings，null 表示全量刷新，P2-01） */
  'screen-record-changed': string | null;
  /** 屏幕时间 → 灵动岛 8 场景实时联动事件 */
  'screen-record-island': import('./types').IslandScreenTimePayload;
  /** 屏幕时间健康提醒 → 灵动岛弹窗横幅（久坐 / 护眼 / 深夜 / 应用额度 / 周报） */
  'island-health-reminder': import('./types').IslandHealthReminderPayload;
  /** 灵动岛免打扰状态变更（全屏 / 演示 / 安静时段） */
  'island-dnd-changed': import('./types').IslandDndStatus;
  /** 伴侣功能插件的安装、关联或运行状态变更 */
  'plugins-changed': null;
  /** 伴侣功能插件从 GitHub 下载、校验与解压安装的实时进度 */
  'plugins-download-progress': import('./types').PluginDownloadProgress;
  /** 灵动岛开发者实验室 → 真机灵动岛快捷调试指令 */
  'island-dev-action':
    | { kind: 'step-slot'; step: 1 | -1 }
    | { kind: 'toggle-demo-timers' }
    | { kind: 'trigger-banner'; variant: 'notice' | 'reminder' | 'health' }
    | { kind: 'trigger-ask' }
    | { kind: 'force-mode'; mode: 'collapsed' | 'peek' | 'expanded' };
  /** 屏幕时间动态 AI 归纳实时流式进度 */
  'screen-record-dynamics-progress': import('./types').DynamicsBatchStatus;
  /** 屏幕时间延迟按需本地 OCR 补识进度 */
  'screen-record-local-ocr-progress': import('./types').LocalOcrBackfillStatus;
  /** 屏幕时间历史原图一键转省空间（有损 WebP）进度 */
  'screen-record-recompress-progress': import('./types').LegacyRecompressStatus;
  /** 数据目录迁移实时进度 */
  'data-migration-progress': DataMigrationProgress;
  /** 任务绑定专注计时器实时状态广播 */
  'focus-timer-state': FocusTimerSnapshot;
  /** 专注会话落盘保存完成通知 */
  'focus-session-saved': FocusFinishResult;
  /** 专注分类或规则变更通知 */
  'focus-categories-changed': string | number;
}

export type EventName = keyof EventMap;

export function on<K extends EventName>(name: K, handler: (payload: EventMap[K]) => void): Promise<UnlistenFn> {
  return listen<EventMap[K]>(name, (e) => handler(e.payload));
}

export function broadcast<K extends EventName>(name: K, payload: EventMap[K]): Promise<void> {
  return emit(name, payload);
}

/** 订阅一个事件，组件卸载时自动退订。handler 可以随渲染变化，不会重复订阅。 */
export function useEvent<K extends EventName>(name: K, handler: (payload: EventMap[K]) => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    on(name, (p) => ref.current(p))
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [name]);
}

/** 仅订阅定向发给当前窗口的事件（Tauri v2 的全局 listen 会收到其他窗口的 emit_to，多实例浮窗必须通过本 hook 按窗口 label 隔离）。 */
export function useWindowEvent<K extends EventName>(
  name: K,
  handler: (payload: EventMap[K]) => void,
): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    getCurrentWindow()
      .listen<EventMap[K]>(name, (e) => ref.current(e.payload))
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [name]);
}
