export type NoteText = { title: string; body: string };

function changedRange(base: string, value: string) {
  let start = 0;
  while (start < base.length && base[start] === value[start]) start++;
  let suffix = 0;
  while (suffix < Math.min(base.length, value.length) - start &&
    base[base.length - 1 - suffix] === value[value.length - 1 - suffix]) suffix++;
  return { start, end: base.length - suffix, text: value.slice(start, value.length - suffix) };
}

function mergeText(base: string, local: string, remote: string) {
  if (local === remote || remote === base) return local;
  if (local === base) return remote;
  const a = changedRange(base, local);
  const b = changedRange(base, remote);
  const [left, right] = a.start <= b.start ? [a, b] : [b, a];
  if (left.start === right.start || left.end > right.start) return null;
  return base.slice(0, left.start) + left.text + base.slice(left.end, right.start) +
    right.text + base.slice(right.end);
}

// Overlapping edits are deliberately left for recovery, never resolved by last writer wins.
export function mergeNoteText(base: NoteText, local: NoteText, remote: NoteText): NoteText | null {
  const title = mergeText(base.title, local.title, remote.title);
  const body = mergeText(base.body, local.body, remote.body);
  return title === null || body === null ? null : { title, body };
}
