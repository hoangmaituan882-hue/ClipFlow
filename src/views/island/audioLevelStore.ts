// 灵动岛音频峰值直通总线：绕开根组件 React state，让声波柱组件以 DOM ref 直接写入 scaleY，
// 播放音乐时将 IslandView 整树重渲染从 25Hz 彻底降为 0Hz。

import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import type { IslandAudioLevelPayload } from '@/lib/types';

export interface AudioLevelFrame {
  peak: number;
  phase: number;
}

type Subscriber = (frame: AudioLevelFrame) => void;

let smoothedPeak = 0;
let wavePhase = 0;
const subscribers = new Set<Subscriber>();
let unlistenFn: (() => void) | null = null;
let attachPending = false;
let attachGeneration = 0;

function ensureAttached() {
  if (unlistenFn || attachPending || !isTauri()) return;
  attachPending = true;
  const gen = ++attachGeneration;
  void listen<IslandAudioLevelPayload>('island-audio-level', (ev) => {
    const p = ev.payload?.peak ?? 0;
    smoothedPeak = smoothedPeak * 0.35 + p * 0.65;
    wavePhase = (wavePhase + 1) % 6283;
    const frame: AudioLevelFrame = { peak: smoothedPeak, phase: wavePhase };
    subscribers.forEach((fn) => fn(frame));
  })
    .then((un) => {
      attachPending = false;
      if (gen !== attachGeneration || subscribers.size === 0) {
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
  if (subscribers.size > 0) return;
  attachGeneration++;
  attachPending = false;
  if (unlistenFn) {
    unlistenFn();
    unlistenFn = null;
  }
  smoothedPeak = 0;
}

export function subscribeAudioLevel(fn: Subscriber): () => void {
  subscribers.add(fn);
  ensureAttached();
  return () => {
    subscribers.delete(fn);
    detachIfUnused();
  };
}

export function resetAudioLevel() {
  smoothedPeak = 0;
  const frame: AudioLevelFrame = { peak: 0, phase: wavePhase };
  subscribers.forEach((fn) => fn(frame));
}

export function getLatestAudioLevel(): AudioLevelFrame {
  return { peak: smoothedPeak, phase: wavePhase };
}
