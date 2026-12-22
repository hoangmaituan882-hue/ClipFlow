// 当前版本「更新亮点 / 更新公告」数据与展示判定逻辑。
// 与 `update/notes/<version>.json` 保持同步，发新版时一并更新。

import type { UpdateChanges } from '@/lib/types';

export type WhatsNewIconId = 'layout' | 'layers' | 'search' | 'shield';
export type WhatsNewAccent = 'accent' | 'purple' | 'orange' | 'green';

export interface WhatsNewHighlight {
  icon: WhatsNewIconId;
  accent: WhatsNewAccent;
  title: string;
  desc: string;
}

export interface WhatsNewLocaleContent {
  eyebrow: string;
  title: string;
  subtitle: string;
  highlights: WhatsNewHighlight[];
  changes: UpdateChanges;
}

export interface WhatsNewRelease {
  version: string;
  date: string;
  locales: {
    'zh-CN': WhatsNewLocaleContent;
    'en-US': WhatsNewLocaleContent;
    'ja-JP': WhatsNewLocaleContent;
  };
}

export const WHATS_NEW_SEEN_KEY = 'clipflow:whats-new-seen';
export const UPDATE_PROMPTED_KEY = 'clipflow:update-prompted-version';

export const WHATS_NEW_RELEASE: WhatsNewRelease = {
  version: '0.8.3',
  date: '2026-12-22',
  locales: {
    'zh-CN': {
      eyebrow: 'ClipFlow 0.8.3 · 现已更新',
      title: 'ClipFlow 0.8.3 来了',
      subtitle: '全新 GitHub 插件商店上线，灵动岛、纸卡便签与常驻内存全面进化',
      highlights: [
        {
          icon: 'layers',
          accent: 'green',
          title: 'GitHub 插件商店 · 首个伴侣插件 ftop-win',
          desc: '设置页新增插件商店，支持直接通过 GitHub Releases 拉取下载与校验更新，展示版本、实测内存、技术栈与介绍，并可从侧边栏一键唤起。',
        },
        {
          icon: 'layout',
          accent: 'accent',
          title: '灵动岛屏幕时间、健康提醒与微动活图标',
          desc: '深度复刻灵动岛屏幕时间日/周/月面板与统一常态循环，接入全屏免打扰健康提醒、周报长图分享与两段式柔和脱扣「问 AI」。',
        },
        {
          icon: 'search',
          accent: 'purple',
          title: '待办便签纸卡 · 翻译胶囊排序 · 环形箭头',
          desc: '新增固定待办便签纸卡与切换动效；翻译目标支持右键切换中/英/日胶囊并拖拽排序；图片标注新增环形曲线箭头与文字轮廓。',
        },
        {
          icon: 'shield',
          accent: 'orange',
          title: '常驻内存瘦身 & 录屏/浮岛关键修复',
          desc: '拆分 Cargo Workspace、WebView2 内存回收与按需字体加载大幅减重；修复录屏准备工具栏无法点击与悬浮灵动岛裁边问题。',
        },
      ],
      changes: {
        added: [
          '新增「插件商店（GitHub 伴侣插件体系）」：支持直接通过 GitHub Releases 按需下载、校验 SHA-256 并安装/更新独立轻量伴侣程序，商店内清晰展示版本、实测/参考内存、技术栈与介绍，首款上架纯 Go Native GPU 系统监视器 ftop-win 并支持侧边栏一键唤起',
          '灵动岛新增屏幕时间面板（日/周/月视图）、统一缺口常态循环与悬停态跟随、健康提醒横幅（全屏游戏/演示免打扰自动推迟）、微动活图标与开发者实验室（13 态实时画廊）',
          '新增屏幕时间周报/月报长图分享 PNG 导出（支持逻辑日起点与同比昨日同一时刻），以及待办便签纸卡模式与展开动效',
          '翻译目标新增右键切换中/英/日快速胶囊（支持无感拖拽排序并记住默认语言），图片编辑新增环形曲线箭头与文字轮廓',
        ],
        improved: [
          '深度内存与架构优化：拆出独立 Rust Cargo Workspace（clipflow-core）、WebView2 闲置与关窗内存回收、字体改为按需 appfont 协议加载，显著降低常驻内存与编译耗时',
          '打磨灵动岛交互手感：优化步入「问 AI」的两段式柔和脱扣过渡、修复屏幕时间面板快速滑步时数字上溯与周视图均值胶囊排版',
          '升级屏幕时间 AI 助手流式回复与图片搜索交互体验，完善本地 MCP 工具集，并补齐 GitHub Actions CI 自动化校验流程',
        ],
        fixed: [
          '修复进入录屏准备模式时下方工具栏无法点击与录制的问题（消除窗口穿透与区域上报竞态）',
          '修复悬浮态灵动岛上下 1px 裁边、输入翻译下半部分被截断以及图片悬停预览抽搐的问题',
          '修复便签纸卡模式下更多菜单被遮挡、图片无法显示及收起操作不便的问题，并同步合入上游若干稳定性修复',
        ],
      },
    },
    'en-US': {
      eyebrow: "ClipFlow 0.8.3 · What's New",
      title: 'Welcome to ClipFlow 0.8.3',
      subtitle: 'New GitHub Plugin Store, Dynamic Island Screen Time & reminders, plus major memory savings',
      highlights: [
        {
          icon: 'layers',
          accent: 'green',
          title: 'GitHub Plugin Store & ftop-win Companion',
          desc: 'Download, SHA-256 verify, and update standalone companion plugins directly from GitHub Releases — showing version, live RAM, tech stack, and sidebar quick-launch.',
        },
        {
          icon: 'layout',
          accent: 'accent',
          title: 'Dynamic Island Screen Time & Health Reminders',
          desc: 'Added Day/Week/Month Screen Time in Dynamic Island, unified slot cycling with aligned Peek cards, fullscreen DND reminders, weekly PNG reports, and Living Micro-Icons.',
        },
        {
          icon: 'search',
          accent: 'purple',
          title: 'Todo Paper Cards · Drag-Sort Translate · Loop Arrows',
          desc: 'Added pinned Todo Checklist paper-card notes, right-click Zh/En/Ja draggable translate target capsules, plus curved loop arrows and text outlines in Annotation.',
        },
        {
          icon: 'shield',
          accent: 'orange',
          title: 'Lower Memory Footprint & Capture Fixes',
          desc: 'Cut idle memory via Cargo Workspace splitting, WebView2 reclamation, and on-demand font loading; fixed unclickable recording prep toolbar and floating Island clipping.',
        },
      ],
      changes: {
        added: [
          'Added GitHub Plugin Store for lightweight companion apps: download, SHA-256 verify, install, and update directly from GitHub Releases with version, live/estimated memory, tech stack, and sidebar quick-launch (launching with ftop-win pure Go Native GPU monitor)',
          'Added Dynamic Island Screen Time dashboard (Day/Week/Month), unified collapsed slot cycling with aligned hover Peek cards, health reminders with fullscreen DND deferral, Living Micro-Icons, and an Island Developer Lab (13-state gallery)',
          'Added Screen Time weekly/monthly PNG shareable report cards (with configurable logical day boundary and yesterday-same-time delta) plus pinned Todo Checklist paper-card notes',
          'Added right-click Zh/En/Ja quick-target capsule switching with drag-to-reorder in Translate, and curved loop arrows & text outlines in Image Annotation',
        ],
        improved: [
          'Reduced resident memory and build latency via a Cargo Workspace split (clipflow-core), idle/closed-window WebView2 reclamation, and on-demand appfont: font loading',
          'Refined Dynamic Island transitions including two-stage soft detach for Ask AI, smooth scrubbing without upward digit glitches in Screen Time, and crisp average badge layout',
          'Upgraded Screen Time AI Assistant streaming replies and frame picker UX, expanded MCP tools, and added automated GitHub Actions CI workflows',
        ],
        fixed: [
          'Fixed lower RecordToolbar becoming unclickable in screen recording prep mode by eliminating click-through and region-sync races',
          'Fixed 1px top/bottom clipping on floating Dynamic Island, bottom truncation in Input Translate, and hover preview jitter',
          'Fixed clipped context menus and missing images in compact Note Card mode, along with upstream stability fixes',
        ],
      },
    },
    'ja-JP': {
      eyebrow: 'ClipFlow 0.8.3 · 新機能',
      title: 'ClipFlow 0.8.3 へようこそ',
      subtitle: 'GitHub プラグインストア新登場、アイランド画面時間・リマインダーと大幅な省メモリ化',
      highlights: [
        {
          icon: 'layers',
          accent: 'green',
          title: 'GitHub プラグインストア・ftop-win 対応',
          desc: 'GitHub Releases から軽量コンパニオンプラグインを SHA-256 検証付きで導入・更新。バージョン、実測メモリ、技術スタックを表示しサイドバーから即起動できます。',
        },
        {
          icon: 'layout',
          accent: 'accent',
          title: 'アイランド画面時間・健康リマインダー・活アイコン',
          desc: 'ダイナミックアイランドに日/週/月の画面時間パネル、統合スロット循環、フルスクリーン DND 連動リマインダー、週報 PNG 出力と微動アイコンを追加しました。',
        },
        {
          icon: 'search',
          accent: 'purple',
          title: 'ToDo 付箋カード・翻訳カプセル並替・ループ矢印',
          desc: 'ピン留め ToDo 紙カードと切替アニメ、右クリックでの中/英/日翻訳カプセル＋ドラッグ並替、画像編集でのループ矢印・文字輪郭を追加しました。',
        },
        {
          icon: 'shield',
          accent: 'orange',
          title: '常駐メモリ削減と録画・アイランドの修正',
          desc: 'Cargo Workspace 分割と WebView2 メモリ回収・オンデマンドフォントで軽量化。録画準備ツールバーのクリック不能と浮遊アイランドの 1px 欠けを修正しました。',
        },
      ],
      changes: {
        added: [
          'GitHub プラグインストアを追加：GitHub Releases から SHA-256 検証付きでコンパニオンアプリを導入・更新でき、バージョン・実測/目安メモリ・技術スタックを表示（第 1 弾として Go + Native GPU 監視ツール ftop-win を搭載）',
          'ダイナミックアイランドに画面時間ダッシュボード（日/週/月）、統合スロット循環と連動ホバープレビュー、フルスクリーン DND 延期付き健康リマインダー、微動アイコンと開発者ラボを追加',
          '画面時間の週報・月報 PNG 画像エクスポート（論理日付境界・昨日同時刻比対応）と、ピン留め ToDo 付箋紙カードを追加',
          '翻訳先に右クリックで切り替える中/英/日カプセルとドラッグ並替を追加し、画像注釈にループ曲線矢印と文字アウトラインを追加',
        ],
        improved: [
          'Cargo Workspace（clipflow-core）分割、待機・閉じたウィンドウの WebView2 メモリ回収、appfont プロトコルによるオンデマンド読み込みで常駐メモリとビルド時間を削減',
          'アイランド「AI に聞く」の 2 段階ソフト離脱、画面時間スクラブ時の数字ちらつき解消、週ビュー平均バッジのレイアウトを磨き上げ',
          '画面時間 AI アシスタントのストリーミング表示・画像ピッカー・MCP ツールを強化し、GitHub Actions CI を整備',
        ],
        fixed: [
          '画面録画の準備モードで下部ツールバーがクリック・録画できなくなる競合問題を修正',
          'フローティング表示アイランドの上下 1px 欠け、入力翻訳の下部切れ、画像ホバープレビューのちらつきを修正',
          '紙カード付箋モードでのメニュー遮蔽・画像未表示・収納操作の不具合を修正し、上流の安定性修正を取り込み',
        ],
      },
    },
  },
};

export function normalizeVersion(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/^v/i, '');
}

export function pickWhatsNewLocale(language: string): WhatsNewLocaleContent {
  const lower = (language || '').toLowerCase();
  if (lower.startsWith('zh')) return WHATS_NEW_RELEASE.locales['zh-CN'];
  if (lower.startsWith('ja')) return WHATS_NEW_RELEASE.locales['ja-JP'];
  return WHATS_NEW_RELEASE.locales['en-US'];
}

export function shouldAutoShowWhatsNew(
  currentVersion: string | null | undefined,
  seenVersion: string | null | undefined,
  hasPendingUpdate: boolean,
): boolean {
  if (hasPendingUpdate) return false;
  const cur = normalizeVersion(currentVersion);
  if (!cur || cur !== WHATS_NEW_RELEASE.version) return false;
  return normalizeVersion(seenVersion) !== WHATS_NEW_RELEASE.version;
}

export function shouldAutoShowUpdate(
  availableVersion: string | null | undefined,
  skippedVersion: string | null | undefined,
  promptedVersion: string | null | undefined,
): boolean {
  const avail = normalizeVersion(availableVersion);
  if (!avail) return false;
  if (normalizeVersion(skippedVersion) === avail) return false;
  return normalizeVersion(promptedVersion) !== avail;
}

export function readStorageKey(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorageKey(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 隐私模式或存储受限时忽略持久化失败，不影响主流程
  }
}
