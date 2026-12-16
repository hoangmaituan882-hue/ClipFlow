import { AppWindow } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { KnownAppEntry } from '@/lib/types';

export function NoteContextAppsSection({
  selectedApps,
  knownApps,
  onRequestKnownApps,
  onChange,
}: {
  selectedApps: string[];
  knownApps: KnownAppEntry[];
  onRequestKnownApps?: () => void;
  onChange: (nextApps: string[]) => void;
}) {
  const { t } = useTranslation();
  const activeSet = new Set(selectedApps.map((k) => k.toLowerCase()));

  const toggle = (appKey: string) => {
    const key = appKey.toLowerCase();
    if (activeSet.has(key)) {
      onChange(selectedApps.filter((k) => k.toLowerCase() !== key));
    } else {
      onChange([...selectedApps, key]);
    }
  };

  return (
    <div className="hmn-ap-section">
      <div className="hmn-ap-label">
        <span>
          <AppWindow size={11} style={{ display: 'inline', verticalAlign: '-1px', marginRight: 4 }} />
          {t('notes.contextApps.title')}
        </span>
        {onRequestKnownApps && (
          <button type="button" className="hmn-ap-tool-btn" onClick={onRequestKnownApps}>
            {t('notes.contextApps.refresh')}
          </button>
        )}
      </div>
      <div className="hmn-ap-chips">
        {knownApps.length === 0 ? (
          <span className="hmn-ap-label">{t('notes.contextApps.empty')}</span>
        ) : (
          knownApps.slice(0, 14).map((app) => {
            const on = activeSet.has(app.appKey.toLowerCase());
            return (
              <button
                key={app.appKey}
                type="button"
                className={`hmn-ap-chip${on ? ' is-active' : ''}`}
                onClick={() => toggle(app.appKey)}
              >
                {app.displayName}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
