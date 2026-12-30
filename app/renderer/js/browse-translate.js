/**
 * 浏览模式下的译文注入。
 *
 * 书页是别人的 DOM，不能重排它。做法是：给每个原文块打标记，紧跟着插一个译文节点。
 * 用 CSS 切换三档显示，原块的布局一个像素都不动。
 */

import { collectSegments, NEVER_SEGMENT_TAGS, VALUE_TEXT_TAGS } from './dom-text.js';

const SRC_ATTR = 'data-myread-src';
const TR_ATTR = 'data-myread-tr';
const AUTO_SLOT = '[data-myread-tr][data-i]:not([data-myread-manual])';
// 按文档缓存槽位。流式更新时不必每收到一个字就重新扫描整章。
const slotsByDoc = new WeakMap();

/** 注入到书页里的样式。放在书自己的 CSS 之后，必要时用 !important 保命 */
export const TRANSLATE_CSS = `
  [data-myread-src] { --myread-mark: 1; }

  /* 按 <BR> 拆出来的行：各自成块，原 <BR> 收起来免得双倍行距 */
  [data-myread-line] { display: block; }
  [data-myread-br] { display: none !important; }

  [data-myread-tr] {
    display: block;
    margin: 0 0 1.1em;
    padding: 0.32em 0 0.32em 0.85em;
    border-left: 2px solid var(--myread-tr-accent, rgba(0, 113, 227, 0.36));
    background: none;
    text-shadow: none;
    font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
    font-size: max(12px, 0.98em);
    line-height: 1.85;
    letter-spacing: 0.01em;
    text-indent: 0;
    white-space: pre-line;
    overflow-wrap: anywhere;
    height: auto;
    max-height: none;
    min-width: 0;
    user-select: text;
  }

  [data-myread-tr]:is([data-state="done"], [data-state="partial"]) {
    color: var(--myread-ink, var(--myread-tr-color, #1d1d1f)) !important;
  }
  [data-myread-tr][data-state="partial"] { opacity: 0.8; }

  [data-myread-tr][data-state="pending"] {
    color: rgba(140, 140, 148, 1);
    text-shadow: none;
    border-left-color: rgba(0, 0, 0, 0.12);
    background: none;
  }

  [data-myread-tr][data-state="pending"]::after {
    content: "翻译中…";
    font-size: 0.86em;
    opacity: 0.7;
  }

  [data-myread-tr][data-state="empty"] { display: none !important; }

  /* 原文模式：译文全藏起来 */
  html[data-myread-display="original"] [data-myread-tr] { display: none !important; }

  html[data-myread-display]:not([data-myread-display="original"]) [data-myread-tr]:not([data-state="empty"]) {
    display: block !important;
  }

  /**
   * 译文模式：藏原文，只留译文。
   * 但含图片的块不能整块藏 —— 那会把插图和图注一起藏掉（踩过：
   * 纯图片块曾被当成原文段落打了标记，一切到译文模式图就没了）。
   */
  html[data-myread-display="translation"] [data-myread-src]:not([data-myread-untranslated],[data-myread-has-image]) {
    display: none !important;
  }

  /* 标题去重时被剔出段落表的那个标题节点，同样要在译文模式里藏掉 */
  html[data-myread-display="translation"] [data-myread-title] {
    display: none !important;
  }

  /* 含图片的块里，原文文字单独包起来，译文模式下只藏文字，图留着 */
  html[data-myread-display="translation"] [data-myread-src][data-myread-has-image]:not([data-myread-untranslated]) [data-myread-text] {
    display: none !important;
  }

  html[data-myread-display="translation"] [data-myread-tr] {
    border-left-color: transparent;
    background: none;
    margin-bottom: 1.1em;
  }

  /* 划选翻译：手动加的那条用虚线和原自动译文区分开 */
  [data-myread-tr][data-myread-manual] {
    border-left-style: dashed;
    cursor: text;
  }

  /* 划译失败时保留错误信息 */
  [data-myread-tr][data-state="error"] {
    color: #d0553f;
    text-shadow: none;
    border-left-color: rgba(208, 85, 63, 0.45);
    font-size: 0.92em;
  }
`;

/** 拿到（必要时创建）iframe 里的样式表 */
function ensureStyle(doc) {
  let style = doc.getElementById('myread-translate-style');
  if (!style) {
    style = doc.createElement('style');
    style.id = 'myread-translate-style';
    style.textContent = TRANSLATE_CSS;
    (doc.head || doc.documentElement).append(style);
  }
  return style;
}

/** 当前显示模式 */
let displayMode = 'dual';
/** 译文文字颜色 */
let trColor = '#ffffff';

export function setDisplayMode(doc, mode) {
  displayMode = mode;
  if (!doc || !doc.documentElement) return;
  doc.documentElement.setAttribute('data-myread-display', mode);
}

// 保留用户选择。只有背景和字色几乎融在一起时，才对当前背景换用深色或白色。
function luminance(rgb) {
  const [r, g, b] = rgb.map((c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function readableColor(color, background) {
  if (!/^#[\da-f]{6}$/i.test(color)) color = '#ffffff';
  const ink = luminance(color.slice(1).match(/../g).map((s) => parseInt(s, 16)));
  const paper = luminance(background);
  const ratio = (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05);
  return ratio >= 3 ? color : paper > 0.2 ? '#1d1d1f' : '#ffffff';
}

// 浏览页可能在白色书页中嵌深色表格，按译文实际挂载点逐级合成透明底色。
function backgroundAt(el, cache) {
  if (!el || !el.ownerDocument.defaultView) return [255, 255, 255];
  if (cache.has(el)) return cache.get(el);
  const style = el.ownerDocument.defaultView.getComputedStyle(el);
  const parts = style.backgroundColor.match(/[\d.]+/g)?.map(Number) || [];
  const alpha = parts.length >= 3 ? parts[3] ?? 1 : 0;
  let color = parts.slice(0, 3);
  if (alpha < 1) {
    const base = backgroundAt(el.parentElement, cache);
    color = alpha ? base.map((c, i) => c * (1 - alpha) + parts[i] * alpha) : base;
  }
  cache.set(el, color);
  return color;
}

export function styleTranslation(tr, ink = readableColor(trColor, backgroundAt(tr.parentElement, new Map()))) {
  tr.style.setProperty('--myread-ink', ink);
}

export function setColor(doc, color) {
  trColor = color || '#ffffff';
  if (!doc?.documentElement) return;
  doc.documentElement.style.setProperty('--myread-tr-color', trColor);
  // 先批量读再批量写，避免长章节反复重算样式。
  const cache = new Map();
  const nodes = doc.querySelectorAll('[data-myread-tr]');
  const colors = Array.from(nodes, (tr) => readableColor(trColor, backgroundAt(tr.parentElement, cache)));
  nodes.forEach((tr, i) => styleTranslation(tr, colors[i]));
}

/**
 * 扫描书页，给段落打标记，并把译文节点准备好。
 * @returns {{segments: Array<{i:number,text:string,el:Element}>, container: Element}}
 */
export function prepare(doc) {
  ensureStyle(doc);
  const previous = new Map();
  for (const { el, tr, text } of slotsByDoc.get(doc)?.values() || []) {
    if (tr.isConnected && tr.dataset.state === 'done') previous.set(el, { tr, text });
  }
  const slots = new Map();
  slotsByDoc.set(doc, slots);

  /**
   * 先把上一轮的标记清干净，保证 prepare 是幂等的。
   * 不清的话，同一页被准备两次就会留下两套段落标记（比如上一轮是 16 个行级 span，
   * 这一轮变成外层容器），切「译文」模式时新旧标记一起生效，整块内容连同插图和译文
   * 全被 display:none —— 表现就是「一片空白」。
   */
  doc.querySelectorAll('[data-myread-tr]').forEach((el) => {
    /**
     * 划选翻译的译文是用户手动加的，重译时留着 ——
     * 用户划译的往往正是自动分段找不到的地方，清掉等于白干一次。
     * 段落收集那边本来就会跳过 [data-myread-tr]，不会被再译一遍。
     */
    if (el.hasAttribute('data-myread-manual')) return;
    el.remove();
  });
  doc.querySelectorAll('[data-myread-src]').forEach((el) => {
    el.removeAttribute('data-myread-src');
    el.removeAttribute('data-myread-untranslated');
    el.removeAttribute('data-myread-has-image');
    el.removeAttribute('data-myread-heading');
  });
  doc.querySelectorAll('[data-myread-title]').forEach((el) => el.removeAttribute('data-myread-title'));

  const parsed = collectSegments(doc, { scrubFirst: false });
  const segments = [];
  const lastAtHost = new Map();

  parsed.segments.forEach((seg) => {
    const el = seg.el;
    if (!el || !el.setAttribute) return;

    /**
     * 最后一道保险：布局容器绝不能被当成段落。
     * 一旦给 <TD> / <TR> 打了段落标记，切到「译文」模式就会把整块布局
     * （连同里面的插图）一起 display:none —— 这正是「原文替换后图片消失」的直接原因。
     * 段落收集那边已经不会产出这些节点，这里再挡一次，防止以后改坏。
     */
    if (NEVER_SEGMENT_TAGS.has(el.tagName)) {
      segments.push({ i: seg.i, text: '', el, media: true, skipped: 'layout-tag' });
      return;
    }

    // 图片本身绝不能当成原文段落来标记
    if (el.tagName === 'IMG') {
      segments.push({ i: seg.i, text: '', el, media: true });
      return;
    }

    const text = seg.text || '';
    // 纯图片块（没文字）：不标记、不建译文节点，让它原样留在页面上
    if (!text.trim() && el.querySelector('img')) {
      segments.push({ i: seg.i, text: '', el, media: true });
      return;
    }
    el.setAttribute(SRC_ATTR, String(seg.i));
    if (el.hasAttribute(TR_ATTR)) el.removeAttribute(TR_ATTR); // 只可能出现在被误标的节点上

    // 含图片的块：图要留着，只把文字包起来，方便译文模式单独藏文字
    if (el.querySelector('img')) {
      el.setAttribute('data-myread-has-image', '1');
      wrapTextNodes(doc, el);
    } else {
      el.removeAttribute('data-myread-has-image');
    }

    el.setAttribute('data-myread-untranslated', '1');
    if (text.trim()) {
      // 同一页重新扫描时保留已完成的译文，原文变化时则保留原文等重新对位。
      const old = previous.get(el);
      const tr = old?.text === text ? old.tr : doc.createElement('div');
      tr.setAttribute(TR_ATTR, '');
      tr.setAttribute('data-i', String(seg.i));
      if (tr.dataset.state === 'done') el.removeAttribute('data-myread-untranslated');
      else tr.setAttribute('data-state', 'empty');

      /**
       * 插入位置必须合法。<div> 放进 <tr> / <table> 里会被浏览器重排，
       * 整张表格的布局就散了。向外找到可以插入的节点，避免把译文放进将被隐藏的原文。
       *
       * 正文装在 <TEXTAREA> 里时另作处理：控件内部塞不进东西，
       * 它的父级 <FORM> 才是合适的位置（和划译保持一致）。
       */
      let mountEl =
        VALUE_TEXT_TAGS.has(el.tagName) && el.closest('form') ? el.closest('form') : el;
      while (mountEl !== doc.body && mountEl.parentElement && !canInsertAfter(mountEl)) {
        mountEl = mountEl.parentElement;
      }
      const anchor = lastAtHost.get(mountEl) || mountEl;
      if (anchor === doc.body) doc.body.append(tr);
      else anchor.after(tr);
      lastAtHost.set(mountEl, tr);
      slots.set(seg.i, { el, tr, text });
    }

    segments.push({ i: seg.i, text, el });
  });

  setDisplayMode(doc, displayMode);
  setColor(doc, trColor);

  // 被标题去重剔除的那个节点：不参与翻译，但要在译文模式里藏掉
  if (parsed.titleEl?.setAttribute && !parsed.titleEl.querySelector('img')) {
    parsed.titleEl.setAttribute('data-myread-title', '1');
  }

  return { segments, container: parsed.container };
}

/** 表格结构里不能随便塞 <div>，遇到这些父节点要继续向外找。 */
const UNSAFE_PARENT = new Set(['TR', 'TBODY', 'THEAD', 'TFOOT', 'TABLE', 'COLGROUP', 'HTML']);

function canInsertAfter(el) {
  const parent = el.parentElement;
  if (!parent) return false;
  return !UNSAFE_PARENT.has(parent.tagName);
}

/**
 * 逐个包裹混排段落里的文字。合并到同一个 span 会把图片后的字移到图前，
 * 也会改变下次扫描时的原文校验值。
 */
function wrapTextNodes(doc, el) {
  for (const node of [...el.childNodes]) {
    if (node.nodeType === 1) {
      if (!node.matches('img,picture,video,script,style,textarea,[data-myread-tr],[data-myread-text]')) {
        wrapTextNodes(doc, node);
      }
    } else if (node.nodeType === 3 && node.nodeValue.trim()) {
      const wrap = doc.createElement('span');
      wrap.setAttribute('data-myread-text', '');
      node.before(wrap);
      wrap.append(node);
    }
  }
}

/** 更新某段译文 */
export function setSegment(doc, i, text, state = 'done') {
  const slot = slotsByDoc.get(doc)?.get(Number(i));
  if (!slot?.tr.isConnected || !slot.el.isConnected) return false;
  const { tr, el } = slot;
  if (state === 'partial' && tr.dataset.state === 'done') return true;
  const content = String(text || '');
  if (state === 'done' && !content.trim()) return false;
  if (tr.textContent !== content) tr.textContent = content;
  tr.dataset.state = state;
  if (state === 'done') el.removeAttribute('data-myread-untranslated');
  else el.setAttribute('data-myread-untranslated', '1');
  return true;
}

/** 标记「这段正在翻译」 */
export function markPending(doc, i) {
  const tr = slotsByDoc.get(doc)?.get(Number(i))?.tr;
  if (tr?.dataset.state === 'empty') tr.dataset.state = 'pending';
}

/** 收尾：把还停在「翻译中」的占位恢复成空，别让读者一直看到转圈文案 */
export function clearPending(doc) {
  if (!doc) return;
  doc.querySelectorAll(`${AUTO_SLOT}:is([data-state="pending"], [data-state="partial"])`).forEach((tr) => {
    tr.textContent = '';
    tr.dataset.state = 'empty';
    slotsByDoc.get(doc)?.get(Number(tr.dataset.i))?.el.setAttribute('data-myread-untranslated', '1');
  });
}

/** 清掉所有注入痕迹，回到原始书页 */
export function clear(doc) {
  if (!doc) return;
  slotsByDoc.delete(doc);
  doc.querySelectorAll(`[${TR_ATTR}]`).forEach((n) => n.remove());
  doc.querySelectorAll(`[${SRC_ATTR}]`).forEach((n) => {
    n.removeAttribute(SRC_ATTR);
    n.removeAttribute('data-myread-untranslated');
  });
  doc.documentElement?.removeAttribute('data-myread-display');
}

/** 统计：已译段 / 待译段。total 只算有译文节点的段（纯图片段不计） */
export function stats(doc) {
  if (!doc) return { total: 0, done: 0 };
  const total = doc.querySelectorAll(AUTO_SLOT).length;
  const done = doc.querySelectorAll(`${AUTO_SLOT}[data-state="done"]`).length;
  return { total, done };
}
