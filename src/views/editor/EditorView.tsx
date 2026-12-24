// 图片编辑窗口（规格 03 §7）：采用悬浮胶囊式轻量排版（参考 Paco 设计语言），
// 顶部三段式悬浮胶囊 + 选中标注上方深色检查器 + 底部缩放与尺寸胶囊 + 非破坏式裁切。

import '@/views/annotate/annotate.css';
import '@/views/ocr/ocr.css';
import './editor.css';

import { getCurrentWindow } from '@tauri-apps/api/window';
import clsx from 'clsx';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Circle,
  Copy,
  Crop,
  Download,
  Ellipsis,
  Eraser,
  Focus,
  Grid2x2,
  Highlighter,
  Languages,
  Maximize2,
  Minus,
  MousePointer2,
  Pin,
  Plus,
  Redo2,
  RotateCcw,
  Ruler,
  ScanText,
  Shapes,
  Sparkles,
  Square,
  Stamp,
  Type,
  Undo2,
  X,
  ZoomIn,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { editor } from '@/lib/ipc';
import { isReducedMotion, useMotionStore } from '@/lib/motion';
import { shotUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type { EditorAction, EditorDoc } from '@/lib/types';
import { Spinner } from '@/ui/controls/spinner';
import { notify, Tooltip } from '@/ui/host';
import { AnnotationEngine, toolOf, type AnnotationHandle } from '@/views/annotate/engine';
import { BRUSH_RANGE, defaultToolOptions, PEN_RANGE, watermarkOf, type Tool, type ToolOptions } from '@/views/annotate/model';
import { bitmapSource } from '@/views/annotate/pixels';
import { canPick, handleCursor, SelectionOverlay, toolCursor } from '@/views/annotate/SelectionOverlay';
import { saveTemplate } from '@/views/annotate/templates';
import { TextEditor, useEngineVersion } from '@/views/annotate/TextEditor';
import { LoopArrowIcon, SubToolbar, TOOL_KEYS } from '@/views/annotate/Toolbar';
import { HANDLE_CURSORS, HANDLES, resizeByHandle, type Handle, type Rect } from '@/views/capture/geometry';

import { AnnotationInspector } from './AnnotationInspector';

const engine = new AnnotationEngine();
engine.autoSelectOnEnd = true;

const PAD = 48;
const TOO_LONG_TO_PASTE = 8000;
const ZOOM_PRESETS = [0.5, 0.75, 1, 1.5, 2] as const;

type ShapeToolChoice = 'rect' | 'ellipse' | 'highlight-brush' | 'highlight-rect' | 'spotlight' | 'magnifier';
type HeaderMenu = 'shapes' | 'moreTools' | 'export' | 'zoom' | null;

/** 拟物细笔尖图标：笔尖实时反映画笔颜色（参考 Paco 顶部工具胶囊右侧画笔） */
function PencilNibIcon({ color }: { color: string }) {
  return (
    <svg className="ed-nib" width="22" height="28" viewBox="0 0 22 28" fill="none" aria-hidden="true">
      {/* 笔身阴影与圆柱体 */}
      <path d="M4.5 27V14.8L9.1 4.2c.6-1.4 3.2-1.4 3.8 0l4.6 10.6V27H4.5Z" fill="url(#ed-nib-body)" stroke="rgba(0,0,0,0.18)" strokeWidth="0.8" />
      {/* 上色笔尖 */}
      <path d="M8.6 5.4 10.1 2c.4-.9 1.4-.9 1.8 0l1.5 3.4c-1.5.5-3.3.5-4.8 0Z" fill={color} />
      {/* 笔身色环 */}
      <path d="M5.2 15.2c3.5.9 8.1.9 11.6 0v2.1c-3.5.9-8.1.9-11.6 0v-2.1Z" fill={color} opacity="0.9" />
      <defs>
        <linearGradient id="ed-nib-body" x1="4.5" y1="16" x2="17.5" y2="16" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#DFE2E8" />
          <stop offset="0.35" stopColor="#FFFFFF" />
          <stop offset="0.72" stopColor="#F1F3F7" />
          <stop offset="1" stopColor="#CED3DC" />
        </linearGradient>
      </defs>
    </svg>
  );
}

/** 序号圆图标 */
function CounterCircleIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M10.5 9.2 12.6 8v8M10.4 16h4.4" />
    </svg>
  );
}

function clampCropRect(r: Rect, maxW: number, maxH: number): Rect {
  const x = Math.max(0, Math.min(maxW - 16, Math.round(r.x)));
  const y = Math.max(0, Math.min(maxH - 16, Math.round(r.y)));
  const width = Math.max(16, Math.min(maxW - x, Math.round(r.width)));
  const height = Math.max(16, Math.min(maxH - y, Math.round(r.height)));
  return { x, y, width, height };
}

export default function EditorView() {
  const { t } = useTranslation();
  const cfg = useSettings()?.capture;
  useEngineVersion(engine);

  const [doc, setDoc] = useState<EditorDoc | null>(null);
  const [tool, setTool] = useState<Tool | null>(null);
  const [lastShapeChoice, setLastShapeChoice] = useState<ShapeToolChoice>('rect');
  const [openMenu, setOpenMenu] = useState<HeaderMenu>(null);
  const [options, setOptions] = useState<ToolOptions>(() => {
    const base = defaultToolOptions();
    return {
      ...base,
      arrow: { ...base.arrow, color: '#007AFF', style: 'open', lineShape: 'straight', outline: false },
      text: { ...base.text, color: '#007AFF', style: 'outline', outlineColor: 'auto', bold: true },
      pen: { ...base.pen, color: '#007AFF' },
    };
  });

  // 水印跟着选项走，画在标注层上一起导出
  useEffect(() => {
    engine.setWatermark(watermarkOf(options.watermark, engine.scale));
  }, [options.watermark]);

  const [ready, setReady] = useState(false);
  const [shown, setShown] = useState(false);
  const [closing, setClosing] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const activeDocIdRef = useRef<string | null>(null);
  const openGenRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const [hoverCursor, setHoverCursor] = useState('tool');
  const [hoveredHandle, setHoveredHandle] = useState<AnnotationHandle | null>(null);
  const [spacePan, setSpacePan] = useState(false);
  const [panning, setPanning] = useState(false);
  const panRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const [view, setView] = useState({ left: 0, top: 0, width: 0, height: 0 });
  /** 缩放：'fit' 自动适应视口（最大 100% 原比例），或明确缩放倍率（相对物理 1:1） */
  const [zoomMode, setZoomMode] = useState<'fit' | number>('fit');

  // 非破坏式裁切状态（图像物理像素坐标）
  const [cropping, setCropping] = useState(false);
  const [appliedCrop, setAppliedCrop] = useState<Rect | null>(null);
  const [cropDraft, setCropDraft] = useState<Rect | null>(null);
  const cropDragRef = useRef<{ mode: Handle | 'move'; start: { x: number; y: number }; orig: Rect } | null>(null);

  const scroller = useRef<HTMLDivElement>(null);
  const committed = useRef<HTMLCanvasElement>(null);
  const drafting = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const win = getCurrentWindow();
    let alive = true;
    let stop: (() => void) | undefined;
    void win.isMaximized().then((m) => alive && setMaximized(m));
    void win
      .onResized(() => {
        void win.isMaximized().then((m) => alive && setMaximized(m));
      })
      .then((u) => {
        if (alive) stop = u;
        else u();
      });
    return () => {
      alive = false;
      stop?.();
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  // 点击页面别处关闭头部/底部下拉菜单
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: PointerEvent) => {
      if ((e.target as Element | null)?.closest?.('[data-ed-menu]')) return;
      setOpenMenu(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [openMenu]);

  const closeWindow = useCallback(() => {
    if (closeTimerRef.current !== null) return;
    setClosing(true);
    const { config, playbackRate } = useMotionStore.getState();
    const waitMs = isReducedMotion() ? 80 : Math.min(240, Math.max(100, Math.round((130 * config.previewSpeed) / playbackRate)));
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      void getCurrentWindow().close();
    }, waitMs);
  }, []);

  const adopt = useCallback((d: EditorDoc | null) => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (d && activeDocIdRef.current === d.id) {
      setClosing(false);
      return;
    }
    activeDocIdRef.current = d?.id ?? null;
    const gen = ++openGenRef.current;
    engine.reset();
    setDoc(d);
    setReady(false);
    setShown(false);
    setClosing(false);
    setOpenMenu(null);
    setTool(null);
    setZoomMode('fit');
    setCropping(false);
    setAppliedCrop(null);
    setCropDraft(null);
    if (!d) return;
    engine.setClip({ x: 0, y: 0, width: d.width, height: d.height });
    fetch(shotUrl(d.imageId))
      .then((r) => r.blob())
      .then((b) => createImageBitmap(b, { colorSpaceConversion: 'none' }))
      .then((bitmap) => {
        if (openGenRef.current !== gen) {
          bitmap.close();
          return;
        }
        engine.setBackdrop({ pixels: bitmapSource(bitmap), bitmap });
        setReady(true);
      })
      .catch(notify.error);
  }, []);

  useEffect(() => {
    editor.current().then(adopt).catch(notify.error);
  }, [adopt]);
  useEvent('editor-open', adopt);

  // 计算画布缩放：100% 对应物理 1:1（150% 屏上即截图时的真实视觉大小）；fit 模式在不放大前提下自适应视口
  const dpr = window.devicePixelRatio || 1;
  const boxW = box?.width ?? 860;
  const boxH = box?.height ?? 560;
  const availW = Math.max(220, boxW - PAD * 2);
  const availH = Math.max(200, boxH - PAD * 2);
  const fitRatio = doc
    ? Math.min(1, availW / Math.max(1, doc.width / dpr), doc.height / doc.width > 2.2 ? 1 : availH / Math.max(1, doc.height / dpr))
    : 1;
  const effectiveZoom = zoomMode === 'fit' ? fitRatio : zoomMode;
  const ds = dpr / Math.max(0.1, effectiveZoom);
  engine.scale = dpr;
  const stageW = doc ? doc.width / ds : 0;
  const stageH = doc ? doc.height / ds : 0;
  const visible = Boolean(doc && shown && box);
  const zoomPercent = Math.round(effectiveZoom * 100);

  const measureBox = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (w <= 0 || h <= 0) return;
    setBox((prev) => (prev && prev.width === w && prev.height === h ? prev : { width: w, height: h }));
  }, []);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    measureBox();
    const ro = new ResizeObserver(measureBox);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureBox]);

  useLayoutEffect(() => {
    measureBox();
  }, [doc?.id, measureBox]);

  /** 画布只覆盖可见区域：滚动时移动画布并重画（超长图整张建画布太费显存）。 */
  const syncView = useCallback(() => {
    const el = scroller.current;
    if (!el || !doc) return;
    const offsetX = Math.max(PAD, (el.clientWidth - stageW) / 2);
    const offsetY = Math.max(PAD, (el.clientHeight - stageH) / 2);
    const left = Math.max(0, el.scrollLeft - offsetX);
    const top = Math.max(0, el.scrollTop - offsetY);
    const width = Math.max(1, Math.min(stageW - left, el.clientWidth));
    const height = Math.max(1, Math.min(stageH - top, el.clientHeight));
    setView((prev) =>
      prev.left === left && prev.top === top && prev.width === width && prev.height === height
        ? prev
        : { left, top, width, height },
    );
  }, [doc, stageW, stageH]);

  useLayoutEffect(() => syncView(), [syncView, box, effectiveZoom]);

  useLayoutEffect(() => {
    const c1 = committed.current;
    const c2 = drafting.current;
    if (!c1 || !c2) return;
    const pw = Math.ceil(view.width * ds);
    const ph = Math.ceil(view.height * ds);
    for (const c of [c1, c2]) {
      if (c.width !== pw) c.width = pw;
      if (c.height !== ph) c.height = ph;
    }
    engine.attach(c1, c2);
    engine.setOrigin({ x: Math.floor(view.left * ds), y: Math.floor(view.top * ds) });
  }, [view, ds]);

  const picked = engine.selectedAnnotation;
  const pickedTool = picked ? toolOf(picked) : null;
  const inspectorTool: Tool | null = engine.text ? 'text' : pickedTool;
  const inspectorOptions: ToolOptions = engine.text
    ? {
        ...options,
        text: {
          color: engine.text.color,
          fontSize: Math.round((engine.text.fontSize / engine.scale) * 2) / 2,
          bold: engine.text.bold,
          style: engine.text.style ?? 'plain',
          outlineColor: engine.text.outlineColor ?? 'auto',
        },
      }
    : picked && pickedTool
      ? engine.optionsOf(picked, options)
      : options;

  const hasChanges = engine.hasEdits || appliedCrop !== null;
  const showTopSubToolbar = Boolean(tool && !picked && !engine.text && !cropping && !openMenu);

  const toPx = (e: { clientX: number; clientY: number }, stage: HTMLElement) => {
    const r = stage.getBoundingClientRect();
    return { x: Math.round((e.clientX - r.left) * ds), y: Math.round((e.clientY - r.top) * ds) };
  };

  const handleOptionChange = useCallback((next: ToolOptions) => {
    if (engine.text) engine.updateTextStyle(next.text);
    if (engine.selectedAnnotation) engine.applyOptions(next);
    setOptions(next);
  }, []);

  const selectTool = useCallback((next: Tool | null) => {
    if (engine.text) engine.commitText();
    setCropping(false);
    setCropDraft(null);
    setOpenMenu(null);
    if (next === null) {
      setTool(null);
      return;
    }
    engine.select(null);
    setTool((cur) => (cur === next ? null : next));
  }, []);

  const activateShapeChoice = useCallback((choice: ShapeToolChoice) => {
    if (engine.text) engine.commitText();
    setCropping(false);
    setCropDraft(null);
    setOpenMenu(null);
    engine.select(null);
    setLastShapeChoice(choice);
    if (choice === 'rect' || choice === 'ellipse') {
      setTool(choice);
    } else {
      const shape = choice === 'highlight-brush' ? 'brush' : choice === 'highlight-rect' ? 'rect' : choice;
      setOptions((o) => ({ ...o, highlight: { ...o.highlight, shape } }));
      setTool('highlight');
    }
  }, []);

  const enterCrop = useCallback(() => {
    if (!doc) return;
    if (engine.text) engine.commitText();
    engine.select(null);
    setOpenMenu(null);
    if (cropping) {
      setCropping(false);
      setCropDraft(null);
      return;
    }
    setTool(null);
    setCropDraft(appliedCrop ?? { x: 0, y: 0, width: doc.width, height: doc.height });
    setCropping(true);
  }, [doc, cropping, appliedCrop]);

  const applyCrop = useCallback(() => {
    if (!doc || !cropDraft) return;
    const clamped = clampCropRect(cropDraft, doc.width, doc.height);
    const isFull = clamped.x === 0 && clamped.y === 0 && clamped.width === doc.width && clamped.height === doc.height;
    setAppliedCrop(isFull ? null : clamped);
    setCropping(false);
    setCropDraft(null);
  }, [doc, cropDraft]);

  const finish = useCallback(
    async (action: EditorAction) => {
      if (!doc || busy) return false;
      if (engine.text) engine.commitText();
      setBusy(true);
      try {
        const layer = await engine.exportLayer();
        const activeCrop = cropping && cropDraft ? clampCropRect(cropDraft, doc.width, doc.height) : appliedCrop;
        const cropPayload =
          activeCrop && !(activeCrop.x === 0 && activeCrop.y === 0 && activeCrop.width === doc.width && activeCrop.height === doc.height)
            ? {
                x: Math.round(activeCrop.x),
                y: Math.round(activeCrop.y),
                width: Math.round(activeCrop.width),
                height: Math.round(activeCrop.height),
              }
            : null;
        await editor.finish(
          { docId: doc.id, action, annotationAt: layer?.at ?? null, crop: cropPayload },
          layer?.png ?? new Uint8Array(),
        );
        return true;
      } catch (err) {
        notify.error(err);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [doc, busy, cropping, cropDraft, appliedCrop],
  );

  /** 复制并完成（超长图自动改保存） */
  const done = useCallback(async () => {
    const outH = appliedCrop?.height ?? doc?.height ?? 0;
    if (doc && outH > TOO_LONG_TO_PASTE) {
      notify.info(t('editor.tooLongSave'));
      void finish('save');
    } else if (await finish('copy')) {
      closeWindow();
    }
  }, [doc, appliedCrop, finish, closeWindow, t]);

  const stepZoom = useCallback(
    (delta: number) => {
      setZoomMode((cur) => {
        const now = cur === 'fit' ? fitRatio : cur;
        const next = Math.max(0.25, Math.min(3, Math.round((now + delta) * 20) / 20));
        return next;
      });
    },
    [fitRatio],
  );

  // 按住空格键拖拽平移放大后的画布
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || engine.text) return;
      if ((e.target as Element | null)?.closest?.('input, textarea, button')) return;
      e.preventDefault();
      setSpacePan(true);
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      setSpacePan(false);
      setPanning(false);
      panRef.current = null;
    };
    const onBlur = () => {
      setSpacePan(false);
      setPanning(false);
      panRef.current = null;
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (engine.text) return;
      if ((e.target as Element | null)?.closest?.('input, textarea')) return;
      if (cropping) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setCropping(false);
          setCropDraft(null);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          applyCrop();
          return;
        }
      }
      if (e.key === 'Escape' && engine.waitingSecondClick) return void (e.preventDefault(), engine.cancelDraft());
      const ctrl = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      // 方向键微调选中标注位置（按住 Shift 每次移动 10px）
      if (!ctrl && !e.altKey && engine.selected && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        if ((e.target as Element | null)?.closest?.('[role="toolbar"]')) return;
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 1) * engine.scale;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        engine.nudgeSelected(dx, dy);
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && engine.selected) return void (e.preventDefault(), engine.deleteSelected());
      if (e.key === 'Escape' && openMenu) return void (e.preventDefault(), setOpenMenu(null));
      if (e.key === 'Escape' && engine.selected) return void (e.preventDefault(), engine.select(null));
      if (ctrl && k === 'z' && e.shiftKey) return void (e.preventDefault(), engine.redo());
      if (ctrl && k === 'y') return void (e.preventDefault(), engine.redo());
      if (ctrl && k === 'z') return void (e.preventDefault(), engine.undo());
      if (ctrl && k === 'd' && engine.selected) return void (e.preventDefault(), engine.duplicateSelected());
      if (ctrl && engine.selected && (e.code === 'BracketRight' || e.code === 'BracketLeft')) {
        e.preventDefault();
        const up = e.code === 'BracketRight';
        engine.reorderSelected(e.shiftKey ? (up ? 'top' : 'bottom') : up ? 'up' : 'down');
        return;
      }
      if (ctrl && (e.key === '=' || e.key === '+')) return void (e.preventDefault(), stepZoom(0.15));
      if (ctrl && e.key === '-') return void (e.preventDefault(), stepZoom(-0.15));
      if (ctrl && e.key === '0') return void (e.preventDefault(), setZoomMode('fit'));
      if (ctrl && e.key === '1') return void (e.preventDefault(), setZoomMode(1));
      if (e.key === 'Enter') return void (e.preventDefault(), done());
      if (ctrl && k === 'c') return void (e.preventDefault(), finish('copy'));
      if (ctrl && k === 's') return void (e.preventDefault(), finish('save'));
      if (ctrl && k === 'p') return void (e.preventDefault(), finish('pin'));
      if (ctrl && k === 't') return void (e.preventDefault(), finish('translate'));
      if (ctrl && k === 'w') return void (e.preventDefault(), closeWindow());
      if (!ctrl && !e.altKey) {
        if (k === 'v') {
          selectTool(null);
          return;
        }
        if (k === 'c') {
          enterCrop();
          return;
        }
        const next = (Object.keys(TOOL_KEYS) as Tool[]).find((x) => TOOL_KEYS[x] === e.key.toUpperCase());
        if (next) {
          engine.select(null);
          setTool((cur) => (cur === next ? null : next));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cropping, applyCrop, openMenu, stepZoom, finish, done, closeWindow, selectTool, enterCrop]);

  const shapeActive = tool === 'rect' || tool === 'ellipse' || tool === 'highlight';
  const moreToolActive = tool === 'measure' || tool === 'watermark' || tool === 'template' || tool === 'eraser';

  const shapeIcon = (() => {
    if (tool === 'ellipse' || (!shapeActive && lastShapeChoice === 'ellipse')) return <Circle size={17} strokeWidth={1.75} />;
    if (tool === 'highlight') {
      if (options.highlight.shape === 'spotlight') return <Focus size={17} strokeWidth={1.75} />;
      if (options.highlight.shape === 'magnifier') return <ZoomIn size={17} strokeWidth={1.75} />;
      return <Highlighter size={17} strokeWidth={1.75} />;
    }
    return <Square size={17} strokeWidth={1.75} />;
  })();

  const win = getCurrentWindow();
  const displayDim = appliedCrop ?? (doc ? { width: doc.width, height: doc.height } : null);
  const outerPadX = Math.max(PAD, (boxW - stageW) / 2);
  const outerPadY = Math.max(PAD, (boxH - stageH) / 2);
  const stageCursor = spacePan
    ? panning
      ? 'grabbing'
      : 'grab'
    : cropping
      ? 'default'
      : engine.activeHandle === 'mid'
        ? 'grabbing'
        : hoverCursor === 'tool'
          ? toolCursor(tool, options)
          : hoverCursor;

  return (
    <div className={clsx('ed-root', (cfg?.toolbarStyle ?? 'flat') === 'flat' && 'an-flat')} data-closing={closing || undefined}>
      {/* 顶部三段式悬浮胶囊栏（空白处支持拖拽移动窗口、双击最大化） */}
      <header
        className="ed-topbar"
        data-tauri-drag-region
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) void win.toggleMaximize();
        }}
      >
        {/* 左上：完成 / 复制并完成 + 撤销重做 */}
        <div className="ed-topbar__left">
          <button
            type="button"
            className={clsx('ed-pill ed-pill--done', hasChanges && 'ed-pill--done-dirty')}
            disabled={busy || !doc}
            onClick={() => void done()}
            title={`${t('actions.done')} (Enter)`}
          >
            {hasChanges ? t('editor.copyAndDone') : t('editor.doneShort')}
          </button>
          <div className="ed-pill ed-pill--group" role="group" aria-label={t('tools.undo')}>
            <Tooltip content={t('tools.undo')} shortcut="Ctrl+Z" side="bottom">
              <button
                type="button"
                className="ed-icon-btn"
                disabled={!engine.canUndo}
                aria-label={t('tools.undo')}
                onClick={() => engine.undo()}
              >
                <Undo2 size={15} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content={t('editor.redo')} shortcut="Ctrl+Shift+Z" side="bottom">
              <button
                type="button"
                className="ed-icon-btn"
                disabled={!engine.canRedo}
                aria-label={t('editor.redo')}
                onClick={() => engine.redo()}
              >
                <Redo2 size={15} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </div>

        {/* 中央：核心标注工具悬浮胶囊 */}
        <div className="ed-topbar__center" data-ed-menu>
          <div
            className="ed-pill ed-tool-pill"
            role="toolbar"
            aria-label={t('editor.title')}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
              const btns = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
              const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
              if (idx < 0 || btns.length === 0) return;
              e.preventDefault();
              const next =
                e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? btns.length - 1
                    : (idx + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length;
              btns[next]?.focus();
            }}
          >
            <Tooltip content={t('editor.selectTool')} shortcut="V" side="bottom">
              <button
                type="button"
                className={clsx('ed-tool-btn ed-tool-btn--select', tool === null && !cropping && 'ed-tool-btn--select-active')}
                aria-label={t('editor.selectTool')}
                aria-pressed={tool === null && !cropping}
                onClick={() => selectTool(null)}
              >
                <MousePointer2 size={16} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </Tooltip>

            <Tooltip content={t('tools.text')} shortcut="T" side="bottom">
              <button
                type="button"
                className={clsx('ed-tool-btn', tool === 'text' && 'ed-tool-btn--active')}
                aria-label={t('tools.text')}
                aria-pressed={tool === 'text'}
                onClick={() => selectTool('text')}
              >
                <Type size={17} strokeWidth={1.85} aria-hidden="true" />
              </button>
            </Tooltip>

            <Tooltip content={t('tools.arrow')} shortcut="A" side="bottom">
              <button
                type="button"
                className={clsx('ed-tool-btn', tool === 'arrow' && 'ed-tool-btn--active')}
                aria-label={t('tools.arrow')}
                aria-pressed={tool === 'arrow'}
                onClick={() => selectTool('arrow')}
              >
                {options.arrow.lineShape === 'loop' ? (
                  <LoopArrowIcon size={17} />
                ) : (
                  <ArrowUpRight size={18} strokeWidth={1.85} aria-hidden="true" />
                )}
              </button>
            </Tooltip>

            <div className="ed-tool-split">
              <Tooltip content={t('editor.shapes')} shortcut="R / O / H" side="bottom">
                <button
                  type="button"
                  className={clsx('ed-tool-btn', shapeActive && 'ed-tool-btn--active')}
                  aria-label={t('editor.shapes')}
                  aria-pressed={shapeActive}
                  onClick={() => activateShapeChoice(lastShapeChoice)}
                >
                  {shapeIcon}
                </button>
              </Tooltip>
              <button
                type="button"
                className={clsx('ed-tool-chevron', openMenu === 'shapes' && 'ed-tool-chevron--open')}
                aria-label={t('editor.moreShapes')}
                aria-expanded={openMenu === 'shapes'}
                onClick={() => setOpenMenu((m) => (m === 'shapes' ? null : 'shapes'))}
              >
                <ChevronDown size={11} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </div>

            <Tooltip content={t('tools.counter')} shortcut="N" side="bottom">
              <button
                type="button"
                className={clsx('ed-tool-btn', tool === 'counter' && 'ed-tool-btn--active')}
                aria-label={t('tools.counter')}
                aria-pressed={tool === 'counter'}
                onClick={() => selectTool('counter')}
              >
                <CounterCircleIcon />
              </button>
            </Tooltip>

            <Tooltip content={t('tools.mosaic')} shortcut="M" side="bottom">
              <button
                type="button"
                className={clsx('ed-tool-btn', tool === 'mosaic' && 'ed-tool-btn--active')}
                disabled={!ready}
                aria-label={t('tools.mosaic')}
                aria-pressed={tool === 'mosaic'}
                onClick={() => selectTool('mosaic')}
              >
                <Grid2x2 size={17} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </Tooltip>

            <Tooltip content={t('tools.pen')} shortcut="P" side="bottom">
              <button
                type="button"
                className={clsx('ed-tool-btn ed-tool-btn--nib', tool === 'pen' && 'ed-tool-btn--nib-active')}
                aria-label={t('tools.pen')}
                aria-pressed={tool === 'pen'}
                onClick={() => selectTool('pen')}
              >
                <PencilNibIcon color={options.pen.color} />
              </button>
            </Tooltip>

            <span className="ed-pill-sep" role="separator" aria-orientation="vertical" />

            <Tooltip content={t('editor.moreTools')} side="bottom">
              <button
                type="button"
                className={clsx('ed-tool-btn', (moreToolActive || openMenu === 'moreTools') && 'ed-tool-btn--active')}
                aria-label={t('editor.moreTools')}
                aria-expanded={openMenu === 'moreTools'}
                onClick={() => setOpenMenu((m) => (m === 'moreTools' ? null : 'moreTools'))}
              >
                <Plus size={16} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </Tooltip>
          </div>

          {/* 图形 / 高亮下拉菜单 */}
          {openMenu === 'shapes' && (
            <div className="ed-menu ed-menu--shapes">
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'rect' && 'ed-menu__item--active')}
                onClick={() => activateShapeChoice('rect')}
              >
                <Square size={15} />
                <span>{t('tools.rect')}</span>
                <kbd>R</kbd>
              </button>
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'ellipse' && 'ed-menu__item--active')}
                onClick={() => activateShapeChoice('ellipse')}
              >
                <Circle size={15} />
                <span>{t('tools.ellipse')}</span>
                <kbd>O</kbd>
              </button>
              <div className="ed-menu__sep" />
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'highlight' && options.highlight.shape === 'brush' && 'ed-menu__item--active')}
                onClick={() => activateShapeChoice('highlight-brush')}
              >
                <Highlighter size={15} />
                <span>{t('tools.highlight')}</span>
                <kbd>H</kbd>
              </button>
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'highlight' && options.highlight.shape === 'spotlight' && 'ed-menu__item--active')}
                onClick={() => activateShapeChoice('spotlight')}
              >
                <Focus size={15} />
                <span>{t('tools.spotlight')}</span>
              </button>
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'highlight' && options.highlight.shape === 'magnifier' && 'ed-menu__item--active')}
                onClick={() => activateShapeChoice('magnifier')}
              >
                <ZoomIn size={15} />
                <span>{t('tools.magnifier')}</span>
              </button>
            </div>
          )}

          {/* 更多工具下拉菜单（测量 / 水印 / 模板 / 橡皮擦） */}
          {openMenu === 'moreTools' && (
            <div className="ed-menu ed-menu--more-tools">
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'measure' && 'ed-menu__item--active')}
                onClick={() => selectTool('measure')}
              >
                <Ruler size={15} />
                <span>{t('tools.measure')}</span>
                <kbd>D</kbd>
              </button>
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'watermark' && 'ed-menu__item--active')}
                onClick={() => selectTool('watermark')}
              >
                <Stamp size={15} />
                <span>{t('tools.watermark')}</span>
                <kbd>W</kbd>
              </button>
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'template' && 'ed-menu__item--active')}
                onClick={() => selectTool('template')}
              >
                <Shapes size={15} />
                <span>{t('tools.template')}</span>
                <kbd>S</kbd>
              </button>
              <div className="ed-menu__sep" />
              <button
                type="button"
                className={clsx('ed-menu__item', tool === 'eraser' && 'ed-menu__item--active')}
                onClick={() => selectTool('eraser')}
              >
                <Eraser size={15} />
                <span>{t('tools.eraser')}</span>
                <kbd>E</kbd>
              </button>
            </div>
          )}
        </div>

        {/* 右上：裁切 + 保存与更多导出 + 轻量窗口控制 */}
        <div className="ed-topbar__right" data-ed-menu>
          <Tooltip content={t('editor.crop')} shortcut="C" side="bottom">
            <button
              type="button"
              className={clsx('ed-pill ed-pill--round', (cropping || appliedCrop) && 'ed-pill--accent')}
              disabled={!doc}
              aria-label={t('editor.crop')}
              aria-pressed={cropping}
              onClick={enterCrop}
            >
              <Crop size={16} strokeWidth={1.85} aria-hidden="true" />
            </button>
          </Tooltip>

          <div className="ed-pill ed-pill--group">
            <Tooltip content={t('actions.save')} shortcut="Ctrl+S" side="bottom">
              <button
                type="button"
                className="ed-icon-btn"
                disabled={busy || !doc}
                aria-label={t('actions.save')}
                onClick={() => void finish('save')}
              >
                <Download size={16} strokeWidth={1.85} aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content={t('editor.moreActions')} side="bottom">
              <button
                type="button"
                className={clsx('ed-icon-btn', openMenu === 'export' && 'ed-icon-btn--active')}
                aria-label={t('editor.moreActions')}
                aria-expanded={openMenu === 'export'}
                onClick={() => setOpenMenu((m) => (m === 'export' ? null : 'export'))}
              >
                <Ellipsis size={16} strokeWidth={1.85} aria-hidden="true" />
              </button>
            </Tooltip>
          </div>

          {openMenu === 'export' && (
            <div className="ed-menu ed-menu--export">
              <button
                type="button"
                className="ed-menu__item"
                disabled={busy || !doc}
                onClick={() => {
                  setOpenMenu(null);
                  void finish('copy');
                }}
              >
                <Copy size={15} />
                <span>{t('common.copy')}</span>
                <kbd>Ctrl+C</kbd>
              </button>
              <button
                type="button"
                className="ed-menu__item"
                disabled={busy || !doc}
                onClick={() => {
                  setOpenMenu(null);
                  void finish('pin');
                }}
              >
                <Pin size={15} />
                <span>{t('actions.pin')}</span>
                <kbd>Ctrl+P</kbd>
              </button>
              <div className="ed-menu__sep" />
              <button
                type="button"
                className="ed-menu__item"
                disabled={busy || !doc}
                onClick={() => {
                  setOpenMenu(null);
                  void finish('ocr');
                }}
              >
                <ScanText size={15} />
                <span>{t('actions.ocr')}</span>
              </button>
              <button
                type="button"
                className="ed-menu__item"
                disabled={busy || !doc}
                onClick={() => {
                  setOpenMenu(null);
                  void finish('translate');
                }}
              >
                <Languages size={15} />
                <span>{t('actions.translate')}</span>
                <kbd>Ctrl+T</kbd>
              </button>
              <button
                type="button"
                className="ed-menu__item"
                disabled={busy || !doc}
                onClick={() => {
                  setOpenMenu(null);
                  void finish('ai');
                }}
              >
                <Sparkles size={15} />
                <span>{t('actions.ai')}</span>
              </button>
            </div>
          )}

          <div className="ed-win-ctrls">
            <button type="button" className="ed-win-btn" aria-label={t('window.minimize')} onClick={() => void win.minimize()}>
              <Minus size={13} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="ed-win-btn"
              aria-label={maximized ? t('window.restore') : t('window.maximize')}
              onClick={() => void win.toggleMaximize()}
            >
              <Maximize2 size={11.5} strokeWidth={1.8} />
            </button>
            <button type="button" className="ed-win-btn ed-win-btn--close" aria-label={t('window.close')} onClick={closeWindow}>
              <X size={13.5} strokeWidth={1.8} />
            </button>
          </div>
        </div>
      </header>

      {/* 工具预置二级浮条（仅在激活绘制工具且未选中具体标注时浮现在顶部胶囊下方） */}
      {showTopSubToolbar && tool && (
        <div className="ed-sub-float">
          <SubToolbar
            className="ed-sub"
            tool={tool}
            options={options}
            onSaveTemplate={() => {
              const saved = saveTemplate(engine.annotations, engine.scale);
              if (!saved) notify.info(t('tools.templateNothing'));
              else {
                setOptions((o) => ({ ...o, template: { selected: saved.id } }));
                notify.success(t('tools.templateSaved'));
              }
              return !!saved;
            }}
            onChange={handleOptionChange}
          />
        </div>
      )}

      {/* 画布主区域 */}
      <main className="ed-main">
        {doc && (
          <div className="ed-loading" data-hidden={visible || undefined}>
            <Spinner size={20} />
          </div>
        )}
        <div
          ref={scroller}
          className="ed-scroll"
          style={spacePan ? { cursor: panning ? 'grabbing' : 'grab' } : undefined}
          onScroll={syncView}
          onPointerDown={(e) => {
            if (spacePan && e.button === 0 && scroller.current) {
              e.preventDefault();
              scroller.current.setPointerCapture(e.pointerId);
              panRef.current = { x: e.clientX, y: e.clientY, sl: scroller.current.scrollLeft, st: scroller.current.scrollTop };
              setPanning(true);
              return;
            }
            // 点画布外空白处取消选中当前标注或提交文字
            if (e.target === scroller.current || (e.target as HTMLElement).classList.contains('ed-stage-wrap')) {
              if (engine.text) engine.commitText();
              engine.select(null);
            }
          }}
          onPointerMove={(e) => {
            const pan = panRef.current;
            if (!pan || !scroller.current) return;
            scroller.current.scrollLeft = pan.sl - (e.clientX - pan.x);
            scroller.current.scrollTop = pan.st - (e.clientY - pan.y);
          }}
          onPointerUp={() => {
            if (panRef.current) {
              panRef.current = null;
              setPanning(false);
            }
          }}
          onWheel={(e) => {
            if (!e.ctrlKey && !e.metaKey) return;
            e.preventDefault();
            stepZoom(e.deltaY < 0 ? 0.12 : -0.12);
          }}
        >
          {doc && (
            <div
              className="ed-stage-wrap"
              style={{
                minWidth: Math.max(stageW + PAD * 2, boxW),
                minHeight: Math.max(stageH + PAD * 2, boxH),
              }}
            >
              <div
                key={doc.id}
                className="ed-stage"
                data-loading={!visible ? 'true' : undefined}
                data-shown={visible || undefined}
                style={{
                  width: stageW,
                  height: stageH,
                  cursor: stageCursor,
                }}
                onPointerDown={(e) => {
                  if (spacePan || cropping || e.button !== 0) return;
                  if (engine.text) {
                    engine.commitText();
                    return;
                  }
                  (e.target as Element).setPointerCapture(e.pointerId);
                  const p = toPx(e, e.currentTarget);
                  const ah = engine.hitHandle(p, 8 * ds);
                  if (ah) return void engine.beginTransform(p, ah);
                  const hit = canPick(tool, options) ? engine.hit(p, 5 * ds) : null;
                  if (hit) {
                    engine.select(hit.id);
                    engine.beginTransform(p, 'move');
                    return;
                  }
                  engine.select(null);
                  if (!tool) return;
                  if (tool === 'text') engine.startText(p, options);
                  else if (tool !== 'mosaic' || ready) engine.begin(tool, p, options);
                }}
                onPointerMove={(e) => {
                  if (spacePan || cropping) return;
                  const p = toPx(e, e.currentTarget);
                  if (engine.drawing) return engine.update(p, e.shiftKey);
                  if (engine.transforming) return engine.updateTransform(p, e.shiftKey);
                  const ah = engine.hitHandle(p, 8 * ds);
                  if (ah !== hoveredHandle) setHoveredHandle(ah);
                  const next = ah ? handleCursor(ah) : canPick(tool, options) && engine.hit(p, 5 * ds) ? 'move' : 'tool';
                  if (next !== hoverCursor) setHoverCursor(next);
                }}
                onPointerLeave={() => {
                  if (hoveredHandle !== null) setHoveredHandle(null);
                }}
                onPointerUp={() => {
                  if (cropping) return;
                  if (engine.drawing) engine.end();
                  if (engine.transforming) engine.endTransform();
                }}
                onDoubleClick={(e) => {
                  if (cropping) return;
                  const p = toPx(e, e.currentTarget);
                  // 双击箭头弯曲手柄快速重置弯曲
                  const ah = engine.hitHandle(p, 10 * ds);
                  if (ah === 'mid') {
                    engine.resetSelectedArrowCurve();
                    return;
                  }
                  const hit = engine.hit(p, 5 * ds);
                  if (hit?.kind === 'text') engine.editText(hit.id);
                }}
                onWheel={(e) => {
                  if (e.ctrlKey || e.metaKey) return;
                  if (tool !== 'pen' && !(tool === 'mosaic' && options.mosaic.shape === 'brush')) return;
                  const dir = e.deltaY < 0 ? 1 : -1;
                  const clamp = (v: number, [lo, hi]: [number, number]) => Math.max(lo, Math.min(hi, v));
                  setOptions((o) =>
                    tool === 'pen'
                      ? { ...o, pen: { ...o.pen, lineWidth: clamp(o.pen.lineWidth + dir, PEN_RANGE) } }
                      : { ...o, mosaic: { ...o.mosaic, brushSize: clamp(o.mosaic.brushSize + dir * 4, BRUSH_RANGE) } },
                  );
                }}
              >
                <img
                  src={shotUrl(doc.imageId)}
                  alt=""
                  draggable={false}
                  style={{ width: stageW, height: stageH }}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    const gen = openGenRef.current;
                    const reveal = () => {
                      if (openGenRef.current === gen) setShown(true);
                    };
                    if (typeof img.decode === 'function') {
                      void img.decode().then(reveal, reveal);
                    } else {
                      reveal();
                    }
                  }}
                  onError={() => setShown(true)}
                />
                <canvas
                  ref={committed}
                  className="ed-canvas"
                  style={{ left: view.left, top: view.top, width: view.width, height: view.height }}
                />
                <canvas
                  ref={drafting}
                  className="ed-canvas"
                  style={{ left: view.left, top: view.top, width: view.width, height: view.height }}
                />

                {/* 已应用非破坏式裁切的柔和边界提示（严格裁切在图像范围内，不遮暗外部画布） */}
                {appliedCrop && !cropping && (
                  <div className="ed-crop-clip" aria-hidden="true">
                    <div
                      className="ed-crop-preview"
                      style={{
                        left: appliedCrop.x / ds,
                        top: appliedCrop.y / ds,
                        width: appliedCrop.width / ds,
                        height: appliedCrop.height / ds,
                      }}
                    />
                  </div>
                )}

                {/* 交互式裁切浮层 */}
                {cropping && cropDraft && (
                  <div
                    className="ed-crop-layer"
                    onPointerMove={(e) => {
                      const drag = cropDragRef.current;
                      if (!drag || !doc) return;
                      const p = toPx(e, e.currentTarget);
                      if (drag.mode === 'move') {
                        const dx = p.x - drag.start.x;
                        const dy = p.y - drag.start.y;
                        const nx = Math.max(0, Math.min(doc.width - drag.orig.width, drag.orig.x + dx));
                        const ny = Math.max(0, Math.min(doc.height - drag.orig.height, drag.orig.y + dy));
                        setCropDraft({ ...drag.orig, x: Math.round(nx), y: Math.round(ny) });
                      } else {
                        const next = resizeByHandle(drag.orig, drag.mode, p);
                        setCropDraft(clampCropRect(next, doc.width, doc.height));
                      }
                    }}
                    onPointerUp={() => {
                      cropDragRef.current = null;
                    }}
                  >
                    <div
                      className="ed-crop-box"
                      style={{
                        left: cropDraft.x / ds,
                        top: cropDraft.y / ds,
                        width: cropDraft.width / ds,
                        height: cropDraft.height / ds,
                      }}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        e.stopPropagation();
                        (e.currentTarget.parentElement as Element).setPointerCapture(e.pointerId);
                        cropDragRef.current = {
                          mode: 'move',
                          start: toPx(e, e.currentTarget.parentElement as HTMLElement),
                          orig: cropDraft,
                        };
                      }}
                    >
                      <div className="ed-crop-grid" aria-hidden="true" />
                      <div className="ed-crop-size cn-numeric">
                        {Math.round(cropDraft.width)} × {Math.round(cropDraft.height)}
                      </div>
                      {HANDLES.map((h) => (
                        <span
                          key={h}
                          className={clsx('ed-crop-handle', `ed-crop-handle--${h}`)}
                          style={{ cursor: HANDLE_CURSORS[h] }}
                          onPointerDown={(e) => {
                            if (e.button !== 0) return;
                            e.stopPropagation();
                            const layer = e.currentTarget.closest('.ed-crop-layer') as HTMLElement;
                            layer.setPointerCapture(e.pointerId);
                            cropDragRef.current = { mode: h, start: toPx(e, layer), orig: cropDraft };
                          }}
                        />
                      ))}
                    </div>
                  </div>
                )}

                <div className="ed-text-layer">
                  {!cropping && <SelectionOverlay engine={engine} displayScale={ds} hoveredHandle={hoveredHandle} />}
                  {!cropping && <TextEditor engine={engine} displayScale={ds} />}
                  {!cropping && (
                    <AnnotationInspector
                      engine={engine}
                      annotation={picked}
                      tool={inspectorTool}
                      options={inspectorOptions}
                      displayScale={ds}
                      stageWidth={stageW}
                      stageHeight={stageH}
                      outerPadX={outerPadX}
                      outerPadY={outerPadY}
                      scrollView={view}
                      hidden={engine.transforming || engine.drawing}
                      onChange={handleOptionChange}
                    />
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 裁切确认悬浮胶囊 */}
        {cropping && doc && (
          <div className="ed-crop-bar">
            <button
              type="button"
              className="ed-crop-bar__btn"
              onClick={() => setCropDraft({ x: 0, y: 0, width: doc.width, height: doc.height })}
            >
              <RotateCcw size={13} />
              <span>{t('editor.cropReset')}</span>
            </button>
            <button
              type="button"
              className="ed-crop-bar__btn"
              onClick={() => {
                setCropping(false);
                setCropDraft(null);
              }}
            >
              <span>{t('common.cancel')}</span>
            </button>
            <button type="button" className="ed-crop-bar__btn ed-crop-bar__btn--primary" onClick={applyCrop}>
              <Check size={14} />
              <span>{t('editor.cropApply')}</span>
            </button>
          </div>
        )}

        {/* 底部左下：缩放百分比悬浮胶囊（参考 Paco 左下 100% ⌄） */}
        {doc && (
          <div className="ed-corner ed-corner--bl" data-ed-menu>
            <button
              type="button"
              className={clsx('ed-pill ed-zoom-pill', openMenu === 'zoom' && 'ed-pill--open')}
              aria-label={t('editor.zoom')}
              aria-expanded={openMenu === 'zoom'}
              onClick={() => setOpenMenu((m) => (m === 'zoom' ? null : 'zoom'))}
            >
              <span className="cn-numeric">{zoomPercent}%</span>
              <ChevronDown size={12} strokeWidth={2.1} aria-hidden="true" />
            </button>
            {openMenu === 'zoom' && (
              <div className="ed-menu ed-menu--zoom">
                <button
                  type="button"
                  className={clsx('ed-menu__item', zoomMode === 'fit' && 'ed-menu__item--active')}
                  onClick={() => {
                    setZoomMode('fit');
                    setOpenMenu(null);
                  }}
                >
                  <span>{t('editor.zoomFit')}</span>
                  <kbd>Ctrl+0</kbd>
                </button>
                <div className="ed-menu__sep" />
                {ZOOM_PRESETS.map((z) => (
                  <button
                    key={z}
                    type="button"
                    className={clsx('ed-menu__item', zoomMode === z && 'ed-menu__item--active')}
                    onClick={() => {
                      setZoomMode(z);
                      setOpenMenu(null);
                    }}
                  >
                    <span className="cn-numeric">{Math.round(z * 100)}%</span>
                    {z === 1 && <kbd>Ctrl+1</kbd>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 底部右下：尺寸 + 一键贴图悬浮胶囊 */}
        {displayDim && (
          <div className="ed-corner ed-corner--br">
            <div className="ed-pill ed-meta-pill">
              <span className="ed-meta-pill__dim cn-numeric">
                {Math.round(displayDim.width)} × {Math.round(displayDim.height)}
              </span>
              <span className="ed-pill-sep" role="separator" aria-orientation="vertical" />
              <Tooltip content={t('actions.pin')} shortcut="Ctrl+P" side="top">
                <button
                  type="button"
                  className="ed-meta-pill__btn"
                  disabled={busy}
                  onClick={() => void finish('pin')}
                >
                  <Pin size={13} strokeWidth={1.85} aria-hidden="true" />
                  <span>{t('actions.pin')}</span>
                </button>
              </Tooltip>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
