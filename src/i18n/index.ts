// 所有界面文案走 i18n（规格 00 §6.6）。当前维护简体中文（原文）、英文与日文三套词典（类型均为 Dict，
// 少了键 tsc 报错）。按当前界面语言动态懒加载对应词典，避免所有 WebView2 窗口启动时全量解析三套文案。

import { invoke } from '@tauri-apps/api/core';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import { isMac } from '@/lib/platform';

/** 界面支持的语言（仅维护简体中文、英文、日语） */
export const UI_LANGUAGES = ['zh-CN', 'en-US', 'ja-JP'] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];

/** 语言选单里显示的名字：用各自的语言写，不跟着界面语言变 */
export const UI_LANGUAGE_NAMES: Record<UiLanguage, string> = {
  'zh-CN': '简体中文',
  'en-US': 'English',
  'ja-JP': '日本語',
};

type Tree = { [key: string]: string | Tree };

/** 把 macOS 的覆盖文案叠到基础文案上（只换叶子，结构不变）。 */
function overlay<T>(base: T, patch: Tree): T {
  const out = { ...base } as Tree;
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    out[key] = typeof value === 'string' || typeof current !== 'object' ? value : overlay(current, value);
  }
  return out as T;
}

void i18n.use(initReactI18next).init({
  resources: {},
  lng: 'zh-CN',
  fallbackLng: { 'ja-JP': ['en-US'], default: ['zh-CN'] },
  interpolation: { escapeValue: false },
  returnNull: false,
  react: { bindI18nStore: 'added' },
});

if (typeof document !== 'undefined') {
  document.documentElement.lang = i18n.language || 'zh-CN';
}

const loadedBundles = new Set<UiLanguage>();
const loadingBundles = new Map<UiLanguage, Promise<void>>();
let langSwitchSeq = 0;

function normalizeUiLang(raw: string): UiLanguage {
  const l = raw.toLowerCase();
  if (l.startsWith('zh')) return 'zh-CN';
  if (l.startsWith('ja')) return 'ja-JP';
  return 'en-US';
}

async function ensureBundleLoaded(lang: UiLanguage): Promise<void> {
  if (loadedBundles.has(lang)) return;
  const inflight = loadingBundles.get(lang);
  if (inflight) return inflight;

  const task = (async () => {
    let bundle: Tree;
    if (lang === 'zh-CN') {
      const [{ default: zhCN }, macMod] = await Promise.all([
        import('./zh-CN'),
        isMac ? import('./mac') : Promise.resolve(null),
      ]);
      bundle = macMod ? overlay(zhCN as unknown as Tree, macMod.macZhCN) : (zhCN as unknown as Tree);
    } else if (lang === 'en-US') {
      const [{ default: enUS }, macMod] = await Promise.all([
        import('./en-US'),
        isMac ? import('./mac') : Promise.resolve(null),
      ]);
      bundle = macMod ? overlay(enUS as unknown as Tree, macMod.macEnUS) : (enUS as unknown as Tree);
    } else {
      const { default: jaJP } = await import('./ja-JP');
      bundle = jaJP as unknown as Tree;
    }
    i18n.addResourceBundle(lang, 'translation', bundle, true, true);
    loadedBundles.add(lang);
  })().finally(() => {
    loadingBundles.delete(lang);
  });

  loadingBundles.set(lang, task);
  return task;
}

async function apply(lang: string, seq: number): Promise<void> {
  const target = normalizeUiLang(lang);
  // 日文回退到英文，与原 fallbackLng 语义保持完全一致
  if (target === 'ja-JP') {
    await Promise.all([ensureBundleLoaded('ja-JP'), ensureBundleLoaded('en-US')]);
  } else {
    await ensureBundleLoaded(target);
  }
  if (seq !== langSwitchSeq) return;
  if (i18n.language !== target) {
    await i18n.changeLanguage(target);
  }
  if (seq !== langSwitchSeq) return;
  // 字体按语言切换（中日汉字字形与西文混排不同，见 tokens.css 的 :lang()）
  if (typeof document !== 'undefined') {
    document.documentElement.lang = target;
  }
}

/** 浏览器给的语言 → 界面语言。问不到后端时用 */
function fromNavigator(): string {
  return normalizeUiLang((typeof navigator !== 'undefined' && navigator.language) || 'zh-CN');
}

/** 按设置切界面语言。「跟随系统」（system）时问后端系统是什么语言：托盘菜单、提示条也是按它定的，两边要一致。 */
export async function setLanguage(lang: string): Promise<void> {
  const seq = ++langSwitchSeq;
  if (lang !== 'system') {
    await apply(lang, seq);
    return;
  }
  const sysLang = await invoke<string>('ui_language', { setting: 'system' }).catch(() => fromNavigator());
  if (seq !== langSwitchSeq) return;
  await apply(sysLang, seq);
}

/** 现在是不是中文界面。服务商名字、更新说明这些只有中英两份的，非中文界面用英文那份 */
export const isChineseUi = () => i18n.language.startsWith('zh');

export default i18n;
