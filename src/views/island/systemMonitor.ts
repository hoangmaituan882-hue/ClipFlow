import type { IslandSystemSnapshot } from '@/lib/types';

export interface CpuSample {
  at: number;
  value: number;
}

export function appendCpuSample(
  history: CpuSample[] | null,
  snap: Pick<IslandSystemSnapshot, 'cpuPct' | 'netDownBps' | 'netUpBps'>,
  at: number,
): CpuSample[] {
  if (!history && snap.cpuPct === 0 && snap.netDownBps === 0 && snap.netUpBps === 0) return [];
  if (!Number.isFinite(snap.cpuPct) || !Number.isFinite(at)) return [];
  const previous = history?.at(-1);
  const sample = { at, value: Math.max(0, Math.min(100, snap.cpuPct)) };
  if (!history || !previous || at - previous.at > 3000 || at <= previous.at) return [sample];
  return [...history.filter((point) => at - point.at <= 30_000).slice(-59), sample];
}

export function cpuTrace(history: CpuSample[]) {
  const first = history[0];
  const last = history.at(-1);
  if (!first || !last) return [];
  const span = last.at - first.at;
  return history.map((sample) => ({
    ...sample,
    x: span > 0 ? ((sample.at - first.at) / span) * 100 : 100,
    y: 100 - sample.value,
  }));
}

export function nearestCpuPoint(points: ReturnType<typeof cpuTrace>, position: number) {
  const first = points[0];
  if (!first) return undefined;
  return points.reduce((nearest, point) =>
    Math.abs(point.x - position) < Math.abs(nearest.x - position) ? point : nearest, first);
}
