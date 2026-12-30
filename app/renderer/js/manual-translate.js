/**
 * 划选翻译：用户在书页里自己选一段，程序把这段送去译，就地显示。
 *
 * 为什么需要它：自动分段靠 DOM 结构猜，总有些地方猜不到 ——
 * 表格单元格里的字、图片说明、散在 <div> 里的正文、写死在按钮上的文字。
 * 与其不停加启发式规则，不如给一个「我自己指给你看」的入口。
 *
 * 译文节点复用自动翻译那套 [data-myread-tr] 属性，视觉上完全一致，
 * 切「原文 / 对照 / 译文」三档时也会跟着一起显示或隐藏。
 */

import { styleTranslation } from './browse-translate.js';

const SEL_ATTR = 'data-myread-manual';
const pendingRestores = new WeakMap();
const manualSources = new WeakMap();
const cleared = new WeakSet();

/**
 * 表单控件（正文装在 TEXTAREA 的老式页面）。
 * 它们的文字在 value 里，选区也不走 document selection，要单独读。
 */
const VALUE_TEXT_TAGS = new Set(['TEXTAREA']);

/** 块级元素判断：译文要插在块的后面，而不是塞进行内元素中间 */
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'TD', 'TH', 'DD', 'DT', 'BLOCKQUOTE', 'SECTION',
  'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'FIGURE',
  'FIGCAPTION', 'CENTER', 'FORM', 'BODY',
]);

const isBlock = (el) => el?.nodeType === 1 &&
  (BLOCK_TAGS.has(el.tagName) || el.matches('[data-myread-src],[data-myread-line],textarea'));

/** 往上找最近的块级祖先（从选区容器开始） */
function nearestBlock(node, doc) {
  let el = node && node.nodeType === 1 ? node : node?.parentElement || null;
  while (el && el !== doc.body && !isBlock(el)) el = el.parentElement;
  return el || doc.body;
}

/** 取选区在某一侧的上下文，帮模型判断词义和语气 */
function contextAround(block, side) {
  if (!block) return '';
  const key = side === 'before' ? 'previousElementSibling' : 'nextElementSibling';
  let sib = block[key];
  while (sib?.hasAttribute('data-myread-tr')) sib = sib[key];
  const text = sib ? String(sib.textContent || '').trim() : '';
  return text;
}

/**
 * 找出页面当前选中的文字。
 *
 * 两种情况都要认：
 *   1. 焦点在 TEXTAREA 里 —— 老式 galgame 站把正文塞在文本框里，
 *      它的选区不算 document selection，必须读 selectionStart/End；
 *   2. 普通 DOM 选区。
 * @returns {{text:string, block:Element, field?:Element} | null}
 */
export function readSelection(doc, win) {
  if (!doc) return null;

  // 1. 表单控件里的选区
  const active = doc.activeElement;
  if (active && VALUE_TEXT_TAGS.has(active.tagName)) {
    const start = Number(active.selectionStart ?? 0);
    const end = Number(active.selectionEnd ?? 0);
    if (end > start) {
      const picked = String(active.value || '').slice(start, end).trim();
      if (picked) return { text: picked, block: active, field: active };
    }
  }

  // 2. 普通选区
  if (!win) return null;
  const sel = win.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;

  const text = String(sel.toString() || '').trim();
  if (!text) return null;

  const range = sel.getRangeAt(0);
  const block = nearestBlock(range.commonAncestorContainer, doc);
  if (block?.closest('[data-myread-tr]')) return null;
  return { text, block };
}

/**
 * 译文该挂在哪个节点后面。
 *
 * 表单控件不能直接塞东西进去，它的容器又是 <FORM>（本身不是段落），
 * 所以挂到 FORM 后面 —— 视觉上正好接在整块正文下方。
 */
function hostFor(el) {
  if (!el || !el.tagName) return el;
  if (VALUE_TEXT_TAGS.has(el.tagName)) {
    return el.closest('form') || el;
  }
  return el;
}

/**
 * 记下「这块原文的手动译文是哪一条」。
 *
 * 不能靠「紧邻的下一个兄弟」判断：这块常常已经有自动译文夹在中间，
 * 手动译文就排到第二位去了，再划一次会认不出来、又插一条（踩过：越点越多）。
 * 原文块上记一个 id，译文节点带着同一个 id，同一块内可保存多条不同的划译。
 */
const HOST_ATTR = 'data-myread-manual-host';

function newId() {
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 找到这块原文已经挂过的手动译文 */
function existingManual(block, doc, src) {
  const id = block.getAttribute(HOST_ATTR);
  if (!id) return null;
  const nodes = doc.querySelectorAll(`[data-myread-tr][${SEL_ATTR}="${CSS.escape(id)}"]`);
  for (const node of nodes) {
    const previous = manualSources.get(node);
    if (previous === src) return node;
  }
  return null;
}

/**
 * 把译文挂到块后面。
 * 如果这块已经有自动翻译的译文槽，就接在它后面，顺序保持「原文 → 自动译文 → 手动译文」。
 */
function mount(block, doc, src) {
  const id = block.getAttribute(HOST_ATTR) || newId();
  block.setAttribute(HOST_ATTR, id);

  const tr = doc.createElement('div');
  tr.setAttribute('data-myread-tr', '');
  tr.setAttribute(SEL_ATTR, id);
  tr.setAttribute('data-state', 'pending');
  manualSources.set(tr, src);

  // 单元格内的划译留在格子里，不能向 TR 或 HTML 直接插入 DIV。
  if (block === doc.body || block.matches('td,th')) {
    block.append(tr);
  } else {
    let anchor = block;
    while (anchor.nextElementSibling?.hasAttribute('data-myread-tr')) anchor = anchor.nextElementSibling;
    anchor.after(tr);
  }
  styleTranslation(tr);
  return tr;
}

export function setBusy(tr, text = '翻译中…') {
  if (!tr) return;
  tr.setAttribute('data-state', 'pending');
  tr.textContent = '';
  tr.dataset.busyLabel = text;
}

export function setResult(tr, text) {
  if (!tr) return;
  tr.setAttribute('data-state', 'done');
  delete tr.dataset.busyLabel;
  tr.textContent = text;
}

export function setError(tr, text) {
  if (!tr) return;
  tr.setAttribute('data-state', 'error');
  delete tr.dataset.busyLabel;
  tr.textContent = text;
  tr.title = '重新选中原文，再点「划译」重试';
}

/**
 * 主流程：读选区 → 翻译 → 就地显示。
 * @param {Document} doc iframe 里的书页文档
 * @param {Window} win iframe 的 window（取 selection 用）
 * @param {(payload:object)=>Promise<{src:string,dst:string}>} call 主进程翻译接口
 */
export async function translateSelection(doc, win, call) {
  const picked = readSelection(doc, win);
  if (!picked) return { ok: false, reason: 'empty' };

  const { text } = picked;
  // 表单控件要把译文挂到 FORM 后面，别塞进控件里
  const host = hostFor(picked.block);
  const before = contextAround(host, 'before');
  const after = contextAround(host, 'after');
  const old = existingManual(host, doc, text);
  if (old?.dataset.state === 'pending') return { ok: false, reason: 'pending' };
  const tr = old || mount(host, doc, text);
  const keep = old?.dataset.state === 'done';
  if (!keep) setBusy(tr);

  try {
    const res = await call({ text, before, after });
    // 用户明确清空时节点已移除，慢回复不能再把内容写回。
    if (cleared.has(tr)) return { ok: false, reason: 'cleared' };
    if (!String(res?.dst || '').trim()) throw new Error('模型未返回译文');
    manualSources.set(tr, text);
    delete tr.dataset.fromStore;
    setResult(tr, res.dst);
    tr.title = '划译结果';
    // before/after 一并带出去，存盘时要用它做「下次找回这段」的依据
    return { ok: true, src: text, dst: res.dst, node: tr, before, after };
  } catch (err) {
    if (!keep) setError(tr, `翻译失败：${err.message}`);
    return { ok: false, reason: 'error', error: err.message, node: tr };
  }
}

/** 用户明确清空本页时，作废正在等待的恢复和划译。 */
export function clearManual(doc) {
  pendingRestores.delete(doc);
  doc?.querySelectorAll(`[data-myread-tr][${SEL_ATTR}]`).forEach((el) => {
    cleared.add(el);
    el.remove();
  });
  doc?.querySelectorAll(`[${HOST_ATTR}]`).forEach((el) => el.removeAttribute(HOST_ATTR));
}

/** 本页有几条手动译文 */
export function countManual(doc) {
  return doc ? doc.querySelectorAll(`[data-myread-tr][${SEL_ATTR}]`).length : 0;
}

/* ============================ 持久化 ============================ */

const compact = (s) => String(s || '').replace(/\s+/g, '');

// 一次恢复只读一次原文，不克隆整页，也不把已经挂上的译文当成候选原文。
function sourceBlocks(doc) {
  const blocks = new Map();
  function visit(node) {
    if (node.nodeType === 3) return compact(node.nodeValue);
    if (node.nodeType !== 1 || node.matches('[data-myread-tr],script,style,noscript')) return '';
    const block = isBlock(node);
    if (block) blocks.set(node, ''); // 保持父节点排在子节点前面
    const text = VALUE_TEXT_TAGS.has(node.tagName)
      ? compact(node.value)
      : Array.from(node.childNodes, visit).join('');
    if (block) blocks.set(node, text);
    return text;
  }
  if (doc.body) visit(doc.body);
  return blocks;
}

/**
 * 回填时要重新把「这段原文」定位回 DOM。
 *
 * 存的是原文文字 + 前后文片段，而不是 DOM 路径：
 * 路径（第几个子节点）换个浏览器/改版就失效，原文才是稳定的标识。
 * 同一段原文在页面上可能出现多次，这时用前后文挑最像的那个。
 */
function findBlockFor(blocks, entry) {
  const src = compact(entry.src);
  if (!src) return null;

  const wanted = { before: entry.before || '', after: entry.after || '' };
  const candidates = [];

  for (const [el, text] of blocks) {
    if (!text.includes(src)) continue;
    // 同一段落可能由多层标签包裹，优先最内层。
    if (candidates.at(-1)?.contains(el)) candidates.pop();
    candidates.push(el);
  }

  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];

  // 多个候选：用前后文挑最像的
  const score = (el) => {
    let s = 0;
    const prev = contextAround(hostFor(el), 'before');
    const next = contextAround(hostFor(el), 'after');
    if (wanted.before && prev.includes(wanted.before.slice(-24))) s += 2;
    if (wanted.after && next.includes(wanted.after.slice(0, 24))) s += 2;
    return s;
  };
  return candidates.sort((a, b) => score(b) - score(a))[0];
}

/** 把一条已保存的划译挂回页面（不重新请求模型） */
function mountSaved(doc, blocks, entry) {
  const block = hostFor(findBlockFor(blocks, entry));
  if (!block || !entry.dst) return false;
  const old = existingManual(block, doc, entry.src);
  // 页面加载时发出的 list 可能晚于用户新划译的回复，不能覆盖新结果。
  if (old && !old.dataset.fromStore) return true;
  const tr = old || mount(block, doc, entry.src);
  manualSources.set(tr, entry.src);
  setResult(tr, entry.dst);
  tr.setAttribute('data-from-store', '1');
  tr.title = '已保存的划译';
  return true;
}

/**
 * 从磁盘恢复本页所有划译。
 * @returns {Promise<{restored:number, total:number, missed:number}>}
 */
export async function restoreManual(doc, bookId, chapterHref, api) {
  if (!doc || !bookId || !chapterHref || !api) return { restored: 0, total: 0, missed: 0 };
  const token = {};
  pendingRestores.set(doc, token);
  let entries = [];
  try {
    const res = await api.list(bookId, chapterHref);
    if (pendingRestores.get(doc) !== token) return { restored: 0, total: 0, missed: 0 };
    entries = Array.isArray(res?.entries) ? res.entries.filter((e) => typeof e?.src === 'string' && e.dst) : [];
  } catch {
    return { restored: 0, total: 0, missed: 0 };
  }
  if (!entries.length) return { restored: 0, total: 0, missed: 0 };

  let restored = 0;
  const blocks = sourceBlocks(doc);
  for (const entry of entries.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0))) {
    if (mountSaved(doc, blocks, entry)) restored += 1;
  }
  return { restored, total: entries.length, missed: entries.length - restored };
}

/** 把一条划译写进书目录 */
export async function persistManual(api, bookId, chapterHref, entry) {
  if (!api || !bookId || !chapterHref) return null;
  try {
    return await api.save(bookId, chapterHref, entry);
  } catch {
    // 存不下不该影响阅读，界面上已经显示译文了
    return null;
  }
}
