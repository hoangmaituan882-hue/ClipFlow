// Apple macOS 风格单层液态玻璃迷你月历 Popover（复用 Radix Popover + .cn-popover.cn-glass-thick）：
// 替代浏览器原生 <input type="date"> 与“点日期只能回今天”的单向限制，支持跨月快选与一键回今天。

import * as RadixPopover from '@radix-ui/react-popover';
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { todayDayKey } from './format';

function parseDayKey(dayKey: string): { year: number; month: number; day: number } {
  const [y, m, d] = dayKey.split('-').map(Number);
  const now = new Date();
  return {
    year: y || now.getFullYear(),
    month: m || now.getMonth() + 1,
    day: d || now.getDate(),
  };
}

function makeDayKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function DatePickerPopover({
  dayKey,
  label,
  onSelect,
}: {
  dayKey: string;
  label: string;
  onSelect: (dayKey: string) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const today = todayDayKey();

  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => parseDayKey(dayKey), [dayKey]);
  const [viewYear, setViewYear] = useState(parsed.year);
  const [viewMonth, setViewMonth] = useState(parsed.month);

  useEffect(() => {
    if (open) {
      setViewYear(parsed.year);
      setViewMonth(parsed.month);
    }
  }, [open, parsed.year, parsed.month]);

  const weekdays = useMemo(() => {
    const base = new Date(2026, 0, 5); // Monday
    return Array.from({ length: 7 }, (_, i) => {
      const dt = new Date(base);
      dt.setDate(base.getDate() + i);
      return dt.toLocaleDateString(i18n.language, { weekday: 'narrow' });
    });
  }, [i18n.language]);

  const cells = useMemo(() => {
    const first = new Date(viewYear, viewMonth - 1, 1);
    const firstWd = (first.getDay() + 6) % 7; // Mon=0..Sun=6
    const daysInMonth = new Date(viewYear, viewMonth, 0).getDate();
    const out: ({ key: string; day: number; outside?: boolean } | null)[] = [];
    for (let i = 0; i < firstWd; i += 1) out.push(null);
    for (let d = 1; d <= daysInMonth; d += 1) {
      out.push({ key: makeDayKey(viewYear, viewMonth, d), day: d });
    }
    return out;
  }, [viewYear, viewMonth]);

  const stepMonth = (delta: -1 | 1) => {
    const dt = new Date(viewYear, viewMonth - 1 + delta, 1);
    setViewYear(dt.getFullYear());
    setViewMonth(dt.getMonth() + 1);
  };

  const monthTitle = useMemo(() => {
    const dt = new Date(viewYear, viewMonth - 1, 1);
    return dt.toLocaleDateString(i18n.language, { year: 'numeric', month: 'long' });
  }, [i18n.language, viewYear, viewMonth]);

  return (
    <RadixPopover.Root open={open} onOpenChange={setOpen}>
      <RadixPopover.Trigger asChild>
        <button
          type="button"
          className="st-date-pill cn-numeric"
          aria-label={isZh ? '选择日期' : 'Choose date'}
        >
          <Calendar size={12.5} strokeWidth={1.5} style={{ opacity: 0.65, flex: 'none' }} aria-hidden="true" />
          <span>{label}</span>
        </button>
      </RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          className="cn-popover cn-glass-thick st-minical"
          align="center"
          sideOffset={6}
          collisionPadding={10}
        >
          <div className="st-minical__head">
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 24, height: 24 }}
              aria-label={isZh ? '上个月' : 'Previous month'}
              onClick={() => stepMonth(-1)}
            >
              <ChevronLeft size={14} strokeWidth={1.5} />
            </button>
            <span className="st-minical__title cn-numeric">{monthTitle}</span>
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 24, height: 24 }}
              aria-label={isZh ? '下个月' : 'Next month'}
              onClick={() => stepMonth(1)}
            >
              <ChevronRight size={14} strokeWidth={1.5} />
            </button>
          </div>

          <div className="st-minical__wds">
            {weekdays.map((wd, i) => (
              <span key={i}>{wd}</span>
            ))}
          </div>

          <div className="st-minical__grid cn-numeric">
            {cells.map((cell, i) => {
              if (!cell) return <span key={`b-${i}`} />;
              const isSelected = cell.key === dayKey;
              const isToday = cell.key === today;
              const isFuture = cell.key > today;
              return (
                <button
                  key={cell.key}
                  type="button"
                  className={`st-minical__day${isSelected ? ' is-selected' : ''}${isToday ? ' is-today' : ''}${isFuture ? ' is-future' : ''}`}
                  onClick={() => {
                    onSelect(cell.key);
                    setOpen(false);
                  }}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>

          {dayKey !== today && (
            <div className="st-minical__foot">
              <button
                type="button"
                className="st-minical__today"
                onClick={() => {
                  onSelect(today);
                  setOpen(false);
                }}
              >
                {isZh ? '回到今天' : 'Jump to Today'}
              </button>
            </div>
          )}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
}
