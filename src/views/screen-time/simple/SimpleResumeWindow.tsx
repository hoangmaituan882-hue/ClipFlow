// 1:1 复刻 yahorbarkouski/screencap ResumePalette.swift（880×496 居中主题现场唤回浮层）：
// 左列最近活跃工作主题（正在用的自动排最底，回车直接回到上一项被打断的工作）+ 右列离开前最后一帧预览（窗口级裁剪）
// + Tab / → 展开该主题涉及的应用与站点逐项挑选，Enter 一键置前原窗口或打开原网页。

import './simple.css';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ArrowUpRight, CornerDownLeft, Globe, Monitor } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useWindowEvent } from '@/lib/events';
import { screenRecord } from '@/lib/ipc';
import { accelLabel, loadDataDir } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import type { SimpleResumeRow } from '@/lib/types';
import { notify } from '@/ui/overlays';

import { todayDayKey } from '../format';
import { formatAgo, formatSimpleDuration, SimpleShot, ThreadMark } from './simpleTheme';

function useIsDarkTheme(): boolean {
  const [dark, setDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark',
  );
  useEffect(() => {
    const obs = new MutationObserver(() => {
      setDark(document.documentElement.dataset.theme === 'dark');
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

function summarizePlaces(row: SimpleResumeRow, isZh: boolean): string {
  const sites = row.places.filter((p) => p.kind === 'site').length;
  const apps = row.places.length - sites;
  const parts: string[] = [];
  if (sites > 0) parts.push(isZh ? `${sites} 个站点` : `${sites} ${sites === 1 ? 'site' : 'sites'}`);
  if (apps > 0) parts.push(isZh ? `${apps} 个应用` : `${apps} ${apps === 1 ? 'app' : 'apps'}`);
  if (parts.length === 0) return isZh ? '暂无可唤回窗口' : 'nothing bound yet';
  return isZh ? `唤回 ${parts.join(' · ')}` : `Brings back ${parts.join(' · ')}`;
}

export default function SimpleResumeWindow() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const isDark = useIsDarkTheme();
  const hotkeyBound = useSettingsStore((s) => s.settings?.hotkeys.screenTimeResume ?? '');

  const [currentExe, setCurrentExe] = useState<string>('');
  const [openNonce, setOpenNonce] = useState(0);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState(0);
  const [peekingKey, setPeekingKey] = useState<string | null>(null);
  const [peekIndex, setPeekIndex] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  const [dataDirReady, setDataDirReady] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastMouseRef = useRef<{ x: number; y: number } | null>(null);
  const resumingRef = useRef(false);

  useEffect(() => {
    void loadDataDir().then(() => setDataDirReady(true)).catch(() => {});
  }, []);

  const paletteQuery = useQuery({
    queryKey: ['sr-simple-resume', currentExe, openNonce],
    queryFn: () => screenRecord.simpleResumePalette(todayDayKey(), currentExe || null),
    staleTime: 0,
    placeholderData: keepPreviousData,
  });

  // 仅接收发往唤回浮层的 navigate 事件，避免误收主窗口或完整模式的导航事件
  useWindowEvent('navigate', (exe) => {
    resumingRef.current = false;
    setCurrentExe(typeof exe === 'string' ? exe : '');
    setOpenNonce((n) => n + 1);
    setQuery('');
    setSelection(0);
    setPeekingKey(null);
    setPeekIndex(0);
    setNote(null);
    lastMouseRef.current = null;
    window.setTimeout(() => inputRef.current?.focus(), 20);
  });

  const pointerReallyMoved = useCallback((e: React.MouseEvent): boolean => {
    const prev = lastMouseRef.current;
    lastMouseRef.current = { x: e.screenX, y: e.screenY };
    if (!prev) return false;
    return Math.abs(e.screenX - prev.x) + Math.abs(e.screenY - prev.y) > 2;
  }, []);

  const rows = useMemo(() => paletteQuery.data?.rows ?? [], [paletteQuery.data]);
  const nowMs = paletteQuery.data?.nowMs ?? Date.now();

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.leftOff.toLowerCase().includes(q) ||
        r.places.some((p) => p.label.toLowerCase().includes(q)),
    );
  }, [query, rows]);

  const safeSel = shown.length > 0 ? Math.min(selection, shown.length - 1) : 0;
  const chosen: SimpleResumeRow | null = shown[safeSel] ?? null;
  const isPeeking = Boolean(chosen && peekingKey === chosen.threadKey);

  // 键盘选择变化时确保选中行平滑滚入列表视野
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLButtonElement>('[data-chosen="true"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [safeSel]);

  const hideWindow = useCallback(() => {
    void getCurrentWindow().hide();
  }, []);

  const paletteStale = paletteQuery.isPlaceholderData || paletteQuery.isFetching;

  const executeResume = useCallback(
    (row: SimpleResumeRow, singleIdx: number | null = null) => {
      if (resumingRef.current) return;
      resumingRef.current = true;
      void screenRecord
        .simpleResumeThread(row.threadKey, todayDayKey(), singleIdx)
        .then((res) => {
          if (res.opened.length === 0 && res.failed.length > 0) {
            setNote(res.failed[0] ?? null);
            return;
          }
          hideWindow();
        })
        .catch((err) => {
          setNote(String(err));
          notify.error(err);
        })
        .finally(() => {
          resumingRef.current = false;
        });
    },
    [hideWindow],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (isPeeking) {
          setPeekingKey(null);
          setNote(null);
        } else if (query.length > 0) {
          setQuery('');
        } else {
          hideWindow();
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setNote(null);
        if (isPeeking && chosen) {
          setPeekIndex((i) => Math.min(Math.max(0, chosen.places.length - 1), i + 1));
        } else {
          setSelection((s) => Math.min(Math.max(0, shown.length - 1), s + 1));
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setNote(null);
        if (isPeeking) {
          setPeekIndex((i) => Math.max(0, i - 1));
        } else {
          setSelection((s) => Math.max(0, s - 1));
        }
        return;
      }
      if (e.key === 'Tab' || (e.key === 'ArrowRight' && document.activeElement !== inputRef.current)) {
        if (!chosen) return;
        e.preventDefault();
        setNote(null);
        setPeekIndex(0);
        setPeekingKey((cur) => (cur === chosen.threadKey ? null : chosen.threadKey));
        return;
      }
      if (e.key === 'ArrowLeft' && isPeeking && document.activeElement !== inputRef.current) {
        e.preventDefault();
        setPeekingKey(null);
        return;
      }
      if (e.key === 'Enter' && chosen && !paletteStale) {
        e.preventDefault();
        executeResume(chosen, isPeeking ? peekIndex : null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chosen, executeResume, hideWindow, isPeeking, paletteStale, peekIndex, query.length, shown.length]);

  return (
    <div className="sc-win" data-assets-ready={dataDirReady ? 'true' : 'false'} style={{ background: 'transparent' }}>
      <div className="sc-resume">
        {/* 52px 搜索栏 */}
        <div className="sc-resume__field" data-tauri-drag-region>
          <CornerDownLeft size={14} strokeWidth={2} style={{ color: 'var(--sc-ink5)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            autoFocus
            type="text"
            className="sc-resume__input"
            value={query}
            placeholder={isZh ? '跳转到工作主题…' : 'Jump to a thread'}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelection(0);
              setPeekingKey(null);
            }}
          />
          {hotkeyBound.trim().length > 0 && (
            <span className="sc-kbd sc-mono">{accelLabel(hotkeyBound)}</span>
          )}
        </div>

        {/* 左右主体：340px 列表 + 实时预览 / 应用明细 */}
        <div className="sc-resume__body">
          <div ref={listRef} className="sc-resume__list">
            {shown.length === 0 ? (
              <div style={{ padding: '16px 12px' }}>
                <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--sc-ink3)' }}>
                  {rows.length === 0
                    ? isZh
                      ? '暂无可唤回的工作主题'
                      : 'No threads to go back to yet'
                    : isZh
                      ? '未找到匹配的工作主题'
                      : 'No thread by that name'}
                </div>
                {rows.length === 0 && (
                  <div style={{ fontSize: 12, color: 'var(--sc-ink5)', marginTop: 4, lineHeight: 1.45 }}>
                    {isZh
                      ? '屏幕时间记录几分钟活动后，这里会自动整理出最近的工作现场。'
                      : 'They appear here after a few minutes of captured activity.'}
                  </div>
                )}
              </div>
            ) : (
              shown.map((row, idx) => {
                const isChosen = idx === safeSel;
                return (
                  <button
                    key={row.threadKey}
                    type="button"
                    className="sc-resume__row"
                    data-chosen={isChosen ? 'true' : 'false'}
                    data-quiet={isChosen && isPeeking ? 'true' : 'false'}
                    onMouseMove={(e) => {
                      if (!isPeeking && idx !== safeSel && pointerReallyMoved(e)) {
                        setSelection(idx);
                      }
                    }}
                    onClick={() => {
                      setSelection(idx);
                      setPeekingKey(null);
                      executeResume(row, null);
                    }}
                  >
                    <ThreadMark
                      iconRelPath={row.iconRelPath}
                      colorIndex={row.colorIndex}
                      name={row.name}
                      size={20}
                      isDark={isDark}
                    />
                    <div className="sc-resume__row-main">
                      <span className="sc-resume__row-title">{row.name}</span>
                      {row.leftOff && <span className="sc-resume__row-sub">{row.leftOff}</span>}
                    </div>
                    <span className="sc-resume__row-ago sc-mono">
                      {row.isCurrent
                        ? isZh
                          ? '当前'
                          : 'now'
                        : formatAgo(row.lastSeenMs, nowMs, isZh)}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="sc-resume__preview">
            {chosen && (
              isPeeking ? (
                <div>
                  <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--sc-ink)' }}>
                    {chosen.name}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--sc-ink4)', marginTop: 3, marginBottom: 12 }}>
                    {isZh ? '选择要单独唤回的应用或网页' : 'What return brings back'}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {chosen.places.map((pl, pIdx) => (
                      <button
                        key={`${pl.kind}-${pl.label}-${pIdx}`}
                        type="button"
                        className="sc-resume__place-btn"
                        data-active={peekIndex === pIdx ? 'true' : 'false'}
                        onMouseMove={(e) => {
                          if (peekIndex !== pIdx && pointerReallyMoved(e)) {
                            setPeekIndex(pIdx);
                          }
                        }}
                        onClick={() => executeResume(chosen, pIdx)}
                      >
                        <ThreadMark
                          iconRelPath={pl.appIcon}
                          colorIndex={chosen.colorIndex}
                          name={pl.label}
                          size={18}
                          isDark={isDark}
                        />
                        <span
                          style={{
                            flex: 1,
                            fontSize: 12.5,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {pl.label}
                        </span>
                        {pl.kind === 'site' ? (
                          <Globe size={12} style={{ color: 'var(--sc-ink5)', flexShrink: 0 }} />
                        ) : (
                          <Monitor size={12} style={{ color: 'var(--sc-ink5)', flexShrink: 0 }} />
                        )}
                        <span className="sc-mono" style={{ fontSize: 11, color: 'var(--sc-ink5)' }}>
                          {formatSimpleDuration(pl.durationMs)}
                        </span>
                        <ArrowUpRight size={12} style={{ color: 'var(--sc-ink5)', flexShrink: 0 }} />
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div key={chosen.threadKey} className="sc-insp__body">
                  <div className="sc-resume__shot-wrap">
                    <SimpleShot
                      frame={chosen.preview}
                      fullRes
                      useWindowCrop
                      boxAspect={508 / 294}
                      placeholderText={chosen.name}
                    />
                  </div>
                  <div style={{ marginTop: 14 }}>
                    <div
                      style={{
                        fontSize: 15,
                        fontWeight: 500,
                        color: 'var(--sc-ink)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {chosen.name}
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        marginTop: 4,
                        fontSize: 12,
                        color: 'var(--sc-ink4)',
                      }}
                    >
                      {chosen.leftOff && (
                        <>
                          <span
                            style={{
                              color: 'var(--sc-ink3)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {chosen.leftOff}
                          </span>
                          <span style={{ color: 'var(--sc-ink5)' }}>·</span>
                        </>
                      )}
                      <span className="sc-mono" style={{ flexShrink: 0 }}>
                        {formatAgo(chosen.lastSeenMs, nowMs, isZh)}
                      </span>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        marginTop: 8,
                        fontSize: 11.5,
                        color: 'var(--sc-ink4)',
                      }}
                    >
                      {chosen.places.slice(0, 5).map((pl, idx) => (
                        <ThreadMark
                          key={`${pl.label}-${idx}`}
                          iconRelPath={pl.appIcon}
                          colorIndex={chosen.colorIndex}
                          name={pl.label}
                          size={15}
                          isDark={isDark}
                        />
                      ))}
                      <span>{summarizePlaces(chosen, isZh)}</span>
                    </div>
                  </div>
                </div>
              )
            )}
          </div>
        </div>

        {/* 34px 键位提示底栏 */}
        <div className="sc-resume__footer">
          {note ? (
            <span style={{ color: 'var(--sc-ink4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {note}
            </span>
          ) : isPeeking ? (
            <>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                {isZh ? '打开此项' : 'Open'} <span className="sc-kbd">↩</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                {isZh ? '返回预览' : 'Back'} <span className="sc-kbd">Esc</span>
              </span>
            </>
          ) : (
            <>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                {isZh ? '一键唤回' : 'Resume'} <span className="sc-kbd">↩</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                {isZh ? '查看应用与站点' : 'Places'} <span className="sc-kbd">Tab</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                {isZh ? '关闭' : 'Close'} <span className="sc-kbd">Esc</span>
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
