// 分类规则编辑器（categories.json）：Radix Dialog 实底 Elevated Sheet（原生焦点锁 + 进出弹簧）+ ClipFlow 原生控件。

import * as RadixDialog from '@radix-ui/react-dialog';
import { FolderOpen, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import type { PulseCategoriesDocument, PulseCategoriesFile } from '@/lib/types';
import { Button, Segmented, Select } from '@/ui/controls';
import { notify } from '@/ui/overlays';

interface PulseCategoriesModalProps {
  open: boolean;
  doc: PulseCategoriesDocument | null;
  onClose: () => void;
  onSaved: (doc: PulseCategoriesDocument) => void;
}

const SWATCH_COLORS = [
  '#5b8def',
  '#46a6b8',
  '#a678d6',
  '#7c83e8',
  '#58a4b0',
  '#dc8f52',
  '#cf729b',
  '#cf6868',
  '#34c759',
  '#848b99',
];

export function PulseCategoriesModal({ open, doc, onClose, onSaved }: PulseCategoriesModalProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const [mode, setMode] = useState<'visual' | 'json'>('visual');
  const [draftData, setDraftData] = useState<PulseCategoriesFile>({
    version: 1,
    categories: [],
    rules: [],
  });
  const [rawText, setRawText] = useState('');
  const [jsonErr, setJsonErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [newCatName, setNewCatName] = useState('');
  const [newCatParent, setNewCatParent] = useState('');
  const [newCatColor, setNewCatColor] = useState('#5b8def');

  const [newRuleField, setNewRuleField] = useState<'exe' | 'domain' | 'title_contains'>('exe');
  const [newRulePattern, setNewRulePattern] = useState('');
  const [newRuleCatId, setNewRuleCatId] = useState('');

  useRecedeBackdrop(open);

  useEffect(() => {
    if (open && doc) {
      setDraftData(structuredClone(doc.data));
      setRawText(doc.rawJson);
      setJsonErr(null);
      setNewRuleCatId(doc.data.categories[0]?.id ?? '');
    }
  }, [open, doc]);

  const syncVisualToJson = (next: PulseCategoriesFile) => {
    setDraftData(next);
    setRawText(JSON.stringify(next, null, 2));
    setJsonErr(null);
  };

  const switchMode = (nextMode: 'visual' | 'json') => {
    if (nextMode === 'visual' && mode === 'json') {
      try {
        const parsed = JSON.parse(rawText) as PulseCategoriesFile;
        setDraftData(parsed);
        setJsonErr(null);
      } catch (err) {
        setJsonErr(String(err));
        return;
      }
    } else if (nextMode === 'json') {
      setRawText(JSON.stringify(draftData, null, 2));
      setJsonErr(null);
    }
    setMode(nextMode);
  };

  const handleAddCategory = () => {
    const name = newCatName.trim();
    if (!name) return;
    const baseId =
      name
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '_')
        .replace(/^_+|_+$/g, '') || `cat_${Date.now()}`;
    let id = baseId;
    let n = 2;
    while (draftData.categories.some((c) => c.id === id)) {
      id = `${baseId}_${n}`;
      n += 1;
    }
    syncVisualToJson({
      ...draftData,
      categories: [
        ...draftData.categories,
        {
          id,
          name,
          parent_id: newCatParent || undefined,
          color: newCatColor,
        },
      ],
    });
    setNewCatName('');
    setNewRuleCatId(id);
  };

  const handleDeleteCategory = (id: string) => {
    syncVisualToJson({
      ...draftData,
      categories: draftData.categories
        .filter((c) => c.id !== id)
        .map((c) => (c.parent_id === id ? { ...c, parent_id: undefined } : c)),
      rules: draftData.rules.filter((r) => r.category_id !== id),
    });
  };

  const handleAddRule = () => {
    const pat = newRulePattern.trim();
    if (!pat || !newRuleCatId) return;
    const rule = {
      exe: newRuleField === 'exe' ? pat : undefined,
      domain: newRuleField === 'domain' ? pat : undefined,
      title_contains: newRuleField === 'title_contains' ? pat : undefined,
      category_id: newRuleCatId,
    };
    syncVisualToJson({
      ...draftData,
      rules: [rule, ...draftData.rules],
    });
    setNewRulePattern('');
  };

  const handleDeleteRule = (idx: number) => {
    syncVisualToJson({
      ...draftData,
      rules: draftData.rules.filter((_, i) => i !== idx),
    });
  };

  const handleSave = async () => {
    setSaving(true);
    setJsonErr(null);
    try {
      const payload = mode === 'json' ? rawText : JSON.stringify(draftData, null, 2);
      const saved = await screenRecord.pulseCategoriesSave(payload);
      onSaved(saved);
      notify.success(isZh ? '分类规则已保存' : 'Categories saved');
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setJsonErr(msg);
      notify.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      const reset = await screenRecord.pulseCategoriesReset();
      setDraftData(structuredClone(reset.data));
      setRawText(reset.rawJson);
      setJsonErr(null);
      onSaved(reset);
      notify.success(isZh ? '已恢复默认分类' : 'Defaults restored');
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="cn-dialog-overlay" />
        <RadixDialog.Content className="cn-dialog pl-cat-modal" aria-describedby={undefined}>
          <div className="pl-cat-modal__head">
            <div>
              <RadixDialog.Title asChild>
                <h3>{isZh ? '分类规则' : 'Categories'}</h3>
              </RadixDialog.Title>
              <p className="cn-truncate">{doc?.path || 'categories.json'}</p>
            </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Button
              variant="secondary"
              size="sm"
              icon={FolderOpen}
              onClick={() => void screenRecord.pulseCategoriesOpenFile().catch(notify.error)}
            >
              {isZh ? '在文件夹中显示' : 'Show in Folder'}
            </Button>
            <button
              type="button"
              className="pl-icon-btn pl-icon-btn--sm"
              aria-label={isZh ? '关闭' : 'Close'}
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.5} />
            </button>
          </div>
        </div>

        <div className="pl-cat-modal__bar">
          <Segmented
            className="pl-seg-compact"
            value={mode}
            onChange={switchMode}
            options={[
              { value: 'visual', label: isZh ? '可视化' : 'Visual' },
              { value: 'json', label: 'categories.json' },
            ]}
          />
          <span className="pl-cat-modal__note">
            {isZh ? '保存后，历史记录会自动按新规则重新分组。' : 'History updates automatically after saving.'}
          </span>
        </div>

        {jsonErr && (
          <div className="pl-cat-modal__err" role="alert">
            {jsonErr}
          </div>
        )}

        <div className="pl-cat-modal__body">
          {mode === 'visual' ? (
            <div className="pl-cat-visual">
              <section className="pl-cat-col">
                <div className="pl-cat-col__title">
                  {isZh ? `分类 · ${draftData.categories.length}` : `Categories · ${draftData.categories.length}`}
                </div>
                <div className="pl-cat-add">
                  <input
                    className="pl-input"
                    value={newCatName}
                    onChange={(e) => setNewCatName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddCategory();
                      }
                    }}
                    placeholder={isZh ? '新增分类，如：阅读' : 'Category name'}
                    aria-label={isZh ? '新增分类名称' : 'New category name'}
                  />
                  <Select
                    size="sm"
                    value={newCatParent}
                    onChange={setNewCatParent}
                    ariaLabel={isZh ? '上级分类' : 'Parent category'}
                    options={[
                      { value: '', label: isZh ? '一级分类' : 'Top level' },
                      ...draftData.categories
                        .filter((c) => !c.parent_id)
                        .map((c) => ({ value: c.id, label: c.name })),
                    ]}
                  />
                  <Button variant="primary" size="sm" icon={Plus} onClick={handleAddCategory}>
                    {isZh ? '添加' : 'Add'}
                  </Button>
                </div>

                <div className="pl-swatch-row">
                  {SWATCH_COLORS.map((col) => (
                    <button
                      key={col}
                      type="button"
                      className={`pl-swatch${newCatColor === col ? ' is-on' : ''}`}
                      style={{ background: col }}
                      aria-label={col}
                      aria-pressed={newCatColor === col}
                      onClick={() => setNewCatColor(col)}
                    />
                  ))}
                </div>

                <div className="pl-cat-scroll">
                  {draftData.categories.map((cat) => (
                    <div key={cat.id} className="pl-cat-item">
                      <span className="pl-cat-dot" style={{ background: cat.color || '#848b99' }} />
                      <span className="pl-cat-item__name cn-truncate">
                        {cat.parent_id ? `↳ ${cat.name}` : cat.name}
                      </span>
                      <span className="pl-cat-item__id">{cat.id}</span>
                      <button
                        type="button"
                        className="pl-icon-btn pl-icon-btn--sm"
                        aria-label={isZh ? `删除 ${cat.name}` : `Delete ${cat.name}`}
                        onClick={() => handleDeleteCategory(cat.id)}
                      >
                        <Trash2 size={12} strokeWidth={1.5} />
                      </button>
                    </div>
                  ))}
                </div>
              </section>

              <section className="pl-cat-col">
                <div className="pl-cat-col__title">
                  {isZh ? `规则 · ${draftData.rules.length}` : `Rules · ${draftData.rules.length}`}
                </div>
                <div className="pl-cat-add">
                  <Select
                    size="sm"
                    value={newRuleField}
                    onChange={(v) => setNewRuleField(v as 'exe' | 'domain' | 'title_contains')}
                    ariaLabel={isZh ? '匹配条件' : 'Match field'}
                    options={[
                      { value: 'exe', label: isZh ? '进程名' : 'App exe' },
                      { value: 'domain', label: isZh ? '域名' : 'Domain' },
                      { value: 'title_contains', label: isZh ? '标题包含' : 'Title' },
                    ]}
                  />
                  <input
                    className="pl-input"
                    value={newRulePattern}
                    onChange={(e) => setNewRulePattern(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddRule();
                      }
                    }}
                    placeholder={
                      newRuleField === 'exe'
                        ? 'Code.exe'
                        : newRuleField === 'domain'
                          ? 'github.com'
                          : isZh
                            ? '关键词'
                            : 'Keyword'
                    }
                    aria-label={isZh ? '规则内容' : 'Pattern'}
                  />
                  <Select
                    size="sm"
                    value={newRuleCatId}
                    onChange={setNewRuleCatId}
                    ariaLabel={isZh ? '归入分类' : 'Category'}
                    options={draftData.categories.map((c) => ({ value: c.id, label: c.name }))}
                  />
                  <Button variant="primary" size="sm" icon={Plus} onClick={handleAddRule} aria-label={isZh ? '添加规则' : 'Add rule'} />
                </div>

                <div className="pl-cat-scroll">
                  {draftData.rules.map((r, idx) => {
                    const cat = draftData.categories.find((c) => c.id === r.category_id);
                    const cond = [
                      r.exe ? r.exe : null,
                      r.domain ? r.domain : null,
                      r.title_contains ? `“${r.title_contains}”` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <div key={idx} className="pl-cat-item">
                        <span className="pl-cat-item__cond cn-truncate">{cond}</span>
                        <span
                          className="pl-cat-badge"
                          style={{ '--pl-seg-color': cat?.color || '#848b99' } as React.CSSProperties}
                        >
                          {cat?.name || r.category_id}
                        </span>
                        <button
                          type="button"
                          className="pl-icon-btn pl-icon-btn--sm"
                          aria-label={isZh ? '删除规则' : 'Delete rule'}
                          onClick={() => handleDeleteRule(idx)}
                        >
                          <Trash2 size={12} strokeWidth={1.5} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            </div>
          ) : (
            <textarea
              className="pl-json-editor"
              value={rawText}
              spellCheck={false}
              aria-label="categories.json"
              onChange={(e) => {
                setRawText(e.target.value);
                setJsonErr(null);
              }}
            />
          )}
        </div>

        <div className="pl-cat-modal__foot">
          <Button variant="ghost" size="sm" icon={RotateCcw} disabled={saving} onClick={() => void handleReset()}>
            {isZh ? '恢复默认' : 'Restore Defaults'}
          </Button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Button variant="secondary" size="sm" onClick={onClose}>
              {isZh ? '取消' : 'Cancel'}
            </Button>
            <Button variant="primary" size="sm" loading={saving} onClick={() => void handleSave()}>
              {isZh ? '保存' : 'Save'}
            </Button>
          </div>
        </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
