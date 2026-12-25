// 跨会话「洞察」面板（周期/分类筛选 + 净专注摘要 + 常分心项排行 + 14px 语义分段条与两级分类下钻）。

import './focus-review.css';

import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { focus } from '@/lib/ipc/focus';
import type { FocusCategory, FocusCategoryTotalItem, FocusInsightsReport } from '@/lib/types/focus';
import { Button, Collapsible, Segmented, Select } from '@/ui/controls';

import { formatCompactDuration } from './focusUtils';

export interface FocusInsightsTabProps {
  categories: FocusCategory[];
}

function categoryRowKey(cat: Pick<FocusCategoryTotalItem, 'id' | 'name'>): string {
  return cat.id ?? `__uncat__:${cat.name}`;
}

export function FocusInsightsTab({ categories }: FocusInsightsTabProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || 'zh-CN';

  const [days, setDays] = useState<'7' | '30'>('7');
  const [categoryId, setCategoryId] = useState('');
  const [hoveredCatKey, setHoveredCatKey] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());

  const categoryOptions = useMemo(() => {
    const active = categories
      .filter((c) => !c.archived)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    const subIndent = lang.startsWith('en') ? '\u00A0\u00A0' : '\u3000';
    const out: { id: string; label: string }[] = [];
    for (const major of active.filter((c) => c.parentId === null)) {
      out.push({ id: major.id, label: major.name });
      for (const sub of active) {
        if (sub.parentId === major.id) out.push({ id: sub.id, label: `${subIndent}${sub.name}` });
      }
    }
    return out;
  }, [categories, lang]);

  const selectOptions = useMemo(
    () => [
      { value: '', label: t('focus.allCategories') },
      ...categoryOptions.map((opt) => ({ value: opt.id, label: opt.label })),
    ],
    [categoryOptions, t],
  );

  const effectiveCategoryId = useMemo(() => {
    if (!categoryId || categories.length === 0) return categoryId;
    return categoryOptions.some((o) => o.id === categoryId) ? categoryId : '';
  }, [categories.length, categoryId, categoryOptions]);

  const insightsQuery = useQuery<FocusInsightsReport>({
    queryKey: ['focus-insights', Number(days), effectiveCategoryId || null],
    queryFn: () => focus.insights({ days: Number(days), categoryId: effectiveCategoryId || null }),
    placeholderData: (prev) => prev,
  });

  const report = insightsQuery.data ?? null;
  const breakdown = useMemo(() => report?.categoryBreakdown ?? [], [report?.categoryBreakdown]);
  const barSegments = useMemo(() => breakdown.filter((c) => c.totalFocusMs > 0), [breakdown]);
  const totalBreakdownMs = useMemo(
    () => barSegments.reduce((sum, c) => sum + c.totalFocusMs, 0),
    [barSegments],
  );
  const maxDistractMs = useMemo(
    () => Math.max(1, ...(report?.topDistractors ?? []).map((d) => d.totalMs)),
    [report?.topDistractors],
  );

  const hoveredInBar =
    hoveredCatKey !== null && barSegments.some((c) => categoryRowKey(c) === hoveredCatKey);

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const avgRateText =
    report && report.totalSessions > 0
      ? `${Math.round(Math.max(0, Math.min(1, report.avgFocusRate)) * 100)}%`
      : '—';

  return (
    <div className="fc-insights">
      <div className="fc-ins-filters">
        <Select
          size="sm"
          width={148}
          className="fc-ins-select"
          ariaLabel={t('focus.insights.filterCategory')}
          value={effectiveCategoryId}
          onChange={setCategoryId}
          options={selectOptions}
        />

        <Segmented
          aria-label={t('focus.insights.rangeLabel')}
          value={days}
          onChange={setDays}
          options={[
            { value: '7', label: t('focus.insights.range7d') },
            { value: '30', label: t('focus.insights.range30d') },
          ]}
        />
      </div>

      {insightsQuery.isError ? (
        <div className="set-card fc-diag-card fc-error-card" role="alert">
          <div className="fc-diag-empty">{t('focus.insights.loadError')}</div>
          <Button
            size="sm"
            variant="secondary"
            loading={insightsQuery.isFetching}
            onClick={() => void insightsQuery.refetch()}
          >
            {t('common.retry')}
          </Button>
        </div>
      ) : !report && insightsQuery.isPending ? (
        <div className="set-card fc-review-loading">
          <div className="fc-skeleton-line" style={{ width: '42%' }} />
          <div className="fc-skeleton-bar" />
        </div>
      ) : report ? (
        <>
          <div className="set-card fc-ins-summary">
            <div className="fc-ins-kpi">
              <span className="fc-ins-kpi__val cn-numeric">{formatCompactDuration(report.totalNetFocusMs)}</span>
              <span className="fc-ins-kpi__lbl">{t('focus.insights.totalNetFocus')}</span>
            </div>
            <div className="fc-ins-kpi">
              <span className="fc-ins-kpi__val cn-numeric">{avgRateText}</span>
              <span className="fc-ins-kpi__lbl">{t('focus.insights.avgFocusRate')}</span>
            </div>
            <div className="fc-ins-kpi">
              <span className="fc-ins-kpi__val cn-numeric">
                {t('focus.insights.sessionsTotal', { count: report.totalSessions })}
              </span>
              <span className="fc-ins-kpi__lbl">{t('focus.insights.sessionsLabel')}</span>
            </div>
          </div>

          <section className="set-card fc-diag-card">
            <header className="fc-diag-card__head">
              <h3 className="fc-diag-card__title">{t('focus.insights.topDistractorsTitle')}</h3>
            </header>

            {report.topDistractors.length === 0 ? (
              <div className="fc-diag-empty">{t('focus.insights.noDistractors')}</div>
            ) : (
              <div className="fc-ins-dist-list">
                {report.topDistractors.map((item) => {
                  const ratio = Math.max(4, Math.round((item.totalMs / maxDistractMs) * 100));
                  const meta = [
                    t('focus.insights.sessionOccurrence', { count: item.sessionCount, total: item.totalSessions }),
                    t('focus.insights.totalVisits', { count: item.totalVisits }),
                    item.peakHourRange ? t('focus.insights.peakHours', { range: item.peakHourRange }) : null,
                  ].filter(Boolean).join(' · ');

                  return (
                    <div key={item.key} className="fc-ins-dist-row">
                      <div className="fc-ins-dist-row__top">
                        <div className="fc-ins-dist-row__info">
                          <span className="fc-ins-dist-row__name">{item.domain || item.displayName}</span>
                          <span className="fc-ins-dist-row__meta cn-numeric">{meta}</span>
                        </div>
                        <span className="fc-ins-dist-row__dur cn-numeric">{formatCompactDuration(item.totalMs)}</span>
                      </div>
                      <div className="fc-away-row__track" aria-hidden="true">
                        <span className="fc-away-row__bar" style={{ width: `${ratio}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="set-card fc-ins-cat-card">
            <header className="fc-ins-cat-card__head">
              <h3 className="fc-diag-card__title">{t('focus.insights.categoryBreakdownTitle')}</h3>
            </header>

            {barSegments.length === 0 || totalBreakdownMs <= 0 ? (
              <div className="fc-diag-empty">{t('focus.insights.noCategoryData')}</div>
            ) : (
              <>
                <div className="fc-ins-bar-wrap">
                  <div className="fc-ins-bar" role="group" aria-label={t('focus.insights.categoryBreakdownTitle')}>
                    {barSegments.map((cat) => {
                      const key = categoryRowKey(cat);
                      const name = cat.id === null || !cat.name ? t('focus.insights.uncategorized') : cat.name;
                      const pct = Math.round((cat.totalFocusMs / totalBreakdownMs) * 100);
                      const tip = `${name} · ${formatCompactDuration(cat.totalFocusMs)} (${pct}%)`;
                      return (
                        <button
                          key={key}
                          type="button"
                          className="fc-ins-bar__seg"
                          style={{
                            flex: `${Math.max(1, cat.totalFocusMs)} 1 0`,
                            background: cat.color || 'var(--cn-fill-secondary)',
                          }}
                          data-expandable={cat.subcategories.length > 0 ? 'true' : 'false'}
                          data-dim={(hoveredInBar && hoveredCatKey !== key) || undefined}
                          data-active={(hoveredInBar && hoveredCatKey === key) || undefined}
                          data-tip={tip}
                          data-tip-side="top"
                          aria-label={tip}
                          onMouseEnter={() => setHoveredCatKey(key)}
                          onMouseLeave={() => setHoveredCatKey(null)}
                          onFocus={() => setHoveredCatKey(key)}
                          onBlur={() => setHoveredCatKey(null)}
                          onClick={() => { if (cat.subcategories.length > 0) toggleExpand(key); }}
                        />
                      );
                    })}
                  </div>
                </div>

                <div className="fc-ins-cat-list" onMouseLeave={() => setHoveredCatKey(null)}>
                  {breakdown.map((cat) => {
                    const key = categoryRowKey(cat);
                    const name = cat.id === null || !cat.name ? t('focus.insights.uncategorized') : cat.name;
                    const hasSubs = cat.subcategories.length > 0;
                    const isOpen = hasSubs && expandedKeys.has(key);
                    const inner = (
                      <>
                        <span
                          className="fc-ins-cat-dot"
                          style={{ background: cat.color || 'var(--cn-fill-secondary)' }}
                          aria-hidden="true"
                        />
                        <span className="fc-ins-cat-row__main">
                          <span className="fc-ins-cat-row__name">{name}</span>
                          <span className="fc-ins-cat-row__meta cn-numeric">
                            {t('focus.insights.categorySessions', { count: cat.sessionCount })}
                          </span>
                        </span>
                        <span className="fc-ins-cat-row__dur cn-numeric">{formatCompactDuration(cat.totalFocusMs)}</span>
                        <span className="fc-ins-cat-row__chev-slot" aria-hidden="true">
                          {hasSubs && (
                            <ChevronRight
                              size={14}
                              strokeWidth={1.75}
                              className="fc-ins-cat-row__chev"
                              data-open={isOpen || undefined}
                            />
                          )}
                        </span>
                      </>
                    );

                    return (
                      <div key={key} className="fc-ins-cat-item" data-open={isOpen || undefined}>
                        {hasSubs ? (
                          <button
                            type="button"
                            className="fc-ins-cat-row is-expandable"
                            aria-expanded={isOpen}
                            data-highlight={hoveredCatKey === key || undefined}
                            onMouseEnter={() => setHoveredCatKey(key)}
                            onMouseLeave={() => setHoveredCatKey((cur) => (cur === key ? null : cur))}
                            onClick={() => toggleExpand(key)}
                          >
                            {inner}
                          </button>
                        ) : (
                          <div
                            className="fc-ins-cat-row"
                            data-highlight={hoveredCatKey === key || undefined}
                            onMouseEnter={() => setHoveredCatKey(key)}
                            onMouseLeave={() => setHoveredCatKey((cur) => (cur === key ? null : cur))}
                          >
                            {inner}
                          </div>
                        )}

                        {hasSubs && (
                          <Collapsible open={isOpen}>
                            <div className="fc-ins-sub-drawer">
                              {cat.subcategories.map((sub, idx) => (
                                <div key={sub.id ?? `__unnamed__:${idx}`} className="fc-ins-sub-row">
                                  <span className="fc-ins-sub-row__name">
                                    {sub.name || t('focus.insights.uncategorized')}
                                  </span>
                                  <span className="fc-ins-sub-row__meta cn-numeric">
                                    {t('focus.insights.categorySessions', { count: sub.sessionCount })}
                                  </span>
                                  <span className="fc-ins-sub-row__dur cn-numeric">
                                    {formatCompactDuration(sub.totalFocusMs)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </Collapsible>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
