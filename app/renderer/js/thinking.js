/**
 * 思考过程面板。
 *
 * 模型吐 reasoning 的时候一段段往这里追加。设计上刻意朴素：
 * 等宽字体、保留换行、可复制 —— 这是给人看「模型在想什么」的，
 * 不需要花哨排版，反而会干扰阅读。
 */

export function createThinking(app) {
  const body = document.getElementById('thinking-body');
  const textEl = document.getElementById('thinking-text');
  const emptyEl = document.getElementById('thinking-empty');
  const statusEl = document.getElementById('thinking-status');
  const autoScroll = document.getElementById('thinking-autoscroll');
  const btnCopy = document.getElementById('btn-thinking-copy');
  const btnClear = document.getElementById('btn-thinking-clear');

  let buffer = '';
  let lastAppendAt = 0;

  /* --------------------------- 内容 --------------------------- */

  function setEmpty(isEmpty) {
    emptyEl.hidden = !isEmpty;
    textEl.hidden = isEmpty;
  }

  function scrollToEnd() {
    if (!autoScroll.checked) return;
    body.scrollTop = body.scrollHeight;
  }

  /** 追加一段思考内容 */
  function append(delta) {
    if (!delta) return;
    buffer += delta;
    textEl.textContent = buffer;
    setEmpty(!buffer);

    // 高频 append 时别每次都强制布局，攒到下一帧
    const now = performance.now();
    if (now - lastAppendAt > 80) {
      lastAppendAt = now;
      scrollToEnd();
    } else {
      requestAnimationFrame(scrollToEnd);
    }
    markDot();
  }

  /** 整段替换（新的请求开始时重置） */
  function reset(initial = '') {
    buffer = initial;
    textEl.textContent = buffer;
    setEmpty(!buffer);
    if (buffer) scrollToEnd();
  }

  function clear() {
    buffer = '';
    textEl.textContent = '';
    setEmpty(true);
    setStatus('空闲');
    clearDot();
  }

  /* --------------------------- 状态 --------------------------- */

  function setStatus(text, live = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle('is-live', live);
  }

  /** 面板不在前台时给标签打个小点，提示有新内容 */
  function markDot() {
    if (app.dock?.activeIn?.('bottom') !== 'thinking') app.dock?.markDot?.('thinking', true);
  }

  function clearDot() {
    app.dock?.markDot?.('thinking', false);
  }

  /* --------------------------- 交互 --------------------------- */

  btnClear.addEventListener('click', clear);

  btnCopy.addEventListener('click', async () => {
    if (!buffer) {
      app.toast?.('还没有内容可复制');
      return;
    }
    try {
      await navigator.clipboard.writeText(buffer);
      app.toast?.('思考过程已复制');
    } catch {
      app.toast?.('复制失败，可以手动选中文字复制', { error: true });
    }
  });

  // 用户手动往上滚了就别再自动跳回底部
  body.addEventListener('scroll', () => {
    const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    if (!atBottom && autoScroll.checked) {
      autoScroll.checked = false;
      app.toast?.('已暂停自动滚动');
    }
  }, { passive: true });

  clear();

  return {
    append,
    reset,
    clear,
    setStatus,
    get text() {
      return buffer;
    },
    get length() {
      return buffer.length;
    },
  };
}
