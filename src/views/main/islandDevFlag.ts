// 灵动岛「开发者实验室」跨页跳转标记（与 IslandDeveloperPane 样式解耦，避免设置页拉入 8.5k 行 island.css）。

const DEV_TAB_STORAGE_KEY = 'clipflow:island-studio-dev-tab';

export function requestIslandDeveloperTab() {
  try {
    window.sessionStorage.setItem(DEV_TAB_STORAGE_KEY, '1');
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(new CustomEvent('clipflow:island-studio-developer'));
}

export function consumeIslandDeveloperTab(): boolean {
  try {
    if (window.sessionStorage.getItem(DEV_TAB_STORAGE_KEY) === '1') {
      window.sessionStorage.removeItem(DEV_TAB_STORAGE_KEY);
      return true;
    }
  } catch {
    // ignore storage errors
  }
  return false;
}
