// 按应用分轨混音器实时电平总线：绕开 React state，直接通过 DOM ref 驱动每个应用行的 3 柱微型声波，
// 打开混音子页实时跳动时保持 0Hz React 整树重渲染；退订后自动卸载 Tauri 监听器。

import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import type { MixerPeaksPayload } from '@/lib/types';

export interface AppPeakFrame {
  peak: number;
  active: boolean;
  phase: number;
}

type PeakSubscriber = (frame: AppPeakFrame) => void;
type ChangeSubscriber = () => void;

const appSubscribers = new Map<string, Set<PeakSubscriber>>();
const changeSubscribers = new Set<ChangeSubscriber>();
const smoothedByApp = new Map<string, { peak: number; active: boolean }>();
let wavePhase = 0;
let unlistenFn: (() => void) | null = null;
let attachPending = false;
let attachGeneration = 0;

function totalSubscribers(): number {
  let count = changeSubscribers.size;
  appSubscribers.forEach((set) => {
    count += set.size;
  });
  return count;
}

function ensureAttached() {
  if (unlistenFn || attachPending || !isTauri()) return;
  attachPending = true;
  const gen = ++attachGeneration;
  void listen<MixerPeaksPayload>('island-mixer-peaks', (ev) => {
    const payload = ev.payload;
    if (!payload) return;
    wavePhase = (wavePhase + 1) % 6283;
    const seen = new Set<string>();
    for (const item of payload.peaks) {
      seen.add(item.appId);
      const prev = smoothedByApp.get(item.appId);
      const smoothed = (prev?.peak ?? 0) * 0.34 + item.peak * 0.66;
      const next = { peak: smoothed < 0.004 ? 0 : smoothed, active: item.active };
      smoothedByApp.set(item.appId, next);
      const subs = appSubscribers.get(item.appId);
      if (subs) {
        const frame: AppPeakFrame = { peak: next.peak, active: next.active, phase: wavePhase };
        subs.forEach((fn) => fn(frame));
      }
    }
    // 未出现在本次列表中的订阅行平滑归零
    appSubscribers.forEach((subs, appId) => {
      if (seen.has(appId)) return;
      const prev = smoothedByApp.get(appId);
      if (prev && (prev.peak > 0 || prev.active)) {
        smoothedByApp.set(appId, { peak: 0, active: false });
        subs.forEach((fn) => fn({ peak: 0, active: false, phase: wavePhase }));
      }
    });
    if (payload.sessionsChanged) {
      changeSubscribers.forEach((fn) => fn());
    }
  })
    .then((un) => {
      attachPending = false;
      if (gen !== attachGeneration || totalSubscribers() === 0) {
        un();
      } else {
        unlistenFn = un;
      }
    })
    .catch(() => {
      attachPending = false;
    });
}

function detachIfUnused() {
  if (totalSubscribers() > 0) return;
  attachGeneration++;
  attachPending = false;
  if (unlistenFn) {
    unlistenFn();
    unlistenFn = null;
  }
  smoothedByApp.clear();
}

export function subscribeMixerPeak(appId: string, fn: PeakSubscriber): () => void {
  let set = appSubscribers.get(appId);
  if (!set) {
    set = new Set();
    appSubscribers.set(appId, set);
  }
  set.add(fn);
  ensureAttached();
  return () => {
    const cur = appSubscribers.get(appId);
    if (cur) {
      cur.delete(fn);
      if (cur.size === 0) appSubscribers.delete(appId);
    }
    detachIfUnused();
  };
}

export function subscribeMixerSessionChange(fn: ChangeSubscriber): () => void {
  changeSubscribers.add(fn);
  ensureAttached();
  return () => {
    changeSubscribers.delete(fn);
    detachIfUnused();
  };
}

export function getLatestMixerPeak(appId: string): AppPeakFrame {
  const cur = smoothedByApp.get(appId);
  return { peak: cur?.peak ?? 0, active: cur?.active ?? false, phase: wavePhase };
}
