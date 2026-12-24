// 灵动岛「命令中心」：Wi-Fi · 蓝牙 · 勿扰模式 · 节电 · 防息屏 · 闭麦 · 音量 · 亮度。
// 交互结构与视觉节奏参考 Bloom（little-systems/bloom，GPL-3.0）：
// - 顶部 2×2 胶囊开关（白底黑字高亮活跃态 + 右侧 > 进入 Wi-Fi / 蓝牙二级列表）
// - 中部 6 枚圆形快捷动作（勿扰模式 / 节电模式 / 闭麦 / 通知中心 / 灵动岛工作台 / 刷新）
// - 底部双原生 <input type="range"> 音量与亮度滑块（遵循无障碍与键盘支持）

import './styles/panel-controls-core.css';
import './styles/panel-controls-mixer.css';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  Battery,
  BatteryCharging,
  Bell,
  Bluetooth,
  ChevronLeft,
  ChevronRight,
  Coffee,
  ExternalLink,
  Gamepad2,
  Headphones,
  Keyboard,
  Laptop,
  LoaderCircle,
  Lock,
  MapPin,
  Mic,
  MicOff,
  Moon,
  Mouse,
  PanelTop,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Smartphone,
  Sun,
  SunDim,
  SunMedium,
  Volume1,
  Volume2,
  VolumeX,
  Watch,
  Wifi,
  WifiHigh,
  WifiLow,
  WifiOff,
  WifiZero,
} from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { island } from '@/lib/ipc/workspace';
import type {
  BtDevice,
  IslandControlsSnapshot,
  IslandStyle,
  WifiNetwork,
  WifiNetworkList,
} from '@/lib/types';

import { IslandMixerSubView } from './IslandMixerSubView';

export type ControlsSubView = 'main' | 'wifi' | 'bluetooth' | 'mixer';

const PERSONAL_SECURITY = new Set(['wpa', 'wpa2', 'wpa3']);

// 模块级热快照缓存：切出再滚回命令中心时首帧即为真实状态，彻底消除「先黑底…→半秒后骤闪白卡」的闪烁
let cachedControlsSnap: IslandControlsSnapshot | null = null;
let inflightPreload: Promise<IslandControlsSnapshot | null> | null = null;

function controlsSnapEqual(a: IslandControlsSnapshot | null, b: IslandControlsSnapshot): boolean {
  if (!a) return false;
  return (
    a.wifiEnabled === b.wifiEnabled &&
    a.wifiConnected === b.wifiConnected &&
    a.wifiSsid === b.wifiSsid &&
    a.bluetoothEnabled === b.bluetoothEnabled &&
    a.dndEnabled === b.dndEnabled &&
    a.batterySaver === b.batterySaver &&
    a.brightness === b.brightness &&
    a.brightnessSupported === b.brightnessSupported &&
    a.volume === b.volume &&
    a.muted === b.muted &&
    a.micMuted === b.micMuted &&
    a.keepAwake === b.keepAwake &&
    a.bluetoothConnectedNames.length === b.bluetoothConnectedNames.length &&
    a.bluetoothConnectedNames.every((n, i) => n === b.bluetoothConnectedNames[i])
  );
}

/** 展开灵动岛后后台静默预热一次命令中心快照（命中后端 15s 热缓存时 <1ms），保证滚入首帧零跳变。 */
export function preloadControlsSnapshot(): Promise<IslandControlsSnapshot | null> {
  if (cachedControlsSnap) return Promise.resolve(cachedControlsSnap);
  if (inflightPreload) return inflightPreload;
  inflightPreload = island
    .controlsGet(false)
    .then((next) => {
      cachedControlsSnap = next;
      return next;
    })
    .catch(() => null)
    .finally(() => {
      inflightPreload = null;
    });
  return inflightPreload;
}

function WifiSignalIcon({ signal }: { signal: number }) {
  if (signal >= 75) return <Wifi size={13} strokeWidth={2.1} />;
  if (signal >= 50) return <WifiHigh size={13} strokeWidth={2.1} />;
  if (signal >= 25) return <WifiLow size={13} strokeWidth={2.1} />;
  return <WifiZero size={13} strokeWidth={2.1} />;
}

function BtKindIcon({ kind }: { kind: string }) {
  const p = { size: 13, strokeWidth: 2 };
  switch (kind) {
    case 'audio':
      return <Headphones {...p} />;
    case 'phone':
      return <Smartphone {...p} />;
    case 'computer':
      return <Laptop {...p} />;
    case 'keyboard':
      return <Keyboard {...p} />;
    case 'mouse':
      return <Mouse {...p} />;
    case 'gamepad':
      return <Gamepad2 {...p} />;
    case 'wearable':
      return <Watch {...p} />;
    default:
      return <Bluetooth {...p} />;
  }
}

export const IslandControlsPanel = memo(function IslandControlsPanel({
  subView,
  onSubViewChange,
  volume,
  muted,
  micMuted,
  keepAwake,
  islandStyle,
  glass,
  onSetVolume,
  onToggleMic,
  onToggleAwake,
  onCycleIslandStyle,
  onToggleGlass,
  onOpenIslandStudio,
  onSyncSystem,
  onInteractingChange,
  onInputFocusChange,
  toolbar = false,
  batteryPct,
}: {
  toolbar?: boolean;
  batteryPct?: number | null;
  subView: ControlsSubView;
  onSubViewChange: (next: ControlsSubView) => void;
  volume: number;
  muted: boolean;
  micMuted: boolean | null;
  keepAwake: boolean;
  islandStyle: IslandStyle;
  glass: boolean;
  onSetVolume: (level: number | null, muted: boolean | null) => void;
  onToggleMic: () => void;
  onToggleAwake: () => void;
  onCycleIslandStyle: () => void;
  onToggleGlass: () => void;
  onOpenIslandStudio: () => void;
  onSyncSystem?: (snap: IslandControlsSnapshot) => void;
  onInteractingChange: (active: boolean) => void;
  onInputFocusChange: (focused: boolean) => void;
}) {
  const { t } = useTranslation();
  const reduce = useReducedMotion() ?? false;
  const [snap, setSnap] = useState<IslandControlsSnapshot | null>(() => cachedControlsSnap);
  const [refreshing, setRefreshing] = useState(false);

  // 本地滑块拖动状态（实时跟手，亮度 45ms 尾缘节流写入 WMI + DXVA2）
  const [localVol, setLocalVol] = useState<number | null>(null);
  const [localBright, setLocalBright] = useState<number | null>(null);
  const prevBrightRef = useRef(cachedControlsSnap && cachedControlsSnap.brightness > 0 ? cachedControlsSnap.brightness : 70);
  const brightTimerRef = useRef<number | null>(null);
  const pendingBrightRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const onSyncSystemRef = useRef(onSyncSystem);
  onSyncSystemRef.current = onSyncSystem;

  // Wi-Fi 二级视图状态
  const [wifiList, setWifiList] = useState<WifiNetworkList | null>(null);
  const [wifiScanning, setWifiScanning] = useState(false);
  const [wifiSelected, setWifiSelected] = useState<string | null>(null);
  const [wifiAskPass, setWifiAskPass] = useState<string | null>(null);
  const [wifiPassword, setWifiPassword] = useState('');
  const [wifiBusy, setWifiBusy] = useState<string | null>(null);
  const [wifiError, setWifiError] = useState<{ ssid: string; text: string } | null>(null);

  // 蓝牙二级视图状态
  const [btDevices, setBtDevices] = useState<BtDevice[] | null>(null);
  const [btSelected, setBtSelected] = useState<string | null>(null);
  const [btBusy, setBtBusy] = useState<string | null>(null);
  const [btError, setBtError] = useState<{ id: string; text: string } | null>(null);

  const commitSnap = useCallback(
    (updater: IslandControlsSnapshot | ((prev: IslandControlsSnapshot | null) => IslandControlsSnapshot | null)) => {
      setSnap((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        if (next) {
          if (controlsSnapEqual(prev, next)) return prev;
          cachedControlsSnap = next;
        }
        return next;
      });
    },
    [],
  );

  const loadSnapshot = useCallback(
    async (opts?: { force?: boolean; showSpinner?: boolean }) => {
      const force = opts?.force ?? false;
      const showSpinner = opts?.showSpinner ?? false;
      if (showSpinner) setRefreshing(true);
      try {
        const next = await island.controlsGet(force);
        if (!mountedRef.current) return;
        cachedControlsSnap = next;
        commitSnap(next);
        if (next.brightness > 0) prevBrightRef.current = next.brightness;
        onSyncSystemRef.current?.(next);
      } catch {
        // 保持上一次快照
      } finally {
        if (showSpinner && mountedRef.current) setRefreshing(false);
      }
    },
    [commitSnap],
  );

  const loadWifiList = useCallback(async () => {
    try {
      setWifiList(await island.wifiList());
    } catch {
      setWifiList({ networks: [], locationDenied: false });
    }
  }, []);

  const scanWifi = useCallback(async () => {
    setWifiScanning(true);
    try {
      await island.wifiScan();
    } catch {
      setWifiScanning(false);
    }
    window.setTimeout(() => setWifiScanning(false), 6000);
  }, []);

  const loadBtList = useCallback(async () => {
    try {
      setBtDevices(await island.bluetoothList());
    } catch {
      setBtDevices([]);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // 若已有热缓存，等 260ms 面板滑入动画落地后再静默校验一次，杜绝切页中途重绘抖动；
    // 若为冷启动首访，则立即拉取但不旋转刷新图标。
    let delayTid: number | null = null;
    if (cachedControlsSnap) {
      delayTid = window.setTimeout(() => {
        delayTid = null;
        void loadSnapshot({ force: false, showSpinner: false });
      }, 260);
    } else {
      void loadSnapshot({ force: false, showSpinner: false });
    }
    return () => {
      mountedRef.current = false;
      if (delayTid !== null) window.clearTimeout(delayTid);
      if (brightTimerRef.current !== null) window.clearTimeout(brightTimerRef.current);
      onInputFocusChange(false);
      onInteractingChange(false);
    };
  }, [loadSnapshot, onInputFocusChange, onInteractingChange]);

  useEffect(() => {
    if (subView === 'wifi' && (snap?.wifiEnabled ?? true)) {
      void loadWifiList();
      void scanWifi();
    } else if (subView === 'bluetooth' && (snap?.bluetoothEnabled ?? true)) {
      void loadBtList();
    }
    if (subView === 'main') {
      setWifiSelected(null);
      setWifiAskPass(null);
      setWifiPassword('');
      setWifiError(null);
      setBtSelected(null);
      setBtError(null);
      onInputFocusChange(false);
    }
  }, [subView, snap?.wifiEnabled, snap?.bluetoothEnabled, loadWifiList, scanWifi, loadBtList, onInputFocusChange]);

  useEvent('island-wifi-changed', () => {
    setWifiScanning(false);
    void loadSnapshot({ force: true, showSpinner: false });
    if (subView === 'wifi') void loadWifiList();
  });

  useEvent('island-device', () => {
    void loadSnapshot({ force: true, showSpinner: false });
    if (subView === 'bluetooth') void loadBtList();
  });

  const wifiEnabled = snap?.wifiEnabled ?? false;
  const wifiConnected = snap?.wifiConnected ?? false;
  const btEnabled = snap?.bluetoothEnabled ?? false;
  const btConnectedNames = snap?.bluetoothConnectedNames ?? [];
  const dndEnabled = snap?.dndEnabled ?? false;
  const batterySaver = snap?.batterySaver ?? false;

  const shownVolPct = Math.round(
    Math.max(0, Math.min(1, localVol ?? (muted ? 0 : volume))) * 100,
  );
  const shownBright = Math.round(
    Math.max(0, Math.min(100, localBright ?? (snap?.brightness ?? 75))),
  );

  const VolIcon = shownVolPct === 0 ? VolumeX : shownVolPct < 48 ? Volume1 : Volume2;
  const BrightIcon = shownBright < 34 ? SunDim : shownBright < 67 ? SunMedium : Sun;

  const commitBrightness = useCallback(
    (val: number) => {
      const clamped = Math.max(0, Math.min(100, Math.round(val)));
      if (clamped > 0) prevBrightRef.current = clamped;
      setLocalBright(clamped);
      commitSnap((prev) => (prev ? { ...prev, brightness: clamped } : prev));
      pendingBrightRef.current = clamped;
      if (brightTimerRef.current === null) {
        void island.setBrightness(clamped).catch(() => undefined);
        pendingBrightRef.current = null;
        brightTimerRef.current = window.setTimeout(() => {
          brightTimerRef.current = null;
          if (pendingBrightRef.current !== null) {
            const tail = pendingBrightRef.current;
            pendingBrightRef.current = null;
            void island.setBrightness(tail).catch(() => undefined);
          }
        }, 45);
      }
    },
    [commitSnap],
  );

  const handleToggleWifi = async () => {
    const next = !wifiEnabled;
    commitSnap((prev) =>
      prev ? { ...prev, wifiEnabled: next, wifiConnected: next ? prev.wifiConnected : false, wifiSsid: next ? prev.wifiSsid : null } : prev,
    );
    try {
      const actual = await island.setWifi(next);
      commitSnap((prev) => (prev ? { ...prev, wifiEnabled: actual } : prev));
      window.setTimeout(() => void loadSnapshot({ force: true, showSpinner: false }), 650);
    } catch {
      void loadSnapshot({ force: true, showSpinner: false });
    }
  };

  const handleToggleBt = async () => {
    const next = !btEnabled;
    commitSnap((prev) =>
      prev ? { ...prev, bluetoothEnabled: next, bluetoothConnectedNames: next ? prev.bluetoothConnectedNames : [] } : prev,
    );
    try {
      const actual = await island.setBluetooth(next);
      commitSnap((prev) => (prev ? { ...prev, bluetoothEnabled: actual } : prev));
      window.setTimeout(() => void loadSnapshot({ force: true, showSpinner: false }), 650);
    } catch {
      void loadSnapshot({ force: true, showSpinner: false });
    }
  };

  const handleToggleDnd = async () => {
    const next = !dndEnabled;
    commitSnap((prev) => (prev ? { ...prev, dndEnabled: next } : prev));
    try {
      const actual = await island.setDnd(next);
      commitSnap((prev) => (prev ? { ...prev, dndEnabled: actual } : prev));
    } catch {
      void loadSnapshot({ force: true, showSpinner: false });
    }
  };

  const wifiErrText = (raw: unknown): string => {
    const code = String(raw);
    if (code.includes('wrong-password')) return t('island.ccErrWrongPass');
    if (code.includes('password-length')) return t('island.ccErrPassLen');
    if (code.includes('password-required')) return t('island.ccErrPassReq');
    if (code.includes('timeout')) return t('island.ccErrTimeout');
    if (code.includes('unsupported')) return t('island.ccErrUnsupported');
    if (code.includes('location-denied')) return t('island.ccWifiLocationHint');
    return t('island.ccErrConnect');
  };

  const handleWifiConnect = async (net: WifiNetwork, withPass: boolean) => {
    setWifiBusy(net.ssid);
    setWifiError(null);
    try {
      await island.wifiConnect(net.ssid, withPass ? wifiPassword : null);
      setWifiSelected(null);
      setWifiAskPass(null);
      setWifiPassword('');
      onInputFocusChange(false);
    } catch (e) {
      if (net.saved && PERSONAL_SECURITY.has(net.security) && !withPass) {
        setWifiAskPass(net.ssid);
      }
      setWifiError({ ssid: net.ssid, text: wifiErrText(e) });
    } finally {
      setWifiBusy(null);
      void loadWifiList();
      void loadSnapshot();
    }
  };

  const handleWifiDisconnect = async () => {
    try {
      await island.wifiDisconnect();
      setWifiSelected(null);
      void loadWifiList();
      void loadSnapshot();
    } catch {
      // ignore
    }
  };

  const handleWifiForget = async (ssid: string) => {
    try {
      await island.wifiForget(ssid);
      setWifiSelected(null);
      void loadWifiList();
      void loadSnapshot();
    } catch (e) {
      setWifiError({ ssid, text: wifiErrText(e) });
    }
  };

  const handleBtConnect = async (dev: BtDevice, connect: boolean) => {
    setBtBusy(dev.id);
    setBtError(null);
    try {
      await island.bluetoothConnect(dev.id, connect);
      window.setTimeout(() => {
        void loadBtList();
        void loadSnapshot();
      }, 900);
    } catch {
      setBtError({ id: dev.id, text: t('island.ccBtUnsupported') });
    } finally {
      setBtBusy(null);
    }
  };

  const wifiStatusLabel =
    snap === null
      ? '…'
      : !wifiEnabled
        ? t('island.ccOff')
        : wifiConnected
          ? snap.wifiSsid || t('island.connected')
          : t('island.ccNotConnected');

  const btStatusLabel =
    snap === null
      ? '…'
      : !btEnabled
        ? t('island.ccOff')
        : btConnectedNames.length === 1
          ? btConnectedNames[0]!
          : btConnectedNames.length > 1
            ? t('island.ccConnectedCount', { count: btConnectedNames.length })
            : t('island.ccOn');

  const styleSubLabel = `${
    islandStyle === 'floating' ? t('settings.island.styleFloating') : t('settings.island.styleAttached')
  } · ${glass ? t('island.ccGlassShort') : t('island.ccSolidShort')}`;

  return (
    <div className={`isl-cc${snap === null ? ' is-hydrating' : ''}`} onClick={(e) => e.stopPropagation()}>
      <AnimatePresence initial={false}>
        {subView === 'main' && (
          <motion.div
            key="cc-main"
            className="isl-cc__main"
            initial={reduce ? { opacity: 0 } : { opacity: 0, x: -16, scale: 0.975 }}
            animate={{
              opacity: 1,
              x: 0,
              scale: 1,
              transition: { duration: 0.22, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={
              reduce
                ? { opacity: 0, transition: { duration: 0.1 } }
                : { opacity: 0, x: -16, scale: 0.975, transition: { duration: 0.14, ease: [0.4, 0, 1, 1] } }
            }
          >
            {/* 顶部 2×2 胶囊控制卡 */}
            <div className="isl-cc__pills">
              {/* Wi-Fi */}
              <div
                role="button"
                tabIndex={0}
                className={`isl-cc__pill${wifiEnabled ? ' is-active' : ''}`}
                title={t('island.ccWifiTip')}
                onClick={() => void handleToggleWifi()}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onSubViewChange('wifi');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void handleToggleWifi();
                  }
                }}
              >
                <span className="isl-cc__pico">
                  {wifiEnabled ? <Wifi size={14} strokeWidth={2.2} /> : <WifiOff size={14} strokeWidth={2.1} />}
                </span>
                <span className="isl-cc__pinfo">
                  <strong>Wi-Fi</strong>
                  <span>{wifiStatusLabel}</span>
                </span>
                <button
                  type="button"
                  className="isl-cc__pmore"
                  aria-label={t('island.ccWifiList')}
                  title={t('island.ccWifiList')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSubViewChange('wifi');
                  }}
                >
                  <ChevronRight size={14} strokeWidth={2.2} />
                </button>
              </div>

              {/* 防息屏常亮 */}
              <button
                type="button"
                className={`isl-cc__pill${keepAwake ? ' is-active' : ''}`}
                title={keepAwake ? t('island.awakeDisable') : t('island.awakeEnable')}
                onClick={onToggleAwake}
              >
                <span className="isl-cc__pico">
                  <Coffee size={14} strokeWidth={2.2} />
                </span>
                <span className="isl-cc__pinfo">
                  <strong>{t('island.awakeOff')}</strong>
                  <span>{keepAwake ? t('island.awakeOn') : t('island.ccOff')}</span>
                </span>
              </button>

              {/* 蓝牙 */}
              <div
                role="button"
                tabIndex={0}
                className={`isl-cc__pill${btEnabled ? ' is-active' : ''}`}
                title={t('island.ccBtTip')}
                onClick={() => void handleToggleBt()}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onSubViewChange('bluetooth');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void handleToggleBt();
                  }
                }}
              >
                <span className="isl-cc__pico">
                  <Bluetooth size={14} strokeWidth={2.2} />
                </span>
                <span className="isl-cc__pinfo">
                  <strong>{t('island.ccBluetooth')}</strong>
                  <span>{btStatusLabel}</span>
                </span>
                <button
                  type="button"
                  className="isl-cc__pmore"
                  aria-label={t('island.ccBtList')}
                  title={t('island.ccBtList')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSubViewChange('bluetooth');
                  }}
                >
                  <ChevronRight size={14} strokeWidth={2.2} />
                </button>
              </div>

              {/* 胶囊外形 / 材质（左键切贴边/悬浮，右键切玻璃/曜黑） */}
              {!toolbar && <button
                type="button"
                className={`isl-cc__pill${islandStyle === 'attached' ? ' is-active' : ''}`}
                title={t('island.ccIslandModeTip')}
                onClick={onCycleIslandStyle}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onToggleGlass();
                }}
              >
                <span className="isl-cc__pico">
                  <PanelTop size={14} strokeWidth={2.2} />
                </span>
                <span className="isl-cc__pinfo">
                  <strong>{t('island.ccIslandMode')}</strong>
                  <span>{styleSubLabel}</span>
                </span>
              </button>}
              {toolbar && (
                <button type="button" className="isl-cc__pill" onClick={onToggleGlass} aria-pressed={glass}>
                  <PanelTop size={15} />
                  {glass ? t('island.ccGlassShort') : t('island.ccSolidShort')}
                </button>
              )}
            </div>

            {/* 中部 6 枚圆形快捷动作 */}
            <div className="isl-cc__circles">
              <button
                type="button"
                className={`isl-cc__cbtn${dndEnabled ? ' is-active' : ''}`}
                aria-pressed={dndEnabled}
                aria-label={t('island.ccDnd')}
                title={t('island.ccDndTip', { state: dndEnabled ? t('island.ccOn') : t('island.ccOff') })}
                onClick={() => void handleToggleDnd()}
                onContextMenu={(e) => {
                  e.preventDefault();
                  void island.openSystemPage('notifications').catch(() => undefined);
                }}
              >
                <Moon size={15} strokeWidth={2} />
              </button>

              <button
                type="button"
                className={`isl-cc__cbtn${batterySaver ? ' is-active' : ''}`}
                aria-pressed={batterySaver}
                aria-label={t('island.ccBatterySaver')}
                title={t('island.ccBatterySaverTip', { state: batterySaver ? t('island.ccOn') : t('island.ccOff') })}
                onClick={() => void island.openSystemPage('batterysaver').catch(() => undefined)}
              >
                {batterySaver ? <BatteryCharging size={15} strokeWidth={2} /> : <Battery size={15} strokeWidth={2} />}
              </button>

              <button
                type="button"
                className={`isl-cc__cbtn${micMuted === true ? ' is-danger' : ''}`}
                disabled={micMuted === null}
                aria-pressed={micMuted === true}
                aria-label={micMuted ? t('island.micUnmute') : t('island.micMute')}
                title={micMuted === null ? t('island.micUnavailable') : micMuted ? t('island.micUnmute') : t('island.micMute')}
                onClick={onToggleMic}
              >
                {micMuted ? <MicOff size={15} strokeWidth={2.1} /> : <Mic size={15} strokeWidth={2} />}
              </button>

              <button
                type="button"
                className="isl-cc__cbtn"
                aria-label={t('island.ccNotifCenter')}
                title={t('island.ccNotifCenter')}
                onClick={() => void island.openSystemPage('notification-center').catch(() => undefined)}
              >
                <Bell size={15} strokeWidth={2} />
              </button>

              <button
                type="button"
                className="isl-cc__cbtn"
                aria-label={t('island.ccOpenStudio')}
                title={t('island.ccOpenStudio')}
                onClick={onOpenIslandStudio}
              >
                <Settings size={15} strokeWidth={2} />
              </button>

              <button
                type="button"
                className="isl-cc__cbtn"
                aria-label={t('island.ccRefresh')}
                title={t('island.ccRefresh')}
                onClick={() => void loadSnapshot({ force: true, showSpinner: true })}
              >
                <RefreshCw size={14} strokeWidth={2.1} className={refreshing ? 'isl-cc__spin' : undefined} />
              </button>
            </div>

            {/* 底部原生双滑块：音量（支持点击右侧入口/右键钻入应用混音） + 亮度 */}
            <div className="isl-cc__sliders">
              <div
                className="isl-cc__srow"
                onContextMenu={(e) => {
                  e.preventDefault();
                  onSubViewChange('mixer');
                }}
              >
                <button
                  type="button"
                  className="isl-cc__slabel"
                  aria-pressed={muted || shownVolPct === 0}
                  title={muted ? t('island.unmute') : t('island.muted')}
                  onClick={() => onSetVolume(null, !(muted || shownVolPct === 0))}
                >
                  <VolIcon size={14} strokeWidth={2.1} />
                  <span>{t('island.ccVolume')}</span>
                </button>
                <input
                  type="range"
                  className="isl-cc__range"
                  min={0}
                  max={100}
                  step={1}
                  value={shownVolPct}
                  aria-label={t('island.ccVolume')}
                  aria-valuetext={`${shownVolPct}%`}
                  style={{ '--slider-progress': `${shownVolPct}%` } as React.CSSProperties}
                  onPointerDown={() => onInteractingChange(true)}
                  onPointerUp={() => {
                    setLocalVol(null);
                    onInteractingChange(false);
                  }}
                  onPointerCancel={() => {
                    setLocalVol(null);
                    onInteractingChange(false);
                  }}
                  onChange={(e) => {
                    const next = Number(e.target.value) / 100;
                    setLocalVol(next);
                    onSetVolume(next, false);
                  }}
                />
                <span className="isl-cc__spct cn-numeric">{shownVolPct}%</span>
                <button
                  type="button"
                  className="isl-cc__smore"
                  aria-label={t('island.ccMixer')}
                  title={t('island.ccMixerTip')}
                  onClick={() => onSubViewChange('mixer')}
                >
                  <SlidersHorizontal size={12} strokeWidth={2.2} />
                </button>
              </div>

              <div className="isl-cc__srow">
                <button
                  type="button"
                  className="isl-cc__slabel"
                  disabled={toolbar && !snap?.brightnessSupported}
                  title={t('island.ccBrightnessToggle')}
                  onClick={() => commitBrightness(shownBright > 10 ? 0 : Math.max(40, prevBrightRef.current))}
                >
                  <BrightIcon size={14} strokeWidth={2.1} />
                  <span>{t('island.ccBrightness')}</span>
                </button>
                <input
                  type="range"
                  className="isl-cc__range"
                  min={0}
                  max={100}
                  step={1}
                  value={shownBright}
                  disabled={toolbar && !snap?.brightnessSupported}
                  aria-label={t('island.ccBrightness')}
                  aria-valuetext={`${shownBright}%`}
                  style={{ '--slider-progress': `${shownBright}%` } as React.CSSProperties}
                  onPointerDown={() => onInteractingChange(true)}
                  onPointerUp={() => {
                    setLocalBright(null);
                    onInteractingChange(false);
                  }}
                  onPointerCancel={() => {
                    setLocalBright(null);
                    onInteractingChange(false);
                  }}
                  onChange={(e) => commitBrightness(Number(e.target.value))}
                />
                <span className="isl-cc__spct cn-numeric">{toolbar && !snap?.brightnessSupported ? '—' : `${shownBright}%`}</span>
                <span className="isl-cc__smore-spacer" aria-hidden="true" />
              </div>
            </div>
            {toolbar && batteryPct != null && (
              <button type="button" className="itb-power" onClick={() => void island.openSystemPage('batterysaver').catch(() => undefined)}>
                <Battery size={17} />
                <strong>{batteryPct}%</strong>
                <span className="itb-meter"><i style={{ width: `${batteryPct}%` }} /></span>
                {t('island.ccBatterySaver')} · {t(batterySaver ? 'island.ccOn' : 'island.ccOff')}
              </button>
            )}
          </motion.div>
        )}

        {subView === 'wifi' && (
          <motion.div
            key="cc-wifi"
            className="isl-cc__sub"
            initial={reduce ? { opacity: 0 } : { opacity: 0, x: 22 }}
            animate={{ opacity: 1, x: 0, transition: { duration: 0.22, ease: [0.22, 1, 0.36, 1] } }}
            exit={
              reduce
                ? { opacity: 0, transition: { duration: 0.1 } }
                : { opacity: 0, x: 20, transition: { duration: 0.13, ease: [0.4, 0, 1, 1] } }
            }
          >
            <div className="isl-cc__sub-hdr">
              <button
                type="button"
                className="isl-cc__ibtn"
                aria-label={t('island.ccBack')}
                onClick={() => onSubViewChange('main')}
              >
                <ChevronLeft size={15} strokeWidth={2.2} />
              </button>
              <span className="isl-cc__sub-title">Wi-Fi</span>
              {wifiEnabled && (
                <button
                  type="button"
                  className="isl-cc__ibtn"
                  aria-label={t('island.ccRefresh')}
                  disabled={wifiScanning}
                  onClick={() => void scanWifi()}
                >
                  <RefreshCw size={13} strokeWidth={2.1} className={wifiScanning ? 'isl-cc__spin' : undefined} />
                </button>
              )}
              <button
                type="button"
                className="isl-cc__ibtn"
                title={t('island.ccOpenSysSettings')}
                aria-label={t('island.ccOpenSysSettings')}
                onClick={() => void island.openSystemPage('wifi').catch(() => undefined)}
              >
                <ExternalLink size={12} strokeWidth={2.1} />
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={wifiEnabled}
                aria-label="Wi-Fi"
                className={`isl-cc__sw${wifiEnabled ? ' is-on' : ''}`}
                onClick={() => void handleToggleWifi()}
              >
                <span />
              </button>
            </div>

            <div className="isl-cc__sub-body" data-scrollable="true">
              {!wifiEnabled ? (
                <div className="isl-cc__empty">{t('island.ccWifiOff')}</div>
              ) : wifiList?.locationDenied ? (
                <div className="isl-cc__empty">
                  <MapPin size={16} />
                  <span>{t('island.ccWifiLocationHint')}</span>
                  <button
                    type="button"
                    className="isl-cc__btn"
                    onClick={() => void island.openSystemPage('location').catch(() => undefined)}
                  >
                    {t('island.ccOpenLocation')}
                  </button>
                </div>
              ) : wifiList === null ? (
                <div className="isl-cc__empty">
                  <LoaderCircle size={16} className="isl-cc__spin" />
                </div>
              ) : wifiList.networks.length === 0 ? (
                <div className="isl-cc__empty">
                  {wifiScanning ? t('island.ccScanning') : t('island.ccNoWifi')}
                </div>
              ) : (
                <ul className="isl-cc__list">
                  {wifiList.networks.map((n) => {
                    const expanded = wifiSelected === n.ssid;
                    const isBusy = wifiBusy === n.ssid;
                    const needsPass = (!n.saved && PERSONAL_SECURITY.has(n.security)) || wifiAskPass === n.ssid;
                    const enterprise = !n.saved && n.security !== 'open' && !PERSONAL_SECURITY.has(n.security);
                    const subTxt = isBusy
                      ? t('island.ccConnecting')
                      : n.connected
                        ? t('island.connected')
                        : n.saved
                          ? t('island.ccSaved')
                          : n.security === 'open'
                            ? t('island.ccOpenNet')
                            : t('island.ccSecured');
                    return (
                      <li
                        key={n.ssid}
                        className={`isl-cc__row${expanded ? ' is-open' : ''}${n.connected ? ' is-active' : ''}`}
                      >
                        <button
                          type="button"
                          className="isl-cc__row-main"
                          aria-expanded={expanded}
                          onClick={(e) => {
                            const row = e.currentTarget.closest('.isl-cc__row');
                            setWifiError(null);
                            setWifiPassword('');
                            setWifiAskPass(null);
                            if (expanded) {
                              setWifiSelected(null);
                              onInputFocusChange(false);
                            } else {
                              setWifiSelected(n.ssid);
                              window.requestAnimationFrame(() => row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
                            }
                          }}
                        >
                          <span className="isl-cc__rico">
                            <WifiSignalIcon signal={n.signal} />
                          </span>
                          <span className="isl-cc__rtxt">
                            <strong>{n.ssid}</strong>
                            <em>{subTxt}</em>
                          </span>
                          {n.security !== 'open' && <Lock size={11} className="isl-cc__rbadge" />}
                        </button>

                        <AnimatePresence initial={false}>
                          {expanded && (
                            <motion.div
                              key={`wifi-acts-${n.ssid}`}
                              className="isl-cc__racts-wrap"
                              initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
                              animate={{ opacity: 1, height: 'auto' }}
                              exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
                              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                            >
                              <div className="isl-cc__racts">
                            {enterprise ? (
                              <button
                                type="button"
                                className="isl-cc__btn"
                                onClick={() => void island.openSystemPage('wifi').catch(() => undefined)}
                              >
                                {t('island.ccOpenSysSettings')}
                              </button>
                            ) : needsPass && !n.connected ? (
                              <div className="isl-cc__pass-row">
                                <input
                                  type="password"
                                  className="isl-cc__input"
                                  placeholder={t('island.ccPasswordPh')}
                                  value={wifiPassword}
                                  disabled={isBusy}
                                  onFocus={() => onInputFocusChange(true)}
                                  onBlur={() => onInputFocusChange(false)}
                                  onChange={(e) => setWifiPassword(e.target.value)}
                                  onKeyDown={(e) => {
                                    e.stopPropagation();
                                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                    if (e.key === 'Enter' && wifiPassword) {
                                      void handleWifiConnect(n, true);
                                    }
                                    if (e.key === 'Escape') {
                                      setWifiSelected(null);
                                      onInputFocusChange(false);
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  className="isl-cc__btn is-primary"
                                  disabled={isBusy || !wifiPassword}
                                  onClick={() => void handleWifiConnect(n, true)}
                                >
                                  {isBusy ? <LoaderCircle size={12} className="isl-cc__spin" /> : t('island.ccConnect')}
                                </button>
                                {n.saved && (
                                  <button
                                    type="button"
                                    className="isl-cc__btn"
                                    disabled={isBusy}
                                    onClick={() => void handleWifiForget(n.ssid)}
                                  >
                                    {t('island.ccForget')}
                                  </button>
                                )}
                              </div>
                            ) : (
                              <div className="isl-cc__btn-row">
                                {n.connected ? (
                                  <button type="button" className="isl-cc__btn" onClick={() => void handleWifiDisconnect()}>
                                    {t('island.ccDisconnect')}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="isl-cc__btn is-primary"
                                    disabled={isBusy}
                                    onClick={() => void handleWifiConnect(n, false)}
                                  >
                                    {isBusy ? <LoaderCircle size={12} className="isl-cc__spin" /> : t('island.ccConnect')}
                                  </button>
                                )}
                                {n.saved && (
                                  <button
                                    type="button"
                                    className="isl-cc__btn"
                                    disabled={isBusy}
                                    onClick={() => void handleWifiForget(n.ssid)}
                                  >
                                    {t('island.ccForget')}
                                  </button>
                                )}
                              </div>
                            )}
                            {wifiError?.ssid === n.ssid && <div className="isl-cc__err">{wifiError.text}</div>}
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </motion.div>
        )}

        {subView === 'bluetooth' && (
          <motion.div
            key="cc-bt"
            className="isl-cc__sub"
            initial={reduce ? { opacity: 0 } : { opacity: 0, x: 22 }}
            animate={{ opacity: 1, x: 0, transition: { duration: 0.22, ease: [0.22, 1, 0.36, 1] } }}
            exit={
              reduce
                ? { opacity: 0, transition: { duration: 0.1 } }
                : { opacity: 0, x: 20, transition: { duration: 0.13, ease: [0.4, 0, 1, 1] } }
            }
          >
            <div className="isl-cc__sub-hdr">
              <button
                type="button"
                className="isl-cc__ibtn"
                aria-label={t('island.ccBack')}
                onClick={() => onSubViewChange('main')}
              >
                <ChevronLeft size={15} strokeWidth={2.2} />
              </button>
              <span className="isl-cc__sub-title">{t('island.ccBluetooth')}</span>
              {btEnabled && (
                <button
                  type="button"
                  className="isl-cc__ibtn"
                  aria-label={t('island.ccRefresh')}
                  onClick={() => void loadBtList()}
                >
                  <RefreshCw size={13} strokeWidth={2.1} />
                </button>
              )}
              <button
                type="button"
                className="isl-cc__ibtn"
                title={t('island.ccOpenSysSettings')}
                aria-label={t('island.ccOpenSysSettings')}
                onClick={() => void island.openSystemPage('bluetooth').catch(() => undefined)}
              >
                <ExternalLink size={12} strokeWidth={2.1} />
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={btEnabled}
                aria-label={t('island.ccBluetooth')}
                className={`isl-cc__sw${btEnabled ? ' is-on' : ''}`}
                onClick={() => void handleToggleBt()}
              >
                <span />
              </button>
            </div>

            <div className="isl-cc__sub-body" data-scrollable="true">
              {!btEnabled ? (
                <div className="isl-cc__empty">{t('island.ccBtOff')}</div>
              ) : btDevices === null ? (
                <div className="isl-cc__empty">
                  <LoaderCircle size={16} className="isl-cc__spin" />
                </div>
              ) : btDevices.length === 0 ? (
                <div className="isl-cc__empty">
                  <span>{t('island.ccNoBt')}</span>
                  <button
                    type="button"
                    className="isl-cc__btn"
                    onClick={() => void island.openSystemPage('bluetooth').catch(() => undefined)}
                  >
                    {t('island.ccOpenSysSettings')}
                  </button>
                </div>
              ) : (
                <ul className="isl-cc__list">
                  {btDevices.map((d) => {
                    const expanded = btSelected === d.id;
                    const isBusy = btBusy === d.id;
                    const status = isBusy
                      ? d.connected
                        ? t('island.ccDisconnecting')
                        : t('island.ccConnecting')
                      : d.connected
                        ? d.battery !== null
                          ? `${t('island.connected')} · ${d.battery}%`
                          : t('island.connected')
                        : t('island.ccNotConnected');
                    return (
                      <li
                        key={d.id}
                        className={`isl-cc__row${expanded ? ' is-open' : ''}${d.connected ? ' is-active' : ''}`}
                      >
                        <button
                          type="button"
                          className="isl-cc__row-main"
                          aria-expanded={expanded}
                          onClick={(e) => {
                            const row = e.currentTarget.closest('.isl-cc__row');
                            setBtError(null);
                            setBtSelected(expanded ? null : d.id);
                            if (!expanded) {
                              window.requestAnimationFrame(() => row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
                            }
                          }}
                        >
                          <span className="isl-cc__rico">
                            <BtKindIcon kind={d.kind} />
                          </span>
                          <span className="isl-cc__rtxt">
                            <strong>{d.name}</strong>
                            <em className="cn-numeric">{status}</em>
                          </span>
                        </button>

                        <AnimatePresence initial={false}>
                          {expanded && (
                            <motion.div
                              key={`bt-acts-${d.id}`}
                              className="isl-cc__racts-wrap"
                              initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
                              animate={{ opacity: 1, height: 'auto' }}
                              exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
                              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                            >
                              <div className="isl-cc__racts">
                            <div className="isl-cc__btn-row">
                              {d.canConnect ? (
                                <button
                                  type="button"
                                  className={`isl-cc__btn${d.connected ? '' : ' is-primary'}`}
                                  disabled={isBusy}
                                  onClick={() => void handleBtConnect(d, !d.connected)}
                                >
                                  {isBusy ? (
                                    <LoaderCircle size={12} className="isl-cc__spin" />
                                  ) : d.connected ? (
                                    t('island.ccDisconnect')
                                  ) : (
                                    t('island.ccConnect')
                                  )}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="isl-cc__btn"
                                  onClick={() => void island.openSystemPage('bluetooth').catch(() => undefined)}
                                >
                                  {t('island.ccOpenSysSettings')}
                                </button>
                              )}
                            </div>
                            {btError?.id === d.id && <div className="isl-cc__err">{btError.text}</div>}
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </motion.div>
        )}
        {subView === 'mixer' && (
          <IslandMixerSubView
            key="cc-mixer"
            volume={volume}
            muted={muted}
            micMuted={micMuted}
            onSetVolume={onSetVolume}
            onToggleMic={onToggleMic}
            onBack={() => onSubViewChange('main')}
            onInteractingChange={onInteractingChange}
          />
        )}
      </AnimatePresence>
    </div>
  );
});
