// 便签语音采集与 16kHz 单声道 PCM WAV 编码引擎：
// - 直接采集原始 PCM（Web Audio API）→ 暂停/续录零断帧、100% 兼容所有 ASR（硅基流动 SenseVoice / Whisper / 本地服务）与 HTML5 播放；
// - 实时 30fps RMS 能量回调，驱动参考视频同款居中对称墨色点阵声波；
// - 停止后同步生成 44 根归一化波形柱 peaks 与即时预览 Blob URL。

export const MAX_RECORD_SECONDS = 300;

export interface RecordedVoiceClip {
  wavBytes: Uint8Array;
  wavUrl: string;
  durationSec: number;
  peaks: number[];
  /** 整段录音最高瞬时振幅（0..1），用于判定空录/误触 */
  peakRms: number;
}

export interface VoiceRecorderCallbacks {
  onLevel: (level: number, elapsedSec: number) => void;
  onMaxDuration?: () => void;
  onDeviceLost?: () => void;
}

const TARGET_SAMPLE_RATE = 16000;

/** 将多段 Float32 PCM 线性重采样为 16kHz 单声道 16-bit RIFF WAV 二进制。 */
export function encodeWav16kMono(chunks: Float32Array[], inputSampleRate: number): Uint8Array {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  const ratio = inputSampleRate > 0 ? inputSampleRate / TARGET_SAMPLE_RATE : 1;
  const outLen = Math.max(1, Math.floor(merged.length / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcIdx = i * ratio;
    const i0 = Math.min(merged.length - 1, Math.floor(srcIdx));
    const i1 = Math.min(merged.length - 1, i0 + 1);
    const frac = srcIdx - i0;
    const sample = (merged[i0] ?? 0) * (1 - frac) + (merged[i1] ?? 0) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }

  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeStr = (pos: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(pos + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  for (let i = 0; i < pcm.length; i += 1) {
    view.setInt16(pos, pcm[i]!, true);
    pos += 2;
  }

  return new Uint8Array(buf);
}

/** 将整段录制的 PCM 样本压缩为 `barCount` 根归一化波形柱（范围 10..100），视觉呼应参考视频的圆润对称点阵声波。 */
export function computeWaveformPeaks(chunks: Float32Array[], barCount = 40): number[] {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  if (totalLen === 0) {
    return Array.from({ length: barCount }, () => 12);
  }
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  const raw: number[] = [];
  const bucket = Math.max(1, Math.floor(totalLen / barCount));
  let maxEnergy = 0.01;

  for (let b = 0; b < barCount; b += 1) {
    const start = b * bucket;
    const end = b === barCount - 1 ? totalLen : Math.min(totalLen, start + bucket);
    let sumSq = 0;
    const stride = Math.max(1, Math.floor((end - start) / 256));
    let count = 0;
    for (let i = start; i < end; i += stride) {
      const v = merged[i] ?? 0;
      sumSq += v * v;
      count += 1;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    if (rms > maxEnergy) maxEnergy = rms;
    raw.push(rms);
  }

  // 轻度动态压缩（^0.68），让轻声词句也能画出清晰柔和的纸感波形
  return raw.map((rms) => {
    const norm = Math.pow(Math.min(1, rms / Math.max(0.035, maxEnergy)), 0.68);
    return Math.max(10, Math.min(100, Math.round(10 + norm * 90)));
  });
}

export class VoiceRecorderSession {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private sampleRate = 48000;
  private paused = false;
  private totalSamples = 0;
  private peakRms = 0;
  private maxReached = false;
  private rafId: number | null = null;
  private lastLevelAt = 0;
  private callbacks: VoiceRecorderCallbacks | null = null;

  async start(callbacks: VoiceRecorderCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.peakRms = 0;
    this.maxReached = false;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持麦克风录音');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    this.stream = stream;
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (this.stream === stream) {
          this.callbacks?.onDeviceLost?.();
        }
      };
    }

    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    this.ctx = ctx;
    this.sampleRate = ctx.sampleRate;

    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.72;

    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    processor.onaudioprocess = (ev) => {
      if (this.paused) return;
      const input = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(input.length);
      copy.set(input);
      this.chunks.push(copy);
      this.totalSamples += copy.length;
    };

    source.connect(analyser);
    analyser.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(ctx.destination);

    this.source = source;
    this.analyser = analyser;
    this.processor = processor;
    this.silentGain = silentGain;
    this.paused = false;

    const timeData = new Uint8Array(analyser.fftSize);
    const tick = (now: number) => {
      if (!this.analyser) return;
      this.rafId = window.requestAnimationFrame(tick);
      if (this.paused) return;
      if (now - this.lastLevelAt < 42) return;
      this.lastLevelAt = now;

      this.analyser.getByteTimeDomainData(timeData);
      let sumSq = 0;
      for (let i = 0; i < timeData.length; i += 1) {
        const v = (timeData[i]! - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / timeData.length);
      if (rms > this.peakRms) this.peakRms = rms;
      const level = Math.min(1, Math.pow(rms * 4.2, 0.72));
      const elapsedSec = this.sampleRate > 0 ? this.totalSamples / this.sampleRate : 0;
      this.callbacks?.onLevel(level, elapsedSec);
      if (!this.maxReached && elapsedSec >= MAX_RECORD_SECONDS) {
        this.maxReached = true;
        this.callbacks?.onMaxDuration?.();
      }
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  getElapsedSec(): number {
    return this.sampleRate > 0 ? this.totalSamples / this.sampleRate : 0;
  }

  stop(): RecordedVoiceClip {
    const chunks = this.chunks;
    const sr = this.sampleRate;
    const peakRms = this.peakRms;
    const durationSec = Math.max(0, Math.round((this.totalSamples / Math.max(1, sr)) * 10) / 10);
    this.teardown();

    const wavBytes = encodeWav16kMono(chunks, sr);
    const peaks = computeWaveformPeaks(chunks, 40);
    const wavBlob = new Blob([wavBytes as BlobPart], { type: 'audio/wav' });
    const wavUrl = URL.createObjectURL(wavBlob);

    return { wavBytes, wavUrl, durationSec, peaks, peakRms };
  }

  cancel(): void {
    this.teardown();
  }

  private teardown(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    try {
      this.processor?.disconnect();
      this.analyser?.disconnect();
      this.source?.disconnect();
      this.silentGain?.disconnect();
    } catch {
      // ignore
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.onended = null;
        track.stop();
      }
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
    }
    this.processor = null;
    this.analyser = null;
    this.source = null;
    this.silentGain = null;
    this.stream = null;
    this.ctx = null;
    this.chunks = [];
    this.totalSamples = 0;
    this.peakRms = 0;
    this.maxReached = false;
    this.paused = false;
    this.callbacks = null;
  }
}
