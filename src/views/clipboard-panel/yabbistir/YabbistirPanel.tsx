// 1:1 复刻 yabbistir 键盘优先多列剪贴板面板（Windows 适配版，接入 DATO-OCR）。
// 完整特性：
// - 光标下方 8px 弹出（放不下翻转上方，拿不到光标退回鼠标），不遮挡文本插入符号
// - 56px 搜索行 + 实时计数 + Categories ⌄ 多列分类开关（每列 360px，动态调整窗口宽度）
// - 40px 单行记录 + 200ms 平滑滑动选中条 + 非聚焦列 1px 细边选中环 + 边界 5px 轻弹
// - 按住 Ctrl 浮现 1–9 键帽（图标槽原位缩放不位移）+ 三态交叉滑动底栏（默认 / Shift / Ctrl）
// - 轻按 Shift（≤450ms）或 Ctrl+T 打开 344px 转换面板（支持自定义 ⇧↵ 默认转换）
// - Ctrl+K 操作菜单（带底部实时搜索）、Ctrl+P 添加/新建分类、Tab 分类列、Space / 悬停 380ms 侧边 400px 预览
// - 粘贴队列（Stack）列：按顺序粘贴，Alt+↑/↓ 调整顺序

import './yabbistir.css';

import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { getCurrentWindow } from '@tauri-apps/api/window';
import clsx from 'clsx';
import { ArrowUpToLine, ChevronDown, ChevronRight, Smartphone, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { useGlassSnapshot } from '@/lib/glassSnapshot';
import { clipboard, ocr, system, translate } from '@/lib/ipc';
import { isMac } from '@/lib/platform';
import { useSettings, useSettingsStore } from '@/lib/settings';
import { useLiveInvalidation } from '@/lib/queries';
import type { ClipItem, ClipType } from '@/lib/types';
import { notify } from '@/ui/host';

import { CategoryEditorView } from './YabbistirCategoryEditor';
import {
  ActionMenuView,
  CategoryMenuView,
  CommandRowIcon,
  ContextMenuView,
  Keycap,
  Keycaps,
  MOD_KEY,
  PinPopoverView,
  RowIcon,
  TransformPanelView,
  type PinOption,
  type YabActionEntry,
  type YabAnchorRect,
} from './YabbistirOverlays';
import {
  buildTransformsForItem,
  classifyItem,
  dayBucket,
  detectTags,
  highlightMatches,
  loadDefaultTransforms,
  matchGeneratorCommands,
  saveDefaultTransform,
  ShiftTapDetector,
  shortRelativeTime,
  yabCategoryDotColor,
  yabTypeDotColor,
  type YabCommandItem,
  type YabItemKind,
  type YabTargetKind,
  type YabTransform,
  type YabTransformLabels,
} from './yabTransforms';
import {
  FLUID_SPRING_PILL,
  FLUID_SPRING_SNAPPY,
  prefersReducedMotion,
  useFluidPresence,
  useSpring1D,
  useSpring2D,
} from './yabSpring';

const BASE_TYPE_FILTERS: YabItemKind[] = ['text', 'image', 'code', 'link', 'files', 'color'];

function dbKindsForTypeFilter(kind: YabItemKind): ClipType[] {
  switch (kind) {
    case 'image':
      return ['image'];
    case 'link':
      return ['link'];
    case 'files':
      return ['files'];
    case 'otp':
      return ['otp'];
    case 'color':
      return ['color', 'text'];
    case 'code':
    case 'text':
      return ['text'];
  }
}

/** 弹簧驱动的列表滑动选中条：连续按方向键或快扫鼠标时保持当前速度向量，零急停零跳变 */
function FluidSelectionPill({ y, still }: { y: number; still: boolean }) {
  const pillRef = useRef<HTMLDivElement>(null);
  useSpring1D(y, FLUID_SPRING_SNAPPY, !still && !prefersReducedMotion(), (val) => {
    if (pillRef.current) {
      pillRef.current.style.transform = `translate3d(0, ${val.toFixed(2)}px, 0)`;
    }
  });
  return <div ref={pillRef} className="yab-sel-pill" />;
}

/** 历史记录列头：默认只显示「历史记录」，点击后以模糊垂直过渡切换为类型分类条（2D 弹簧滑动胶囊），点「全部」收回 */
function HistoryTypeHeader({
  title,
  allLabel,
  open,
  still,
  activeKind,
  kinds,
  kindLabel,
  onOpen,
  onSelectAll,
  onSelectKind,
}: {
  title: string;
  allLabel: string;
  open: boolean;
  still: boolean;
  activeKind: YabItemKind | null;
  kinds: YabItemKind[];
  kindLabel: (kind: YabItemKind) => string;
  onOpen: () => void;
  onSelectAll: () => void;
  onSelectKind: (kind: YabItemKind) => void;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const activeKey = activeKind ?? 'all';
  const wasOpenRef = useRef(false);
  const [pillTarget, setPillTarget] = useState<{ a: number; b: number; animate: boolean } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      setPillTarget(null);
      return;
    }
    const btn = tabRefs.current[activeKey];
    if (!btn) return;
    const animate = wasOpenRef.current;
    wasOpenRef.current = true;
    setPillTarget({
      a: btn.offsetLeft,
      b: btn.offsetWidth,
      animate,
    });
    btn.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: animate ? 'smooth' : 'auto' });
  }, [open, activeKey, kinds]);

  useSpring2D(
    pillTarget ? { a: pillTarget.a, b: pillTarget.b } : null,
    FLUID_SPRING_PILL,
    !!pillTarget?.animate && !still && !prefersReducedMotion(),
    (left, width) => {
      if (pillRef.current) {
        pillRef.current.style.transform = `translate3d(${left.toFixed(2)}px, 0, 0)`;
        pillRef.current.style.width = `${width.toFixed(2)}px`;
      }
    },
  );

  return (
    <div className={clsx('yab-hist-header', open && 'yab-hist-header--open')}>
      {/* 默态：「历史记录」四字 */}
      <div className={clsx('yab-hist-title-layer', open && 'yab-hist-title-layer--out')} aria-hidden={open}>
        <button
          type="button"
          className="yab-hist-trigger"
          tabIndex={open ? -1 : 0}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
        >
          <span>{title}</span>
          <ChevronRight size={11} strokeWidth={2.2} className="yab-hist-trigger__chev" />
        </button>
      </div>

      {/* 展开态：全部 + 按记录类型分类条（带滑动胶囊） */}
      <div className={clsx('yab-hist-types-layer', open && 'yab-hist-types-layer--in')} aria-hidden={!open}>
        <div
          ref={stripRef}
          className="yab-type-tabs"
          role="tablist"
          onWheel={(e) => {
            if (!stripRef.current || Math.abs(e.deltaY) < 1) return;
            if (stripRef.current.scrollWidth > stripRef.current.clientWidth) {
              stripRef.current.scrollLeft += e.deltaY;
              e.preventDefault();
            }
          }}
        >
          {pillTarget !== null && <span ref={pillRef} className="yab-type-tabs__pill" aria-hidden="true" />}
          <button
            ref={(el) => {
              tabRefs.current.all = el;
            }}
            type="button"
            role="tab"
            aria-selected={activeKey === 'all'}
            tabIndex={open ? 0 : -1}
            className={clsx('yab-type-tab', activeKey === 'all' && 'yab-type-tab--active')}
            style={{ '--tab-i': 0 } as React.CSSProperties}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onSelectAll();
            }}
          >
            {allLabel}
          </button>
          {kinds.map((kind, i) => {
            const active = activeKey === kind;
            return (
              <button
                key={kind}
                ref={(el) => {
                  tabRefs.current[kind] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={open ? 0 : -1}
                className={clsx('yab-type-tab', active && 'yab-type-tab--active')}
                style={{ '--tab-i': i + 1 } as React.CSSProperties}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectKind(kind);
                }}
              >
                {kindLabel(kind)}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const OPEN_CATS_KEY = 'dato.yab.openCategories.v1';
const ALWAYS_CATS_KEY = 'dato.yab.alwaysCategories.v1';
const CAT_ORDER_KEY = 'dato.yab.categoryOrder.v1';
const COL_W = 360;

type Layer = 'none' | 'categoryMenu' | 'categoryEditor' | 'actions' | 'pin' | 'transforms' | 'contextMenu';

interface YabRow {
  key: string;
  item?: ClipItem;
  command?: YabCommandItem;
  stackNum?: number;
}

interface YabSection {
  id: string;
  title: string;
  rows: YabRow[];
}

interface YabColumn {
  id: string;
  kind: 'stack' | 'history' | 'type' | 'category';
  groupId?: number;
  typeKind?: YabItemKind;
  title: string;
  dotColor?: string;
  sections: YabSection[];
  rows: YabRow[];
  emptyMessage?: string;
}

function loadIdList(key: string): number[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === 'number') : [];
  } catch {
    return [];
  }
}

function saveIdList(key: string, ids: number[]) {
  try {
    localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    /* ignore */
  }
}

const loadOpenCategories = () => loadIdList(OPEN_CATS_KEY);
const saveOpenCategories = (ids: number[]) => saveIdList(OPEN_CATS_KEY, ids);
const loadAlwaysCategories = () => loadIdList(ALWAYS_CATS_KEY);
const saveAlwaysCategories = (ids: number[]) => saveIdList(ALWAYS_CATS_KEY, ids);
const loadCategoryOrder = () => loadIdList(CAT_ORDER_KEY);
const saveCategoryOrder = (ids: number[]) => saveIdList(CAT_ORDER_KEY, ids);

export interface YabShowPayload {
  opensAbove: boolean;
  panelHeight: number;
  maxColumns: number;
  pad: number;
  targetKind?: YabTargetKind;
}

export function YabbistirPanel({ initialShow }: { initialShow: YabShowPayload }) {
  useGlassSnapshot();
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.toLowerCase().startsWith('zh');
  const qc = useQueryClient();
  useLiveInvalidation();
  const settings = useSettings();
  const blur = !!settings?.clipboard.panelBlur;
  const still = settings?.clipboard.panelAnimation === false;
  const otpMask = settings?.clipboard.otpMask ?? true;
  const dark = document.documentElement.dataset.theme === 'dark';

  const [visible, setVisible] = useState(false);
  const [showMeta, setShowMeta] = useState<YabShowPayload>(initialShow);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [composing, setComposing] = useState(false);
  const [layer, setLayer] = useState<Layer>('none');
  const [focusedCol, setFocusedCol] = useState(0);
  const [firstVisibleCol, setFirstVisibleCol] = useState(0);
  const [colSelections, setColSelections] = useState<Record<string, number>>({});
  const [openCatIds, setOpenCatIds] = useState<number[]>(() => {
    const open = loadOpenCategories();
    const always = loadAlwaysCategories();
    return [...new Set([...always, ...open])];
  });
  const [alwaysCatIds, setAlwaysCatIds] = useState<number[]>(loadAlwaysCategories);
  const [catOrder, setCatOrder] = useState<number[]>(loadCategoryOrder);
  const [editorSelId, setEditorSelId] = useState<number | null>(null);
  const [stackIds, setStackIds] = useState<number[]>([]);
  const [stackDrag, setStackDrag] = useState<{ index: number; offsetY: number } | null>(null);
  const [typeBarOpen, setTypeBarOpen] = useState(false);
  const [activeTypeKind, setActiveTypeKind] = useState<YabItemKind | null>(null);
  const [nudge, setNudge] = useState<'left' | 'right' | null>(null);

  // 卡片宽度形变与列进退场动画状态（支持中途打断并从表现层实时宽度平滑重定目标）
  const [sheetWidth, setSheetWidth] = useState<number | null>(null);
  const [sheetOffsetX, setSheetOffsetX] = useState(0);
  const [sheetMorph, setSheetMorph] = useState<'none' | 'open' | 'close'>('none');
  const [sheetMorphDur, setSheetMorphDur] = useState(260);
  const [enteringColIds, setEnteringColIds] = useState<string[]>([]);
  const [leavingCols, setLeavingCols] = useState<YabColumn[]>([]);

  // 修饰键状态与菜单内部状态
  const [ctrlHeld, setCtrlHeld] = useState(false);
  const [shiftHeld, setShiftHeld] = useState(false);
  const [menuSel, setMenuSel] = useState(0);
  const [actionQuery, setActionQuery] = useState('');
  const [pinQuery, setPinQuery] = useState('');
  const [transformQuery, setTransformQuery] = useState('');
  const [trSubMenuOpen, setTrSubMenuOpen] = useState(false);
  const [trSubMenuSel, setTrSubMenuSel] = useState(0);
  const [trSubMenuQuery, setTrSubMenuQuery] = useState('');
  const [overlayAnchor, setOverlayAnchor] = useState<YabAnchorRect | null>(null);
  const [shiftDefaults, setShiftDefaults] = useState<Record<string, string>>(loadDefaultTransforms);
  const [spacePreview, setSpacePreview] = useState(false);
  const [ctxPos, setCtxPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [nowMs, setNowMs] = useState(() => Date.now());

  const searchRef = useRef<HTMLInputElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const rowDomRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const hidingRef = useRef(false);
  const stackDidDragRef = useRef(false);
  const shiftTap = useRef(new ShiftTapDetector());
  const hoverLockedRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const hoverTimerRef = useRef<number | undefined>(undefined);
  const hoverLeaveTimerRef = useRef<number | undefined>(undefined);
  const hoverPreviewOpenRef = useRef(false);
  const pointerInPreviewRef = useRef(false);
  const pointerOnRowRef = useRef(false);
  const panelFocusedRef = useRef(true);
  const nudgeTimerRef = useRef<number | undefined>(undefined);
  const appliedColsRef = useRef<number | null>(null);
  const prevColsRef = useRef<YabColumn[]>([]);
  const resizeGenRef = useRef(0);
  const resizeTimerRef = useRef<number | undefined>(undefined);
  const enterColTimerRef = useRef<number | undefined>(undefined);

  // 每个浮层独立持有可打断生命周期：切去别的浮层或退场中途再次点击，原浮层丝滑退场/原地反向弹回，绝不打架闪烁
  const catMenuPres = useFluidPresence(layer === 'categoryMenu', 150, still);
  const catEditorPres = useFluidPresence(layer === 'categoryEditor', 160, still);
  const actionsPres = useFluidPresence(layer === 'actions', 150, still);
  const pinPres = useFluidPresence(layer === 'pin', 145, still);
  const transformsPres = useFluidPresence(layer === 'transforms', 150, still);
  const ctxPres = useFluidPresence(layer === 'contextMenu', 140, still);

  const openLayer = useCallback((next: Exclude<Layer, 'none'>) => {
    setLayer(next);
  }, []);

  const closeLayer = useCallback((refocus = false) => {
    setTrSubMenuOpen(false);
    setTrSubMenuQuery('');
    setLayer('none');
    if (refocus) searchRef.current?.focus();
  }, []);

  // 搜索去抖（90ms，IME 组合输入期间暂不触发中途查询，保证中英文打字顺滑零卡顿）
  useEffect(() => {
    if (composing) return;
    const id = window.setTimeout(() => setDebounced(query.trim()), 90);
    return () => window.clearTimeout(id);
  }, [query, composing]);

  // ── 数据查询：全部历史 + 分组列表（按用户拖拽排序）+ 已打开的分类列 ──
  const groupsQ = useQuery({ queryKey: ['clip-groups'], queryFn: clipboard.groups });
  const groups = useMemo(() => {
    const raw = groupsQ.data ?? [];
    if (!catOrder.length) return raw;
    const rank = new Map(catOrder.map((id, i) => [id, i]));
    return [...raw].sort((a, b) => {
      const ra = rank.get(a.id);
      const rb = rank.get(b.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.id - b.id;
    });
  }, [groupsQ.data, catOrder]);

  // 清理已被删掉的分组
  useEffect(() => {
    if (!groupsQ.data) return;
    const valid = new Set(groupsQ.data.map((g) => g.id));
    setOpenCatIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      if (next.length !== prev.length) saveOpenCategories(next);
      return next.length !== prev.length ? next : prev;
    });
    setAlwaysCatIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      if (next.length !== prev.length) saveAlwaysCategories(next);
      return next.length !== prev.length ? next : prev;
    });
    setCatOrder((prev) => {
      const next = prev.filter((id) => valid.has(id));
      if (next.length !== prev.length) saveCategoryOrder(next);
      return next.length !== prev.length ? next : prev;
    });
  }, [groupsQ.data]);

  // 打开的分类列遵循用户在分类编辑器里排好的顺序
  const orderedOpenCatIds = useMemo(() => {
    const openSet = new Set(openCatIds);
    const inOrder = groups.map((g) => g.id).filter((id) => openSet.has(id));
    const seen = new Set(inOrder);
    for (const id of openCatIds) if (!seen.has(id)) inOrder.push(id);
    return inOrder;
  }, [groups, openCatIds]);

  const historyQ = useQuery({
    queryKey: ['yab-clips', 'history', debounced],
    queryFn: () => clipboard.query({ keyword: debounced || undefined, limit: 120 }),
    staleTime: 3_000,
  });
  const historyItems = useMemo(() => historyQ.data?.items ?? [], [historyQ.data]);

  const availableTypeKinds: YabItemKind[] = useMemo(() => {
    const hasOtp = historyItems.some((it) => it.type === 'otp');
    return hasOtp ? [...BASE_TYPE_FILTERS, 'otp'] : BASE_TYPE_FILTERS;
  }, [historyItems]);

  const typeQ = useQuery({
    queryKey: ['yab-clips', 'type', activeTypeKind, debounced],
    queryFn: () =>
      clipboard.query({
        keyword: debounced || undefined,
        kinds: activeTypeKind ? dbKindsForTypeFilter(activeTypeKind) : undefined,
        limit: activeTypeKind === 'code' || activeTypeKind === 'color' || activeTypeKind === 'text' ? 240 : 120,
      }),
    enabled: activeTypeKind !== null,
    staleTime: 3_000,
  });

  const typeItems = useMemo(() => {
    if (!activeTypeKind) return [];
    const raw = typeQ.data?.items ?? [];
    if (activeTypeKind === 'code' || activeTypeKind === 'color' || activeTypeKind === 'text') {
      return raw.filter((it) => classifyItem(it) === activeTypeKind).slice(0, 120);
    }
    return raw;
  }, [activeTypeKind, typeQ.data]);

  const catQueries = useQueries({
    queries: orderedOpenCatIds.map((gid) => ({
      queryKey: ['yab-clips', 'cat', gid, debounced],
      queryFn: () => clipboard.query({ keyword: debounced || undefined, groupId: gid, limit: 120 }),
      staleTime: 3_000,
    })),
  });

  // useQueries 每次渲染都会返回新数组引用，按各查询的 data 引用做浅比较保稳，
  // 避免 itemById / columns 与后续依赖 effect 在无关状态更新时反复重算
  const catDataRef = useRef<(ClipItem[] | undefined)[]>([]);
  const rawCatData = catQueries.map((q) => q.data?.items);
  const catItemsList = useMemo(() => {
    const prev = catDataRef.current;
    if (prev.length === rawCatData.length && prev.every((v, i) => v === rawCatData[i])) {
      return prev;
    }
    catDataRef.current = rawCatData;
    return rawCatData;
  }, [rawCatData]);

  // 所有已加载条目的索引（给粘贴队列与详情复用）
  const itemById = useMemo(() => {
    const map = new Map<number, ClipItem>();
    for (const it of historyItems) map.set(it.id, it);
    for (const it of typeItems) map.set(it.id, it);
    for (const list of catItemsList) {
      for (const it of list ?? []) map.set(it.id, it);
    }
    return map;
  }, [historyItems, typeItems, catItemsList]);

  // 预计算每条记录的分类与标签，避免每次按键/悬停/切换选中时在 120–480 行 JSX 渲染循环里重复跑正则
  const itemMetaById = useMemo(() => {
    const map = new Map<
      number,
      { kind: ReturnType<typeof classifyItem>; tags: ReturnType<typeof detectTags> }
    >();
    for (const [id, it] of itemById) {
      map.set(id, { kind: classifyItem(it), tags: detectTags(it) });
    }
    return map;
  }, [itemById]);

  const trLabels: YabTransformLabels = useMemo(
    () => ({
      sectionDefault: t('yab.trSecDefault'),
      sectionTarget: t('yab.trSecTarget'),
      sectionBuiltin: 'ClipFlow',
      sectionBase64: 'Base64',
      sectionConvert: t('yab.trSecConvert'),
      sectionUrl: t('yab.trSecUrl'),
      sectionJson: 'JSON',
      sectionText: t('yab.trSecText'),
      sectionDato: 'ClipFlow',
      explorerPasteFile: t('yab.trExplorerPasteFile'),
      explorerPasteFileHint: t('yab.trExplorerPasteFileHint'),
      explorerDestHint: t('yab.trExplorerDestHint'),
      imgJpeg: t('yab.trImgJpeg'),
      imgPng: t('yab.trImgPng'),
      imgHalf: t('yab.trImgHalf'),
      pastePlain: t('yab.pastePlain'),
      base64Decode: t('yab.trBase64Decode'),
      base64Encode: t('yab.trBase64Encode'),
      colorRgb: t('yab.trColorRgb'),
      colorHsl: t('yab.trColorHsl'),
      colorOklch: t('yab.trColorOklch'),
      colorHex: t('yab.trColorHex'),
      colorSwiftUI: t('yab.trColorSwiftUI'),
      urlStripTracking: t('yab.trUrlStrip'),
      urlDecode: t('yab.trUrlDecode'),
      urlEncode: t('yab.trUrlEncode'),
      jsonPretty: t('yab.trJsonPretty'),
      jsonMinify: t('yab.trJsonMinify'),
      textUpper: t('yab.trTextUpper'),
      textLower: t('yab.trTextLower'),
      textTrim: t('yab.trTextTrim'),
      datoOcr: t('yab.trDatoOcr'),
      datoOcrHint: t('yab.trDatoOcrHint'),
      datoTranslate: t('yab.trDatoTranslate'),
      datoTranslateHint: t('yab.trDatoTranslateHint'),
      datoPin: t('yab.trDatoPin'),
      datoPinHint: t('yab.trDatoPinHint'),
      cmdUuid4: t('yab.cmdUuid4'),
      cmdUuid7: t('yab.cmdUuid7'),
      cmdTimestamp: t('yab.cmdTimestamp'),
      cmdIsoTime: t('yab.cmdIsoTime'),
    }),
    [t],
  );

  // ── 构造多列模型（Stack? | History | Category...） ──
  const columns: YabColumn[] = useMemo(() => {
    const cols: YabColumn[] = [];

    // 1. 粘贴队列（仅当队列非空时展示在最左列）
    if (stackIds.length > 0) {
      const qLower = debounced.toLowerCase();
      const rows: YabRow[] = [];
      stackIds.forEach((id, idx) => {
        const it = itemById.get(id);
        if (!it) return;
        if (qLower && !(it.preview ?? '').toLowerCase().includes(qLower) && !(it.sourceApp ?? '').toLowerCase().includes(qLower)) {
          return;
        }
        rows.push({ key: `stack-${id}-${idx}`, item: it, stackNum: idx + 1 });
      });
      cols.push({
        id: 'stack',
        kind: 'stack',
        title: t('yab.colStack'),
        sections: rows.length ? [{ id: 'stack-all', title: '', rows }] : [],
        rows,
        emptyMessage: rows.length ? undefined : t('yab.emptyNoResults', { query: debounced }),
      });
    }

    // 2. 历史记录（按天分组 Today / Yesterday / This week / Older；搜索时顶部可插入 Commands）
    const commands = matchGeneratorCommands(query, trLabels);
    const histSections: YabSection[] = [];
    if (commands.length > 0) {
      histSections.push({
        id: 'commands',
        title: t('yab.secCommands'),
        rows: commands.map((cmd) => ({ key: `cmd-${cmd.id}`, command: cmd })),
      });
    }
    for (const it of historyItems) {
      const bucket = dayBucket(it.lastUsedAt, nowMs);
      const secTitle = t(`yab.sec.${bucket}`);
      const row: YabRow = { key: `hist-${it.id}`, item: it };
      const last = histSections[histSections.length - 1];
      if (last && last.id === bucket) last.rows.push(row);
      else histSections.push({ id: bucket, title: secTitle, rows: [row] });
    }
    const histRows = histSections.flatMap((s) => s.rows);
    cols.push({
      id: 'history',
      kind: 'history',
      title: t('yab.colHistory'),
      sections: histSections,
      rows: histRows,
      emptyMessage: histRows.length
        ? undefined
        : debounced
          ? t('yab.emptyNoResults', { query: debounced })
          : t('yab.emptyHistory'),
    });

    // 2.5. 按记录类型展开的右侧分类列（复用右侧多列展开与卡片宽度形变动效）
    if (activeTypeKind) {
      const typeLabel = t(`yab.kind.${activeTypeKind}`);
      const rows: YabRow[] = typeItems.map((it) => ({ key: `type-${activeTypeKind}-${it.id}`, item: it }));
      cols.push({
        id: 'type-filter',
        kind: 'type',
        typeKind: activeTypeKind,
        title: typeLabel,
        dotColor: yabTypeDotColor(activeTypeKind, dark),
        sections: rows.length ? [{ id: `type-${activeTypeKind}`, title: '', rows }] : [],
        rows,
        emptyMessage: rows.length
          ? undefined
          : debounced
            ? t('yab.emptyCatNoResults', { query: debounced })
            : t('yab.emptyType', { type: typeLabel }),
      });
    }

    // 3. 已勾选的分类列（按分类编辑器排序）
    orderedOpenCatIds.forEach((gid, idx) => {
      const gIndex = groups.findIndex((g) => g.id === gid);
      const g = gIndex >= 0 ? groups[gIndex] : undefined;
      if (!g) return;
      const items = catItemsList[idx] ?? [];
      const rows: YabRow[] = items.map((it) => ({ key: `cat-${gid}-${it.id}`, item: it }));
      cols.push({
        id: `cat-${gid}`,
        kind: 'category',
        groupId: gid,
        title: g.name,
        dotColor: yabCategoryDotColor(g.color, gIndex, dark),
        sections: rows.length ? [{ id: 'cat-all', title: '', rows }] : [],
        rows,
        emptyMessage: rows.length
          ? undefined
          : debounced
            ? t('yab.emptyCatNoResults', { query: debounced })
            : t('yab.emptyCat', { mod: MOD_KEY }),
      });
    });

    return cols;
  }, [
    stackIds,
    debounced,
    itemById,
    query,
    trLabels,
    historyItems,
    nowMs,
    activeTypeKind,
    typeItems,
    orderedOpenCatIds,
    groups,
    catItemsList,
    dark,
    t,
  ]);

  const safeFocusedCol = Math.min(focusedCol, Math.max(0, columns.length - 1));
  const activeCol = columns[safeFocusedCol];
  const visibleCols = Math.min(Math.max(1, columns.length), Math.max(1, showMeta.maxColumns));
  const colIdsKey = columns.map((c) => c.id).join('|');
  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  // 保证聚焦列始终在可视窗口内（整列平滑滑动）
  useEffect(() => {
    setFirstVisibleCol((prev) => {
      const maxFirst = Math.max(0, columns.length - visibleCols);
      let next = Math.min(prev, maxFirst);
      if (safeFocusedCol < next) next = safeFocusedCol;
      else if (safeFocusedCol >= next + visibleCols) next = safeFocusedCol - visibleCols + 1;
      return next;
    });
  }, [safeFocusedCol, columns.length, visibleCols]);

  // 列数或列 ID 集合真正变化时才按 360px 整列调整窗口宽度（搜索打字只更新行数据，绝不重复触发 resizeYabPanel）
  useEffect(() => {
    if (!visible) return;

    const curCols = columnsRef.current;
    const prevColsList = prevColsRef.current;
    const prevIds = new Set(prevColsList.map((c) => c.id));
    const curIds = new Set(curCols.map((c) => c.id));
    const addedIds = curCols.filter((c) => !prevIds.has(c.id)).map((c) => c.id);
    const removedCols = prevColsList.filter((c) => !curIds.has(c.id));
    prevColsRef.current = curCols;

    const prevCols = appliedColsRef.current;
    const reduced =
      still || (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    // 首次弹出同步或关闭动效或列宽未变化：直接对齐无跳动
    if (prevCols === null || reduced || prevCols === visibleCols) {
      const needResize = prevCols === null || prevCols !== visibleCols;
      appliedColsRef.current = visibleCols;
      if (prevCols === null || reduced) {
        window.clearTimeout(resizeTimerRef.current);
        resizeGenRef.current += 1;
        setLeavingCols((prev) => (prev.length ? [] : prev));
        setEnteringColIds((prev) => (prev.length ? [] : prev));
        setSheetMorph((prev) => (prev === 'none' ? prev : 'none'));
        setSheetWidth((prev) => (prev === null ? prev : null));
        setSheetOffsetX((prev) => (prev === 0 ? prev : 0));
        if (needResize) {
          void clipboard.resizeYabPanel(visibleCols, false).catch(() => undefined);
        }
      } else if (addedIds.length > 0) {
        window.clearTimeout(enterColTimerRef.current);
        setEnteringColIds(addedIds);
        enterColTimerRef.current = window.setTimeout(() => setEnteringColIds([]), 270);
      }
      return;
    }

    const gen = ++resizeGenRef.current;
    window.clearTimeout(resizeTimerRef.current);
    // 采样表现层（Presentation Layer）实时宽度：若上一轮形变刚走一半就被打断，直接从当前真实像素宽平滑折返
    const liveRect = sheetRef.current?.getBoundingClientRect();
    const liveW = liveRect && liveRect.width > 60 ? liveRect.width : prevCols * COL_W;
    const targetW = visibleCols * COL_W;
    const baseDur = visibleCols > prevCols ? 260 : 220;
    const distRatio = Math.max(0.45, Math.min(1, Math.abs(targetW - liveW) / COL_W));
    const morphDur = Math.max(115, Math.round(baseDur * distRatio));
    appliedColsRef.current = visibleCols;

    if (visibleCols > prevCols) {
      // ── 展开分类列（可打断重定目标）：先锁当前真实宽度扩展透明窗口与背板，再双帧按比例时长平滑拉宽 ──
      setLeavingCols([]);
      if (addedIds.length > 0) {
        window.clearTimeout(enterColTimerRef.current);
        setEnteringColIds(addedIds);
        enterColTimerRef.current = window.setTimeout(() => setEnteringColIds([]), morphDur + 20);
      }
      setSheetMorph('none');
      setSheetMorphDur(morphDur);
      setSheetWidth(liveW);
      setSheetOffsetX(0);

      void clipboard
        .resizeYabPanel(visibleCols, true)
        .then((res) => {
          if (gen !== resizeGenRef.current) return;
          const runMorph = () => {
            if (gen !== resizeGenRef.current) return;
            setSheetMorph('open');
            setSheetWidth(res.newWidth);
            setSheetOffsetX(0);
            if (blur) {
              void system
                .backdrop({ x: showMeta.pad, y: showMeta.pad, width: res.newWidth, height: showMeta.panelHeight }, morphDur)
                .catch(() => undefined);
            }
            resizeTimerRef.current = window.setTimeout(() => {
              if (gen !== resizeGenRef.current) return;
              setSheetMorph('none');
              setSheetWidth(null);
              setSheetOffsetX(0);
              if (blur) {
                void system.backdrop(null, 0).catch(() => undefined);
              }
            }, morphDur + 18);
          };

          if (res.oldOffsetX > 0.5) {
            setSheetOffsetX(res.oldOffsetX);
            requestAnimationFrame(() => requestAnimationFrame(runMorph));
          } else {
            requestAnimationFrame(runMorph);
          }
        })
        .catch(() => {
          if (gen !== resizeGenRef.current) return;
          setSheetMorph('none');
          setSheetWidth(null);
          setSheetOffsetX(0);
        });
    } else {
      // ── 关闭分类列（可打断重定目标）：从当前实时宽度按比例时长平滑收窄，结束后再裁剪透明 HWND ──
      if (removedCols.length > 0) {
        setLeavingCols(removedCols);
      }
      setSheetMorph('none');
      setSheetMorphDur(morphDur);
      setSheetWidth(liveW);
      setSheetOffsetX(0);

      requestAnimationFrame(() => {
        if (gen !== resizeGenRef.current) return;
        setSheetMorph('close');
        setSheetWidth(targetW);
        if (blur) {
          void system
            .backdrop({ x: showMeta.pad, y: showMeta.pad, width: targetW, height: showMeta.panelHeight }, morphDur)
            .catch(() => undefined);
        }
        resizeTimerRef.current = window.setTimeout(() => {
          if (gen !== resizeGenRef.current) return;
          setLeavingCols([]);
          setSheetMorph('none');
          setSheetWidth(null);
          setSheetOffsetX(0);
          void clipboard.resizeYabPanel(visibleCols, false).catch(() => undefined);
        }, morphDur + 18);
      });
    }
  }, [visible, visibleCols, colIdsKey, blur, still, showMeta.pad, showMeta.panelHeight]);

  const selectedIndexOf = useCallback(
    (col: YabColumn) => {
      const raw = colSelections[col.id] ?? 0;
      return col.rows.length ? Math.min(Math.max(0, raw), col.rows.length - 1) : 0;
    },
    [colSelections],
  );

  const selectedRow = activeCol ? activeCol.rows[selectedIndexOf(activeCol)] : undefined;
  const selectedItem = selectedRow?.item;

  // 打开 Ctrl+P 或转换面板时，捕获当前选中行相对主面板卡片的精确锚点（关闭动效期间保持不变，防止跳动）
  useEffect(() => {
    if (layer !== 'pin' && layer !== 'transforms') return;
    if (!selectedRow) return;
    const el = rowDomRefs.current.get(selectedRow.key);
    const sheet = sheetRef.current;
    if (!el || !sheet) {
      setOverlayAnchor(null);
      return;
    }
    const rr = el.getBoundingClientRect();
    const sr = sheet.getBoundingClientRect();
    setOverlayAnchor({
      top: rr.top - sr.top,
      bottom: rr.bottom - sr.top,
      left: rr.left - sr.left,
      right: rr.right - sr.left,
    });
  }, [layer, selectedRow, firstVisibleCol, visibleCols]);

  // 拉取当前选中项的完整文本（用于转换面板与 Shift+Enter 精准变换）
  const detailQ = useQuery({
    queryKey: ['clip-detail', selectedItem?.id],
    queryFn: () => clipboard.get(selectedItem!.id),
    enabled: !!selectedItem,
    staleTime: 30_000,
  });
  const selectedFullText = detailQ.data?.contentText ?? selectedItem?.preview ?? '';

  // 当前选中项的全部可用转换
  const selectedKind = selectedItem ? classifyItem(selectedItem, selectedFullText) : null;
  const currentDefaultTrId = selectedKind ? shiftDefaults[selectedKind] ?? null : null;
  const allTransforms = useMemo(
    () =>
      selectedItem
        ? buildTransformsForItem(selectedItem, selectedFullText, trLabels, currentDefaultTrId, showMeta.targetKind)
        : [],
    [selectedItem, selectedFullText, trLabels, currentDefaultTrId, showMeta.targetKind],
  );
  const filteredTransforms = useMemo(() => {
    const q = transformQuery.trim().toLowerCase();
    if (!q) return allTransforms;
    return allTransforms.filter(
      (tr) =>
        tr.title.toLowerCase().includes(q) ||
        tr.sectionTitle.toLowerCase().includes(q) ||
        tr.hint.toLowerCase().includes(q),
    );
  }, [allTransforms, transformQuery]);

  // Shift+Enter 要执行的默认提示文本
  const shiftReturnTarget = useMemo(() => {
    if (!selectedItem) return null;
    if (currentDefaultTrId) {
      const found = allTransforms.find((tr) => tr.id === currentDefaultTrId);
      if (found) return { label: found.title, transform: found };
    }
    return { label: t('yab.pastePlain'), transform: null as YabTransform | null };
  }, [selectedItem, currentDefaultTrId, allTransforms, t]);

  // ── 侧边 400px 预览联动（同时支持剪贴板条目与生成器命令行） ──
  const showSidePreview = useCallback(
    (row: YabRow | undefined, colIdx: number, showsHints: boolean) => {
      if (!row?.item && !row?.command) {
        void clipboard.peekHide().catch(() => undefined);
        return;
      }
      const el = rowDomRefs.current.get(row.key);
      const sheet = sheetRef.current;
      if (!el || !sheet) return;
      const rr = el.getBoundingClientRect();
      const sr = sheet.getBoundingClientRect();
      const visCol = Math.max(0, colIdx - firstVisibleCol);
      if (row.command) {
        void clipboard
          .peekYabShow(null, rr.top - sr.top, rr.height, visCol, visibleCols, showsHints, {
            title: row.command.title,
            extensionName: row.command.extensionName,
            output: row.command.hint,
          })
          .catch(() => undefined);
        return;
      }
      void clipboard
        .peekYabShow(row.item!.id, rr.top - sr.top, rr.height, visCol, visibleCols, showsHints, null)
        .catch(() => undefined);
    },
    [firstVisibleCol, visibleCols],
  );

  // 监听指针移入 / 离开 400px 侧边预览窗：移入时保活不关闭，允许滚动长内容与划词复制
  useEvent('clip-peek-hover', (inside) => {
    pointerInPreviewRef.current = inside;
    if (inside) {
      window.clearTimeout(hoverLeaveTimerRef.current);
      return;
    }
    if (hoverPreviewOpenRef.current && !spacePreview && layer === 'none' && !pointerOnRowRef.current) {
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = window.setTimeout(() => {
        if (pointerInPreviewRef.current || pointerOnRowRef.current) return;
        hoverPreviewOpenRef.current = false;
        void clipboard.peekHide().catch(() => undefined);
      }, 180);
    }
  });

  // 打开 Space 预览时，方向键切换行实时刷新侧边预览；打开浮层时自动收起预览
  useEffect(() => {
    if (!visible || layer !== 'none') {
      const hadPreview = spacePreview || hoverPreviewOpenRef.current;
      if (spacePreview) setSpacePreview(false);
      window.clearTimeout(hoverTimerRef.current);
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverPreviewOpenRef.current = false;
      if (hadPreview) {
        void clipboard.peekHide().catch(() => undefined);
      }
      return;
    }
    if (spacePreview) {
      window.clearTimeout(hoverTimerRef.current);
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverPreviewOpenRef.current = false;
      showSidePreview(selectedRow, safeFocusedCol, true);
    }
  }, [visible, layer, spacePreview, selectedRow, safeFocusedCol, showSidePreview]);

  // ── 隐藏与弹出生命周期 ──
  const hide = useCallback(() => {
    if (hidingRef.current) return;
    hidingRef.current = true;
    window.clearTimeout(hoverTimerRef.current);
    window.clearTimeout(hoverLeaveTimerRef.current);
    window.clearTimeout(resizeTimerRef.current);
    window.clearTimeout(enterColTimerRef.current);
    resizeGenRef.current += 1;
    hoverPreviewOpenRef.current = false;
    pointerInPreviewRef.current = false;
    pointerOnRowRef.current = false;
    setVisible(false);
    setSpacePreview(false);
    setLayer('none');
    setLeavingCols([]);
    setEnteringColIds([]);
    setSheetMorph('none');
    setSheetWidth(null);
    setSheetOffsetX(0);
    void clipboard.peekHide().catch(() => undefined);
    window.setTimeout(() => {
      void clipboard.hidePanel().catch(() => undefined);
      hidingRef.current = false;
    }, still ? 0 : 90);
  }, [still]);

  const resetOnShow = useCallback(
    (payload: YabShowPayload) => {
      hidingRef.current = false;
      window.clearTimeout(hoverTimerRef.current);
      window.clearTimeout(hoverLeaveTimerRef.current);
      window.clearTimeout(resizeTimerRef.current);
      window.clearTimeout(enterColTimerRef.current);
      resizeGenRef.current += 1;
      appliedColsRef.current = null;
      hoverPreviewOpenRef.current = false;
      pointerInPreviewRef.current = false;
      pointerOnRowRef.current = false;
      panelFocusedRef.current = true;
      // 每次呼出面板时，所有「常驻（Always）」分类自动展开；「按需（On select）」保留用户上次状态或由常驻合并
      setOpenCatIds((prev) => {
        const always = loadAlwaysCategories();
        const merged = [...new Set([...always, ...prev])];
        if (merged.length !== prev.length) saveOpenCategories(merged);
        return merged.length !== prev.length ? merged : prev;
      });
      setShowMeta(payload);
      setQuery('');
      setDebounced('');
      setLayer('none');
      setLeavingCols([]);
      setEnteringColIds([]);
      setSheetMorph('none');
      setSheetWidth(null);
      setSheetOffsetX(0);
      setFocusedCol(0);
      setFirstVisibleCol(0);
      setColSelections({});
      setCtrlHeld(false);
      setShiftHeld(false);
      setSpacePreview(false);
      setStackDrag(null);
      stackDidDragRef.current = false;
      setTypeBarOpen(false);
      setActiveTypeKind(null);
      setActionQuery('');
      setPinQuery('');
      setTransformQuery('');
      setTrSubMenuOpen(false);
      setTrSubMenuQuery('');
      setOverlayAnchor(null);
      setNowMs(Date.now());
      shiftTap.current.reset();
      hoverLockedRef.current = false;
      void clipboard.peekHide().catch(() => undefined);
      void qc.invalidateQueries({ queryKey: ['yab-clips'] });
      void qc.invalidateQueries({ queryKey: ['clip-groups'] });
      setVisible(false);
      window.setTimeout(() => {
        setVisible(true);
        searchRef.current?.focus();
      }, 16);
    },
    [qc],
  );

  // 首次挂载立即播放弹出动画并聚焦搜索框
  useEffect(() => {
    resetOnShow(initialShow);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEvent('clipboard-panel-show', (p) => {
    if (p.style !== 'yabbistir') return;
    resetOnShow({
      opensAbove: !!p.opensAbove,
      panelHeight: p.panelHeight ?? 476,
      maxColumns: p.maxColumns ?? 1,
      pad: p.pad ?? 0,
      targetKind: p.targetKind ?? 'other',
    });
  });

  // 失焦自动收起（点击面板外；但若鼠标正停留在 400px 侧边预览窗内划词复制，则保持面板开启）
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        panelFocusedRef.current = focused;
        if (!focused) {
          if (pointerInPreviewRef.current) return;
          hide();
        }
      })
      .then((fn) => (unlisten = fn))
      .catch(() => undefined);
    return () => unlisten?.();
  }, [hide]);

  // ── 执行动作：粘贴 / 复制 / 转换 / 删除 / 分类 ──
  const pasteRow = useCallback(
    (row: YabRow | undefined, plain = false) => {
      if (!row || hidingRef.current) return;
      window.clearTimeout(hoverTimerRef.current);
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverPreviewOpenRef.current = false;
      setSpacePreview(false);
      setStackDrag(null);
      stackDidDragRef.current = false;
      void clipboard.peekHide().catch(() => undefined);
      if (row.command) {
        const out = row.command.run();
        hidingRef.current = true;
        setVisible(false);
        void clipboard.pasteText(out, null).catch(notify.error).finally(() => (hidingRef.current = false));
        return;
      }
      const item = row.item;
      if (!item) return;
      if (row.stackNum !== undefined) {
        setStackIds((prev) => prev.filter((_, idx) => idx !== row.stackNum! - 1));
      }
      hidingRef.current = true;
      setVisible(false);
      void clipboard.paste(item.id, plain).catch(notify.error).finally(() => (hidingRef.current = false));
    },
    [],
  );

  const runTransform = useCallback(
    (tr: YabTransform, copyOnly = false) => {
      if (!selectedItem) return;
      if (tr.actionKind === 'pastePlain') {
        if (copyOnly) {
          void clipboard.copy(selectedItem.id, true).then(() => notify.success(t('clip.copied'))).catch(notify.error);
          setLayer('none');
        } else {
          pasteRow(selectedRow, true);
        }
        return;
      }
      if (tr.actionKind === 'pasteAsFile') {
        if (copyOnly) {
          void clipboard
            .pasteAsFile(selectedItem.id, true)
            .then(() => {
              notify.success(t('clip.copied'));
              setLayer('none');
            })
            .catch(notify.error);
        } else {
          hidingRef.current = true;
          setVisible(false);
          void clipboard
            .pasteAsFile(selectedItem.id, false)
            .catch(notify.error)
            .finally(() => (hidingRef.current = false));
        }
        return;
      }
      if (tr.actionKind === 'imgJpeg' || tr.actionKind === 'imgPng' || tr.actionKind === 'imgHalf') {
        const fmt = tr.actionKind === 'imgJpeg' ? 'jpeg' : tr.actionKind === 'imgPng' ? 'png' : 'half';
        const asFile = showMeta.targetKind === 'explorer';
        if (copyOnly) {
          void clipboard
            .convertImage(selectedItem.id, fmt, true, asFile)
            .then(() => {
              notify.success(t('clip.copied'));
              setLayer('none');
            })
            .catch(notify.error);
        } else {
          hidingRef.current = true;
          setVisible(false);
          void clipboard
            .convertImage(selectedItem.id, fmt, false, asFile)
            .catch(notify.error)
            .finally(() => (hidingRef.current = false));
        }
        return;
      }
      if (tr.actionKind === 'ocr') {
        hide();
        void ocr.fromClip(selectedItem.id, false).catch(notify.error);
        return;
      }
      if (tr.actionKind === 'pinImage') {
        hide();
        void clipboard.pinImage(selectedItem.id).catch(notify.error);
        return;
      }
      if (tr.actionKind === 'translate') {
        const text = selectedFullText.trim();
        if (!text) return;
        hide();
        void translate.text({ text }).then((r) => notify.info(r.text)).catch(notify.error);
        return;
      }
      if (tr.outputText !== null) {
        if (copyOnly) {
          void clipboard
            .copyText(tr.outputText, selectedItem.id)
            .then(() => {
              notify.success(t('clip.copied'));
              setLayer('none');
            })
            .catch(notify.error);
        } else {
          hidingRef.current = true;
          setVisible(false);
          void clipboard
            .pasteText(tr.outputText, selectedItem.id)
            .catch(notify.error)
            .finally(() => (hidingRef.current = false));
        }
      }
    },
    [selectedItem, selectedRow, selectedFullText, showMeta.targetKind, pasteRow, hide, t],
  );

  const confirmRow = useCallback(
    (plain: boolean) => {
      if (!selectedRow) return;
      if (plain && shiftReturnTarget?.transform) {
        runTransform(shiftReturnTarget.transform, false);
        return;
      }
      pasteRow(selectedRow, plain);
    },
    [selectedRow, shiftReturnTarget, runTransform, pasteRow],
  );

  const copySelected = useCallback(() => {
    if (!selectedRow) return;
    if (selectedRow.command) {
      const out = selectedRow.command.run();
      void clipboard.copyText(out, null).then(() => notify.success(t('clip.copied'))).catch(notify.error);
      return;
    }
    if (!selectedRow.item) return;
    void clipboard.copy(selectedRow.item.id, false).then(() => notify.success(t('clip.copied'))).catch(notify.error);
  }, [selectedRow, t]);

  const moveStackItemToTop = useCallback((idx: number) => {
    if (idx <= 0) return;
    setStackIds((prev) => {
      if (idx >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.unshift(item!);
      return next;
    });
    setColSelections((p) => ({ ...p, stack: 0 }));
  }, []);

  const removeStackItem = useCallback((idx: number) => {
    setStackIds((prev) => prev.filter((_, i) => i !== idx));
  }, []);

  const startStackDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, fromIdx: number) => {
      if (e.button !== 0 || debounced || stackIds.length <= 1) return;
      if ((e.target as HTMLElement).closest('button')) return;
      const startY = e.clientY;
      const count = stackIds.length;
      const minY = -fromIdx * 40;
      const maxY = (count - 1 - fromIdx) * 40;
      let activated = false;
      let latestY = 0;

      const onMove = (ev: PointerEvent) => {
        const dy = ev.clientY - startY;
        if (!activated && Math.abs(dy) > 5) {
          activated = true;
          stackDidDragRef.current = true;
          window.clearTimeout(hoverTimerRef.current);
          hoverPreviewOpenRef.current = false;
          void clipboard.peekHide().catch(() => undefined);
        }
        if (activated) {
          latestY = Math.max(minY, Math.min(maxY, dy));
          setStackDrag({ index: fromIdx, offsetY: latestY });
        }
      };

      const finish = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        if (activated) {
          const toIdx = Math.max(0, Math.min(count - 1, fromIdx + Math.round(latestY / 40)));
          if (toIdx !== fromIdx) {
            setStackIds((prev) => {
              if (fromIdx >= prev.length || toIdx >= prev.length) return prev;
              const next = [...prev];
              const [moved] = next.splice(fromIdx, 1);
              next.splice(toIdx, 0, moved!);
              return next;
            });
            setColSelections((p) => ({ ...p, stack: toIdx }));
          }
          setStackDrag(null);
          requestAnimationFrame(() => {
            stackDidDragRef.current = false;
          });
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [debounced, stackIds.length],
  );

  const deleteSelected = useCallback(() => {
    if (!selectedRow?.item) return;
    const id = selectedRow.item.id;
    if (selectedRow.stackNum !== undefined) {
      setStackIds((prev) => prev.filter((_, idx) => idx !== selectedRow.stackNum! - 1));
      return;
    }
    void clipboard
      .remove([id])
      .then(() => {
        setStackIds((prev) => prev.filter((x) => x !== id));
        void qc.invalidateQueries({ queryKey: ['yab-clips'] });
        void qc.invalidateQueries({ queryKey: ['clip-groups'] });
      })
      .catch(notify.error);
  }, [selectedRow, qc]);

  const selectTypeKind = useCallback(
    (kind: YabItemKind) => {
      const typeColIdx = (stackIds.length > 0 ? 1 : 0) + 1;
      setActiveTypeKind(kind);
      setFocusedCol(typeColIdx);
      setColSelections((p) => ({ ...p, 'type-filter': 0 }));
      searchRef.current?.focus();
    },
    [stackIds.length],
  );

  const resetTypeFilter = useCallback(() => {
    const histColIdx = stackIds.length > 0 ? 1 : 0;
    setActiveTypeKind(null);
    setTypeBarOpen(false);
    setFocusedCol(histColIdx);
    searchRef.current?.focus();
  }, [stackIds.length]);

  const toggleCategoryColumn = useCallback(
    (groupId: number) => {
      const willOpen = !openCatIds.includes(groupId);
      setOpenCatIds((prev) => {
        const exists = prev.includes(groupId);
        const next = exists ? prev.filter((id) => id !== groupId) : [...prev, groupId];
        saveOpenCategories(next);
        return next;
      });
      if (willOpen) {
        // 打开分类时自动聚焦该新列，方便立即可见并直接用方向键操作
        const targetIdx = (stackIds.length > 0 ? 1 : 0) + 1 + (activeTypeKind ? 1 : 0) + openCatIds.length;
        setFocusedCol(targetIdx);
      }
      // 打开或关闭分类后自动收起分类下拉弹窗并归还搜索焦点
      closeLayer(true);
    },
    [openCatIds, stackIds.length, activeTypeKind, closeLayer],
  );

  const openCategoryEditor = useCallback(() => {
    setEditorSelId((prev) => (prev && groups.some((g) => g.id === prev) ? prev : (groups[0]?.id ?? null)));
    openLayer('categoryEditor');
  }, [groups, openLayer]);

  const setCategoryAlways = useCallback((groupId: number, always: boolean) => {
    setAlwaysCatIds((prev) => {
      const next = always ? [...new Set([...prev, groupId])] : prev.filter((id) => id !== groupId);
      saveAlwaysCategories(next);
      return next;
    });
    if (always) {
      setOpenCatIds((prev) => {
        if (prev.includes(groupId)) return prev;
        const next = [...prev, groupId];
        saveOpenCategories(next);
        return next;
      });
    }
  }, []);

  const reorderCategories = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= groups.length || toIndex >= groups.length) {
        return;
      }
      const nextOrder = groups.map((g) => g.id);
      const [moved] = nextOrder.splice(fromIndex, 1);
      nextOrder.splice(toIndex, 0, moved!);
      setCatOrder(nextOrder);
      saveCategoryOrder(nextOrder);
    },
    [groups],
  );

  const createNewCategory = useCallback(async () => {
    const base = t('yab.editorNew');
    const taken = new Set(groups.map((g) => g.name.trim().toLowerCase()));
    let name = base;
    let n = 2;
    while (taken.has(name.toLowerCase())) {
      name = `${base} ${n}`;
      n += 1;
    }
    try {
      const gid = await clipboard.createGroup(name);
      await qc.invalidateQueries({ queryKey: ['clip-groups'] });
      setEditorSelId(gid);
    } catch (err) {
      notify.error(err);
    }
  }, [groups, qc, t]);

  const renameCategory = useCallback(
    async (id: number, name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      try {
        await clipboard.renameGroup(id, trimmed);
        await qc.invalidateQueries({ queryKey: ['clip-groups'] });
      } catch (err) {
        notify.error(err);
      }
    },
    [qc],
  );

  const recolorCategory = useCallback(
    async (id: number, color: string) => {
      try {
        await clipboard.setGroupColor(id, color);
        await qc.invalidateQueries({ queryKey: ['clip-groups'] });
      } catch (err) {
        notify.error(err);
      }
    },
    [qc],
  );

  const deleteCategory = useCallback(
    async (id: number) => {
      try {
        await clipboard.deleteGroup(id);
        await qc.invalidateQueries({ queryKey: ['clip-groups'] });
        await qc.invalidateQueries({ queryKey: ['yab-clips'] });
        setEditorSelId((cur) => {
          if (cur !== id) return cur;
          const remaining = groups.filter((g) => g.id !== id);
          return remaining[0]?.id ?? null;
        });
      } catch (err) {
        notify.error(err);
      }
    },
    [groups, qc],
  );

  const togglePinOption = useCallback(
    async (opt: PinOption) => {
      if (!selectedItem) return;
      try {
        if (opt.kind === 'category') {
          await clipboard.setGroup([selectedItem.id], opt.isMember ? null : opt.group.id);
        } else {
          const gid = await clipboard.createGroup(opt.name);
          await clipboard.setGroup([selectedItem.id], gid);
        }
        void qc.invalidateQueries({ queryKey: ['yab-clips'] });
        void qc.invalidateQueries({ queryKey: ['clip-groups'] });
        closeLayer(true);
      } catch (err) {
        notify.error(err);
      }
    },
    [selectedItem, qc, closeLayer],
  );

  // ── 构造 Ctrl+K 操作菜单与 Ctrl+P 分类选项 ──
  const actionEntries: YabActionEntry[] = useMemo(() => {
    const list: YabActionEntry[] = [];
    if (selectedRow) {
      list.push({
        id: 'paste',
        group: 0,
        label: t('yab.paste'),
        icon: 'paste',
        keys: ['↵'],
        run: () => {
          setLayer('none');
          pasteRow(selectedRow, false);
        },
      });
      if (selectedItem) {
        list.push({
          id: 'pastePlain',
          group: 0,
          label: t('yab.pastePlain'),
          icon: 'plain',
          keys: shiftReturnTarget?.transform ? [] : ['⇧', '↵'],
          run: () => {
            setLayer('none');
            pasteRow(selectedRow, true);
          },
        });
      }
      list.push({
        id: 'copy',
        group: 0,
        label: t('yab.actCopy'),
        icon: 'copy',
        keys: [MOD_KEY, 'C'],
        run: () => {
          setLayer('none');
          copySelected();
        },
      });
      if (selectedItem) {
        list.push({
          id: 'stack',
          group: 0,
          label: t('yab.actAddToStack'),
          icon: 'stack',
          keys: [],
          run: () => {
            setStackIds((prev) => [...prev, selectedItem.id]);
            setLayer('none');
            searchRef.current?.focus();
          },
        });
        list.push({
          id: 'pin',
          group: 0,
          label: selectedItem.pinned ? t('clip.unpin') : t('clip.pin'),
          icon: 'pin',
          keys: [],
          run: () => {
            void clipboard
              .setPinned(selectedItem.id, !selectedItem.pinned)
              .then(() => qc.invalidateQueries({ queryKey: ['yab-clips'] }))
              .catch(notify.error);
            setLayer('none');
          },
        });
      }
    }

    // Group 1: 前 2 个常用转换 + 所有转换
    if (selectedItem && allTransforms.length > 0) {
      for (const tr of allTransforms.slice(0, 2)) {
        list.push({
          id: `tr-${tr.id}`,
          group: 1,
          label: tr.title,
          icon: 'transform',
          keys: tr.id === currentDefaultTrId ? ['⇧', '↵'] : [],
          run: () => runTransform(tr, false),
        });
      }
      list.push({
        id: 'allTransforms',
        group: 1,
        label: t('yab.actAllTransforms', { count: allTransforms.length }),
        icon: 'allTransforms',
        keys: composing ? [MOD_KEY, 'T'] : ['⇧'],
        run: () => {
          setTransformQuery('');
          setMenuSel(0);
          setTrSubMenuOpen(false);
          setLayer('transforms');
        },
      });
    }

    // Group 2: 归类 / 预览 / 打开 / 编辑分类 / 切换回底部卡片
    if (selectedItem) {
      list.push({
        id: 'addToCategory',
        group: 2,
        label: t('yab.actAddToCategory'),
        icon: 'category',
        keys: [MOD_KEY, 'P'],
        run: () => {
          setPinQuery('');
          setMenuSel(0);
          setLayer('pin');
        },
      });
      list.push({
        id: 'preview',
        group: 2,
        label: t('yab.actPreview'),
        icon: 'preview',
        keys: ['␣'],
        run: () => {
          setLayer('none');
          setSpacePreview((s) => !s);
        },
      });
      if (['link', 'files', 'image'].includes(selectedItem.type)) {
        list.push({
          id: 'open',
          group: 2,
          label: selectedItem.type === 'link' ? t('clip.openLink') : t('clip.reveal'),
          icon: 'open',
          keys: [],
          run: () => {
            hide();
            void clipboard.open(selectedItem.id).catch(notify.error);
          },
        });
      }
    }
    list.push({
      id: 'editCategories',
      group: 2,
      label: t('yab.editCategories'),
      icon: 'edit',
      keys: [MOD_KEY, 'E'],
      run: () => openCategoryEditor(),
    });
    list.push({
      id: 'switchBottom',
      group: 2,
      label: t('yab.switchToBottom'),
      icon: 'switchMode',
      keys: [],
      run: () => {
        setLayer('none');
        void useSettingsStore
          .getState()
          .update((d) => void (d.clipboard.panelStyle = 'bottom'))
          .then(() => {
            hide();
            notify.info(t('yab.switchedToBottom'));
          })
          .catch(notify.error);
      },
    });

    // Group 3: 危险操作
    if (selectedItem) {
      list.push({
        id: 'delete',
        group: 3,
        label: t('yab.actDelete'),
        icon: 'delete',
        keys: [MOD_KEY, '⌫'],
        danger: true,
        run: () => {
          setLayer('none');
          deleteSelected();
        },
      });
    }

    const q = actionQuery.trim().toLowerCase();
    return q ? list.filter((e) => e.label.toLowerCase().includes(q)) : list;
  }, [
    selectedRow,
    selectedItem,
    allTransforms,
    currentDefaultTrId,
    shiftReturnTarget,
    composing,
    actionQuery,
    pasteRow,
    copySelected,
    runTransform,
    deleteSelected,
    openCategoryEditor,
    hide,
    qc,
    t,
  ]);

  // ── 构造条目右键上下文菜单 ──
  const contextEntries: YabActionEntry[] = useMemo(() => {
    const list: YabActionEntry[] = [];
    if (!selectedRow) return list;

    list.push({
      id: 'ctx-paste',
      group: 0,
      label: t('yab.paste'),
      icon: 'paste',
      keys: ['↵'],
      run: () => {
        setLayer('none');
        pasteRow(selectedRow, false);
      },
    });
    if (selectedItem && selectedItem.type !== 'image' && selectedItem.type !== 'files') {
      list.push({
        id: 'ctx-paste-plain',
        group: 0,
        label: t('yab.pastePlain'),
        icon: 'plain',
        keys: shiftReturnTarget?.transform ? [] : ['⇧', '↵'],
        run: () => {
          setLayer('none');
          pasteRow(selectedRow, true);
        },
      });
    }
    list.push({
      id: 'ctx-copy',
      group: 0,
      label: t('yab.actCopy'),
      icon: 'copy',
      keys: [MOD_KEY, 'C'],
      run: () => {
        setLayer('none');
        copySelected();
      },
    });
    if (selectedRow.stackNum !== undefined) {
      const removeIdx = selectedRow.stackNum - 1;
      list.push({
        id: 'ctx-remove-stack',
        group: 0,
        label: t('yab.actRemoveFromStack'),
        icon: 'remove',
        keys: [MOD_KEY, '⌫'],
        run: () => {
          setStackIds((prev) => prev.filter((_, idx) => idx !== removeIdx));
          setLayer('none');
          searchRef.current?.focus();
        },
      });
    } else if (selectedItem) {
      list.push({
        id: 'ctx-add-stack',
        group: 0,
        label: t('yab.actAddToStack'),
        icon: 'stack',
        keys: [],
        run: () => {
          setStackIds((prev) => [...prev, selectedItem.id]);
          setLayer('none');
          searchRef.current?.focus();
        },
      });
    }

    if (selectedItem && allTransforms.length > 0) {
      for (const tr of allTransforms.slice(0, 2)) {
        list.push({
          id: `ctx-tr-${tr.id}`,
          group: 1,
          label: tr.title,
          icon: 'transform',
          keys: tr.id === currentDefaultTrId ? ['⇧', '↵'] : [],
          run: () => runTransform(tr, false),
        });
      }
      list.push({
        id: 'ctx-all-transforms',
        group: 1,
        label: t('yab.actAllTransforms', { count: allTransforms.length }),
        icon: 'allTransforms',
        keys: composing ? [MOD_KEY, 'T'] : ['⇧'],
        run: () => {
          setTransformQuery('');
          setMenuSel(0);
          setTrSubMenuOpen(false);
          setLayer('transforms');
        },
      });
    }

    if (selectedItem) {
      list.push({
        id: 'ctx-pin',
        group: 2,
        label: selectedItem.pinned ? t('clip.unpin') : t('clip.pin'),
        icon: 'pin',
        keys: [],
        run: () => {
          void clipboard
            .setPinned(selectedItem.id, !selectedItem.pinned)
            .then(() => qc.invalidateQueries({ queryKey: ['yab-clips'] }))
            .catch(notify.error);
          setLayer('none');
          searchRef.current?.focus();
        },
      });
      list.push({
        id: 'ctx-favorite',
        group: 2,
        label: selectedItem.favorite ? t('clip.unfavorite') : t('clip.favorite'),
        icon: 'favorite',
        keys: [],
        run: () => {
          void clipboard
            .setFavorite(selectedItem.id, !selectedItem.favorite)
            .then(() => qc.invalidateQueries({ queryKey: ['yab-clips'] }))
            .catch(notify.error);
          setLayer('none');
          searchRef.current?.focus();
        },
      });
      list.push({
        id: 'ctx-add-cat',
        group: 2,
        label: t('yab.actAddToCategory'),
        icon: 'category',
        keys: [MOD_KEY, 'P'],
        run: () => {
          setPinQuery('');
          setMenuSel(0);
          setLayer('pin');
        },
      });
      if (selectedItem.groupId != null) {
        list.push({
          id: 'ctx-remove-cat',
          group: 2,
          label: t('yab.actRemoveFromCategory'),
          icon: 'remove',
          keys: [],
          run: () => {
            void clipboard
              .setGroup([selectedItem.id], null)
              .then(() => {
                void qc.invalidateQueries({ queryKey: ['yab-clips'] });
                void qc.invalidateQueries({ queryKey: ['clip-groups'] });
              })
              .catch(notify.error);
            setLayer('none');
            searchRef.current?.focus();
          },
        });
      }
      list.push({
        id: 'ctx-preview',
        group: 2,
        label: t('yab.actPreview'),
        icon: 'preview',
        keys: ['␣'],
        run: () => {
          setLayer('none');
          setSpacePreview(true);
        },
      });
      if (['link', 'files', 'image'].includes(selectedItem.type)) {
        list.push({
          id: 'ctx-open',
          group: 2,
          label: selectedItem.type === 'link' ? t('clip.openLink') : t('clip.reveal'),
          icon: 'open',
          keys: [],
          run: () => {
            hide();
            void clipboard.open(selectedItem.id).catch(notify.error);
          },
        });
      }

      if (selectedRow.stackNum === undefined) {
        list.push({
          id: 'ctx-delete',
          group: 3,
          label: t('yab.actDelete'),
          icon: 'delete',
          keys: [MOD_KEY, '⌫'],
          danger: true,
          run: () => {
            setLayer('none');
            deleteSelected();
          },
        });
      }
    }

    return list;
  }, [
    selectedRow,
    selectedItem,
    allTransforms,
    currentDefaultTrId,
    shiftReturnTarget,
    composing,
    pasteRow,
    copySelected,
    runTransform,
    deleteSelected,
    hide,
    qc,
    t,
  ]);

  const pinOptions: PinOption[] = useMemo(() => {
    const q = pinQuery.trim();
    const low = q.toLowerCase();
    const opts: PinOption[] = [];
    groups.forEach((g, idx) => {
      if (!low || g.name.toLowerCase().includes(low)) {
        opts.push({ kind: 'category', group: g, index: idx, isMember: selectedItem?.groupId === g.id });
      }
    });
    if (q && !groups.some((g) => g.name.toLowerCase() === low)) {
      opts.push({ kind: 'create', name: q });
    }
    return opts;
  }, [groups, pinQuery, selectedItem]);

  // ── 边界轻弹动画 ──
  const triggerNudge = useCallback((dir: 'left' | 'right') => {
    setNudge(null);
    window.clearTimeout(nudgeTimerRef.current);
    requestAnimationFrame(() => {
      setNudge(dir);
      nudgeTimerRef.current = window.setTimeout(() => setNudge(null), 250);
    });
  }, []);

  // ── 移动选中行与列 ──
  const moveRow = useCallback(
    (delta: number) => {
      if (!activeCol || !activeCol.rows.length) return;
      hoverLockedRef.current = true;
      window.clearTimeout(hoverTimerRef.current);
      window.clearTimeout(hoverLeaveTimerRef.current);
      if (hoverPreviewOpenRef.current && !spacePreview) {
        hoverPreviewOpenRef.current = false;
        void clipboard.peekHide().catch(() => undefined);
      }
      setColSelections((prev) => {
        const cur = prev[activeCol.id] ?? 0;
        const next = Math.min(Math.max(0, cur + delta), activeCol.rows.length - 1);
        const row = activeCol.rows[next];
        if (row) {
          requestAnimationFrame(() => rowDomRefs.current.get(row.key)?.scrollIntoView({ block: 'nearest' }));
        }
        return { ...prev, [activeCol.id]: next };
      });
    },
    [activeCol, spacePreview],
  );

  const moveColumn = useCallback(
    (delta: number) => {
      if (columns.length <= 1) {
        triggerNudge(delta < 0 ? 'left' : 'right');
        return;
      }
      const next = safeFocusedCol + delta;
      if (next < 0) {
        triggerNudge('left');
        return;
      }
      if (next >= columns.length) {
        triggerNudge('right');
        return;
      }
      hoverLockedRef.current = true;
      setFocusedCol(next);
    },
    [columns.length, safeFocusedCol, triggerNudge],
  );

  // Alt+↑ / Alt+↓ 在粘贴队列内上下调整顺序
  const moveStackItem = useCallback(
    (delta: number) => {
      if (activeCol?.kind !== 'stack') return;
      const idx = selectedIndexOf(activeCol);
      const target = idx + delta;
      if (target < 0 || target >= stackIds.length) return;
      setStackIds((prev) => {
        const next = [...prev];
        const [moved] = next.splice(idx, 1);
        next.splice(target, 0, moved!);
        return next;
      });
      setColSelections((prev) => ({ ...prev, stack: target }));
    },
    [activeCol, selectedIndexOf, stackIds.length],
  );

  // ── 全局键盘路由器（1:1 复刻 PanelKeyRouter.swift + ShiftTapDetector.swift） ──
  useEffect(() => {
    if (!visible) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const bareMod = mod && !e.shiftKey && !e.altKey && (isMac ? !e.ctrlKey : !e.metaKey);

      // Shift 轻按追踪
      shiftTap.current.onKeyDown(e);

      // 修饰键独立按下：更新底栏与 1–9 键帽状态
      if ((isMac && e.key === 'Meta') || (!isMac && e.key === 'Control')) {
        if (!e.shiftKey && !e.altKey) setCtrlHeld(true);
        return;
      }
      if (e.key === 'Shift') {
        if (!mod && !e.altKey) setShiftHeld(true);
        return;
      }

      // 输入法正在组合候选字：除 Ctrl/Cmd 快捷键外全部放行给输入法（PanelKeyRouter 铁律）
      if ((composing || e.isComposing) && !mod) return;

      const key = e.key;
      const lower = key.toLowerCase();

      // ── 浮层专属路由 ──
      if (layer === 'categoryEditor') {
        if (key === 'Escape' || (bareMod && lower === 'e')) {
          e.preventDefault();
          closeLayer(true);
        } else if (bareMod && lower === 'n') {
          e.preventDefault();
          void createNewCategory();
        } else if (key === 'ArrowDown' && groups.length > 0) {
          e.preventDefault();
          const idx = groups.findIndex((g) => g.id === editorSelId);
          setEditorSelId(groups[(idx + 1) % groups.length]!.id);
        } else if (key === 'ArrowUp' && groups.length > 0) {
          e.preventDefault();
          const idx = groups.findIndex((g) => g.id === editorSelId);
          setEditorSelId(groups[(idx <= 0 ? groups.length : idx) - 1]!.id);
        } else if (key === 'Tab' && editorSelId !== null) {
          e.preventDefault();
          setCategoryAlways(editorSelId, !alwaysCatIds.includes(editorSelId));
        }
        return;
      }

      if (layer === 'categoryMenu') {
        const count = groups.length + 1;
        if (key === 'Escape' || key === 'Tab') {
          e.preventDefault();
          closeLayer(true);
        } else if (key === 'ArrowDown') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (s + 1) % count);
        } else if (key === 'ArrowUp') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (s - 1 + count) % count);
        } else if (key === 'Enter') {
          e.preventDefault();
          if (menuSel < groups.length) toggleCategoryColumn(groups[menuSel]!.id);
          else openCategoryEditor();
        }
        return;
      }

      if (layer === 'actions') {
        if (key === 'Escape' || (bareMod && lower === 'k')) {
          e.preventDefault();
          closeLayer(true);
        } else if (key === 'ArrowDown') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (actionEntries.length ? (s + 1) % actionEntries.length : 0));
        } else if (key === 'ArrowUp') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (actionEntries.length ? (s - 1 + actionEntries.length) % actionEntries.length : 0));
        } else if (key === 'Enter') {
          e.preventDefault();
          actionEntries[menuSel]?.run();
        }
        return;
      }

      if (layer === 'contextMenu') {
        if (key === 'Escape') {
          e.preventDefault();
          closeLayer(true);
        } else if (key === 'ArrowDown') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (contextEntries.length ? (s + 1) % contextEntries.length : 0));
        } else if (key === 'ArrowUp') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (contextEntries.length ? (s - 1 + contextEntries.length) % contextEntries.length : 0));
        } else if (key === 'Enter') {
          e.preventDefault();
          contextEntries[menuSel]?.run();
        }
        return;
      }

      if (layer === 'pin') {
        if (key === 'Escape' || (bareMod && lower === 'p')) {
          e.preventDefault();
          closeLayer(true);
        } else if (key === 'ArrowDown') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (pinOptions.length ? (s + 1) % pinOptions.length : 0));
        } else if (key === 'ArrowUp') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (pinOptions.length ? (s - 1 + pinOptions.length) % pinOptions.length : 0));
        } else if (key === 'Enter') {
          e.preventDefault();
          const opt = pinOptions[menuSel];
          if (opt) void togglePinOption(opt);
        }
        return;
      }

      if (layer === 'transforms') {
        const activeTr = filteredTransforms[menuSel];
        if (trSubMenuOpen) {
          const isDef = !!activeTr && activeTr.id === currentDefaultTrId;
          const allSub = activeTr
            ? [
                { id: 'default' as const, label: isDef ? t('yab.trClearDefault') : t('yab.trSetDefault') },
                { id: 'run' as const, label: t('yab.paste') },
                ...(activeTr.outputText !== null || activeTr.canCopy
                  ? [{ id: 'copy' as const, label: t('yab.trCopy') }]
                  : []),
              ]
            : [];
          const sq = trSubMenuQuery.trim().toLowerCase();
          const matchedSub = sq ? allSub.filter((it) => it.label.toLowerCase().includes(sq)) : allSub;
          const subCount = matchedSub.length;
          if (key === 'Escape' || (bareMod && lower === 'k')) {
            e.preventDefault();
            setTrSubMenuOpen(false);
            setTrSubMenuQuery('');
          } else if (key === 'ArrowDown') {
            e.preventDefault();
            setTrSubMenuSel((s) => (subCount ? (s + 1) % subCount : 0));
          } else if (key === 'ArrowUp') {
            e.preventDefault();
            setTrSubMenuSel((s) => (subCount ? (s - 1 + subCount) % subCount : 0));
          } else if (key === 'Enter' && activeTr) {
            e.preventDefault();
            const picked = matchedSub[trSubMenuSel];
            if (picked?.id === 'default' && selectedKind) {
              const nextDef = activeTr.id === currentDefaultTrId ? null : activeTr.id;
              setShiftDefaults(saveDefaultTransform(selectedKind, nextDef));
              setTrSubMenuOpen(false);
              setTrSubMenuQuery('');
            } else if (picked?.id === 'run') {
              runTransform(activeTr, false);
            } else if (picked?.id === 'copy') {
              runTransform(activeTr, true);
            }
          }
          return;
        }
        if (key === 'Escape' || (key === 'ArrowLeft' && !transformQuery) || (bareMod && lower === 't')) {
          e.preventDefault();
          closeLayer(true);
        } else if (bareMod && lower === 'k') {
          e.preventDefault();
          setTrSubMenuSel(0);
          setTrSubMenuQuery('');
          setTrSubMenuOpen(true);
        } else if (bareMod && lower === 'c' && activeTr) {
          e.preventDefault();
          runTransform(activeTr, true);
        } else if (key === 'ArrowDown') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (filteredTransforms.length ? (s + 1) % filteredTransforms.length : 0));
        } else if (key === 'ArrowUp') {
          e.preventDefault();
          hoverLockedRef.current = true;
          setMenuSel((s) => (filteredTransforms.length ? (s - 1 + filteredTransforms.length) % filteredTransforms.length : 0));
        } else if (key === 'Enter' && activeTr) {
          e.preventDefault();
          runTransform(activeTr, false);
        }
        return;
      }

      // ── 主面板路由 ──
      if (bareMod) {
        if (key >= '1' && key <= '9') {
          e.preventDefault();
          const row = activeCol?.rows[Number(key) - 1];
          if (row) pasteRow(row, false);
          return;
        }
        if (lower === 'k') {
          e.preventDefault();
          setActionQuery('');
          setMenuSel(0);
          openLayer('actions');
          return;
        }
        if (lower === 'p') {
          e.preventDefault();
          if (selectedItem) {
            setPinQuery('');
            setMenuSel(0);
            openLayer('pin');
          }
          return;
        }
        if (lower === 't') {
          e.preventDefault();
          if (selectedItem && allTransforms.length > 0) {
            setTransformQuery('');
            setMenuSel(0);
            setTrSubMenuOpen(false);
            openLayer('transforms');
          }
          return;
        }
        if (lower === 'e') {
          e.preventDefault();
          openCategoryEditor();
          return;
        }
        if (lower === 'c') {
          // 如果搜索框有选中文本则放行复制搜索词，否则复制选中条目
          const inp = searchRef.current;
          if (!inp || inp.selectionStart === inp.selectionEnd) {
            e.preventDefault();
            copySelected();
          }
          return;
        }
        if (key === 'Backspace' || key === 'Delete') {
          e.preventDefault();
          deleteSelected();
          return;
        }
      }

      if (key === 'Escape') {
        e.preventDefault();
        if (spacePreview) {
          setSpacePreview(false);
      setStackDrag(null);
      stackDidDragRef.current = false;
          void clipboard.peekHide().catch(() => undefined);
        } else if (query) {
          setQuery('');
        } else {
          hide();
        }
        return;
      }
      if (key === 'Tab') {
        e.preventDefault();
        setMenuSel(0);
        openLayer('categoryMenu');
        return;
      }
      if (key === 'Enter') {
        e.preventDefault();
        confirmRow(e.shiftKey);
        return;
      }
      if (key === 'ArrowDown') {
        e.preventDefault();
        if (e.altKey) moveStackItem(1);
        else moveRow(1);
        return;
      }
      if (key === 'ArrowUp') {
        e.preventDefault();
        if (e.altKey) moveStackItem(-1);
        else moveRow(-1);
        return;
      }
      if (key === 'PageDown') {
        e.preventDefault();
        moveRow(6);
        return;
      }
      if (key === 'PageUp') {
        e.preventDefault();
        moveRow(-6);
        return;
      }
      if (key === 'ArrowLeft' && (!query || document.activeElement !== searchRef.current || searchRef.current?.selectionStart === 0)) {
        if (!query) {
          e.preventDefault();
          moveColumn(-1);
          return;
        }
      }
      if (key === 'ArrowRight' && (!query || document.activeElement !== searchRef.current || searchRef.current?.selectionEnd === query.length)) {
        if (!query) {
          e.preventDefault();
          moveColumn(1);
          return;
        }
      }
      if (key === ' ' && !query) {
        e.preventDefault();
        setSpacePreview((prev) => {
          const next = !prev;
          if (!next) void clipboard.peekHide().catch(() => undefined);
          return next;
        });
        return;
      }
      // 任何其他打印字符直接引导到搜索框
      if (key.length === 1 && !mod && !e.altKey && document.activeElement !== searchRef.current) {
        searchRef.current?.focus();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if ((isMac && e.key === 'Meta') || (!isMac && e.key === 'Control')) {
        setCtrlHeld(false);
      }
      if (e.key === 'Shift') {
        setShiftHeld(false);
        const tapped = shiftTap.current.onKeyUp(e);
        if (tapped && !composing && layer === 'none' && selectedItem && allTransforms.length > 0) {
          setTransformQuery('');
          setMenuSel(0);
          setTrSubMenuOpen(false);
          openLayer('transforms');
        }
      }
    };

    const onBlur = () => {
      setCtrlHeld(false);
      setShiftHeld(false);
      shiftTap.current.reset();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    visible,
    composing,
    layer,
    groups,
    alwaysCatIds,
    editorSelId,
    menuSel,
    actionEntries,
    contextEntries,
    pinOptions,
    filteredTransforms,
    trSubMenuOpen,
    trSubMenuSel,
    trSubMenuQuery,
    transformQuery,
    selectedKind,
    currentDefaultTrId,
    activeCol,
    selectedItem,
    allTransforms.length,
    spacePreview,
    query,
    t,
    toggleCategoryColumn,
    openCategoryEditor,
    setCategoryAlways,
    createNewCategory,
    togglePinOption,
    runTransform,
    pasteRow,
    confirmRow,
    copySelected,
    deleteSelected,
    moveRow,
    moveColumn,
    moveStackItem,
    openLayer,
    closeLayer,
    hide,
  ]);

  // 鼠标真实移动才解锁 HoverGate（键盘滚过静止鼠标时不抢选中）
  const onPointerMove = useCallback((e: React.PointerEvent) => {
    const prev = lastPointerRef.current;
    if (!prev || Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 2) {
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      hoverLockedRef.current = false;
    }
  }, []);

  const acceptsHover = useCallback(() => !hoverLockedRef.current, []);

  const openContextMenu = useCallback(
    (e: React.MouseEvent, colIdx: number, colId: string, flatIdx: number) => {
      e.preventDefault();
      e.stopPropagation();
      window.clearTimeout(hoverTimerRef.current);
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverPreviewOpenRef.current = false;
      setSpacePreview(false);
      setStackDrag(null);
      stackDidDragRef.current = false;
      void clipboard.peekHide().catch(() => undefined);
      setFocusedCol(colIdx);
      setColSelections((p) => ({ ...p, [colId]: flatIdx }));
      const sr = sheetRef.current?.getBoundingClientRect();
      const x = sr ? e.clientX - sr.left : e.clientX;
      const y = sr ? e.clientY - sr.top : e.clientY;
      setCtxPos({ x, y });
      setMenuSel(0);
      openLayer('contextMenu');
    },
    [openLayer],
  );

  // 搜索结果总数（聚焦列）
  const resultCount = query.trim() && activeCol ? activeCol.rows.length : null;
  const openCatDots = openCatIds
    .map((gid) => {
      const idx = groups.findIndex((g) => g.id === gid);
      return idx >= 0 ? yabCategoryDotColor(groups[idx]!.color, idx, dark) : null;
    })
    .filter((c): c is string => !!c);

  // 底栏当前层（1:1 复刻 ActionBarView.swift）
  const footerLayer: 'actions' | 'shift' | 'ctrl' =
    ctrlHeld && layer !== 'transforms' ? 'ctrl' : shiftHeld && layer === 'none' && shiftReturnTarget ? 'shift' : 'actions';

  // 计算每列滑动选中条的精确 Y 坐标
  const pillTopFor = (col: YabColumn): number | null => {
    if (!col.rows.length) return null;
    const selIdx = selectedIndexOf(col);
    const row = col.rows[selIdx];
    if (!row) return null;
    const dom = rowDomRefs.current.get(row.key);
    if (dom) return dom.offsetTop;
    // 首次未测量时的精确理论值：paddingTop 2 + 之前各分节标题(首节 21px，后续 29px) + 行(40px)
    let y = 2;
    let seen = 0;
    for (let sIdx = 0; sIdx < col.sections.length; sIdx++) {
      const sec = col.sections[sIdx]!;
      if (sec.title) y += sIdx === 0 ? 21 : 29;
      if (selIdx < seen + sec.rows.length) {
        return y + (selIdx - seen) * 40;
      }
      y += sec.rows.length * 40;
      seen += sec.rows.length;
    }
    return 2;
  };

  // 列展示列表（含收窄期退场列）
  const displayedColumns = leavingCols.length ? [...columns, ...leavingCols] : columns;
  const enteringColSet = new Set(enteringColIds);
  const leavingColSet = new Set(leavingCols.map((c) => c.id));
  const sheetClientW = sheetRef.current?.clientWidth ?? visibleCols * COL_W;
  const sheetClientH = sheetRef.current?.clientHeight ?? showMeta.panelHeight;
  const visFocusedCol = Math.max(0, safeFocusedCol - firstVisibleCol);
  const focusedColBounds = { left: visFocusedCol * COL_W, right: (visFocusedCol + 1) * COL_W };

  const sheetStyle = {
    ...(sheetWidth !== null ? { width: sheetWidth } : {}),
    '--yab-sheet-dx': `${sheetOffsetX}px`,
    '--yab-morph-dur': `${sheetMorphDur}ms`,
  } as React.CSSProperties;

  return (
    <div
      className={clsx(
        'yab-root',
        blur && 'yab-root--blur',
        still && 'yab-root--still',
        showMeta.opensAbove && 'yab-root--above',
      )}
      style={{ '--yab-pad': `${showMeta.pad}px` } as React.CSSProperties}
      data-visible={visible}
      onPointerMove={onPointerMove}
      onPointerEnter={() => {
        window.clearTimeout(hoverLeaveTimerRef.current);
        if (!panelFocusedRef.current) {
          void system.takeFocus('clipboard-panel').catch(() => undefined);
          searchRef.current?.focus();
        }
      }}
      onContextMenu={(e) => e.preventDefault()}
      onMouseLeave={() => {
        pointerOnRowRef.current = false;
        window.clearTimeout(hoverTimerRef.current);
        if (hoverPreviewOpenRef.current && !spacePreview) {
          // 留出 220ms 缓冲让鼠标平滑跨过 12px 缝隙进入 400px 侧边预览窗滚动与划词复制
          window.clearTimeout(hoverLeaveTimerRef.current);
          hoverLeaveTimerRef.current = window.setTimeout(() => {
            if (pointerInPreviewRef.current || pointerOnRowRef.current) return;
            hoverPreviewOpenRef.current = false;
            void clipboard.peekHide().catch(() => undefined);
          }, 220);
        }
      }}
    >
      <div
        ref={sheetRef}
        className={clsx(
          'yab-sheet',
          sheetMorph === 'open' && 'yab-sheet--morph-open',
          sheetMorph === 'close' && 'yab-sheet--morph-close',
        )}
        style={sheetStyle}
      >
        {/* ── 56px 搜索行 ── */}
        <header className="yab-search">
          <input
            ref={searchRef}
            className="yab-search__input"
            value={query}
            placeholder={t('yab.searchPlaceholder')}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setQuery(e.target.value);
              setColSelections({});
              if (layer !== 'none') closeLayer(false);
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
          />
          {resultCount !== null && (
            <span className="yab-search__count">{t('yab.resultCount', { count: resultCount })}</span>
          )}
          <button
            type="button"
            className={clsx('yab-cat-btn', layer === 'categoryMenu' && 'yab-cat-btn--open')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setMenuSel(0);
              if (layer === 'categoryMenu') closeLayer(true);
              else openLayer('categoryMenu');
            }}
          >
            {openCatDots.length > 0 && (
              <span className="yab-cat-btn__dots">
                {openCatDots.slice(0, 4).map((c, i) => (
                  <span key={`${c}-${i}`} className="yab-cat-btn__dot" style={{ background: c }} />
                ))}
              </span>
            )}
            <span>{t('yab.categoriesBtn')}</span>
            <ChevronDown size={11} strokeWidth={2.2} className="yab-cat-btn__chev" />
          </button>
        </header>

        {/* ── 多列条带 ── */}
        <div className="yab-strip-wrap">
          <div
            className={clsx(
              'yab-strip',
              nudge === 'left' && 'yab-strip--nudge-left',
              nudge === 'right' && 'yab-strip--nudge-right',
            )}
            style={{ transform: `translateX(${-firstVisibleCol * COL_W}px)` }}
          >
            {displayedColumns.map((col, colIdx) => {
              const isLeaving = leavingColSet.has(col.id);
              const isEntering = !isLeaving && enteringColSet.has(col.id);
              const isFocused = !isLeaving && colIdx === safeFocusedCol;
              const selIdx = selectedIndexOf(col);
              const pillY = pillTopFor(col);
              let rowCounter = 0;

              return (
                <section
                  key={col.id}
                  className={clsx(
                    'yab-col',
                    isFocused && 'yab-col--focused',
                    isEntering && 'yab-col--entering',
                    isLeaving && 'yab-col--leaving',
                  )}
                >
                  <div className={clsx('yab-col__header', col.kind === 'history' && 'yab-col__header--history')}>
                    {col.kind === 'history' ? (
                      <HistoryTypeHeader
                        title={col.title}
                        allLabel={t('yab.typeAll')}
                        open={typeBarOpen}
                        still={still}
                        activeKind={activeTypeKind}
                        kinds={availableTypeKinds}
                        kindLabel={(k) => t(`yab.kind.${k}`)}
                        onOpen={() => setTypeBarOpen(true)}
                        onSelectAll={resetTypeFilter}
                        onSelectKind={selectTypeKind}
                      />
                    ) : (
                      <>
                        {col.dotColor && (
                          <span
                            key={col.kind === 'type' ? `dot-${col.typeKind}` : 'dot'}
                            className="yab-col__dot"
                            style={{ background: col.dotColor }}
                          />
                        )}
                        <span
                          key={col.kind === 'type' ? `title-${col.typeKind}` : 'title'}
                          className={clsx('yab-col__title', col.kind === 'type' && 'yab-col__title--swap')}
                        >
                          {col.title}
                        </span>
                        {col.kind === 'stack' && (
                          <>
                            <span className="yab-col__count">{stackIds.length}</span>
                            <span className="yab-col__spacer" />
                            <button
                              type="button"
                              className="yab-col__clear"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => setStackIds([])}
                            >
                              {t('yab.stackClear')}
                            </button>
                          </>
                        )}
                        {col.kind === 'type' && (
                          <>
                            <span className="yab-col__count">{col.rows.length}</span>
                            <span className="yab-col__spacer" />
                            <button
                              type="button"
                              className="yab-col__close"
                              title={t('yab.typeAll')}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={resetTypeFilter}
                            >
                              <X size={12} strokeWidth={2} />
                            </button>
                          </>
                        )}
                      </>
                    )}
                  </div>
                  <div className="yab-col__list">
                    <div
                      key={col.kind === 'type' ? `rows-${col.typeKind}` : 'rows'}
                      className={clsx('yab-col__rows', col.kind === 'type' && 'yab-col__rows--swap')}
                    >
                      {pillY !== null && !(col.kind === 'stack' && stackDrag !== null) && (
                        <FluidSelectionPill y={pillY} still={still} />
                      )}
                      {col.sections.map((sec, secIdx) => (
                        <div key={sec.id}>
                          {sec.title && (
                            <div className={clsx('yab-section-title', secIdx === 0 && 'yab-section-title--first')}>
                              {sec.title}
                            </div>
                          )}
                          {sec.rows.map((row) => {
                            const flatIdx = rowCounter++;
                            const showIdxKey = isFocused && ctrlHeld && layer !== 'transforms' && flatIdx < 9;
                            const isSelected = flatIdx === selIdx;

                            if (row.command) {
                              const cmd = row.command;
                              return (
                                <div
                                  key={row.key}
                                  ref={(el) => {
                                    if (el) rowDomRefs.current.set(row.key, el);
                                    else rowDomRefs.current.delete(row.key);
                                  }}
                                  className="yab-row"
                                  aria-selected={isSelected}
                                  onMouseEnter={() => {
                                    pointerOnRowRef.current = true;
                                    window.clearTimeout(hoverLeaveTimerRef.current);
                                    if (!acceptsHover()) return;
                                    setFocusedCol(colIdx);
                                    setColSelections((p) => ({ ...p, [col.id]: flatIdx }));
                                    window.clearTimeout(hoverTimerRef.current);
                                    if (layer === 'none' && !spacePreview) {
                                      const delay = hoverPreviewOpenRef.current ? 24 : 300;
                                      hoverTimerRef.current = window.setTimeout(() => {
                                        hoverPreviewOpenRef.current = true;
                                        showSidePreview(row, colIdx, false);
                                      }, delay);
                                    }
                                  }}
                                  onMouseLeave={() => {
                                    pointerOnRowRef.current = false;
                                    window.clearTimeout(hoverTimerRef.current);
                                    if (hoverPreviewOpenRef.current && !spacePreview && layer === 'none') {
                                      window.clearTimeout(hoverLeaveTimerRef.current);
                                      hoverLeaveTimerRef.current = window.setTimeout(() => {
                                        if (pointerInPreviewRef.current || pointerOnRowRef.current) return;
                                        hoverPreviewOpenRef.current = false;
                                        void clipboard.peekHide().catch(() => undefined);
                                      }, 180);
                                    }
                                  }}
                                  onClick={(e) => {
                                    setFocusedCol(colIdx);
                                    setColSelections((p) => ({ ...p, [col.id]: flatIdx }));
                                    pasteRow(row, e.shiftKey);
                                  }}
                                  onContextMenu={(e) => openContextMenu(e, colIdx, col.id, flatIdx)}
                                >
                                  <span className="yab-row__slot">
                                    <span className={clsx('yab-row__icon-wrap', showIdxKey && 'yab-row__icon-wrap--hidden')}>
                                      <CommandRowIcon icon={cmd.icon} />
                                    </span>
                                    <span className={clsx('yab-row__idx-wrap', showIdxKey && 'yab-row__idx-wrap--show')}>
                                      <Keycap label={String(flatIdx + 1)} />
                                    </span>
                                  </span>
                                  <span className="yab-cmd-body">
                                    <span className="yab-cmd-title">{cmd.title}</span>
                                    {cmd.hint && (
                                      <span
                                        className={clsx(
                                          'yab-cmd-inline-hint',
                                          cmd.hintIsMono && 'yab-cmd-inline-hint--mono',
                                        )}
                                      >
                                        {cmd.hint}
                                      </span>
                                    )}
                                  </span>
                                  <span className="yab-tag-chip">{cmd.extensionName}</span>
                                </div>
                              );
                            }

                            const it = row.item!;
                            const cachedMeta = itemMetaById.get(it.id);
                            const kind = cachedMeta ? cachedMeta.kind : classifyItem(it);
                            const tags = cachedMeta ? cachedMeta.tags : detectTags(it);
                            const rawTitle =
                              kind === 'otp' && otpMask
                                ? '••••••'
                                : kind === 'image'
                                  ? it.width && it.height
                                    ? `${t('yab.kind.image')} ${it.width}×${it.height}`
                                    : t('yab.kind.image')
                                  : kind === 'files'
                                    ? (it.files[0]?.split(/[\\/]/).pop() ?? t('yab.kind.files')) +
                                      (it.files.length > 1 ? ` +${it.files.length - 1}` : '')
                                    : (it.preview ?? '').replace(/\s+/g, ' ').trim() || t(`yab.kind.${kind}`);
                            const parts = highlightMatches(rawTitle.slice(0, 160), query);
                            const isStackRow = row.stackNum !== undefined;
                            const stackIdx = isStackRow ? row.stackNum! - 1 : -1;
                            const isDraggingThis = isStackRow && stackDrag !== null && stackDrag.index === stackIdx;
                            let stackRowStyle: React.CSSProperties | undefined;
                            if (isStackRow && stackDrag !== null) {
                              if (isDraggingThis) {
                                stackRowStyle = {
                                  transform: `translateY(${stackDrag.offsetY}px) scale(1.015)`,
                                  zIndex: 10,
                                };
                              } else {
                                const targetIdx = Math.max(
                                  0,
                                  Math.min(
                                    stackIds.length - 1,
                                    stackDrag.index + Math.round(stackDrag.offsetY / 40),
                                  ),
                                );
                                let shiftY = 0;
                                if (stackDrag.index < targetIdx && stackIdx > stackDrag.index && stackIdx <= targetIdx) {
                                  shiftY = -40;
                                } else if (
                                  stackDrag.index > targetIdx &&
                                  stackIdx >= targetIdx &&
                                  stackIdx < stackDrag.index
                                ) {
                                  shiftY = 40;
                                }
                                stackRowStyle = { transform: `translateY(${shiftY}px)` };
                              }
                            }

                            return (
                              <div
                                key={row.key}
                                ref={(el) => {
                                  if (el) rowDomRefs.current.set(row.key, el);
                                  else rowDomRefs.current.delete(row.key);
                                }}
                                className={clsx(
                                  'yab-row',
                                  isStackRow && 'yab-row--stack',
                                  isDraggingThis && 'yab-row--stack-drag',
                                  isStackRow && stackDrag !== null && !isDraggingThis && 'yab-row--stack-sibling',
                                )}
                                style={stackRowStyle}
                                aria-selected={isSelected}
                                onPointerDown={isStackRow ? (e) => startStackDrag(e, stackIdx) : undefined}
                                onMouseEnter={() => {
                                  pointerOnRowRef.current = true;
                                  window.clearTimeout(hoverLeaveTimerRef.current);
                                  if (stackDrag !== null || !acceptsHover()) return;
                                  setFocusedCol(colIdx);
                                  setColSelections((p) => ({ ...p, [col.id]: flatIdx }));
                                  window.clearTimeout(hoverTimerRef.current);
                                  if (layer === 'none' && !spacePreview) {
                                    const delay = hoverPreviewOpenRef.current ? 24 : 300;
                                    hoverTimerRef.current = window.setTimeout(() => {
                                      hoverPreviewOpenRef.current = true;
                                      showSidePreview(row, colIdx, false);
                                    }, delay);
                                  }
                                }}
                                onMouseLeave={() => {
                                  pointerOnRowRef.current = false;
                                  window.clearTimeout(hoverTimerRef.current);
                                  if (hoverPreviewOpenRef.current && !spacePreview && layer === 'none') {
                                    window.clearTimeout(hoverLeaveTimerRef.current);
                                    hoverLeaveTimerRef.current = window.setTimeout(() => {
                                      if (pointerInPreviewRef.current || pointerOnRowRef.current) return;
                                      hoverPreviewOpenRef.current = false;
                                      void clipboard.peekHide().catch(() => undefined);
                                    }, 180);
                                  }
                                }}
                                onClick={(e) => {
                                  if (isStackRow && stackDidDragRef.current) {
                                    stackDidDragRef.current = false;
                                    return;
                                  }
                                  setFocusedCol(colIdx);
                                  setColSelections((p) => ({ ...p, [col.id]: flatIdx }));
                                  pasteRow(row, e.shiftKey);
                                }}
                                onContextMenu={(e) => openContextMenu(e, colIdx, col.id, flatIdx)}
                              >
                                <span className="yab-row__slot">
                                  <span className={clsx('yab-row__icon-wrap', showIdxKey && 'yab-row__icon-wrap--hidden')}>
                                    {isStackRow ? (
                                      <span className={clsx('yab-stack-num', row.stackNum === 1 && 'yab-stack-num--next')}>
                                        {row.stackNum}
                                      </span>
                                    ) : (
                                      <RowIcon item={it} />
                                    )}
                                  </span>
                                  <span className={clsx('yab-row__idx-wrap', showIdxKey && 'yab-row__idx-wrap--show')}>
                                    <Keycap label={String(flatIdx + 1)} />
                                  </span>
                                </span>
                                <span className={clsx('yab-row__title', kind === 'code' && 'yab-row__title--mono')}>
                                  {parts.map((pt, i) =>
                                    pt.hit ? (
                                      <mark key={i} className="yab-mark">
                                        {pt.text}
                                      </mark>
                                    ) : (
                                      <span key={i}>{pt.text}</span>
                                    ),
                                  )}
                                </span>
                                {isStackRow ? (
                                  <span className="yab-row__meta yab-stack-meta">
                                    <span className="yab-stack-time">
                                      {tags.map((tag) => (
                                        <span key={tag} className="yab-tag-chip">
                                          {tag}
                                        </span>
                                      ))}
                                      <span>{shortRelativeTime(it.lastUsedAt, nowMs, isZh)}</span>
                                    </span>
                                    {stackDrag === null && (
                                      <span className="yab-stack-actions">
                                        {stackIdx > 0 && (
                                          <button
                                            type="button"
                                            className="yab-stack-icon-btn"
                                            title={t('yab.stackToTop')}
                                            onPointerDown={(e) => e.stopPropagation()}
                                            onMouseDown={(e) => e.preventDefault()}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              moveStackItemToTop(stackIdx);
                                            }}
                                          >
                                            <ArrowUpToLine size={12} strokeWidth={2} />
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          className="yab-stack-icon-btn yab-stack-icon-btn--danger"
                                          title={t('yab.stackRemove')}
                                          onPointerDown={(e) => e.stopPropagation()}
                                          onMouseDown={(e) => e.preventDefault()}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            removeStackItem(stackIdx);
                                          }}
                                        >
                                          <X size={12} strokeWidth={2} />
                                        </button>
                                      </span>
                                    )}
                                  </span>
                                ) : (
                                  <span className="yab-row__meta">
                                    {tags.map((tag) => (
                                      <span key={tag} className="yab-tag-chip">
                                        {tag}
                                      </span>
                                    ))}
                                    {it.remote && <Smartphone size={11} strokeWidth={1.8} />}
                                    <span>{shortRelativeTime(it.lastUsedAt, nowMs, isZh)}</span>
                                  </span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ))}
                      {col.emptyMessage && <div className="yab-col__empty">{col.emptyMessage}</div>}
                    </div>
                  </div>
                </section>
              );
            })}
          </div>
        </div>

        {/* ── 42px 三态交叉淡入淡出底栏（1:1 复刻 ActionBarView.swift） ── */}
        <footer className="yab-footer">
          {/* Layer 1: 默认操作按钮 */}
          <div
            className={clsx(
              'yab-footer__layer yab-footer__layer--default',
              footerLayer === 'actions' && 'yab-footer__layer--active',
            )}
          >
            <button
              type="button"
              className="yab-bar-btn yab-bar-btn--primary"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => confirmRow(false)}
            >
              <span>{t('yab.paste')}</span>
              <Keycap label="↵" />
            </button>
            {selectedItem && allTransforms.length > 0 && (
              <>
                <span className="yab-bar-div" />
                <button
                  type="button"
                  className={clsx('yab-bar-btn', layer === 'transforms' && 'yab-bar-btn--highlighted')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setTransformQuery('');
                    setMenuSel(0);
                    setTrSubMenuOpen(false);
                    if (layer === 'transforms') closeLayer(true);
                    else openLayer('transforms');
                  }}
                >
                  <span>{t('yab.transform')}</span>
                  <Keycaps keys={composing ? [MOD_KEY, 'T'] : ['⇧']} />
                </button>
              </>
            )}
            <span className="yab-bar-div" />
            <button
              type="button"
              className={clsx('yab-bar-btn', layer === 'actions' && 'yab-bar-btn--highlighted')}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setActionQuery('');
                setMenuSel(0);
                if (layer === 'actions') closeLayer(true);
                else openLayer('actions');
              }}
            >
              <span>{t('yab.actions')}</span>
              <Keycaps keys={[MOD_KEY, 'K']} />
            </button>
          </div>

          {/* Layer 2: 按住 Shift 显示 ⇧↵ 第二动作 */}
          <div className={clsx('yab-footer__layer', footerLayer === 'shift' && 'yab-footer__layer--active')}>
            <button
              type="button"
              className="yab-bar-btn yab-bar-btn--primary"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => confirmRow(true)}
            >
              <span>{shiftReturnTarget?.label ?? t('yab.pastePlain')}</span>
              <Keycaps keys={['⇧', '↵']} />
            </button>
          </div>

          {/* Layer 3: 按住 Ctrl 显示快捷键提示 */}
          <div className={clsx('yab-footer__layer', footerLayer === 'ctrl' && 'yab-footer__layer--active')}>
            <div className="yab-cmd-hints">
              <span className="yab-hint-item">
                <Keycaps keys={[MOD_KEY, '1–9']} />
                <span>{t('yab.paste')}</span>
              </span>
              <span className="yab-hint-item">
                <Keycaps keys={[MOD_KEY, 'P']} />
                <span>{t('yab.footerAddCat')}</span>
              </span>
              <span className="yab-hint-item">
                <Keycaps keys={[MOD_KEY, 'K']} />
                <span>{t('yab.actions')}</span>
              </span>
            </div>
          </div>
        </footer>

        {/* ── 内部浮层（点击空白处关闭，带平滑退场动画） ── */}
        {layer !== 'none' && (
          <div
            className="yab-backdrop-scrim"
            onMouseDown={(e) => {
              if (e.button === 2) {
                e.preventDefault();
                closeLayer(true);
              }
            }}
            onContextMenu={(e) => e.preventDefault()}
            onClick={() => closeLayer(true)}
          />
        )}

        {ctxPres.mounted && contextEntries.length > 0 && (
          <ContextMenuView
            x={ctxPos.x}
            y={ctxPos.y}
            containerWidth={sheetRef.current?.clientWidth ?? visibleCols * COL_W}
            containerHeight={sheetRef.current?.clientHeight ?? showMeta.panelHeight}
            entries={contextEntries}
            selection={menuSel}
            presence={ctxPres.state}
            acceptsHover={acceptsHover}
            onHighlight={setMenuSel}
            onActivate={(idx) => contextEntries[idx]?.run()}
          />
        )}

        {catMenuPres.mounted && (
          <CategoryMenuView
            groups={groups}
            openCategoryIds={openCatIds}
            alwaysCategoryIds={alwaysCatIds}
            selection={menuSel}
            dark={dark}
            presence={catMenuPres.state}
            acceptsHover={acceptsHover}
            onHighlight={setMenuSel}
            onToggleCategory={toggleCategoryColumn}
            onEditCategories={openCategoryEditor}
          />
        )}

        {catEditorPres.mounted && (
          <CategoryEditorView
            groups={groups}
            alwaysIds={alwaysCatIds}
            selectedId={editorSelId}
            dark={dark}
            presence={catEditorPres.state}
            containerWidth={sheetClientW}
            containerHeight={sheetClientH}
            onSelect={setEditorSelId}
            onRename={renameCategory}
            onSetColor={recolorCategory}
            onToggleAlways={setCategoryAlways}
            onReorder={reorderCategories}
            onDelete={deleteCategory}
            onCreate={createNewCategory}
            onClose={() => closeLayer(true)}
          />
        )}

        {actionsPres.mounted && (
          <ActionMenuView
            entries={actionEntries}
            selection={menuSel}
            query={actionQuery}
            maxHeight={showMeta.panelHeight - 54}
            presence={actionsPres.state}
            acceptsHover={acceptsHover}
            onQueryChange={(v) => {
              setActionQuery(v);
              setMenuSel(0);
            }}
            onHighlight={setMenuSel}
            onActivate={(idx) => actionEntries[idx]?.run()}
            onComposingChange={setComposing}
          />
        )}

        {pinPres.mounted && (
          <PinPopoverView
            options={pinOptions}
            selection={menuSel}
            query={pinQuery}
            dark={dark}
            presence={pinPres.state}
            anchor={overlayAnchor}
            containerWidth={sheetClientW}
            containerHeight={sheetClientH}
            acceptsHover={acceptsHover}
            onQueryChange={(v) => {
              setPinQuery(v);
              setMenuSel(0);
            }}
            onHighlight={setMenuSel}
            onActivate={(idx) => {
              const opt = pinOptions[idx];
              if (opt) void togglePinOption(opt);
            }}
            onComposingChange={setComposing}
          />
        )}

        {transformsPres.mounted && selectedItem && (
          <TransformPanelView
            subject={selectedItem}
            subjectText={selectedFullText}
            transforms={filteredTransforms}
            selection={menuSel}
            query={transformQuery}
            ctrlHeld={ctrlHeld}
            subMenuOpen={trSubMenuOpen}
            subMenuSelection={trSubMenuSel}
            subMenuQuery={trSubMenuQuery}
            defaultId={currentDefaultTrId}
            presence={transformsPres.state}
            anchor={overlayAnchor}
            colBounds={focusedColBounds}
            containerWidth={sheetClientW}
            containerHeight={sheetClientH}
            acceptsHover={acceptsHover}
            onQueryChange={(v) => {
              setTransformQuery(v);
              setMenuSel(0);
            }}
            onHighlight={setMenuSel}
            onRun={(tr) => runTransform(tr, false)}
            onCopy={(tr) => runTransform(tr, true)}
            onToggleDefault={(tr) => {
              if (!selectedKind) return;
              const nextDef = tr.id === currentDefaultTrId ? null : tr.id;
              setShiftDefaults(saveDefaultTransform(selectedKind, nextDef));
              setTrSubMenuOpen(false);
              setTrSubMenuQuery('');
            }}
            onSubMenuHighlight={setTrSubMenuSel}
            onSubMenuQueryChange={(v) => {
              setTrSubMenuQuery(v);
              setTrSubMenuSel(0);
            }}
            onToggleSubMenu={() => {
              setTrSubMenuSel(0);
              setTrSubMenuQuery('');
              setTrSubMenuOpen((o) => !o);
            }}
            onBack={() => closeLayer(true)}
            onComposingChange={setComposing}
          />
        )}
      </div>
    </div>
  );
}
