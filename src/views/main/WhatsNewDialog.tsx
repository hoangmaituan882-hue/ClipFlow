// 新版本更新亮点公告弹窗（升级后首次进入主窗口弹出一次，也可在「设置 → 更新」随时重看）。

import * as RadixDialog from '@radix-ui/react-dialog';
import { ChevronDown, Layers, LayoutGrid, Search, ShieldCheck, Sparkles, Wrench, X, Zap, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useRecedeBackdrop } from '@/lib/motion';
import { renderChineseBreaks, zhHeadingProps } from '@/lib/typography';
import { BrandMark } from '@/ui/BrandMark';
import { Button } from '@/ui/controls';

import { pickWhatsNewLocale, WHATS_NEW_RELEASE, type WhatsNewIconId } from './whatsNewData';

const HIGHLIGHT_ICONS: Record<WhatsNewIconId, LucideIcon> = {
  layout: LayoutGrid,
  layers: Layers,
  search: Search,
  shield: ShieldCheck,
};

function NotesGroup({ icon: Icon, title, items, tone }: { icon: LucideIcon; title: string; items: string[]; tone: string }) {
  if (!items.length) return null;
  return (
    <section className="update-notes__section">
      <h4 className={`update-notes__title update-notes__title--${tone}`}>
        <Icon size={14} />
        {title}
      </h4>
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </section>
  );
}

export function WhatsNewDialog({
  open,
  onClose,
  onTrySimpleScreenTime,
}: {
  open: boolean;
  onClose: () => void;
  onTrySimpleScreenTime?: () => void;
}) {
  const { t, i18n } = useTranslation();
  useRecedeBackdrop(open);
  const content = pickWhatsNewLocale(i18n.language);

  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="cn-dialog-overlay" />
        <RadixDialog.Content className="cn-dialog whats-new-dialog" aria-describedby="whats-new-subtitle">
          <div className="cn-dialog__inner whats-new__inner">
            <header className="whats-new__hero">
              <button
                type="button"
                className="whats-new__close"
                aria-label={t('common.close')}
                onClick={onClose}
              >
                <X size={15} strokeWidth={1.75} />
              </button>
              <div className="whats-new__brand-row">
                <span className="whats-new__brand" aria-hidden="true">
                  <BrandMark size={26} />
                </span>
                <span className="whats-new__eyebrow">{content.eyebrow}</span>
              </div>
              <RadixDialog.Title
                className="cn-dialog__title whats-new__title"
                {...zhHeadingProps(content.title)}
              >
                {renderChineseBreaks(content.title)}
              </RadixDialog.Title>
              <p id="whats-new-subtitle" className="whats-new__subtitle">
                {content.subtitle}
              </p>
            </header>

            <div className="whats-new__body">
              <div className="whats-new__grid">
                {content.highlights.map((item) => {
                  const Icon = HIGHLIGHT_ICONS[item.icon];
                  return (
                    <article key={item.title} className="whats-new__card">
                      <span className={`whats-new__card-icon whats-new__card-icon--${item.accent}`} aria-hidden="true">
                        <Icon size={18} strokeWidth={1.75} />
                      </span>
                      <div className="whats-new__card-copy">
                        <h3 className="whats-new__card-title">{item.title}</h3>
                        <p className="whats-new__card-desc">{item.desc}</p>
                      </div>
                    </article>
                  );
                })}
              </div>

              <details className="whats-new__details">
                <summary className="whats-new__summary">
                  <span>{t('update.whatsNewAll', { version: WHATS_NEW_RELEASE.version })}</span>
                  <ChevronDown size={15} strokeWidth={1.75} className="whats-new__summary-chevron" aria-hidden="true" />
                </summary>
                <div className="update-notes whats-new__notes">
                  <NotesGroup icon={Sparkles} tone="added" title={t('update.added')} items={content.changes.added} />
                  <NotesGroup icon={Zap} tone="improved" title={t('update.improved')} items={content.changes.improved} />
                  <NotesGroup icon={Wrench} tone="fixed" title={t('update.fixed')} items={content.changes.fixed} />
                </div>
              </details>
            </div>

            <footer className="cn-dialog__actions whats-new__actions">
              {onTrySimpleScreenTime && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    onClose();
                    onTrySimpleScreenTime();
                  }}
                >
                  {t('update.whatsNewTrySimple')}
                </Button>
              )}
              <span className="update-dialog__spacer" />
              <Button variant="primary" autoFocus onClick={onClose}>
                {t('update.whatsNewDone')}
              </Button>
            </footer>
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
