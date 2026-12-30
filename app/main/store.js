'use strict';
// 应用级持久化：书架索引 + 用户配置 + 加密密钥。

const { safeStorage } = require('electron');
const { libraryFile, configFile, credentialFile } = require('./paths');
const fs = require('./fs-service');
const { normalizeBaseUrl } = require('./llm-client');

const DEFAULT_CONFIG = {
  version: 1,
  llm: {
    baseUrl: '',
    model: '',
    temperature: 0.7,
    concurrency: 2,
    chunkChars: 1800,
    sourceLang: 'auto',
    targetLang: '简体中文',
    customPrompt: '',
    /** 是否让模型返回思考过程（不支持的模型会自动忽略）。默认开 */
    showReasoning: true,
  },
  /** 书架相关的记忆项 */
  library: {
    /** 上次导入书时选过的目录。下次打开选择框直接落在这里，不用从头点 */
    lastImportDir: '',
    /** 左侧书栏的书卡间距（px）。可在书栏「间距」面板里调，Ctrl+滚轮也行 */
    bookGap: 1,
    /** 书卡内的上下留白（px） */
    bookPad: 6,
  },
  reader: {
    theme: 'auto', // auto | light | dark
    mode: 'browse', // browse（书页原样渲染）| text（提取正文）
    display: 'dual', // original | dual | translation
    fontSize: 17,
    lineHeight: 1.85,
    fontFamily: 'serif', // sans | serif
    maxWidth: 720,
    showOriginalInDual: true,
    /** 译文文字颜色。默认白色（书页常是深色底），可在设置里改 */
    translationColor: '#ffffff',
  },
  behavior: {
    restoreLastBook: true,
  },
  /**
   * 面板布局。每一项对应一块可停靠的区域：
   *   dock: left | right | bottom | main（main = 主阅读区，不可拖动）
   *   size: 像素宽/高
   *   collapsed / visible: 折叠、是否显示
   * 用户拖过之后这里就存下来，下次启动原样恢复。
   */
  layout: {
    sidebar: { dock: 'left', size: 236, collapsed: false, visible: true },
    thinking: { dock: 'bottom', size: 208, collapsed: false, visible: true },
  },
  window: {
    width: 1280,
    height: 860,
    x: null,
    y: null,
    maximized: false,
  },
};

let libraryCache = null;
let configCache = null;

/** 深合并：只覆盖 default 里存在的键，避免脏配置把结构带歪 */
function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const key of Object.keys(base)) {
    if (!(key in patch)) continue;
    const bv = base[key];
    const pv = patch[key];
    if (bv && typeof bv === 'object' && !Array.isArray(bv)) {
      out[key] = deepMerge(bv, pv);
    } else if (pv !== undefined) {
      out[key] = pv;
    }
  }
  return out;
}

function normalizeLibrary(raw) {
  const empty = { version: 1, books: [], lastBookId: null };
  if (!raw || !Array.isArray(raw.books)) return empty;
  const books = raw.books
    .filter((b) => b && typeof b.dir === 'string' && b.dir)
    .map((b) => ({
      id: String(b.id || fs.shortId(b.dir)),
      dir: b.dir,
      title: String(b.title || '未命名'),
      author: String(b.author || ''),
      coverRel: b.coverRel || null,
      coverColor: b.coverColor || '#5b6b8c',
      chapters: Array.isArray(b.chapters) ? b.chapters : [],
      entryRel: b.entryRel || null,
      encoding: b.encoding || 'utf-8',
      addedAt: Number(b.addedAt) || Date.now(),
      lastReadAt: Number(b.lastReadAt) || 0,
      progress: {
        chapter: Number(b.progress?.chapter) || 0,
        para: Number(b.progress?.para) || 0,
        percent: Number(b.progress?.percent) || 0,
      },
      translatedCount: Number(b.translatedCount) || 0,
      allowScripts: Boolean(b.allowScripts),
      missing: Boolean(b.missing),
    }));
  return {
    version: 1,
    books,
    lastBookId: raw.lastBookId || null,
  };
}

async function getLibrary() {
  if (libraryCache) return libraryCache;
  libraryCache = normalizeLibrary(await fs.readJson(libraryFile(), null));
  return libraryCache;
}

async function saveLibrary() {
  if (!libraryCache) return;
  await fs.writeJsonAtomic(libraryFile(), libraryCache);
}

async function getConfig() {
  if (configCache) return configCache;
  const raw = await fs.readJson(configFile(), null);
  configCache = deepMerge(DEFAULT_CONFIG, raw);
  return configCache;
}

async function saveConfig() {
  if (!configCache) return;
  await fs.writeJsonAtomic(configFile(), configCache);
}

async function patchConfig(patch) {
  const current = await getConfig();
  if (patch?.llm?.baseUrl) normalizeBaseUrl(patch.llm.baseUrl);
  configCache = deepMerge(current, patch);
  await saveConfig();
  return configCache;
}

// 只保存系统加密的凭据。接口和密钥一同加密，切换接口不会误用旧密钥。
function encryptionReady() {
  return safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
}
async function setApiKey(key) {
  const value = String(key || '').trim();
  if (!value) {
    await fs.fs.rm(credentialFile(), { force: true });
    return { encrypted: false, stored: false };
  }
  const endpoint = normalizeBaseUrl((await getConfig()).llm.baseUrl);
  if (!encryptionReady()) throw new Error('系统加密存储不可用，未保存密钥');
  const encrypted = safeStorage.encryptString(JSON.stringify({endpoint, value}));
  await fs.writeTextAtomic(credentialFile(), encrypted);
  return { encrypted: true, stored: true };
}

async function getApiKey(requestUrl) {
  const configured = (await getConfig()).llm.baseUrl;
  if (!configured || !fs.pathExists(credentialFile())) return '';
  const endpoint = normalizeBaseUrl(configured);
  if (requestUrl && normalizeBaseUrl(requestUrl) !== endpoint) throw new Error('请先保存当前接口地址');
  if (!encryptionReady()) throw new Error('系统加密存储不可用');
  try {
    const record = JSON.parse(safeStorage.decryptString(await fs.fs.readFile(credentialFile())));
    return record.endpoint === endpoint && typeof record.value === 'string' ? record.value : '';
  } catch {
    throw new Error('无法读取已保存的密钥，请重新保存');
  }
}

async function getApiKeyMask() {
  return { hasKey: Boolean(await getApiKey()) };
}

module.exports = {
  DEFAULT_CONFIG,
  getLibrary,
  saveLibrary,
  getConfig,
  saveConfig,
  patchConfig,
  setApiKey,
  getApiKey,
  getApiKeyMask,
};
