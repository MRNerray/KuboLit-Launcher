'use strict';

/**
 * Поиск и автоматическая установка Java (JRE) нужной мажорной версии.
 * 1. Путь из настроек (если задан пользователем).
 * 2. Скачанная ранее среда в <gameDir>/runtimes/java-<major>.
 * 3. Подходящая Java из JAVA_HOME / PATH.
 * 4. Загрузка JRE с API Adoptium (Eclipse Temurin) и распаковка.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawnSync } = require('child_process');
const AdmZip = require('adm-zip');
const { downloadOne } = require('./net');

function javaMajorFromOutput(text) {
  const m = String(text || '').match(/version "([^"]+)"/);
  if (!m) return null;
  const parts = m[1].split(/[._+-]/);
  if (parts[0] === '1') return parseInt(parts[1], 10);
  return parseInt(parts[0], 10);
}

function probeJava(exe) {
  try {
    const res = spawnSync(exe, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    const output = `${res.stderr || ''}${res.stdout || ''}`;
    return javaMajorFromOutput(output);
  } catch {
    return null;
  }
}

function systemJavaCandidates() {
  const candidates = [];
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', 'java.exe'));
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'java.exe'));
  }
  for (const base of [
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : '',
  ]) {
    if (!base) continue;
    for (const vendor of ['Java', 'Eclipse Adoptium', 'Eclipse Foundation', 'AdoptOpenJDK', 'Microsoft', 'Zulu', 'Amazon Corretto', 'BellSoft', 'BellSoft\\LibericaJDK']) {
      const vendorDir = path.join(base, vendor);
      let entries = [];
      try {
        entries = fs.readdirSync(vendorDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isDirectory()) candidates.push(path.join(vendorDir, e.name, 'bin', 'java.exe'));
      }
    }
  }
  const unique = [];
  const seen = new Set();
  for (const c of candidates) {
    const key = c.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (fs.existsSync(c)) unique.push(c);
    } catch {
      // ignore
    }
  }
  return unique;
}

async function findJavaExe(root) {
  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      if (e.isFile() && e.name.toLowerCase() === 'java.exe' && path.basename(dir).toLowerCase() === 'bin') {
        return path.join(dir, e.name);
      }
    }
    if (depth <= 0) return null;
    for (const e of entries) {
      if (e.isDirectory()) {
        const found = await walk(path.join(dir, e.name), depth - 1);
        if (found) return found;
      }
    }
    return null;
  }
  return walk(root, 3);
}

/** Распаковка zip: на Windows сначала пробуем быстрый системный tar (bsdtar), иначе adm-zip. */
async function extractZip(zipPath, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  if (process.platform === 'win32') {
    try {
      const res = spawnSync('tar.exe', ['-xf', zipPath, '-C', destDir], { windowsHide: true, timeout: 180000 });
      if (res && res.status === 0) return;
    } catch {
      // переходим к adm-zip
    }
  }
  const zip = new AdmZip(zipPath);
  zip.extractAllTo(destDir, true);
}

/**
 * Возвращает путь к java.exe, гарантированно подходящему по мажорной версии.
 * @param {string} gameDir
 * @param {number} major требуемая мажорная версия (8, 16, 17, 21, ...)
 */
async function ensureJava(gameDir, major, { customPath = '', log = () => {}, onBytes } = {}) {
  const wanted = Number(major) || 8;

  if (customPath) {
    try {
      if (fs.existsSync(customPath)) return customPath;
    } catch {
      // ignore
    }
    log('Указанный в настройках путь к Java не найден — выбираю автоматически');
  }

  const runtimesDir = path.join(gameDir, 'runtimes');
  const managedDir = path.join(runtimesDir, `java-${wanted}`);
  const managed = await findJavaExe(managedDir);
  if (managed) return managed;

  for (const candidate of systemJavaCandidates()) {
    if (probeJava(candidate) === wanted) {
      log(`Использую установленную Java ${wanted}: ${candidate}`);
      return candidate;
    }
  }

  // Скачиваем JRE Temurin с Adoptium
  const url = `https://api.adoptium.net/v3/binary/latest/${wanted}/ga/windows/x64/jre/hotspot/normal/eclipse`;
  const zipPath = path.join(runtimesDir, `java-${wanted}.zip`);
  log(`Java ${wanted} не найдена — скачиваю JRE (Eclipse Temurin)…`);
  await fsp.mkdir(runtimesDir, { recursive: true });
  await fsp.rm(zipPath, { force: true }).catch(() => {});
  await downloadOne({ url, dest: zipPath, name: `Java ${wanted} (JRE)` }, { onBytes });

  log(`Распаковываю Java ${wanted}…`);
  await fsp.rm(managedDir, { recursive: true, force: true });
  await extractZip(zipPath, managedDir);
  await fsp.rm(zipPath, { force: true }).catch(() => {});

  const exe = await findJavaExe(managedDir);
  if (!exe) throw new Error(`Не удалось найти java.exe в скачанной Java ${wanted}`);
  log(`Java ${wanted} установлена: ${exe}`);
  return exe;
}

/**
 * Список доступных локально Java (без скачивания): своя из настроек, скачанные ранее в
 * <gameDir>/runtimes/java-<N> и подходящие из системы (JAVA_HOME / PATH / Program Files).
 * Используется для индикатора «Java» в интерфейсе.
 */
async function listAvailableJava(gameDir, customPath = '') {
  const found = [];
  const add = (major, source, exe) => {
    const m = Number(major);
    if (!m) return;
    if (found.some((f) => f.major === m)) return;
    found.push({ major: m, source, path: exe });
  };
  if (customPath) {
    try {
      if (fs.existsSync(customPath)) add(probeJava(customPath), 'custom', customPath);
    } catch {
      // некорректный путь — пропускаем
    }
  }
  const runtimesDir = path.join(gameDir, 'runtimes');
  let entries = [];
  try {
    entries = await fsp.readdir(runtimesDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const e of entries) {
    if (!e.isDirectory() || !/^java-\d+$/.test(e.name)) continue;
    const exe = await findJavaExe(path.join(runtimesDir, e.name));
    if (exe) add(probeJava(exe), 'runtime', exe);
  }
  for (const exe of systemJavaCandidates().slice(0, 6)) add(probeJava(exe), 'system', exe);
  found.sort((a, b) => b.major - a.major);
  return found;
}

module.exports = { ensureJava, probeJava, javaMajorFromOutput, findJavaExe, listAvailableJava };
