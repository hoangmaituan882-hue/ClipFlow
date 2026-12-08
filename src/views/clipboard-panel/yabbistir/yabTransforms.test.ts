import { describe, expect, it } from 'vitest';

import {
  buildTransformsForItem,
  decodeBase64,
  encodeBase64,
  formatHex,
  formatHsl,
  formatJsonMinify,
  formatJsonPretty,
  formatOklch,
  formatRgb,
  highlightCode,
  letterTileForHost,
  looksLikeCode,
  matchGeneratorCommands,
  parseColor,
  ShiftTapDetector,
  stripTrackingParams,
  uuidV4,
  uuidV7,
  type YabTransformLabels,
} from './yabTransforms';

describe('yabTransforms', () => {
  it('converts colors accurately (HEX / RGB / HSL / OKLCH)', () => {
    const c = parseColor('#C8A27C');
    expect(c).toEqual({ r: 200, g: 162, b: 124, a: 1 });
    expect(formatHex(c!)).toBe('#C8A27C');
    expect(formatRgb(c!)).toBe('rgb(200, 162, 124)');
    expect(formatHsl(c!)).toBe('hsl(30, 41%, 64%)');
    expect(formatOklch(c!)).toMatch(/^oklch\(\d+\.\d% \d+\.\d{3} \d+\.\d\)$/);
  });

  it('encodes and strictly validates Base64', () => {
    const enc = encodeBase64('hello 世界');
    expect(decodeBase64(enc)).toBe('hello 世界');
    expect(decodeBase64('short')).toBeNull();
    expect(decodeBase64('not valid base64!')).toBeNull();
  });

  it('generates valid UUID v4 and monotonic RFC 9562 v7', () => {
    expect(uuidV4()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const a = uuidV7();
    const b = uuidV7();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(b > a).toBe(true);
  });

  it('strips URL tracking parameters while preserving real params', () => {
    expect(stripTrackingParams('https://example.com/p?id=42&utm_source=x&fbclid=abc')).toBe('https://example.com/p?id=42');
    expect(stripTrackingParams('https://example.com/p?id=42')).toBeNull();
  });

  it('formats and minifies JSON', () => {
    const pretty = formatJsonPretty('{"a":1,"b":[2,3]}');
    expect(pretty).toContain('\n  "a": 1');
    expect(formatJsonMinify(pretty!)).toBe('{"a":1,"b":[2,3]}');
  });

  it('detects code snippets and syntax highlights SQL/JS tokens', () => {
    expect(looksLikeCode('SELECT id, email FROM users WHERE active = 1')).toBe(true);
    expect(looksLikeCode('docker compose up -d db')).toBe(true);
    expect(looksLikeCode('明天下午两点开会')).toBe(false);
    const tokens = highlightCode('SELECT "ok", 42 -- note');
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'SELECT')).toBe(true);
    expect(tokens.some((t) => t.kind === 'string' && t.text === '"ok"')).toBe(true);
    expect(tokens.some((t) => t.kind === 'number' && t.text === '42')).toBe(true);
    expect(tokens.some((t) => t.kind === 'comment' && t.text === '-- note')).toBe(true);
  });

  it('derives deterministic letter tiles for hosts', () => {
    const a = letterTileForHost('www.github.com');
    const b = letterTileForHost('github.com');
    expect(a).toEqual(b);
    expect(a.letter).toBe('G');
  });

  it('detects bare Shift tap within 450ms and rejects Shift+Enter', () => {
    const det = new ShiftTapDetector();
    det.onKeyDown({ key: 'Shift', repeat: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: true } as KeyboardEvent, 100);
    expect(det.onKeyUp({ key: 'Shift' } as KeyboardEvent, 300)).toBe(true);

    det.onKeyDown({ key: 'Shift', repeat: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: true } as KeyboardEvent, 1000);
    det.onKeyDown({ key: 'Enter', repeat: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: true } as KeyboardEvent, 1050);
    expect(det.onKeyUp({ key: 'Shift' } as KeyboardEvent, 1100)).toBe(false);
  });

  it('assigns section icons (omitting default) and live generator command values', () => {
    const labels: YabTransformLabels = {
      sectionDefault: 'Default',
      sectionTarget: 'To Explorer',
      sectionBuiltin: 'DATO OCR',
      sectionBase64: 'Base64',
      sectionConvert: 'Convert',
      sectionUrl: 'Link',
      sectionJson: 'JSON',
      sectionText: 'Text',
      sectionDato: 'DATO OCR',
      explorerPasteFile: 'Paste as File',
      explorerPasteFileHint: 'File',
      explorerDestHint: 'To active Explorer folder',
      imgJpeg: 'Convert to JPEG',
      imgPng: 'Convert to PNG',
      imgHalf: 'Resize 50%',
      pastePlain: 'Paste plain',
      base64Decode: 'Decode',
      base64Encode: 'Encode',
      colorRgb: 'RGB',
      colorHsl: 'HSL',
      colorOklch: 'OKLCH',
      colorHex: 'HEX',
      colorSwiftUI: 'SwiftUI',
      urlStripTracking: 'Strip',
      urlDecode: 'URL Decode',
      urlEncode: 'URL Encode',
      jsonPretty: 'Pretty',
      jsonMinify: 'Minify',
      textUpper: 'Upper',
      textLower: 'Lower',
      textTrim: 'Trim',
      datoOcr: 'OCR',
      datoOcrHint: 'Extract text',
      datoTranslate: 'Translate',
      datoTranslateHint: 'Built-in translator',
      datoPin: 'Pin',
      datoPinHint: 'Float on screen',
      cmdUuid4: 'UUID v4',
      cmdUuid7: 'UUID v7',
      cmdTimestamp: 'Unix',
      cmdIsoTime: 'ISO',
    };
    const baseItem = {
      id: 1,
      type: 'text',
      preview: 'hello world',
      sourceApp: null,
      sourceIcon: null,
      pinned: false,
      favorite: false,
      hasHtml: false,
      note: null,
      groupId: null,
      files: [],
      filePath: null,
      thumbPath: null,
      width: null,
      height: null,
      sizeBytes: null,
      charCount: 11,
      createdAt: 0,
      lastUsedAt: 0,
      remote: false,
      deviceKind: null,
      otpExpiresAt: null,
    };
    const item = baseItem as never;
    const trs = buildTransformsForItem(item, 'hello world', labels, 'base64.encode');
    expect(trs[0]?.section).toBe('default');
    expect(trs[0]?.sectionIcon).toBeNull();
    expect(trs.find((t) => t.id === 'text.upper')?.sectionIcon).toBe('text');
    expect(trs.find((t) => t.id === 'dato.translate')?.resultIcon).toBe('translate');

    const cmds = matchGeneratorCommands('uuid', labels);
    expect(cmds.length).toBe(2);
    expect(cmds[0]?.icon).toBe('hash');
    expect(cmds[0]?.run()).toBe(cmds[0]?.hint);

    // Target-aware Explorer section + native image transforms
    const explorerTrs = buildTransformsForItem(item, 'hello world', labels, null, 'explorer');
    expect(explorerTrs[0]?.id).toBe('target.pasteAsFile');
    expect(explorerTrs[0]?.sectionIcon).toBe('target');
    expect(explorerTrs[0]?.canCopy).toBe(true);

    const imgItem = { ...baseItem, type: 'image', width: 1200, height: 800, preview: null } as never;
    const imgTrs = buildTransformsForItem(imgItem, '', labels, null, 'explorer');
    expect(imgTrs[0]?.id).toBe('target.pasteAsFile');
    expect(imgTrs.some((t) => t.id === 'convert.imgJpeg' && t.hint === 'JPG · 1200×800')).toBe(true);
    expect(imgTrs.some((t) => t.id === 'convert.imgPng' && t.hint === 'PNG · 1200×800')).toBe(true);
    expect(imgTrs.some((t) => t.id === 'convert.imgHalf' && t.hint === 'PNG · 600×400')).toBe(true);
  });
});
