// 屏幕时间 AI 可用性、OCR 可信度分级与自然语言补录纯视图模型。
// 遵循 Apple macOS HIG：平实克制用语，归类与来源（「手动」备注）清晰分离。

import type { ScreenStage } from '@/lib/types';

export type ConfidenceLevel = 'high' | 'medium' | 'low' | 'none';

export interface OcrTrustBadge {
  level: ConfidenceLevel;
  pct: number | null;
  engineLabel: string;
  tierLabel: string;
  summary: string;
  degraded: boolean;
}

export function formatOcrEngineLabel(engineId: string | undefined | null, isZh: boolean): string {
  const raw = (engineId ?? '').trim();
  if (!raw || raw === 'system') return isZh ? '系统 OCR' : 'System OCR';
  if (raw.startsWith('siliconflow:')) {
    const model = raw.slice('siliconflow:'.length).split('/').pop() || 'DeepSeek-OCR';
    return isZh ? `硅基流动 · ${model}` : `SiliconFlow · ${model}`;
  }
  if (raw === 'siliconflow') return isZh ? '硅基流动 OCR' : 'SiliconFlow OCR';
  if (raw.startsWith('custom_vlm:')) {
    const model = raw.slice('custom_vlm:'.length).split('/').pop() || 'VLM';
    return isZh ? `视觉模型 · ${model}` : `Vision · ${model}`;
  }
  if (raw === 'custom_vlm') return isZh ? '自定义视觉 OCR' : 'Custom Vision OCR';
  if (raw === 'paddle') return 'PaddleOCR';
  if (raw === 'rapid') return 'RapidOCR';
  return raw;
}

export function buildOcrTrustBadge(
  opts: {
    ocrText?: string | null;
    ocrEngine?: string | null;
    ocrConfidence?: number | null;
    ocrDegraded?: boolean;
  },
  isZh: boolean,
): OcrTrustBadge {
  const hasText = Boolean(opts.ocrText?.trim());
  const engineLabel = formatOcrEngineLabel(opts.ocrEngine, isZh);
  const degraded = Boolean(opts.ocrDegraded);
  if (!hasText || opts.ocrConfidence === null || opts.ocrConfidence === undefined) {
    return {
      level: 'none',
      pct: null,
      engineLabel,
      tierLabel: isZh ? '无文字' : 'No text',
      summary: hasText ? engineLabel : isZh ? '无文字' : 'No text',
      degraded,
    };
  }
  const clamped = Math.max(0, Math.min(1, opts.ocrConfidence));
  const pct = Math.round(clamped * 100);
  const level: ConfidenceLevel = degraded || clamped < 0.65 ? 'low' : clamped >= 0.85 ? 'high' : 'medium';
  const tierLabel =
    level === 'high'
      ? isZh
        ? '高可信'
        : 'High'
      : level === 'medium'
        ? isZh
          ? '中可信'
          : 'Medium'
        : isZh
          ? '低可信'
          : 'Low';
  const suffix = degraded ? (isZh ? '（已降级）' : ' (fallback)') : '';
  return {
    level,
    pct,
    engineLabel,
    tierLabel,
    summary: `${tierLabel} ${pct}% · ${engineLabel}${suffix}`,
    degraded,
  };
}

export interface ManualCategoryOption {
  tag: string;
  labelZh: string;
  labelEn: string;
  defaultStage: ScreenStage;
}

/** 离线与生活活动分类（直接并入现有分类或作为新活动分类展示，绝不加「手动 ·」前缀）。 */
export const MANUAL_CATEGORY_PRESETS: ManualCategoryOption[] = [
  { tag: 'sleep', labelZh: '睡觉 / 午休', labelEn: 'Sleep / Nap', defaultStage: 'away' },
  { tag: 'phone', labelZh: '玩手机', labelEn: 'Phone', defaultStage: 'distract' },
  { tag: 'rest', labelZh: '休息 / 用餐', labelEn: 'Rest / Meal', defaultStage: 'away' },
  { tag: 'meeting', labelZh: '线下会议', labelEn: 'Meeting', defaultStage: 'create' },
  { tag: 'study', labelZh: '阅读学习', labelEn: 'Reading / Study', defaultStage: 'flow' },
  { tag: 'exercise', labelZh: '运动 / 出行', labelEn: 'Exercise / Out', defaultStage: 'away' },
];

export function formatManualCategoryLabel(
  tag: string | null | undefined,
  stage: ScreenStage,
  isZh: boolean,
): string {
  const clean = (tag ?? '').trim();
  if (clean) {
    const preset = MANUAL_CATEGORY_PRESETS.find((p) => p.tag === clean.toLowerCase());
    if (preset) return isZh ? preset.labelZh : preset.labelEn;
    return clean;
  }
  switch (stage) {
    case 'flow':
      return isZh ? '深度' : 'Focus';
    case 'create':
      return isZh ? '工作' : 'Work';
    case 'browse':
      return isZh ? '浏览' : 'Browse';
    case 'distract':
      return isZh ? '娱乐' : 'Leisure';
    case 'away':
      return isZh ? '休息离开' : 'Away';
  }
}

export const SILICONFLOW_OCR_PRESETS: { id: string; labelZh: string; labelEn: string }[] = [
  { id: 'deepseek-ai/DeepSeek-OCR', labelZh: 'DeepSeek-OCR（推荐 · 高可信）', labelEn: 'DeepSeek-OCR (Recommended)' },
  { id: 'PaddlePaddle/PaddleOCR-VL-1.5', labelZh: 'PaddleOCR-VL-1.5（中文版面强）', labelEn: 'PaddleOCR-VL-1.5' },
  { id: 'zai-org/GLM-OCR', labelZh: 'GLM-OCR（轻快均衡）', labelEn: 'GLM-OCR (Fast)' },
  { id: 'Qwen/Qwen2.5-VL-72B-Instruct', labelZh: 'Qwen2.5-VL-72B（通用视觉）', labelEn: 'Qwen2.5-VL-72B' },
];

/** 判断 AI 助手输入是否属于「用自然语言补充空白/离线时段」的直接意图。 */
export function looksLikeBackfillIntent(input: string): boolean {
  const t = input.trim();
  if (t.length < 4) return false;
  const hasExplicitAction = /(补充|补录|补上|记成|记为|记一下|记录成|填一下|填上|帮我记|帮我补|add .* to timeline|log .* gap|backfill)/i.test(t);
  if (hasExplicitAction) return true;

  // 排除明显提问或查询/汇总请求
  if (/[？?]$/.test(t)) return false;
  if (/^(什么时候|几点|查|找|搜|总结|汇总|分析|写一份|生成|列出|帮我查|帮我找)/.test(t)) return false;
  if (/(什么|哪些|多少|为什么|怎么|有没有|在哪)/.test(t)) return false;

  const hasTimeHint = /(\d{1,2}[:：]\d{2}|\d{1,2}\s*[点时]|半小时|\d+\s*(分钟|小时)|中午|下午|上午|刚才|那段空白|这段空白)/i.test(t);
  const hasOfflineActivity = /(睡觉|午睡|小睡|睡午觉|玩手机|刷手机|刷抖音|吃饭|午饭|晚饭|开会|白板|看书|运动|散步|健身|休息|出门)/i.test(t);
  return hasTimeHint && hasOfflineActivity;
}
