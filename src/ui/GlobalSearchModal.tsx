// 全局聚合搜索面板（Ctrl/⌘+K · Apple macOS Spotlight 风格）：
// 一次覆盖 ClipFlow 全部 5 类本地内容：剪贴板 · 截图库 · 识字记录 · 便签 · 屏幕记忆，
// 并在底栏保留一键转「问记忆」直达入口。屏幕记忆缩略图全部走 420px srThumbUrl 零常驻内存管线。

import './global-search.css';

import {
  ClipboardList,
  Clock,
  Copy,
  FileText,
  Images,
  KeyRound,
  Link2,
  Loader2,
  MapPin,
  ScanText,
  Search,
  Sparkles,
  StickyNote,
  X,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useFluidPresence } from '@/lib/fluidSpring';
import { clipboard, editor, library, notes, ocr, screenRecord } from '@/lib/ipc';
import { assetUrl, modKey, shortcutLabel, srThumbUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type { ClipItem, NoteItem, OcrRecordSummary, Shot, SrFrameItem } from '@/lib/types';
import {
  type GlobalSearchScope,
  maskOtpPreview,
  scopeQueryLimit,
  splitHighlightParts,
  stripMarkdownPreview,
} from '@/ui/globalSearchModel';
import { notify } from '@/ui/overlays';

export type { GlobalSearchScope };

type PendingScreenTimeAction =
  | { kind: 'ask'; query: string }
  | { kind: 'frame'; frames: SrFrameItem[]; index: number }
  | { kind: 'locate'; frame: SrFrameItem };

let pendingScreenTimeAction: PendingScreenTimeAction | null = null;

/** 从任意页面触发打开全局 Ctrl+K 搜索面板。 */
export function openGlobalSearch(query?: string): void {
  window.dispatchEvent(new CustomEvent('clipflow:open-global-search', { detail: { query } }));
}

/** 请求屏幕时间工作台打开「问记忆」（支持目标组件懒加载挂载后的延迟消费）。 */
export function requestScreenTimeAsk(query: string): void {
  pendingScreenTimeAction = { kind: 'ask', query };
  window.dispatchEvent(new CustomEvent('clipflow:st-action', { detail: pendingScreenTimeAction }));
}

/** 请求屏幕时间工作台在灯箱中打开指定截帧（支持目标组件懒加载挂载后的延迟消费）。 */
export function requestScreenTimeFrame(frames: SrFrameItem[], index: number): void {
  pendingScreenTimeAction = { kind: 'frame', frames, index };
  window.dispatchEvent(new CustomEvent('clipflow:st-action', { detail: pendingScreenTimeAction }));
}

/** 请求屏幕时间工作台在画面时间轴定位并高亮指定截帧。 */
export function requestScreenTimeLocate(frame: SrFrameItem): void {
  pendingScreenTimeAction = { kind: 'locate', frame };
  window.dispatchEvent(new CustomEvent('clipflow:st-action', { detail: pendingScreenTimeAction }));
}

/** 供 ScreenTimeStage 挂载或事件回调时消费待执行动作。 */
export function consumePendingScreenTimeAction(): PendingScreenTimeAction | null {
  const next = pendingScreenTimeAction;
  pendingScreenTimeAction = null;
  return next;
}

interface SearchResults {
  clipboard: ClipItem[];
  library: Shot[];
  ocr: OcrRecordSummary[];
  notes: NoteItem[];
  screen: SrFrameItem[];
}

const EMPTY_RESULTS: SearchResults = {
  clipboard: [],
  library: [],
  ocr: [],
  notes: [],
  screen: [],
};

type FlatEntry =
  | { kind: 'clipboard'; key: string; item: ClipItem }
  | { kind: 'library'; key: string; item: Shot }
  | { kind: 'ocr'; key: string; item: OcrRecordSummary }
  | { kind: 'notes'; key: string; item: NoteItem }
  | { kind: 'screen'; key: string; item: SrFrameItem; screenIndex: number };

function formatShortTime(tsMs: number, isZh: boolean): string {
  if (!tsMs) return '';
  const d = new Date(tsMs);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return isZh ? `${m}月${day}日 ${hh}:${mm}` : `${m}/${day} ${hh}:${mm}`;
}

function compactText(text: string | null | undefined, max = 96): string {
  if (!text) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export interface GlobalSearchModalProps {
  /** 从搜索结果跳往主窗口指定页（主窗口传入；独立屏幕时间窗口可省略） */
  onNavigateMainPage?: (page: 'clipboard' | 'library' | 'ocr' | 'notes' | 'screenTime') => void;
  /** 点击屏幕记忆结果时的自定义处理；默认通过 requestScreenTimeFrame 打开灯箱 */
  onOpenScreenFrame?: (frame: SrFrameItem, allFrames: SrFrameItem[], index: number) => void;
  /** 点击底栏「问记忆」按钮时的自定义处理；默认打开屏幕时间问记忆 */
  onAskMemory?: (query: string) => void;
  /** 屏幕时间防窥模糊开启时，同步模糊搜索面板中的屏幕记忆缩略图 */
  privacyBlur?: boolean;
}

const SCOPES: { id: GlobalSearchScope; zh: string; en: string }[] = [
  { id: 'all', zh: '全部', en: 'All' },
  { id: 'clipboard', zh: '剪贴板', en: 'Clipboard' },
  { id: 'library', zh: '截图库', en: 'Shots' },
  { id: 'ocr', zh: '识字', en: 'OCR' },
  { id: 'notes', zh: '便签', en: 'Notes' },
  { id: 'screen', zh: '屏幕记忆', en: 'Screen' },
];

export function GlobalSearchModal({
  onNavigateMainPage,
  onOpenScreenFrame,
  onAskMemory,
  privacyBlur = false,
}: GlobalSearchModalProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const settings = useSettings();
  const otpMask = Boolean(settings?.clipboard?.otpMask);

  const [open, setOpen] = useState(false);
  const presence = useFluidPresence(open, 140);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<GlobalSearchScope>('all');
  const [results, setResults] = useState<SearchResults>(EMPTY_RESULTS);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const reqIdRef = useRef(0);

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  // 全局 Ctrl/⌘+K 快捷键（捕获阶段拦截，避免与子页面输入或其他旧监听冲突）+ 按钮打开事件
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (modKey(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        setOpen((prev) => !prev);
      }
    };
    const onCustomOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<{ query?: string } | undefined>).detail;
      if (typeof detail?.query === 'string') {
        setQuery(detail.query);
      }
      setOpen(true);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('clipflow:open-global-search', onCustomOpen);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('clipflow:open-global-search', onCustomOpen);
    };
  }, []);

  // 打开时自动聚焦并全选
  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  // 并行查询 5 类数据源（防抖 140ms；空词时取最近记录便于即开即用；单分类聚焦时扩大返回深度）
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    const hasQuery = trimmed.length > 0;
    const delay = hasQuery ? 140 : 0;
    const timer = window.setTimeout(() => {
      const seq = ++reqIdRef.current;
      setLoading(true);
      const kw = trimmed || undefined;
      const clipLimit = scopeQueryLimit(scope, 'clipboard', hasQuery);
      const shotLimit = scopeQueryLimit(scope, 'library', hasQuery);
      const ocrLimit = scopeQueryLimit(scope, 'ocr', hasQuery);
      const noteLimit = scopeQueryLimit(scope, 'notes', hasQuery);
      const screenLimit = scopeQueryLimit(scope, 'screen', hasQuery);

      void Promise.all([
        clipboard
          .query({ keyword: kw, limit: clipLimit })
          .then((p) => p.items)
          .catch(() => [] as ClipItem[]),
        library
          .query({ keyword: kw, limit: shotLimit })
          .then((p) => p.items)
          .catch(() => [] as Shot[]),
        ocr
          .history({ keyword: kw, offset: 0, limit: ocrLimit })
          .then((p) => p.items)
          .catch(() => [] as OcrRecordSummary[]),
        notes
          .list({ keyword: kw, status: 'active' })
          .then((list) => list.slice(0, noteLimit))
          .catch(() => [] as NoteItem[]),
        hasQuery
          ? screenRecord.searchFrames(trimmed, { limit: screenLimit }).catch(() => [] as SrFrameItem[])
          : screenRecord
              .dayFrames({ limit: screenLimit, newestFirst: true })
              .then((snap) => snap.frames)
              .catch(() => [] as SrFrameItem[]),
      ]).then(([clipItems, shotItems, ocrItems, noteItems, frameItems]) => {
        if (reqIdRef.current !== seq) return;
        setResults({
          clipboard: clipItems,
          library: shotItems,
          ocr: ocrItems,
          notes: noteItems,
          screen: frameItems,
        });
        setActiveIndex(0);
        setLoading(false);
      });
    }, delay);

    return () => window.clearTimeout(timer);
  }, [open, query, scope]);

  const counts = useMemo(
    () => ({
      all:
        results.clipboard.length +
        results.library.length +
        results.ocr.length +
        results.notes.length +
        results.screen.length,
      clipboard: results.clipboard.length,
      library: results.library.length,
      ocr: results.ocr.length,
      notes: results.notes.length,
      screen: results.screen.length,
    }),
    [results],
  );

  const flatEntries = useMemo<FlatEntry[]>(() => {
    const out: FlatEntry[] = [];
    if (scope === 'all' || scope === 'clipboard') {
      for (const item of results.clipboard) {
        out.push({ kind: 'clipboard', key: `clip-${item.id}`, item });
      }
    }
    if (scope === 'all' || scope === 'library') {
      for (const item of results.library) {
        out.push({ kind: 'library', key: `shot-${item.id}`, item });
      }
    }
    if (scope === 'all' || scope === 'ocr') {
      for (const item of results.ocr) {
        out.push({ kind: 'ocr', key: `ocr-${item.id}`, item });
      }
    }
    if (scope === 'all' || scope === 'notes') {
      for (const item of results.notes) {
        out.push({ kind: 'notes', key: `note-${item.id}`, item });
      }
    }
    if (scope === 'all' || scope === 'screen') {
      results.screen.forEach((item, idx) => {
        out.push({ kind: 'screen', key: `sr-${item.id}`, item, screenIndex: idx });
      });
    }
    return out;
  }, [results, scope]);

  // 边界夹紧，避免切范围后越界
  useEffect(() => {
    if (activeIndex >= flatEntries.length) {
      setActiveIndex(Math.max(0, flatEntries.length - 1));
    }
  }, [activeIndex, flatEntries.length]);

  // 保持键盘选中项在视口内
  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open, scope]);

  const activateEntry = useCallback(
    (entry: FlatEntry) => {
      close();
      switch (entry.kind) {
        case 'clipboard':
          void clipboard
            .copy(entry.item.id)
            .then(() => notify.success(isZh ? '已复制到剪贴板' : 'Copied to clipboard'))
            .catch(notify.error);
          break;
        case 'library':
          void editor.openShot(entry.item.id).catch(notify.error);
          break;
        case 'ocr':
          void ocr.openRecord(entry.item.id).catch(notify.error);
          break;
        case 'notes':
          void notes.openEditor(entry.item.id).catch(notify.error);
          break;
        case 'screen':
          if (onOpenScreenFrame) {
            onOpenScreenFrame(entry.item, results.screen, entry.screenIndex);
          } else {
            onNavigateMainPage?.('screenTime');
            requestScreenTimeFrame(results.screen, entry.screenIndex);
          }
          break;
      }
    },
    [close, isZh, onNavigateMainPage, onOpenScreenFrame, results.screen],
  );

  const handleAskMemory = useCallback(() => {
    const q = query.trim();
    close();
    if (onAskMemory) {
      onAskMemory(q);
    } else {
      onNavigateMainPage?.('screenTime');
      requestScreenTimeAsk(q);
    }
  }, [close, onAskMemory, onNavigateMainPage, query]);

  // 面板打开时的键盘导航（Esc 在捕获阶段拦截，避免触发外层窗口关闭）
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (flatEntries.length > 0) {
          setActiveIndex((prev) => (prev + 1) % flatEntries.length);
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (flatEntries.length > 0) {
          setActiveIndex((prev) => (prev - 1 + flatEntries.length) % flatEntries.length);
        }
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const idx = SCOPES.findIndex((s) => s.id === scope);
        const dir = e.shiftKey ? -1 : 1;
        const next = SCOPES[(idx + dir + SCOPES.length) % SCOPES.length];
        if (next) {
          setScope(next.id);
          setActiveIndex(0);
        }
        return;
      }
      if (e.key === 'Enter') {
        const current = flatEntries[activeIndex];
        if (current) {
          e.preventDefault();
          activateEntry(current);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activateEntry, activeIndex, close, flatEntries, open, scope]);

  if (!presence.mounted) return null;

  // 按分类组织以展示清晰的分区头，同时记录每条在 flatEntries 中的准确全局索引
  const groupedSections: {
    id: Exclude<GlobalSearchScope, 'all'>;
    label: string;
    icon: typeof ClipboardList;
    entries: { entry: FlatEntry; flatIdx: number }[];
  }[] = [];

  const sectionDefs: {
    id: Exclude<GlobalSearchScope, 'all'>;
    zh: string;
    en: string;
    icon: typeof ClipboardList;
  }[] = [
    { id: 'clipboard', zh: '剪贴板', en: 'Clipboard', icon: ClipboardList },
    { id: 'library', zh: '截图库', en: 'Screenshots', icon: Images },
    { id: 'ocr', zh: '识字记录', en: 'OCR History', icon: ScanText },
    { id: 'notes', zh: '便签', en: 'Notes', icon: StickyNote },
    { id: 'screen', zh: '屏幕记忆', en: 'Screen Memory', icon: Clock },
  ];

  let cursor = 0;
  for (const def of sectionDefs) {
    if (scope !== 'all' && scope !== def.id) continue;
    const matched: { entry: FlatEntry; flatIdx: number }[] = [];
    while (cursor < flatEntries.length && flatEntries[cursor]?.kind === def.id) {
      matched.push({ entry: flatEntries[cursor]!, flatIdx: cursor });
      cursor += 1;
    }
    if (matched.length > 0) {
      groupedSections.push({
        id: def.id,
        label: isZh ? def.zh : def.en,
        icon: def.icon,
        entries: matched,
      });
    }
  }

  const trimmedQuery = query.trim();

  return createPortal(
    <div
      className="cf-spot-backdrop"
      data-state={presence.state}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className="cf-spot-panel"
        data-state={presence.state}
        role="dialog"
        aria-modal="true"
        aria-label={isZh ? '全局搜索' : 'Global Search'}
      >
        {/* 顶部搜索输入 */}
        <div className="cf-spot-head">
          <Search size={17} strokeWidth={1.7} className="cf-spot-head__icon" />
          <input
            ref={inputRef}
            type="text"
            className="cf-spot-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isZh
                ? '搜索剪贴板、截图、识字、便签与屏幕记忆…'
                : 'Search clipboard, screenshots, OCR, notes, and screen memory…'
            }
            autoComplete="off"
            spellCheck={false}
          />
          {loading && <Loader2 size={15} className="cf-spot-spin" />}
          {query && (
            <button
              type="button"
              className="cf-spot-clear"
              aria-label={isZh ? '清空' : 'Clear'}
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>

        {/* 5 类范围切换胶囊 */}
        <div className="cf-spot-scopes" role="tablist" aria-label={isZh ? '搜索范围' : 'Search scope'}>
          {SCOPES.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={scope === s.id}
              className="cf-spot-scope"
              data-active={scope === s.id}
              onClick={() => {
                setScope(s.id);
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
            >
              <span>{isZh ? s.zh : s.en}</span>
              <span className="cf-spot-scope__cnt">{counts[s.id]}</span>
            </button>
          ))}
        </div>

        {/* 聚合结果主体 */}
        <div ref={listRef} className="cf-spot-body">
          {groupedSections.length === 0 ? (
            <div className="cf-spot-empty">
              <span>
                {loading
                  ? isZh
                    ? '正在查找…'
                    : 'Searching…'
                  : trimmedQuery
                    ? isZh
                      ? `未找到与「${trimmedQuery}」匹配的记录`
                      : `No matches for "${trimmedQuery}"`
                    : isZh
                      ? '输入关键词以搜索本机全部内容'
                      : 'Type to search everything locally'}
              </span>
              {trimmedQuery && (
                <span className="cf-spot-empty__hint">
                  {isZh ? '也可以点击右下角「问记忆」，让 AI 按语义检索屏幕记录' : 'Try Ask Memory below for semantic screen recall'}
                </span>
              )}
            </div>
          ) : (
            groupedSections.map((sec) => {
              const SectionIcon = sec.icon;
              return (
                <section key={sec.id} className="cf-spot-group">
                  <div className="cf-spot-group__head">
                    <span className="cf-spot-group__head-left">
                      <SectionIcon size={12} strokeWidth={1.7} />
                      <span>
                        {sec.label}
                        {!trimmedQuery ? (isZh ? ' · 最近' : ' · Recent') : ''}
                      </span>
                    </span>
                    <span className="cn-numeric">{sec.entries.length}</span>
                  </div>

                  {sec.entries.map(({ entry, flatIdx }) => {
                    const isActive = flatIdx === activeIndex;
                    return (
                      <div
                        key={entry.key}
                        role="option"
                        tabIndex={-1}
                        aria-selected={isActive}
                        className="cf-spot-row"
                        data-active={isActive}
                        onMouseEnter={() => setActiveIndex(flatIdx)}
                        onClick={() => activateEntry(entry)}
                      >
                        {entry.kind === 'clipboard' && (
                          <ClipboardRowContent item={entry.item} isZh={isZh} query={trimmedQuery} otpMask={otpMask} />
                        )}
                        {entry.kind === 'library' && (
                          <ShotRowContent
                            item={entry.item}
                            isZh={isZh}
                            query={trimmedQuery}
                            onQuickCopy={(e) => {
                              e.stopPropagation();
                              close();
                              void library
                                .copy(entry.item.id)
                                .then(() => notify.success(isZh ? '已复制截图' : 'Screenshot copied'))
                                .catch(notify.error);
                            }}
                          />
                        )}
                        {entry.kind === 'ocr' && (
                          <OcrRowContent
                            item={entry.item}
                            isZh={isZh}
                            query={trimmedQuery}
                            onQuickCopy={(e) => {
                              e.stopPropagation();
                              close();
                              void clipboard
                                .copyText(entry.item.preview)
                                .then(() => notify.success(isZh ? '已复制识别文字' : 'OCR text copied'))
                                .catch(notify.error);
                            }}
                          />
                        )}
                        {entry.kind === 'notes' && (
                          <NoteRowContent item={entry.item} isZh={isZh} query={trimmedQuery} />
                        )}
                        {entry.kind === 'screen' && (
                          <ScreenRowContent
                            item={entry.item}
                            isZh={isZh}
                            query={trimmedQuery}
                            privacyBlur={privacyBlur}
                            onLocate={(e) => {
                              e.stopPropagation();
                              close();
                              onNavigateMainPage?.('screenTime');
                              requestScreenTimeLocate(entry.item);
                            }}
                          />
                        )}
                      </div>
                    );
                  })}
                </section>
              );
            })
          )}
        </div>

        {/* 底部快捷键说明 + 问记忆直达 */}
        <footer className="cf-spot-foot">
          <div className="cf-spot-hints">
            <span>
              <kbd className="cf-spot-kbd">↑</kbd>
              <kbd className="cf-spot-kbd">↓</kbd>
              {isZh ? '选择' : 'Move'}
            </span>
            <span>
              <kbd className="cf-spot-kbd">↵</kbd>
              {isZh ? '打开 / 复制' : 'Open'}
            </span>
            <span>
              <kbd className="cf-spot-kbd">Tab</kbd>
              {isZh ? '切换分类' : 'Scope'}
            </span>
            <span>
              <kbd className="cf-spot-kbd">Esc</kbd>
              {isZh ? '关闭' : 'Close'}
            </span>
          </div>

          <button
            type="button"
            className="cf-spot-ask-btn"
            onClick={handleAskMemory}
            data-tip={isZh ? `用 AI 语义回溯屏幕记忆 (${shortcutLabel('Ctrl+K')})` : 'Ask AI about your screen memory'}
          >
            <Sparkles size={12.5} strokeWidth={1.7} />
            <span>
              {trimmedQuery
                ? isZh
                  ? `问记忆「${trimmedQuery.slice(0, 12)}${trimmedQuery.length > 12 ? '…' : ''}」`
                  : `Ask "${trimmedQuery.slice(0, 12)}"`
                : isZh
                  ? '问记忆'
                  : 'Ask Memory'}
            </span>
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function HighlightText({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const parts = splitHighlightParts(text, query);
  return (
    <>
      {parts.map((p, i) =>
        p.hit ? (
          <mark key={i} className="cf-spot-mark">
            {p.text}
          </mark>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  );
}

function ClipboardRowContent({
  item,
  isZh,
  query,
  otpMask,
}: {
  item: ClipItem;
  isZh: boolean;
  query: string;
  otpMask: boolean;
}) {
  const thumb = item.type === 'image' ? assetUrl(item.thumbPath || item.filePath) : undefined;
  const isOtpMasked = item.type === 'otp' && otpMask;
  const title =
    item.type === 'image'
      ? item.note || (isZh ? `图片 ${item.width ?? ''}×${item.height ?? ''}`.trim() : 'Image')
      : item.type === 'files'
        ? item.files[0]?.split(/[\\/]/).pop() || (isZh ? `${item.files.length} 个文件` : `${item.files.length} files`)
        : item.type === 'otp'
          ? maskOtpPreview(item.preview, otpMask) || (isZh ? '验证码' : 'OTP Code')
          : compactText(item.preview || item.note, 88) || (isZh ? '剪贴板内容' : 'Clipboard item');
  const subParts = [
    item.type === 'otp' ? (isZh ? '验证码' : 'OTP') : null,
    item.sourceApp,
    item.note && item.type !== 'image' ? item.note : null,
    item.type === 'files' && item.files.length > 1 ? (isZh ? `共 ${item.files.length} 个文件` : `${item.files.length} files`) : null,
  ].filter(Boolean);

  return (
    <>
      {thumb ? (
        <div className="cf-spot-row__thumb">
          <img src={thumb} alt="" loading="lazy" decoding="async" />
        </div>
      ) : (
        <div className="cf-spot-row__ico">
          {item.type === 'color' && item.preview ? (
            <span className="cf-spot-row__swatch" style={{ background: item.preview }} />
          ) : item.type === 'otp' ? (
            <KeyRound size={14} strokeWidth={1.7} />
          ) : item.type === 'link' ? (
            <Link2 size={14} strokeWidth={1.7} />
          ) : item.type === 'files' ? (
            <FileText size={14} strokeWidth={1.7} />
          ) : (
            <ClipboardList size={14} strokeWidth={1.7} />
          )}
        </div>
      )}
      <div className="cf-spot-row__main">
        <div className="cf-spot-row__title">
          {isOtpMasked ? title : <HighlightText text={title} query={query} />}
        </div>
        {subParts.length > 0 && (
          <div className="cf-spot-row__sub">
            <HighlightText text={subParts.join(' · ')} query={query} />
          </div>
        )}
      </div>
      <div className="cf-spot-row__meta">
        <span>{formatShortTime(item.lastUsedAt || item.createdAt, isZh)}</span>
      </div>
    </>
  );
}

function ShotRowContent({
  item,
  isZh,
  query,
  onQuickCopy,
}: {
  item: Shot;
  isZh: boolean;
  query: string;
  onQuickCopy: (e: React.MouseEvent) => void;
}) {
  const thumb = assetUrl(item.thumbPath || item.filePath);
  const title =
    compactText(item.note || item.ocrText, 84) ||
    (item.sourceApp
      ? `${item.sourceApp} · ${item.width}×${item.height}`
      : isZh
        ? `截图 ${item.width}×${item.height}`
        : `Screenshot ${item.width}×${item.height}`);
  const sub = [
    item.sourceApp,
    `${item.width}×${item.height}`,
    item.kind === 'longshot' ? (isZh ? '长截图' : 'Long') : item.kind === 'gif' ? 'GIF' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <>
      <div className="cf-spot-row__thumb">
        {thumb ? <img src={thumb} alt="" loading="lazy" decoding="async" /> : <Images size={14} />}
      </div>
      <div className="cf-spot-row__main">
        <div className="cf-spot-row__title">
          <HighlightText text={title} query={query} />
        </div>
        <div className="cf-spot-row__sub">
          <HighlightText text={sub} query={query} />
        </div>
      </div>
      <div className="cf-spot-row__meta">
        <button type="button" className="cf-spot-row__act" onClick={onQuickCopy}>
          <Copy size={11} />
          <span>{isZh ? '复制' : 'Copy'}</span>
        </button>
        <span>{formatShortTime(item.createdAt, isZh)}</span>
      </div>
    </>
  );
}

function OcrRowContent({
  item,
  isZh,
  query,
  onQuickCopy,
}: {
  item: OcrRecordSummary;
  isZh: boolean;
  query: string;
  onQuickCopy: (e: React.MouseEvent) => void;
}) {
  const thumb = assetUrl(item.imagePath);
  const title = compactText(item.preview, 90) || (isZh ? '识字记录' : 'OCR Record');
  return (
    <>
      {thumb ? (
        <div className="cf-spot-row__thumb">
          <img src={thumb} alt="" loading="lazy" decoding="async" />
        </div>
      ) : (
        <div className="cf-spot-row__ico">
          <ScanText size={14} strokeWidth={1.7} />
        </div>
      )}
      <div className="cf-spot-row__main">
        <div className="cf-spot-row__title">
          <HighlightText text={title} query={query} />
        </div>
        <div className="cf-spot-row__sub">
          {isZh ? `${item.charCount} 字 · ${item.engine}` : `${item.charCount} chars · ${item.engine}`}
        </div>
      </div>
      <div className="cf-spot-row__meta">
        <button type="button" className="cf-spot-row__act" onClick={onQuickCopy}>
          <Copy size={11} />
          <span>{isZh ? '复制' : 'Copy'}</span>
        </button>
        <span>{formatShortTime(item.createdAt, isZh)}</span>
      </div>
    </>
  );
}

function NoteRowContent({ item, isZh, query }: { item: NoteItem; isZh: boolean; query: string }) {
  const cleanBody = stripMarkdownPreview(item.body, 88);
  const title = item.title.trim() || cleanBody || (isZh ? '无标题便签' : 'Untitled Note');
  const sub = item.title.trim() ? cleanBody : '';
  return (
    <>
      <div className="cf-spot-row__ico">
        <StickyNote size={14} strokeWidth={1.7} />
      </div>
      <div className="cf-spot-row__main">
        <div className="cf-spot-row__title">
          <HighlightText text={title} query={query} />
        </div>
        {sub && (
          <div className="cf-spot-row__sub">
            <HighlightText text={sub} query={query} />
          </div>
        )}
      </div>
      <div className="cf-spot-row__meta">
        <span>{formatShortTime(item.updatedAt || item.createdAt, isZh)}</span>
      </div>
    </>
  );
}

function ScreenRowContent({
  item,
  isZh,
  query,
  privacyBlur,
  onLocate,
}: {
  item: SrFrameItem;
  isZh: boolean;
  query: string;
  privacyBlur: boolean;
  onLocate: (e: React.MouseEvent) => void;
}) {
  const thumb = srThumbUrl(item.id, item.fileRev, item.relPath);
  const title = item.appName || (isZh ? '屏幕记录' : 'Screen Frame');
  const sub = compactText(item.note || item.subwindowName || item.domain || item.ocrText, 92);

  return (
    <>
      <div className={`cf-spot-row__thumb${privacyBlur ? ' is-blurred' : ''}`}>
        {thumb ? <img src={thumb} alt="" loading="lazy" decoding="async" /> : <Clock size={14} />}
      </div>
      <div className="cf-spot-row__main">
        <div className="cf-spot-row__title">
          <HighlightText text={title} query={query} />
        </div>
        {sub && (
          <div className="cf-spot-row__sub">
            <HighlightText text={sub} query={query} />
          </div>
        )}
      </div>
      <div className="cf-spot-row__meta">
        <button type="button" className="cf-spot-row__act" onClick={onLocate}>
          <MapPin size={11} />
          <span>{isZh ? '时间轴' : 'Timeline'}</span>
        </button>
        <span>{formatShortTime(item.tsMs, isZh)}</span>
      </div>
    </>
  );
}
