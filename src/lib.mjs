// Shared helpers used by BOTH the local Node dev server (server/dev.mjs)
// and the Cloudflare Worker (src/worker.js) via the shared API handler
// (src/api.mjs). No environment-specific APIs here (no fs, no fetch to
// storage) so this file runs unchanged in both places.

// ---------- Frontmatter ----------
// Format:
//   ---
//   title: My note
//   tags: tag1, tag2
//   source: GPT            (memory items only)
//   date: 2026-12-03       (memory items only: the day the memory BELONGS
//                           to — what it records — not when it was typed)
//   level: short           (memory items only: long = 长期记忆 (facts that
//                           stay true), short = 短期记忆 (diaries, the
//                           default); drives the layered list reads)
//   created: 2026-12-03T00:00:00.000Z
//   updated: 2026-12-03T00:00:00.000Z
//   example: true          (optional)
//   ---
//   body markdown...

export function parseFrontmatter(raw) {
  const meta = { title: '', tags: [], source: '', date: '', level: '', created: '', updated: '', example: false };
  if (!raw.startsWith('---')) return { meta, body: raw };
  const end = raw.indexOf('\n---', 3);
  if (end === -1) return { meta, body: raw };
  const head = raw.slice(3, end).trim();
  const body = raw.slice(end + 4).replace(/^\r?\n/, '');
  for (const line of head.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_]+):\s*(.*)$/);
    if (!m) continue;
    const [, key, val] = m;
    if (key === 'tags') meta.tags = val.split(',').map((s) => s.trim()).filter(Boolean);
    else if (key === 'example') meta.example = val.trim() === 'true';
    else if (key in meta) meta[key] = val.trim();
  }
  return { meta, body };
}

export function serializeFrontmatter(meta, body) {
  const lines = [
    '---',
    `title: ${meta.title || ''}`,
    `tags: ${(meta.tags || []).join(', ')}`,
  ];
  if (meta.source) lines.push(`source: ${meta.source}`);
  if (meta.date) lines.push(`date: ${meta.date}`);
  if (meta.level) lines.push(`level: ${meta.level}`);
  lines.push(
    `created: ${meta.created || ''}`,
    `updated: ${meta.updated || ''}`,
  );
  if (meta.example) lines.push('example: true');
  lines.push('---', '');
  return lines.join('\n') + (body || '');
}

// ---------- IDs / slugs ----------

export function slugify(title, fallbackId) {
  const slug = String(title || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || fallbackId || `item-${Date.now()}`;
}

export function newId() {
  return `item-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// ---------- Tag / source registries (closed vocabularies) ----------
// Tags and memory sources live in registries (data/tags.json,
// data/sources.json). Content may only reference names that exist in the
// registry — this is what keeps tags from sprawling/duplicating over time.
// Names are compared case-insensitively after whitespace normalisation, and
// content always stores the registry's canonical spelling.

// Normalise a candidate registry name: trim + collapse inner whitespace.
export function normaliseName(name) {
  return String(name ?? '').trim().replace(/\s+/g, ' ');
}

export function nameKey(name) {
  return normaliseName(name).toLowerCase();
}

// Find the canonical registry entry for a name, or null.
export function findInRegistry(registry, name) {
  const key = nameKey(name);
  return (registry || []).find((entry) => nameKey(entry) === key) || null;
}

// Validate a registry name for create/rename. Returns the normalised name.
export function validateNewName(registry, name, { label = '标签', ignoreKey = null } = {}) {
  const normalised = normaliseName(name);
  if (!normalised) throw badRequest(`${label}名不能为空`);
  const clash = (registry || []).find(
    (entry) => nameKey(entry) === nameKey(normalised) && nameKey(entry) !== ignoreKey,
  );
  if (clash) throw badRequest(`${label}「${clash}」已存在（同名/近名不允许重复创建）`);
  return normalised;
}

// Canonicalise + validate a list of tag names against the registry.
// Throws 400 listing any unregistered tag. Returns canonical spellings,
// de-duplicated, order preserved.
export function canonicaliseTags(tags, registry) {
  const raw = Array.isArray(tags)
    ? tags
    : String(tags || '').split(',');
  const out = [];
  const seen = new Set();
  const unknown = [];
  for (const t of raw) {
    const name = normaliseName(t);
    if (!name) continue;
    const canonical = findInRegistry(registry, name);
    if (!canonical) { unknown.push(name); continue; }
    const key = nameKey(canonical);
    if (!seen.has(key)) { seen.add(key); out.push(canonical); }
  }
  if (unknown.length) {
    throw badRequest(`标签未注册（请先在设置里新建）：${unknown.join('、')}`);
  }
  return out;
}

// Canonicalise + validate a single source name against the sources registry.
export function canonicaliseSource(source, registry) {
  const name = normaliseName(source);
  if (!name) return '';
  const canonical = findInRegistry(registry, name);
  if (!canonical) throw badRequest(`来源未注册（请先在设置里新建）：${name}`);
  return canonical;
}

// ---------- Memory dates ----------
// A memory carries TWO different days and the panel must not conflate
// them: `created` is the real entry timestamp (when the record was
// typed in, server-stamped, never backdated), while `date`
// (YYYY-MM-DD) is the day the memory BELONGS to — the day it records.
// Filters and ordering run on `date`; legacy items without one fall
// back to the Shanghai day of `created`.

// The Asia/Shanghai calendar day ('YYYY-MM-DD') of an ISO timestamp.
// Date-only strings pass through unchanged; missing/unparseable -> ''.
export function shanghaiDay(ts) {
  const s = String(ts || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function todayInShanghai() {
  return shanghaiDay(new Date().toISOString());
}

// The effective memory date of an item: its explicit `date` when valid,
// else the Shanghai day of `created` (legacy items predate the field).
export function memoryDateOf(item) {
  if (item && isValidDateStr(item.date || '')) return item.date;
  return shanghaiDay(item?.created) || String(item?.created || '').slice(0, 10);
}

// ---------- Memory levels (long / short) ----------
// A memory is either LONG-term (持久事实、偏好、决定、约定 — still true
// months later) or SHORT-term (diaries and one-day events). The field
// drives the layered list reads below: long memories are few and dense,
// so lists return them in full; short memories can grow into hundreds
// of diaries, so lists return an index shape (excerpt) by default and
// callers fetch single items in full when they need one. Anything that
// is not explicitly 'long' behaves as 'short' (legacy items predate
// the field; the create/update path stamps 'short' as the default).
export const MEMORY_LEVELS = ['long', 'short'];

export function memoryLevelOf(item) {
  return item && item.level === 'long' ? 'long' : 'short';
}

export const EXCERPT_CHARS = 200;

// Plain-text excerpt of a markdown body: markdown punctuation stripped,
// whitespace collapsed, cut at EXCERPT_CHARS with an ellipsis appended
// when truncated. Returns { text, truncated }.
export function bodyExcerpt(body, max = EXCERPT_CHARS) {
  const plain = String(body || '')
    .replace(/[#>*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return { text: plain, truncated: false };
  return { text: plain.slice(0, max) + '…', truncated: true };
}

// Shape one memory for a LIST response (GET /api/items/memory without
// full=1, MCP list_memory without full=true):
//   long  -> returned untouched (full body);
//   short -> body replaced by its plain-text excerpt and flagged with
//            excerpt: true when (and only when) the excerpt actually
//            cut something, so a caller can tell index rows from full
//            rows and go read the single item when it needs the rest.
// Single-item GETs and full=1 lists never pass through here.
export function shapeMemoryListItem(item, full = false) {
  if (full || memoryLevelOf(item) === 'long') return item;
  const { text, truncated } = bodyExcerpt(item.body);
  if (!truncated) return item;
  return { ...item, body: text, excerpt: true };
}

// ---------- Item metadata index ----------
// listItems() costs one storage read PER item file. Aggregations that
// only need metadata (dashboard stats, tag/source usage counts) and the
// excerpt-shaped list reads therefore go through a per-type metadata
// index instead (data/<type>/index.json, maintained by the storage
// adapters on every put/delete): one entry per item carrying every
// toItem field EXCEPT the body, plus the body's plain-text excerpt so
// index-mode lists can render/search exactly the rows shapeMemoryListItem
// would produce for short items. Full bodies are still read from the
// item files themselves (single GET, full=1 lists, long-memory rows).

// Build one index entry from a full item.
export function itemMeta(item) {
  const { body, ...rest } = item || {};
  const { text, truncated } = bodyExcerpt(body);
  return { ...rest, excerpt: text, excerpt_truncated: truncated };
}

// Rebuild a list-row item from an index entry: the excerpt stands in
// for the body, flagged `excerpt: true` only when it actually cut
// something (the same contract shapeMemoryListItem uses).
export function itemFromMeta(meta) {
  if (!meta) return null;
  const { excerpt, excerpt_truncated, ...rest } = meta;
  const out = { ...rest, body: excerpt || '' };
  if (excerpt_truncated) out.excerpt = true;
  return out;
}

// ---------- Items ----------

export const ITEM_TYPES = ['memory', 'resources'];

export function isValidType(type) {
  return ITEM_TYPES.includes(type);
}

// Build the public JSON shape for one stored markdown file.
export function toItem(type, id, raw) {
  const { meta, body } = parseFrontmatter(raw);
  const item = { type, id, ...meta, body };
  // Memories always expose their effective level: files written before
  // the field existed have no `level:` line and read as 'short'.
  if (type === 'memory') item.level = memoryLevelOf(item);
  return item;
}

export function filterItems(items, q, tag, source, opts = {}) {
  let out = items;
  if (tag === '__none__') out = out.filter((i) => !(i.tags || []).length);
  else if (tag) out = out.filter((i) => (i.tags || []).includes(tag));
  if (source === '__none__') out = out.filter((i) => !i.source);
  else if (source) out = out.filter((i) => i.source === source);
  // level (memory only): 'long' | 'short'; legacy items without the
  // field count as short via memoryLevelOf. Unknown values are ignored
  // (the write path is where level is strictly validated).
  if (opts.level === 'long' || opts.level === 'short') {
    out = out.filter((i) => memoryLevelOf(i) === opts.level);
  }
  if (q) {
    const needle = q.toLowerCase();
    out = out.filter((i) =>
      [i.title, i.body, i.source || '', ...(i.tags || [])].join('\n').toLowerCase().includes(needle),
    );
  }
  if (out.length && out[0].type === 'memory') {
    // Memories order by the day they BELONG to (memoryDateOf), newest
    // first — a backfilled old memory filed today takes its place in
    // the past instead of jumping the queue. Ties break on the real
    // entry time, then on last edit.
    return out.sort((a, b) =>
      memoryDateOf(b).localeCompare(memoryDateOf(a))
      || String(b.created).localeCompare(String(a.created))
      || String(b.updated).localeCompare(String(a.updated)));
  }
  return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

// Validate + normalise a create/update payload for a markdown item.
// opts: { type, tags: tagRegistry, sources: sourceRegistry }
// Tags must exist in the registry; memory items get a validated `source`
// (defaults to 手动录入 on create).
export function normaliseItemInput(input, existing = null, opts = {}) {
  const now = new Date().toISOString();
  const title = String(input.title || '').trim();
  if (!title) throw badRequest('title is required');
  const tags = canonicaliseTags(input.tags ?? existing?.tags ?? [], opts.tags || []);
  const meta = {
    title,
    tags,
    created: existing?.created || now,
    updated: now,
    example: Boolean(existing?.example),
  };
  if (opts.type === 'memory') {
    let source = input.source ?? existing?.source ?? '';
    if (!source && !existing) source = '手动录入';
    meta.source = source ? canonicaliseSource(source, opts.sources || []) : '';
    // `date` (the day the memory belongs to) is independent of the
    // server-stamped `created`. Create: explicit value wins, otherwise
    // today (Asia/Shanghai). Update: explicit value wins, otherwise the
    // stored one is kept untouched — `created` is never rewritten.
    const rawDate = String(input.date ?? existing?.date ?? '').trim();
    if (rawDate && !isValidDateStr(rawDate)) {
      throw badRequest('date 必须是 YYYY-MM-DD 格式的合法日期');
    }
    meta.date = rawDate || (existing ? '' : todayInShanghai());
    // `level`: long (长期) or short (短期, the default). Explicit value
    // wins, then the stored one, then 'short' — a legacy item gets the
    // default stamped on its first update after the field existed.
    const rawLevel = String(input.level ?? existing?.level ?? '').trim();
    if (rawLevel && !MEMORY_LEVELS.includes(rawLevel)) {
      throw badRequest('level 必须是 long 或 short');
    }
    meta.level = rawLevel || 'short';
  } else if (existing?.source) {
    meta.source = existing.source;
  }
  return { meta, body: String(input.body ?? existing?.body ?? '') };
}

// ---------- Accounts ----------
// Accounts index entries are NON-SENSITIVE metadata only.
// NEVER add password / token / secret fields here — passwords live in Bitwarden.
export const ACCOUNT_FIELDS = ['name', 'category', 'login_url', 'username_hint', 'note'];

export function normaliseAccountInput(input, existing = null, opts = {}) {
  const name = String(input.name || '').trim();
  if (!name) throw badRequest('name is required');
  const out = { id: existing?.id || newId() };
  for (const f of ACCOUNT_FIELDS) out[f] = String(input[f] ?? existing?.[f] ?? '');
  out.tags = canonicaliseTags(input.tags ?? existing?.tags ?? [], opts.tags || []);
  if ('example' in input || existing) out.example = Boolean(input.example ?? existing?.example);
  return out;
}

// Where the "看密码" button points. Opens the Bitwarden web vault; the user
// searches the site name there after unlocking. TODO: verify/adjust the deep
// link format against the current Bitwarden web vault when going live.
export function bitwardenSearchUrl(name) {
  return `https://vault.bitwarden.com/#/search/${encodeURIComponent(name)}`;
}

// ---------- Todos ----------
// Todo shape: { id, title, due, remind_at, note, done, tags, created,
//               updated, done_at, example? }
//   due:       '' or YYYY-MM-DD
//   remind_at: '' or YYYY-MM-DDTHH:mm  (local time, Asia/Shanghai semantics;
//              stored as a plain string, compared as a string)

export function isValidDateStr(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const [, y, mo, d] = m.map(Number);
  const dt = new Date(y, mo - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

export function isValidDateTimeStr(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const [, y, mo, d, hh, mm] = m.map(Number);
  if (hh > 23 || mm > 59) return false;
  const dt = new Date(y, mo - 1, d, hh, mm);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d
    && dt.getHours() === hh && dt.getMinutes() === mm;
}

export function normaliseTodoInput(input, existing = null, opts = {}) {
  const now = new Date().toISOString();
  const title = String(input.title ?? existing?.title ?? '').trim();
  if (!title) throw badRequest('title is required');
  const due = String(input.due ?? existing?.due ?? '').trim();
  if (due && !isValidDateStr(due)) throw badRequest('due 必须是 YYYY-MM-DD 格式的合法日期');
  const remindAt = String(input.remind_at ?? existing?.remind_at ?? '').trim();
  if (remindAt && !isValidDateTimeStr(remindAt)) {
    throw badRequest('remind_at 必须是 YYYY-MM-DDTHH:mm 格式的合法日期时间');
  }
  const done = Boolean(input.done ?? existing?.done ?? false);
  let doneAt = existing?.done_at || null;
  if (done && !existing?.done) doneAt = now;
  if (!done) doneAt = null;
  const out = {
    id: existing?.id || newId(),
    title,
    due,
    remind_at: remindAt,
    note: String(input.note ?? existing?.note ?? ''),
    done,
    tags: canonicaliseTags(input.tags ?? existing?.tags ?? [], opts.tags || []),
    created: existing?.created || now,
    updated: now,
    done_at: doneAt,
    // Soft-delete marker: null = live, ISO timestamp = in the 已删除 bin.
    // Only the DELETE/restore endpoints change it; edits preserve it.
    deleted_at: existing?.deleted_at ?? null,
  };
  if ('example' in input || existing?.example) out.example = Boolean(input.example ?? existing?.example);
  return out;
}

// ---------- Activity log & dashboard stats ----------
// Activity entries: { ts (ISO), section, action, title }
// Actions: create|update|delete for most sections; todos also use
// soft_delete (moved to the bin), restore and destroy (permanent).
// Sections: memory | resources | accounts | todos | tags | sources

// Monday 00:00 (local time) of the week containing `date`.
export function weekStartMonday(date = new Date()) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dow = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - dow);
  return d;
}

export function computeStats({ memory = [], resources = [], accounts = [], todos = [], activity = [] }) {
  const since = weekStartMonday().getTime();
  const week = {};
  for (const section of ['memory', 'resources', 'accounts', 'todos']) {
    week[section] = { added: 0, removed: 0 };
  }
  for (const entry of activity) {
    if (!week[entry.section]) continue;
    if (Date.parse(entry.ts) < since) continue;
    if (entry.action === 'create') week[entry.section].added += 1;
    // A soft delete is when the todo leaves the live list; destroying it
    // later must not count as a second removal.
    else if (entry.action === 'delete' || entry.action === 'soft_delete') week[entry.section].removed += 1;
  }
  // Soft-deleted todos are invisible to every dashboard number.
  const liveTodos = todos.filter((t) => !t.deleted_at);
  const allTagged = [...memory, ...resources, ...accounts, ...liveTodos];
  return {
    totals: {
      memory: memory.length,
      resources: resources.length,
      accounts: accounts.length,
      todos_open: liveTodos.filter((t) => !t.done).length,
      todos: liveTodos.length,
    },
    week,
    tidy: {
      untagged: allTagged.filter((i) => !(i.tags || []).length).length,
      untagged_by_section: {
        memory: memory.filter((i) => !(i.tags || []).length).length,
        resources: resources.filter((i) => !(i.tags || []).length).length,
        accounts: accounts.filter((i) => !(i.tags || []).length).length,
        todos: liveTodos.filter((i) => !(i.tags || []).length).length,
      },
      memory_no_source: memory.filter((i) => !i.source).length,
    },
    recent: [...activity].slice(-10).reverse(),
  };
}

// ---------- Tag pools (one closed vocabulary PER section) ----------
// data/tags.json shape: { memory: [], resources: [], accounts: [], todos: [] }
// Each section validates/renders tags against its OWN pool only; the same
// tag name may exist in several pools and they never interfere.
export const TAG_SECTIONS = ['memory', 'resources', 'accounts', 'todos'];

export function emptyTagPools() {
  return { memory: [], resources: [], accounts: [], todos: [] };
}

// Coerce whatever storage returns (new object shape, legacy string[] from
// the pre-pool registry, or nothing) into a complete pools object.
export function normaliseTagPools(raw) {
  const pools = emptyTagPools();
  if (Array.isArray(raw)) { pools.memory = [...raw]; return pools; }
  if (raw && typeof raw === 'object') {
    for (const section of TAG_SECTIONS) {
      if (Array.isArray(raw[section])) pools[section] = [...raw[section]];
    }
  }
  return pools;
}

// Per-section usage counts: { memory: [{name, count}], resources: [...],
// accounts: [...], todos: [...] } — counts only within that section.
export function tagUsage(pools, { memory = [], resources = [], accounts = [], todos = [] }) {
  const itemsBySection = { memory, resources, accounts, todos };
  const out = {};
  for (const section of TAG_SECTIONS) {
    const items = itemsBySection[section] || [];
    out[section] = ((pools && pools[section]) || []).map((name) => ({
      name,
      count: items.filter((i) => (i.tags || []).includes(name)).length,
    }));
  }
  return out;
}

export function sourceUsage(registry, memory = []) {
  return (registry || []).map((name) => ({
    name,
    count: memory.filter((i) => i.source === name).length,
  }));
}
