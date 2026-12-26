'use strict';

/**
 * Сетевые помощники: JSON-запросы и загрузка файлов с проверкой SHA-1.
 * Используется глобальный fetch (Node 22 в составе Electron).
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { once } = require('events');

const USER_AGENT = 'Kubolit/1.0 (+https://github.com/ElyPrismLauncher/Launcher)';

class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status}: ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Таймаут запроса')), ms);
  return {
    signal: controller.signal,
    done: () => clearTimeout(timer),
  };
}

async function fetchJson(url, { timeoutMs = 30000, headers = {} } = {}) {
  const { signal, done } = withTimeout(timeoutMs);
  try {
    const res = await fetch(url, {
      signal,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers },
    });
    if (!res.ok) throw new HttpError(res.status, url);
    return await res.json();
  } finally {
    done();
  }
}

/** Быстрая проверка уже скачанного файла: совпадает ли размер. */
async function fileLooksComplete(file, { sha1, size }) {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) return false;
    if (typeof size === 'number' && size >= 0) return st.size === size;
    if (!sha1) return st.size > 0;
    // Размер неизвестен, но есть SHA-1 — проверяем хэш.
    return (await sha1OfFile(file)) === String(sha1).toLowerCase();
  } catch {
    return false;
  }
}

async function sha1OfFile(file) {
  const hash = crypto.createHash('sha1');
  await new Promise((resolve, reject) => {
    fs.createReadStream(file)
      .on('data', (d) => hash.update(d))
      .on('end', resolve)
      .on('error', reject);
  });
  return hash.digest('hex');
}

/**
 * Скачивает один файл: докачка не поддерживается, зато есть повторы и проверка целостности.
 * @param {{url:string,dest:string,sha1?:string,size?:number,name?:string,retries?:number}} item
 * @param {{onBytes?:(n:number)=>void}} options
 */
async function downloadOne(item, { onBytes } = {}) {
  const { url, dest, sha1, size, retries = 3 } = item;
  if (!url) throw new Error(`Нет URL для ${item.name || dest}`);
  if (await fileLooksComplete(dest, { sha1, size })) return { skipped: true, bytes: 0 };

  await fsp.mkdir(path.dirname(dest), { recursive: true });
  let lastErr = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const tmp = `${dest}.part`;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new HttpError(res.status, url);
      if (!res.body) throw new Error('Пустой ответ сервера');

      const ws = fs.createWriteStream(tmp);
      const hash = sha1 ? crypto.createHash('sha1') : null;
      let received = 0;
      try {
        for await (const chunk of res.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (hash) hash.update(buf);
          received += buf.length;
          if (onBytes) onBytes(buf.length);
          if (!ws.write(buf)) await once(ws, 'drain');
        }
        await new Promise((resolve, reject) => ws.end((err) => (err ? reject(err) : resolve())));
      } catch (err) {
        ws.destroy();
        throw err;
      }

      if (sha1 && hash.digest('hex').toLowerCase() !== String(sha1).toLowerCase()) {
        throw new Error('файл повреждён (SHA-1 не совпадает)');
      }
      if (typeof size === 'number' && size >= 0 && received !== size) {
        throw new Error(`неполная загрузка (${received} из ${size} байт)`);
      }
      await fsp.rename(tmp, dest);
      return { skipped: false, bytes: received };
    } catch (err) {
      lastErr = err;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (attempt < retries) await sleep(500 * (attempt + 1));
    }
  }

  throw new Error(`Не удалось скачать ${item.name || path.basename(dest)}: ${lastErr ? lastErr.message : 'неизвестная ошибка'}`);
}

/**
 * Параллельная загрузка набора файлов с общим прогрессом.
 * items: [{url, dest, sha1, size, name}]
 */
async function downloadAll(items, { concurrency = 8, onProgress, onFile } = {}) {
  const list = items || [];
  const total = list.reduce((sum, it) => sum + (Number(it.size) > 0 ? Number(it.size) : 0), 0);
  let done = 0;
  let filesDone = 0;
  let lastEmit = 0;

  const emit = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < 100) return;
    lastEmit = now;
    onProgress({
      done: total ? Math.min(done, total) : done,
      total,
      filesDone,
      filesTotal: list.length,
    });
  };

  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= list.length) return;
      const item = list[index];
      if (onFile) onFile(item);
      await downloadOne(item, {
        onBytes: (n) => {
          done += n;
          emit(false);
        },
      });
      filesDone += 1;
      emit(false);
    }
  };

  if (list.length > 0) {
    const workers = Math.max(1, Math.min(concurrency, list.length));
    await Promise.all(Array.from({ length: workers }, () => worker()));
  }
  emit(true);
  return { bytes: done, files: list.length };
}

module.exports = { HttpError, sleep, fetchJson, downloadOne, downloadAll, fileLooksComplete, sha1OfFile, USER_AGENT };
