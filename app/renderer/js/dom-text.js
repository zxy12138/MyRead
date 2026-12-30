/**
 * 段落切分的**唯一**实现。
 *
 * 为什么必须共用：译文是按「第几段」对位的。浏览模式和纯阅读模式如果各自切一套段落，
 * 同一章的段号就对不上，译文会错位到别的段落上去。所以两个模式都走这里。
 *
 * 规则（也是和译文对位的约定）：
 *   - 先给候选容器打分，选一个最像正文的块（避开导航、页脚、广告、评论区）
 *   - 容器里每个「叶子块」（内部不再嵌块级元素的 p/div/…）算一段
 *   - 长篇 BR 分行、纯文本按行提取。书页中已生成的译文永远不参与分段。
 */

export const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'ASIDE', 'HEADER', 'FOOTER', 'NAV',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'LI', 'UL', 'OL', 'DL', 'DT', 'DD',
  'PRE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'FIGURE', 'FIGCAPTION', 'HR',
  'FIELDSET', 'ADDRESS', 'CENTER', 'BODY', 'HTML',
]);

/**
 * 只用来装东西、从来不表示「一个段落」的标签。
 *
 * 这些必须往下钻，绝不能自己当段落 —— 一旦给它们打上段落标记，
 * 切到「译文」模式就会 display:none，把整块布局连同里面的图片一起藏掉。
 *
 * 旧式 galgame 页面就是典型：
 *   <TABLE><TR><TD><IMG 大图></TD>
 *            <TD><FORM><FONT>正文<BR>…</FONT><A><IMG 翻页></A></FORM></TD></TR></TABLE>
 * 以前整个 <TD> 被当成一段，藏掉 TD 就等于藏掉大图。
 */
export const NEVER_SEGMENT_TAGS = new Set([
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'COLGROUP', 'COL',
  'FORM', 'CENTER', 'BODY', 'HTML', 'FIELDSET', 'FIGURE',
]);

export const DROP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'CANVAS',
  // TEXTAREA 不在这里：老式 galgame 站把整章正文塞在 <TEXTAREA> 里，
  // 以前当成垃圾丢掉，结果是「这一页什么都没译」。见 collectBlockNodes 的特判。
  'INPUT', 'BUTTON', 'SELECT', 'LINK', 'META', 'HEAD', 'TEMPLATE',
]);

/**
 * 表单控件里装着正文的标签。
 *
 * 为什么单独拎出来：它们的文字在 `.value` 里，`textContent` 拿不到（或只是默认值），
 * 而且**不能往里插子节点**（插了不显示），译文必须挂在这些元素的后面。
 */
export const VALUE_TEXT_TAGS = new Set(['TEXTAREA']);

const NEGATIVE_HINT =
  /(nav|menu|header|footer|comment|aside|sidebar|advert|\bads?\b|banner|promo|recommend|related|share|social|breadcrumb|pager|pagination|copyright|toolbar|cookie|popup|modal|myread-tr)/i;
const POSITIVE_HINT =
  /(content|chapter|text|body|article|main|read|novel|story|entry|post|honbun|本文|正文|内容)/i;

// 浏览模式保留书页 DOM，纯阅读会清理脚本和控件。两者必须读取相同的原文。
const SKIP_SEL = [...DROP_TAGS].map((t) => t.toLowerCase()).concat('[data-myread-tr]').join(',');

function sourceText(el) {
  if (el.matches(SKIP_SEL)) return '';
  if (VALUE_TEXT_TAGS.has(el.tagName)) return el.value ?? el.textContent ?? '';
  if (!el.childElementCount || !el.querySelector(SKIP_SEL + ',textarea')) return el.textContent || '';
  let text = '';
  for (const child of el.childNodes) {
    if (child.nodeType === 3) text += child.nodeValue;
    else if (child.nodeType === 1) text += sourceText(child);
  }
  return text;
}

/** 视觉长度：中日文按 1，ASCII 按 0.5，避免英文书被误判成残片 */
export function visualLength(text) {
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    n += c < 0x2e80 ? 0.5 : 1;
  }
  return n;
}

export function textOfElement(el) {
  if (!el) return '';
  // 表单控件（TEXTAREA）：文字在 value 里，textContent 只有默认值
  if (VALUE_TEXT_TAGS.has(el.tagName)) {
    const v = typeof el.value === 'string' ? el.value : el.textContent || '';
    return String(v).replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
  }
  return sourceText(el).replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

/** 清掉危险节点。就地改 DOM */
export function scrub(doc) {
  const dropSel = [...DROP_TAGS].map((t) => t.toLowerCase()).join(',');
  doc.querySelectorAll(dropSel).forEach((el) => {
    // iframe 里嵌的正文可能在 frame 里，这里不删 iframe 只删脚本类
    if (el.tagName === 'IFRAME') return;
    el.remove();
  });
  doc.querySelectorAll('*').forEach((el) => {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      if (name === 'hidden') el.removeAttribute('hidden');
      if (name === 'style' && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attr.value)) {
        el.removeAttribute('style');
      }
    }
  });
}

/** 容器打分 */
function scoreContainer(el, doc) {
  const text = textOfElement(el);
  const len = visualLength(text);
  if (len < 40) return -1;

  let linkLen = 0;
  el.querySelectorAll('a').forEach((a) => {
    linkLen += visualLength(textOfElement(a));
  });
  const linkRatio = linkLen / Math.max(len, 1);

  const paragraphs = el.querySelectorAll('p').length;
  const breaks = el.querySelectorAll('br').length;
  const blocks = Math.max(paragraphs, Math.min(breaks, 200));

  const punct = (text.match(/[。、，．！？…—,.!?;:；：]/g) || []).length;
  const punctRatio = punct / Math.max(len, 1);

  let score = len * 0.6 + blocks * 12 + Math.min(punctRatio, 0.12) * 600;

  if (linkRatio > 0.3) score *= 0.25;
  else if (linkRatio > 0.15) score *= 0.6;

  const hint = `${el.className || ''} ${el.id || ''}`;
  if (NEGATIVE_HINT.test(hint)) score *= 0.28;
  if (POSITIVE_HINT.test(hint)) score += len * 0.25;

  const depth = (() => {
    let d = 0;
    let n = el;
    while (n && n !== doc.body && d < 40) {
      d += 1;
      n = n.parentElement;
    }
    return d;
  })();
  if (depth > 14) score *= 0.7;

  return score;
}

/** 候选容器里挑最像正文的那个 */
export function chooseContainer(doc) {
  const candidates = [doc.body, ...doc.body.querySelectorAll('div, section, article, main, td, center')];
  let best = doc.body;
  let bestScore = -1;
  for (const el of candidates) {
    if (!el || el.closest(SKIP_SEL)) continue;
    const s = scoreContainer(el, doc);
    if (s > bestScore) {
      bestScore = s;
      best = el;
    }
  }
  // 容器的 class/id 加分可能导致末尾短小的另一节被截掉。只吸收紧邻的正文，
  // 不把菜单、广告等无关兄弟节点带进来。
  if (best !== doc.body) {
    const siblings = [...best.parentElement.children].filter((n) => n !== best && !n.matches(SKIP_SEL));
    const prose = siblings.filter((n) =>
      n.matches('p, section, article, main, div') &&
      !NEGATIVE_HINT.test(n.id + ' ' + n.className) &&
      !n.querySelector('nav, button, a') &&
      (n.matches('p, section, article, main') || n.querySelector('p, br')) &&
      textOfElement(n)
    );
    if (prose.length && prose.length === siblings.length) best = best.parentElement;
  }
  return { container: best, score: bestScore };
}

const STRUCTURE_SEL = [...new Set([...BLOCK_TAGS, ...NEVER_SEGMENT_TAGS, ...VALUE_TEXT_TAGS])]
  .map((tag) => tag.toLowerCase()).join(',');

const hasImage = (el) => Boolean(el.querySelector && el.querySelector('img'));

/**
 * 这一块是不是「按钮条」？
 * 书里的翻页按钮组不该被当成正文送去翻译：既浪费 token，译文插在按钮中间也难看。
 * 判据：块里含按钮类元素，且这些元素的文字占了整块的大部分。
 */
function isControlBlock(el) {
  // 原生 button / select 的文字已被 sourceText 过滤，不能因为控件较长就丢掉其余正文。
  return el.matches('[role="button"]');
}

/**
 * 从容器里收集段落块节点（保持文档顺序）。
 * @returns {Array<{el: Element, tag: string}>}
 */
export function collectBlockNodes(container) {
  const out = [];

  const walk = (el) => {
    // 一次遍历并按原顺序包装裸文本。先遍历元素、最后处理文本会在第二次识别时改变段号。
    for (const child of [...el.childNodes]) {
      if (child.nodeType === 3 && child.nodeValue.trim()) {
        const wrap = el.ownerDocument.createElement('span');
        wrap.setAttribute('data-myread-wrap', '1');
        el.insertBefore(wrap, child);
        wrap.append(child);
        out.push({ el: wrap, tag: 'SPAN' });
        continue;
      }
      if (child.nodeType !== 1 || child.matches(SKIP_SEL)) continue;
      const tag = child.tagName;
      if (tag === 'HR') continue;

      if (tag === 'IMG') {
        out.push({ el: child, tag: 'IMG' });
        continue;
      }

      /**
       * 正文装在表单控件里（老式 galgame 站的 TEXTAREA 写法）。
       * 它没有子节点、也不能往里插东西，所以整块当一个段落，
       * 译文由 prepare() 挂到它后面。文字要读 value。
       */
      if (VALUE_TEXT_TAGS.has(tag)) {
        if (textOfElement(child)) out.push({ el: child, tag });
        continue;
      }

      // 布局容器（table/tr/td/form…）：只往下钻，自己绝不当段落
      if (NEVER_SEGMENT_TAGS.has(tag)) {
        walk(child);
        continue;
      }

      if (child.querySelector(':is(' + STRUCTURE_SEL + '):not([data-myread-tr])')) {
        walk(child);
        continue;
      }

      if (BLOCK_TAGS.has(tag)) {
        considerBlock(child, tag);
        continue;
      }

      // 行内元素直接挂在容器下：攒成一个「段」用它的父节点代替不好办，
      // 这里把它自己当一个块（它没有块级子节点）
      considerBlock(child, 'SPAN');
    }

  };

  /** 把一个叶子块收进段落表；必要时先按 <BR> 拆成多行 */
  function considerBlock(el, tag) {
    /**
     * 已经按 <BR> 拆过行的容器：必须把拆出来的每行当独立段落，
     * 绝不能再把外层容器整个当一段 —— 否则第二次调用（换章、切模式、
     * 重新准备）时外层容器会被标成段落，切「译文」模式就把整块（含插图）藏掉。
     * 这一条保证 collectBlockNodes 是幂等的。
     */
    const split = el.hasAttribute('data-myread-split') ? el : el.querySelector('[data-myread-split]');
    if (split) {
      const lines = [...split.querySelectorAll(':scope > [data-myread-line]')];
      if (lines.length) {
        for (const line of lines) {
          if (textOfElement(line)) out.push({ el: line, tag: 'SPAN' });
        }
        return;
      }
    }

    const text = textOfElement(el);
    // 纯图片块（图注为空也算）也要保留：翻译时跳过，但段号要占位，否则对不齐
    if (!text && !hasImage(el)) return;
    if (isControlBlock(el)) return; // 翻页按钮条不算正文

    // 长文用 <BR> 分行（旧式页面常见）：拆成多段，否则整页被当成一段，
    // 模型一次要翻几千字，容易漏译，译文也会挤成一坨
    if (shouldSplitByBreak(el, text)) {
      // 旧书常用 <div><font>…<br>…</font></div>。只下钻整段唯一的内层容器。
      let owner = el;
      while (owner.childElementCount === 1 && textOfElement(owner.firstElementChild) === text) {
        owner = owner.firstElementChild;
      }
      const lines = splitByBreak(owner);
      if (lines && lines.length >= 2) {
        for (const line of lines) out.push({ el: line, tag: 'SPAN' });
        return;
      }
    }

    out.push({ el, tag });
  }

  walk(container);

  return out;
}

/** 含块级子元素的选择器，用来判断「这一块是纯文字还是已经分好段了」 */
const BLOCK_SEL = [
  'p', 'div', 'section', 'article', 'li', 'ul', 'ol', 'dl', 'dt', 'dd',
  'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'figure',
].join(',');

/**
 * 要不要按 <BR> 拆行？
 *
 * 条件刻意保守 —— 只在「一大坨纯文字靠 <BR> 硬分行」时才拆：
 *   - 不含图片/视频（拆了会把图挤散）
 *   - 不含块级子元素（说明本来就已经分好段了）
 *   - 至少 3 个 <BR>，总长 ≥ 100 视觉长度（短句、对话不拆）
 *   - 拆出来至少 2 行、且平均行长 ≥ 10（确认是分行而不是零散换行）
 */
function shouldSplitByBreak(el, text) {
  if (el.tagName === 'PRE') return false;
  if (el.hasAttribute('data-myread-split')) return false;
  if (el.querySelector('img, picture, video, iframe')) return false;
  if (el.querySelector(BLOCK_SEL)) return false;

  const brs = el.querySelectorAll('br').length;
  if (brs < 3) return false;
  if (visualLength(text) < 100) return false;

  return true;
}

/**
 * 把 <BR> 分隔的每一行包成独立的 span，让它们各自成为一个段落。
 * 原 <BR> 打上 data-myread-br，由样式隐藏（每行已是块级，留着 BR 会多出空行）。
 */
function splitByBreak(el) {
  if (el.querySelectorAll(':scope > br').length < 3) return [];
  // 单行加装饰性空行不应改变 DOM，否则下一次识别会把整块误当成已拆分的多行。
  let count = 0;
  let hasText = false;
  for (const node of el.childNodes) {
    if (node.nodeName === 'BR') {
      hasText = false;
    } else if (!hasText && (node.nodeType === 3 ? node.nodeValue.trim() : node.nodeType === 1 && textOfElement(node))) {
      count += 1;
      hasText = true;
      if (count === 2) break;
    }
  }
  if (count < 2) return [];
  el.setAttribute('data-myread-split', '1');
  const doc = el.ownerDocument;
  const lines = [];
  let cur = null;

  for (const node of [...el.childNodes]) {
    if (node.nodeType === 1 && node.matches(SKIP_SEL)) continue;
    if (node.nodeType === 1 && node.tagName === 'BR') {
      cur = null; // 下一段从这里重新开始
      node.setAttribute('data-myread-br', '1');
      continue;
    }
    if (node.nodeType === 3 && !node.nodeValue.trim()) {
      // 纯空白：如果还没开始新行，直接丢掉（避免造出空段）
      if (!cur) {
        node.parentNode.removeChild(node);
        continue;
      }
    }
    if (!cur) {
      cur = doc.createElement('span');
      cur.setAttribute('data-myread-line', '1');
      el.insertBefore(cur, node);
      lines.push(cur);
    }
    cur.append(node);
  }

  return lines.filter((s) => textOfElement(s));
}

// Chromium 把 text/plain 的整章放进一个 PRE。用 textContent 读取，保留尖括号等字面量。
function splitPlainText(doc) {
  const pre = doc.body.querySelector(':scope > pre');
  if (!pre || pre.hasAttribute('data-myread-split')) return;
  if (doc.contentType !== 'text/plain' && !pre.hasAttribute('data-myread-plain')) return;
  const fragment = doc.createDocumentFragment();
  for (const text of pre.textContent.split(/\r\n?|\n/)) {
    if (!text.trim()) {
      fragment.append('\n');
      continue;
    }
    const line = doc.createElement('span');
    line.setAttribute('data-myread-line', '1');
    line.textContent = text;
    fragment.append(line);
  }
  pre.replaceChildren(fragment);
  pre.setAttribute('data-myread-split', '1');
}

/** 取章节标题 */
export function pickTitle(doc) {
  const h1 = doc.querySelector('h1');
  if (h1) {
    const t = textOfElement(h1);
    if (t && t.length < 120) return t;
  }
  const title = doc.querySelector('title');
  if (title) {
    const t = textOfElement(title);
    if (t) return t.split(/[|｜\-–—:：]/)[0].trim();
  }
  const h2 = doc.querySelector('h2');
  if (h2) {
    const t = textOfElement(h2);
    if (t && t.length < 120) return t;
  }
  return '';
}

/**
 * 一步到位：文档 → 段落数组。
 * 每项带 el（DOM 节点），方便浏览模式直接操作；extract 再用它序列化出 HTML。
 *
 * 标题去重放在这里做，不放在调用方 —— 浏览模式和纯阅读模式必须拿到**完全一样**的段号，
 * 否则同一份译文会在两种模式下错位一段。
 */
export function collectSegments(doc, { scrubFirst = true } = {}) {
  if (scrubFirst) scrub(doc);
  splitPlainText(doc);
  const { container, score } = chooseContainer(doc);
  const nodes = collectBlockNodes(container);
  const title = pickTitle(doc);

  let segments = nodes.map((n) => ({
    el: n.el,
    tag: n.tag,
    text: textOfElement(n.el),
  }));

  // 标题在正文里重复出现：去掉这一段，避免「章节名」出现两遍，也让两个模式对齐。
  // 但要把这个节点单独交出去 —— 浏览模式需要在「译文」模式里把它也藏掉，
  // 否则原样大标题会一直露着，看着就是「原文还在」。
  //
  // 注意 title 必须非空！踩过：这类老页面没有 h1/h2、<TITLE> 也是空的，
  // pickTitle 返回 ''，而图片段的 textOfElement 也是 ''，'' === '' 成立，
  // 于是第一张插图被当成「章节标题」，切译文模式就被藏掉了 —— 表现是图片消失。
  let titleEl = null;
  if (
    title &&
    segments.length > 1 &&
    segments[0].text === title &&
    segments[0].tag !== 'IMG' && !hasImage(segments[0].el)
  ) {
    titleEl = segments[0].el;
    segments = segments.slice(1);
  }

  return {
    container,
    score,
    title,
    titleEl,
    segments: segments.map((s, i) => ({ ...s, i })),
  };
}
