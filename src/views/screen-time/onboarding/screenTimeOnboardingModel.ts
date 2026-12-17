// 屏幕时间与记忆首次引导纯逻辑模型：
// - 动态裁剪步骤（仅统计应用时长时自动跳过「画质与频率」步骤，与便签引导保持一致）
// - 从当前设置初始化引导草稿，并在完成时生成原子设置补丁

import type { ScreenRecordSettings } from '@/lib/types';

export type ScreenTimeOnbStepId = 'welcome' | 'mode' | 'capture' | 'privacy' | 'tips';
export type ScreenTimeOnbMode = 'memory' | 'usage_only';
export type ScreenTimeOnbQuality = 'compact' | 'high' | 'lossless';

export interface ScreenTimeOnbDraft {
  mode: ScreenTimeOnbMode;
  qualityTier: ScreenTimeOnbQuality;
  captureIntervalSecs: number;
  idleOcrAfterSecs: number;
  skipPrivateWindows: boolean;
  autoRedactSensitive: boolean;
  allowAiAssistant: boolean;
  islandSync: boolean;
}

export const SCREEN_TIME_ONBOARDING_STORAGE_KEY = 'clipflow-screen-time-onboarding-v1';

export function hasCompletedScreenTimeOnboarding(): boolean {
  try {
    return localStorage.getItem(SCREEN_TIME_ONBOARDING_STORAGE_KEY) === 'done';
  } catch {
    return false;
  }
}

export function buildOnboardingSteps(mode: ScreenTimeOnbMode): ScreenTimeOnbStepId[] {
  return mode === 'usage_only'
    ? ['welcome', 'mode', 'privacy', 'tips']
    : ['welcome', 'mode', 'capture', 'privacy', 'tips'];
}

export function createInitialOnboardingDraft(
  sr: Partial<ScreenRecordSettings> | null | undefined,
  options?: { isReplay?: boolean },
): ScreenTimeOnbDraft {
  const qualityTier: ScreenTimeOnbQuality =
    sr?.imageQualityTier === 'high' || sr?.imageQualityTier === 'lossless'
      ? sr.imageQualityTier
      : 'compact';

  const rawInterval = sr?.captureIntervalSecs;
  const captureIntervalSecs =
    typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval > 0
      ? rawInterval
      : 5;

  const rawIdleOcr = sr?.idleOcrAfterSecs;
  const idleOcrAfterSecs =
    typeof rawIdleOcr === 'number' && Number.isFinite(rawIdleOcr) && rawIdleOcr >= 0
      ? rawIdleOcr
      : 120;

  // 首次引导默认推荐「时长 + 画面记忆」，让用户完整看到画质/间隔/空闲识字与隐私选项（点「跳过」则不改设置）；
  // 从设置里重播引导时则忠实回显当前真实开关状态。
  const mode: ScreenTimeOnbMode =
    options?.isReplay && sr?.captureEnabled === false ? 'usage_only' : 'memory';

  return {
    mode,
    qualityTier,
    captureIntervalSecs,
    idleOcrAfterSecs,
    skipPrivateWindows: sr?.skipPrivateWindows ?? true,
    autoRedactSensitive: sr?.autoRedactSensitive ?? true,
    allowAiAssistant: sr?.allowAiAssistant ?? false,
    islandSync: sr?.islandSync ?? true,
  };
}

export function applyOnboardingDraftToSettings(
  target: ScreenRecordSettings,
  draft: ScreenTimeOnbDraft,
): void {
  target.enabled = true;
  target.captureEnabled = draft.mode === 'memory';
  if (draft.mode === 'memory') {
    target.imageQualityTier = draft.qualityTier;
    target.imageFormat = 'webp';
    target.targetSizeEnabled = false;
    target.captureIntervalSecs = draft.captureIntervalSecs;
    target.idleOcrAfterSecs = draft.idleOcrAfterSecs;
  }
  target.skipPrivateWindows = draft.skipPrivateWindows;
  target.autoRedactSensitive = draft.autoRedactSensitive;
  target.allowAiAssistant = draft.allowAiAssistant;
  target.islandSync = draft.islandSync;
}
