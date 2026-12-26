'use strict';

/**
 * Ядро Minecraft: список версий, библиотеки, ресурсы, natives, аргументы запуска.
 * Патч Ely.by повторяет ElyPrismLauncher (minecraft/update/ElyPatchTask.cpp):
 *   1) если для версии authlib есть патченная сборка Ely.by (meta.pineconemc.ru, uid by.ely.authlib) —
 *      заменяем com.mojang:authlib на by.ely:authlib;
 *   2) иначе — authlib-injector с метаданными Ely.by (uid moe.yushi.authlibinjector).
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const AdmZip = require('adm-zip');
const { fetchJson, downloadOne, downloadAll } = require('./net');

const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const RESOURCES_URL = 'https://resources.download.minecraft.net/';
const ELY_META = 'https://meta.pineconemc.ru/v1';
const LAUNCHER_NAME = 'kubolit';
const LAUNCHER_VERSION = '1.0.0';

/* ------------------------------------------------------------------ */
/* Правила и координаты Maven                                          */
/* ------------------------------------------------------------------ */

function archMatches(ruleArch) {
  const map = { x86: 'ia32', i386: 'ia32', x86_64: 'x64', amd64: 'x64', arm64: 'arm64', aarch64: 'arm64' };
  const want = map[ruleArch] || ruleArch;
  return want === process.arch;
}

function ruleMatches(rule, features) {
  if (rule.os) {
    const os = rule.os;
    if (os.name && os.name !== 'windows') return false;
    if (os.arch && !archMatches(os.arch)) return false;
    if (os.version) {
      try {
        if (!new RegExp(os.version).test('10.0')) return false;
      } catch {
        // некорректное выражение — игнорируем условие версии
      }
    }
  }
  if (rule.features) {
    for (const [key, value] of Object.entries(rule.features)) {
      if (Boolean(features[key]) !== Boolean(value)) return false;
    }
  }
  return true;
}

function evaluateRules(rules, features) {
  if (!Array.isArray(rules) || rules.length === 0) return true;
  let allowed = false;
  for (const rule of rules) {
    if (ruleMatches(rule, features)) allowed = rule.action === 'allow';
  }
  return allowed;
}

function defaultFeatures(isLoggedIn) {
  return {
    is_demo_user: false,
    has_custom_resolution: false,
    has_quick_plays_support: false,
    is_quick_play_singleplayer: false,
    is_quick_play_multiplayer: false,
    is_quick_play_realms: false,
    is_logged_in: Boolean(isLoggedIn),
  };
}

/** group:artifact:version[:classifier][@ext] -> путь в maven-репозитории */
function mavenToPath(coords) {
  let ext = 'jar';
  let name = String(coords);
  const at = name.indexOf('@');
  if (at !== -1) {
    ext = name.slice(at + 1);
    name = name.slice(0, at);
  }
  const [group, artifact, version, classifier] = name.split(':');
  const groupPath = group.split('.').join('/');
  const file = classifier ? `${artifact}-${version}-${classifier}.${ext}` : `${artifact}-${version}.${ext}`;
  return `${groupPath}/${artifact}/${version}/${file}`;
}

/* ------------------------------------------------------------------ */
/* Манифест версий                                                     */
/* ------------------------------------------------------------------ */

async function fetchManifest(gameDir) {
  const cacheFile = path.join(gameDir, 'versions', 'version_manifest_v2.json');
  try {
    const manifest = await fetchJson(MANIFEST_URL);
    if (manifest && Array.isArray(manifest.versions)) {
      await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
      await fsp.writeFile(cacheFile, JSON.stringify(manifest), 'utf8').catch(() => {});
      return manifest;
    }
  } catch (err) {
    try {
      return JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
    } catch {
      throw new Error('Не удалось получить список версий: ' + err.message);
    }
  }
  throw new Error('Сервер Mojang вернул пустой список версий');
}

/** Читает versions/<id>/<id>.json; если файла нет — скачивает по манифесту Mojang. */
async function loadVersionJsonForId(gameDir, id, manifest) {
  const jsonPath = path.join(gameDir, 'versions', id, `${id}.json`);
  try {
    const parsed = JSON.parse(await fsp.readFile(jsonPath, 'utf8'));
    if (parsed && parsed.mainClass) return parsed;
  } catch {
    // файла нет или он повреждён — пробуем скачать
  }
  const entry = manifest && Array.isArray(manifest.versions) ? manifest.versions.find((v) => v.id === id) : null;
  if (entry && entry.url) {
    const json = await fetchJson(entry.url);
    await fsp.mkdir(path.dirname(jsonPath), { recursive: true });
    await fsp.writeFile(jsonPath, JSON.stringify(json, null, 2), 'utf8');
    return json;
  }
  return null;
}

function libraryKey(lib) {
  const parts = String(lib.name).split(':');
  const classifier = parts.length >= 4 ? parts[3].split('@')[0] : '';
  return [parts[0], parts[1], classifier].join(':');
}

/**
 * Готовит версию к запуску: читает JSON (свою или из манифеста), разворачивает цепочку
 * inheritsFrom (Fabric/Quilt/Forge/NeoForge → ванильная версия), объединяет библиотеки и
 * аргументы, скачивает клиентский jar. Возвращает итоговый JSON с полем jarId.
 */
async function resolveVersion(gameDir, versionId, manifest) {
  const chain = [];
  const seen = new Set();
  let currentId = versionId;
  while (currentId) {
    if (seen.has(currentId)) throw new Error('Циклическое наследование версий: ' + currentId);
    seen.add(currentId);
    const json = await loadVersionJsonForId(gameDir, currentId, manifest);
    if (!json) throw new Error(`Не найдено описание версии «${currentId}»`);
    chain.unshift(json);
    currentId = json.inheritsFrom || (json.jar && !seen.has(json.jar) ? json.jar : null);
  }

  const merged = {
    id: chain[chain.length - 1].id,
    type: 'release',
    mainClass: '',
    libraries: [],
    arguments: { game: [], jvm: [] },
    minecraftArguments: '',
    hasJvmArgs: false,
    downloads: null,
    jarId: null,
    assetIndex: null,
    assets: null,
    javaVersion: null,
    logging: null,
    releaseTime: '',
    chain: chain.map((c) => c.id),
  };

  const libMap = new Map();
  for (const json of chain) {
    if (json.downloads && json.downloads.client && !merged.downloads) {
      merged.downloads = json.downloads;
      merged.jarId = json.id;
    }
    if (json.assetIndex && !merged.assetIndex) merged.assetIndex = json.assetIndex;
    if (json.assets && !merged.assets) merged.assets = json.assets;
    if (json.javaVersion && json.javaVersion.majorVersion) merged.javaVersion = json.javaVersion;
    if (json.logging && !merged.logging) merged.logging = json.logging;
    if (json.type) merged.type = json.type;
    if (json.mainClass) merged.mainClass = json.mainClass;
    if (json.releaseTime) merged.releaseTime = json.releaseTime;
    if (json.minecraftArguments) merged.minecraftArguments = json.minecraftArguments;

    if (json.arguments && Array.isArray(json.arguments.jvm) && json.arguments.jvm.length > 0) {
      merged.arguments.jvm.push(...json.arguments.jvm);
      merged.hasJvmArgs = true;
    }
    if (json.arguments && Array.isArray(json.arguments.game) && json.arguments.game.length > 0) {
      merged.arguments.game.push(...json.arguments.game);
    }
    for (const lib of json.libraries || []) {
      if (lib && lib.name) libMap.set(libraryKey(lib), lib);
    }
  }
  merged.libraries = Array.from(libMap.values());

  if (!merged.jarId) throw new Error(`У версии «${versionId}» не найден клиентский jar (проверьте цепочку inheritsFrom)`);

  if (merged.downloads && merged.downloads.client && merged.downloads.client.url) {
    const client = merged.downloads.client;
    const jarDir = path.join(gameDir, 'versions', merged.jarId);
    await fsp.mkdir(jarDir, { recursive: true });
    await downloadOne({
      url: client.url,
      dest: path.join(jarDir, `${merged.jarId}.jar`),
      sha1: client.sha1,
      size: client.size,
      name: `${merged.jarId}.jar`,
    });
  }
  return merged;
}

/* ------------------------------------------------------------------ */
/* Библиотеки и патч Ely.by                                            */
/* ------------------------------------------------------------------ */

async function getElyMeta(gameDir, uid, version) {
  const cacheDir = path.join(gameDir, 'ely');
  const cacheFile = path.join(cacheDir, version ? `${uid}-${version}.json` : `${uid}.index.json`);
  try {
    return JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
  } catch {
    // кэша нет — качаем
  }
  const url = version ? `${ELY_META}/${uid}/${encodeURIComponent(version)}.json` : `${ELY_META}/${uid}/index.json`;
  const data = await fetchJson(url, { timeoutMs: 20000 });
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(cacheFile, JSON.stringify(data), 'utf8').catch(() => {});
  return data;
}

/** Патченная Ely.by authlib для конкретной версии authlib из Mojang. */
async function resolveElyAuthlib(gameDir, authlibVersion) {
  try {
    const index = await getElyMeta(gameDir, 'by.ely.authlib');
    const versions = Array.isArray(index.versions) ? index.versions : [];
    if (!versions.some((v) => v.version === authlibVersion)) return null;
    const meta = await getElyMeta(gameDir, 'by.ely.authlib', authlibVersion);
    const lib = (meta.libraries || []).find((l) => String(l.name).startsWith('by.ely:authlib:'));
    const art = lib && lib.downloads && lib.downloads.artifact;
    if (!art || !art.url) return null;
    return {
      name: lib.name,
      url: art.url,
      sha1: art.sha1,
      size: art.size,
      dest: path.join(gameDir, 'libraries', ...mavenToPath(lib.name).split('/')),
    };
  } catch {
    return null;
  }
}

/** Запасной вариант — authlib-injector с метаданными Ely.by. */
async function resolveAuthlibInjector(gameDir) {
  try {
    const index = await getElyMeta(gameDir, 'moe.yushi.authlibinjector');
    const versions = Array.isArray(index.versions) ? index.versions : [];
    const entry = versions.find((v) => v.recommended) || versions[0];
    if (!entry) return null;
    const meta = await getElyMeta(gameDir, 'moe.yushi.authlibinjector', entry.version);
    const agent = (meta['+agents'] || [])[0];
    const art = agent && agent.downloads && agent.downloads.artifact;
    if (!art || !art.url) return null;
    return {
      name: agent.name,
      url: art.url,
      sha1: art.sha1,
      size: art.size,
      dest: path.join(gameDir, 'ely', `authlib-injector-${entry.version}.jar`),
      argument: agent.argument || 'https://account.ely.by/api/authlib-injector',
      jvmArgs: Array.isArray(meta['+jvmArgs']) ? meta['+jvmArgs'] : [],
    };
  } catch {
    return null;
  }
}

/**
 * Разбирает список библиотек версии.
 * @returns {{downloads: Array, classpath: string[], nativesJars: Array, elyMode: string, extraJvmArgs: string[]}}
 */
async function resolveLibraries(gameDir, versionJson, { useElyPatch = true, log = () => {} } = {}) {
  const librariesDir = path.join(gameDir, 'libraries');
  const features = defaultFeatures(true);
  const downloads = [];
  const classpath = [];
  const nativesJars = [];
  const seen = new Set();

  const addDownload = (item) => {
    if (seen.has(item.dest)) return false;
    seen.add(item.dest);
    downloads.push(item);
    return true;
  };

  for (const lib of versionJson.libraries || []) {
    if (!lib || !lib.name) continue;
    if (!evaluateRules(lib.rules, features)) continue;

    const rel = mavenToPath(lib.name);
    const dest = path.join(librariesDir, ...rel.split('/'));
    const artifact = lib.downloads && lib.downloads.artifact;

    let url = null;
    let sha1;
    let size;
    if (artifact && artifact.url) {
      url = artifact.url;
      sha1 = artifact.sha1;
      size = artifact.size;
    } else if (lib.url) {
      url = lib.url.replace(/\/?$/, '/') + rel;
    }

    if (url && addDownload({ url, dest, sha1, size, name: lib.name, kind: 'library' })) {
      classpath.push(dest);
    }

    const nameParts = String(lib.name).split(':');
    const classifier = nameParts.length >= 4 ? nameParts[3].split('@')[0] : '';

    // Старая схема (LWJGL 2 и подобные): lib.natives.windows -> classifiers
    if (lib.natives && lib.natives.windows) {
      const nativeClassifier = String(lib.natives.windows).replace('${arch}', process.arch === 'ia32' ? '32' : '64');
      const cls = lib.downloads && lib.downloads.classifiers && lib.downloads.classifiers[nativeClassifier];
      if (cls && cls.url) {
        const baseName = path.basename(rel, '.jar');
        const clsRel = rel.replace(/[^/]+\.jar$/, `${baseName}-${nativeClassifier}.jar`);
        const clsDest = path.join(librariesDir, ...clsRel.split('/'));
        if (addDownload({ url: cls.url, dest: clsDest, sha1: cls.sha1, size: cls.size, name: `${lib.name}:${nativeClassifier}`, kind: 'native' })) {
          nativesJars.push({ path: clsDest, exclude: (lib.extract && lib.extract.exclude) || [] });
        }
      }
    }

    // Новая схема: нативные библиотеки отдельными записями с классификатором в имени
    if (classifier.startsWith('natives-windows') && dest) {
      nativesJars.push({ path: dest, exclude: (lib.extract && lib.extract.exclude) || [] });
    }
  }

  let elyMode = 'none';
  let extraJvmArgs = [];
  if (useElyPatch) {
    let authlibVersion = '';
    for (const lib of versionJson.libraries || []) {
      if (lib && typeof lib.name === 'string' && lib.name.startsWith('com.mojang:authlib:')) {
        authlibVersion = lib.name.split(':')[2].split('@')[0];
        break;
      }
    }

    let patched = false;
    if (authlibVersion) {
      const ely = await resolveElyAuthlib(gameDir, authlibVersion);
      if (ely) {
        const originalPath = path.join(librariesDir, ...mavenToPath(`com.mojang:authlib:${authlibVersion}`).split('/'));
        const cpIndex = classpath.indexOf(originalPath);
        if (cpIndex !== -1) classpath.splice(cpIndex, 1);
        const dlIndex = downloads.findIndex((d) => d.dest === originalPath);
        if (dlIndex !== -1) downloads.splice(dlIndex, 1);
        if (addDownload({ url: ely.url, dest: ely.dest, sha1: ely.sha1, size: ely.size, name: ely.name, kind: 'library' })) {
          classpath.push(ely.dest);
        } else if (!classpath.includes(ely.dest)) {
          classpath.push(ely.dest);
        }
        elyMode = 'authlib';
        patched = true;
        log(`Патч Ely.by: authlib ${authlibVersion} заменён на ${ely.name}`);
      }
    }

    if (!patched) {
      const injector = await resolveAuthlibInjector(gameDir);
      if (injector) {
        addDownload({ url: injector.url, dest: injector.dest, sha1: injector.sha1, size: injector.size, name: injector.name, kind: 'library' });
        extraJvmArgs = [`-javaagent:${injector.dest}=${injector.argument}`, ...injector.jvmArgs];
        elyMode = 'injector';
        log('Патч Ely.by: authlib-injector');
      } else {
        log('Предупреждение: не удалось подготовить патч Ely.by (нет связи с meta.pineconemc.ru)');
      }
    }
  }

  return { downloads, classpath, nativesJars, elyMode, extraJvmArgs };
}

/* ------------------------------------------------------------------ */
/* Ресурсы (assets)                                                    */
/* ------------------------------------------------------------------ */

async function ensureAssets(gameDir, versionJson, { onProgress } = {}) {
  const assetsDir = path.join(gameDir, 'assets');
  const indexInfo = versionJson.assetIndex;
  const assetIndexId = (indexInfo && indexInfo.id) || versionJson.assets || 'legacy';
  if (!indexInfo || !indexInfo.url) return { assetIndexId, assetsDir };

  const indexPath = path.join(assetsDir, 'indexes', `${assetIndexId}.json`);
  let index = null;
  try {
    index = JSON.parse(await fsp.readFile(indexPath, 'utf8'));
    if (!index || !index.objects) index = null;
  } catch {
    index = null;
  }
  if (!index) {
    await downloadOne({
      url: indexInfo.url,
      dest: indexPath,
      sha1: indexInfo.sha1,
      size: indexInfo.size,
      name: `${assetIndexId}.json`,
    });
    index = JSON.parse(await fsp.readFile(indexPath, 'utf8'));
  }

  const entries = Object.entries(index.objects || {});
  const seenHashes = new Set();
  const items = [];
  for (const [name, obj] of entries) {
    if (!obj || !obj.hash || seenHashes.has(obj.hash)) continue;
    seenHashes.add(obj.hash);
    const hash = String(obj.hash);
    items.push({
      url: RESOURCES_URL + hash.slice(0, 2) + '/' + hash,
      dest: path.join(assetsDir, 'objects', hash.slice(0, 2), hash),
      sha1: hash,
      size: obj.size,
      name,
    });
  }

  if (onProgress) onProgress({ done: 0, total: 0, filesDone: 0, filesTotal: items.length });
  await downloadAll(items, {
    concurrency: 12,
    onProgress: (p) => onProgress && onProgress(p),
  });

  // Виртуальные ресурсы для очень старых версий
  if (index.virtual) {
    const virtualDir = path.join(assetsDir, 'virtual', assetIndexId);
    for (const [name, obj] of entries) {
      if (!obj || !obj.hash) continue;
      const src = path.join(assetsDir, 'objects', obj.hash.slice(0, 2), obj.hash);
      const dst = path.join(virtualDir, ...name.split('/'));
      if (!dst.startsWith(virtualDir)) continue;
      try {
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        await fsp.copyFile(src, dst);
      } catch {
        // не критично
      }
    }
  }

  return { assetIndexId, assetsDir };
}

/* ------------------------------------------------------------------ */
/* Natives                                                             */
/* ------------------------------------------------------------------ */

async function extractNatives(gameDir, versionId, nativesJars) {
  const nativesDir = path.join(gameDir, 'versions', versionId, 'natives');
  await fsp.rm(nativesDir, { recursive: true, force: true });
  await fsp.mkdir(nativesDir, { recursive: true });

  for (const { path: jarPath, exclude } of nativesJars || []) {
    let zip;
    try {
      zip = new AdmZip(jarPath);
    } catch (err) {
      throw new Error(`Не удалось открыть архив natives ${path.basename(jarPath)}: ${err.message}`);
    }
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const name = entry.entryName.replace(/\\/g, '/');
      if (name.startsWith('META-INF/')) continue;
      if (Array.isArray(exclude) && exclude.some((ex) => name.startsWith(ex))) continue;
      const target = path.join(nativesDir, ...name.split('/'));
      if (!target.startsWith(nativesDir)) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, entry.getData());
    }
  }
  return nativesDir;
}

/* ------------------------------------------------------------------ */
/* Конфигурация логирования (log4j)                                    */
/* ------------------------------------------------------------------ */

async function ensureLoggingConfig(gameDir, versionJson) {
  const client = versionJson.logging && versionJson.logging.client;
  const file = client && client.file;
  if (!file || !file.url) return null;
  const dest = path.join(gameDir, 'assets', 'log_configs', String(file.id || path.basename(file.url)));
  await downloadOne({ url: file.url, dest, sha1: file.sha1, size: file.size, name: file.id });
  return String(client.argument || '').replace('${path}', dest);
}

/* ------------------------------------------------------------------ */
/* Аргументы запуска                                                   */
/* ------------------------------------------------------------------ */

function expandArgs(list, features) {
  const out = [];
  for (const item of list || []) {
    if (typeof item === 'string') {
      out.push(item);
    } else if (item && typeof item === 'object') {
      if (!evaluateRules(item.rules, features)) continue;
      if (typeof item.value === 'string') out.push(item.value);
      else if (Array.isArray(item.value)) out.push(...item.value.filter((v) => typeof v === 'string'));
    }
  }
  return out;
}

function buildLaunchArgs({
  versionJson,
  versionId,
  gameDir,
  sharedDir,
  classpath,
  nativesDir,
  assetIndexId,
  account,
  memoryMb = 2048,
  extraJvmArgs = [],
  isLoggedIn = false,
  launcherVersion = LAUNCHER_VERSION,
}) {
  const features = defaultFeatures(isLoggedIn);
  // Общие библиотеки и ресурсы лежат в базовой папке лаунчера, а game_directory — папка инстанса
  const shared = sharedDir || gameDir;
  const assetsRoot = path.join(shared, 'assets');
  const sep = path.delimiter;
  const online = account.type === 'ely' || account.type === 'msa';

  const placeholders = {
    auth_player_name: account.name || 'Player',
    version_name: versionId,
    game_directory: gameDir,
    assets_root: assetsRoot,
    game_assets: path.join(assetsRoot, 'virtual', assetIndexId),
    assets_index_name: assetIndexId,
    auth_uuid: account.id || '',
    auth_access_token: online ? account.accessToken : '0',
    auth_session: online ? `token:${account.accessToken}:${account.id}` : '-',
    clientid: '0',
    auth_xuid: '0',
    // Как в ElyPrismLauncher (MinecraftAccount::typeString): MSA и Ely — "msa", офлайн — "offline"
    user_type: online ? 'msa' : 'offline',
    version_type: versionJson.type || 'release',
    natives_directory: nativesDir,
    launcher_name: LAUNCHER_NAME,
    launcher_version: launcherVersion,
    classpath: classpath.join(sep),
    classpath_separator: sep,
    library_directory: path.join(shared, 'libraries'),
    resolution_width: '854',
    resolution_height: '480',
    quickPlayPath: '',
    quickPlaySingleplayer: '',
    quickPlayMultiplayer: '',
    quickPlayRealms: '',
  };

  const sub = (value) => String(value).replace(/\$\{([^}]+)\}/g, (m, key) => (key in placeholders ? String(placeholders[key]) : ''));

  const args = versionJson.arguments;
  const hasJvmArgs = args && Array.isArray(args.jvm) && args.jvm.length > 0;
  let jvmRaw;
  if (hasJvmArgs) {
    jvmRaw = expandArgs(args.jvm, features);
  } else {
    jvmRaw = [
      '-Djava.library.path=${natives_directory}',
      '-Dminecraft.launcher.brand=${launcher_name}',
      '-Dminecraft.launcher.version=${launcher_version}',
      '-cp',
      '${classpath}',
    ];
  }

  let gameRaw;
  if (args && Array.isArray(args.game) && args.game.length > 0) {
    gameRaw = expandArgs(args.game, features);
  } else {
    gameRaw = String(versionJson.minecraftArguments || '').split(/\s+/).filter(Boolean);
  }

  const jvmArgs = [`-Xmx${Math.max(256, Number(memoryMb) || 2048)}M`, ...jvmRaw.map(sub), ...extraJvmArgs.map(sub)];
  const gameArgs = gameRaw.map(sub);

  // Forge/NeoForge (ModLauncher): клиентский jar версии тоже должен быть в ignoreList,
  // иначе он попадает в игровой слой модулей как автоматический (например, _1._21._4)
  // и конфликтует с модулем minecraft, который ModLauncher строит из того же jar.
  const clientJarName = versionJson.jarId ? `${versionJson.jarId}.jar` : '';
  if (clientJarName) {
    for (let i = 0; i < jvmArgs.length; i++) {
      if (!jvmArgs[i].startsWith('-DignoreList=')) continue;
      const items = jvmArgs[i].slice('-DignoreList='.length).split(',');
      if (!items.includes(clientJarName)) jvmArgs[i] = `${jvmArgs[i]},${clientJarName}`;
    }
  }

  return { mainClass: versionJson.mainClass, jvmArgs, gameArgs };
}

module.exports = {
  MANIFEST_URL,
  fetchManifest,
  loadVersionJsonForId,
  resolveVersion,
  resolveLibraries,
  ensureAssets,
  extractNatives,
  ensureLoggingConfig,
  buildLaunchArgs,
  evaluateRules,
  mavenToPath,
  defaultFeatures,
};
