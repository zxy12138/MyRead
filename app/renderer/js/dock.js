/**
 * 可停靠面板系统。
 *
 * 一句话：面板是标签，标签住在 dock 里，dock 有四块（左/中/右/下）。
 * 你可以把任意标签拖到任意 dock，dock 可以折叠，尺寸可以拖。
 *
 * 设计取舍：
 *   - 不用第三方库。需求就这么点，引一个 docking 库（几百 KB + 自己的样式体系）反而更难改。
 *   - 面板内容始终留在 DOM 里，只是换父节点。这样折叠/展开不会丢阅读位置、不会丢输入框内容。
 *   - 布局存成数据（panels[dock] + docks[size/collapsed/visible]），启动时还原。
 */

const DOCKS = ['left', 'main', 'right', 'bottom'];

const ICONS = {
  book: '<path d="M3 4.2h5v11.6H3zM10 4.2h5v11.6h-5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
  grid: '<path d="M3.5 3.5h5v5h-5zM11.5 3.5h5v5h-5zM3.5 11.5h5v5h-5zM11.5 11.5h5v5h-5z" fill="none" stroke="currentColor" stroke-width="1.4"/>',
  gear: '<circle cx="10" cy="10" r="2.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10 2.6v2M10 15.4v2M2.6 10h2M15.4 10h2M4.8 4.8l1.4 1.4M13.8 13.8l1.4 1.4M15.2 4.8l-1.4 1.4M6.2 13.8l-1.4 1.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  brain: '<path d="M7.4 4.2a2.6 2.6 0 0 0-2.6 2.6c-1.3.4-2 1.5-2 2.8 0 .9.4 1.7 1.1 2.2-.3.5-.4 1-.4 1.5a2.9 2.9 0 0 0 3.1 2.9c.4.9 1.3 1.4 2.4 1.4V4.2zM12.6 4.2a2.6 2.6 0 0 1 2.6 2.6c1.3.4 2 1.5 2 2.8 0 .9-.4 1.7-1.1 2.2.3.5.4 1 .4 1.5a2.9 2.9 0 0 1-3.1 2.9c-.4.9-1.3 1.4-2.4 1.4V4.2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
  flask: '<path d="M8 3h4v4l3.4 7.2A2 2 0 0 1 13.6 17H6.4a2 2 0 0 1-1.8-2.8L8 7z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M7.2 12h5.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
};

const iconSvg = (name) =>
  `<svg class="dock-tab-icon" viewBox="0 0 20 20" aria-hidden="true">${ICONS[name] || ICONS.book}</svg>`;

export function createDock(app) {
  const workspace = document.getElementById('workspace');
  const ghost = document.getElementById('drag-ghost');
  const launcher = document.getElementById('panel-launcher');

  /** panelId -> { dock, title, icon, order } */
  const panels = new Map();
  /** dockName -> { size, collapsed, visible } */
  const docks = new Map();
  /** 当前激活的 panel（每个 dock 一个） */
  const active = new Map();

  let dragging = null;
  let saveTimer = null;

  /* ============================ 初始化 ============================ */

  function init(layoutConfig) {
    // 1. 收集 DOM 里已有的面板
    document.querySelectorAll('[data-panel]').forEach((el, index) => {
      const id = el.dataset.panel;
      panels.set(id, {
        id,
        el,
        title: el.dataset.title || id,
        icon: el.dataset.icon || 'book',
        dock: 'main',
        order: index,
      });
    });

    // 2. 应用保存的布局，没有就用 HTML 里的默认位置
    const cfg = layoutConfig || {};
    for (const name of DOCKS) {
      const saved = cfg[name] || {};
      docks.set(name, {
        size: Number(saved.size) || defaultSize(name),
        collapsed: Boolean(saved.collapsed),
        visible: saved.visible !== false,
      });
    }

    // 面板归属：配置里存了就用，否则按 HTML 初始位置
    const panelCfg = cfg.panels || {};
    for (const p of panels.values()) {
      const saved = panelCfg[p.id];
      if (saved && DOCKS.includes(saved.dock)) {
        p.dock = saved.dock;
        if (Number.isFinite(saved.order)) p.order = Number(saved.order);
      } else {
        // 没配置时：books 在左，library/reader/settings 在 main，thinking/test 在 bottom
        if (p.id === 'books') p.dock = 'left';
        else if (p.id === 'thinking' || p.id === 'test') p.dock = 'bottom';
        else p.dock = 'main';
      }
    }

    // 3. 把面板搬到对应 dock
    for (const p of panels.values()) {
      const body = document.querySelector(`[data-body="${p.dock}"]`);
      if (body) body.append(p.el);
    }

    // 4. 每个 dock 默认激活第一个面板
    for (const name of DOCKS) {
      const list = panelsIn(name);
      if (list.length) active.set(name, list[0].id);
    }

    // 主区域默认显示书库
    if (panels.has('library')) active.set('main', 'library');

    buildLauncher();
    render();
    bindGlobal();
    applySizes();
  }

  const defaultSize = (name) => (name === 'bottom' ? 208 : 236);

  function panelsIn(dockName) {
    return [...panels.values()]
      .filter((p) => p.dock === dockName)
      .sort((a, b) => a.order - b.order);
  }

  /* ============================ 渲染 ============================ */

  function render() {
    // 每个 dock 的标签条
    for (const name of DOCKS) {
      const dockEl = document.querySelector(`[data-dock="${name}"]`);
      const tablist = document.querySelector(`[data-tablist="${name}"]`);
      if (!dockEl || !tablist) continue;

      const list = panelsIn(name);
      const state = docks.get(name);

      // 空 dock 整个藏起来，别占地方
      if (!list.length) {
        dockEl.hidden = true;
        workspace.dataset[name] = 'hidden';
        continue;
      }
      dockEl.hidden = false;

      // 折叠/可见状态
      dockEl.dataset.collapsed = state.collapsed ? 'true' : 'false';
      workspace.dataset[name] = state.collapsed ? 'collapsed' : 'shown';

      // 主区域的标签条在只有一个标签时隐藏，显得干净
      const bar = dockEl.querySelector('.dock-bar');
      if (bar) {
        const hideBar = name === 'main' && list.length === 1 && !state.collapsed;
        bar.hidden = hideBar;
      }

      // 标签
      tablist.innerHTML = '';
      for (const p of list) {
        const isActive = active.get(name) === p.id;
        const tab = document.createElement('div');
        tab.className = `dock-tab${isActive ? ' is-active' : ''}`;
        tab.dataset.panelId = p.id;
        tab.dataset.dock = name;
        tab.draggable = false;
        tab.title = `${p.title} · 拖动可换位置`;
        tab.innerHTML = `
          ${iconSvg(p.icon)}
          <span class="dock-tab-label">${escapeHtml(p.title)}</span>
          <span class="dock-tab-dot"></span>
          <span class="dock-tab-close" data-close="${p.id}" title="关闭面板">
            <svg viewBox="0 0 10 10" width="8" height="8" aria-hidden="true">
              <path d="M2.2 2.2l5.6 5.6M7.8 2.2L2.2 7.8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
            </svg>
          </span>
        `;
        if (p.hasDot) tab.classList.add('has-dot');
        tablist.append(tab);
      }
    }

    // 面板显示/隐藏
    for (const p of panels.values()) {
      const isActive = active.get(p.dock) === p.id;
      p.el.classList.toggle('is-active', isActive);
      p.el.hidden = !isActive;
      // .view 的兼容：原来靠 .is-active 显示，这里保持同步
      if (p.el.classList.contains('view')) p.el.classList.toggle('is-active', isActive);
    }

    renderLauncher();
  }

  function applySizes() {
    const left = docks.get('left');
    const right = docks.get('right');
    const bottom = docks.get('bottom');
    workspace.style.setProperty('--dock-left-w', `${left.size}px`);
    workspace.style.setProperty('--dock-right-w', `${right.size}px`);
    workspace.style.setProperty('--dock-bottom-h', `${bottom.size}px`);
  }

  /* ============================ 激活 / 显隐 ============================ */

  function activate(panelId) {
    const p = panels.get(panelId);
    if (!p) return false;
    active.set(p.dock, panelId);
    // 激活时顺手展开（关掉的面板被叫回来也要能看见），并清掉小红点
    const state = docks.get(p.dock);
    if (state.collapsed) state.collapsed = false;
    state.visible = true;
    p.hasDot = false;
    render();
    applySizes();
    scheduleSave();
    return true;
  }

  const activeIn = (dockName) => active.get(dockName);

  function setCollapsed(dockName, collapsed) {
    const state = docks.get(dockName);
    if (!state) return;
    state.collapsed = Boolean(collapsed);
    render();
    applySizes();
    scheduleSave();
  }

  function toggleCollapsed(dockName) {
    setCollapsed(dockName, !docks.get(dockName).collapsed);
  }

  function hidePanel(panelId) {
    const p = panels.get(panelId);
    if (!p) return false;
    // 主区域不能没有面板，否则中间空着
    if (p.dock === 'main' && panelsIn('main').length <= 1) {
      return false;
    }

    const from = p.dock;
    p.lastDock = from;
    p.dock = 'hidden';

    // 原 dock 换个面板顶上
    const rest = panelsIn(from);
    if (rest.length) active.set(from, rest[0].id);
    else active.delete(from);

    render();
    scheduleSave();
    return true;
  }

  function showPanel(panelId, dockName) {
    const p = panels.get(panelId);
    if (!p) return;
    p.hidden = false;
    p.dock = dockName || (p.lastDock || 'bottom');
    p.lastDock = p.dock;
    if (!active.get(p.dock)) active.set(p.dock, panelId);
    activate(panelId);
  }

  /** 把面板搬到另一个 dock */
  function movePanel(panelId, targetDock) {
    const p = panels.get(panelId);
    if (!p || !DOCKS.includes(targetDock)) return false;
    if (p.dock === targetDock) return false;

    const from = p.dock;
    p.dock = targetDock;
    p.order = panelsIn(targetDock).length; // 排到末尾
    p.el.hidden = false;
    p.el.classList.remove('is-active');

    const body = document.querySelector(`[data-body="${targetDock}"]`);
    if (body) body.append(p.el); // 换父节点，内容不丢

    // 原 dock 换个面板顶上
    const rest = panelsIn(from);
    if (rest.length) active.set(from, rest[0].id);
    else active.delete(from);

    active.set(targetDock, panelId);
    const state = docks.get(targetDock);
    state.visible = true;
    state.collapsed = false;

    render();
    applySizes();
    scheduleSave();
    return true;
  }

  /* ============================ 标签启动器 ============================ */

  function buildLauncher() {
    launcher.innerHTML = '';
    for (const p of panels.values()) {
      const btn = document.createElement('button');
      btn.className = 'launcher-btn';
      btn.dataset.launcher = p.id;
      btn.title = `显示/隐藏「${p.title}」`;
      btn.innerHTML = iconSvg(p.icon) + `<span>${escapeHtml(p.title)}</span>`;
      btn.addEventListener('click', () => {
        const isVisible = p.dock !== 'hidden' && panelsIn(p.dock).some((x) => x.id === p.id);
        if (isVisible) {
          if (p.dock === 'main') {
            // 主区域的面板不能没，点了就切过去
            activate(p.id);
          } else if (!hidePanel(p.id)) {
            activate(p.id);
          }
        } else {
          showPanel(p.id);
        }
      });
      launcher.append(btn);
    }
  }

  function renderLauncher() {
    launcher.querySelectorAll('[data-launcher]').forEach((btn) => {
      const p = panels.get(btn.dataset.launcher);
      const on = p && p.dock !== 'hidden';
      btn.classList.toggle('is-on', Boolean(on));
    });
  }

  /* ============================ 拖拽 ============================ */

  function bindGlobal() {
    // 标签点击 / 关门 / 开始拖
    workspace.addEventListener('mousedown', (e) => {
      const closeBtn = e.target.closest('[data-close]');
      if (closeBtn) {
        e.preventDefault();
        e.stopPropagation();
        const id = closeBtn.dataset.close;
        if (!hidePanel(id)) app.toast?.('主区域至少要留一个面板');
        return;
      }

      const tab = e.target.closest('.dock-tab');
      if (!tab) return;

      const panelId = tab.dataset.panelId;

      // 只点了图标/文字就切过去
      activate(panelId);

      // 开始拖：按住 120ms 或移动超过 4px 才算拖，避免单击误触
      startDragWatch(e, panelId, tab);
    });

    // 折叠按钮
    workspace.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dock-act="collapse"]');
      if (!btn) return;
      toggleCollapsed(btn.dataset.dockTarget);
    });

    // 拖拽调尺寸
    workspace.querySelectorAll('[data-grip]').forEach((grip) => {
      grip.addEventListener('mousedown', (e) => {
        e.preventDefault();
        startResize(e, grip.dataset.grip, grip);
      });
    });
  }

  function startDragWatch(e, panelId, tabEl) {
    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;

    const onMove = (ev) => {
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
      if (!started && dist < 5) return;

      if (!started) {
        started = true;
        dragging = { panelId, tabEl };
        document.body.classList.add('is-dragging');
        ghost.hidden = false;
        ghost.textContent = panels.get(panelId)?.title || panelId;
      }

      ghost.style.left = `${ev.clientX}px`;
      ghost.style.top = `${ev.clientY}px`;

      // 高亮鼠标下的 dock
      const target = dockAt(ev.clientX, ev.clientY);
      workspace.querySelectorAll('.dock').forEach((d) => {
        d.classList.toggle('is-drop-target', Boolean(target) && d.dataset.dock === target);
      });
    };

    const onUp = (ev) => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);

      if (!started) return; // 只是点了一下，不算拖

      const target = dockAt(ev.clientX, ev.clientY);
      cleanupDrag();

      if (target && target !== panels.get(panelId)?.dock) {
        movePanel(panelId, target);
        app.toast?.(`「${panels.get(panelId)?.title}」已移到${{ left: '左侧', right: '右侧', bottom: '底部', main: '主区域' }[target]}`);
      }
    };

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseup', onUp, true);
  }

  function cleanupDrag() {
    dragging = null;
    document.body.classList.remove('is-dragging');
    ghost.hidden = true;
    workspace.querySelectorAll('.dock').forEach((d) => d.classList.remove('is-drop-target'));
  }

  /** 鼠标位置落在哪个 dock 上 */
  function dockAt(x, y) {
    for (const el of workspace.querySelectorAll('.dock:not([hidden])')) {
      const r = el.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return el.dataset.dock;
      }
    }
    return null;
  }

  /* ============================ 调尺寸 ============================ */

  function startResize(e, dockName, gripEl) {
    const state = docks.get(dockName);
    if (!state || state.collapsed) return;

    gripEl.classList.add('is-dragging');
    const startPos = dockName === 'bottom' ? e.clientY : e.clientX;
    const startSize = state.size;
    const isLeft = dockName === 'left';
    const isRight = dockName === 'right';

    const onMove = (ev) => {
      let delta;
      if (dockName === 'bottom') delta = startPos - ev.clientY; // 往上拖变高
      else if (isLeft) delta = ev.clientX - startPos; // 往右拖变宽
      else delta = startPos - ev.clientX; // 右栏反过来

      const min = dockName === 'bottom' ? 90 : 170;
      const max = dockName === 'bottom' ? Math.round(window.innerHeight * 0.7) : 420;
      state.size = Math.round(Math.min(max, Math.max(min, startSize + delta)));
      applySizes();
    };

    const onUp = () => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);
      gripEl.classList.remove('is-dragging');
      scheduleSave();
    };

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseup', onUp, true);
  }

  /* ============================ 持久化 ============================ */

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 500);
  }

  function save() {
    const payload = { panels: {}, left: {}, right: {}, bottom: {}, main: {} };
    for (const p of panels.values()) {
      payload.panels[p.id] = { dock: p.dock, order: p.order };
    }
    for (const name of DOCKS) {
      const s = docks.get(name);
      payload[name] = { size: s.size, collapsed: s.collapsed, visible: s.visible };
    }
    app.patchConfig?.({ layout: payload });
  }

  /** 给某个面板的标签打小红点（面板不在前台时提示有新内容） */
  function markDot(panelId, on = true) {
    const p = panels.get(panelId);
    if (!p) return;
    p.hasDot = Boolean(on);
    const tab = document.querySelector(`.dock-tab[data-panel-id="${panelId}"]`);
    if (tab) tab.classList.toggle('has-dot', Boolean(on));
  }

  /* ============================ 对外 ============================ */

  return {
    init,
    activate,
    activeIn,
    setCollapsed,
    toggleCollapsed,
    movePanel,
    showPanel,
    hidePanel,
    markDot,
    render,
    save,
    get panels() {
      return panels;
    },
    get docks() {
      return docks;
    },
    /** 测试与调试用：当前布局快照 */
    snapshot() {
      const out = { panels: {}, docks: {} };
      for (const p of panels.values()) out.panels[p.id] = p.dock;
      for (const [name, s] of docks) out.docks[name] = { ...s, active: active.get(name) || null };
      return out;
    },
  };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
