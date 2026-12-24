// 录屏 / GIF 准备与录制态浮层（按需懒加载，将整条 Radix UI 与录屏控制链彻底移出截图遮罩冷启动）。

import { gif } from '@/lib/ipc/capture';
import type { AnnotationEngine } from '@/views/annotate/engine';

import type { Rect } from './geometry';
import { GifUI } from './GifUI';
import { EffectsPreview, LiveCapturable, LiveDrawRegion } from './RecordPreview';
import {
  CameraFrame,
  Countdown,
  KeyHud,
  MoveHandle,
  PrepEdges,
  RecordHints,
  RecordToolbar,
  setRegion,
} from './RecordUI';

export function RecordPrepOverlay({
  selection,
  s,
  viewport,
  engine,
  recordGo,
  onStart,
  onCancelCountdown,
  onExit,
}: {
  selection: Rect;
  s: number;
  viewport: { width: number; height: number };
  engine: AnnotationEngine;
  recordGo: boolean;
  onStart: () => void;
  onCancelCountdown: () => void;
  onExit: () => void;
}) {
  return (
    <>
      {!recordGo && <EffectsPreview rect={selection} s={s} />}
      <KeyHud rect={selection} s={s} />
      <PrepEdges rect={selection} s={s} viewport={viewport} />
      <LiveDrawRegion s={s} viewport={viewport} report={(id, r) => setRegion(id, r, s)} />
      <RecordToolbar
        rect={selection}
        s={s}
        viewport={viewport}
        live={false}
        engine={engine}
        onStart={onStart}
        onCancelCountdown={onCancelCountdown}
        onExit={onExit}
      />
      <MoveHandle rect={selection} s={s} viewport={viewport} live={false} />
      {!recordGo && <RecordHints rect={selection} s={s} />}
      {!recordGo && <CameraFrame rect={selection} s={s} />}
      <Countdown rect={selection} s={s} />
    </>
  );
}

export function RecordLiveOverlay({
  selection,
  s,
  viewport,
  engine,
}: {
  selection: Rect;
  s: number;
  viewport: { width: number; height: number };
  engine: AnnotationEngine;
}) {
  return (
    <>
      <GifUI rect={selection} s={s} />
      <RecordToolbar
        rect={selection}
        s={s}
        viewport={viewport}
        live
        engine={engine}
        onStart={() => {}}
        onCancelCountdown={() => {}}
        onExit={() => void gif.cancel()}
      />
      <MoveHandle rect={selection} s={s} viewport={viewport} live />
      <KeyHud rect={selection} s={s} />
      <LiveDrawRegion s={s} viewport={viewport} report={(id, r) => setRegion(id, r, s)} />
      <LiveCapturable engine={engine} />
    </>
  );
}
