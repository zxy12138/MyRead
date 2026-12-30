/**
 * 阅读视图。
 *
 * 两种模式：
 *   browse（默认）—— 把书页当网页渲染在 iframe 里，保留书自己的排版、图片、按钮和链接。
 *                    书里的链接点了就在应用内跳转，不弹浏览器。前进/后退按浏览器的方式记历史。
 *   text         —— 提取正文，只留文字，做成干净的排版。
 */

import { extractChapter } from './extract.js';
import { toast, confirmDialog } from './ui.js';
import * as bt from './browse-translate.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 注入到书页里的样式：只做最低限度的兜底，不覆盖书自己的设计 */
const INJECT_CSS = `
  html { -webkit-text-size-adjust: 100%; }
  .myread-inject-scroll::-webkit-scrollbar { width: 11px; height: 11px; }
  ::-webkit-scrollbar { width: 11px; height: 11px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: rgba(0,0,0,.18); background-clip: content-box;
    border: 3px solid transparent; border-radius: 999px;
  }
  ::-webkit-scrollbar-thumb:hover { background: rgba(0,0,0,.3); background-clip: content-box; }
`;

export function createReader(app) {
  const el = {
    book: document.getElementById('reader-book'),
    chapter: document.getElementById('reader-chapter'),
    encoding: document.getElementById('reader-encoding'),
    translateBadge: document.getElementById('translate-badge'),
    scroll: document.getElementById('reader-scroll'),
    content: document.getElementById('reader-content'),
    pager: document.getElementById('reader-pager'),
    browsePane: document.getElementById('browse-pane'),
    frame: document.getElementById('book-frame'),
    tocPanel: document.getElementById('toc-panel'),
    tocList: document.getElementById('toc-list'),
    tocCount: document.getElementById('toc-count'),
    btnBack: document.getElementById('btn-back'),
    btnNavBack: document.getElementById('btn-nav-back'),
    btnNavFwd: document.getElementById('btn-nav-fwd'),
    btnToc: document.getElementById('btn-toc'),
    btnTranslate: document.getElementById('btn-translate'),
    modeToggle: document.getElementById('mode-toggle'),
    displayToggle: document.getElementById('display-toggle'),
    allowScripts: document.getElementById('allow-scripts'),
  };

  let book = null;
  let chapterIndex = 0;
  let mode = 'browse';
  let segments = [];
  let saveTimer = null;
  let loadToken = 0;
  let ready = false;
  let cancelLoad = null;
  let fillToken = 0;
  let navigation = 0;
  const textSlots = new Map();

  // 换书、换章、切模式和历史前进后退走同一个失效入口。
  function beginLoad() {
    loadToken++;
    navigation++;
    fillToken++;
    cancelLoad?.();
    clearTimeout(saveTimer);
    ready = false;
    segments = [];
    textSlots.clear();
    el.translateBadge.hidden = true;
    el.encoding.hidden = true;
    app.translator?.onChapterChange();
    return loadToken;
  }

  /** 浏览模式的历史栈，按浏览器的方式维护 */
  const history = { stack: [], pos: -1 };

  const chaptersMeta = {};

  /* ============================ 打开 / 关闭 ============================ */

  async function open(b, index = 0) {
    flushProgress();
    const token = beginLoad();
    book = b;
    app.state.book = b;
    app.state.progress = null;
    app.state.pendingPara = null;
    el.book.textContent = b.title;
    app.setTitle(b.title, '');

    mode = app.state.config?.reader?.mode === 'text' ? 'text' : 'browse';
    applyMode();

    el.allowScripts.checked = Boolean(b.allowScripts);
    applySandbox();

    try {
      await window.myread.library.setLast(b.id);
    } catch {
      /* 记不住上次无妨 */
    }

    if (token !== loadToken) return;
    renderToc();
    history.stack = [];
    history.pos = -1;

    const startIndex = Math.min(Math.max(0, index), Math.max(0, b.chapters.length - 1));
    app.state.pendingPara = startIndex === b.progress?.chapter ? b.progress.para : 0;
    await goToChapter(startIndex, { resetHistory: true });
  }

  function close() {
    flushProgress();
    beginLoad();
    book = null;
    app.state.book = null;
    segments = [];
    el.content.innerHTML = '';
    el.frame.removeAttribute('src');
    app.state.progress = null;
    history.stack = [];
    history.pos = -1;
    app.setView('library');
    app.library.render();
  }

  /* ============================ 导航 ============================ */

  function chapterHref(index) {
    return book?.chapters?.[index]?.href || null;
  }

  /** 书内相对路径 → app:// 地址 */
  function pageUrl(rel) {
    return window.myread.bookPageUrl(book.id, rel);
  }

  async function goToChapter(index, { resetHistory = false, pushHistory = true } = {}) {
    if (!book) return;
    if (index < 0 || index >= book.chapters.length) return;

    const token = beginLoad();
    chapterIndex = index;
    app.state.chapterIndex = index;
    const href = chapterHref(index);
    const title = book.chapters[index]?.title || '';

    el.chapter.textContent = title;
    app.setTitle(book.title, title);
    renderTocActive();
    app.state.progress = null;

    if (mode === 'browse') {
      if (resetHistory) {
        history.stack = [{ href, title }];
        history.pos = 0;
      } else if (pushHistory) {
        // 截掉前进分支，再压入新记录 —— 和浏览器一致
        history.stack = history.stack.slice(0, history.pos + 1);
        if (history.stack[history.pos]?.href !== href) {
          history.stack.push({ href, title });
          history.pos = history.stack.length - 1;
        }
      }
      updateNavButtons();
      await loadFrame(href, token);
    } else {
      await loadTextChapter(index, token);
    }
  }

  /** 旧页面的 load 可能迟到，必须验证实际文档地址，不能只看 iframe 的 src。 */
  function loadFrame(href, token) {
    const url = pageUrl(href);
    const previousDoc = frameDoc();
    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        clearInterval(poll);
        el.frame.removeEventListener('load', onLoad);
        cancelLoad = null;
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onLoad = () => {
        if (token !== loadToken) return finish(false);
        const doc = frameDoc();
        if (!doc?.body || doc === previousDoc || doc.readyState === 'loading' || relFromUrl(doc.URL) !== href) return;
        finish(onFrameLoaded(token));
      };
      // 资源很慢时 DOM 已可读，先展示正文，不必等所有插图加载完。
      const poll = setInterval(onLoad, 150);
      const timer = setTimeout(() => {
        if (token === loadToken) toast('书页加载超时，请重新打开本章', { error: true });
        finish(false);
      }, 30000);
      cancelLoad = () => finish(false);
      el.frame.addEventListener('load', onLoad);
      el.frame.src = url;
    });
  }

  /** 书页加载完成：注入样式、劫持链接、读编码、刷新状态 */
  async function onFrameLoaded(token) {
    let doc;
    try {
      doc = el.frame.contentDocument;
    } catch {
      return;
    }
    if (!doc || !doc.documentElement) return;

    if (doc.body.hasAttribute('data-myread-load-error')) {
      toast(doc.body.textContent.trim(), { error: true });
      return false;
    }

    // 1. 注入兜底样式
    if (!doc.getElementById('myread-inject')) {
      const style = doc.createElement('style');
      style.id = 'myread-inject';
      style.textContent = INJECT_CSS;
      doc.documentElement.append(style);
    }

    // 2. 劫持点击：书里的链接/按钮留在应用内跳转
    if (!doc.__myreadClickBound) {
      doc.__myreadClickBound = true;
      doc.addEventListener('click', (ev) => {
        if (handleFrameClick(ev, doc)) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      }, true);
      doc.addEventListener('scroll', () => scheduleSave(), { passive: true, capture: true });
    }

    // 3. 标题：优先用书页自己的 h1
    const h1 = doc.querySelector('h1');
    const pageTitle =
      (h1 && h1.textContent.trim().slice(0, 80)) ||
      (doc.title || '').split(/[|｜\-–—:：]/)[0].trim() ||
      el.chapter.textContent;
    if (pageTitle && pageTitle !== el.chapter.textContent) {
      el.chapter.textContent = pageTitle;
      app.setTitle(book?.title || '', pageTitle);
      const cur = history.stack[history.pos];
      if (cur && !cur.title) cur.title = pageTitle;
    }

    // 4. 把当前页的真实编码亮出来（这本书用什么编码，一眼能看到）
    showEncodingFromNavigation();

    // 5. 译文：准备注入节点，并按当前显示模式摆好
    let prepared = null;
    try {
      prepared = bt.prepare(doc);
      bt.setColor(doc, app.state.config?.reader?.translationColor || '#ffffff');
      bt.setDisplayMode(doc, app.state.config?.reader?.display || 'dual');
    } catch (err) {
      console.warn('[reader] 译文节点准备失败', err);
    }
    if (!prepared) {
      toast('正文识别失败，可切到纯阅读模式重试', { error: true });
      return false;
    }
    segments = prepared.segments;
    updateProgress();
    await restoreTranslations(token);
    if (token !== loadToken) return false;
    app.restoreManualTranslations?.();
    scheduleSave();
    return true;
  }

  // 同一套回填逻辑用于浏览、纯阅读、刷新以及翻译中途离开又返回的场景。
  async function restoreTranslations(token = loadToken) {
    if (!book || token !== loadToken) return;
    const fill = ++fillToken;
    const doc = mode === 'browse' ? frameDoc() : null;
    let status;
    try {
      status = await window.myread.translate.status(book.id, chapterIndex,
        segments.map(({ i, text }) => ({ i, text })), chapterHref(chapterIndex));
      if (token !== loadToken || fill !== fillToken || (doc && doc !== frameDoc())) return;
      for (const [i, text] of Object.entries(status.segs || {})) applySegment(Number(i), text);
    } catch (err) {
      if (token !== loadToken || fill !== fillToken) return;
      toast(`读取译文失败：${err.message}`, { error: true });
    }
    ready = true;
    refreshTranslateBadge();
    app.translator?.onPageReady(status);
  }

  function applySegment(i, text, state = 'done') {
    if (mode === 'browse') return bt.setSegment(frameDoc(), i, text, state);
    const wrap = textSlots.get(i);
    if (!wrap) return;
    let dst = wrap.querySelector('.seg-dst');
    if (state === 'partial' && dst && dst.dataset.state !== 'partial') return;
    if (!dst) {
      dst = document.createElement('p');
      dst.className = 'seg-dst';
      wrap.append(dst);
    }
    dst.textContent = text;
    dst.dataset.state = state;
    wrap.classList.toggle('is-untranslated', state !== 'done');
  }

  function clearPending() {
    if (mode === 'browse') return bt.clearPending(frameDoc());
    el.content.querySelectorAll('.seg-dst[data-state="partial"]').forEach((dst) => dst.remove());
  }

  /** 统计当前页已译多少段，写到工具条上 */
  function refreshTranslateBadge() {
    if (mode !== 'browse') {
      const total = segments.filter((seg) => seg.text.trim()).length;
      const done = el.content.querySelectorAll('.seg-dst:not([data-state="partial"])').length;
      el.translateBadge.hidden = done === 0;
      el.translateBadge.textContent = done ? `已译 ${done}/${total}` : '';
      return;
    }
    const doc = frameDoc();
    if (!doc) {
      el.translateBadge.hidden = true;
      return;
    }
    const { total, done } = bt.stats(doc);
    el.translateBadge.hidden = done === 0;
    el.translateBadge.textContent = done ? `已译 ${done}/${total}` : '';
  }

  /** app://.../__book/<id>/<rel> → rel */
  function relFromUrl(url) {
    if (!url || !book) return null;
    try {
      const u = new URL(url);
      const prefix = `/__book/${String(book.id).toLowerCase()}/`;
      if (u.origin !== new URL(pageUrl('index.html')).origin || !u.pathname.startsWith(prefix)) return null;
      return decodeURIComponent(u.pathname.slice(prefix.length));
    } catch {
      return null;
    }
  }

  /**
   * 处理书页里的点击。返回 true 表示我们自己处理了（调用方会阻止默认行为）。
   */
  function handleFrameClick(ev, doc) {
    if (doc !== frameDoc() || !book || mode !== 'browse' || relFromUrl(doc.URL) !== chapterHref(chapterIndex)) return true;
    const target = ev.target;
    if (!target || typeof target.closest !== 'function') return false;

    const anchor = target.closest('a[href]');
    if (anchor) {
      const href = anchor.getAttribute('href');
      if (!href) return false;

      // 页内锚点：交还给浏览器，同页滚动
      if (href.startsWith('#')) return false;

      // 站外链接：交给系统浏览器，绝不让它在这本书里逃出去
      if (/^(https?|mailto|tel):/i.test(href)) {
        window.myread.openExternal?.(href);
        return true;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^file:/i.test(href)) return true;

      const next = resolveInBook(href);
      if (next && /\.(?:s?html?|xhtml|txt|md)$/i.test(next)) {
        navigateToRel(next, anchor.textContent.trim());
        return true;
      }
      return false;
    }

    // 没有 href 但写着 onclick="location.href='x.html'" 这类按钮：
    // 不执行脚本，只把地址抠出来自己跳
    const candidate = target.closest(
      'button, input[type="button"], input[type="submit"], [onclick], [data-href], [data-url]'
    );
    if (candidate) {
      const literal = extractUrlLiteral(candidate);
      if (literal) {
        const next = resolveInBook(literal);
        if (next) {
          navigateToRel(next, (candidate.textContent || '').trim());
          return true;
        }
      }
    }
    return false;
  }

  /** 从属性里抠出一个看起来像书内页面的地址 */
  function extractUrlLiteral(node) {
    if (!node.getAttribute) return null;
    for (const name of ['data-href', 'data-url', 'onclick', 'href']) {
      const raw = node.getAttribute(name);
      if (!raw) continue;
      const m = raw.match(/['"]([^'"]+\.(?:html?|xhtml|txt|md))['"]/i);
      if (m) return m[1];
      if (/\.(html?|xhtml|txt|md)$/i.test(raw.trim())) return raw.trim();
    }
    return null;
  }

  /** 把相对地址解析成书内相对路径；不是书内文件就返回 null */
  function resolveInBook(href) {
    if (!book) return null;
    const currentRel = chapterHref(chapterIndex) || 'index.html';
    try {
      const abs = new URL(href, pageUrl(currentRel)).toString();
      return relFromUrl(abs);
    } catch {
      return null;
    }
  }

  /** 跳到书内某个相对路径 */
  async function navigateToRel(rel, titleHint) {
    const request = ++navigation;
    let idx = book.chapters.findIndex((c) => c.href.toLowerCase() === rel.toLowerCase());
    if (idx < 0) {
      try {
        const chapter = await window.myread.chapter.ensure(book.id, rel, titleHint);
        if (request !== navigation) return;
        idx = chapter.i;
        if (idx > book.chapters.length || (book.chapters[idx] && book.chapters[idx].href !== chapter.href)) {
          const lib = await window.myread.library.list();
          if (request !== navigation) return;
          book.chapters = lib.books.find((b) => b.id === book.id).chapters;
        } else {
          book.chapters[idx] = chapter;
        }
        renderToc();
      } catch (err) {
        if (request === navigation) toast(err.message, { error: true });
        return;
      }
    }
    return goToChapter(idx);
  }

  function jumpHistory(pos) {
    const entry = history.stack[pos];
    if (!entry) return;
    const idx = book.chapters.findIndex((c) => c.href === entry.href);
    if (idx < 0) return;
    history.pos = pos;
    return goToChapter(idx, { pushHistory: false });
  }

  function goBack() {
    if (history.pos <= 0) return;
    jumpHistory(history.pos - 1);
  }

  function goForward() {
    if (history.pos >= history.stack.length - 1) return;
    jumpHistory(history.pos + 1);
  }

  function updateNavButtons() {
    const show = mode === 'browse';
    el.btnNavBack.parentElement.hidden = !show;
    el.btnNavBack.disabled = history.pos <= 0;
    el.btnNavFwd.disabled = history.pos >= history.stack.length - 1;
  }

  /* ========================= 纯阅读模式 ========================= */

  async function loadTextChapter(index, token) {
    chapterIndex = index;
    app.state.chapterIndex = index;
    const ch = book.chapters[index];

    el.scroll.scrollTop = 0;
    el.chapter.textContent = ch.title;
    app.setTitle(book.title, ch.title);
    el.content.innerHTML = '<p class="seg-src" style="opacity:.5">正在读取章节…</p>';
    el.encoding.hidden = true;

    try {
      const data = await window.myread.chapter.read(book.id, index, ch.href);
      if (token !== loadToken) return;

      if (data.encoding && data.encoding !== 'utf-8') {
        showEncoding(data.encoding, data.declared, data.overridden);
      }

      const result = extractChapter(data.html, { bookId: book.id, href: data.href, dir: data.dir, fallbackTitle: data.title });

      if (!result.ok) {
        renderNotice(result.reason, '这一章暂时读不了');
        return;
      }

      segments = result.segments;
      chaptersMeta[index] = { container: result.containerHint, score: result.score };
      renderSegments(result.title || data.title);
      renderPager();
      renderTocActive();
      updateProgress();

      // 已译的章：把译文填回去，不用等用户再点一次
      await restoreTranslations(token);
      if (token !== loadToken) return;
      const para = app.state.pendingPara || 0;
      app.state.pendingPara = null;
      if (para > 0) scrollToSegment(para);
      scheduleSave();
    } catch (err) {
      if (token !== loadToken) return;
      renderNotice(err.message, '读取章节失败');
    }
  }

  /** 清空译文后调用：把纯阅读模式里的译文槽还原成「待译」 */
  function refreshTranslationSlots() {
    el.content?.querySelectorAll('.seg').forEach((wrap) => {
      const dst = wrap.querySelector('.seg-dst');
      if (dst) dst.remove();
      wrap.classList.add('is-untranslated');
    });
    refreshTranslateBadge();
  }

  function renderNotice(message, title = '出问题了') {
    el.content.innerHTML = `
      <div class="reader-notice">
        <h3>${esc(title)}</h3>
        <p>${esc(message)}</p>
        <p class="reader-notice-hint">书目录里这一章的文件可能不完整，或者正文不是静态 HTML。</p>
      </div>`;
    el.pager.innerHTML = '';
  }

  function renderSegments(title) {
    el.content.dataset.display = app.state.config.reader.display || 'dual';
    el.content.innerHTML = '';

    if (title) {
      const h = document.createElement('h1');
      h.textContent = title;
      el.content.append(h);
    }

    const frag = document.createDocumentFragment();
    for (const seg of segments) {
      const wrap = document.createElement('div');
      wrap.className = 'seg';
      wrap.dataset.i = String(seg.i);
      textSlots.set(seg.i, wrap);

      const src = document.createElement('p');
      src.className = 'seg-src';
      src.innerHTML = seg.html; // extract 已做过标签白名单与属性清洗
      wrap.append(src);

      if (seg.t) {
        const dst = document.createElement('p');
        dst.className = 'seg-dst';
        dst.textContent = seg.t;
        wrap.append(dst);
      } else {
        wrap.classList.add('is-untranslated');
      }

      frag.append(wrap);
    }

    el.content.append(frag);
  }

  function renderPager() {
    const prev = book.chapters[chapterIndex - 1];
    const next = book.chapters[chapterIndex + 1];

    el.pager.innerHTML = '';
    if (prev) {
      const btn = document.createElement('button');
      btn.className = 'pager-btn';
      btn.innerHTML = `<span class="pager-dir">上一章</span><span class="pager-name">${esc(prev.title)}</span>`;
      btn.addEventListener('click', () => goToChapter(chapterIndex - 1));
      el.pager.append(btn);
    }
    if (next) {
      const btn = document.createElement('button');
      btn.className = 'pager-btn next';
      btn.innerHTML = `<span class="pager-dir">下一章</span><span class="pager-name">${esc(next.title)}</span>`;
      btn.addEventListener('click', () => goToChapter(chapterIndex + 1));
      el.pager.append(btn);
    }
  }

  function scrollToSegment(index) {
    const node = textSlots.get(index);
    if (!node) return;
    el.scroll.scrollTop = Math.max(0, node.offsetTop - 24);
  }

  /* ============================ 目录 ============================ */

  function renderToc() {
    if (!book) return;
    el.tocCount.textContent = `${book.chapters.length} 章`;
    el.tocList.innerHTML = '';
    book.chapters.forEach((ch, i) => {
      const btn = document.createElement('button');
      btn.className = 'toc-item';
      btn.type = 'button';
      btn.dataset.index = String(i);
      btn.innerHTML = `<span class="toc-num">${i + 1}</span><span class="toc-name">${esc(ch.title)}</span><span class="toc-dot"></span>`;
      btn.addEventListener('click', () => {
        goToChapter(i);
        if (window.innerWidth < 1100) el.tocPanel.hidden = true;
      });
      el.tocList.append(btn);
    });
    renderTocActive();
  }

  function renderTocActive() {
    el.tocList.querySelectorAll('.toc-item').forEach((btn) => {
      const active = Number(btn.dataset.index) === chapterIndex;
      btn.classList.toggle('is-active', active);
      if (active) btn.scrollIntoView({ block: 'nearest' });
    });
  }

  /* ======================= 模式 / 沙箱 / 编码 ======================= */

  function applyMode() {
    const isBrowse = mode === 'browse';
    el.browsePane.hidden = !isBrowse;
    el.scroll.hidden = isBrowse;
    el.scroll.style.display = isBrowse ? 'none' : '';
    el.modeToggle.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.mode === mode);
    });
    // 译文三档切换两种模式都要用，所以按钮一直显示
    applyDisplay();
    updateNavButtons();
    app.state.mode = mode;
  }

  /** 把三档显示模式落到当前模式对应的容器上 */
  function applyDisplay() {
    const value = app.state.config?.reader?.display || 'dual';
    const color = app.state.config?.reader?.translationColor || '#ffffff';
    // 纯阅读模式用 CSS 变量，浏览模式注入到 iframe 里
    document.documentElement.style.setProperty('--tr-color', color);
    if (mode === 'browse') {
      const doc = frameDoc();
      if (doc) {
        bt.setColor(doc, color);
        bt.setDisplayMode(doc, value);
      }
    } else {
      el.content.dataset.display = value;
    }
    el.displayToggle.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.display === value);
    });
  }

  /** 只改译文颜色，不动显示档位（设置页调用） */
  function applyTranslationColor(color) {
    document.documentElement.style.setProperty('--tr-color', color || '#ffffff');
    const doc = frameDoc();
    if (doc) bt.setColor(doc, color || '#ffffff');
  }

  /** iframe 里的 document，拿不到（跨源等）返回 null */
  function frameDoc() {
    try {
      return el.frame.contentDocument || null;
    } catch {
      return null;
    }
  }

  function applySandbox() {
    if (el.allowScripts.checked) {
      // 允许脚本 = 完全同源，书里的按钮/JS 跳转才能工作。
      // 代价：书页脚本理论上能碰到父页面的接口，所以只在该书可信时开启。
      el.frame.removeAttribute('sandbox');
    } else {
      el.frame.setAttribute('sandbox', 'allow-same-origin');
    }
  }

  function showEncoding(encoding, declared, overridden) {
    if (!encoding || encoding === 'utf-8') {
      el.encoding.hidden = true;
      return;
    }
    const label = encoding === 'shift_jis' ? 'Shift_JIS' : encoding.toUpperCase();
    el.encoding.textContent = overridden ? `原文 ${label} · 已纠正` : `原文 ${label}`;
    el.encoding.title = overridden
      ? `文件里声明的编码是 ${declared || '（没写）'}，但内容实际是 ${label}。已按实际编码解码，所以不会乱码。`
      : `这个文件用 ${label} 编码，已统一转成 UTF-8 显示。`;
    el.encoding.hidden = false;
  }

  /** 浏览模式：向主进程要这份文件的真实编码，显示在工具条上 */
  const encodingCache = new Map();
  async function showEncodingFromNavigation() {
    el.encoding.hidden = true;
    const rel = chapterHref(chapterIndex);
    if (!rel) return;

    const url = pageUrl(rel);
    const key = url;
    try {
      let info = encodingCache.get(key);
      if (!info) {
        const res = await fetch(url, { method: 'GET' });
        const enc = res.headers.get('x-myread-encoding') || '';
        const declared = res.headers.get('x-myread-declared') || 'none';
        const overridden = res.headers.get('x-myread-overridden') === '1';
        // 只要响应头，正文不要
        try {
          res.body?.cancel?.();
        } catch {
          /* 忽略 */
        }
        info = { encoding: enc, declared, overridden };
        encodingCache.set(key, info);
      }
      if (mode !== 'browse' || !book || url !== pageUrl(chapterHref(chapterIndex))) return;
      showEncoding(info.encoding, info.declared, info.overridden);
    } catch {
      /* 拿不到就算了，不影响阅读 */
    }
  }

  /* ============================ 进度 ============================ */

  function computePercent() {
    if (!book || !book.chapters.length) return 0;
    if (mode === 'text') {
      const max = el.scroll.scrollHeight - el.scroll.clientHeight;
      const within = max > 0 ? el.scroll.scrollTop / max : 0;
      return Math.min(1, (chapterIndex + within) / book.chapters.length);
    }
    return Math.min(1, (chapterIndex + 1) / book.chapters.length);
  }

  function currentSegmentIndex() {
    if (mode !== 'text') return 0;
    if (!textSlots.size) return 0;
    const anchor = el.scroll.getBoundingClientRect().top + 60;
    // 纯阅读按段号从上到下排列，滚动时二分定位，避免每帧查询整章。
    let left = 0, right = textSlots.size;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (textSlots.get(mid).getBoundingClientRect().top <= anchor) left = mid + 1;
      else right = mid;
    }
    return Math.max(0, left - 1);
  }

  function updateProgress() {
    if (!book) return;
    app.state.progress = {
      chapter: chapterIndex,
      para: currentSegmentIndex(),
      percent: computePercent(),
    };
    updateProgressBar();
  }

  function scheduleSave() {
    if (!book || !ready) return;
    updateProgress();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushProgress, 700);
  }

  function flushProgress() {
    if (!book || !app.state.progress) return;
    const p = app.state.progress;
    clearTimeout(saveTimer);

    const local = app.state.books.find((b) => b.id === book.id);
    if (local) {
      local.progress = { ...p };
      local.lastReadAt = Date.now();
    }
    window.myread.progress.save(book.id, p).catch(() => {});
  }

  let bar = null;
  function updateProgressBar() {
    if (!book) return;
    if (!bar) {
      const host = document.querySelector('.reader-shell');
      bar = document.createElement('div');
      bar.className = 'reader-progress';
      bar.innerHTML = '<i></i>';
      host.append(bar);
    }
    bar.firstElementChild.style.width = `${(computePercent() * 100).toFixed(1)}%`;
  }

  /* ============================ 绑定 ============================ */

  el.scroll.addEventListener('scroll', scheduleSave, { passive: true });

  el.btnBack.addEventListener('click', close);
  el.btnNavBack.addEventListener('click', goBack);
  el.btnNavFwd.addEventListener('click', goForward);

  el.btnToc.addEventListener('click', () => {
    el.tocPanel.hidden = !el.tocPanel.hidden;
  });

  el.modeToggle.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    const next = btn.dataset.mode;
    if (next === mode) return;
    mode = next;
    applyMode();
    app.patchConfig({ reader: { mode } });

    app.state.pendingPara = 0;
    goToChapter(chapterIndex);
  });

  el.displayToggle.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-display]');
    if (!btn) return;
    const value = btn.dataset.display;
    app.state.config.reader.display = value;
    applyDisplay();
    app.patchConfig({ reader: { display: value } });
  });

  el.allowScripts.addEventListener('change', async () => {
    const allow = el.allowScripts.checked;
    if (allow) {
      const current = book;
      const confirmed = await confirmDialog({ title: "信任这本书的脚本？", desc: "书页脚本可以访问阅读器功能、书籍内容和翻译服务。只为来源可信的书启用。", confirmText: "信任并启用" });
      if (book !== current) return;
      if (!confirmed) { el.allowScripts.checked = false; return; }
    }
    applySandbox();
    if (book) {
      book.allowScripts = allow;
      try {
        await window.myread.library.setAllowScripts(book.id, allow);
        const local = app.state.books.find((b) => b.id === book.id);
        if (local) local.allowScripts = allow;
      } catch {
        /* 存不上也先让当前会话生效 */
      }
    }
    if (mode === 'browse') goToChapter(chapterIndex, { pushHistory: false });
    toast(allow ? '已允许这本书运行页面脚本' : '已关闭页面脚本');
  });

  /* ============================ 对外 ============================ */

  return {
    open,
    close,
    get book() {
      return book;
    },
    get chapterIndex() {
      return chapterIndex;
    },
    get mode() {
      return mode;
    },
    nextChapter: () => goToChapter(chapterIndex + 1),
    prevChapter: () => goToChapter(chapterIndex - 1),
    goBack,
    goForward,
    toggleToc: () => {
      el.tocPanel.hidden = !el.tocPanel.hidden;
    },
    setDisplay: (value) => {
      if (app.state.config?.reader) app.state.config.reader.display = value;
      applyDisplay();
    },
    setMode: (value) => {
      if (value === mode) return;
      mode = value;
      applyMode();
    },
    /** 供翻译模块使用 */
    frameDoc,
    segments: () => segments,
    prepareForTranslation() {
      if (!ready) return [];
      if (mode === 'browse') {
        const doc = frameDoc();
        if (!doc || relFromUrl(doc.URL) !== chapterHref(chapterIndex)) return [];
        segments = bt.prepare(doc).segments;
      }
      return segments.map(({ i, text }) => ({ i, text }));
    },
    refreshTranslateBadge,
    applyTranslationColor,
    get ready() { return ready; },
    get loadToken() { return loadToken; },
    applySegment,
    clearPending,
    restoreTranslations,
    invalidateFill: () => { fillToken++; },
    refreshTranslationSlots,
    flushProgress,
    meta: chaptersMeta,
    get frame() {
      return el.frame;
    },
    get history() {
      return history;
    },
  };
}
