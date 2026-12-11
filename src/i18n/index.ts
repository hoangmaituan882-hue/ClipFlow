// 所有界面文案走 i18n（规格 00 §6.6）。当前维护简体中文（原文）、英文与日文三套词典（类型均为 Dict，
// 少了键 tsc 报错）。漏翻的键自动回退至英文或简体中文。

import { invoke } from '@tauri-apps/api/core';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import { isMac } from '@/lib/platform';

import enUS from './en-US';
import jaJP from './ja-JP';
import { macEnUS, macZhCN } from './mac';
import zhCN from './zh-CN';

/** 界面支持的语言（仅维护简体中文、英文、日语） */
export const UI_LANGUAGES = ['zh-CN', 'en-US', 'ja-JP'] as const;
/** 语言选单里显示的名字：用各自的语言写，不跟着界面语言变 */
export const UI_LANGUAGE_NAMES: Record<(typeof UI_LANGUAGES)[number], string> = {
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
  resources: {
    'zh-CN': { translation: isMac ? overlay(zhCN, macZhCN) : zhCN },
    'en-US': { translation: isMac ? overlay(enUS, macEnUS) : enUS },
    'ja-JP': { translation: jaJP },
  },
  lng: 'zh-CN',
  fallbackLng: { 'ja-JP': ['en-US'], default: ['zh-CN'] },
  interpolation: { escapeValue: false },
  returnNull: false,
});

if (typeof document !== 'undefined') {
  document.documentElement.lang = i18n.language || 'zh-CN';
}

function normalizeUiLang(raw: string): (typeof UI_LANGUAGES)[number] {
  const l = raw.toLowerCase();
  if (l.startsWith('zh')) return 'zh-CN';
  if (l.startsWith('ja')) return 'ja-JP';
  return 'en-US';
}

function apply(lang: string): void {
  const target = normalizeUiLang(lang);
  if (i18n.language !== target) {
    void i18n.changeLanguage(target);
  }
  // 字体按语言切换（中日汉字字形与西文混排不同，见 tokens.css 的 :lang()）
  document.documentElement.lang = target;
}

/** 浏览器给的语言 → 界面语言。问不到后端时用 */
function fromNavigator(): string {
  return normalizeUiLang(navigator.language || 'zh-CN');
}

/** 按设置切界面语言。「跟随系统」（system）时问后端系统是什么语言：托盘菜单、提示条也是按它定的，两边要一致。 */
export function setLanguage(lang: string): void {
  if (lang !== 'system') return apply(lang);
  invoke<string>('ui_language').then(apply, () => apply(fromNavigator()));
}

/** 现在是不是中文界面。服务商名字、更新说明这些只有中英两份的，非中文界面用英文那份 */
export const isChineseUi = () => i18n.language.startsWith('zh');

export default i18n;
