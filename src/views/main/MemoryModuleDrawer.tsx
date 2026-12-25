// 展开后的模块下沉抽屉（macOS 设置风格：零嵌套粗边框，左侧 54px 对齐标题起点）

import { ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { MemoryModuleId, ModuleMemoryBreakdown, ModuleToolItem, ModuleWindowItem } from '@/lib/types';
import { Switch } from '@/ui/controls';

import { formatCalmMemory } from './MemorySegmentBar';

const KNOWN_TOOL_IDS = new Set([
  'screen_record_tracker',
  'sqlite_cache',
  'rapid',
  'paddle',
  'latex',
  'ocr_jobs',
  'capture_buffers',
  'notes_deck_pill',
  'notes_folder_sync',
  'island_native_pill',
  'island_cache',
  'island_osd_suppress',
  'clipboard_monitor',
  'clipboard_otp',
  'native_ghost',
  'selection_hook',
  'native_selbtn',
  'ai_image_cache',
  'focus_timer',
  'native_focus_widget',
  'input_stats',
  'lan_sync',
  'webdav_sync',
  'core_runtime',
  'webview_engine',
  'native_toast',
]);

const SIMPLE_WIN_KINDS = new Set([
  'main',
  'screenTime',
  'screenTimeSimple',
  'screenTimeResume',
  'island',
  'islandPill',
  'notesDeck',
  'notesDeckPill',
  'notesManager',
  'clipboard',
  'clipPeek',
  'preview',
  'ocr',
  'editor',
  'recedit',
  'translate',
  'spotlight',
  'ai',
  'focusWidget',
  'popmenu',
  'toast',
]);

type TranslateFn = (key: string, opts?: Record<string, unknown>) => string;

function toolDisplayName(id: string, t: TranslateFn): string {
  if (id === 'ffmpeg' || id.startsWith('ffmpeg:')) {
    return t('settings.performance.tool.ffmpeg');
  }
  return KNOWN_TOOL_IDS.has(id) ? t(`settings.performance.tool.${id}`) : t('settings.performance.tool.unknown');
}

function toolStatusText(tool: ModuleToolItem, t: TranslateFn): string {
  if (
    (tool.status === 'running' || tool.status === 'loaded' || tool.status === 'idle') &&
    tool.idleSecs != null &&
    tool.idleSecs >= 10
  ) {
    if (tool.idleSecs >= 60) {
      return t('settings.performance.toolStatus.idleMins', { mins: Math.floor(tool.idleSecs / 60) });
    }
    return t('settings.performance.toolStatus.idleSecs', { secs: tool.idleSecs });
  }
  switch (tool.status) {
    case 'running':
      return t('settings.performance.toolStatus.running');
    case 'lightweight':
      if (tool.id === 'island_native_pill') return t('settings.performance.toolStatus.pillOnly');
      if (tool.id === 'notes_deck_pill') return t('settings.performance.toolStatus.edgeBarOnly');
      return t('settings.performance.toolStatus.lightweight');
    case 'loaded':
      return t('settings.performance.toolStatus.loaded');
    case 'idle':
      return t('settings.performance.toolStatus.idle');
    case 'stopped':
      return t('settings.performance.toolStatus.stopped');
    default:
      return t('settings.performance.toolStatus.running');
  }
}

function toolActionLabel(action: string, t: TranslateFn): string {
  if (action === 'unload') return t('settings.performance.actionUnload');
  if (action === 'clear_cache') return t('settings.performance.actionClear');
  if (action === 'switch_light') return t('settings.performance.actionSwitchLight');
  return t('settings.performance.actionRelease');
}

function windowDisplayName(win: ModuleWindowItem, t: TranslateFn): string {
  if (SIMPLE_WIN_KINDS.has(win.displayKind)) {
    return t(`settings.performance.win.${win.displayKind}`);
  }
  if (win.displayKind === 'noteCard') {
    return win.index != null
      ? t('settings.performance.win.noteCardIndexed', { index: win.index })
      : t('settings.performance.win.noteCard');
  }
  if (win.displayKind === 'captureOverlay') {
    if (win.metaText === 'primary') return t('settings.performance.win.capturePrimary');
    if (win.metaText && /^\d+$/.test(win.metaText)) {
      return t('settings.performance.win.captureSecondary', { index: win.metaText });
    }
    return t('settings.performance.win.captureGeneric');
  }
  if (win.displayKind === 'pinImage') {
    if (win.index != null && win.metaText) {
      return t('settings.performance.win.pinImageFull', { index: win.index, meta: win.metaText });
    }
    if (win.index != null) return t('settings.performance.win.pinImageIndexed', { index: win.index });
    if (win.metaText) return t('settings.performance.win.pinImageMeta', { meta: win.metaText });
    return t('settings.performance.win.pinImage');
  }
  if (win.displayKind === 'pinColor') {
    return win.metaText
      ? t('settings.performance.win.pinColorMeta', { color: win.metaText })
      : t('settings.performance.win.pinColor');
  }
  return t('settings.performance.win.other');
}

function windowStateText(win: ModuleWindowItem, t: TranslateFn): string {
  switch (win.state) {
    case 'self':
      return t('settings.performance.winState.self');
    case 'visible':
      return t('settings.performance.winState.visible');
    case 'native_light':
      return t('settings.performance.winState.nativeLight');
    case 'countdown':
      return win.releaseLeftSecs != null
        ? t('settings.performance.winState.countdown', { secs: win.releaseLeftSecs })
        : t('settings.performance.winState.idle');
    case 'prewarm':
      return t('settings.performance.winState.prewarm');
    case 'suspended':
      return t('settings.performance.winState.hidden');
    default:
      return win.visible
        ? t('settings.performance.winState.visible')
        : t('settings.performance.winState.hidden');
  }
}

export interface MemoryModuleDrawerProps {
  module: ModuleMemoryBreakdown;
  moduleName: string;
  busyKey: string | null;
  onToggleModule: (moduleId: MemoryModuleId, enabled: boolean) => void;
  onToolAction: (moduleId: MemoryModuleId, tool: ModuleToolItem, nextEnabled?: boolean) => void;
  onLocateWindow: (win: ModuleWindowItem) => void;
  onCloseWindow: (win: ModuleWindowItem) => void;
}

export function MemoryModuleDrawer({
  module: mod,
  moduleName,
  busyKey,
  onToggleModule,
  onToolAction,
  onLocateWindow,
  onCloseWindow,
}: MemoryModuleDrawerProps) {
  const { t } = useTranslation();
  const isEmpty = !mod.canToggle && mod.tools.length === 0 && mod.windows.length === 0;
  const anyBusy = busyKey !== null;

  return (
    <div className="mem-drawer">
      {mod.canToggle && (
        <div className="mem-drawer__sec">
          <div className="mem-drawer__toggle">
            <span className="mem-drawer__toggle-label">
              {t('settings.performance.enableModule', { name: moduleName })}
            </span>
            <Switch
              checked={mod.enabled}
              disabled={anyBusy}
              label={t('settings.performance.enableModule', { name: moduleName })}
              onChange={(checked) => onToggleModule(mod.id, checked)}
            />
          </div>
        </div>
      )}

      {mod.tools.length > 0 && (
        <div className="mem-drawer__sec">
          <div className="mem-drawer__caption">{t('settings.performance.toolsHeading')}</div>
          <div className="mem-drawer__list">
            {mod.tools.map((tool) => {
              const isSwitch =
                tool.action === 'toggle_input_stats' ||
                tool.action === 'toggle_sync' ||
                tool.action === 'toggle_webdav_sync';
              const hasButton =
                tool.action === 'unload' || tool.action === 'clear_cache' || tool.action === 'switch_light';
              const showMem = tool.memoryBytes != null && tool.memoryBytes > 0;
              return (
                <div key={tool.id} className="mem-drawer__row">
                  <div className="mem-drawer__left">
                    <span className="mem-drawer__name">{toolDisplayName(tool.id, t)}</span>
                    <span className="mem-drawer__status">{toolStatusText(tool, t)}</span>
                  </div>
                  <div className="mem-drawer__right">
                    {showMem && (
                      <span className="mem-drawer__mem cn-numeric">{formatCalmMemory(tool.memoryBytes)}</span>
                    )}
                    {isSwitch ? (
                      <Switch
                        checked={Boolean(tool.enabled)}
                        disabled={anyBusy}
                        label={toolDisplayName(tool.id, t)}
                        onChange={(next) => onToolAction(mod.id, tool, next)}
                      />
                    ) : hasButton && tool.action ? (
                      <button
                        type="button"
                        className="mem-action-btn"
                        disabled={anyBusy}
                        onClick={() => onToolAction(mod.id, tool)}
                      >
                        {toolActionLabel(tool.action, t)}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {mod.windows.length > 0 && (
        <div className="mem-drawer__sec">
          <div className="mem-drawer__caption">{t('settings.performance.windowsHeading')}</div>
          <div className="mem-drawer__list">
            {mod.windows.map((win) => {
              const clickable = win.locateMode !== 'none';
              const name = windowDisplayName(win, t);
              const state = windowStateText(win, t);
              const memText =
                win.memoryBytes != null
                  ? formatCalmMemory(win.memoryBytes)
                  : win.sharedRenderer
                    ? t('settings.performance.sharedShort')
                    : null;
              return (
                <div key={win.id} className="mem-win-row">
                  {clickable ? (
                    <button
                      type="button"
                      className="mem-win-row__main is-clickable"
                      disabled={anyBusy}
                      onClick={() => onLocateWindow(win)}
                    >
                      <span className="mem-drawer__name">{name}</span>
                      <span className="mem-drawer__status">{state}</span>
                      <ArrowUpRight size={13} strokeWidth={1.75} className="mem-win-row__arrow" aria-hidden />
                    </button>
                  ) : (
                    <div className="mem-win-row__main">
                      <span className="mem-drawer__name">{name}</span>
                      <span className="mem-drawer__status">{state}</span>
                    </div>
                  )}
                  <div className="mem-drawer__right">
                    {memText && <span className="mem-drawer__mem cn-numeric">{memText}</span>}
                    {win.canClose ? (
                      <button
                        type="button"
                        className="mem-action-btn"
                        disabled={anyBusy}
                        onClick={() => onCloseWindow(win)}
                      >
                        {t('settings.performance.actionClose')}
                      </button>
                    ) : win.canRelease ? (
                      <button
                        type="button"
                        className="mem-action-btn"
                        disabled={anyBusy}
                        onClick={() => onCloseWindow(win)}
                      >
                        {t('settings.performance.actionRelease')}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {isEmpty && <div className="mem-drawer__empty">{t('settings.performance.noWindows')}</div>}
    </div>
  );
}
