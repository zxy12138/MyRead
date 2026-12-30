/**
 * 纯阅读模式：把章节 HTML 变成「段落数组」，每段带一份安全的 HTML。
 *
 * 段落切分完全走 dom-text.js —— 和浏览模式同一套规则，保证段号一致、译文能共用。
 * 这里只多做两件事：把行内节点序列化成干净 HTML、把图片地址改写成 book://。
 */

import { collectSegments, DROP_TAGS, VALUE_TEXT_TAGS } from './dom-text.js';

/** 允许保留的行内标签（其余拆平） */
const INLINE_KEEP = new Set([
  'A', 'EM', 'STRONG', 'I', 'B', 'U', 'S', 'DEL', 'INS', 'SPAN', 'SMALL', 'MARK',
  'RUBY', 'RT', 'RP', 'RB', 'SUP', 'SUB', 'CODE', 'KBD', 'VAR', 'CITE', 'Q', 'ABBR',
  'TIME', 'FONT', 'BIG', 'TT', 'BR',
]);

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 相对图片地址 → book:// 地址 */
function resolveImage(src, ctx) {
  if (!src) return null;
  const raw = src.trim();
  if (!raw) return null;
  if (raw.startsWith('data:')) return raw;
  if (/^https?:/i.test(raw)) return null; // 不加载站外图
  if (/^book:/i.test(raw) || /^app:/i.test(raw)) return raw;
  try {
    const base = `book://${ctx.bookId}/${ctx.dir ? `${ctx.dir}/` : ''}`;
    const url = new URL(raw, base);
    if (url.protocol !== 'book:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** 行内节点 → 安全 HTML 字符串 */
function serializeInline(nodes, ctx) {
  let out = '';
  for (const node of nodes) {
    if (node.nodeType === 3) {
      out += escapeHtml(node.nodeValue.replace(/\u00a0/g, ' '));
      continue;
    }
    if (node.nodeType !== 1) continue;

    const tag = node.tagName;
    if (tag === 'BR') {
      out += '<br>';
      continue;
    }
    if (tag === 'IMG') {
      const src = node.getAttribute('src') || node.getAttribute('data-src') || '';
      const resolved = resolveImage(src, ctx);
      if (resolved) {
        const alt = node.getAttribute('alt') || '';
        out += `<img src="${escapeHtml(resolved)}" alt="${escapeHtml(alt)}" loading="lazy">`;
      }
      continue;
    }
    if (DROP_TAGS.has(tag)) continue;

    const inner = serializeInline(node.childNodes, ctx);
    if (!inner) continue;

    if (INLINE_KEEP.has(tag)) {
      let attrs = '';
      if (tag === 'A') {
        const href = node.getAttribute('href') || '';
        if (href && !/^javascript:/i.test(href)) attrs = ` href="${escapeHtml(href)}"`;
      }
      out += `<${tag.toLowerCase()}${attrs}>${inner}</${tag.toLowerCase()}>`;
    } else {
      out += inner;
    }
  }
  return out;
}

/**
 * 主入口
 * @param {string} html 章节 HTML 原文
 * @param {{bookId:string, href:string, dir:string, fallbackTitle:string}} ctx
 */
export function extractChapter(html, ctx) {
  const plain = /\.(txt|md)$/i.test(ctx.href || '');
  const doc = new DOMParser().parseFromString(plain ? '<pre data-myread-plain></pre>' : html, 'text/html');
  if (plain) doc.querySelector('pre').textContent = html;
  const parsed = collectSegments(doc);

  const title = parsed.title || ctx.fallbackTitle || '';

  if (!parsed.segments.length) {
    return {
      ok: false,
      reason: '在这个章节里没找到可读的正文段落。可能是正文由脚本动态生成，或者被放在 iframe 里。',
      title,
      segments: [],
      container: parsed.container?.tagName || '',
      score: 0,
    };
  }

  const segments = parsed.segments.map((seg) => {
    // 独立图片本身没有 childNodes，直接序列化节点。多行输入框的内容也不能被浏览器折叠。
    const nodes = seg.tag === 'IMG' ? [seg.el] : seg.el.childNodes;
    const htmlOut = VALUE_TEXT_TAGS.has(seg.tag)
      ? escapeHtml(seg.text).replace(/\n/g, '<br>')
      : serializeInline(nodes, ctx) || escapeHtml(seg.text);
    return { i: seg.i, html: htmlOut, text: seg.text, tag: seg.tag };
  });

  // 标题去重已经在 dom-text.collectSegments 里做过了，这里不要再做一次

  return {
    ok: true,
    title,
    segments,
    container: parsed.container?.tagName?.toLowerCase() || '',
    containerHint: `${parsed.container?.id || ''}${
      parsed.container?.className ? `.${String(parsed.container.className).split(' ')[0]}` : ''
    }`,
    score: Math.round(parsed.score),
  };
}
