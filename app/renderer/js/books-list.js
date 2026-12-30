/**
 * 左侧书籍栏：一本书一行，点一下切过去。
 * 和书库网格是两套呈现，读的是同一份数据，点哪边都一样。
 */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const glyphOf = (title) => {
  const t = String(title || '?').trim();
  if (!t) return '?';
  const chars = [...t];
  return /[a-zA-Z0-9]/.test(chars[0]) ? t.slice(0, 2).toUpperCase() : chars[0];
};

export function createBookList(app) {
  const list = document.getElementById('books-list');
  const empty = document.getElementById('books-empty');
  const filterHost = document.querySelector('.books-filter');
  const densityBtn = document.getElementById('btn-books-density');

  let filter = 'all';
  let currentId = null;

  /* ---------------------- 书卡间距（可调，记得住） ---------------------- */

  const GAP_MIN = 0;
  const GAP_MAX = 20;
  const PAD_MIN = 2;
  const PAD_MAX = 14;
  const DEFAULTS = { gap: 1, pad: 6 };

  const clamp = (v, lo, hi, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, Math.round(n)));
  };

  /**
   * 当前正在生效的间距。
   *
   * 为什么不能每次都从配置读：存盘是节流的（拖动时 400ms 才写一次），
   * 配置会短暂滞后于界面。连续拖两个滑杆时，第二次若读旧配置，
   * 就会把第一次刚调好的值冲掉（踩过：拖完「间距」再拖「留白」，间距被打回默认）。
   */
  let liveDensity = null;

  /** 配置里的值（夹到合法范围） */
  function densityFromConfig() {
    const cfg = app.state.config?.library || {};
    return {
      gap: clamp(cfg.bookGap, GAP_MIN, GAP_MAX, DEFAULTS.gap),
      pad: clamp(cfg.bookPad, PAD_MIN, PAD_MAX, DEFAULTS.pad),
    };
  }

  function densityNow() {
    return liveDensity || densityFromConfig();
  }

  /**
   * 把间距写进 CSS 变量。
   * 直接改变量而不是重建书卡，拖动滑杆时是实时的。
   */
  function applyDensity(next) {
    const v = next || densityNow();
    liveDensity = v;
    list.style.setProperty('--book-gap', `${v.gap}px`);
    list.style.setProperty('--book-pad-y', `${v.pad}px`);
    return v;
  }

  /** 配置在外部被改过（比如恢复默认），丢掉实时值重新读 */
  function syncFromConfig() {
    liveDensity = null;
    return applyDensity();
  }

  let saveTimer = null;
  /** 存盘：拖滑杆时高频触发，节流一下，别每帧都写配置 */
  function persistDensity(next) {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      app.patchConfig?.({ library: { bookGap: next.gap, bookPad: next.pad } }).catch?.(() => {});
    }, 400);
  }

  function setDensity(partial, { save = true } = {}) {
    const cur = densityNow();
    const next = {
      gap: clamp(partial.gap ?? cur.gap, GAP_MIN, GAP_MAX, cur.gap),
      pad: clamp(partial.pad ?? cur.pad, PAD_MIN, PAD_MAX, cur.pad),
    };
    applyDensity(next);
    if (save) persistDensity(next);
    return next;
  }

  /* ----------------------- 间距面板（点按钮弹出来） ----------------------- */

  /**
   * 为什么不用 openMenu：菜单只能放文字项，这里要滑杆。
   * 但浮层容器（#menu-host）是现成的，复用它省得再造一套点外面关闭的逻辑。
   */
  function openDensityPanel(anchor) {
    const host = document.getElementById('menu-host');
    if (!host) return;

    host.hidden = false;
    host.innerHTML = '';

    const panel = document.createElement('div');
    panel.className = 'menu density-panel';
    const cur = densityNow();

    panel.innerHTML = `
      <div class="density-row">
        <span class="density-label">书卡间距</span>
        <span class="density-value" data-out="gap">${cur.gap}px</span>
      </div>
      <input class="density-slider" type="range" min="${GAP_MIN}" max="${GAP_MAX}" step="1"
             value="${cur.gap}" data-knob="gap" aria-label="书卡间距">
      <div class="density-row">
        <span class="density-label">卡片内留白</span>
        <span class="density-value" data-out="pad">${cur.pad}px</span>
      </div>
      <input class="density-slider" type="range" min="${PAD_MIN}" max="${PAD_MAX}" step="1"
             value="${cur.pad}" data-knob="pad" aria-label="卡片内留白">
      <div class="density-actions">
        <span class="density-hint">书栏上 Ctrl + 滚轮也能调</span>
        <button class="density-reset" type="button">恢复默认</button>
      </div>
    `;

    for (const input of panel.querySelectorAll('[data-knob]')) {
      const key = input.dataset.knob;
      input.addEventListener('input', () => {
        const next = setDensity({ [key]: input.value });
        const out = panel.querySelector(`[data-out="${key}"]`);
        if (out) out.textContent = `${next[key]}px`;
      });
    }

    panel.querySelector('.density-reset')?.addEventListener('click', () => {
      const next = setDensity(DEFAULTS);
      panel.querySelectorAll('[data-knob]').forEach((el) => {
        el.value = next[el.dataset.knob];
        const out = panel.querySelector(`[data-out="${el.dataset.knob}"]`);
        if (out) out.textContent = `${next[el.dataset.knob]}px`;
      });
      app.toast?.('已恢复默认间距');
    });

    host.append(panel);

    // 贴在按钮上方，右对齐，别超出窗口
    const r = anchor.getBoundingClientRect();
    const box = panel.getBoundingClientRect();
    let left = r.right - box.width;
    let top = r.top - box.height - 6;
    if (top < 8) top = r.bottom + 6;
    left = Math.max(8, Math.min(left, window.innerWidth - box.width - 8));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;

    // 点别处 / Esc 关掉
    const close = (e) => {
      if (e?.type === 'keydown' && e.key !== 'Escape') return;
      if (e?.type === 'mousedown' && panel.contains(e.target)) return;
      if (e?.type === 'mousedown' && anchor.contains(e.target)) return;
      host.hidden = true;
      host.innerHTML = '';
      document.removeEventListener('mousedown', close, true);
      document.removeEventListener('keydown', close, true);
    };
    setTimeout(() => {
      document.addEventListener('mousedown', close, true);
      document.addEventListener('keydown', close, true);
    }, 0);
  }

  densityBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const host = document.getElementById('menu-host');
    // 已经打开就关掉（当作切换）
    if (host && !host.hidden) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    openDensityPanel(densityBtn);
  });

  // 书栏上 Ctrl + 滚轮：快速调间距，不用开面板
  list.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const step = e.deltaY > 0 ? -1 : 1;
      const cur = densityNow();
      // 先把间距调到头，再接着调内留白，滚起来更符合直觉
      const nextGap = cur.gap + step;
      if (nextGap >= GAP_MIN && nextGap <= GAP_MAX) {
        setDensity({ gap: nextGap });
      } else {
        const nextPad = cur.pad + step;
        if (nextPad >= PAD_MIN && nextPad <= PAD_MAX) setDensity({ pad: nextPad });
      }
    },
    { passive: false }
  );

  function visible() {
    const books = app.state.books.slice();
    if (filter === 'recent') {
      return books.filter((b) => b.lastReadAt > 0).sort((a, b) => b.lastReadAt - a.lastReadAt);
    }
    return books;
  }

  function buildRow(book) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'book-row';
    row.dataset.id = book.id;
    if (book.id === currentId) row.classList.add('is-active');
    if (book.missing) row.classList.add('is-missing');
    row.style.setProperty('--row-tint', book.coverColor || '#5b6b8c');

    // 缩略图：有封面就用封面，没有就用首字 + 底色
    const swatch = document.createElement('span');
    swatch.className = 'book-row-swatch';
    if (book.coverUrl) {
      const img = new Image();
      img.alt = '';
      img.addEventListener('error', () => {
        img.remove();
        swatch.textContent = glyphOf(book.title);
      });
      img.src = book.coverUrl;
      swatch.append(img);
    } else {
      swatch.textContent = glyphOf(book.title);
    }

    const text = document.createElement('span');
    text.className = 'book-row-text';

    const title = document.createElement('span');
    title.className = 'book-row-title';
    title.textContent = book.title;

    const sub = document.createElement('span');
    sub.className = 'book-row-sub';
    if (book.missing) {
      sub.textContent = '目录已不存在';
    } else {
      const pct = Math.round((book.progress?.percent || 0) * 100);
      const parts = [];
      if (book.author) parts.push(book.author);
      parts.push(`${book.chapters?.length || 0} 章`);
      if (pct > 0) parts.push(`${pct}%`);
      sub.textContent = parts.join(' · ');
    }

    text.append(title, sub);
    row.append(swatch, text);

    const pct = Math.round((book.progress?.percent || 0) * 100);
    if (pct > 0 && !book.missing) {
      const bar = document.createElement('span');
      bar.className = 'book-row-bar';
      const fill = document.createElement('i');
      fill.style.width = `${Math.min(100, pct)}%`;
      bar.append(fill);
      row.append(bar);
    }

    row.addEventListener('click', () => {
      if (book.missing) {
        app.toast?.('这本书的目录找不到了，可以先移除或重新导入', { error: true });
        return;
      }
      openBook(book);
    });

    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      app.library?.openBookMenu?.(e, book);
    });

    return row;
  }

  async function openBook(book) {
    currentId = book.id;
    render();
    await app.openBook(book, book.progress?.chapter || 0);
  }

  function render() {
    const books = visible();
    list.innerHTML = '';
    for (const b of books) list.append(buildRow(b));

    empty.hidden = books.length > 0;
    if (!books.length) {
      empty.textContent =
        filter === 'recent' && app.state.books.length
          ? '还没有阅读记录。打开一本书读几页，这里就会出现。'
          : '还没有书。点下面的「导入」加一本。';
    }

    filterHost?.querySelectorAll('[data-books-filter]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.booksFilter === filter);
    });

  }

  /** 当前正在读的书换了，同步高亮 */
  function setCurrent(bookId) {
    currentId = bookId;
    list.querySelectorAll('.book-row').forEach((row) => {
      row.classList.toggle('is-active', row.dataset.id === bookId);
    });
  }

  filterHost?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-books-filter]');
    if (!btn) return;
    filter = btn.dataset.booksFilter;
    render();
  });

  // 启动就按配置里的间距渲染，别等用户去点面板
  applyDensity();

  return {
    render,
    setCurrent,
    applyDensity,
    get filter() {
      return filter;
    },
  };
}
