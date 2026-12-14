import { describe, expect, it, vi } from 'vitest';

import type {
  DayOverview,
  DynamicsBatchStatus,
  DynamicsSegmentRow,
  PulseCategoriesDocument,
  SankeyLink,
  SrSessionItem,
} from '@/lib/types';

import {
  createAssistantSendCoordinator,
  shouldApplyAssistantStreamEvent,
} from './assistant/AiAssistantWorkspace';
import { createWeekCalendarSelector } from './calendar/DriftyCalendarPage';
import { filterDynamicsBatchForDay, resolveDrawerPool } from './moments/MomentsWorkspace';
import { aggregateTopWeekApps, buildSankeyModel } from './overview/OverviewWeek';
import {
  canMutatePulseCategoriesDoc,
  createPulseCategoriesModalController,
  parseAndValidatePulseCategoriesJson,
} from './pulse/PulseCategoriesModal';
import { createReplayBuildController, describeReplaySampling } from './replay/ReplayCard';
import { formatAppsSelectedDayLabel } from './subpages/QuickSubpages';
import {
  createFramesAutoPagingController,
  guardStaleFrameAction,
  isStaleDayFramesSnapshot,
  shouldAutoFetchNextFramesPage,
} from './timeline/FramesTimelinePage';
import { queryKeysForScreenRecordChange } from './useScreenTimeState';

function mkDayOverview(dayKey: string, dayStartMs: number, durationMs = 3_600_000): DayOverview {
  const s: SrSessionItem = {
    id: dayStartMs,
    startMs: dayStartMs + 9 * 3_600_000,
    endMs: dayStartMs + 9 * 3_600_000 + durationMs,
    durationMs,
    appId: 1,
    exeKey: 'code.exe',
    appName: 'VS Code',
    appIcon: null,
    appColor: '#3b82f6',
    titleId: 1,
    rawTitle: 'main.rs - VS Code',
    subwindowName: 'main.rs',
    domain: null,
    filePath: null,
    gitRepo: null,
    stage: 'flow',
    projectId: null,
    projectName: null,
    projectColor: null,
    ruleId: null,
    source: 'auto',
    manualNote: null,
    manualTag: null,
    keystrokes: 60,
    briefGlance: false,
  };
  return {
    dayKey,
    dayStartMs,
    dayEndMs: dayStartMs + 86_400_000,
    totals: {
      flowMs: durationMs,
      createMs: 0,
      browseMs: 0,
      distractMs: 0,
      awayMs: 0,
      activeMs: durationMs,
    },
    focusPct: 100,
    deepStreakMs: durationMs,
    totalKeystrokes: 60,
    switchCount: 1,
    switchesPerHour: 1,
    briefGlanceCount: 0,
    peakHour: 9,
    frameCount: 2,
    frameBytes: 2048,
    prevDayActiveMs: 0,
    prevDayFocusPct: 0,
    hourly: [],
    topApps: [],
    projects: [],
    driftTriggers: [],
    sessions: [s],
    companions: [],
    calendarEvents: [],
  };
}

function mkSegment(id: number, status: DynamicsSegmentRow['status']): DynamicsSegmentRow {
  return {
    id,
    dayKey: '2026-12-10',
    startMs: 1_700_000_000_000 + id * 300_000,
    endMs: 1_700_000_000_000 + (id + 1) * 300_000,
    status,
    error: status === 'failed' ? 'err' : null,
    frameCount: 3,
    samplesTotal: 0,
    samples: [],
    apps: [],
    titles: [],
    aiProvider: null,
    aiModel: null,
    outputText: null,
    structuredJson: null,
    categories: [],
    merged: false,
    mergeAttempted: false,
    mergeForced: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    usage: { requests: 0, inputChars: 0, outputChars: 0, elapsedMs: 0 },
  };
}

describe('Stage 5 regressions (P2-07 / P2-09 / P2-12 / P2-13 / P3-01 / P3-02 / P3-03)', () => {
  it('B1 + B2 (P2-07): blocks stale placeholder lightbox/delete interactions and keeps auto-paging paused across 36s refetches', async () => {
    expect(isStaleDayFramesSnapshot(undefined, '2026-12-10', false)).toBe(true);
    expect(isStaleDayFramesSnapshot('2026-12-09', '2026-12-10', false)).toBe(true);
    expect(isStaleDayFramesSnapshot('2026-12-10', '2026-12-10', true)).toBe(true);
    expect(isStaleDayFramesSnapshot('2026-12-10', '2026-12-10', false)).toBe(false);

    // B1：A 日占位期间，点击/键盘/右键打开灯箱与删除 IPC 全部被拦截（0 次执行）；B 日返回后恢复
    let lightboxOpens = 0;
    let deleteCalls = 0;
    const staleDay = isStaleDayFramesSnapshot('2026-12-09', '2026-12-10', true);
    expect(guardStaleFrameAction(staleDay, () => { lightboxOpens += 1; })).toBe(false);
    expect(guardStaleFrameAction(staleDay, () => { deleteCalls += 1; })).toBe(false);
    expect(lightboxOpens).toBe(0);
    expect(deleteCalls).toBe(0);

    const freshDay = isStaleDayFramesSnapshot('2026-12-10', '2026-12-10', false);
    expect(guardStaleFrameAction(freshDay, () => { lightboxOpens += 1; })).toBe(true);
    expect(lightboxOpens).toBe(1);

    // B2：分别覆盖 locatedFrameId 与 pendingJumpHour 的跨 36s 后台刷新 + 失效时序
    vi.useFakeTimers();
    try {
      for (const taskKind of ['locatedFrameId', 'pendingJumpHour'] as const) {
        const ctxKey = '2026-12-14||all|1';
        let pausedKey: string | null = null;
        const ctrl = createFramesAutoPagingController((next) => {
          pausedKey = next;
        });
        ctrl.syncContext(ctxKey);

        let locatedFrameId: number | null = taskKind === 'locatedFrameId' ? 999 : null;
        let pendingJumpHour: number | null = taskKind === 'pendingJumpHour' ? 9 : null;
        let isFetchNextPageError = false;
        let loadedPages = 1;
        let nextPageCalls = 0;
        let nextResultError = true;

        const runAutoPagingEffect = async () => {
          const hasTarget = taskKind === 'locatedFrameId' ? locatedFrameId !== null : pendingJumpHour !== null;
          const targetFound = loadedPages >= 3;
          if (!hasTarget) return;
          if (targetFound) {
            if (taskKind === 'locatedFrameId') locatedFrameId = null;
            else pendingJumpHour = null;
            ctrl.clearPauseForCancelledTask(ctxKey);
            return;
          }
          if (
            ctrl.canAutoFetch({
              contextKey: ctxKey,
              isStaleDay: false,
              hasNextPage: loadedPages < 3,
              isFetchingNextPage: false,
              isFetchNextPageError: pausedKey === ctxKey || isFetchNextPageError,
            })
          ) {
            await ctrl.requestNextPage(
              ctxKey,
              async () => {
                nextPageCalls += 1;
                if (nextResultError) {
                  isFetchNextPageError = true;
                  return { isError: true };
                }
                isFetchNextPageError = false;
                loadedPages += 1;
                return { isError: false };
              },
              { manual: false },
            );
          }
        };

        // 1. 首次自动翻页失败 -> 进入持久暂停
        await runAutoPagingEffect();
        expect(nextPageCalls).toBe(1);
        expect(ctrl.isPaused(ctxKey, isFetchNextPageError)).toBe(true);
        expect(taskKind === 'locatedFrameId' ? locatedFrameId : pendingJumpHour).not.toBeNull();

        // 2. 模拟今日 12s 后台刷新连续推进 36s（每次普通 refetch 重置 fetchDirection 使 isFetchNextPageError=false）
        //    + 额外触发一次普通查询失效，断言下一页请求次数严格保持为 1，定位目标保留且重试按钮持续可见
        const timer = setInterval(() => {
          isFetchNextPageError = false; // 普通 refetch 重置 fetchMeta
          void runAutoPagingEffect();
        }, 12_000);
        await vi.advanceTimersByTimeAsync(36_000);
        clearInterval(timer);

        // 触发一次普通查询失效
        isFetchNextPageError = false;
        await runAutoPagingEffect();

        expect(nextPageCalls).toBe(1);
        expect(taskKind === 'locatedFrameId' ? locatedFrameId : pendingJumpHour).not.toBeNull();
        expect(pausedKey === ctxKey || isFetchNextPageError).toBe(true); // 重试按钮持续可见

        // 3. 手动重试依然失败 -> 继续暂停（后续 effect 不再额外请求）
        await ctrl.requestNextPage(
          ctxKey,
          async () => {
            nextPageCalls += 1;
            isFetchNextPageError = true;
            return { isError: true };
          },
          { manual: true },
        );
        expect(nextPageCalls).toBe(2);
        expect(ctrl.isPaused(ctxKey, isFetchNextPageError)).toBe(true);
        isFetchNextPageError = false;
        await runAutoPagingEffect();
        expect(nextPageCalls).toBe(2);

        // 4. 手动重试成功（拉回第 2 页）-> 解除暂停，随后自动定位恢复并继续拉取第 3 页找到目标
        nextResultError = false;
        await ctrl.requestNextPage(
          ctxKey,
          async () => {
            nextPageCalls += 1;
            isFetchNextPageError = false;
            loadedPages += 1;
            return { isError: false };
          },
          { manual: true },
        );
        expect(nextPageCalls).toBe(3);
        expect(ctrl.isPaused(ctxKey, isFetchNextPageError)).toBe(false);

        await runAutoPagingEffect(); // 自动拉取第 3 页
        expect(nextPageCalls).toBe(4);
        expect(loadedPages).toBe(3);
        await runAutoPagingEffect(); // 第 3 页命中目标并收尾
        expect(taskKind === 'locatedFrameId' ? locatedFrameId : pendingJumpHour).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }

    expect(
      shouldAutoFetchNextFramesPage({
        isStaleDay: false,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: true,
      }),
    ).toBe(false);
    expect(
      shouldAutoFetchNextFramesPage({
        isStaleDay: false,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
      }),
    ).toBe(true);
  });

  it('B4 (P2-07): discards out-of-order replay build responses and discloses replay/GIF sampling caps', async () => {
    const ctrl = createReplayBuildController();
    let appliedRange: number | null = null;

    let resolve1d!: (v: number[]) => void;
    let resolve7d!: (v: number[]) => void;
    const req1d = new Promise<number[]>((r) => {
      resolve1d = r;
    });
    const req7d = new Promise<number[]>((r) => {
      resolve7d = r;
    });

    // 先发起 1 日制作，再切换至 7 日并发起 7 日制作
    const seq1d = ctrl.begin();
    const p1d = req1d.then(() => {
      if (ctrl.isCurrent(seq1d)) appliedRange = 1;
    });

    ctrl.invalidate(); // 切换范围
    const seq7d = ctrl.begin();
    const p7d = req7d.then(() => {
      if (ctrl.isCurrent(seq7d)) appliedRange = 7;
    });

    // 7 日先返回，1 日更晚返回 -> 必须保持 7 日数据，绝不被迟到 1 日覆盖
    resolve7d([1, 2, 3]);
    await p7d;
    expect(appliedRange).toBe(7);

    resolve1d([99]);
    await p1d;
    expect(appliedRange).toBe(7);

    const sampled = describeReplaySampling({
      loadedCount: 800,
      trimmedCount: 320,
      knownDayCount: 1500,
      rangeDays: 1,
    });
    expect(sampled.replaySampled).toBe(true);
    expect(sampled.gifSampled).toBe(true);
    expect(sampled.gifTargetCount).toBe(180);
  });

  it('B5 (P2-09): isolates batch progress per day and lets Dayflow drawer ignore stale stream statusFilter', () => {
    const batchA: DynamicsBatchStatus = {
      running: true,
      mode: 'backfill',
      dayKey: '2026-12-10',
      activeSegmentId: 5,
      stage: 'summarizing',
      done: 1,
      total: 4,
      failed: 0,
      streamingText: 'working',
    };
    expect(filterDynamicsBatchForDay(batchA, '2026-12-10')).toEqual(batchA);
    expect(filterDynamicsBatchForDay(batchA, '2026-12-09')).toBeNull();

    // B5：流视图残留「失败」筛选（filtered 仅含失败段 #2）后切至 Dayflow，已完成段 #1 仍能打开抽屉并沿全量导航
    const allSegs = [mkSegment(1, 'completed'), mkSegment(2, 'failed'), mkSegment(3, 'completed')];
    const streamFailedOnly = [allSegs[1]!];
    const dayflowPool = resolveDrawerPool('dayflow', allSegs, streamFailedOnly);
    expect(dayflowPool.map((s) => s.id)).toEqual([1, 2, 3]);
    expect(dayflowPool.findIndex((s) => s.id === 1)).toBe(0);

    const streamPool = resolveDrawerPool('stream', allSegs, streamFailedOnly);
    expect(streamPool.map((s) => s.id)).toEqual([2]);

    const eventKeys = queryKeysForScreenRecordChange('events').map((k) => k[0]);
    expect(eventKeys).toContain('sr-dynamics-day');
    expect(eventKeys).not.toContain('sr-moments');
  });

  it('B6 (P2-12): blocks stale-cache hydration on loadError, hydrates fresh retry doc B, preserves edited draft C over refetch D, and validates JSON', () => {
    // 静态判定
    expect(canMutatePulseCategoriesDoc({ doc: null, loading: true, loadError: null })).toBe(false);
    expect(canMutatePulseCategoriesDoc({ doc: null, loading: false, loadError: 'io error' })).toBe(false);
    expect(canMutatePulseCategoriesDoc({ doc: null, loading: false, loadError: null })).toBe(false);

    const mkDoc = (id: string, name: string): PulseCategoriesDocument => {
      const data = { version: 1, categories: [{ id, name, color: '#5b8def' }], rules: [] };
      return { path: 'categories.json', rawJson: JSON.stringify(data, null, 2), data };
    };
    const docA = mkDoc('stale_a', '旧缓存 A');
    const docB = mkDoc('fresh_b', '重试最新 B');
    const docD = mkDoc('bg_d', '后台刷新 D');

    const ctrl = createPulseCategoriesModalController();
    let draftRaw = '';
    let saveCalls = 0;
    let resetCalls = 0;
    let lastSavedPayload: string | null = null;

    const trySave = (doc: PulseCategoriesDocument | null, loading: boolean, loadError: string | null) => {
      if (!ctrl.canSubmit({ doc, loading, loadError, saving: false })) return;
      saveCalls += 1;
      lastSavedPayload = draftRaw;
    };
    const tryReset = (doc: PulseCategoriesDocument | null, loading: boolean, loadError: string | null) => {
      if (!ctrl.canSubmit({ doc, loading, loadError, saving: false })) return;
      resetCalls += 1;
    };

    // 1. open=true + doc=A（旧缓存）+ loadError：水合次数必须为 0，保存与重置 IPC 均为 0
    const step1 = ctrl.syncOpenDoc({ open: true, doc: docA, loading: false, loadError: 'read failed' });
    expect(step1.hydratedNow).toBe(false);
    expect(step1.canMutate).toBe(false);
    expect(ctrl.getHydrationCount()).toBe(0);
    trySave(docA, false, 'read failed');
    tryReset(docA, false, 'read failed');
    expect(saveCalls).toBe(0);
    expect(resetCalls).toBe(0);

    // 2. 重试成功取得最新文档 B：首次水合内容为 B，直接保存的 payload 严格等于 B
    const step2 = ctrl.syncOpenDoc({ open: true, doc: docB, loading: false, loadError: null });
    expect(step2.hydratedNow).toBe(true);
    expect(step2.canMutate).toBe(true);
    expect(ctrl.getHydrationCount()).toBe(1);
    expect(step2.rawText).toBe(docB.rawJson);
    draftRaw = step2.rawText!;
    trySave(docB, false, null);
    expect(saveCalls).toBe(1);
    expect(lastSavedPayload).toBe(docB.rawJson);

    // 3. 用户基于 B 编辑得到草稿 C，随后后台刷新取得 D -> 不重新水合，草稿保持 C
    const draftC = JSON.stringify(
      { version: 1, categories: [{ id: 'edited_c', name: '用户草稿 C', color: '#10b981' }], rules: [] },
      null,
      2,
    );
    draftRaw = draftC;
    const step3 = ctrl.syncOpenDoc({ open: true, doc: docD, loading: false, loadError: null });
    expect(step3.hydratedNow).toBe(false);
    expect(ctrl.getHydrationCount()).toBe(1);
    expect(draftRaw).toBe(draftC);

    // JSON 结构化校验
    expect(parseAndValidatePulseCategoriesJson('not json').ok).toBe(false);
    expect(parseAndValidatePulseCategoriesJson('{}').ok).toBe(false);
    expect(parseAndValidatePulseCategoriesJson('{"categories":"bad","rules":[]}').ok).toBe(false);
    expect(
      parseAndValidatePulseCategoriesJson('{"categories":[{"id":"","name":"A"}],"rules":[]}').ok,
    ).toBe(false);
    expect(
      parseAndValidatePulseCategoriesJson('{"categories":[],"rules":[{"category_id":123}]}').ok,
    ).toBe(false);
    expect(
      parseAndValidatePulseCategoriesJson(
        JSON.stringify({
          version: 1,
          categories: [{ id: 'dev', name: '开发', color: '#5b8def' }],
          rules: [{ exe: 'code.exe', category_id: 'dev' }],
        }),
      ).ok,
    ).toBe(true);
  });

  it('B7 (P2-13): blocks send during delete, preserves switched chat B, cancels stream and invalidates create on lightbox ask', async () => {
    const coord = createAssistantSendCoordinator();

    // 场景 1：延迟删除 A，期间再次向 A 发送，断言该次 aiSend 调用为 0；失败解锁后恢复
    coord.switchContext('conv-A');
    let resolveDeleteA1!: () => void;
    const deleteA1 = new Promise<void>((r) => {
      resolveDeleteA1 = r;
    });
    let aiSendCallsForA = 0;
    coord.beginDelete('conv-A');
    expect(coord.isDeleting('conv-A')).toBe(true);
    const blockedSend = coord.beginSend();
    expect(blockedSend).toBeNull();
    if (blockedSend) aiSendCallsForA += 1;
    expect(aiSendCallsForA).toBe(0);

    // 场景 2：删除 A 期间切换并发送 B，删除 A 返回后 B 的活跃状态与流完整保留
    coord.switchContext('conv-B');
    const startedB = coord.beginSend();
    expect(startedB).not.toBeNull();
    expect(coord.finishPrepare(startedB!.token, 'conv-B')).toBe(true);
    expect(coord.getActiveConvId()).toBe('conv-B');
    expect(coord.getStreamingConvId()).toBe('conv-B');

    let deleteResA1!: { clearedActive: boolean; cancelConvId: string | null };
    const deleteA1Task = deleteA1.then(() => {
      deleteResA1 = coord.completeDelete('conv-A');
    });
    resolveDeleteA1();
    await deleteA1Task;
    expect(deleteResA1).toEqual({ clearedActive: false, cancelConvId: null });
    expect(coord.getActiveConvId()).toBe('conv-B');
    expect(coord.getStreamingConvId()).toBe('conv-B');
    expect(coord.shouldApplyEvent(startedB!.token, 'conv-B')).toBe(true);
    coord.finishStream(startedB!.token, 'conv-B');

    // 场景 3：延迟创建 A，期间通过灯箱「问此瞬间」发起新提问，A 返回后旧 aiSend 为 0 且新附件保持完整
    coord.switchContext(null);
    let attachedFrameId: number | null = null;
    let resolveCreateA!: (id: string) => void;
    const createA = new Promise<string>((r) => {
      resolveCreateA = r;
    });
    const startedCreateA = coord.beginSend();
    expect(startedCreateA).not.toBeNull();
    // 准备阶段防重复并发提交
    expect(coord.beginSend()).toBeNull();

    let staleAiSendCalls = 0;
    const createATask = createA.then((createdId) => {
      if (!coord.isTokenCurrent(startedCreateA!.token)) return;
      if (!coord.finishPrepare(startedCreateA!.token, createdId)) return;
      attachedFrameId = null;
      staleAiSendCalls += 1;
    });

    // 灯箱触发「问此瞬间」：统一走 switchContext(null) 失效旧代次并挂载新截图附件
    coord.switchContext(null);
    attachedFrameId = 4201;

    resolveCreateA('conv-A-late');
    await createATask;
    expect(staleAiSendCalls).toBe(0);
    expect(coord.getActiveConvId()).toBeNull();
    expect(attachedFrameId).toBe(4201);

    // 场景 4：A 流式生成期间通过灯箱发起新提问 -> 旧流取消、streaming === null，新会话可正常提交
    coord.switchContext('conv-A');
    const startedStreamA = coord.beginSend();
    expect(startedStreamA).not.toBeNull();
    expect(coord.finishPrepare(startedStreamA!.token, 'conv-A')).toBe(true);
    let streaming: { convId: string } | null = { convId: 'conv-A' };
    const cancelledIds: string[] = [];

    const lightboxSwitch = coord.switchContext(null);
    if (lightboxSwitch.cancelConvId) {
      cancelledIds.push(lightboxSwitch.cancelConvId);
      streaming = null;
    }
    expect(cancelledIds).toEqual(['conv-A']);
    expect(streaming).toBeNull();
    expect(coord.getStreamingConvId()).toBeNull();
    expect(coord.shouldApplyEvent(startedStreamA!.token, 'conv-A')).toBe(false);

    // 新会话可立即正常提交
    const nextStarted = coord.beginSend();
    expect(nextStarted).not.toBeNull();
    expect(coord.finishPrepare(nextStarted!.token, 'conv-new')).toBe(true);
    expect(coord.getActiveConvId()).toBe('conv-new');
    expect(coord.getStreamingConvId()).toBe('conv-new');
    coord.finishStream(nextStarted!.token, 'conv-new');

    // 删除失败时解除锁定，允许后续恢复发送
    coord.beginDelete('conv-new');
    expect(coord.beginSend()).toBeNull();
    coord.failDelete('conv-new');
    expect(coord.isDeleting('conv-new')).toBe(false);
    const resumed = coord.beginSend();
    expect(resumed).not.toBeNull();
    coord.abortPrepare(resumed!.token);

    // 流事件代次/会话隔离基线
    expect(shouldApplyAssistantStreamEvent(3, 3, 'conv-a', 'conv-a')).toBe(true);
    expect(shouldApplyAssistantStreamEvent(3, 4, 'conv-a', 'conv-a')).toBe(false);
    expect(shouldApplyAssistantStreamEvent(3, 3, 'conv-a', 'conv-b')).toBe(false);
  });

  it('B8 (P3-01): deduplicates top week apps, distinguishes same-app cross-stage Sankey links, and checks raw coverage', () => {
    const top = aggregateTopWeekApps([
      {
        stage: 'flow',
        apps: [
          {
            appId: 1,
            displayName: 'Chrome',
            iconRelPath: null,
            dominantColor: null,
            durationMs: 600_000,
            deltaMs: 100_000,
          },
        ],
      },
      {
        stage: 'browse',
        apps: [
          {
            appId: 1,
            displayName: 'Chrome',
            iconRelPath: null,
            dominantColor: null,
            durationMs: 500_000,
            deltaMs: -50_000,
          },
        ],
      },
    ]);
    expect(top).toHaveLength(1);
    expect(top[0]?.durationMs).toBe(1_100_000);
    expect(top[0]?.stage).toBe('flow');

    // 同一应用出现在 flow 与 browse 两条桑基链路，按索引悬停应精确读取对应阶段，且未全覆盖时即使四舍五入为 100% 也不得误判 fullCoverage
    const links: SankeyLink[] = [
      { stage: 'flow', appId: 1, appName: 'Chrome', appIcon: null, appColor: null, durationMs: 600_000 },
      { stage: 'browse', appId: 1, appName: 'Chrome', appIcon: null, appColor: null, durationMs: 398_000 },
      { stage: 'distract', appId: 2, appName: 'Tiny', appIcon: null, appColor: null, durationMs: 1_000 },
    ];
    // 全量 999_000，仅取前 2 条（998_000 / 999_000 = 99.9% -> round=100%，但 isFullCoverage 必须为 false！）
    const partial = buildSankeyModel(links, 999_000, 2);
    expect(partial.topLinks).toHaveLength(2);
    expect(partial.topLinks[0]?.stage).toBe('flow');
    expect(partial.topLinks[1]?.stage).toBe('browse');
    expect(partial.drawnTotalMs).toBe(998_000);
    expect(partial.isFullCoverage).toBe(false);

    const full = buildSankeyModel(links, 999_000, 7);
    expect(full.isFullCoverage).toBe(true);
    const stageTotal = Array.from(full.stageSums.values()).reduce((a, b) => a + b, 0);
    expect(full.drawnTotalMs).toBe(stageTotal);
  });

  it('B9 (P3-02): production week calendar selector incurs 0 recomputations for both blocks and inspectorMetrics across 10 hovers', () => {
    const stableDays = Array.from({ length: 7 }, (_, i) =>
      mkDayOverview(`2026-12-0${i + 1}`, Date.UTC(2026, 11, i + 1)),
    );
    const filterOpts = {
      selectedProjectId: null,
      searchQuery: '',
      activeGroups: new Set<'focus' | 'neutral' | 'distract'>(['focus', 'neutral', 'distract']),
    };

    let blockComputes = 0;
    let metricComputes = 0;
    const selector = createWeekCalendarSelector({
      onComputeBlocks: () => {
        blockComputes += 1;
      },
      onComputeMetrics: () => {
        metricComputes += 1;
      },
    });

    // 首次渲染 + 连续 10 次悬停重渲染（每次 useQueries 返回全新外层数组，但 7 个 data 槽位引用稳定）
    let lastRes = selector.select({
      calMode: 'week',
      weekDayQueries: stableDays.map((data) => ({ data })),
      filterOpts,
      colorMode: 'category',
      dayData: stableDays[0],
      filteredSessions: [],
      strips: [],
    });
    expect(blockComputes).toBe(1);
    expect(metricComputes).toBe(1);

    for (let hover = 0; hover < 10; hover++) {
      const nextRes = selector.select({
        calMode: 'week',
        weekDayQueries: stableDays.map((data) => ({ data })),
        filterOpts,
        colorMode: 'category',
        dayData: stableDays[0],
        filteredSessions: [],
        strips: [],
      });
      expect(nextRes.weekDayBlocks).toBe(lastRes.weekDayBlocks);
      expect(nextRes.inspectorMetrics).toBe(lastRes.inspectorMetrics);
      lastRes = nextRes;
    }
    expect(blockComputes).toBe(1);
    expect(metricComputes).toBe(1);

    // 改变其中一天数据 -> 时间块与右侧明细均正确重算更新
    const updatedDays = [...stableDays];
    updatedDays[3] = mkDayOverview('2026-12-04', Date.UTC(2026, 11, 4), 7_200_000);
    const afterUpdate = selector.select({
      calMode: 'week',
      weekDayQueries: updatedDays.map((data) => ({ data })),
      filterOpts,
      colorMode: 'category',
      dayData: updatedDays[0],
      filteredSessions: [],
      strips: [],
    });
    expect(blockComputes).toBe(2);
    expect(metricComputes).toBe(2);
    expect(afterUpdate.inspectorMetrics.focusMs).toBeGreaterThan(lastRes.inspectorMetrics.focusMs);
  });

  it('B10 (P3-03): labels historical selected days accurately instead of hardcoding Today', () => {
    expect(formatAppsSelectedDayLabel('2026-12-14', '2026-12-14', true)).toBe('今日');
    expect(formatAppsSelectedDayLabel('2026-12-14', '2026-12-14', false)).toBe('Today');
    expect(formatAppsSelectedDayLabel('2026-12-09', '2026-12-14', true)).toBe('当日 (12-09)');
    expect(formatAppsSelectedDayLabel('2026-12-09', '2026-12-14', false)).toBe('12-09');
  });
});
