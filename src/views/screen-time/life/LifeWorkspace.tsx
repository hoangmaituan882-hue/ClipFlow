// LUCI 风格「Life · 本机日常手记」页面：
// - 衬线标题 × 无衬线数据排版对比 + 「由 AI / 本地引擎整理」来源徽章 + 悬浮「Life · 本机文件夹」纯文本浮窗
// - 专注每日编辑风手记时间线 + 日程/重点胶囊 + LUCI 24 刻度活动条 + 右侧 Markdown 阅读/编辑抽屉
//   （项目档案已在侧栏项目与活动明细管理，隐私脱敏已统一归入主设置 → 屏幕时间）

import '../styles/life-base.css';
import '../styles/life-extra.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Calendar,
  Edit3,
  Eye,
  FileText,
  FolderOpen,
  Loader2,
  RefreshCw,
  Save,
  Sparkles,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import type { LifeDayRow, LifeFileContent } from '@/lib/types';
import { confirmDialog, notify } from '@/ui/overlays';

import { formatClock, formatDuration, formatRelativeAgo, todayDayKey } from '../format';
import { fmtSize } from '../storage/storageModel';
import { useScreenTime } from '../useScreenTimeState';

/** 跨页签卸载保活的未保存手记草稿表：切出 Life 页再切回时自动恢复，避免静默丢稿（Important 5）。 */
const unsavedLifeDrafts = new Map<string, string>();
let lastOpenLifeState: { file: LifeFileContent; dayKey: string | null } | null = null;

function formatDayShort(dayKey: string, lang: string): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  if (lang.startsWith('zh')) {
    const wd = dt.toLocaleDateString('zh-CN', { weekday: 'short' });
    return `${m}月${d}日 ${wd}`;
  }
  return dt.toLocaleDateString(lang, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** 轻量安全 Markdown 阅读器（零 innerHTML，衬线叙事 + 无衬线要点）。 */
function LifeMarkdownPreview({ content }: { content: string }) {
  const cleaned = useMemo(() => {
    const norm = content.replace(/\r\n?/g, '\n');
    if (norm.startsWith('---\n')) {
      const idx = norm.indexOf('\n---', 4);
      if (idx > 0) return norm.slice(idx + 4).trim();
    }
    return norm.trim();
  }, [content]);

  const lines = useMemo(() => cleaned.split('\n'), [cleaned]);

  return (
    <div className="st-life-md">
      {lines.map((raw, i) => {
        const t = raw.trim();
        if (!t) return <div key={i} style={{ height: 6 }} />;
        if (t.startsWith('# ')) {
          return (
            <h2 key={i} className="st-life-md__h1">
              {t.slice(2)}
            </h2>
          );
        }
        if (t.startsWith('## ')) {
          return (
            <h3 key={i} className="st-life-md__h2">
              {t.slice(3)}
            </h3>
          );
        }
        if (t.startsWith('### ')) {
          return (
            <h4 key={i} className="st-life-md__h3">
              {t.slice(4)}
            </h4>
          );
        }
        if (/^[-*•]\s+/.test(t)) {
          return (
            <div key={i} className="st-life-md__li">
              <span className="st-life-md__dot" />
              <span>{t.replace(/^[-*•]\s+/, '')}</span>
            </div>
          );
        }
        return (
          <p key={i} className="st-life-md__p">
            {t}
          </p>
        );
      })}
    </div>
  );
}

export function LifeWorkspace() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();

  const [folderOpen, setFolderOpen] = useState(false);
  const [generatingDay, setGeneratingDay] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<LifeFileContent | null>(() => lastOpenLifeState?.file ?? null);
  const [activeDayKey, setActiveDayKey] = useState<string | null>(() => lastOpenLifeState?.dayKey ?? null);
  const [editMode, setEditMode] = useState(() =>
    Boolean(lastOpenLifeState && unsavedLifeDrafts.has(lastOpenLifeState.file.relPath)),
  );
  const [draft, setDraft] = useState(() => {
    if (!lastOpenLifeState) return '';
    return unsavedLifeDrafts.get(lastOpenLifeState.file.relPath) ?? lastOpenLifeState.file.content;
  });
  const [saving, setSaving] = useState(false);

  const folderWrapRef = useRef<HTMLDivElement | null>(null);
  const draftRevRef = useRef(0);
  const drawerBusy = saving || generatingDay !== null;

  const { data: overview, isLoading } = useQuery({
    queryKey: ['sr-life-overview'],
    queryFn: () => screenRecord.lifeOverview(30),
  });

  // 点击外部或 Esc 关闭「Life · 本机」文件浮窗
  useEffect(() => {
    if (!folderOpen) return;
    const onDown = (e: MouseEvent) => {
      if (folderWrapRef.current && !folderWrapRef.current.contains(e.target as Node)) {
        setFolderOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        if (document.querySelector('[role="dialog"]')) return;
        e.preventDefault();
        e.stopPropagation();
        setFolderOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [folderOpen]);

  const isDirty = Boolean(activeFile && draft !== activeFile.content);

  // 实时同步未保存草稿与当前打开文件，离开 Life 页再回来时自动恢复草稿（Important 5）
  useEffect(() => {
    if (activeFile) {
      lastOpenLifeState = { file: activeFile, dayKey: activeDayKey };
      if (draft !== activeFile.content) {
        unsavedLifeDrafts.set(activeFile.relPath, draft);
      } else {
        unsavedLifeDrafts.delete(activeFile.relPath);
      }
    } else {
      lastOpenLifeState = null;
    }
  }, [activeDayKey, activeFile, draft]);

  const confirmDiscardDraft = async (): Promise<boolean> => {
    if (!isDirty) return true;
    const ok = await confirmDialog({
      title: isZh ? '放弃未保存的手记修改？' : 'Discard unsaved journal changes?',
      body: isZh
        ? '当前编辑的手记草稿尚未保存，切换或关闭后将丢失这些改动。'
        : 'Your current journal edits have not been saved and will be lost.',
      confirmLabel: isZh ? '放弃改动' : 'Discard',
      danger: true,
    });
    if (ok && activeFile) {
      unsavedLifeDrafts.delete(activeFile.relPath);
    }
    return ok;
  };

  // Esc 捕获阶段优先关闭右侧手记抽屉（并触发未保存草稿保护），避免直接关掉整个屏幕时间窗口（I11 / I13）
  const confirmDiscardRef = useRef(confirmDiscardDraft);
  confirmDiscardRef.current = confirmDiscardDraft;
  useEffect(() => {
    if (!activeFile || folderOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]')) return;
      e.preventDefault();
      e.stopPropagation();
      void confirmDiscardRef.current().then((ok) => {
        if (!ok) return;
        setActiveFile(null);
        setActiveDayKey(null);
      });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [activeFile, folderOpen]);

  const openFile = async (relPath: string, dayKeyHint?: string | null) => {
    if (drawerBusy) return;
    // 即使重新点击当前已打开的同一个文件，也要保护未保存草稿不被覆盖（I11）
    if (!(await confirmDiscardDraft())) return;
    const revBefore = draftRevRef.current;
    try {
      const f = await screenRecord.lifeRead(relPath);
      if (draftRevRef.current !== revBefore) return;
      const savedDraft = unsavedLifeDrafts.get(f.relPath);
      setActiveFile(f);
      setActiveDayKey(dayKeyHint ?? null);
      setDraft(savedDraft ?? f.content);
      setEditMode(savedDraft !== undefined || !f.content.trim());
      setFolderOpen(false);
    } catch (err) {
      notify.error(err);
    }
  };

  const handleGenerateDay = async (dayKey: string, hasExisting = false) => {
    if (drawerBusy) return;
    if (!(await confirmDiscardDraft())) return;
    const existingRow = overview?.days.find((d) => d.dayKey === dayKey);
    if (hasExisting || existingRow?.hasMdFile) {
      const ok = await confirmDialog({
        title: isZh ? `重新生成 ${dayKey} 手记？` : `Regenerate ${dayKey} journal?`,
        body: isZh
          ? '重新生成将覆盖现有 Markdown 文件（系统会先在本地保留一份 .md.bak 备份）。'
          : 'This will overwrite the existing Markdown file (a local .md.bak backup will be saved first).',
        confirmLabel: isZh ? '确认重新生成' : 'Regenerate',
      });
      if (!ok) return;
    }
    setGeneratingDay(dayKey);
    const revBefore = draftRevRef.current;
    try {
      const f = await screenRecord.lifeGenerate(dayKey);
      await qc.invalidateQueries({ queryKey: ['sr-life-overview'] });
      if (draftRevRef.current === revBefore) {
        setActiveFile(f);
        setActiveDayKey(dayKey);
        setDraft(f.content);
        setEditMode(false);
      }
      notify.success(
        isZh
          ? `已生成 ${dayKey} 手记并写入本地 Markdown`
          : `Generated ${dayKey} journal to local Markdown`,
      );
    } catch (err) {
      notify.error(err);
    } finally {
      setGeneratingDay(null);
    }
  };

  const handleSaveFile = async () => {
    if (!activeFile || drawerBusy) return;
    setSaving(true);
    const revBefore = draftRevRef.current;
    const contentToSave = draft;
    try {
      const saved = await screenRecord.lifeWrite(activeFile.relPath, contentToSave);
      unsavedLifeDrafts.delete(saved.relPath);
      setActiveFile(saved);
      if (draftRevRef.current === revBefore) {
        setDraft(saved.content);
        setEditMode(false);
      }
      await qc.invalidateQueries({ queryKey: ['sr-life-overview'] });
      if (activeFile.relPath === 'Memory.md') {
        await qc.invalidateQueries({ queryKey: ['sr-memory-md'] });
      }
      notify.success(isZh ? `已原子保存 ${saved.relPath}` : `Saved ${saved.relPath}`);
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  const handleOpenRow = async (row: LifeDayRow) => {
    if (row.hasMdFile) {
      await openFile(row.mdRelPath, row.dayKey);
    } else {
      await handleGenerateDay(row.dayKey);
    }
  };

  const today = todayDayKey();
  const hasDrawer = activeFile !== null;

  return (
    <div className={`st-life-shell${hasDrawer ? ' has-drawer' : ''}`}>
      {/* 主编辑画布 */}
      <div className="st-life-main">
        {/* 顶栏：LUCI 衬线标题 + 来源徽章 + 整理今日 + 悬浮本机文件夹 */}
        <header className="st-life-head">
          <div className="st-life-head__left">
            <h1 className="st-life-title">{isZh ? 'Life · 日常手记' : 'Life'}</h1>
            <p className="st-life-sub cn-numeric">
              {isZh
                ? `已写入 ${overview?.daysWritten ?? 0} 天手记 · 近 ${overview?.totalRecordedDays ?? 0} 天有记录 · 所有数据仅存于本机`
                : `${overview?.daysWritten ?? 0} days written · ${overview?.totalRecordedDays ?? 0} recorded · All data stored locally`}
            </p>
          </div>

          <div className="st-life-head__right">
            {overview?.lastWrittenBy && (
              <span className="st-life-prov">
                <Sparkles size={11} className="st-life-prov__ico" />
                <span className="cn-truncate">
                  {isZh ? `由 ${overview.lastWrittenBy} 整理` : `Written by ${overview.lastWrittenBy}`}
                </span>
                {overview.lastWrittenAtMs ? (
                  <span className="cn-numeric" style={{ opacity: 0.68 }}>
                    · {formatRelativeAgo(overview.lastWrittenAtMs, isZh)}
                  </span>
                ) : null}
              </span>
            )}

            <button
              type="button"
              className="st-pill-btn st-pill-btn--primary"
              disabled={generatingDay !== null}
              onClick={() => void handleGenerateDay(today)}
            >
              {generatingDay === today ? (
                <Loader2 size={13} className="st-dy-spin" />
              ) : (
                <Sparkles size={13} />
              )}
              <span>{isZh ? '整理今日手记' : 'Distill Today'}</span>
            </button>

            <div className="st-life-folder-wrap" ref={folderWrapRef}>
              <button
                type="button"
                aria-expanded={folderOpen}
                aria-haspopup="dialog"
                className={`st-pill-btn${folderOpen ? ' st-pill-btn--primary' : ''}`}
                onClick={() => setFolderOpen((v) => !v)}
                data-tip={isZh ? '查看本机纯文本 Markdown 文件夹' : 'Inspect local plain-text folder'}
              >
                <FolderOpen size={13} />
                <span>{isZh ? '本机文件夹' : 'Life Folder'}</span>
              </button>

              {/* LUCI 招牌「Life · On this computer」悬浮本地文件浮窗 */}
              {folderOpen && (
                <div className="st-life-folder-pop" role="dialog" aria-label="Life folder">
                  <div className="st-life-folder-pop__head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <FolderOpen size={13} style={{ color: '#f59e0b' }} />
                      <strong>Life</strong>
                    </div>
                    <span className="st-life-folder-pop__tag">
                      {isZh ? '这台电脑上的纯文本' : 'On this computer'}
                    </span>
                  </div>

                  <div className="st-life-folder-pop__list">
                    {(overview?.files ?? []).length === 0 ? (
                      <div className="st-life-folder-pop__empty">
                        {isZh ? '点击「整理今日手记」生成第一份 .md' : 'Click Distill Today to write your first .md'}
                      </div>
                    ) : (
                      (overview?.files ?? []).slice(0, 12).map((f) => (
                        <button
                          key={f.relPath}
                          type="button"
                          className="st-life-folder-item"
                          onClick={() =>
                            void openFile(
                              f.relPath,
                              f.kind === 'daily'
                                ? f.relPath.replace(/^daily\//, '').replace(/\.md$/, '')
                                : null,
                            )
                          }
                        >
                          <FileText
                            size={13}
                            style={{ color: f.kind === 'memory' ? 'var(--st-flow)' : '#f59e0b', flex: 'none' }}
                          />
                          <span className="st-life-folder-item__path cn-truncate">{f.relPath}</span>
                          <span className="st-life-folder-item__meta cn-numeric">
                            {f.updatedAtMs > 0 ? formatClock(f.updatedAtMs) : fmtSize(f.bytes)}
                          </span>
                        </button>
                      ))
                    )}
                  </div>

                  <div className="st-life-folder-pop__foot">
                    <span className="cn-truncate" title={overview?.folderPath}>
                      {overview?.folderPath || 'screen_record/life'}
                    </span>
                    <button
                      type="button"
                      className="st-dy-link-btn"
                      onClick={() => void screenRecord.lifeOpenFolder().catch(notify.error)}
                    >
                      <span>{isZh ? '打开目录' : 'Reveal'}</span>
                      <ArrowUpRight size={11} />
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* 每日手记时间线 */}
        <section className="st-life-card">
            {isLoading && !overview ? (
              <div className="st-empty">
                <span className="st-empty__sub">…</span>
              </div>
            ) : (overview?.days.length ?? 0) === 0 ? (
              <div className="st-empty" style={{ padding: '42px 16px' }}>
                <Sparkles size={22} style={{ color: '#f59e0b' }} />
                <p className="st-empty__sub">
                  {isZh
                    ? '开始记录电脑活动后，这里会自动按天沉淀纯文本 Markdown 日常手记'
                    : 'Your daily plain-text Markdown journal entries will appear here automatically'}
                </p>
                <button
                  type="button"
                  className="st-pill-btn st-pill-btn--primary"
                  onClick={() => void handleGenerateDay(today)}
                >
                  <Sparkles size={13} />
                  <span>{isZh ? '立即整理今日手记' : 'Distill Today'}</span>
                </button>
              </div>
            ) : (
              <div className="st-life-list">
                {overview!.days.map((row) => {
                  const isSelected = activeDayKey === row.dayKey;
                  const isGen = generatingDay === row.dayKey;
                  return (
                    <div
                      key={row.dayKey}
                      role="button"
                      tabIndex={0}
                      className={`st-life-row${isSelected ? ' is-selected' : ''}`}
                      onClick={() => void handleOpenRow(row)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleOpenRow(row);
                        } else if (e.key === ' ') {
                          e.preventDefault();
                        }
                      }}
                      onKeyUp={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === ' ') void handleOpenRow(row);
                      }}
                    >
                      {/* 左栏：日期 + 已成文标记 */}
                      <div className="st-life-row__date">
                        <span className="cn-numeric">{formatDayShort(row.dayKey, i18n.language)}</span>
                        {row.hasMdFile ? (
                          <span className="st-life-row__md-dot" title={row.mdRelPath}>
                            <FileText size={10} />
                            <span>.md</span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="st-life-row__gen-mini"
                            disabled={isGen}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleGenerateDay(row.dayKey);
                            }}
                          >
                            {isGen ? <Loader2 size={10} className="st-dy-spin" /> : <Sparkles size={10} />}
                            <span>{isZh ? '整理' : 'Write'}</span>
                          </button>
                        )}
                      </div>

                      {/* 中栏：LUCI 衬线每日叙事 + 可点事件/日程胶囊 */}
                      <div className="st-life-row__body">
                        <p className="st-life-row__summary st-sensitive">{row.summary}</p>
                        {row.highlights.length > 0 && (
                          <div className="st-life-pills">
                            {row.highlights.map((h, idx) => (
                              <button
                                key={`${h.label}-${idx}`}
                                type="button"
                                className="st-life-pill"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  st.setDayKey(row.dayKey);
                                  st.navigate(h.kind === 'schedule' ? 'activities' : 'moments');
                                }}
                              >
                                {h.kind === 'schedule' ? (
                                  <Calendar size={11} style={{ color: 'var(--st-good)', flex: 'none' }} />
                                ) : (
                                  <Sparkles size={11} style={{ color: '#f59e0b', flex: 'none' }} />
                                )}
                                <span className="cn-truncate st-sensitive">{h.label}</span>
                                {h.timeLabel && (
                                  <span className="st-life-pill__time cn-numeric">{h.timeLabel}</span>
                                )}
                                {h.count > 0 && (
                                  <span className="st-life-pill__cnt cn-numeric">{h.count}</span>
                                )}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* 右栏：LUCI 24 刻度橙灰活动条 + 记录总时长 */}
                      <div className="st-life-row__activity">
                        <div className="st-life-ticks" aria-hidden="true">
                          {row.hourlyTicks.map((lv, hi) => (
                            <span
                              key={hi}
                              className={`st-life-tick is-lv-${lv}`}
                              title={`${String(hi).padStart(2, '0')}:00`}
                            />
                          ))}
                        </div>
                        <span className="st-life-row__dur cn-numeric">
                          {row.recordedMs > 0
                            ? isZh
                              ? `已记录 ${formatDuration(row.recordedMs)}`
                              : `${formatDuration(row.recordedMs)} recorded`
                            : isZh
                              ? '未记录'
                              : 'No activity'}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
        </section>
      </div>

      {/* 右侧 Markdown 阅读 / 编辑抽屉 */}
      {activeFile && (
        <aside className="st-life-drawer">
          <div className="st-life-drawer__head">
            <div style={{ minWidth: 0 }}>
              <div className="st-life-drawer__path cn-truncate">{activeFile.relPath}</div>
              {activeFile.writtenBy && (
                <div className="st-life-drawer__by">
                  {isZh ? `由 ${activeFile.writtenBy} 整理` : `Written by ${activeFile.writtenBy}`}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              {activeDayKey && (
                <button
                  type="button"
                  className="st-icon-btn"
                  style={{ width: 26, height: 26 }}
                  disabled={generatingDay !== null}
                  title={isZh ? '重新归纳此日手记' : 'Regenerate day journal'}
                  onClick={() => void handleGenerateDay(activeDayKey)}
                >
                  {generatingDay === activeDayKey ? (
                    <Loader2 size={13} className="st-dy-spin" />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                </button>
              )}
              <button
                type="button"
                className="st-icon-btn"
                style={{ width: 26, height: 26 }}
                title={editMode ? (isZh ? '预览模式' : 'Preview') : isZh ? '编辑 Markdown' : 'Edit Markdown'}
                onClick={() => setEditMode((v) => !v)}
              >
                {editMode ? <Eye size={13} /> : <Edit3 size={13} />}
              </button>
              <button
                type="button"
                className="st-icon-btn"
                style={{ width: 26, height: 26 }}
                aria-label="Close"
                onClick={() => {
                  void confirmDiscardDraft().then((ok) => {
                    if (!ok) return;
                    setActiveFile(null);
                    setActiveDayKey(null);
                  });
                }}
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="st-life-drawer__body">
            {editMode ? (
              <textarea
                className="st-life-editor"
                value={draft}
                disabled={drawerBusy}
                onChange={(e) => {
                  draftRevRef.current += 1;
                  setDraft(e.target.value);
                }}
                spellCheck={false}
              />
            ) : (
              <Fragment>
                <LifeMarkdownPreview content={draft} />
              </Fragment>
            )}
          </div>

          <div className="st-life-drawer__foot">
            {activeDayKey && (
              <button
                type="button"
                className="st-pill-btn"
                style={{ height: 27, fontSize: 11.5 }}
                onClick={() => {
                  st.setDayKey(activeDayKey);
                  st.setTab('overview');
                }}
              >
                <span>{isZh ? '查看当日总览' : 'Day Overview'}</span>
                <ArrowUpRight size={11} />
              </button>
            )}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              {editMode && (
                <button
                  type="button"
                  className="st-pill-btn st-pill-btn--primary"
                  style={{ height: 27, fontSize: 11.5 }}
                  disabled={saving}
                  onClick={() => void handleSaveFile()}
                >
                  <Save size={12} />
                  <span>{isZh ? '保存 .md' : 'Save .md'}</span>
                </button>
              )}
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}
