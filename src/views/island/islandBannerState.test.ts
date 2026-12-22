import { describe, expect, it } from 'vitest';

import {
  bannerDurationMs,
  bannerShape,
  enqueueBannerItem,
  filterValidDeferredBanners,
  pushDeferredBanner,
  type DeferredBanner,
  type QueuedBanner,
} from './islandBannerState';
import type { IslandBanner } from './IslandLive';

function healthBanner(
  kind: 'sedentary' | 'eye' | 'late_night' | 'app_limit' | 'weekly',
  title: string,
  canSnooze = false,
): IslandBanner {
  return {
    kind: 'healthReminder',
    key: 1,
    data: {
      id: 1,
      kind,
      title,
      body: '测试正文',
      button: '知道了',
      canSnooze,
      snoozeMinutes: 10,
      deferred: false,
      preview: false,
      exeKey: null,
      minutes: 50,
    },
  };
}

function reminderBanner(title: string, key = 1): IslandBanner {
  return {
    kind: 'reminder',
    title,
    trigger: null,
    key,
  };
}

describe('islandBannerState', () => {
  it('computes wider 3-button sedentary healthReminder shape vs 2-button layout', () => {
    expect(bannerShape(healthBanner('sedentary', '已专注 50 分钟', true))).toEqual({
      w: 472,
      h: 78,
      r: 26,
    });
    expect(bannerShape(healthBanner('sedentary', '已专注 50 分钟', false))).toEqual({
      w: 436,
      h: 78,
      r: 26,
    });
    expect(bannerShape(healthBanner('app_limit', '微信已达限时', true))).toEqual({
      w: 436,
      h: 78,
      r: 26,
    });
  });

  it('sizes notice and copy banners by content type and length', () => {
    expect(
      bannerShape({ kind: 'notice', key: 1, data: { kind: 'info', message: '已复制' } }),
    ).toEqual({ w: 296, h: 48, r: 22 });
    expect(
      bannerShape({
        kind: 'notice',
        key: 2,
        data: { kind: 'error', message: '网络连接超时，请检查本地代理配置后再重试' },
      }),
    ).toEqual({ w: 344, h: 48, r: 22 });

    expect(
      bannerDurationMs({ kind: 'notice', key: 1, data: { kind: 'error', message: 'err' } }),
    ).toBe(3600);
    expect(
      bannerDurationMs({ kind: 'notice', key: 1, data: { kind: 'success', message: 'ok' } }),
    ).toBe(2600);
    expect(bannerDurationMs(healthBanner('weekly', '上周周报已就绪'))).toBe(9500);
  });

  it('enqueueBannerItem deduplicates by signature and enforces FIFO cap', () => {
    let q: QueuedBanner[] = [];
    q = enqueueBannerItem(q, { banner: reminderBanner('A', 1), chime: true });
    q = enqueueBannerItem(q, { banner: reminderBanner('B', 2) });
    q = enqueueBannerItem(q, { banner: reminderBanner('A', 3), chime: false });
    expect(q.map((x) => (x.banner.kind === 'reminder' ? x.banner.title : ''))).toEqual(['B', 'A']);
    expect(q[1]?.chime).toBe(false);

    q = enqueueBannerItem(q, { banner: reminderBanner('C', 4) });
    q = enqueueBannerItem(q, { banner: reminderBanner('D', 5) });
    q = enqueueBannerItem(q, { banner: reminderBanner('E', 6) });
    expect(q).toHaveLength(4);
    expect(q.map((x) => (x.banner.kind === 'reminder' ? x.banner.title : ''))).toEqual([
      'A',
      'C',
      'D',
      'E',
    ]);
  });

  it('pushDeferredBanner caps & deduplicates while filterValidDeferredBanners drops expired entries in FIFO order', () => {
    let list: DeferredBanner[] = [];
    list = pushDeferredBanner(list, { banner: reminderBanner('old'), queuedAt: 1_000, chime: true });
    list = pushDeferredBanner(list, { banner: reminderBanner('fresh-1'), queuedAt: 20_000, chime: true });
    list = pushDeferredBanner(list, { banner: reminderBanner('fresh-2'), queuedAt: 25_000, chime: false });
    // 同签名刷新排队时间戳
    list = pushDeferredBanner(list, { banner: reminderBanner('fresh-1'), queuedAt: 28_000, chime: true });

    const valid = filterValidDeferredBanners(list, 30_000, 15_000);
    expect(valid.map((x) => (x.banner.kind === 'reminder' ? x.banner.title : ''))).toEqual([
      'fresh-2',
      'fresh-1',
    ]);
    expect(valid.map((x) => x.chime)).toEqual([false, true]);

    // 超过上限 8 条时淘汰最旧项
    let many: DeferredBanner[] = [];
    for (let i = 1; i <= 10; i += 1) {
      many = pushDeferredBanner(many, { banner: reminderBanner(`T${i}`), queuedAt: i * 1000 });
    }
    expect(many).toHaveLength(8);
    expect(many[0]?.banner.kind === 'reminder' ? many[0].banner.title : '').toBe('T3');
    expect(many[7]?.banner.kind === 'reminder' ? many[7].banner.title : '').toBe('T10');
  });
});
