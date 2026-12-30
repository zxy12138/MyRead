/** 翻译任务由主进程持有。界面只接收当前书、当前章节和当前原文对应的结果。 */
import { toast, openMenu, confirmDialog } from './ui.js';
import * as bt from './browse-translate.js';
import { clearManual } from './manual-translate.js';

export function createTranslator(app, reader) {
  const btn = document.getElementById('btn-translate');
  const menuBtn = document.getElementById('btn-translate-menu');
  const api = window.myread.translate;
  let running = false;
  let stopping = false;
  let clearing = false;
  let rejoined = false;
  let total = 0;
  let completed = 0;

  function setButton(state, label) {
    btn.disabled = state === 'disabled' || stopping;
    btn.textContent = label;
    btn.dataset.state = state;
    btn.classList.toggle('is-busy', state === 'busy');
    if (menuBtn) menuBtn.disabled = state !== 'idle';
    btn.title = state === 'busy' ? '点击停止，已完成的段落会保留' : '只补译缺少的段落';
  }

  function resetButton() {
    if (!running && !clearing) setButton(reader.ready ? 'idle' : 'disabled', '翻译本章');
  }

  function showProgress() {
    if (stopping) return;
    const progress = total ? ` ${Math.min(completed, total)}/${total}` : '';
    setButton('busy', `翻译中${progress} · 停止`);
  }

  function finish() {
    running = stopping = false;
    reader.clearPending();
    reader.refreshTranslateBadge();
    resetButton();
  }

  function failed(message) {
    finish();
    app.thinking?.setStatus('翻译失败', false);
    toast(message || '翻译失败', { error: true, duration: 7000 });
  }

  api.onEvent((ev) => {
    const book = reader.book;
    const index = reader.chapterIndex;
    if (!book || !ev || ev.key !== `${book.id}:${index}` || ev.href !== book.chapters[index]?.href) return;
    if (!reader.ready || clearing) return;
    switch (ev.type) {
      case 'start':
        running = true;
        total = ev.todo;
        completed = 0;
        showProgress();
        break;
      case 'seg': {
        const seg = reader.segments()[ev.i];
        if (!seg || seg.text !== ev.source) break;
        reader.applySegment(ev.i, ev.text, ev.partial ? 'partial' : 'done');
        if (ev.complete && !ev.cached) {
          completed++;
          showProgress();
        }
        break;
      }
      case 'reasoning':
        if (!app.state.config?.llm?.showReasoning) break;
        if (ev.text) app.thinking?.reset(ev.text);
        app.thinking?.setStatus(`思考中… ${ev.text?.length || 0} 字`, true);
        break;
      case 'split':
      case 'boost':
        app.thinking?.setStatus('输出被截断，正在补译剩余内容…', true);
        break;
      case 'progress':
        completed = ev.translated;
        total = ev.total;
        showProgress();
        reader.refreshTranslateBadge();
        break;
      case 'done': {
        finish();
        const local = app.state.books.find((b) => b.id === book.id);
        if (local) local.translatedCount = ev.translatedCount;
        const summary = ev.saveError ? '保存失败，请先复制本页新译文' :
          ev.canceled ? `已停止，保留本次完成的 ${ev.saved || 0} 段` :
          ev.nothingToDo ? '这一章已经全部译好了' :
          ev.failed ? `本次已保存 ${ev.saved} 段，${ev.failed} 段未完成` :
          `本次已保存 ${ev.saved} 段译文`;
        app.thinking?.setStatus(summary, false);
        const error = ev.saveError || (!ev.canceled && ev.errors?.[0]);
        toast(error ? `${summary}。${error}` : summary, {
          error: Boolean(error), duration: error ? 9000 : 3000,
        });
        // 中途切模式或回到本章可能错过部分事件，以完整落盘结果补齐。
        if (rejoined && !ev.saveError) reader.restoreTranslations();
        rejoined = false;
        break;
      }
      case 'error':
        failed(ev.error);
        break;
    }
  });

  async function clearPage({ silent = false } = {}) {
    if (!reader.ready || !reader.book || running || clearing) return false;
    const token = reader.loadToken;
    const bookId = reader.book.id;
    const index = reader.chapterIndex;
    const href = reader.book.chapters[index].href;
    if (!silent) {
      const ok = await confirmDialog({
        title: '清空本页译文？',
        desc: '这会删除本页的自动译文和手动划译。只想补齐缺段时，点「翻译本章」即可。',
        confirmText: '清空译文',
      });
      if (!ok || token !== reader.loadToken || running || clearing) return false;
    }
    clearing = true;
    reader.invalidateFill();
    setButton('disabled', '正在清空…');
    try {
      await api.clear(bookId, index, href);
      await api.manual.clear(bookId, href);
      if (token !== reader.loadToken) return true;
      if (reader.mode === 'browse') {
        const doc = reader.frameDoc();
        clearManual(doc);
        doc.querySelectorAll('[data-myread-tr]').forEach((tr) => {
          tr.textContent = '';
          tr.dataset.state = 'empty';
        });
        doc.querySelectorAll('[data-myread-src]').forEach((el) => el.setAttribute('data-myread-untranslated', '1'));
      } else {
        reader.refreshTranslationSlots();
      }
      reader.refreshTranslateBadge();
      app.library?.refresh?.().catch(() => {});
      if (!silent) toast('本页译文已清空');
      return true;
    } catch (err) {
      toast(`清空失败：${err.message}`, { error: true });
      return false;
    } finally {
      if (token === reader.loadToken) {
        clearing = false;
        resetButton();
      }
    }
  }

  async function translate(force = false) {
    if (!reader.book || !reader.ready || clearing || stopping) return;
    const token = reader.loadToken;
    const bookId = reader.book.id;
    const chapterIndex = reader.chapterIndex;
    const href = reader.book.chapters[chapterIndex].href;
    if (running) {
      if (force) return;
      stopping = true;
      setButton('busy', '正在停止…');
      try {
        await api.cancel(bookId, chapterIndex);
        if (token === reader.loadToken && stopping) finish();
      } catch (err) {
        if (token === reader.loadToken) failed(err.message);
      }
      return;
    }
    let segments;
    try {
      segments = reader.prepareForTranslation();
    } catch (err) {
      failed('重新识别正文失败：' + err.message);
      return;
    }
    if (!segments.some((s) => s.text.trim())) {
      toast('这一章没找到可翻译的段落', { error: true });
      return;
    }
    reader.invalidateFill();
    running = true;
    rejoined = false;
    total = completed = 0;
    setButton('busy', '准备中…');
    if (app.state.config?.llm?.showReasoning) {
      app.thinking?.reset('');
      app.thinking?.setStatus('准备中…', true);
    }
    const doc = reader.mode === 'browse' ? reader.frameDoc() : null;
    if (doc) for (const s of segments) if (s.text.trim()) bt.markPending(doc, s.i);
    try {
      await api.chapter({ bookId, chapterIndex, href, segments, force });
    } catch (err) {
      if (token === reader.loadToken && running) failed(err.message);
    }
  }

  // 重译仅替换成功返回的段，不提前清空旧译文或划译。
  const retranslate = () => translate(true);

  function openTranslateMenu(e) {
    if (running || !reader.ready || clearing) return;
    openMenu(e, [
      { label: '继续翻译（只补没译的）', hint: '默认', action: () => translate() },
      { label: '重新翻译本页（保留失败段的旧译文）', hint: 'Ctrl+Shift+R', action: retranslate },
      '-',
      { label: '清空本页译文', danger: true, action: () => clearPage() },
    ]);
  }

  menuBtn?.addEventListener('click', openTranslateMenu);
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openTranslateMenu(e);
  });
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'r')) return;
    if (app.state.view !== 'reader' || !reader.book) return;
    e.preventDefault();
    retranslate();
  });

  return {
    translate, retranslate, clearPage, resetButton,
    onChapterChange() {
      running = stopping = clearing = rejoined = false;
      total = completed = 0;
      resetButton();
    },
    onPageReady(status) {
      if (status?.unmatched && !status.running) {
        toast('部分旧译文与当前原文不匹配，已显示原文。点「翻译本章」可补齐，旧文件会先备份。', { duration: 6500 });
      }
      if (status?.running) {
        running = rejoined = true;
        total = status.todo || 0;
        showProgress();
      } else {
        resetButton();
      }
    },
    get running() { return running; },
  };
}
