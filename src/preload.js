'use strict';

/**
 * Безопасный мост между окном и главным процессом.
 * Доступны только перечисленные каналы.
 */

const { contextBridge, ipcRenderer } = require('electron');

const INVOKE_CHANNELS = new Set([
  'app:info',
  'window:minimize',
  'window:close',
  'versions:list',
  'versions:installed',
  'versions:details',
  'java:available',
  'loaders:list',
  'changelog:get',
  'auth:state',
  'auth:ely:start',
  'auth:ely:cancel',
  'auth:msa:start',
  'auth:msa:cancel',
  'auth:offline',
  'auth:logout',
  'skin:pick',
  'skin:upload',
  'skin:reset',
  'settings:set',
  'dialog:pickDir',
  'dialog:pickJava',
  'shell:open',
  'folder:openGameDir',
  'folder:openInstance',
  'instances:list',
  'instances:create',
  'instances:update',
  'instances:delete',
  'mods:list',
  'mods:setEnabled',
  'mods:delete',
  'mods:add',
  'worlds:list',
  'worlds:delete',
  'launch:start',
]);

const EVENT_CHANNELS = new Set([
  'auth:ely:device',
  'auth:ely:done',
  'auth:ely:error',
  'auth:msa:device',
  'auth:msa:done',
  'auth:msa:error',
  'auth:changed',
  'launch:progress',
  'launch:log',
  'launch:started',
  'launch:exited',
  'launch:error',
  'instances:changed',
]);

contextBridge.exposeInMainWorld('api', {
  invoke(channel, ...args) {
    if (!INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error('Неизвестный канал: ' + channel));
    }
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel, callback) {
    if (!EVENT_CHANNELS.has(channel) || typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
