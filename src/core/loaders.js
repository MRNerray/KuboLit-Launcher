'use strict';

/**
 * Мод-загрузчики: Fabric, Quilt, Forge, NeoForge.
 *  - Fabric/Quilt: готовый профиль версии из официального meta-API (inheritsFrom = версия Minecraft);
 *  - Forge/NeoForge: официальный installer jar запускается в headless-режиме
 *    (`java -jar installer.jar --installClient <gameDir>`), как это делает Prism Launcher.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { fetchJson, downloadOne, USER_AGENT } = require('./net');
const { ensureJava } = require('./java');

const FABRIC_META = 'https://meta.fabricmc.net/v2/versions/loader';
const QUILT_META = 'https://meta.quiltmc.org/v3/versions/loader';
const FORGE_PROMOS = 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json';
const FORGE_MAVEN = 'https://maven.minecraftforge.net/net/minecraftforge/forge';
const NEOFORGE_MAVEN = 'https://maven.neoforged.net/releases/net/neoforged/neoforge';

const LOADER_LABELS = { vanilla: 'Vanilla', fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge' };

const listCache = new Map(); // mcVersion -> Promise<{fabric,quilt,forge,neoforge}>
let forgePromosCache = null;
let neoforgeVersionsCache = null;

function compareVersionsDesc(a, b) {
  const pa = String(a).split(/[.\-+_]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.\-+_]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

function parseXmlVersions(xml) {
  const out = [];
  const re = /<version>([^<]+)<\/version>/g;
  let match;
  while ((match = re.exec(String(xml || '')))) out.push(match[1].trim());
  return out;
}

async function fetchText(url, timeoutMs = 20000) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: '*/*' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return await res.text();
}

/**
 * JSON-запрос с запасным вариантом через системный curl.exe.
 * Большой список загрузчиков Quilt (meta.quiltmc.org, ~900 КБ) зависает в Node fetch,
 * хотя обычный curl забирает его за доли секунды.
 */
async function fetchJsonWithCurlFallback(url, timeoutSec = 30) {
  // Сначала системный curl (входит в Windows 10+) — он забирает большой JSON Quilt за доли секунды
  if (process.platform === 'win32') {
    try {
      const res = spawnSync('curl.exe', ['-s', '-L', '--max-time', String(timeoutSec), url], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: (timeoutSec + 5) * 1000,
        maxBuffer: 32 * 1024 * 1024,
      });
      if (res && res.status === 0 && res.stdout) return JSON.parse(res.stdout.replace(/^\uFEFF/, ''));
    } catch {
      // переходим к fetch
    }
  }
  return await fetchJson(url, { timeoutMs: 20000 });
}

/* ------------------------------------------------------------------ */
/* Списки доступных версий загрузчиков                                 */
/* ------------------------------------------------------------------ */

async function fabricVersions(mc) {
  try {
    const arr = await fetchJsonWithCurlFallback(`${FABRIC_META}/${encodeURIComponent(mc)}`, 20);
    if (!Array.isArray(arr)) return [];
    const list = [];
    const seen = new Set();
    for (const item of arr) {
      const version = item && item.loader && item.loader.version;
      if (!version || seen.has(version)) continue;
      seen.add(version);
      list.push({ version: String(version), recommended: Boolean(item.loader.stable) });
    }
    if (list.length && !list.some((x) => x.recommended)) list[0].recommended = true;
    return list;
  } catch {
    return [];
  }
}

async function quiltVersions(mc) {
  try {
    const arr = await fetchJsonWithCurlFallback(`${QUILT_META}/${encodeURIComponent(mc)}`, 40);
    if (!Array.isArray(arr)) return [];
    const list = [];
    const seen = new Set();
    for (const item of arr) {
      const version = item && item.loader && item.loader.version;
      if (!version || seen.has(version)) continue;
      seen.add(version);
      list.push({ version: String(version), recommended: false });
    }
    if (list.length) list[0].recommended = true;
    return list;
  } catch {
    return [];
  }
}

async function forgeVersions(mc) {
  try {
    const list = [];
    const add = (version, recommended) => {
      if (!version) return;
      const v = String(version);
      if (list.some((x) => x.version === v)) return;
      list.push({ version: v, recommended: Boolean(recommended) });
    };

    try {
      if (!forgePromosCache) forgePromosCache = await fetchJson(FORGE_PROMOS, { timeoutMs: 15000 });
      const promos = (forgePromosCache && forgePromosCache.promos) || {};
      add(promos[`${mc}-recommended`], true);
      add(promos[`${mc}-latest`], false);
    } catch {
      forgePromosCache = null;
    }

    if (!list.length) {
      // Для версий без записи в promotions (снапшоты, старые релизы) — список из maven-metadata.xml
      const xml = await fetchText(`${FORGE_MAVEN}/maven-metadata.xml`, 20000);
      const prefix = `${mc}-`;
      const all = parseXmlVersions(xml)
        .filter((v) => v.startsWith(prefix))
        .map((v) => v.slice(prefix.length))
        .filter((v) => v && !v.startsWith('forge'))
        .reverse();
      all.slice(0, 60).forEach((v, i) => add(v, i === 0));
    }
    return list;
  } catch {
    return [];
  }
}

async function neoforgeVersions(mc) {
  try {
    // Нумерация NeoForge: 1.21.4 -> 21.4.x (начиная с Minecraft 1.20.2)
    const parts = String(mc).split('.');
    if (parts[0] !== '1' || parts.length < 3) return [];
    const minor = Number(parts[1]);
    const patch = Number(parts[2]);
    if (!Number.isFinite(minor) || !Number.isFinite(patch)) return [];
    if (minor < 20 || (minor === 20 && patch < 2)) return [];

    const prefix = `${minor}.${patch}.`;
    if (!neoforgeVersionsCache) {
      const xml = await fetchText(`${NEOFORGE_MAVEN}/maven-metadata.xml`, 25000);
      neoforgeVersionsCache = parseXmlVersions(xml);
    }
    const matching = neoforgeVersionsCache.filter((v) => v.startsWith(prefix)).sort(compareVersionsDesc);
    return matching.slice(0, 60).map((version, index) => ({ version, recommended: index === 0 }));
  } catch {
    return [];
  }
}

/** Список доступных загрузчиков и их версий для указанной версии Minecraft. */
async function listLoaders(mcVersion) {
  const key = String(mcVersion || '');
  if (!key) return { fabric: [], quilt: [], forge: [], neoforge: [] };
  if (listCache.has(key)) return listCache.get(key);
  const promise = (async () => {
    const [fabric, quilt, forge, neoforge] = await Promise.all([fabricVersions(key), quiltVersions(key), forgeVersions(key), neoforgeVersions(key)]);
    return { fabric, quilt, forge, neoforge };
  })();
  listCache.set(key, promise);
  try {
    return await promise;
  } catch {
    listCache.delete(key);
    return { fabric: [], quilt: [], forge: [], neoforge: [] };
  }
}

/* ------------------------------------------------------------------ */
/* Установка загрузчиков                                               */
/* ------------------------------------------------------------------ */

/** Ожидаемый id версии лаунчера для пары «загрузчик + версия». */
function loaderVersionId(loader, mcVersion, loaderVersion) {
  switch (loader) {
    case 'fabric':
      return `fabric-loader-${loaderVersion}-${mcVersion}`;
    case 'quilt':
      return `quilt-loader-${loaderVersion}-${mcVersion}`;
    case 'forge':
      return `${mcVersion}-forge-${loaderVersion}`;
    case 'neoforge':
      return `neoforge-${loaderVersion}`;
    default:
      return mcVersion;
  }
}

function versionInstalled(gameDir, id) {
  try {
    return fs.existsSync(path.join(gameDir, 'versions', id, `${id}.json`));
  } catch {
    return false;
  }
}

async function writeProfileJson(gameDir, profile) {
  const dir = path.join(gameDir, 'versions', profile.id);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${profile.id}.json`), JSON.stringify(profile, null, 2), 'utf8');
}

async function installFabric(gameDir, mc, loaderVersion) {
  const profile = await fetchJson(`${FABRIC_META}/${encodeURIComponent(mc)}/${encodeURIComponent(loaderVersion)}/profile/json`, { timeoutMs: 20000 });
  if (!profile || !profile.id || !profile.mainClass) throw new Error('Fabric: некорректный профиль загрузчика');
  await writeProfileJson(gameDir, profile);
  return profile.id;
}

async function installQuilt(gameDir, mc, loaderVersion) {
  const profile = await fetchJson(`${QUILT_META}/${encodeURIComponent(mc)}/${encodeURIComponent(loaderVersion)}/profile/json`, { timeoutMs: 20000 });
  if (!profile || !profile.id || !profile.mainClass) throw new Error('Quilt: некорректный профиль загрузчика');
  await writeProfileJson(gameDir, profile);
  return profile.id;
}

/** Forge/NeoForge installer требует наличия launcher_profiles.json в папке игры. */
async function ensureLauncherProfiles(gameDir) {
  const file = path.join(gameDir, 'launcher_profiles.json');
  if (fs.existsSync(file)) return;
  const stub = {
    profiles: {},
    selectedProfile: '',
    selectedUser: '',
    clientToken: '',
    authenticationDatabase: {},
    launcherVersion: { name: 'kubolit', format: 21 },
  };
  await fsp.writeFile(file, JSON.stringify(stub, null, 2), 'utf8');
}

function runInstaller(javaExe, installerPath, gameDir, { log = () => {}, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(javaExe, ['-jar', installerPath, '--installClient', gameDir], {
      cwd: gameDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = '';
    const lastLine = () => {
      const lines = tail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      return lines.length ? lines[lines.length - 1].slice(0, 200) : '';
    };
    const handle = (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-4000);
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (t) {
          log(t);
          onProgress(t);
        }
      }
    };
    child.stdout.on('data', handle);
    child.stderr.on('data', handle);
    child.on('error', (err) => reject(new Error('Не удалось запустить установщик: ' + err.message)));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error('Установщик загрузчика не завершился за 10 минут'));
    }, 10 * 60 * 1000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Установщик завершился с кодом ${code}${lastLine() ? `: ${lastLine()}` : ''}`));
    });
  });
}

/**
 * Устанавливает загрузчик (если ещё не установлен) и возвращает id версии для запуска.
 */
async function installLoader({ gameDir, mcVersion, loader, loaderVersion, javaMajor = 8, log = () => {}, onProgress = () => {} }) {
  if (!loader || loader === 'vanilla') return mcVersion;

  const expectedId = loaderVersionId(loader, mcVersion, loaderVersion);
  if (versionInstalled(gameDir, expectedId)) return expectedId;

  await fsp.mkdir(gameDir, { recursive: true });

  if (loader === 'fabric') {
    onProgress('Загрузка профиля Fabric…');
    return await installFabric(gameDir, mcVersion, loaderVersion);
  }
  if (loader === 'quilt') {
    onProgress('Загрузка профиля Quilt…');
    return await installQuilt(gameDir, mcVersion, loaderVersion);
  }
  if (loader === 'forge' || loader === 'neoforge') {
    await ensureLauncherProfiles(gameDir);
    const installersDir = path.join(gameDir, 'loaders');
    await fsp.mkdir(installersDir, { recursive: true });

    let url;
    let dest;
    if (loader === 'forge') {
      const full = `${mcVersion}-${loaderVersion}`;
      url = `${FORGE_MAVEN}/${full}/forge-${full}-installer.jar`;
      dest = path.join(installersDir, `forge-${full}-installer.jar`);
    } else {
      url = `${NEOFORGE_MAVEN}/${loaderVersion}/neoforge-${loaderVersion}-installer.jar`;
      dest = path.join(installersDir, `neoforge-${loaderVersion}-installer.jar`);
    }

    onProgress(`Скачивание установщика ${LOADER_LABELS[loader]} ${loaderVersion}…`);
    await downloadOne({ url, dest, name: `${loader}-${loaderVersion}-installer.jar` });

    onProgress(`Запуск установщика ${LOADER_LABELS[loader]} ${loaderVersion}…`);
    const javaExe = await ensureJava(gameDir, javaMajor, { log });
    await runInstaller(javaExe, dest, gameDir, { log, onProgress });
    await fsp.rm(dest, { force: true }).catch(() => {});

    if (versionInstalled(gameDir, expectedId)) return expectedId;

    // На всякий случай ищем установленную версию по имени
    const versionsDir = path.join(gameDir, 'versions');
    const dirs = await fsp.readdir(versionsDir, { withFileTypes: true }).catch(() => []);
    const needle = loader === 'forge' ? `forge-${loaderVersion}` : `neoforge-${loaderVersion}`;
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      if ((d.name === needle || d.name.endsWith('-' + needle)) && versionInstalled(gameDir, d.name)) return d.name;
    }
    throw new Error(`Установщик ${LOADER_LABELS[loader]} завершился, но версия «${expectedId}» не найдена`);
  }
  throw new Error('Неизвестный загрузчик: ' + loader);
}

module.exports = { LOADER_LABELS, listLoaders, installLoader, loaderVersionId, versionInstalled };
