import { describe, expect, it } from 'vitest';

import {
  APPLE_SPRING_BOUNCY,
  APPLE_SPRING_SMOOTH,
  APPLE_SPRING_SNAPPY,
  appleSpringParams,
  buildMotionTokenMap,
  formatMotionTokensCss,
  getClampedClickOrigin,
  getCurveForKind,
  isKindModified,
  MOTION_DEFAULTS,
  MOTION_EXPRESSIVE_PRESET,
  MOTION_MACOS_PRESET,
  PANEL_DEFAULT_LINEAR,
  projectVelocity,
  rubberBandOffset,
  sampleAppleSpring,
  sampleCubicBezier,
  sampleSpringFromRatio,
  sampleSpringFromStiffness,
  staggerDelayMs,
} from './motion';

describe('motion spring & curve math', () => {
  it('defaults globally to the taut macOS native fluid spring preset', () => {
    expect(MOTION_DEFAULTS).toEqual(MOTION_MACOS_PRESET);

    const macMenu = getCurveForKind('menu', MOTION_DEFAULTS, 1);
    const exprMenu = getCurveForKind('menu', MOTION_EXPRESSIVE_PRESET, 1);
    expect(macMenu.overshootPct).toBeGreaterThan(0);
    expect(macMenu.overshootPct).toBeLessThan(2);
    expect(macMenu.overshootPct).toBeLessThan(exprMenu.overshootPct);
    expect(macMenu.durationMs).toBeLessThan(exprMenu.durationMs);

    const macPanel = getCurveForKind('panel', MOTION_DEFAULTS, 1);
    const exprPanel = getCurveForKind('panel', MOTION_EXPRESSIVE_PRESET, 1);
    expect(MOTION_DEFAULTS.panelDampingRatio).toBeGreaterThan(MOTION_EXPRESSIVE_PRESET.panelDampingRatio);
    expect(macPanel.overshootPct).toBeLessThan(exprPanel.overshootPct);
  });

  it('matches expressive 2a cubic-bezier(0.2, 1.45, 0.35, 1) overshoot (~6.6%) and bounds', () => {
    const expr = sampleCubicBezier(0.2, 1.45, 0.35, 1, 360);
    expect(expr.overshootPct).toBeCloseTo(6.6, 1);
    expect(expr.peakMs).toBeGreaterThan(100);
    expect(expr.peakMs).toBeLessThan(300);

    const flat = sampleCubicBezier(0.2, 1.0, 0.35, 1, 360);
    expect(flat.overshootPct).toBe(0);

    const maxBounce = sampleCubicBezier(0.2, 2.2, 0.35, 1, 360);
    expect(maxBounce.overshootPct).toBeGreaterThan(30);
    expect(maxBounce.overshootPct).toBeLessThan(35);
  });

  it('produces exact 2c linear() spring at dampingRatio=0.68 (~5.4% overshoot) and taut macOS ζ=0.82', () => {
    const exprPanel = sampleSpringFromRatio(0.68, 180);
    expect(exprPanel.css).toBe(PANEL_DEFAULT_LINEAR);
    expect(exprPanel.overshootPct).toBeCloseTo(5.4, 1);
    expect(exprPanel.durationMs).toBe(180);

    const macPanel = sampleSpringFromRatio(0.82, 171);
    expect(macPanel.overshootPct).toBeGreaterThan(0.5);
    expect(macPanel.overshootPct).toBeLessThan(2);

    const critical = sampleSpringFromRatio(1, 180);
    expect(critical.overshootPct).toBe(0);
    expect(critical.css.startsWith('linear(')).toBe(true);
  });

  it('matches WWDC23 Spring(duration:bounce:) conversion and WWDC18 projection & rubber-band physics', () => {
    const smoothParams = appleSpringParams(APPLE_SPRING_SMOOTH.duration, APPLE_SPRING_SMOOTH.bounce);
    expect(smoothParams.dampingRatio).toBe(1);
    const smooth = sampleAppleSpring(APPLE_SPRING_SMOOTH.duration, APPLE_SPRING_SMOOTH.bounce);
    expect(smooth.overshootPct).toBe(0);

    const snappy = sampleAppleSpring(APPLE_SPRING_SNAPPY.duration, APPLE_SPRING_SNAPPY.bounce);
    const bouncy = sampleAppleSpring(APPLE_SPRING_BOUNCY.duration, APPLE_SPRING_BOUNCY.bounce);
    expect(snappy.overshootPct).toBeGreaterThan(0);
    expect(bouncy.overshootPct).toBeGreaterThan(snappy.overshootPct);

    // WWDC18 momentum projection: v=1000 px/s, r=0.998 -> 499 px
    expect(projectVelocity(1000, 0.998)).toBeCloseTo(499, 0);
    // WWDC18 rubber-band resistance monotonically bounded below dimension
    const rbSmall = rubberBandOffset(100, 600, 0.55);
    const rbLarge = rubberBandOffset(1000, 600, 0.55);
    expect(rbSmall).toBeGreaterThan(0);
    expect(rbSmall).toBeLessThan(100);
    expect(rbLarge).toBeGreaterThan(rbSmall);
    expect(rbLarge).toBeLessThan(600);
    expect(rubberBandOffset(-100, 600, 0.55)).toBeCloseTo(-rbSmall, 5);
  });

  it('matches 2d click-preview spring stiffness=600, damping=34 (macOS) and 26 (expressive)', () => {
    const exprSpring = sampleSpringFromStiffness(600, 26, 1);
    expect(exprSpring.durationMs).toBeGreaterThanOrEqual(520);
    expect(exprSpring.durationMs).toBeLessThanOrEqual(560);
    const exprSizeOvershoot = (1 - MOTION_EXPRESSIVE_PRESET.previewScale) * exprSpring.overshootPct;
    expect(exprSizeOvershoot).toBeGreaterThan(2.5);
    expect(exprSizeOvershoot).toBeLessThan(3.6);

    const macSpring = sampleSpringFromStiffness(600, MOTION_DEFAULTS.previewDamping, 1);
    expect(macSpring.durationMs).toBeLessThan(exprSpring.durationMs);
    expect(macSpring.overshootPct).toBeLessThan(exprSpring.overshootPct);
  });

  it('scales durations accurately for 0.25x playback slow motion', () => {
    const normal = buildMotionTokenMap(MOTION_DEFAULTS, 1);
    const slow = buildMotionTokenMap(MOTION_DEFAULTS, 0.25);
    expect(normal['--cn-m-menu-dur']).toBe('281ms');
    expect(slow['--cn-m-menu-dur']).toBe('1123ms');
    expect(normal['--cn-m-toolbar-content-lag']).toBe('12ms');
    expect(normal['--cn-m-toolbar-btn-lag']).toBe('18ms');
    expect(slow['--cn-m-toolbar-btn-lag']).toBe('72ms');

    const curveSlow = getCurveForKind('menu', MOTION_DEFAULTS, 0.25);
    expect(curveSlow.durationMs).toBe(1123);
  });

  it('caps list stagger at 8 items and clamps click origins inside element bounds', () => {
    expect(staggerDelayMs(0, 24, 8)).toBe(0);
    expect(staggerDelayMs(5, 24, 8)).toBe(120);
    expect(staggerDelayMs(8, 24, 8)).toBe(192);
    expect(staggerDelayMs(25, 24, 8)).toBe(192);

    const rect = { left: 100, top: 200, width: 400, height: 300 } as DOMRect;
    expect(getClampedClickOrigin(rect, 250, 320)).toBe('150px 120px');
    expect(getClampedClickOrigin(rect, 10, 900)).toBe('0px 300px');
    expect(getClampedClickOrigin(rect, null, null)).toBe('center center');
  });

  it('detects per-kind modification and exports copyable ClipFlow CSS tokens', () => {
    expect(isKindModified('menu', MOTION_DEFAULTS)).toBe(false);
    expect(isKindModified('menu', { ...MOTION_DEFAULTS, menuOffset: 12 })).toBe(true);
    expect(isKindModified('panel', { ...MOTION_DEFAULTS, menuOffset: 12 })).toBe(false);

    const css = formatMotionTokensCss(MOTION_DEFAULTS);
    expect(css).toContain(':root {');
    expect(css).toContain('--cn-m-menu-squash-y: 0.94;');
    expect(css).toContain('--cn-m-panel-curve: linear(');
    expect(css).toContain('--cn-m-preview-scale: 0.86;');
  });
});
