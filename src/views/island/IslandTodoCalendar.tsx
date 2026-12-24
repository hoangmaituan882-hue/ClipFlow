// 两段式自适应「待办 + 月历」面板（参考 Nusa TodoList 弹性展宽）：
// - 紧凑态（420×184）：左侧滚轮完成数（1/3）+「新待办 / 月历」双胶囊按钮，右侧圆角待办清单（可直接在岛上勾选回写便签）；
// - 展宽态（644×206）：岛体原地向右展宽 + 微增高，右侧平滑滑出带「周 / 月」分段开关的完整交互日历。

import './styles/panel-calendar.css';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Calendar as CalendarIcon, Check, ChevronLeft, ChevronRight, Plus, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { NoteItem } from '@/lib/types';
import { NoteStickerThumb } from '@/views/notes/NoteStickerLayer';

import {
  eventsOnDay,
  formatRange,
  monthCells,
  startOfDay,
  type IslandEvent,
  type IslandTodoItem,
} from './islandData';
import { extractNoteTodos } from './islandTodoModel';

/** 上下滚轮数字槽：完成数变化时按弹簧垂直滚动（参考 Nusa .td-n） */
function OdometerRatio({ done, total }: { done: number; total: number }) {
  const key = `${done}/${total}`;
  return (
    <span className="isl-todo__ratio cn-numeric">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={key}
          className="isl-todo__ratio-val"
          initial={{ y: '75%', opacity: 0 }}
          animate={{
            y: '0%',
            opacity: 1,
            transition: { duration: 0.42, ease: [0.34, 1.32, 0.5, 1] },
          }}
          exit={{ y: '-75%', opacity: 0, transition: { duration: 0.22, ease: [0.4, 0, 1, 1] } }}
        >
          {key}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

export function TodoCalendarPanel({
  events,
  todos: todosProp,
  noteItems,
  now,
  mondayFirst,
  lang,
  calendarOpen,
  onToggleCalendar,
  onToggleTodo,
  onToggleEventDone,
  onQuickAddTodo,
  onOpenNote,
  onInputFocusChange,
}: {
  events: IslandEvent[];
  todos?: IslandTodoItem[];
  noteItems?: NoteItem[];
  now: number;
  mondayFirst: boolean;
  lang: string;
  calendarOpen: boolean;
  onToggleCalendar: () => void;
  onToggleTodo: (item: IslandTodoItem) => void;
  onToggleEventDone: (ev: IslandEvent) => void;
  onQuickAddTodo: (text: string) => void;
  onOpenNote: (noteId: string) => void;
  onInputFocusChange: (focused: boolean) => void;
}) {
  const { t } = useTranslation();
  const reduce = useReducedMotion() ?? false;
  const todos = useMemo(() => todosProp ?? extractNoteTodos(noteItems ?? []), [todosProp, noteItems]);
  const today = startOfDay(now);
  const [monthOffset, setMonthOffset] = useState(0);
  const [calView, setCalView] = useState<'week' | 'month'>('month');
  const [selectedDay, setSelectedDay] = useState<number | null>(null);
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    onInputFocusChange(adding);
    if (adding) {
      const id = window.setTimeout(() => inputRef.current?.focus(), 40);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [adding, onInputFocusChange]);

  useEffect(() => () => onInputFocusChange(false), [onInputFocusChange]);

  const shownDay = hoverDay ?? selectedDay ?? today;
  const isTodayShown = shownDay === today;
  const nowDate = new Date(now);
  const viewDate = new Date(nowDate.getFullYear(), nowDate.getMonth() + monthOffset, 1);
  const viewYear = viewDate.getFullYear();
  const viewMonth = viewDate.getMonth();

  const cells = useMemo(() => monthCells(viewYear, viewMonth, mondayFirst), [viewYear, viewMonth, mondayFirst]);
  const eventByDay = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const ev of events) {
      const d = startOfDay(ev.startMs);
      const list = map.get(d) ?? [];
      if (list.length < 3) list.push(ev.color);
      map.set(d, list);
    }
    return map;
  }, [events]);

  // 周视图：只展示包含当前基准日的那一行 7 天
  const weekDays = useMemo(() => {
    const base = new Date(selectedDay ?? today);
    const offset = (base.getDay() + (mondayFirst ? 6 : 0)) % 7;
    const start = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset);
    return Array.from({ length: 7 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i).getTime());
  }, [selectedDay, today, mondayFirst]);

  const isEn = lang.startsWith('en');
  const monthFmt = new Intl.DateTimeFormat(lang, {
    month: isEn ? 'short' : 'long',
    year: 'numeric',
  });
  const narrowFmt = new Intl.DateTimeFormat(lang, { weekday: 'narrow' });
  const heads = Array.from({ length: 7 }, (_, i) => narrowFmt.format(new Date(2024, 0, 7 + i + (mondayFirst ? 1 : 0))));
  const weekendCol = (col: number) => (mondayFirst ? col >= 5 : col === 0 || col === 6);

  const dayEvents = eventsOnDay(events, shownDay);

  // 今天视图同时展示便签待办 + 今日日程；查看其他日期时展示该日日程
  const totalCount = isTodayShown ? todos.length + dayEvents.length : dayEvents.length;
  const doneCount = isTodayShown
    ? todos.filter((x) => x.done).length + dayEvents.filter((e) => e.done).length
    : dayEvents.filter((e) => e.done).length;

  const submitDraft = () => {
    const clean = draft.trim();
    if (clean) onQuickAddTodo(clean);
    setDraft('');
    setAdding(false);
  };

  return (
    <div className={`isl-todo${calendarOpen ? ' is-wide' : ''}`}>
      {/* 左侧摘要列：完成比滚轮 + 新待办 / 月历开关 */}
      <div className="isl-todo__left">
        <div className="isl-todo__stat">
          <OdometerRatio done={doneCount} total={totalCount} />
          <span className="isl-todo__caption">
            {isTodayShown
              ? t('island.todoDoneToday')
              : new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric' }).format(shownDay)}
          </span>
          <span className="isl-todo__pbar" aria-hidden="true">
            <i style={{ width: `${totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0}%` }} />
          </span>
        </div>

        <div className="isl-todo__btns">
          <button
            type="button"
            className={`isl-todo__pill${adding ? ' is-on' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              setAdding((v) => !v);
            }}
          >
            <span className="isl-todo__plus">
              {adding ? <X size={10} strokeWidth={2.8} /> : <Plus size={10} strokeWidth={2.8} />}
            </span>
            <span>{t('island.todoAdd')}</span>
          </button>

          <button
            type="button"
            className={`isl-todo__pill${calendarOpen ? ' is-on' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCalendar();
            }}
          >
            <CalendarIcon size={11} strokeWidth={2.2} />
            <span>{calendarOpen ? t('island.todoHideCal') : t('island.todoShowCal')}</span>
          </button>
        </div>
      </div>

      {/* 中间任务圆角框 */}
      <motion.div
        layout={!reduce}
        transition={{ type: 'spring', stiffness: 420, damping: 34 }}
        className="isl-todo__list-box"
        onClick={(e) => e.stopPropagation()}
      >
        <AnimatePresence initial={false}>
          {adding && (
            <motion.form
              key="add-form"
              className="isl-todo__add-row"
              initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0, marginBottom: -6 }}
              animate={{ opacity: 1, height: 'auto', marginBottom: 0 }}
              exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0, marginBottom: -6 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              style={{ overflow: 'hidden' }}
              onSubmit={(e) => {
                e.preventDefault();
                submitDraft();
              }}
            >
              <input
                ref={inputRef}
                type="text"
                className="isl-todo__input"
                placeholder={t('island.todoPlaceholder')}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setAdding(false);
                    setDraft('');
                  }
                }}
              />
              <button type="submit" className="isl-todo__save" aria-label={t('island.todoAdd')}>
                <Check size={12} strokeWidth={2.8} />
              </button>
            </motion.form>
          )}
        </AnimatePresence>

        <div className="isl-todo__items">
          {totalCount === 0 && !adding ? (
            <div className="isl-todo__empty">
              <span>{t('island.noEvents')}</span>
              <em>{t('island.dayClear')}</em>
            </div>
          ) : (
            <>
              {dayEvents.map((ev) => (
                <div key={`ev-${ev.id}`} className={`isl-todo__row${ev.done ? ' is-done' : ''}`}>
                  <button
                    type="button"
                    className={`isl-todo__chk${ev.done ? ' is-checked' : ''}`}
                    style={{ '--chk-c': ev.color } as React.CSSProperties}
                    aria-label={t('island.markDone')}
                    onClick={() => onToggleEventDone(ev)}
                  >
                    {ev.done && <Check size={9} strokeWidth={3} />}
                  </button>
                  <button
                    type="button"
                    className="isl-todo__row-text"
                    onClick={() => onOpenNote(ev.noteId)}
                    title={ev.title}
                  >
                    <span>{ev.title}</span>
                    <em className="cn-numeric">{formatRange(ev)}</em>
                  </button>
                </div>
              ))}

              {isTodayShown &&
                todos.map((td) => (
                  <div key={`td-${td.id}`} className={`isl-todo__row${td.done ? ' is-done' : ''}`}>
                    <button
                      type="button"
                      className={`isl-todo__chk${td.done ? ' is-checked' : ''}`}
                      style={{ '--chk-c': td.paperBg ?? td.color } as React.CSSProperties}
                      aria-label={t('island.markDone')}
                      onClick={() => onToggleTodo(td)}
                    >
                      {td.done && <Check size={9} strokeWidth={3} />}
                    </button>
                    <button
                      type="button"
                      className="isl-todo__row-text"
                      onClick={() => onOpenNote(td.noteId)}
                      title={td.text}
                    >
                      {td.stickerId && (
                        <NoteStickerThumb
                          source={td.stickerSource}
                          assetId={td.stickerId}
                          size={13}
                        />
                      )}
                      <span>{td.text}</span>
                      {td.timeHint && <em className="cn-numeric">{td.timeHint}</em>}
                    </button>
                  </div>
                ))}
            </>
          )}
        </div>
      </motion.div>

      {/* 右侧可原地展宽的周 / 月日历 */}
      <AnimatePresence initial={false}>
        {calendarOpen && (
          <motion.div
            key="cal-drawer"
            className="isl-todo__cal"
            initial={{ opacity: 0, x: 18 }}
            animate={{
              opacity: 1,
              x: 0,
              transition: { duration: 0.24, delay: 0.05, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{ opacity: 0, x: 14, transition: { duration: 0.12, ease: [0.4, 0, 1, 1] } }}
            onMouseLeave={() => setHoverDay(null)}
          >
            <span className="isl-todo__divider" aria-hidden="true" />
            <div className="isl-todo__cal-inner">
              <div className="isl-todo__cal-top">
                <button
                  type="button"
                  className="isl-todo__cal-month"
                  title={t('island.backToday')}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMonthOffset(0);
                    setSelectedDay(null);
                  }}
                >
                  {monthFmt.format(viewDate)}
                </button>
                <div className="isl-todo__cal-tools">
                  <div className="isl-todo__seg" role="group" aria-label={t('island.calendar')}>
                    <button
                      type="button"
                      className={calView === 'week' ? 'is-active' : ''}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCalView('week');
                      }}
                    >
                      {calView === 'week' && (
                        <motion.span
                          layoutId={reduce ? undefined : 'isl-todo-seg-bg'}
                          className="isl-todo__seg-bg"
                          transition={{ type: 'spring', stiffness: 520, damping: 36 }}
                        />
                      )}
                      <span className="isl-todo__seg-txt">{t('island.calWeek')}</span>
                    </button>
                    <button
                      type="button"
                      className={calView === 'month' ? 'is-active' : ''}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCalView('month');
                      }}
                    >
                      {calView === 'month' && (
                        <motion.span
                          layoutId={reduce ? undefined : 'isl-todo-seg-bg'}
                          className="isl-todo__seg-bg"
                          transition={{ type: 'spring', stiffness: 520, damping: 36 }}
                        />
                      )}
                      <span className="isl-todo__seg-txt">{t('island.calMonth')}</span>
                    </button>
                  </div>
                  <button
                    type="button"
                    className="isl-cal__mnav"
                    aria-label={t('island.prevMonth')}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMonthOffset((m) => m - 1);
                    }}
                  >
                    <ChevronLeft size={12} strokeWidth={2.4} />
                  </button>
                  <button
                    type="button"
                    className="isl-cal__mnav"
                    aria-label={t('island.nextMonth')}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMonthOffset((m) => m + 1);
                    }}
                  >
                    <ChevronRight size={12} strokeWidth={2.4} />
                  </button>
                </div>
              </div>

              <div className={`isl-cal__grid${calView === 'week' ? ' is-week' : ''}`}>
                {heads.map((h, i) => (
                  <span key={`h${i}`} className={`isl-cal__head${weekendCol(i) ? ' is-weekend' : ''}`}>
                    {h}
                  </span>
                ))}
                {(calView === 'week' ? weekDays : cells).map((cell, i) => {
                  if (cell === null) return <span key={`e${i}`} />;
                  const col = i % 7;
                  const isToday = cell === today;
                  const isLocked = cell === selectedDay && !isToday;
                  const isShown = cell === shownDay && !isToday;
                  const dots = eventByDay.get(cell);
                  return (
                    <button
                      key={cell}
                      type="button"
                      className={`isl-cal__cell cn-numeric${weekendCol(col) ? ' is-weekend' : ''}${isToday ? ' is-today' : ''}${
                        isShown ? ' is-selected' : ''
                      }${isLocked ? ' is-locked' : ''}`}
                      onMouseEnter={() => setHoverDay(cell)}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedDay((cur) => (cell === today || cur === cell ? null : cell));
                      }}
                    >
                      {new Date(cell).getDate()}
                      {dots && !isToday && !isShown && (
                        <span className="isl-cal__dots">
                          {dots.map((c, di) => (
                            <i key={di} style={{ background: c }} />
                          ))}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
