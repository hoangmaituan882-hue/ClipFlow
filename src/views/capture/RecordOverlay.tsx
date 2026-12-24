// 录屏 / GIF 准备与录制态浮层（按需懒加载，将整条 Radix UI 与录屏控制链彻底移出截图遮罩冷启动）。
// 通过单一默认导出组件按 mode 切换，确保首次从 prep 切入 live 时不触发二次 React.lazy 挂起，
// 保持 RecordUI 同帧 region 合并语义不闪烁。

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

export type RecordOverlayProps =
  | {
      mode: 'prep';
      selection: Rect;
      s: number;
      viewport: { width: number; height: number };
      engine: AnnotationEngine;
      recordGo: boolean;
      onStart: () => void;
      onCancelCountdown: () => void;
      onExit: () => void;
    }
  | {
      mode: 'live';
      selection: Rect;
      s: number;
      viewport: { width: number; height: number };
      engine: AnnotationEngine;
    };

export default function RecordOverlay(props: RecordOverlayProps) {
  const { selection, s, viewport, engine } = props;
  if (props.mode === 'prep') {
    const { recordGo, onStart, onCancelCountdown, onExit } = props;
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
