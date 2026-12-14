import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createInstance } from 'i18next';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { expect, it, vi } from 'vitest';

import zhCN from '@/i18n/zh-CN';
import type { IslandScreenTimePayload } from '@/lib/types';

import { IslandToolbar } from './IslandToolbar';

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  return { ...react, useLayoutEffect: react.useEffect };
});
vi.mock('@/lib/platform', () => ({ assetUrl: () => undefined }));
vi.mock('@/lib/events', () => ({ useEvent: () => undefined }));
vi.mock('@/lib/ipc', () => ({ island: { toolbarApps: vi.fn(), systemGet: vi.fn() } }));

it('隐私模式隐藏缓存的应用和屏幕时间进度，其他系统入口可用', async () => {
  const client = new QueryClient();
  client.setQueryData(['island-toolbar-apps'], [{ handle: 42, name: 'Private Editor', icon: null, active: true }]);
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const screen: IslandScreenTimePayload = {
    scene: 'flow', appName: 'Private Editor', exeKey: 'editor.exe', subwindowName: '', domain: null,
    stage: 'flow', continuousMs: 120000, driftLevel: 0, triggerDriftBanner: false, returnAppName: null,
    focusProgress: 0.65, distractBudgetLeft: 1, todayActiveMs: 3600000, todayFocusPct: 78,
    restUntilMs: 0, privacyShield: false, capturePaused: false,
  };
  const render = (privacy: boolean, active: 'units' | 'screentime' | null = null) => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(I18nextProvider, { i18n },
      createElement(IslandToolbar, {
        width: 1920, centerWidth: 136, centerIsClock: true, panels: ['screentime', 'controls'],
        active, controlsSub: 'main', weather: null, weatherUnit: 'c', system: null,
        panelShape: active ? { w: 324, h: 244 } : null, pendingTodos: 0, busy: false, onUnitTyping: vi.fn(),
        children: 'Private Editor',
        glass: false, now: Date.now(), focus: null, screen, privacy,
        shelfCount: 0, onRegions: vi.fn(), onPanel: vi.fn(), onCapture: vi.fn(),
      }),
    ),
  ));
  const visible = render(false);
  expect(visible).toContain('Private Editor');
  expect(visible).toContain('stroke-dasharray="78 100"');
  const hidden = render(true);
  expect(hidden).not.toContain('Private Editor');
  expect(hidden).not.toContain('stroke-dasharray="78 100"');
  expect(hidden).toContain('Wi-Fi');
  expect(hidden).toContain(zhCN.islandStudio.startMenu);
  const privatePanel = render(true, 'screentime');
  expect(privatePanel).toContain(zhCN.island.screenPrivacy);
  expect(privatePanel).not.toContain('Private Editor');
  expect(render(false, 'units')).toContain('<output>');
  expect(render(false, 'units')).toContain(zhCN.island.unitLabels.swap);
  client.clear();
});
