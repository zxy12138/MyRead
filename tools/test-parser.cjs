'use strict';
require('./electron-stub.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { scanBook } = require('../app/main/parser');

const root = path.resolve(os.tmpdir());
let dir, book;
test.before(async () => {
  dir = await fs.mkdtemp(path.join(root, 'myread-parser-'));
  // 临时目录仅包含新建的测试页。重复链接和外链都不应出现在章节列表里。
  await fs.writeFile(path.join(dir, 'index.html'), `<!doctype html>
  <html lang="ja"><head>
    <meta charset="utf-8">
    <title>青い船の旅</title>
    <meta name="author" content="テスト作者">
    <meta property="og:image" content="assets/cover.png">
  </head>
  <body>
    <a href="1.html">第一章　出発</a>
    <a href="2.html">第二章　波</a>
    <a href="2.html#section">重複</a>
    <a href="https://example.invalid/">外部</a>
    <a href="3.html">第三章　星</a>
    <a href="4.html">第四章　港</a>
  </body></html>`);
  for (const name of ['1', '2', '3', '4']) {
    await fs.writeFile(path.join(dir, name + '.html'), '<p>青い船です。</p>');
  }
  book = await scanBook(dir);
});
test.after(async () => {
  if (!dir) return;
  assert.equal(path.dirname(dir), root);
  assert.match(path.basename(dir), /^myread-parser-/);
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 });
});

test('目录页标题', () => assert.equal(book.title, '青い船の旅'));
test('作者元数据', () => assert.equal(book.author, 'テスト作者'));
test('封面相对路径', () => assert.equal(book.coverRel, 'assets/cover.png'));
test('章节数含入口页', () => assert.equal(book.chapters.length, 5));
test('入口页为第 0 章', () => {
  assert.equal(book.chapters[0].i, 0);
  assert.equal(book.chapters[0].href, 'index.html');
  assert.equal(book.chapters[0].entry, true);
});
test('首章标题保留全角空格', () => assert.equal(book.chapters[1].title, '第一章　出発'));
test('末章标题', () => assert.equal(book.chapters[4].title, '第四章　港'));
test('过滤重复链接和外链并保持章节顺序', () => {
  assert.deepEqual(book.chapters.map(c => c.href), ['index.html', '1.html', '2.html', '3.html', '4.html']);
});
test('UTF-8 正确解码', () => {
  assert.doesNotMatch(book.title + book.author + book.chapters.map(c => c.title).join(''), /\ufffd/);
});
