import { describe, expect, it } from 'vitest';

import {
  buildOcrTrustBadge,
  formatManualCategoryLabel,
  formatOcrEngineLabel,
  looksLikeBackfillIntent,
} from './aiOcrModel';

describe('aiOcrModel', () => {
  it('maps SiliconFlow high-confidence and degraded system OCR badges accurately', () => {
    const sf = buildOcrTrustBadge(
      {
        ocrText: 'ClipFlow 设置页',
        ocrEngine: 'siliconflow:deepseek-ai/DeepSeek-OCR',
        ocrConfidence: 0.96,
        ocrDegraded: false,
      },
      true,
    );
    expect(sf.level).toBe('high');
    expect(sf.pct).toBe(96);
    expect(sf.engineLabel).toBe('硅基流动 · DeepSeek-OCR');
    expect(sf.summary).toContain('高可信 96%');

    const degraded = buildOcrTrustBadge(
      {
        ocrText: '设\n置',
        ocrEngine: 'system',
        ocrConfidence: 0.56,
        ocrDegraded: true,
      },
      true,
    );
    expect(degraded.level).toBe('low');
    expect(degraded.summary).toContain('已降级');

    const empty = buildOcrTrustBadge({ ocrText: '  ', ocrEngine: 'system', ocrConfidence: null }, true);
    expect(empty.level).toBe('none');
    expect(empty.pct).toBeNull();
  });

  it('keeps manual category labels clean without prefixing 手动', () => {
    expect(formatManualCategoryLabel('sleep', 'away', true)).toBe('睡觉 / 午休');
    expect(formatManualCategoryLabel('phone', 'distract', true)).toBe('玩手机');
    expect(formatManualCategoryLabel('做饭', 'away', true)).toBe('做饭');
    expect(formatManualCategoryLabel(null, 'flow', true)).toBe('深度');
    expect(formatManualCategoryLabel('sleep', 'away', true)).not.toContain('手动');
    expect(formatOcrEngineLabel('custom_vlm:ollama/qwen2.5vl', true)).toBe('视觉模型 · qwen2.5vl');
  });

  it('detects natural-language backfill intents while ignoring normal recall questions', () => {
    expect(looksLikeBackfillIntent('今天 12:30 到 14:00 我在睡觉，14:00 到 14:30 玩手机')).toBe(true);
    expect(looksLikeBackfillIntent('帮我把中午那段空白记成午睡')).toBe(true);
    expect(looksLikeBackfillIntent('刚才半小时在吃饭')).toBe(true);
    expect(looksLikeBackfillIntent('我今天下午几点在看代码？')).toBe(false);
    expect(looksLikeBackfillIntent('总结今天的工作重点')).toBe(false);
  });
});
