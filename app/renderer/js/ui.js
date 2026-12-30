/** 通用 UI 零件：吐司、右键菜单、模态框。保持无依赖，任何模块都能用。 */

const toastHost = () => document.getElementById('toast-host');
const menuHost = () => document.getElementById('menu-host');
const modalHost = () => document.getElementById('modal-host');

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* --------------------------------- 吐司 --------------------------------- */

export function toast(message, { error = false, duration = 2800 } = {}) {
  const host = toastHost();
  if (!host) return;
  const el = document.createElement('div');
  el.className = error ? 'toast is-error' : 'toast';
  el.textContent = message;
  host.appendChild(el);

  const remove = () => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 220);
  };
  setTimeout(remove, duration);
  return remove;
}

/* -------------------------------- 右键菜单 -------------------------------- */

let menuCloser = null;

export function closeMenu() {
  const host = menuHost();
  if (!host) return;
  host.hidden = true;
  host.innerHTML = '';
  if (menuCloser) {
    document.removeEventListener('mousedown', menuCloser, true);
    document.removeEventListener('keydown', menuCloser, true);
    menuCloser = null;
  }
}

/**
 * @param {MouseEvent|{x:number,y:number}} event
 * @param {Array<{label:string,hint?:string,action?:Function,danger?:boolean}|'-'>} items
 */
export function openMenu(event, items) {
  const host = menuHost();
  if (!host) return;

  const rect = event.currentTarget?.getBoundingClientRect?.();
  const x = Number.isFinite(event.clientX) && event.clientX > 0 ? event.clientX : rect ? rect.left : 0;
  const y = Number.isFinite(event.clientY) && event.clientY > 0 ? event.clientY : rect ? rect.bottom : 0;

  closeMenu();
  host.hidden = false;

  const menu = document.createElement('div');
  menu.className = 'menu';

  for (const item of items) {
    if (item === '-') {
      const sep = document.createElement('div');
      sep.className = 'menu-sep';
      menu.appendChild(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.className = item.danger ? 'menu-item is-danger' : 'menu-item';
    btn.innerHTML = `<span>${esc(item.label)}</span>${item.hint ? `<kbd>${esc(item.hint)}</kbd>` : ''}`;
    // 不适用的项（比如已经在第一位时的「移到最前」）置灰，别让人点了没反应
    if (item.disabled) {
      btn.disabled = true;
      btn.classList.add('is-disabled');
      menu.appendChild(btn);
      continue;
    }
    btn.addEventListener('click', () => {
      closeMenu();
      item.action?.();
    });
    menu.appendChild(btn);
  }

  host.appendChild(menu);

  // 先放再看尺寸，贴边时反向展开
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const px = Math.min(x, window.innerWidth - mw - 8);
  const py = Math.min(y, window.innerHeight - mh - 8);
  menu.style.left = `${Math.max(8, px)}px`;
  menu.style.top = `${Math.max(8, py)}px`;

  menuCloser = (e) => {
    if (e.type === 'keydown') {
      if (e.key === 'Escape') closeMenu();
      return;
    }
    if (!menu.contains(e.target)) closeMenu();
  };
  setTimeout(() => {
    document.addEventListener('mousedown', menuCloser, true);
    document.addEventListener('keydown', menuCloser, true);
  }, 0);
}

/* --------------------------------- 模态框 -------------------------------- */

/**
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} [opts.desc]
 * @param {Array<{name:string,label:string,value?:string,placeholder?:string}>} [opts.fields]
 * @param {string} [opts.confirmText]
 * @param {boolean} [opts.danger]
 * @returns {Promise<Record<string,string>|null>} 取消返回 null
 */
export function showModal({
  title,
  desc = '',
  fields = [],
  confirmText = '确定',
  cancelText = '取消',
  danger = false,
}) {
  return new Promise((resolve) => {
    const host = modalHost();
    host.hidden = false;

    const panel = document.createElement('div');
    panel.className = 'modal';
    panel.innerHTML = `
      <h2 class="modal-title">${esc(title)}</h2>
      ${desc ? `<p class="modal-desc">${esc(desc)}</p>` : ''}
      ${fields
        .map(
          (f) => `
        <div class="modal-field">
          <label for="mf-${esc(f.name)}">${esc(f.label)}</label>
          <input class="input" id="mf-${esc(f.name)}" data-field="${esc(f.name)}"
                 value="${esc(f.value ?? '')}" placeholder="${esc(f.placeholder ?? '')}" spellcheck="false">
        </div>`
        )
        .join('')}
      <div class="modal-actions">
        <button class="btn btn-quiet" data-act="cancel">${esc(cancelText)}</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="ok">${esc(confirmText)}</button>
      </div>
    `;

    host.appendChild(panel);

    const finish = (value) => {
      host.hidden = true;
      host.innerHTML = '';
      document.removeEventListener('keydown', onKey, true);
      resolve(value);
    };

    const collect = () => {
      const out = {};
      panel.querySelectorAll('[data-field]').forEach((input) => {
        out[input.dataset.field] = input.value.trim();
      });
      return out;
    };

    const onKey = (e) => {
      if (e.key === 'Escape') finish(null);
      if (e.key === 'Enter') finish(collect());
    };

    panel.querySelector('[data-act="cancel"]').addEventListener('click', () => finish(null));
    panel.querySelector('[data-act="ok"]').addEventListener('click', () => finish(collect()));
    host.addEventListener(
      'mousedown',
      (e) => {
        if (e.target === host) finish(null);
      },
      { once: true }
    );
    document.addEventListener('keydown', onKey, true);

    const first = panel.querySelector('input');
    if (first) {
      first.focus();
      first.select();
    } else {
      panel.querySelector('[data-act="ok"]').focus();
    }
  });
}

/** 纯确认框 */
export function confirmDialog({ title, desc, confirmText = '确定', danger = true }) {
  return showModal({ title, desc, fields: [], confirmText, danger }).then((v) => v !== null);
}
