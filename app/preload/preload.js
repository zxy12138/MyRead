'use strict';
// 渲染进程与主进程之间唯一的通道。渲染进程拿不到 Node，只能调用这里列出的方法。

const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res || res.ok !== true) {
    const err = new Error(res?.error || '主进程未返回结果');
    err.channel = channel;
    throw err;
  }
  return res.data;
}

/** 把书内相对路径转成 book:// 地址，逐段编码，避免把 / 也编掉 */
function bookUrl(bookId, rel) {
  if (!bookId || !rel) return null;
  const safe = String(rel)
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `book://${String(bookId).toLowerCase()}/${safe}`;
}

/**
 * 书页地址：app://myread/__book/<bookId>/<相对路径>
 * 必须走 app:// 而不是 file://，否则 iframe 是独立源，父页面拿不到 DOM，
 * 也没法统一把编码转成 UTF-8。
 */
function bookPageUrl(bookId, rel) {
  if (!bookId) return null;
  const safe = String(rel || 'index.html')
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `app://myread/__book/${String(bookId).toLowerCase()}/${safe}`;
}

contextBridge.exposeInMainWorld('myread', {
  library: {
    list: () => call('library:list'),
    pick: (opts) => call('library:pick', opts || {}),
    importDir: (dir) => call('library:import', dir),
    importMany: (dirs) => call('library:importMany', dirs),
    rescan: (id) => call('library:rescan', id),
    /** 书库排序：传按新顺序排好的 id 数组 */
    reorder: (orderedIds) => call('library:reorder', orderedIds),
    remove: (id) => call('library:remove', id),
    updateMeta: (id, patch) => call('library:update-meta', id, patch),
    reveal: (id) => call('library:reveal', id),
    setLast: (id) => call('library:set-last', id),
    setAllowScripts: (id, allow) => call('library:set-allow-scripts', id, allow),
  },
  chapter: {
    read: (bookId, index, href) => call('chapter:read', bookId, index, href),
    ensure: (bookId, href, title) => call('chapter:ensure', bookId, href, title),
  },
  progress: {
    save: (bookId, progress) => call('progress:save', bookId, progress),
  },
  llm: {
    /** 拉可用模型列表 */
    models: (override) => call('llm:models', override),
    /** 两步测试：列模型 + 真翻一句 */
    test: (override) => call('llm:test', override),
    /** 内置提示词原文，用于展示与恢复默认 */
    builtinPrompt: () => call('llm:builtin-prompt'),
    /** 翻译测试项目：给一段原文，跑完整一次，返回诊断 */
    translateTest: (payload) => call('llm:translate-test', payload),
    /** 订阅测试过程的思考流 */
    onTestStream: (cb) => {
      const handler = (_event, data) => cb(data);
      ipcRenderer.on('llm:test-stream', handler);
      return () => ipcRenderer.removeListener('llm:test-stream', handler);
    },
  },
  translate: {
    status: (bookId, index, segments, href) => call('translate:status', bookId, index, segments, href),
    chapter: (payload) => call('translate:chapter', payload),
    /** 划选翻译：把用户手动选中的一段送去译 */
    selection: (payload) => call('translate:selection', payload),
    /** 划译结果的持久化（存在书目录的 .myread/manual.json） */
    manual: {
      list: (bookId, chapterHref) => call('manual:list', bookId, chapterHref),
      save: (bookId, chapterHref, entry) => call('manual:save', bookId, chapterHref, entry),
      remove: (bookId, chapterHref, src) => call('manual:remove', bookId, chapterHref, src),
      clear: (bookId, chapterHref) => call('manual:clear', bookId, chapterHref),
    },
    cancel: (bookId, index) => call('translate:cancel', bookId, index),
    reveal: (bookId, index) => call('translate:reveal', bookId, index),
    clear: (bookId, index, href) => call('translate:clear', bookId, index, href),
    isRunning: (bookId, index) => call('translate:progress', bookId, index),
    /** 订阅流式进度。返回取消订阅函数 */
    onEvent: (cb) => {
      const handler = (_event, data) => cb(data);
      ipcRenderer.on('translate:event', handler);
      return () => ipcRenderer.removeListener('translate:event', handler);
    },
  },
  config: {
    get: () => call('config:get'),
    patch: (patch) => call('config:patch', patch),
  },
  secret: {
    mask: () => call('secret:mask'),
    set: (key) => call('secret:set', key),
  },
  win: {
    minimize: () => call('win:minimize'),
    toggleMax: () => call('win:toggle-max'),
    close: () => call('win:close'),
    isMax: () => call('win:is-max'),
    onMaxChanged: (cb) => {
      const handler = (_event, value) => cb(value);
      ipcRenderer.on('win:max-changed', handler);
      return () => ipcRenderer.removeListener('win:max-changed', handler);
    },
  },
  app: {
    info: () => call('app:info'),
    openDataDir: () => call('app:open-data-dir'),
  },
  /** 站外链接交给系统浏览器 */
  openExternal: (url) => call('app:open-external', url),
  bookUrl,
  bookPageUrl,
});
