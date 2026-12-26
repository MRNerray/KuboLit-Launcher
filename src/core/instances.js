'use strict';

/**
 * Инстансы (как в Prism Launcher): отдельная папка игры (.minecraft) со своими модами,
 * мирами, настройками и заметками; библиотеки, версии, ресурсы и Java — общие для всех.
 *
 *   <baseDir>/instances/<id>/instance.json      метаданные инстанса
 *   <baseDir>/instances/<id>/.minecraft/        рабочая папка игры (--gameDir)
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const AdmZip = require('adm-zip');
const { LOADER_LABELS } = require('./loaders');

const ALLOWED_LOADERS = new Set(['vanilla', 'fabric', 'quilt', 'forge', 'neoforge']);
const LEGACY_GAME_ENTRIES = ['saves', 'mods', 'resourcepacks', 'shaderpacks', 'screenshots', 'options.txt', 'servers.dat', 'config'];
const GAME_MODE_LABELS = { 0: 'Выживание', 1: 'Творческий', 2: 'Приключение', 3: 'Наблюдатель' };
const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/* ------------------------------------------------------------------ */
/* Имена и пути                                                        */
/* ------------------------------------------------------------------ */

function sanitizeName(raw) {
  let name = String(raw == null ? '' : raw)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 60)
    .trim();
  if (!name || name === '.' || name === '..') return '';
  if (RESERVED_WIN_NAMES.test(name)) name = '_' + name;
  return name;
}

function instancesRoot(baseDir) {
  return path.join(baseDir, 'instances');
}

function instanceDir(baseDir, id) {
  return path.join(instancesRoot(baseDir), id);
}

function gameDirOf(baseDir, id) {
  return path.join(instanceDir(baseDir, id), '.minecraft');
}

function assertId(id) {
  const s = String(id || '');
  if (!s || s !== path.basename(s) || s === '.' || s === '..' || /[\\/]/.test(s)) {
    throw new Error('Некорректный идентификатор инстанса');
  }
  return s;
}

/* ------------------------------------------------------------------ */
/* Инстансы                                                            */
/* ------------------------------------------------------------------ */

async function readInstance(baseDir, id) {
  const safe = assertId(id);
  const file = path.join(instanceDir(baseDir, safe), 'instance.json');
  let data;
  try {
    data = JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const inst = {
    id: safe,
    name: String(data.name || safe),
    mcVersion: String(data.mcVersion || ''),
    loader: ALLOWED_LOADERS.has(data.loader) ? data.loader : 'vanilla',
    loaderVersion: String(data.loaderVersion || ''),
    created: Number(data.created) || 0,
    lastPlayed: Number(data.lastPlayed) || 0,
    notes: typeof data.notes === 'string' ? data.notes : '',
    memoryMb: Number(data.memoryMb) > 0 ? Number(data.memoryMb) : 0,
    javaPath: typeof data.javaPath === 'string' ? data.javaPath : '',
  };
  inst.dir = instanceDir(baseDir, safe);
  inst.gameDir = gameDirOf(baseDir, safe);
  return inst;
}

async function writeInstance(baseDir, inst) {
  const dir = instanceDir(baseDir, inst.id);
  await fsp.mkdir(dir, { recursive: true });
  const data = {
    name: inst.name,
    mcVersion: inst.mcVersion,
    loader: inst.loader,
    loaderVersion: inst.loaderVersion || '',
    created: inst.created || Date.now(),
    lastPlayed: inst.lastPlayed || 0,
    notes: inst.notes || '',
    memoryMb: inst.memoryMb || 0,
    javaPath: inst.javaPath || '',
  };
  await fsp.writeFile(path.join(dir, 'instance.json'), JSON.stringify(data, null, 2), 'utf8');
}

async function listInstances(baseDir) {
  const root = instancesRoot(baseDir);
  let entries = [];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const list = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const inst = await readInstance(baseDir, entry.name).catch(() => null);
    if (inst && inst.mcVersion) list.push(inst);
  }
  list.sort((a, b) => a.name.localeCompare(b.name, 'ru', { sensitivity: 'base', numeric: true }));
  return list;
}

async function uniqueId(baseDir, base) {
  const root = instancesRoot(baseDir);
  let candidate = base;
  let n = 1;
  for (;;) {
    try {
      await fsp.access(path.join(root, candidate));
      n += 1;
      candidate = `${base} (${n})`;
    } catch {
      return candidate;
    }
  }
}

async function createInstance(baseDir, { name, mcVersion, loader = 'vanilla', loaderVersion = '', notes = '' } = {}) {
  const version = String(mcVersion || '').trim();
  if (!version) throw new Error('Не выбрана версия Minecraft');
  if (!ALLOWED_LOADERS.has(loader)) throw new Error('Неизвестный загрузчик');
  const displayName = String(name || '').trim() || version;
  if (displayName.length > 60) throw new Error('Название инстанса слишком длинное (до 60 символов)');
  const base = sanitizeName(displayName);
  if (!base) throw new Error('Недопустимое название инстанса');

  await fsp.mkdir(instancesRoot(baseDir), { recursive: true });
  const id = await uniqueId(baseDir, base);
  const inst = {
    id,
    name: displayName,
    mcVersion: version,
    loader,
    loaderVersion: String(loaderVersion || ''),
    created: Date.now(),
    lastPlayed: 0,
    notes: String(notes || ''),
    memoryMb: 0,
    javaPath: '',
  };
  await fsp.mkdir(gameDirOf(baseDir, id), { recursive: true });
  await writeInstance(baseDir, inst);
  return readInstance(baseDir, id);
}

async function updateInstance(baseDir, id, patch = {}) {
  const safe = assertId(id);
  const inst = await readInstance(baseDir, safe);
  if (!inst) throw new Error('Инстанс не найден');

  let newId = safe;
  if (patch.name !== undefined) {
    const displayName = String(patch.name || '').trim();
    if (!displayName) throw new Error('Название не может быть пустым');
    if (displayName.length > 60) throw new Error('Название инстанса слишком длинное (до 60 символов)');
    const newBase = sanitizeName(displayName);
    if (!newBase) throw new Error('Недопустимое название инстанса');
    if (newBase !== safe) {
      const target = instanceDir(baseDir, newBase);
      let exists = false;
      try {
        await fsp.access(target);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) throw new Error(`Инстанс «${newBase}» уже существует`);
      await fsp.rename(instanceDir(baseDir, safe), target);
      newId = newBase;
    }
    inst.name = displayName;
    inst.id = newId;
  }
  if (patch.memoryMb !== undefined) {
    const v = Number(patch.memoryMb);
    inst.memoryMb = Number.isFinite(v) && v >= 512 ? Math.min(65536, Math.round(v / 128) * 128) : 0;
  }
  if (patch.javaPath !== undefined) {
    inst.javaPath = String(patch.javaPath || '');
  }
  if (patch.notes !== undefined) {
    inst.notes = String(patch.notes || '').slice(0, 30000);
  }
  await writeInstance(baseDir, inst);
  return readInstance(baseDir, newId);
}

async function deleteInstance(baseDir, id) {
  const safe = assertId(id);
  await fsp.rm(instanceDir(baseDir, safe), { recursive: true, force: true });
}

async function touchPlayed(baseDir, id, when = Date.now()) {
  try {
    const inst = await readInstance(baseDir, id);
    if (!inst) return;
    inst.lastPlayed = when;
    await writeInstance(baseDir, inst);
  } catch {
    // не критично
  }
}

/** Переносит старые файлы игры из корня базовой папки в .minecraft первого инстанса. */
async function migrateLegacyGameFiles(baseDir, targetGameDir) {
  for (const name of LEGACY_GAME_ENTRIES) {
    const src = path.join(baseDir, name);
    const dst = path.join(targetGameDir, name);
    try {
      await fsp.access(src);
    } catch {
      continue;
    }
    try {
      await fsp.access(dst);
      continue; // в инстансе уже есть — не трогаем
    } catch {
      // переносим
    }
    try {
      await fsp.rename(src, dst);
    } catch {
      try {
        await fsp.cp(src, dst, { recursive: true });
        await fsp.rm(src, { recursive: true, force: true });
      } catch {
        // оставляем как есть
      }
    }
  }
}

/** Если инстансов ещё нет — создаёт первый из прежних настроек (версия/загрузчик) и переносит старые файлы. */
async function ensureDefaultInstance(baseDir, settings = {}) {
  const existing = await listInstances(baseDir);
  if (existing.length > 0) return null;
  const mcVersion = String(settings.lastVersion || '').trim();
  if (!mcVersion) return null;
  const loader = ALLOWED_LOADERS.has(settings.loader) ? settings.loader : 'vanilla';
  const label = loader !== 'vanilla' && LOADER_LABELS[loader] ? ` (${LOADER_LABELS[loader]})` : '';
  const inst = await createInstance(baseDir, {
    name: `${mcVersion}${label}`,
    mcVersion,
    loader,
    loaderVersion: loader !== 'vanilla' ? String(settings.loaderVersion || '') : '',
  });
  await migrateLegacyGameFiles(baseDir, inst.gameDir);
  return inst;
}

/* ------------------------------------------------------------------ */
/* Моды                                                                */
/* ------------------------------------------------------------------ */

function modsDirOf(baseDir, id) {
  return path.join(gameDirOf(baseDir, id), 'mods');
}

function cleanTomlValue(raw) {
  let v = String(raw || '').trim();
  v = v.replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1');
  return v.replace(/\\"/g, '"').trim();
}

function parseTomlMods(text) {
  const src = String(text || '');
  const idx = src.search(/^\s*\[\[mods\]\]/m);
  if (idx === -1) return null;
  const after = src.slice(idx);
  const end = after.slice(8).search(/^\s*\[\[/m);
  const block = end === -1 ? after : after.slice(0, end + 8);
  const pick = (key) => {
    const m = block.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'm'));
    return m ? cleanTomlValue(m[1]) : '';
  };
  const name = pick('displayName') || pick('modId');
  const version = pick('version');
  let authors = pick('authors');
  if (authors) {
    authors = authors.replace(/^\[(.*)\]$/s, '$1').replace(/"/g, '').replace(/\s*,\s*/g, ', ').trim();
  }
  return { name, version, authors };
}

function readModMeta(filePath) {
  const empty = { name: '', version: '', authors: '' };
  let zip;
  try {
    zip = new AdmZip(filePath);
  } catch {
    return empty;
  }
  const readEntry = (entryName) => {
    try {
      const entry = zip.getEntry(entryName);
      return entry ? zip.readAsText(entry) : null;
    } catch {
      return null;
    }
  };
  try {
    // Fabric
    const fabric = readEntry('fabric.mod.json');
    if (fabric) {
      try {
        const j = JSON.parse(fabric);
        const authors = Array.isArray(j.authors)
          ? j.authors.map((a) => (typeof a === 'string' ? a : a && a.name)).filter(Boolean).join(', ')
          : '';
        return { name: String(j.name || j.id || ''), version: String(j.version || ''), authors };
      } catch {
        // пробуем дальше
      }
    }
    // Quilt
    const quilt = readEntry('quilt.mod.json');
    if (quilt) {
      try {
        const j = JSON.parse(quilt);
        const ql = j.quilt_loader || {};
        const meta = ql.metadata || {};
        const contributors = meta.contributors || {};
        const authors = Object.keys(contributors).join(', ');
        return { name: String(meta.name || ql.id || ''), version: String((ql.version != null ? ql.version : meta.version) || ''), authors };
      } catch {
        // пробуем дальше
      }
    }
    // NeoForge / Forge (modern)
    for (const entryName of ['META-INF/neoforge.mods.toml', 'META-INF/mods.toml']) {
      const toml = readEntry(entryName);
      if (toml) {
        const parsed = parseTomlMods(toml);
        if (parsed && parsed.name) return parsed;
      }
    }
    // Forge (legacy)
    const mcmod = readEntry('mcmod.info');
    if (mcmod) {
      try {
        const parsed = JSON.parse(mcmod);
        const first = Array.isArray(parsed) ? parsed[0] : parsed && parsed.modList && parsed.modList[0];
        if (first) {
          const authors = Array.isArray(first.authorList) ? first.authorList.join(', ') : String(first.authorList || first.authors || '');
          return { name: String(first.name || first.modid || ''), version: String(first.version || ''), authors };
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // повреждённый архив — просто нет метаданных
  }
  return empty;
}

async function listMods(baseDir, id) {
  const dir = modsDirOf(baseDir, id);
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const mods = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = entry.name;
    const enabled = !file.endsWith('.disabled');
    const baseName = enabled ? file : file.slice(0, -'.disabled'.length);
    if (!/\.(jar|zip)$/i.test(baseName)) continue;
    const full = path.join(dir, file);
    let size = 0;
    try {
      size = (await fsp.stat(full)).size;
    } catch {
      size = 0;
    }
    const meta = readModMeta(full);
    mods.push({
      file,
      fileName: baseName,
      enabled,
      size,
      name: meta.name || baseName.replace(/\.(jar|zip)$/i, ''),
      version: meta.version || '',
      authors: meta.authors || '',
    });
  }
  mods.sort((a, b) => a.name.localeCompare(b.name, 'ru', { sensitivity: 'base', numeric: true }));
  return mods;
}

function assertFile(file) {
  const s = String(file || '');
  if (!s || s !== path.basename(s) || /[\\/]/.test(s)) throw new Error('Некорректное имя файла');
  return s;
}

async function setModEnabled(baseDir, id, file, enabled) {
  const safe = assertFile(file);
  const dir = modsDirOf(baseDir, id);
  const src = path.join(dir, safe);
  try {
    await fsp.access(src);
  } catch {
    throw new Error('Файл мода не найден');
  }
  const bare = safe.endsWith('.disabled') ? safe.slice(0, -'.disabled'.length) : safe;
  const targetName = enabled ? bare : bare + '.disabled';
  if (targetName === safe) return;
  const target = path.join(dir, targetName);
  try {
    await fsp.access(target);
    throw new Error('Файл с таким именем уже существует');
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  await fsp.rename(src, target);
}

async function deleteMod(baseDir, id, file) {
  const safe = assertFile(file);
  await fsp.rm(path.join(modsDirOf(baseDir, id), safe), { force: true });
}

async function addMods(baseDir, id, sourcePaths) {
  const dir = modsDirOf(baseDir, id);
  await fsp.mkdir(dir, { recursive: true });
  const added = [];
  const skipped = [];
  for (const src of sourcePaths || []) {
    const base = path.basename(String(src || ''));
    if (!/\.(jar|zip)$/i.test(base)) {
      skipped.push(base);
      continue;
    }
    const dest = path.join(dir, base);
    let exists = false;
    try {
      await fsp.access(dest);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      skipped.push(base);
      continue;
    }
    try {
      await fsp.copyFile(src, dest);
      added.push(base);
    } catch {
      skipped.push(base);
    }
  }
  return { added, skipped };
}

/* ------------------------------------------------------------------ */
/* Миры (сохранения)                                                   */
/* ------------------------------------------------------------------ */

function savesDirOf(baseDir, id) {
  return path.join(gameDirOf(baseDir, id), 'saves');
}

/* Минимальный NBT-ридер: нужен только для чтения level.dat. */
function readNbt(buf) {
  let off = 0;
  const u8 = () => buf.readUInt8(off++);
  const i8 = () => buf.readInt8(off++);
  const u16 = () => {
    const v = buf.readUInt16BE(off);
    off += 2;
    return v;
  };
  const i16 = () => {
    const v = buf.readInt16BE(off);
    off += 2;
    return v;
  };
  const i32 = () => {
    const v = buf.readInt32BE(off);
    off += 4;
    return v;
  };
  const i64 = () => {
    const v = buf.readBigInt64BE(off);
    off += 8;
    return Number(v);
  };
  const f32 = () => {
    const v = buf.readFloatBE(off);
    off += 4;
    return v;
  };
  const f64 = () => {
    const v = buf.readDoubleBE(off);
    off += 8;
    return v;
  };
  const str = () => {
    const len = u16();
    const s = buf.toString('utf8', off, off + len);
    off += len;
    return s;
  };
  function payload(type) {
    switch (type) {
      case 1:
        return i8();
      case 2:
        return i16();
      case 3:
        return i32();
      case 4:
        return i64();
      case 5:
        return f32();
      case 6:
        return f64();
      case 7: {
        const n = i32();
        const a = buf.subarray(off, off + Math.max(0, n));
        off += Math.max(0, n);
        return a;
      }
      case 8:
        return str();
      case 9: {
        const et = u8();
        const n = i32();
        const arr = [];
        for (let i = 0; i < n; i++) arr.push(payload(et));
        return arr;
      }
      case 10: {
        const obj = {};
        for (;;) {
          const t = u8();
          if (t === 0) break;
          const name = str();
          obj[name] = payload(t);
        }
        return obj;
      }
      case 11: {
        const n = i32();
        const a = [];
        for (let i = 0; i < n; i++) a.push(i32());
        return a;
      }
      case 12: {
        const n = i32();
        const a = [];
        for (let i = 0; i < n; i++) a.push(i64());
        return a;
      }
      default:
        return null;
    }
  }
  const rootType = u8();
  if (rootType !== 10) return null;
  str(); // имя корневого тега
  return payload(10);
}

function parseLevelDat(buf) {
  try {
    const root = readNbt(zlib.gunzipSync(buf));
    const d = root && root.Data;
    if (!d) return null;
    return {
      name: typeof d.LevelName === 'string' ? d.LevelName : '',
      gameMode: typeof d.GameType === 'number' ? d.GameType : null,
      hardcore: Boolean(d.hardcore),
      lastPlayed: typeof d.LastPlayed === 'number' && d.LastPlayed > 0 ? d.LastPlayed : null,
      dataVersion: typeof d.DataVersion === 'number' ? d.DataVersion : null,
    };
  } catch {
    return null;
  }
}

async function dirSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) {
      try {
        total += (await fsp.stat(full)).size;
      } catch {
        // ignore
      }
    }
  }
  return total;
}

async function listWorlds(baseDir, id) {
  const dir = savesDirOf(baseDir, id);
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const worlds = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folder = entry.name;
    const full = path.join(dir, folder);
    let info = null;
    let lastPlayed = 0;
    try {
      const levelDat = await fsp.readFile(path.join(full, 'level.dat'));
      info = parseLevelDat(levelDat);
      if (info && info.lastPlayed) lastPlayed = info.lastPlayed;
    } catch {
      info = null;
    }
    if (!lastPlayed) {
      try {
        lastPlayed = (await fsp.stat(full)).mtimeMs;
      } catch {
        lastPlayed = 0;
      }
    }
    const size = await dirSize(full);
    const mode = info && info.gameMode != null ? GAME_MODE_LABELS[info.gameMode] || '' : '';
    worlds.push({
      folder,
      name: (info && info.name) || folder,
      gameMode: mode,
      hardcore: Boolean(info && info.hardcore),
      lastPlayed,
      size,
    });
  }
  worlds.sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
  return worlds;
}

async function deleteWorld(baseDir, id, folder) {
  const safe = assertFile(folder);
  await fsp.rm(path.join(savesDirOf(baseDir, id), safe), { recursive: true, force: true });
}

module.exports = {
  GAME_MODE_LABELS,
  sanitizeName,
  instancesRoot,
  instanceDir,
  gameDirOf,
  listInstances,
  readInstance,
  createInstance,
  updateInstance,
  deleteInstance,
  touchPlayed,
  migrateLegacyGameFiles,
  ensureDefaultInstance,
  modsDirOf,
  listMods,
  setModEnabled,
  deleteMod,
  addMods,
  savesDirOf,
  listWorlds,
  deleteWorld,
  readModMeta,
  parseLevelDat,
};
