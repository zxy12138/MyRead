'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const electron = require('./electron-stub.cjs');
const vault = new Map();
electron.safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString(value) {
    const id = crypto.randomUUID();
    vault.set(id, value);
    return Buffer.from(id);
  },
  decryptString(blob) {
    if (!vault.has(blob.toString())) throw new Error('unreadable');
    return vault.get(blob.toString());
  },
};
const paths = require('../app/main/paths');
const store = require('../app/main/store');
const llm = require('../app/main/llm-client');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myread-test-'));
const original = 'https://example.invalid/v1';
const other = 'https://other.invalid/v1';
paths.resolveDataDir(root);

test.after(() => {
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^myread-test-/);
  fs.rmSync(root, {recursive:true, force:true});
});

test('首次启动不带书籍、模型、地址、密钥或自定义提示词', async () => {
  const {llm: config} = await store.getConfig();
  for (const name of ['baseUrl', 'model', 'customPrompt']) assert.equal(config[name], '');
  assert.equal((await store.getLibrary()).books.length, 0);
  assert.equal(await store.getApiKey(), '');
  assert.throws(() => llm.endpoint('', 'models'));
  assert.equal(fs.existsSync(paths.credentialFile()), false);
});
test('密钥只交给选定接口，界面只读取保存状态', async () => {
  const value = crypto.randomUUID();
  await store.patchConfig({llm:{baseUrl:original}});
  await store.setApiKey(value);
  assert.deepEqual(await store.getApiKeyMask(), {hasKey:true});
  assert.equal(await store.getApiKey(original), value);
  for (const name of [paths.credentialFile(), paths.configFile()]) {
    assert.ok(!fs.readFileSync(name).includes(value));
  }
  await assert.rejects(store.getApiKey(other));
  await store.patchConfig({llm:{baseUrl:other}});
  assert.equal(await store.getApiKey(), '');
  await store.patchConfig({llm:{baseUrl:original}});
  assert.equal(await store.getApiKey(), value);
});
test('系统安全存储不可用时拒绝写明文，解锁失败时不把密文当成密钥', async t => {
  const before = fs.readFileSync(paths.credentialFile());
  const stub = t.mock.method(electron.safeStorage, 'isEncryptionAvailable', () => false);
  await assert.rejects(store.setApiKey(crypto.randomUUID()));
  assert.deepEqual(before, fs.readFileSync(paths.credentialFile()));
  stub.mock.restore();
  vault.clear();
  await assert.rejects(store.getApiKey());
});
test('不保存带凭据的接口地址，远程请求仅使用 HTTPS 并拒绝跳转', async t => {
  for (const url of [original.replace('://', '://user@'), original+'?query=value', 'http://example.invalid']) {
    await assert.rejects(store.patchConfig({llm:{baseUrl:url}}));
  }
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push(options.redirect);
    return Response.json({data:[]});
  });
  await llm.listModels({baseUrl:original, apiKey:crypto.randomUUID()});
  assert.deepEqual(calls, ['error']);
});
