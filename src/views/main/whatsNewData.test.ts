import { describe, expect, it } from 'vitest';

import {
  normalizeVersion,
  pickWhatsNewLocale,
  shouldAutoShowUpdate,
  shouldAutoShowWhatsNew,
  WHATS_NEW_RELEASE,
} from './whatsNewData';

describe('whatsNewData', () => {
  it('normalizes version strings with or without v prefix', () => {
    expect(normalizeVersion('v0.8.0')).toBe('0.8.0');
    expect(normalizeVersion(' 0.8.0 ')).toBe('0.8.0');
    expect(normalizeVersion(undefined)).toBe('');
  });

  it('auto-shows What\'s New only on matching release when unseen and no newer update pending', () => {
    const v = WHATS_NEW_RELEASE.version;
    expect(shouldAutoShowWhatsNew(v, null, false)).toBe(true);
    expect(shouldAutoShowWhatsNew(`v${v}`, '0.7.0', false)).toBe(true);
    expect(shouldAutoShowWhatsNew(v, v, false)).toBe(false);
    expect(shouldAutoShowWhatsNew(v, null, true)).toBe(false);
    expect(shouldAutoShowWhatsNew('0.7.0', null, false)).toBe(false);
    expect(shouldAutoShowWhatsNew(undefined, null, false)).toBe(false);
  });

  it('auto-shows update prompt once per available non-skipped version', () => {
    expect(shouldAutoShowUpdate('0.8.1', '', null)).toBe(true);
    expect(shouldAutoShowUpdate('v0.8.1', '0.8.0', '0.8.0')).toBe(true);
    expect(shouldAutoShowUpdate('0.8.1', '0.8.1', null)).toBe(false);
    expect(shouldAutoShowUpdate('0.8.1', '', '0.8.1')).toBe(false);
    expect(shouldAutoShowUpdate(undefined, '', null)).toBe(false);
  });

  it('picks localized release content for zh, ja, and fallback en', () => {
    expect(pickWhatsNewLocale('zh-CN').eyebrow).toContain(WHATS_NEW_RELEASE.version);
    expect(pickWhatsNewLocale('ja-JP').title).toContain('0.8');
    expect(pickWhatsNewLocale('en-US').highlights).toHaveLength(4);
    expect(pickWhatsNewLocale('fr-FR').title).toBe(WHATS_NEW_RELEASE.locales['en-US'].title);
  });
});
