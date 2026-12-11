import { describe, expect, it } from 'vitest';

import {
  calcDeltaPercent,
  comboToKeyCodes,
  computeInputStylePoint,
  formatCompactCount,
  formatWristDistance,
  getKeyboardLayout,
  heatLevel,
  hotkeyAccelToCodes,
  TKL_GRID_COLUMNS,
  TKL_ROWS,
  TKL_TOTAL_UNITS,
} from './tklLayout';

describe('87-key TKL physical layout & helpers', () => {
  it('contains exactly 87 unique physical keyCodes', () => {
    const codes = new Set<string>();
    let keyCount = 0;
    for (const row of TKL_ROWS) {
      for (const slot of row) {
        if (slot.kind === 'key') {
          keyCount += 1;
          codes.add(slot.code);
        }
      }
    }
    expect(keyCount).toBe(87);
    expect(codes.size).toBe(87);
    expect(codes.has('Escape')).toBe(true);
    expect(codes.has('PrintScreen')).toBe(true);
    expect(codes.has('Pause')).toBe(true);
    expect(codes.has('ContextMenu')).toBe(true);
    expect(codes.has('ArrowUp')).toBe(true);
  });

  it('aligns every row to exact 18.5u (74 quarter-unit grid columns)', () => {
    for (const row of TKL_ROWS) {
      const units = row.reduce((sum, s) => sum + s.u, 0);
      expect(units).toBe(TKL_TOTAL_UNITS);
      const cols = row.reduce((sum, s) => sum + Math.round(s.u * 4), 0);
      expect(cols).toBe(TKL_GRID_COLUMNS);
    }
  });

  it('maps heat levels accurately in log and linear modes', () => {
    expect(heatLevel(0, 1000, 'log')).toBe(0);
    expect(heatLevel(1000, 1000, 'log')).toBe(4);
    expect(heatLevel(5, 1000, 'log')).toBeGreaterThanOrEqual(1);
    // Log scaling lifts mid-frequency letters vs linear scaling
    expect(heatLevel(80, 1000, 'log')).toBeGreaterThan(heatLevel(80, 1000, 'linear'));
    expect(heatLevel(100, 1000, 'linear')).toBe(1);
    expect(heatLevel(900, 1000, 'linear')).toBe(4);
  });

  it('formats wrist distances, compact counts, and deltas cleanly', () => {
    expect(formatWristDistance(0)).toEqual({ value: '0.0', unit: 'm' });
    expect(formatWristDistance(0.45)).toEqual({ value: '45', unit: 'cm' });
    expect(formatWristDistance(42.64)).toEqual({ value: '42.6', unit: 'm' });
    expect(formatWristDistance(1284)).toEqual({ value: '1.28', unit: 'km' });
    expect(formatCompactCount(12840)).toBe('12.8k');
    expect(calcDeltaPercent(120, 100)).toBe(20);
    expect(calcDeltaPercent(120, 0)).toBeNull();
  });

  it('computes 2D input-style coordinates and maps combo strings to TKL keyCodes', () => {
    const coder = computeInputStylePoint({
      keystrokes: 3600,
      mouseMeters: 12,
      clicks: 80,
      activeSecs: 1800,
    });
    const browser = computeInputStylePoint({
      keystrokes: 120,
      mouseMeters: 65,
      clicks: 420,
      activeSecs: 1800,
    });
    expect(coder.x).toBeGreaterThan(80);
    expect(coder.y).toBeGreaterThan(browser.y);
    expect(browser.x).toBeLessThan(30);

    const codes = comboToKeyCodes('Ctrl+Shift+P');
    expect(codes).toContain('ControlLeft');
    expect(codes).toContain('ShiftLeft');
    expect(codes).toContain('KeyP');
  });

  it('aligns every preset keyboard layout (87 TKL, 75%, 65%, 104) to exact grid columns', () => {
    for (const preset of ['tkl87', 'compact75', 'compact65', 'full104'] as const) {
      const geo = getKeyboardLayout(preset);
      expect(geo.rows.length).toBeGreaterThanOrEqual(5);
      for (const row of geo.rows) {
        const units = row.reduce((sum, s) => sum + s.u, 0);
        expect(units).toBeCloseTo(geo.totalUnits, 5);
        const cols = row.reduce((sum, s) => sum + Math.round(s.u * 4), 0);
        expect(cols).toBe(geo.gridColumns);
      }
    }
  });

  it('maps global shortcut accelerators to W3C keyCodes for 3D SVG keyboard spotlight', () => {
    expect(hotkeyAccelToCodes('Ctrl+Shift+A')).toEqual(['ControlLeft', 'ShiftLeft', 'KeyA']);
    expect(hotkeyAccelToCodes('Alt+V')).toEqual(['AltLeft', 'KeyV']);
    expect(hotkeyAccelToCodes('F1')).toEqual(['F1']);
    expect(hotkeyAccelToCodes('Super+Space')).toEqual(['MetaLeft', 'Space']);
    expect(hotkeyAccelToCodes('')).toEqual([]);
  });
});
