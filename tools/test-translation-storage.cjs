'use strict';
// node --test tools/test-translation-storage.cjs
// 只使用新建的临时书目录和内存模型，读写仍走正式的 Markdown 与对位表实现。
require('./electron-stub.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const io = require('../app/main/fs-service');
const llm = require('../app/main/llm-client');
const tr = require('../app/main/translator');

const segments = (sources) => sources.map((text, i) => ({ i, text }));
const read = (file) => fs.readFile(file, 'utf8');
const abc = ['A', 'B', 'C'];

async function fixture(t, answer = (ids) => ids.map((i) => '@@' + i + '@@新' + i).join('\n')) {
  const temp = path.resolve(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(temp, 'myread-storage-'));
  t.after(async () => {
    assert.equal(path.dirname(dir), temp);
    assert.match(path.basename(dir), /^myread-storage-/);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const book = { dir, chapters: [{ title: '甲章', href: 'a.html' }, { title: '乙章', href: 'b.html' }] };
  const requests = [];
  t.mock.method(llm, 'chatStream', async ({ messages }) => {
    const ids = [...messages.at(-1).content.matchAll(/@@(\d+)@@/g)].map((m) => Number(m[1]));
    requests.push(ids);
    return { text: await answer(ids), truncated: false, finishReason: 'stop' };
  });
  const map = (i = 0) => path.join(dir, '.myread', 'map', String(i + 1).padStart(4, '0') + '.json');
  const save = (sources, values, i = 0) => tr.writeChapterTranslation(book, i, book.chapters[i].title,
    new Map([...values.entries()].filter(([, text]) => text)),
    { chapterHref: book.chapters[i].href, sources, totalSegments: sources.length });
  const status = (sources, i = 0) => tr.translationStatus(book, i, book.chapters[i].title, segments(sources));
  const run = async (sources, opts = {}) => {
    const existing = await status(sources);
    const todo = segments(sources).filter((s) => s.text && (opts.force || !existing.segs.has(s.i)));
    const { title, href } = book.chapters[0];
    return tr.translateChapter(book, 0, title, href, todo, {
      baseUrl: 'https://example.invalid/v1', model: 'fixture', apiKey: require('node:crypto').randomUUID(), sources, totalSegments: sources.length, existing, ...opts,
    });
  };
  return { book, requests, save, status, map, run };
}

test('旧版译文手工改成 CRLF 后只补第二段，重新打开保留首尾且不重复请求', async (t) => {
  const { save, status, run, requests, map } = await fixture(t);
  const { file } = await save(abc, ['甲', null, '丙']);
  const { chapter, hashes } = await io.readJson(map());
  await fs.writeFile(map(), JSON.stringify({ chapter, hashes }));
  await fs.writeFile(file, (await read(file)).replace(/^layout:.*\n/m, '')
    .replace(/\n/g, '\r\n').replace('甲\r\n\r\n', '手工甲\r\n \r\n'));
  assert.deepEqual((await status(abc)).missing, [1]);
  const result = await run(abc);
  assert.equal(result.ok, true);
  assert.equal(result.saved, 1);
  const fresh = await status(abc);
  assert.deepEqual([...fresh.segs], [[0, '手工甲'], [1, '新1'], [2, '丙']]);
  assert.equal(fresh.meta.translated, '3');
  assert.equal((await run(abc)).nothingToDo, true);
  assert.deepEqual(requests, [[1]]);
});

test('重译部分失败时逐段保留旧译文，整章请求失败时原文件不动', async (t) => {
  let failAll = false;
  const { book, save, run, status } = await fixture(t, ([i]) => {
    if (failAll || i === 1) throw new Error('模拟离线');
    return '@@' + i + '@@成功' + i;
  });
  const { file } = await save(abc, ['旧甲', '旧乙', '旧丙']);
  const before = await read(file);
  const partial = await run(abc, { force: true, chunkChars: 1 });
  assert.equal(partial.ok, false);
  assert.equal(partial.failed, 1);
  assert.deepEqual([...(await status(abc)).segs.values()], ['成功0', '旧乙', '成功2']);
  const backups = path.join(book.dir, '.myread', 'backups');
  assert.equal(await read(path.join(backups, (await fs.readdir(backups))[0])), before);
  const after = await read(file);
  failAll = true;
  assert.equal((await run(abc, { force: true })).saved, 0);
  assert.equal(await read(file), after);
});

test('并发块乱序完成，合并写入保留已译段与所有新增段', async (t) => {
  const gate = Promise.withResolvers();
  const { save, status, run, requests } = await fixture(t, async ([i]) => {
    if (i === 1) await gate.promise;
    else gate.resolve();
    return '@@' + i + '@@译' + i;
  });
  const sources = ['A', 'B', 'C', 'D', 'E'];
  await save(sources, ['原甲', null, null, '原丁']);
  const result = await run(sources, { concurrency: 3, chunkChars: 1 });
  assert.deepEqual(requests, [[1], [2], [4]]);
  assert.equal(result.saved, 3);
  assert.deepEqual([...(await status(sources)).segs.values()], ['原甲', '译1', '译2', '原丁', '译4']);
});

test('插图移动、重复段及原文变更按出现次序对位，缺段与失效段单独补译', async (t) => {
  const { save, status, run, requests } = await fixture(t);
  await save(['A', '', 'B', 'B', 'C', 'D'], ['甲', null, null, '乙二', '丙', '丁']);
  const changed = ['B', 'C', '', 'B', 'A', 'E'];
  const before = await status(changed);
  assert.deepEqual([...before.segs], [[1, '丙'], [3, '乙二'], [4, '甲']]);
  assert.ok(before.stale.includes(5));
  assert.equal(before.unmatched, true);
  assert.equal((await run(changed)).ok, true);
  assert.deepEqual(requests, [[0, 5]]);
  assert.deepEqual([...(await status(changed)).segs], [[0, '新0'], [1, '丙'], [3, '乙二'], [4, '甲'], [5, '新5']]);
});

test('只有对位表丢失时，整章布局相同才复用段号', async (t) => {
  const { map, save, status } = await fixture(t);
  await save(abc, ['甲', '乙', '丙']);
  await fs.unlink(map());
  assert.deepEqual((await status(abc)).done, [0, 1, 2]);
  assert.equal((await status(['B', 'A', 'C'])).segs.size, 0);
});

test('正文连续写入失败后依旧能按磁盘正文的布局找回旧译文', async (t) => {
  const { save, status, run } = await fixture(t);
  const { file } = await save(abc, ['甲', '乙', '丙']);
  const original = await read(file);
  t.mock.method(io, 'writeTextAtomic', async () => { throw new Error('模拟磁盘写满'); });
  for (const sources of [['C', 'X', 'A'], ['C', 'Y', 'A']]) {
    const result = await run(sources);
    assert.equal(result.ok, false);
    assert.match(result.saveError, /模拟磁盘写满/);
    assert.equal(result.saved, 0);
    assert.equal(await read(file), original);
    assert.deepEqual([...(await status(sources)).segs], [[0, '丙'], [2, '甲']]);
  }
});

test('翻译时用户改了 Markdown，保留外部修改并返回保存错误', async (t) => {
  const { save, status, run } = await fixture(t, async () => {
    await fs.writeFile(file, (await read(file)).replace('原译', '人工修订'));
    return '@@1@@新段';
  });
  const { file } = await save(abc, ['原译', null, '丙']);
  const result = await run(abc);
  assert.equal(result.ok, false);
  assert.ok(result.saveError);
  assert.deepEqual([...(await status(abc)).segs], [[0, '人工修订'], [2, '丙']]);
});

test('重扫互换章节并改名时对位表同行，清空只移除目标章节的正文和表', async (t) => {
  const { book, map, save, status } = await fixture(t);
  await save(['A'], ['甲']);
  await save(['B'], ['乙'], 1);
  book.chapters = [{ title: '新乙', href: 'b.html' }, { title: '新甲', href: 'a.html' }];
  assert.equal((await tr.realignTranslations(book.dir, book.chapters)).moved, 2);
  assert.equal((await status(['A'], 1)).segs.get(0), '甲');
  const { file, segs } = await status(['B']);
  assert.equal(segs.get(0), '乙');
  assert.equal((await io.readJson(map())).chapter, 'b.html');
  assert.equal((await io.readJson(map(1))).chapter, 'a.html');
  await tr.clearChapterTranslation(book, 0, '新乙');
  assert.equal(io.pathExists(file), false);
  assert.equal(io.pathExists(map()), false);
  assert.equal(io.pathExists(map(1)), true);
  assert.equal((await status(['A'], 1)).segs.get(0), '甲');
});

test('重扫遇到同名手工文件或清空时发现章节身份冲突，原件都保留', async (t) => {
  const { book, save, map } = await fixture(t);
  const { file } = await save(['A'], ['甲']);
  const target = tr.translationFile(book.dir, 0, '新标题');
  await fs.writeFile(target, '人工文件');
  await assert.rejects(tr.realignTranslations(book.dir, [{ title: '新标题', href: 'a.html' }]));
  assert.equal(await read(target), '人工文件');
  book.chapters[0].href = 'other.html';
  await assert.rejects(tr.clearChapterTranslation(book, 0, '甲章'));
  assert.match(await read(file), /甲/);
  assert.equal((await io.readJson(map())).chapter, 'a.html');
});

test('超长单段分批请求，全部完成才写回；中途断开保留原译文', async (t) => {
  const source = '甲'.repeat(511) + '🌅' + '乙'.repeat(508) + '。尾句。';
  const { save, run, status, requests } = await fixture(t, () => {
    if (requests.length === 2) throw new Error('第二部分中断');
    return '@@0@@完成' + requests.length;
  });
  await save([source], ['整段旧译文']);
  const interrupted = await run([source], { force: true, chunkChars: 512 });
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.saved, 0);
  assert.equal((await status([source])).segs.get(0), '整段旧译文');
  const complete = await run([source], { force: true, chunkChars: 512 });
  assert.equal(complete.ok, true);
  assert.equal(complete.saved, 1);
  assert.equal((await status([source])).segs.get(0), '完成3 完成4 完成5');
  const parts = llm.chatStream.mock.calls.slice(2).map(({ arguments: [args] }) => args.messages.at(-1).content.slice(6));
  assert.equal(parts.join(''), source);
  assert.ok(parts.every(s => s.length <= 512 && s.isWellFormed()));
});
