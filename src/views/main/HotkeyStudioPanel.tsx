// Apple macOS Sequoia 系统设置风格快捷键可视化面板：
// 顶部纯净 3D 等轴测 / 分层线框 SVG 实时高亮当前功能键位与演示预览窗；
// 下方回归纯正 macOS 原生 insetGrouped 分组行列表（0.5px 内缩分割线、单色线性图标、立体硬件键帽），绝不盒中套盒。

import './hotkey-studio.css';

import {
  AlertCircle,
  Camera,
  CheckCircle2,
  ClipboardList,
  Crop,
  Hourglass,
  Languages,
  type LucideIcon,
  Pin,
  RotateCcw,
  ScanText,
  ScrollText,
  Sparkles,
  StickyNote,
  TextSelect,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { HotkeyAction, HotkeyStatus, KeyboardLayoutPreset, Settings } from '@/lib/types';
import { Button, Segmented } from '@/ui/controls';
import { HotkeyInput } from '@/ui/HotkeyInput';
import {
  IsometricHardwareSvg,
  type IsometricSceneKind,
} from '@/views/input-stats/IsometricHardwareSvg';
import { hotkeyAccelToCodes } from '@/views/input-stats/tklLayout';

interface HotkeyStudioPanelProps {
  settings: Settings;
  statuses: HotkeyStatus[];
  onChangeHotkey: (action: HotkeyAction, accel: string) => void;
  onResetDefaults: () => void;
}

interface ActionMeta {
  action: HotkeyAction;
  icon: LucideIcon;
  scene: IsometricSceneKind;
}

const HOTKEY_GROUPS: { id: 'capture' | 'workflow' | 'notes'; items: ActionMeta[] }[] = [
  {
    id: 'capture',
    items: [
      { action: 'capture', icon: Crop, scene: 'capture' },
      { action: 'instant', icon: Camera, scene: 'instant' },
      { action: 'longshot', icon: ScrollText, scene: 'longshot' },
      { action: 'ocr', icon: ScanText, scene: 'ocr' },
      { action: 'pinClipboard', icon: Pin, scene: 'pin' },
    ],
  },
  {
    id: 'workflow',
    items: [
      { action: 'clipboard', icon: ClipboardList, scene: 'clipboard' },
      { action: 'translate', icon: TextSelect, scene: 'translate' },
      { action: 'inputTranslate', icon: Languages, scene: 'translate' },
      { action: 'ai', icon: Sparkles, scene: 'ai' },
      { action: 'islandAsk', icon: Sparkles, scene: 'ai' },
      { action: 'screenTime', icon: Hourglass, scene: 'notes' },
    ],
  },
  {
    id: 'notes',
    items: [
      { action: 'notesManager', icon: StickyNote, scene: 'notes' },
      { action: 'notesNew', icon: StickyNote, scene: 'notes' },
      { action: 'notesOpenLast', icon: StickyNote, scene: 'notes' },
      { action: 'notesToggleDeck', icon: StickyNote, scene: 'notes' },
    ],
  },
];

const ALL_META = HOTKEY_GROUPS.flatMap((g) => g.items);

export function HotkeyStudioPanel({
  settings,
  statuses,
  onChangeHotkey,
  onResetDefaults,
}: HotkeyStudioPanelProps) {
  const { t } = useTranslation();
  const [selectedAction, setSelectedAction] = useState<HotkeyAction>('capture');
  const [hoveredAction, setHoveredAction] = useState<HotkeyAction | null>(null);
  const [svgMode, setSvgMode] = useState<'isometric' | 'exploded'>('isometric');

  const statusMap = useMemo(() => {
    const map = new Map<HotkeyAction, HotkeyStatus>();
    for (const s of statuses) map.set(s.action, s);
    return map;
  }, [statuses]);

  const activeAction = hoveredAction ?? selectedAction;
  const activeMeta = ALL_META.find((m) => m.action === activeAction) ?? ALL_META[0]!;
  const activeAccel = settings.hotkeys[activeAction] ?? '';
  const activeStatus = statusMap.get(activeAction);
  const highlightCodes = useMemo(() => hotkeyAccelToCodes(activeAccel), [activeAccel]);

  const stats = useMemo(() => {
    let bound = 0;
    let conflicts = 0;
    for (const m of ALL_META) {
      const accel = settings.hotkeys[m.action];
      if (accel?.trim()) {
        bound += 1;
        const st = statusMap.get(m.action);
        if (st && !st.ok) conflicts += 1;
      }
    }
    return { bound, total: ALL_META.length, conflicts };
  }, [settings.hotkeys, statusMap]);

  const layoutPreset: KeyboardLayoutPreset = settings.inputStats?.keyboardLayout ?? 'tkl87';

  return (
    <div className="hks-mac">
      {/* 顶部纯净 3D 线框键盘预览画布（悬停下方任意快捷键即刻点亮对应物理键帽） */}
      <div className="hks-mac__hero">
        <IsometricHardwareSvg
          mode={svgMode}
          layoutPreset={layoutPreset}
          keyboardFinish={settings.inputStats?.keyboardFinish ?? 'silver'}
          highlightKeys={highlightCodes}
          previewScene={activeMeta.scene}
          explodedSpread
        />
      </div>

      {/* 原生 macOS 摘要与视图切换条 */}
      <div className="hks-mac__bar">
        <div className="hks-mac__focus">
          <span className="hks-mac__focus-name">{t(`settings.hotkeys.${activeAction}`)}</span>
          <span className="hks-mac__sep">·</span>
          {activeStatus && !activeStatus.ok ? (
            <span className="hks-mac__health hks-mac__health--err">
              <AlertCircle size={12} strokeWidth={2} />
              {activeStatus.error}
            </span>
          ) : stats.conflicts > 0 ? (
            <span className="hks-mac__health hks-mac__health--err cn-numeric">
              <AlertCircle size={12} strokeWidth={2} />
              {t('settings.hotkeys.conflictCount', { count: stats.conflicts })}
            </span>
          ) : (
            <span className="hks-mac__health hks-mac__health--ok cn-numeric">
              <CheckCircle2 size={12} strokeWidth={2} />
              {t('settings.hotkeys.boundSummary', { bound: stats.bound, total: stats.total })}
            </span>
          )}
        </div>

        <div className="hks-mac__bar-right">
          <Segmented
            value={svgMode}
            options={[
              { value: 'isometric' as const, label: t('settings.hotkeys.viewIsometric') },
              { value: 'exploded' as const, label: t('settings.hotkeys.viewLayered') },
            ]}
            onChange={setSvgMode}
          />
          <Button size="sm" variant="ghost" icon={RotateCcw} onClick={onResetDefaults}>
            {t('settings.hotkeys.resetButton')}
          </Button>
        </div>
      </div>

      {/* 原生 macOS 分组 insetGrouped 列表 */}
      <div className="hks-mac__list">
        {HOTKEY_GROUPS.map((group) => (
          <div key={group.id} className="hks-mac__section">
            <div className="hks-mac__section-title">{t(`settings.hotkeys.group.${group.id}`)}</div>
            {group.items.map((item) => {
              const Icon = item.icon;
              const val = settings.hotkeys[item.action] ?? '';
              const st = statusMap.get(item.action);
              const hasErr = Boolean(st && !st.ok);
              const isSelected = selectedAction === item.action;
              return (
                <div
                  key={item.action}
                  className="hks-mac__row"
                  data-selected={isSelected}
                  onMouseEnter={() => setHoveredAction(item.action)}
                  onMouseLeave={() => setHoveredAction(null)}
                  onClick={() => setSelectedAction(item.action)}
                >
                  <Icon size={15} strokeWidth={1.7} className="hks-mac__icon" />
                  <div className="hks-mac__meta">
                    <div className="hks-mac__title">{t(`settings.hotkeys.${item.action}`)}</div>
                    <div className="hks-mac__desc">
                      {hasErr ? (
                        <span className="hks-mac__err">{st?.error}</span>
                      ) : (
                        t(`settings.hotkeys.visualDesc.${item.action}`)
                      )}
                    </div>
                  </div>
                  <div
                    className="hks-mac__ctrl"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedAction(item.action);
                    }}
                  >
                    <HotkeyInput
                      value={val}
                      error={hasErr}
                      onChange={(v) => onChangeHotkey(item.action, v)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
