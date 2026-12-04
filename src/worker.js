// Cloudflare Worker entry point — the production version of this panel.
// Same REST API and same page as the local dev server (server/dev.mjs);
// both delegate to the shared handler in src/api.mjs.
//
// Static assets: when deploying with Wrangler, public/ is served via the
// Workers Assets binding (see wrangler.toml [assets]). The fetch handler
// below forwards non-API requests to env.ASSETS.

import { toItem, itemMeta } from './lib.mjs';
import { createApiHandler } from './api.mjs';
import { createMcpHandler } from './mcp.mjs';
import { createOAuthHandler, verifyAccessToken } from './oauth.mjs';
import { createGitHubStorage, GITHUB_REPO } from './github-storage.mjs';

// ============================================================================
// STORAGE ADAPTER — production implementation
// ----------------------------------------------------------------------------
// Interface (identical to the local-file adapter in server/dev.mjs):
//   listItems(type) / getItem(type,id) / putItem(type,id,raw) / deleteItem(type,id)
//   listAccounts() / putAccounts(accounts)
//   listTags() / putTags(tags)         listSources() / putSources(sources)
//   listTodos() / putTodos(todos)      listActivity() / putActivity(entries)
//   listOAuth() / putOAuth(state) / updateOAuth(mutator)   (src/oauth.mjs)
//
// Production storage is createGitHubStorage(env) (src/github-storage.mjs):
// the panel's data lives in ONE private GitHub repo (xiaokuixing/personal-vault)
// under data/, read/written through the GitHub Contents API. Auth is a
// fine-grained token limited to that single repo, stored ONLY as the Worker
// secret GITHUB_TOKEN — never in code, wrangler.toml, or the page.
// When env.GITHUB_TOKEN is absent the Worker falls back to the in-memory
// placeholder below (kind "memory") so a misconfigured deploy is obvious
// in /api/health instead of silently pretending to persist.
// ============================================================================
const DEFAULT_SOURCES = ['GPT', 'Gemini', 'Claude', 'Muse', '手动录入'];

// Display mirror of the automations the main agent runs for the owner
// (source of truth is Muse's scheduler, not this panel). Kept in sync by
// the main agent whenever an automation is enabled/changed.
const DEFAULT_AUTOMATIONS = [
  { id: 'automation-morning-digest', name: '待办晨间提醒', desc: '每天早上汇总今天到期和已逾期的待办，发消息提醒', schedule_text: '每天早上', status: 'planned' },
  { id: 'automation-remind-at', name: '待办到点提醒', desc: '待办设了提醒时间时，到点单独提醒', schedule_text: '按每条待办的提醒时间', status: 'planned' },
];

function createMemoryStorage() {
  // Fallback in-memory storage, used ONLY when the GITHUB_TOKEN secret is
  // missing. Seeded empty (sources preset only) and loses everything on
  // restart — it exists so the Worker can still boot and /api/health can
  // report storage:"memory" + github_token_present:false.
  const files = new Map(); // `${type}/${id}` -> raw markdown
  let accounts = [];
  let tags = { memory: [], resources: [], accounts: [], todos: [] };
  let sources = [...DEFAULT_SOURCES];
  let todos = [];
  let activity = [];
  let oauth = { clients: {}, codes: {}, refresh: {}, used_refresh: [] };
  const automations = DEFAULT_AUTOMATIONS.map((a) => ({ ...a }));
  return {
    kind: 'memory',
    healthInfo: { github_token_present: false, github_repo: GITHUB_REPO },
    async listItems(type) {
      return [...files.entries()]
        .filter(([k]) => k.startsWith(`${type}/`))
        .map(([k, raw]) => toItem(type, k.slice(type.length + 1), raw));
    },
    // No stored index in the in-memory fallback — metas are derived
    // from the same map on every call (nothing to keep in sync).
    async listItemsMeta(type) {
      return (await this.listItems(type)).map(itemMeta);
    },
    async getItem(type, id) {
      const raw = files.get(`${type}/${id}`);
      return raw ? toItem(type, id, raw) : null;
    },
    async putItem(type, id, raw) { files.set(`${type}/${id}`, raw); },
    async deleteItem(type, id) { return files.delete(`${type}/${id}`); },
    async listAccounts() { return accounts; },
    async putAccounts(next) { accounts = next; },
    async listTags() { return tags; },
    async putTags(next) { tags = next; },
    async listSources() { return sources; },
    async putSources(next) { sources = next; },
    async listTodos() { return todos; },
    async putTodos(next) { todos = next; },
    async listActivity() { return activity; },
    async putActivity(next) { activity = next; },
    // Same update* contract as the other adapters (mutator returns the
    // new value, or undefined for no change).
    async updateAccounts(fn) { const n = fn(structuredClone(accounts)); if (n !== undefined) accounts = n; return accounts; },
    async updateTags(fn) { const n = fn(structuredClone(tags)); if (n !== undefined) tags = n; return tags; },
    async updateSources(fn) { const n = fn(structuredClone(sources)); if (n !== undefined) sources = n; return sources; },
    async updateTodos(fn) { const n = fn(structuredClone(todos)); if (n !== undefined) todos = n; return todos; },
    async updateActivity(fn) { const n = fn(structuredClone(activity)); if (n !== undefined) activity = n; return activity; },
    async listOAuth() { return structuredClone(oauth); },
    async putOAuth(next) { oauth = next; },
    async updateOAuth(fn) { const n = fn(structuredClone(oauth)); if (n !== undefined) oauth = n; return oauth; },
    async listAutomations() { return automations; },
  };
}

function createStorage(env) {
  if (env && env.GITHUB_TOKEN) {
    return createGitHubStorage(env, { defaultAutomations: DEFAULT_AUTOMATIONS });
  }
  return createMemoryStorage();
}

// One storage instance per isolate: the GitHub adapter keeps its read
// cache in the closure, so reusing the instance is what makes the cache
// effective. env is fixed for the life of an isolate, so building the
// handler once from the first request's env is safe.
let storageSingleton = null;
let handlerSingleton = null;
let mcpSingleton = null;
let oauthSingleton = null;

function getStorage(env) {
  if (!storageSingleton) storageSingleton = createStorage(env);
  return storageSingleton;
}
function getApiHandler(env) {
  if (!handlerSingleton) handlerSingleton = createApiHandler(getStorage(env));
  return handlerSingleton;
}

// Workers Assets responses come back WITHOUT a Content-Type header in
// this setup (verified with curl -D: /logo.svg carried only ETag and
// Cache-Control). Browsers sniff HTML/CSS/JS well enough to run the
// page, but an SVG used as <img> is only honoured with an explicit
// image/svg+xml type — sniffing does not save it — so the sidebar
// logo silently failed to render. When the assets response has no
// content type, fill one in from the file extension; an explicit type
// from the assets layer always wins.
const ASSET_CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export function contentTypeForPath(pathname) {
  let path = pathname || '';
  if (path.endsWith('/')) path += 'index.html';
  const dot = path.lastIndexOf('.');
  if (dot < 0) return null;
  return ASSET_CONTENT_TYPES[path.slice(dot).toLowerCase()] || null;
}

export function withAssetContentType(response, pathname) {
  if (response.headers.get('content-type')) return response;
  const type = contentTypeForPath(pathname);
  if (!type) return response;
  const headers = new Headers(response.headers);
  headers.set('content-type', type);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ============================================================================
// PASSWORD GATE — the panel's own front door (replaces Cloudflare Access,
// whose policy editing required a paid-plan activation the owner skipped).
// ----------------------------------------------------------------------------
// Two Worker secrets drive it; neither value ever appears in code:
//   PANEL_PASSWORD — the owner's login password, typed on /login.
//   API_TOKEN      — a random bearer token for automations (CLI, crons);
//                    the local copy lives in .api-token (gitignored).
//   MCP_TOKEN      — optional second bearer token, set by the owner
//                    himself for his own AI clients, so he never has to
//                    hand out the automation token. Accepted on BOTH
//                    /api/* and /mcp (see hasValidApiToken below).
//
// Session cookie: pv_session = hex(HMAC-SHA256(key=PANEL_PASSWORD,
// message="personal-vault-session-v1")). The cookie carries no password
// and cannot be forged without knowing it; validation recomputes the
// HMAC and compares. Rotating PANEL_PASSWORD invalidates all sessions.
//
// FAIL CLOSED: when PANEL_PASSWORD is not set, EVERY request gets 503 —
// a deploy that forgot the secret must never serve an open panel.
// ============================================================================
const SESSION_COOKIE = 'pv_session';
const SESSION_MESSAGE = 'personal-vault-session-v1';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 days, in seconds

export async function sessionCookieValue(panelPassword) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(panelPassword), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(SESSION_MESSAGE));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Best-effort constant-time string comparison (the length difference is
// folded into the accumulator so the loop always runs to the longer
// length; a speed bump for timing attacks, not a proof).
export function timingSafeEqualStr(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  let diff = sa.length ^ sb.length;
  const n = Math.max(sa.length, sb.length);
  for (let i = 0; i < n; i += 1) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function parseCookies(request) {
  const out = {};
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

async function hasValidSession(request, env) {
  const cookie = parseCookies(request)[SESSION_COOKIE];
  if (!cookie) return false;
  const expected = await sessionCookieValue(env.PANEL_PASSWORD);
  return timingSafeEqualStr(cookie, expected);
}

// Bearer tokens accepted on /api/*: API_TOKEN (automations) or
// MCP_TOKEN (the owner's own token, set by himself via the Cloudflare
// dashboard for the AI clients he personally configures). The MCP
// tools expose exactly the same data surface as /api/*, so accepting
// MCP_TOKEN at both doors grants no extra privilege — it only removes
// the friction for AI clients that speak REST instead of MCP.
// Rotating MCP_TOKEN still never disturbs the automations running on
// API_TOKEN. When MCP_TOKEN is unset, only API_TOKEN is valid.
function hasValidApiToken(request, env) {
  const auth = request.headers.get('authorization') || '';
  if (env.API_TOKEN && timingSafeEqualStr(auth, `Bearer ${env.API_TOKEN}`)) return true;
  if (env.MCP_TOKEN && timingSafeEqualStr(auth, `Bearer ${env.MCP_TOKEN}`)) return true;
  return false;
}

// /mcp accepts the same two bearer tokens as /api/* (see above).
function hasValidMcpToken(request, env) {
  return hasValidApiToken(request, env);
}

// Full /mcp authorization: either static bearer token above, or an
// OAuth access token issued by /oauth/token (src/oauth.mjs) — the flow
// web/App chat-AI connectors use, since their UI has no token field.
async function hasValidMcpAuth(request, env) {
  if (hasValidMcpToken(request, env)) return true;
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  return (await verifyAccessToken(env, auth.slice('Bearer '.length))) !== null;
}

function sessionCookieHeader(value, maxAge) {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

// Self-contained login page: Tabler comes from the same CDN the panel
// uses (panel assets sit behind the gate, so nothing local can be
// referenced here), plus a pinch of inline CSS for the centered card.
function loginPage(error) {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-bs-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 · 个人仓库</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tabler/core@1.8.0/dist/css/tabler.min.css">
<style>
  body { display: flex; align-items: center; min-height: 100vh; }
  .login-card { width: 100%; max-width: 24rem; margin: auto; }
  .brand-logo { width: 3rem; height: 3rem; }
</style>
</head>
<body>
<div class="login-card px-3">
  <div class="text-center mb-4">
    <svg class="brand-logo" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><linearGradient id="login-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#066fd1"/><stop offset="1" stop-color="#04417e"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#login-g)"/><circle cx="32" cy="26" r="9" fill="#ffffff"/><path d="M27.75 32 L36.25 32 L40 48.5 L24 48.5 Z" fill="#ffffff"/></svg>
    <h1 class="h3 mt-3 mb-1">个人仓库</h1>
    <p class="text-secondary mb-0">输入密码进入面板</p>
  </div>
  <form method="post" action="/login" autocomplete="off">
    <div class="card">
      <div class="card-body">
        ${error ? `<div class="alert alert-danger py-2" role="alert">${error}</div>` : ''}
        <label class="form-label" for="pw">密码</label>
        <input class="form-control" type="password" id="pw" name="password" autofocus required>
        <button class="btn btn-primary w-100 mt-3" type="submit">登录</button>
      </div>
    </div>
  </form>
</div>
</body>
</html>`;
}

function notConfiguredResponse(isApi) {
  if (isApi) {
    return new Response(JSON.stringify({ error: '面板密码尚未设置' }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  return new Response('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>尚未设置</title></head><body style="font-family:system-ui;padding:2rem"><h1>面板密码尚未设置</h1><p>Worker 机密 PANEL_PASSWORD 还没有写入，面板暂时关闭（fail closed）。</p></body></html>', {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

async function handleLogin(request, env) {
  if (request.method === 'GET') {
    if (await hasValidSession(request, env)) {
      return new Response(null, { status: 302, headers: { location: '/' } });
    }
    return new Response(loginPage(''), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  // POST: verify the submitted password against the secret.
  let submitted = '';
  try {
    const form = await request.formData();
    submitted = String(form.get('password') ?? '');
  } catch {
    const params = new URLSearchParams(await request.text());
    submitted = params.get('password') ?? '';
  }
  const ok = timingSafeEqualStr(submitted.trim(), String(env.PANEL_PASSWORD).trim());
  if (!ok) {
    return new Response(loginPage('密码不对，请重试。'), {
      status: 401,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  const value = await sessionCookieValue(env.PANEL_PASSWORD);
  return new Response(null, {
    status: 302,
    headers: { location: '/', 'set-cookie': sessionCookieHeader(value, SESSION_MAX_AGE) },
  });
}

function handleLogout() {
  return new Response(null, {
    status: 302,
    headers: { location: '/login', 'set-cookie': sessionCookieHeader('', 0) },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith('/api/');
    const isMcp = url.pathname === '/mcp';

    // Fail closed when the gate's secret is missing (see gate notes).
    if (!env.PANEL_PASSWORD) return notConfiguredResponse(isApi || isMcp);

    // The door itself is always reachable.
    if (url.pathname === '/login' && (request.method === 'GET' || request.method === 'POST')) {
      return handleLogin(request, env);
    }
    if (url.pathname === '/logout' && request.method === 'POST') {
      return handleLogout();
    }

    // OAuth 2.1 authorization server (src/oauth.mjs): discovery metadata
    // + register / authorize / token for MCP clients that connect via
    // "redirect to login" (claude.ai / ChatGPT connectors). These routes
    // are public by design — the authorize page does its own password
    // check against PANEL_PASSWORD — and the fail-closed gate above has
    // already answered 503 when the password secret is missing.
    if (url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/oauth-')) {
      if (!oauthSingleton) {
        oauthSingleton = createOAuthHandler({
          storage: getStorage(env),
          env,
          hasSession: (req) => hasValidSession(req, env),
          makeSessionCookie: async () => sessionCookieHeader(await sessionCookieValue(env.PANEL_PASSWORD), SESSION_MAX_AGE),
        });
      }
      const oauthResponse = await oauthSingleton(request);
      if (oauthResponse) return oauthResponse;
    }

    // MCP endpoint (src/mcp.mjs): Bearer auth ONLY — API_TOKEN
    // (automations), MCP_TOKEN (the owner's own token for the AI
    // clients he configures), or an OAuth access token from the flow
    // above. The session cookie that unlocks the panel pages is
    // deliberately not accepted here. A 401 carries WWW-Authenticate
    // with the protected-resource metadata URL so OAuth-capable
    // clients can discover the login flow on their own.
    if (isMcp) {
      const jsonHeaders = { 'content-type': 'application/json; charset=utf-8' };
      if (!(await hasValidMcpAuth(request, env))) {
        const resourceMetadata = `${url.origin}/.well-known/oauth-protected-resource`;
        return new Response(JSON.stringify({ error: '未登录或令牌无效' }), {
          status: 401,
          headers: { ...jsonHeaders, 'www-authenticate': `Bearer resource_metadata="${resourceMetadata}"` },
        });
      }
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Method not allowed: /mcp accepts POST only' } }), { status: 405, headers: jsonHeaders });
      }
      if (!mcpSingleton) mcpSingleton = createMcpHandler(getApiHandler(env));
      const { status, body } = await mcpSingleton(await request.text());
      if (body === null) return new Response(null, { status });
      return new Response(JSON.stringify(body), { status, headers: jsonHeaders });
    }

    const loggedIn = await hasValidSession(request, env);

    if (isApi) {
      if (!loggedIn && !hasValidApiToken(request, env)) {
        return new Response(JSON.stringify({ error: '未登录或令牌无效' }), {
          status: 401,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      const apiHandler = getApiHandler(env);
      const rawBody = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
      const { status, body } = await apiHandler(request.method, url, rawBody);
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    if (!loggedIn) {
      return new Response(null, { status: 302, headers: { location: '/login' } });
    }
    // Static panel page via Workers Assets (configured in wrangler.toml).
    if (env.ASSETS) return withAssetContentType(await env.ASSETS.fetch(request), url.pathname);
    return new Response('personal-vault panel: static assets not bound in this environment. Use `npm run dev` locally.', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  },
};
