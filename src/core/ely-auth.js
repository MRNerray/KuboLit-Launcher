'use strict';

/**
 * Авторизация Ely.by через OAuth2 Device Code Flow — тот же протокол,
 * что используется в ElyPrismLauncher (launcher/minecraft/auth/steps/ElyDeviceCodeStep.cpp):
 *   client_id = pineconemc
 *   scope     = account_info offline_access minecraft_server_session
 *   devicecode/token: https://account.ely.by/api/oauth2/v1/...
 * Токен OAuth2 используется и как Yggdrasil-токен (ElyYggdrasilTokenStep), а профиль
 * берётся с https://account.ely.by/api/mojang/services/minecraft/profile (MinecraftProfileStepEly).
 */

const crypto = require('crypto');
const { fetchJson, USER_AGENT } = require('./net');

const CLIENT_ID = 'pineconemc';
const SCOPE = 'account_info offline_access minecraft_server_session';
const DEVICE_URL = 'https://account.ely.by/api/oauth2/v1/devicecode';
const TOKEN_URL = 'https://account.ely.by/api/oauth2/v1/token';
const PROFILE_URL = 'https://account.ely.by/api/mojang/services/minecraft/profile';

function abortError() {
  return Object.assign(new Error('Вход отменён'), { code: 'ABORTED' });
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
    }
  });
}

async function postForm(url, params, { signal } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: new URLSearchParams(params).toString(),
      signal,
    });
  } catch {
    if (signal && signal.aborted) throw abortError();
    throw new Error('Нет связи с сервером Ely.by — проверьте подключение к интернету');
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    // тело может быть пустым
  }
  return { ok: res.ok, status: res.status, json };
}

/** Шаг 1: запрашиваем код подтверждения. */
async function requestDeviceCode() {
  const r = await postForm(DEVICE_URL, { client_id: CLIENT_ID, scope: SCOPE });
  const j = r.json || {};
  if (!r.ok || !j.device_code || !j.user_code) {
    throw new Error('Ely.by: не удалось начать вход — ' + (j.error_description || j.error || `HTTP ${r.status}`));
  }
  return {
    deviceCode: j.device_code,
    userCode: j.user_code,
    verificationUri: j.verification_uri || 'https://account.ely.by/code',
    verificationUriComplete: j.verification_uri_complete || `${j.verification_uri || 'https://account.ely.by/code'}?user_code=${encodeURIComponent(j.user_code)}`,
    expiresIn: j.expires_in || 600,
    interval: j.interval || 5,
  };
}

/** Шаг 2: опрашиваем сервер, пока пользователь не подтвердит код в браузере. */
async function pollDeviceToken(device, { signal } = {}) {
  let interval = Math.max(1, Number(device.interval) || 5);
  const deadline = Date.now() + (Number(device.expiresIn) || 600) * 1000;

  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw abortError();
    await sleepAbortable(interval * 1000, signal);
    if (signal && signal.aborted) throw abortError();

    const r = await postForm(
      TOKEN_URL,
      {
        client_id: CLIENT_ID,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: device.deviceCode,
      },
      { signal }
    );
    const j = r.json || {};

    if (r.ok && j.access_token) return j;
    if (j.error === 'authorization_pending') continue;
    if (j.error === 'slow_down') {
      interval += 5;
      continue;
    }
    if (j.error === 'expired_token') throw new Error('Код подтверждения истёк — попробуйте снова');
    if (j.error === 'access_denied') throw new Error('Вход через Ely.by отклонён');
    if (r.status >= 500) continue; // временная ошибка сервера — пробуем ещё раз
    throw new Error('Ely.by: ' + (j.error_description || j.error || `HTTP ${r.status}`));
  }
  throw new Error('Код подтверждения истёк — попробуйте снова');
}

/** Обновление access_token по refresh_token. */
async function refreshAccessToken(refreshToken) {
  if (!refreshToken) throw Object.assign(new Error('Нет токена обновления'), { code: 'REFRESH_FAILED' });
  const r = await postForm(TOKEN_URL, {
    client_id: CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  const j = r.json || {};
  if (!r.ok || !j.access_token) {
    throw Object.assign(new Error('Ely.by: ' + (j.error_description || j.error || `HTTP ${r.status}`)), { code: 'REFRESH_FAILED' });
  }
  return j;
}

/** Профиль игрока (id, никнейм, активный скин). */
async function fetchProfile(accessToken) {
  const data = await fetchJson(PROFILE_URL, { headers: { Authorization: 'Bearer ' + accessToken } });
  if (!data || !data.id || !data.name) throw new Error('Ely.by: некорректный ответ профиля');
  const skins = Array.isArray(data.skins) ? data.skins : [];
  const active = skins.find((s) => s && s.state === 'ACTIVE' && s.url);
  return {
    id: String(data.id).replace(/-/g, ''),
    name: String(data.name),
    skinUrl: active
      ? String(active.url).replace('http://textures.minecraft.net', 'https://textures.minecraft.net')
      : '',
  };
}

/** Собираем объект аккаунта для хранения. */
function toAccount(tokenResponse, profile) {
  return {
    type: 'ely',
    id: profile.id,
    name: profile.name,
    skinUrl: profile.skinUrl || '',
    accessToken: tokenResponse.access_token,
    refreshToken: tokenResponse.refresh_token || '',
    expiresAt: Date.now() + (Number(tokenResponse.expires_in) || 3600) * 1000,
  };
}

/** Офлайн-аккаунт: UUID как UUID.nameUUIDFromBytes("OfflinePlayer:" + ник) в Java. */
function offlineAccount(name) {
  const digest = crypto.createHash('md5').update('OfflinePlayer:' + name, 'utf8').digest();
  digest[6] = (digest[6] & 0x0f) | 0x30;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  return {
    type: 'offline',
    id: digest.toString('hex'),
    name,
    skinUrl: '',
    accessToken: '',
    refreshToken: '',
    expiresAt: 0,
  };
}

module.exports = {
  CLIENT_ID,
  requestDeviceCode,
  pollDeviceToken,
  refreshAccessToken,
  fetchProfile,
  toAccount,
  offlineAccount,
};
