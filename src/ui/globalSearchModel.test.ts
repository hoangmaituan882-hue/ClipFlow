import { describe, expect, it } from 'vitest';

import {
  maskOtpPreview,
  scopeQueryLimit,
  splitHighlightParts,
  stripMarkdownPreview,
} from './globalSearchModel';

describe('globalSearchModel', () => {
  it('strips markdown formatting from note bodies into clean single-line previews', () => {
    const md = '# 周五待办\n- [ ] 完成 **WebP** 压缩\n- [x] 检查 [文档](https://example.com)\n![截图](a.png)\n> 引用内容';
    expect(stripMarkdownPreview(md, 120)).toBe('周五待办 完成 WebP 压缩 检查 文档 [截图] 引用内容');
    expect(stripMarkdownPreview('   ', 40)).toBe('');
    expect(stripMarkdownPreview('abcdefghij', 5)).toBe('abcde…');
  });

  it('masks OTP clipboard previews only when otpMask is enabled', () => {
    expect(maskOtpPreview('482910', true)).toBe('••••••');
    expect(maskOtpPreview('482910', false)).toBe('482910');
    expect(maskOtpPreview('12', true)).toBe('••••');
    expect(maskOtpPreview('', true)).toBe('');
  });

  it('splits highlight matches safely across multiple case-insensitive terms', () => {
    const parts = splitHighlightParts('VS Code — screen_record/thumbs.rs', 'code thumbs');
    expect(parts).toEqual([
      { text: 'VS ', hit: false },
      { text: 'Code', hit: true },
      { text: ' — screen_record/', hit: false },
      { text: 'thumbs', hit: true },
      { text: '.rs', hit: false },
    ]);
    // 特殊正则字符不能抛错
    expect(splitHighlightParts('price is $100 (USD)', '$100 (usd)')).toEqual([
      { text: 'price is ', hit: false },
      { text: '$100', hit: true },
      { text: ' ', hit: false },
      { text: '(USD)', hit: true },
    ]);
  });

  it('expands query limit for focused single category while keeping live counts for others', () => {
    expect(scopeQueryLimit('all', 'screen', true)).toBe(6);
    expect(scopeQueryLimit('all', 'screen', false)).toBe(4);
    expect(scopeQueryLimit('screen', 'screen', true)).toBe(16);
    expect(scopeQueryLimit('screen', 'screen', false)).toBe(10);
    expect(scopeQueryLimit('screen', 'clipboard', true)).toBe(6);
  });
});
