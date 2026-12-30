'use strict';
// 文件读写层。所有落盘都走这里，保证编码正确、写入原子。

const fs = require('node:fs/promises');
const fssync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** 确保目录存在 */
async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

function pathExists(p) {
  try {
    fssync.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 编码标签归一化。HTML 里 charset 的写法五花八门（gb2312 / GB18030 / Shift_JIS / sjis），
 * 统一映射到 TextDecoder 认识的标准名。
 */
function normalizeEncodingLabel(raw) {
  if (!raw) return null;
  const s = String(raw).toLowerCase().replace(/[^a-z0-9]/g, '');
  const alias = {
    utf8: 'utf-8',
    utf16: 'utf-16le',
    utf16le: 'utf-16le',
    utf16be: 'utf-16be',
    gbk: 'gbk',
    gb2312: 'gbk',
    gb18030: 'gbk',
    big5: 'big5',
    shiftjis: 'shift_jis',
    sjis: 'shift_jis',
    ms932: 'shift_jis',
    cp932: 'shift_jis',
    windows31j: 'shift_jis',
    xsjis: 'shift_jis',
    eucjp: 'euc-jp',
    iso2022jp: 'iso-2022-jp',
    latin1: 'windows-1252',
    iso88591: 'windows-1252',
  };
  if (alias[s]) return alias[s];
  // 没见过的标签：先看 TextDecoder 认不认
  try {
    const probe = new TextDecoder(s);
    return probe.encoding;
  } catch {
    return null;
  }
}

/** 从字节头部猜声明的编码（HTML meta / CSS @charset / XML 声明） */
function sniffDeclaredEncoding(head) {
  const m =
    head.match(/charset\s*=\s*["']?\s*([\w.:-]+)/i) ||
    head.match(/@charset\s+["']([\w.:-]+)["']/i) ||
    head.match(/encoding\s*=\s*["']([\w.:-]+)["']/i);
  return m ? normalizeEncodingLabel(m[1]) : null;
}

/**
 * 给解码结果打分。
 *
 * 关键点：中文 GBK 字节按 Shift_JIS 解，会变成大量「半角片假名 + 怪汉字」，
 * 看起来「都是合法字符」，但人类一眼就是乱码。所以不能只数替换符，
 * 必须按目标语言的脚本构成来判分。
 */
function scoreDecoded(text, label) {
  const sample = text.slice(0, 30000);
  if (!sample) return { score: 0, bad: 0, stats: {} };

  let hira = 0; // 平假名
  let kata = 0; // 全角片假名
  let halfKana = 0; // 半角片假名 —— 正常小说里几乎不出现，是解码错的重灾区
  let cjk = 0; // 汉字
  let ascii = 0;
  let fullFw = 0;
  let bad = 0; // 明确的坏字符

  for (const ch of sample) {
    const c = ch.codePointAt(0);
    if (c === 0xfffd) bad += 1;
    else if (c >= 0x3041 && c <= 0x3096) hira += 1;
    else if (c >= 0x30a1 && c <= 0x30fa) kata += 1;
    else if (c >= 0xff61 && c <= 0xff9f) halfKana += 1;
    else if (c >= 0x4e00 && c <= 0x9fff) cjk += 1;
    else if (c >= 0x20 && c <= 0x7e) ascii += 1;
    else if ((c >= 0x3000 && c <= 0x303f) || (c >= 0xff01 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)) fullFw += 1;
    else if (c === 10 || c === 13 || c === 9) ascii += 1;
    else if (c >= 0x80 && c <= 0x9f) bad += 1; // C1 控制符：几乎一定是解错
    else if (c >= 0xe000 && c <= 0xf8ff) bad += 1; // 私用区：字库外的乱码
  }

  const total = sample.length || 1;
  const cjkish = hira + kata + cjk;

  // 半角片假名和坏字符一起重罚：这两样是乱码最典型的形状
  let score = cjkish * 1.0 + fullFw * 0.7 + ascii * 0.35 + halfKana * 0.1;
  score -= halfKana * 2.5;
  score -= bad * 30;

  // 语言特性加成：日文文本里平假名通常占汉字+假名的 30% 以上
  if (cjkish >= 20) {
    const hiraRatio = hira / cjkish;
    if (label === 'shift_jis' || label === 'euc-jp' || label === 'iso-2022-jp') {
      if (hiraRatio > 0.15) score *= 1 + Math.min(hiraRatio, 0.6) * 0.5;
    } else if (label === 'gbk' || label === 'big5') {
      // 中文里很少有平假名；GBK 解出来假名很多说明方向反了
      if (hiraRatio > 0.12) score *= 0.55;
    }
  }

  return {
    score: score / total,
    bad,
    stats: { hira, kata, halfKana, cjk, ascii, bad, chars: sample.length },
  };
}

/**
 * 把字节解码成文本。
 *
 * 策略：**不轻信页面声明的编码**。
 * 老书站（尤其中文站的 GBK、日文站的 Shift_JIS）常把 charset 写成 utf-8 却按本地编码存盘，
 * 盲目照声明解就会满屏 U+FFFD —— 这就是「乱码」最常见的来源。
 * 所以：声明只当作优先候选，真伪由打分决定；只有它明显胜出才采纳。
 *
 * @returns {{ text: string, encoding: string, declared: string|null, overridden: boolean }}
 */
function decodeText(buf) {
  if (!buf || buf.length === 0) {
    return { text: '', encoding: 'utf-8', declared: null, overridden: false };
  }

  // 1. BOM 是硬事实，直接采信
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8', declared: 'utf-8', overridden: false };
  }
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le', declared: 'utf-16le', overridden: false };
  }
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be', declared: 'utf-16be', overridden: false };
  }

  const head = buf.subarray(0, 8192).toString('latin1');
  const declared = sniffDeclaredEncoding(head);

  // 2. UTF-8 严格解码能过就是 UTF-8 —— 这是唯一无歧义的判定
  if (!declared || declared === 'utf-8') {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      return { text, encoding: 'utf-8', declared, overridden: false };
    } catch {
      /* 不是合法 UTF-8，说明声明的 utf-8 是假的，进候选打分 */
    }
  }

  // 3. 对所有候选打分
  const labels = ['utf-8', 'shift_jis', 'gbk', 'euc-jp', 'big5'];
  if (declared && !labels.includes(declared)) labels.unshift(declared);

  const results = [];
  for (const label of labels) {
    let text;
    try {
      text = new TextDecoder(label, { fatal: false }).decode(buf);
    } catch {
      continue;
    }
    const { score, bad, stats } = scoreDecoded(text, label);
    results.push({ label, text, score, bad, stats });
  }

  if (!results.length) {
    return { text: new TextDecoder('utf-8').decode(buf), encoding: 'utf-8', declared, overridden: false };
  }

  results.sort((a, b) => b.score - a.score);
  const best = results[0];

  // 4. 声明项必须「明显」胜出才保留，否则视为撒谎
  const declaredHit = declared ? results.find((r) => r.label === declared) : null;
  let chosen = best;
  let overridden = false;
  if (declaredHit && declaredHit !== best) {
    // 声明项要么分数不低于最优、要么坏字符明显更少，才认它
    const closeEnough = declaredHit.score >= best.score * 0.9 && declaredHit.bad <= best.bad;
    if (closeEnough) chosen = declaredHit;
    else overridden = true;
  }

  return {
    text: chosen.text,
    encoding: chosen.label,
    declared,
    overridden,
    stats: chosen.stats,
    runnerUp: results[1] ? { encoding: results[1].label, score: Number(results[1].score.toFixed(4)) } : null,
  };
}

/** 读文本文件（自动编码检测） */
async function readText(file) {
  const buf = await fs.readFile(file);
  return decodeText(buf).text;
}

/** 读文本并附带编码诊断信息，界面要显示「原文是 Shift_JIS，已转 UTF-8」靠它 */
async function readTextWithEncoding(file) {
  const buf = await fs.readFile(file);
  return decodeText(buf);
}

// 同一目标的写入按提交顺序执行，避免两个 IPC 同时截断同一个临时文件，
// 或旧进度在新进度之后落盘。失败不阻塞下一次保存。
const pending = new Map();
function serialize(key, operation) {
  const prev = pending.get(key) || Promise.resolve();
  const task = prev.then(operation, operation);
  pending.set(key, task);
  const release = () => {
    if (pending.get(key) === task) pending.delete(key);
  };
  task.then(release, release);
  return task;
}

function writeTextAtomic(file, text, encoding = 'utf8') {
  const key = path.resolve(file);
  return serialize(process.platform === 'win32' ? key.toLowerCase() : key,
    () => replaceText(file, text, encoding));
}

/** 原子写文本：先写 .tmp → fsync → rename */
async function replaceText(file, text, encoding) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const handle = await fs.open(tmp, 'w');
    try {
      await handle.writeFile(text, encoding);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
  } catch (err) {
    // 写失败就把半截临时文件清掉，别留垃圾
    try {
      await fs.unlink(tmp);
    } catch {
      /* 本来就没建成，忽略 */
    }
    throw err;
  }
}

/**
 * 清理被强杀遗留的临时文件。
 * 进程如果在 rename 之前被 SIGKILL，.tmp 会留在原地；启动时扫一遍清掉。
 * 只删「本模块自己命名格式」的文件，不碰别的东西。
 */
async function cleanupTempFiles(dir, maxAgeMs = 0) {
  const removed = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return removed;
  }
  const now = Date.now();
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (!/\.\d+\.tmp$/.test(ent.name)) continue;
    const full = path.join(dir, ent.name);
    try {
      if (maxAgeMs > 0) {
        const st = await fs.stat(full);
        if (now - st.mtimeMs < maxAgeMs) continue;
      }
      await fs.unlink(full);
      removed.push(ent.name);
    } catch {
      /* 删不掉就算了，不值得让启动失败 */
    }
  }
  return removed;
}

async function writeJsonAtomic(file, value) {
  await writeTextAtomic(file, JSON.stringify(value, null, 2), 'utf8');
}

async function readJson(file, fallback = null) {
  try {
    const text = await readText(file);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** target 是否在 root 之内（防路径穿越） */
function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sha1(text) {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

/** 短 ID，用于书名目录标识 */
function shortId(seed, len = 8) {
  return sha1(seed).slice(0, len);
}

module.exports = {
  serialize,
  ensureDir,
  pathExists,
  decodeText,
  scoreDecoded,
  normalizeEncodingLabel,
  sniffDeclaredEncoding,
  readText,
  readTextWithEncoding,
  writeTextAtomic,
  writeJsonAtomic,
  readJson,
  cleanupTempFiles,
  isInside,
  sha1,
  shortId,
  fs,
};
