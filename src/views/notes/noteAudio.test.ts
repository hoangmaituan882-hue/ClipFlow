import { describe, expect, it } from 'vitest';

import {
  composeNoteBodyWithAudio,
  detectVoiceReminderCue,
  formatAudioDuration,
  splitNoteBodyAndAudio,
  stripNoteAudioMarkdown,
  transcriptToTodoLines,
  type NoteAudioItem,
} from './noteAudio';
import { composeNoteBodyWithImages, splitNoteBodyAndImages } from './noteImages';
import { computeWaveformPeaks, encodeWav16kMono } from './voiceRecorder';

describe('noteAudio Markdown codec & voice helpers', () => {
  it('roundtrips audio items with special chars, newlines, and coexisting images', () => {
    const audio: NoteAudioItem = {
      relPath: 'notes/audio/2026/12/voice-1.wav',
      durationSec: 12.4,
      peaks: [12, 48, 86, 30],
      transcript: '第一行|含竖线[方括号]\n第二行内容',
      polished: true,
    };

    const withImages = composeNoteBodyWithImages(
      '便签正文内容',
      [{ relPath: 'notes/2026/12/img-1.png', alt: '' }],
      'bottom',
    );
    const full = composeNoteBodyWithAudio(withImages, [audio]);

    const { bodyWithoutAudio, audios } = splitNoteBodyAndAudio(full);
    expect(audios).toHaveLength(1);
    expect(audios[0]).toEqual(audio);

    const { textBody, images } = splitNoteBodyAndImages(bodyWithoutAudio);
    expect(textBody).toBe('便签正文内容');
    expect(images).toHaveLength(1);
    expect(images[0]!.relPath).toBe('notes/2026/12/img-1.png');
  });

  it('roundtrips per-audio noteBelow text directly beneath each voice item', () => {
    const a1: NoteAudioItem = {
      relPath: 'notes/audio/2026/12/v1.wav',
      durationSec: 6.2,
      peaks: [12, 48, 72],
      transcript: '下午三点开会',
      noteBelow: '@15:00 开会',
    };
    const a2: NoteAudioItem = {
      relPath: 'notes/audio/2026/12/v2.wav',
      durationSec: 4.5,
      peaks: [20, 60, 40],
      transcript: '买咖啡豆',
      noteBelow: '- [ ] 买咖啡豆\n- [ ] ',
    };

    const full = composeNoteBodyWithAudio('会议备忘', [a1, a2]);
    expect(full).toContain('会议备忘\n\n[🎙 0:06');
    expect(full).toContain(')\n\n@15:00 开会\n\n[🎙 0:04');
    expect(full.endsWith('- [ ] 买咖啡豆\n- [ ] ')).toBe(true);

    const parsed = splitNoteBodyAndAudio(full);
    expect(parsed.bodyWithoutAudio).toBe('会议备忘');
    expect(parsed.audios).toEqual([a1, a2]);
    expect(stripNoteAudioMarkdown(full)).toBe('会议备忘\n@15:00 开会\n- [ ] 买咖啡豆\n- [ ]');
  });

  it('roundtrips free-canvas (xPct, yPx, wPct) coordinates on voice blocks', () => {
    const voice: NoteAudioItem = {
      relPath: 'notes/audio/2026/12/pill.wav',
      durationSec: 8.3,
      peaks: [18, 52, 84, 32],
      transcript: '右边小胶囊',
      xPct: 58,
      yPx: 22,
      wPct: 38,
    };
    const body = composeNoteBodyWithAudio('123\n123', [voice]);
    expect(body).toContain('|x=58|y=22|w=38|');
    const parsed = splitNoteBodyAndAudio(body);
    expect(parsed.bodyWithoutAudio).toBe('123\n123');
    expect(parsed.audios[0]).toEqual(voice);
  });

  it('detects Chinese/English clock, countdown, and pomodoro reminders from spoken text', () => {
    expect(detectVoiceReminderCue('下午三点半提醒我给设计师发稿')).toEqual({
      token: '@15:30',
      line: '@15:30 给设计师发稿',
      label: '转为 @15:30 提醒',
    });

    expect(detectVoiceReminderCue('15分钟后提醒我看一下烤箱')).toEqual({
      token: '@15min',
      line: '@15min 看一下烤箱',
      label: '转为 @15min 提醒',
    });

    expect(detectVoiceReminderCue('番茄25分钟整理会议纪要')).toEqual({
      token: '@番茄 25min',
      line: '@番茄 25min 整理会议纪要',
      label: '转为 @番茄 25min',
    });

    expect(detectVoiceReminderCue('今天天气挺好的')).toBeNull();
  });

  it('converts spoken text into checklist todo lines and formats durations', () => {
    expect(transcriptToTodoLines('提醒我买咖啡豆；给猫添水')).toBe('- [ ] 买咖啡豆\n- [ ] 给猫添水');
    expect(formatAudioDuration(4.2)).toBe('0:04');
    expect(formatAudioDuration(75)).toBe('1:15');
  });

  it('encodes valid 16kHz mono RIFF WAV bytes and normalized peaks', () => {
    const tone = new Float32Array(4800);
    for (let i = 0; i < tone.length; i += 1) {
      tone[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
    }
    const wav = encodeWav16kMono([tone], 48000);
    expect(String.fromCharCode(wav[0]!, wav[1]!, wav[2]!, wav[3]!)).toBe('RIFF');
    expect(String.fromCharCode(wav[8]!, wav[9]!, wav[10]!, wav[11]!)).toBe('WAVE');
    expect(wav.byteLength).toBe(44 + 1600 * 2);

    const peaks = computeWaveformPeaks([tone], 24);
    expect(peaks).toHaveLength(24);
    expect(peaks.every((p) => p >= 10 && p <= 100)).toBe(true);
  });
});
