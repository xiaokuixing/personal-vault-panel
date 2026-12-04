// OAuth 2.1 authorization server for the /mcp endpoint.
// ----------------------------------------------------------------------------
// Web and mobile chat-AI clients (claude.ai, ChatGPT custom connectors)
// cannot type a static Bearer token into their connector UI — the only
// auth flow they offer is "redirect to a login page" (OAuth 2.1 with
// PKCE, RFC 6749/7636/8414/7591/9728). This module implements exactly
// that, as a single-user authorization server:
//
//   GET  /.well-known/oauth-protected-resource[/mcp]  (RFC 9728)
//   GET  /.well-known/oauth-authorization-server      (RFC 8414)
//   POST /oauth/register                              (RFC 7591, DCR)
//   GET|POST /oauth/authorize                         (login + consent)
//   POST /oauth/token                                 (code + refresh)
//
// There is no separate account system: the authorize login page checks
// the SAME PANEL_PASSWORD secret as /login (one password field, same
// Tabler look), and consent is a single approve/deny page. Each AI
// client logs in once; afterwards refresh tokens silently renew.
//
// Token design (single user, mostly stateless):
//   * access_token — self-contained HMAC-SHA256-signed token
//     ("pv1.<b64url payload>.<b64url sig>", payload {client_id, scope,
//     iat, exp}, 1 h). The signing key is DERIVED from PANEL_PASSWORD,
//     so rotating the panel password invalidates every access token.
//     Verification is local — no storage read on the /mcp hot path.
//   * authorization codes & refresh tokens — random values; only their
//     SHA-256 hashes are stored, in the data/oauth.json slot behind the
//     storage adapter (listOAuth/putOAuth/updateOAuth). Codes live
//     10 minutes and are consumed on ANY token-exchange attempt.
//     Refresh tokens rotate on every use (the old one dies; presenting
//     a rotated-out token again revokes that client's whole refresh
//     family). Stored records carry a fingerprint of PANEL_PASSWORD,
//     so a password rotation kills them too.
//   * Clients are public (no client_secret); PKCE S256 is mandatory.
//
// Wiring lives in src/worker.js: it dispatches the paths above here and
// passes session helpers in (the panel's pv_session cookie counts as
// "already logged in" on the authorize page). When PANEL_PASSWORD is
// unset the Worker's fail-closed gate answers 503 before any of this
// runs — same as every other route.

const ACCESS_TOKEN_TTL_SEC = 60 * 60; // 1 hour
const AUTH_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CLIENTS = 50;
const MAX_USED_REFRESH = 50;
export const OAUTH_SCOPE = 'vault';

const enc = new TextEncoder();

// ---------- small crypto / encoding helpers (Workers + Node >= 18) ----------
function toHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomHex(byteCount) {
  return toHex(crypto.getRandomValues(new Uint8Array(byteCount)));
}
async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
function b64urlEncode(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecodeBytes(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (String(text).length % 4)) % 4);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
// Best-effort constant-time compare (same approach as src/worker.js).
function safeEqual(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  let diff = sa.length ^ sb.length;
  const n = Math.max(sa.length, sb.length);
  for (let i = 0; i < n; i += 1) diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  return diff === 0;
}
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------- password-derived keys -------------------------------------------
// Both the access-token signing key and the stored-record fingerprint
// derive from PANEL_PASSWORD: rotate the password and every OAuth
// credential dies with it (the panel session cookie already behaves
// this way via the same trick in src/worker.js).
let signKeyCache = { password: null, key: null };
async function accessTokenKey(panelPassword) {
  if (signKeyCache.key && signKeyCache.password === panelPassword) return signKeyCache.key;
  const base = await crypto.subtle.importKey('raw', enc.encode(panelPassword), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', base, enc.encode('personal-vault-oauth-signkey-v1'));
  const key = await crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  signKeyCache = { password: panelPassword, key };
  return key;
}
let pwfpCache = { password: null, value: null };
async function passwordFingerprint(panelPassword) {
  if (pwfpCache.value && pwfpCache.password === panelPassword) return pwfpCache.value;
  const key = await crypto.subtle.importKey('raw', enc.encode(panelPassword), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode('personal-vault-oauth-pwfp-v1'));
  pwfpCache = { password: panelPassword, value: toHex(sig) };
  return pwfpCache.value;
}

// ---------- access tokens -----------------------------------------------------
export async function mintAccessToken(env, clientId) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, client_id: clientId, scope: OAUTH_SCOPE, iat: now, exp: now + ACCESS_TOKEN_TTL_SEC };
  const body = `pv1.${b64urlEncode(enc.encode(JSON.stringify(payload)))}`;
  const key = await accessTokenKey(env.PANEL_PASSWORD);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(body));
  return `${body}.${b64urlEncode(sig)}`;
}

// -> payload object, or null for malformed / forged / expired tokens.
export async function verifyAccessToken(env, token) {
  if (!env || !env.PANEL_PASSWORD || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'pv1') return null;
  let payload;
  try {
    const key = await accessTokenKey(env.PANEL_PASSWORD);
    const ok = await crypto.subtle.verify('HMAC', key, b64urlDecodeBytes(parts[2]), enc.encode(`pv1.${parts[1]}`));
    if (!ok) return null;
    payload = JSON.parse(new TextDecoder().decode(b64urlDecodeBytes(parts[1])));
  } catch {
    return null;
  }
  if (!payload || payload.v !== 1 || typeof payload.exp !== 'number') return null;
  if (payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}

// ---------- stored state -------------------------------------------------------
export function emptyOAuthState() {
  return { clients: {}, codes: {}, refresh: {}, used_refresh: [] };
}
function normalizeState(state) {
  const s = state && typeof state === 'object' ? state : {};
  return {
    clients: s.clients && typeof s.clients === 'object' ? s.clients : {},
    codes: s.codes && typeof s.codes === 'object' ? s.codes : {},
    refresh: s.refresh && typeof s.refresh === 'object' ? s.refresh : {},
    used_refresh: Array.isArray(s.used_refresh) ? s.used_refresh : [],
  };
}
// Drop expired codes (called inside write mutators to keep the slot small).
function pruneCodes(state) {
  const now = Date.now();
  for (const [hash, rec] of Object.entries(state.codes)) {
    if (!rec || typeof rec.exp !== 'number' || rec.exp <= now) delete state.codes[hash];
  }
}

// ---------- pages (same self-contained Tabler look as /login) ------------------
const LOGO_SVG = '<svg class="brand-logo" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><linearGradient id="oauth-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#066fd1"/><stop offset="1" stop-color="#04417e"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#oauth-g)"/><circle cx="32" cy="26" r="9" fill="#ffffff"/><path d="M27.75 32 L36.25 32 L40 48.5 L24 48.5 Z" fill="#ffffff"/></svg>';

function pageShell(title, inner) {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-bs-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · 个人仓库</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tabler/core@1.8.0/dist/css/tabler.min.css">
<style>
  body { display: flex; align-items: center; min-height: 100vh; }
  .oauth-card { width: 100%; max-width: 26rem; margin: auto; }
  .brand-logo { width: 3rem; height: 3rem; }
</style>
</head>
<body>
<div class="oauth-card px-3">
  <div class="text-center mb-4">
    ${LOGO_SVG}
    <h1 class="h3 mt-3 mb-1">个人仓库</h1>
  </div>
  ${inner}
</div>
</body>
</html>`;
}

function hiddenInputs(params) {
  return Object.entries(params)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('\n        ');
}

function oauthLoginPage({ params, clientName, error }) {
  const inner = `
  <form method="post" action="/oauth/authorize" autocomplete="off">
    <div class="card">
      <div class="card-body">
        <p class="text-secondary">应用「${escapeHtml(clientName)}」想要接入你的个人仓库。先输入面板密码登录，再确认是否同意。</p>
        ${error ? `<div class="alert alert-danger py-2" role="alert">${escapeHtml(error)}</div>` : ''}
        ${hiddenInputs(params)}
        <label class="form-label" for="pw">面板密码</label>
        <input class="form-control" type="password" id="pw" name="password" autofocus required>
        <button class="btn btn-primary w-100 mt-3" type="submit">登录</button>
      </div>
    </div>
  </form>`;
  return pageShell('授权登录', inner);
}

function oauthConsentPage({ params, clientName }) {
  const inner = `
  <form method="post" action="/oauth/authorize" autocomplete="off">
    <div class="card">
      <div class="card-body">
        <h2 class="h4 mb-2">同意「${escapeHtml(clientName)}」接入？</h2>
        <p class="text-secondary mb-2">同意后，这个应用将能通过 MCP 工具读写你的个人仓库：</p>
        <ul class="text-secondary mb-3">
          <li>查看和新增记忆、资源、待办</li>
          <li>查看账号目录（只有站点名和登录地址，<strong>不含任何密码</strong>）</li>
          <li>修改、完成和删除待办及其他条目</li>
        </ul>
        <p class="text-secondary">接入后它会自动续期，不用反复登录。想断开时，修改面板密码即可让它的通行证全部失效。</p>
        ${hiddenInputs(params)}
        <button class="btn btn-primary w-100" type="submit" name="approve" value="1">同意接入</button>
        <button class="btn btn-outline-secondary w-100 mt-2" type="submit" name="approve" value="0" formnovalidate>拒绝</button>
      </div>
    </div>
  </form>`;
  return pageShell('授权确认', inner);
}

function oauthErrorPage(message) {
  const inner = `
    <div class="card">
      <div class="card-body">
        <div class="alert alert-danger py-2 mb-0" role="alert">${escapeHtml(message)}</div>
        <p class="text-secondary mt-3 mb-0">请回到发起接入的应用里重新操作；如果反复出现，把这条提示发给 Muse 看。</p>
      </div>
    </div>`;
  return pageShell('授权出错', inner);
}

// ---------- response helpers -----------------------------------------------------
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
};
function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS_HEADERS, ...extraHeaders },
  });
}
function htmlResponse(html, status = 200, extraHeaders = {}) {
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...extraHeaders } });
}
function redirectResponse(location, extraHeaders = {}) {
  return new Response(null, { status: 302, headers: { location, ...extraHeaders } });
}

// ---------- the handler ------------------------------------------------------------
export function createOAuthHandler({ storage, env, hasSession, makeSessionCookie }) {
  const issuerOf = (request) => new URL(request.url).origin;

  function protectedResourceMetadata(request) {
    const origin = issuerOf(request);
    return jsonResponse({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: [OAUTH_SCOPE],
      bearer_methods_supported: ['header'],
    });
  }

  function authorizationServerMetadata(request) {
    const origin = issuerOf(request);
    return jsonResponse({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [OAUTH_SCOPE],
    });
  }

  async function handleRegister(request) {
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_client_metadata', error_description: '请求体必须是 JSON' }, 400); }
    const redirectUris = body && body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      return jsonResponse({ error: 'invalid_redirect_uri', error_description: 'redirect_uris 必须是非空数组' }, 400);
    }
    for (const uri of redirectUris) {
      let parsed;
      try { parsed = new URL(String(uri)); } catch { return jsonResponse({ error: 'invalid_redirect_uri', error_description: `redirect_uri 不是合法 URL：${uri}` }, 400); }
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
        return jsonResponse({ error: 'invalid_redirect_uri', error_description: 'redirect_uri 必须是 https（本机回环地址可用 http）' }, 400);
      }
    }
    const clientId = `pv-${randomHex(12)}`;
    const record = {
      client_id: clientId,
      client_name: String(body.client_name ?? '').slice(0, 100),
      redirect_uris: redirectUris.map(String),
      created_at: Date.now(),
    };
    await storage.updateOAuth((state) => {
      const s = normalizeState(state);
      s.clients[clientId] = record;
      const ids = Object.keys(s.clients);
      if (ids.length > MAX_CLIENTS) {
        ids.sort((a, b) => (s.clients[a].created_at || 0) - (s.clients[b].created_at || 0));
        for (const id of ids.slice(0, ids.length - MAX_CLIENTS)) delete s.clients[id];
      }
      return s;
    });
    return jsonResponse({
      client_id: clientId,
      client_id_issued_at: Math.floor(record.created_at / 1000),
      client_name: record.client_name,
      redirect_uris: record.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }, 201);
  }

  // Validate client_id + redirect_uri against the registry. Returns the
  // client record, or null — in which case the caller must show a plain
  // error page and NEVER redirect (the redirect target is untrusted).
  async function lookupClient(clientId, redirectUri) {
    if (!clientId || !redirectUri) return null;
    const state = normalizeState(await storage.listOAuth());
    const client = state.clients[clientId];
    if (!client) return null;
    if (!client.redirect_uris.includes(redirectUri)) return null;
    return client;
  }

  function errorRedirect(redirectUri, error, state) {
    const target = new URL(redirectUri);
    target.searchParams.set('error', error);
    if (state) target.searchParams.set('state', state);
    return redirectResponse(target.toString());
  }

  async function handleAuthorize(request) {
    const url = new URL(request.url);
    let form = {};
    if (request.method === 'POST') {
      try {
        const data = await request.formData();
        for (const [k, v] of data.entries()) form[k] = String(v);
      } catch {
        const params = new URLSearchParams(await request.text());
        for (const [k, v] of params.entries()) form[k] = v;
      }
    }
    const q = request.method === 'POST' ? form : Object.fromEntries(url.searchParams.entries());
    const oauthParams = {
      response_type: q.response_type ?? '',
      client_id: q.client_id ?? '',
      redirect_uri: q.redirect_uri ?? '',
      code_challenge: q.code_challenge ?? '',
      code_challenge_method: q.code_challenge_method ?? '',
      state: q.state ?? '',
      scope: q.scope ?? OAUTH_SCOPE,
    };

    const client = await lookupClient(oauthParams.client_id, oauthParams.redirect_uri);
    if (!client) {
      return htmlResponse(oauthErrorPage('接入请求无效：应用未注册，或回调地址与注册时不一致。请回到应用里重新添加连接器。'), 400);
    }
    const clientName = client.client_name || '某个 AI 应用';
    // redirect_uri is trusted from here on — spec errors go back by redirect.
    if (oauthParams.response_type !== 'code') {
      return errorRedirect(oauthParams.redirect_uri, 'unsupported_response_type', oauthParams.state);
    }
    if (!oauthParams.code_challenge || oauthParams.code_challenge_method !== 'S256') {
      return errorRedirect(oauthParams.redirect_uri, 'invalid_request', oauthParams.state);
    }

    const loggedIn = await hasSession(request);

    // Step 1: password submission from the login page.
    if (request.method === 'POST' && 'password' in form) {
      const ok = safeEqual(String(form.password).trim(), String(env.PANEL_PASSWORD).trim());
      if (!ok) {
        return htmlResponse(oauthLoginPage({ params: oauthParams, clientName, error: '密码不对，请重试。' }), 401);
      }
      const cookie = await makeSessionCookie();
      return htmlResponse(oauthConsentPage({ params: oauthParams, clientName }), 200, { 'set-cookie': cookie });
    }

    // Step 2: consent decision (requires the session from step 1 / /login).
    if (request.method === 'POST' && 'approve' in form) {
      if (!loggedIn) {
        return htmlResponse(oauthLoginPage({ params: oauthParams, clientName, error: '' }), 200);
      }
      if (form.approve !== '1') {
        return errorRedirect(oauthParams.redirect_uri, 'access_denied', oauthParams.state);
      }
      const code = `pvc_${randomHex(32)}`;
      const codeHash = await sha256Hex(code);
      const pwfp = await passwordFingerprint(env.PANEL_PASSWORD);
      await storage.updateOAuth((state) => {
        const s = normalizeState(state);
        pruneCodes(s);
        s.codes[codeHash] = {
          client_id: oauthParams.client_id,
          redirect_uri: oauthParams.redirect_uri,
          code_challenge: oauthParams.code_challenge,
          exp: Date.now() + AUTH_CODE_TTL_MS,
          pwfp,
        };
        return s;
      });
      const target = new URL(oauthParams.redirect_uri);
      target.searchParams.set('code', code);
      if (oauthParams.state) target.searchParams.set('state', oauthParams.state);
      return redirectResponse(target.toString());
    }

    // Entry point: already logged in -> consent, otherwise login first.
    if (loggedIn) return htmlResponse(oauthConsentPage({ params: oauthParams, clientName }), 200);
    return htmlResponse(oauthLoginPage({ params: oauthParams, clientName, error: '' }), 200);
  }

  function tokenError(error, description) {
    return jsonResponse({ error, error_description: description }, 400, { 'cache-control': 'no-store' });
  }

  async function issueTokenPair(clientId) {
    const accessToken = await mintAccessToken(env, clientId);
    const refreshToken = `pvr_${randomHex(32)}`;
    const refreshHash = await sha256Hex(refreshToken);
    const pwfp = await passwordFingerprint(env.PANEL_PASSWORD);
    await storage.updateOAuth((state) => {
      const s = normalizeState(state);
      pruneCodes(s);
      s.refresh[refreshHash] = { client_id: clientId, pwfp, created_at: Date.now() };
      return s;
    });
    return jsonResponse({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: OAUTH_SCOPE,
    }, 200, { 'cache-control': 'no-store' });
  }

  async function handleToken(request) {
    let form;
    try {
      const data = await request.formData();
      form = Object.fromEntries([...data.entries()].map(([k, v]) => [k, String(v)]));
    } catch {
      form = Object.fromEntries(new URLSearchParams(await request.text()).entries());
    }
    const grantType = form.grant_type || '';
    const pwfp = await passwordFingerprint(env.PANEL_PASSWORD);

    if (grantType === 'authorization_code') {
      const { code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier } = form;
      if (!code || !clientId || !redirectUri || !verifier) {
        return tokenError('invalid_request', 'code、client_id、redirect_uri、code_verifier 都是必填');
      }
      const codeHash = await sha256Hex(code);
      let record = null;
      await storage.updateOAuth((state) => {
        const s = normalizeState(state);
        record = s.codes[codeHash] || null;
        if (record) delete s.codes[codeHash]; // single use — consumed on ANY exchange attempt
        pruneCodes(s);
        return record ? s : undefined;
      });
      if (!record) return tokenError('invalid_grant', '授权码无效或已被使用');
      if (record.exp <= Date.now()) return tokenError('invalid_grant', '授权码已过期，请重新接入');
      if (record.client_id !== clientId || record.redirect_uri !== redirectUri) {
        return tokenError('invalid_grant', '授权码与应用或回调地址不匹配');
      }
      if (record.pwfp !== pwfp) return tokenError('invalid_grant', '面板密码已修改，授权失效，请重新接入');
      const challenge = b64urlEncode(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
      if (!safeEqual(challenge, record.code_challenge)) {
        return tokenError('invalid_grant', 'PKCE 校验失败');
      }
      return issueTokenPair(clientId);
    }

    if (grantType === 'refresh_token') {
      const presented = form.refresh_token || '';
      if (!presented) return tokenError('invalid_request', 'refresh_token 是必填');
      const presentedHash = await sha256Hex(presented);
      // Pre-validate against a snapshot so a doomed request (password
      // rotated, wrong client) never consumes the token; the mutator
      // below still re-checks existence atomically.
      const snapshot = normalizeState(await storage.listOAuth());
      const existing = snapshot.refresh[presentedHash];
      if (existing) {
        if (form.client_id && form.client_id !== existing.client_id) {
          return tokenError('invalid_grant', 'refresh_token 与应用不匹配');
        }
        if (existing.pwfp !== pwfp) return tokenError('invalid_grant', '面板密码已修改，授权失效，请重新接入');
      }
      const nextRefresh = `pvr_${randomHex(32)}`;
      const nextHash = await sha256Hex(nextRefresh);
      let record = null;
      let reuseClientId = null;
      await storage.updateOAuth((state) => {
        const s = normalizeState(state);
        record = s.refresh[presentedHash] || null;
        if (record) {
          delete s.refresh[presentedHash];
          s.used_refresh.push({ h: presentedHash, c: record.client_id });
          if (s.used_refresh.length > MAX_USED_REFRESH) s.used_refresh = s.used_refresh.slice(-MAX_USED_REFRESH);
          s.refresh[nextHash] = { client_id: record.client_id, pwfp, created_at: Date.now() };
          return s;
        }
        // Reuse of a rotated-out token: treat as theft — revoke the
        // client's whole refresh family.
        const tomb = s.used_refresh.find((t) => t && t.h === presentedHash);
        if (tomb) {
          reuseClientId = tomb.c;
          for (const [hash, rec] of Object.entries(s.refresh)) {
            if (rec && rec.client_id === tomb.c) delete s.refresh[hash];
          }
          return s;
        }
        return undefined;
      });
      if (reuseClientId) return tokenError('invalid_grant', '检测到旧令牌被重复使用，已吊销该应用的全部令牌，请重新接入');
      if (!record) return tokenError('invalid_grant', 'refresh_token 无效或已被轮换');
      const accessToken = await mintAccessToken(env, record.client_id);
      return jsonResponse({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: nextRefresh,
        scope: OAUTH_SCOPE,
      }, 200, { 'cache-control': 'no-store' });
    }

    if (!grantType) return tokenError('invalid_request', '缺少 grant_type');
    return tokenError('unsupported_grant_type', `不支持的 grant_type：${grantType}`);
  }

  // Dispatches the well-known + /oauth/* routes. Returns a Response, or
  // null when the path is not an OAuth route.
  return async function handleOAuth(request) {
    const { pathname } = new URL(request.url);
    const isMetadata = pathname === '/.well-known/oauth-authorization-server';
    const isResource = pathname === '/.well-known/oauth-protected-resource' || pathname === '/.well-known/oauth-protected-resource/mcp';
    const isRegister = pathname === '/oauth/register';
    const isAuthorize = pathname === '/oauth/authorize';
    const isToken = pathname === '/oauth/token';
    if (!isMetadata && !isResource && !isRegister && !isAuthorize && !isToken) return null;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (isResource && request.method === 'GET') return protectedResourceMetadata(request);
    if (isMetadata && request.method === 'GET') return authorizationServerMetadata(request);
    if (isRegister && request.method === 'POST') return handleRegister(request);
    if (isAuthorize && (request.method === 'GET' || request.method === 'POST')) return handleAuthorize(request);
    if (isToken && request.method === 'POST') return handleToken(request);
    return jsonResponse({ error: 'invalid_request', error_description: '方法不允许' }, 405);
  };
}
