'use strict';

/**
 * «Что нового» — описание изменений версии Minecraft на русском языке.
 * Источник: русская Minecraft Wiki (ru.minecraft.wiki, MediaWiki API).
 * Wikitext превращается в простые блоки (заголовки, подзаголовки, пункты списков, абзацы),
 * чтобы рендерер показывал только текст без какой-либо HTML-разметки.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawnSync } = require('child_process');

const WIKI_API = 'https://ru.minecraft.wiki/api.php';
const WIKI_BASE = 'https://ru.minecraft.wiki/';
const USER_AGENT = 'Kubolit/1.0 (changelog; https://github.com/ElyPrismLauncher/Launcher)';
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_BLOCKS = 180;
const MAX_SUMMARY = 420;

const SKIP_SECTIONS = new Set([
  'видео',
  'примечания',
  'примечание',
  'навигация',
  'ссылки',
  'см. также',
  'галерея',
  'интересные факты',
]);

/* ------------------------------------------------------------------ */
/* Сеть                                                                */
/* ------------------------------------------------------------------ */

async function requestText(url) {
  let fetchError = null;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) return await res.text();
    fetchError = new Error(`HTTP ${res.status}`);
  } catch (err) {
    fetchError = err;
  }
  // запасной вариант для Windows: системный curl (есть в Windows 10+)
  if (process.platform === 'win32') {
    try {
      const r = spawnSync('curl.exe', ['-s', '-L', '--max-time', '30', '-A', USER_AGENT, url], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 35000,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (r && r.status === 0 && r.stdout) return r.stdout;
    } catch {
      // игнорируем и отдаём ошибку выше
    }
  }
  throw new Error('Нет связи с ru.minecraft.wiki' + (fetchError && fetchError.message ? ` (${fetchError.message})` : ''));
}

/** Возвращает { title, wikitext } или null, если статьи для версии нет. */
async function fetchWikitext(versionId) {
  const url = `${WIKI_API}?action=parse&page=${encodeURIComponent(versionId)}&prop=wikitext&format=json&formatversion=2&redirects=1`;
  const raw = await requestText(url);
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('ru.minecraft.wiki вернула неожиданный ответ');
  }
  if (json && json.error) {
    const code = String(json.error.code || '');
    if (/missing|notfound|nosuch|invalidtitle/i.test(code)) return null;
    throw new Error('ru.minecraft.wiki: ' + (json.error.info || code || 'ошибка'));
  }
  const parse = json && json.parse;
  if (!parse || typeof parse.wikitext !== 'string') return null;
  return { title: parse.title || versionId, wikitext: parse.wikitext };
}

/* ------------------------------------------------------------------ */
/* Разбор wikitext                                                     */
/* ------------------------------------------------------------------ */

function findTemplateEnd(text, start) {
  let depth = 0;
  for (let i = start; i < text.length - 1; i++) {
    if (text[i] === '{' && text[i + 1] === '{') {
      depth++;
      i++;
      continue;
    }
    if (text[i] === '}' && text[i + 1] === '}') {
      depth--;
      i++;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Шаблон {{Исправления|...}} превращаем в обычные пункты: «;Группа» и «*Описание ошибки». */
function fixesTemplateToLines(inner) {
  const out = [];
  let current = null;
  for (const rawLine of String(inner || '').split(/\r?\n/)) {
    let t = rawLine.trim();
    if (!t) continue;
    if (t.startsWith('|')) t = t.slice(1).trim();
    if (!t) continue;
    if (t.startsWith(';')) {
      const group = t.slice(1).trim();
      if (group) out.push(`; ${group}`);
      current = null;
      continue;
    }
    const bug = t.match(/^(\d{3,8})\s*\|\s*(.*)$/);
    if (bug) {
      const desc = bug[2].trim();
      if (desc) {
        out.push(`* ${desc}`);
        current = out.length - 1;
      }
      continue;
    }
    if (/^[^|=]{1,40}=/.test(t)) {
      current = null; // служебные параметры вроде «проект=MC»
      continue;
    }
    if (current !== null) out[current] += ' ' + t;
  }
  return out.join('\n');
}

function replaceFixesTemplates(text) {
  const re = /\{\{\s*Исправления/gi;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index;
    if (start < last) continue;
    const end = findTemplateEnd(text, start);
    if (end === -1) break;
    const inner = text.slice(start + m[0].length, end - 2);
    out += text.slice(last, start) + '\n' + fixesTemplateToLines(inner) + '\n';
    last = end;
    re.lastIndex = end;
  }
  return out + text.slice(last);
}

function removeTemplates(text) {
  let t = text.replace(/\{\{\s*(?:main|основная статья|main article|см\. также)\s*\|([^{}]*)\}\}/gi, (_m, args) => {
    const title = String(args).split('|')[0].trim();
    return title ? `\n;См. также: ${title}\n` : '';
  });
  let prev;
  do {
    prev = t;
    t = t.replace(/\{\{[^{}]*\}\}/g, '');
  } while (t !== prev);
  return t;
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&minus;/g, '−')
    .replace(/&times;/g, '×')
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(parseInt(d, 10)));
}

/** Очищает одну строку от вики-разметки и оставляет обычный текст. */
function cleanInline(input) {
  let t = String(input || '');
  let prev;
  // файлы и категории
  do {
    prev = t;
    t = t.replace(/\[\[(?:Файл|File|Изображение|Image|Медиа|Media|Категория|Category):[^\[\]]*\]\]/gi, '');
  } while (t !== prev);
  // ссылки [[A|B]] → B, [[A]] → A
  do {
    prev = t;
    t = t.replace(/\[\[(?:[^\[\]|]*\|)?([^\[\]]*)\]\]/g, '$1');
  } while (t !== prev);
  // внешние ссылки
  t = t.replace(/\[(https?:\/\/[^\s\]]+)\s+([^\]]+)\]/g, '$2');
  t = t.replace(/\[(https?:\/\/[^\s\]]+)\]/g, '$1');
  // шаблоны-остатки и HTML-теги
  t = t.replace(/\{\{[^{}]*\}\}/g, '');
  t = t.replace(/\{\{|\}\}/g, '');
  t = t.replace(/<[^>]+>/g, '');
  // жирный и курсив
  t = t.replace(/'''|''/g, '');
  t = t.replace(/__[A-Z]+__/g, '');
  t = decodeEntities(t);
  t = t.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  return t;
}

/**
 * @returns {{summary: string, blocks: Array<{type:'heading'|'subheading'|'item'|'text'|'more', ...}>, totalBlocks: number}}
 */
function parseWikitext(raw, { maxBlocks = MAX_BLOCKS } = {}) {
  let text = String(raw || '').replace(/<!--[\s\S]*?-->/g, '');
  text = replaceFixesTemplates(text);
  text = removeTemplates(text);
  // таблицы, сноски, галереи
  text = text.replace(/\{\|[\s\S]*?\|\}/g, '');
  text = text.replace(/<ref[^>]*\/>/gi, '');
  text = text.replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '');
  text = text.replace(/<gallery[^>]*>[\s\S]*?<\/gallery>/gi, '');
  text = text.replace(/<references[^>]*\/>/gi, '');
  text = text.replace(/<references[^>]*>[\s\S]*?<\/references>/gi, '');
  text = text.replace(/<\/?(?:onlyinclude|noinclude|includeonly)>/gi, '');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/__[A-Z]+__/g, '');

  const blocks = [];
  const leadParts = [];
  let seenHeading = false;
  let skipping = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const headingMatch = line.match(/^(={2,6})\s*(.+?)\s*\1\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const heading = cleanInline(headingMatch[2]);
      seenHeading = true;
      skipping = !heading || SKIP_SECTIONS.has(heading.toLowerCase());
      if (!skipping) blocks.push({ type: 'heading', level: Math.min(level, 3), text: heading });
      continue;
    }
    if (skipping) continue;

    // межъязыковые ссылки и категории
    if (/^\[\[(?:[a-z-]{2,8}|lzh):/i.test(line) && /\]\]$/.test(line)) continue;
    if (/^\[\[(?:Категория|Category):/i.test(line)) continue;
    if (/^\[\[(?:Файл|File|Изображение|Image|Медиа|Media):/i.test(line)) continue;

    // списки
    const listMatch = line.match(/^([*#]+)\s*(.*)$/);
    if (listMatch) {
      const depth = Math.min(listMatch[1].length - 1, 2);
      const t = cleanInline(listMatch[2]);
      if (t) blocks.push({ type: 'item', depth, text: t });
      continue;
    }
    // «; Заголовок» — подзаголовок списка определений
    if (line.startsWith(';')) {
      const t = cleanInline(line.slice(1));
      if (t) {
        if (seenHeading) blocks.push({ type: 'subheading', text: t });
        else leadParts.push(t);
      }
      continue;
    }
    // строка из одного жирного фрагмента — название блока/предмета
    if (/^'''.*'''\s*$/.test(line)) {
      const t = cleanInline(line);
      if (t) {
        if (seenHeading) blocks.push({ type: 'subheading', text: t });
        else leadParts.push(t);
      }
      continue;
    }
    // мусор от разметки
    if (/^[\{\}\|]+$/.test(line)) continue;
    if (line.startsWith('{|') || line.startsWith('|') || line.startsWith('!')) continue;
    if (line.startsWith('{{') || line.startsWith('}}')) continue;

    const t = cleanInline(line);
    if (!t) continue;
    if (!seenHeading) leadParts.push(t);
    else blocks.push({ type: 'text', text: t });
  }

  // Вступление статьи — краткая сводка
  let summary = leadParts.join(' ').replace(/\s+/g, ' ').trim();
  if (summary.length > MAX_SUMMARY) {
    const cut = summary.slice(0, MAX_SUMMARY);
    const dot = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    summary = dot > 200 ? cut.slice(0, dot + 1) : cut.trimEnd() + '…';
  }

  // Ограничиваем объём: длинные списки исправлений не нужны целиком
  const contentTypes = new Set(['item', 'subheading', 'text']);
  const result = [];
  let kept = 0;
  let omitted = 0;
  let total = 0;
  for (const block of blocks) {
    if (contentTypes.has(block.type)) {
      total++;
      if (kept >= maxBlocks) {
        omitted++;
        continue;
      }
      kept++;
    }
    result.push(block);
  }
  while (result.length && result[result.length - 1].type === 'heading') result.pop();
  if (omitted > 0) result.push({ type: 'more', omitted });

  return { summary, blocks: result, totalBlocks: total };
}

function wikiUrl(title) {
  return encodeURI(WIKI_BASE + String(title || '').replace(/ /g, '_'));
}

/* ------------------------------------------------------------------ */
/* Публичный API                                                       */
/* ------------------------------------------------------------------ */

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Возвращает описание изменений версии на русском языке.
 * @param {string} versionId например «1.21.4» или «24w45a»
 * @param {{cacheDir?: string}} options
 */
async function getChangelog(versionId, { cacheDir } = {}) {
  const id = String(versionId || '').trim();
  if (!id || !/^[A-Za-z0-9._\-+ ]{1,48}$/.test(id)) {
    return { ok: false, error: 'Некорректный идентификатор версии' };
  }

  const cacheFile = cacheDir ? path.join(cacheDir, `${safeName(id)}.json`) : null;
  let cached = null;
  if (cacheFile) {
    try {
      cached = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
    } catch {
      cached = null;
    }
    if (cached && cached.ok && cached.version === id && cached.fetchedAt && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return cached;
    }
  }

  try {
    const page = await fetchWikitext(id);
    if (!page) {
      return { ok: false, code: 'not_found', version: id, error: `В русской Minecraft Wiki нет статьи для версии ${id}` };
    }
    const parsed = parseWikitext(page.wikitext);
    const res = {
      ok: true,
      version: id,
      title: page.title,
      url: wikiUrl(page.title),
      source: 'ru.minecraft.wiki',
      fetchedAt: Date.now(),
      summary: parsed.summary,
      blocks: parsed.blocks,
      totalBlocks: parsed.totalBlocks,
    };
    if (cacheFile) {
      try {
        await fsp.mkdir(cacheDir, { recursive: true });
        await fsp.writeFile(cacheFile, JSON.stringify(res), 'utf8');
      } catch {
        // кэш не критичен
      }
    }
    return res;
  } catch (err) {
    if (cached && cached.ok) return { ...cached, stale: true };
    return { ok: false, error: (err && err.message) || 'Не удалось загрузить описание изменений' };
  }
}

module.exports = { getChangelog, parseWikitext, cleanInline, fetchWikitext, wikiUrl };
