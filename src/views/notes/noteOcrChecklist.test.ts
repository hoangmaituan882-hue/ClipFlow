import { describe, expect, it } from 'vitest';
import { formatOcrChecklistMarkdown, parseOcrLinesToTodos } from './noteOcrChecklist';

describe('noteOcrChecklist', () => {
  it('cleans bullets, numbering and checkbox glyphs from OCR lines', () => {
    const raw = [
      '1. 买饺子皮',
      '2、准备葱姜蒜',
      '• 买酱油和醋',
      '☑ 已清洗菜板',
      '☐ 煮开水',
      '',
      '① 装盘开吃',
    ].join('\n');

    const items = parseOcrLinesToTodos(raw);
    expect(items).toEqual([
      { text: '买饺子皮', checked: false },
      { text: '准备葱姜蒜', checked: false },
      { text: '买酱油和醋', checked: false },
      { text: '已清洗菜板', checked: true },
      { text: '煮开水', checked: false },
      { text: '装盘开吃', checked: false },
    ]);

    const md = formatOcrChecklistMarkdown(
      items.map((it, idx) => ({ ...it, selected: idx !== 3 })),
    );
    expect(md).toBe(
      ['- [ ] 买饺子皮', '- [ ] 准备葱姜蒜', '- [ ] 买酱油和醋', '- [ ] 煮开水', '- [ ] 装盘开吃'].join(
        '\n',
      ),
    );
  });
});
