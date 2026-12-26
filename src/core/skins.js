'use strict';

/**
 * Смена скина.
 *
 * Microsoft (Minecraft Services API, как в Prism Launcher / ElyPrismLauncher, SkinRequests.cpp):
 *   POST   https://api.minecraftservices.com/minecraft/profile/skins        multipart: variant=classic|slim, file=PNG
 *   DELETE https://api.minecraftservices.com/minecraft/profile/skins/active сброс активного скина
 *
 * Ely.by публичного API загрузки скина не предоставляет (в документации описана только выдача
 * скинов через skinsystem.ely.by; запросы к authserver.ely.by/api/account/skin отвечают 404),
 * поэтому для Ely.by скин меняется на сайте ely.by/skins.
 */

const SKIN_URL = 'https://api.minecraftservices.com/minecraft/profile/skins';
const SKIN_RESET_URL = 'https://api.minecraftservices.com/minecraft/profile/skins/active';
const MAX_SKIN_BYTES = 1024 * 1024; // 1 МБ — с запасом (обычный скин 64×64 весит единицы КБ)
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const USER_AGENT = 'Kubolit/1.0 (+https://github.com/ElyPrismLauncher/Launcher)';

/** Проверяет, что буфер — PNG-скин Minecraft (64×64 или 64×32). */
function inspectSkin(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, error: 'Файл пуст' };
  if (buffer.length > MAX_SKIN_BYTES) {
    return { ok: false, error: `Файл слишком большой (${Math.round(buffer.length / 1024)} КБ, допустимо до ${MAX_SKIN_BYTES / (1024 * 1024)} МБ)` };
  }
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, error: 'Это не PNG-файл. Нужен скин в формате PNG 64×64' };
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!((width === 64 && height === 64) || (width === 64 && height === 32))) {
    return { ok: false, error: `Нужен скин 64×64 (или 64×32), а этот файл — ${width}×${height}` };
  }
  return { ok: true, width, height };
}

/** Понятный текст ошибки по ответу Minecraft Services API. */
function describeSkinError(status, data) {
  const code = (data && (data.errorMessage || data.error || data.message)) || '';
  if (status === 401) return 'Сессия Minecraft истекла — войдите в аккаунт снова';
  if (status === 403) return 'Нет доступа к смене скина: ' + (code || 'аккаунт не подтверждён') + '. Проверьте, что на minecraft.net выбран никнейм';
  if (status === 400) return 'Скин отклонён: ' + (code || 'неверный файл (нужен PNG 64×64)');
  if (status === 429) return 'Слишком много попыток смены скина — попробуйте позже';
  if (status === 413) return 'Файл скина слишком большой';
  return `Не удалось ${code ? `(${code})` : ''}: сервер ответил HTTP ${status}`.replace('  ', ' ');
}

async function sendSkinRequest(url, { method = 'POST', token, body, headers = {} } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', Authorization: 'Bearer ' + token, ...headers },
      body,
    });
  } catch {
    throw new Error('Нет связи с серверами Minecraft — проверьте подключение к интернету');
  }
  let data = {};
  try {
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { errorMessage: text.slice(0, 300) };
      }
    }
  } catch {
    data = {};
  }
  return { ok: res.ok, status: res.status, data };
}

/** Активный URL скина из профиля (ответ /minecraft/profile или /minecraft/profile/skins). */
function activeSkinUrl(profile) {
  const skins = profile && Array.isArray(profile.skins) ? profile.skins : [];
  const active = skins.find((s) => s && s.state === 'ACTIVE' && s.url);
  return active ? String(active.url).replace('http://textures.minecraft.net', 'https://textures.minecraft.net') : '';
}

/** Загрузка скина в аккаунт Microsoft. model: 'classic' | 'slim'. */
async function uploadMsaSkin(token, buffer, model = 'classic') {
  if (!token) return { ok: false, error: 'Нет токена Minecraft — войдите в аккаунт заново' };
  const variant = model === 'slim' ? 'slim' : 'classic';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'image/png' }), 'skin.png');
  form.append('variant', variant);
  const r = await sendSkinRequest(SKIN_URL, { method: 'POST', token, body: form });
  if (!r.ok) return { ok: false, status: r.status, error: describeSkinError(r.status, r.data) };
  return { ok: true, skinUrl: activeSkinUrl(r.data), profile: r.data };
}

/** Сброс активного скина (аккаунт возвращается к стандартному). */
async function resetMsaSkin(token) {
  if (!token) return { ok: false, error: 'Нет токена Minecraft — войдите в аккаунт заново' };
  const r = await sendSkinRequest(SKIN_RESET_URL, { method: 'DELETE', token });
  if (!r.ok) return { ok: false, status: r.status, error: describeSkinError(r.status, r.data) };
  return { ok: true, skinUrl: activeSkinUrl(r.data), profile: r.data };
}

module.exports = { MAX_SKIN_BYTES, inspectSkin, uploadMsaSkin, resetMsaSkin, activeSkinUrl };
