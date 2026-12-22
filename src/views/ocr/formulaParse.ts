// 公式文本拆分与 MathML 清洗（零 UI / 零 temml 依赖，供贴图与结构化结果复用）。

const MATHML_TAGS = new Set([
  'math', 'mrow', 'mi', 'mn', 'mo', 'ms', 'mtext', 'mspace', 'mfrac', 'msqrt', 'mroot', 'msub', 'msup', 'msubsup',
  'munder', 'mover', 'munderover', 'mtable', 'mtr', 'mtd', 'mstyle', 'mpadded', 'mphantom', 'menclose', 'semantics',
  'annotation', 'mmultiscripts', 'mprescripts', 'none',
]);
// 后面几个是本地把 LaTeX 转成 MathML（temml）时用的间距、字号属性：只是数值，不会带进脚本或链接
const MATHML_ATTRS = new Set([
  'display', 'mathvariant', 'stretchy', 'fence', 'separator', 'accent', 'accentunder', 'columnalign', 'rowspacing',
  'columnspacing', 'notation', 'linethickness', 'largeop', 'movablelimits', 'form', 'lspace', 'rspace', 'encoding',
  'width', 'height', 'depth', 'voffset', 'scriptlevel', 'displaystyle', 'minsize', 'maxsize', 'symmetric', 'mathsize',
]);

/** 只留 MathML 的标签和几个排版属性，其余（脚本、链接、样式、事件）都去掉。认不出就返回空 */
export function sanitizeMathml(source: string): string {
  const start = source.indexOf('<math');
  const end = source.lastIndexOf('</math>');
  if (start < 0 || end < 0) return '';
  // 用 HTML 的解析器读：比 XML 宽容（模型偶尔漏个闭合标签），<math> 里照样按 MathML 解析
  const doc = new DOMParser().parseFromString(source.slice(start, end + 7), 'text/html');
  const root = doc.querySelector('math');
  if (!root) return '';
  const clean = (el: Element): string => {
    const tag = el.localName;
    if (!MATHML_TAGS.has(tag)) return '';
    const attrs = [...el.attributes]
      .filter((a) => MATHML_ATTRS.has(a.localName))
      .map((a) => ` ${a.localName}="${a.value.replace(/[&"<>]/g, (ch) => `&#${ch.charCodeAt(0)};`)}"`)
      .join('');
    const inner = [...el.childNodes]
      .map((n) => (n.nodeType === Node.ELEMENT_NODE ? clean(n as Element) : n.nodeType === Node.TEXT_NODE ? (n.textContent ?? '').replace(/[&<>]/g, (ch) => `&#${ch.charCodeAt(0)};`) : ''))
      .join('');
    return `<${tag}${attrs}>${inner}</${tag}>`;
  };
  return clean(root);
}

/** 模型回答：LaTeX（以前的回答后面还有一行 ===MATHML=== 和 MathML，现在 MathML 都是本地转的） */
export function splitFormula(text: string): { latex: string; mathml: string } {
  const [latex = '', mathml = ''] = text.split(/^\s*===MATHML===\s*$/m);
  return { latex: latex.trim(), mathml: sanitizeMathml(mathml) };
}
