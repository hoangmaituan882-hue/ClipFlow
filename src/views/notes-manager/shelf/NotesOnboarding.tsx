// Liquid-Glass 风格便签欢迎引导界面（深度精雕版）：
// - 指针柔光玻璃高光跟随（零 React 重渲染）+ 欢迎页三本迷你精装本微视差；
// - 选择瓷砖采用 Framer Motion layoutId 共享蓝光选中框在选项间弹簧滑移；
// - 起步书架瓷砖内置可扇开迷你三色漆面本预览；边缘停靠支持右 / 左 / 底三边实时微缩桌面预览；
// - 点击「开始书写」后居中玻璃卡平滑膨胀铺满并化开，无缝过渡到真实精装书架。

import { AnimatePresence, motion } from 'framer-motion';
import { Command, Layers, Plus, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { isMac } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import type { NoteDockEdge, NoteManagerLayout } from '@/lib/types';

import { useNotesShelf } from './useNotesShelfState';

type ShelfChoice = 'starter' | 'blank';
type StepId = 'welcome' | 'layout' | 'shelf' | 'dock' | 'tips';
const DOCK_EDGES: NoteDockEdge[] = ['right', 'left', 'bottom'];

const STEP_EASE = [0.22, 1, 0.36, 1] as const;
const RING_SPRING = { type: 'spring' as const, stiffness: 520, damping: 36, mass: 0.78 };

export function NotesOnboarding() {
  const { t } = useTranslation();
  const shelf = useNotesShelf();
  const settings = useSettingsStore((s) => s.settings);
  const mod = isMac ? '⌘' : 'Ctrl+';

  const [step, setStep] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const [layoutChoice, setLayoutChoice] = useState<NoteManagerLayout>(() =>
    settings?.notes?.managerLayout === 'classic' ? 'classic' : 'shelf',
  );
  const [shelfChoice, setShelfChoice] = useState<ShelfChoice>('starter');
  const [dockChoice, setDockChoice] = useState<NoteDockEdge>(() => {
    const raw = settings?.notes?.dockEdge;
    return raw === 'left' || raw === 'bottom' ? raw : 'right';
  });
  const [expanding, setExpanding] = useState(false);

  const steps = useMemo<StepId[]>(
    () =>
      layoutChoice === 'classic'
        ? ['welcome', 'layout', 'dock']
        : ['welcome', 'layout', 'shelf', 'dock', 'tips'],
    [layoutChoice],
  );
  const stepIndex = Math.min(step, steps.length - 1);
  const stepId = steps[stepIndex]!;

  const cardRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const finishTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (shelf.onboardingOpen) {
      setStep(0);
      setDir(1);
      setExpanding(false);
      const curNotes = useSettingsStore.getState().settings?.notes;
      setLayoutChoice(curNotes?.managerLayout === 'classic' ? 'classic' : 'shelf');
      const raw = curNotes?.dockEdge;
      setDockChoice(raw === 'left' || raw === 'bottom' ? raw : 'right');
    }
  }, [shelf.onboardingOpen]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      if (finishTimerRef.current !== null) window.clearTimeout(finishTimerRef.current);
    };
  }, []);

  // 零重渲染的指针玻璃反光与三本封面微视差
  const handleCardPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = cardRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const nx = (x / Math.max(1, rect.width) - 0.5) * 2;
    const ny = (y / Math.max(1, rect.height) - 0.5) * 2;
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      el.style.setProperty('--mx', `${Math.round(x)}px`);
      el.style.setProperty('--my', `${Math.round(y)}px`);
      el.style.setProperty('--px', (nx * 5).toFixed(2));
      el.style.setProperty('--py', (ny * 4).toFixed(2));
    });
  }, []);

  const handleCardPointerLeave = useCallback(() => {
    const el = cardRef.current;
    if (!el) return;
    el.style.setProperty('--px', '0');
    el.style.setProperty('--py', '0');
  }, []);

  const finishAndExpand = useCallback(
    async (applyChoices: boolean) => {
      if (expanding) return;
      setExpanding(true);

      if (applyChoices) {
        if (layoutChoice === 'shelf' && shelfChoice === 'starter' && shelf.folders.length === 0) {
          void shelf.createStarterFolders();
        }
        const curEdge = settings?.notes?.dockEdge ?? 'right';
        if (curEdge !== dockChoice) {
          void useSettingsStore.getState().update((d) => {
            d.notes.dockEdge = dockChoice;
          });
        }
      }

      if (finishTimerRef.current !== null) window.clearTimeout(finishTimerRef.current);
      finishTimerRef.current = window.setTimeout(() => {
        finishTimerRef.current = null;
        if (applyChoices) {
          const curLayout = useSettingsStore.getState().settings?.notes?.managerLayout ?? 'shelf';
          if (curLayout !== layoutChoice) {
            void useSettingsStore.getState().update((d) => {
              d.notes.managerLayout = layoutChoice;
            });
          }
        }
        shelf.completeOnboarding();
        setExpanding(false);
      }, 420);
    },
    [dockChoice, expanding, layoutChoice, settings?.notes?.dockEdge, shelf, shelfChoice],
  );

  const jumpToStep = useCallback(
    (target: number) => {
      if (expanding || target === stepIndex || target < 0 || target >= steps.length) return;
      setDir(target > stepIndex ? 1 : -1);
      setStep(target);
    },
    [expanding, stepIndex, steps.length],
  );

  const goNext = useCallback(() => {
    if (expanding) return;
    if (stepIndex < steps.length - 1) {
      setDir(1);
      setStep(stepIndex + 1);
    } else {
      void finishAndExpand(true);
    }
  }, [expanding, finishAndExpand, stepIndex, steps.length]);

  const goBack = useCallback(() => {
    if (expanding || stepIndex <= 0) return;
    setDir(-1);
    setStep(stepIndex - 1);
  }, [expanding, stepIndex]);

  // 键盘流转：Enter 继续 / 完成，左右键切换瓷砖，Esc 跳过
  useEffect(() => {
    if (!shelf.onboardingOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || expanding) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        void finishAndExpand(false);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        goNext();
        return;
      }
      if (stepId === 'layout' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        setLayoutChoice((c) => (c === 'shelf' ? 'classic' : 'shelf'));
      } else if (stepId === 'shelf' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        setShelfChoice((c) => (c === 'starter' ? 'blank' : 'starter'));
      } else if (stepId === 'dock' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        setDockChoice((cur) => {
          const idx = DOCK_EDGES.indexOf(cur);
          return DOCK_EDGES[(idx + delta + DOCK_EDGES.length) % DOCK_EDGES.length]!;
        });
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [expanding, finishAndExpand, goNext, shelf.onboardingOpen, stepId]);

  const isLastStep = stepIndex === steps.length - 1;
  const ctaLabel = isLastStep
    ? t('notes.shelf.onboarding.startWriting')
    : t('notes.shelf.onboarding.continue');

  const dockCaption =
    dockChoice === 'right'
      ? t('notes.shelf.onboarding.dockRightDesc')
      : dockChoice === 'left'
        ? t('notes.shelf.onboarding.dockLeftDesc')
        : t('notes.shelf.onboarding.dockBottomDesc');

  return (
    <AnimatePresence>
      {shelf.onboardingOpen && (
        <motion.div
          className={`ns-onb-overlay${expanding ? ' is-expanding' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label={t('notes.shelf.onboarding.welcomeTitle')}
          initial={{ opacity: 0 }}
          animate={{ opacity: expanding ? 0 : 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: expanding ? 0.36 : 0.24, ease: STEP_EASE }}
        >
          {/* 柔和氛围散景光斑 */}
          <div className="ns-onb-bokeh" aria-hidden="true">
            <span className="ns-onb-orb ns-onb-orb--coral" />
            <span className="ns-onb-orb ns-onb-orb--blue" />
            <span className="ns-onb-orb ns-onb-orb--gold" />
          </div>

          {/* 居中磨砂液态玻璃主卡 → 点击「开始书写」时平滑向外膨胀铺满全画布！ */}
          <motion.div
            ref={cardRef}
            className="ns-onb-card"
            onPointerMove={handleCardPointerMove}
            onPointerLeave={handleCardPointerLeave}
            initial={{ opacity: 0, scale: 0.94, y: 12 }}
            animate={
              expanding
                ? {
                    opacity: 0,
                    scale: 1.55,
                    y: 0,
                    borderRadius: 0,
                  }
                : { opacity: 1, scale: 1, y: 0, borderRadius: 22 }
            }
            exit={{ opacity: 0, scale: 1.15 }}
            transition={
              expanding
                ? { duration: 0.42, ease: [0.22, 1, 0.36, 1] }
                : {
                    scale: { type: 'spring', stiffness: 420, damping: 32 },
                    y: { type: 'spring', stiffness: 420, damping: 32 },
                    opacity: { duration: 0.2 },
                  }
            }
          >
            {/* 指针跟随的极柔液态玻璃镜面反光层 */}
            <span className="ns-onb-sheen" aria-hidden="true" />

            {/* 顶部可点击胶囊进度点 + 跳过 */}
            <header className="ns-onb-top">
              <div className="ns-onb-dots" role="tablist">
                {steps.map((id, i) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={i === stepIndex}
                    aria-label={t('notes.shelf.onboarding.stepJump', { step: i + 1 })}
                    className={`ns-onb-dot${i === stepIndex ? ' is-active' : i < stepIndex ? ' is-passed' : ''}`}
                    onClick={() => jumpToStep(i)}
                  />
                ))}
              </div>
              <button
                type="button"
                className="ns-onb-skip"
                onClick={() => void finishAndExpand(false)}
              >
                {t('notes.shelf.onboarding.skip')}
              </button>
            </header>

            {/* 中央渐进内容区 */}
            <div className={`ns-onb-body${expanding ? ' is-fading' : ''}`}>
              <AnimatePresence mode="wait" custom={dir}>
                {stepId === 'welcome' && (
                  <motion.div
                    key="step-welcome"
                    className="ns-onb-pane ns-onb-pane--center"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    {/* 响应指针微视差的三本扇形迷你漆面本徽标 */}
                    <div className="ns-onb-emblem" aria-hidden="true">
                      <span className="ns-onb-mini-book ns-onb-mini-book--left" />
                      <span className="ns-onb-mini-book ns-onb-mini-book--right" />
                      <span className="ns-onb-mini-book ns-onb-mini-book--center">
                        <span className="ns-onb-mini-book__pages" />
                      </span>
                    </div>
                    <h1 className="ns-onb-title">{t('notes.shelf.onboarding.welcomeTitle')}</h1>
                    <p className="ns-onb-sub">{t('notes.shelf.onboarding.welcomeSub')}</p>
                  </motion.div>
                )}

                {stepId === 'layout' && (
                  <motion.div
                    key="step-layout"
                    className="ns-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    <h1 className="ns-onb-title">{t('notes.shelf.onboarding.layoutTitle')}</h1>
                    <p className="ns-onb-sub">{t('notes.shelf.onboarding.layoutSub')}</p>

                    <div className="ns-onb-tiles" role="radiogroup">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={layoutChoice === 'shelf'}
                        className={`ns-onb-tile${layoutChoice === 'shelf' ? ' is-selected' : ''}`}
                        onClick={() => setLayoutChoice('shelf')}
                      >
                        {layoutChoice === 'shelf' && (
                          <motion.span
                            layoutId="ns-onb-layout-ring"
                            className="ns-onb-tile__ring"
                            transition={RING_SPRING}
                          />
                        )}
                        <span className="ns-onb-mini-shelf" aria-hidden="true">
                          <span className="ns-onb-ms-book is-c1" />
                          <span className="ns-onb-ms-book is-c2" />
                          <span className="ns-onb-ms-book is-c3" />
                        </span>
                        <span className="ns-onb-tile__head">
                          <span className="ns-onb-tile__name">
                            {t('notes.shelf.onboarding.layoutShelf')}
                          </span>
                          <span className="ns-onb-tile__tag is-full">
                            {t('notes.shelf.onboarding.layoutShelfTag')}
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        role="radio"
                        aria-checked={layoutChoice === 'classic'}
                        className={`ns-onb-tile${layoutChoice === 'classic' ? ' is-selected' : ''}`}
                        onClick={() => setLayoutChoice('classic')}
                      >
                        {layoutChoice === 'classic' && (
                          <motion.span
                            layoutId="ns-onb-layout-ring"
                            className="ns-onb-tile__ring"
                            transition={RING_SPRING}
                          />
                        )}
                        <span className="ns-onb-mini-classic" aria-hidden="true">
                          <span className="ns-onb-mc-list">
                            <i className="is-active" />
                            <i />
                            <i />
                          </span>
                          <span className="ns-onb-mc-editor">
                            <i className="is-title" />
                            <i />
                            <i className="is-short" />
                          </span>
                        </span>
                        <span className="ns-onb-tile__head">
                          <span className="ns-onb-tile__name">
                            {t('notes.shelf.onboarding.layoutClassic')}
                          </span>
                          <span className="ns-onb-tile__tag">
                            {t('notes.shelf.onboarding.layoutClassicTag')}
                          </span>
                        </span>
                      </button>
                    </div>

                    <AnimatePresence mode="wait">
                      <motion.p
                        key={layoutChoice}
                        className="ns-onb-caption"
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: 0.16, ease: STEP_EASE }}
                      >
                        {layoutChoice === 'shelf'
                          ? t('notes.shelf.onboarding.layoutShelfDesc')
                          : t('notes.shelf.onboarding.layoutClassicDesc')}
                      </motion.p>
                    </AnimatePresence>
                  </motion.div>
                )}

                {stepId === 'shelf' && (
                  <motion.div
                    key="step-shelf"
                    className="ns-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    <h1 className="ns-onb-title">{t('notes.shelf.onboarding.shelfTitle')}</h1>
                    <p className="ns-onb-sub">{t('notes.shelf.onboarding.shelfSub')}</p>

                    <div className="ns-onb-tiles" role="radiogroup">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={shelfChoice === 'starter'}
                        className={`ns-onb-tile${shelfChoice === 'starter' ? ' is-selected' : ''}`}
                        onClick={() => setShelfChoice('starter')}
                      >
                        {shelfChoice === 'starter' && (
                          <motion.span
                            layoutId="ns-onb-shelf-ring"
                            className="ns-onb-tile__ring"
                            transition={RING_SPRING}
                          />
                        )}
                        <span className="ns-onb-mini-shelf" aria-hidden="true">
                          <span className="ns-onb-ms-book is-c1" />
                          <span className="ns-onb-ms-book is-c2" />
                          <span className="ns-onb-ms-book is-c3" />
                        </span>
                        <span className="ns-onb-tile__name">
                          {t('notes.shelf.onboarding.shelfStarter')}
                        </span>
                      </button>

                      <button
                        type="button"
                        role="radio"
                        aria-checked={shelfChoice === 'blank'}
                        className={`ns-onb-tile${shelfChoice === 'blank' ? ' is-selected' : ''}`}
                        onClick={() => setShelfChoice('blank')}
                      >
                        {shelfChoice === 'blank' && (
                          <motion.span
                            layoutId="ns-onb-shelf-ring"
                            className="ns-onb-tile__ring"
                            transition={RING_SPRING}
                          />
                        )}
                        <span className="ns-onb-mini-blank" aria-hidden="true">
                          <Plus size={16} strokeWidth={2} />
                        </span>
                        <span className="ns-onb-tile__name">
                          {t('notes.shelf.onboarding.shelfBlank')}
                        </span>
                      </button>
                    </div>

                    <AnimatePresence mode="wait">
                      <motion.p
                        key={shelfChoice}
                        className="ns-onb-caption"
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: 0.16, ease: STEP_EASE }}
                      >
                        {shelfChoice === 'starter'
                          ? t('notes.shelf.onboarding.shelfStarterDesc')
                          : t('notes.shelf.onboarding.shelfBlankDesc')}
                      </motion.p>
                    </AnimatePresence>
                  </motion.div>
                )}

                {stepId === 'dock' && (
                  <motion.div
                    key="step-dock"
                    className="ns-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    <h1 className="ns-onb-title">{t('notes.shelf.onboarding.dockTitle')}</h1>
                    <p className="ns-onb-sub">{t('notes.shelf.onboarding.dockSub')}</p>

                    <div className="ns-onb-tiles is-three" role="radiogroup">
                      {(
                        [
                          { id: 'right', label: t('notes.shelf.onboarding.dockRight') },
                          { id: 'left', label: t('notes.shelf.onboarding.dockLeft') },
                          { id: 'bottom', label: t('notes.shelf.onboarding.dockBottom') },
                        ] as { id: NoteDockEdge; label: string }[]
                      ).map((opt) => {
                        const selected = dockChoice === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className={`ns-onb-tile is-compact${selected ? ' is-selected' : ''}`}
                            onClick={() => setDockChoice(opt.id)}
                          >
                            {selected && (
                              <motion.span
                                layoutId="ns-onb-dock-ring"
                                className="ns-onb-tile__ring"
                                transition={RING_SPRING}
                              />
                            )}
                            {/* 实时微缩桌面屏幕停靠动画预览 */}
                            <span
                              className={`ns-onb-screen is-edge-${opt.id}`}
                              aria-hidden="true"
                            >
                              <span className="ns-onb-screen__pills">
                                <i className="is-coral" />
                                <i className="is-blue" />
                                <i className="is-gold" />
                              </span>
                            </span>
                            <span className="ns-onb-tile__name">{opt.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    <AnimatePresence mode="wait">
                      <motion.p
                        key={dockChoice}
                        className="ns-onb-caption"
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: 0.16, ease: STEP_EASE }}
                      >
                        {dockCaption}
                      </motion.p>
                    </AnimatePresence>
                  </motion.div>
                )}

                {stepId === 'tips' && (
                  <motion.div
                    key="step-tips"
                    className="ns-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    <h1 className="ns-onb-title">{t('notes.shelf.onboarding.tipsTitle')}</h1>
                    <p className="ns-onb-sub">{t('notes.shelf.onboarding.tipsSub')}</p>

                    <ul className="ns-onb-tips">
                      {[
                        {
                          icon: Sparkles,
                          badge: '/  @',
                          text: t('notes.shelf.onboarding.tip1'),
                        },
                        {
                          icon: Layers,
                          badge: null,
                          text: t('notes.shelf.onboarding.tip2'),
                        },
                        {
                          icon: Command,
                          badge: `${mod}O`,
                          text: t('notes.shelf.onboarding.tip3', { mod }),
                        },
                      ].map((row, idx) => {
                        const Icon = row.icon;
                        return (
                          <motion.li
                            key={idx}
                            className="ns-onb-tip"
                            initial={{ opacity: 0, y: 8 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{
                              duration: 0.24,
                              delay: 0.06 + idx * 0.065,
                              ease: STEP_EASE,
                            }}
                          >
                            <span className="ns-onb-tip__ico">
                              <Icon size={13.5} strokeWidth={2} />
                            </span>
                            <span className="ns-onb-tip__text">{row.text}</span>
                            {row.badge && <kbd className="ns-onb-tip__kbd">{row.badge}</kbd>}
                          </motion.li>
                        );
                      })}
                    </ul>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* 底部亮蓝药丸主按钮 + 轻柔返回 */}
            <footer className={`ns-onb-foot${expanding ? ' is-fading' : ''}`}>
              <button
                type="button"
                className={`ns-onb-cta${isLastStep ? ' is-final' : ''}`}
                onClick={goNext}
              >
                <span>{ctaLabel}</span>
              </button>
              <div className="ns-onb-back-slot">
                {stepIndex > 0 && (
                  <button type="button" className="ns-onb-back" onClick={goBack}>
                    {t('notes.shelf.onboarding.back')}
                  </button>
                )}
              </div>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
