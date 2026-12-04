// Offline test for the GitHub Contents API storage adapter
// (src/github-storage.mjs). Stubs the global fetch with an in-memory fake
// of the GitHub Contents API — no network, no real token (the env token
// below is a dummy string used only to prove the adapter sends it as a
// bearer header to the fake; it is not a credential).
//
// Covers: 404 reads as empty collections, create-without-sha, update sends
// the current sha (the fake rejects a wrong/missing sha with 422, like
// GitHub), sha-conflict retry, item round-trip + delete, health diagnostics,
// and the JSON-slot no-read-cache regression (remote change between two
// reads of the same path must be visible on the second read).
// Run: npm run test:github
import { createGitHubStorage } from '../src/github-storage.mjs';
import { createApiHandler } from '../src/api.mjs';
import { serializeFrontmatter } from '../src/lib.mjs';

let passed = 0;
let failed = 0;
function check(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (cond) passed += 1; else { failed += 1; process.exitCode = 1; }
}

// ---------- fake GitHub Contents API ----------
const files = new Map(); // path -> { text, sha }
let shaCounter = 0;
const nextSha = () => `sha-${(shaCounter += 1)}`;
let conflictOnceFor = null; // path: next PUT to it answers 409 exactly once
let conflictBudget = null; // { path, count }: next `count` PUTs to path answer 409
const putLog = []; // { path, hadSha }

const b64encode = (text) => Buffer.from(text, 'utf8').toString('base64');
const b64decode = (b64) => Buffer.from(String(b64 || ''), 'base64').toString('utf8');

function jsonRes(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

const realFetch = globalThis.fetch;
let fetchCount = 0; // every fake GitHub API call (the subrequest counter)
globalThis.fetch = async (url, init = {}) => {
  fetchCount += 1;
  const u = new URL(url);
  if (!u.hostname.includes('api.github.com')) throw new Error(`unexpected host ${u.hostname}`);
  if ((init.headers?.authorization || '') !== 'Bearer dummy-test-token') {
    return jsonRes(401, { message: 'bad credentials' });
  }
  const path = decodeURIComponent(u.pathname.split('/contents/')[1] || '');
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(init.body) : {};

  if (method === 'GET') {
    const file = files.get(path);
    if (file) return jsonRes(200, { type: 'file', name: path.split('/').pop(), path, sha: file.sha, encoding: 'base64', content: b64encode(file.text) });
    // directory listing: files directly under path
    const prefix = `${path}/`;
    const names = [...files.keys()]
      .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .map((p) => p.slice(prefix.length));
    if (names.length) return jsonRes(200, names.map((name) => ({ type: 'file', name, path: prefix + name })));
    return jsonRes(404, { message: 'Not Found' });
  }
  if (method === 'PUT') {
    putLog.push({ path, hadSha: 'sha' in body });
    if (conflictOnceFor === path) { conflictOnceFor = null; return jsonRes(409, { message: 'conflict' }); }
    if (conflictBudget && conflictBudget.path === path && conflictBudget.count > 0) {
      conflictBudget.count -= 1;
      return jsonRes(409, { message: 'conflict' });
    }
    const existing = files.get(path);
    if (existing && body.sha !== existing.sha) return jsonRes(422, { message: 'sha mismatch' });
    if (!existing && 'sha' in body) return jsonRes(422, { message: 'sha provided for new file' });
    const sha = nextSha();
    files.set(path, { text: b64decode(body.content), sha });
    return jsonRes(existing ? 200 : 201, { content: { path, sha } });
  }
  if (method === 'DELETE') {
    const existing = files.get(path);
    if (!existing) return jsonRes(404, { message: 'Not Found' });
    if (body.sha !== existing.sha) return jsonRes(422, { message: 'sha mismatch' });
    files.delete(path);
    return jsonRes(200, { content: null });
  }
  return jsonRes(405, { message: 'method not allowed' });
};

// ---------- run ----------
try {
  const storage = createGitHubStorage({ GITHUB_TOKEN: 'dummy-test-token' });

  check('healthInfo reports token present + repo, no token value',
    storage.kind === 'github'
    && storage.healthInfo.github_token_present === true
    && storage.healthInfo.github_repo === 'xiaokuixing/personal-vault'
    && !JSON.stringify(storage.healthInfo).includes('dummy'));

  // 404 -> empty collections (empty repo must boot cleanly)
  check('listTodos on empty repo -> []', Array.isArray(await storage.listTodos()) && (await storage.listTodos()).length === 0);
  check('listItems on empty repo -> []', (await storage.listItems('memory')).length === 0);
  check('getItem on empty repo -> null', (await storage.getItem('memory', 'nope')) === null);
  check('listAccounts on empty repo -> []', (await storage.listAccounts()).length === 0);
  check('listTags on empty repo -> {}', Object.keys(await storage.listTags()).length === 0);

  // create: first PUT must NOT carry a sha; read back through the API
  await storage.putTodos([{ id: 't1', title: '第一条', done: false }]);
  const createPut = putLog.find((p) => p.path === 'data/todos.json');
  check('create PUT sent without sha', createPut && createPut.hadSha === false);
  const todos1 = await storage.listTodos();
  check('todos read back after create', todos1.length === 1 && todos1[0].title === '第一条');

  // update: PUT must carry the current sha (fake 422s otherwise)
  putLog.length = 0;
  await storage.putTodos([{ id: 't1', title: '改过的', done: true }]);
  const updatePut = putLog.find((p) => p.path === 'data/todos.json');
  check('update PUT sent with sha', updatePut && updatePut.hadSha === true);
  check('todos read back after update', (await storage.listTodos())[0].title === '改过的');

  // conflict retry: force one 409; the write must still succeed
  conflictOnceFor = 'data/todos.json';
  await storage.putTodos([{ id: 't2', title: '冲突后写入', done: false }]);
  check('write succeeds after a forced 409 (sha refetched + retried)',
    (await storage.listTodos()).some((t) => t.id === 't2'));

  // markdown item round-trip + directory listing + delete
  await storage.putItem('memory', 'note-1', '---\ntitle: 测试记忆\ntags: \ncreated: 2026-12-03T00:00:00.000Z\nupdated: 2026-12-03T00:00:00.000Z\n---\n正文内容');
  const item = await storage.getItem('memory', 'note-1');
  check('item round-trip via Contents API', !!item && item.title === '测试记忆' && item.body.includes('正文内容'));
  check('listItems sees the new file', (await storage.listItems('memory')).some((i) => i.id === 'note-1'));
  check('deleteItem removes the file', (await storage.deleteItem('memory', 'note-1')) === true
    && (await storage.getItem('memory', 'note-1')) === null);
  check('deleteItem on missing file -> false', (await storage.deleteItem('memory', 'note-1')) === false);

  // JSON slots used by the API layer
  await storage.putTags({ memory: ['示例'], resources: [], accounts: [], todos: ['重要', '一般'] });
  check('tags pools round-trip', (await storage.listTags()).todos.includes('重要'));

  // Regression: JSON slot reads must NEVER come from the read cache.
  // Read once, change the remote content behind the adapter's back (as
  // another isolate/request would), read again — the second read must
  // see the new content, not the cached copy of the first.
  const tagsBefore = await storage.listTags();
  files.set('data/tags.json', {
    text: JSON.stringify({ memory: ['示例', '生活'], resources: [], accounts: [], todos: ['重要', '一般'] }),
    sha: nextSha(),
  });
  const tagsAfter = await storage.listTags();
  check('JSON slot read bypasses cache (tags: remote change visible on re-read)',
    !tagsBefore.memory.includes('生活') && tagsAfter.memory.includes('生活'));

  const todosBefore = await storage.listTodos();
  files.set('data/todos.json', {
    text: JSON.stringify([{ id: 'tx', title: '远端新待办', done: false }]),
    sha: nextSha(),
  });
  const todosAfter = await storage.listTodos();
  check('JSON slot read bypasses cache (todos: remote change visible on re-read)',
    !todosBefore.some((t) => t.id === 'tx') && todosAfter.some((t) => t.id === 'tx'));
  await storage.putSources(['GPT', '手动录入']);
  check('sources round-trip', (await storage.listSources()).includes('GPT'));
  await storage.putAccounts([{ id: 'a1', name: 'GitHub' }]);
  check('accounts round-trip', (await storage.listAccounts())[0].name === 'GitHub');
  await storage.putActivity([{ ts: '2026-12-03T00:00:00.000Z', section: 'todos', action: 'create', title: 'x' }]);
  check('activity round-trip', (await storage.listActivity()).length === 1);
  check('automations falls back to [] when file missing', Array.isArray(await storage.listAutomations()));

  // --- conflict storm: 3 consecutive 409s beat the old 2-retry limit;
  // the write must still land via backoff retries (fast storage shrinks
  // the backoff base to ~0 so the test stays quick).
  const fast = createGitHubStorage({ GITHUB_TOKEN: 'dummy-test-token' }, { retryBaseMs: 1 });
  conflictBudget = { path: 'data/todos.json', count: 3 };
  await fast.putTodos([{ id: 'storm', title: '冲突风暴后写入', done: false }]);
  check('write survives 3 consecutive 409s (backoff + retry)',
    (await fast.listTodos()).some((t) => t.id === 'storm'));

  // --- rapid-click simulation at the storage layer: several writes to
  // the SAME JSON file in flight at once (as when a user mashes the
  // toggle/delete buttons). Their shas race; every write must resolve
  // (retries re-read and re-apply) and the file must stay one whole,
  // valid payload — never a conflict error, never a torn write.
  const payloads = [0, 1, 2, 3].map((i) => [{ id: `c${i}`, title: `并发 ${i}`, done: false }]);
  const settled = await Promise.allSettled(payloads.map((p) => fast.putTodos(p)));
  check('4 concurrent writes to one JSON file all resolve',
    settled.every((r) => r.status === 'fulfilled'));
  const afterRace = await fast.listTodos();
  check('file intact after concurrent writes (exactly one whole payload)',
    afterRace.length === 1 && payloads.some((p) => p[0].id === afterRace[0].id));

  // --- optimistic-concurrency updates (update*): the real rapid-click
  // regression test. Parallel list+put pairs lose each other's changes;
  // update* re-applies each mutator to the freshest content, so:
  // (a) 6 concurrent appends to the same file ALL survive;
  await fast.updateTodos((todos) => { todos.length = 0; return todos; });
  await Promise.all([0, 1, 2, 3, 4, 5].map((i) => fast.updateTodos((todos) => {
    todos.push({ id: `u${i}`, title: `追加 ${i}`, done: false });
    return todos;
  })));
  const appended = await fast.listTodos();
  check('6 concurrent update* appends all survive (no lost writes)',
    appended.length === 6 && [0, 1, 2, 3, 4, 5].every((i) => appended.some((t) => t.id === `u${i}`)));
  // (b) 6 concurrent flips of the SAME todo compose into exactly 6 flips
  // (even count -> back to the original state), like rapid toggling.
  await Promise.all(Array.from({ length: 6 }, () => fast.updateTodos((todos) => {
    const t = todos.find((x) => x.id === 'u0');
    t.done = !t.done;
    return todos;
  })));
  const flipped = (await fast.listTodos()).find((t) => t.id === 'u0');
  check('6 concurrent flips of one todo compose exactly (done back to false)',
    flipped && flipped.done === false);
  // (c) a mutator returning undefined writes nothing; a throwing mutator
  // aborts without writing.
  const beforeNoop = files.get('data/todos.json').sha;
  await fast.updateTodos(() => undefined);
  check('update* mutator returning undefined performs no write',
    files.get('data/todos.json').sha === beforeNoop);
  let threw = false;
  try { await fast.updateTodos(() => { throw new Error('nope'); }); } catch { threw = true; }
  check('update* mutator error aborts without writing',
    threw && files.get('data/todos.json').sha === beforeNoop);

  // --- metadata index (data/<type>/index.json): put/delete keep it in
  // sync, listItemsMeta reads it in ONE request, a missing/corrupt
  // index rebuilds from the .md files, and /api/stats stays within a
  // small subrequest budget no matter how many items exist.
  const idx = createGitHubStorage({ GITHUB_TOKEN: 'dummy-test-token' }, { retryBaseMs: 1 });
  const longBody = '索引正文' + '内容'.repeat(120);
  const raw1 = serializeFrontmatter(
    { title: '索引记忆一', tags: [], source: 'GPT', date: '2026-12-04', level: 'short', created: '2026-12-04T00:00:00.000Z', updated: '2026-12-04T00:00:00.000Z' },
    longBody,
  );
  const raw2 = serializeFrontmatter(
    { title: '索引记忆二', tags: [], source: '', date: '2026-12-03', level: 'short', created: '2026-12-03T00:00:00.000Z', updated: '2026-12-03T00:00:00.000Z' },
    '短正文',
  );
  await idx.putItem('memory', 'idx-1', raw1);
  await idx.putItem('memory', 'idx-2', raw2);
  // No index existed before these writes: the invariant is "absent or
  // complete", so the first meta read builds it from the files.
  const metas1 = await idx.listItemsMeta('memory');
  check('listItemsMeta returns every item as metadata',
    metas1.length === 2 && metas1.some((m) => m.id === 'idx-1') && metas1.some((m) => m.id === 'idx-2'));
  const idxEntry = metas1.find((m) => m.id === 'idx-1');
  check('index entries carry metadata + excerpt, never the full body',
    !!idxEntry && !('body' in idxEntry) && typeof idxEntry.excerpt === 'string'
    && idxEntry.excerpt_truncated === true && idxEntry.title === '索引记忆一' && idxEntry.level === 'short');
  check('index file now exists in the repo', files.has('data/memory/index.json'));

  fetchCount = 0;
  const metas2 = await idx.listItemsMeta('memory');
  check('listItemsMeta with a present index costs exactly 1 subrequest',
    fetchCount === 1 && metas2.length === 2);

  // writes after the index exists upsert/remove single entries
  const raw1b = serializeFrontmatter(
    { title: '索引记忆一改', tags: [], source: 'GPT', date: '2026-12-04', level: 'short', created: '2026-12-04T00:00:00.000Z', updated: '2026-12-04T01:00:00.000Z' },
    longBody,
  );
  await idx.putItem('memory', 'idx-1', raw1b);
  const metas3 = await idx.listItemsMeta('memory');
  check('putItem upserts the index entry in place',
    metas3.length === 2 && metas3.find((m) => m.id === 'idx-1').title === '索引记忆一改');
  await idx.deleteItem('memory', 'idx-2');
  const metas4 = await idx.listItemsMeta('memory');
  check('deleteItem removes the index entry', metas4.length === 1 && metas4[0].id === 'idx-1');

  // corrupt index -> rebuild from the .md files (self-healing)
  files.set('data/memory/index.json', { text: '{not json', sha: nextSha() });
  const metas5 = await idx.listItemsMeta('memory');
  check('corrupt index rebuilds from the item files',
    metas5.length === 1 && metas5[0].id === 'idx-1'
    && Array.isArray(JSON.parse(files.get('data/memory/index.json').text)));
  // missing index -> rebuild too
  files.delete('data/memory/index.json');
  const metas6 = await idx.listItemsMeta('memory');
  check('missing index rebuilds from the item files',
    metas6.length === 1 && metas6[0].id === 'idx-1' && files.has('data/memory/index.json'));
  await idx.deleteItem('memory', 'idx-1');

  // --- /api/stats subrequest budget at live scale (26 memory + 18
  // resources): seed the files directly, build both indexes via one
  // meta read each, then count a cold-instance stats call.
  for (let i = 0; i < 26; i += 1) {
    files.set(`data/memory/stat-${i}.md`, {
      text: serializeFrontmatter(
        { title: `统计记忆 ${i}`, tags: [], source: 'GPT', date: '2026-12-04', level: 'short', created: '2026-12-04T00:00:00.000Z', updated: '2026-12-04T00:00:00.000Z' },
        `正文 ${i} ` + '内容'.repeat(60),
      ),
      sha: nextSha(),
    });
  }
  for (let i = 0; i < 18; i += 1) {
    files.set(`data/resources/stat-${i}.md`, {
      text: serializeFrontmatter(
        { title: `统计资源 ${i}`, tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z' },
        `正文 ${i}`,
      ),
      sha: nextSha(),
    });
  }
  // The direct files.set seeding above bypassed the adapter, so the
  // (empty) memory index is stale: drop it to force the rebuild path,
  // exactly what the production migration relies on.
  files.delete('data/memory/index.json');
  await idx.listItemsMeta('memory');
  await idx.listItemsMeta('resources');
  const cold = createGitHubStorage({ GITHUB_TOKEN: 'dummy-test-token' }, { retryBaseMs: 1 });
  const api = createApiHandler(cold);
  fetchCount = 0;
  const statsRes = await api('GET', new URL('http://x/api/stats'), '');
  check('/api/stats at live scale costs <= 10 subrequests (was 51)',
    statsRes.status === 200 && fetchCount <= 10);
  check('/api/stats totals come from the index (26 memory / 18 resources)',
    statsRes.body.totals.memory === 26 && statsRes.body.totals.resources === 18);
  fetchCount = 0;
  const memListRes = await api('GET', new URL('http://x/api/items/memory'), '');
  check('excerpt-mode memory list costs 1 subrequest via the index',
    memListRes.status === 200 && fetchCount === 1 && memListRes.body.items.length === 26);
  for (let i = 0; i < 26; i += 1) files.delete(`data/memory/stat-${i}.md`);
  for (let i = 0; i < 18; i += 1) files.delete(`data/resources/stat-${i}.md`);
  files.delete('data/memory/index.json');
  files.delete('data/resources/index.json');

  console.log(`\n${passed} checks passed, ${failed} failed`);
} finally {
  globalThis.fetch = realFetch;
}
