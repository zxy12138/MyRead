/** 应用入口：启动、视图路由、主题与排版、快捷键。 */

import { createLibrary } from './library.js';
import { createReader } from './reader.js';
import { createTranslator } from './translate.js';
import { createDock } from './dock.js';
import { createBookList } from './books-list.js';
import { createThinking } from './thinking.js';
import { createTestPanel } from './test-panel.js';
import { toast, showModal } from './ui.js';
import * as mt from './manual-translate.js';
import { readableColor } from './browse-translate.js';

const state = {
  ready: false,
  view: 'library',
  books: [],
  lastBookId: null,
  book: null,
  chapterIndex: 0,
  progress: null,
  config: null,
  mode: 'browse',
};


/* ------------------------------ 配置应用 ------------------------------ */

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function resolveTheme(theme) {
  if (theme === 'auto' || !theme) return darkQuery.matches ? 'dark' : 'light';
  return theme;
}

function applyTheme() {
  const theme = state.config?.reader?.theme || 'auto';
  document.documentElement.dataset.theme = resolveTheme(theme);
  document.querySelectorAll('#theme-toggle button').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.themeValue === theme);
  });
}

function applyReaderStyle() {
  const r = state.config?.reader || {};
  const root = document.documentElement;
  root.style.setProperty('--reader-size', `${r.fontSize || 17}px`);
  root.style.setProperty('--reader-lh', String(r.lineHeight || 1.9));
  root.style.setProperty('--reader-w', `${r.maxWidth || 720}px`);
  root.style.setProperty(
    '--reader-font',
    r.fontFamily === 'sans' ? 'var(--font-read-sans)' : 'var(--font-read-serif)'
  );

  const range = document.getElementById('font-size-range');
  const label = document.getElementById('font-size-value');
  if (range) range.value = String(r.fontSize || 17);
  if (label) label.textContent = `${r.fontSize || 17} px`;

  document.querySelectorAll('#font-toggle button').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.fontValue === (r.fontFamily || 'serif'));
  });
}

function applyAll() {
  applyTheme();
  applyReaderStyle();
}

/* ------------------------------ 视图 ------------------------------ */

/**
 * setView 现在只是「激活对应的面板」。
 * 面板可能被用户拖到任何 dock，所以不能假设它还在主区域。
 */
function setView(view) {
  state.view = view;
  document.body.dataset.view = view;

  const panelId = { library: 'library', reader: 'reader', settings: 'settings' }[view] || view;
  app.dock?.activate(panelId);

  if (view === 'library') setTitle('MyRead', '');
  if (view === 'settings') setTitle('MyRead', '设置');
}

function setTitle(main, sub) {
  const titleEl = document.getElementById('titlebar-title');
  const subEl = document.getElementById('titlebar-sub');
  const sep = document.getElementById('titlebar-sep');
  titleEl.textContent = main || 'MyRead';
  subEl.textContent = sub || '';
  subEl.classList.toggle('has-content', Boolean(sub));
  sep.hidden = !sub;
}

/* ------------------------------ 动作 ------------------------------ */

async function patchConfig(patch) {
  try {
    state.config = await window.myread.config.patch(patch);
    applyAll();
    return state.config;
  } catch (err) {
    toast(`保存设置失败：${err.message}`, { error: true });
    throw err;
  }
}

async function openBook(book, index = 0) {
  setView('reader');
  await app.reader.open(book, index);
  if (state.book !== book) return;
  app.books?.setCurrent(book.id);
}


/* ------------------------------ 组装 ------------------------------ */

const app = {
  state,
  setView,
  setTitle,
  patchConfig,
  openBook,
  library: null,
  reader: null,
  dock: null,
  books: null,
  thinking: null,
  testPanel: null,
  toast,
};

const dock = createDock(app);
app.dock = dock;

const library = createLibrary(app);
const reader = createReader(app);
app.library = library;
app.reader = reader;

const books = createBookList(app);
app.books = books;

const thinking = createThinking(app);
app.thinking = thinking;

const testPanel = createTestPanel(app);
app.testPanel = testPanel;

const translator = createTranslator(app, reader);
app.translator = translator;
document.getElementById('btn-translate').addEventListener('click', () => translator.translate());

/* ---------------------- 划选翻译：我自己指给你看 ---------------------- */

/**
 * 自动分段总有猜不到的地方（表格格子里、图注、散在 div 里的字）。
 * 所以给一个手动入口：在书页里选中 → 点「划译」→ 就地出译文。
 */
async function pickTranslate() {
  const btn = document.getElementById('btn-pick-translate');
  if (btn?.disabled) return;
  if (reader.mode !== 'browse') {
    toast('划译只能用在「浏览」模式：先切回浏览，再选中文字', { error: true });
    return;
  }
  const doc = reader.frameDoc();
  const win = doc?.defaultView || null;
  // 请求返回前可能已经换章或换书，划译只能保存到选区所属的章节。
  const bookId = state.book?.id;
  const chapterIndex = state.chapterIndex;
  const href = currentChapterHref();
  if (!doc || !win || !bookId || !href || reader.ready === false) {
    toast('书页还没加载好', { error: true });
    return;
  }

  if (btn) btn.disabled = true;
  try {
    const res = await mt.translateSelection(doc, win, (payload) =>
      window.myread.translate.selection({
        ...payload,
        bookId,
        chapterIndex,
      })
    );

    if (!res.ok) {
      if (res.reason === 'empty') toast('先在书页里选中要翻译的文字，再点「划译」', { error: true });
      else if (res.reason === 'error') toast(res.error, { error: true, duration: 6000 });
      return;
    }

    // 译文出来就把选区收掉，免得蓝色高亮盖着新译文
    try {
      if (doc === reader.frameDoc() && win.getSelection()?.toString().trim() === res.src) {
        win.getSelection().removeAllRanges();
      }
    } catch {
      /* 忽略 */
    }

    // 存进书目录，下次打开这一章自动回填
    const saved = await mt.persistManual(
      window.myread.translate.manual,
      bookId,
      href,
      { src: res.src, dst: res.dst, before: res.before, after: res.after }
    );
    if (state.book?.id !== bookId || currentChapterHref() !== href) {
      if (!saved) toast('上一页的划译保存失败', { error: true });
      return;
    }
    if (saved && doc !== reader.frameDoc() && reader.mode === 'browse' && reader.ready !== false) {
      await restoreManualTranslations();
    }
    toast(
      saved
        ? `已译并保存：${res.dst.slice(0, 24)}${res.dst.length > 24 ? '…' : ''}`
        : `已译：${res.dst.slice(0, 24)}${res.dst.length > 24 ? '…' : ''}（保存失败）`
    );
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** 当前章节在书里的相对路径（存划译、回填时都按它分组） */
function currentChapterHref() {
  const idx = state.chapterIndex;
  const ch = state.book?.chapters?.[idx];
  return ch?.href || '';
}

/** 把这一章存过的划译恢复出来（打开页面后调用） */
async function restoreManualTranslations() {
  const doc = reader.frameDoc();
  if (!doc || !state.book) return;
  try {
    await mt.restoreManual(doc, state.book.id, currentChapterHref(), window.myread.translate.manual);
  } catch {
    /* 回填失败不该影响阅读 */
  }
}

app.restoreManualTranslations = restoreManualTranslations;

const pickBtn = document.getElementById('btn-pick-translate');

/**
 * 按下按钮时别抢焦点。
 *
 * 书页里的选区（尤其 TEXTAREA 里的）在焦点转移给按钮的那一刻就没了，
 * 于是「选中 → 点划译」永远读不到东西。mousedown 阻止默认行为，
 * 焦点和选区都留在书页里，click 时才能读到。
 */
pickBtn?.addEventListener('mousedown', (e) => e.preventDefault());
pickBtn?.addEventListener('click', pickTranslate);

// Ctrl+Shift+X：划译
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey && e.shiftKey && (e.key === 'X' || e.key === 'x'))) return;
  if (!state.book) return;
  e.preventDefault();
  pickTranslate();
});

app.pickTranslate = pickTranslate;


/* ------------------------------ 窗口控制 ------------------------------ */

document.querySelectorAll('[data-win]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const action = btn.dataset.win;
    try {
      if (action === 'close') await window.myread.win.close();
      else if (action === 'minimize') await window.myread.win.minimize();
      else if (action === 'maximize') await window.myread.win.toggleMax();
    } catch {
      /* 窗口操作失败无需打扰用户 */
    }
  });
});

/** 最大化状态变化 → 换「最大化/还原」图标 */
function syncMaxState(isMax) {
  const btn = document.querySelector('[data-win="maximize"]');
  if (!btn) return;
  btn.dataset.max = isMax ? '1' : '0';
  btn.title = isMax ? '向下还原' : '最大化';
  btn.setAttribute('aria-label', isMax ? '还原' : '最大化');
}

window.myread.win.isMax().then(syncMaxState).catch(() => {});
window.myread.win.onMaxChanged?.(syncMaxState);

// 双击标题栏空白处切换最大化（frameless 窗口要自己实现）
document.querySelector('.titlebar').addEventListener('dblclick', (e) => {
  if (e.target.closest('button, input, textarea, .panel-launcher')) return;
  window.myread.win.toggleMax().catch(() => {});
});

window.addEventListener('blur', () => document.body.classList.add('is-blurred'));
window.addEventListener('focus', () => document.body.classList.remove('is-blurred'));

/* ------------------------------ 主题与外观 ------------------------------ */

document.querySelectorAll('#theme-toggle button').forEach((btn) => {
  btn.addEventListener('click', () => patchConfig({ reader: { theme: btn.dataset.themeValue } }));
});

document.querySelectorAll('#font-toggle button').forEach((btn) => {
  btn.addEventListener('click', () => patchConfig({ reader: { fontFamily: btn.dataset.fontValue } }));
});

document.getElementById('font-size-range')?.addEventListener('input', (e) => {
  const size = Number(e.target.value);
  state.config.reader.fontSize = size;
  applyReaderStyle();
});

document.getElementById('font-size-range')?.addEventListener('change', (e) => {
  patchConfig({ reader: { fontSize: Number(e.target.value) } });
});

/* ------------------------------ 模型设置 ------------------------------ */

const llmBase = document.getElementById('llm-base');
const llmModel = document.getElementById('llm-model');
const llmModelHint = document.getElementById('llm-model-hint');
const llmKey = document.getElementById('llm-key');
const llmKeyHint = document.getElementById('llm-key-hint');
const btnFetchModels = document.getElementById('btn-fetch-models');
const btnTestLlm = document.getElementById('btn-test-llm');
const btnSaveKey = document.getElementById('btn-save-key');
const testResult = document.getElementById('test-result');
const showReasoning = document.getElementById('show-reasoning');
const customPromptEl = document.getElementById('custom-prompt');
const promptState = document.getElementById('prompt-state');

const escHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function invalidateModels(reason) {
  llmModel.innerHTML = `<option value="">（${escHtml(reason || '需要重新获取')}）</option>`;
  llmModelHint.textContent = '点右边「获取模型」自动列出';
  testResult.hidden = true;
}

async function refreshKeyHint() {
  const mask = await window.myread.secret.mask();
  llmKeyHint.textContent = mask.hasKey ? '已保存 · 系统加密' : '尚未保存';
  return mask;
}

llmBase.addEventListener('change', async () => {
  invalidateModels('地址改了，请重新获取');
  btnSaveKey.disabled = true;
  try {
    await patchConfig({ llm: { baseUrl: llmBase.value.trim() } });
    await refreshKeyHint();
  } catch {
    llmBase.value = state.config.llm.baseUrl || '';
    llmKeyHint.textContent = '未能读取接口设置';
  } finally {
    btnSaveKey.disabled = false;
  }
});

btnSaveKey.addEventListener('click', async () => {
  const value = llmKey.value.trim();
  if (!value) {
    toast('先粘贴 Key 再保存', { error: true });
    return;
  }
  btnSaveKey.disabled = true;
  try {
    await window.myread.secret.set(value);
    llmKey.value = '';
    await refreshKeyHint();
    invalidateModels('Key 换了，请重新获取');
    toast('API Key 已保存');
  } catch (err) {
    toast(`保存失败：${err.message}`, { error: true });
  } finally {
    btnSaveKey.disabled = false;
  }
});

llmKey.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnSaveKey.click();
});

async function fetchModels() {
  btnFetchModels.disabled = true;
  btnFetchModels.textContent = '获取中…';
  try {
    const res = await window.myread.llm.models({ baseUrl: llmBase.value.trim() });
    const models = res.models || [];
    if (!models.length) {
      llmModel.innerHTML = '<option value="">（服务端没返回模型）</option>';
      llmModelHint.textContent = '接口能用但没列出模型';
      toast('接口能连，但没返回模型列表', { error: true });
      return;
    }
    const current = state.config?.llm?.model || res.current || '';
    llmModel.innerHTML = models
      .map((m) => `<option value="${escHtml(m)}"${m === current ? ' selected' : ''}>${escHtml(m)}</option>`)
      .join('');
    if (!models.includes(current)) {
      llmModel.value = models[0];
      await patchConfig({ llm: { model: models[0] } });
    }
    llmModelHint.textContent = `共 ${models.length} 个可用`;
    toast(`拿到 ${models.length} 个模型`);
  } catch (err) {
    llmModel.innerHTML = '<option value="">（获取失败）</option>';
    llmModelHint.textContent = err.message;
    toast(err.message, { error: true, duration: 7000 });
  } finally {
    btnFetchModels.disabled = false;
    btnFetchModels.textContent = '获取模型';
  }
}

btnFetchModels.addEventListener('click', fetchModels);

llmModel.addEventListener('change', () => {
  if (!llmModel.value) return;
  patchConfig({ llm: { model: llmModel.value } });
  testResult.hidden = true;
});

/* ------------------------------ 思考过程开关 ------------------------------ */

showReasoning.addEventListener('change', () => {
  patchConfig({ llm: { showReasoning: showReasoning.checked } });
  toast(showReasoning.checked ? '已开启：会请求并显示思考过程' : '已关闭：不再请求思考过程');
});

/* ------------------------------ 自定义提示词 ------------------------------ */

let promptSaveTimer = null;

customPromptEl.addEventListener('input', () => {
  const has = customPromptEl.value.trim().length > 0;
  promptState.textContent = has
    ? `当前：自定义（${customPromptEl.value.trim().length} 字）`
    : '当前：内置提示词';
  clearTimeout(promptSaveTimer);
  promptSaveTimer = setTimeout(() => {
    patchConfig({ llm: { customPrompt: customPromptEl.value } });
  }, 700);
});

document.getElementById('btn-reset-prompt').addEventListener('click', () => {
  customPromptEl.value = '';
  promptState.textContent = '当前：内置提示词';
  patchConfig({ llm: { customPrompt: '' } });
  toast('已清空，改用内置提示词');
});

document.getElementById('btn-show-builtin').addEventListener('click', async () => {
  try {
    const res = await window.myread.llm.builtinPrompt();
    toast(`内置提示词 ${res.prompt.length} 字，已复制到剪贴板`);
    try {
      await navigator.clipboard.writeText(res.prompt);
    } catch {
      /* 复制失败也无妨，下面用弹窗兜底 */
    }
    await showModal({
      title: '内置提示词',
      desc: `${res.prompt.slice(0, 600)}${res.prompt.length > 600 ? '\n\n…（完整内容已复制到剪贴板）' : ''}`,
      fields: [],
      confirmText: '知道了',
      cancelText: '关闭',
    });
  } catch (err) {
    toast(err.message, { error: true });
  }
});

/* ------------------------------ 连接测试 ------------------------------ */

btnTestLlm.addEventListener('click', async () => {
  btnTestLlm.disabled = true;
  btnTestLlm.textContent = '测试中…';
  testResult.hidden = false;
  testResult.className = 'test-result';
  testResult.innerHTML = '<div class="test-head">正在测试…</div>';

  try {
    const res = await window.myread.llm.test({
      baseUrl: llmBase.value.trim(),
      model: llmModel.value || state.config?.llm?.model,
    });

    if (res.models?.length && llmModel.options.length <= 1) {
      llmModel.innerHTML = res.models
        .map((m) => `<option value="${escHtml(m)}">${escHtml(m)}</option>`)
        .join('');
    }

    testResult.className = `test-result ${res.ok ? 'is-ok' : 'is-fail'}`;
    const head = res.ok
      ? `<span style="color:var(--success)">连接正常</span> · 用时 ${res.ms} ms`
      : `<span style="color:var(--danger)">连接失败</span>`;

    const steps = (res.steps || [])
      .map((s) => {
        const label = { 'list-models': '拉取模型列表', 'model-exists': '确认模型可用', chat: '实际翻译一次' }[s.step] || s.step;
        return `<div class="test-step ${s.ok ? 'is-ok' : 'is-fail'}"><i>${s.ok ? '✓' : '✕'}</i><span>${escHtml(label)}：${escHtml(s.detail || '')}</span></div>`;
      })
      .join('');

    testResult.innerHTML =
      `<div class="test-head">${head}</div>` +
      (steps ? `<div class="test-steps">${steps}</div>` : '') +
      (res.sample ? `<div class="test-sample">试译结果：${escHtml(res.sample)}</div>` : '') +
      (res.error ? `<div class="test-sample" style="color:var(--danger)">${escHtml(res.error)}</div>` : '');
  } catch (err) {
    testResult.className = 'test-result is-fail';
    testResult.innerHTML = `<div class="test-head" style="color:var(--danger)">连接失败</div><div class="test-sample">${escHtml(err.message)}</div>`;
  } finally {
    btnTestLlm.disabled = false;
    btnTestLlm.textContent = '测试连接';
  }
});

/* ------------------------------ 译文颜色 ------------------------------ */

const trColor = document.getElementById('tr-color');
const trColorHex = document.getElementById('tr-color-hex');
const trColorHint = document.getElementById('tr-color-hint');
const btnResetColor = document.getElementById('btn-reset-color');

const DEFAULT_TR_COLOR = '#ffffff';

/** 把颜色落到界面 + 预览 + 配置 */
function applyTrColor(hex, { persist = true } = {}) {
  const color = normalizeHex(hex) || DEFAULT_TR_COLOR;
  state.config.reader.translationColor = color;
  trColor.value = color;
  trColorHex.value = color;

  // 预览：和注入到书页里的效果用同一套变量
  const style = document.documentElement.style;
  style.setProperty('--tr-color', color);
  style.setProperty('--tr-color-light', readableColor(color, [247, 248, 250]));
  style.setProperty('--tr-color-dark', readableColor(color, [28, 31, 38]));

  // 正在读的那一章立刻变色
  app.reader?.applyTranslationColor?.(color);

  trColorHint.textContent = '字色与底色太接近时，自动改用深色或白色显示，保留你的选色';

  if (persist) patchConfig({ reader: { translationColor: color } });
}

function normalizeHex(v) {
  const s = String(v || '').trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^[0-9a-f]{6}$/.test(s)) return `#${s}`;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return null;
}

trColor.addEventListener('input', () => applyTrColor(trColor.value));
trColorHex.addEventListener('change', () => {
  const c = normalizeHex(trColorHex.value);
  if (!c) {
    trColorHex.value = trColor.value;
    toast('颜色格式要像 #ffffff 这样', { error: true });
    return;
  }
  applyTrColor(c);
});
btnResetColor.addEventListener('click', () => applyTrColor(DEFAULT_TR_COLOR));

/* ------------------------------ 翻译偏好 ------------------------------ */

const chunkChars = document.getElementById('chunk-chars');
const chunkCharsHint = document.getElementById('chunk-chars-hint');
const concurrency = document.getElementById('concurrency');
const concurrencyHint = document.getElementById('concurrency-hint');


chunkChars.addEventListener('input', () => {
  chunkCharsHint.textContent = `${chunkChars.value} 字`;
});
chunkChars.addEventListener('change', () => {
  patchConfig({ llm: { chunkChars: Number(chunkChars.value) } });
});

concurrency.addEventListener('input', () => {
  concurrencyHint.textContent = `${concurrency.value} 路`;
});
concurrency.addEventListener('change', () => {
  patchConfig({ llm: { concurrency: Number(concurrency.value) } });
});

document.getElementById('btn-open-data-dir').addEventListener('click', async () => {
  try {
    await window.myread.app.openDataDir();
  } catch (err) {
    toast(err.message, { error: true });
  }
});

/* ------------------------------ 左侧栏按钮 ------------------------------ */

document.getElementById('btn-import-side').addEventListener('click', () => {
  document.getElementById('btn-import').click();
});

document.getElementById('btn-open-settings').addEventListener('click', () => {
  setView('settings');
});

/* ------------------------------ 快捷键 ------------------------------ */

document.addEventListener('keydown', (e) => {
  const inField = e.target.closest('input, textarea, [contenteditable]');

  if (e.key === 'Escape') {
    if (inField) {
      e.target.blur();
      return;
    }
    if (state.view === 'reader') reader.close();
    else if (state.view === 'settings') {
      setView('library');
      library.render();
    }
    return;
  }

  if (inField) return;

  if (state.view === 'reader') {
    if (e.altKey && e.key === 'ArrowLeft') {
      e.preventDefault();
      if (reader.mode === 'browse') reader.goBack();
      else reader.prevChapter();
    } else if (e.altKey && e.key === 'ArrowRight') {
      e.preventDefault();
      if (reader.mode === 'browse') reader.goForward();
      else reader.nextChapter();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      reader.prevChapter();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      reader.nextChapter();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      reader.toggleToc();
    }
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    document.getElementById('btn-import').click();
  }

  // Ctrl+` 折叠/展开底部面板
  if ((e.ctrlKey || e.metaKey) && e.key === '`') {
    e.preventDefault();
    dock.toggleCollapsed('bottom');
  }

  // Ctrl+Shift+B 折叠/展开左侧栏
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    dock.toggleCollapsed('left');
  }
});

/* ------------------------------ 启动 ------------------------------ */

async function boot() {

  try {
    state.config = await window.myread.config.get();
  } catch (err) {
    state.config = null;
    return;
  }

  applyAll();

  darkQuery.addEventListener('change', () => {
    if ((state.config?.reader?.theme || 'auto') === 'auto') applyTheme();
  });

  // 面板布局要在配置读到之后立刻还原
  dock.init(state.config.layout || {});

  llmBase.value = state.config.llm.baseUrl || '';
  const savedModel = state.config.llm.model || '';
  llmModel.innerHTML = savedModel
    ? `<option value="${escHtml(savedModel)}" selected>${escHtml(savedModel)}</option>`
    : '<option value="">（还没获取）</option>';
  if (savedModel) llmModelHint.textContent = `当前：${savedModel}`;

  showReasoning.checked = state.config.llm.showReasoning !== false;
  customPromptEl.value = state.config.llm.customPrompt || '';
  promptState.textContent = customPromptEl.value.trim()
    ? `当前：自定义（${customPromptEl.value.trim().length} 字）`
    : '当前：内置提示词';

  chunkChars.value = String(state.config.llm.chunkChars || 1800);
  chunkCharsHint.textContent = `${state.config.llm.chunkChars || 1800} 字`;
  concurrency.value = String(state.config.llm.concurrency || 2);
  concurrencyHint.textContent = `${state.config.llm.concurrency || 2} 路`;

  try {
    await refreshKeyHint();
  } catch {
    llmKeyHint.textContent = '无法读取已保存的密钥';
  }

  const info = await window.myread.app.info().catch(() => null);
  if (info) {
    document.getElementById('settings-about').textContent =
      `MyRead ${info.version}\nElectron ${info.driver} · Chromium ${info.chrome} · Node ${info.node}\n` +
      `数据目录：${info.dataDir}`;
    document.getElementById('translation-dir-hint').textContent = '译文写在各书目录下的「译文」文件夹';
  }

  reader.setDisplay(state.config.reader.display || 'dual');
  if (state.config.reader.mode === 'text') reader.setMode('text');

  // 译文颜色：启动时无条件落一次，保证 CSS 变量和设置页控件都是对的
  applyTrColor(state.config.reader.translationColor || DEFAULT_TR_COLOR, { persist: false });

  await library.refresh();

  state.ready = true;
  setView('library');
  app.setTitle('MyRead', '');
}

window.addEventListener('beforeunload', () => {
  app.reader?.flushProgress?.();
  dock.save?.();
});

boot().catch((err) => {
  toast(`启动失败：${err.message}`, { error: true, duration: 8000 });
});
