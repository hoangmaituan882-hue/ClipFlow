// 专注计时器与小工具快捷动作独立 IPC 封装（禁止桶引入，参数名与 Rust commands/focus.rs 严格一致）。

import type {
  FocusCategory,
  FocusCategoryInput,
  FocusCategoryRule,
  FocusCategoryRuleInput,
  FocusFinishResult,
  FocusInsightsReport,
  FocusRecentPreset,
  FocusReviewReport,
  FocusSessionSummary,
  FocusStartInput,
  FocusTimerSnapshot,
  ToolLaunchActionId,
} from '../types/focus';
import { call } from './transport';

export const focus = {
  snapshot: () => call<FocusTimerSnapshot>('focus_snapshot'),
  listCategories: () => call<FocusCategory[]>('focus_categories_list'),
  saveCategory: (input: FocusCategoryInput) =>
    call<FocusCategory>('focus_category_save', { input }),
  deleteCategory: (
    id: string,
    mode?: 'archive' | 'delete' | 'merge',
    mergeInto?: string | null,
  ) =>
    call<void>('focus_category_delete', {
      id,
      mode: mode ?? null,
      mergeInto: mergeInto ?? null,
    }),
  listRules: (categoryId: string) =>
    call<FocusCategoryRule[]>('focus_category_rules_list', { categoryId }),
  saveRule: (input: FocusCategoryRuleInput) =>
    call<FocusCategoryRule>('focus_category_rule_save', { input }),
  deleteRule: (id: number) => call<void>('focus_category_rule_delete', { id }),
  start: (input: FocusStartInput) => call<FocusTimerSnapshot>('focus_start', { input }),
  pause: () => call<FocusTimerSnapshot>('focus_pause'),
  resume: () => call<FocusTimerSnapshot>('focus_resume'),
  extend: (addMs: number) =>
    call<FocusTimerSnapshot>('focus_extend', { deltaMs: addMs }),
  finish: (abandon?: boolean) =>
    call<FocusFinishResult>('focus_finish', { discard: abandon ?? null }),
  undoAutoPause: (
    sessionId: string,
    undoToken: string,
    scope?: 'retro_only' | 'full_span',
  ) =>
    call<FocusTimerSnapshot>('focus_undo_auto_pause', {
      sessionId,
      undoToken,
      scope: scope ?? null,
    }),
  reclassifySpan: (sessionId: string, spanId: number, toRunning: boolean) =>
    call<FocusReviewReport>('focus_reclassify_span', {
      sessionId,
      spanId,
      kind: toRunning ? 'running' : 'manual_pause',
    }),
  markAppAligned: (
    sessionId: string,
    categoryId: string | null,
    matchKind: string,
    pattern: string,
    scope: 'session' | 'subcategory' | 'category',
  ) =>
    call<FocusReviewReport>('focus_mark_app_aligned', {
      sessionId,
      categoryId,
      matchKind,
      pattern,
      scope,
    }),
  sessionReview: (sessionId: string) =>
    call<FocusReviewReport>('focus_session_review', { sessionId }),
  recentSessions: (opts?: {
    limit?: number;
    categoryId?: string | null;
  }) =>
    call<FocusSessionSummary[]>('focus_sessions_recent', {
      limit: opts?.limit ?? null,
      categoryId: opts?.categoryId ?? null,
    }),
  recentPresets: (limit?: number) =>
    call<FocusRecentPreset[]>('focus_recent_presets', { limit: limit ?? null }),
  toggleWidgetPopout: () => call<FocusTimerSnapshot>('focus_toggle_widget_popout'),
  insights: (opts?: { days?: number | null; categoryId?: string | null }) =>
    call<FocusInsightsReport>('focus_insights', {
      days: opts?.days ?? null,
      categoryId: opts?.categoryId ?? null,
    }),
  launchToolAction: (id: ToolLaunchActionId) => call<void>('tool_launch_action', { id }),
};
