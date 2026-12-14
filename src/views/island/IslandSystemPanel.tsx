import './island-system.css';

import {
  ArrowDown, ArrowUp, Battery, BatteryCharging, Clock3, Coffee, Mic, MicOff, Volume1, Volume2, VolumeX,
} from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import type { IslandSystemSnapshot } from '@/lib/types';

import { formatClock, formatMemGb, formatNetSpeed, formatUptime } from './islandData';
import { cpuTrace, nearestCpuPoint, type CpuSample } from './systemMonitor';

interface MonitorData {
  snap: IslandSystemSnapshot | null;
  cpuHistory: CpuSample[];
}

function Percent({ value }: { value?: number }) {
  return <strong>{value == null ? '—' : <>{Math.round(value)}<small>%</small></>}</strong>;
}

function CpuMeter({ history, compact = false }: { history: CpuSample[]; compact?: boolean }) {
  const [cursor, setCursor] = useState<number | null>(null);
  const points = cpuTrace(history);
  const selected = cursor === null ? points.at(-1) : nearestCpuPoint(points, cursor);
  const line = points.map(({ x, y }) => `${x},${y}`).join(' ');
  const duration = points.length > 1 ? Math.round((points.at(-1)!.at - points[0]!.at) / 1000) : 0;
  const time = selected && `${formatClock(selected.at)}:${String(new Date(selected.at).getSeconds()).padStart(2, '0')}`;

  return (
    <span className="isl-monitor__cpu">
      <span className="isl-monitor__dial">
        {!compact && (
          <svg viewBox="0 0 80 80" aria-hidden="true">
            {Array.from({ length: 41 }, (_, index) => (
              <path
                key={index}
                d={index % 5 === 0 ? 'M40 2v7' : 'M40 2v4'}
                transform={`rotate(${index * 7 - 140} 40 40)`}
                className={selected && selected.value > 0 && index <= selected.value * 0.4 ? 'is-lit' : undefined}
              />
            ))}
          </svg>
        )}
        <Percent value={selected?.value} />
        <span>CPU</span>
      </span>
      <span className="isl-monitor__trend">
        {!compact && (
          <span className="isl-monitor__time">
            <span>{duration > 0 ? `−${duration}s` : ''}</span>
            {time ?? '—'}
          </span>
        )}
        <span
          className="isl-monitor__plot"
          aria-hidden="true"
          onPointerMove={compact ? undefined : (event) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            setCursor(((event.clientX - bounds.left) / bounds.width) * 100);
          }}
          onPointerLeave={() => setCursor(null)}
          onPointerCancel={() => setCursor(null)}
        >
          <svg viewBox="0 0 100 100" preserveAspectRatio="none">
            <path d="M0 0h100 M0 50h100 M0 100h100" vectorEffect="non-scaling-stroke" />
            {points.length > 1 && (
              <>
                <polygon points={`0,100 ${line} 100,100`} />
                <polyline points={line} vectorEffect="non-scaling-stroke" />
              </>
            )}
          </svg>
          {selected && (
            <span className="isl-monitor__marker" style={{ left: `${selected.x}%` }}>
              <i style={{ top: `${selected.y}%` }} />
            </span>
          )}
        </span>
      </span>
    </span>
  );
}

function MemoryMeter({ snap }: Pick<MonitorData, 'snap'>) {
  const { t } = useTranslation();
  const memory = snap && snap.memTotalMb > 0 ? snap : null;
  return (
    <span className="isl-monitor__memory">
      <span className="isl-monitor__label">{t('island.sysMem')}</span>
      <Percent value={memory?.memPct} />
      <span className="isl-monitor__segments" aria-hidden="true">
        <i style={{ transform: `scaleX(${(memory?.memPct ?? 0) / 100})` }} />
      </span>
      <span className="isl-monitor__capacity">
        {memory ? formatMemGb(memory.memUsedMb, memory.memTotalMb) : '—'}
      </span>
    </span>
  );
}

export function SystemCard({ snap, cpuHistory, onOpen }: MonitorData & { onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button type="button" className="isl-bcard isl-bcard--sys" onClick={onOpen}>
      <span className="isl-bcard__kicker">{t('island.system')}</span>
      <CpuMeter history={cpuHistory} compact />
      <MemoryMeter snap={snap} />
    </button>
  );
}

interface SystemPanelProps extends MonitorData {
  micMuted: boolean | null;
  keepAwake: boolean;
  onSetVolume: (level: number | null, muted: boolean | null) => void;
  onToggleMic: () => void;
  onToggleAwake: () => void;
  onInteractingChange: (active: boolean) => void;
}

function SystemControls({
  snap, micMuted, keepAwake, onSetVolume, onToggleMic, onToggleAwake, onInteractingChange,
}: Omit<SystemPanelProps, 'cpuHistory'>) {
  const { t } = useTranslation();
  const dragging = useRef(false);
  const [dragLevel, setDragLevel] = useState<number | null>(null);
  const muted = dragLevel === null && !!snap?.muted;
  const volume = dragLevel ?? Math.round((snap?.volume ?? 0) * 100);
  const Speaker = muted || !volume ? VolumeX : volume < 50 ? Volume1 : Volume2;
  const Microphone = micMuted ? MicOff : Mic;
  const micLabel = micMuted === null ? t('island.micUnavailable') : micMuted ? t('island.micUnmute') : t('island.micMute');
  const awakeLabel = keepAwake ? t('island.awakeDisable') : t('island.awakeEnable');

  useEffect(() => () => {
    if (dragging.current) onInteractingChange(false);
  }, [onInteractingChange]);

  const endDrag = () => {
    if (!dragging.current) return;
    dragging.current = false;
    setDragLevel(null);
    onInteractingChange(false);
  };

  return (
    <div className="isl-monitor__controls">
      <div className={`isl-monitor__volume${muted ? ' is-muted' : ''}`}>
        <button
          type="button"
          aria-label={t('island.muted')}
          aria-pressed={muted}
          title={muted ? t('island.unmute') : t('island.muted')}
          disabled={!snap}
          onClick={() => onSetVolume(null, !muted)}
        >
          <Speaker size={16} />
        </button>
        <input
          className="isl-cc__range"
          type="range"
          min={0}
          max={100}
          value={volume}
          disabled={!snap}
          aria-label={t('island.sysVolume')}
          aria-valuetext={muted ? t('island.muted') : `${volume}%`}
          style={{ '--slider-progress': `${volume}%` } as CSSProperties}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            dragging.current = true;
            onInteractingChange(true);
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onChange={(event) => {
            const level = event.currentTarget.valueAsNumber;
            if (dragging.current) setDragLevel(level);
            onSetVolume(level / 100, false);
          }}
        />
        <span>{!snap ? '—' : muted ? t('island.muted') : `${volume}%`}</span>
      </div>
      <button
        type="button"
        disabled={micMuted === null}
        aria-label={micMuted === null ? micLabel : t('island.micMute')}
        aria-pressed={micMuted ?? undefined}
        title={micLabel}
        onClick={onToggleMic}
      >
        <Microphone size={16} />
        <span>{micMuted ? t('island.micMutedShort') : t('island.micShort')}</span>
      </button>
      <button
        type="button"
        aria-label={t('island.awakeOff')}
        aria-pressed={keepAwake}
        title={awakeLabel}
        onClick={onToggleAwake}
      >
        <Coffee size={16} />
        <span>{keepAwake ? t('island.awakeOn') : t('island.awakeOff')}</span>
      </button>
    </div>
  );
}

export function SystemPanel({ cpuHistory, ...controls }: SystemPanelProps) {
  const { t } = useTranslation();
  const { snap } = controls;
  const network = cpuHistory.length ? snap : null;
  const Power = snap?.charging ? BatteryCharging : Battery;
  const powerLabel = snap?.charging ? t('island.acPower') : t('island.onBattery');
  return (
    <div className="isl-monitor">
      <div className="isl-monitor__body">
        <div className="isl-monitor__meters">
          <CpuMeter history={cpuHistory} />
          <MemoryMeter snap={snap} />
        </div>
        <div className="isl-monitor__stats">
          <span>
            <ArrowDown size={14} aria-label={t('island.sysDownload')} />
            {network ? formatNetSpeed(network.netDownBps) : '—'}
          </span>
          <span>
            <ArrowUp size={14} aria-label={t('island.sysUpload')} />
            {network ? formatNetSpeed(network.netUpBps) : '—'}
          </span>
          {snap?.hasBattery && snap.batteryPct !== null && (
            <span title={powerLabel}>
              <Power size={17} aria-label={powerLabel} />
              {snap.batteryPct}%
            </span>
          )}
          <span title={t('island.sysUptime')}>
            <Clock3 size={13} aria-label={t('island.sysUptime')} />
            {snap ? formatUptime(snap.uptimeSecs) : '—'}
          </span>
        </div>
        <SystemControls {...controls} />
      </div>
    </div>
  );
}
