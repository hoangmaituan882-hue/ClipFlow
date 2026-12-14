import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

describe('i18n dynamic bundle loading', () => {
  beforeEach(() => {
    vi.resetModules();
    invokeMock.mockReset();
  });

  it('cold-starts ja-JP by also loading en-US so missing ja-JP keys fall back to en-US', async () => {
    const { default: i18n, setLanguage } = await import('./index');
    expect(i18n.hasResourceBundle('ja-JP', 'translation')).toBe(false);
    expect(i18n.hasResourceBundle('en-US', 'translation')).toBe(false);

    await setLanguage('ja-JP');
    expect(i18n.language).toBe('ja-JP');
    expect(i18n.hasResourceBundle('ja-JP', 'translation')).toBe(true);
    expect(i18n.hasResourceBundle('en-US', 'translation')).toBe(true);
    expect(i18n.t('nav.library')).not.toBe('nav.library');

    // 验证 en-US 独有键在 ja-JP 下能通过 fallbackLng 命中，而非裸 key
    i18n.addResource('en-US', 'translation', '__testFallbackOnlyKey__', 'English Fallback Value');
    expect(i18n.t('__testFallbackOnlyKey__')).toBe('English Fallback Value');
  });

  it('resolves system language via explicit { setting: "system" } IPC and ignores stale system replies after explicit switch', async () => {
    let resolveSystem!: (lang: string) => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveSystem = resolve;
        }),
    );

    const { default: i18n, setLanguage } = await import('./index');
    const pendingSystem = setLanguage('system');
    expect(invokeMock).toHaveBeenCalledWith('ui_language', { setting: 'system' });

    // 在 system IPC 返回前用户手动切换到 zh-CN，迟到的 en-US 回复不得覆盖
    await setLanguage('zh-CN');
    expect(i18n.language).toBe('zh-CN');

    resolveSystem('en-US');
    await pendingSystem;
    expect(i18n.language).toBe('zh-CN');
    expect(i18n.t('nav.library')).not.toBe('nav.library');
  });

  it('applies resolved OS language when setLanguage("system") completes without superseding switch', async () => {
    invokeMock.mockResolvedValueOnce('en-US');
    const { default: i18n, setLanguage } = await import('./index');

    await setLanguage('system');
    expect(invokeMock).toHaveBeenCalledWith('ui_language', { setting: 'system' });
    expect(i18n.language).toBe('en-US');
    expect(i18n.hasResourceBundle('en-US', 'translation')).toBe(true);
    expect(i18n.t('nav.library')).not.toBe('nav.library');
  });
});
