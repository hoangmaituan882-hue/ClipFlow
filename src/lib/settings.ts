// 设置 store：启动时从 Rust 拉一次，之后监听 settings-changed 同步（规格 01 §4.2）。
// 每个窗口是独立 WebView，各自一份实例；跨窗口一律走事件。

import { create } from 'zustand';

import { on } from './events';
import { system } from './ipc/system';
import type { Settings } from './types';

interface SettingsState {
  settings: Settings | null;
  load: () => Promise<Settings>;
  /** 以函数形式修改并保存；返回 Rust 校正后的结果 */
  update: (mutate: (draft: Settings) => void) => Promise<Settings | null>;
}

/** 保存排队：一次只发一个；记录修改前的基线快照（base）供后端三路合并，防止跨窗口旧快照互盖（Important 4）。 */
let chain: Promise<unknown> = Promise.resolve();
let pending: Settings | null = null;
let pendingBase: Settings | null = null;
let settingsVersion = 0;

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: null,
  load: async () => {
    const versionBefore = settingsVersion;
    const s = await system.settings();
    // 请求在途期间若已收到更新的 settings-changed 广播或本地改动，绝不用旧快照覆盖 store
    if (settingsVersion !== versionBefore) {
      return get().settings ?? s;
    }
    settingsVersion += 1;
    set({ settings: s });
    return s;
  },
  update: (mutate) => {
    const current = get().settings;
    if (!current) return Promise.resolve(null);
    if (!pending) {
      pendingBase = structuredClone(current);
    }
    const draft = structuredClone(current);
    mutate(draft);
    settingsVersion += 1;
    set({ settings: draft });
    pending = draft;
    const run = chain
      .catch(() => undefined)
      .then(async () => {
        const next = pending;
        const base = pendingBase;
        // 前面排队的那次已经把这份一起存了
        if (!next) return get().settings;
        pending = null;
        pendingBase = null;
        try {
          const saved = await system.setSettings(next, base);
          // 存的过程中又有新改动：别用旧结果盖掉界面上的新值
          if (!pending) {
            settingsVersion += 1;
            set({ settings: saved });
          }
          return saved;
        } catch (err) {
          if (!pending) {
            const fallback = await system.settings().catch(() => current);
            if (!pending) {
              settingsVersion += 1;
              set({ settings: fallback });
            }
          }
          throw err;
        }
      });
    chain = run;
    return run;
  },
}));

/** 客户端三路合并：当 `settings-changed` 广播到达时，把本窗口仍在排队的乐观改动重放至最新服务端快照，不丢本地编辑（I4-1）。 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

export function mergeSettingsThreeWay<T>(server: T, base: T, local: T): T {
  if (deepEqual(base, local)) return structuredClone(server);
  if (isPlainObject(server) && isPlainObject(base) && isPlainObject(local)) {
    const out: Record<string, unknown> = structuredClone(server);
    for (const k of Object.keys(local)) {
      if (!(k in base)) {
        out[k] = structuredClone(local[k]);
      } else if (!deepEqual(base[k], local[k])) {
        out[k] = k in out ? mergeSettingsThreeWay(out[k], base[k], local[k]) : structuredClone(local[k]);
      }
    }
    for (const k of Object.keys(base)) {
      if (!(k in local)) {
        delete out[k];
      }
    }
    return out as T;
  }
  return structuredClone(local);
}

let subscribed = false;

export function initSettingsSync(): void {
  if (subscribed) return;
  subscribed = true;
  on('settings-changed', (s) => {
    settingsVersion += 1;
    if (pending && pendingBase) {
      const merged = mergeSettingsThreeWay(s, pendingBase, pending);
      pending = merged;
      pendingBase = structuredClone(s);
      useSettingsStore.setState({ settings: merged });
      return;
    }
    useSettingsStore.setState({ settings: s });
  }).catch(() => undefined);
}

export function useSettings(): Settings | null {
  return useSettingsStore((s) => s.settings);
}
