import { describe, expect, it } from 'vitest';

import type { SrAiEvidence, SrAiMessage } from '@/lib/types';

import {
  buildFollowUpSuggestions,
  buildThinkingStatusLine,
  extractHighlightTerms,
  formatFrameDateStamp,
  formatRelativeConvTime,
  mergeCommittedReply,
  stepGridSelection,
} from './assistantViewModel';
import { createAssistantSendCoordinator } from './AiAssistantWorkspace';

const emptyEvidence: SrAiEvidence = { frames: [], segments: [] };

function mkMsg(id: number, role: 'user' | 'assistant', content: string): SrAiMessage {
  return {
    id,
    convId: 'c1',
    role,
    content,
    reasoning: null,
    evidence: emptyEvidence,
    attachedSegment: null,
    modelLabel: role === 'assistant' ? 'DeepSeek · deepseek-chat' : null,
    createdAt: 1_700_000_000_000,
  };
}

describe('assistantViewModel', () => {
  it('merges committed assistant reply without duplicating or losing optimistic user turn', () => {
    const prev = [mkMsg(-100, 'user', '今天做了什么？')];
    const done = mkMsg(42, 'assistant', '今天主要优化了屏幕时间。');

    const merged = mergeCommittedReply(prev, done, 41);
    expect(merged.map((m) => [m.id, m.role])).toEqual([
      [41, 'user'],
      [42, 'assistant'],
    ]);

    // 幂等合并：重复到达不追加重复项
    const mergedAgain = mergeCommittedReply(merged, { ...done, content: 'updated' }, 41);
    expect(mergedAgain).toHaveLength(2);
    expect(mergedAgain[1]?.content).toBe('updated');
  });

  it('builds stage-accurate thinking status lines', () => {
    expect(buildThinkingStatusLine('retrieving', emptyEvidence, true)).toContain('检索本机屏幕记忆');
    expect(buildThinkingStatusLine('reasoning', emptyEvidence, true)).toBeUndefined();
    expect(buildThinkingStatusLine('writing', emptyEvidence, true)).toBeUndefined();
    expect(
      buildThinkingStatusLine(
        'evidence',
        {
          frames: [{ id: 1 } as SrAiEvidence['frames'][number]],
          segments: [{ id: 2, dayKey: '2026-12-20', startMs: 0, endMs: 1, title: 'x' }],
        },
        true,
      ),
    ).toContain('1 帧画面与 1 段动态');
  });

  it('generates contextual follow-up chips capped at 3', () => {
    const chips = buildFollowUpSuggestions(
      {
        content: '```ts\nconst a = 1;\n```',
        evidence: {
          frames: [{ id: 1 } as SrAiEvidence['frames'][number]],
          segments: [],
        },
      },
      true,
    );
    expect(chips).toHaveLength(3);
    expect(chips[0]?.label).toContain('时间点');
    expect(chips[1]?.label).toContain('改动');
  });

  it('formats cross-day stamps and conversation relative times clearly', () => {
    const now = new Date(2026, 11, 20, 21, 50).getTime();
    const todayEarlier = new Date(2026, 11, 20, 14, 5).getTime();
    const yesterday = new Date(2026, 11, 19, 20, 10).getTime();
    const older = new Date(2026, 11, 15, 9, 30).getTime();

    expect(formatRelativeConvTime(now - 15_000, now, true)).toBe('刚刚');
    expect(formatRelativeConvTime(todayEarlier, now, true)).toBe('14:05');
    expect(formatRelativeConvTime(yesterday, now, true)).toBe('昨天');
    expect(formatRelativeConvTime(older, now, true)).toBe('12-15');

    expect(formatFrameDateStamp(todayEarlier, now, true)).toBe('今天 14:05');
    expect(formatFrameDateStamp(yesterday, now, true)).toBe('昨天 20:10');
    expect(formatFrameDateStamp(older, now, true)).toBe('12-15 09:30');
  });

  it('extracts single CJK and symbol terms for snippet highlighting', () => {
    expect(extractHighlightTerms('图 # a 灵动岛')).toEqual(['图', '#', '灵动岛']);
    expect(extractHighlightTerms('   ')).toEqual([]);
  });

  it('navigates image search grid accurately with arrow keys', () => {
    expect(stepGridSelection(0, 'ArrowRight', 8, 3)).toBe(1);
    expect(stepGridSelection(1, 'ArrowDown', 8, 3)).toBe(4);
    expect(stepGridSelection(4, 'ArrowUp', 8, 3)).toBe(1);
    expect(stepGridSelection(6, 'ArrowDown', 8, 3)).toBe(7);
    expect(stepGridSelection(0, 'ArrowLeft', 8, 3)).toBe(0);
    expect(stepGridSelection(3, 'End', 8, 3)).toBe(7);
    expect(stepGridSelection(5, 'Home', 8, 3)).toBe(0);
  });

  it('keeps stream active after aiSend RPC returns until explicit done/error/stop', () => {
    // 回归防线：Rust send_message 派生后台流式任务后即返回 Ok(())，coordinator 必须保持流活跃直至 Done/Error/Stop
    const coord = createAssistantSendCoordinator();
    coord.switchContext('conv-stream');
    const started = coord.beginSend();
    expect(started).not.toBeNull();
    expect(coord.finishPrepare(started!.token, 'conv-stream')).toBe(true);

    // 模拟 aiSend RPC resolve 之后收到后台 Delta 事件：必须仍然放行！
    expect(coord.getStreamingConvId()).toBe('conv-stream');
    expect(coord.shouldApplyEvent(started!.token, 'conv-stream')).toBe(true);

    // 仅在真正收到 Done 后才结束流
    expect(coord.finishStream(started!.token, 'conv-stream')).toBe(true);
    expect(coord.getStreamingConvId()).toBeNull();
  });
});
