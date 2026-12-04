// Local development server — NO external dependencies (Node >= 18, built-in http/fs).
// Implements the exact same REST API as src/worker.js (both delegate to the
// shared handler in src/api.mjs), backed by the local-file storage adapter
// below, so the panel can be developed and tested fully offline before any
// Cloudflare deployment.
//
// Run:  node server/dev.mjs        (or: npm run dev)
// Then: http://localhost:8787

import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, readdir, unlink, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toItem, parseFrontmatter, itemMeta } from '../src/lib.mjs';
import { createApiHandler } from '../src/api.mjs';
import { createMcpHandler } from '../src/mcp.mjs';
import { createOAuthHandler } from '../src/oauth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8787);

// ============================================================================
// STORAGE ADAPTER — local files (development implementation)
// ----------------------------------------------------------------------------
// This is the ONLY place that touches the filesystem. The Worker version
// (src/worker.js) exposes the same adapter interface:
//   listItems/getItem/putItem/deleteItem, listAccounts/putAccounts,
//   listTags/putTags, listSources/putSources, listTodos/putTodos,
//   listActivity/putActivity
// >>> FUTURE: when deploying for real, implement the same interface in the
// >>> Worker backed by the GitHub Contents API (one private repo, files
// >>> committed back on save). See src/worker.js: createGitHubStorage().
// ============================================================================
async function readJsonFile(file, fallback) {
  if (!existsSync(file)) return fallback;
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJsonFile(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

const storage = {
  kind: 'local-files',
  dirFor(type) { return path.join(DATA_DIR, type); },
  fileFor(type, id) { return path.join(DATA_DIR, type, `${id}.md`); },
  async listItems(type) {
    const dir = this.dirFor(type);
    if (!existsSync(dir)) return [];
    const files = (await readdir(dir)).filter((f) => f.endsWith('.md'));
    const items = [];
    for (const f of files) {
      const raw = await readFile(path.join(dir, f), 'utf8');
      items.push(toItem(type, f.replace(/\.md$/, ''), raw));
    }
    return items;
  },
  async getItem(type, id) {
    const file = this.fileFor(type, id);
    if (!existsSync(file)) return null;
    return toItem(type, id, await readFile(file, 'utf8'));
  },
  async putItem(type, id, raw) {
    await mkdir(this.dirFor(type), { recursive: true });
    await writeFile(this.fileFor(type, id), raw, 'utf8');
    await this._syncItemIndex(type, id, raw);
  },
  async deleteItem(type, id) {
    const file = this.fileFor(type, id);
    if (!existsSync(file)) return false;
    await unlink(file);
    await this._syncItemIndex(type, id, null);
    return true;
  },
  // Per-type metadata index (data/<type>/index.json) — same contract as
  // the GitHub adapter: entries are itemMeta() shapes (no bodies, plus
  // excerpts); the file is either absent (rebuilt from the .md files on
  // the next listItemsMeta) or complete; put/delete keep it in sync.
  indexFile(type) { return path.join(DATA_DIR, type, 'index.json'); },
  async _readItemIndex(type) {
    const parsed = await readJsonFile(this.indexFile(type), null);
    return Array.isArray(parsed) ? parsed : null;
  },
  async _rebuildItemIndex(type) {
    const metas = (await this.listItems(type)).map(itemMeta);
    await writeJsonFile(this.indexFile(type), metas);
    return metas;
  },
  async _syncItemIndex(type, id, raw) {
    const index = await this._readItemIndex(type);
    if (!index) return; // absent/corrupt — rebuilt on the next meta read
    let next;
    if (raw === null) {
      if (!index.some((m) => m.id === id)) return;
      next = index.filter((m) => m.id !== id);
    } else {
      const meta = itemMeta(toItem(type, id, raw));
      const at = index.findIndex((m) => m.id === id);
      next = at === -1 ? [...index, meta] : index.map((m, i) => (i === at ? meta : m));
    }
    await writeJsonFile(this.indexFile(type), next);
  },
  async listItemsMeta(type) {
    const index = await this._readItemIndex(type);
    if (index) return index;
    return this._rebuildItemIndex(type);
  },
  accountsFile() { return path.join(DATA_DIR, 'accounts', 'index.json'); },
  async listAccounts() { return readJsonFile(this.accountsFile(), []); },
  async putAccounts(accounts) { await writeJsonFile(this.accountsFile(), accounts); },
  async listTags() { return readJsonFile(path.join(DATA_DIR, 'tags.json'), {}); },
  async putTags(tags) { await writeJsonFile(path.join(DATA_DIR, 'tags.json'), tags); },
  async listAutomations() { return readJsonFile(path.join(DATA_DIR, 'automations.json'), []); },
  async listSources() { return readJsonFile(path.join(DATA_DIR, 'sources.json'), []); },
  async putSources(sources) { await writeJsonFile(path.join(DATA_DIR, 'sources.json'), sources); },
  async listTodos() { return readJsonFile(path.join(DATA_DIR, 'todos.json'), []); },
  async putTodos(todos) { await writeJsonFile(path.join(DATA_DIR, 'todos.json'), todos); },
  async listActivity() { return readJsonFile(path.join(DATA_DIR, 'activity.json'), []); },
  async putActivity(entries) { await writeJsonFile(path.join(DATA_DIR, 'activity.json'), entries); },
  // Same update* contract as the GitHub adapter (see src/github-storage.mjs):
  // the mutator receives a deep clone of the current value and returns the
  // new value, or undefined for "no change" (no write). Locally a plain
  // read-apply-write is enough; the GitHub adapter re-applies the mutator
  // to fresh content whenever a write conflict forces a retry.
  async _updateJson(file, fallback, mutator) {
    const current = await readJsonFile(file, fallback);
    const next = mutator(structuredClone(current));
    if (next === undefined) return current;
    await writeJsonFile(file, next);
    return next;
  },
  async updateAccounts(mutator) { return this._updateJson(this.accountsFile(), [], mutator); },
  async updateTags(mutator) { return this._updateJson(path.join(DATA_DIR, 'tags.json'), {}, mutator); },
  async updateSources(mutator) { return this._updateJson(path.join(DATA_DIR, 'sources.json'), [], mutator); },
  async updateTodos(mutator) { return this._updateJson(path.join(DATA_DIR, 'todos.json'), [], mutator); },
  async updateActivity(mutator) { return this._updateJson(path.join(DATA_DIR, 'activity.json'), [], mutator); },
  oauthFile() { return path.join(DATA_DIR, 'oauth.json'); },
  async listOAuth() { return readJsonFile(this.oauthFile(), { clients: {}, codes: {}, refresh: {}, used_refresh: [] }); },
  async putOAuth(state) { await writeJsonFile(this.oauthFile(), state); },
  async updateOAuth(mutator) { return this._updateJson(this.oauthFile(), { clients: {}, codes: {}, refresh: {}, used_refresh: [] }, mutator); },
};

const handleApi = createApiHandler(storage);
const handleMcp = createMcpHandler(handleApi);

// OAuth authorize pages need the panel session helpers; locally the
// "panel password" is $PANEL_PASSWORD or the literal dev-password, and
// the session cookie uses the same HMAC formula as src/worker.js.
const DEV_PASSWORD = process.env.PANEL_PASSWORD || 'dev-password';
const devSessionValue = () => createHmac('sha256', DEV_PASSWORD).update('personal-vault-session-v1').digest('hex');
const devTimingSafeEqual = (a, b) => {
  const ba = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};
const handleOAuth = createOAuthHandler({
  storage,
  env: { PANEL_PASSWORD: DEV_PASSWORD },
  hasSession: (request) => {
    const cookie = request.headers.get('cookie') || '';
    const found = cookie.split(';').map((p) => p.trim()).find((p) => p.startsWith('pv_session='));
    return !!found && devTimingSafeEqual(found.slice('pv_session='.length), devSessionValue());
  },
  makeSessionCookie: async () => `pv_session=${devSessionValue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}`,
});

// ---------- HTTP helpers ----------
function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/oauth-')) {
    // Adapt the Fetch-style OAuth handler onto node's req/res.
    const bodyText = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    }
    const fetchReq = new Request(`http://localhost:${PORT}${req.url}`, { method: req.method, headers, body: bodyText });
    const out = await handleOAuth(fetchReq);
    if (out) {
      const outHeaders = {};
      out.headers.forEach((v, k) => { outHeaders[k] = v; });
      const setCookie = typeof out.headers.getSetCookie === 'function' ? out.headers.getSetCookie() : [];
      if (setCookie.length) outHeaders['set-cookie'] = setCookie;
      res.writeHead(out.status, outHeaders);
      return res.end(await out.text());
    }
  }
  if (url.pathname === '/mcp') {
    // Local dev has no password gate, so no Bearer check here; production
    // (src/worker.js) requires the API_TOKEN. 202 = notification accepted.
    const { status, body } = await handleMcp(await readBody(req));
    if (body === null) { res.writeHead(status); return res.end(); }
    return sendJson(res, status, body);
  }
  if (url.pathname.startsWith('/api/')) {
    const { status, body } = await handleApi(req.method, url, await readBody(req));
    return sendJson(res, status, body);
  }
  // static files from public/
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR) || !existsSync(file)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(await readFile(file));
});

server.listen(PORT, () => console.log(`personal-vault dev server: http://localhost:${PORT}`));
// re-export for potential tests
export { storage, parseFrontmatter };
