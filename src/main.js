'use strict';

/**
 * Kubolit — лаунчер Minecraft с поддержкой Ely.by и Microsoft.
 * Главный процесс Electron: окно, IPC, авторизация, загрузчики, запуск игры.
 */

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const os = require('os');
const fsp = require('fs').promises;

const { Store } = require('./core/store');
const elyAuth = require('./core/ely-auth');
const msaAuth = require('./core/msa-auth');
const loaders = require('./core/loaders');
const changelog = require('./core/changelog');
const instances = require('./core/instances');
const { Launcher } = require('./core/launcher');
const {
  fetchManifest,
  loadVersionJsonForId,
  evaluateRules,
  defaultFeatures,
} = require('./core/minecraft');
const { listAvailableJava } = require('./core/java');
const skins = require('./core/skins');
const fs = require('fs');

const OFFLINE_NICK_RE = /^[A-Za-z0-9_]{3,16}$/;
const ALLOWED_LOADERS = new Set(['vanilla', 'fabric', 'quilt', 'forge', 'neoforge']);
const MAX_MEMORY_MB = 65536;

let mainWindow = null;
let store = null;
let launcher = null;
/** Промис первичной инициализации инстансов (перенос старых файлов игры при первом запуске) */
let instancesReady = null;
/** Инстанс, игра которого сейчас подготовлена или запущена */
let activeInstanceId = null;

let javaCache = { at: 0, dir: '', custom: '', items: null };

function baseDir() {
  return store.getSettings().gameDir;
}

/** Версии, у которых уже скачан клиентский jar (`versions/<id>/<id>.jar`). */
async function installedVersionIds() {
  const dir = path.join(baseDir(), 'versions');
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      await fsp.access(path.join(dir, e.name, `${e.name}.jar`));
      out.push(e.name);
    } catch {
      // jar ещё не скачан
    }
  }
  return out;
}

function withInstancesReady(fn) {
  return async (...args) => {
    try {
      if (instancesReady) await instancesReady;
    } catch {
      // ошибка миграции не должна блокировать работу с инстансами
    }
    try {
      return await fn(...args);
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Ошибка' };
    }
  };
}

/** @type {null | {type:string,id:string,name:string,skinUrl:string,accessToken:string,refreshToken:string,expiresAt:number}} */
let account = null;
let skinDataUrl = '';
let skinOwnerId = '';

/** Активный device-code поток входа: { controller, provider: 'ely' | 'msa' } */
let activeDevice = null;

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

/** Причина, по которой смену скина нельзя выполнить для текущего аккаунта ('' — можно). */
function skinAccountError() {
  if (!account || !account.name) return 'Сначала войдите в аккаунт';
  if (account.type === 'offline') return 'Офлайн-аккаунт: смена скина недоступна. Войдите через Microsoft или Ely.by.';
  if (account.type !== 'msa') return 'Ely.by не предоставляет API загрузки скина — смените скин на сайте ely.by/skins.';
  return '';
}

/* ------------------------------------------------------------------ */
/* Аккаунт                                                             */
/* ------------------------------------------------------------------ */

function sanitizeAccount(acc) {
  if (!acc || !acc.name) return null;
  return {
    type: acc.type,
    id: acc.id,
    name: acc.name,
    expiresAt: acc.expiresAt || 0,
    skinDataUrl: acc.type !== 'offline' && skinOwnerId === acc.id ? skinDataUrl : '',
  };
}

async function ensureSkin(acc) {
  if (!acc || !acc.skinUrl) {
    skinOwnerId = '';
    skinDataUrl = '';
    return;
  }
  try {
    const res = await fetch(acc.skinUrl, {
      headers: { 'User-Agent': 'Kubolit/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 3 * 1024 * 1024) throw new Error('некорректный размер скина');
    skinDataUrl = 'data:image/png;base64,' + buf.toString('base64');
    skinOwnerId = acc.id;
  } catch {
    skinDataUrl = '';
    skinOwnerId = '';
  }
}

async function setAccount(acc) {
  account = acc;
  skinDataUrl = '';
  skinOwnerId = '';
  if (acc) {
    store.saveAccount(acc);
    await ensureSkin(acc);
  } else {
    store.clearAccount();
  }
  return sanitizeAccount(account);
}

/** Проверяет срок действия токена и при необходимости обновляет его (Ely.by или Microsoft). */
async function ensureValidAccount() {
  if (!account || !account.name) throw new Error('Сначала войдите в аккаунт');
  if (account.type === 'offline') return account;

  if (account.expiresAt && Date.now() > account.expiresAt - 60000) {
    try {
      if (account.type === 'msa') {
        account = await msaAuth.refreshAccount(account);
      } else {
        const token = await elyAuth.refreshAccessToken(account.refreshToken);
        account = {
          ...account,
          accessToken: token.access_token,
          refreshToken: token.refresh_token || account.refreshToken,
          expiresAt: Date.now() + (Number(token.expires_in) || 3600) * 1000,
        };
      }
      store.saveAccount(account);
      send('auth:changed', { account: sanitizeAccount(account) });
    } catch {
      const label = account.type === 'msa' ? 'Microsoft' : 'Ely.by';
      await setAccount(null);
      send('auth:changed', { account: null });
      throw new Error(`Сессия ${label} истекла — войдите в аккаунт снова`);
    }
  }
  return account;
}

function cancelDeviceFlow() {
  if (activeDevice) {
    try {
      activeDevice.controller.abort();
    } catch {
      // ignore
    }
    activeDevice = null;
  }
}

/* ------------------------------------------------------------------ */
/* Вход через Ely.by / Microsoft (OAuth2 Device Code)                  */
/* ------------------------------------------------------------------ */

function beginDeviceFlow(provider) {
  cancelDeviceFlow();
  const controller = new AbortController();
  activeDevice = { controller, provider };

  const auth = provider === 'msa' ? msaAuth : elyAuth;
  const eventName = (suffix) => `auth:${provider}:${suffix}`;

  (async () => {
    try {
      const device = await auth.requestDeviceCode();
      if (controller.signal.aborted) return;

      send(eventName('device'), {
        provider,
        userCode: device.userCode,
        verificationUri: device.verificationUri,
        verificationUriComplete: device.verificationUriComplete || device.verificationUri,
        expiresIn: device.expiresIn,
      });
      shell.openExternal(device.verificationUriComplete || device.verificationUri).catch(() => {});

      const token = await auth.pollDeviceToken(device, { signal: controller.signal });

      let acc;
      if (provider === 'msa') {
        const result = await msaAuth.completeLogin(token.access_token);
        acc = msaAuth.toAccount(token, result);
      } else {
        const profile = await elyAuth.fetchProfile(token.access_token);
        acc = elyAuth.toAccount(token, profile);
      }

      const sanitized = await setAccount(acc);
      if (activeDevice && activeDevice.controller === controller) activeDevice = null;
      send(eventName('done'), { account: sanitized });
    } catch (err) {
      if (activeDevice && activeDevice.controller === controller) activeDevice = null;
      if (err && err.code === 'ABORTED') return;
      send(eventName('error'), { message: (err && err.message) || 'Ошибка входа' });
    }
  })();

  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
  }));

  ipcMain.handle('window:minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });
  ipcMain.handle('window:close', () => {
    if (mainWindow) mainWindow.close();
  });

  ipcMain.handle('versions:list', async () => {
    try {
      const settings = store.getSettings();
      const manifest = await fetchManifest(settings.gameDir);
      const versions = (manifest.versions || [])
        .filter((v) => v && v.id)
        .map((v) => ({ id: v.id, type: v.type, releaseTime: v.releaseTime }));
      const installed = await installedVersionIds();
      return { ok: true, versions, latest: manifest.latest || null, installed };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось получить список версий' };
    }
  });

  ipcMain.handle('versions:installed', async () => {
    try {
      return { ok: true, installed: await installedVersionIds() };
    } catch (err) {
      return { ok: false, installed: [], error: (err && err.message) || 'Ошибка' };
    }
  });

  ipcMain.handle('versions:details', async (_event, versionId) => {
    const id = String(versionId || '').trim();
    if (!id) return { ok: false, error: 'Версия не выбрана' };
    try {
      const shared = baseDir();
      const manifest = await fetchManifest(shared);
      const entry = (manifest.versions || []).find((v) => v.id === id);
      if (!entry) return { ok: false, error: `Версия «${id}» не найдена в списке` };
      // loadVersionJsonForId скачивает и кэширует только JSON описания версии (без клиентского jar)
      const json = await loadVersionJsonForId(shared, id, manifest);
      if (!json) return { ok: false, error: 'Не удалось загрузить описание версии' };
      const features = defaultFeatures(true);
      let libraries = 0;
      let librariesSize = 0;
      for (const lib of json.libraries || []) {
        if (!lib) continue;
        if (lib.rules && !evaluateRules(lib.rules, features)) continue;
        const art = lib.downloads && lib.downloads.artifact;
        if (art && Number(art.size) > 0) {
          libraries += 1;
          librariesSize += Number(art.size);
        } else if (lib.name && !lib.natives) {
          libraries += 1;
        }
      }
      const clientSize = json.downloads && json.downloads.client ? Number(json.downloads.client.size) || 0 : 0;
      const assetsSize = json.assetIndex ? Number(json.assetIndex.totalSize) || 0 : 0;
      let installed = false;
      try {
        await fsp.access(path.join(shared, 'versions', id, `${id}.jar`));
        installed = true;
      } catch {
        installed = false;
      }
      return {
        ok: true,
        details: {
          id,
          type: entry.type || json.type || '',
          releaseTime: entry.releaseTime || json.releaseTime || '',
          javaMajor: json.javaVersion && Number(json.javaVersion.majorVersion) ? Number(json.javaVersion.majorVersion) : null,
          javaComponent: json.javaVersion && json.javaVersion.component ? String(json.javaVersion.component) : '',
          clientSize,
          libraries,
          librariesSize,
          assetsSize,
          assetIndexId: json.assetIndex && json.assetIndex.id ? String(json.assetIndex.id) : '',
          totalSize: clientSize + librariesSize + assetsSize,
          installed,
        },
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Не удалось получить сведения о версии' };
    }
  });

  ipcMain.handle('java:available', async () => {
    try {
      const s = store.getSettings();
      const now = Date.now();
      const custom = s.javaPath || '';
      if (javaCache.items && javaCache.dir === s.gameDir && javaCache.custom === custom && now - javaCache.at < 5 * 60 * 1000) {
        return { ok: true, items: javaCache.items.map(({ major, source }) => ({ major, source })) };
      }
      const list = await listAvailableJava(s.gameDir, custom);
      javaCache = { at: now, dir: s.gameDir, custom, items: list };
      return { ok: true, items: list.map(({ major, source }) => ({ major, source })) };
    } catch (err) {
      return { ok: false, items: [], error: (err && err.message) || 'Ошибка' };
    }
  });

  ipcMain.handle('loaders:list', async (_event, mcVersion) => {
    try {
      const data = await loaders.listLoaders(String(mcVersion || ''));
      return { ok: true, ...data };
    } catch (err) {
      return { ok: false, error: err.message, fabric: [], quilt: [], forge: [], neoforge: [] };
    }
  });

  ipcMain.handle('changelog:get', async (_event, versionId) => {
    const id = String(versionId || '').trim();
    if (!id) return { ok: false, error: 'Версия не выбрана' };
    try {
      return await changelog.getChangelog(id, { cacheDir: path.join(app.getPath('userData'), 'changelog') });
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Не удалось загрузить описание изменений' };
    }
  });

  ipcMain.handle('auth:state', async () => {
    if (account && account.type !== 'offline' && skinOwnerId !== account.id) {
      await ensureSkin(account);
    }
    return {
      account: sanitizeAccount(account),
      settings: store.getSettings(),
      running: launcher.isRunning,
    };
  });

  ipcMain.handle('auth:ely:start', () => beginDeviceFlow('ely'));
  ipcMain.handle('auth:msa:start', () => beginDeviceFlow('msa'));
  ipcMain.handle('auth:ely:cancel', () => {
    cancelDeviceFlow();
    return { ok: true };
  });
  ipcMain.handle('auth:msa:cancel', () => {
    cancelDeviceFlow();
    return { ok: true };
  });

  ipcMain.handle('auth:offline', async (_event, rawName) => {
    const name = String(rawName || '').trim();
    if (!OFFLINE_NICK_RE.test(name)) {
      return { ok: false, error: 'Никнейм: 3–16 символов, латинские буквы, цифры и «_»' };
    }
    cancelDeviceFlow();
    const sanitized = await setAccount(elyAuth.offlineAccount(name));
    send('auth:changed', { account: sanitized });
    return { ok: true, account: sanitized };
  });

  ipcMain.handle('auth:logout', async () => {
    cancelDeviceFlow();
    await setAccount(null);
    send('auth:changed', { account: null });
    return { ok: true };
  });

  /* ---------------- Скин ---------------- */

  ipcMain.handle('skin:pick', async () => {
    if (!mainWindow) return { ok: false, error: 'Окно недоступно' };
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите скин Minecraft (PNG 64×64)',
      properties: ['openFile'],
      filters: [{ name: 'Скин Minecraft (PNG)', extensions: ['png'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { canceled: true };
    const filePath = res.filePaths[0];
    try {
      const buf = await fsp.readFile(filePath);
      const check = skins.inspectSkin(buf);
      if (!check.ok) return { ok: false, error: check.error };
      return {
        ok: true,
        path: filePath,
        name: path.basename(filePath),
        size: buf.length,
        width: check.width,
        height: check.height,
        dataUrl: 'data:image/png;base64,' + buf.toString('base64'),
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Не удалось прочитать файл' };
    }
  });

  ipcMain.handle('skin:upload', async (_event, payload) => {
    try {
      const reason = skinAccountError();
      if (reason) return { ok: false, error: reason };
      const data = payload && typeof payload === 'object' ? payload : {};
      const filePath = String(data.path || '');
      if (!filePath) return { ok: false, error: 'Файл скина не выбран' };
      let buf;
      try {
        buf = await fsp.readFile(filePath);
      } catch {
        return { ok: false, error: 'Не удалось прочитать файл скина' };
      }
      const check = skins.inspectSkin(buf);
      if (!check.ok) return { ok: false, error: check.error };
      const model = data.model === 'slim' ? 'slim' : 'classic';
      const acc = await ensureValidAccount();
      const result = await skins.uploadMsaSkin(acc.accessToken, buf, model);
      if (!result.ok) return { ok: false, error: result.error || 'Не удалось загрузить скин' };
      // Сразу показываем загруженный файл; URL из профиля сохраняем для следующих запусков
      if (result.skinUrl) account.skinUrl = result.skinUrl;
      skinDataUrl = 'data:image/png;base64,' + buf.toString('base64');
      skinOwnerId = account.id;
      store.saveAccount(account);
      const sanitized = sanitizeAccount(account);
      send('auth:changed', { account: sanitized });
      return { ok: true, account: sanitized };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Не удалось загрузить скин' };
    }
  });

  ipcMain.handle('skin:reset', async () => {
    try {
      const reason = skinAccountError();
      if (reason) return { ok: false, error: reason };
      const acc = await ensureValidAccount();
      const result = await skins.resetMsaSkin(acc.accessToken);
      if (!result.ok) return { ok: false, error: result.error || 'Не удалось сбросить скин' };
      account.skinUrl = result.skinUrl || '';
      skinDataUrl = '';
      skinOwnerId = '';
      store.saveAccount(account);
      const sanitized = sanitizeAccount(account);
      send('auth:changed', { account: sanitized });
      return { ok: true, account: sanitized };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Не удалось сбросить скин' };
    }
  });

  ipcMain.handle('settings:set', (_event, patch) => {
    const allowed = {};
    if (patch && typeof patch === 'object') {
      if (typeof patch.gameDir === 'string' && patch.gameDir.trim()) allowed.gameDir = patch.gameDir;
      if (Number.isFinite(Number(patch.memoryMb))) {
        allowed.memoryMb = Math.max(256, Math.min(65536, Math.round(Number(patch.memoryMb) / 128) * 128));
      }
      if (typeof patch.javaPath === 'string') allowed.javaPath = patch.javaPath;
      if (typeof patch.lastVersion === 'string') allowed.lastVersion = patch.lastVersion;
      if (typeof patch.loader === 'string' && ALLOWED_LOADERS.has(patch.loader)) allowed.loader = patch.loader;
      if (typeof patch.loaderVersion === 'string') allowed.loaderVersion = patch.loaderVersion;
    }
    if (allowed.javaPath !== undefined || allowed.gameDir !== undefined) javaCache.at = 0;
    return store.setSettings(allowed);
  });

  ipcMain.handle('dialog:pickDir', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Папка игры',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return null;
    return { path: res.filePaths[0] };
  });

  ipcMain.handle('dialog:pickJava', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите java.exe',
      properties: ['openFile'],
      filters: [{ name: 'Java', extensions: ['exe'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return null;
    return { path: res.filePaths[0] };
  });

  ipcMain.handle('shell:open', async (_event, url) => {
    const value = String(url || '');
    if (!/^https:\/\//i.test(value)) return { ok: false };
    await shell.openExternal(value).catch(() => {});
    return { ok: true };
  });

  ipcMain.handle('folder:openGameDir', async () => {
    const settings = store.getSettings();
    const err = await shell.openPath(settings.gameDir).catch((e) => String(e));
    return { ok: !err, error: err || undefined };
  });

  /* ---------------- Инстансы ---------------- */

  ipcMain.handle(
    'instances:list',
    withInstancesReady(async () => {
      const list = await instances.listInstances(baseDir());
      return { ok: true, instances: list, running: activeInstanceId };
    })
  );

  ipcMain.handle(
    'instances:create',
    withInstancesReady(async (_event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : {};
      const loader = ALLOWED_LOADERS.has(data.loader) ? data.loader : 'vanilla';
      const inst = await instances.createInstance(baseDir(), {
        name: data.name,
        mcVersion: data.mcVersion,
        loader,
        loaderVersion: loader === 'vanilla' ? '' : String(data.loaderVersion || '').trim(),
      });
      return { ok: true, instance: inst };
    })
  );

  ipcMain.handle(
    'instances:update',
    withInstancesReady(async (_event, id, patch) => {
      const safeId = String(id || '');
      const p = patch && typeof patch === 'object' ? patch : {};
      if (p.name !== undefined && (activeInstanceId === safeId || launcher.preparing)) {
        return { ok: false, error: 'Нельзя переименовать инстанс, пока игра запущена' };
      }
      const allowed = {};
      if (p.name !== undefined) allowed.name = String(p.name || '');
      if (p.memoryMb !== undefined) allowed.memoryMb = Number(p.memoryMb) || 0;
      if (p.javaPath !== undefined) allowed.javaPath = String(p.javaPath || '');
      if (p.notes !== undefined) allowed.notes = String(p.notes || '');
      const inst = await instances.updateInstance(baseDir(), safeId, allowed);
      return { ok: true, instance: inst };
    })
  );

  ipcMain.handle(
    'instances:delete',
    withInstancesReady(async (_event, id) => {
      const safeId = String(id || '');
      if (safeId === activeInstanceId || launcher.preparing) {
        return { ok: false, error: 'Нельзя удалить инстанс, пока игра запущена или готовится к запуску' };
      }
      await instances.deleteInstance(baseDir(), safeId);
      return { ok: true };
    })
  );

  ipcMain.handle(
    'folder:openInstance',
    withInstancesReady(async (_event, id) => {
      const inst = await instances.readInstance(baseDir(), String(id || ''));
      if (!inst) return { ok: false, error: 'Инстанс не найден' };
      await fsp.mkdir(inst.gameDir, { recursive: true });
      const err = await shell.openPath(inst.gameDir).catch((e) => String(e));
      return { ok: !err, error: err || undefined };
    })
  );

  /* ---------------- Моды ---------------- */

  ipcMain.handle(
    'mods:list',
    withInstancesReady(async (_event, id) => {
      const mods = await instances.listMods(baseDir(), String(id || ''));
      return { ok: true, mods };
    })
  );

  ipcMain.handle(
    'mods:setEnabled',
    withInstancesReady(async (_event, id, file, enabled) => {
      await instances.setModEnabled(baseDir(), String(id || ''), String(file || ''), Boolean(enabled));
      return { ok: true, mods: await instances.listMods(baseDir(), String(id || '')) };
    })
  );

  ipcMain.handle(
    'mods:delete',
    withInstancesReady(async (_event, id, file) => {
      await instances.deleteMod(baseDir(), String(id || ''), String(file || ''));
      return { ok: true, mods: await instances.listMods(baseDir(), String(id || '')) };
    })
  );

  ipcMain.handle(
    'mods:add',
    withInstancesReady(async (_event, id) => {
      if (!mainWindow) return { ok: false, error: 'Окно недоступно' };
      const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Добавить моды',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Моды Minecraft', extensions: ['jar', 'zip'] }],
      });
      if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: true, canceled: true };
      const result = await instances.addMods(baseDir(), String(id || ''), res.filePaths);
      return { ok: true, added: result.added, skipped: result.skipped, mods: await instances.listMods(baseDir(), String(id || '')) };
    })
  );

  /* ---------------- Миры ---------------- */

  ipcMain.handle(
    'worlds:list',
    withInstancesReady(async (_event, id) => {
      const worlds = await instances.listWorlds(baseDir(), String(id || ''));
      return { ok: true, worlds };
    })
  );

  ipcMain.handle(
    'worlds:delete',
    withInstancesReady(async (_event, id, folder) => {
      await instances.deleteWorld(baseDir(), String(id || ''), String(folder || ''));
      return { ok: true, worlds: await instances.listWorlds(baseDir(), String(id || '')) };
    })
  );

  ipcMain.handle('launch:start', async (_event, payload) => {
    try {
      if (launcher.isRunning) return { ok: false, error: 'Игра уже запущена' };
      if (launcher.preparing) return { ok: false, error: 'Запуск уже выполняется' };

      const data = payload && typeof payload === 'object' ? payload : {};
      const instanceId = String(data.instanceId || '').trim();
      if (!instanceId) return { ok: false, error: 'Инстанс не выбран' };
      if (instancesReady) await instancesReady.catch(() => null);

      const acc = await ensureValidAccount();
      activeInstanceId = instanceId;
      try {
        await launcher.launch({ instanceId, account: acc });
      } catch (err) {
        activeInstanceId = null;
        throw err;
      }
      return { ok: true };
    } catch (err) {
      const message = (err && err.message) || 'Не удалось запустить игру';
      send('launch:error', { message });
      return { ok: false, error: message };
    }
  });
}

/* ------------------------------------------------------------------ */
/* Окно                                                                */
/* ------------------------------------------------------------------ */

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1020,
    height: 680,
    minWidth: 820,
    minHeight: 560,
    frame: false,
    show: false,
    backgroundColor: '#0b0d10',
    title: 'Kubolit',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.setMenu(null);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/* ------------------------------------------------------------------ */
/* Жизненный цикл                                                      */
/* ------------------------------------------------------------------ */

// Портативный режим: можно указать собственную папку данных (настройки, аккаунт, игра).
// Старое имя переменной (MINIMAL_LAUNCHER_USER_DATA) поддерживается для совместимости.
const userDataOverride = process.env.KUBOLIT_USER_DATA || process.env.MINIMAL_LAUNCHER_USER_DATA;
if (userDataOverride) {
  app.setPath('userData', path.resolve(userDataOverride));
}

/**
 * Однократный перенос данных из прежней папки «Minimal Launcher» в «Kubolit»:
 * настройки, аккаунт и кэш «Что нового» копируются, папка game (библиотеки, версии, инстансы — часто гигабайты)
 * переносится переименованием; при переносе game путь gameDir в settings.json переписывается на новую папку.
 * Старые файлы не удаляются. Chromium-кэш (Cache, GPUCache и т.п.) уже создан в новой папке и не копируется.
 */
function migrateLegacyUserData() {
  if (userDataOverride) return;
  try {
    const current = app.getPath('userData');
    const legacy = path.join(app.getPath('appData'), 'Minimal Launcher');
    if (current.toLowerCase() === legacy.toLowerCase()) return;
    if (!fs.existsSync(legacy)) return;
    // Данные лаунчера в новой папке уже есть — ничего не трогаем
    const dataMarkers = ['settings.json', 'account.json', 'game', 'changelog'];
    if (dataMarkers.some((name) => fs.existsSync(path.join(current, name)))) return;
    fs.mkdirSync(current, { recursive: true });

    for (const name of ['settings.json', 'account.json', 'changelog']) {
      const src = path.join(legacy, name);
      if (!fs.existsSync(src)) continue;
      try {
        fs.cpSync(src, path.join(current, name), { recursive: true, force: false, errorOnExist: false });
      } catch {
        // отдельный файл не скопировался — остальные всё равно пробуем
      }
    }

    const legacyGame = path.join(legacy, 'game');
    const currentGame = path.join(current, 'game');
    if (!fs.existsSync(legacyGame)) return;
    try {
      fs.renameSync(legacyGame, currentGame);
    } catch {
      // не удалось перенести (например, файлы заняты) — оставляем game на месте и не трогаем gameDir
      return;
    }
    // settings.json скопирован со старым путём к game — перенаправляем на новую папку
    try {
      const settingsPath = path.join(current, 'settings.json');
      const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw.gameDir === 'string' && raw.gameDir.toLowerCase() === legacyGame.toLowerCase()) {
        raw.gameDir = currentGame;
        fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), 'utf8');
      }
    } catch {
      // settings.json не прочитан — лаунчер при необходимости создаст новый
    }
  } catch {
    // миграция не критична — лаунчер запустится с чистыми данными
  }
}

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

  app.whenReady().then(async () => {
    app.setAppUserModelId('ru.kubolit.launcher');
    migrateLegacyUserData();
    store = new Store(app.getPath('userData'));
    account = store.loadAccount();

    launcher = new Launcher({ store, appVersion: app.getVersion() });
    launcher.on('progress', (p) => send('launch:progress', p));
    launcher.on('log', (message) => send('launch:log', String(message)));
    launcher.on('started', (info) => {
      activeInstanceId = (info && info.instanceId) || activeInstanceId;
      send('launch:started', info);
      send('instances:changed', { reason: 'started', instanceId: activeInstanceId });
    });
    launcher.on('exit', (info) => {
      activeInstanceId = null;
      send('launch:exited', info);
      send('instances:changed', { reason: 'exited', instanceId: (info && info.instanceId) || null });
    });

    instancesReady = instances
      .ensureDefaultInstance(store.getSettings().gameDir, store.getSettings())
      .catch(() => null);

    registerIpc();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    cancelDeviceFlow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
