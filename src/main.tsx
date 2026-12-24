// 所有窗口共用这个入口，按窗口标签决定渲染哪个视图（各视图懒加载）。

import '@/styles/base.css';
import '@/ui/ui.css';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Component, lazy, StrictMode, Suspense, useEffect, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';

import { setLanguage } from '@/i18n';
import { reportError } from '@/lib/ipc/transport';
import { initMotionSync } from '@/lib/motion';
import { isMac, loadDataDir, modKey, windowLabel } from '@/lib/platform';
import { initSettingsSync, useSettingsStore } from '@/lib/settings';
import { initTheme } from '@/lib/theme';
import { GlobalTooltip } from '@/ui/GlobalTooltip';
import { DialogHost, Toaster } from '@/ui/host';

const LazyMotionTuningPanel = lazy(() =>
  import('@/ui/MotionTuningPanel').then((m) => ({ default: m.MotionTuningPanel })),
);

type ViewModule = { default: ComponentType };

const views: [match: (label: string) => boolean, name: string, load: () => Promise<ViewModule>][] = [
  [(l) => l.startsWith('capture-'), 'capture', () => import('@/views/capture/CaptureView')],
  [(l) => l.startsWith('pin-color-'), 'color-pin', () => import('@/views/color-pin/ColorPinView')],
  [(l) => l.startsWith('pin-'), 'pin', () => import('@/views/pin/PinView')],
  [(l) => l === 'clipboard', 'clipboard', () => import('@/views/clipboard-panel/PanelView')],
  [(l) => l === 'preview', 'preview', () => import('@/views/clipboard-panel/PreviewView')],
  [(l) => l === 'clip-peek', 'clip-peek', () => import('@/views/clipboard-panel/PeekView')],
  [(l) => l === 'clip-ghost', 'clip-ghost', () => import('@/views/clipboard-panel/GhostView')],
  [(l) => l === 'toast', 'toast', () => import('@/views/toast/ToastView')],
  [(l) => l === 'popmenu', 'popmenu', () => import('@/views/popmenu/PopMenuView')],
  [(l) => l === 'spotlight', 'spotlight', () => import('@/views/translate/SpotlightView')],
  [(l) => l === 'ocr', 'ocr', () => import('@/views/ocr/OcrView')],
  [(l) => l === 'editor', 'editor', () => import('@/views/editor/EditorView')],
  [(l) => l === 'recedit', 'recedit', () => import('@/views/record-edit/RecordEditView')],
  [(l) => l === 'translate', 'translate', () => import('@/views/translate/TranslatePopup')],
  [(l) => l === 'selbtn', 'selbtn', () => import('@/views/translate/SelectionButton')],
  [(l) => l === 'ai', 'ai', () => import('@/views/ai/AiView')],
  [(l) => l === 'notes-deck', 'notes-deck', () => import('@/views/notes-deck/NotesDeckView')],
  [(l) => l.startsWith('notes-editor-'), 'notes-editor', () => import('@/views/notes-editor/NoteEditorView')],
  [(l) => l === 'notes-manager', 'notes-manager', () => import('@/views/notes-manager/NotesManagerWindow')],
  [(l) => l === 'screen-time', 'screen-time', () => import('@/views/screen-time/ScreenTimeWindow')],
  [(l) => l === 'screen-time-simple', 'screen-time-simple', () => import('@/views/screen-time/simple/SimpleScreenTimeWindow')],
  [(l) => l === 'screen-time-resume', 'screen-time-resume', () => import('@/views/screen-time/simple/SimpleResumeWindow')],
  [(l) => l === 'island', 'island', () => import('@/views/island/IslandView')],
  [() => true, 'main', () => import('@/views/main/MainView')],
];

// 窗口大多是常驻的（截图遮罩、剪贴板面板、钉图、灵动岛……），渲染出错后不会再被重建，只能自己重新加载。
// 一分钟内最多自动重载 3 次，再出错就停在错误信息上，免得来回刷新。
const RELOAD_KEY = 'dato:error-reloads';
const RELOAD_LIMIT = 3;
const RELOAD_WINDOW_MS = 60_000;

function claimReload(): boolean {
  try {
    const now = Date.now();
    const saved: unknown = JSON.parse(sessionStorage.getItem(RELOAD_KEY) ?? '[]');
    const recent = (Array.isArray(saved) ? saved : []).filter(
      (t): t is number => typeof t === 'number' && now - t < RELOAD_WINDOW_MS,
    );
    if (recent.length >= RELOAD_LIMIT) return false;
    recent.push(now);
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify(recent));
    return true;
  } catch {
    return false;
  }
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  private reloadTimer: number | undefined;
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    reportError('render', `${error.message}\n${info.componentStack ?? ''}`);
    if (this.reloadTimer === undefined && claimReload()) {
      // 稍等一下再重载，让上面的错误报告先发出去
      this.reloadTimer = window.setTimeout(() => window.location.reload(), 800);
    }
  }
  componentWillUnmount() {
    window.clearTimeout(this.reloadTimer);
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, font: 'var(--cn-text-body)', color: 'var(--cn-label)' }}>
          {this.state.error.message}
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * 页面渲染完了告诉后端：窗口是用到才建的（lifecycle.rs），后端等到这一下才显示窗口、发事件，
 * 不然页面还没开始听，事件就丢了。放在视图后面：它的 effect 在视图的 effect（订阅事件）之后跑；
 * 订阅本身要走一趟 IPC，再稍等一下。
 */
// 后端每隔几秒问一下"在吗"，页面卡死（死循环）时回不了，后端就结束网页进程重新加载（web_watch.rs）
(window as unknown as { __datoPing: (seq: number) => void }).__datoPing = () => void invoke('web_pong').catch(() => undefined);

function ReadySignal() {
  useEffect(() => {
    const timer = window.setTimeout(() => void invoke('window_ready').catch(() => undefined), 30);
    return () => window.clearTimeout(timer);
  }, []);
  return null;
}

/** 桌面应用里屏蔽浏览器默认行为：刷新、打印、查找、右键菜单。 */
function lockBrowserDefaults() {
  window.addEventListener(
    'keydown',
    (e) => {
      const k = e.key.toLowerCase();
      if (k === 'f5' || (modKey(e) && ['r', 'p', 'f', 'g', 'j', 'u', 'o', 's'].includes(k) && !e.altKey)) {
        // 视图自己处理这些组合键（Ctrl+S 保存、Ctrl+P 贴图…），这里只拦浏览器默认动作
        e.preventDefault();
      }
    },
    true,
  );
  window.addEventListener('contextmenu', (e) => {
    const t = e.target as HTMLElement | null;
    const editable = t?.closest('input, textarea, [contenteditable="true"]');
    if (!editable) e.preventDefault();
  });
  window.addEventListener('unhandledrejection', (e) => reportError('promise', e.reason));
  window.addEventListener('error', (e) => reportError('window', e.error ?? e.message));
}

async function boot() {
  const label = windowLabel();
  const [, name, load] = views.find(([match]) => match(label)) ?? views[views.length - 1]!;
  document.documentElement.dataset.view = name;
  // 样式里少数几处要分平台（标题栏给系统的红黄绿灯让位）
  document.documentElement.dataset.platform = isMac ? 'mac' : 'win';
  lockBrowserDefaults();

  // 在 initSettingsSync() / load() 之前订阅语言变更并跟踪最新切语 Promise，
  // 防止冷启动期间收到的跨窗口 settings-changed 被覆盖或永久遗漏
  let lastLang: string | undefined;
  let pendingLangTask: Promise<void> = Promise.resolve();
  const syncLanguage = (lang: string): Promise<void> => {
    if (lang === lastLang) return pendingLangTask;
    lastLang = lang;
    pendingLangTask = setLanguage(lang);
    return pendingLangTask;
  };
  useSettingsStore.subscribe((s) => {
    const nextLang = s.settings?.general.language;
    if (nextLang && nextLang !== lastLang) {
      void syncLanguage(nextLang);
    }
  });
  window.addEventListener('languagechange', () => {
    if ((useSettingsStore.getState().settings?.general.language ?? 'system') === 'system') {
      pendingLangTask = setLanguage('system');
    }
  });

  initSettingsSync();
  initMotionSync();

  const isMicroWindow = name === 'toast' || name === 'selbtn';
  const [mod] = await Promise.all([
    load(),
    useSettingsStore
      .getState()
      .load()
      .catch(() => null)
      .then((loaded) => {
        const latestLang = useSettingsStore.getState().settings?.general.language ?? loaded?.general.language ?? 'system';
        return syncLanguage(latestLang);
      }),
    initTheme(),
    isMicroWindow ? Promise.resolve('') : loadDataDir().catch(() => ''),
  ]);
  // 循环等待直至启动期间触发的全部切语任务均已完成，且当前 store 语种与已应用语种一致
  for (;;) {
    const finalLang = useSettingsStore.getState().settings?.general.language;
    if (finalLang && finalLang !== lastLang) {
      void syncLanguage(finalLang);
    }
    const awaitedTask = pendingLangTask;
    await awaitedTask;
    const latestLang = useSettingsStore.getState().settings?.general.language;
    if (pendingLangTask === awaitedTask && (!latestLang || latestLang === lastLang)) {
      break;
    }
  }

  const View = mod.default;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        // 缩短非活跃查询缓存保留时长（默认 5m → 90s），防止屏幕时间跨日翻页后在 V8 堆里长期堆积历史大对象
        gcTime: 90_000,
        refetchOnWindowFocus: false,
        retry: 1,
      },
    },
  });
  // 窗口转入后台隐藏且超过 15 秒未返回时，主动清理已经无观察者的非活跃查询缓存，释放前端 V8 堆内存
  let hiddenGcTimer: number | null = null;
  document.addEventListener('visibilitychange', () => {
    if (hiddenGcTimer !== null) {
      window.clearTimeout(hiddenGcTimer);
      hiddenGcTimer = null;
    }
    if (document.visibilityState === 'hidden') {
      hiddenGcTimer = window.setTimeout(() => {
        hiddenGcTimer = null;
        if (document.visibilityState === 'hidden') {
          queryClient.removeQueries({ type: 'inactive' });
        }
      }, 15_000);
    }
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('missing #root');

  const recedable = [
    'main',
    'notes-editor',
    'notes-manager',
    'screen-time',
    'screen-time-simple',
    'ocr',
    'ai',
    'editor',
    'recedit',
    'translate',
  ].includes(name);
  const skipOverlayChrome =
    isMicroWindow ||
    name === 'clip-ghost' ||
    name === 'popmenu' ||
    name === 'color-pin' ||
    name === 'clip-peek';
  const tree = (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        {recedable ? (
          <div className="cn-recede-root" style={{ height: '100%' }}>
            <View />
          </div>
        ) : (
          <View />
        )}
        <ReadySignal />
        {!skipOverlayChrome && (
          <>
            <DialogHost />
            <Toaster />
            <GlobalTooltip />
          </>
        )}
        {name === 'main' && (
          <Suspense fallback={null}>
            <LazyMotionTuningPanel />
          </Suspense>
        )}
      </QueryClientProvider>
    </ErrorBoundary>
  );
  // 截图遮罩不套 StrictMode：它会把 effect 跑两遍，热键到上屏的预算里容不下
  createRoot(container).render(name === 'capture' ? tree : <StrictMode>{tree}</StrictMode>);
}

boot().catch((err) => reportError('boot', err));
