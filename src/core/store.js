'use strict';

/**
 * Хранение настроек и аккаунта в папке пользователя (app.getPath('userData')).
 * Токены Ely.by шифруются средствами ОС (safeStorage / DPAPI на Windows), если доступно.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { safeStorage } = require('electron');

function defaultMemoryMb() {
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  const quarter = Math.floor(totalMb / 4 / 256) * 256;
  return Math.min(8192, Math.max(1024, quarter));
}

class Store {
  constructor(userDataDir) {
    this.dir = userDataDir;
    this.settingsFile = path.join(userDataDir, 'settings.json');
    this.accountFile = path.join(userDataDir, 'account.json');
    fs.mkdirSync(userDataDir, { recursive: true });
    this.settings = this.loadSettings();
  }

  defaults() {
    return {
      gameDir: path.join(this.dir, 'game'),
      memoryMb: defaultMemoryMb(),
      javaPath: '',
      lastVersion: '',
    };
  }

  loadSettings() {
    const defaults = this.defaults();
    try {
      const raw = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8').replace(/^\uFEFF/, ''));
      const merged = { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
      if (typeof merged.gameDir !== 'string' || !merged.gameDir.trim()) merged.gameDir = defaults.gameDir;
      if (!Number.isFinite(Number(merged.memoryMb))) merged.memoryMb = defaults.memoryMb;
      return merged;
    } catch {
      return defaults;
    }
  }

  getSettings() {
    return { ...this.settings };
  }

  setSettings(patch) {
    this.settings = { ...this.settings, ...(patch || {}) };
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2), 'utf8');
    } catch {
      // настройки останутся в памяти до следующего запуска
    }
    return this.getSettings();
  }

  saveAccount(account) {
    try {
      const data = { ...account };
      delete data.skinDataUrl;
      if (safeStorage.isEncryptionAvailable()) {
        let encrypted = false;
        for (const key of ['accessToken', 'refreshToken']) {
          if (data[key]) {
            data[key] = safeStorage.encryptString(String(data[key])).toString('base64');
            encrypted = true;
          }
        }
        if (encrypted) data._enc = true;
      }
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.accountFile, JSON.stringify(data, null, 2), 'utf8');
    } catch {
      // игнорируем ошибки записи
    }
  }

  loadAccount() {
    try {
      const data = JSON.parse(fs.readFileSync(this.accountFile, 'utf8').replace(/^\uFEFF/, ''));
      if (!data || typeof data !== 'object' || !data.name || !data.type) return null;
      if (data._enc) {
        for (const key of ['accessToken', 'refreshToken']) {
          if (data[key]) {
            try {
              data[key] = safeStorage.decryptString(Buffer.from(data[key], 'base64'));
            } catch {
              data[key] = '';
            }
          }
        }
        delete data._enc;
      }
      return data;
    } catch {
      return null;
    }
  }

  clearAccount() {
    try {
      fs.rmSync(this.accountFile, { force: true });
    } catch {
      // ignore
    }
  }
}

module.exports = { Store };
