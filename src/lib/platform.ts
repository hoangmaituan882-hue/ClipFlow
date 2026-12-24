// 窗口身份与资源地址。

import { convertFileSrc } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { system } from './ipc/system';

export function windowLabel(): string {
  try {
    return getCurrentWindow().label;
  } catch {
    return 'main';
  }
}

/** 内存图片仓库里的图（冻结画面、贴图、长图…），经 `shot:` 协议取。 */
export function shotUrl(id: string, version?: number): string {
  const base = convertFileSrc(id, 'shot');
  return version === undefined ? base : `${base}?v=${version}`;
}

/**
 * 屏幕时间轻量化缩略图地址（走 `srthumb:` 自定义协议，后端磁盘缓存零常驻内存）：
 * - 默认 `420` px 供胶片条、时间轴悬浮扫帧与密集列表；
 * - 可选 `760` px（对齐 Screencap `MomentView`）供简洁模式 3 列大卡片，高 DPI 下代码文字锐利且内存仅为原图的 1/10。
 * 优先传 `frameId + fileRev` 以享受不可变浏览器缓存并在脱敏/压缩后自动刷新；缺失 `frameId` 时安全回退原图。
 */
export function srThumbUrl(
  frameId: number | null | undefined,
  fileRev?: number | null,
  fallbackRelPath?: string | null,
  maxWidth: 420 | 760 = 420,
): string | undefined {
  if (typeof frameId === 'number' && Number.isFinite(frameId) && frameId > 0) {
    const rev = typeof fileRev === 'number' && fileRev >= 1 ? Math.trunc(fileRev) : 1;
    const suffix = maxWidth === 760 ? '_w760' : '';
    return convertFileSrc(`${Math.trunc(frameId)}_r${rev}${suffix}`, 'srthumb');
  }
  return assetUrl(fallbackRelPath);
}

let dataDirCache: string | null = null;
let dataDirPromise: Promise<string> | null = null;

/** 启动时调一次，之后 `assetUrl` 同步可用；若偶发失败自动清缓存允许重试。 */
export function loadDataDir(): Promise<string> {
  dataDirPromise ??= system
    .dataDir()
    .then((dir) => {
      dataDirCache = dir;
      return dir;
    })
    .catch((err) => {
      dataDirPromise = null;
      throw err;
    });
  return dataDirPromise;
}

/** 数据目录下的相对路径或自定义绝对路径 → 可直接给 <img> 用的 asset: 地址。 */
export function assetUrl(rel: string | null | undefined): string | undefined {
  if (!rel) return undefined;
  // 兼容用户自定义图片保存目录写入的绝对路径（Windows 盘符 / UNC / POSIX 根路径）
  if (/^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith('\\\\') || rel.startsWith('/')) {
    return convertFileSrc(rel);
  }
  if (!dataDirCache) return undefined;
  const sep = dataDirCache.includes('\\') ? '\\' : '/';
  return convertFileSrc(`${dataDirCache}${sep}${rel.replace(/\//g, sep)}`);
}

export const isMac = navigator.userAgent.includes('Mac');

const MAC_KEYS: Record<string, string> = {
  ctrl: '⌃',
  control: '⌃',
  alt: '⌥',
  option: '⌥',
  shift: '⇧',
  super: '⌘',
  cmd: '⌘',
  command: '⌘',
  meta: '⌘',
};

/** 全局热键里的一个键怎么显示（设置里存的是 `Ctrl+Alt+T` 这种写法）。macOS 上修饰键换成符号。 */
export function keyLabel(key: string): string {
  if (isMac) return MAC_KEYS[key.toLowerCase()] ?? key;
  return key === 'Super' ? 'Win' : key;
}

/** 整个全局热键的显示写法：Windows `Ctrl+Alt+T`，macOS `⌃⌥T`。 */
export function accelLabel(accel: string): string {
  const parts = accel.split('+').filter(Boolean).map(keyLabel);
  return parts.join(isMac ? '' : '+');
}

/**
 * 应用内快捷键的显示写法。代码里统一按 Windows 的习惯写（`Ctrl+Z`），处理按键时
 * Ctrl 和 ⌘ 都认；macOS 上显示成 `⌘Z`。
 */
export function shortcutLabel(shortcut: string): string {
  if (!isMac) return shortcut;
  return shortcut
    .split('+')
    .map((k) => (k === 'Ctrl' ? '⌘' : k === 'Alt' ? '⌥' : k === 'Shift' ? '⇧' : k))
    .join('');
}

/** "主修饰键"按下了没有：Windows 的 Ctrl，macOS 的 ⌘（Ctrl 也认）。 */
export function modKey(e: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return e.ctrlKey || e.metaKey;
}
