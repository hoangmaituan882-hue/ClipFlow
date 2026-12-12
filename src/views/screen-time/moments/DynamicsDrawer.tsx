// ScreenMemo 右侧全高动态详情抽屉（Drawer）
// 版权说明：信息架构与交互规范适配自 ScreenMemoDesktop (AGPL-3.0-only, woijfwefw/ScreenMemoDesktop)。

import { useQuery } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronUp,
  Clock,
  GitMerge,
  Image as ImageIcon,
  Layers,
  MessageSquareText,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { screenRecord } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import type { DynamicsBatchStatus, DynamicsSegmentRow, SrFrameItem } from '@/lib/types';

import { fallbackColorForName } from '../format';
import {
  categoryLabel,
  computeAppShares,
  durLabel,
  fmtHm,
  fmtHms,
  framesLabel,
  isRiskyAction,
  keyActionLabel,
  parseEventVM,
  segStateOf,
  splitStreamPreview,
} from './dynamicsModel';

interface DynamicsDrawerProps {
  seg: DynamicsSegmentRow;
  index: number;
  total: number;
  batch: DynamicsBatchStatus | null;
  aiReady: boolean;
  canForceMerge: boolean;
  isZh: boolean;
  onClose: () => void;
  onStep: (delta: -1 | 1) => void;
  onSummarize: (seg: DynamicsSegmentRow) => void;
  onForceMerge: (seg: DynamicsSegmentRow) => void;
  onDelete: (seg: DynamicsSegmentRow) => void;
  onAskAi: (seg: DynamicsSegmentRow) => void;
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
}

const ENTITY_LABELS_ZH: Record<string, string> = {
  project: '项目',
  file: '文件',
  url: '网页',
  person: '人物',
  tool: '工具',
  topic: '主题',
};

export function DynamicsDrawer({
  seg,
  index,
  total,
  batch,
  aiReady,
  canForceMerge,
  isZh,
  onClose,
  onStep,
  onSummarize,
  onForceMerge,
  onDelete,
  onAskAi,
  onOpenLightbox,
}: DynamicsDrawerProps) {
  const [confirmDel, setConfirmDel] = useState(false);
  const [activeOrigIdx, setActiveOrigIdx] = useState<number>(0);

  useEffect(() => {
    setConfirmDel(false);
    setActiveOrigIdx(0);
  }, [seg.id]);

  // 键盘导航：Esc 关闭抽屉，↑ / ↓ 切换相邻段
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowUp' && index > 0) {
        e.preventDefault();
        onStep(-1);
      } else if (e.key === 'ArrowDown' && index + 1 < total) {
        e.preventDefault();
        onStep(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, onClose, onStep, total]);

  const { data: allFrames = seg.samples } = useQuery({
    queryKey: ['sr-dyn-frames', seg.id, seg.frameCount],
    queryFn: () => screenRecord.dynamicsFrames(seg.id),
    initialData: seg.samples,
    staleTime: 15_000,
  });

  const state = segStateOf(seg, batch);
  const vm = useMemo(() => (state === 'done' || state === 'merging' ? parseEventVM(seg) : null), [seg, state]);
  const shares = useMemo(() => computeAppShares(seg), [seg]);
  const liveStream = state === 'running' ? splitStreamPreview(batch?.streamingText) : null;
  const busy = Boolean(batch?.running);

  const openFrameAt = (frameId?: number) => {
    if (!onOpenLightbox) return;
    const pool = allFrames.length > 0 ? allFrames : seg.samples;
    if (pool.length === 0) return;
    const idx = frameId ? Math.max(0, pool.findIndex((f) => f.id === frameId)) : 0;
    onOpenLightbox(pool, idx);
  };

  return (
    <aside className="st-dy-drawer" id="dy-drawer" aria-label={isZh ? '动态详情' : 'Moment details'}>
      {/* 顶部粘性工具栏 */}
      <header className="st-dy-drawer__head">
        <div className="st-dy-drawer__time">
          <Clock size={13} strokeWidth={1.8} />
          <strong className="cn-numeric">
            {fmtHm(seg.startMs)} – {fmtHm(seg.endMs)}
          </strong>
          <span className="st-dy-drawer__meta-sep">·</span>
          <span>{durLabel(seg.startMs, seg.endMs, isZh)}</span>
        </div>

        <div className="st-dy-drawer__nav">
          <button
            type="button"
            className="st-pill-btn st-dy-ask-pill"
            onClick={() => onAskAi(seg)}
            title={isZh ? '带入此段上下文向 AI 助手提问' : 'Ask AI Assistant about this segment'}
          >
            <MessageSquareText size={13} strokeWidth={1.8} />
            <span>{isZh ? '问 AI' : 'Ask AI'}</span>
          </button>

          <span className="st-dy-drawer__pager cn-numeric">
            {index + 1} / {total}
          </span>
          <button
            type="button"
            className="st-icon-btn"
            style={{ width: 26, height: 26 }}
            disabled={index <= 0}
            aria-label={isZh ? '上一段' : 'Previous'}
            onClick={() => onStep(-1)}
          >
            <ChevronUp size={15} />
          </button>
          <button
            type="button"
            className="st-icon-btn"
            style={{ width: 26, height: 26 }}
            disabled={index + 1 >= total}
            aria-label={isZh ? '下一段' : 'Next'}
            onClick={() => onStep(1)}
          >
            <ChevronDown size={15} />
          </button>
          <button
            type="button"
            className="st-icon-btn"
            style={{ width: 26, height: 26 }}
            aria-label={isZh ? '关闭详情' : 'Close'}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>
      </header>

      {/* 可滚动正文 */}
      <div className="st-dy-drawer__body">
        {/* 标题与状态摘要 */}
        {vm ? (
          <section className="st-dy-drawer__sec">
            <h3 className="st-dy-drawer__title st-sensitive">{vm.title}</h3>
            {vm.categories.length > 0 && (
              <div className="st-dy-drawer__tags">
                {vm.categories.map((cat) => (
                  <span key={cat} className="st-dy-tag">
                    {categoryLabel(cat, isZh)}
                  </span>
                ))}
                {seg.merged && (
                  <span className="st-dy-tag is-merge">
                    <GitMerge size={11} />
                    <span>
                      {isZh
                        ? `${seg.mergeForced ? '强制合并' : '合并'} ${Math.max(2, vm.originals.length)} 段`
                        : `Merged ${Math.max(2, vm.originals.length)}`}
                    </span>
                  </span>
                )}
              </div>
            )}
            <div className="st-dy-drawer__narrative st-sensitive">
              {vm.narrative.map((p, i) => (
                <p key={i}>{p}</p>
              ))}
            </div>
          </section>
        ) : liveStream ? (
          <section className="st-dy-drawer__sec">
            <div className="st-dy-state-pill is-run">
              <Sparkles size={12} />
              <span>{isZh ? '正在流式归纳…' : 'Summarizing…'}</span>
            </div>
            <h3 className="st-dy-drawer__title">{liveStream.title || (isZh ? '归纳中' : 'Summarizing')}</h3>
            <p className="st-dy-drawer__stream">
              {liveStream.body || (isZh ? '模型正在阅读这段时间的截图与窗口活动…' : 'Analyzing screenshots and activity…')}
              <span className="st-dy-caret" aria-hidden="true" />
            </p>
          </section>
        ) : (
          <section className="st-dy-drawer__sec">
            <div className={`st-dy-state-pill ${state === 'failed' ? 'is-fail' : 'is-pend'}`}>
              <span>
                {state === 'failed'
                  ? isZh
                    ? '归纳失败'
                    : 'Failed'
                  : state === 'queued'
                    ? isZh
                      ? '排队等待归纳'
                      : 'Queued'
                    : isZh
                      ? '待归纳'
                      : 'Pending'}
              </span>
              <span>·</span>
              <span className="cn-numeric">
                {seg.frameCount > 0 ? framesLabel(seg.frameCount, isZh) : durLabel(seg.startMs, seg.endMs, isZh)}
              </span>
            </div>
            {state === 'failed' && seg.error && (
              <p className="st-dy-drawer__err">{seg.error}</p>
            )}
            {aiReady && !busy && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="st-dy-primary-btn"
                  onClick={() => onSummarize(seg)}
                >
                  <Sparkles size={13} />
                  <span>{state === 'failed' ? (isZh ? '重新归纳这一段' : 'Retry segment') : isZh ? '立即归纳这一段' : 'Summarize now'}</span>
                </button>
              </div>
            )}
          </section>
        )}

        {/* 应用占比 */}
        {shares.length > 0 && (
          <section className="st-dy-drawer__sec">
            <h4 className="st-dy-drawer__label">{isZh ? '应用分布' : 'Apps'}</h4>
            <div className="st-dy-drawer__apps">
              {shares.map((sh) => {
                const src = assetUrl(sh.iconRelPath);
                return (
                  <div key={sh.exeKey} className="st-dy-drawer__app-chip">
                    <span
                      className="st-dy-app-ico"
                      style={{ background: src ? 'transparent' : sh.dominantColor || fallbackColorForName(sh.displayName) }}
                    >
                      {src ? <img src={src} alt="" decoding="async" /> : sh.displayName.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="st-sensitive">{sh.displayName}</span>
                    <span className="cn-numeric st-dy-drawer__pct">{sh.pct}%</span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 敏感操作 */}
        {vm && vm.flags.length > 0 && (
          <section className="st-dy-drawer__sec">
            <h4 className="st-dy-drawer__label">
              <ShieldAlert size={13} style={{ color: 'var(--st-distract)' }} />
              <span>{isZh ? '敏感操作' : 'Sensitive Actions'}</span>
            </h4>
            <div className="st-dy-drawer__flags">
              {vm.flags.map((f, idx) => (
                <div
                  key={idx}
                  className={`st-dy-drawer__flag${isRiskyAction(f.type) ? ' is-risky' : ''}`}
                >
                  <div className="st-dy-drawer__flag-head">
                    <strong>{keyActionLabel(f.type, isZh)}</strong>
                    {f.app && <span>{f.app}</span>}
                    {f.timeMs !== null && <span className="cn-numeric">{fmtHm(f.timeMs)}</span>}
                  </div>
                  <p className="st-sensitive">{f.detail}</p>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 记下的要点 */}
        {vm && vm.notes.length > 0 && (
          <section className="st-dy-drawer__sec">
            <h4 className="st-dy-drawer__label">{isZh ? '记下的' : 'Notes'}</h4>
            <ul className="st-dy-drawer__notes st-sensitive">
              {vm.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </section>
        )}

        {/* 涉及实体 */}
        {vm && vm.entities.length > 0 && (
          <section className="st-dy-drawer__sec">
            <h4 className="st-dy-drawer__label">{isZh ? '涉及' : 'Entities'}</h4>
            <div className="st-dy-drawer__entities st-sensitive">
              {vm.entities.map((e, i) => (
                <span key={`${e.name}-${i}`} className="st-dy-entity" title={e.note}>
                  <em>{isZh ? ENTITY_LABELS_ZH[e.type] ?? e.type : e.type}</em>
                  <span>{e.name}</span>
                </span>
              ))}
            </div>
          </section>
        )}

        {/* 经过（步骤时间轴） */}
        {vm && vm.steps.length > 0 && (
          <section className="st-dy-drawer__sec">
            <h4 className="st-dy-drawer__label">
              {isZh ? `经过 · ${vm.steps.length} 步` : `Timeline · ${vm.steps.length} steps`}
            </h4>
            <ol className="st-dy-drawer__steps">
              {vm.steps.map((step, i) => (
                <li
                  key={i}
                  className={`st-dy-drawer__step${step.highlight ? ' is-hl' : ''}`}
                >
                  <div className="st-dy-drawer__step-head">
                    <time className="cn-numeric">{fmtHm(step.startMs)}</time>
                    <strong className="st-sensitive">{step.label}</strong>
                    {step.frameIds[0] && onOpenLightbox && (
                      <button
                        type="button"
                        className="st-dy-link-btn"
                        onClick={() => openFrameAt(step.frameIds[0])}
                      >
                        <ImageIcon size={11} />
                        <span>{isZh ? '看图' : 'Frame'}</span>
                      </button>
                    )}
                  </div>
                  {step.detail && <p className="st-sensitive">{step.detail}</p>}
                </li>
              ))}
            </ol>
          </section>
        )}

        {/* 窗口 / 网页 */}
        {seg.titles.length > 0 && (
          <section className="st-dy-drawer__sec">
            <h4 className="st-dy-drawer__label">{isZh ? '窗口与网页' : 'Windows & Pages'}</h4>
            <ul className="st-dy-drawer__wins st-sensitive">
              {seg.titles.slice(0, 8).map((item, i) => (
                <li key={`${item.title}-${i}`}>
                  <span className="cn-truncate">{item.title}</span>
                  {item.domain && <em className="st-dy-drawer__domain">{item.domain}</em>}
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 合并原始段回溯 + 强制合并入口 */}
        {vm && vm.originals.length > 0 && (
          <section className="st-dy-drawer__sec">
            <h4 className="st-dy-drawer__label">
              <Layers size={13} />
              <span>{isZh ? `由 ${vm.originals.length} 段合并而来` : `Merged from ${vm.originals.length} segments`}</span>
            </h4>
            {seg.mergeDecisionReason && (
              <p className="st-dy-drawer__merge-reason">{seg.mergeDecisionReason}</p>
            )}
            <div className="st-dy-drawer__orig-tabs">
              {vm.originals.map((o, idx) => (
                <button
                  key={idx}
                  type="button"
                  className={`st-dy-orig-tab cn-numeric${activeOrigIdx === idx ? ' is-on' : ''}`}
                  onClick={() => setActiveOrigIdx(idx)}
                >
                  {fmtHm(o.startMs)}
                </button>
              ))}
            </div>
            {vm.originals[activeOrigIdx] && (
              <div className="st-dy-drawer__orig-card st-sensitive">
                <div className="st-dy-drawer__orig-head">
                  <strong>{vm.originals[activeOrigIdx]?.title}</strong>
                  <span className="cn-numeric">
                    {fmtHm(vm.originals[activeOrigIdx]!.startMs)} – {fmtHm(vm.originals[activeOrigIdx]!.endMs)}
                  </span>
                </div>
                <p>{vm.originals[activeOrigIdx]?.summary}</p>
              </div>
            )}
          </section>
        )}

        {/* 全部截图缩略图网格 */}
        {allFrames.length > 0 && (
          <section className="st-dy-drawer__sec">
            <h4 className="st-dy-drawer__label">
              <ImageIcon size={13} />
              <span>{isZh ? `全部截图 · ${allFrames.length} 张` : `Screenshots · ${allFrames.length}`}</span>
            </h4>
            <div className="st-dy-drawer__gallery">
              {allFrames.slice(0, 36).map((f, idx) => {
                const src = assetUrl(f.relPath);
                return (
                  <button
                    key={f.id}
                    type="button"
                    className="st-dy-drawer__shot"
                    onClick={() => onOpenLightbox?.(allFrames, idx)}
                    title={`${fmtHms(f.tsMs)} · ${f.appName}`}
                  >
                    {src && <img src={src} alt="" loading="lazy" decoding="async" className="st-sensitive" />}
                    <span className="cn-numeric">{fmtHm(f.tsMs)}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {/* 底部元信息与操作栏 */}
      <footer className="st-dy-drawer__foot">
        <div className="st-dy-drawer__model cn-truncate">
          {seg.aiModel ? (
            <span className="cn-numeric">
              {seg.aiProvider ? `${seg.aiProvider} · ` : ''}
              {seg.aiModel}
              {seg.usage.elapsedMs > 0 ? ` · ${(seg.usage.elapsedMs / 1000).toFixed(1)}s` : ''}
            </span>
          ) : (
            <span>{isZh ? '尚未经 AI 归纳' : 'Not summarized yet'}</span>
          )}
        </div>

        <div className="st-dy-drawer__actions">
          {state === 'done' && canForceMerge && aiReady && !busy && (
            <button
              type="button"
              className="st-pill-btn"
              onClick={() => onForceMerge(seg)}
              title={isZh ? '将本段强制并入紧邻的前一段已归纳事件' : 'Force merge into previous segment'}
            >
              <GitMerge size={12} />
              <span>{isZh ? '合并到上段' : 'Merge prev'}</span>
            </button>
          )}
          {aiReady && !busy && (
            <button
              type="button"
              className="st-pill-btn"
              onClick={() => onSummarize(seg)}
            >
              <RotateCcw size={12} />
              <span>{isZh ? '重新归纳' : 'Re-run'}</span>
            </button>
          )}
          {confirmDel ? (
            <span className="st-dy-confirm">
              <button
                type="button"
                className="st-pill-btn st-dy-danger-btn"
                onClick={() => onDelete(seg)}
              >
                {isZh ? '确认删除' : 'Confirm'}
              </button>
              <button
                type="button"
                className="st-pill-btn"
                onClick={() => setConfirmDel(false)}
              >
                {isZh ? '取消' : 'Cancel'}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 28, height: 28 }}
              aria-label={isZh ? '删除这一段' : 'Delete segment'}
              onClick={() => setConfirmDel(true)}
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </footer>
    </aside>
  );
}
