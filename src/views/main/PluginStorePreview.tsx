// 插件商店卡片顶部可视化舞台：用纯矢量/微型界面真实预览伴侣插件形态，提升视觉识别度与信息引导。

import { ArrowUpCircle, Puzzle, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { formatBytes } from '@/lib/format';
import type { PluginInfo } from '@/lib/types';

/** 将冗长的技术栈字符串精简为高信噪比徽标（如 `Rust · GPUI 0.3 · Direct3D 11 Native GPU` → `Rust · GPUI 0.3`）。 */
export function compactTechBadge(techStack: string): string {
  const parts = techStack
    .split(/[·•/]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length <= 2) return techStack.trim();
  return `${parts[0]} · ${parts[1]}`;
}

function Day0MiniStage({ running }: { running: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="pstore-mock pstore-mock--day0" aria-hidden="true">
      <div className="pstore-mock__bar">
        <span className="pstore-mock__dots">
          <i />
          <i />
          <i />
        </span>
        <span className="pstore-mock__seg">
          <b className="is-on">3D</b>
          <b>7D</b>
        </span>
        <span className="pstore-mock__bar-chip" />
      </div>

      <div className="pstore-day0-body">
        <div className="pstore-day0-cal">
          <div className="pstore-day0-cols">
            <span className="is-today">
              <b>24</b>
            </span>
            <span>25</span>
            <span>26</span>
          </div>
          <div className="pstore-day0-grid">
            <span className="pstore-day0-line" style={{ top: '28%' }} />
            <span className="pstore-day0-line" style={{ top: '60%' }} />

            <div className="pstore-day0-ev is-mint" style={{ left: '2%', width: '30%', top: '12%', height: '32%' }}>
              <span>{t('settings.plugins.preview.day0Event1')}</span>
            </div>
            <div className="pstore-day0-ev is-coral" style={{ left: '2%', width: '30%', top: '52%', height: '38%' }}>
              <span>{t('settings.plugins.preview.day0Event2')}</span>
            </div>
            <div className="pstore-day0-ev is-lavender" style={{ left: '35%', width: '30%', top: '24%', height: '40%' }}>
              <span>{t('settings.plugins.preview.day0Event3')}</span>
            </div>
            <div className="pstore-day0-ev is-sky" style={{ left: '68%', width: '30%', top: '38%', height: '34%' }}>
              <span />
            </div>

            <div className={`pstore-day0-now${running ? ' is-live' : ''}`} style={{ top: '48%' }}>
              <i />
            </div>
          </div>
        </div>

        <div className="pstore-day0-todo">
          <div className="pstore-day0-todo__item is-done">
            <i />
            <span />
          </div>
          <div className="pstore-day0-todo__item">
            <i />
            <span />
          </div>
          <div className="pstore-day0-todo__item">
            <i />
            <span style={{ width: '62%' }} />
          </div>
        </div>
      </div>
    </div>
  );
}

function FtopMiniStage({ running, memoryBytes }: { running: boolean; memoryBytes: number | null }) {
  const ramText = running && memoryBytes !== null ? formatBytes(memoryBytes) : '18 MB';
  return (
    <div className="pstore-mock pstore-mock--ftop" aria-hidden="true">
      <div className="pstore-ftop-head">
        <span className={`pstore-ftop-dot${running ? ' is-live' : ''}`} />
        <span className="pstore-ftop-title cn-mono">ftop-win</span>
        <span className="pstore-ftop-ram cn-mono cn-numeric">{ramText}</span>
      </div>

      <div className="pstore-ftop-grid">
        <div className="pstore-ftop-tile">
          <div className="pstore-ftop-row">
            <span>CPU</span>
            <b className="cn-mono cn-numeric">14%</b>
          </div>
          <svg className="pstore-ftop-spark is-cpu" viewBox="0 0 80 22" preserveAspectRatio="none">
            <path d="M0 18 L12 14 L24 16 L36 9 L48 12 L60 7 L72 11 L80 8 L80 22 L0 22 Z" className="pstore-ftop-area" />
            <path d="M0 18 L12 14 L24 16 L36 9 L48 12 L60 7 L72 11 L80 8" className="pstore-ftop-stroke" />
          </svg>
        </div>

        <div className="pstore-ftop-tile">
          <div className="pstore-ftop-row">
            <span>GPU</span>
            <b className="cn-mono cn-numeric">26%</b>
          </div>
          <svg className="pstore-ftop-spark is-gpu" viewBox="0 0 80 22" preserveAspectRatio="none">
            <path d="M0 16 L14 15 L26 11 L40 13 L52 8 L66 10 L80 6 L80 22 L0 22 Z" className="pstore-ftop-area" />
            <path d="M0 16 L14 15 L26 11 L40 13 L52 8 L66 10 L80 6" className="pstore-ftop-stroke" />
          </svg>
        </div>

        <div className="pstore-ftop-bar-row">
          <span>RAM</span>
          <span className="pstore-ftop-meter">
            <i className="is-ram" style={{ width: '48%' }} />
          </span>
          <b className="cn-mono cn-numeric">48%</b>
        </div>

        <div className="pstore-ftop-bar-row">
          <span>NET</span>
          <span className="pstore-ftop-meter">
            <i className="is-net" style={{ width: '32%' }} />
          </span>
          <b className="cn-mono cn-numeric">2.4M</b>
        </div>
      </div>
    </div>
  );
}

function GenericMiniStage({ Icon, name }: { Icon: LucideIcon; name: string }) {
  return (
    <div className="pstore-mock pstore-mock--generic" aria-hidden="true">
      <div className="pstore-mock__bar">
        <span className="pstore-mock__dots">
          <i />
          <i />
          <i />
        </span>
        <span className="pstore-mock__generic-name">{name}</span>
      </div>
      <div className="pstore-generic-body">
        <span className="pstore-generic-emblem">
          <Icon size={20} strokeWidth={1.8} />
        </span>
        <div className="pstore-generic-lines">
          <span style={{ width: '74%' }} />
          <span style={{ width: '52%' }} />
        </div>
      </div>
    </div>
  );
}

export function PluginVisualStage({
  item,
  Icon,
}: {
  item: PluginInfo;
  Icon: LucideIcon;
}) {
  const { t } = useTranslation();
  const stackBadge = compactTechBadge(item.techStack);

  return (
    <div
      className="pstore-stage"
      data-plugin={item.id}
      style={{ '--plugin-accent': item.accent } as React.CSSProperties}
    >
      <div className="pstore-stage__ambient" aria-hidden="true" />

      <div className="pstore-stage__chrome">
        <span className="pstore-stage__stack" title={item.techStack}>
          {stackBadge}
        </span>

        {item.updateAvailable && item.latestVersion ? (
          <span className="pstore-stage__status is-update cn-numeric">
            <ArrowUpCircle size={11} strokeWidth={2.2} />
            v{item.latestVersion}
          </span>
        ) : item.running ? (
          <span className="pstore-stage__status is-running">
            <span className="pstore-stage__dot" aria-hidden="true" />
            {t('settings.plugins.status.running')}
          </span>
        ) : item.installed ? (
          <span className="pstore-stage__status is-ready">
            {t('settings.plugins.status.ready')}
          </span>
        ) : null}
      </div>

      <div className="pstore-stage__viewport">
        {item.id === 'day0' ? (
          <Day0MiniStage running={item.running} />
        ) : item.id === 'ftop-win' ? (
          <FtopMiniStage running={item.running} memoryBytes={item.memoryBytes} />
        ) : (
          <GenericMiniStage Icon={Icon ?? Puzzle} name={item.name} />
        )}
      </div>
    </div>
  );
}
