import { describe, expect, it } from 'vitest';

import {
  hasChineseBreaks,
  injectBudouXHeadingBreaks,
  splitChineseHeading,
  zhHeadingProps,
} from './typography';

describe('BudouX Chinese heading word breaks', () => {
  it('splits Simplified Chinese headings on natural word boundaries', () => {
    const chunks = splitChineseHeading('剪贴板历史与智能整理');
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe('剪贴板历史与智能整理');
    expect(hasChineseBreaks('剪贴板历史与智能整理')).toBe(true);
    expect(zhHeadingProps('剪贴板历史与智能整理')).toEqual({ 'data-zh-breaks': 'true' });
  });

  it('never enables keep-all data attribute on English-only or single-chunk headings', () => {
    expect(splitChineseHeading('Clipboard History')).toEqual(['Clipboard History']);
    expect(hasChineseBreaks('Clipboard History')).toBe(false);
    expect(zhHeadingProps('Clipboard History')).toEqual({});

    expect(hasChineseBreaks('设置')).toBe(false);
    expect(zhHeadingProps('设置')).toEqual({});
  });

  it('injects <wbr> and data-zh-breaks only into Chinese h1-h3 markdown headings, skipping inline code', () => {
    const html = '<h2>如何配置 <code>API_KEY</code> 与翻译服务</h2><p>这是一段正文不应插入断点。</p>';
    const out = injectBudouXHeadingBreaks(html);
    expect(out).toContain('<h2 data-zh-breaks="true">');
    expect(out).toContain('<wbr>');
    expect(out).toContain('<code>API_KEY</code>');
    expect(out).toContain('<p>这是一段正文不应插入断点。</p>');
    // English heading stays untouched
    expect(injectBudouXHeadingBreaks('<h2>Quick Start Guide</h2>')).toBe('<h2>Quick Start Guide</h2>');
  });
});
