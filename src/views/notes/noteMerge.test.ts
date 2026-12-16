import { describe, expect, it } from 'vitest';

import { mergeNoteText } from './noteMerge';
import { previewLines } from './notePreviewModel';
import { extractNoteTriggerSpecs } from './noteTriggers';

describe('concurrent note editing', () => {
  const base = { title: 'shopping', body: '- [ ] milk\n- [ ] tea' };
  const remote = { ...base, body: '- [x] milk\n- [ ] tea' };

  it('combines typing with a concurrent checkbox change in either order', () => {
    const local = { title: 'today', body: base.body + '\nfruit' };
    const result = { title: 'today', body: remote.body + '\nfruit' };
    expect(mergeNoteText(base, local, remote)).toEqual(result);
    expect(mergeNoteText(base, remote, local)).toEqual(result);
  });

  it('rejects conflicting text and does not duplicate identical edits', () => {
    expect(mergeNoteText(base, { ...base, title: 'a' }, { ...base, title: 'b' })).toBeNull();
    expect(mergeNoteText(base, remote, remote)).toEqual(remote);
  });

  it('retains the original indexes after filtering attachments', () => {
    const body = '![](clipflow-note://notes/a.png)\r\n[voice](clipflow-audio://notes/a.wav)\r\n\n- [ ] a\nb [ ] c [x] d';
    const tasks = previewLines(body, 4).filter((row) => row.kind === 'todo');
    expect(tasks.map((row) => [row.lineIndex, row.inlineIndex, row.checked])).toEqual([
      [3, undefined, false], [4, 0, false], [4, 1, true],
    ]);
  });

  it('keeps reminder identity after checking an earlier duplicate', () => {
    const first = '- [ ] tea @15min\n- [ ] cake @15min';
    const specs = extractNoteTriggerSpecs(first, []);
    const after = extractNoteTriggerSpecs(first.replace('[ ]', '[x]'), []);
    expect(after).toHaveLength(1);
    expect(after[0]?.tokenKey).toBe(specs[1]?.tokenKey);
    expect(extractNoteTriggerSpecs('food [x] tea @15min [ ] cake @30min', [])).toHaveLength(1);
  });
});
