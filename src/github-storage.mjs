// GitHub Contents API storage adapter — the production storage for the
// Cloudflare Worker (src/worker.js). Implements the exact same adapter
// interface as the local-file adapter in server/dev.mjs:
//
//   listItems(type) / getItem(type,id) / putItem(type,id,raw) / deleteItem(type,id)
//   listAccounts() / putAccounts(accounts)
//   listTags() / putTags(pools)         listSources() / putSources(sources)
//   listTodos() / putTodos(todos)      listActivity() / putActivity(entries)
//   listAutomations()                   (read-only display mirror)
//
// Data layout inside the repo mirrors the local data/ directory:
//   data/memory/*.md  data/resources/*.md
//   data/memory/index.json  data/resources/index.json  (metadata index:
//   one entry per item, every field except the body plus its excerpt —
//   maintained by putItem/deleteItem below, rebuilt from the .md files
//   whenever it is missing or unreadable. Stats and excerpt-shaped list
//   reads go through the index, so they cost ONE subrequest per type
//   instead of one per item file.)
//   data/accounts/index.json
//   data/tags.json  data/sources.json  data/todos.json
//   data/activity.json  data/automations.json  data/oauth.json
//
// Auth: env.GITHUB_TOKEN — a fine-grained PAT limited to this single repo
// (Contents read/write), injected ONLY as a Worker secret. The token value
// is never logged, never returned, and never written anywhere by this code;
// /api/health exposes only a boolean "token present" flag (see worker.js).
//
// Caching / concurrency model (single user, sequential writes are safe):
// - The JSON slot files under data/ (tags/sources/todos/accounts/activity/
//   automations) are NEVER served from the read cache. The API layer does
//   read-modify-write on whole JSON files, so a cached read can silently
//   clobber data written by another request/isolate when the file is
//   written back. Every JSON read therefore goes straight to the GitHub
//   API, and every write/delete re-fetches the latest sha right before
//   the PUT/DELETE (a 409/422 retry re-reads content + sha and retries
//   with the caller's content — last writer wins, which is acceptable
//   for this single-user panel as long as writes are sequential).
// - Only .md item files keep a short in-memory read cache (10s TTL),
//   since they are written whole per item and not read-modify-written
//   as collections. Writes refresh/invalidate the affected cache entries.
// - Write conflicts (409/422) are retried with the standard pattern for
//   contended APIs: exponential backoff with jitter, re-reading the
//   latest content + sha before every attempt (up to 4 retries). This
//   absorbs bursts of near-simultaneous writes (e.g. rapid clicking in
//   the panel, where several mutations race the same JSON file and the
//   activity log) instead of surfacing an error for a race that a few
//   hundred milliseconds would have resolved.
// A missing file (404) reads as the empty collection for that slot, and a
// write to a missing path creates the file (PUT without sha), so a totally
// empty repo boots cleanly.

import { toItem, itemMeta } from './lib.mjs';

export const GITHUB_OWNER = 'xiaokuixing';
export const GITHUB_REPO_NAME = 'personal-vault';
export const GITHUB_REPO = `${GITHUB_OWNER}/${GITHUB_REPO_NAME}`;

const API_BASE = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO_NAME}/contents`;
const MD_CACHE_TTL_MS = 10_000; // .md item files only — see concurrency note above
const DIR_CACHE_TTL_MS = 10_000;
const MAX_WRITE_ATTEMPTS = 5; // 1 initial try + up to 4 conflict retries (backoff + jitter)
// update* operations get more attempts: N writers racing one file need
// up to ~N rounds before every writer has won once (each round exactly
// one PUT lands), and update* mutators are re-applied per round, so
// extra rounds are safe — just slower under extreme contention.
const MAX_UPDATE_ATTEMPTS = 10;

// JSON slot files: read-modify-write targets of the API layer. Reads of
// these paths must NEVER come from the cache (see header note).
const JSON_SLOT_PATHS = new Set([
  'data/tags.json',
  'data/sources.json',
  'data/todos.json',
  'data/accounts/index.json',
  'data/activity.json',
  'data/automations.json',
  'data/oauth.json',
  'data/memory/index.json',
  'data/resources/index.json',
]);
const isJsonSlot = (path) => JSON_SLOT_PATHS.has(path);

// ---------- base64 <-> UTF-8 (works in Workers and Node >= 16) ----------
function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function base64ToUtf8(b64) {
  const bin = atob(String(b64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// Item ids may contain non-ASCII letters (slugify keeps Unicode letters),
// so encode each path segment but keep the '/' separators.
function encPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function storageError(message, status) {
  return Object.assign(new Error(message), { status: status || 502 });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createGitHubStorage(env, opts = {}) {
  const token = env && env.GITHUB_TOKEN;
  if (!token) throw new Error('createGitHubStorage requires env.GITHUB_TOKEN');
  // Exponential backoff with jitter between conflict retries:
  // base, 2x, 4x, 8x (capped), each plus up to base/2 of random jitter
  // so competing writers do not retry in lockstep. opts.retryBaseMs
  // lets tests shrink the delays to ~0.
  const retryBaseMs = opts.retryBaseMs ?? 250;
  const backoffMs = (attempt) =>
    Math.min(retryBaseMs * 2 ** attempt, 4000) + Math.random() * (retryBaseMs / 2);

  const fileCache = new Map(); // path -> { value: {text, sha} | null, expiresAt }
  const dirCache = new Map(); // path -> { names: string[], expiresAt }

  async function gh(path, { method = 'GET', body } = {}) {
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'personal-vault-worker',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    return fetch(`${API_BASE}/${encPath(path)}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  // -> { text, sha } or null when the file does not exist (404).
  // JSON slot paths always bypass the cache on read, regardless of
  // `fresh`: their content may have changed in another isolate/request
  // at any time, and a stale read gets written back over newer data.
  async function readFile(path, { fresh = false } = {}) {
    if (!fresh && !isJsonSlot(path)) {
      const hit = fileCache.get(path);
      if (hit && hit.expiresAt > Date.now()) return hit.value;
    }
    const res = await gh(path);
    if (res.status === 404) {
      if (!isJsonSlot(path)) fileCache.set(path, { value: null, expiresAt: Date.now() + MD_CACHE_TTL_MS });
      return null;
    }
    if (!res.ok) throw storageError(`GitHub read failed for ${path} (HTTP ${res.status})`);
    const data = await res.json();
    const value = { text: base64ToUtf8(data.content || ''), sha: data.sha };
    // A successful write/read may refresh this isolate's cache entry, but
    // for JSON slots the read path above never consults it, so it can
    // never hand back content older than the current request.
    fileCache.set(path, { value, expiresAt: Date.now() + MD_CACHE_TTL_MS });
    return value;
  }

  // Create or update a file. The sha is ALWAYS re-fetched fresh right
  // before the PUT (never taken from the cache). On a sha conflict
  // (409/422) the latest content + sha are re-fetched and the write is
  // retried with the caller's content, with exponential backoff +
  // jitter between attempts (up to 4 retries).
  async function writeFile(path, text, message) {
    let lastStatus = 0;
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      const current = await readFile(path, { fresh: true });
      const payload = { message, content: utf8ToBase64(text) };
      if (current) payload.sha = current.sha;
      const res = await gh(path, { method: 'PUT', body: payload });
      if (res.status === 200 || res.status === 201) {
        const data = await res.json().catch(() => null);
        const sha = data && data.content ? data.content.sha : undefined;
        fileCache.set(path, { value: { text, sha }, expiresAt: Date.now() + MD_CACHE_TTL_MS });
        return;
      }
      lastStatus = res.status;
      if (res.status === 409 || res.status === 422) {
        fileCache.delete(path); // force a fresh sha on the next attempt
        if (attempt < MAX_WRITE_ATTEMPTS - 1) await sleep(backoffMs(attempt));
        continue;
      }
      throw storageError(`GitHub write failed for ${path} (HTTP ${res.status})`);
    }
    throw storageError(`GitHub write for ${path} kept conflicting (HTTP ${lastStatus})`);
  }

  async function deleteFile(path, message) {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      // Always re-fetch the latest sha right before the DELETE.
      const current = await readFile(path, { fresh: true });
      if (!current) return false;
      const res = await gh(path, { method: 'DELETE', body: { message, sha: current.sha } });
      if (res.status === 200) {
        fileCache.set(path, { value: null, expiresAt: Date.now() + MD_CACHE_TTL_MS });
        return true;
      }
      if (res.status === 404) return false;
      if (res.status === 409 || res.status === 422) {
        fileCache.delete(path);
        if (attempt < MAX_WRITE_ATTEMPTS - 1) await sleep(backoffMs(attempt));
        continue;
      }
      throw storageError(`GitHub delete failed for ${path} (HTTP ${res.status})`);
    }
    throw storageError(`GitHub delete for ${path} kept conflicting`);
  }

  // -> array of entry names in a directory; [] when it does not exist.
  async function listDir(path) {
    const hit = dirCache.get(path);
    if (hit && hit.expiresAt > Date.now()) return hit.names;
    const res = await gh(path);
    if (res.status === 404) {
      dirCache.set(path, { names: [], expiresAt: Date.now() + DIR_CACHE_TTL_MS });
      return [];
    }
    if (!res.ok) throw storageError(`GitHub list failed for ${path} (HTTP ${res.status})`);
    const data = await res.json();
    const names = Array.isArray(data) ? data.filter((e) => e.type === 'file').map((e) => e.name) : [];
    dirCache.set(path, { names, expiresAt: Date.now() + DIR_CACHE_TTL_MS });
    return names;
  }

  async function readJson(path, fallback) {
    // Belt and braces: JSON slots are read fresh even if a path is ever
    // missing from JSON_SLOT_PATHS (readFile also bypasses on its own).
    const file = await readFile(path, { fresh: true });
    if (!file) return fallback;
    try { return JSON.parse(file.text); } catch { return fallback; }
  }

  async function writeJson(path, value, message) {
    await writeFile(path, JSON.stringify(value, null, 2) + '\n', message);
  }

  // Optimistic-concurrency update of one JSON slot — the fix for lost
  // writes under concurrency. A plain read-modify-write (list, mutate,
  // put) cannot survive parallel requests: two handlers read the same
  // version, and whoever writes second silently overwrites the first,
  // no matter how often the sha is retried with the stale content.
  // Here the MUTATOR is re-applied to the freshest content on every
  // attempt: read fresh -> clone -> mutate -> PUT with that sha; on
  // 409/422, back off and start over from the newest version. Mutators
  // must therefore be re-runnable (append / flip / rename style
  // operations all are) and signal "no change" by returning undefined,
  // which skips the write entirely. Errors thrown by the mutator
  // (e.g. not-found) abort the update without writing.
  async function updateJsonFile(path, fallback, message, mutator) {
    let lastStatus = 0;
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
      const current = await readFile(path, { fresh: true });
      let parsed = fallback;
      if (current) {
        try { parsed = JSON.parse(current.text); } catch { parsed = fallback; }
      }
      const next = mutator(structuredClone(parsed));
      if (next === undefined) return parsed;
      const text = JSON.stringify(next, null, 2) + '\n';
      const payload = { message, content: utf8ToBase64(text) };
      if (current) payload.sha = current.sha;
      const res = await gh(path, { method: 'PUT', body: payload });
      if (res.status === 200 || res.status === 201) {
        const data = await res.json().catch(() => null);
        const sha = data && data.content ? data.content.sha : undefined;
        fileCache.set(path, { value: { text, sha }, expiresAt: Date.now() + MD_CACHE_TTL_MS });
        return next;
      }
      lastStatus = res.status;
      if (res.status === 409 || res.status === 422) {
        fileCache.delete(path);
        if (attempt < MAX_UPDATE_ATTEMPTS - 1) await sleep(backoffMs(attempt));
        continue;
      }
      throw storageError(`GitHub write failed for ${path} (HTTP ${res.status})`);
    }
    throw storageError(`GitHub write for ${path} kept conflicting (HTTP ${lastStatus})`);
  }

  async function listItemsImpl(type) {
    const dir = `data/${type}`;
    const names = await listDir(dir);
    const items = [];
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const file = await readFile(`${dir}/${name}`);
      if (file) items.push(toItem(type, name.slice(0, -3), file.text));
    }
    return items;
  }

  // ---------- per-type metadata index (data/<type>/index.json) ----------
  // One JSON file per item type holding itemMeta() entries (everything
  // except bodies, plus excerpts). It exists so aggregations (stats,
  // tag/source usage) and excerpt-shaped list reads cost ONE GitHub
  // request per type instead of one per .md file — /api/stats used to
  // fan out to 51 subrequests and intermittently died on the Workers
  // free-plan limit of 50 per invocation.
  //
  // Invariants: the index file is either ABSENT (then the next
  // listItemsMeta rebuilds it from the .md files, which are always the
  // ground truth) or COMPLETE. putItem/deleteItem keep it in sync via
  // updateJsonFile (the optimistic-concurrency path: the mutator is
  // re-applied to the freshest content on every conflict retry, so
  // parallel writes cannot lose each other's index updates). The
  // mutators never create the file from a partial state — when there is
  // no array to mutate they return undefined and skip the write, and
  // the rebuild-on-read path fills the gap.
  const itemIndexPath = (type) => `data/${type}/index.json`;

  // -> array of meta entries, or null when the index is missing/corrupt.
  async function readItemIndex(type) {
    const file = await readFile(itemIndexPath(type), { fresh: true });
    if (!file) return null;
    try {
      const parsed = JSON.parse(file.text);
      return Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  }

  async function rebuildItemIndex(type) {
    const metas = (await listItemsImpl(type)).map(itemMeta);
    await writeJson(itemIndexPath(type), metas, `panel: rebuild ${type} index`);
    return metas;
  }

  async function upsertItemIndex(type, item) {
    const meta = itemMeta(item);
    try {
      await updateJsonFile(itemIndexPath(type), null, `panel: update ${type} index`, (current) => {
        if (!Array.isArray(current)) return undefined; // no index yet — rebuilt on next meta read
        const idx = current.findIndex((m) => m.id === item.id);
        if (idx === -1) return [...current, meta];
        const next = [...current];
        next[idx] = meta;
        return next;
      });
    } catch {
      // The .md write already landed; a failed index sync must not fail
      // the user's write. Rebuild from the files (the ground truth) on
      // a best-effort basis — and even if that fails, the next meta
      // read whose index looks wrong is one rebuild away. Worst case a
      // stale entry lingers until the item's next write.
      await rebuildItemIndex(type).catch(() => {});
    }
  }

  async function removeFromItemIndex(type, id) {
    try {
      await updateJsonFile(itemIndexPath(type), null, `panel: update ${type} index`, (current) => {
        if (!Array.isArray(current)) return undefined;
        if (!current.some((m) => m.id === id)) return undefined;
        return current.filter((m) => m.id !== id);
      });
    } catch {
      await rebuildItemIndex(type).catch(() => {});
    }
  }

  return {
    kind: 'github',
    // Read-only diagnostics for /api/health. Booleans/strings only — the
    // token value itself is never exposed.
    healthInfo: { github_token_present: true, github_repo: GITHUB_REPO },

    listItems: listItemsImpl,
    async listItemsMeta(type) {
      const index = await readItemIndex(type);
      if (index) return index;
      return rebuildItemIndex(type);
    },
    async getItem(type, id) {
      const file = await readFile(`data/${type}/${id}.md`);
      return file ? toItem(type, id, file.text) : null;
    },
    async putItem(type, id, raw) {
      await writeFile(`data/${type}/${id}.md`, raw, `panel: update ${type} ${id}`);
      dirCache.delete(`data/${type}`);
      await upsertItemIndex(type, toItem(type, id, raw));
    },
    async deleteItem(type, id) {
      const ok = await deleteFile(`data/${type}/${id}.md`, `panel: delete ${type} ${id}`);
      dirCache.delete(`data/${type}`);
      if (ok) await removeFromItemIndex(type, id);
      return ok;
    },
    async listAccounts() { return readJson('data/accounts/index.json', []); },
    async putAccounts(accounts) { await writeJson('data/accounts/index.json', accounts, 'panel: update accounts'); },
    async listTags() { return readJson('data/tags.json', {}); },
    async putTags(tags) { await writeJson('data/tags.json', tags, 'panel: update tags'); },
    async listSources() { return readJson('data/sources.json', []); },
    async putSources(sources) { await writeJson('data/sources.json', sources, 'panel: update sources'); },
    async listTodos() { return readJson('data/todos.json', []); },
    async putTodos(todos) { await writeJson('data/todos.json', todos, 'panel: update todos'); },
    async listActivity() { return readJson('data/activity.json', []); },
    async putActivity(entries) { await writeJson('data/activity.json', entries, 'panel: update activity'); },
    // Optimistic-concurrency updates (see updateJsonFile): the API layer
    // expresses every JSON-slot mutation as a re-runnable mutator.
    async updateAccounts(mutator) { return updateJsonFile('data/accounts/index.json', [], 'panel: update accounts', mutator); },
    async updateTags(mutator) { return updateJsonFile('data/tags.json', {}, 'panel: update tags', mutator); },
    async updateSources(mutator) { return updateJsonFile('data/sources.json', [], 'panel: update sources', mutator); },
    async updateTodos(mutator) { return updateJsonFile('data/todos.json', [], 'panel: update todos', mutator); },
    async updateActivity(mutator) { return updateJsonFile('data/activity.json', [], 'panel: update activity', mutator); },
    // OAuth authorization-server state (src/oauth.mjs): registered
    // clients + hashed authorization codes / refresh tokens. Same
    // JSON-slot treatment — never cached, optimistic-concurrency writes.
    async listOAuth() { return readJson('data/oauth.json', { clients: {}, codes: {}, refresh: {}, used_refresh: [] }); },
    async putOAuth(state) { await writeJson('data/oauth.json', state, 'panel: update oauth'); },
    async updateOAuth(mutator) { return updateJsonFile('data/oauth.json', { clients: {}, codes: {}, refresh: {}, used_refresh: [] }, 'panel: update oauth', mutator); },
    async listAutomations() {
      const stored = await readJson('data/automations.json', null);
      if (Array.isArray(stored)) return stored;
      // File not seeded yet: fall back to the display mirror passed in by
      // the Worker (same defaults the placeholder storage used).
      return (opts.defaultAutomations || []).map((a) => ({ ...a }));
    },
  };
}
