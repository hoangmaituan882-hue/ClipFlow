// 伴侣功能插件商店类型定义（与 Rust `src-tauri/src/plugins/mod.rs` 和 `settings.rs` 一一对应）。

export interface PluginPref {
  showInSidebar: boolean;
  autoStart: boolean;
  stopOnExit: boolean;
  linkedPath: string | null;
}

export interface PluginsSettings {
  items: Record<string, PluginPref>;
}

export type PluginInstallMode = 'managed' | 'linked' | 'none';

export type PluginDownloadStage = 'fetching' | 'downloading' | 'verifying' | 'extracting' | 'done' | 'error';

export interface PluginDownloadProgress {
  id: string;
  stage: PluginDownloadStage;
  downloaded: number;
  total: number | null;
  progress: number | null;
  error: string | null;
}

export interface PluginInfo {
  id: string;
  name: string;
  repo: string;
  repoUrl: string;
  version: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  icon: string;
  accent: string;
  techStack: string;
  memoryFootprint: string;
  /** 运行中由操作系统实测的工作集内存（字节），未运行时为 null */
  memoryBytes: number | null;
  description: string;
  exeName: string;
  installed: boolean;
  installMode: PluginInstallMode;
  exePath: string | null;
  installDir: string | null;
  sizeBytes: number;
  downloadSizeBytes: number;
  releaseNotes: string | null;
  releaseUrl: string | null;
  lastCheckedMs: number | null;
  running: boolean;
  pid: number | null;
  downloading: boolean;
  detectedLocalPath: string | null;
  hasDownload: boolean;
  pref: PluginPref;
}
