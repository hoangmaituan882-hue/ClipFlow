// 「屏幕时间 · AI 助手」与「搜画面 / 问记忆」共享纯视图模型（零 DOM 依赖，便于单测）。

import type { SrAiEvidence, SrAiMessage } from '@/lib/types';

export type AssistantThinkingStage = 'retrieving' | 'evidence' | 'reasoning' | 'writing';

/** 将后端 Done 返回的持久化消息原子并入消息缓存，替换末条乐观用户消息的临时负 ID，避免白闪与重复。 */
export function mergeCommittedReply(
  prev: readonly SrAiMessage[],
  doneMsg: SrAiMessage,
  confirmedUserMsgId?: number | null,
): SrAiMessage[] {
  const next = prev.map((m, idx) => {
    if (
      confirmedUserMsgId &&
      confirmedUserMsgId > 0 &&
      idx === prev.length - 1 &&
      m.role === 'user' &&
      m.id < 0
    ) {
      return { ...m, id: confirmedUserMsgId };
    }
    return m;
  });
  const existingIdx = next.findIndex((m) => m.id === doneMsg.id);
  if (existingIdx >= 0) {
    next[existingIdx] = doneMsg;
    return next;
  }
  return [...next, doneMsg];
}

/** 根据当前阶段与实时检索证据生成克制、诚实的思考状态叙事。 */
export function buildThinkingStatusLine(
  stage: AssistantThinkingStage,
  evidence: SrAiEvidence,
  isZh: boolean,
): string | undefined {
  if (stage === 'reasoning' || stage === 'writing') return undefined;
  const frames = evidence.frames.length;
  const segs = evidence.segments.length;
  if (stage === 'evidence' || frames > 0 || segs > 0) {
    if (frames > 0 && segs > 0) {
      return isZh
        ? `已命中 ${frames} 帧画面与 ${segs} 段动态，正在组织回答…`
        : `Found ${frames} frames & ${segs} moments, drafting…`;
    }
    if (frames > 0) {
      return isZh
        ? `已命中 ${frames} 帧相关画面，正在提炼要点…`
        : `Found ${frames} matching frames, synthesizing…`;
    }
    return isZh
      ? `已读取 ${segs} 段活动动态，正在整理回答…`
      : `Read ${segs} activity segments, drafting…`;
  }
  return isZh
    ? '正在检索本机屏幕记忆与活动轨迹…'
    : 'Searching local screen memory and timeline…';
}

export interface FollowUpChip {
  label: string;
  prompt: string;
}

/** 基于末条助手回复的真实上下文生成 2–3 条自然追问建议。 */
export function buildFollowUpSuggestions(
  msg: Pick<SrAiMessage, 'content' | 'evidence'>,
  isZh: boolean,
): FollowUpChip[] {
  const hasFrames = msg.evidence.frames.length > 0;
  const hasSegments = msg.evidence.segments.length > 0;
  const hasCode = msg.content.includes('```');
  const out: FollowUpChip[] = [];

  if (hasFrames) {
    out.push(
      isZh
        ? {
            label: '还原关键时间点',
            prompt: '把刚才提到的关键画面按先后时间顺序列出来，并标明各自做了什么。',
          }
        : {
            label: 'Chronological breakdown',
            prompt: 'List the key moments mentioned above in chronological order with exact timestamps.',
          },
    );
  }
  if (hasCode) {
    out.push(
      isZh
        ? {
            label: '提炼改动要点',
            prompt: '把上面涉及的代码或配置改动总结成 3 条简短要点，方便我写提交说明。',
          }
        : {
            label: 'Summarize changes',
            prompt: 'Condense the code or config changes above into 3 crisp bullet points.',
          },
    );
  } else if (hasSegments) {
    out.push(
      isZh
        ? {
            label: '提炼成待办清单',
            prompt: '把上面还没收尾的事项整理成一份简短的下一步待办清单。',
          }
        : {
            label: 'Turn into next steps',
            prompt: 'Turn the open items above into a short checklist of next steps.',
          },
    );
  }
  out.push(
    isZh
      ? {
          label: '精简成三句话',
          prompt: '把刚才的结论浓缩成 3 句以内，方便直接发给同事或记进日报。',
        }
      : {
          label: 'TL;DR in 3 lines',
          prompt: 'Condense the answer above into at most 3 crisp sentences.',
        },
  );
  return out.slice(0, 3);
}

/** 会话历史栏极简时间标签（刚刚 / HH:mm / 昨天 / MM-DD）。 */
export function formatRelativeConvTime(tsMs: number, nowMs: number, isZh: boolean): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  const diffMs = Math.max(0, nowMs - tsMs);
  if (diffMs < 60_000) return isZh ? '刚刚' : 'Now';
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate()
  ) {
    return isZh ? '昨天' : 'Yest';
  }
  const mon = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${mon}-${day}`;
}

/** 图片搜索卡片左上角跨日时间戳（今天 14:20 / 昨天 20:10 / 12-18 09:40）。 */
export function formatFrameDateStamp(tsMs: number, nowMs: number, isZh: boolean): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return isZh ? `今天 ${hh}:${mm}` : `Today ${hh}:${mm}`;
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate()
  ) {
    return isZh ? `昨天 ${hh}:${mm}` : `Yest ${hh}:${mm}`;
  }
  const mon = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${mon}-${day} ${hh}:${mm}`;
}

/** 提取搜索高亮词：支持中文单字与多词，英文单字母忽略以减少噪点。 */
export function extractHighlightTerms(query: string): string[] {
  const parts = query
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => {
      if (!s) return false;
      if (s.length >= 2) return true;
      // 单字中文或特殊符号（如 #、@）保留高亮
      return /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af#@.]/.test(s);
    });
  return Array.from(new Set(parts)).slice(0, 6);
}

/** 图片搜索网格方向键导航索引计算。 */
export function stepGridSelection(
  current: number,
  key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End',
  total: number,
  columns: number,
): number {
  if (total <= 0) return 0;
  const cols = Math.max(1, columns);
  const safe = Math.max(0, Math.min(total - 1, current));
  switch (key) {
    case 'ArrowLeft':
      return Math.max(0, safe - 1);
    case 'ArrowRight':
      return Math.min(total - 1, safe + 1);
    case 'ArrowUp':
      return Math.max(0, safe - cols);
    case 'ArrowDown':
      return Math.min(total - 1, safe + cols);
    case 'Home':
      return 0;
    case 'End':
      return total - 1;
  }
}
