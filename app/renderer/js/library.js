/** 书架视图：导入、卡片、右键菜单、最近在读。 */

import { toast, openMenu, showModal, confirmDialog } from './ui.js';

const firstGlyph = (title) => {
  const t = String(title || '?').trim();
  if (!t) return '?';
  const chars = [...t];
  return /[a-zA-Z0-9]/.test(chars[0]) ? t.slice(0, 2).toUpperCase() : chars[0];
};

export function createLibrary(app) {
  const grid = document.getElementById('book-grid');
  const empty = document.getElementById('library-empty');
  const sub = document.getElementById('page-sub');
  const title = document.getElementById('page-title');
  const navCount = document.getElementById('nav-count');
  const btnImport = document.getElementById('btn-import');
  const btnImportEmpty = document.getElementById('btn-import-empty');

  let filter = 'all';
  let busy = false;

  /* 拖拽排序的状态。放在最前面：render() 会用到 lastOrderKey， */
  /* 晚声明的话首次渲染可能踩到暂时性死区。 */
  let dragId = null;
  let justDragged = false;
  let lastOrderKey = '';
  /* --------------------------- 卡片 --------------------------- */

  function fallbackCover(book) {
    const wrap = document.createElement('div');
    wrap.className = 'book-cover-fallback';

    const glyph = document.createElement('div');
    glyph.className = 'book-cover-glyph';
    glyph.textContent = firstGlyph(book.title);

    const name = document.createElement('div');
    name.className = 'book-cover-name';
    name.textContent = book.title;

    wrap.append(glyph, name);
    return wrap;
  }

  function buildCard(book) {
    const card = document.createElement('button');
    card.className = 'book-card';
    card.dataset.id = book.id;
    card.type = 'button';

    /**
     * 拖拽排序：只有「全部」视图能拖。
     * 「最近在读」是按时间排的，拖了也存不住，干脆禁用，免得用户白费劲。
     */
    if (filter === 'all') {
      card.draggable = true;
      card.title = '按住拖动可以调整顺序';
    }

    const cover = document.createElement('div');
    cover.className = 'book-cover';
    cover.style.setProperty('--cover-tint', book.coverColor || '#5b6b8c');

    if (book.coverUrl) {
      const img = new Image();
      img.alt = '';
      // 不设这个的话，光标压在封面上时会拖「图片」而不是卡片
      img.draggable = false;
      img.addEventListener('error', () => {
        img.remove();
        cover.prepend(fallbackCover(book));
      });
      img.src = book.coverUrl;
      cover.append(img);
    } else {
      cover.append(fallbackCover(book));
    }

    const pct = Math.round((book.progress?.percent || 0) * 100);
    if (pct > 0) {
      const bar = document.createElement('div');
      bar.className = 'book-progress';
      const fill = document.createElement('i');
      fill.style.width = `${Math.min(100, pct)}%`;
      bar.append(fill);
      cover.append(bar);
    }

    const meta = document.createElement('div');
    meta.className = 'book-meta';

    const t = document.createElement('div');
    t.className = 'book-title';
    t.textContent = book.title;

    const a = document.createElement('div');
    a.className = 'book-author';
    if (book.missing) {
      a.textContent = '目录已不存在';
      a.classList.add('book-flag');
      card.classList.add('is-missing');
    } else {
      const parts = [];
      if (book.author) parts.push(book.author);
      parts.push(`${book.chapters?.length || 0} 章`);
      if (pct > 0) parts.push(`已读 ${pct}%`);
      a.textContent = parts.join(' · ');
    }

    meta.append(t, a);
    card.append(cover, meta);

    card.addEventListener('click', () => {
      // 刚拖完松手时浏览器还会补发一次 click，别把它当成「打开这本书」
      if (justDragged) return;
      if (book.missing) {
        toast('这本书的目录找不到了，可以先移除或重新导入。', { error: true });
        return;
      }
      app.openBook(book, book.progress?.chapter || 0);
    });

    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openBookMenu(e, book);
    });

    return card;
  }

  /** 卡片和左侧书栏共用的右键菜单 */
  function openBookMenu(e, book) {
    const idx = app.state.books.findIndex((b) => b.id === book.id);
    const total = app.state.books.length;
    openMenu(e, [
      { label: book.missing ? '重新导入' : '继续阅读', action: () => app.openBook(book, book.progress?.chapter || 0) },
      { label: '编辑书名与作者', action: () => editMeta(book) },
      {
        label: '移到最前',
        hint: 'Ctrl+Home',
        action: () => moveBook(book, 'first'),
        disabled: idx <= 0,
      },
      {
        label: '移到最后',
        hint: 'Ctrl+End',
        action: () => moveBook(book, 'last'),
        disabled: idx < 0 || idx === total - 1,
      },
      '-',
      { label: '在文件夹中显示', action: () => reveal(book) },
      { label: '重新扫描章节', action: () => rescan(book) },
      '-',
      { label: '从书架移除', danger: true, action: () => removeBook(book) },
    ]);
  }

  /**
   * 把一本书挪到最前/最后。
   * 拖拽能解决绝大多数情况，但书多的时候把某一本拖到最前很费劲，给个菜单入口。
   */
  async function moveBook(book, pos) {
    const ids = app.state.books.map((b) => b.id).filter((id) => id !== book.id);
    if (pos === 'first') ids.unshift(book.id);
    else ids.push(book.id);
    if (ids.join(',') === app.state.books.map((b) => b.id).join(',')) return;

    try {
      const res = await window.myread.library.reorder(ids);
      if (res?.books) app.state.books = res.books;
      render();
      app.books?.render?.();
      toast(pos === 'first' ? '已移到最前' : '已移到最后');
    } catch (err) {
      toast(`顺序没存上：${err.message}`, { error: true });
    }
  }

  /* --------------------------- 渲染 --------------------------- */

  function visibleBooks() {
    const books = app.state.books.slice();
    if (filter === 'recent') {
      return books.filter((b) => b.lastReadAt > 0).sort((a, b) => b.lastReadAt - a.lastReadAt);
    }
    return books;
  }

  function render() {
    const books = visibleBooks();
    const total = app.state.books.length;

    title.textContent = filter === 'recent' ? '最近在读' : '书库';
    if (navCount) navCount.textContent = String(total);

    grid.innerHTML = '';
    for (const book of books) grid.append(buildCard(book));
    const isEmpty = books.length === 0;
    empty.hidden = !isEmpty;
    grid.hidden = isEmpty;

    if (isEmpty) {
      if (filter === 'recent' && total > 0) {
        sub.textContent = '还没有读过任何一本书';
        empty.querySelector('.empty-title').textContent = '还没有阅读记录';
        empty.querySelector('.empty-desc').textContent =
          '打开任意一本书，读几页，这里就会记住你读到哪儿。';
        empty.querySelector('.empty-art').hidden = false;
      } else {
        sub.textContent = '把一本书的目录添加进来，就能开始读了';
      }
    } else {
      const translated = books.reduce((n, b) => n + (b.translatedCount || 0), 0);
      const read = books.filter((b) => (b.progress?.percent || 0) > 0).length;
      sub.textContent = `${books.length} 本书 · ${read} 本读过${translated ? ` · ${translated} 章已译` : ''}`;
    }

    // 最近在读时显示「全部」的返回入口
    document.getElementById('nav-all-hint')?.remove();

    // 记一下当前顺序：拖拽结束时拿它比对，没变就不用存盘
    lastOrderKey = books.map((b) => b.id).join(',');

  }

  /* --------------------------- 动作 --------------------------- */

  async function refresh() {
    try {
      const data = await window.myread.library.list();
      app.state.books = data.books || [];
      app.state.lastBookId = data.lastBookId || null;
      render();
      // 左侧书栏读同一份数据，跟着一起刷
      app.books?.render?.();
    } catch (err) {
      toast(`读取书架失败：${err.message}`, { error: true, duration: 5000 });
    }
  }

  async function doImport() {
    if (busy) return;
    busy = true;
    btnImport.disabled = true;
    try {
      // 支持多选：按住 Ctrl / Shift 一次挑多个书目录
      const picked = await window.myread.library.pick({ multi: true });
      if (picked.canceled) return;
      const dirs = picked.dirs && picked.dirs.length ? picked.dirs : [picked.dir].filter(Boolean);
      if (!dirs.length) return;

      if (dirs.length === 1) {
        // 单本：导入后直接打开，落在 index（入口页 = 第 0 章）
        const hint = toast('正在读取书目录…', { duration: 30000 });
        let book;
        try {
          book = await window.myread.library.importDir(dirs[0]);
        } finally {
          hint();
        }
        await refresh();
        toast(`已导入《${book.title}》· ${book.chapters.length} 章`);
        app.openBook(book, 0);
        return;
      }

      // 多本：一口气全导，坏的跳过并告诉你哪几个坏了
      const hint = toast(`正在导入 ${dirs.length} 个目录…`, { duration: 60000 });
      let res;
      try {
        res = await window.myread.library.importMany(dirs);
      } finally {
        hint();
      }
      await refresh();

      const okCount = res.imported.length;
      const skipCount = res.skipped.length;
      const failCount = res.failed.length;

      if (okCount) {
        toast(
          `已导入 ${okCount} 本` +
            (skipCount ? `，${skipCount} 本已在书架` : '') +
            (failCount ? `，${failCount} 个目录读不了` : ''),
          { duration: 6000 }
        );
      }
      if (failCount) {
        const names = res.failed.slice(0, 3).map((f) => `${pathName(f.dir)}：${f.error}`);
        toast(`这些目录导入失败 —— ${names.join('；')}`, { error: true, duration: 10000 });
      }
      if (!okCount && !skipCount && !failCount) toast('没有可导入的目录', { error: true });
    } catch (err) {
      toast(err.message, { error: true, duration: 6000 });
    } finally {
      busy = false;
      btnImport.disabled = false;
    }
  }

  /** 从绝对路径里取最后一段，提示里只显示目录名就够 */
  function pathName(p) {
    const s = String(p || '');
    const parts = s.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : s;
  }

  async function editMeta(book) {
    const values = await showModal({
      title: '编辑书籍信息',
      desc: '书名和作者会显示在书架卡片上，不会改动书目录里的文件。',
      fields: [
        { name: 'title', label: '书名', value: book.title },
        { name: 'author', label: '作者', value: book.author, placeholder: '可以不填' },
      ],
      confirmText: '保存',
    });
    if (!values) return;
    try {
      const updated = await window.myread.library.updateMeta(book.id, values);
      const idx = app.state.books.findIndex((b) => b.id === book.id);
      if (idx >= 0) app.state.books[idx] = { ...app.state.books[idx], ...updated };
      render();
      toast('已更新');
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async function reveal(book) {
    try {
      await window.myread.library.reveal(book.id);
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async function rescan(book) {
    const stop = toast('正在重新扫描章节…', { duration: 20000 });
    try {
      const updated = await window.myread.library.rescan(book.id);
      const idx = app.state.books.findIndex((b) => b.id === book.id);
      if (idx >= 0) app.state.books[idx] = { ...app.state.books[idx], ...updated };
      render();
      toast(`扫描完成，共 ${updated.chapters.length} 章`);
    } catch (err) {
      toast(err.message, { error: true, duration: 5000 });
    } finally {
      stop();
    }
  }

  async function removeBook(book) {
    const ok = await confirmDialog({
      title: `从书架移除《${book.title}》？`,
      desc: '只从书架列表里拿掉，书目录和里面的译文文件都不会被删除，随时可以重新导入。',
      confirmText: '移除',
    });
    if (!ok) return;
    try {
      await window.myread.library.remove(book.id);
      await refresh();
      toast('已从书架移除');
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  /* --------------------------- 绑定 --------------------------- */

  btnImport.addEventListener('click', doImport);
  btnImportEmpty.addEventListener('click', doImport);

  /* ------------------------- 拖拽排序 ------------------------- */

  /**
   * 书库顺序 = app.state.books 的顺序，拖完把新顺序提交给主进程存盘。
   *
   * 只允许在「全部」视图拖：最近在读是按时间排的，拖了也留不住。
   */

  /** 找离光标最近的那张卡（网格布局，按中心点距离算） */
  function nearestCard(dragging, x, y) {
    let best = null;
    let bestDist = Infinity;
    for (const card of grid.querySelectorAll('.book-card')) {
      if (card === dragging) continue;
      const r = card.getBoundingClientRect();
      const dx = r.left + r.width / 2 - x;
      const dy = r.top + r.height / 2 - y;
      const d = dx * dx + dy * dy;
      if (d < bestDist) {
        bestDist = d;
        best = card;
      }
    }
    return best;
  }

  /** 插在目标前面还是后面：纵向偏得多就看上下，否则看左右 */
  function insertBefore(r, x, y) {
    const cy = r.top + r.height / 2;
    const cx = r.left + r.width / 2;
    if (Math.abs(y - cy) > r.height * 0.35) return y < cy;
    return x < cx;
  }

  grid.addEventListener('dragstart', (e) => {
    const card = e.target.closest?.('.book-card');
    if (!card || filter !== 'all') {
      e.preventDefault();
      return;
    }
    dragId = card.dataset.id;
    justDragged = true;
    card.classList.add('is-dragging');
    document.body.classList.add('is-sorting-books');
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragId);
    } catch {
      /* 某些环境不允许写 dataTransfer，不影响拖动本身 */
    }
  });

  grid.addEventListener('dragover', (e) => {
    if (!dragId) return;
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = 'move';
    } catch {
      /* 忽略 */
    }
    const dragging = grid.querySelector('.book-card.is-dragging');
    if (!dragging) return;
    const target = nearestCard(dragging, e.clientX, e.clientY);
    if (!target) return;
    const r = target.getBoundingClientRect();
    // 直接搬 DOM：卡片跟着光标挪走的观感全靠这一步
    grid.insertBefore(dragging, insertBefore(r, e.clientX, e.clientY) ? target : target.nextSibling);
  });

  grid.addEventListener('drop', (e) => {
    if (!dragId) return;
    e.preventDefault();
  });

  grid.addEventListener('dragend', () => {
    if (!dragId) return;
    dragId = null;
    grid.querySelectorAll('.book-card').forEach((c) => c.classList.remove('is-dragging'));
    document.body.classList.remove('is-sorting-books');
    commitOrder();
    // 松手后浏览器还会补一个 click，等它过去再解禁
    setTimeout(() => {
      justDragged = false;
    }, 60);
  });

  /** 把当前 DOM 顺序存下来 */
  async function commitOrder() {
    const ids = [...grid.querySelectorAll('.book-card')].map((c) => c.dataset.id);
    if (!ids.length) return;
    const key = ids.join(',');
    if (key === lastOrderKey) return; // 没动过，不用存
    lastOrderKey = key;

    try {
      const res = await window.myread.library.reorder(ids);
      if (res?.books) app.state.books = res.books;
      app.books?.render?.(); // 左侧书栏读同一份数据，跟着刷新
      toast('顺序已保存');
    } catch (err) {
      toast(`顺序没存上：${err.message}`, { error: true });
      render(); // 还原成磁盘上的顺序
    }
  }

  return {
    refresh,
    render,
    openBookMenu,
    setFilter: (f) => {
      filter = f;
      render();
    },
  };
}
