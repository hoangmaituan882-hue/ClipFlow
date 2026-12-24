// 灵动岛系统遥测与音频/唤醒快捷开关控制器（CPU 历史采样、音量、麦克风静音、防休眠）。

import { useCallback, useEffect, useState } from 'react';

import { useEvent } from '@/lib/events';
import { island } from '@/lib/ipc/workspace';
import type { IslandControlsSnapshot, IslandSystemSnapshot, IslandTickerSlotId, IslandVolumePayload } from '@/lib/types';

import { appendCpuSample, type CpuSample } from '../systemMonitor';

export interface UseIslandSystemTelemetryOptions {
  sysVisible: boolean;
  isTickerMode: boolean;
  tickerItems: IslandTickerSlotId[];
  suppressVolUntilRef: React.MutableRefObject<number>;
  onVolumeEvent?: (data: IslandVolumePayload) => void;
}

export function useIslandSystemTelemetry({
  sysVisible,
  isTickerMode,
  tickerItems,
  suppressVolUntilRef,
  onVolumeEvent,
}: UseIslandSystemTelemetryOptions) {
  const [sysSnap, setSysSnap] = useState<IslandSystemSnapshot | null>(null);
  const [cpuHistory, setCpuHistory] = useState<CpuSample[] | null>(null);
  const [micMuted, setMicMuted] = useState<boolean | null>(null);
  const [keepAwake, setKeepAwake] = useState(false);

  useEffect(() => {
    void island
      .systemGet()
      .then((snap) => {
        setSysSnap(snap);
        setMicMuted(snap.micMuted);
        setKeepAwake(snap.keepAwake);
      })
      .catch(() => undefined);
  }, []);

  useEvent('island-volume', (data) => {
    setSysSnap((s) => (s ? { ...s, volume: data.level, muted: data.muted } : s));
    onVolumeEvent?.(data);
  });

  // 循环模式勾选 system 槽时仅低频 10s 拉取快照
  const tickerNeedsSystem = isTickerMode && tickerItems.includes('system');
  useEffect(() => {
    if (!tickerNeedsSystem || sysVisible) return;
    const pull = () => {
      if (document.hidden) return;
      void island.systemGet().then(setSysSnap).catch(() => undefined);
    };
    pull();
    const id = window.setInterval(pull, 10_000);
    return () => window.clearInterval(id);
  }, [tickerNeedsSystem, sysVisible]);

  // 展开「系统状态」或「双卡轻组件」时订阅 1Hz 系统遥测
  useEffect(() => {
    if (!sysVisible) {
      setCpuHistory(null);
      void island.watchSystem(false).catch(() => undefined);
      return;
    }
    void island.watchSystem(true).catch(() => undefined);
    return () => {
      void island.watchSystem(false).catch(() => undefined);
    };
  }, [sysVisible]);

  useEvent('island-system', (snap) => {
    if (!sysVisible) return;
    setSysSnap(snap);
    setMicMuted(snap.micMuted);
    setKeepAwake(snap.keepAwake);
    const at = Date.now();
    setCpuHistory((history) => appendCpuSample(history, snap, at));
  });

  const handleSyncControlsSystem = useCallback((snap: IslandControlsSnapshot) => {
    setSysSnap((prev) => {
      if (
        prev &&
        prev.volume === snap.volume &&
        prev.muted === snap.muted &&
        prev.micMuted === snap.micMuted &&
        prev.keepAwake === snap.keepAwake
      ) {
        return prev;
      }
      return prev
        ? { ...prev, volume: snap.volume, muted: snap.muted, micMuted: snap.micMuted, keepAwake: snap.keepAwake }
        : prev;
    });
    setMicMuted((prev) => (prev === snap.micMuted ? prev : snap.micMuted));
    setKeepAwake((prev) => (prev === snap.keepAwake ? prev : snap.keepAwake));
  }, []);

  const handleSetVolume = useCallback(
    (level: number | null, muted: boolean | null) => {
      suppressVolUntilRef.current = Date.now() + 700;
      setSysSnap((s) =>
        s
          ? {
              ...s,
              volume: level !== null ? level : s.volume,
              muted: muted !== null ? muted : level !== null && level > 0.01 ? false : s.muted,
            }
          : s,
      );
      void island.setVolume(level, muted).catch(() => undefined);
    },
    [suppressVolUntilRef],
  );

  const handleToggleMic = useCallback(() => {
    if (micMuted === null) return;
    const next = !micMuted;
    setMicMuted(next);
    setSysSnap((s) => (s ? { ...s, micMuted: next } : s));
    void island
      .setMicMute(next)
      .then((actual) => {
        setMicMuted(actual);
        setSysSnap((s) => (s ? { ...s, micMuted: actual } : s));
      })
      .catch(() => {
        setMicMuted(!next);
      });
  }, [micMuted]);

  const handleToggleAwake = useCallback(() => {
    const next = !keepAwake;
    setKeepAwake(next);
    setSysSnap((s) => (s ? { ...s, keepAwake: next } : s));
    void island
      .setKeepAwake(next)
      .then((actual) => {
        setKeepAwake(actual);
        setSysSnap((s) => (s ? { ...s, keepAwake: actual } : s));
      })
      .catch(() => undefined);
  }, [keepAwake]);

  return {
    sysSnap,
    cpuHistory,
    micMuted,
    keepAwake,
    handleSyncControlsSystem,
    handleSetVolume,
    handleToggleMic,
    handleToggleAwake,
  };
}
