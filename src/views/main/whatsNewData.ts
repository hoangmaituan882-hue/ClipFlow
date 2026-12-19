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
  version: '0.8.0',
  date: '2026-12-20',
  locales: {
    'zh-CN': {
      eyebrow: 'ClipFlow 0.8.0 · 现已更新',
      title: 'ClipFlow 0.8 来了',
      subtitle: '屏幕时间迎来极简独立窗口与跨日工作主题，HDR 录制告别过曝闪烁',
      highlights: [
        {
          icon: 'layout',
          accent: 'accent',
          title: '屏幕时间「简洁模式」独立窗口',
          desc: '新增仿 macOS Screencap 风格独立窗口，集成「今日 / 时间轴 / 画布 / 主题」四视图、窗口级裁剪与右侧详情抽屉，可与完整模式随时互切。',
        },
        {
          icon: 'layers',
          accent: 'purple',
          title: '连续工作流聚合 · 浏览器按网站拆主题',
          desc: '将同一意图的碎片记录自动合并为 5～25 分钟连贯动态；支持 Tabbit / Edge / Chrome 按域名拆出独立站点主题，并识别斜杠工作区。',
        },
        {
          icon: 'search',
          accent: 'orange',
          title: '全历史大图检索 & 快捷现场唤回',
          desc: '全历史搜索支持 2 列原图与 OCR 命中黄框高亮；支持一键回到原网页/应用与快捷唤回浮层，本地 OCR 补识支持进度条、暂停与断点续跑。',
        },
        {
          icon: 'shield',
          accent: 'green',
          title: 'HDR 录制过曝修复 & 全链路加固',
          desc: '修复 Windows HDR 模式下录屏过曝与网页动画白色闪烁；加固缩略图脱敏隔离、闲置窗口自动回收内存与防跨主题串图。',
        },
      ],
      changes: {
        added: [
          '新增屏幕时间「简洁模式」独立窗口：1:1 复刻 macOS Screencap 极简原生视觉，提供「今日 / 时间轴 / 画布 / 主题」四视图，与完整模式共用底层数据并支持随时切换',
          '新增跨日工作主题（Thread）与窗口级画面裁剪：抓屏自动记录前台窗口区域、卡片展示干净的窗口画面，支持今日一句话大标题、移动主题、在此拆分、不属于此主题与右键重命名/合并',
          '新增简洁模式 2 列原图全历史搜索（OCR 命中黄框高亮）、一键回到原网页/原应用与独立「主题现场唤回」快捷浮层',
          '新增版本更新亮点公告与主窗口新版本提示弹窗，升级后一目了然查看本次更新内容，并可在「设置 → 更新」随时重看',
        ],
        improved: [
          '全新工作流聚合与域名识别引擎：将同一意图的碎片记录智能合并为 5～25 分钟连续动态，自动识别 Tabbit / Edge / Chrome 网页域名拆分为独立站点主题，并支持斜杠工作区识别',
          '升级时间轴与画布交互体验：时间轴支持全天完整刻度、滑动实时切换对应时刻预览图与移开自动收起；时光机叠层与右侧详情抽屉交互过渡更加平滑自然',
          '增强本地 OCR 补识体验：搜索页与设置页同步展示补识进度条，支持随时暂停，退出重开软件后自动断点续跑',
        ],
        fixed: [
          '修复 Windows HDR 模式下录屏画面过曝，以及录制网页无法下载的动画时出现白色闪烁的问题',
          '修复窗口级裁剪偶发空白图、时间轴底部空白与窗口无法拖动、应用详情页长标题省略截断与画布多访次跳转不精准的问题',
          '全面加固跨主题防串图、缩略图脱敏竞态防护、原子删除回滚、后台闲置窗口自动释放内存与全局快捷键路由',
        ],
      },
    },
    'en-US': {
      eyebrow: "ClipFlow 0.8.0 · What's New",
      title: 'Welcome to ClipFlow 0.8',
      subtitle: 'A new minimalist Screen Time window with cross-day Threads, plus crisp HDR capture',
      highlights: [
        {
          icon: 'layout',
          accent: 'accent',
          title: 'Simple Mode Screen Time Window',
          desc: 'A standalone Screencap-inspired macOS window with Day, Timeline, Canvas, and Threads views, window-level cropping, and a fluid inspector drawer — switchable with Full Mode anytime.',
        },
        {
          icon: 'layers',
          accent: 'purple',
          title: 'Episode Grouping & Per-Site Browser Threads',
          desc: 'Merges fragmented micro-switches into coherent 5–25 minute episodes, automatically splits Tabbit / Edge / Chrome browsing by website domain, and recognizes slash workspaces.',
        },
        {
          icon: 'search',
          accent: 'orange',
          title: '2-Column Visual Search & Resume Palette',
          desc: 'Search your full visual history with 2-column full-bleed cards and yellow OCR match boxes, jump straight back to the original app or URL, and pause/resume local OCR backfill anytime.',
        },
        {
          icon: 'shield',
          accent: 'green',
          title: 'HDR Capture Fix & Reliability Hardening',
          desc: 'Fixed blown-out HDR screen recordings and white flickering on web animations, plus tightened privacy redaction isolation, idle memory reclamation, and cross-thread cover guards.',
        },
      ],
      changes: {
        added: [
          'Added a standalone Screencap-inspired Simple Mode Screen Time window with Day, Timeline, Canvas, and Threads views sharing the same backend data as Full Mode',
          'Added cross-day Threads and window-level frame cropping with AI daily headline polishing, split/move/exclude controls, and right-click rename & merge',
          'Added 2-column full-history visual search with yellow OCR match highlights, one-click return to original apps/URLs, and a standalone Resume quick-switcher overlay',
          'Added a post-update release highlights announcement modal and automatic in-app update prompt, replayable anytime from Settings → Update',
        ],
        improved: [
          'Upgraded episode grouping and domain detection to consolidate fragmented activity into 5–25 minute moments, split Tabbit / Edge / Chrome browsing into per-site threads, and detect slash workspaces',
          'Polished Timeline and Canvas interactions with full-day scale, live scrubbing frame previews, smooth Time Machine overlay transitions, and synchronized inspector resizing',
          'Added live progress bars, pause controls, and automatic checkpoint resumption across restarts for local OCR backfill in both Search and Settings',
        ],
        fixed: [
          'Fixed Windows HDR recording overexposure and white flicker when recording protected web animations',
          'Fixed occasional blank window-cropped thumbnails, empty bottom canvas space and window dragging, truncated thread detail headers, and multi-visit Canvas jump precision',
          'Hardened cross-thread cover matching, thumbnail redaction race safety, atomic moment deletion, idle window memory reclamation, and global hotkey routing',
        ],
      },
    },
    'ja-JP': {
      eyebrow: 'ClipFlow 0.8.0 · 新機能',
      title: 'ClipFlow 0.8 へようこそ',
      subtitle: 'シンプル画面時間ウィンドウと日跨ぎスレッドに対応、HDR 録画の白飛びも修正',
      highlights: [
        {
          icon: 'layout',
          accent: 'accent',
          title: '画面時間「シンプルモード」独立ウィンドウ',
          desc: 'macOS Screencap 風の洗練された独立ウィンドウを追加。「今日 / タイムライン / キャンバス / スレッド」の4画面とウィンドウ単位トリミングを備え、フルモードと随時切り替え可能です。',
        },
        {
          icon: 'layers',
          accent: 'purple',
          title: '連続作業の統合・ブラウザのサイト別スレッド化',
          desc: '細切れの履歴を 5〜25 分のまとまった作業として自動統合。Tabbit / Edge / Chrome の閲覧履歴をサイト別に自動分割し、スラッシュ区切りワークスペースも認識します。',
        },
        {
          icon: 'search',
          accent: 'orange',
          title: '全履歴ビジュアル検索 & すぐ戻るパレット',
          desc: '2 列の大画面カードと黄枠 OCR ハイライトで全履歴を横断検索。元のアプリ・URL へワンクリック復帰でき、ローカル OCR 補完も進捗表示・一時停止・再起動後の自動再開に対応しました。',
        },
        {
          icon: 'shield',
          accent: 'green',
          title: 'HDR 録画の白飛び修正と安定性強化',
          desc: 'Windows HDR 環境での録画白飛びと Web アニメーション録画時の白いちらつきを修正。サムネイル保護、待機ウィンドウのメモリ解放、スレッド間の画像混入防止も強化しました。',
        },
      ],
      changes: {
        added: [
          '画面時間「シンプルモード」独立ウィンドウを追加：今日 / タイムライン / キャンバス / スレッドの 4 ビューをフルモードと共通データでシームレスに切り替え可能',
          '日跨ぎスレッド管理とウィンドウ単位トリミングを追加：今日のひとこと見出し、スレッド移動・分割・除外、右クリックでの名前変更や統合に対応',
          '2 列カード＋OCR ヒット黄枠ハイライトの全履歴検索、元のアプリ・URL へのワンクリック復帰、独立したクイック復帰オーバーレイを追加',
          'アップデート後の新機能ハイライト案内とメイン画面での更新通知ダイアログを追加（「設定 → アップデート」からいつでも再表示可能）',
        ],
        improved: [
          '作業エピソード統合とドメイン認識を刷新：細切れの履歴を 5〜25 分単位に統合し、Tabbit / Edge / Chrome をサイト別スレッドへ自動分割、スラッシュ区切りワークスペースにも対応',
          'タイムラインの終日表示・ホバー時のリアルタイムプレビュー切替、タイムマシン重畳アニメーション、詳細サイドバーの連動トランジションを改善',
          'ローカル OCR 補完に進捗バー・一時停止・再起動後の自動再開を追加し、検索画面と設定画面の両方で同期表示',
        ],
        fixed: [
          'Windows HDR モードでの画面録画の白飛びと、Web アニメーション録画時の白いちらつきを修正',
          'ウィンドウトリミング時の空白画像、タイムライン下部の余白やドラッグ不可、詳細画面の長いタイトル省略、複数訪問時のキャンバス遷移ずれを修正',
          'スレッド間のカバー画像混入防止、サムネイル伏せ字の競合対策、アトミック削除、待機ウィンドウの自動メモリ解放とホットキー分岐を強化',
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
