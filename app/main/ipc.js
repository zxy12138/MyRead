'use strict';
// 主进程 IPC 注册表。渲染进程只能通过这里列出的能力访问文件系统。

const { ipcMain, dialog, shell, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('./fs-service');
const store = require('./store');
const parser = require('./parser');
const protocols = require('./protocols');
const llm = require('./llm-client');
const translator = require('./translator');
const P = require('./paths');

/** 统一包装：永远返回 { ok, data } 或 { ok:false, error }，前端不用 try/catch 每次 IPC */
function wrap(fn) {
  return async (event, ...args) => {
    try {
      return { ok: true, data: await fn(event, ...args) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };
}

/** 把存储层的书对象变成前端可用的形状（附加 coverUrl） */
function toClientBook(book) {
  return {
    ...book,
    coverUrl: book.coverRel ? `book://${book.id}/${encodeURI(book.coverRel)}` : null,
  };
}

const running = new Map();
const rescanning = new Set();
const taskKey = (bookId, chapterIndex) => `${bookId}:${chapterIndex}`;
let closing = false;

async function stopTranslations() {
  closing = true;
  const tasks = [...running.values()];
  for (const task of tasks) task.controller.abort();
  await Promise.all(tasks.map((task) => task.finished));
}

function assertChapter(book, index, href) {
  const chapter = book.chapters[index];
  if (!chapter || (href && chapter.href !== href)) throw new Error('目录已变化，请重新打开这本书');
  if (rescanning.has(book.id)) throw new Error('正在重新扫描目录，请稍后再试');
  return chapter;
}

async function scanAndUpdate(bookId) {
  if (rescanning.has(bookId) || [...running.values()].some((task) => task.bookId === bookId)) {
    throw new Error('这本书正在扫描或翻译，请稍后再试');
  }
  rescanning.add(bookId);
  try {
    return await scanBook(bookId);
  } finally {
    rescanning.delete(bookId);
  }
}

async function scanBook(bookId) {
  const lib = await store.getLibrary();
  const book = lib.books.find((b) => b.id === bookId);
  if (!book) throw new Error('书架里没有这本书');

  if (!fs.pathExists(book.dir)) {
    book.missing = true;
    await store.saveLibrary();
    throw new Error(`书目录已被移动或删除：${book.dir}`);
  }

  const scanned = await parser.scanBook(book.dir);
  const currentHref = book.chapters[book.progress?.chapter]?.href;
  const res = await translator.realignTranslations(book.dir, scanned.chapters);
  if (res.moved) book.realignedNote = `已重排 ${res.moved} 个译文文件`;

  book.title = book.title || scanned.title;
  book.author = book.author || scanned.author;
  book.coverRel = scanned.coverRel || book.coverRel;
  book.chapters = scanned.chapters;
  book.entryRel = scanned.entryRel || book.entryRel || null;
  book.missing = false;
  book.scannedAt = Date.now();

  const nextIndex = book.chapters.findIndex((c) => c.href === currentHref);
  if (nextIndex >= 0) book.progress.chapter = nextIndex;
  else book.progress = { chapter: 0, para: 0, percent: 0 };
  book.translatedCount = await countTranslated(book);
  protocols.registerBookRoot(book.id, book.dir);
  await store.saveLibrary();
  return book;
}

function registerIpc({ getWindow }) {
  /* ---------------- 书架 ---------------- */

  ipcMain.handle(
    'library:list',
    wrap(async () => {
      const lib = await store.getLibrary();
      // 启动时校验目录是否还在，顺便刷新 book:// 映射
      for (const b of lib.books) {
        b.missing = !fs.pathExists(b.dir);
        if (!b.missing) protocols.registerBookRoot(b.id, b.dir);
      }
      return {
        books: lib.books.map(toClientBook),
        lastBookId: lib.lastBookId,
      };
    })
  );

  ipcMain.handle(
    'library:pick',
    wrap(async (_event, opts = {}) => {
      const win = getWindow();
      const multi = opts.multi !== false; // 默认允许多选
      const cfg = await store.getConfig();
      const lastDir = String(cfg.library?.lastImportDir || '').trim();
      const defaultPath = lastDir && fs.pathExists(lastDir) ? lastDir : undefined;

      const result = await dialog.showOpenDialog(win, {
        title: multi
          ? '选择一本书的目录（可以按住 Ctrl / Shift 多选）'
          : '选择一本书的目录（里面应有 index.html）',
        properties: multi ? ['openDirectory', 'multiSelections'] : ['openDirectory'],
        buttonLabel: '导入',
        // 记住上次选的目录：不用每次从磁盘根目录一路点下来
        ...(defaultPath ? { defaultPath } : {}),
      });
      if (result.canceled || !result.filePaths.length) return { canceled: true, dirs: [] };

      const dirs = result.filePaths;
      // 选中目录的上一级通常是「我的藏书」这种总目录，下次直接落在这里更省事
      const rememberDir = await pickRememberDir(dirs[0], dirs.length);
      if (rememberDir) await store.patchConfig({ library: { lastImportDir: rememberDir } });

      return { canceled: false, dir: dirs[0], dirs };
    })
  );

  /**
   * 记住哪个目录？
   * 多选时如果都落在同一个父目录下，记父目录（下次一眼能看到这批书）；
   * 单选就记它自己。
   */
  async function pickRememberDir(first, count) {
    if (!first) return '';
    if (count > 1) {
      const parent = path.dirname(first);
      if (parent && parent !== first && fs.pathExists(parent)) return parent;
    }
    return first;
  }

  /**
   * 批量导入：一口气收多个目录。
   * 单个失败不影响其他 —— 坏目录记进 failed 里，让用户知道是哪几个。
   */
  ipcMain.handle(
    'library:importMany',
    wrap(async (_event, dirs) => {
      if (!Array.isArray(dirs) || !dirs.length) return { imported: [], failed: [], skipped: [] };
      const imported = [];
      const failed = [];
      const skipped = [];

      for (const dir of dirs) {
        if (!dir || typeof dir !== 'string') continue;
        try {
          const rootDir = path.resolve(dir);
          if (!fs.pathExists(rootDir)) {
            failed.push({ dir: rootDir, error: '目录不存在' });
            continue;
          }

          const lib = await store.getLibrary();
          const existing = lib.books.find((b) => path.resolve(b.dir) === rootDir);
          if (existing) {
            await scanAndUpdate(existing.id);
            const fresh = (await store.getLibrary()).books.find((b) => b.id === existing.id);
            if (fresh) skipped.push({ dir: rootDir, title: fresh.title, reason: '已经在书架里，已刷新章节' });
            continue;
          }

          const scanned = await parser.scanBook(rootDir);
          const book = {
            id: fs.shortId(rootDir, 10),
            dir: rootDir,
            title: scanned.title || path.basename(rootDir),
            author: scanned.author || '',
            coverRel: scanned.coverRel || null,
            coverColor: parser.colorForTitle(scanned.title || rootDir),
            chapters: scanned.chapters,
            encoding: 'utf-8',
            addedAt: Date.now(),
            lastReadAt: 0,
            progress: { chapter: 0, para: 0, percent: 0 },
            entryRel: scanned.entryRel || null,
            translatedCount: 0,
            missing: false,
            scannedAt: Date.now(),
          };
          lib.books.unshift(book);
          protocols.registerBookRoot(book.id, book.dir);
          await store.saveLibrary();
          imported.push(toClientBook(book));
        } catch (err) {
          failed.push({ dir: String(dir), error: err.message });
        }
      }

      return { imported, failed, skipped };
    })
  );

  ipcMain.handle(
    'library:import',
    wrap(async (_event, dir) => {
      if (!dir || typeof dir !== 'string') throw new Error('目录路径无效');
      const rootDir = path.resolve(dir);
      if (!fs.pathExists(rootDir)) throw new Error('目录不存在');

      const lib = await store.getLibrary();
      const existing = lib.books.find((b) => path.resolve(b.dir) === rootDir);
      if (existing) {
        await scanAndUpdate(existing.id);
        return toClientBook(existing);
      }

      const scanned = await parser.scanBook(rootDir);
      const book = {
        id: fs.shortId(rootDir, 10),
        dir: rootDir,
        title: scanned.title || path.basename(rootDir),
        author: scanned.author || '',
        coverRel: scanned.coverRel || null,
        coverColor: parser.colorForTitle(scanned.title || rootDir),
        chapters: scanned.chapters,
        encoding: 'utf-8',
        addedAt: Date.now(),
        lastReadAt: 0,
        progress: { chapter: 0, para: 0, percent: 0 },
        entryRel: scanned.entryRel || null,
        translatedCount: 0,
        missing: false,
        scannedAt: Date.now(),
      };
      lib.books.unshift(book);
      protocols.registerBookRoot(book.id, book.dir);
      await store.saveLibrary();
      return toClientBook(book);
    })
  );

  /**
   * 书库排序：按前端拖出来的顺序重排书架。
   *
   * 只认 id 数组。传进来的 id 里找不到的（书被删了、或前端还在用旧数据）直接跳过；
   * 反过来，书架上有、但没出现在数组里的，追加到末尾 —— 宁可排错也不能丢书。
   */
  ipcMain.handle(
    'library:reorder',
    wrap(async (_event, orderedIds) => {
      if (!Array.isArray(orderedIds) || !orderedIds.length) {
        throw new Error('排序列表是空的');
      }
      const lib = await store.getLibrary();
      const rest = new Map(lib.books.map((b) => [b.id, b]));
      const next = [];

      for (const id of orderedIds) {
        const book = rest.get(id);
        if (!book) continue;
        next.push(book);
        rest.delete(id);
      }
      for (const book of rest.values()) next.push(book);

      // 全都对不上说明前端数据过期了，别把书架清空
      if (!next.length) throw new Error('排序失败：没匹配到任何一本书');

      lib.books = next;
      await store.saveLibrary();
      return { ok: true, books: next.map(toClientBook) };
    })
  );

  ipcMain.handle(
    'library:rescan',
    wrap(async (_event, bookId) => {
      const book = await scanAndUpdate(bookId);
      return toClientBook(book);
    })
  );

  ipcMain.handle(
    'library:remove',
    wrap(async (_event, bookId) => {
      const lib = await store.getLibrary();
      const idx = lib.books.findIndex((b) => b.id === bookId);
      if (idx === -1) throw new Error('书架里没有这本书');
      lib.books.splice(idx, 1);
      if (lib.lastBookId === bookId) lib.lastBookId = lib.books[0]?.id || null;
      protocols.unregisterBookRoot(bookId);
      await store.saveLibrary();
      return { removed: true };
    })
  );

  ipcMain.handle(
    'library:update-meta',
    wrap(async (_event, bookId, patch) => {
      const lib = await store.getLibrary();
      const book = lib.books.find((b) => b.id === bookId);
      if (!book) throw new Error('书架里没有这本书');
      if (typeof patch?.title === 'string') book.title = patch.title.trim() || book.title;
      if (typeof patch?.author === 'string') book.author = patch.author.trim();
      await store.saveLibrary();
      return toClientBook(book);
    })
  );

  ipcMain.handle(
    'library:reveal',
    wrap(async (_event, bookId) => {
      const lib = await store.getLibrary();
      const book = lib.books.find((b) => b.id === bookId);
      if (!book) throw new Error('书架里没有这本书');
      if (!fs.pathExists(book.dir)) {
        throw new Error(`书目录已经不见了：${book.dir}`);
      }

      /**
       * 为什么不能直接 showItemInFolder(dir/index.html)：
       * 老式 galgame 站的入口页叫 index.htm，还有的书压根没有入口页。
       * 传一个不存在的路径进去，Windows 会**静默什么也不做** —— 用户点了没反应。
       * 所以先按实际入口文件定位；找不到就老老实实打开目录本身。
       */
      const entry = localEntryFile(book);
      if (entry) {
        shell.showItemInFolder(entry);
        return { ok: true, target: entry, mode: 'select' };
      }

      const err = await shell.openPath(book.dir);
      if (err) throw new Error(`打不开目录：${err}`);
      return { ok: true, target: book.dir, mode: 'open' };
    })
  );

  ipcMain.handle(
    'library:set-last',
    wrap(async (_event, bookId) => {
      const lib = await store.getLibrary();
      lib.lastBookId = bookId;
      const book = lib.books.find((b) => b.id === bookId);
      if (book) book.lastReadAt = Date.now();
      await store.saveLibrary();
      return true;
    })
  );

  ipcMain.handle(
    'library:set-allow-scripts',
    wrap(async (_event, bookId, allow) => {
      const lib = await store.getLibrary();
      const book = lib.books.find((b) => b.id === bookId);
      if (!book) throw new Error('书架里没有这本书');
      book.allowScripts = Boolean(allow);
      await store.saveLibrary();
      return true;
    })
  );

  /* ---------------- 读取章节 ---------------- */

  ipcMain.handle(
    'chapter:read',
    wrap(async (_event, bookId, chapterIndex, href) => {
      const book = await findBook(bookId);
      const chapter = assertChapter(book, chapterIndex, href);

      const abs = path.join(book.dir, chapter.href);
      if (!fs.isInside(book.dir, abs)) throw new Error('路径越界');
      if (!fs.pathExists(abs)) throw new Error(`章节文件不存在：${chapter.href}`);

      const text = await fs.readTextWithEncoding(abs);
      return {
        index: chapterIndex,
        href: chapter.href,
        title: chapter.title,
        dir: path.posix.dirname(chapter.href.split(path.sep).join('/')),
        html: text.text,
        encoding: text.encoding,
        declared: text.declared,
        overridden: text.overridden,
        byteLength: Buffer.byteLength(text.text, 'utf8'),
      };
    })
  );

  // 书内链接可能未列在目录里。先在主进程登记，两个阅读模式、进度与译文才共用同一章号。
  ipcMain.handle(
    'chapter:ensure',
    wrap(async (_event, bookId, rel, title) => {
      const book = await findBook(bookId);
      if (rescanning.has(bookId)) throw new Error('请等待目录扫描结束');
      const abs = path.resolve(book.dir, String(rel || ''));
      if (!fs.isInside(book.dir, abs) || !parser.CHAPTER_EXT.has(path.extname(abs).toLowerCase()) ||
          !(await fs.fs.stat(abs).catch(() => null))?.isFile()) throw new Error('没有找到这个章节文件');
      if (rescanning.has(bookId)) throw new Error('请等待目录扫描结束');
      const href = path.relative(book.dir, abs).split(path.sep).join('/');
      const i = book.chapters.findIndex((c) => c.href.toLowerCase() === href.toLowerCase());
      if (i >= 0) return { ...book.chapters[i], i };
      const chapter = { i: book.chapters.length, href, title: String(title || href).trim().slice(0, 160) };
      book.chapters.push(chapter);
      await store.saveLibrary();
      return chapter;
    })
  );

  /* ---------------- 进度 ---------------- */

  ipcMain.handle(
    'progress:save',
    wrap(async (_event, bookId, progress) => {
      const lib = await store.getLibrary();
      const book = lib.books.find((b) => b.id === bookId);
      if (!book) return false;
      book.progress = {
        chapter: Number(progress?.chapter) || 0,
        para: Number(progress?.para) || 0,
        percent: Number(progress?.percent) || 0,
      };
      book.lastReadAt = Date.now();
      lib.lastBookId = bookId;
      await store.saveLibrary();
      return true;
    })
  );

  /* ---------------- 配置 ---------------- */

  ipcMain.handle('config:get', wrap(async () => store.getConfig()));

  ipcMain.handle(
    'config:patch',
    wrap(async (_event, patch) => store.patchConfig(patch))
  );

  ipcMain.handle('secret:mask', wrap(async () => store.getApiKeyMask()));

  ipcMain.handle(
    'secret:set',
    wrap(async (_event, key) => store.setApiKey(key))
  );

  /* ---------------- 窗口控制 ---------------- */

  ipcMain.handle(
    'win:minimize',
    wrap(async () => {
      getWindow()?.minimize();
      return true;
    })
  );

  ipcMain.handle(
    'win:toggle-max',
    wrap(async () => {
      const win = getWindow();
      if (!win) return false;
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
      return win.isMaximized();
    })
  );

  ipcMain.handle(
    'win:close',
    wrap(async () => {
      getWindow()?.close();
      return true;
    })
  );

  ipcMain.handle(
    'win:is-max',
    wrap(async () => Boolean(getWindow()?.isMaximized()))
  );

  /* ---------------- 杂项 ---------------- */

  ipcMain.handle(
    'app:info',
    wrap(async () => ({
      version: require('../package.json').version,
      name: 'MyRead',
      dataDir: P.currentDataDir(),
      driver: process.versions.electron,
      node: process.versions.node,
      chrome: process.versions.chrome,
    }))
  );

  ipcMain.handle(
    'app:open-data-dir',
    wrap(async () => {
      await fs.ensureDir(P.currentDataDir());
      shell.openPath(P.currentDataDir());
      return true;
    })
  );

  ipcMain.handle(
    'app:open-external',
    wrap(async (_event, url) => {
      if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('只允许打开 http/https 链接');
      await shell.openExternal(url);
      return true;
    })
  );

  /* ---------------- 大模型 ---------------- */

  // 拿配置 + 已存的 Key，拼成一次请求要的参数
  async function llmParams(override = {}) {
    const cfg = await store.getConfig();
    const baseUrl = override.baseUrl || cfg.llm.baseUrl;
    const key = override.apiKey || (await store.getApiKey(baseUrl));
    return {
      baseUrl,
      apiKey: key,
      model: override.model || cfg.llm.model,
      targetLang: cfg.llm.targetLang,
      chunkChars: cfg.llm.chunkChars,
      concurrency: cfg.llm.concurrency,
      customPrompt: cfg.llm.customPrompt || '',
      showReasoning: cfg.llm.showReasoning !== false, // 默认开启
    };
  }

  ipcMain.handle(
    'llm:models',
    wrap(async (_event, override) => {
      const params = await llmParams(override || {});
      const res = await llm.listModels({ baseUrl: params.baseUrl, apiKey: params.apiKey });
      return { models: res.models, url: res.url, current: params.model };
    })
  );

  ipcMain.handle(
    'llm:test',
    wrap(async (_event, override) => {
      const params = await llmParams(override || {});
      return await llm.testConnection(params);
    })
  );

  /** 内置提示词原文，设置页展示与「恢复默认」用 */
  ipcMain.handle(
    'llm:builtin-prompt',
    wrap(async () => {
      const cfg = await store.getConfig();
      return {
        prompt: translator.BUILTIN_PROMPT(cfg.llm.targetLang, null),
        targetLang: cfg.llm.targetLang,
      };
    })
  );

  /**
   * 翻译测试项目：给一段原文，用当前配置原样跑一次，把
   * 提示词、思考过程、模型原始回复、解析结果、失败原因 全都摊出来。
   * 目的很明确：让「为什么不翻译」这个问题能被自己看懂。
   */
  ipcMain.handle(
    'llm:translate-test',
    wrap(async (event, payload) => {
      const cfg = await store.getConfig();
      const baseUrl = payload?.baseUrl || cfg.llm.baseUrl;
      const apiKey = await store.getApiKey(baseUrl);
      if (!apiKey) throw new Error('还没填 API Key');
      const model = payload?.model || cfg.llm.model;
      const text = String(payload?.text || '').trim();
      if (!text) throw new Error('先输入一段要翻译的原文');
      if (!model) throw new Error('还没选模型');

      const targetLang = cfg.llm.targetLang;
      const systemPrompt = translator.resolveSystemPrompt({
        customPrompt: cfg.llm.customPrompt,
        targetLang,
        glossary: null,
      });

      // 拆成段，行为跟真实翻译一致（这里只跑一块）
      const segs = text
        .split(/\n{2,}/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s, i) => ({ i, text: s }));

      const userMessage = segs.map((s) => `@@${s.i}@@\n${s.text}`).join('\n\n');

      const sender = event.sender;
      const send = (data) => {
        try {
          if (!sender.isDestroyed()) sender.send('llm:test-stream', data);
        } catch {
          /* 窗口关了就算了 */
        }
      };

      const started = Date.now();
      let reasoning = '';

      try {
        const res = await llm.chatStream({
          baseUrl,
          apiKey,
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessage },
          ],
          temperature: 0.72,
          maxTokens: 2048,
          timeoutMs: 120000,
          onReasoning: (_d, soFar) => {
            reasoning = soFar;
            send({ type: 'reasoning', text: soFar });
          },
        });

        const parsed = translator.parseReply(res.text || '', segs);
        const missing = segs.filter((s) => !parsed.has(s.i));
        // 只有「有标记且全译到」才算成功。JSON 兜底解析出来的不算 —— 那说明格式约定没被遵守
        const followsFormat = /@@\s*\d+\s*@@/.test(String(res.text || ''));

        return {
          ok: !res.truncated && followsFormat && missing.length === 0,
          model,
          baseUrl,
          ms: Date.now() - started,
          systemPrompt,
          userMessage,
          reasoning: res.reasoning || reasoning || '',
          rawReply: res.text || '',
          parsed: [...parsed.entries()].map(([i, v]) => ({ i, text: v.text })),
          segCount: segs.length,
          missing: missing.map((s) => s.i),
          followsFormat,
          usage: res.usage,
          diagnosis: res.truncated ? ['输出未完整结束，末段不能计为已译。'] : buildDiagnosis({ raw: res.text || '', parsed, missing, reasoning: res.reasoning || reasoning }),
        };
      } catch (err) {
        return {
          ok: false,
          model,
          baseUrl,
          ms: Date.now() - started,
          systemPrompt,
          userMessage,
          reasoning,
          error: err.message,
          diagnosis: [`请求就失败了：${err.message}`],
        };
      }
    })
  );

  /**
   * 把「为什么没译出来」翻译成人话。
   * 这是这个功能的全部价值所在，不要只回一句「失败」。
   *
   * 注意：这里的每个分支必须互斥，别出现「没输出标记」和「全部译出来了」同时说的蠢话。
   */
  function buildDiagnosis({ raw, parsed, missing, reasoning }) {
    const out = [];
    const text = String(raw || '');
    const hasMarkers = /@@\s*\d+\s*@@/.test(text);
    const parsedCount = parsed ? parsed.size : 0;

    if (!text.trim()) {
      out.push('模型返回了空内容。可能是：模型名不可用、被内容审核拦了、或 max_tokens 太小。');
      if (reasoning) out.push('但它给了思考过程 —— 说明模型在工作，只是最终没输出正文。');
      return out;
    }

    // 情况一：一个标记都没有 —— 格式彻底没对上
    if (!hasMarkers) {
      out.push('模型完全没输出 @@编号@@ 标记，所以无法把译文对回原段落。');
      if (text.trim().startsWith('{') || /"segs"\s*:/.test(text)) {
        out.push('它返回了 JSON —— 自定义提示词里有「用 JSON 输出」之类的要求，跟编号标记冲突了。');
        out.push('把提示词里关于输出格式的部分删掉，或者直接清空改用内置提示词。');
      } else if (/^(抱歉|对不起|我无法|无法|Sorry|I can)/i.test(text.trim())) {
        out.push('模型在道歉或拒答，通常是提示词让它觉得不该做这个任务，或者内容触发了审核。');
      } else {
        out.push('可能是提示词没把输出格式讲清楚，试试「清空（用内置）」再看一次。');
      }
      return out;
    }

    // 情况二：有标记，但有段漏了
    if (missing && missing.length) {
      out.push(`模型只译了 ${parsedCount} 段，漏了第 ${missing.map((s) => s.i).join('、')} 段。`);
      out.push('常见原因：段落太多或太长，模型自己收尾了。把设置里的「每块字数」调小一点再试。');
    } else {
      out.push(`全部 ${parsedCount} 段都译出来了，格式对得上，可以放心用。`);
    }

    if (!reasoning) {
      out.push('这次没有拿到思考过程。要么模型本身不返回（deepseek-chat 通常不返回），要么这个服务没透传 reasoning 字段。');
    }

    return out;
  }

  /* ---------------- 翻译 ---------------- */

  ipcMain.handle(
    'translate:status',
    wrap(async (_event, bookId, chapterIndex, segments, href) => {
      const book = await findBook(bookId);
      const chapter = assertChapter(book, chapterIndex, href);
      const status = await translator.translationStatus(book, chapterIndex, chapter.title, segments || []);
      const active = running.get(taskKey(bookId, chapterIndex));
      return {
        running: Boolean(active),
        todo: active?.todo,
        done: status.done,
        stale: status.stale,
        unmatched: status.unmatched,
        missing: status.missing,
        total: status.total,
        file: status.file,
        model: status.meta?.model || '',
        updated: status.meta?.updated || '',
        segs: Object.fromEntries(status.segs),
      };
    })
  );

  /* --------------------- 划选翻译的持久化 --------------------- */

  /**
   * 划译结果存在书目录的 .myread/manual.json 里，跟着书走。
   * 不放进译文目录：那是自动翻译的地盘，按章节序号命名，
   * 混进去会被人当成自动译文读取，而且换章重排时会被连带改名。
   */
  ipcMain.handle(
    'manual:list',
    wrap(async (_event, bookId, chapterHref) => {
      const book = await findBook(bookId);
      const store = await readManual(book.dir);
      const key = String(chapterHref || '');
      return { entries: store.chapters[key] || [] };
    })
  );

  ipcMain.handle(
    'manual:save',
    manualOperation(async (book, chapterHref, entry) => {
      const key = String(chapterHref || '');
      const src = String(entry?.src || '').trim();
      const dst = String(entry?.dst || '').trim();
      if (!key) throw new Error('缺少章节标识');
      if (!src || !dst) throw new Error('原文或译文为空，没有保存');

      const store = await readManual(book.dir);
      const list = store.chapters[key] || [];
      // 同一段原文只留一条：再划一次是覆盖，不是追加
      const at = list.findIndex((e) => e.src === src);
      const item = {
        src,
        dst,
        before: String(entry?.before || '').slice(-60),
        after: String(entry?.after || '').slice(0, 60),
        savedAt: Date.now(),
      };
      if (at >= 0) list[at] = item;
      else list.push(item);
      store.chapters[key] = list;

      await writeManual(book.dir, store);
      return { ok: true, count: list.length };
    })
  );

  ipcMain.handle(
    'manual:remove',
    manualOperation(async (book, chapterHref, src) => {
      const key = String(chapterHref || '');
      const store = await readManual(book.dir);
      const list = store.chapters[key] || [];
      const next = list.filter((e) => e.src !== String(src || '').trim());
      if (next.length) store.chapters[key] = next;
      else delete store.chapters[key];
      await writeManual(book.dir, store);
      return { ok: true, count: next.length };
    })
  );

  /** 清空本页：自动译文和手动译文一起清，别留下半套 */
  ipcMain.handle(
    'manual:clear',
    manualOperation(async (book, chapterHref) => {
      const key = String(chapterHref || '');
      const store = await readManual(book.dir);
      if (store.chapters[key]) {
        delete store.chapters[key];
        await writeManual(book.dir, store);
      }
      return { ok: true };
    })
  );

  async function findBook(bookId) {
    const lib = await store.getLibrary();
    const book = lib.books.find((b) => b.id === bookId);
    if (!book) throw new Error('书架里没有这本书');
    if (!fs.pathExists(book.dir)) throw new Error(`书目录已经不见了：${book.dir}`);
    return book;
  }

  /** 划译的存储文件路径 */
  function manualFile(bookDir) {
    return path.join(bookDir, P.PRIVATE_DIR, 'manual.json');
  }

  function manualOperation(operation) {
    return wrap(async (_event, bookId, ...args) => {
      const book = await findBook(bookId);
      return fs.serialize('manual:' + book.dir, () => operation(book, ...args));
    });
  }

  async function readManual(bookDir) {
    const file = manualFile(bookDir);
    if (!fs.pathExists(file)) return { version: 1, chapters: {} };
    const raw = await fs.readJson(file);
    if (!raw?.chapters || typeof raw.chapters !== 'object' || Array.isArray(raw.chapters)) {
      throw new Error('划译记录读取失败，已保留原文件');
    }
    return raw;
  }

  async function writeManual(bookDir, data) {
    const file = manualFile(bookDir);
    await fs.ensureDir(path.dirname(file));
    await fs.writeJsonAtomic(file, data);
  }

  /**
   * 划选翻译：用户在书页里手动选一段，直接把这段送去译。
   *
   * 为什么需要它：自动分段靠 DOM 结构猜，总有些地方猜不到
   * （表格单元格里、图片说明、写在 <div> 里的散文字、内联在按钮上的文字）。
   * 与其不断加启发式规则，不如给用户一个「我自己指给你看」的入口。
   *
   * 走非流式：一段话通常很短，等一次返回比分块流式更省事，也不用处理半句问题。
   */
  ipcMain.handle(
    'translate:selection',
    wrap(async (_event, payload = {}) => {
      const text = String(payload.text || '').trim();
      if (!text) throw new Error('先在这一页里选中要翻译的文字');
      if (text.length > 4000) throw new Error('选中的内容太长了（超过 4000 字），分几次选吧');

      const params = await llmParams(payload);
      if (!params.apiKey) throw new Error('还没填 API Key，先去设置里填上');
      if (!params.model) throw new Error('还没选模型');

      const prev = String(payload.before || '').trim().slice(-160);
      const next = String(payload.after || '').trim().slice(0, 160);

      const system = [
        `你是翻译引擎。把用户给的文本翻译成${params.targetLang}。`,
        '只输出译文本身，不要解释、不要引号、不要原文。',
        '保持原文的语气和分行；如果原文是半句话，就照半句话翻译。',
        prev || next ? '下面的上下文只用来判断词义和语气，不要翻译它。' : '',
      ]
        .filter(Boolean)
        .join('\n');

      const user = [
        prev ? `【前文，仅供参考】\n${prev}` : '',
        `【要翻译的文本】\n${text}`,
        next ? `【后文，仅供参考】\n${next}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const res = await llm.chatOnce({
        baseUrl: params.baseUrl,
        apiKey: params.apiKey,
        model: params.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.3,
        maxTokens: Math.min(8192, Math.max(512, Math.round(text.length * 2.2))),
      });

      if (res.finishReason && res.finishReason !== 'stop') throw new Error('划译输出不完整，已保留原译文，请重试');
      const dst = String(res.text || '').trim();
      if (!dst) throw new Error('模型没有返回译文，换个选段再试');
      return { src: text, dst };
    })
  );

  ipcMain.handle(
    'translate:chapter',
    wrap(async (event, payload) => {
      const { bookId, chapterIndex, segments, href, force = false } = payload || {};
      const book = await findBook(bookId);
      const chapter = assertChapter(book, chapterIndex, href);
      if (!Array.isArray(segments) || !segments.some((s) => s?.text?.trim()) ||
          segments.some((s, i) => s.i !== i || typeof s.text !== 'string')) {
        throw new Error('没有可译的正文或段落编号不连续，请重新打开这一章');
      }
      const key = taskKey(bookId, chapterIndex);
      if (running.has(key)) throw new Error('这一章正在翻译中，等它跑完');
      if (closing) throw new Error('正在关闭阅读器');

      const controller = new AbortController();
      const { promise: finished, resolve: finish } = Promise.withResolvers();
      const task = { controller, bookId, finished };
      running.set(key, task);
      const send = (data) => {
        const source = data.type === 'seg' ? segments[data.i]?.text : undefined;
        try {
          if (!event.sender.isDestroyed()) event.sender.send('translate:event', { ...data, key, href: chapter.href, source });
        } catch {
          /* 已关窗的任务仍要完成保存 */
        }
      };

      try {
        const existing = await translator.translationStatus(book, chapterIndex, chapter.title, segments);
        const todo = segments.filter((s) => s.text.trim() && (force || !existing.segs.has(s.i)));
        task.todo = todo.length;
        send({ type: 'start', total: segments.length, todo: todo.length, skipped: force ? 0 : existing.done.length });
        for (const [i, text] of existing.segs) {
          send({ type: 'seg', i, text, complete: true, cached: true });
        }
        const params = todo.length ? await llmParams(payload) : {};
        const res = todo.length ? await translator.translateChapter(
          book, chapterIndex, chapter.title, chapter.href, todo,
          {
            ...params, existing, force, signal: controller.signal,
            glossary: await readGlossary(book),
            sources: segments.map((s) => s.text),
            totalSegments: segments.length,
          },
          (ev) => { if (!controller.signal.aborted) send(ev); }
        ) : { ok: true, nothingToDo: true, translated: 0, failed: 0, errors: [], file: existing.file };

        book.translatedCount = await countTranslated(book);
        await store.saveLibrary();
        send({ type: 'done', ...res, translatedCount: book.translatedCount });
        return res;
      } catch (err) {
        send({ type: 'error', error: err.message });
        throw err;
      } finally {
        running.delete(key);
        finish();
      }
    })
  );

  ipcMain.handle(
    'translate:cancel',
    wrap(async (_event, bookId, chapterIndex) => {
      const task = running.get(taskKey(bookId, chapterIndex));
      if (!task) return { canceled: false };
      task.controller.abort();
      // 等最后一次合并写入结束后才允许清空或重新开始。
      await task.finished;
      return { canceled: true };
    })
  );

  ipcMain.handle(
    'translate:reveal',
    wrap(async (_event, bookId, chapterIndex) => {
      const lib = await store.getLibrary();
      const book = lib.books.find((b) => b.id === bookId);
      if (!book) throw new Error('书架里没有这本书');
      const chapter = book.chapters[chapterIndex];
      const file = translator.translationFile(book.dir, chapterIndex, chapter?.title);
      if (!fs.pathExists(file)) throw new Error('这一章还没有译文');
      shell.showItemInFolder(file);
      return true;
    })
  );

  ipcMain.handle(
    'translate:clear',
    wrap(async (_event, bookId, chapterIndex, href) => {
      const book = await findBook(bookId);
      const chapter = assertChapter(book, chapterIndex, href);
      const key = taskKey(bookId, chapterIndex);
      if (running.has(key)) throw new Error('这一章正在翻译，请先停止翻译');
      await translator.clearChapterTranslation(book, chapterIndex, chapter.title);
      book.translatedCount = await countTranslated(book);
      await store.saveLibrary();
      return true;
    })
  );

  ipcMain.handle(
    'translate:progress',
    wrap(async (_event, bookId, chapterIndex) => {
      const key = taskKey(bookId, chapterIndex);
      return { running: running.has(key) };
    })
  );
}

/** 找这本书的入口文件（用于「在文件夹中显示」时选中它） */
function localEntryFile(book) {
  const candidates = [];
  if (book.entryRel) candidates.push(book.entryRel);
  candidates.push(
    'index.html', 'index.htm', 'index.xhtml',
    'default.html', 'default.htm', 'main.html', 'main.htm'
  );
  for (const rel of candidates) {
    if (!rel) continue;
    const abs = path.join(book.dir, rel);
    if (fs.pathExists(abs)) return abs;
  }
  return null;
}

/** 读术语表（书目录内 .myread/glossary.json） */
async function readGlossary(book) {
  const file = path.join(book.dir, P.PRIVATE_DIR, 'glossary.json');
  const data = await fs.readJson(file, null);
  if (!data || typeof data !== 'object') return null;
  // 只接受 源词 -> 译词 的纯字符串映射
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string' && k.trim() && v.trim()) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** 统计这本书已译多少章 */
async function countTranslated(book) {
  let n = 0;
  for (let i = 0; i < book.chapters.length; i += 1) {
    const file = translator.translationFile(book.dir, i, book.chapters[i].title);
    if (fs.pathExists(file)) n += 1;
  }
  return n;
}

module.exports = { registerIpc, stopTranslations };
