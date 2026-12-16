export interface OcrChecklistCandidate {
  text: string;
  checked: boolean;
}

const CHECKED_PREFIX_RE = /^(?:[-*+•·▪]\s*)?(?:\[[xX✓✔]\]|[☑■✔✓])\s*/;
const UNCHECKED_PREFIX_RE =
  /^(?:(?:[-*+•·▪◦‣]\s*)|(?:\[[ ]\]\s*)|(?:[☐□○◯]\s*)|(?:\d{1,3}[.、)）]\s*)|(?:[①-⑳]\s*)|(?:\(\d{1,3}\)\s*))+/;

/** 清洗 OCR 识别出的项目符号、编号与复选符号，转为干净的便签清单候选条目。 */
export function parseOcrLinesToTodos(rawText: string): OcrChecklistCandidate[] {
  const out: OcrChecklistCandidate[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let checked = false;
    let text = trimmed;
    if (CHECKED_PREFIX_RE.test(text)) {
      checked = true;
      text = text.replace(CHECKED_PREFIX_RE, '').trim();
    } else {
      text = text.replace(UNCHECKED_PREFIX_RE, '').trim();
    }
    if (!text) continue;
    out.push({ text, checked });
  }
  return out;
}

export function formatOcrChecklistMarkdown(
  items: Array<{ text: string; selected: boolean; checked?: boolean }>,
): string {
  return items
    .filter((it) => it.selected && it.text.trim().length > 0)
    .map((it) => `- [${it.checked ? 'x' : ' '}] ${it.text.trim()}`)
    .join('\n');
}
