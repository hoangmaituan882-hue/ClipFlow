// 零干扰全画布阅读与写作态（1:1 复刻视频 1 00:10–00:11 & 视频 2 00:01 + 完整承接 ClipFlow 富块能力）：
// - 居中舒适阅读宽度（680px），暖象牙 / 深炭黑纯净纸面；
// - 支持输入 `/` 唤出命令块（待办、定时提醒、番茄钟、贴图、语音、标题、列表、链接、分割线）；
// - 完整承接自由画布照片（NotePhotoDeck + Pretext 避让）、语音胶囊与 AI 转录（NoteVoiceDeck + NoteVoiceRecorder）、
//   `@` 定时与番茄钟联动、以及一键「贴到桌面」和所属笔记本切换。

import { motion } from 'framer-motion';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronLeft,
  ExternalLink,
  Folder,
  Image as ImageIcon,
  Mic,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { notes as notesApi } from '@/lib/ipc';
import { useSettingsStore } from '@/lib/settings';
import type { KnownAppEntry, NoteTrigger } from '@/lib/types';
import { confirmDialog, notify } from '@/ui/overlays';
import { NotePhotoDeck } from '@/views/notes/NotePhotoDeck';
import {
  NoteRichEditor,
  type NoteRichEditorHandle,
} from '@/views/notes/NoteRichEditor';
import { NoteVoiceDeck } from '@/views/notes/NoteVoiceDeck';
import { NoteVoiceRecorder } from '@/views/notes/NoteVoiceRecorder';
import {
  composeNoteBodyWithAudio,
  splitNoteBodyAndAudio,
  type NoteAudioItem,
} from '@/views/notes/noteAudio';
import {
  composeNoteBodyWithImages,
  extFromImageMime,
  splitNoteBodyAndImages,
  type NoteImagePlacement,
} from '@/views/notes/noteImages';
import {
  computeSmartFloatWidthPct,
  type CanvasObstacleBox,
} from '@/views/notes/notePretextWrap';
import {
  formatCreatedUpdated,
  noteBodySizePx,
  noteBodyWeight,
  resolveNoteFont,
} from '@/views/notes/noteTheme';
import { extractNoteTriggerSpecs } from '@/views/notes/noteTriggers';
import type { RecordedVoiceClip } from '@/views/notes/voiceRecorder';

import { swatchOfFolder } from './folderTheme';
import { useNotesShelf } from './useNotesShelfState';

export function NotesCanvasEditor({ noteId }: { noteId: string }) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const shelf = useNotesShelf();
  const settings = useSettingsStore((s) => s.settings);
  const bodySize = noteBodySizePx(settings?.notes?.fontSize);
  const bodyWeight = noteBodyWeight(settings?.notes?.fontWeight);

  const activeNote = useMemo(
    () => shelf.allNotes.find((n) => n.id === noteId) ?? null,
    [noteId, shelf.allNotes],
  );
  const folder = activeNote?.folderId ? shelf.folderMap.get(activeNote.folderId) ?? null : null;
  const folderSwatch = folder ? swatchOfFolder(folder.color) : null;

  const [draftTitle, setDraftTitle] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const rawFolderMenuId = useId();
  const folderMenuId = `ns-fm-${rawFolderMenuId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const folderAnchorName = `--ns-fa-${rawFolderMenuId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const folderTriggerRef = useRef<HTMLButtonElement>(null);
  const folderMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = folderMenuRef.current;
    if (!el) return;
    const onBeforeToggle = (e: Event) => {
      const ev = e as Event & { newState?: string };
      const trig = folderTriggerRef.current;
      if (
        ev.newState === 'open' &&
        trig &&
        !window.CSS?.supports?.('position-area: block-end')
      ) {
        const r = trig.getBoundingClientRect();
        el.style.position = 'fixed';
        el.style.inset = 'auto';
        el.style.margin = '0';
        el.style.top = `${Math.round(r.bottom + 6)}px`;
        el.style.left = `${Math.round(r.left)}px`;
      }
    };
    el.addEventListener('beforetoggle', onBeforeToggle);
    return () => el.removeEventListener('beforetoggle', onBeforeToggle);
  }, []);
  const [triggers, setTriggers] = useState<NoteTrigger[]>([]);
  const [knownApps, setKnownApps] = useState<KnownAppEntry[]>([]);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [transcribing, setTranscribing] = useState<Set<string>>(() => new Set());
  const [transcribeErrors, setTranscribeErrors] = useState<Record<string, string>>({});
  const [autoExpandVoice, setAutoExpandVoice] = useState<string | null>(null);
  const [photoHint, setPhotoHint] = useState<NoteImagePlacement | null>(null);
  const [photoObstacle, setPhotoObstacle] = useState<CanvasObstacleBox | null>(null);
  const [voiceObstacles, setVoiceObstacles] = useState<CanvasObstacleBox[]>([]);

  const richRef = useRef<NoteRichEditorHandle>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const bodyWrapRef = useRef<HTMLDivElement>(null);
  const lastNoteIdRef = useRef<string | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const triggerTimerRef = useRef<number | null>(null);
  const pendingRef = useRef<{ id: string; title: string; body: string } | null>(null);
  const knownAppsFetchedRef = useRef(0);

  const flushDraft = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending) return;
    try {
      await notesApi.update(pending);
    } catch {
      // ignore
    }
  }, []);

  const knownAppsRef = useRef<KnownAppEntry[]>([]);
  knownAppsRef.current = knownApps;

  const syncTriggersFor = useCallback((id: string, body: string) => {
    if (triggerTimerRef.current !== null) {
      window.clearTimeout(triggerTimerRef.current);
    }
    triggerTimerRef.current = window.setTimeout(() => {
      triggerTimerRef.current = null;
      const specs = extractNoteTriggerSpecs(body, knownAppsRef.current);
      void notesApi
        .syncTriggers(id, specs)
        .then((list) => setTriggers(list))
        .catch(() => undefined);
    }, 360);
  }, []);

  const scheduleSave = useCallback(
    (id: string, title: string, body: string) => {
      pendingRef.current = { id, title, body };
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        const p = pendingRef.current;
        pendingRef.current = null;
        if (p) {
          void notesApi.update(p).catch(() => undefined);
        }
      }, 240);
      syncTriggersFor(id, body);
    },
    [syncTriggersFor],
  );

  // 切换笔记时同步草稿与触发器
  useEffect(() => {
    if (!activeNote) return;
    if (lastNoteIdRef.current !== activeNote.id) {
      void flushDraft();
      lastNoteIdRef.current = activeNote.id;
      setDraftTitle(activeNote.title);
      setDraftBody(activeNote.body);
      setVoiceOpen(false);
      if (folderMenuRef.current?.matches(':popover-open')) {
        folderMenuRef.current.hidePopover();
      }
      setPhotoObstacle(null);
      setVoiceObstacles([]);
      void notesApi
        .listTriggers(activeNote.id)
        .then(setTriggers)
        .catch(() => setTriggers([]));
      if (!activeNote.title && !activeNote.body) {
        window.requestAnimationFrame(() => titleRef.current?.focus());
      }
      return;
    }
    // 外部更新（如边缘贴片同步修改）在没有本地未保存变更时跟进
    if (!pendingRef.current) {
      if (activeNote.title !== draftTitle) setDraftTitle(activeNote.title);
      if (activeNote.body !== draftBody) setDraftBody(activeNote.body);
    }
  }, [activeNote, draftBody, draftTitle, flushDraft]);

  useEffect(() => {
    return () => {
      void flushDraft();
      if (triggerTimerRef.current !== null) window.clearTimeout(triggerTimerRef.current);
    };
  }, [flushDraft]);

  useEvent('notes-triggers-changed', () => {
    if (!activeNote) return;
    void notesApi
      .listTriggers(activeNote.id)
      .then(setTriggers)
      .catch(() => undefined);
  });

  const requestKnownApps = useCallback(() => {
    const now = Date.now();
    if (now - knownAppsFetchedRef.current < 30_000) return;
    knownAppsFetchedRef.current = now;
    void notesApi
      .knownApps(false)
      .then(setKnownApps)
      .catch(() => undefined);
  }, []);

  const handleTriggerAction = useCallback(
    (
      id: string,
      action: 'pause' | 'resume' | 'snooze' | 'complete' | 'rearm' | 'dismiss',
      deltaMs?: number,
    ) => {
      void notesApi
        .triggerAction(id, action, deltaMs)
        .then(() => {
          if (activeNote) {
            void notesApi.listTriggers(activeNote.id).then(setTriggers).catch(() => undefined);
          }
        })
        .catch(notify.error);
    },
    [activeNote],
  );

  // 分离正文 / 图片 / 语音块
  const { bodyWithoutAudio: bodyNoAudio, audios } = useMemo(
    () => splitNoteBodyAndAudio(draftBody),
    [draftBody],
  );
  const { textBody, images, placement } = useMemo(
    () => splitNoteBodyAndImages(bodyNoAudio),
    [bodyNoAudio],
  );

  const composeAll = useCallback(
    (
      nextText: string,
      nextImages: typeof images,
      nextPlacement: NoteImagePlacement,
      nextAudios: NoteAudioItem[],
    ) => {
      const withImg = composeNoteBodyWithImages(nextText, nextImages, nextPlacement);
      return composeNoteBodyWithAudio(withImg, nextAudios);
    },
    [],
  );

  const applyBodyParts = useCallback(
    (
      nextText: string,
      nextImages = images,
      nextPlacement = placement,
      nextAudios = audios,
    ) => {
      if (!activeNote) return;
      const merged = composeAll(nextText, nextImages, nextPlacement, nextAudios);
      setDraftBody(merged);
      scheduleSave(activeNote.id, draftTitle, merged);
    },
    [activeNote, audios, composeAll, draftTitle, images, placement, scheduleSave],
  );

  const handlePickImages = useCallback(async () => {
    if (!activeNote) return;
    try {
      const saved = await notesApi.pickImages();
      if (saved.length === 0) return;
      const nextImages = [...images, ...saved.map((relPath) => ({ relPath, alt: '' }))];
      applyBodyParts(textBody, nextImages, placement, audios);
    } catch (err) {
      notify.error(err);
    }
  }, [activeNote, applyBodyParts, audios, images, placement, textBody]);

  const handlePasteImages = useCallback(
    async (files: File[]) => {
      if (!activeNote || files.length === 0) return;
      try {
        const added: string[] = [];
        for (const f of files) {
          const buf = new Uint8Array(await f.arrayBuffer());
          const ext = extFromImageMime(f.type);
          const rel = await notesApi.saveImageBytes(buf, ext);
          added.push(rel);
        }
        if (added.length > 0) {
          const nextImages = [...images, ...added.map((relPath) => ({ relPath, alt: '' }))];
          applyBodyParts(textBody, nextImages, placement, audios);
        }
      } catch (err) {
        notify.error(err);
      }
    },
    [activeNote, applyBodyParts, audios, images, placement, textBody],
  );

  const runTranscribe = useCallback(
    async (relPath: string) => {
      if (!activeNote) return;
      setTranscribing((prev) => new Set(prev).add(relPath));
      setTranscribeErrors((prev) => {
        if (!(relPath in prev)) return prev;
        const next = { ...prev };
        delete next[relPath];
        return next;
      });
      try {
        const res = await notesApi.transcribeAudio(relPath);
        const latest = pendingRef.current?.body ?? draftBody;
        const { bodyWithoutAudio: tNoA, audios: curAudios } = splitNoteBodyAndAudio(latest);
        const updatedAudios = curAudios.map((a) =>
          a.relPath === relPath ? { ...a, transcript: res.text } : a,
        );
        const merged = composeNoteBodyWithAudio(tNoA, updatedAudios);
        setDraftBody(merged);
        scheduleSave(activeNote.id, draftTitle, merged);
        setAutoExpandVoice(relPath);
      } catch (err) {
        setTranscribeErrors((prev) => ({
          ...prev,
          [relPath]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        setTranscribing((prev) => {
          if (!prev.has(relPath)) return prev;
          const next = new Set(prev);
          next.delete(relPath);
          return next;
        });
      }
    },
    [activeNote, draftBody, draftTitle, scheduleSave],
  );

  const handleCommitVoice = useCallback(
    async (clip: RecordedVoiceClip) => {
      if (!activeNote) return;
      setVoiceOpen(false);
      try {
        const relPath = await notesApi.saveAudioBytes(clip.wavBytes, 'wav');
        const nextAudio: NoteAudioItem = {
          relPath,
          durationSec: clip.durationSec,
          peaks: clip.peaks,
          transcript: '',
        };
        const nextAudios = [...audios, nextAudio];
        applyBodyParts(textBody, images, placement, nextAudios);
        if (settings?.notes?.voiceAutoTranscribe ?? true) {
          void runTranscribe(relPath);
        }
      } catch (err) {
        notify.error(err);
      }
    },
    [
      activeNote,
      applyBodyParts,
      audios,
      images,
      placement,
      runTranscribe,
      settings?.notes?.voiceAutoTranscribe,
      textBody,
    ],
  );

  const appendLines = useCallback(
    (extra: string) => {
      const clean = extra.trim();
      if (!clean) return;
      const base = textBody.replace(/\s+$/, '');
      const next = base ? `${base}\n${clean}` : clean;
      applyBodyParts(next, images, placement, audios);
    },
    [applyBodyParts, audios, images, placement, textBody],
  );

  const obstacles = useMemo<CanvasObstacleBox[]>(() => {
    const list: CanvasObstacleBox[] = [];
    if (photoObstacle) list.push(photoObstacle);
    for (const o of voiceObstacles) list.push(o);
    return list;
  }, [photoObstacle, voiceObstacles]);

  const canvasMinH = useMemo(() => {
    let h = 0;
    for (const o of obstacles) h = Math.max(h, o.top + o.height + 18);
    return h;
  }, [obstacles]);

  const noteFont = useMemo(
    () =>
      resolveNoteFont(
        activeNote?.font,
        settings?.notes?.fontStyle,
        settings?.notes?.customFont,
      ),
    [activeNote?.font, settings?.notes?.fontStyle, settings?.notes?.customFont],
  );

  const smartFloatW = useMemo(() => {
    if (images.length === 0) return 44;
    const innerW = Math.max(260, (bodyWrapRef.current?.clientWidth ?? 620) - 24);
    return computeSmartFloatWidthPct(textBody, `${bodyWeight} ${bodySize}px ${noteFont}`, innerW);
  }, [bodySize, bodyWeight, images.length, noteFont, textBody]);

  const charCount = useMemo(
    () => textBody.replace(/\s+/g, '').length,
    [textBody],
  );

  if (!activeNote) {
    return (
      <div className="ns-canvas-scroll">
        <div className="ns-empty-block" style={{ marginTop: 96 }}>
          <p>{t('notes.shelf.emptyBody')}</p>
          <button type="button" className="ns-empty-block__btn" onClick={() => shelf.openHome()}>
            <ChevronLeft size={14} strokeWidth={2} />
            <span>{t('notes.shelf.all')}</span>
          </button>
        </div>
      </div>
    );
  }

  const isFloat = images.length > 0 && (placement === 'left' || placement === 'right');

  return (
    <motion.div
      key={activeNote.id}
      className="ns-canvas-scroll ns-editor-scroll"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      onScroll={(e) => shelf.setCanvasScrolled(e.currentTarget.scrollTop > 10)}
    >
      <div className="ns-editor-container">
        {/* 极克制的编辑态顶部浮条：所属笔记本胶囊 + 轻工具图标 */}
        <div className="ns-editor-topbar">
          <div className="ns-editor-topbar__left">
            <button
              type="button"
              className="ns-back-pill"
              onClick={() => {
                if (shelf.canGoBack) shelf.goBack();
                else shelf.openHome();
              }}
            >
              <ChevronLeft size={14} strokeWidth={2.2} />
              <span>{folder ? folder.name : t('notes.shelf.all')}</span>
            </button>

            {/* 切换所属笔记本原生顶层 Popover + CSS Anchor Positioning（边缘自动翻转不裁切） */}
            <div className="ns-folder-picker">
              <button
                ref={folderTriggerRef}
                type="button"
                className="ns-folder-chip"
                {...({ popovertarget: folderMenuId } as Record<string, string>)}
                style={
                  {
                    anchorName: folderAnchorName,
                    ...(folderSwatch
                      ? {
                          '--ns-chip-accent': folderSwatch.accent,
                          '--ns-chip-bg-light': folderSwatch.pillBg,
                          '--ns-chip-bg-dark': folderSwatch.pillBgDark,
                        }
                      : null),
                  } as React.CSSProperties
                }
              >
                {folderSwatch ? (
                  <span
                    className="ns-folder-chip__dot"
                    style={{ background: folderSwatch.accent }}
                  />
                ) : (
                  <Folder size={12} strokeWidth={1.9} />
                )}
                <span>{folder ? folder.name : t('notes.shelf.unfiled')}</span>
                <ChevronDown size={11} strokeWidth={2} />
              </button>

              <div
                ref={folderMenuRef}
                id={folderMenuId}
                className="ns-folder-menu"
                style={{ positionAnchor: folderAnchorName } as React.CSSProperties}
                {...({ popover: 'auto' } as Record<string, string>)}
              >
                <button
                  type="button"
                  className={`ns-folder-menu__item${!activeNote.folderId ? ' is-selected' : ''}`}
                  onClick={() => {
                    folderMenuRef.current?.hidePopover();
                    void shelf.moveNotesToFolder([activeNote.id], null);
                  }}
                >
                  <span className="ns-folder-menu__dot is-none" />
                  <span>{t('notes.shelf.noFolder')}</span>
                </button>
                {shelf.folders.map((f) => {
                  const sw = swatchOfFolder(f.color);
                  const sel = activeNote.folderId === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      className={`ns-folder-menu__item${sel ? ' is-selected' : ''}`}
                      onClick={() => {
                        folderMenuRef.current?.hidePopover();
                        void shelf.moveNotesToFolder([activeNote.id], f.id);
                      }}
                    >
                      <span
                        className="ns-folder-menu__dot"
                        style={{ background: sw.accent }}
                      />
                      <span>{f.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="ns-editor-topbar__right">
            <button
              type="button"
              className="ns-subtle-icon-btn"
              title={t('notes.slash.image')}
              aria-label={t('notes.slash.image')}
              onClick={() => void handlePickImages()}
            >
              <ImageIcon size={14} strokeWidth={1.85} />
            </button>
            <button
              type="button"
              className="ns-subtle-icon-btn"
              title={t('notes.slash.voice')}
              aria-label={t('notes.slash.voice')}
              onClick={() => setVoiceOpen((v) => !v)}
            >
              <Mic size={14} strokeWidth={1.85} />
            </button>
            <button
              type="button"
              className="ns-subtle-icon-btn"
              title={t('notes.shelf.popOutDesktop')}
              aria-label={t('notes.shelf.popOutDesktop')}
              onClick={() => void shelf.popOutToDesktop(activeNote.id)}
            >
              <ExternalLink size={14} strokeWidth={1.85} />
            </button>
            <button
              type="button"
              className="ns-subtle-icon-btn"
              title={activeNote.status === 'archived' ? t('notes.unarchive') : t('notes.archive')}
              aria-label={activeNote.status === 'archived' ? t('notes.unarchive') : t('notes.archive')}
              onClick={() =>
                void shelf.archiveNotes([activeNote.id], activeNote.status !== 'archived')
              }
            >
              {activeNote.status === 'archived' ? (
                <ArchiveRestore size={14} strokeWidth={1.85} />
              ) : (
                <Archive size={14} strokeWidth={1.85} />
              )}
            </button>
            <button
              type="button"
              className="ns-subtle-icon-btn is-danger"
              title={t('common.delete')}
              aria-label={t('common.delete')}
              onClick={() => {
                void confirmDialog({
                  title: t('notes.deleteConfirmTitle'),
                  body: t('notes.deleteConfirmDesc'),
                  confirmLabel: t('common.delete'),
                  danger: true,
                }).then((ok) => {
                  if (ok) void shelf.deleteNotes([activeNote.id]);
                });
              }}
            >
              <Trash2 size={14} strokeWidth={1.85} />
            </button>
          </div>
        </div>

        {/* 居中纯净书写纸面 */}
        <div className="ns-editor-sheet">
          <input
            ref={titleRef}
            type="text"
            className="ns-editor-title"
            value={draftTitle}
            placeholder={t('notes.shelf.untitled')}
            onChange={(e) => {
              const next = e.target.value;
              setDraftTitle(next);
              scheduleSave(activeNote.id, next, draftBody);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                richRef.current?.focus(false);
              }
            }}
            onBlur={() => void flushDraft()}
          />

          <div
            ref={bodyWrapRef}
            className={`ns-editor-body-wrap${images.length > 0 || audios.length > 0 ? ' has-media' : ''}${isFloat ? ' has-float-photo' : ''}`}
          >
            <div
              className="hmn-canvas-stage"
              style={canvasMinH > 0 ? { minHeight: canvasMinH } : undefined}
            >
              {photoHint === 'top' && (
                <div className="ns-photo-drop-slot" aria-hidden="true">
                  松手置顶图片
                </div>
              )}

              {images.length > 0 && (
                <NotePhotoDeck
                  noteId={activeNote.id}
                  images={images}
                  placement={placement}
                  defaultFloatWidthPct={smartFloatW}
                  onRemove={(relPath) => {
                    const next = images.filter((i) => i.relPath !== relPath);
                    applyBodyParts(textBody, next, placement, audios);
                    void notesApi.deleteImage(relPath).catch(() => undefined);
                  }}
                  onReorder={(fromIdx, toIdx) => {
                    const list = [...images];
                    const [moved] = list.splice(fromIdx, 1);
                    if (!moved) return;
                    list.splice(toIdx, 0, moved);
                    applyBodyParts(textBody, list, placement, audios);
                  }}
                  onPlacementChange={(nextPlacement) =>
                    applyBodyParts(textBody, images, nextPlacement, audios)
                  }
                  onFreeMove={(pos) => {
                    const next = images.map((img, i) =>
                      i === 0
                        ? {
                            ...img,
                            xPct: pos.xPct,
                            yPx: pos.yPx,
                            ...(pos.widthPct !== undefined ? { widthPct: pos.widthPct } : {}),
                            ...(pos.heightPx !== undefined ? { heightPx: pos.heightPx } : {}),
                          }
                        : img,
                    );
                    applyBodyParts(textBody, next, 'free', audios);
                  }}
                  onResize={(heightPx, widthPct) => {
                    const next = images.map((img, idx) =>
                      idx === 0 ? { ...img, heightPx, widthPct } : { ...img, heightPx },
                    );
                    applyBodyParts(textBody, next, placement, audios);
                  }}
                  onPlacementHintChange={setPhotoHint}
                  onFreeObstacleChange={setPhotoObstacle}
                />
              )}

              <NoteRichEditor
                ref={richRef}
                value={textBody}
                fontFamily={noteFont}
                fontSize={bodySize}
                fontWeight={bodyWeight}
                placeholder={
                  images.length > 0 || audios.length > 0
                    ? ''
                    : t('notes.shelf.startWritingPlaceholder')
                }
                triggers={triggers}
                knownApps={knownApps}
                onRequestKnownApps={requestKnownApps}
                onTriggerAction={handleTriggerAction}
                onPasteImages={handlePasteImages}
                canvasObstacles={obstacles}
                enableSlashMenu
                onSlashAction={(act) => {
                  if (act === 'image') void handlePickImages();
                  else if (act === 'voice') setVoiceOpen(true);
                }}
                onChange={(nextText) => applyBodyParts(nextText, images, placement, audios)}
                onBlur={() => void flushDraft()}
              />

              {isFloat && <div className="hmn-float-clear" aria-hidden="true" />}

              {audios.length > 0 && (
                <NoteVoiceDeck
                  audios={audios}
                  transcribingPaths={transcribing}
                  transcribeErrors={transcribeErrors}
                  onDismissTranscribeError={(relPath) =>
                    setTranscribeErrors((prev) => {
                      if (!(relPath in prev)) return prev;
                      const next = { ...prev };
                      delete next[relPath];
                      return next;
                    })
                  }
                  autoExpandPath={autoExpandVoice}
                  suspendPlayback={voiceOpen}
                  fontFamily={noteFont}
                  fontSize={bodySize}
                  fontWeight={bodyWeight}
                  onPasteImages={handlePasteImages}
                  onBlurAttached={() => void flushDraft()}
                  onUpdateAudio={(relPath, patch) => {
                    const next = audios.map((a) =>
                      a.relPath === relPath ? { ...a, ...patch } : a,
                    );
                    applyBodyParts(textBody, images, placement, next);
                  }}
                  onDeleteAudio={(relPath) => {
                    const next = audios.filter((a) => a.relPath !== relPath);
                    applyBodyParts(textBody, images, placement, next);
                    void notesApi.deleteAudio(relPath).catch(() => undefined);
                  }}
                  onRetryTranscribe={(relPath) => void runTranscribe(relPath)}
                  onInsertText={appendLines}
                  onInsertTodo={appendLines}
                  onInsertReminder={appendLines}
                  onFreeObstaclesChange={setVoiceObstacles}
                />
              )}

              {voiceOpen && (
                <NoteVoiceRecorder
                  autoStart
                  onCommit={(clip) => void handleCommitVoice(clip)}
                  onClose={() => setVoiceOpen(false)}
                />
              )}

              {photoHint === 'bottom' && (
                <div className="ns-photo-drop-slot" aria-hidden="true">
                  松手置底图片
                </div>
              )}
            </div>
          </div>

          <footer className="ns-editor-foot">
            <span>{formatCreatedUpdated(activeNote.createdAt, activeNote.updatedAt, isZh)}</span>
            <span className="ns-editor-foot__count cn-numeric">
              {t('notes.shelf.wordCount', { count: charCount })}
            </span>
          </footer>
        </div>
      </div>
    </motion.div>
  );
}
