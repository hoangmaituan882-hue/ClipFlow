// 分类规则编辑器（categories.json）：Radix Dialog 实底 Elevated Sheet（原生焦点锁 + 进出弹簧）+ ClipFlow 原生控件。

import * as RadixDialog from '@radix-ui/react-dialog';
import { FolderOpen, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import type { PulseCategoriesDocument, PulseCategoriesFile } from '@/lib/types';
import { Button, Segmented, Select } from '@/ui/controls';
import { notify } from '@/ui/overlays';

interface PulseCategoriesModalProps {
  open: boolean;
  doc: PulseCategoriesDocument | null;
  loading?: boolean;
  loadError?: string | null;
  onRetryLoad?: () => void;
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

/** 严格校验 categories.json 结构，防止合法但形态不符的 JSON 切换回可视化视图时崩溃（P2-12）。 */
export function parseAndValidatePulseCategoriesJson(
  raw: string,
  isZh = true,
): { ok: true; data: PulseCategoriesFile } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: isZh ? 'JSON 根节点必须是对象（包含 categories 与 rules 数组）' : 'Root must be a JSON object',
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.categories) || !Array.isArray(obj.rules)) {
    return {
      ok: false,
      error: isZh
        ? '缺少合法的 categories 或 rules 数组字段'
        : 'Missing valid "categories" or "rules" arrays',
    };
  }
  const categories: PulseCategoriesFile['categories'] = [];
  for (let i = 0; i < obj.categories.length; i++) {
    const item = obj.categories[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        ok: false,
        error: isZh ? `categories[${i}] 必须是对象` : `categories[${i}] must be an object`,
      };
    }
    const c = item as Record<string, unknown>;
    if (typeof c.id !== 'string' || !c.id.trim() || typeof c.name !== 'string' || !c.name.trim()) {
      return {
        ok: false,
        error: isZh
          ? `categories[${i}] 必须包含非空字符串 id 与 name`
          : `categories[${i}] must have non-empty string id and name`,
      };
    }
    if (c.parent_id !== undefined && c.parent_id !== null && typeof c.parent_id !== 'string') {
      return {
        ok: false,
        error: isZh ? `categories[${i}].parent_id 必须是字符串` : `categories[${i}].parent_id must be a string`,
      };
    }
    if (c.color !== undefined && c.color !== null && typeof c.color !== 'string') {
      return {
        ok: false,
        error: isZh ? `categories[${i}].color 必须是字符串` : `categories[${i}].color must be a string`,
      };
    }
    categories.push({
      id: c.id,
      name: c.name,
      parent_id: typeof c.parent_id === 'string' && c.parent_id.trim() ? c.parent_id : undefined,
      color: typeof c.color === 'string' && c.color.trim() ? c.color : '#848b99',
    });
  }
  const rules: PulseCategoriesFile['rules'] = [];
  for (let i = 0; i < obj.rules.length; i++) {
    const item = obj.rules[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        ok: false,
        error: isZh ? `rules[${i}] 必须是对象` : `rules[${i}] must be an object`,
      };
    }
    const r = item as Record<string, unknown>;
    if (typeof r.category_id !== 'string' || !r.category_id.trim()) {
      return {
        ok: false,
        error: isZh ? `rules[${i}] 必须包含非空字符串 category_id` : `rules[${i}] must have string category_id`,
      };
    }
    for (const k of ['exe', 'domain', 'title_contains'] as const) {
      if (r[k] !== undefined && r[k] !== null && typeof r[k] !== 'string') {
        return {
          ok: false,
          error: isZh ? `rules[${i}].${k} 必须是字符串` : `rules[${i}].${k} must be a string`,
        };
      }
    }
    rules.push({
      exe: typeof r.exe === 'string' ? r.exe : undefined,
      domain: typeof r.domain === 'string' ? r.domain : undefined,
      title_contains: typeof r.title_contains === 'string' ? r.title_contains : undefined,
      category_id: r.category_id,
    });
  }
  const version = typeof obj.version === 'number' && Number.isFinite(obj.version) ? obj.version : 1;
  return { ok: true, data: { version, categories, rules } };
}

/** 判断 Pulse 分类文档是否已加载就绪、允许编辑与提交（加载中或失败时一律禁写，B6 / P2-12）。 */
export function canMutatePulseCategoriesDoc(opts: {
  doc: PulseCategoriesDocument | null;
  loading?: boolean;
  loadError?: string | null;
}): boolean {
  return Boolean(opts.doc) && !opts.loading && !opts.loadError;
}

/**
 * 生产级 Pulse 分类弹窗单次水合与写守卫控制器（B6 / P2-12）。
 * 严禁在失败/加载态消费旧缓存水合草稿；首次 docReady 水合后才开放编辑/保存/重置，
 * 且同一打开会话内后续后台 refetch 绝不覆盖用户草稿。
 */
export function createPulseCategoriesModalController() {
  let hydratedForOpen = false;
  let hydrationCount = 0;

  return {
    isHydrated(): boolean {
      return hydratedForOpen;
    },
    getHydrationCount(): number {
      return hydrationCount;
    },
    syncOpenDoc(opts: {
      open: boolean;
      doc: PulseCategoriesDocument | null;
      loading?: boolean;
      loadError?: string | null;
    }): {
      hydratedNow: boolean;
      canMutate: boolean;
      draftData?: PulseCategoriesFile;
      rawText?: string;
      defaultRuleCatId?: string;
    } {
      if (!opts.open) {
        hydratedForOpen = false;
        return { hydratedNow: false, canMutate: false };
      }
      const ready = canMutatePulseCategoriesDoc(opts);
      if (!ready || !opts.doc) {
        return { hydratedNow: false, canMutate: false };
      }
      if (hydratedForOpen) {
        return { hydratedNow: false, canMutate: true };
      }
      hydratedForOpen = true;
      hydrationCount += 1;
      return {
        hydratedNow: true,
        canMutate: true,
        draftData: structuredClone(opts.doc.data),
        rawText: opts.doc.rawJson,
        defaultRuleCatId: opts.doc.data.categories[0]?.id ?? '',
      };
    },
    canSubmit(opts: {
      doc: PulseCategoriesDocument | null;
      loading?: boolean;
      loadError?: string | null;
      saving: boolean;
    }): boolean {
      return canMutatePulseCategoriesDoc(opts) && hydratedForOpen && !opts.saving;
    },
  };
}

export function PulseCategoriesModal({
  open,
  doc,
  loading = false,
  loadError = null,
  onRetryLoad,
  onClose,
  onSaved,
}: PulseCategoriesModalProps) {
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
  const [hydrated, setHydrated] = useState(false);
  const modalCtrlRef = useRef(createPulseCategoriesModalController());
  const docReady = canMutatePulseCategoriesDoc({ doc, loading, loadError });
  const canEdit = docReady && hydrated;

  const [newCatName, setNewCatName] = useState('');
  const [newCatParent, setNewCatParent] = useState('');
  const [newCatColor, setNewCatColor] = useState('#5b8def');

  const [newRuleField, setNewRuleField] = useState<'exe' | 'domain' | 'title_contains'>('exe');
  const [newRulePattern, setNewRulePattern] = useState('');
  const [newRuleCatId, setNewRuleCatId] = useState('');

  useRecedeBackdrop(open);

  // 严格在 docReady && doc 成立后执行首次水合；失败态旧缓存绝不水合，后续后台 refetch 绝不覆盖当前编辑草稿（B6 / P2-12）
  useEffect(() => {
    const res = modalCtrlRef.current.syncOpenDoc({ open, doc, loading, loadError });
    if (!open) {
      setHydrated(false);
      return;
    }
    if (res.hydratedNow && res.draftData && res.rawText !== undefined) {
      setDraftData(res.draftData);
      setRawText(res.rawText);
      setJsonErr(null);
      setNewRuleCatId(res.defaultRuleCatId ?? '');
      setHydrated(true);
    }
  }, [open, doc, loading, loadError, docReady]);

  const syncVisualToJson = (next: PulseCategoriesFile) => {
    if (!canEdit) return;
    setDraftData(next);
    setRawText(JSON.stringify(next, null, 2));
    setJsonErr(null);
  };

  const switchMode = (nextMode: 'visual' | 'json') => {
    if (!canEdit) return;
    if (nextMode === 'visual' && mode === 'json') {
      const checked = parseAndValidatePulseCategoriesJson(rawText, isZh);
      if (!checked.ok) {
        setJsonErr(checked.error);
        return;
      }
      setDraftData(checked.data);
      setJsonErr(null);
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
    if (!modalCtrlRef.current.canSubmit({ doc, loading, loadError, saving })) return;
    setSaving(true);
    setJsonErr(null);
    try {
      const payload = mode === 'json' ? rawText : JSON.stringify(draftData, null, 2);
      if (mode === 'json') {
        const checked = parseAndValidatePulseCategoriesJson(payload, isZh);
        if (!checked.ok) {
          setJsonErr(checked.error);
          return;
        }
      }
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
    if (!modalCtrlRef.current.canSubmit({ doc, loading, loadError, saving })) return;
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
          {!canEdit ? (
            <div className="st-empty" style={{ padding: '36px 16px' }}>
              {loadError ? (
                <>
                  <span className="st-empty__sub" style={{ color: 'var(--st-distract)' }}>
                    {isZh ? `加载分类规则失败：${loadError}` : `Failed to load categories: ${loadError}`}
                  </span>
                  {onRetryLoad && (
                    <Button variant="secondary" size="sm" onClick={onRetryLoad}>
                      {isZh ? '重试加载' : 'Retry'}
                    </Button>
                  )}
                </>
              ) : (
                <span className="st-empty__sub">
                  {isZh ? '正在加载分类规则…' : 'Loading categories…'}
                </span>
              )}
            </div>
          ) : mode === 'visual' ? (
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
                if (!canEdit) return;
                setRawText(e.target.value);
                setJsonErr(null);
              }}
            />
          )}
        </div>

        <div className="pl-cat-modal__foot">
          <Button
            variant="ghost"
            size="sm"
            icon={RotateCcw}
            disabled={saving || !canEdit}
            onClick={() => void handleReset()}
          >
            {isZh ? '恢复默认' : 'Restore Defaults'}
          </Button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Button variant="secondary" size="sm" onClick={onClose}>
              {isZh ? '取消' : 'Cancel'}
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={saving}
              disabled={!canEdit || saving}
              onClick={() => void handleSave()}
            >
              {isZh ? '保存' : 'Save'}
            </Button>
          </div>
        </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
