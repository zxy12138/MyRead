'use strict';
// node --test tools/test-stream-reliability.cjs  全部请求使用内存响应，译文写入临时目录。
require('./electron-stub.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const llm = require('../app/main/llm-client');
const translator = require('../app/main/translator');

const options = { baseUrl: 'https://example.invalid', model: 'fixture', apiKey: require('node:crypto').randomUUID(), messages: [] };
const packet = (content, finish_reason = null, usage = null) =>
  'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason }], usage });
const reply = (parts, finish = 'stop') => new Response([
  ...parts.map((part) => packet(part)),
  packet('', finish, { prompt_tokens: 3, completion_tokens: 1 }),
  'data: [DONE]\r\n',
].join('\r\n\r\n'));

async function translate(t, ids, respond, opts = {}, onEvent) {
  const temp = path.resolve(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(temp, 'myread-stream-'));
  t.after(async () => {
    assert.equal(path.dirname(dir), temp);
    assert.match(path.basename(dir), /^myread-stream-/);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const book = { dir, chapters: [{ href: 'page.html', title: 'page' }] };
  const requests = [];
  const events = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    const requested = [...body.messages.at(-1).content.matchAll(/@@(\d+)@@/g)].map((m) => Number(m[1]));
    requests.push(requested);
    return respond(requested, requests.length, init.signal);
  });
  const sources = Array.from({ length: Math.max(...ids) + 1 }, (_, i) => 'src' + i);
  const todo = ids.map((i) => ({ i, text: sources[i] }));
  const result = await translator.translateChapter(book, 0, 'page', 'page.html', todo, {
    ...options, sources, totalSegments: sources.length, ...opts,
  }, (ev) => { events.push(ev); onEvent?.(ev); });
  const { segs } = await translator.readChapterTranslation(book, 0, 'page');
  return { result, requests, events, segs };
}

test('UTF-8 字节切分、末包无换行、无结束原因、坏包与非流式网关', async (t) => {
  const bytes = Buffer.from(': keepalive\r\n\r\n' + packet('前') + '\r\n\r\n' + packet('后。', 'stop'));
  const cases = [
    new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    })),
    new Response(packet('半句')),
    new Response([packet('前'), 'data: {', packet('后', 'stop')].join('\n\n')),
    Response.json({ choices: [{ message: { content: '完整' }, finish_reason: 'stop' }] }),
    new Response(packet('误标的流', 'stop'), { headers: { 'content-type': 'application/json' } }),
  ];
  t.mock.method(globalThis, 'fetch', async () => cases.shift());
  const res = await llm.chatStream(options);
  assert.equal(res.text, '前后。');
  assert.equal(res.truncated, false);
  assert.equal((await llm.chatStream(options)).truncated, true);
  await assert.rejects(llm.chatStream(options), /不完整/);
  assert.equal((await llm.chatStream(options)).text, '完整');
  assert.equal((await llm.chatStream(options)).text, '误标的流');
});

test('跳号只补缺段，拒绝跨块和重复编号，每段只完成一次', async (t) => {
  const { result, requests, events, segs } = await translate(t, [1, 3, 6], (_, n) => n === 1
    ? reply(['@@0@@错误@@1@@甲@@1@@覆盖@@3@@\n@@6@@丙', '。', ' '])
    : reply(['@@1@@覆盖@@3@@乙']));
  assert.deepEqual(requests, [[1, 3, 6], [3]]);
  assert.deepEqual([...segs], [[1, '甲'], [3, '乙'], [6, '丙。']]);
  assert.equal(result.ok, true);
  assert.equal(result.translated, 3);
  assert.deepEqual(result.usage, { prompt_tokens: 6, completion_tokens: 2 });
  assert.deepEqual(events.filter((e) => e.complete).map((e) => e.i), [1, 6, 3]);
  assert.deepEqual(events.filter((e) => e.partial && e.i === 6).map((e) => e.text), ['丙', '丙。']);
  assert.ok(events.every((e) => e.i !== 0));
  assert.deepEqual(events.filter((e) => e.type === 'progress').map((e) => [e.doneChunks, e.total]), [[1, 3]]);
});

test('乱序截断丢弃真正末段，拆块不额外增加完成数', async (t) => {
  const { result, requests, events, segs } = await translate(t, [0, 1, 2], (ids, n) => n === 1
    ? reply(['@@2@@丙@@0@@半'], 'length')
    : reply([ids[0] === 0 ? '@@0@@甲' : '@@1@@乙']));
  assert.deepEqual(requests, [[0, 1, 2], [0], [1]]);
  assert.deepEqual([...segs], [[0, '甲'], [1, '乙'], [2, '丙']]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(events.filter((e) => e.type === 'split').length, 1);
  assert.equal(events.filter((e) => e.type === 'progress').length, 1);
});

test('反复截断或漏段后准确报告失败，不写入部分预览', async (t) => {
  const { result, requests, segs } = await translate(t, [0, 1], (_, n) =>
    n === 1 ? reply(['@@0@@甲']) : reply(['@@1@@未完'], 'length'));
  assert.deepEqual(requests, [[0, 1], [1], [1]]);
  assert.deepEqual([...segs], [[0, '甲']]);
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(result.translated, 1);
});

test('正常结束但仍缺段不能误报成功，JSON 和行号也要校验', async (t) => {
  const { result, requests, segs } = await translate(t, [0, 1, 2], (_, n) =>
    reply([n === 1 ? '@@0@@甲' : '{"segs":[{"i":0,"t":"覆盖"},{"i":1,"t":"乙"}]}']));
  assert.deepEqual(requests, [[0, 1, 2], [1, 2]]);
  assert.deepEqual([...segs], [[0, '甲'], [1, '乙']]);
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  const lines = translator.parseReply('1. 跳过\n1234. 保留', [{ i: 1234 }]);
  assert.deepEqual([...lines.keys()], [1234]);
});

test('并发补译不能覆盖其他块，进度按原始分块统计', async (t) => {
  const { result, events, segs } = await translate(t, [0, 1, 2], ([i]) =>
    reply(['@@' + ((i + 1) % 3) + '@@覆盖@@' + i + '@@译' + i]), { chunkChars: 4, concurrency: 2 });
  assert.deepEqual([...segs], [[0, '译0'], [1, '译1'], [2, '译2']]);
  assert.deepEqual(events.filter((e) => e.type === 'progress').map((e) => e.doneChunks), [1, 2, 3]);
  assert.equal(result.translated, 3);
});

test('网关无输出或明确拒答时不继续拆分请求', async (t) => {
  const { requests, result, segs } = await translate(t, [0, 1, 2, 3], ([i]) =>
    i === 0 ? new Response('') : reply(['@@2@@未完成'], 'content_filter'), { chunkChars: 8 });
  assert.deepEqual(requests, [[0, 1], [2, 3]]);
  assert.equal(result.failed, 4);
  assert.equal(result.ok, false);
  assert.equal(segs.size, 0);
});

test('取消后仅写已完成段，停止后续请求且不报块错误', async (t) => {
  const controller = new AbortController();
  let requestSignal;
  const { requests, events, segs } = await translate(t, [0, 1, 2], (_ids, _n, signal) => {
    requestSignal = signal;
    return reply(['@@0@@甲@@1@@半', '句']);
  }, { chunkChars: 8, concurrency: 1, signal: controller.signal }, (e) => {
    if (e.partial) controller.abort();
  });
  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(requests, [[0, 1]]);
  assert.deepEqual([...segs], [[0, '甲']]);
  assert.ok(events.every((e) => e.type !== 'chunkError'));
});
