// Apple 风格克制声学提示音（纯 Web Audio API 合成，零外部音频体积、离线即用）：
// 模拟温润的木质马林巴/纸铃双轻叩（~280ms 自然指数衰减），绝不刺耳、绝不惊吓。

let sharedCtx: AudioContext | null = null;
let lastTodoTickAt = 0;

/** 轻柔木质勾选敲击音（受设置开关控制，并对连点做 65ms 节流）。 */
export function playTodoCheckTick(checked: boolean, enabled = true): void {
  if (!enabled) return;
  const nowMs = performance.now();
  if (nowMs - lastTodoTickAt < 65) return;
  lastTodoTickAt = nowMs;

  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime + 0.002;
  const freq = checked ? 740 : 520;
  scheduleWoodNote(ctx, freq, now, checked ? 0.055 : 0.036, checked ? 0.068 : 0.048);
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedCtx) {
    try {
      sharedCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (sharedCtx.state === 'suspended') {
    sharedCtx.resume().catch(() => undefined);
  }
  return sharedCtx;
}

/** 播放一声轻柔的木质双轻叩提示音（用于定时/倒计时/番茄/软件提醒到期，或设置页试听）。 */
export function playNoteReminderChime(): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime + 0.01;

  // 第一击：温润五度基频（D5 = 587.33Hz）+ 轻泛音，模拟木质轻叩
  scheduleWoodNote(ctx, 587.33, now, 0.14, 0.18);
  // 第二击：间隔 115ms 轻扬纯五度（A5 = 880Hz），收尾柔和干净
  scheduleWoodNote(ctx, 880.0, now + 0.115, 0.11, 0.24);
}

/** 番茄钟精密刻度拨盘跨越每一格时的轻触表冠阻尼滴答声（~16ms，克制不刺耳）。 */
export function playDialDetentTick(major = false): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime + 0.002;
  const gain = ctx.createGain();
  const peak = major ? 0.065 : 0.032;
  const decay = major ? 0.022 : 0.014;
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(peak, now + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + decay);
  gain.connect(ctx.destination);

  const osc = ctx.createOscillator();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(major ? 1480 : 980, now);
  osc.frequency.exponentialRampToValueAtTime(major ? 620 : 420, now + decay);
  osc.connect(gain);
  osc.start(now);
  osc.stop(now + decay + 0.005);
}

function scheduleWoodNote(
  ctx: AudioContext,
  freq: number,
  startAt: number,
  peakGain: number,
  decaySec: number,
): void {
  const master = ctx.createGain();
  master.gain.setValueAtTime(0.0001, startAt);
  master.gain.linearRampToValueAtTime(peakGain, startAt + 0.008);
  master.gain.exponentialRampToValueAtTime(0.0001, startAt + decaySec);
  master.connect(ctx.destination);

  // 基频正弦波（圆润木质感）
  const osc1 = ctx.createOscillator();
  osc1.type = 'sine';
  osc1.frequency.setValueAtTime(freq, startAt);
  osc1.connect(master);
  osc1.start(startAt);
  osc1.stop(startAt + decaySec + 0.02);

  // 轻弱二次谐波（增加纸铃清透度，很快衰减）
  const overtoneGain = ctx.createGain();
  overtoneGain.gain.setValueAtTime(0.0001, startAt);
  overtoneGain.gain.linearRampToValueAtTime(peakGain * 0.22, startAt + 0.004);
  overtoneGain.gain.exponentialRampToValueAtTime(0.0001, startAt + decaySec * 0.42);
  overtoneGain.connect(ctx.destination);

  const osc2 = ctx.createOscillator();
  osc2.type = 'triangle';
  osc2.frequency.setValueAtTime(freq * 2.0, startAt);
  osc2.connect(overtoneGain);
  osc2.start(startAt);
  osc2.stop(startAt + decaySec * 0.45 + 0.02);
}
