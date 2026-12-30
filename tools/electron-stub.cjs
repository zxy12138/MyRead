'use strict';
// 测试进程拦截 Electron 导入，离线运行时无需安装桌面运行时。
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

const handlers = new Map();
const protocols = new Map();
module.exports = {
  handlers,
  protocols,
  app: { setPath() {} },
  ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
  protocol: { handle: (scheme, handler) => protocols.set(scheme, handler) },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { shortCircuit: true, url: pathToFileURL(__filename).href };
    }
    return nextResolve(specifier, context);
  },
});
