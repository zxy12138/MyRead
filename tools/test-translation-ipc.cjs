'use strict';
// node --test tools/test-translation-ipc.cjs
// 只替换 Electron 通道和模型，实际走应用的书架、IPC、文件协议、持久化与取消逻辑。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { handlers, protocols } = require('./electron-stub.cjs');
const paths = require('../app/main/paths');
const llm = require('../app/main/llm-client');
const store = require('../app/main/store');
const tr = require('../app/main/translator');
const ipc = require('../app/main/ipc');
const scheme = require('../app/main/protocols');
const events = [];
const sender = { isDestroyed: () => false, send: (key, ev) => events.push(ev) };
const call = async (key, ...args) => {
  const res = await handlers.get(key)({ sender }, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.data;
};
const root = path.resolve(os.tmpdir());
const sources = ['第一行', '', '第二行', '第三行'];
const segments = sources.map((text, i) => ({ text, i }));
let tmp, dir, book;
const task = () => ({ bookId: book.id, chapterIndex: 0, href: 'index.html', segments });
const status = () => call('translate:status', book.id, 0, segments, 'index.html');

test.before(async () => {
  tmp = await fs.mkdtemp(path.join(root, 'myread-ipc-'));
  dir = path.join(tmp, 'fixture');
  paths.resolveDataDir(path.join(tmp, 'data'));
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'index.html'), '<title>临时测试书</title><p>正文</p>');
  await store.patchConfig({ llm: { baseUrl: 'https://example.invalid/v1', model: 'fixture' } });
  store.getApiKey = async () => 'fixture';
  ipc.registerIpc({ getWindow: () => null });
  scheme.install();
  book = await call('library:import', dir);
});
test.after(async () => {
  assert.equal(path.dirname(tmp), root);
  assert.match(path.basename(tmp), /^myread-ipc-/);
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 4 });
});

test('单文件书、目录外链接、带百分号的文件名和 XHTML 可重开', async () => {
  assert.equal(book.chapters.length, 1);
  const rel = '100%测试.xhtml';
  await fs.writeFile(path.join(dir, rel), '<html><body><p>末段</p></body></html>');
  const chapter = await call('chapter:ensure', book.id, rel, '第二章');
  assert.equal(chapter.i, 1);
  assert.equal((await call('chapter:ensure', book.id, rel, '')).i, 1);
  const url = scheme.bookPagePath(book.id, rel);
  const response = await protocols.get('app')({ url });
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(await response.text(), /末段/);
  assert.match((await call('chapter:read', book.id, 1, rel)).html, /末段/);
  const saved = JSON.parse(await fs.readFile(paths.libraryFile(), 'utf8'));
  assert.equal(saved.books[0].chapters[1].href, rel);
});

test('实际翻译入口只补缺段，跳过图片，原文完整时不再请求', async (t) => {
  await tr.writeChapterTranslation(book, 0, book.chapters[0].title, new Map([[0, '旧一'], [3, '旧三']]),
    { sources, totalSegments: 4, chapterHref: 'index.html' });
  const stream = t.mock.method(llm, 'chatStream', async ({ messages }) => {
    assert.equal(messages[1].content, '@@2@@\n第二行');
    return { text: '@@2@@\n新二' };
  });
  assert.equal((await call('translate:chapter', task())).saved, 1);
  assert.deepEqual((await status()).segs, { 0: '旧一', 2: '新二', 3: '旧三' });
  assert.equal((await call('translate:chapter', task())).nothingToDo, true);
  assert.equal(stream.mock.callCount(), 1);
  assert.ok(events.every((ev) => ev.key === book.id + ':0' && ev.href === 'index.html'));
  assert.ok(events.filter((ev) => ev.type === 'seg').every((ev) => ev.source === sources[ev.i]));
});

test('重译中途取消后先完成保存，未完成段保留旧译，再清空不会复活', async (t) => {
  const gate = Promise.withResolvers();
  t.mock.method(llm, 'chatStream', async ({ onDelta, signal }) => {
    onDelta('', '@@0@@新一@@2@@半句');
    gate.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('canceled');
  });
  const job = call('translate:chapter', { ...task(), force: true });
  await gate.promise;
  assert.equal((await status()).running, true);
  assert.equal((await call('translate:cancel', book.id, 0)).canceled, true);
  const result = await job;
  assert.equal(result.canceled, true);
  assert.equal(result.saved, 1);
  const current = await status();
  assert.equal(current.running, false);
  assert.deepEqual(current.segs, { 0: '新一', 2: '新二', 3: '旧三' });
  await call('translate:clear', book.id, 0, 'index.html');
  assert.deepEqual((await status()).segs, {});
});

test('同时保存多条划译不会互相覆盖，清空本章不影响其他章节', async () => {
  const save = (src, chapter = 'index.html') => call('manual:save', book.id, chapter, { src, dst: '译' + src });
  await Promise.all([save('甲'), save('乙'), save('丙', '100%测试.xhtml')]);
  assert.equal((await call('manual:list', book.id, 'index.html')).entries.length, 2);
  await call('manual:clear', book.id, 'index.html');
  assert.equal((await call('manual:list', book.id, '100%测试.xhtml')).entries[0].dst, '译丙');
});

test('退出时终止模型请求，等待整段落盘后返回', async (t) => {
  const gate = Promise.withResolvers();
  t.mock.method(llm, 'chatStream', async ({ signal, onDelta }) => {
    onDelta('', '@@0@@已完成@@2@@未完成');
    gate.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('canceled');
  });
  const job = call('translate:chapter', task());
  await gate.promise;
  await ipc.stopTranslations();
  assert.equal((await job).canceled, true);
  assert.deepEqual((await status()).segs, { 0: '已完成' });
});
