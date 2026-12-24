// 灵动岛临时提示胶囊生命周期、免打扰暂存与排队播报控制器。

import { useCallback, useEffect, useRef, useState } from 'react';

import { useEvent } from '@/lib/events';
import { clipboard } from '@/lib/ipc/clipboard';
import { screenRecord } from '@/lib/ipc/screenRecord';
import type { IslandScreenTimePayload, IslandVolumePayload } from '@/lib/types';

import type { AskOverlayMode } from '../IslandAskPanel';
import {
  bannerDurationMs,
  enqueueBannerItem,
  filterValidDeferredBanners,
  pushDeferredBanner,
  type DeferredBanner,
  type QueuedBanner,
} from '../islandBannerState';
import type { IslandPanelId } from '../islandData';
import type { IslandBanner } from '../IslandLive';
import type { ToolbarPanel } from '../toolbarLayout';

export interface UseIslandBannersOptions {
  showHud: boolean;
  showCopy: boolean;
  replaceToasts: boolean;
  dndDeferTimers: boolean;
  dndMaxDeferMs: number;
  chimeEnabledRef: React.MutableRefObject<boolean>;
  modeRef: React.MutableRefObject<'collapsed' | 'peek' | 'expanded'>;
  activeRef: React.MutableRefObject<IslandPanelId>;
  dropdown: ToolbarPanel | null;
  askModeRef: React.MutableRefObject<AskOverlayMode | null>;
  voiceOpenRef: React.MutableRefObject<boolean>;
  pointerInsideRef: React.MutableRefObject<boolean>;
  interactingRef: React.MutableRefObject<boolean>;
  suppressCopyUntilRef: React.MutableRefObject<number>;
  suppressVolUntilRef: React.MutableRefObject<number>;
  clipsDirtyRef: React.MutableRefObject<boolean>;
  setNavDir: React.Dispatch<React.SetStateAction<number>>;
  setScreenTimeData: React.Dispatch<React.SetStateAction<IslandScreenTimePayload | null>>;
  loadRecentClips: () => void;
  loadTriggers: () => void;
  triggerChime: () => void;
}

export function useIslandBanners({
  showHud,
  showCopy,
  replaceToasts,
  dndDeferTimers,
  dndMaxDeferMs,
  chimeEnabledRef,
  modeRef,
  activeRef,
  dropdown,
  askModeRef,
  voiceOpenRef,
  pointerInsideRef,
  interactingRef,
  suppressCopyUntilRef,
  suppressVolUntilRef,
  clipsDirtyRef,
  setNavDir,
  setScreenTimeData,
  loadRecentClips,
  loadTriggers,
  triggerChime,
}: UseIslandBannersOptions) {
  const [banner, setBanner] = useState<IslandBanner | null>(null);
  const bannerRef = useRef(banner);
  bannerRef.current = banner;
  const [hasPendingBanners, setHasPendingBanners] = useState(false);

  const bannerTimerRef = useRef<number | null>(null);
  const dndActiveRef = useRef(false);
  const deferredBannersRef = useRef<DeferredBanner[]>([]);
  const bannerQueueRef = useRef<QueuedBanner[]>([]);
  const dndFlushTimerRef = useRef<number | null>(null);
  const queueNextTimerRef = useRef<number | null>(null);

  const syncPendingBanners = useCallback(() => {
    setHasPendingBanners(deferredBannersRef.current.length > 0 || bannerQueueRef.current.length > 0);
  }, []);

  const clearBannerTimer = useCallback(() => {
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  }, []);

  const scheduleBannerDismiss = useCallback(
    (ms: number) => {
      clearBannerTimer();
      bannerTimerRef.current = window.setTimeout(() => {
        bannerTimerRef.current = null;
        if (pointerInsideRef.current || interactingRef.current) return;
        setBanner(null);
      }, ms);
    },
    [clearBannerTimer, pointerInsideRef, interactingRef],
  );

  const showBanner = useCallback(
    (next: IslandBanner) => {
      if (askModeRef.current || voiceOpenRef.current) return;
      setNavDir(0);
      setBanner(next);
      scheduleBannerDismiss(bannerDurationMs(next));
    },
    [askModeRef, voiceOpenRef, setNavDir, scheduleBannerDismiss],
  );

  const deferBanner = useCallback(
    (item: DeferredBanner) => {
      deferredBannersRef.current = pushDeferredBanner(deferredBannersRef.current, item);
      syncPendingBanners();
    },
    [syncPendingBanners],
  );

  const enqueueBanner = useCallback(
    (item: QueuedBanner) => {
      bannerQueueRef.current = enqueueBannerItem(bannerQueueRef.current, item);
      syncPendingBanners();
    },
    [syncPendingBanners],
  );

  useEffect(() => clearBannerTimer, [clearBannerTimer]);

  const handleVolumeBanner = useCallback(
    (data: IslandVolumePayload) => {
      if (!showHud || askModeRef.current || voiceOpenRef.current) return;
      if (
        Date.now() < suppressVolUntilRef.current ||
        dropdown === 'system' ||
        dropdown === 'controls' ||
        (modeRef.current === 'expanded' && (activeRef.current === 'system' || activeRef.current === 'controls'))
      ) {
        return;
      }
      setBanner((prev) => {
        const next: IslandBanner = { kind: 'volume', data, key: prev?.kind === 'volume' ? prev.key : Date.now() };
        scheduleBannerDismiss(bannerDurationMs(next));
        return next;
      });
    },
    [showHud, askModeRef, voiceOpenRef, suppressVolUntilRef, dropdown, modeRef, activeRef, scheduleBannerDismiss],
  );

  useEvent('island-device', (data) => {
    if (!showHud) return;
    showBanner({ kind: 'device', data, key: Date.now() });
  });

  useEvent('island-power', (data) => {
    if (!showHud) return;
    showBanner({ kind: 'power', data, key: Date.now() });
  });

  useEvent('island-notice', (data) => {
    showBanner({ kind: 'notice', data, key: Date.now() });
  });

  useEvent('island-weather-alert', (data) => {
    const next: IslandBanner = { kind: 'weatherAlert', data, key: Date.now() };
    if (dndActiveRef.current && dndDeferTimers) {
      deferBanner({ banner: next, queuedAt: Date.now() });
      return;
    }
    showBanner(next);
  });

  useEffect(() => {
    if (queueNextTimerRef.current !== null) {
      window.clearTimeout(queueNextTimerRef.current);
      queueNextTimerRef.current = null;
    }
    if (banner !== null || bannerQueueRef.current.length === 0) return;
    if (dndActiveRef.current || modeRef.current === 'expanded' || askModeRef.current || voiceOpenRef.current) {
      return;
    }
    queueNextTimerRef.current = window.setTimeout(() => {
      queueNextTimerRef.current = null;
      if (bannerRef.current !== null || dndActiveRef.current) return;
      const next = bannerQueueRef.current.shift();
      syncPendingBanners();
      if (!next) return;
      if (next.chime && chimeEnabledRef.current) {
        triggerChime();
      }
      showBanner({ ...next.banner, key: Date.now() });
    }, 550);
    return () => {
      if (queueNextTimerRef.current !== null) {
        window.clearTimeout(queueNextTimerRef.current);
        queueNextTimerRef.current = null;
      }
    };
  }, [banner, chimeEnabledRef, modeRef, askModeRef, voiceOpenRef, showBanner, triggerChime, syncPendingBanners]);

  useEvent('island-health-reminder', (payload) => {
    if (modeRef.current === 'expanded' && !payload.preview) return;
    const next: IslandBanner = { kind: 'healthReminder', data: payload, key: Date.now() };
    const cur = bannerRef.current;
    if (
      !payload.preview &&
      cur &&
      (cur.kind === 'healthReminder' || cur.kind === 'reminder' || cur.kind === 'drift' || cur.kind === 'weatherAlert')
    ) {
      enqueueBanner({ banner: next });
      return;
    }
    showBanner(next);
  });

  useEvent('island-dnd-changed', (status) => {
    const wasActive = dndActiveRef.current;
    dndActiveRef.current = status.active;
    if (dndFlushTimerRef.current !== null) {
      window.clearTimeout(dndFlushTimerRef.current);
      dndFlushTimerRef.current = null;
    }
    if (wasActive && !status.active && deferredBannersRef.current.length > 0) {
      dndFlushTimerRef.current = window.setTimeout(() => {
        dndFlushTimerRef.current = null;
        if (dndActiveRef.current) return;
        const valid = filterValidDeferredBanners(deferredBannersRef.current, Date.now(), dndMaxDeferMs);
        deferredBannersRef.current = [];
        syncPendingBanners();
        if (valid.length === 0) return;
        if (bannerRef.current !== null) {
          for (const item of valid) {
            enqueueBanner(item);
          }
          return;
        }
        const [first, ...rest] = valid;
        for (const item of rest) {
          enqueueBanner(item);
        }
        if (first!.chime && chimeEnabledRef.current) {
          triggerChime();
        }
        showBanner({ ...first!.banner, key: Date.now() });
      }, 1500);
    }
  });

  useEffect(() => {
    void screenRecord
      .dndStatus()
      .then((st) => {
        dndActiveRef.current = st.active;
      })
      .catch(() => undefined);
    return () => {
      if (dndFlushTimerRef.current !== null) {
        window.clearTimeout(dndFlushTimerRef.current);
      }
    };
  }, []);

  useEvent('screen-record-island', (payload) => {
    setScreenTimeData(payload);
    if (
      payload.triggerDriftBanner &&
      !dndActiveRef.current &&
      modeRef.current !== 'expanded' &&
      bannerRef.current?.kind !== 'drift'
    ) {
      showBanner({ kind: 'drift', data: payload, key: Date.now() });
    }
  });

  useEvent('notes-trigger-fired', (p) => {
    loadTriggers();
    if (!replaceToasts) return;
    const next: IslandBanner = {
      kind: 'reminder',
      title: p.trigger.linePreview.trim() || p.trigger.rawToken,
      trigger: p.trigger,
      key: Date.now(),
    };
    if (dndActiveRef.current && dndDeferTimers) {
      deferBanner({ banner: next, queuedAt: Date.now(), chime: true });
      return;
    }
    showBanner(next);
  });

  useEvent('clipboard-changed', (p) => {
    clipsDirtyRef.current = true;
    if (dropdown === 'shelf' || (modeRef.current === 'expanded' && activeRef.current === 'shelf')) {
      loadRecentClips();
    }
    if (
      !showCopy ||
      !p.isNew ||
      dropdown !== null ||
      modeRef.current === 'expanded' ||
      askModeRef.current !== null ||
      voiceOpenRef.current ||
      Date.now() < suppressCopyUntilRef.current
    ) {
      return;
    }
    void clipboard
      .get(p.id)
      .then((clip) => {
        if (modeRef.current === 'expanded' || askModeRef.current !== null || voiceOpenRef.current) return;
        showBanner({ kind: 'copy', clip, key: Date.now() });
      })
      .catch(() => undefined);
  });

  return {
    banner,
    setBanner,
    bannerRef,
    dndActiveRef,
    hasPendingBanners,
    clearBannerTimer,
    scheduleBannerDismiss,
    showBanner,
    deferBanner,
    handleVolumeBanner,
  };
}
