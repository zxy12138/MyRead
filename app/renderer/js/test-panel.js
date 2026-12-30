/**
 * 翻译测试面板。
 *
 * 这个面板只干一件事：**让你看清模型到底回了什么、为什么没译出来**。
 * 所以它把整个过程全摊开 —— 用的提示词、思考过程、原始回复、解析结果、诊断。
 * 不为了好看而省略任何一环。
 */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createTestPanel(app) {
  const src = document.getElementById('test-src');
  const btnRun = document.getElementById('btn-run-test');
  const btnFromChapter = document.getElementById('btn-test-both');
  const out = document.getElementById('test-panel-body');

  let unsubscribe = null;
  let liveBox = null;
  let liveText = '';
  let running = false;

  function ensureStream() {
    if (unsubscribe) return;
    unsubscribe = window.myread.llm.onTestStream((ev) => {
      if (!ev || ev.type !== 'reasoning') return;
      liveText = ev.text || '';
      if (liveBox) {
        liveBox.textContent = liveText;
        liveBox.classList.remove('is-empty');
      }
      app.thinking?.append('');
    });
  }

  function setRunning(on, label) {
    running = on;
    btnRun.disabled = on;
    btnRun.textContent = on ? label || '跑…' : '跑一次';
  }

  /* --------------------------- 渲染 --------------------------- */

  function renderEmpty(msg) {
    out.innerHTML = `<div class="test-empty">${esc(msg)}</div>`;
  }

  function renderNotice(title, detail) {
    out.innerHTML = `
      <div class="diag-block is-bad">
        <div class="diag-head"><span>${esc(title)}</span></div>
        <div class="diag-item">${esc(detail)}</div>
      </div>`;
  }

  function renderResult(res) {
    const parts = [];

    /* 1. 诊断：最重要，放最上面 */
    const ok = res.ok;
    const items = (res.diagnosis || []).map((d) => `<div class="diag-item">${esc(d)}</div>`).join('');
    parts.push(`
      <div class="diag-block ${ok ? 'is-ok' : 'is-bad'}">
        <div class="diag-head">
          <span>${ok ? '✓ 格式对得上，能正常翻译' : '✗ 这次没译成功'}</span>
          <span style="margin-left:auto;font-weight:400;color:var(--text-tertiary);font-size:11px">
            ${res.model || ''} · ${res.ms || 0} ms
          </span>
        </div>
        ${items}
      </div>`);

    /* 2. 模型原样回了什么 */
    parts.push(`
      <div class="kv">
        <span class="kv-key">模型原始回复（解析前）</span>
        <span class="kv-val${res.rawReply ? '' : ' is-empty'}">${esc(res.rawReply || '（空）')}</span>
      </div>`);

    /* 3. 思考过程 */
    if (res.reasoning) {
      parts.push(`
        <div class="kv">
          <span class="kv-key">思考过程</span>
          <span class="kv-val">${esc(res.reasoning)}</span>
        </div>`);
    } else {
      parts.push(`
        <div class="kv">
          <span class="kv-key">思考过程</span>
          <span class="kv-val is-empty">这个模型没返回思考过程（deepseek-chat 本身不返回，换 deepseek-reasoner 试试）</span>
        </div>`);
    }

    /* 4. 解析出的段落 */
    if (res.parsed?.length) {
      const rows = res.parsed.map((p) => `#${p.i}  ${p.text}`).join('\n');
      parts.push(`
        <div class="kv">
          <span class="kv-key">解析出的译文（${res.parsed.length}/${res.segCount} 段）</span>
          <span class="kv-val">${esc(rows)}</span>
        </div>`);
    }

    /* 5. 出错时的错误信息 */
    if (res.error && !res.rawReply) {
      parts.push(`
        <div class="kv">
          <span class="kv-key">错误</span>
          <span class="kv-val">${esc(res.error)}</span>
        </div>`);
    }

    /* 6. 折叠：实际用的提示词 + 发给模型的话 */
    parts.push(`
      <details class="prompt-details">
        <summary>看实际用的系统提示词</summary>
        <span class="kv-val">${esc(res.systemPrompt || '')}</span>
      </details>
      <details class="prompt-details">
        <summary>看发给模型的原文</summary>
        <span class="kv-val">${esc(res.userMessage || '')}</span>
      </details>`);

    out.innerHTML = parts.join('');
  }

  /* --------------------------- 动作 --------------------------- */

  async function run() {
    if (running) return;
    const text = src.value.trim();
    if (!text) {
      app.toast?.('先输入一段原文', { error: true });
      src.focus();
      return;
    }

    ensureStream();
    setRunning(true, '跑…');
    liveText = '';
    // 先摆一个「实时思考」的坑，流式内容往这里写
    out.innerHTML = `
      <div class="diag-block">
        <div class="diag-head"><span>正在请求模型…</span></div>
      </div>
      <div class="kv">
        <span class="kv-key">思考过程（实时）</span>
        <span class="kv-val is-empty" id="live-reasoning">等待中…</span>
      </div>`;
    liveBox = document.getElementById('live-reasoning');

    app.thinking?.reset('');
    app.thinking?.setStatus('翻译测试中…', true);

    try {
      const res = await window.myread.llm.translateTest({ text });
      liveBox = null;
      renderResult(res);
      if (res.reasoning) {
        app.thinking?.reset(res.reasoning);
        app.thinking?.setStatus(`收到 ${res.reasoning.length} 字思考过程`, false);
      } else {
        app.thinking?.setStatus('这次没有思考过程', false);
      }
    } catch (err) {
      liveBox = null;
      renderNotice('请求失败', err.message);
      app.thinking?.setStatus('失败了', false);
    } finally {
      setRunning(false);
    }
  }

  /** 抓当前章节的前几段当测试素材 —— 用真书原文测最有意义 */
  async function fillFromChapter() {
    const book = app.state.book;
    if (!book) {
      app.toast?.('先打开一本书', { error: true });
      return;
    }

    let segs = [];
    if (app.reader?.mode === 'browse') {
      const doc = app.reader.frameDoc?.();
      if (doc) {
        segs = [...doc.querySelectorAll('[data-myread-src]')]
          .sort((a, b) => Number(a.dataset.myreadSrc) - Number(b.dataset.myreadSrc))
          .map((el) => el.textContent.replace(/\s+/g, ' ').trim())
          .filter((t) => t.length >= 2);
      }
    } else {
      segs = (app.reader?.segments?.() || []).map((s) => s.text).filter((t) => t && t.length >= 2);
    }

    if (!segs.length) {
      app.toast?.('这一章没抓到原文段落', { error: true });
      return;
    }

    src.value = segs.slice(0, 3).join('\n\n');
    app.toast?.(`已放入前 ${Math.min(3, segs.length)} 段原文`);
  }

  btnRun.addEventListener('click', run);
  btnFromChapter.addEventListener('click', fillFromChapter);

  // Ctrl+Enter 快捷跑
  src.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      run();
    }
  });

  renderEmpty('粘一段原文进来，或者点「用当前章节原文」，再点「跑一次」。');

  return { run, fillFromChapter };
}
