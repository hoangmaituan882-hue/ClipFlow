// 脱离式悬浮快捷胶囊：快捷 AI 问答 · 离线即时速算 · 双栏即时翻译（参考 Nusa Ask / Quick Math / Translate）。
// 直接复用 ClipFlow 现有的 ai.chat 流式通道、translate.text（默认 B 站翻译）与安全本地数学解析器。

import { AnimatePresence, motion } from 'framer-motion';
import { ArrowLeftRight, Check, ChevronDown, Copy, FileText, Image as ImageIcon, RotateCcw, Sparkles, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ai, capture, translate } from '@/lib/ipc';
import type { ChatEvent, ChatImage } from '@/lib/types';

import { evalQuickMath } from './islandData';

export type AskOverlayMode = 'ask' | 'translate';

export interface AskAttachedFile {
  path: string;
  name: string;
  isImage: boolean;
}

const LANG_OPTIONS = [
  { value: 'zh', labelKey: 'island.langZh' },
  { value: 'en', labelKey: 'island.langEn' },
  { value: 'ja', labelKey: 'island.langJa' },
] as const;

/** Apple 风格轻量语言切换药丸（替换生硬的 Windows 原生 <select> 下拉框） */
function LangPill({
  value,
  includeAuto,
  label,
  onChange,
}: {
  value: string;
  includeAuto?: boolean;
  label: string;
  onChange: (val: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const opts = includeAuto
    ? [{ value: 'auto', labelKey: 'island.langAuto' }, ...LANG_OPTIONS]
    : [...LANG_OPTIONS];
  const cur = opts.find((o) => o.value === value) ?? opts[0]!;
  return (
    <div className="isl-tr__lpill-wrap">
      <button
        type="button"
        className={`isl-tr__lpill${open ? ' is-open' : ''}`}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{t(cur.labelKey)}</span>
        <ChevronDown size={11} strokeWidth={2.4} />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="isl-tr__lmenu"
            role="menu"
            initial={{ opacity: 0, y: -4, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.96 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
          >
            {opts.map((o) => (
              <button
                key={o.value}
                type="button"
                role="menuitemradio"
                aria-checked={o.value === value}
                className={o.value === value ? 'is-active' : ''}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                }}
              >
                <span>{t(o.labelKey)}</span>
                {o.value === value && <Check size={10} strokeWidth={2.8} />}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** 灵动双眸 / 思考六瓣花旋转徽章（空闲眨眼、思考融合旋转、完成轻微笑） */
function AskOrb({ thinking, done }: { thinking: boolean; done: boolean }) {
  return (
    <span className={`isl-orb${thinking ? ' is-thinking' : ''}${done ? ' is-done' : ''}`} aria-hidden="true">
      {thinking ? (
        <span className="isl-orb__spin">
          {Array.from({ length: 6 }, (_, i) => (
            <i key={i} style={{ '--i': i } as React.CSSProperties} />
          ))}
        </span>
      ) : done ? (
        <span className="isl-orb__smile">
          <svg width="26" height="16" viewBox="0 0 26 16" fill="none">
            <path d="M4 10Q7.5 4.5 11 10" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" />
            <path d="M15 10Q18.5 4.5 22 10" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" />
          </svg>
        </span>
      ) : (
        <span className="isl-orb__eyes">
          <i />
          <i />
        </span>
      )}
    </span>
  );
}

/** 紫→蓝→冰白流光逐句文字：最新到达的尾部字符带彩色扫光，稳定后自然过渡成纯白 */
function ShimmerStreamText({ text, streaming }: { text: string; streaming: boolean }) {
  if (!streaming || text.length === 0) {
    return <>{text}</>;
  }
  const tailLen = Math.min(18, text.length);
  const head = text.slice(0, text.length - tailLen);
  const tail = text.slice(text.length - tailLen);
  return (
    <>
      {head}
      <span className="isl-ask__stream-tail">{tail}</span>
    </>
  );
}

export function IslandAskPanel({
  mode,
  attachedFile,
  onClearAttachment,
  onModeChange,
  onBusyChange,
  onHeightChange,
  onClose,
}: {
  mode: AskOverlayMode;
  attachedFile?: AskAttachedFile | null;
  onClearAttachment?: () => void;
  onModeChange: (m: AskOverlayMode) => void;
  onBusyChange: (busy: boolean) => void;
  onHeightChange: (h: number) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  // Ask / Quick Math 状态
  const [query, setQuery] = useState('');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [modelName, setModelName] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [copied, setCopied] = useState(false);
  const chatIdRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const ansWrapRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);

  // Translate 状态
  const [trSource, setTrSource] = useState('');
  const [trTarget, setTrTarget] = useState('');
  const [trFrom, setTrFrom] = useState<string>('auto');
  const [trTo, setTrTo] = useState<string>('zh');
  const [trProvider, setTrProvider] = useState('');
  const [trBusy, setTrBusy] = useState(false);
  const [trError, setTrError] = useState<string | null>(null);
  const [trCopied, setTrCopied] = useState(false);
  const trInputRef = useRef<HTMLTextAreaElement>(null);
  const trSeqRef = useRef(0);
  const trDebounceRef = useRef<number | null>(null);
  const trLastKeyRef = useRef('');

  const math = useMemo(() => evalQuickMath(query), [query]);

  useEffect(() => {
    onBusyChange(streaming || trBusy);
  }, [streaming, trBusy, onBusyChange]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      if (mode === 'ask') inputRef.current?.focus();
      else trInputRef.current?.focus();
    }, 55);
    return () => window.clearTimeout(id);
  }, [mode]);

  useEffect(() => {
    return () => {
      if (chatIdRef.current) {
        void ai.cancel(chatIdRef.current).catch(() => undefined);
      }
      if (trDebounceRef.current !== null) {
        window.clearTimeout(trDebounceRef.current);
      }
      onBusyChange(false);
    };
  }, [onBusyChange]);

  // 流式回复期间智能贴底滚动（用户向上回看历史段落时自动让出控制权）
  useEffect(() => {
    if (!streaming || !autoScrollRef.current) return;
    const el = ansWrapRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [answer, streaming]);

  // 动态测量 Ask 卡片真实渲染高度（输入条 54px → 随气泡与回答流式弹簧撑高，最高 368px）
  useLayoutEffect(() => {
    if (mode === 'translate') {
      onHeightChange(268);
      return;
    }
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      const h = Math.max(54, Math.min(368, Math.ceil(el.scrollHeight)));
      onHeightChange(h);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode, question, answer, errorMsg, streaming, onHeightChange]);

  const cancelChat = useCallback(() => {
    if (chatIdRef.current) {
      void ai.cancel(chatIdRef.current).catch(() => undefined);
      chatIdRef.current = null;
    }
    setStreaming(false);
  }, []);

  const flashCopied = (which: 'ask' | 'tr') => {
    if (which === 'ask') {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } else {
      setTrCopied(true);
      window.setTimeout(() => setTrCopied(false), 1200);
    }
  };

  const handleAskSubmit = () => {
    const clean = query.trim();
    if (!clean && !attachedFile) return;
    if (math && !attachedFile) {
      void capture.writeText(math.copyText).catch(() => undefined);
      flashCopied('ask');
      return;
    }
    cancelChat();
    autoScrollRef.current = true;
    const id = `isl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    chatIdRef.current = id;
    const promptText =
      clean ||
      (attachedFile?.isImage
        ? t('island.askAnalyzeImage')
        : t('island.askAnalyzeFile', { name: attachedFile?.name ?? '' }));
    const content =
      attachedFile && !attachedFile.isImage
        ? `${promptText}\n[${attachedFile.name}: ${attachedFile.path}]`
        : promptText;
    const images: ChatImage[] | undefined =
      attachedFile?.isImage ? [{ kind: 'file', path: attachedFile.path }] : undefined;

    setQuestion(attachedFile ? `${attachedFile.name} · ${promptText}` : promptText);
    setQuery('');
    onClearAttachment?.();
    setAnswer('');
    setErrorMsg(null);
    setModelName('');
    setStreaming(true);

    void ai
      .chat({ id, messages: [{ role: 'user', content, images }] }, (ev: ChatEvent) => {
        if (chatIdRef.current !== id) return;
        if (ev.type === 'start') {
          setModelName(ev.model);
        } else if (ev.type === 'delta') {
          setAnswer((prev) => prev + ev.text);
        } else if (ev.type === 'done') {
          setStreaming(false);
        } else if (ev.type === 'error') {
          setErrorMsg(ev.message);
          setStreaming(false);
        }
      })
      .catch((err: unknown) => {
        if (chatIdRef.current !== id) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setStreaming(false);
      });
  };

  const resetAsk = () => {
    cancelChat();
    setQuestion('');
    setAnswer('');
    setErrorMsg(null);
    setModelName('');
    setQuery('');
    window.setTimeout(() => inputRef.current?.focus(), 30);
  };

  const runTranslate = useCallback(
    (sourceText: string, fromLang: string, toLang: string) => {
      if (trDebounceRef.current !== null) {
        window.clearTimeout(trDebounceRef.current);
        trDebounceRef.current = null;
      }
      const clean = sourceText.trim();
      if (!clean) {
        trLastKeyRef.current = '';
        setTrTarget('');
        setTrError(null);
        setTrBusy(false);
        return;
      }
      const key = `${fromLang}|${toLang}|${clean}`;
      trLastKeyRef.current = key;
      const seq = (trSeqRef.current += 1);
      setTrBusy(true);
      setTrError(null);
      void translate
        .text({ text: clean, from: fromLang === 'auto' ? null : fromLang, to: toLang })
        .then((res) => {
          if (trSeqRef.current !== seq) return;
          setTrTarget(res.text);
          setTrProvider(res.provider);
          setTrBusy(false);
        })
        .catch((err: unknown) => {
          if (trSeqRef.current !== seq) return;
          setTrError(err instanceof Error ? err.message : String(err));
          setTrBusy(false);
        });
    },
    [],
  );

  // 翻译模式 520ms 防抖实时自动直译，免去每次手动敲回车
  useEffect(() => {
    if (mode !== 'translate') return;
    const clean = trSource.trim();
    if (!clean) {
      trLastKeyRef.current = '';
      setTrTarget('');
      setTrError(null);
      setTrBusy(false);
      return;
    }
    const key = `${trFrom}|${trTo}|${clean}`;
    if (trLastKeyRef.current === key) return;
    if (trDebounceRef.current !== null) window.clearTimeout(trDebounceRef.current);
    trDebounceRef.current = window.setTimeout(() => {
      trDebounceRef.current = null;
      runTranslate(clean, trFrom, trTo);
    }, 520);
    return () => {
      if (trDebounceRef.current !== null) {
        window.clearTimeout(trDebounceRef.current);
        trDebounceRef.current = null;
      }
    };
  }, [mode, trSource, trFrom, trTo, runTranslate]);

  // 智能调整目标语言：输入纯中文自动翻英文，输入外文默认翻中文
  const handleSourceChange = (val: string) => {
    setTrSource(val);
    if (trFrom === 'auto' && val.trim().length > 0) {
      const hasHan = /[\u4e00-\u9fff]/.test(val);
      const nextTo = hasHan ? 'en' : 'zh';
      if (nextTo !== trTo) setTrTo(nextTo);
    }
  };

  const switchToTranslate = () => {
    const clean = query.trim();
    if (clean) {
      const hasHan = /[\u4e00-\u9fff]/.test(clean);
      const nextTo = trFrom === 'auto' ? (hasHan ? 'en' : 'zh') : trTo;
      setTrSource(clean);
      if (nextTo !== trTo) setTrTo(nextTo);
      setQuery('');
      onModeChange('translate');
      runTranslate(clean, trFrom, nextTo);
      return;
    }
    onModeChange('translate');
  };

  const swapLangs = () => {
    const nextFrom = trTo;
    const nextTo = trFrom === 'auto' ? (trTo === 'zh' ? 'en' : 'zh') : trFrom;
    setTrFrom(nextFrom);
    setTrTo(nextTo);
    if (trTarget.trim()) {
      setTrSource(trTarget);
      runTranslate(trTarget, nextFrom, nextTo);
    }
  };

  if (mode === 'translate') {
    return (
      <div className="isl-tr" onClick={(e) => e.stopPropagation()}>
        <div className="isl-tr__top">
          <AskOrb thinking={trBusy} done={!trBusy && Boolean(trTarget)} />
          <span className="isl-tr__title">{t('island.actTranslate')}</span>
          <div className="isl-tr__top-acts">
            <button
              type="button"
              className="isl-ask__mode-btn is-active"
              title={t('island.askBackAi')}
              onClick={() => onModeChange('ask')}
            >
              <Sparkles size={11} strokeWidth={2.2} />
              <span>AI</span>
            </button>
            <button type="button" className="isl-ask__close" aria-label={t('island.close')} onClick={onClose}>
              <X size={13} strokeWidth={2.3} />
            </button>
          </div>
        </div>

        <div className="isl-tr__langs">
          <LangPill
            value={trFrom}
            includeAuto
            label={t('island.langFrom')}
            onChange={(val) => {
              setTrFrom(val);
              if (trSource.trim()) runTranslate(trSource, val, trTo);
            }}
          />

          <button type="button" className="isl-tr__swap" aria-label={t('island.langSwap')} onClick={swapLangs}>
            <ArrowLeftRight size={12} strokeWidth={2.2} />
          </button>

          <LangPill
            value={trTo}
            label={t('island.langTo')}
            onChange={(val) => {
              setTrTo(val);
              if (trSource.trim()) runTranslate(trSource, trFrom, val);
            }}
          />
        </div>

        <div className="isl-tr__panes">
          <div className="isl-tr__box">
            <textarea
              ref={trInputRef}
              className="isl-tr__ta"
              placeholder={t('island.trPlaceholder')}
              value={trSource}
              maxLength={800}
              onChange={(e) => handleSourceChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  onClose();
                } else if (e.key === 'Tab' && !e.shiftKey && !trSource.trim()) {
                  e.preventDefault();
                  onModeChange('ask');
                } else if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  runTranslate(trSource, trFrom, trTo);
                }
              }}
            />
            <span className="isl-tr__count cn-numeric">{trSource.length} / 800</span>
            {trSource.length > 0 && (
              <button
                type="button"
                className="isl-tr__clear"
                aria-label={t('island.close')}
                onClick={() => {
                  setTrSource('');
                  setTrTarget('');
                  setTrError(null);
                  trLastKeyRef.current = '';
                  trInputRef.current?.focus();
                }}
              >
                <X size={10} strokeWidth={2.5} />
              </button>
            )}
          </div>

          <div className="isl-tr__box is-out">
            {trBusy ? (
              <span className="isl-tr__wait">{t('island.trBusy')}</span>
            ) : trError ? (
              <span className="isl-tr__err">{trError}</span>
            ) : trTarget ? (
              <motion.div
                key={trTarget}
                className="isl-tr__result"
                initial={{ opacity: 0, y: 4, filter: 'blur(3px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
              >
                {trTarget}
              </motion.div>
            ) : (
              <span className="isl-tr__placeholder">{t('island.trResultHint')}</span>
            )}
            {trTarget && !trBusy && (
              <button
                type="button"
                className="isl-tr__copy"
                onClick={() => {
                  void capture.writeText(trTarget).catch(() => undefined);
                  flashCopied('tr');
                }}
              >
                {trCopied ? <Check size={11} strokeWidth={2.8} /> : <Copy size={11} strokeWidth={2.2} />}
                <span>{trCopied ? t('island.copied') : t('island.copy')}</span>
              </button>
            )}
          </div>
        </div>

        <div className="isl-tr__foot">
          <span>{trProvider ? `${trProvider} · ` : ''}{t('island.trHint')}</span>
        </div>
      </div>
    );
  }

  const hasCard = Boolean(question || answer || errorMsg);
  const askDone = hasCard && !streaming && !errorMsg && Boolean(answer);

  return (
    <div ref={bodyRef} className="isl-ask" onClick={(e) => e.stopPropagation()}>
      <form
        className="isl-ask__bar"
        onSubmit={(e) => {
          e.preventDefault();
          handleAskSubmit();
        }}
      >
        <AskOrb thinking={streaming} done={askDone} />
        {attachedFile && (
          <span className="isl-ask__att" title={attachedFile.path}>
            {attachedFile.isImage ? <ImageIcon size={11} strokeWidth={2.2} /> : <FileText size={11} strokeWidth={2.2} />}
            <em>{attachedFile.name}</em>
            <button
              type="button"
              aria-label={t('island.close')}
              onClick={() => onClearAttachment?.()}
            >
              <X size={9} strokeWidth={2.6} />
            </button>
          </span>
        )}
        <input
          ref={inputRef}
          type="text"
          className="isl-ask__input"
          placeholder={streaming ? t('island.askThinking') : t('island.askPlaceholder')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if (e.key === 'Tab' && !e.shiftKey) {
              e.preventDefault();
              switchToTranslate();
            }
          }}
        />
        <AnimatePresence>
          {math && (
            <motion.button
              key={math.formatted}
              type="button"
              className={`isl-ask__math cn-numeric${copied ? ' is-copied' : ''}`}
              title={t('island.mathCopy')}
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.92 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              onClick={() => {
                void capture.writeText(math.copyText).catch(() => undefined);
                flashCopied('ask');
              }}
            >
              <span>= {math.formatted}</span>
              {copied && <Check size={11} strokeWidth={2.8} />}
            </motion.button>
          )}
        </AnimatePresence>
        <button
          type="button"
          className="isl-ask__mode-btn"
          title={t('island.askToTranslate')}
          onClick={switchToTranslate}
        >
          文A
        </button>
        <button type="button" className="isl-ask__close" aria-label={t('island.close')} onClick={onClose}>
          <X size={13} strokeWidth={2.3} />
        </button>
      </form>

      <AnimatePresence initial={false}>
        {hasCard && (
          <motion.div
            key="ask-body"
            className="isl-ask__card"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] } }}
            exit={{ opacity: 0, transition: { duration: 0.12 } }}
          >
            <div className="isl-ask__sep" />
            {question && (
              <div className="isl-ask__q-row">
                <span className="isl-ask__q">{question}</span>
              </div>
            )}
            <div
              ref={ansWrapRef}
              className="isl-ask__ans-wrap"
              onScroll={(e) => {
                const el = e.currentTarget;
                autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
              }}
            >
              {errorMsg ? (
                <div className="isl-ask__err">{errorMsg}</div>
              ) : answer ? (
                <div className="isl-ask__ans">
                  <ShimmerStreamText text={answer} streaming={streaming} />
                </div>
              ) : (
                <div className="isl-ask__wait">{t('island.askThinking')}</div>
              )}
            </div>

            {!streaming && (
              <motion.div
                className="isl-ask__foot"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0, transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] } }}
              >
                <span className="isl-ask__model">{modelName || 'ClipFlow AI'}</span>
                <div className="isl-ask__foot-acts">
                  {answer && (
                    <button
                      type="button"
                      className="isl-ask__fbtn"
                      onClick={() => {
                        void capture.writeText(answer).catch(() => undefined);
                        flashCopied('ask');
                      }}
                    >
                      {copied ? <Check size={11} strokeWidth={2.8} /> : <Copy size={11} strokeWidth={2.2} />}
                      <span>{copied ? t('island.copied') : t('island.copy')}</span>
                    </button>
                  )}
                  <button type="button" className="isl-ask__fbtn" onClick={resetAsk}>
                    <RotateCcw size={11} strokeWidth={2.2} />
                    <span>{t('island.askNew')}</span>
                  </button>
                </div>
              </motion.div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
