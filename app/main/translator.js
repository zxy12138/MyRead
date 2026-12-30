'use strict';
/**
 * 翻译流水线：分块 → 并发流式请求 → 逐段回调 → 落盘成明文 Markdown。
 *
 * 落盘位置（用户要求「能直接看到明文」）：
 *   <书目录>/译文/0001　第一章 夜の鐘.md
 * 对位校验（系统用，不给人看）：
 *   <书目录>/.myread/map/0001.json   —— 每段的原文 hash
 *
 * Markdown 的规则很简单：**一个空行 = 一段**，第 N 个非空块对应原文第 N 段。
 * 为了不被模型返回的空行打乱，写入前会把段内换行压成空格，保证「一段一行」。
 */

const path = require('node:path');
const fs = require('./fs-service');
const P = require('./paths');
const llm = require('./llm-client');

/** 译文目录 */
const translationDir = (bookDir) => path.join(bookDir, P.TRANSLATION_DIR);
const mapDir = (bookDir) => path.join(bookDir, P.PRIVATE_DIR, 'map');

/** Windows 文件名里不能出现的字符 */
function safeName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/** 章节 → 译文文件名，形如 0001　第一章 夜の鐘.md */
function translationFile(bookDir, chapterIndex, chapterTitle) {
  const num = String(chapterIndex + 1).padStart(4, '0');
  const name = safeName(chapterTitle) || `章节${num}`;
  return path.join(translationDir(bookDir), `${num}　${name}.md`);
}

const mapFile = (bookDir, chapterIndex) =>
  path.join(mapDir(bookDir), `${String(chapterIndex + 1).padStart(4, '0')}.json`);

/** 段落的短 hash，用来判断译文还对不对得上原文 */
const segHash = (text) => fs.sha1(String(text || '').trim()).slice(0, 10);

/* ------------------------------ 分块 ------------------------------ */

/**
 * 把段落切成若干块。块太大模型容易漏段，太小则浪费调用。
 * 单段超长时独占一块，交给 translateBlock 按句切分。
 */
function chunkSegments(segments, { maxChars = 1800, maxSegs = 12 } = {}) {
  const chunks = [];
  let current = [];
  let chars = 0;

  for (const seg of segments) {
    const len = seg.text.length;
    const wouldOverflow = current.length >= maxSegs || (chars + len > maxChars && current.length > 0);

    if (wouldOverflow) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(seg);
    chars += len;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

// 超长文本框、PRE 和没有换段的章节仍然只占一个段号。按句末或换行拆请求，
// 不在 UTF-16 代理对中间切开。保存时必须等所有部分都完整返回。
function splitLongText(text, limit) {
  const parts = [];
  let start = 0;
  while (text.length - start > limit) {
    const candidate = text.slice(start, start + limit);
    const end = Math.max(...['\n', '。', '！', '？', '…', '.', '?', '!', ' '].map((s) => candidate.lastIndexOf(s)));
    let size = end >= limit / 2 ? end + 1 : limit;
    if (/[\uD800-\uDBFF]/.test(candidate[size - 1])) size--;
    parts.push(text.slice(start, start + size));
    start += size;
  }
  parts.push(text.slice(start));
  return parts.filter((s) => s.trim());
}

/* ------------------------------ 提示词 ------------------------------ */

/** 内置系统提示词。用户可以在设置里用自定义提示词整个换掉它 */
const SYSTEM_PROMPT = (targetLang, glossary) => {
  const terms =
    glossary && Object.keys(glossary).length
      ? `\n【术语表】这些词必须按给定的译法翻译，不要自创：\n${Object.entries(glossary)
          .map(([k, v]) => `${k} → ${v}`)
          .join('\n')}\n`
      : '';

  return `你是资深文学译者，擅长把${targetLang === '简体中文' ? '日文、英文等外文' : '外文'}小说译成${targetLang}。

任务：把用户给出的编号段落翻译成${targetLang}。

硬性要求：
1. 严格按编号一一对应：不合并、不拆分、不增删、不调换顺序。
2. 每个编号的输出格式必须是「单独一行 @@编号@@，紧接着译文」，例如：
@@1@@
她走下石阶，雨已经停了。
@@3@@
第三个编号是 3，就写 3，不要自己重新编号。
3. 译文必须是完整通顺的${targetLang}，忠实原意，不要省略、不要概括、不要加译注。
4. 保留原文的语气与叙事节奏。对话要像人说话，不要翻成书面报告。
5. 人名、地名、专有名词在整本书里保持一致。${terms}
6. 只输出 @@编号@@ 与译文。不要输出解释、不要输出 markdown 代码块、不要写序号说明。

注意：段落是按编号给的，可能跳号（跳过的段落已经翻好了），这不是错误，照原编号输出即可。`;
};

/** 内置提示词原文，设置页展示用 */
const BUILTIN_PROMPT = (targetLang = '简体中文', glossary = null) => SYSTEM_PROMPT(targetLang, glossary);

/**
 * 实际用哪份提示词：用户填了就用用户的。
 * 用户在自定义提示词里可以用 {{targetLang}} 占位，会被替换成目标语言。
 */
function resolveSystemPrompt({ customPrompt, targetLang, glossary }) {
  const custom = String(customPrompt || '').trim();
  if (!custom) return SYSTEM_PROMPT(targetLang, glossary);

  let out = custom.replace(/\{\{\s*targetLang\s*\}\}/g, targetLang);

  // 用户提到术语表但没自己写内容时，自动附在后面，免得他手抄
  if (glossary && Object.keys(glossary).length && /\{\{\s*glossary\s*\}\}/i.test(out)) {
    out = out.replace(
      /\{\{\s*glossary\s*\}\}/gi,
      Object.entries(glossary)
        .map(([k, v]) => `${k} → ${v}`)
        .join('\n')
    );
  }
  return out;
}

function buildUserMessage(chunk) {
  return chunk.map((s) => `@@${s.i}@@\n${s.text}`).join('\n\n');
}

/* --------------------------- 流式解析 --------------------------- */

const MARKER = /@@\s*(\d+)\s*@@/g;

/**
 * 从累积文本里解析出各段译文。
 * 返回 Map<i, { text, complete }>；最后一段通常是「还没写完」的状态。
 */
function parseMarked(fullText) {
  const out = new Map();
  if (!fullText) return out;

  const marks = [];
  MARKER.lastIndex = 0;
  let m;
  while ((m = MARKER.exec(fullText)) !== null) {
    marks.push({ i: Number(m[1]), start: m.index, end: m.index + m[0].length });
  }
  if (!marks.length) return out;

  for (let k = 0; k < marks.length; k += 1) {
    const cur = marks[k];
    const next = marks[k + 1];
    const raw = fullText.slice(cur.end, next ? next.start : fullText.length);
    const text = cleanSegment(raw);
    // 重复编号时保留首个非空段，后面的重复或残句不能覆盖它。
    if (!out.get(cur.i)?.text) out.set(cur.i, { text, complete: Boolean(next) });
  }
  return out;
}

/** 清掉模型爱加的多余装饰 */
function cleanSegment(raw) {
  return String(raw || '')
    .replace(/^\s*```[a-z]*\s*/i, '')
    .replace(/```\s*$/g, '')
    .replace(/^\s*[-*]\s+/, '')
    .replace(/^\s*译文\s*[:：]\s*/, '')
    .replace(/\r/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** 兜底：模型不按标记来，直接吐了 JSON 或者纯文本时尽力抢救 */
function salvage(fullText) {
  const out = new Map();

  // 1. 尝试 JSON
  const jsonStart = fullText.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const obj = JSON.parse(fullText.slice(jsonStart, fullText.lastIndexOf('}') + 1));
      const arr = obj?.segs || obj?.segments || obj?.data;
      if (Array.isArray(arr)) {
        for (const item of arr) {
          const id = item?.i ?? item?.index ?? item?.id;
          const t = item?.t ?? item?.text ?? item?.translation;
          if (!/^\d+$/.test(String(id)) || typeof t !== 'string' || !t.trim()) continue;
          const i = Number(id);
          if (!out.has(i)) out.set(i, { text: t.trim(), complete: true });
        }
        if (out.size) return out;
      }
    } catch {
      /* 不是 JSON，继续 */
    }
  }

  // 2. 尝试「1. xxx」这种行首编号
  const lines = fullText.split('\n');
  let curIdx = null;
  let buf = [];
  const flush = () => {
    if (curIdx !== null && buf.length && !out.has(curIdx)) {
      out.set(curIdx, { text: cleanSegment(buf.join(' ')), complete: true });
    }
    buf = [];
  };
  for (const line of lines) {
    const m = line.match(/^\s*(?:第)?\s*(\d+)\s*[.、)．]\s*(.+)$/);
    if (m) {
      flush();
      curIdx = Number(m[1]);
      buf = [m[2]];
    } else if (curIdx !== null && line.trim()) {
      buf.push(line.trim());
    }
  }
  flush();

  return out;
}

function parseReply(fullText, chunk) {
  const marked = parseMarked(fullText);
  const parsed = marked.size ? marked : salvage(fullText);
  // 所有格式统一按本次请求筛选。编造的编号或空串均不算已译。
  const valid = new Set(chunk.map((s) => s.i));
  for (const [i, item] of parsed) {
    if (!valid.has(i) || !item.text) parsed.delete(i);
  }
  return parsed;
}

/* ---------------------------- 读 / 写 ---------------------------- */

/** 空段的占位符。
 *
 * 为什么必须有：Markdown 靠空行分段，而「纯图片段」「翻译失败的段」没有文字。
 * 如果直接写空行，读回来时连续空行会被合并成一个分隔，导致后面所有段号前移一位，
 * 译文就整体错位了。用一条 HTML 注释占住位置，人看着不碍事，程序能精确还原。
 */
const EMPTY_MARK = '<!--empty-->';

// 重扫时以相对路径为准，译文与对位表一起移动。目标有无关文件时停止，
// 避免 Windows rename 隐式覆盖已有译文。只处理自己的带章节标记的文件。
async function realignTranslations(bookDir, chapters) {
  const byPath = new Map(chapters.map((ch, i) => [ch.href, i]));
  const moves = [];
  let moved = 0;
  let orphan = 0;
  for (const dir of [translationDir(bookDir), mapDir(bookDir)]) {
    if (!fs.pathExists(dir)) continue;
    const isMap = dir === mapDir(bookDir);
    for (const name of await fs.fs.readdir(dir)) {
      if (!(isMap ? /^\d+\.json$/ : /^\d+　.*\.md$/).test(name)) continue;
      const from = path.join(dir, name);
      const href = isMap
        ? (await fs.readJson(from))?.chapter
        : parseMarkdown(await fs.readText(from)).meta.chapter;
      if (!href) continue;
      const idx = byPath.get(href);
      if (idx == null) {
        if (!isMap) orphan++;
        continue;
      }
      const to = isMap ? mapFile(bookDir, idx) : translationFile(bookDir, idx, chapters[idx].title);
      if (from === to) continue;
      moves.push({ from, to, tmp: `${from}.${require('node:crypto').randomUUID()}.move` });
      if (!isMap) moved++;
    }
  }

  const sources = new Set(moves.map((m) => m.from.toLowerCase()));
  const targets = new Set();
  for (const { to } of moves) {
    const key = to.toLowerCase();
    if (targets.has(key) || (fs.pathExists(to) && !sources.has(key))) {
      throw new Error(`重排目标已有其他译文，已保留原文件：${to}`);
    }
    targets.add(key);
  }
  try {
    for (const m of moves) {
      await fs.fs.rename(m.from, m.tmp);
      m.staged = true;
    }
    for (const m of moves) {
      await fs.fs.rename(m.tmp, m.to);
      m.moved = true;
    }
  } catch (err) {
    for (const m of moves) if (m.moved) await fs.fs.rename(m.to, m.tmp);
    for (const m of moves) if (m.staged) await fs.fs.rename(m.tmp, m.from);
    throw err;
  }
  return { moved, orphan };
}

// 读者在后台翻译时可以随时切回本章，避免读到跨两次保存的正文和对位表。
const chapterLock = (book, index) => 'chapter:' + mapFile(book.dir, index);

/** 把 Map<i,text> 写成明文 Markdown */
async function writeChapterTranslation(book, chapterIndex, chapterTitle, segTexts, meta = {}) {
  const dir = translationDir(book.dir);
  await fs.ensureDir(dir);

  let total = meta.totalSegments || 0;
  for (const i of segTexts.keys()) total = Math.max(total, i + 1);
  const lines = [];
  const hashes = [];

  for (let i = 0; i < total; i += 1) {
    const text = segTexts.get(i);
    const srcText = meta.sources?.[i] ?? '';
    hashes.push(srcText ? segHash(srcText) : '');
    // 一段一行，段内换行压成空格 —— 「一空行 = 一段」的规则不能被内容打乱
    lines.push(text ? String(text).replace(/\s*\n\s*/g, ' ').trim() : EMPTY_MARK);
  }

  const layout = fs.sha1(JSON.stringify(hashes));
  const front = [
    '---',
    `layout: ${layout}`,
    `chapter: ${meta.chapterHref || ''}`,
    `title: ${JSON.stringify(chapterTitle || '')}`,
    `model: ${meta.model || ''}`,
    `updated: ${new Date().toISOString()}`,
    `segments: ${total}`,
    `translated: ${segTexts.size}`,
    '---',
    '',
  ].join('\n');

  const body = lines.join('\n\n');
  const file = translationFile(book.dir, chapterIndex, chapterTitle);
  const indexFile = mapFile(book.dir, chapterIndex);
  const raw = `${front}${body}\n`;

  return fs.serialize(chapterLock(book, chapterIndex), async () => {
    const current = fs.pathExists(file) ? await fs.readText(file) : null;
    if (meta.expected !== undefined && (current == null ? null : fs.sha1(current)) !== meta.expected) {
      throw new Error('译文文件已被修改，为保护外部编辑，请重新打开本章');
    }
    // 先准备新对位表。写正文失败时，旧正文仍可按原布局读取。
    const old = await fs.readJson(indexFile);
    if (old?.layout !== layout || old?.chapter !== meta.chapterHref || !Array.isArray(old?.hashes)) {
      const diskLayout = current ? parseMarkdown(current).meta.layout || '' : '';
      const base = (old?.layout || '') === diskLayout ? old : old?.previous;
      const previous = old?.chapter === meta.chapterHref && Array.isArray(base?.hashes)
        ? { layout: base.layout || '', hashes: base.hashes } : null;
      await fs.writeJsonAtomic(indexFile, {
        chapter: meta.chapterHref || '', title: chapterTitle || '', updated: Date.now(),
        layout, hashes, previous,
      });
    }
    await fs.writeTextAtomic(file, raw, 'utf8');
    return { file, count: segTexts.size, total, signature: fs.sha1(raw) };
  });
}

function parseMarkdown(raw) {
  let body = raw.replace(/\r\n?/g, '\n');
  const meta = {};
  const header = body.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (header) {
    for (const line of header[1].split('\n')) {
      const m = line.match(/^([\w-]+):\s*(.*)$/);
      if (!m) continue;
      let value = m[2].trim();
      if (value.startsWith('"') && value.endsWith('"')) {
        try { value = JSON.parse(value); } catch { /* 手动编辑的普通文本 */ }
      }
      meta[m[1]] = value;
    }
    body = body.slice(header[0].length);
  }

  const segs = new Map();
  body.trim().split(/\n(?:[ \t]*\n)+/).forEach((block, i) => {
    const value = block.trim();
    if (value && value !== EMPTY_MARK) segs.set(i, value.replace(/\n/g, ' '));
  });
  return { segs, meta };
}

async function readChapterTranslation(book, chapterIndex, chapterTitle) {
  const file = translationFile(book.dir, chapterIndex, chapterTitle);
  if (!fs.pathExists(file)) return { segs: new Map(), file: null, meta: null, signature: null };

  const raw = await fs.readText(file);
  const parsed = parseMarkdown(raw);
  const href = book.chapters?.[chapterIndex]?.href;
  if (href && parsed.meta.chapter && href !== parsed.meta.chapter) {
    throw new Error('译文文件属于其他章节，请重新扫描书目录后再试');
  }
  return { ...parsed, file, signature: fs.sha1(raw) };
}

/* ---------------------------- 主流程 ---------------------------- */

/**
 * 翻译一章。
 *
 * @param {object} book 书对象（至少要有 dir/title）
 * @param {number} chapterIndex
 * @param {string} chapterTitle
 * @param {string} chapterHref
 * @param {Array<{i:number,text:string}>} segments 待译段落（已过滤掉译过的）
 * @param {object} opts { baseUrl, apiKey, model, targetLang, chunkChars, concurrency, glossary, sources }
 * @param {(payload:object)=>void} onEvent 进度回调
 * @returns {Promise<{ok:boolean, translated:number, failed:number, errors:string[], usage:object}>}
 */
async function translateChapter(book, chapterIndex, chapterTitle, chapterHref, segments, opts, onEvent) {
  const {
    baseUrl,
    apiKey,
    model,
    targetLang = '简体中文',
    chunkChars = 1800,
    concurrency = 2,
    glossary = null,
    sources = [],
    totalSegments = 0,
    customPrompt = '',
    showReasoning = true,
  } = opts;

  if (!apiKey) throw new Error('还没填 API Key，先去设置里填上');
  if (!model) throw new Error('还没选模型');

  // 提示词只算一次，所有分块共用
  const systemPrompt = resolveSystemPrompt({ customPrompt, targetLang, glossary });

  const result = { ok: true, translated: 0, failed: 0, errors: [], usage: { prompt_tokens: 0, completion_tokens: 0 } };
  const collected = new Map();

  const limit = Math.max(512, Math.min(3500, Math.trunc(Number(chunkChars)) || 1800));
  const chunks = chunkSegments(segments, { maxChars: Math.min(limit, Number(chunkChars) || limit) });
  if (!chunks.length) {
    return { ...result, ok: true, nothingToDo: true };
  }

  // collected 仅统计本次请求。磁盘上总是「原有有效译文 + 本轮已经完成的段」，
  // 因此空响应、重试、停止和并发分块均不会把旧段写成空占位符。
  const existing = opts.existing || await translationStatus(book, chapterIndex, chapterTitle,
    sources.length ? sources.map((text, i) => ({ i, text })) : segments);
  const total = totalSegments || sources.length || segments.length;
  let expected = existing.signature;
  let doneChunks = 0;
  let saved = 0;
  let lastFlush = 0;
  let flushTimer = null;
  let queue = Promise.resolve();
  let saveError = null;
  let backupNeeded = existing.file && (existing.unmatched || opts.force);

  const flush = async (force = false) => {
    if (!force && Date.now() - lastFlush < 700) {
      if (!flushTimer) flushTimer = setTimeout(() => {
        flushTimer = null;
        void flush(true);
      }, 750);
      return;
    }
    lastFlush = Date.now();
    queue = queue.then(async () => {
      if (collected.size === saved) return;
      try {
        if (backupNeeded) {
          // 原文或分段规则发生变化，保留无法可靠对齐的旧译文，供人工找回。
          const backup = path.join(book.dir, P.PRIVATE_DIR, 'backups',
            `${String(chapterIndex + 1).padStart(4, '0')}-${expected}.md`);
          await fs.ensureDir(path.dirname(backup));
          if (!fs.pathExists(backup)) await fs.fs.copyFile(existing.file, backup);
          backupNeeded = false;
        }
        const count = collected.size;
        const merged = new Map(existing.segs);
        for (const [i, text] of collected) merged.set(i, text);
        const written = await writeChapterTranslation(book, chapterIndex, chapterTitle, merged, {
          chapterHref, model, sources, totalSegments: total, expected,
        });
        expected = written.signature;
        saved = count;
        saveError = null;
      } catch (err) {
        saveError = err;
      }
    });
    await queue;
  };

  /**
   * 单块的 token 预算。
   *
   * 两个容易踩的点：
   *   1. 带思考过程的模型（reasoner），thinking 也算进 max_tokens。
   *      只按「块字数 × 1.4」给预算，思考一长就会把正文挤出上限 → 截断。
   *   2. 上限不能超过模型自己的能力，超了会直接报错。8192 是通用安全值。
   */
  const budgetFor = (chunk, boost = false) => {
    const chars = chunk.reduce((n, s) => n + (s.text || '').length, 0);
    // 中日互译后长度通常略短，1.4 是正文余量
    let tokens = Math.round(chars * 1.4);
    // 开思考的要额外留出一大截，reasoner 的思考常常比正文还长
    if (showReasoning && /reasoner|think|r1|o1|o3/i.test(String(model))) tokens = Math.round(tokens * 2.2);
    // 保底：单段反复被截断时把预算拉满，这是最后一次尝试
    if (boost) return 8192;
    return Math.min(8192, Math.max(1024, tokens));
  };

  const translateOneChunk = async (chunk, chunkNo, depth = 0, boost = false, retryMissing = true, target = collected) => {
    if (opts.signal?.aborted) return;
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: buildUserMessage(chunk) },
    ];

    // 分块及补译请求可能并发。每次只接收自己请求的编号，已完成段只通知和收录一次。
    const ids = new Set(chunk.map((s) => s.i));
    const previews = new Map();
    const applyParsed = (parsed, finalize = false) => {
      for (const [i, item] of parsed) {
        if (opts.signal?.aborted) return;
        if (!ids.has(i) || !item.text || target.has(i)) continue;
        if (target !== collected) {
          if (finalize) target.set(i, item.text);
          continue;
        }
        if (!finalize && !item.complete) {
          if (previews.get(i) === item.text) continue;
          previews.set(i, item.text);
          onEvent?.({ type: 'seg', i, text: item.text, complete: false, partial: true, chunk: chunkNo });
          continue;
        }
        collected.set(i, item.text);
        result.translated = collected.size;
        onEvent?.({ type: 'seg', i, text: item.text, complete: true, chunk: chunkNo });
      }
    };

    try {
      const res = await llm.chatStream({
        baseUrl,
        apiKey,
        model,
        messages,
        temperature: 0.72,
        maxTokens: budgetFor(chunk, boost),
        signal: opts.signal,
        onDelta: (_delta, soFar) => applyParsed(parseMarked(soFar)),
        onReasoning: showReasoning
          ? (_delta, soFar) => onEvent?.({ type: 'reasoning', text: soFar, chunk: chunkNo })
          : undefined,
      });

      if (res.usage) {
        result.usage.prompt_tokens += Number(res.usage.prompt_tokens) || 0;
        result.usage.completion_tokens += Number(res.usage.completion_tokens) || 0;
      }
      if (opts.signal?.aborted) return;

      const full = res.text || '';
      if (res.truncated) {
        // 没有收到任何模型内容、或模型明确拒答时，拆成十几个请求也无法补齐。
        if (!res.finishReason && !full.trim()) throw new Error('未收到模型正文，检查接口地址或网络连接');
        if (res.finishReason && res.finishReason !== 'length') {
          throw new Error('模型未正常完成输出（' + res.finishReason + '）');
        }
        result.truncated = true;
        // 即使模型乱序，也只舍弃流中实际的末段。段号最大的不一定排在最后。
        const parsed = parseMarked(full);
        const dropped = [];
        for (const [i, item] of parsed) {
          if (item.complete) continue;
          if (item.text && ids.has(i)) dropped.push(i);
          parsed.delete(i);
        }
        applyParsed(parsed, true);
        const rest = chunk.filter((s) => !target.has(s.i));
        if (!rest.length || opts.signal?.aborted) return;

        if (chunk.length > 1 && depth < 4) {
          const mid = Math.ceil(rest.length / 2);
          const halves = [rest.slice(0, mid), rest.slice(mid)].filter((h) => h.length);
          onEvent?.({ type: 'split', chunk: chunkNo, depth: depth + 1, parts: halves.map((h) => h.length) });
          for (const half of halves) {
            await translateOneChunk(half, chunkNo, depth + 1, boost, retryMissing);
          }
          return;
        }
        if (chunk.length === 1 && !boost) {
          onEvent?.({ type: 'boost', chunk: chunkNo });
          return translateOneChunk(chunk, chunkNo, depth, true, retryMissing, target);
        }

        const why = res.finishReason === 'length' ? '输出达到长度上限' : '输出流中途结束';
        result.errors.push(`第 ${chunkNo + 1} 块${why}，重试后仍缺 ${rest.length} 段`);
        onEvent?.({ type: 'truncated', chunk: chunkNo, reason: res.finishReason, dropped, exhausted: true });
        return;
      }

      const parsed = parseReply(full, chunk);
      applyParsed(parsed, true);
      const missing = chunk.filter((s) => !target.has(s.i));
      if (!missing.length || opts.signal?.aborted) return;

      // 收到 stop 也可能跳号、返回空段。只补缺失的编号一次，禁止循环请求。
      if (retryMissing && (parsed.size || parseMarked(full).size)) {
        return translateOneChunk(missing, chunkNo, depth, boost, false, target);
      }
      if (!parsed.size) {
        throw new Error(`模型没有按编号格式返回。原始回复：${full.trim().slice(0, 400) || '（空）'}`);
      }
      result.errors.push(`第 ${chunkNo + 1} 块补译后仍缺 ${missing.length} 段，请重试`);
    } catch (err) {
      if (opts.signal?.aborted) return;
      result.errors.push(`第 ${chunkNo + 1} 块失败：${err.message}`);
      onEvent?.({ type: 'chunkError', chunk: chunkNo, error: err.message });
    }
  };

  const translateBlock = async (chunk, chunkNo) => {
    if (chunk.length !== 1 || chunk[0].text.length <= limit) return translateOneChunk(chunk, chunkNo);
    const { i, text } = chunk[0];
    const pieces = splitLongText(text, limit);
    const values = [];
    for (const part of pieces) {
      const target = new Map();
      await translateOneChunk([{ i, text: part }], chunkNo, 0, false, true, target);
      if (opts.signal?.aborted || !target.has(i)) return;
      values.push(target.get(i));
      const complete = values.length === pieces.length;
      const joined = values.join(' ');
      if (complete) {
        collected.set(i, joined);
        result.translated = collected.size;
      }
      onEvent?.({ type: 'seg', i, text: joined, complete, partial: !complete, chunk: chunkNo });
    }
  };

  // 只统计顶层分块，递归拆分或补译不额外推进进度。
  let cursor = 0;
  const worker = async () => {
    while (!opts.signal?.aborted && cursor < chunks.length) {
      const idx = cursor++;
      await translateBlock(chunks[idx], idx);
      await flush();
      if (opts.signal?.aborted) return;
      doneChunks += 1;
      onEvent?.({
        type: 'progress',
        chunks: chunks.length,
        doneChunks,
        translated: collected.size,
        total: segments.length,
      });
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, chunks.length)) }, worker));
  result.failed = segments.filter((s) => !collected.has(s.i)).length;

  if (flushTimer) clearTimeout(flushTimer);
  await flush(true);

  result.canceled = Boolean(opts.signal?.aborted);
  result.saved = saved;
  if (saveError) {
    result.saveError = saveError.message;
    result.errors.unshift(`保存译文失败：${saveError.message}`);
  }
  result.ok = !result.canceled && !saveError && result.failed === 0;
  result.file = saved ? translationFile(book.dir, chapterIndex, chapterTitle) : existing.file;
  return result;
}

/** 只把能与当前原文对齐的译文交给阅读器。段号会随插图和正文提取方式变化。 */
function alignSegments(stored, hashes, segments) {
  const segs = new Map();
  const done = [], stale = [], missing = [];
  const positions = new Map();
  // 同一段原文可能重复出现，按原顺序逐次匹配，空槽也占用一次出现机会。
  hashes.forEach((hash, i) => {
    if (!hash) return;
    if (!positions.has(hash)) positions.set(hash, { list: [], cursor: 0 });
    positions.get(hash).list.push(i);
  });
  for (const { i, text } of segments) {
    if (!String(text || '').trim()) continue;
    const group = positions.get(segHash(text));
    // 旧版或手工创建的 Markdown 可能没有对位表，沿用原来的段号。
    const oldIndex = group ? group.list[group.cursor++] : (!hashes.length ? i : undefined);
    const translated = stored.get(oldIndex);
    if (translated) {
      segs.set(i, translated);
      done.push(i);
    } else if (stored.has(i) && hashes[i]) {
      stale.push(i);
    } else {
      missing.push(i);
    }
  }
  return { done, stale, missing, segs, unmatched: stored.size > segs.size };
}

async function translationStatus(book, chapterIndex, chapterTitle, segments) {
  return fs.serialize(chapterLock(book, chapterIndex), async () => {
    const stored = await readChapterTranslation(book, chapterIndex, chapterTitle);
    const mapped = stored.file && await fs.readJson(mapFile(book.dir, chapterIndex));
    const layout = stored.meta?.layout || '';
    const table = (mapped?.layout || '') === layout ? mapped : mapped?.previous;
    const sameChapter = !mapped?.chapter || mapped.chapter === (stored.meta?.chapter || book.chapters?.[chapterIndex]?.href);
    const hashes = sameChapter && (table?.layout || '') === layout && Array.isArray(table?.hashes)
      ? table.hashes : [];
    if (stored.file && layout && !hashes.length) {
      // 对位表遗失时仅在整章布局仍能验证的情况下复用旧段号。
      const current = segments.map(({ text }) => text ? segHash(text) : '');
      if (fs.sha1(JSON.stringify(current)) !== layout) {
        return { ...stored, done: [], stale: [], missing: segments.filter(s => s.text?.trim()).map(s => s.i),
          total: segments.length, unmatched: true, segs: new Map() };
      }
    }
    return { ...stored, ...alignSegments(stored.segs, hashes, segments), total: segments.length };
  });
}

async function clearChapterTranslation(book, index, title) {
  return fs.serialize(chapterLock(book, index), async () => {
    const { file } = await readChapterTranslation(book, index, title);
    if (file) await fs.fs.unlink(file);
    const mapping = mapFile(book.dir, index);
    const mapped = await fs.readJson(mapping);
    if (mapped && (!mapped.chapter || mapped.chapter === book.chapters[index].href)) {
      await fs.fs.unlink(mapping);
    }
  });
}

module.exports = {
  translationFile,
  translateChapter,
  writeChapterTranslation,
  readChapterTranslation,
  clearChapterTranslation,
  translationStatus,
  chunkSegments,
  parseMarked,
  parseReply,
  segHash,
  safeName,
  realignTranslations,
  EMPTY_MARK,
  SYSTEM_PROMPT,
  BUILTIN_PROMPT,
  resolveSystemPrompt,
};
