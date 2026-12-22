// 文字工具的输入框（规格 02 §5.2 文字）：点击位置出现可直接打字的输入框，
// 字体/字号/颜色与最终绘制完全一致；Esc、Ctrl+Enter 或点击别处（左右键都一样）提交；Enter 换行。
// 框本身只是外面一圈主题色细边 + 一层淡淡的底，不挤占文字的位置（文字位置要和最终画出来的一致）。

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { readableOn } from '@/lib/format';

import type { AnnotationEngine } from './engine';
import { resolveOutlineColor, TEXT_FONT, TEXT_LINE_HEIGHT } from './model';

export function useEngineVersion(engine: AnnotationEngine): number {
  return useSyncExternalStore(
    (fn) => engine.subscribe(fn),
    () => engine.version,
  );
}

export function TextEditor({ engine, displayScale }: { engine: AnnotationEngine; displayScale: number }) {
  const { t } = useTranslation();
  useEngineVersion(engine);
  const ref = useRef<HTMLTextAreaElement>(null);
  const draft = engine.text;
  const editingKey = draft ? `${draft.at.x},${draft.at.y},${draft.editing ?? ''}` : null;

  useEffect(() => {
    if (!editingKey) return;
    const el = ref.current;
    if (!el) return;
    // 等这一帧布局完成再聚焦，否则点击事件的默认行为会把焦点抢回去
    const id = requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    return () => cancelAnimationFrame(id);
  }, [editingKey]);

  if (!draft) return null;
  const placeholder = t('tools.textPlaceholder');
  // 还没打字时按提示文字的宽度摆框，免得只剩一条细缝
  const size = engine.textSize({ ...draft, content: draft.content || placeholder });
  const fontPx = draft.fontSize / displayScale;
  const isFill = draft.style === 'fill';
  const isOutline = draft.style === 'outline';
  const outlineCol = resolveOutlineColor(draft.color, draft.outlineColor);
  const strokePx = Math.max(1.5, fontPx * 0.24);
  const padX = isFill ? fontPx * 0.32 : 0;
  const padY = isFill ? fontPx * 0.1 : 0;
  const textColor = isFill ? (readableOn(draft.color) === 'white' ? '#fff' : 'rgba(0,0,0,0.88)') : draft.color;

  return (
    <textarea
      ref={ref}
      className="an-text-input"
      value={draft.content}
      placeholder={placeholder}
      spellCheck={false}
      style={{
        left: draft.at.x / displayScale - padX,
        top: draft.at.y / displayScale - padY,
        width: size.width / displayScale + fontPx + padX * 2,
        height: size.height / displayScale + padY * 2,
        padding: isFill ? `${padY}px ${padX}px` : 0,
        borderRadius: isFill ? fontPx * 0.32 : 2,
        background: isFill ? draft.color : 'transparent',
        boxShadow: isFill ? '0 2px 8px rgba(0, 0, 0, 0.16)' : undefined,
        font: `${draft.bold ? 600 : 400} ${fontPx}px ${TEXT_FONT}`,
        lineHeight: TEXT_LINE_HEIGHT,
        color: textColor,
        caretColor: textColor,
        paintOrder: isOutline ? 'stroke fill' : undefined,
        WebkitTextStroke: isOutline ? `${strokePx}px ${outlineCol}` : '0px transparent',
        textShadow: isOutline ? `0 ${Math.max(1, fontPx * 0.05)}px ${Math.max(2, fontPx * 0.16)}px rgba(0,0,0,0.22)` : undefined,
      }}
      onChange={(e) => engine.updateText(e.target.value)}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
          e.preventDefault();
          engine.commitText();
        }
      }}
      onBlur={(e) => {
        // 点击工具条/浮动面板改颜色、加粗或切换轮廓时不意外提交退出输入
        const next = e.relatedTarget as Element | null;
        if (next?.closest?.('[data-keep-text-edit]')) return;
        engine.commitText();
      }}
    />
  );
}
