// 屏幕时间、视觉回溯、动态切片、时脉遥测与 Life 手记 IPC。

import { Channel } from '@tauri-apps/api/core';

import { call } from './transport';

export const screenRecord = {
  dayOverview: (dayKey?: string | null) =>
    call<import('../types').DayOverview>('screen_record_day_overview', { dayKey: dayKey ?? null }),
  weekOverview: (endDayKey?: string | null) =>
    call<import('../types').WeekOverview>('screen_record_week_overview', { endDayKey: endDayKey ?? null }),
  monthOverview: (year: number, month: number) =>
    call<import('../types').MonthOverview>('screen_record_month_overview', { year, month }),
  sidebarSummary: (dayKey?: string | null) =>
    call<import('../types').SidebarSummary>('screen_record_sidebar_summary', { dayKey: dayKey ?? null }),
  appsSummary: (dayKey?: string | null) =>
    call<import('../types').AppCardSummary[]>('screen_record_apps_summary', { dayKey: dayKey ?? null }),
  liveTick: () => call<import('../types').ScreenRecordLiveTick>('screen_record_live_tick'),
  setPaused: (paused: boolean) => call<boolean>('screen_record_set_paused', { paused }),
  setPrivacyBlur: (blur: boolean) => call<boolean>('screen_record_set_privacy_blur', { blur }),
  openWindow: (tab?: string | null) => call<void>('screen_record_open_window', { tab: tab ?? null }),
  openSimpleWindow: (section?: string | null) =>
    call<void>('screen_record_open_simple_window', { section: section ?? null }),
  toggleResumeWindow: () => call<void>('screen_record_toggle_resume_window'),
  openSettingsWindow: (section?: string | null) =>
    call<void>('screen_record_open_settings_window', { section: section ?? null }),
  simpleDay: (dayKey: string) =>
    call<import('../types').SimpleDayPayload>('screen_record_simple_day', { dayKey }),
  simpleThreads: (endDayKey: string, days = 7) =>
    call<import('../types').SimpleThreadsPayload>('screen_record_simple_threads', { endDayKey, days }),
  simpleThreadDetail: (
    threadKey: string,
    endDayKey: string,
    days = 0,
    beforeDayKey?: string | null,
    dayLimit = 14,
  ) =>
    call<import('../types').SimpleThreadDetailPayload>('screen_record_simple_thread_detail', {
      threadKey,
      endDayKey,
      days,
      beforeDayKey: beforeDayKey ?? null,
      dayLimit,
    }),
  simpleMomentDetail: (dayKey: string, momentId: number) =>
    call<import('../types').SimpleMomentDetailPayload>('screen_record_simple_moment_detail', {
      dayKey,
      momentId,
    }),
  simpleCanvas: (dayKey: string) =>
    call<import('../types').SimpleCanvasPayload>('screen_record_simple_canvas', { dayKey }),
  simpleSearch: (query: string, dayKey?: string | null, limit = 48) =>
    call<import('../types').SimpleSearchPayload>('screen_record_simple_search', {
      query,
      dayKey: dayKey ?? null,
      limit,
    }),
  simpleRenameThread: (threadKey: string, newName: string) =>
    call<void>('screen_record_simple_rename_thread', { threadKey, newName }),
  simpleMergeThread: (fromKey: string, intoKey: string) =>
    call<void>('screen_record_simple_merge_thread', { fromKey, intoKey }),
  simpleSetCategory: (threadKey: string, category: string) =>
    call<void>('screen_record_simple_set_category', { threadKey, category }),
  simpleMoveMoment: (sessionIds: number[], targetThreadKey: string | null, newThreadName?: string | null) =>
    call<void>('screen_record_simple_move_moment', {
      sessionIds,
      targetThreadKey,
      newThreadName: newThreadName ?? null,
    }),
  simpleNotThisThread: (sessionIds: number[]) =>
    call<void>('screen_record_simple_not_this_thread', { sessionIds }),
  simpleSplitMoment: (sessionId: number, beforeTsMs: number) =>
    call<number>('screen_record_simple_split_moment', { sessionId, beforeTsMs }),
  simpleDeleteMoment: (sessionIds: number[]) =>
    call<number>('screen_record_simple_delete_moment', { sessionIds }),
  simpleOpenPlace: (url?: string | null, exePath?: string | null) =>
    call<void>('screen_record_simple_open_place', { url: url ?? null, exePath: exePath ?? null }),
  simpleResumePalette: (endDayKey?: string | null, currentExeKey?: string | null) =>
    call<import('../types').SimpleResumePayload>('screen_record_simple_resume_palette', {
      endDayKey: endDayKey ?? null,
      currentExeKey: currentExeKey ?? null,
    }),
  simpleResumeThread: (
    threadKey: string,
    endDayKey?: string | null,
    singlePlaceIndex?: number | null,
  ) =>
    call<import('../types').SimpleResumeOutcome>('screen_record_simple_resume_thread', {
      threadKey,
      endDayKey: endDayKey ?? null,
      singlePlaceIndex: singlePlaceIndex ?? null,
    }),
  simplePolishHeadline: (dayKey: string) =>
    call<string>('screen_record_simple_polish_headline', { dayKey }),
  focusLastFlow: () => call<boolean>('screen_record_focus_last_flow'),
  addManualSession: (input: import('../types').ManualSessionInput) =>
    call<number>('screen_record_add_manual_session', { input }),
  listProjects: () => call<import('../types').SrProject[]>('screen_record_projects_list'),
  upsertProject: (input: import('../types').UpsertProjectInput) =>
    call<import('../types').SrProject>('screen_record_project_upsert', { input }),
  deleteProject: (id: string) => call<boolean>('screen_record_project_delete', { id }),
  listRules: () => call<import('../types').SrRule[]>('screen_record_rules_list'),
  createRule: (input: import('../types').UpsertRuleInput) =>
    call<import('../types').SrRule>('screen_record_rule_create', { input }),
  toggleRule: (id: number, enabled: boolean) => call<boolean>('screen_record_rule_toggle', { id, enabled }),
  deleteRule: (id: number) => call<boolean>('screen_record_rule_delete', { id }),
  updateApp: (input: import('../types').UpdateAppConfigInput) =>
    call<import('../types').SrApp>('screen_record_app_update', { input }),
  reclassifySession: (sessionId: number, stage?: import('../types').ScreenStage | null, projectId?: string | null) =>
    call<boolean>('screen_record_session_reclassify', {
      sessionId,
      stage: stage ?? null,
      projectId: projectId ?? null,
      clearProject: projectId === null,
    }),
  appDetail: (appId: number, dayKey?: string | null, rangeDays = 1) =>
    call<import('../types').AppDetailReport>('screen_record_app_detail', {
      appId,
      dayKey: dayKey ?? null,
      rangeDays,
    }),
  dayFrames: (opts?: {
    dayKey?: string | null;
    appId?: number | null;
    filter?: 'all' | 'starred' | 'noted';
    newestFirst?: boolean;
    limit?: number;
    offset?: number;
  }) =>
    call<import('../types').DayFramesSnapshot>('screen_record_day_frames', {
      dayKey: opts?.dayKey ?? null,
      appId: opts?.appId ?? null,
      filter: opts?.filter ?? 'all',
      newestFirst: opts?.newestFirst ?? true,
      limit: opts?.limit ?? 2000,
      offset: opts?.offset ?? 0,
    }),
  updateFrameNote: (frameId: number, note: string) =>
    call<boolean>('screen_record_update_frame_note', { frameId, note }),
  revealFrameInFolder: (frameId: number) =>
    call<void>('screen_record_reveal_frame_in_folder', { frameId }),
  searchFrames: (
    query: string,
    opts?: { appId?: number | null; dayKey?: string | null; starredOnly?: boolean; limit?: number },
  ) =>
    call<import('../types').SrFrameItem[]>('screen_record_search_frames', {
      query,
      appId: opts?.appId ?? null,
      dayKey: opts?.dayKey ?? null,
      starredOnly: opts?.starredOnly ?? false,
      limit: opts?.limit ?? 60,
    }),
  replayFrames: (endDayKey?: string | null, rangeDays = 1, appId?: number | null) =>
    call<import('../types').SrFrameItem[]>('screen_record_replay_frames', {
      endDayKey: endDayKey ?? null,
      rangeDays,
      appId: appId ?? null,
    }),
  exportReplayGif: (relPaths: string[], fps = 8) =>
    call<string>('screen_record_export_replay_gif', { relPaths, fps }),
  deleteAppFrames: (appId: number) => call<number>('screen_record_delete_app_frames', { appId }),
  deleteFrame: (frameId: number) => call<boolean>('screen_record_delete_frame', { frameId }),
  readMemoryMd: () => call<string>('screen_record_memory_read'),
  writeMemoryMd: (content: string) => call<string>('screen_record_memory_write', { content }),
  listEvents: (dayKey?: string | null, windowMins = 15, forceRebuild = false) =>
    call<import('../types').SrEventItem[]>('screen_record_events_list', {
      dayKey: dayKey ?? null,
      windowMins,
      forceRebuild,
    }),
  standupMd: (dayKey?: string | null) => call<string>('screen_record_standup_md', { dayKey: dayKey ?? null }),
  askMemory: (question: string, dayKey?: string | null) =>
    call<import('../types').AskMemoryReply>('screen_record_ask_memory', {
      question,
      dayKey: dayKey ?? null,
    }),
  askMemoryStream: (
    params: { runId: string; question: string; dayKey?: string | null },
    onEvent: (e: import('../types').RecallStreamEvent) => void,
  ) => {
    const channel = new Channel<import('../types').RecallStreamEvent>();
    channel.onmessage = onEvent;
    return call<void>('screen_record_ask_memory_stream', {
      runId: params.runId,
      question: params.question,
      dayKey: params.dayKey ?? null,
      onEvent: channel,
    });
  },
  askMemoryCancel: (runId: string) => call<void>('screen_record_ask_memory_cancel', { runId }),
  islandState: () => call<import('../types').IslandScreenTimePayload | null>('screen_record_island_state'),
  islandDashboard: (
    mode: import('../types').IslandScreenTimeMode,
    anchorDayKey?: string | null,
    mondayFirst = true,
  ) =>
    call<import('../types').IslandScreenTimeDashboard>('screen_record_island_dashboard', {
      mode,
      anchorDayKey: anchorDayKey ?? null,
      mondayFirst,
    }),
  islandRest: (minutes = 15) => call<number>('screen_record_island_rest', { minutes }),
  islandEndRest: () => call<void>('screen_record_island_end_rest'),
  islandNotDrift: (matchKind: string, pattern: string, label: string) =>
    call<import('../types').SrRule>('screen_record_island_not_drift', { matchKind, pattern, label }),
  dndStatus: () => call<import('../types').IslandDndStatus>('screen_record_dnd_status'),
  reminderSnooze: (kind: string, minutes?: number) =>
    call<boolean>('screen_record_reminder_snooze', { kind, minutes: minutes ?? null }),
  reminderHistory: () => call<import('../types').ReminderHistoryEntry[]>('screen_record_reminder_history'),
  reminderClearHistory: () => call<void>('screen_record_reminder_clear_history'),
  reminderPreview: (key: string) =>
    call<import('../types').IslandHealthReminderPayload>('screen_record_reminder_preview', { key }),
  periodReport: (kind: import('../types').ReportPeriodKind, anchorDayKey?: string | null) =>
    call<import('../types').PeriodReportPayload>('screen_record_period_report', {
      kind,
      anchorDayKey: anchorDayKey ?? null,
    }),
  weeklyPromptStatus: () =>
    call<import('../types').WeeklyPromptStatus>('screen_record_weekly_prompt_status'),
  weeklyPromptDismiss: (weekMondayKey: string) =>
    call<void>('screen_record_weekly_prompt_dismiss', { weekMondayKey }),
  saveReportPng: (pngBytes: number[], defaultName: string) =>
    call<string | null>('screen_record_save_report_png', { pngBytes, defaultName }),
  copyReportPng: (pngBytes: number[]) =>
    call<void>('screen_record_copy_report_png', { pngBytes }),
  storageOverview: () => call<import('../types').StorageOverview>('screen_record_storage_overview'),
  updateMaintenance: (policy: import('../types').MaintenancePolicyInput) =>
    call<import('../types').MaintenanceSettingsView>('screen_record_maintenance_update', { policy }),
  previewMaintenance: (policy: import('../types').MaintenancePolicyInput) =>
    call<import('../types').MaintenancePreview>('screen_record_maintenance_preview', { policy }),
  runMaintenance: (policy: import('../types').MaintenancePolicyInput) =>
    call<import('../types').ScreenRecordMaintenanceRun>('screen_record_maintenance_run', { policy }),
  setCaptureDir: (dir: string | null, migrateExisting = false) =>
    call<import('../types').SetCaptureDirResult>('screen_record_set_capture_dir', {
      dir,
      migrateExisting,
    }),
  openFramesDir: () => call<void>('screen_record_open_frames_dir'),
  clearCache: (kind: 'temp' | 'exports' | 'icons' | 'thumbs') =>
    call<import('../types').ClearCacheResult>('screen_record_clear_cache', { kind }),
  recompressLegacyPreview: (keepStarred = true) =>
    call<import('../types').LegacyRecompressPreview>('screen_record_recompress_legacy_preview', {
      keepStarred,
    }),
  recompressLegacyStatus: () =>
    call<import('../types').LegacyRecompressStatus>('screen_record_recompress_legacy_status'),
  recompressLegacyStart: (keepStarred = true) =>
    call<import('../types').LegacyRecompressStatus>('screen_record_recompress_legacy_start', {
      keepStarred,
    }),
  recompressLegacyCancel: () =>
    call<import('../types').LegacyRecompressStatus>('screen_record_recompress_legacy_cancel'),
  toggleFrameStar: (frameId: number, starred: boolean) =>
    call<boolean>('screen_record_toggle_frame_star', { frameId, starred }),
  // ScreenMemo 底层动态分段与 AI 归纳
  dynamicsDay: (dayKey?: string | null, planFirst = true) =>
    call<import('../types').DynamicsDaySnapshot>('screen_record_dynamics_day', {
      dayKey: dayKey ?? null,
      planFirst,
    }),
  dynamicsPlan: (dayKey?: string | null) =>
    call<number>('screen_record_dynamics_plan', { dayKey: dayKey ?? null }),
  dynamicsRun: (opts?: { dayKey?: string | null; segmentIds?: number[] | null; rebuild?: boolean }) =>
    call<import('../types').DynamicsBatchStatus>('screen_record_dynamics_run', {
      dayKey: opts?.dayKey ?? null,
      segmentIds: opts?.segmentIds ?? null,
      rebuild: opts?.rebuild ?? false,
    }),
  dynamicsCancel: () => call<void>('screen_record_dynamics_cancel'),
  dynamicsDelete: (segmentId: number) =>
    call<boolean>('screen_record_dynamics_delete', { segmentId }),
  dynamicsForceMerge: (segmentId: number) =>
    call<number | null>('screen_record_dynamics_force_merge', { segmentId }),
  dynamicsFrames: (segmentId: number) =>
    call<import('../types').SrFrameItem[]>('screen_record_dynamics_frames', { segmentId }),
  // 屏幕记忆 AI 助手
  aiConversations: () => call<import('../types').SrAiConversation[]>('screen_record_ai_conversations'),
  aiCreateConversation: (opts?: { title?: string | null; scopeKind?: string | null; scopeDayKey?: string | null }) =>
    call<import('../types').SrAiConversation>('screen_record_ai_create_conversation', {
      title: opts?.title ?? null,
      scopeKind: opts?.scopeKind ?? null,
      scopeDayKey: opts?.scopeDayKey ?? null,
    }),
  aiRenameConversation: (convId: string, title: string) =>
    call<boolean>('screen_record_ai_rename_conversation', { convId, title }),
  aiDeleteConversation: (convId: string) =>
    call<boolean>('screen_record_ai_delete_conversation', { convId }),
  aiMessages: (convId: string) =>
    call<import('../types').SrAiMessage[]>('screen_record_ai_messages', { convId }),
  aiSend: (
    params: {
      convId: string;
      content: string;
      scopeKind?: 'day' | 'week' | 'all';
      scopeDayKey?: string | null;
      attachedSegmentId?: number | null;
      attachedFrameId?: number | null;
    },
    onEvent: (e: import('../types').SrAiStreamEvent) => void,
  ) => {
    const channel = new Channel<import('../types').SrAiStreamEvent>();
    channel.onmessage = onEvent;
    return call<void>('screen_record_ai_send', {
      convId: params.convId,
      content: params.content,
      scopeKind: params.scopeKind ?? 'day',
      scopeDayKey: params.scopeDayKey ?? null,
      attachedSegmentId: params.attachedSegmentId ?? null,
      attachedFrameId: params.attachedFrameId ?? null,
      onEvent: channel,
    });
  },
  aiCancel: (convId: string) => call<void>('screen_record_ai_cancel', { convId }),
  // Phase A：近 7 天规则重算 / 计划日程 CRUD / 截帧复制与一键记为便签
  reclassifyRecent: (days = 7) => call<number>('screen_record_reclassify_recent', { days }),
  upsertCalendarEvent: (input: import('../types').UpsertCalendarEventInput) =>
    call<import('../types').SrCalendarEvent>('screen_record_calendar_upsert', { input }),
  deleteCalendarEvent: (id: string) => call<boolean>('screen_record_calendar_delete', { id }),
  copyFrameImage: (frameId: number) => call<void>('screen_record_copy_frame_image', { frameId }),
  frameToNote: (frameId: number) => call<import('../types').NoteItem>('screen_record_frame_to_note', { frameId }),
  // LUCI 风格 Life 本地 Markdown 手记
  lifeOverview: (days = 30) => call<import('../types').LifeOverview>('screen_record_life_overview', { days }),
  lifeRead: (relPath: string) => call<import('../types').LifeFileContent>('screen_record_life_read', { relPath }),
  lifeWrite: (relPath: string, content: string) =>
    call<import('../types').LifeFileContent>('screen_record_life_write', { relPath, content }),
  lifeGenerate: (dayKey?: string | null) =>
    call<import('../types').LifeFileContent>('screen_record_life_generate', { dayKey: dayKey ?? null }),
  lifeOpenFolder: () => call<string>('screen_record_life_open_folder'),
  // 时脉（Pulse Timeline）多轨遥测与 categories.json
  pulseRange: (startMs: number, endMs: number, maxPoints = 640) =>
    call<import('../types').PulseRangeSnapshot>('screen_record_pulse_range', {
      startMs,
      endMs,
      maxPoints,
    }),
  pulseConfigGet: () => call<import('../types').PulseCollectConfig>('screen_record_pulse_config_get'),
  pulseConfigSet: (config: Partial<import('../types').PulseCollectConfig>) =>
    call<import('../types').PulseCollectConfig>('screen_record_pulse_config_set', { config }),
  pulseRetentionPreview: (retentionDays: number) =>
    call<import('../types').PulseRetentionPreview>('screen_record_pulse_retention_preview', {
      retentionDays,
    }),
  pulseCategoriesGet: () =>
    call<import('../types').PulseCategoriesDocument>('screen_record_pulse_categories_get'),
  pulseCategoriesSave: (rawJson: string) =>
    call<import('../types').PulseCategoriesDocument>('screen_record_pulse_categories_save', { rawJson }),
  pulseCategoriesReset: () =>
    call<import('../types').PulseCategoriesDocument>('screen_record_pulse_categories_reset'),
  pulseCategoriesOpenFile: () => call<void>('screen_record_pulse_categories_open_file'),
  // AI 可用性检测 / 自定义 OCR 重识别 / 动态脏卡片重置 / 自然语言手动补录
  aiHealthSnapshot: () => call<import('../types').SrAiHealthReport>('screen_record_ai_health_snapshot'),
  probeAi: (scope?: 'all' | 'chat' | 'moments' | 'ocr') =>
    call<import('../types').SrAiHealthReport>('screen_record_probe_ai', { scope: scope ?? 'all' }),
  probeProvider: (providerId: string) =>
    call<import('../types').ProviderProbeResult>('screen_record_probe_provider', { providerId }),
  ocrQueueStats: () => call<import('../types').OcrQueueStats>('screen_record_ocr_queue_stats'),
  enqueueDayOcrUpgrade: (dayKey?: string | null) =>
    call<number>('screen_record_enqueue_day_ocr_upgrade', { dayKey: dayKey ?? null }),
  reocrFrame: (opts: { frameId: number; engineOverride?: string | null; modelOverride?: string | null }) =>
    call<import('../types').ReocrFrameResult>('screen_record_reocr_frame', {
      frameId: opts.frameId,
      engineOverride: opts.engineOverride ?? null,
      modelOverride: opts.modelOverride ?? null,
    }),
  localOcrStatus: (dayKey?: string | null) =>
    call<import('../types').LocalOcrBackfillStatus>('screen_record_local_ocr_status', {
      dayKey: dayKey ?? null,
    }),
  localOcrBackfillStart: (opts?: {
    scope?: 'day' | 'all' | 'search';
    dayKey?: string | null;
    includeFailed?: boolean;
    limit?: number | null;
  }) =>
    call<import('../types').LocalOcrBackfillStatus>('screen_record_local_ocr_backfill_start', {
      scope: opts?.scope ?? 'day',
      dayKey: opts?.dayKey ?? null,
      includeFailed: opts?.includeFailed ?? false,
      limit: opts?.limit ?? null,
    }),
  localOcrBackfillCancel: () =>
    call<import('../types').LocalOcrBackfillStatus>('screen_record_local_ocr_backfill_cancel'),
  dynamicsResetMalformed: (dayKey?: string | null) =>
    call<number>('screen_record_dynamics_reset_malformed', { dayKey: dayKey ?? null }),
  listDayGaps: (dayKey?: string | null, minGapMins = 5) =>
    call<import('../types').DayGapItem[]>('screen_record_list_day_gaps', {
      dayKey: dayKey ?? null,
      minGapMins,
    }),
  parseManualBackfill: (opts: {
    dayKey?: string | null;
    prompt: string;
    hintStartMs?: number | null;
    hintEndMs?: number | null;
  }) =>
    call<import('../types').ParseBackfillResult>('screen_record_parse_manual_backfill', {
      dayKey: opts.dayKey ?? null,
      prompt: opts.prompt,
      hintStartMs: opts.hintStartMs ?? null,
      hintEndMs: opts.hintEndMs ?? null,
    }),
  applyManualBackfill: (
    entries: import('../types').ManualBackfillDraft[],
    conflictPolicy: 'fill_gaps_only' | 'keep_both' = 'fill_gaps_only',
  ) =>
    call<import('../types').ApplyBackfillResult>('screen_record_apply_manual_backfill', {
      entries,
      conflictPolicy,
    }),
  updateManualSession: (input: import('../types').UpdateManualSessionInput) =>
    call<boolean>('screen_record_update_manual_session', { input }),
  deleteManualSessions: (sessionIds: number[]) =>
    call<number>('screen_record_delete_manual_sessions', { sessionIds }),
};

