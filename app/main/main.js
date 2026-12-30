'use strict';
// 主进程入口：窗口、生命周期、启动自愈。

const { app, BrowserWindow, shell } = require('electron');
const path = require('node:path');
const fssync = require('node:fs');

const P = require('./paths');
const store = require('./store');
const fsService = require('./fs-service');
const protocols = require('./protocols');
const { registerIpc, stopTranslations } = require('./ipc');

const isDev = process.argv.includes('--dev');
let mainWindow = null;

/* ------------------------------------------------------------------ *
 * 启动护盾
 * 思路：每次启动前写 pending=true，成功渲染后改成 false。
 * 上次留了 pending → 说明上次没起来 → 这次自动关硬件加速重试。
 * ------------------------------------------------------------------ */

function bootGuardFile() {
  return path.join(app.getPath('userData'), 'boot-guard.json');
}

function inspectBootGuard() {
  try {
    const prev = JSON.parse(fssync.readFileSync(bootGuardFile(), 'utf8'));
    if (prev && prev.pending === true) {
      return { failedBefore: true, attempts: Number(prev.attempts) || 1 };
    }
  } catch {
    /* 首次启动没有这个文件，正常 */
  }
  return { failedBefore: false, attempts: 0 };
}

function markBootPending(attempts) {
  try {
    fssync.mkdirSync(path.dirname(bootGuardFile()), { recursive: true });
    fssync.writeFileSync(bootGuardFile(), JSON.stringify({ pending: true, attempts, at: Date.now() }));
  } catch {
    /* 写不了就算了，不影响启动 */
  }
}

function markBootOk() {
  try {
    fssync.writeFileSync(bootGuardFile(), JSON.stringify({ pending: false, okAt: Date.now() }));
  } catch {
    /* 同上 */
  }
}

/* ------------------------------------------------------------------ *
 * 启动前必须做的事
 * ------------------------------------------------------------------ */

// book:// 的权限声明必须在 ready 之前
protocols.registerSchemes();

P.resolveDataDir();
app.setAppUserModelId('org.myread.desktop');

const guard = inspectBootGuard();
if (guard.failedBefore) {
  console.warn('[boot] 上次启动未完成，本次自动关闭硬件加速');
  app.disableHardwareAcceleration();
}

// 单实例：第二次双击直接聚焦已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

/* ------------------------------------------------------------------ *
 * 窗口
 * ------------------------------------------------------------------ */

function createWindow(config) {
  const w = config.window || {};
  const bounds = {};
  if (Number.isFinite(w.width)) bounds.width = Math.max(1000, w.width);
  if (Number.isFinite(w.height)) bounds.height = Math.max(640, w.height);
  if (Number.isFinite(w.x) && Number.isFinite(w.y)) {
    bounds.x = w.x;
    bounds.y = w.y;
  }

  const win = new BrowserWindow({
    ...bounds,
    minWidth: 1000,
    minHeight: 640,
    frame: false,
    show: false,
    backgroundColor: '#f5f5f7',
    title: 'MyRead',
    icon: P.appIconIco(),
    roundedCorners: true,
    webPreferences: {
      preload: P.preloadFile(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
      devTools: isDev,
    },
  });

  // frameless 窗口下，任务栏/Alt-Tab 显示的名字来自这里
  win.setTitle('MyRead');

  win.loadURL(`app://${protocols.APP_HOST}/index.html`);

  win.once('ready-to-show', () => {
    if (w.maximized) win.maximize();
    win.show();
    markBootOk();
    if (isDev) win.webContents.openDevTools({ mode: 'detach' });
  });

  // 外链一律走系统浏览器，绝不在应用里开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });

  win.on('maximize', () => win.webContents.send('win:max-changed', true));
  win.on('unmaximize', () => win.webContents.send('win:max-changed', false));

  // 先中止模型请求并等已完整的段落落盘，再允许窗口退出。
  let closing = false;
  let flushed = false;
  win.on('close', async (event) => {
    if (flushed) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
    await Promise.allSettled([
      stopTranslations(),
      store.patchConfig({
        window: { width: b.width, height: b.height, x: b.x, y: b.y, maximized: win.isMaximized() },
      }),
    ]);
    flushed = true;
    if (!win.isDestroyed()) win.close();
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  return win;
}

/* ------------------------------------------------------------------ *
 * 启动流程
 * ------------------------------------------------------------------ */

app.whenReady().then(async () => {
  if (!gotLock) return;
  markBootPending(guard.attempts + 1);
  protocols.install();

  // 清掉上次被强杀时留下的 .tmp
  await fsService.cleanupTempFiles(app.getPath('userData'));

  const config = await store.getConfig();
  mainWindow = createWindow(config);

  registerIpc({ getWindow: () => mainWindow });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow(config);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
