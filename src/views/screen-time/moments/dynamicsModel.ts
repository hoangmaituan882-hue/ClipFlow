// ScreenMemo「动态」视图模型与纯函数辅助层。
// 版权说明：数据结构、状态归类、小时倒序分组、应用占比与 v2 视图模型解析适配自
// ScreenMemoDesktop (AGPL-3.0-only, woijfwefw/ScreenMemoDesktop)。

import type {
  DynamicsBatchStatus,
  DynamicsSegmentRow,
  SegmentAppShare,
  SrFrameItem,
} from '@/lib/types';

export type SegState = 'done' | 'pending' | 'failed' | 'running' | 'merging' | 'queued';

export type StatusFilter = 'all' | 'done' | 'pending' | 'failed';

export interface StepVM {
  startMs: number;
  endMs: number;
  label: string;
  detail: string;
  highlight: boolean;
  frameIds: number[];
}

export interface ChipVM {
  atMs: number;
  label: string;
  stepIndex: number;
}

export interface EntityVM {
  type: string;
  name: string;
  note?: string;
}

export interface FlagVM {
  timeMs: number | null;
  type: string;
  app: string;
  detail: string;
  frameId?: number;
}

export interface OriginalVM {
  id?: number;
  startMs: number;
  endMs: number;
  title: string;
  summary: string;
}

export interface EventVM {
  title: string;
  narrative: string[];
  steps: StepVM[];
  chips: ChipVM[];
  entities: EntityVM[];
  notes: string[];
  flags: FlagVM[];
  categories: string[];
  frames: { frameId: number; note: string }[];
  originals: OriginalVM[];
  idle: boolean;
}

export interface AppSharePct {
  appId: number | null;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  pct: number;
  frames: number;
  durationMs: number;
}

export interface HourGroup {
  hour: number;
  label: string;
  segments: DynamicsSegmentRow[];
  totalFrames: number;
  apps: SegmentAppShare[];
}

const CAT_LABELS_ZH: Record<string, string> = {
  coding: '编程开发',
  writing: '文档写作',
  reading: '阅读学习',
  design: '界面设计',
  meeting: '会议沟通',
  chat: '即时聊天',
  browsing: '网页浏览',
  media: '影音娱乐',
  planning: '计划整理',
  learning: '知识学习',
  system: '系统设置',
  idle: '离开电脑',
};

const CAT_LABELS_EN: Record<string, string> = {
  coding: 'Coding',
  writing: 'Writing',
  reading: 'Reading',
  design: 'Design',
  meeting: 'Meeting',
  chat: 'Chat',
  browsing: 'Browsing',
  media: 'Media',
  planning: 'Planning',
  learning: 'Learning',
  system: 'System',
  idle: 'Idle',
};

const ACTION_LABELS_ZH: Record<string, string> = {
  login: '登录账号',
  payment: '支付交易',
  download: '下载文件',
  delete: '删除数据',
  send: '发送消息',
  permission: '权限授权',
  install: '安装程序',
  other: '敏感操作',
};

const ACTION_LABELS_EN: Record<string, string> = {
  login: 'Login',
  payment: 'Payment',
  download: 'Download',
  delete: 'Delete',
  send: 'Send',
  permission: 'Permission',
  install: 'Install',
  other: 'Action',
};

export function categoryLabel(key: string, isZh: boolean): string {
  const k = key.trim().toLowerCase();
  return (isZh ? CAT_LABELS_ZH[k] : CAT_LABELS_EN[k]) ?? key;
}

export function keyActionLabel(type: string, isZh: boolean): string {
  const k = type.trim().toLowerCase();
  return (isZh ? ACTION_LABELS_ZH[k] : ACTION_LABELS_EN[k]) ?? type;
}

export function isRiskyAction(type: string): boolean {
  const k = type.trim().toLowerCase();
  return k === 'payment' || k === 'delete' || k === 'permission' || k === 'login';
}

export function segStateOf(seg: DynamicsSegmentRow, batch?: DynamicsBatchStatus | null): SegState {
  if (batch?.running && batch.activeSegmentId === seg.id) {
    return batch.stage === 'merging' ? 'merging' : 'running';
  }
  if (seg.status === 'completed' && (seg.structuredJson || seg.outputText)) {
    return 'done';
  }
  if (seg.status === 'failed') {
    return 'failed';
  }
  if (batch?.running && batch.dayKey === seg.dayKey && seg.status !== 'completed' && seg.status !== 'skipped') {
    return 'queued';
  }
  return 'pending';
}

export function fmtHm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function fmtHms(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function durLabel(startMs: number, endMs: number, isZh: boolean): string {
  const mins = Math.max(1, Math.round(Math.max(0, endMs - startMs) / 60_000));
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (isZh) return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return isZh ? `${mins} 分钟` : `${mins} min`;
}

export function framesLabel(count: number, isZh: boolean): string {
  const n = Math.max(0, count);
  return isZh ? `${n.toLocaleString()} 帧` : `${n.toLocaleString()} frames`;
}

export function evenPick<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  if (items.length <= count) return [...items];
  const out: T[] = [];
  const step = (items.length - 1) / Math.max(1, count - 1);
  for (let i = 0; i < count; i += 1) {
    const idx = Math.round(i * step);
    const hit = items[Math.min(items.length - 1, Math.max(0, idx))];
    if (hit !== undefined && !out.includes(hit)) out.push(hit);
  }
  return out;
}

export function splitStreamPreview(text: string | undefined): { title: string; body: string } {
  const s = (text ?? '').replace(/\r\n?/g, '\n').trimStart();
  const idx = s.indexOf('\n');
  if (idx < 0) return { title: s.trim(), body: '' };
  return {
    title: s.slice(0, idx).trim(),
    body: s.slice(idx + 1).replace(/\s+/g, ' ').trim(),
  };
}

export function computeAppShares(seg: DynamicsSegmentRow): AppSharePct[] {
  if (seg.apps.length === 0) return [];
  const totalFrames = seg.apps.reduce((acc, a) => acc + Math.max(0, a.frames), 0);
  const totalDur = seg.apps.reduce((acc, a) => acc + Math.max(0, a.durationMs), 0);
  const useFrames = totalFrames > 0;
  const denom = Math.max(1, useFrames ? totalFrames : totalDur);

  return seg.apps
    .map((a) => {
      const weight = useFrames ? Math.max(0, a.frames) : Math.max(0, a.durationMs);
      return {
        appId: a.appId,
        exeKey: a.exeKey,
        displayName: a.displayName,
        iconRelPath: a.iconRelPath,
        dominantColor: a.dominantColor,
        pct: Math.max(1, Math.round((weight / denom) * 100)),
        frames: a.frames,
        durationMs: a.durationMs,
      };
    })
    .sort((a, b) => b.pct - a.pct || b.frames - a.frames);
}

export function cleanSegmentTitles(seg: DynamicsSegmentRow, max = 3): string[] {
  const appNames = new Set(seg.apps.map((a) => a.displayName.trim().toLowerCase()));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of seg.titles) {
    const raw = t.title.trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    // 跳过仅重复应用名的标题（已有应用占比展示）
    if (appNames.has(key) && seg.titles.length > 1) continue;
    seen.add(key);
    out.push(raw);
    if (out.length >= max) break;
  }
  return out;
}

export function parseEventVM(seg: DynamicsSegmentRow): EventVM | null {
  if (seg.status !== 'completed') return null;
  if (seg.structuredJson) {
    try {
      const raw = JSON.parse(seg.structuredJson) as Record<string, unknown>;
      const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : '';
      const summaryStr =
        typeof raw.overall_summary === 'string' && raw.overall_summary.trim()
          ? raw.overall_summary.trim()
          : '';
      const narrative = summaryStr
        ? summaryStr
            .split(/\n+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const rawSteps = Array.isArray(raw.steps) ? (raw.steps as Record<string, unknown>[]) : [];
      const steps: StepVM[] = rawSteps
        .map((st) => {
          const startMs = typeof st.start_ms === 'number' ? st.start_ms : seg.startMs;
          const endMs = typeof st.end_ms === 'number' ? st.end_ms : startMs;
          const frameIds = [st.from_frame, st.to_frame]
            .map((x) => Number(x))
            .filter((n) => Number.isFinite(n) && n > 0);
          return {
            startMs,
            endMs,
            label: typeof st.label === 'string' ? st.label.trim() : '',
            detail: typeof st.detail === 'string' ? st.detail.trim() : '',
            highlight: Boolean(st.highlight),
            frameIds,
          };
        })
        .filter((s) => s.label || s.detail);

      const chips: ChipVM[] = [];
      steps.forEach((s, idx) => {
        if (s.highlight && s.label) {
          chips.push({ atMs: s.startMs, label: s.label, stepIndex: idx });
        }
      });

      const rawEntities = Array.isArray(raw.entities) ? (raw.entities as Record<string, unknown>[]) : [];
      const entities: EntityVM[] = rawEntities
        .map((e) => ({
          type: typeof e.type === 'string' ? e.type : 'topic',
          name: typeof e.name === 'string' ? e.name.trim() : '',
          note: typeof e.note === 'string' && e.note.trim() ? e.note.trim() : undefined,
        }))
        .filter((e) => e.name.length > 0);

      const notes = Array.isArray(raw.notes)
        ? raw.notes.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim())
        : [];

      const rawActions = Array.isArray(raw.key_actions) ? (raw.key_actions as Record<string, unknown>[]) : [];
      const flags: FlagVM[] = rawActions
        .map((a) => {
          const refId = Number(a.ref_image);
          return {
            timeMs: typeof a.ref_ms === 'number' ? a.ref_ms : null,
            type: typeof a.type === 'string' ? a.type : 'other',
            app: typeof a.app === 'string' ? a.app : '',
            detail: typeof a.detail === 'string' ? a.detail.trim() : '',
            frameId: Number.isFinite(refId) && refId > 0 ? refId : undefined,
          };
        })
        .filter((a) => a.detail.length > 0);

      const categories = Array.isArray(raw.categories)
        ? raw.categories.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        : seg.categories;

      const rawFrames = Array.isArray(raw.frames) ? (raw.frames as Record<string, unknown>[]) : [];
      const frames = rawFrames
        .map((f) => ({
          frameId: Number(f.frame),
          note: typeof f.note === 'string' ? f.note.trim() : '',
        }))
        .filter((f) => Number.isFinite(f.frameId) && f.frameId > 0);

      const rawOrigs = Array.isArray(raw.originals) ? (raw.originals as Record<string, unknown>[]) : [];
      const originals: OriginalVM[] = rawOrigs
        .map((o) => ({
          id: typeof o.id === 'number' ? o.id : undefined,
          startMs: typeof o.start_ms === 'number' ? o.start_ms : seg.startMs,
          endMs: typeof o.end_ms === 'number' ? o.end_ms : seg.endMs,
          title: typeof o.title === 'string' ? o.title.trim() : '',
          summary: typeof o.overall_summary === 'string' ? o.overall_summary.trim() : '',
        }))
        .filter((o) => o.title || o.summary);

      const idle =
        categories.includes('idle') && categories.every((c) => c === 'idle' || c === 'system');

      if (title || narrative.length > 0) {
        return {
          title: title || narrative[0]?.slice(0, 32) || '',
          narrative,
          steps,
          chips,
          entities,
          notes,
          flags,
          categories,
          frames,
          originals,
          idle,
        };
      }
    } catch {
      // fall back to outputText
    }
  }

  if (seg.outputText?.trim()) {
    const lines = seg.outputText
      .trim()
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean);
    const title = lines[0] ?? '';
    return {
      title,
      narrative: lines.slice(1),
      steps: [],
      chips: [],
      entities: [],
      notes: [],
      flags: [],
      categories: seg.categories,
      frames: [],
      originals: [],
      idle: false,
    };
  }

  return null;
}

export function coverFramesFor(vm: EventVM | null, samples: readonly SrFrameItem[], n = 3): SrFrameItem[] {
  const out: SrFrameItem[] = [];
  if (vm?.frames.length) {
    for (const ref of vm.frames) {
      const hit = samples.find((s) => s.id === ref.frameId);
      if (hit && !out.includes(hit)) out.push(hit);
      if (out.length >= n) return out;
    }
  }
  for (const s of evenPick(samples, n + out.length)) {
    if (out.length >= n) break;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function groupSegmentsByHourDesc(segments: readonly DynamicsSegmentRow[]): HourGroup[] {
  const map = new Map<number, DynamicsSegmentRow[]>();
  for (const seg of segments) {
    const h = new Date(seg.startMs).getHours();
    const list = map.get(h);
    if (list) list.push(seg);
    else map.set(h, [seg]);
  }
  return Array.from(map.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([hour, list]) => {
      const sorted = [...list].sort((a, b) => b.startMs - a.startMs);
      const totalFrames = sorted.reduce((acc, s) => acc + Math.max(0, s.frameCount), 0);
      const appByKey = new Map<string, SegmentAppShare>();
      for (const s of sorted) {
        for (const a of s.apps) {
          const prev = appByKey.get(a.exeKey);
          if (prev) {
            prev.frames += a.frames;
            prev.durationMs += a.durationMs;
          } else {
            appByKey.set(a.exeKey, { ...a });
          }
        }
      }
      const apps = Array.from(appByKey.values())
        .sort((a, b) => b.frames - a.frames || b.durationMs - a.durationMs)
        .slice(0, 5);
      const h0 = String(hour).padStart(2, '0');
      const h1 = String((hour + 1) % 24).padStart(2, '0');
      return {
        hour,
        label: `${h0}:00 – ${h1}:00`,
        segments: sorted,
        totalFrames,
        apps,
      };
    });
}
