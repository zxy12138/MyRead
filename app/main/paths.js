'use strict';
// 公开版使用独立数据目录，不扫描其他应用的书库或凭据。
const path = require('node:path');
const fssync = require('node:fs');
const { app } = require('electron');

/** 开发模式下指向 app/，打包后指向 app.asar 内部 */
const appRoot = () => path.join(__dirname, '..');

const softwareDir = () => app.isPackaged ? path.dirname(app.getPath('exe')) : path.resolve(appRoot(), '..');
const dataDir = () => path.join(app.getPath('appData'), 'MyRead-Community');
let resolved;
function resolveDataDir(overrideDir) {
  resolved = overrideDir || dataDir();
  const cache = path.join(resolved, '.cache');
  fssync.mkdirSync(cache, {recursive:true});
  app.setPath('userData', resolved);
  app.setPath('sessionData', cache);
  return resolved;
}
const currentDataDir = () => resolved || dataDir();

/** 书架索引 */
const libraryFile = () => path.join(currentDataDir(), 'library.json');

/** 用户配置（模型、外观、行为） */
const configFile = () => path.join(currentDataDir(), 'config.json');

/** 加密后的 API Key */
const credentialFile = () => path.join(currentDataDir(), 'credentials.bin');

const rendererDir = () => path.join(appRoot(), 'renderer');
const preloadFile = () => path.join(appRoot(), 'preload', 'preload.js');

/** 应用图标：窗口/任务栏用 ico，快捷方式也用同一个 */
const resourcesDir = () => path.join(appRoot(), 'resources');
const appIconIco = () => path.join(resourcesDir(), 'icon.ico');
const appIconPng = () => path.join(resourcesDir(), 'icon.png');

/** 译文在书目录里的可见子目录名（明文，用户要求能直接看到） */
const TRANSLATION_DIR = '译文';

/** 应用私有子目录名（隐藏，放对位校验与术语表） */
const PRIVATE_DIR = '.myread';

module.exports = {
  appRoot,
  softwareDir,
  dataDir,
  currentDataDir,
  resolveDataDir,
  libraryFile,
  configFile,
  credentialFile,
  rendererDir,
  preloadFile,
  resourcesDir,
  appIconIco,
  appIconPng,
  TRANSLATION_DIR,
  PRIVATE_DIR,
};
