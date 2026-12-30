'use strict';
/**
 * 自定义协议层，管两个：
 *   app://   → 渲染进程自己的文件 + 书页（同源，才能往页面里注入译文、劫持链接）
 *   book://  → 书目录只读映射（兜底）
 *
 * 为什么书页也走 app:// 而不是 iframe 里直接 file://：
 *   1. file:// 下 iframe 是独立源，父页面拿不到 contentDocument，没法注入译文；
 *   2. file:// 下浏览器按自己的规则猜编码，页面 <meta charset> 写错就满屏乱码。
 *      我们在这里统一解码成 UTF-8 再吐出去，从根上堵掉这一类乱码。
 */

const { protocol, net } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('./fs-service');
const P = require('./paths');

const APP_HOST = 'myread';
/** 书页在 app:// 下的路径前缀：app://myread/__book/<bookId>/<相对路径> */
const BOOK_PREFIX = '__book';

/** bookId -> 书目录绝对路径 */
const bookRoots = new Map();

function registerBookRoot(bookId, rootDir) {
  if (!bookId || !rootDir) return;
  bookRoots.set(String(bookId).toLowerCase(), path.resolve(rootDir));
}

function unregisterBookRoot(bookId) {
  bookRoots.delete(String(bookId).toLowerCase());
}

/** 必须在 app ready 之前调用 */
function registerSchemes() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'app',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
    {
      scheme: 'book',
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
    },
  ]);
}

const MIME = {
  '.html': 'text/html',
  '.htm': 'text/html',
  // 与纯阅读模式一致，按 HTML 容错解析旧书和注入的 meta。
  '.xhtml': 'text/html',
  '.shtml': 'text/html',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

/** 需要「解码成文本再吐出去」的扩展名 */
const TEXT_EXT = new Set(['.html', '.htm', '.xhtml', '.shtml', '.txt', '.md', '.css', '.js', '.svg', '.json']);

/**
 * 把 HTML 里的编码声明改写成 UTF-8。
 *
 * 这一步不能省：我们交给 Chromium 的是已经解码好的 UTF-8 字符串，
 * 但页面里如果还留着 <meta charset="shift_jis">，浏览器会拿 UTF-8 的字节
 * 按 Shift_JIS 再解一遍 —— 于是又变乱码，等于白干。
 */
function forceUtf8Declaration(html) {
  let out = String(html);

  // 删掉所有 charset 声明（meta charset= / meta http-equiv content-type）
  out = out.replace(/<meta\b[^>]*\bcharset\s*=\s*[^>]*>/gi, '');
  out = out.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*>/gi, '');
  // XML 声明里的 encoding
  out = out.replace(
    /<\?xml\b[^>]*encoding\s*=\s*["'][^"']*["'][^>]*\?>/gi,
    '<?xml version="1.0" encoding="utf-8"?>'
  );

  const charsetTag = '<meta charset="utf-8">';

  if (/<head\b[^>]*>/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, (m) => `${m}\n${charsetTag}`);
  } else if (/<html\b[^>]*>/i.test(out)) {
    out = out.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${charsetTag}</head>`);
  } else {
    // 没有 head/html 的碎片页：放最前面，浏览器会自己补 head
    out = charsetTag + out;
  }

  return out;
}

function textResponse(message, status) {
  // 将错误与真实的 TXT 章节区分开，避免把「找不到文件」当成书页去翻译。
  const safe = String(message).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return new Response('<!doctype html><body data-myread-load-error>' + safe + '</body>', {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

/** 文本文件：解码 → 改写编码声明 → 以 UTF-8 吐出去 */
async function serveText(abs, ext) {
  const buf = await fs.fs.readFile(abs);
  const decoded = fs.decodeText(buf);
  let body = decoded.text;

  if (MIME[ext] === 'text/html') {
    body = forceUtf8Declaration(body);
  }

  return { body, encoding: decoded.encoding, declared: decoded.declared, overridden: decoded.overridden };
}

async function handleBookFile(bookId, relPath) {
  const root = bookRoots.get(String(bookId || '').toLowerCase());
  if (!root) return { response: textResponse('未知的书本标识', 404) };

  let cleanRel;
  try {
    cleanRel = decodeURIComponent(relPath).replace(/^\/+/, '');
  } catch {
    return { response: textResponse('路径无法解码', 400) };
  }
  if (!cleanRel) return { response: textResponse('缺少文件路径', 400) };

  const abs = path.resolve(root, cleanRel);
  if (!fs.isInside(root, abs)) return { response: textResponse('路径越界', 403) };
  if (!fs.pathExists(abs)) return { response: textResponse(`找不到文件：${cleanRel}`, 404) };

  const ext = path.extname(abs).toLowerCase();

  if (TEXT_EXT.has(ext)) {
    try {
      const info = await serveText(abs, ext);
      const mime = MIME[ext] || 'text/plain';
      return {
        response: new Response(info.body, {
          status: 200,
          headers: {
            'content-type': `${mime}; charset=utf-8`,
            'cache-control': 'no-cache',
            // 诊断头：调试时一眼看出这本书用了什么编码、有没有纠正过声明
            'x-myread-encoding': info.encoding || 'unknown',
            'x-myread-declared': info.declared || 'none',
            'x-myread-overridden': info.overridden ? '1' : '0',
          },
        }),
        ...info,
      };
    } catch (err) {
      return { response: textResponse(`读取失败：${err.message}`, 500) };
    }
  }

  return { response: await net.fetch(pathToFileURL(abs).toString()), encoding: null };
}

/** 在 app ready 之后调用 */
function install() {
  // ---- 渲染进程资源 + 书页 ----
  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== APP_HOST) return textResponse('未知的应用主机名', 404);

      let pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        return textResponse('路径无法解码', 400);
      }
      const segments = pathname.replace(/^\/+/, '').split('/');

      // 书页：/__book/<bookId>/<...>
      if (segments[0] === BOOK_PREFIX) {
        const bookId = segments[1] || '';
        // handleBookFile 会解码一次，必须保留原始 %25 和 %xx 文件名。
        const rel = url.pathname.split('/').slice(3).join('/');
        const { response } = await handleBookFile(bookId, rel);
        return response;
      }

      // 渲染层自己的文件
      const rel = segments.join('/') || 'index.html';
      const root = P.rendererDir();
      const abs = path.resolve(root, rel);
      if (!fs.isInside(root, abs)) return textResponse('路径越界', 403);
      if (!fs.pathExists(abs)) return textResponse(`找不到资源：${rel}`, 404);
      return await net.fetch(pathToFileURL(abs).toString());
    } catch (err) {
      return textResponse(`请求失败：${err.message}`, 400);
    }
  });

  // ---- book:// 兜底 ----
  protocol.handle('book', async (request) => {
    try {
      const url = new URL(request.url);
      const bookId = url.hostname;
      const { response } = await handleBookFile(bookId, url.pathname);
      return response;
    } catch (err) {
      return textResponse(`请求失败：${err.message}`, 400);
    }
  });
}

/** 供渲染进程拼书页地址 */
function bookPagePath(bookId, rel) {
  const safe = String(rel || 'index.html')
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `app://${APP_HOST}/${BOOK_PREFIX}/${String(bookId).toLowerCase()}/${safe}`;
}

module.exports = {
  APP_HOST,
  BOOK_PREFIX,
  registerSchemes,
  install,
  registerBookRoot,
  unregisterBookRoot,
  bookPagePath,
  forceUtf8Declaration,
};
