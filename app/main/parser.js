'use strict';
// 书目录解析：从 index.html 抓元数据（标题/作者/封面）与章节表。
// 主进程不做 DOM，用「先剔除噪声再正则」的方式抓 <a>，对脏 HTML 足够稳；
// 正文提取需要真实 DOM，交给渲染进程（见 renderer/js/extract.js）。

const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const fs = require('./fs-service');
const P = require('./paths');

const RE_COMMENT = /<!--[\s\S]*?-->/g;
const RE_SCRIPT = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
const RE_STYLE = /<style\b[^>]*>[\s\S]*?<\/style\s*>/gi;
const RE_ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
const RE_IMG = /<img\b([^>]*)>/gi;
const RE_HEAD = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i;

/** 能当章节的扩展名 */
const CHAPTER_EXT = new Set(['.html', '.htm', '.xhtml', '.shtml', '.txt', '.md']);

/** 常见目录页文件名（index.html 只是封面时用） */
const TOC_CANDIDATES = ['toc.html', 'toc.htm', 'contents.html', 'menu.html', 'index.html', '目录.html'];

function stripNoise(html) {
  return html.replace(RE_COMMENT, '').replace(RE_SCRIPT, '').replace(RE_STYLE, '');
}

/** HTML 实体解码（够用版：命名 + 十进制 + 十六进制） */
function decodeEntities(input) {
  if (!input || input.indexOf('&') === -1) return input;
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    hellip: '…',
    mdash: '—',
    ndash: '–',
    times: '×',
    middot: '·',
    ldquo: '“',
    rdquo: '”',
    lsquo: '‘',
    rsquo: '’',
  };
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    const v = named[body.toLowerCase()];
    return v === undefined ? whole : v;
  });
}

/** 去掉所有标签，收成一行纯文本。注意保留全角空格（U+3000）—— 日文标题里的它是排版信息。 */
function textOf(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ' '))
    .replace(/\u00a0/g, ' ')
    .replace(/[\t\n\r\f\v]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** 取某个属性的值（兼容双引号/单引号/无引号） */
function attrValue(attrString, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const m = attrString.match(re);
  if (!m) return null;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

/** 从 head 里读 meta */
function metaContent(head, key, byProperty = true) {
  const re = new RegExp(
    `<meta\\b[^>]*${byProperty ? 'property' : 'name'}\\s*=\\s*["']${key}["'][^>]*>`,
    'i'
  );
  const tag = head.match(re) || head.match(new RegExp(`<meta\\b[^>]*${key}[^>]*>`, 'i'));
  if (!tag) return null;
  return attrValue(tag[0], 'content');
}

/**
 * 把一个 href 解析成书目录内的绝对路径。
 * 返回 { abs, rel, ext } 或 null（外链/锚点/越界/非章节文件）
 */
function resolveLocal(href, baseUrl, rootDir) {
  if (!href) return null;
  const raw = href.trim();
  if (!raw || raw.startsWith('#')) return null;
  if (/^(javascript|mailto|tel|data):/i.test(raw)) return null;
  if (/^https?:/i.test(raw)) return null; // 外链不可能是本地章节

  let url;
  try {
    url = new URL(raw, baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'file:') return null;

  let abs;
  try {
    abs = fileURLToPath(url);
  } catch {
    return null;
  }
  const ext = path.extname(abs).toLowerCase();
  if (!CHAPTER_EXT.has(ext)) return null;
  if (!fs.isInside(rootDir, abs)) return null;
  if (abs === fileURLToPath(baseUrl)) return null; // 指回 index 自己

  return { abs, rel: path.relative(rootDir, abs).split(path.sep).join('/'), ext };
}

/** 抓所有 <a>，返回 [{abs, rel, text}] */
function collectAnchors(html, baseUrl, rootDir) {
  const clean = stripNoise(html);
  const out = [];
  const seen = new Set();
  RE_ANCHOR.lastIndex = 0;
  let m;
  while ((m = RE_ANCHOR.exec(clean)) !== null) {
    const attrs = m[1] || '';
    const href = attrValue(attrs, 'href');
    const target = resolveLocal(href, baseUrl, rootDir);
    if (!target) continue;
    const key = target.abs.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...target, text: textOf(m[2] || '') });
  }
  return out;
}

/** 抓图片（用于封面兜底） */
function collectImages(html, baseUrl, rootDir) {
  const clean = stripNoise(html);
  const out = [];
  RE_IMG.lastIndex = 0;
  let m;
  while ((m = RE_IMG.exec(clean)) !== null) {
    const src = attrValue(m[1] || '', 'src');
    if (!src) continue;
    try {
      const url = new URL(src, baseUrl);
      if (url.protocol !== 'file:') continue;
      const abs = fileURLToPath(url);
      if (!fs.isInside(rootDir, abs)) continue;
      out.push({ rel: path.relative(rootDir, abs).split(path.sep).join('/'), abs });
    } catch {
      /* 忽略坏 src */
    }
  }
  return out;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** 从字符串里抽出第一段数字，用于判断章节顺序 */
function firstNumber(s) {
  const m = String(s).match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * 判断「在页面里出现的顺序」是否已经是章节顺序。
 * 规则：能取到数字的条目，其数字序列如果整体递增，就认为页面顺序可信。
 */
function looksOrdered(items) {
  const nums = items.map((it) => firstNumber(it.text) ?? firstNumber(it.rel)).filter((n) => n !== null);
  if (nums.length < 3) return true;
  let asc = 0;
  for (let i = 1; i < nums.length; i += 1) if (nums[i] >= nums[i - 1]) asc += 1;
  return asc / (nums.length - 1) >= 0.9;
}

/** 读一个 HTML 文件的 head 与正文，拿到标题/作者/封面候选 */
async function readPageMeta(file) {
  const html = await fs.readText(file);
  const headMatch = html.match(RE_HEAD);
  const head = headMatch ? headMatch[1] : html.slice(0, 8192);

  let title = metaContent(head, 'og:title') || '';
  if (!title) {
    const tm = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
    if (tm) title = textOf(tm[1]);
  }
  if (!title) {
    const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i);
    if (h1) title = textOf(h1[1]);
  }

  let author = metaContent(head, 'author', false) || metaContent(head, 'book:author') || '';
  if (!author) {
    const plain = textOf(stripNoise(html).replace(/<(p|div|br|li|h[1-6])\b[^>]*>/gi, '\n'));
    const am =
      plain.match(/(?:作者|著者|作者名)\s*[:：]\s*([^\n]{1,40})/) ||
      plain.match(/(?:Author|by)\s*[:：]\s*([^\n]{1,40})/i);
    if (am) author = am[1].trim();
  }

  // 封面：og:image 优先，其次页面里第一张够大的图
  let cover = null;
  const ogImage = metaContent(head, 'og:image');
  const baseUrl = pathToFileURL(file);
  const rootDir = path.dirname(file);
  if (ogImage) {
    const r = resolveImage(ogImage, baseUrl, rootDir);
    if (r) cover = r;
  }
  if (!cover) {
    const imgs = collectImages(html, baseUrl, rootDir);
    if (imgs.length) cover = imgs[0].rel;
  }

  return { html, title: title.trim(), author: author.trim(), cover };
}

function resolveImage(src, baseUrl, rootDir) {
  try {
    const url = new URL(src, baseUrl);
    if (url.protocol !== 'file:') return null;
    const abs = fileURLToPath(url);
    if (!fs.isInside(rootDir, abs)) return null;
    return path.relative(rootDir, abs).split(path.sep).join('/');
  } catch {
    return null;
  }
}

/**
 * 扫描书目录，产出完整书目信息。
 * @param {string} dir 书目录绝对路径
 * @param {string[]} [htmlFiles] 目录下的 html 文件列表（可选，性能优化）
 */
async function scanBook(dir, htmlFiles) {
  const rootDir = path.resolve(dir);
  // 入口页不止 index.html 一种叫法：老式 galgame 站常用 index.htm，
  // Windows 上还可能是 Index.HTML。只认 index.html 会让这类书走兜底扫描。
  const entryAbs = pickEntryFile(rootDir);
  const entryFile = entryAbs;
  const entryName = entryFile ? path.basename(entryFile) : null;

  if (!entryFile) {
    // 没有入口页：直接把目录下的 html 当章节
    const files = htmlFiles && htmlFiles.length ? htmlFiles : await listHtmlFiles(rootDir);
    if (!files.length) {
      throw new Error('这个目录里既没有 index.html，也没有其他 HTML 文件，可能不是一本书的目录。');
    }
    const chapters = files
      .slice()
      .sort((a, b) => collator.compare(path.basename(a), path.basename(b)))
      .map((abs, i) => ({
        i,
        href: path.relative(rootDir, abs).split(path.sep).join('/'),
        title: path.basename(abs, path.extname(abs)),
      }));
    const meta = await readPageMeta(files[0]).catch(() => ({ title: '', author: '', cover: null }));
    return {
      dir: rootDir,
      title: meta.title || path.basename(rootDir),
      author: meta.author || '',
      coverRel: meta.cover || null,
      chapters,
      entryRel: chapters[0]?.href || null,
      entryIndex: 0,
      note: '未找到 index.html，已按文件名顺序列出 HTML',
    };
  }

  const meta = await readPageMeta(entryFile);
  const baseUrl = pathToFileURL(entryFile);
  let anchors = collectAnchors(meta.html, baseUrl, rootDir);

  // index.html 里链接太少 → 可能是封面页，去找目录页
  if (anchors.length < 3) {
    for (const name of TOC_CANDIDATES) {
      const candidate = path.join(rootDir, name);
      if (!fs.pathExists(candidate) || candidate === entryFile) continue;
      const html = await fs.readText(candidate).catch(() => null);
      if (!html) continue;
      const found = collectAnchors(html, pathToFileURL(candidate), rootDir);
      if (found.length >= 3) {
        anchors = found;
        break;
      }
    }
  }

  // 还是太少 → 扫目录里的 html 文件兜底
  let note = '';
  if (anchors.length < 3) {
    const files = htmlFiles && htmlFiles.length ? htmlFiles : await listHtmlFiles(rootDir);
    const list = files
      .filter((abs) => abs !== entryFile)
      .sort((a, b) => collator.compare(path.basename(a), path.basename(b)));
    if (list.length >= 1) {
      anchors = list.map((abs) => ({
        abs,
        rel: path.relative(rootDir, abs).split(path.sep).join('/'),
        text: path.basename(abs, path.extname(abs)),
      }));
      note = '目录链接不足，已按文件名顺序扫描 HTML';
    }
  }

  // 有些书只有一个 index.html，入口本身就是全文。

  // 页面顺序可信就用页面顺序，否则按文件名自然排序
  const ordered = looksOrdered(anchors);
  const list = ordered
    ? anchors
    : anchors.slice().sort((a, b) => collator.compare(a.text || a.rel, b.text || b.rel));

  const chapters = list.map((a, i) => ({
    i,
    href: a.rel,
    title: a.text || path.basename(a.rel, path.extname(a.rel)),
  }));

  /**
   * 把入口页放进章节表的最前面（作为第 0 章）。
   *
   * 为什么这么做：以前 index 只是目录页，不进章节表，于是「打开书」直接跳到第 1 章正文，
   * 读者看不到书名页/封面/目录。现在 index 就是第 0 章，导入后打开天然落在它上面。
   *
   * 索引从第一次导入起就固定，不会后来插入导致译文错位。
   */
  const finalChapters = withEntryChapter(chapters, entryName, meta.title);

  return {
    dir: rootDir,
    title: meta.title || path.basename(rootDir),
    author: meta.author || '',
    coverRel: meta.cover || null,
    chapters: finalChapters,
    entryRel: entryName,
    entryIndex: entryName ? 0 : -1,
    note,
  };
}

/**
 * 保证入口页在章节表第 0 位。
 * 如果入口页本来就在表里（兜底扫描会扫到），就把它挪到最前面。
 */
function withEntryChapter(chapters, entryName, bookTitle) {
  if (!entryName) return chapters;
  const target = String(entryName).toLowerCase();
  const idx = chapters.findIndex((c) => String(c.href || '').toLowerCase() === target);

  const entry = idx >= 0
    ? { ...chapters[idx], entry: true }
    : { i: 0, href: entryName, title: bookTitle || '目录', entry: true };

  const rest = chapters.filter((_, i) => i !== idx);
  return [entry, ...rest].map((c, i) => ({ ...c, i }));
}

/** 入口页候选文件名（按优先级） */
const ENTRY_NAMES = [
  'index.html', 'index.htm', 'index.xhtml', 'index.shtml',
  'default.html', 'default.htm',
  'main.html', 'main.htm',
  'top.html', 'top.htm',
];

/** 在目录里找一个入口页（大小写不敏感） */
function pickEntryFile(rootDir) {
  for (const name of ENTRY_NAMES) {
    const abs = path.join(rootDir, name);
    if (fs.pathExists(abs)) return abs;
  }
  // 兜底：大小写不敏感地扫一遍（Windows 上常见 Index.HTML）
  try {
    const entries = require('node:fs').readdirSync(rootDir, { withFileTypes: true });
    const hit = entries.find(
      (e) => e.isFile() && ENTRY_NAMES.includes(e.name.toLowerCase())
    );
    if (hit) return path.join(rootDir, hit.name);
  } catch {
    /* 读不到就算了 */
  }
  return null;
}

async function listHtmlFiles(dir) {
  const out = [];
  const walk = async (current, depth) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = await fs.fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const abs = path.join(current, ent.name);
      if (ent.isDirectory()) {
        // 绝不能扫进 MyRead 自己生成的目录：
        // 译文/*.md 会被当成章节，结果「打开一章」打开的是自己的译文文件。
        if (ent.name === P.TRANSLATION_DIR || ent.name === P.PRIVATE_DIR) continue;
        await walk(abs, depth + 1);
      } else if (CHAPTER_EXT.has(path.extname(ent.name).toLowerCase())) {
        out.push(abs);
      }
    }
  };
  await walk(dir, 0);
  return out;
}

/** 从书名生成一个稳定的封面色（用于没有封面的书） */
function colorForTitle(title) {
  const palette = ['#5b6b8c', '#8c6b5b', '#5b8c72', '#7a5b8c', '#8c5b6b', '#5b7f8c', '#8c7a5b', '#6b5b8c'];
  let h = 0;
  for (const ch of String(title)) h = (h * 31 + ch.codePointAt(0)) % 100000;
  return palette[h % palette.length];
}

module.exports = {
  scanBook,
  readPageMeta,
  listHtmlFiles,
  CHAPTER_EXT,
  colorForTitle,
  textOf,
  decodeEntities,
};
