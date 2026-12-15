// Apple macOS Sequoia 系统设置风格：顶部纯净 3D 等轴测 / 分层线框硬件蓝图 + 原生 insetGrouped 列表行。
// 零冗余悬浮气泡、零盒中盒堆砌、零霓虹按钮，严格统一于 ClipFlow 的 macOS 原生设计语言。

import './hardware-studio.css';

import { useQuery } from '@tanstack/react-query';
import { Keyboard, Mouse, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { inputStats } from '@/lib/ipc';
import type {
  DetectedInputDevice,
  HardwareFinish,
  KeyboardLayoutPreset,
  MouseShapePreset,
  Settings,
} from '@/lib/types';
import { Button, Segmented, Select } from '@/ui/controls';
import { notify } from '@/ui/overlays';
import { Row } from '@/views/main/settingsParts';

import { IsometricHardwareSvg } from './IsometricHardwareSvg';

interface InputHardwareSettingsPanelProps {
  settings: Settings;
  set: (patch: (d: Settings) => void) => void;
}

type BlueprintMode = 'isometric' | 'exploded';

function connLabel(conn: DetectedInputDevice['connection'], t: (k: string) => string): string {
  if (conn === 'bluetooth') return t('settings.inputStats.connBluetooth');
  if (conn === 'wireless_24g') return t('settings.inputStats.connWireless24g');
  return t('settings.inputStats.connWired');
}

export function InputHardwareSettingsPanel({ settings, set }: InputHardwareSettingsPanelProps) {
  const { t } = useTranslation();
  const cfg = settings.inputStats;
  const [viewMode, setViewMode] = useState<BlueprintMode>('isometric');

  const hwQuery = useQuery({
    queryKey: ['input-stats-hardware'],
    queryFn: inputStats.hardware,
    refetchInterval: () => (document.hidden ? false : 3500),
    staleTime: 1500,
  });

  // 捕获后台按键心跳，让上方 3D 线框键帽同步柔和点亮
  const [pulseKeys, setPulseKeys] = useState<Set<string>>(() => new Set());
  const pulseTimer = useRef<number | null>(null);
  useEvent('input-stats-tick', (tick) => {
    if (document.hidden || !tick.recentKeys?.length) return;
    setPulseKeys(new Set(tick.recentKeys));
    if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
    pulseTimer.current = window.setTimeout(() => {
      setPulseKeys(new Set());
      pulseTimer.current = null;
    }, 520);
  });
  useEffect(
    () => () => {
      if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
    },
    [],
  );

  const hw = hwQuery.data;
  const keyboards = useMemo(() => hw?.keyboards ?? [], [hw?.keyboards]);
  const mice = useMemo(() => hw?.mice ?? [], [hw?.mice]);

  const activeKeyboard = useMemo<DetectedInputDevice | null>(() => {
    if (keyboards.length === 0) return null;
    if (cfg?.selectedKeyboardId) {
      const matched = keyboards.find((k) => k.id === cfg.selectedKeyboardId);
      if (matched) return matched;
    }
    return keyboards.find((k) => k.isActive) ?? keyboards[0] ?? null;
  }, [keyboards, cfg?.selectedKeyboardId]);

  const activeMouse = useMemo<DetectedInputDevice | null>(() => {
    if (mice.length === 0) return null;
    if (cfg?.selectedMouseId) {
      const matched = mice.find((m) => m.id === cfg.selectedMouseId);
      if (matched) return matched;
    }
    return mice.find((m) => m.isActive) ?? mice[0] ?? null;
  }, [mice, cfg?.selectedMouseId]);

  // 首次检测到真实外设且开启自动适配时自动落盘一次
  const didInitialAutoAdapt = useRef(false);
  useEffect(() => {
    if (didInitialAutoAdapt.current || !hw || !cfg?.autoAdaptHardware) return;
    const needKb = !cfg.selectedKeyboardId && activeKeyboard !== null;
    const needMouse = !cfg.selectedMouseId && activeMouse !== null;
    if (!needKb && !needMouse) {
      didInitialAutoAdapt.current = true;
      return;
    }
    didInitialAutoAdapt.current = true;
    set((d) => {
      if (needKb && activeKeyboard) {
        d.inputStats.selectedKeyboardId = activeKeyboard.id;
        if (activeKeyboard.suggestedLayout) {
          d.inputStats.keyboardLayout = activeKeyboard.suggestedLayout;
        }
        d.inputStats.keyboardFinish = activeKeyboard.suggestedFinish;
      }
      if (needMouse && activeMouse) {
        d.inputStats.selectedMouseId = activeMouse.id;
        if (activeMouse.suggestedShape) {
          d.inputStats.mouseShape = activeMouse.suggestedShape;
        }
        d.inputStats.mouseFinish = activeMouse.suggestedFinish;
      }
    });
  }, [
    hw,
    cfg?.autoAdaptHardware,
    cfg?.selectedKeyboardId,
    cfg?.selectedMouseId,
    activeKeyboard,
    activeMouse,
    set,
  ]);

  const selectKeyboardById = (id: string) => {
    const dev = keyboards.find((k) => k.id === id);
    if (!dev) return;
    set((d) => {
      d.inputStats.selectedKeyboardId = dev.id;
      if (d.inputStats.autoAdaptHardware) {
        if (dev.suggestedLayout) d.inputStats.keyboardLayout = dev.suggestedLayout;
        d.inputStats.keyboardFinish = dev.suggestedFinish;
      }
    });
  };

  const selectMouseById = (id: string) => {
    const dev = mice.find((m) => m.id === id);
    if (!dev) return;
    set((d) => {
      d.inputStats.selectedMouseId = dev.id;
      if (d.inputStats.autoAdaptHardware) {
        if (dev.suggestedShape) d.inputStats.mouseShape = dev.suggestedShape;
        d.inputStats.mouseFinish = dev.suggestedFinish;
      }
    });
  };

  const applyAutoAdapt = () => {
    if (!activeKeyboard && !activeMouse) {
      notify.info(t('settings.inputStats.noHardwareFound'));
      return;
    }
    set((d) => {
      d.inputStats.autoAdaptHardware = true;
      if (activeKeyboard) {
        d.inputStats.selectedKeyboardId = activeKeyboard.id;
        if (activeKeyboard.suggestedLayout) {
          d.inputStats.keyboardLayout = activeKeyboard.suggestedLayout;
        }
        d.inputStats.keyboardFinish = activeKeyboard.suggestedFinish;
      }
      if (activeMouse) {
        d.inputStats.selectedMouseId = activeMouse.id;
        if (activeMouse.suggestedShape) {
          d.inputStats.mouseShape = activeMouse.suggestedShape;
        }
        d.inputStats.mouseFinish = activeMouse.suggestedFinish;
        if (activeMouse.suggestedDpi) {
          d.inputStats.mouseDpi = activeMouse.suggestedDpi;
        }
      }
    });
    notify.success(
      t('settings.inputStats.autoAdaptedToast', {
        kb: activeKeyboard?.name ?? '87-Key TKL',
        mouse: activeMouse?.name ?? 'Mouse',
      }),
    );
  };

  const keyboardDisplayName =
    cfg?.customKeyboardName?.trim() || activeKeyboard?.name || t('settings.inputStats.defaultKbName');
  const mouseDisplayName =
    cfg?.customMouseName?.trim() || activeMouse?.name || t('settings.inputStats.defaultMouseName');

  const layout: KeyboardLayoutPreset = cfg?.keyboardLayout ?? 'tkl87';
  const kbFinish: HardwareFinish = cfg?.keyboardFinish ?? 'silver';
  const mouseShape: MouseShapePreset = cfg?.mouseShape ?? 'symmetrical';
  const mouseFinish: HardwareFinish = cfg?.mouseFinish ?? 'obsidian';
  const mouseDpi = cfg?.mouseDpi ?? 800;
  const measuredHz = hw?.measuredMouseHz ?? 0;

  return (
    <>
      {/* 顶部纯净 Apple 硬件蓝图画布（无遮挡悬浮条，下方 0.5px 原生分割线） */}
      <div className="hw-mac-hero">
        <IsometricHardwareSvg
          mode={viewMode}
          layoutPreset={layout}
          keyboardFinish={kbFinish}
          mouseFinish={mouseFinish}
          highlightKeys={['AltLeft', 'Space']}
          previewScene="hardware"
          showMouse
          mouseShape={mouseShape}
          mouseDpi={mouseDpi}
          keyboardName={keyboardDisplayName}
          mouseName={mouseDisplayName}
          explodedSpread
          pulseKeys={pulseKeys}
        />
      </div>

      {/* 原生 macOS insetGrouped 设置行 */}
      <Row
        title={t('settings.inputStats.studioView')}
        desc={t('settings.inputStats.isoSvgHint')}
      >
        <div className="hw-mac-actions">
          <Segmented
            value={viewMode}
            options={[
              { value: 'isometric' as BlueprintMode, label: t('settings.inputStats.modeIsoSvg') },
              { value: 'exploded' as BlueprintMode, label: t('settings.inputStats.modeExplodedSvg') },
            ]}
            onChange={setViewMode}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={RefreshCw}
            onClick={() => void hwQuery.refetch()}
            title={t('settings.inputStats.rescanHardware')}
          >
            {t('settings.inputStats.rescanHardware')}
          </Button>
          <Button size="sm" onClick={applyAutoAdapt}>
            {t('settings.inputStats.autoAdaptNow')}
          </Button>
        </div>
      </Row>

      <Row
        title={
          <span className="hw-mac-dev-title">
            <Keyboard size={14} strokeWidth={1.8} className="hw-mac-dev-icon" />
            <span>{t('settings.inputStats.myKeyboard')}</span>
            {activeKeyboard?.isActive && (
              <span className="hw-mac-live-dot" title={t('settings.inputStats.deviceActive')} />
            )}
          </span>
        }
        desc={
          activeKeyboard
            ? `${connLabel(activeKeyboard.connection, t)} · ${activeKeyboard.specBadge}`
            : t('settings.inputStats.noKeyboardDetected')
        }
      >
        {keyboards.length > 1 ? (
          <Select
            value={activeKeyboard?.id ?? ''}
            width={230}
            options={keyboards.map((k) => ({
              value: k.id,
              label: k.isActive ? `${k.name} (${t('settings.inputStats.deviceActive')})` : k.name,
            }))}
            onChange={selectKeyboardById}
          />
        ) : (
          <span className="set-row__value">{keyboardDisplayName}</span>
        )}
      </Row>

      <Row
        title={
          <span className="hw-mac-dev-title">
            <Mouse size={14} strokeWidth={1.8} className="hw-mac-dev-icon" />
            <span>{t('settings.inputStats.myMouse')}</span>
            {activeMouse?.isActive && (
              <span className="hw-mac-live-dot" title={t('settings.inputStats.deviceActive')} />
            )}
          </span>
        }
        desc={
          activeMouse
            ? `${connLabel(activeMouse.connection, t)} · ${activeMouse.specBadge}${measuredHz > 0 ? ` · ${measuredHz}\u00A0Hz` : ''}`
            : t('settings.inputStats.noMouseDetected')
        }
      >
        {mice.length > 1 ? (
          <Select
            value={activeMouse?.id ?? ''}
            width={230}
            options={mice.map((m) => ({
              value: m.id,
              label: m.isActive ? `${m.name} (${t('settings.inputStats.deviceActive')})` : m.name,
            }))}
            onChange={selectMouseById}
          />
        ) : (
          <span className="set-row__value">{mouseDisplayName}</span>
        )}
      </Row>
    </>
  );
}
