// 便签语音附件的 Markdown 无损编解码、方案 B 附注转录存储，以及口语→活字提醒/待办轻量提取。
//
// 存库形态（兼容 SQLite FTS5 全文搜索与 Obsidian Markdown 文件夹同步）：
//   [🎙 0:04|dur=4.2|peaks=12,48,80,...|text=下午三点提醒我交方案](clipflow-audio://notes/audio/2026/12/xxxx.wav)
//
// 拆离后：
// - 编辑正文保持纯粹手写文本，不混入语音标记；
// - 转录文本保存在语音附注里（方案 B），支持随时展开/收起、一键写入正文、AI 轻润色、转待办、转 @提醒。

export const NOTE_AUDIO_SCHEME = 'clipflow-audio://';

export interface NoteAudioItem {
  /** 相对 AppPaths 数据目录的路径，例如 `notes/audio/2026/12/xxxx.wav` */
  relPath: string;
  /** 录音时长（秒，保留 1 位小数） */
  durationSec: number;
  /** 归一化波形柱高度数组（8..100），用于秒绘声波与回放进度染色 */
  peaks: number[];
  /** 转录文字附注（空字符串表示尚未转录或暂无内容） */
  transcript: string;
  /** 是否经过 AI 轻润色 */
  polished?: boolean;
  /** 通过「写入正文 / 转待办 / 提醒」附着在该条语音记录正下方的可编辑正文 */
  noteBelow?: string;
  /** 自由画布坐标：左缘占正文宽度百分比（0..86），缺省表示常规底部流式排版 */
  xPct?: number;
  /** 自由画布坐标：顶缘距正文顶部像素偏移（0..2400） */
  yPx?: number;
  /** 语音块宽度占比（24..100，<= 54% 自动收拢为紧凑小胶囊 `[ ▶ ||| 0:12 ]`） */
  wPct?: number;
}

export interface VoiceReminderSuggestion {
  /** 可直接激活活字提醒的 `@...` 语法令牌，例如 `@15:30` / `@15min` / `@番茄 25min` */
  token: string;
  /** 插入便签正文的完整行，例如 `@15:30 给设计师发稿` */
  line: string;
  /** 轻按钮展示文案，例如 `转为 @15:30 提醒` */
  label: string;
}

const AUDIO_LINE_RE = /^\[([^\]]*)\]\(clipflow-audio:\/\/([^)\s]+)\)\s*$/;
const INLINE_AUDIO_RE = /\[([^\]]*)\]\(clipflow-audio:\/\/([^)\s]+)\)/g;
const IMAGE_LINE_RE = /^!\[[^\]]*\]\(clipflow-note:\/\/[^)\s]+\)\s*$/;

export const DEFAULT_VOICE_PEAKS = [
  16, 22, 34, 48, 30, 56, 72, 44, 62, 84, 52, 38, 66, 78, 46, 32, 58, 70, 42, 28, 40, 54, 34, 24,
  30, 46, 60, 38, 26, 20, 32, 44, 28, 20, 18, 24,
];

function escapeMetaText(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\p')
    .replace(/\]/g, '\\b')
    .replace(/\r?\n/g, '\\n');
}

function unescapeMetaText(encoded: string): string {
  let out = '';
  for (let i = 0; i < encoded.length; i += 1) {
    const ch = encoded[i]!;
    if (ch === '\\' && i + 1 < encoded.length) {
      const next = encoded[i + 1]!;
      if (next === 'p') {
        out += '|';
        i += 1;
        continue;
      }
      if (next === 'b') {
        out += ']';
        i += 1;
        continue;
      }
      if (next === 'n') {
        out += '\n';
        i += 1;
        continue;
      }
      if (next === '\\') {
        out += '\\';
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function formatAudioDuration(sec: number): string {
  const safe = Number.isFinite(sec) ? Math.max(0, Math.floor(sec)) : 0;
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function parseAudioMeta(rawLabel: string): Omit<NoteAudioItem, 'relPath'> {
  const parts = rawLabel.split('|');
  let durationSec = 0;
  let peaks: number[] = [];
  let transcript = '';
  let polished = false;
  let xPct: number | undefined;
  let yPx: number | undefined;
  let wPct: number | undefined;

  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (seg.startsWith('dur=')) {
      const n = Number(seg.slice(4));
      if (Number.isFinite(n) && n >= 0) durationSec = Math.round(n * 10) / 10;
    } else if (seg.startsWith('peaks=')) {
      const parsed = seg
        .slice(6)
        .split(',')
        .map((x) => Number(x))
        .filter((n) => Number.isFinite(n))
        .map((n) => Math.max(8, Math.min(100, Math.round(n))));
      if (parsed.length > 0) peaks = parsed;
    } else if (seg.startsWith('text=')) {
      transcript = unescapeMetaText(seg.slice(5));
    } else if (seg === 'polished=1') {
      polished = true;
    } else if (seg.startsWith('x=')) {
      const n = Number(seg.slice(2));
      if (Number.isFinite(n) && n >= 0 && n <= 86) xPct = Math.round(n);
    } else if (seg.startsWith('y=')) {
      const n = Number(seg.slice(2));
      if (Number.isFinite(n) && n >= 0 && n <= 2400) yPx = Math.round(n);
    } else if (seg.startsWith('w=')) {
      const n = Number(seg.slice(2));
      if (Number.isFinite(n) && n >= 24 && n <= 100) wPct = Math.round(n);
    }
  }

  const out: Omit<NoteAudioItem, 'relPath'> = {
    durationSec,
    peaks: peaks.length > 0 ? peaks : DEFAULT_VOICE_PEAKS,
    transcript,
    polished: polished || undefined,
  };
  if (xPct !== undefined && yPx !== undefined) {
    out.xPct = xPct;
    out.yPx = yPx;
  }
  if (wPct !== undefined && wPct < 99) {
    out.wPct = wPct;
  }
  return out;
}

export function formatAudioMarkdownLine(item: NoteAudioItem): string {
  const dur = Math.round(Math.max(0, item.durationSec) * 10) / 10;
  const label = `🎙 ${formatAudioDuration(dur)}`;
  const peaksStr = (item.peaks.length > 0 ? item.peaks : DEFAULT_VOICE_PEAKS)
    .slice(0, 48)
    .map((n) => Math.max(8, Math.min(100, Math.round(n))))
    .join(',');
  const segs = [label, `dur=${dur}`, `peaks=${peaksStr}`];
  if (
    typeof item.xPct === 'number' &&
    Number.isFinite(item.xPct) &&
    typeof item.yPx === 'number' &&
    Number.isFinite(item.yPx)
  ) {
    segs.push(`x=${Math.round(Math.max(0, Math.min(86, item.xPct)))}`);
    segs.push(`y=${Math.round(Math.max(0, Math.min(2400, item.yPx)))}`);
  }
  if (typeof item.wPct === 'number' && Number.isFinite(item.wPct) && item.wPct < 99) {
    segs.push(`w=${Math.round(Math.max(24, Math.min(100, item.wPct)))}`);
  }
  if (item.polished) segs.push('polished=1');
  if (item.transcript.trim().length > 0) {
    segs.push(`text=${escapeMetaText(item.transcript.trim())}`);
  }
  return `[${segs.join('|')}](${NOTE_AUDIO_SCHEME}${item.relPath.replace(/\\/g, '/')})`;
}

/** 从便签正文中无损拆离所有语音条，并把紧随各条语音之后的附属正文归属到对应 `item.noteBelow`。 */
export function splitNoteBodyAndAudio(body: string): {
  bodyWithoutAudio: string;
  audios: NoteAudioItem[];
} {
  if (!body || !body.includes(NOTE_AUDIO_SCHEME)) {
    return { bodyWithoutAudio: body ?? '', audios: [] };
  }
  const audios: NoteAudioItem[] = [];
  const afterBuckets: string[][] = [];
  const beforeLines: string[] = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const fullMatch = trimmed.match(AUDIO_LINE_RE);
    if (fullMatch) {
      const relPath = fullMatch[2]!.replace(/\\/g, '/');
      if (relPath.startsWith('notes/audio/') && !relPath.includes('..')) {
        audios.push({ relPath, ...parseAudioMeta(fullMatch[1] ?? '') });
        afterBuckets.push([]);
      }
      continue;
    }
    if (rawLine.includes(NOTE_AUDIO_SCHEME)) {
      const cleaned = rawLine
        .replace(INLINE_AUDIO_RE, (_m, meta: string, rel: string) => {
          const norm = rel.replace(/\\/g, '/');
          if (norm.startsWith('notes/audio/') && !norm.includes('..')) {
            audios.push({ relPath: norm, ...parseAudioMeta(meta ?? '') });
            afterBuckets.push([]);
          }
          return '';
        })
        .trimEnd();
      if (cleaned.trim().length > 0) {
        if (audios.length === 0) beforeLines.push(cleaned);
        else afterBuckets[audios.length - 1]!.push(cleaned);
      }
      continue;
    }
    // 图片行始终留在 bodyWithoutAudio 中交由 splitNoteBodyAndImages 统一管理
    if (IMAGE_LINE_RE.test(trimmed)) {
      beforeLines.push(rawLine);
      continue;
    }
    if (audios.length === 0) {
      beforeLines.push(rawLine);
    } else {
      afterBuckets[audios.length - 1]!.push(rawLine);
    }
  }

  if (audios.length > 0) {
    while (beforeLines.length > 0 && beforeLines[beforeLines.length - 1] === '') {
      beforeLines.pop();
    }
    for (let i = 0; i < audios.length; i += 1) {
      const bucket = afterBuckets[i]!;
      if (bucket.every((l) => l === '')) continue;
      while (bucket.length > 0 && bucket[0] === '') {
        bucket.shift();
      }
      if (i < audios.length - 1) {
        while (bucket.length > 0 && bucket[bucket.length - 1] === '') {
          bucket.pop();
        }
      }
      const joined = bucket.join('\n');
      if (joined.length > 0) {
        audios[i]!.noteBelow = joined;
      }
    }
  }

  return {
    bodyWithoutAudio: beforeLines.join('\n'),
    audios,
  };
}

/** 将不含语音的正文与语音列表（含各条语音下方的附属正文 `noteBelow`）无损合成回 `note.body`。 */
export function composeNoteBodyWithAudio(
  bodyWithoutAudio: string,
  audios: NoteAudioItem[],
): string {
  // 无语音附件时原样透传正文，绝不剥离待办末尾空格（`- [ ] `）或新建空行换行符，防止编辑器触发 DOM 重建丢光标
  if (audios.length === 0) return bodyWithoutAudio;
  const cleanBody = bodyWithoutAudio.replace(/(?:\r?\n)+$/, '');
  const parts: string[] = [];
  let prevHadBelow = false;
  for (let i = 0; i < audios.length; i += 1) {
    const item = audios[i]!;
    const line = formatAudioMarkdownLine(item);
    const hasBelow = typeof item.noteBelow === 'string' && item.noteBelow.length > 0;
    if (i > 0) {
      parts.push(prevHadBelow ? '\n\n' : '\n');
    }
    parts.push(line);
    if (hasBelow) {
      parts.push(`\n\n${item.noteBelow}`);
    }
    prevHadBelow = hasBelow;
  }
  const audioBlock = parts.join('');
  return cleanBody ? `${cleanBody}\n\n${audioBlock}` : audioBlock;
}

/** 供卡片摘要/列表预览使用：剔除音频标记，保留顶部正文及各语音下方的附属正文。 */
export function stripNoteAudioMarkdown(body: string): string {
  if (!body || !body.includes(NOTE_AUDIO_SCHEME)) return body ?? '';
  const { bodyWithoutAudio, audios } = splitNoteBodyAndAudio(body);
  const chunks = [
    bodyWithoutAudio.trim(),
    ...audios.map((a) => (a.noteBelow ?? '').trim()).filter(Boolean),
  ].filter(Boolean);
  return chunks.join('\n');
}

// ───────────────────────── 口语转录 → 活字提醒 / 待办轻建议 ─────────────────────────

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseCnOrArabicInt(raw: string): number | null {
  const s = raw.trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.length === 1 && s in CN_DIGIT_MAP) return CN_DIGIT_MAP[s]!;
  if (s.startsWith('十') && s.length === 2 && s[1]! in CN_DIGIT_MAP) {
    return 10 + CN_DIGIT_MAP[s[1]!]!;
  }
  if (s.endsWith('十') && s.length === 2 && s[0]! in CN_DIGIT_MAP) {
    return CN_DIGIT_MAP[s[0]!]! * 10;
  }
  if (s.length === 3 && s[1] === '十' && s[0]! in CN_DIGIT_MAP && s[2]! in CN_DIGIT_MAP) {
    return CN_DIGIT_MAP[s[0]!]! * 10 + CN_DIGIT_MAP[s[2]!]!;
  }
  return null;
}

function cleanReminderTask(raw: string): string {
  return raw
    .replace(/^[，,、。：:\s]+/, '')
    .replace(/^(提醒我|记得|要|去|别忘了|帮我|准备|开始)+/, '')
    .replace(/^[，,、。：:\s]+/, '')
    .replace(/[。！!？?]+$/, '')
    .trim();
}

/**
 * 从口述转录文字中轻量探测可转成便签 `@` 活字提醒的时间表达式：
 * - 番茄倒计时：`番茄25分钟` / `专注45分钟` → `@番茄 25min`
 * - 相对倒计时：`15分钟后` / `半小时后` / `两小时后` → `@15min` / `@30min` / `@2h`
 * - 定点时钟：`15:30` / `下午三点半` / `晚上8点` / `明天上午9点15` → `@15:30` / `@20:00` / `@09:15`
 */
export function detectVoiceReminderCue(transcript: string): VoiceReminderSuggestion | null {
  const text = transcript.trim();
  if (!text) return null;

  // 1. 番茄 / 专注倒计时
  const pomo = text.match(/(?:番茄|专注)\s*([0-9]{1,3}|[一二两三四五六七八九十]{1,3})\s*(?:分钟|分|min|m)/i);
  if (pomo) {
    const mins = parseCnOrArabicInt(pomo[1]!);
    if (mins && mins >= 1 && mins <= 180) {
      const token = `@番茄 ${mins}min`;
      const rest = cleanReminderTask(text.replace(pomo[0], ''));
      return {
        token,
        line: rest ? `${token} ${rest}` : token,
        label: `转为 ${token}`,
      };
    }
  }

  // 2. 相对倒计时（半小时后 / N分钟后 / N小时后）
  const halfHour = text.match(/半(?:个)?小时(?:后|以后|之后)?/);
  if (halfHour) {
    const token = '@30min';
    const rest = cleanReminderTask(text.replace(halfHour[0], ''));
    return {
      token,
      line: rest ? `${token} ${rest}` : token,
      label: `转为 ${token} 提醒`,
    };
  }

  const relMin = text.match(/([0-9]{1,3}|[一二两三四五六七八九十]{1,3})\s*(?:分钟|分|min)(?:后|以后|之后)/i);
  if (relMin) {
    const mins = parseCnOrArabicInt(relMin[1]!);
    if (mins && mins >= 1 && mins <= 720) {
      const token = `@${mins}min`;
      const rest = cleanReminderTask(text.replace(relMin[0], ''));
      return {
        token,
        line: rest ? `${token} ${rest}` : token,
        label: `转为 ${token} 提醒`,
      };
    }
  }

  const relHour = text.match(/([0-9]{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:个?小时|h)(?:后|以后|之后)/i);
  if (relHour) {
    const hrs = parseCnOrArabicInt(relHour[1]!);
    if (hrs && hrs >= 1 && hrs <= 24) {
      const token = `@${hrs}h`;
      const rest = cleanReminderTask(text.replace(relHour[0], ''));
      return {
        token,
        line: rest ? `${token} ${rest}` : token,
        label: `转为 ${token} 提醒`,
      };
    }
  }

  // 3. 标准 24 小时时钟 `15:30`
  const colonClock = text.match(/(?:明天|今天|今晚|下午|晚上|上午|早上)?\s*([01]?\d|2[0-3]):([0-5]\d)/);
  if (colonClock) {
    const hh = String(Number(colonClock[1]!)).padStart(2, '0');
    const mm = colonClock[2]!;
    const token = `@${hh}:${mm}`;
    const rest = cleanReminderTask(text.replace(colonClock[0], ''));
    return {
      token,
      line: rest ? `${token} ${rest}` : token,
      label: `转为 ${token} 提醒`,
    };
  }

  // 4. 中文口语时钟：`下午三点半` / `晚上8点15` / `14点`
  const cnClock = text.match(
    /(?:今天|明天)?\s*(早上|上午|中午|下午|傍晚|晚上|今晚)?\s*([0-2]?\d|[一二两三四五六七八九十]{1,2})\s*点\s*(半|[0-5]?\d|[一二三四五六七八九十]{1,3})?\s*分?/,
  );
  if (cnClock) {
    const period = cnClock[1] ?? '';
    let hour = parseCnOrArabicInt(cnClock[2]!);
    if (hour !== null && hour >= 0 && hour <= 23) {
      if ((period === '下午' || period === '傍晚' || period === '晚上' || period === '今晚') && hour >= 1 && hour <= 11) {
        hour += 12;
      } else if (period === '中午' && hour >= 1 && hour <= 4) {
        hour += 12;
      }
      let minute = 0;
      const minRaw = cnClock[3];
      if (minRaw === '半') {
        minute = 30;
      } else if (minRaw) {
        const parsedMin = parseCnOrArabicInt(minRaw);
        if (parsedMin !== null && parsedMin >= 0 && parsedMin <= 59) minute = parsedMin;
      }
      const hh = String(hour).padStart(2, '0');
      const mm = String(minute).padStart(2, '0');
      const token = `@${hh}:${mm}`;
      const rest = cleanReminderTask(text.replace(cnClock[0], ''));
      return {
        token,
        line: rest ? `${token} ${rest}` : token,
        label: `转为 ${token} 提醒`,
      };
    }
  }

  return null;
}

/** 将口述转录文字转为一条或多条 `- [ ]` 便签待办行。 */
export function transcriptToTodoLines(transcript: string): string {
  const cleaned = transcript
    .trim()
    .replace(/^(待办|提醒我|记得|需要|要)[：:\s]*/, '');
  if (!cleaned) return '';
  const parts = cleaned
    .split(/[\r\n]+|[；;]+|(?<=\S)\s*(?:第一|第二|第三|另外|还有)[，,、：:\s]*/)
    .map((s) => s.replace(/^[，,、。；;\s]+|[。！!；;\s]+$/g, '').trim())
    .filter(Boolean);
  if (parts.length === 0) return `- [ ] ${cleaned}`;
  return parts.map((p) => `- [ ] ${p}`).join('\n');
}
