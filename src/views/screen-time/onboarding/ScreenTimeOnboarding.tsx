// Liquid-Glass 风格屏幕时间与记忆首次引导（复用便签欢迎引导视觉与膨胀转场架构）：
// - 指针柔光玻璃高光跟随（零 React 重渲染）+ 欢迎页三帧迷你屏幕时间轴微视差；
// - 选择瓷砖采用 Framer Motion layoutId 共享选中框在选项间弹簧滑移；
// - 覆盖首次全部关键设置：记录方式、省空间有损 WebP 画质/间隔/空闲识字、实景涂黑预览与 4 项隐私/提醒开关；
// - 点击「进入屏幕时间」后居中玻璃卡平滑膨胀铺满并化开，无缝过渡到真实工作台，支持在主设置随时重开。

import './screen-time-onboarding.css';

import { AnimatePresence, motion } from 'framer-motion';
import {
  EyeOff,
  HardDrive,
  Image as ImageIcon,
  Lock,
  Minimize2,
  Search,
  ShieldCheck,
  Sparkles,
  WifiOff,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { shortcutLabel } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import { Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { useScreenTime } from '../useScreenTimeState';
import {
  applyOnboardingDraftToSettings,
  buildOnboardingSteps,
  createInitialOnboardingDraft,
  hasCompletedScreenTimeOnboarding,
  type ScreenTimeOnbDraft,
  type ScreenTimeOnbQuality,
} from './screenTimeOnboardingModel';

const STEP_EASE = [0.22, 1, 0.36, 1] as const;
const RING_SPRING = { type: 'spring' as const, stiffness: 520, damping: 36, mass: 0.78 };
const QUALITY_ORDER: ScreenTimeOnbQuality[] = ['compact', 'high', 'lossless'];

export function ScreenTimeOnboarding() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();

  const [step, setStep] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const [draft, setDraft] = useState<ScreenTimeOnbDraft>(() =>
    createInitialOnboardingDraft(useSettingsStore.getState().settings?.screenRecord, {
      isReplay: hasCompletedScreenTimeOnboarding(),
    }),
  );
  const [expanding, setExpanding] = useState(false);

  const steps = useMemo(() => buildOnboardingSteps(draft.mode), [draft.mode]);
  const stepIndex = Math.min(step, steps.length - 1);
  const stepId = steps[stepIndex]!;

  const cardRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const finishTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (st.onboardingOpen) {
      setStep(0);
      setDir(1);
      setExpanding(false);
      setDraft(
        createInitialOnboardingDraft(useSettingsStore.getState().settings?.screenRecord, {
          isReplay: hasCompletedScreenTimeOnboarding(),
        }),
      );
    }
  }, [st.onboardingOpen]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      if (finishTimerRef.current !== null) window.clearTimeout(finishTimerRef.current);
    };
  }, []);

  // 零重渲染的指针玻璃反光与欢迎页三帧微视差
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
    (applyChoices: boolean) => {
      if (expanding) return;
      setExpanding(true);

      if (applyChoices) {
        void useSettingsStore
          .getState()
          .update((d) => {
            applyOnboardingDraftToSettings(d.screenRecord, draft);
          })
          .then(() => {
            if (draft.mode === 'memory') {
              return screenRecord.setPaused(false).catch(() => undefined);
            }
            return undefined;
          })
          .catch(notify.error);
      }

      if (finishTimerRef.current !== null) window.clearTimeout(finishTimerRef.current);
      finishTimerRef.current = window.setTimeout(() => {
        finishTimerRef.current = null;
        st.completeOnboarding();
        setExpanding(false);
      }, 400);
    },
    [draft, expanding, st],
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
      finishAndExpand(true);
    }
  }, [expanding, finishAndExpand, stepIndex, steps.length]);

  const goBack = useCallback(() => {
    if (expanding || stepIndex <= 0) return;
    setDir(-1);
    setStep(stepIndex - 1);
  }, [expanding, stepIndex]);

  // 键盘流转：Enter 继续/完成，左右键切换瓷砖，Esc 跳过（不改动现有设置）
  useEffect(() => {
    if (!st.onboardingOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || expanding) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finishAndExpand(false);
        return;
      }
      if (e.key === 'Enter') {
        const active = document.activeElement as HTMLElement | null;
        if (
          active?.getAttribute('role') === 'switch' ||
          active?.classList.contains('st-onb-skip') ||
          active?.classList.contains('st-onb-back') ||
          active?.classList.contains('st-onb-dot')
        ) {
          return;
        }
        e.preventDefault();
        goNext();
        return;
      }
      if (stepId === 'mode' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        setDraft((prev) => ({
          ...prev,
          mode: prev.mode === 'memory' ? 'usage_only' : 'memory',
        }));
      } else if (stepId === 'capture' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        setDraft((prev) => {
          const idx = QUALITY_ORDER.indexOf(prev.qualityTier);
          const next = QUALITY_ORDER[(idx + delta + QUALITY_ORDER.length) % QUALITY_ORDER.length]!;
          return { ...prev, qualityTier: next };
        });
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [expanding, finishAndExpand, goNext, st.onboardingOpen, stepId]);

  const isLastStep = stepIndex === steps.length - 1;
  const ctaLabel = isLastStep
    ? isZh
      ? '进入屏幕时间'
      : 'Get Started'
    : isZh
      ? '继续'
      : 'Continue';

  const qualityCaption =
    draft.qualityTier === 'compact'
      ? isZh
        ? '最长边 1920px 有损 WebP，单张约 60–130 KB；键鼠空闲时自动在后台识字并涂黑敏感区域，一动就停并释放内存。'
        : '1920px lossy WebP (~60–130 KB); auto-indexes when idle and pauses immediately when you return.'
      : draft.qualityTier === 'high'
        ? isZh
          ? '保留屏幕原生分辨率的高画质有损 WebP，细节更锐利，单张约 180–320 KB。'
          : 'Native resolution high-quality lossy WebP (~180–320 KB/frame).'
        : isZh
          ? '保留无损原图，单张约 1–4 MB，占用硬盘较多；随时可在「存储」页一键转为省空间格式。'
          : 'Native lossless originals (~1–4 MB/frame). You can recompress anytime from Storage.';

  return (
    <AnimatePresence>
      {st.onboardingOpen && (
        <motion.div
          className={`st-onb-overlay${expanding ? ' is-expanding' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label={isZh ? '屏幕时间与记忆首次引导' : 'Screen Time Onboarding'}
          initial={{ opacity: 0 }}
          animate={{ opacity: expanding ? 0 : 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: expanding ? 0.34 : 0.24, ease: STEP_EASE }}
        >
          {/* 柔和氛围散景光斑 */}
          <div className="st-onb-bokeh" aria-hidden="true">
            <span className="st-onb-orb st-onb-orb--accent" />
            <span className="st-onb-orb st-onb-orb--mint" />
            <span className="st-onb-orb st-onb-orb--amber" />
          </div>

          {/* 居中磨砂液态玻璃主卡 → 终章点击后平滑膨胀铺满全画布 */}
          <motion.div
            ref={cardRef}
            className="st-onb-card"
            onPointerMove={handleCardPointerMove}
            onPointerLeave={handleCardPointerLeave}
            initial={{ opacity: 0, scale: 0.94, y: 12 }}
            animate={
              expanding
                ? {
                    opacity: 0,
                    scale: 1.52,
                    y: 0,
                    borderRadius: 0,
                  }
                : { opacity: 1, scale: 1, y: 0, borderRadius: 22 }
            }
            exit={{ opacity: 0, scale: 1.12 }}
            transition={
              expanding
                ? { duration: 0.4, ease: [0.22, 1, 0.36, 1] }
                : {
                    scale: { type: 'spring', stiffness: 420, damping: 32 },
                    y: { type: 'spring', stiffness: 420, damping: 32 },
                    opacity: { duration: 0.2 },
                  }
            }
          >
            {/* 指针跟随液态玻璃镜面反光层 */}
            <span className="st-onb-sheen" aria-hidden="true" />

            {/* 顶部可点击胶囊进度点 + 跳过 */}
            <header className="st-onb-top">
              <div className="st-onb-dots" role="tablist">
                {steps.map((id, i) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={i === stepIndex}
                    aria-label={isZh ? `第 ${i + 1} 步` : `Step ${i + 1}`}
                    className={`st-onb-dot${i === stepIndex ? ' is-active' : i < stepIndex ? ' is-passed' : ''}`}
                    onClick={() => jumpToStep(i)}
                  />
                ))}
              </div>
              <button
                type="button"
                className="st-onb-skip"
                onClick={() => finishAndExpand(false)}
              >
                {isZh ? '跳过' : 'Skip'}
              </button>
            </header>

            {/* 中央渐进内容区 */}
            <div className={`st-onb-body${expanding ? ' is-fading' : ''}`}>
              <AnimatePresence mode="wait" custom={dir}>
                {stepId === 'welcome' && (
                  <motion.div
                    key="st-onb-welcome"
                    className="st-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    {/* 响应指针微视差的三帧屏幕记忆徽标 */}
                    <div className="st-onb-emblem" aria-hidden="true">
                      <span className="st-onb-frame-card st-onb-frame-card--left" />
                      <span className="st-onb-frame-card st-onb-frame-card--right" />
                      <span className="st-onb-frame-card st-onb-frame-card--center">
                        <span className="st-onb-frame-card__dots">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span className="st-onb-frame-card__lines">
                          <i />
                          <i />
                        </span>
                      </span>
                      <span className="st-onb-emblem__bar">
                        <i style={{ width: '44%', background: 'var(--cn-accent)' }} />
                        <i style={{ width: '30%', background: '#34c759' }} />
                        <i style={{ width: '22%', background: '#f59e0b' }} />
                      </span>
                    </div>

                    <h1 className="st-onb-title">
                      {isZh ? '欢迎使用屏幕时间与记忆' : 'Welcome to Screen Time'}
                    </h1>
                    <p className="st-onb-sub">
                      {isZh
                        ? '记录每天的应用节奏与关键画面，让你随时找回刚看过的网页、文档与灵感。花半分钟选好隐私与存储偏好即可开始。'
                        : 'Track your daily app rhythm and revisit key moments anytime. Take a moment to pick your privacy and storage preferences.'}
                    </p>

                    <div className="st-onb-trust-row">
                      <span className="st-onb-trust-pill">
                        <WifiOff size={12} />
                        <span>{isZh ? '100% 本机存储' : '100% Local'}</span>
                      </span>
                      <span className="st-onb-trust-pill">
                        <ShieldCheck size={12} />
                        <span>{isZh ? '敏感信息自动涂黑' : 'Auto-Redacted'}</span>
                      </span>
                      <span className="st-onb-trust-pill">
                        <EyeOff size={12} />
                        <span>{isZh ? '随时暂停与清空' : 'Pause Anytime'}</span>
                      </span>
                    </div>
                  </motion.div>
                )}

                {stepId === 'mode' && (
                  <motion.div
                    key="st-onb-mode"
                    className="st-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    <h1 className="st-onb-title">
                      {isZh ? '选择你的记录方式' : 'Choose how to record'}
                    </h1>
                    <p className="st-onb-sub">
                      {isZh
                        ? '之后随时可以在侧栏底栏一键暂停，或在「设置 → 屏幕时间」里切换。'
                        : 'You can pause anytime from the sidebar dock or change this in Settings.'}
                    </p>

                    <div className="st-onb-tiles" role="radiogroup">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={draft.mode === 'memory'}
                        className={`st-onb-tile${draft.mode === 'memory' ? ' is-selected' : ''}`}
                        onClick={() => setDraft((p) => ({ ...p, mode: 'memory' }))}
                      >
                        {draft.mode === 'memory' && (
                          <motion.span
                            layoutId="st-onb-mode-ring"
                            className="st-onb-tile__ring"
                            transition={RING_SPRING}
                          />
                        )}
                        <span className="st-onb-mini-memory" aria-hidden="true">
                          <span className="st-onb-mini-memory__cards">
                            <i />
                            <i />
                            <i />
                          </span>
                          <span className="st-onb-mini-memory__bar">
                            <i style={{ width: '48%', background: 'var(--cn-accent)' }} />
                            <i style={{ width: '32%', background: '#34c759' }} />
                            <i style={{ width: '16%', background: '#f59e0b' }} />
                          </span>
                        </span>
                        <span className="st-onb-tile__head">
                          <span className="st-onb-tile__name">
                            {isZh ? '时长 + 画面记忆' : 'Usage + Memory'}
                          </span>
                          <span className="st-onb-tile__tag is-accent">
                            {isZh ? '推荐 · 完整体验' : 'Recommended'}
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        role="radio"
                        aria-checked={draft.mode === 'usage_only'}
                        className={`st-onb-tile${draft.mode === 'usage_only' ? ' is-selected' : ''}`}
                        onClick={() => setDraft((p) => ({ ...p, mode: 'usage_only' }))}
                      >
                        {draft.mode === 'usage_only' && (
                          <motion.span
                            layoutId="st-onb-mode-ring"
                            className="st-onb-tile__ring"
                            transition={RING_SPRING}
                          />
                        )}
                        <span className="st-onb-mini-usage" aria-hidden="true">
                          <i style={{ width: '88%', background: 'var(--cn-accent)' }} />
                          <i style={{ width: '62%', background: '#34c759' }} />
                          <i style={{ width: '38%', background: '#f59e0b' }} />
                        </span>
                        <span className="st-onb-tile__head">
                          <span className="st-onb-tile__name">
                            {isZh ? '仅统计应用时长' : 'Usage Only'}
                          </span>
                          <span className="st-onb-tile__tag">
                            {isZh ? '零截屏 · 极省空间' : 'No screenshots'}
                          </span>
                        </span>
                      </button>
                    </div>

                    <AnimatePresence mode="wait">
                      <motion.p
                        key={draft.mode}
                        className="st-onb-caption"
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: 0.16, ease: STEP_EASE }}
                      >
                        {draft.mode === 'memory'
                          ? isZh
                            ? '统计专注时长，并按间隔保存变化画面；静止自动去重，支持全文搜索与时间轴回放。'
                            : 'Tracks focus time and saves changed frames with static dedupe for instant visual search.'
                          : isZh
                            ? '仅记录前台应用停留时长、心流节律与日历统计，完全不保存任何屏幕截图。'
                            : 'Records foreground app durations, focus stages, and calendar stats without taking screenshots.'}
                      </motion.p>
                    </AnimatePresence>
                  </motion.div>
                )}

                {stepId === 'capture' && (
                  <motion.div
                    key="st-onb-capture"
                    className="st-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    <h1 className="st-onb-title">
                      {isZh ? '画质与空闲识字' : 'Quality & Idle Indexing'}
                    </h1>
                    <p className="st-onb-sub">
                      {isZh
                        ? '采用有损 WebP 省空间格式与独立缩略图管线，翻阅数千张历史截图也丝滑低内存。'
                        : 'Lossy WebP and disk-backed thumbnails keep browsing smooth and memory light.'}
                    </p>

                    <div className="st-onb-tiles is-three" role="radiogroup">
                      {(
                        [
                          { id: 'compact', name: isZh ? '省空间' : 'Compact', size: '~100 KB', tag: isZh ? '推荐' : 'Default', icon: Minimize2 },
                          { id: 'high', name: isZh ? '高清' : 'High', size: '~250 KB', tag: isZh ? '原生像素' : 'Native', icon: ImageIcon },
                          { id: 'lossless', name: isZh ? '无损原图' : 'Lossless', size: '1–4 MB', tag: isZh ? '体积较大' : 'Large', icon: Sparkles },
                        ] as const
                      ).map((opt) => {
                        const selected = draft.qualityTier === opt.id;
                        const Icon = opt.icon;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className={`st-onb-tile is-compact${selected ? ' is-selected' : ''}`}
                            onClick={() => setDraft((p) => ({ ...p, qualityTier: opt.id }))}
                          >
                            {selected && (
                              <motion.span
                                layoutId="st-onb-quality-ring"
                                className="st-onb-tile__ring"
                                transition={RING_SPRING}
                              />
                            )}
                            <span className="st-onb-q-ico" aria-hidden="true">
                              <Icon size={15} strokeWidth={1.8} />
                            </span>
                            <span className="st-onb-tile__name">{opt.name}</span>
                            <span className="st-onb-q-size">{opt.size}</span>
                            <span className={`st-onb-tile__tag${opt.id === 'compact' ? ' is-accent' : ''}`}>
                              {opt.tag}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="st-onb-inline-opts">
                      <div className="st-onb-opt-row">
                        <span className="st-onb-opt-label">{isZh ? '截屏间隔' : 'Interval'}</span>
                        <div className="st-onb-pills" role="group">
                          {[
                            { v: 3, l: isZh ? '3秒' : '3s' },
                            { v: 5, l: isZh ? '5秒' : '5s' },
                            { v: 10, l: isZh ? '10秒' : '10s' },
                            { v: 30, l: isZh ? '30秒' : '30s' },
                          ].map((o) => (
                            <button
                              key={o.v}
                              type="button"
                              aria-pressed={draft.captureIntervalSecs === o.v}
                              className={`st-onb-pill${draft.captureIntervalSecs === o.v ? ' is-on' : ''}`}
                              onClick={() => setDraft((p) => ({ ...p, captureIntervalSecs: o.v }))}
                            >
                              {o.l}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="st-onb-opt-row">
                        <span className="st-onb-opt-label">{isZh ? '空闲自动识字' : 'Idle OCR'}</span>
                        <div className="st-onb-pills" role="group">
                          {[
                            { v: 60, l: isZh ? '1分钟' : '1m' },
                            { v: 120, l: isZh ? '2分钟' : '2m' },
                            { v: 300, l: isZh ? '5分钟' : '5m' },
                            { v: 0, l: isZh ? '手动' : 'Manual' },
                          ].map((o) => (
                            <button
                              key={o.v}
                              type="button"
                              aria-pressed={draft.idleOcrAfterSecs === o.v}
                              className={`st-onb-pill${draft.idleOcrAfterSecs === o.v ? ' is-on' : ''}`}
                              onClick={() => setDraft((p) => ({ ...p, idleOcrAfterSecs: o.v }))}
                            >
                              {o.l}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    <AnimatePresence mode="wait">
                      <motion.p
                        key={draft.qualityTier}
                        className="st-onb-caption"
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: 0.16, ease: STEP_EASE }}
                      >
                        {qualityCaption}
                      </motion.p>
                    </AnimatePresence>
                  </motion.div>
                )}

                {stepId === 'privacy' && (
                  <motion.div
                    key="st-onb-privacy"
                    className="st-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    <h1 className="st-onb-title">
                      {isZh ? '隐私与提醒开关' : 'Privacy & Alerts'}
                    </h1>
                    <p className="st-onb-sub">
                      {isZh
                        ? '这些开关决定哪些内容会被跳过或涂黑，后续随时可在主设置中微调。'
                        : 'Control what gets skipped or redacted locally. Change anytime in Settings.'}
                    </p>

                    {/* 实景局部涂黑实时演示条 */}
                    <div className="st-onb-redact-strip" aria-hidden="true">
                      <span className="st-onb-redact-strip__lbl">
                        <Lock size={12} />
                        <span>{isZh ? '密钥 / 银行卡区域' : 'API Key / Card'}</span>
                      </span>
                      {draft.autoRedactSensitive ? (
                        <span className="st-onb-redact-bar" />
                      ) : (
                        <span className="st-onb-redact-plain">sk-live-4242••••</span>
                      )}
                    </div>

                    <div className="st-onb-switches">
                      <div className="st-onb-switch-row">
                        <div className="st-onb-switch-row__info">
                          <strong>{isZh ? '跳过隐私窗口与密码软件' : 'Skip private windows & password managers'}</strong>
                          <span>
                            {isZh
                              ? '无痕浏览器与密码管理器自动忽略，不记录标题也不截屏'
                              : 'Incognito windows and password managers are skipped cleanly'}
                          </span>
                        </div>
                        <Switch
                          checked={draft.skipPrivateWindows}
                          onChange={(v) => setDraft((p) => ({ ...p, skipPrivateWindows: v }))}
                          label={isZh ? '跳过隐私窗口与密码软件' : 'Skip private windows'}
                        />
                      </div>

                      <div className="st-onb-switch-row">
                        <div className="st-onb-switch-row__info">
                          <strong>{isZh ? '画面内敏感信息自动涂黑' : 'Auto-redact sensitive regions'}</strong>
                          <span>
                            {isZh
                              ? '本地识字检测到银行卡号、API 密钥、Token 与明文口令时自动涂黑原图与缩略图'
                              : 'Locally blacks out card numbers, API keys, tokens, and labeled plaintext secrets'}
                          </span>
                        </div>
                        <Switch
                          checked={draft.autoRedactSensitive}
                          onChange={(v) => setDraft((p) => ({ ...p, autoRedactSensitive: v }))}
                          label={isZh ? '画面内敏感信息自动涂黑' : 'Auto-redact sensitive info'}
                        />
                      </div>

                      <div className="st-onb-switch-row">
                        <div className="st-onb-switch-row__info">
                          <strong>{isZh ? '允许 AI 助手检索本机记忆' : 'Allow AI Assistant on local memory'}</strong>
                          <span>
                            {isZh
                              ? '仅在你主动提问时，将已脱敏的相关线索发往你配置的模型'
                              : 'Only sends redacted matched clues when you explicitly ask'}
                          </span>
                        </div>
                        <Switch
                          checked={draft.allowAiAssistant}
                          onChange={(v) => setDraft((p) => ({ ...p, allowAiAssistant: v }))}
                          label={isZh ? '允许 AI 助手检索本机记忆' : 'Allow AI Assistant'}
                        />
                      </div>

                      <div className="st-onb-switch-row">
                        <div className="st-onb-switch-row__info">
                          <strong>{isZh ? '灵动岛专注与分心提醒' : 'Dynamic Island focus nudges'}</strong>
                          <span>
                            {isZh
                              ? '长时间专注或刷视频分心时在屏幕顶部灵动岛轻柔提示'
                              : 'Subtle status updates in Dynamic Island during deep focus or drift'}
                          </span>
                        </div>
                        <Switch
                          checked={draft.islandSync}
                          onChange={(v) => setDraft((p) => ({ ...p, islandSync: v }))}
                          label={isZh ? '灵动岛专注与分心提醒' : 'Dynamic Island nudges'}
                        />
                      </div>
                    </div>
                  </motion.div>
                )}

                {stepId === 'tips' && (
                  <motion.div
                    key="st-onb-tips"
                    className="st-onb-pane"
                    initial={{ opacity: 0, y: dir * 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: dir * -10 }}
                    transition={{ duration: 0.24, ease: STEP_EASE }}
                  >
                    <h1 className="st-onb-title">
                      {isZh ? '一切就绪，顺手好用' : 'All set to explore'}
                    </h1>
                    <p className="st-onb-sub">
                      {isZh
                        ? '记住这三处高频入口，平时几乎不用额外打理；本引导随时可在「设置 → 屏幕时间」重新打开。'
                        : 'Three handy entry points to know. You can replay this guide anytime in Settings → Screen Time.'}
                    </p>

                    <ul className="st-onb-tips">
                      {[
                        {
                          icon: Search,
                          badge: shortcutLabel('Ctrl+K'),
                          text: isZh
                            ? '任意界面一键聚合搜索剪贴板、截图库、识字记录、便签与屏幕记忆'
                            : 'Search clipboard, screenshots, OCR, notes, and screen memory from anywhere',
                        },
                        {
                          icon: EyeOff,
                          badge: null,
                          text: isZh
                            ? '侧栏底栏与顶栏随时一键模糊防窥或暂停记录，共享屏幕更安心'
                            : 'Blur sensitive previews or pause recording in one click when screen-sharing',
                        },
                        {
                          icon: HardDrive,
                          badge: null,
                          text: isZh
                            ? '「存储」页可自定义保存目录、查看识字队列，或将历史大图一键转省空间'
                            : 'Change capture folder, inspect OCR queue, or compact legacy originals in Storage',
                        },
                      ].map((row, idx) => {
                        const Icon = row.icon;
                        return (
                          <motion.li
                            key={idx}
                            className="st-onb-tip"
                            initial={{ opacity: 0, y: 8 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{
                              duration: 0.24,
                              delay: 0.06 + idx * 0.065,
                              ease: STEP_EASE,
                            }}
                          >
                            <span className="st-onb-tip__ico">
                              <Icon size={13.5} strokeWidth={2} />
                            </span>
                            <span className="st-onb-tip__text">{row.text}</span>
                            {row.badge && <kbd className="st-onb-tip__kbd">{row.badge}</kbd>}
                          </motion.li>
                        );
                      })}
                    </ul>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* 底部强调色药丸主按钮 + 轻柔返回 */}
            <footer className={`st-onb-foot${expanding ? ' is-fading' : ''}`}>
              <button
                type="button"
                className={`st-onb-cta${isLastStep ? ' is-final' : ''}`}
                onClick={goNext}
              >
                <span>{ctaLabel}</span>
              </button>
              <div className="st-onb-back-slot">
                {stepIndex > 0 && (
                  <button type="button" className="st-onb-back" onClick={goBack}>
                    {isZh ? '上一步' : 'Back'}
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
