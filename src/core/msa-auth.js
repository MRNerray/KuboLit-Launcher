'use strict';

/**
 * Вход через Microsoft (Minecraft Java Edition) — та же цепочка, что в ElyPrismLauncher
 * (launcher/minecraft/auth/AuthFlow.cpp, MSADeviceCodeStep.cpp, XboxUserStep.cpp,
 * XboxAuthorizationStep.cpp, LauncherLoginStep.cpp, EntitlementsStep.cpp, MinecraftProfileStep.cpp):
 *   OAuth2 Device Code → Xbox Live (RPS) → XSTS (rp://api.minecraftservices.com/) →
 *   api.minecraftservices.com/launcher/login → лицензия → профиль Minecraft.
 *
 * client_id — Launcher_MSA_CLIENT_ID из CMakeLists.txt оригинала.
 */

const crypto = require('crypto');
const { USER_AGENT } = require('./net');

const CLIENT_ID = 'c36a9fb6-4f2a-41ff-90bd-ae7cc92031eb';
const SCOPE = 'XboxLive.SignIn XboxLive.offline_access';
const DEVICE_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode';
const TOKEN_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
const XBL_URL = 'https://user.auth.xboxlive.com/user/authenticate';
const XSTS_URL = 'https://xsts.auth.xboxlive.com/xsts/authorize';
const MC_LOGIN_URL = 'https://api.minecraftservices.com/launcher/login';
const ENTITLEMENTS_URL = 'https://api.minecraftservices.com/entitlements/license';
const PROFILE_URL = 'https://api.minecraftservices.com/minecraft/profile';

const XSTS_ERRORS = {
  2148916233: 'У аккаунта Microsoft нет профиля Xbox — создайте его на xbox.com и повторите вход',
  2148916235: 'Xbox Live недоступен в регионе аккаунта',
  2148916236: 'Требуется подтверждение возраста — войдите на xbox.com под взрослым аккаунтом',
  2148916237: 'Требуется подтверждение возраста — войдите на xbox.com под взрослым аккаунтом',
  2148916238: 'Детский аккаунт — взрослый должен добавить его в семью Microsoft (account.microsoft.com/family)',
};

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

/** Универсальный запрос: form / json / bearer-токен. Возвращает { ok, status, data }. */
async function request(url, { method = 'GET', form, json, token, signal } = {}) {
  const headers = { Accept: 'application/json', 'User-Agent': USER_AGENT };
  let body;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (json) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }
  if (token) headers.Authorization = 'Bearer ' + token;

  let res;
  try {
    res = await fetch(url, { method, headers, body, signal });
  } catch {
    if (signal && signal.aborted) throw abortError();
    throw new Error('Нет связи с серверами Microsoft — проверьте подключение к интернету');
  }
  let data = {};
  try {
    data = (await res.json()) || {};
  } catch {
    data = {};
  }
  return { ok: res.ok, status: res.status, data };
}

/* ------------------------------------------------------------------ */
/* OAuth2 Device Code                                                  */
/* ------------------------------------------------------------------ */

async function requestDeviceCode() {
  const r = await request(DEVICE_URL, { method: 'POST', form: { client_id: CLIENT_ID, scope: SCOPE } });
  const d = r.data || {};
  if (!r.ok || !d.device_code || !d.user_code) {
    throw new Error('Microsoft: не удалось начать вход — ' + (d.error_description || d.error || `HTTP ${r.status}`));
  }
  const uri = d.verification_uri || 'https://www.microsoft.com/link';
  return {
    deviceCode: d.device_code,
    userCode: d.user_code,
    verificationUri: uri,
    verificationUriComplete: uri,
    expiresIn: d.expires_in || 900,
    interval: d.interval || 5,
    message: d.message || '',
  };
}

async function pollDeviceToken(device, { signal } = {}) {
  let interval = Math.max(1, Number(device.interval) || 5);
  const deadline = Date.now() + (Number(device.expiresIn) || 900) * 1000;

  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw abortError();
    await sleepAbortable(interval * 1000, signal);
    if (signal && signal.aborted) throw abortError();

    const r = await request(TOKEN_URL, {
      method: 'POST',
      form: {
        client_id: CLIENT_ID,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: device.deviceCode,
      },
      signal,
    });
    const d = r.data || {};

    if (r.ok && d.access_token) return d;
    if (d.error === 'authorization_pending') continue;
    if (d.error === 'slow_down') {
      interval += 5;
      continue;
    }
    if (d.error === 'expired_token') throw new Error('Код подтверждения истёк — попробуйте снова');
    if (d.error === 'authorization_declined' || d.error === 'access_denied') throw new Error('Вход через Microsoft отклонён');
    if (r.status >= 500) continue;
    throw new Error('Microsoft: ' + (d.error_description || d.error || `HTTP ${r.status}`));
  }
  throw new Error('Код подтверждения истёк — попробуйте снова');
}

async function refreshMicrosoftToken(refreshToken) {
  if (!refreshToken) throw Object.assign(new Error('Нет токена обновления Microsoft'), { code: 'REFRESH_FAILED' });
  const r = await request(TOKEN_URL, {
    method: 'POST',
    form: { client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: refreshToken, scope: SCOPE },
  });
  if (!r.ok || !r.data.access_token) {
    throw Object.assign(new Error('Microsoft: ' + (r.data.error_description || r.data.error || `HTTP ${r.status}`)), { code: 'REFRESH_FAILED' });
  }
  return r.data;
}

/* ------------------------------------------------------------------ */
/* Xbox Live → XSTS → Minecraft                                        */
/* ------------------------------------------------------------------ */

async function authenticateXbox(msAccessToken) {
  const r = await request(XBL_URL, {
    method: 'POST',
    json: {
      Properties: {
        AuthMethod: 'RPS',
        SiteName: 'user.auth.xboxlive.com',
        RpsTicket: `d=${msAccessToken}`,
      },
      RelyingParty: 'http://auth.xboxlive.com',
      TokenType: 'JWT',
    },
  });
  const d = r.data || {};
  const uhs = (((d.DisplayClaims || {}).xui || [])[0] || {}).uhs || '';
  if (!r.ok || !d.Token) {
    throw new Error('Xbox Live: не удалось подтвердить вход' + (d.XErr ? ` (код ${d.XErr})` : ''));
  }
  return { token: d.Token, uhs };
}

async function authorizeXsts(xblToken) {
  const r = await request(XSTS_URL, {
    method: 'POST',
    json: {
      Properties: { SandboxId: 'RETAIL', UserTokens: [xblToken] },
      RelyingParty: 'rp://api.minecraftservices.com/',
      TokenType: 'JWT',
    },
  });
  const d = r.data || {};
  if (!r.ok || !d.Token) {
    const code = d.XErr;
    const message = (code && XSTS_ERRORS[code]) || ('Xbox: ошибка авторизации' + (code ? ` (код ${code})` : ''));
    throw new Error(message);
  }
  const uhs = (((d.DisplayClaims || {}).xui || [])[0] || {}).uhs || '';
  return { token: d.Token, uhs };
}

async function loginMinecraft(xstsToken, uhs) {
  const r = await request(MC_LOGIN_URL, {
    method: 'POST',
    json: { xtoken: `XBL3.0 x=${uhs};${xstsToken}`, platform: 'PC_LAUNCHER' },
  });
  const d = r.data || {};
  if (!r.ok || !d.access_token) {
    throw new Error('Minecraft: не удалось получить токен' + (d.errorMessage ? ` — ${d.errorMessage}` : ''));
  }
  return { accessToken: d.access_token, expiresIn: Number(d.expires_in) || 86400 };
}

async function checkEntitlements(mcAccessToken) {
  const url = `${ENTITLEMENTS_URL}?requestId=${encodeURIComponent(crypto.randomUUID())}`;
  const r = await request(url, { token: mcAccessToken });
  if (!r.ok) return null; // проверку не блокируем — профиль ниже всё равно отсечёт аккаунты без игры
  const items = Array.isArray(r.data.items) ? r.data.items : [];
  return items;
}

async function fetchMinecraftProfile(mcAccessToken) {
  const r = await request(PROFILE_URL, { token: mcAccessToken });
  if (r.status === 404) {
    throw new Error('У аккаунта Microsoft нет профиля Minecraft Java Edition — игра не куплена на этом аккаунте');
  }
  const d = r.data || {};
  if (!r.ok || !d.id || !d.name) throw new Error('Minecraft: не удалось получить профиль игрока');
  const skins = Array.isArray(d.skins) ? d.skins : [];
  const active = skins.find((s) => s && s.state === 'ACTIVE' && s.url);
  return {
    id: String(d.id).replace(/-/g, ''),
    name: String(d.name),
    skinUrl: active ? String(active.url).replace('http://textures.minecraft.net', 'https://textures.minecraft.net') : '',
  };
}

/** Полная цепочка: access_token Microsoft → Minecraft-токен и профиль. */
async function completeLogin(msAccessToken) {
  const xbl = await authenticateXbox(msAccessToken);
  const xsts = await authorizeXsts(xbl.token);
  const mc = await loginMinecraft(xsts.token, xsts.uhs || xbl.uhs);

  let items = null;
  try {
    items = await checkEntitlements(mc.accessToken);
  } catch {
    items = null;
  }
  if (Array.isArray(items) && items.length === 0) {
    throw new Error('На аккаунте Microsoft не найдена лицензия Minecraft Java Edition');
  }

  const profile = await fetchMinecraftProfile(mc.accessToken);
  return { mcToken: mc.accessToken, expiresIn: mc.expiresIn, profile };
}

function toAccount(tokenResponse, result) {
  return {
    type: 'msa',
    id: result.profile.id,
    name: result.profile.name,
    skinUrl: result.profile.skinUrl || '',
    accessToken: result.mcToken,
    refreshToken: tokenResponse.refresh_token || '',
    expiresAt: Date.now() + (Number(result.expiresIn) || 86400) * 1000,
  };
}

/** Обновление истёкшего Minecraft-токена по refresh_token Microsoft. */
async function refreshAccount(account) {
  const ms = await refreshMicrosoftToken(account.refreshToken);
  const result = await completeLogin(ms.access_token);
  return {
    ...account,
    id: result.profile.id || account.id,
    name: result.profile.name || account.name,
    skinUrl: result.profile.skinUrl || account.skinUrl || '',
    accessToken: result.mcToken,
    refreshToken: ms.refresh_token || account.refreshToken,
    expiresAt: Date.now() + (Number(result.expiresIn) || 86400) * 1000,
  };
}

module.exports = {
  CLIENT_ID,
  requestDeviceCode,
  pollDeviceToken,
  authenticateXbox,
  authorizeXsts,
  loginMinecraft,
  fetchMinecraftProfile,
  completeLogin,
  toAccount,
  refreshAccount,
};
