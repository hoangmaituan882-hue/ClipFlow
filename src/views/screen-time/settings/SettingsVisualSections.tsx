// 屏幕时间独立设置窗口可视化子页（严格遵循 Apple macOS HIG）：
// - 录制与画质：日耗估算条 + 画面去重 4 枚波形圆卡 + 图片格式 3 枚对比缩略图卡 + 截屏节奏刻度轨
// - 专注与灵动岛：今日专注目标进度环 × 迷你灵动岛三态实时预演台（不含昼夜拖拽窗）
// - 隐私与安全：交互式截帧脱敏/防窥沙盘 + 就地琥珀提醒条
// - 系统多轨：9 项 Pulse 轨道 3×3 微波形卡片墙（关闭即变虚线留空）
// - 快捷键：实体键帽列表

import {
  AlertTriangle,
  Eye,
  EyeOff,
  FileJson,
  HardDrive,
  Keyboard,
  Lock,
  ShieldCheck,
  Sparkles,
  Star,
} from 'lucide-react';
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord, system } from '@/lib/ipc';
import { isMac } from '@/lib/platform';
import type {
  PulseCollectConfig,
  PulseRetentionPreview,
  ScreenRecordLiveTick,
  Settings,
  SidebarSummary,
} from '@/lib/types';
import { AnimatedValue, Button, Collapsible, Segmented, Select, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { formatDuration } from '../format';
import {
  CAPTURE_INTERVAL_STEPS,
  estimateCaptureFootprint,
  formatEstMb,
  formatIntervalLabel,
  type CaptureImageFormat,
  type DedupeSensitivity,
  type MeterTone,
} from './settingsModel';

/* ───────────────────────── 通用可视化原语 ───────────────────────── */

const RING_R = 35;
const RING_C = 2 * Math.PI * RING_R;

export function SettingsRingGauge({
  pct,
  valueText,
  centerSub,
  title,
  subtitle,
  tone = 'accent',
}: {
  pct: number;
  valueText: string;
  centerSub: string;
  title: string;
  subtitle: string;
  tone?: MeterTone;
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const offset = RING_C * (1 - clamped / 100);
  const toneCls = tone === 'danger' ? 'is-danger' : tone === 'warn' ? 'is-warn' : '';
  return (
    <div className="sts-ring-item">
      <div className="sts-ring-svg-wrap" role="img" aria-label={`${title} ${valueText}`}>
        <svg className="sts-ring-svg" viewBox="0 0 88 88" aria-hidden="true">
          <circle className={`sts-ring-track ${toneCls}`} cx="44" cy="44" r={RING_R} />
          <circle
            className={`sts-ring-arc ${toneCls}`}
            cx="44"
            cy="44"
            r={RING_R}
            strokeDasharray={RING_C}
            strokeDashoffset={offset}
          />
        </svg>
        <div className="sts-ring-center">
          <strong className="cn-numeric">{valueText}</strong>
          <span>{centerSub}</span>
        </div>
      </div>
      <div className="sts-ring-meta">
        <strong>{title}</strong>
        <span className="cn-numeric">{subtitle}</span>
      </div>
    </div>
  );
}

export function SettingsAmberRow({
  message,
  action,
}: {
  message: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="sts-amber-row" role="status">
      <div className="sts-amber-row__msg">
        <AlertTriangle size={15} strokeWidth={1.75} className="sts-amber-row__ico" aria-hidden="true" />
        <span>{message}</span>
      </div>
      {action}
    </div>
  );
}

/* ───────────────────────── 1. 录制与画质 ───────────────────────── */

function DedupeGlyph({ kind }: { kind: DedupeSensitivity }) {
  switch (kind) {
    case 'off':
      return (
        <svg width="38" height="24" viewBox="0 0 38 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
          <path d="M3 16 L7 6 L11 18 L15 5 L19 19 L23 6 L27 18 L31 7 L35 15" />
        </svg>
      );
    case 'loose':
      return (
        <svg width="38" height="24" viewBox="0 0 38 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
          <path d="M3 13 C6 6, 10 6, 13 13 C16 20, 20 20, 23 12 C26 5, 31 6, 35 14" />
        </svg>
      );
    case 'balanced':
      return (
        <svg width="38" height="24" viewBox="0 0 38 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
          <path d="M3 15 C8 15, 9 7, 15 9 C20 11, 22 17, 28 11 C31 8, 33 9, 35 12" />
        </svg>
      );
    case 'strict':
      return (
        <svg width="38" height="24" viewBox="0 0 38 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
          <path d="M3 14 H14 L18 6 L22 14 H35" />
        </svg>
      );
  }
}

export function RecordingSettingsSection({
  settings,
  isRecording,
  onMutate,
  onToggleRecording,
}: {
  settings: Settings;
  isRecording: boolean;
  onMutate: (fn: (draft: Settings) => void) => void;
  onToggleRecording: () => Promise<void>;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const sr = settings.screenRecord;
  const dedupeVal = (sr.dedupeSensitivity ?? 'balanced') as DedupeSensitivity;
  const imageFormat = (sr.imageFormat ?? 'webp') as CaptureImageFormat;
  const targetSizeOn = Boolean(sr.targetSizeEnabled);
  const targetKb = sr.targetKb > 0 ? sr.targetKb : 240;

  const est = estimateCaptureFootprint({
    intervalSecs: sr.captureIntervalSecs,
    dedupe: dedupeVal,
    imageFormat,
    targetSizeEnabled: targetSizeOn,
    targetKb,
  });

  const tierTitle =
    est.tier === 'light'
      ? isZh
        ? '当前录制轻量省盘'
        : 'Light storage footprint'
      : est.tier === 'balanced'
        ? isZh
          ? '当前录制配置均衡'
          : 'Balanced capture profile'
        : isZh
          ? '高密度采集（占用较快）'
          : 'High-density capture';

  const cadenceVisualSecs = Math.max(0.9, Math.min(4.5, Math.sqrt(sr.captureIntervalSecs) * 0.85));

  const dedupeOptions: { value: DedupeSensitivity; zh: string; en: string; subZh: string; subEn: string }[] = [
    { value: 'off', zh: '关闭', en: 'Off', subZh: '每帧都存', subEn: 'Keep all' },
    { value: 'loose', zh: '宽松', en: 'Loose', subZh: '保留细变', subEn: 'Subtle' },
    { value: 'balanced', zh: '均衡', en: 'Balanced', subZh: '默认推荐', subEn: 'Default' },
    { value: 'strict', zh: '严格', en: 'Strict', subZh: '大切换才存', subEn: 'Major only' },
  ];

  const formatOptions: {
    value: CaptureImageFormat;
    zh: string;
    en: string;
    tagZh: string;
    tagEn: string;
    kb: string;
    clarityZh: string;
    clarityEn: string;
  }[] = [
    {
      value: 'webp',
      zh: 'WebP 无损',
      en: 'WebP Lossless',
      tagZh: '推荐',
      tagEn: 'Best',
      kb: '~165 KB',
      clarityZh: '原图锐利',
      clarityEn: 'Crisp lossless',
    },
    {
      value: 'jpeg',
      zh: 'JPEG 省空间',
      en: 'JPEG Compact',
      tagZh: '小体积',
      tagEn: 'Small',
      kb: '~115 KB',
      clarityZh: '轻微有损',
      clarityEn: 'Light lossy',
    },
    {
      value: 'png',
      zh: 'PNG 原图',
      en: 'PNG Original',
      tagZh: '无损',
      tagEn: 'Raw',
      kb: '~380 KB',
      clarityZh: '体积较大',
      clarityEn: 'Largest',
    },
  ];

  return (
    <>
      <header className="sts-page-head">
        <div className="sts-page-head__text">
          <h1>{isZh ? '录制与画质' : 'Recording & Quality'}</h1>
          <p className="cn-numeric">
            {isRecording
              ? isZh
                ? `引擎运行中 · 每 ${formatIntervalLabel(sr.captureIntervalSecs, true)} 采帧，按 8 小时估算约 ${formatEstMb(est.netMbPer8h)}`
                : `Recording active · Every ${formatIntervalLabel(sr.captureIntervalSecs, false)}, ~${formatEstMb(est.netMbPer8h)} per 8h`
              : isZh
                ? '屏幕截图已暂停，应用使用时长按下方开关独立控制。'
                : 'Screenshot capture is paused; app duration tracking follows the switch below.'}
          </p>
        </div>
        <Button
          variant={isRecording ? 'secondary' : 'primary'}
          size="sm"
          onClick={() => void onToggleRecording()}
        >
          {isRecording ? (isZh ? '暂停录制' : 'Pause') : isZh ? '开始录制' : 'Start'}
        </Button>
      </header>

      {/* 可视化主卡：日耗估算条 + 截屏节奏（仿图 4 顶部卡） */}
      <div className="sts-card">
        <div className="sts-meter-card">
          <div className="sts-meter-head">
            <div>
              <strong>{tierTitle}</strong>
              <span className="cn-numeric">
                {isZh
                  ? `按每日活跃 8 小时估算：约保留 ${est.keptFramesPer8h.toLocaleString()} 帧 · 单帧约 ${est.estFrameKb} KB`
                  : `Est. 8h active day: ~${est.keptFramesPer8h.toLocaleString()} frames · ~${est.estFrameKb} KB/frame`}
              </span>
            </div>
            <strong className="cn-numeric" style={{ fontSize: 18, letterSpacing: '-0.02em' }}>
              <AnimatedValue value={formatEstMb(est.netMbPer8h)} />
              <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--sts-ink-3)', marginLeft: 3 }}>
                {isZh ? '/ 8h' : '/ 8h'}
              </span>
            </strong>
          </div>

          <div className="sts-seg-bar" aria-hidden="true">
            <div
              className={`sts-seg-bar__fill ${
                est.tier === 'heavy' ? 'is-danger' : est.tier === 'balanced' ? 'is-accent' : 'is-good'
              }`}
              style={{ width: `${Math.max(8, est.keptPct)}%` }}
            />
            {est.savedPct > 0 && (
              <div className="sts-seg-bar__fill is-soft" style={{ width: `${est.savedPct}%` }} />
            )}
          </div>

          <div className="sts-seg-legend cn-numeric">
            <span className="sts-seg-legend__item">
              <i
                className="sts-seg-legend__dot"
                style={{
                  background:
                    est.tier === 'heavy'
                      ? 'var(--sts-danger)'
                      : est.tier === 'balanced'
                        ? 'var(--sts-accent)'
                        : 'var(--sts-good)',
                }}
              />
              <b>{formatEstMb(est.netMbPer8h)}</b>
              <em>{isZh ? '预计落盘体积' : 'Est. saved to disk'}</em>
            </span>
            {est.savedPct > 0 && (
              <span className="sts-seg-legend__item">
                <i
                  className="sts-seg-legend__dot"
                  style={{ background: 'color-mix(in oklab, var(--sts-accent) 42%, transparent)' }}
                />
                <b>{est.savedPct}%</b>
                <em>
                  {isZh
                    ? `画面去重预计省下 ${formatEstMb(est.savedMbPer8h)}`
                    : `Saved by dedupe (${formatEstMb(est.savedMbPer8h)})`}
                </em>
              </span>
            )}
          </div>
        </div>

        {/* 离散截屏间隔刻度轨 */}
        <div className={`sts-cadence-box${!sr.enabled ? ' is-dim' : ''}`}>
          <div className="sts-cadence-top">
            <div>
              <strong style={{ fontSize: 13.5, fontWeight: 500 }}>
                {isZh ? '截屏间隔' : 'Capture Interval'}
              </strong>
              <span style={{ display: 'block', fontSize: 12, color: 'var(--sts-ink-3)', marginTop: 1 }}>
                {isZh
                  ? '修改即时生效；单应用详情页可为特定软件单独覆盖'
                  : 'Applies immediately; can be overridden per application'}
              </span>
            </div>
            <span
              className="sts-cadence-pulse cn-numeric"
              style={{ '--cadence-dur': `${cadenceVisualSecs.toFixed(2)}s` } as CSSProperties}
            >
              <i aria-hidden="true" />
              <span>
                {isZh
                  ? `每 ${formatIntervalLabel(sr.captureIntervalSecs, true)} · 约 ${est.keptFramesPerHour} 帧/时`
                  : `Every ${formatIntervalLabel(sr.captureIntervalSecs, false)} · ~${est.keptFramesPerHour}/hr`}
              </span>
            </span>
          </div>

          <div
            className="sts-step-track"
            role="radiogroup"
            aria-label={isZh ? '截屏间隔' : 'Capture Interval'}
          >
            {CAPTURE_INTERVAL_STEPS.map((secs) => {
              const active = sr.captureIntervalSecs === secs;
              return (
                <button
                  key={secs}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-active={active}
                  disabled={!sr.enabled}
                  className="sts-step-pill cn-numeric"
                  onClick={() =>
                    onMutate((d) => {
                      d.screenRecord.captureIntervalSecs = secs;
                    })
                  }
                >
                  {secs < 60 ? `${secs}s` : `${secs / 60}m`}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 画面去重 4 枚可视圆卡（仿图 3 Voice 波形选卡） */}
      <div className="sts-group-block">
        <div className="sts-card">
          <div className="sts-visual-picker">
            <div className="sts-visual-picker__head">
              <strong>{isZh ? '画面去重' : 'Frame Deduplication'}</strong>
              <span>{isZh ? '过滤静止画面，保留有效变化' : 'Skip static screens, keep meaningful changes'}</span>
            </div>
            <div
              className="sts-orb-grid"
              role="radiogroup"
              aria-label={isZh ? '画面去重' : 'Frame Deduplication'}
            >
              {dedupeOptions.map((opt) => {
                const checked = dedupeVal === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    disabled={!sr.enabled}
                    className="sts-orb-option"
                    onClick={() =>
                      onMutate((d) => {
                        d.screenRecord.dedupeSensitivity = opt.value;
                      })
                    }
                  >
                    <span className="sts-orb-shape" aria-hidden="true">
                      <DedupeGlyph kind={opt.value} />
                    </span>
                    <span className="sts-radio-line">
                      <i className="sts-radio-dot" aria-hidden="true" />
                      <span>{isZh ? opt.zh : opt.en}</span>
                    </span>
                    <span className="sts-orb-sub">{isZh ? opt.subZh : opt.subEn}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="sts-row" style={{ borderTop: '0.5px solid var(--sts-line)' }}>
            <div className="sts-row__txt">
              <strong>{isZh ? '无操作自动标记离开' : 'Idle Away Threshold'}</strong>
              <span>
                {isZh
                  ? '超过该时长无键鼠操作时自动暂停截图并记为离开'
                  : 'Pause capture and mark away after no keyboard or mouse activity'}
              </span>
            </div>
            <div className="sts-row__ctrl">
              <Select
                size="sm"
                ariaLabel={isZh ? '无操作自动标记离开' : 'Idle Away Threshold'}
                value={String(sr.idleAwaySecs)}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.idleAwaySecs = Number(v);
                  })
                }
                options={[
                  { value: '120', label: isZh ? '2 分钟' : '2 min' },
                  { value: '180', label: isZh ? '3 分钟' : '3 min' },
                  { value: '300', label: isZh ? '5 分钟' : '5 min' },
                  { value: '600', label: isZh ? '10 分钟' : '10 min' },
                  { value: '900', label: isZh ? '15 分钟' : '15 min' },
                ]}
              />
            </div>
          </div>
        </div>
      </div>

      {/* 截图格式 3 枚对比缩略图卡 + 目标大小滑块（仿图 1 Theme 选卡） */}
      <div className="sts-group-block">
        <h2 className="sts-group-title">{isZh ? '截图质量与格式' : 'Image Quality & Format'}</h2>
        <div className="sts-card">
          <div className={`sts-visual-picker${!sr.enabled || targetSizeOn ? ' is-dim' : ''}`}>
            <div className="sts-visual-picker__head">
              <strong>{isZh ? '保存格式' : 'Image Format'}</strong>
              <span>
                {targetSizeOn
                  ? isZh
                    ? '已启用体积上限，当前统一输出 JPEG'
                    : 'Target size cap active — saving as JPEG'
                  : isZh
                    ? 'WebP 无损兼顾文字锐利与约一半体积'
                    : 'WebP lossless preserves text clarity at half the size'}
              </span>
            </div>
            <div
              className="sts-thumb-grid"
              role="radiogroup"
              aria-label={isZh ? '保存格式' : 'Image Format'}
            >
              {formatOptions.map((opt) => {
                const checked = !targetSizeOn && imageFormat === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    disabled={!sr.enabled || targetSizeOn}
                    className="sts-thumb-option"
                    onClick={() =>
                      onMutate((d) => {
                        d.screenRecord.imageFormat = opt.value;
                      })
                    }
                  >
                    <span className="sts-thumb-frame" aria-hidden="true">
                      <span className="sts-thumb-preview-top">
                        <span className="sts-thumb-dots">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span className="sts-thumb-badge">{isZh ? opt.tagZh : opt.tagEn}</span>
                      </span>
                      <span className="sts-thumb-lines">
                        <span />
                        <span />
                      </span>
                      <span className="sts-thumb-meta cn-numeric">
                        <span>{isZh ? opt.clarityZh : opt.clarityEn}</span>
                        <span>{opt.kb}</span>
                      </span>
                    </span>
                    <span className="sts-radio-line">
                      <i className="sts-radio-dot" aria-hidden="true" />
                      <span>{isZh ? opt.zh : opt.en}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div
            className={`sts-row${!sr.enabled ? ' is-dim' : ''}`}
            style={{ borderTop: '0.5px solid var(--sts-line)' }}
          >
            <div className="sts-row__txt">
              <strong>{isZh ? '限制每帧大小' : 'Target Frame Size Cap'}</strong>
              <span>
                {isZh
                  ? '开启后自动二分调节 JPEG 质量，控制长期录制的磁盘占用'
                  : 'Automatically tunes JPEG quality to stay below a per-frame size cap'}
              </span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={targetSizeOn}
                disabled={!sr.enabled}
                label={isZh ? '限制每帧大小' : 'Target Frame Size Cap'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.targetSizeEnabled = v;
                  })
                }
              />
            </div>
          </div>

          <Collapsible open={targetSizeOn}>
            <div
              className={`sts-row${!sr.enabled ? ' is-dim' : ''}`}
              style={{ borderTop: '0.5px solid var(--sts-line)' }}
            >
              <div className="sts-row__txt">
                <strong>{isZh ? '每帧大小上限' : 'Max Size per Frame'}</strong>
                <span>{isZh ? '拖动调整目标文件体积上限（120–500 KB）' : 'Drag to cap file size per frame (120–500 KB)'}</span>
              </div>
              <div className="sts-range-row">
                <input
                  type="range"
                  min={120}
                  max={500}
                  step={20}
                  disabled={!sr.enabled}
                  aria-label={isZh ? '每帧大小上限' : 'Max Size per Frame'}
                  value={Math.max(120, Math.min(500, targetKb))}
                  onChange={(e) => {
                    const nextKb = Number(e.target.value);
                    onMutate((d) => {
                      d.screenRecord.targetKb = nextKb;
                    });
                  }}
                />
                <span className="sts-range-val cn-numeric">{targetKb} KB</span>
              </div>
            </div>
          </Collapsible>
        </div>
      </div>

      {/* 后台与运行行为 */}
      <div className="sts-group-block">
        <h2 className="sts-group-title">{isZh ? '后台运行与存储' : 'Background & Storage'}</h2>
        <div className="sts-card">
          <div className={`sts-row${!sr.enabled ? ' is-dim' : ''}`}>
            <div className="sts-row__txt">
              <strong>{isZh ? '抓帧 OCR 模式' : 'Capture OCR Mode'}</strong>
              <span>
                {isZh
                  ? '延迟按需（默认）：抓帧不拉起常驻 RapidOCR（省 ~470 MB 内存），搜图或点「空闲补识」时本地识别+脱敏并立即释放引擎；未补识帧严禁上传云端/AI/MCP'
                  : 'Deferred (recommended): skips background RapidOCR (~470 MB saved); runs local OCR + redaction on search or idle backfill and immediately releases the engine. Pending frames never leave this device.'}
              </span>
            </div>
            <div className="sts-row__ctrl">
              <Segmented
                value={sr.captureOcrMode === 'realtime' ? 'realtime' : 'deferred'}
                options={[
                  { value: 'deferred', label: isZh ? '延迟按需（省内存）' : 'Deferred' },
                  { value: 'realtime', label: isZh ? '实时抓帧识别' : 'Realtime' },
                ]}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.captureOcrMode = v;
                  })
                }
              />
            </div>
          </div>
          <div className="sts-row" style={{ borderTop: '0.5px solid var(--sts-line)' }}>
            <div className="sts-row__txt">
              <strong>{isZh ? '统计应用使用时长' : 'Track App Usage Time'}</strong>
              <span>{isZh ? '在后台记录前台应用与窗口时长，仅保存于本机数据库' : 'Record foreground app and window duration locally'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={sr.enabled}
                label={isZh ? '统计应用使用时长' : 'Track App Usage Time'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.enabled = v;
                  })
                }
              />
            </div>
          </div>

          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '登录系统时在后台运行' : 'Start in Background on Login'}</strong>
              <span>{isZh ? '开机后静默常驻托盘并自动记录，需要查看时再打开窗口' : 'Launch quietly to system tray at login'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={settings.general.autoStart}
                label={isZh ? '登录系统时在后台运行' : 'Start in Background on Login'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.general.autoStart = v;
                  })
                }
              />
            </div>
          </div>

          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '打开窗口时自动开始录制' : 'Auto-Start Capture on Open'}</strong>
              <span>{isZh ? '打开屏幕时间工作台时若未录制，自动恢复截帧' : 'Automatically resume capture when opening Screen Time'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={Boolean(sr.autoStartCaptureOnOpen)}
                label={isZh ? '打开窗口时自动开始录制' : 'Auto-Start Capture on Open'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.autoStartCaptureOnOpen = v;
                  })
                }
              />
            </div>
          </div>

          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '关闭窗口后继续在后台录制' : 'Keep Recording After Closing Window'}</strong>
              <span>{isZh ? '关闭主窗口后留在系统托盘持续采集，可随时从托盘暂停' : 'Stay in the system tray after closing the main window'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={settings.general.closeToTray}
                label={isZh ? '关闭窗口后继续在后台录制' : 'Keep Recording After Closing Window'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.general.closeToTray = v;
                  })
                }
              />
            </div>
          </div>

          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '存储位置与自动维护' : 'Storage & Maintenance'}</strong>
              <span>{isZh ? '自定义保存路径、历史压缩与过期清理策略' : 'Custom save folder, compression and retention schedule'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Button
                variant="secondary"
                size="sm"
                icon={HardDrive}
                onClick={() => void screenRecord.openWindow('storage')}
              >
                {isZh ? '管理存储…' : 'Open Storage…'}
              </Button>
            </div>
          </div>
        </div>
        <p className="sts-footnote">
          {isZh
            ? '所有截图、OCR 文本与应用统计均默认保存在本机磁盘。可在「存储」页查看每日占用趋势与自定义迁移目录。'
            : 'All frames, OCR text, and usage statistics stay on your device. Manage folder migration and retention inside Storage.'}
        </p>
      </div>
    </>
  );
}

/* ───────────────────────── 2. 专注与灵动岛 ───────────────────────── */

type IslandPreviewMode = 'flow' | 'drift' | 'away';

export function FocusIslandSettingsSection({
  settings,
  sidebarSummary,
  liveTick,
  onMutate,
}: {
  settings: Settings;
  sidebarSummary: SidebarSummary | undefined;
  liveTick: ScreenRecordLiveTick | undefined;
  onMutate: (fn: (draft: Settings) => void) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const sr = settings.screenRecord;
  const [previewMode, setPreviewMode] = useState<IslandPreviewMode>('drift');

  const todayFocusMs =
    (sidebarSummary?.totals.flowMs ?? 0) + (sidebarSummary?.totals.createMs ?? 0);
  const goalMs = Math.max(60, sr.dailyFocusGoalMins) * 60_000;
  const goalPct = Math.min(100, Math.round((todayFocusMs / goalMs) * 100));
  const goalHours = Math.round(sr.dailyFocusGoalMins / 60);

  return (
    <>
      <header className="sts-page-head">
        <div className="sts-page-head__text">
          <h1>{isZh ? '专注与灵动岛' : 'Focus & Dynamic Island'}</h1>
          <p className="cn-numeric">
            {sr.islandSync
              ? sr.driftNudgeMins > 0
                ? isZh
                  ? `每日目标 ${goalHours} 小时 · 灵动岛已同步，分心满 ${sr.driftNudgeMins} 分钟轻提。`
                  : `Daily goal ${goalHours}h · Island synced, nudges after ${sr.driftNudgeMins} min drift.`
                : isZh
                  ? `每日目标 ${goalHours} 小时 · 灵动岛仅显示专注进度，已关闭分心提醒。`
                  : `Daily goal ${goalHours}h · Island shows progress only; drift nudges off.`
              : isZh
                ? `每日目标 ${goalHours} 小时 · 灵动岛联动当前已关闭。`
                : `Daily goal ${goalHours}h · Dynamic Island sync is off.`}
          </p>
        </div>
      </header>

      {/* 可视化主卡：今日专注目标环 × 迷你灵动岛三态预演 */}
      <div className="sts-card">
        <div className="sts-focus-hero">
          <div className="sts-focus-ring-pane">
            <SettingsRingGauge
              pct={goalPct}
              valueText={`${goalPct}%`}
              centerSub={isZh ? '今日达成' : 'Today'}
              title={isZh ? `每日目标 ${goalHours} 小时` : `${goalHours}h daily goal`}
              subtitle={
                todayFocusMs > 0
                  ? isZh
                    ? `今日已专注 ${formatDuration(todayFocusMs)}`
                    : `${formatDuration(todayFocusMs)} focused today`
                  : isZh
                    ? '今日尚无专注记录'
                    : 'No focus logged yet'
              }
              tone="accent"
            />
          </div>

          <div className="sts-island-stage">
            <div className="sts-island-modes">
              <strong style={{ fontSize: 13, fontWeight: 600 }}>
                {isZh ? '灵动岛联动预览' : 'Dynamic Island Preview'}
              </strong>
              <div className="sts-island-modes__pills" role="tablist">
                {(
                  [
                    { id: 'flow', zh: '专注中', en: 'Focus' },
                    { id: 'drift', zh: '分心提醒', en: 'Drift' },
                    { id: 'away', zh: '离开', en: 'Away' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    aria-selected={previewMode === m.id}
                    data-active={previewMode === m.id}
                    className="sts-mini-tab"
                    onClick={() => setPreviewMode(m.id)}
                  >
                    {isZh ? m.zh : m.en}
                  </button>
                ))}
              </div>
            </div>

            <div className={`sts-island-canvas${!sr.islandSync ? ' is-off' : ''}`}>
              <div className="sts-island-pill">
                <div className="sts-island-pill__top">
                  <span className="sts-island-pill__tag">
                    <i
                      className="sts-island-pill__dot"
                      style={{
                        background:
                          previewMode === 'flow'
                            ? '#34c759'
                            : previewMode === 'drift'
                              ? '#f5a524'
                              : '#8e8e93',
                      }}
                    />
                    <span>
                      {previewMode === 'flow'
                        ? isZh
                          ? `深度专注 · ${liveTick?.currentApp || 'VS Code'}`
                          : `Deep Focus · ${liveTick?.currentApp || 'VS Code'}`
                        : previewMode === 'drift'
                          ? sr.driftNudgeMins > 0
                            ? isZh
                              ? `已停留娱乐页面 ${sr.driftNudgeMins} 分钟`
                              : `Drifting for ${sr.driftNudgeMins} min`
                            : isZh
                              ? '分心提醒已关闭'
                              : 'Drift nudges turned off'
                          : isZh
                            ? '离开电脑 · 暂停截帧'
                            : 'Away · Capture paused'}
                    </span>
                  </span>
                  <span className="sts-island-pill__sub cn-numeric">
                    {previewMode === 'flow'
                      ? `${goalPct}%`
                      : previewMode === 'drift'
                        ? isZh
                          ? '轻提'
                          : 'Nudge'
                        : isZh
                          ? '离开'
                          : 'Away'}
                  </span>
                </div>

                {previewMode === 'drift' && sr.driftNudgeMins > 0 && (
                  <div className="sts-island-pill__chips" aria-hidden="true">
                    <span className="sts-island-pill__chip is-primary">
                      {isZh ? '回到工作' : 'Return'}
                    </span>
                    <span className="sts-island-pill__chip">{isZh ? '休息一下' : 'Take break'}</span>
                    <span className="sts-island-pill__chip">{isZh ? '不算分心' : 'Not drift'}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 目标与提醒设置卡片 */}
      <div className="sts-group-block">
        <div className="sts-card">
          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '每日专注目标' : 'Daily Focus Goal'}</strong>
              <span>{isZh ? '用于计算总览三环与今日专注达成进度' : 'Used for daily focus progress in Overview'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Segmented
                value={String(sr.dailyFocusGoalMins)}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.dailyFocusGoalMins = Number(v);
                  })
                }
                options={[
                  { value: '120', label: '2h' },
                  { value: '180', label: '3h' },
                  { value: '240', label: '4h' },
                  { value: '300', label: '5h' },
                  { value: '360', label: '6h' },
                  { value: '480', label: '8h' },
                ]}
              />
            </div>
          </div>

          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '在灵动岛显示专注状态' : 'Show Focus Status on Island'}</strong>
              <span>{isZh ? '实时同步当前专注进度，持续分心时温和提醒' : 'Sync live focus progress and gentle nudges to Dynamic Island'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={sr.islandSync}
                label={isZh ? '在灵动岛显示专注状态' : 'Show Focus Status on Island'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.islandSync = v;
                  })
                }
              />
            </div>
          </div>

          <div className={`sts-row${!sr.islandSync ? ' is-dim' : ''}`}>
            <div className="sts-row__txt">
              <strong>{isZh ? '分心提醒等待时长' : 'Drift Reminder Delay'}</strong>
              <span>{isZh ? '停留在娱乐或分心应用超过该时长后展开三态轻提' : 'Wait this long in a distraction window before nudging'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Select
                size="sm"
                disabled={!sr.islandSync}
                ariaLabel={isZh ? '分心提醒等待时长' : 'Drift Reminder Delay'}
                value={String(sr.driftNudgeMins)}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.driftNudgeMins = Number(v);
                  })
                }
                options={[
                  { value: '0', label: isZh ? '关闭提醒' : 'Off' },
                  { value: '5', label: isZh ? '5 分钟' : '5 min' },
                  { value: '10', label: isZh ? '10 分钟' : '10 min' },
                  { value: '15', label: isZh ? '15 分钟' : '15 min' },
                  { value: '20', label: isZh ? '20 分钟' : '20 min' },
                  { value: '30', label: isZh ? '30 分钟' : '30 min' },
                ]}
              />
            </div>
          </div>
        </div>
        <p className="sts-footnote">
          {isZh
            ? '点击分心轻提中的「不算分心」会自动为当前窗口或域名添加正向规则，避免同类页面反复误报。'
            : 'Clicking “Not drift” on an Island nudge automatically saves a positive rule for that window or domain.'}
        </p>
      </div>
    </>
  );
}

/* ───────────────────────── 3. 隐私与安全 ───────────────────────── */

export function PrivacySettingsSection({
  settings,
  privacyBlur,
  onMutate,
  onTogglePrivacyBlur,
}: {
  settings: Settings;
  privacyBlur: boolean;
  onMutate: (fn: (draft: Settings) => void) => void;
  onTogglePrivacyBlur: () => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const sr = settings.screenRecord;

  const activeGuards = [
    privacyBlur,
    sr.skipPrivateWindows,
    sr.autoRedactSensitive,
    sr.keepStarred,
  ].filter(Boolean).length;
  const needsCoreGuard = !sr.skipPrivateWindows || !sr.autoRedactSensitive;

  return (
    <>
      <header className="sts-page-head">
        <div className="sts-page-head__text">
          <h1>{isZh ? '隐私与安全' : 'Privacy & Security'}</h1>
          <p className="cn-numeric">
            {isZh
              ? `当前已启用 ${activeGuards}/4 项本地保护，敏感遮挡在图片落盘前完成。`
              : `${activeGuards}/4 local privacy guards enabled; redaction runs before disk write.`}
          </p>
        </div>
      </header>

      {/* 可视化主卡：交互式隐私防护实时沙盘 */}
      <div className="sts-card">
        <div className="sts-privacy-sandbox">
          <div className="sts-visual-picker__head">
            <strong>{isZh ? '本地截帧防护实时预览' : 'Live Capture Protection Preview'}</strong>
            <span>{isZh ? '切换下方开关立即观察保护效果' : 'Toggle controls below to inspect live effect'}</span>
          </div>

          <div className="sts-sandbox-screen" data-blur={privacyBlur ? 'true' : 'false'}>
            <div className="sts-sandbox-bar">
              <span className="sts-sandbox-title">
                <Lock size={12} />
                <span>{isZh ? '账号与密钥设置 · 浏览器窗口' : 'Account & API Keys · Browser'}</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {sr.keepStarred && (
                  <span className="sts-guard-pill is-on" style={{ height: 20, fontSize: 10.5 }}>
                    <Star size={10} />
                    <span>{isZh ? '收藏豁免清理' : 'Starred kept'}</span>
                  </span>
                )}
              </span>
            </div>

            <div className="sts-sandbox-body">
              <div className="sts-sandbox-line">
                <span style={{ opacity: 0.65 }}>API_KEY =</span>
                <span
                  className={`sts-sandbox-secret${sr.autoRedactSensitive ? ' is-redacted' : ''}`}
                  data-redact-label={isZh ? '已涂黑' : 'Redacted'}
                >
                  sk-live-8f29c4a1e7b0
                </span>
              </div>
              <div className="sts-sandbox-line">
                <span style={{ opacity: 0.65 }}>CARD_NO =</span>
                <span
                  className={`sts-sandbox-secret${sr.autoRedactSensitive ? ' is-redacted' : ''}`}
                  data-redact-label={isZh ? '已涂黑' : 'Redacted'}
                >
                  4532 8910 2201 7741
                </span>
              </div>
            </div>
          </div>

          <div className="sts-sandbox-pills">
            <span className={`sts-guard-pill${sr.skipPrivateWindows ? ' is-on' : ''}`}>
              <ShieldCheck size={12} />
              <span>
                {sr.skipPrivateWindows
                  ? isZh
                    ? '无痕与密码窗：自动跳过不落盘'
                    : 'Private windows: skipped'
                  : isZh
                    ? '无痕与密码窗：未跳过'
                    : 'Private windows: not skipped'}
              </span>
            </span>
            <span className={`sts-guard-pill${sr.autoRedactSensitive ? ' is-on' : ''}`}>
              <Sparkles size={12} />
              <span>
                {sr.autoRedactSensitive
                  ? sr.captureOcrMode === 'realtime'
                    ? isZh
                      ? '密钥与卡号：落盘前本地涂黑'
                      : 'Secrets: redacted before disk write'
                    : isZh
                      ? '密钥与卡号：按需补识时本地涂黑（补识前禁外发）'
                      : 'Secrets: redacted on local OCR (blocked from export until done)'
                  : isZh
                    ? '敏感涂黑：已关闭'
                    : 'Redaction: off'}
              </span>
            </span>
            <span className={`sts-guard-pill${privacyBlur ? ' is-on' : ''}`}>
              {privacyBlur ? <EyeOff size={12} /> : <Eye size={12} />}
              <span>
                {privacyBlur
                  ? isZh
                    ? '界面防窥模糊：已开启'
                    : 'Privacy blur: on'
                  : isZh
                    ? '界面防窥模糊：已关闭'
                    : 'Privacy blur: off'}
              </span>
            </span>
          </div>
        </div>

        {needsCoreGuard && (
          <SettingsAmberRow
            message={
              isZh
                ? '建议开启「跳过无痕与密码窗口」和「敏感信息自动涂黑」，避免密码或 API Key 落入截帧与云端 OCR。'
                : 'Enable private-window skipping and local auto-redaction to keep passwords and API keys out of saved frames.'
            }
            action={
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  onMutate((d) => {
                    d.screenRecord.skipPrivateWindows = true;
                    d.screenRecord.autoRedactSensitive = true;
                  })
                }
              >
                {isZh ? '一键开启防护' : 'Enable Guards'}
              </Button>
            }
          />
        )}
      </div>

      {/* 隐私开关卡片 */}
      <div className="sts-group-block">
        <div className="sts-card">
          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '防窥模糊' : 'Privacy Blur'}</strong>
              <span>{isZh ? '模糊页面中的窗口标题与截图缩略图，可按 Ctrl+B 快速切换' : 'Blur window titles and thumbnails across Screen Time'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={privacyBlur}
                label={isZh ? '防窥模糊' : 'Privacy Blur'}
                onChange={onTogglePrivacyBlur}
              />
            </div>
          </div>

          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '跳过无痕与密码窗口' : 'Skip Private & Password Windows'}</strong>
              <span>
                {isZh
                  ? '浏览器无痕窗口与密码管理器位于前台时不记录会话、标题、域名与截图（注意：正常应用截帧为当前显示器整屏采集）'
                  : 'Never log sessions, titles, domains or frames for incognito or password managers (note: normal capture records the full active monitor)'}
              </span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={sr.skipPrivateWindows}
                label={isZh ? '跳过无痕与密码窗口' : 'Skip Private & Password Windows'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.skipPrivateWindows = v;
                  })
                }
              />
            </div>
          </div>

          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '敏感信息自动涂黑' : 'Auto-Redact Sensitive Regions'}</strong>
              <span>
                {sr.captureOcrMode === 'realtime'
                  ? isZh
                    ? '实时模式下，截帧保存前在本地遮挡 API 密钥、私钥与银行卡号区域；若本地识别检查失败则自动跳过该帧，不落盘也不外发'
                    : 'In realtime mode, mask API keys, private keys and card numbers locally before disk write; frames that fail local redaction checks are skipped'
                  : isZh
                    ? '延迟补识模式下，待识别原图仅保存在本机磁盘并严格禁止流向云端 OCR、AI、MCP、导出与压缩；在按需/空闲补识完成本地脱敏涂黑后才放行'
                    : 'In deferred mode, pending frames stay strictly local on disk and are blocked from cloud OCR, AI, MCP, export and compression until on-demand local OCR & redaction succeeds'}
              </span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={sr.autoRedactSensitive}
                label={isZh ? '敏感信息自动涂黑' : 'Auto-Redact Sensitive Regions'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.autoRedactSensitive = v;
                  })
                }
              />
            </div>
          </div>

          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '始终保留收藏截图' : 'Always Keep Favorites'}</strong>
              <span>{isZh ? '收藏的截图不参与历史压缩或过期自动清理' : 'Exempt starred screenshots from compression and expiry'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Switch
                checked={sr.keepStarred}
                label={isZh ? '始终保留收藏截图' : 'Always Keep Favorites'}
                onChange={(v) =>
                  onMutate((d) => {
                    d.screenRecord.keepStarred = v;
                  })
                }
              />
            </div>
          </div>
        </div>
        <p className="sts-footnote">
          {isZh
            ? '仅在用户显式启用云端 OCR / AI 动态 / 助手 / MCP 时才按授权用途处理对应数据；后台大模型 OCR 仅读取已完成本地脱敏且允许截屏应用的图片；全部 API 密钥均通过 Windows DPAPI 加密保存。'
            : 'Remote OCR, AI summaries, assistant and MCP access only run when explicitly enabled; background cloud OCR only reads already-redacted frames from capture-enabled apps; API keys are stored via local DPAPI encryption.'}
        </p>
      </div>
    </>
  );
}

/* ───────────────────────── 4. 系统多轨（3×3 可视卡片墙） ───────────────────────── */

const PULSE_TRACK_META: {
  key: keyof PulseCollectConfig;
  zh: string;
  en: string;
  subZh: string;
  subEn: string;
  path: string;
}[] = [
  {
    key: 'activity',
    zh: '应用与窗口',
    en: 'Apps & windows',
    subZh: '前台切换与标题',
    subEn: 'Foreground spans',
    path: 'M2 16 H26 V8 H60 V18 H88 V10 H116',
  },
  {
    key: 'idle',
    zh: '离开状态',
    en: 'Idle state',
    subZh: '无键鼠自动留空',
    subEn: 'Idle gaps',
    path: 'M2 18 H34 V10 H52 V18 H84 V10 H116',
  },
  {
    key: 'cpuMem',
    zh: 'CPU 与内存',
    en: 'CPU & memory',
    subZh: '处理器与内存占用',
    subEn: 'Processor & RAM',
    path: 'M2 19 L18 15 L32 8 L46 13 L64 6 L82 14 L98 9 L116 12',
  },
  {
    key: 'gpuVram',
    zh: 'GPU 与显存',
    en: 'GPU & VRAM',
    subZh: '显卡负载与显存',
    subEn: 'GPU load & VRAM',
    path: 'M2 20 L22 18 L36 12 L54 11 L70 5 L90 13 L104 16 L116 14',
  },
  {
    key: 'netDisk',
    zh: '网络与磁盘',
    en: 'Network & disk',
    subZh: '上下行与读写吞吐',
    subEn: 'Net & I/O rate',
    path: 'M2 18 L14 17 L22 7 L30 18 L52 17 L64 9 L72 18 L92 6 L102 18 L116 17',
  },
  {
    key: 'audioOut',
    zh: '扬声器音量',
    en: 'Audio output',
    subZh: '系统播放电平',
    subEn: 'Playback level',
    path: 'M6 14 V14 M16 10 V18 M26 6 V22 M36 9 V19 M46 12 V16 M56 7 V21 M66 5 V23 M76 11 V17 M86 8 V20 M96 12 V16 M106 9 V19',
  },
  {
    key: 'audioIn',
    zh: '麦克风音量',
    en: 'Microphone level',
    subZh: '仅记电平，不录音',
    subEn: 'Level only, no audio',
    path: 'M8 13 V15 M20 11 V17 M32 13 V15 M44 8 V20 M56 12 V16 M68 7 V21 M80 12 V16 M92 13 V15 M104 11 V17',
  },
  {
    key: 'media',
    zh: '正在播放',
    en: 'Now playing',
    subZh: '曲目、歌手与播放器',
    subEn: 'Track & artist',
    path: 'M2 14 C16 6, 30 6, 44 14 C58 22, 72 22, 86 14 C98 7, 108 9, 116 14',
  },
  {
    key: 'batteryPower',
    zh: '电池与供电',
    en: 'Battery & power',
    subZh: '电量曲线与电源',
    subEn: 'Charge & adapter',
    path: 'M2 8 L38 11 L74 15 L92 17 L102 12 L116 9',
  },
];

function formatRetentionTs(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function TelemetrySettingsSection({
  pulse,
  onUpdatePulse,
}: {
  pulse: PulseCollectConfig;
  onUpdatePulse: (patch: Partial<PulseCollectConfig>) => Promise<void>;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const activeCount = PULSE_TRACK_META.filter((m) => Boolean(pulse[m.key])).length;
  const retentionDays = pulse.rawRetentionDays ?? 0;
  // 先预览受影响条数与时间范围、由用户显式确认后再保存自动清理策略（Item 6 / D3）
  const [pendingRetentionDays, setPendingRetentionDays] = useState<number | null>(null);
  const previewTargetDays = pendingRetentionDays ?? retentionDays;
  const [retentionPreview, setRetentionPreview] = useState<PulseRetentionPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [applyingRetention, setApplyingRetention] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (previewTargetDays <= 0) {
      setRetentionPreview(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    setPreviewError(null);
    void screenRecord
      .pulseRetentionPreview(previewTargetDays)
      .then((res) => {
        if (!cancelled) {
          setRetentionPreview(res);
          setPreviewLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setRetentionPreview(null);
          setPreviewError(err instanceof Error ? err.message : String(err));
          setPreviewLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [previewTargetDays]);

  const handleRetentionSelect = (raw: string) => {
    const nextDays = Number(raw) || 0;
    if (nextDays === retentionDays) {
      setPendingRetentionDays(null);
      return;
    }
    if (nextDays === 0) {
      setPendingRetentionDays(null);
      void onUpdatePulse({ rawRetentionDays: 0 });
      return;
    }
    // 任何启用或修改自动删除天数的操作必须先预览、后确认，绝不在预览前直接落库触发清理
    setPendingRetentionDays(nextDays);
  };

  const handleConfirmRetention = async () => {
    if (pendingRetentionDays == null || previewLoading || previewError || !retentionPreview) {
      return;
    }
    setApplyingRetention(true);
    try {
      await onUpdatePulse({ rawRetentionDays: pendingRetentionDays });
      setPendingRetentionDays(null);
    } finally {
      setApplyingRetention(false);
    }
  };

  const affectedRangeText =
    retentionPreview?.oldestAffectedTsMs && retentionPreview?.newestAffectedTsMs
      ? `${formatRetentionTs(retentionPreview.oldestAffectedTsMs)} ~ ${formatRetentionTs(retentionPreview.newestAffectedTsMs)}`
      : null;

  return (
    <>
      <header className="sts-page-head">
        <div className="sts-page-head__text">
          <h1>{isZh ? '系统多轨' : 'System Telemetry'}</h1>
          <p className="cn-numeric">
            {pulse.enabled
              ? isZh
                ? `已开启 ${activeCount}/9 条采集轨道，可在「时间轴 → 系统」中对照缩放查看。`
                : `${activeCount}/9 telemetry tracks active in Timeline → System.`
              : isZh
                ? '系统性能与媒体轨迹采集已关闭，历史数据仍可回看。'
                : 'System telemetry collection is off; existing history remains readable.'}
          </p>
        </div>
        <Switch
          checked={pulse.enabled}
          label={isZh ? '记录系统性能与媒体轨迹' : 'Record System Tracks'}
          onChange={(v) => void onUpdatePulse({ enabled: v })}
        />
      </header>

      {/* 3×3 可视微波形轨道卡片墙 */}
      <div className="sts-pulse-grid">
        {PULSE_TRACK_META.map((item) => {
          const on = Boolean(pulse[item.key]);
          const effectiveOn = pulse.enabled && on;
          return (
            <div
              key={item.key}
              className={`sts-pulse-card${!pulse.enabled ? ' is-master-off' : !on ? ' is-off' : ''}`}
            >
              <div className="sts-pulse-card__top">
                <div className="sts-pulse-card__title">
                  <strong className="cn-truncate">{isZh ? item.zh : item.en}</strong>
                  <span className="cn-truncate">{isZh ? item.subZh : item.subEn}</span>
                </div>
                <Switch
                  size="sm"
                  checked={on}
                  disabled={!pulse.enabled}
                  label={isZh ? item.zh : item.en}
                  onChange={(v) => void onUpdatePulse({ [item.key]: v })}
                />
              </div>

              <svg
                className="sts-pulse-wave"
                viewBox="0 0 118 26"
                fill="none"
                aria-hidden="true"
              >
                {effectiveOn ? (
                  <path
                    d={item.path}
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ) : (
                  <line
                    x1="2"
                    y1="14"
                    x2="116"
                    y2="14"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeDasharray="4 4"
                    strokeLinecap="round"
                  />
                )}
              </svg>
            </div>
          );
        })}
      </div>

      <div className="sts-group-block">
        <div className="sts-card">
          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '2 秒原始遥测保留期' : 'Raw Telemetry Retention (2s samples)'}</strong>
              <span>
                {pendingRetentionDays != null
                  ? previewLoading
                    ? isZh
                      ? `正在预览改为「保留 ${pendingRetentionDays} 天」将清理的历史范围，尚未生效…`
                      : `Previewing data affected by ${pendingRetentionDays}-day retention before saving…`
                    : previewError
                      ? isZh
                        ? `预览失败（策略未生效）：${previewError}`
                        : `Preview failed (not applied): ${previewError}`
                      : retentionPreview
                        ? isZh
                          ? `待确认（尚未生效）：保留 ${pendingRetentionDays} 天将清理 ${retentionPreview.telemetrySamples} 条遥测样本、${retentionPreview.mediaSpans} 段媒体轨${affectedRangeText ? `（时间范围：${affectedRangeText}）` : '（当前无历史超期数据）'}`
                          : `Pending confirmation (not applied): keeping ${pendingRetentionDays}d will prune ${retentionPreview.telemetrySamples} telemetry rows and ${retentionPreview.mediaSpans} media spans${affectedRangeText ? ` (${affectedRangeText})` : ' (none currently expired)'}`
                        : ''
                  : retentionDays === 0
                    ? isZh
                      ? '默认永久保留，不自动删除历史遥测样本'
                      : 'Keep indefinitely by default; no automatic deletion'
                    : retentionPreview
                      ? isZh
                        ? `已生效：超出 ${retentionDays} 天的历史数据含 ${retentionPreview.telemetrySamples} 条遥测样本、${retentionPreview.mediaSpans} 段媒体轨${affectedRangeText ? `（${affectedRangeText}）` : ''}，后台每 6 小时检查清理`
                        : `Active: ${retentionPreview.telemetrySamples} telemetry rows and ${retentionPreview.mediaSpans} media spans older than ${retentionDays}d${affectedRangeText ? ` (${affectedRangeText})` : ''} will be pruned periodically`
                      : isZh
                        ? `仅保留最近 ${retentionDays} 天原始遥测，正在统计历史受影响行数…`
                        : `Retaining last ${retentionDays} days of raw telemetry…`}
              </span>
            </div>
            <div className="sts-row__ctrl" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <Select
                size="sm"
                value={String(previewTargetDays)}
                onChange={handleRetentionSelect}
                options={[
                  { value: '0', label: isZh ? '永久保留（不自动清理）' : 'Keep forever' },
                  { value: '7', label: isZh ? '保留 7 天' : '7 days' },
                  { value: '14', label: isZh ? '保留 14 天' : '14 days' },
                  { value: '30', label: isZh ? '保留 30 天' : '30 days' },
                  { value: '60', label: isZh ? '保留 60 天' : '60 days' },
                  { value: '90', label: isZh ? '保留 90 天' : '90 days' },
                ]}
              />
              {pendingRetentionDays != null && (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={previewLoading || Boolean(previewError) || !retentionPreview || applyingRetention}
                    onClick={() => void handleConfirmRetention()}
                  >
                    {isZh ? '确认生效' : 'Apply'}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={applyingRetention}
                    onClick={() => setPendingRetentionDays(null)}
                  >
                    {isZh ? '取消' : 'Cancel'}
                  </Button>
                </>
              )}
            </div>
          </div>
          <div className="sts-row">
            <div className="sts-row__txt">
              <strong>{isZh ? '自定义分类规则文件（categories.json）' : 'Custom Categories (categories.json)'}</strong>
              <span>{isZh ? '修改应用与域名归类规则，历史多轨视图即时重新归类' : 'Edit app and domain classification rules applied across history'}</span>
            </div>
            <div className="sts-row__ctrl">
              <Button
                variant="secondary"
                size="sm"
                icon={FileJson}
                onClick={() => void screenRecord.pulseCategoriesOpenFile().catch(notify.error)}
              >
                {isZh ? '打开文件…' : 'Open File…'}
              </Button>
            </div>
          </div>
        </div>
        <p className="sts-footnote">
          {isZh
            ? '关闭某条轨道或硬件传感器读数缺失时，对应区间保持留空，绝不会被补零拉低均值。'
            : 'Disabled tracks or unavailable sensor readings stay blank and are never treated as zero.'}
        </p>
      </div>
    </>
  );
}

/* ───────────────────────── 5. 快捷键（仿图 1 实体键帽） ───────────────────────── */

export function ShortcutsSettingsSection() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const mod = isMac ? '⌘' : 'Ctrl';

  const groups: {
    titleZh: string;
    titleEn: string;
    rows: { labelZh: string; labelEn: string; descZh: string; descEn: string; keys: string[] }[];
  }[] = [
    {
      titleZh: '窗口与检索',
      titleEn: 'Window & Recall',
      rows: [
        {
          labelZh: '唤出独立屏幕时间工作台',
          labelEn: 'Open Standalone Screen Time',
          descZh: '从任意应用呼出或切回屏幕时间窗口',
          descEn: 'Bring Screen Time to front from any app',
          keys: isMac ? ['⌥', '⌘', 'T'] : ['Alt', 'Shift', 'T'],
        },
        {
          labelZh: '搜索屏幕记忆',
          labelEn: 'Search Screen Memory',
          descZh: '全文检索历史截帧 OCR 文字与窗口标题',
          descEn: 'Full-text search across OCR frames and window titles',
          keys: [mod, 'K'],
        },
        {
          labelZh: '页内筛选查找',
          labelEn: 'Find in Current Page',
          descZh: '快速定位当前列表中的搜索框',
          descEn: 'Focus the filter field in the current view',
          keys: [mod, 'F'],
        },
        {
          labelZh: '打开屏幕时间设置',
          labelEn: 'Open Screen Time Settings',
          descZh: '唤出当前独立设置窗口',
          descEn: 'Open this dedicated Settings window',
          keys: [mod, ','],
        },
      ],
    },
    {
      titleZh: '导航、日期与隐私',
      titleEn: 'Navigation, Date & Privacy',
      rows: [
        {
          labelZh: '切换主页面（总览 / 时间轴 / 应用 / 动态 / 收藏 / 助手）',
          labelEn: 'Switch Primary Views',
          descZh: '按侧栏顺序直达 6 个主视图',
          descEn: 'Jump directly to the 6 primary views',
          keys: [mod, '1–6'],
        },
        {
          labelZh: '切换前一天 / 后一天',
          labelEn: 'Previous / Next Day',
          descZh: '在日视图、时间轴与动态流中步进日期',
          descEn: 'Step backward or forward one day',
          keys: [mod, '[ / ]'],
        },
        {
          labelZh: '快速回到今天',
          labelEn: 'Jump to Today',
          descZh: '立刻定位到当日记录',
          descEn: 'Return immediately to today',
          keys: [mod, 'T'],
        },
        {
          labelZh: '一键开关防窥模糊',
          labelEn: 'Toggle Privacy Blur',
          descZh: '有人路过时瞬间模糊窗口标题与截图缩略图',
          descEn: 'Instantly blur window titles and frame thumbnails',
          keys: [mod, 'B'],
        },
        {
          labelZh: '收起或展开侧边栏',
          labelEn: 'Toggle Sidebar',
          descZh: '腾出更宽画布浏览时间轴与画面',
          descEn: 'Give more room to timelines and frames',
          keys: [mod, '\\'],
        },
      ],
    },
  ];

  return (
    <>
      <header className="sts-page-head">
        <div className="sts-page-head__text">
          <h1>{isZh ? '快捷键' : 'Keyboard Shortcuts'}</h1>
          <p>
            {isZh
              ? '所有页内操作均即时响应，无冗余动画延迟。'
              : 'All keyboard actions respond immediately without transition delay.'}
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          icon={Keyboard}
          onClick={() => void system.showMain('settings:hotkeys')}
        >
          {isZh ? '全局热键设置…' : 'Global Hotkeys…'}
        </Button>
      </header>

      {groups.map((g) => (
        <div key={g.titleEn} className="sts-group-block">
          <h2 className="sts-group-title">{isZh ? g.titleZh : g.titleEn}</h2>
          <div className="sts-card">
            {g.rows.map((r) => (
              <div key={r.labelEn} className="sts-row">
                <div className="sts-row__txt">
                  <strong>{isZh ? r.labelZh : r.labelEn}</strong>
                  <span>{isZh ? r.descZh : r.descEn}</span>
                </div>
                <div className="sts-keycaps" aria-label={r.keys.join(' + ')}>
                  {r.keys.map((k) => (
                    <kbd key={k} className="sts-keycap">
                      {k}
                    </kbd>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}
