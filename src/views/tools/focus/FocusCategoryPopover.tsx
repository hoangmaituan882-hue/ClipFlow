// 分类规则与设置紧凑 Popover（静止暂停时长、音频保活、全屏策略、分心规则 CRUD、归档与删除）。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, GitMerge, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { focus } from '@/lib/ipc/focus';
import type {
  FocusCategory,
  FocusFullscreenPolicy,
  FocusRuleMatchKind,
  FocusRuleVerdict,
} from '@/lib/types/focus';
import { Button, IconButton, Switch } from '@/ui/controls';
import { confirmDialog, notify, useDialogStore } from '@/ui/host';

const AUTO_PAUSE_PRESETS = [
  { ms: -1, label: 'default' },
  { ms: 180_000, label: '3m' },
  { ms: 300_000, label: '5m' },
  { ms: 600_000, label: '10m' },
  { ms: 0, label: 'off' },
] as const;

const FULLSCREEN_POLICIES: readonly FocusFullscreenPolicy[] = ['auto', 'always_on_top', 'hide'];

function handleRadioKeyDown<T>(
  e: ReactKeyboardEvent<HTMLButtonElement>,
  items: readonly T[],
  idx: number,
  onSelect: (value: T) => void,
) {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowDown' && e.key !== 'ArrowLeft' && e.key !== 'ArrowUp') {
    return;
  }
  e.preventDefault();
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
  const nextIdx = (idx + step + items.length) % items.length;
  onSelect(items[nextIdx]!);
  e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIdx]?.focus();
}

export function FocusCategoryPopover({
  category,
  categories,
  onClose,
  onCategoriesChanged,
  onRemoved,
}: {
  category: FocusCategory;
  categories: FocusCategory[];
  onClose: () => void;
  onCategoriesChanged: () => void;
  onRemoved: (id: string) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const popRef = useRef<HTMLDivElement>(null);

  const [ruleKind, setRuleKind] = useState<FocusRuleMatchKind>('app');
  const [rulePattern, setRulePattern] = useState('');
  const [ruleVerdict, setRuleVerdict] = useState<FocusRuleVerdict>('aligned');
  const [merging, setMerging] = useState(false);
  const [mergeTargetId, setMergeTargetId] = useState('');

  useEffect(() => {
    setRulePattern('');
    setMerging(false);
    setMergeTargetId('');
  }, [category.id]);

  const mergeTargets = useMemo(() => {
    const byId = new Map(categories.map((c) => [c.id, c]));
    return categories
      .filter((c) => !c.archived && c.id !== category.id && c.parentId !== category.id)
      .map((c) => ({
        id: c.id,
        label: c.parentId && byId.has(c.parentId) ? `${byId.get(c.parentId)!.name} · ${c.name}` : c.name,
      }));
  }, [categories, category.id]);

  const effectiveMergeTargetId = mergeTargets.some((m) => m.id === mergeTargetId)
    ? mergeTargetId
    : (mergeTargets[0]?.id ?? '');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (useDialogStore.getState().request !== null) return;
      if (e.key === 'Escape') onClose();
    };
    const onDown = (e: PointerEvent) => {
      if (useDialogStore.getState().request !== null) return;
      const target = e.target as Element | null;
      if (target?.closest('.cn-dialog, .cn-dialog-overlay, .fc-cats__gear')) return;
      if (popRef.current && !popRef.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [onClose]);

  const rulesQuery = useQuery({
    queryKey: ['focus-rules', category.id],
    queryFn: () => focus.listRules(category.id),
  });

  const handleUpdate = async (patch: Partial<FocusCategory>) => {
    try {
      await focus.saveCategory({
        id: category.id,
        parentId: category.parentId,
        name: patch.name ?? category.name,
        icon: patch.icon ?? category.icon,
        color: patch.color ?? category.color,
        archetype: patch.archetype ?? category.archetype,
        defaultMode: patch.defaultMode ?? category.defaultMode,
        defaultDurationMs: patch.defaultDurationMs ?? category.defaultDurationMs,
        autoPauseStaticMs: patch.autoPauseStaticMs ?? category.autoPauseStaticMs,
        audioKeepsAlive: patch.audioKeepsAlive ?? category.audioKeepsAlive,
        fullscreenPolicy: patch.fullscreenPolicy ?? category.fullscreenPolicy,
      });
      onCategoriesChanged();
    } catch (err) {
      notify.error(err);
    }
  };

  const handleAddRule = async () => {
    const pat = rulePattern.trim();
    if (!pat) return;
    try {
      await focus.saveRule({
        categoryId: category.id,
        matchKind: ruleKind,
        pattern: pat,
        verdict: ruleVerdict,
      });
      setRulePattern('');
      void qc.invalidateQueries({ queryKey: ['focus-rules', category.id] });
    } catch (err) {
      notify.error(err);
    }
  };

  const handleDeleteRule = async (id: number) => {
    try {
      await focus.deleteRule(id);
      void qc.invalidateQueries({ queryKey: ['focus-rules', category.id] });
    } catch (err) {
      notify.error(err);
    }
  };

  const handleRemove = async (mode: 'archive' | 'delete') => {
    const ok = await confirmDialog({
      title: mode === 'archive' ? t('focus.archiveCategory') : t('focus.deleteCategory'),
      body:
        mode === 'archive'
          ? t('focus.confirmArchiveCategory', { name: category.name })
          : t('focus.confirmDeleteCategory', { name: category.name }),
      confirmLabel: mode === 'archive' ? t('focus.archiveCategory') : t('common.delete'),
      danger: mode === 'delete',
    });
    if (!ok) return;
    try {
      await focus.deleteCategory(category.id, mode);
      onRemoved(category.id);
      onClose();
      onCategoriesChanged();
    } catch (err) {
      notify.error(err);
    }
  };

  const handleMerge = async () => {
    const target = mergeTargets.find((m) => m.id === effectiveMergeTargetId);
    if (!target) return;
    const ok = await confirmDialog({
      title: t('focus.mergeCategory'),
      body: t('focus.confirmMergeCategory', { name: category.name, target: target.label }),
      confirmLabel: t('focus.mergeConfirm'),
      danger: true,
    });
    if (!ok) return;
    try {
      await focus.deleteCategory(category.id, 'merge', target.id);
      void qc.invalidateQueries({ queryKey: ['focus-rules', target.id] });
      void qc.invalidateQueries({ queryKey: ['focus-recent-sessions'] });
      void qc.invalidateQueries({ queryKey: ['focus-recent-presets'] });
      onRemoved(category.id);
      onClose();
      onCategoriesChanged();
    } catch (err) {
      notify.error(err);
    }
  };

  const ruleKindLabel = (kind: FocusRuleMatchKind) => {
    if (kind === 'domain') return t('focus.ruleKindDomain');
    if (kind === 'title') return t('focus.ruleKindTitle');
    if (kind === 'keyword') return t('focus.ruleKindKeyword');
    return t('focus.ruleKindApp');
  };

  const ruleVerdictLabel = (verdict: FocusRuleVerdict) => {
    if (verdict === 'distract') return t('focus.ruleVerdictDistract');
    if (verdict === 'neutral') return t('focus.ruleVerdictNeutral');
    return t('focus.ruleVerdictAligned');
  };

  const autoPauseActiveIdx = AUTO_PAUSE_PRESETS.findIndex((p) =>
    p.ms === -1 ? category.autoPauseStaticMs < 0 : category.autoPauseStaticMs === p.ms,
  );
  const fullscreenActiveIdx = FULLSCREEN_POLICIES.indexOf(category.fullscreenPolicy);
  const fullscreenLabel = (policy: FocusFullscreenPolicy) => {
    if (policy === 'always_on_top') return t('focus.policyTop');
    if (policy === 'hide') return t('focus.policyHide');
    return t('focus.policyAuto');
  };

  return (
    <div ref={popRef} className="fc-cat-pop" role="dialog" aria-label={t('focus.categorySettings')}>
      <div className="fc-cat-pop__head">
        <span className="fc-chip__dot" style={{ background: category.color }} aria-hidden="true" />
        <span className="fc-cat-pop__title">{category.name}</span>
        <IconButton icon={X} size="sm" label={t('common.close')} onClick={onClose} />
      </div>

      <div className="fc-cat-pop__sec">
        <div className="fc-cat-pop__row">
          <span>{t('focus.autoPauseLabel')}</span>
          <div className="fc-pill-group" role="radiogroup" aria-label={t('focus.autoPauseLabel')}>
            {AUTO_PAUSE_PRESETS.map((p, idx) => {
              const checked = idx === autoPauseActiveIdx;
              const focusable = autoPauseActiveIdx === -1 ? idx === 0 : checked;
              return (
                <button
                  key={p.ms}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  tabIndex={focusable ? 0 : -1}
                  className="fc-mini-pill cn-numeric"
                  data-active={checked || undefined}
                  onKeyDown={(e) =>
                    handleRadioKeyDown(e, AUTO_PAUSE_PRESETS, idx, (next) => {
                      void handleUpdate({ autoPauseStaticMs: next.ms });
                    })
                  }
                  onClick={() => void handleUpdate({ autoPauseStaticMs: p.ms })}
                >
                  {p.label === 'default'
                    ? t('focus.autoPauseDefault')
                    : p.label === 'off'
                      ? t('focus.autoPauseOff')
                      : p.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="fc-cat-pop__row">
          <span>{t('focus.audioKeepsAlive')}</span>
          <Switch
            checked={category.audioKeepsAlive}
            label={t('focus.audioKeepsAlive')}
            onChange={(checked) => void handleUpdate({ audioKeepsAlive: checked })}
          />
        </div>

        <div className="fc-cat-pop__row">
          <span>{t('focus.fullscreenPolicy')}</span>
          <div className="fc-pill-group" role="radiogroup" aria-label={t('focus.fullscreenPolicy')}>
            {FULLSCREEN_POLICIES.map((val, idx) => {
              const checked = category.fullscreenPolicy === val;
              const focusable = fullscreenActiveIdx === -1 ? idx === 0 : checked;
              return (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  tabIndex={focusable ? 0 : -1}
                  className="fc-mini-pill"
                  data-active={checked || undefined}
                  onKeyDown={(e) =>
                    handleRadioKeyDown(e, FULLSCREEN_POLICIES, idx, (next) => {
                      void handleUpdate({ fullscreenPolicy: next });
                    })
                  }
                  onClick={() => void handleUpdate({ fullscreenPolicy: val })}
                >
                  {fullscreenLabel(val)}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="fc-cat-pop__sec">
        <div className="fc-cat-pop__caption">{t('focus.rulesTitle')}</div>
        <div className="fc-rule-list">
          {(rulesQuery.data ?? []).length === 0 ? (
            <div className="fc-rule-empty">{t('focus.rulesEmpty')}</div>
          ) : (
            (rulesQuery.data ?? []).map((rule) => (
              <div key={rule.id} className="fc-rule-row">
                <span className="fc-rule-kind">{ruleKindLabel(rule.matchKind)}</span>
                <span className="fc-rule-pat">{rule.pattern}</span>
                <span className="fc-rule-verdict" data-verdict={rule.verdict}>
                  {ruleVerdictLabel(rule.verdict)}
                </span>
                <button
                  type="button"
                  className="fc-rule-del"
                  aria-label={t('common.delete')}
                  onClick={() => void handleDeleteRule(rule.id)}
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              </div>
            ))
          )}
        </div>

        <div className="fc-rule-add">
          <select
            className="fc-rule-select"
            aria-label={t('focus.ruleKindLabel')}
            value={ruleKind}
            onChange={(e) => setRuleKind(e.target.value as FocusRuleMatchKind)}
          >
            <option value="app">{t('focus.ruleKindApp')}</option>
            <option value="domain">{t('focus.ruleKindDomain')}</option>
            <option value="title">{t('focus.ruleKindTitle')}</option>
            <option value="keyword">{t('focus.ruleKindKeyword')}</option>
          </select>
          <input
            type="text"
            className="fc-rule-input"
            aria-label={t('focus.rulePatternPlaceholder')}
            value={rulePattern}
            placeholder={t('focus.rulePatternPlaceholder')}
            onChange={(e) => setRulePattern(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleAddRule();
              }
            }}
          />
          <button
            type="button"
            className="fc-mini-pill"
            data-verdict={ruleVerdict}
            onClick={() => setRuleVerdict((v) => (v === 'aligned' ? 'distract' : 'aligned'))}
          >
            {ruleVerdictLabel(ruleVerdict)}
          </button>
          <Button size="sm" variant="secondary" disabled={!rulePattern.trim()} onClick={() => void handleAddRule()}>
            {t('focus.addRule')}
          </Button>
        </div>
      </div>

      {merging && mergeTargets.length > 0 ? (
        <div className="fc-cat-pop__merge">
          <select
            className="fc-rule-select fc-cat-pop__merge-select"
            aria-label={t('focus.mergeCategory')}
            value={effectiveMergeTargetId}
            onChange={(e) => setMergeTargetId(e.target.value)}
          >
            {mergeTargets.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          <Button size="sm" variant="primary" disabled={!effectiveMergeTargetId} onClick={() => void handleMerge()}>
            {t('focus.mergeConfirm')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setMerging(false)}>
            {t('common.cancel')}
          </Button>
        </div>
      ) : (
        <div className="fc-cat-pop__foot">
          {mergeTargets.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              icon={GitMerge}
              onClick={() => {
                setMergeTargetId(mergeTargets[0]!.id);
                setMerging(true);
              }}
            >
              {t('focus.mergeInto')}
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={Archive} onClick={() => void handleRemove('archive')}>
            {t('focus.archiveCategory')}
          </Button>
          {!category.builtin && (
            <Button size="sm" variant="danger" icon={Trash2} onClick={() => void handleRemove('delete')}>
              {t('focus.deleteCategory')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
