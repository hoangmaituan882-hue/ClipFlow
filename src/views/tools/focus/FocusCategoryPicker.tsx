// 两级分类选择器（大类 → 平滑展开小类）+ 原地无边框 `+` 新建（零弹窗）+ 规则设置入口。

import { Plus, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { focus } from '@/lib/ipc/focus';
import type { FocusCategory } from '@/lib/types/focus';
import { Collapsible, IconButton } from '@/ui/controls';
import { notify } from '@/ui/host';

import { FocusCategoryPopover } from './FocusCategoryPopover';
import { CATEGORY_SWATCHES } from './focusUtils';

export interface FocusCategoryPickerProps {
  categories: FocusCategory[];
  selectedMajorId: string | null;
  selectedSubId: string | null;
  onSelectMajor: (cat: FocusCategory | null) => void;
  onSelectSub: (cat: FocusCategory | null) => void;
  onCategoriesChanged: () => void;
}

export function FocusCategoryPicker({
  categories,
  selectedMajorId,
  selectedSubId,
  onSelectMajor,
  onSelectSub,
  onCategoriesChanged,
}: FocusCategoryPickerProps) {
  const { t } = useTranslation();

  const [addingMajor, setAddingMajor] = useState(false);
  const [newMajorName, setNewMajorName] = useState('');
  const [newMajorColor, setNewMajorColor] = useState<string>(CATEGORY_SWATCHES[0]);
  const [addingSub, setAddingSub] = useState(false);
  const [newSubName, setNewSubName] = useState('');
  const [saving, setSaving] = useState(false);
  const [editingCatId, setEditingCatId] = useState<string | null>(null);

  const majorInputRef = useRef<HTMLInputElement>(null);
  const subInputRef = useRef<HTMLInputElement>(null);

  const visibleCats = useMemo(
    () =>
      categories
        .filter((c) => !c.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
    [categories],
  );
  const majorCats = useMemo(() => visibleCats.filter((c) => c.parentId === null), [visibleCats]);
  const selectedMajor = useMemo(
    () => majorCats.find((c) => c.id === selectedMajorId) ?? null,
    [majorCats, selectedMajorId],
  );
  const subCats = useMemo(
    () => (selectedMajor ? visibleCats.filter((c) => c.parentId === selectedMajor.id) : []),
    [visibleCats, selectedMajor],
  );
  const editingCat = useMemo(
    () => (editingCatId ? visibleCats.find((c) => c.id === editingCatId) ?? null : null),
    [visibleCats, editingCatId],
  );

  useEffect(() => { if (addingMajor) majorInputRef.current?.focus(); }, [addingMajor]);
  useEffect(() => { if (addingSub) subInputRef.current?.focus(); }, [addingSub]);
  useEffect(() => {
    setAddingSub(false);
    setNewSubName('');
  }, [selectedMajorId]);

  const handleCreateMajor = async () => {
    const name = newMajorName.trim();
    if (!name || saving) {
      setAddingMajor(false);
      setNewMajorName('');
      return;
    }
    setSaving(true);
    try {
      const created = await focus.saveCategory({
        parentId: null,
        name,
        color: newMajorColor,
        archetype: 'custom',
        defaultMode: 'countdown',
        defaultDurationMs: 25 * 60_000,
      });
      setAddingMajor(false);
      setNewMajorName('');
      onCategoriesChanged();
      onSelectMajor(created);
      onSelectSub(null);
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateSub = async () => {
    const name = newSubName.trim();
    if (!name || !selectedMajor || saving) {
      setAddingSub(false);
      setNewSubName('');
      return;
    }
    setSaving(true);
    try {
      const created = await focus.saveCategory({
        parentId: selectedMajor.id,
        name,
        color: selectedMajor.color,
        archetype: selectedMajor.archetype,
        defaultMode: selectedMajor.defaultMode,
        defaultDurationMs: selectedMajor.defaultDurationMs,
        autoPauseStaticMs: selectedMajor.autoPauseStaticMs,
        audioKeepsAlive: selectedMajor.audioKeepsAlive,
        fullscreenPolicy: selectedMajor.fullscreenPolicy,
      });
      setAddingSub(false);
      setNewSubName('');
      onCategoriesChanged();
      onSelectSub(created);
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  const openCatPopover = (e: MouseEvent, catId: string) => {
    e.preventDefault();
    setEditingCatId((cur) => (cur === catId ? null : catId));
  };

  const onMajorKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); void handleCreateMajor(); }
    else if (e.key === 'Escape') { setAddingMajor(false); setNewMajorName(''); }
  };
  const onSubKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); void handleCreateSub(); }
    else if (e.key === 'Escape') { setAddingSub(false); setNewSubName(''); }
  };

  const activeTargetId = subCats.find((c) => c.id === selectedSubId)?.id ?? selectedMajor?.id ?? null;

  return (
    <div className="fc-cats">
      <div className="fc-cats__row">
        {majorCats.map((cat) => {
          const active = selectedMajorId === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              className="fc-chip"
              aria-pressed={active}
              data-active={active || undefined}
              onClick={() => {
                onSelectMajor(active ? null : cat);
                onSelectSub(null);
              }}
              onContextMenu={(e) => openCatPopover(e, cat.id)}
            >
              <span className="fc-chip__dot" style={{ background: cat.color }} aria-hidden="true" />
              <span>{cat.name}</span>
            </button>
          );
        })}

        {addingMajor ? (
          <div
            className="fc-inline-add"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null) && !newMajorName.trim()) {
                setAddingMajor(false);
              }
            }}
          >
            <span className="fc-chip__dot" style={{ background: newMajorColor }} aria-hidden="true" />
            <input
              ref={majorInputRef}
              type="text"
              className="fc-inline-add__input"
              aria-label={t('focus.addCategory')}
              value={newMajorName}
              maxLength={24}
              placeholder={t('focus.categoryPlaceholder')}
              onChange={(e) => setNewMajorName(e.target.value)}
              onKeyDown={onMajorKey}
            />
            <div className="fc-swatches" role="radiogroup" aria-label={t('focus.categoryColor')}>
              {CATEGORY_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  role="radio"
                  aria-checked={newMajorColor === hex}
                  className="fc-swatch"
                  style={{ background: hex }}
                  data-active={newMajorColor === hex || undefined}
                  aria-label={hex}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setNewMajorColor(hex)}
                />
              ))}
            </div>
            <button
              type="button"
              className="fc-inline-add__btn"
              aria-label={t('focus.addCategory')}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleCreateMajor()}
            >
              <Plus size={12} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="fc-inline-add__btn"
              aria-label={t('common.cancel')}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setAddingMajor(false);
                setNewMajorName('');
              }}
            >
              <X size={12} strokeWidth={2} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="fc-chip fc-chip--add"
            title={t('focus.addCategory')}
            aria-label={t('focus.addCategory')}
            onClick={() => setAddingMajor(true)}
          >
            <Plus size={13} strokeWidth={1.75} />
          </button>
        )}

        {activeTargetId && (
          <IconButton
            icon={SlidersHorizontal}
            size="sm"
            label={t('focus.categorySettings')}
            active={editingCatId === activeTargetId}
            className="fc-cats__gear"
            onClick={() => setEditingCatId((cur) => (cur === activeTargetId ? null : activeTargetId))}
          />
        )}
      </div>

      <Collapsible open={selectedMajor !== null}>
        {selectedMajor && (
          <div className="fc-cats__row fc-cats__row--sub">
            <button
              type="button"
              className="fc-chip fc-chip--sub"
              aria-pressed={selectedSubId === null}
              data-active={selectedSubId === null || undefined}
              onClick={() => onSelectSub(null)}
            >
              {t('focus.allSubcategories')}
            </button>
            {subCats.map((sub) => (
              <button
                key={sub.id}
                type="button"
                className="fc-chip fc-chip--sub"
                aria-pressed={selectedSubId === sub.id}
                data-active={selectedSubId === sub.id || undefined}
                onClick={() => onSelectSub(selectedSubId === sub.id ? null : sub)}
                onContextMenu={(e) => openCatPopover(e, sub.id)}
              >
                {sub.name}
              </button>
            ))}
            {addingSub ? (
              <div
                className="fc-inline-add fc-inline-add--sub"
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null) && !newSubName.trim()) {
                    setAddingSub(false);
                  }
                }}
              >
                <input
                  ref={subInputRef}
                  type="text"
                  className="fc-inline-add__input"
                  aria-label={t('focus.addSubcategory')}
                  value={newSubName}
                  maxLength={24}
                  placeholder={t('focus.categoryPlaceholder')}
                  onChange={(e) => setNewSubName(e.target.value)}
                  onKeyDown={onSubKey}
                />
                <button
                  type="button"
                  className="fc-inline-add__btn"
                  aria-label={t('focus.addSubcategory')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void handleCreateSub()}
                >
                  <Plus size={12} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className="fc-inline-add__btn"
                  aria-label={t('common.cancel')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setAddingSub(false);
                    setNewSubName('');
                  }}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="fc-chip fc-chip--sub fc-chip--add"
                title={t('focus.addSubcategory')}
                aria-label={t('focus.addSubcategory')}
                onClick={() => setAddingSub(true)}
              >
                <Plus size={12} strokeWidth={1.75} />
              </button>
            )}
          </div>
        )}
      </Collapsible>

      {editingCat && (
        <FocusCategoryPopover
          category={editingCat}
          categories={visibleCats}
          onClose={() => setEditingCatId(null)}
          onCategoriesChanged={onCategoriesChanged}
          onRemoved={(id) => {
            if (selectedMajorId === id) {
              onSelectMajor(null);
              onSelectSub(null);
            } else if (selectedSubId === id) {
              onSelectSub(null);
            }
          }}
        />
      )}
    </div>
  );
}
