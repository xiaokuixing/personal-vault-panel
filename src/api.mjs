// Shared REST API handler used by BOTH server/dev.mjs (local files) and
// src/worker.js (Cloudflare). All environment differences live behind the
// storage adapter interface:
//
//   kind                                   -> string shown by /api/health
//   healthInfo (optional)                  -> extra read-only diagnostics
//                                             merged into /api/health
//                                             (booleans/strings only, no secrets)
//   listItems(type) / getItem(type,id) / putItem(type,id,raw) / deleteItem(type,id)
//   listItemsMeta(type)                    -> per-type metadata index
//                                             (data/<type>/index.json):
//                                             itemMeta() entries — every
//                                             field except the body, plus
//                                             its excerpt. Stats, tag /
//                                             source usage and excerpt-
//                                             shaped list reads go through
//                                             it (ONE storage read per
//                                             type); full bodies still
//                                             come from listItems/getItem.
//   listAccounts() / putAccounts(accounts)
//   listTags() / putTags(pools)            -> per-section tag pools (data/tags.json):
//                                             { memory: [], resources: [], accounts: [], todos: [] }
//   listSources() / putSources(sources)    -> string[] registry (data/sources.json)
//   listTodos() / putTodos(todos)
//   listActivity() / putActivity(entries)  -> append-only log (data/activity.json)
//   updateAccounts/updateTags/updateSources/updateTodos/updateActivity(mutator)
//                                          -> optimistic-concurrency updates:
//                                             the mutator is re-applied to the
//                                             freshest stored value on every
//                                             retry (see github-storage.mjs), so
//                                             parallel writes never overwrite
//                                             each other. ALL JSON-slot mutations
//                                             below go through these, never
//                                             list+put pairs.
//   listAutomations()                      -> read-only display mirror (data/automations.json)
//
// Routes:
//   GET    /api/health
//   GET    /api/guide                  -> { guide } the writing guide text
//                                        (same text as MCP vault_guide
//                                        and the repo's GUIDE.md)
//   GET    /api/stats
//   GET    /api/search?q=
//   GET    /api/items/:type            type = memory | resources (?q= &tag= &source=)
//   GET    /api/items/:type/:id
//   POST   /api/items/:type
//   PUT    /api/items/:type/:id
//   DELETE /api/items/:type/:id
//   GET    /api/accounts               (?q= &tag=)
//   POST   /api/accounts
//   PUT    /api/accounts/:id
//   DELETE /api/accounts/:id
//   GET    /api/tags                   -> {sections: {memory: [{name,count}], ...}}
//   GET    /api/tags?section=X         -> {section, tags: [{name, count}]}
//   POST   /api/tags                   {section, name}   create in that section's pool
//   PUT    /api/tags/:name?section=X   {name}   rename within the pool; rewrites that section's references
//   POST   /api/tags/:name/merge?section=X {into}  merge within the pool
//   DELETE /api/tags/:name?section=X            removes tag + that section's references
//   GET    /api/automations            -> read-only [{id, name, desc, schedule_text, status}]
//   GET    /api/sources                -> [{name, count}]
//   POST   /api/sources                {name}
//   PUT    /api/sources/:name          {name}   rename; rewrites memory items
//   GET    /api/todos                 live todos only; ?include_deleted=1 adds soft-deleted ones
//   POST   /api/todos
//   PUT    /api/todos/:id
//   POST   /api/todos/:id/toggle
//   POST   /api/todos/:id/restore     clear deleted_at (undo a soft delete)
//   DELETE /api/todos/:id             soft delete (sets deleted_at); on an already
//                                     soft-deleted todo it destroys it for good
//   DELETE /api/todos/:id?permanent=1 destroy immediately, whatever its state
//
// Every write (including tag/source management) appends one activity entry.

import {
  isValidType, toItem, filterItems, normaliseItemInput, serializeFrontmatter,
  slugify, normaliseAccountInput, normaliseTodoInput,
  nameKey, validateNewName, findInRegistry,
  TAG_SECTIONS, normaliseTagPools,
  computeStats, tagUsage, sourceUsage,
  shapeMemoryListItem, itemFromMeta, memoryLevelOf,
} from './lib.mjs';
import { GUIDE_MD } from './guide.mjs';

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const notFound = () => Object.assign(new Error('not found'), { status: 404 });

export function createApiHandler(storage) {
  async function log(section, action, title) {
    // Append via update*: the activity file is written by EVERY mutation,
    // so it is the hottest contention point in the panel — a list+put
    // pair here lost entries whenever two writes overlapped.
    const entry = { ts: new Date().toISOString(), section, action, title: String(title || '') };
    await storage.updateActivity((entries) => { entries.push(entry); return entries; });
  }

  // Aggregations load through the per-type metadata index (one storage
  // read per type) instead of one read per item file. computeStats /
  // tagUsage / sourceUsage only ever touch metadata fields (counts,
  // tags, source), so their results are identical — at a fraction of
  // the subrequests (this is what keeps /api/stats under the Workers
  // subrequest limit as the vault grows).
  const hasMetaIndex = typeof storage.listItemsMeta === 'function';
  async function listMeta(type) {
    return hasMetaIndex ? storage.listItemsMeta(type) : storage.listItems(type);
  }
  async function loadAllMeta() {
    const [memory, resources, accounts, todos, tags, sources, activity] = await Promise.all([
      listMeta('memory'),
      listMeta('resources'),
      storage.listAccounts(),
      storage.listTodos(),
      storage.listTags(),
      storage.listSources(),
      storage.listActivity(),
    ]);
    return { memory, resources, accounts, todos, tags: normaliseTagPools(tags), sources, activity };
  }

  async function getPools() {
    return normaliseTagPools(await storage.listTags());
  }

  // Run `fn(tags) -> tags` over the tag-bearing records of ONE section only;
  // returns how many records changed. Used by tag rename / merge / delete —
  // pools are isolated, so other sections' records are never touched.
  async function rewriteTagsInSection(section, fn) {
    let affected = 0;
    if (section === 'memory' || section === 'resources') {
      for (const item of await storage.listItems(section)) {
        const next = fn(item.tags || []);
        if (JSON.stringify(next) !== JSON.stringify(item.tags || [])) {
          affected += 1;
          await storage.putItem(section, item.id, serializeFrontmatter(
            { title: item.title, tags: next, source: item.source || '', date: item.date || '', level: item.level || '', created: item.created, updated: item.updated, example: item.example },
            item.body,
          ));
        }
      }
      return affected;
    }
    if (section === 'accounts') {
      let count = 0;
      await storage.updateAccounts((accounts) => {
        count = 0;
        let changed = false;
        for (const a of accounts) {
          const next = fn(a.tags || []);
          if (JSON.stringify(next) !== JSON.stringify(a.tags || [])) { a.tags = next; changed = true; count += 1; }
        }
        return changed ? accounts : undefined;
      });
      return count;
    }
    if (section === 'todos') {
      let count = 0;
      await storage.updateTodos((todos) => {
        count = 0;
        let changed = false;
        for (const t of todos) {
          const next = fn(t.tags || []);
          if (JSON.stringify(next) !== JSON.stringify(t.tags || [])) { t.tags = next; changed = true; count += 1; }
        }
        return changed ? todos : undefined;
      });
      return count;
    }
    return affected;
  }

  const dedupeByKey = (tags) => {
    const seen = new Set();
    return tags.filter((t) => {
      const k = nameKey(t);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  async function rewriteMemorySources(fn) {
    let affected = 0;
    for (const item of await storage.listItems('memory')) {
      const next = fn(item.source || '');
      if (next !== (item.source || '')) {
        affected += 1;
        await storage.putItem('memory', item.id, serializeFrontmatter(
          { title: item.title, tags: item.tags || [], source: next, date: item.date || '', level: item.level || '', created: item.created, updated: item.updated, example: item.example },
          item.body,
        ));
      }
    }
    return affected;
  }

  return async function handle(method, url, rawBody) {
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
    const body = () => {
      if (!rawBody) return {};
      try { return JSON.parse(rawBody); } catch { throw badRequest('请求体不是合法 JSON'); }
    };
    try {
      if (url.pathname === '/api/health') {
        // storage.healthInfo carries read-only diagnostics from the adapter
        // (e.g. github_token_present boolean, github_repo) — never secrets.
        const info = storage.healthInfo || {};
        return { status: 200, body: { ok: true, storage: storage.kind || 'unknown', ...info } };
      }

      if (url.pathname === '/api/guide' && method === 'GET') {
        // The writing guide, served from the single source in
        // src/guide.mjs (identical text to MCP's vault_guide tool and
        // the repo's GUIDE.md). Auth is the caller's business — the
        // Worker gate / dev server decide who may call /api/* at all.
        return { status: 200, body: { guide: GUIDE_MD } };
      }

      if (url.pathname === '/api/stats' && method === 'GET') {
        const all = await loadAllMeta();
        return { status: 200, body: computeStats(all) };
      }

      if (url.pathname === '/api/search' && method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        if (!q) return { status: 200, body: { memory: [], resources: [], accounts: [], todos: [] } };
        // Search runs over the metadata index (titles, tags, source and
        // the stored body excerpts) + the single-file collections, NOT
        // over full bodies: a full-text fan-out cost one subrequest per
        // item file and died on the same limit as /api/stats. A keyword
        // that only appears deep inside a long body (past the excerpt)
        // is the accepted miss; titles/tags/excerpts cover the panel's
        // global search box, and single items stay fully readable.
        const [memory, resources, accounts, todos] = await Promise.all([
          listMeta('memory'),
          listMeta('resources'),
          storage.listAccounts(),
          storage.listTodos(),
        ]);
        const hit = (fields) => fields.join('\n').toLowerCase().includes(q);
        const textOf = (i) => i.excerpt ?? i.body ?? '';
        return {
          status: 200,
          body: {
            memory: memory.filter((i) => hit([i.title, textOf(i), i.source || '', ...(i.tags || [])])).map((i) => ({ id: i.id, title: i.title })),
            resources: resources.filter((i) => hit([i.title, textOf(i), ...(i.tags || [])])).map((i) => ({ id: i.id, title: i.title })),
            accounts: accounts.filter((a) => hit([a.name, a.category, a.note || '', ...(a.tags || [])])).map((a) => ({ id: a.id, title: a.name })),
            todos: todos.filter((t) => !t.deleted_at && hit([t.title, t.note || '', ...(t.tags || [])])).map((t) => ({ id: t.id, title: t.title, done: t.done })),
          },
        };
      }

      // ---------- items (memory / resources) ----------
      if (parts[1] === 'items' && isValidType(parts[2])) {
        const type = parts[2];
        const id = parts[3] ? decodeURIComponent(parts[3]) : null;
        if (method === 'GET' && !id) {
          const q = url.searchParams.get('q') || '';
          const tag = url.searchParams.get('tag') || '';
          const source = url.searchParams.get('source') || '';
          const level = type === 'memory' ? (url.searchParams.get('level') || '') : '';
          const full = url.searchParams.get('full') === '1';
          // Index path: excerpt-shaped lists (the default for API/MCP
          // callers) are served from the metadata index — one storage
          // read, no per-item fan-out. A keyword query still needs the
          // real bodies to match against, and full=1 callers (the
          // panel, the CLI) asked for full text explicitly, so both
          // take the classic listItems path below.
          if (!full && !q && hasMetaIndex) {
            const filtered = filterItems(await storage.listItemsMeta(type), '', tag, source, { level });
            if (type === 'memory') {
              // Long memories are contractually FULL rows even in
              // index mode; they are few by design, so fetch just
              // those files. Short rows rebuild from their excerpts.
              const out = [];
              for (const m of filtered) {
                out.push(memoryLevelOf(m) === 'long'
                  ? ((await storage.getItem(type, m.id)) || itemFromMeta(m))
                  : itemFromMeta(m));
              }
              return { status: 200, body: { items: out } };
            }
            return { status: 200, body: { items: filtered.map((m) => itemFromMeta(m)) } };
          }
          const items = await storage.listItems(type);
          const filtered = filterItems(items, q, tag, source, { level });
          if (type === 'memory') {
            // Layered reads: long memories come back in full, short
            // ones as an excerpt index — unless the caller passes
            // full=1 (the panel always does; it renders bodies and
            // edits from this list). Single-item GETs are never shaped.
            return { status: 200, body: { items: filtered.map((i) => shapeMemoryListItem(i, full)) } };
          }
          return { status: 200, body: { items: filtered } };
        }
        if (method === 'GET' && id) {
          const item = await storage.getItem(type, id);
          if (!item) throw notFound();
          return { status: 200, body: item };
        }
        if (method === 'POST' && !id) {
          const [pools, sources] = await Promise.all([getPools(), storage.listSources()]);
          const { meta, body: text } = normaliseItemInput(body(), null, { type, tags: pools[type], sources });
          const newId = slugify(meta.title, undefined) + '-' + Date.now().toString(36);
          await storage.putItem(type, newId, serializeFrontmatter(meta, text));
          await log(type, 'create', meta.title);
          return { status: 201, body: await storage.getItem(type, newId) };
        }
        if (method === 'PUT' && id) {
          const existing = await storage.getItem(type, id);
          if (!existing) throw notFound();
          const [pools, sources] = await Promise.all([getPools(), storage.listSources()]);
          const { meta, body: text } = normaliseItemInput(body(), existing, { type, tags: pools[type], sources });
          await storage.putItem(type, id, serializeFrontmatter(meta, text));
          await log(type, 'update', meta.title);
          return { status: 200, body: await storage.getItem(type, id) };
        }
        if (method === 'DELETE' && id) {
          const existing = await storage.getItem(type, id);
          if (!existing) throw notFound();
          await storage.deleteItem(type, id);
          await log(type, 'delete', existing.title);
          return { status: 200, body: { ok: true } };
        }
      }

      // ---------- accounts ----------
      if (parts[1] === 'accounts') {
        const id = parts[2] ? decodeURIComponent(parts[2]) : null;
        if (method === 'GET' && !id) {
          let accounts = await storage.listAccounts();
          const tag = url.searchParams.get('tag') || '';
          if (tag === '__none__') accounts = accounts.filter((a) => !(a.tags || []).length);
          else if (tag) accounts = accounts.filter((a) => (a.tags || []).includes(tag));
          const q = (url.searchParams.get('q') || '').toLowerCase();
          if (q) accounts = accounts.filter((a) => [a.name, a.category, a.note, ...(a.tags || [])].join(' ').toLowerCase().includes(q));
          return { status: 200, body: { accounts } };
        }
        if (method === 'POST' && !id) {
          const account = normaliseAccountInput(body(), null, { tags: (await getPools()).accounts });
          await storage.updateAccounts((accounts) => { accounts.push(account); return accounts; });
          await log('accounts', 'create', account.name);
          return { status: 201, body: account };
        }
        if (method === 'PUT' && id) {
          const pools = await getPools();
          let updated;
          await storage.updateAccounts((accounts) => {
            const idx = accounts.findIndex((a) => a.id === id);
            if (idx === -1) throw notFound();
            updated = normaliseAccountInput(body(), accounts[idx], { tags: pools.accounts });
            accounts[idx] = updated;
            return accounts;
          });
          await log('accounts', 'update', updated.name);
          return { status: 200, body: updated };
        }
        if (method === 'DELETE' && id) {
          let target;
          await storage.updateAccounts((accounts) => {
            target = accounts.find((a) => a.id === id);
            if (!target) throw notFound();
            return accounts.filter((a) => a.id !== id);
          });
          await log('accounts', 'delete', target.name);
          return { status: 200, body: { ok: true } };
        }
      }

      // ---------- tags: per-section pools ----------
      // Every operation is scoped to ONE section's pool (?section= on the
      // URL, or "section" in the POST body). The same name may exist in
      // several pools; rename/merge/delete only touch that section.
      if (parts[1] === 'tags') {
        const name = parts[2] ? decodeURIComponent(parts[2]) : null;
        const sub = parts[3] || null;
        const requireSection = (data) => {
          const section = url.searchParams.get('section') || data?.section || '';
          if (!TAG_SECTIONS.includes(section)) {
            throw badRequest('section 必须是 memory / resources / accounts / todos 之一');
          }
          return section;
        };
        if (method === 'GET' && !name) {
          const section = url.searchParams.get('section') || '';
          if (section && !TAG_SECTIONS.includes(section)) {
            throw badRequest('section 必须是 memory / resources / accounts / todos 之一');
          }
          const all = await loadAllMeta();
          // Tag counts describe the live lists; binned todos don't count.
          const usage = tagUsage(all.tags, { ...all, todos: all.todos.filter((t) => !t.deleted_at) });
          if (section) return { status: 200, body: { section, tags: usage[section] } };
          return { status: 200, body: { sections: usage } };
        }
        if (method === 'POST' && !name) {
          const data = body();
          const section = requireSection(data);
          let created;
          await storage.updateTags((raw) => {
            const pools = normaliseTagPools(raw);
            created = validateNewName(pools[section], data.name, { label: '标签' });
            pools[section].push(created);
            return pools;
          });
          await log('tags', 'create', created);
          return { status: 201, body: { name: created, section } };
        }
        if (name && sub === 'merge' && method === 'POST') {
          const data = body();
          const section = requireSection(data);
          const pools = await getPools();
          const pool = pools[section];
          const from = findInRegistry(pool, name);
          if (!from) throw notFound();
          const into = findInRegistry(pool, data.into || '');
          if (!into) throw badRequest('合并目标标签不存在（或不在本区标签池里）');
          if (nameKey(into) === nameKey(from)) throw badRequest('不能合并到自身');
          const affected = await rewriteTagsInSection(section, (tags) =>
            dedupeByKey(tags.map((t) => (nameKey(t) === nameKey(from) ? into : t))));
          await storage.updateTags((raw) => {
            const poolsNow = normaliseTagPools(raw);
            poolsNow[section] = poolsNow[section].filter((t) => nameKey(t) !== nameKey(from));
            return poolsNow;
          });
          await log('tags', 'delete', `${from}（合并到 ${into}）`);
          return { status: 200, body: { ok: true, from, into, affected, section } };
        }
        if (name && method === 'PUT') {
          const data = body();
          const section = requireSection(data);
          const pools = await getPools();
          const pool = pools[section];
          const from = findInRegistry(pool, name);
          if (!from) throw notFound();
          const to = validateNewName(pool, data.name, { label: '标签', ignoreKey: nameKey(from) });
          if (nameKey(to) !== nameKey(from)) {
            await rewriteTagsInSection(section, (tags) => tags.map((t) => (nameKey(t) === nameKey(from) ? to : t)));
          }
          await storage.updateTags((raw) => {
            const poolsNow = normaliseTagPools(raw);
            poolsNow[section] = poolsNow[section].map((t) => (nameKey(t) === nameKey(from) ? to : t));
            return poolsNow;
          });
          await log('tags', 'update', `${from} → ${to}`);
          return { status: 200, body: { ok: true, from, name: to, section } };
        }
        if (name && method === 'DELETE') {
          const section = requireSection(null);
          const pools = await getPools();
          const pool = pools[section];
          const target = findInRegistry(pool, name);
          if (!target) throw notFound();
          const affected = await rewriteTagsInSection(section, (tags) => tags.filter((t) => nameKey(t) !== nameKey(target)));
          await storage.updateTags((raw) => {
            const poolsNow = normaliseTagPools(raw);
            poolsNow[section] = poolsNow[section].filter((t) => nameKey(t) !== nameKey(target));
            return poolsNow;
          });
          await log('tags', 'delete', target);
          return { status: 200, body: { ok: true, affected, section } };
        }
      }

      // ---------- automations (read-only display mirror) ----------
      // The source of truth is Muse's scheduler; data/automations.json is
      // only a mirror for display, maintained by the main agent. No writes.
      if (parts[1] === 'automations' && method === 'GET') {
        const automations = storage.listAutomations ? await storage.listAutomations() : [];
        return { status: 200, body: { automations } };
      }

      // ---------- sources registry ----------
      if (parts[1] === 'sources') {
        const name = parts[2] ? decodeURIComponent(parts[2]) : null;
        if (method === 'GET' && !name) {
          const [registry, memory] = await Promise.all([storage.listSources(), listMeta('memory')]);
          return { status: 200, body: { sources: sourceUsage(registry, memory) } };
        }
        if (method === 'POST' && !name) {
          let created;
          await storage.updateSources((registry) => {
            created = validateNewName(registry, body().name, { label: '来源' });
            registry.push(created);
            return registry;
          });
          await log('sources', 'create', created);
          return { status: 201, body: { name: created } };
        }
        if (name && method === 'PUT') {
          const registry = await storage.listSources();
          const from = findInRegistry(registry, name);
          if (!from) throw notFound();
          const to = validateNewName(registry, body().name, { label: '来源', ignoreKey: nameKey(from) });
          if (nameKey(to) !== nameKey(from)) {
            await rewriteMemorySources((s) => (nameKey(s) === nameKey(from) ? to : s));
          }
          await storage.updateSources((reg) => reg.map((s) => (nameKey(s) === nameKey(from) ? to : s)));
          await log('sources', 'update', `${from} → ${to}`);
          return { status: 200, body: { ok: true, from, name: to } };
        }
      }

      // ---------- todos ----------
      if (parts[1] === 'todos') {
        const id = parts[2] ? decodeURIComponent(parts[2]) : null;
        const sub = parts[3] || null;
        if (method === 'GET' && !id) {
          // Default: live todos only, so reminder jobs and other plain
          // consumers never see the bin. The panel passes
          // ?include_deleted=1 to render the 已删除 group itself.
          const includeDeleted = url.searchParams.get('include_deleted') === '1';
          const all = await storage.listTodos();
          const todos = includeDeleted ? all : all.filter((t) => !t.deleted_at);
          return { status: 200, body: { todos } };
        }
        if (method === 'POST' && !id) {
          const todo = normaliseTodoInput(body(), null, { tags: (await getPools()).todos });
          await storage.updateTodos((todos) => { todos.push(todo); return todos; });
          await log('todos', 'create', todo.title);
          return { status: 201, body: todo };
        }
        if (id && sub === 'toggle' && method === 'POST') {
          // The flip is expressed against the freshest stored value on
          // every retry, so N parallel toggles compose into exactly N
          // flips instead of overwriting each other.
          const pools = await getPools();
          let updated;
          await storage.updateTodos((todos) => {
            const idx = todos.findIndex((t) => t.id === id);
            if (idx === -1) throw notFound();
            updated = normaliseTodoInput({ ...todos[idx], done: !todos[idx].done }, todos[idx], { tags: pools.todos });
            todos[idx] = updated;
            return todos;
          });
          await log('todos', 'update', updated.title);
          return { status: 200, body: updated };
        }
        if (method === 'PUT' && id) {
          const pools = await getPools();
          let updated;
          await storage.updateTodos((todos) => {
            const idx = todos.findIndex((t) => t.id === id);
            if (idx === -1) throw notFound();
            updated = normaliseTodoInput(body(), todos[idx], { tags: pools.todos });
            todos[idx] = updated;
            return todos;
          });
          await log('todos', 'update', updated.title);
          return { status: 200, body: updated };
        }
        if (id && sub === 'restore' && method === 'POST') {
          let restored;
          await storage.updateTodos((todos) => {
            const idx = todos.findIndex((t) => t.id === id);
            if (idx === -1) throw notFound();
            restored = { ...todos[idx], deleted_at: null, updated: new Date().toISOString() };
            todos[idx] = restored;
            return todos;
          });
          await log('todos', 'restore', restored.title);
          return { status: 200, body: restored };
        }
        if (method === 'DELETE' && id) {
          // Soft delete first: a plain DELETE on a live todo only stamps
          // deleted_at (the row moves to the panel's 已删除 bin and can be
          // restored). Deleting an already-binned todo — or passing
          // ?permanent=1 — removes the record for good.
          const permanent = url.searchParams.get('permanent') === '1';
          let target;
          let destroyed = false;
          await storage.updateTodos((todos) => {
            const idx = todos.findIndex((t) => t.id === id);
            if (idx === -1) throw notFound();
            target = todos[idx];
            if (permanent || target.deleted_at) {
              destroyed = true;
              return todos.filter((t) => t.id !== id);
            }
            todos[idx] = { ...target, deleted_at: new Date().toISOString(), updated: new Date().toISOString() };
            target = todos[idx];
            return todos;
          });
          if (destroyed) {
            await log('todos', 'destroy', target.title);
            return { status: 200, body: { ok: true, destroyed: true } };
          }
          await log('todos', 'soft_delete', target.title);
          return { status: 200, body: target };
        }
      }

      return { status: 404, body: { error: 'unknown route' } };
    } catch (err) {
      return { status: err.status || 500, body: { error: err.message || 'server error' } };
    }
  };
}
