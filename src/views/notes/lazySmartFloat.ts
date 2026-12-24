// 按需懒加载 `@chenglou/pretext` 环绕宽度测量，让纯文字便签/书架冷启动免于解析 98 KB Pretext 引擎。

import { useEffect, useMemo, useState } from 'react';

export type SmartFloatFn = (text: string, font: string, containerWidth: number) => number;

let cachedSmartFloatWidthPct: SmartFloatFn | null = null;
let smartFloatPromise: Promise<SmartFloatFn> | null = null;

export function getCachedSmartFloatWidthPct(): SmartFloatFn | null {
  return cachedSmartFloatWidthPct;
}

export function loadSmartFloatWidthPct(): Promise<SmartFloatFn> {
  if (cachedSmartFloatWidthPct) return Promise.resolve(cachedSmartFloatWidthPct);
  smartFloatPromise ??= import('./notePretextWrap')
    .then((m) => {
      cachedSmartFloatWidthPct = m.computeSmartFloatWidthPct;
      return m.computeSmartFloatWidthPct;
    })
    .catch((err) => {
      smartFloatPromise = null;
      throw err;
    });
  return smartFloatPromise;
}

export function useSmartFloatWidthPct(
  hasImages: boolean,
  textBody: string,
  font: string,
  containerWidth: number,
  fallbackPct = 46,
): number {
  const [readyRev, setReadyRev] = useState(() => (cachedSmartFloatWidthPct ? 1 : 0));
  useEffect(() => {
    if (!hasImages) return;
    if (cachedSmartFloatWidthPct) {
      setReadyRev((v) => (v === 0 ? 1 : v));
      return;
    }
    let alive = true;
    void loadSmartFloatWidthPct()
      .then(() => {
        if (alive) setReadyRev((v) => v + 1);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [hasImages]);

  return useMemo(() => {
    void readyRev;
    const fn = cachedSmartFloatWidthPct;
    if (!hasImages || !fn) return fallbackPct;
    return fn(textBody, font, containerWidth);
  }, [hasImages, readyRev, textBody, font, containerWidth, fallbackPct]);
}
