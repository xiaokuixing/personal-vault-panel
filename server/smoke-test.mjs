// Smoke test: boots the dev server on a scratch port and exercises the API
// end to end. Covers the original CRUD surface plus the registry releases:
// per-section tag pools (create/dup-reject/rename/merge/delete +
// unregistered-tag 400 + cross-section isolation), sources, todos
// (CRUD + toggle + remind_at validation), automations (read-only),
// activity/stats and cross-section search.
//
// Cleanup: tags.json / sources.json / todos.json / activity.json are
// snapshotted before the run and restored afterwards, and every entity the
// test creates is deleted again, so data/ is left exactly as it was.
// Run: npm run test:api
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT_FILES = ['tags.json', 'sources.json', 'todos.json', 'activity.json'];
const snapshots = {};
for (const f of SNAPSHOT_FILES) {
  const p = path.join(ROOT, 'data', f);
  snapshots[p] = existsSync(p) ? await readFile(p, 'utf8') : null;
}

const PORT = 8799;
const BASE = `http://localhost:${PORT}`;
const child = spawn(process.execPath, ['server/dev.mjs'], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function req(p, options) {
  const res = await fetch(BASE + p, { headers: { 'content-type': 'application/json' }, ...options });
  return { status: res.status, body: await res.json().catch(() => null) };
}
let passed = 0;
let failed = 0;
function check(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (cond) passed += 1; else { failed += 1; process.exitCode = 1; }
}
const J = (obj) => ({ body: JSON.stringify(obj) });

try {
  for (let i = 0; i < 30; i++) { try { const h = await req('/api/health'); if (h.status === 200) break; } catch { await wait(200); } }

  // ---- original surface (adapted to the tag registry) ----
  const health = await req('/api/health');
  check('GET /api/health', health.status === 200 && health.body.ok === true);

  const mem = await req('/api/items/memory');
  check('GET /api/items/memory lists examples', mem.status === 200 && mem.body.items.length >= 2);

  const search0 = await req('/api/items/memory?q=' + encodeURIComponent('示例'));
  check('search q=示例 finds items', search0.status === 200 && search0.body.items.length >= 1);

  // register the tag the CRUD checks use, in the pools that need it
  // (tags are per-section pools now — a closed vocabulary per section)
  const tagTest = await req('/api/tags', { method: 'POST', ...J({ section: 'resources', name: 'smoketest' }) });
  const tagTestAcc = await req('/api/tags', { method: 'POST', ...J({ section: 'accounts', name: 'smoketest' }) });
  check('POST /api/tags creates tag in a section pool', tagTest.status === 201 && tagTestAcc.status === 201);

  const created = await req('/api/items/resources', { method: 'POST', ...J({ title: 'smoke-test 临时条目', tags: ['smoketest'], body: 'created by smoke test' }) });
  check('POST create item', created.status === 201 && !!created.body.id);
  const id = created.body.id;

  const updated = await req(`/api/items/resources/${encodeURIComponent(id)}`, { method: 'PUT', ...J({ title: 'smoke-test 已更新', tags: ['smoketest'], body: 'updated' }) });
  check('PUT update item', updated.status === 200 && updated.body.title.includes('已更新'));

  const del = await req(`/api/items/resources/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const gone = await req(`/api/items/resources/${encodeURIComponent(id)}`);
  check('DELETE item then 404', del.status === 200 && gone.status === 404);

  const accs = await req('/api/accounts');
  check('GET /api/accounts lists examples', accs.status === 200 && accs.body.accounts.length >= 2);

  const acc = await req('/api/accounts', { method: 'POST', ...J({ name: 'smoke-test-site', category: 'test', login_url: 'https://example.com/login', tags: ['smoketest'] }) });
  check('POST create account', acc.status === 201 && Array.isArray(acc.body.tags));
  const accDel = await req(`/api/accounts/${encodeURIComponent(acc.body.id)}`, { method: 'DELETE' });
  check('DELETE account', accDel.status === 200);

  const page = await fetch(BASE + '/');
  const html = await page.text();
  check('GET / serves panel page', page.status === 200 && html.includes('我的资料库'));

  // ---- tag pool rules (per-section) ----
  const dup = await req('/api/tags', { method: 'POST', ...J({ section: 'resources', name: ' SmokeTest ' }) });
  check('POST duplicate tag (case/space variant) rejected 400', dup.status === 400);

  const unreg = await req('/api/items/resources', { method: 'POST', ...J({ title: '未注册标签条目', tags: ['从未注册的标签xyz'], body: '' }) });
  check('POST item with unregistered tag rejected 400', unreg.status === 400);

  const tagList = await req('/api/tags?section=resources');
  const smokeTag = (tagList.body.tags || []).find((t) => t.name === 'smoketest');
  check('GET /api/tags?section=resources returns usage counts', tagList.status === 200 && !!smokeTag && typeof smokeTag.count === 'number');

  // rename: item references follow
  await req('/api/tags', { method: 'POST', ...J({ section: 'resources', name: 'smoketest-ren-a' }) });
  const renItem = await req('/api/items/resources', { method: 'POST', ...J({ title: 'rename 目标条目', tags: ['smoketest-ren-a'], body: '' }) });
  const ren = await req(`/api/tags/${encodeURIComponent('smoketest-ren-a')}?section=resources`, { method: 'PUT', ...J({ name: 'smoketest-ren-b' }) });
  const renItemAfter = await req(`/api/items/resources/${encodeURIComponent(renItem.body.id)}`);
  check('tag rename rewrites item references', ren.status === 200 && renItemAfter.body.tags.includes('smoketest-ren-b'));

  // merge: references move to the target, source tag disappears
  const merge = await req(`/api/tags/${encodeURIComponent('smoketest-ren-b')}/merge?section=resources`, { method: 'POST', ...J({ into: 'smoketest' }) });
  const mergedItem = await req(`/api/items/resources/${encodeURIComponent(renItem.body.id)}`);
  const tagsAfterMerge = await req('/api/tags?section=resources');
  check('tag merge rewrites references and removes tag',
    merge.status === 200 && merge.body.affected >= 1
    && mergedItem.body.tags.includes('smoketest')
    && !(tagsAfterMerge.body.tags || []).some((t) => t.name === 'smoketest-ren-b'));

  // delete: references are stripped, affected count reported
  const tagDel = await req(`/api/tags/${encodeURIComponent('smoketest')}?section=resources`, { method: 'DELETE' });
  const strippedItem = await req(`/api/items/resources/${encodeURIComponent(renItem.body.id)}`);
  check('tag delete strips references with affected count',
    tagDel.status === 200 && tagDel.body.affected >= 1 && !(strippedItem.body.tags || []).includes('smoketest'));
  await req(`/api/items/resources/${encodeURIComponent(renItem.body.id)}`, { method: 'DELETE' });

  // ---- cross-section pool isolation ----
  // 'smoketest' now exists ONLY in the accounts pool -> a todo using it must 400
  const crossTodo = await req('/api/todos', { method: 'POST', ...J({ title: '跨区标签待办', tags: ['smoketest'] }) });
  check('todo with another section\'s tag rejected 400', crossTodo.status === 400);

  // the same name can live independently in two pools
  await req('/api/tags', { method: 'POST', ...J({ section: 'memory', name: 'isolation-x' }) });
  const isoTodos = await req('/api/tags', { method: 'POST', ...J({ section: 'todos', name: 'isolation-x' }) });
  check('same tag name can exist in two pools', isoTodos.status === 201);
  const isoRen = await req(`/api/tags/${encodeURIComponent('isolation-x')}?section=memory`, { method: 'PUT', ...J({ name: 'isolation-y' }) });
  const todosPool = await req('/api/tags?section=todos');
  const memPool = await req('/api/tags?section=memory');
  check('rename in one pool does not affect another pool',
    isoRen.status === 200
    && (todosPool.body.tags || []).some((t) => t.name === 'isolation-x')
    && (memPool.body.tags || []).some((t) => t.name === 'isolation-y')
    && !(memPool.body.tags || []).some((t) => t.name === 'isolation-x'));
  check('GET /api/tags?section=todos lists 重要/一般',
    (todosPool.body.tags || []).some((t) => t.name === '重要') && (todosPool.body.tags || []).some((t) => t.name === '一般'));
  await req(`/api/tags/${encodeURIComponent('isolation-y')}?section=memory`, { method: 'DELETE' });
  await req(`/api/tags/${encodeURIComponent('isolation-x')}?section=todos`, { method: 'DELETE' });

  // ---- sources ----
  const sources = await req('/api/sources');
  check('GET /api/sources lists presets', sources.status === 200 && (sources.body.sources || []).some((s) => s.name === 'GPT'));

  const memWithSource = await req('/api/items/memory', { method: 'POST', ...J({ title: '来源测试记忆', tags: [], body: '', source: 'GPT' }) });
  check('POST memory with registered source', memWithSource.status === 201 && memWithSource.body.source === 'GPT');
  const badSource = await req('/api/items/memory', { method: 'POST', ...J({ title: '坏来源记忆', tags: [], body: '', source: '不存在的来源xyz' }) });
  check('POST memory with unregistered source rejected 400', badSource.status === 400);
  const srcFilter = await req('/api/items/memory?source=' + encodeURIComponent('GPT'));
  check('memory source filter finds item', srcFilter.status === 200 && srcFilter.body.items.some((i) => i.id === memWithSource.body.id));
  await req(`/api/items/memory/${encodeURIComponent(memWithSource.body.id)}`, { method: 'DELETE' });

  // ---- memory `date` (the day a memory belongs to, vs `created`) ----
  const todayShanghai = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const memDefault = await req('/api/items/memory', { method: 'POST', ...J({ title: '日期默认测试', tags: [], body: '', source: 'GPT' }) });
  check('memory created without date defaults date to today (Asia/Shanghai)',
    memDefault.status === 201 && memDefault.body.date === todayShanghai);
  const memDated = await req('/api/items/memory', { method: 'POST', ...J({ title: '日期指定测试', tags: [], body: '', source: 'GPT', date: '2026-11-01' }) });
  check('memory created with an explicit past date keeps it (created stays the real entry time)',
    memDated.status === 201 && memDated.body.date === '2026-11-01'
    && memDated.body.created.slice(0, 10) === new Date().toISOString().slice(0, 10));
  const memBadDate = await req('/api/items/memory', { method: 'POST', ...J({ title: '坏日期记忆', tags: [], body: '', date: '2026-02-30' }) });
  check('memory with an invalid date rejected 400', memBadDate.status === 400);
  const memBadFmt = await req('/api/items/memory', { method: 'POST', ...J({ title: '坏格式日期记忆', tags: [], body: '', date: '2026/11/01' }) });
  check('memory with a malformed date rejected 400', memBadFmt.status === 400);
  const memDateUpd = await req(`/api/items/memory/${encodeURIComponent(memDefault.body.id)}`, { method: 'PUT', ...J({ title: '日期默认测试', date: '2026-10-15' }) });
  check('PUT memory updates date and never touches created',
    memDateUpd.status === 200 && memDateUpd.body.date === '2026-10-15'
    && memDateUpd.body.created === memDefault.body.created);
  // Ordering runs on the memory date: the legacy examples carry no
  // `date`, so they fall back to their created day (2026-12-03) and
  // must precede the 2026-11-01 entry, which precedes 2026-10-15 —
  // even though both test entries were typed in today.
  const memOrdered = await req('/api/items/memory');
  const orderedIds = (memOrdered.body.items || []).map((i) => i.id);
  const exampleId = (mem.body.items || []).find((i) => i.example)?.id;
  check('memory list sorted by memory date desc (backfilled old memory does not jump first)',
    orderedIds.indexOf(exampleId) > -1
    && orderedIds.indexOf(exampleId) < orderedIds.indexOf(memDated.body.id)
    && orderedIds.indexOf(memDated.body.id) < orderedIds.indexOf(memDefault.body.id));
  await req(`/api/items/memory/${encodeURIComponent(memDefault.body.id)}`, { method: 'DELETE' });
  await req(`/api/items/memory/${encodeURIComponent(memDated.body.id)}`, { method: 'DELETE' });

  // ---- memory `level` (long/short) + layered list reads + /api/guide ----
  const guideRes = await req('/api/guide');
  check('GET /api/guide returns the writing guide',
    guideRes.status === 200 && typeof guideRes.body.guide === 'string'
    && guideRes.body.guide.includes('仓库写入规范') && guideRes.body.guide.includes('三个月后还成立吗'));

  const longBody = '长期正文' + '内容'.repeat(150);
  const shortBody = '短期正文' + '流水'.repeat(150);
  const memLong = await req('/api/items/memory', { method: 'POST', ...J({ title: '层级长期测试', tags: [], body: longBody, source: 'GPT', level: 'long' }) });
  check('POST memory with level=long keeps it', memLong.status === 201 && memLong.body.level === 'long');
  const memShort = await req('/api/items/memory', { method: 'POST', ...J({ title: '层级短期测试', tags: [], body: shortBody, source: 'GPT' }) });
  check('POST memory without level defaults to short', memShort.status === 201 && memShort.body.level === 'short');
  const memBadLevel = await req('/api/items/memory', { method: 'POST', ...J({ title: '坏层级记忆', tags: [], body: '', level: 'forever' }) });
  check('POST memory with an invalid level rejected 400', memBadLevel.status === 400);

  const listDefault = await req('/api/items/memory');
  const rowLong = (listDefault.body.items || []).find((i) => i.id === memLong.body.id);
  const rowShort = (listDefault.body.items || []).find((i) => i.id === memShort.body.id);
  check('list default: long memory carries the full body',
    !!rowLong && rowLong.body === longBody && !rowLong.excerpt);
  check('list default: short memory is an excerpt index row (meta kept, body cut)',
    !!rowShort && rowShort.excerpt === true && rowShort.body.length <= 201 && rowShort.body.endsWith('…')
    && rowShort.title === '层级短期测试' && rowShort.level === 'short' && !!rowShort.date);
  const listFull = await req('/api/items/memory?full=1');
  const rowShortFull = (listFull.body.items || []).find((i) => i.id === memShort.body.id);
  check('list full=1: short memory returns the full body', !!rowShortFull && rowShortFull.body === shortBody);
  const listLongOnly = await req('/api/items/memory?level=long');
  check('list level=long returns only long memories',
    (listLongOnly.body.items || []).length >= 1 && (listLongOnly.body.items || []).every((i) => i.level === 'long'));
  const listShortOnly = await req('/api/items/memory?level=short');
  check('list level=short returns only short memories',
    (listShortOnly.body.items || []).every((i) => i.level === 'short'));
  const singleShort = await req(`/api/items/memory/${encodeURIComponent(memShort.body.id)}`);
  check('single GET always returns the full body', singleShort.status === 200 && singleShort.body.body === shortBody);
  const memPromote = await req(`/api/items/memory/${encodeURIComponent(memShort.body.id)}`, { method: 'PUT', ...J({ title: '层级短期测试', level: 'long' }) });
  check('PUT memory can change level short -> long', memPromote.status === 200 && memPromote.body.level === 'long');
  await req(`/api/items/memory/${encodeURIComponent(memLong.body.id)}`, { method: 'DELETE' });
  await req(`/api/items/memory/${encodeURIComponent(memShort.body.id)}`, { method: 'DELETE' });

  // ---- todos (incl. remind_at / note / toggle) ----
  const todo = await req('/api/todos', { method: 'POST', ...J({ title: 'smoke 待办原标题', due: '2026-12-31', remind_at: '2026-12-31T08:30', note: '原始备注', tags: [] }) });
  check('POST todo with remind_at + note', todo.status === 201 && todo.body.remind_at === '2026-12-31T08:30' && todo.body.note === '原始备注');
  const todoId = todo.body.id;

  const todoBad = await req('/api/todos', { method: 'POST', ...J({ title: '坏提醒时间', remind_at: '2026-13-40T25:99' }) });
  check('POST todo with invalid remind_at rejected 400', todoBad.status === 400);

  const todoPut = await req(`/api/todos/${encodeURIComponent(todoId)}`, { method: 'PUT', ...J({ title: 'smoke 待办新标题', due: '2026-12-31', remind_at: '2027-01-01T07:15', note: '改过的备注', tags: [] }) });
  const todoBack = await req('/api/todos');
  const todoRow = (todoBack.body.todos || []).find((t) => t.id === todoId);
  check('PUT todo updates title + remind_at (read back)',
    todoPut.status === 200 && todoRow && todoRow.title === 'smoke 待办新标题' && todoRow.remind_at === '2027-01-01T07:15');

  const toggled = await req(`/api/todos/${encodeURIComponent(todoId)}/toggle`, { method: 'POST' });
  check('POST todo toggle completes it', toggled.status === 200 && toggled.body.done === true && !!toggled.body.done_at);

  // ---- soft delete / restore / destroy ----
  const softDel = await req(`/api/todos/${encodeURIComponent(todoId)}`, { method: 'DELETE' });
  check('DELETE todo soft-deletes it (deleted_at stamped)', softDel.status === 200 && !!softDel.body.deleted_at);
  const afterSoft = await req('/api/todos');
  check('soft-deleted todo hidden from default list', !(afterSoft.body.todos || []).some((t) => t.id === todoId));
  const withDeleted = await req('/api/todos?include_deleted=1');
  const binnedRow = (withDeleted.body.todos || []).find((t) => t.id === todoId);
  check('soft-deleted todo visible with include_deleted=1', !!binnedRow && !!binnedRow.deleted_at);
  const statsBinned = await req('/api/stats');
  check('stats totals exclude soft-deleted todos',
    statsBinned.status === 200 && statsBinned.body.totals.todos === (afterSoft.body.todos || []).length);

  const restored = await req(`/api/todos/${encodeURIComponent(todoId)}/restore`, { method: 'POST' });
  check('POST restore clears deleted_at', restored.status === 200 && restored.body.deleted_at === null);
  const afterRestore = await req('/api/todos');
  check('restored todo back in default list', (afterRestore.body.todos || []).some((t) => t.id === todoId));

  await req(`/api/todos/${encodeURIComponent(todoId)}`, { method: 'DELETE' });
  const destroyed = await req(`/api/todos/${encodeURIComponent(todoId)}?permanent=1`, { method: 'DELETE' });
  check('DELETE ?permanent=1 destroys a binned todo', destroyed.status === 200 && destroyed.body.destroyed === true);
  const afterDestroy = await req('/api/todos?include_deleted=1');
  check('destroyed todo gone even with include_deleted=1', !(afterDestroy.body.todos || []).some((t) => t.id === todoId));

  // A second plain DELETE on an already-binned todo destroys it too.
  const todo2 = await req('/api/todos', { method: 'POST', ...J({ title: 'smoke 待办二删即真删', tags: [] }) });
  const todo2Id = todo2.body.id;
  check('new todo starts with deleted_at null', todo2.status === 201 && todo2.body.deleted_at === null);
  await req(`/api/todos/${encodeURIComponent(todo2Id)}`, { method: 'DELETE' });
  const secondDel = await req(`/api/todos/${encodeURIComponent(todo2Id)}`, { method: 'DELETE' });
  const afterSecond = await req('/api/todos?include_deleted=1');
  check('second plain DELETE on a binned todo destroys it',
    secondDel.status === 200 && secondDel.body.destroyed === true
    && !(afterSecond.body.todos || []).some((t) => t.id === todo2Id));

  // ---- stats & activity & cross-section search ----
  const [stats, memNow, resNow, accNow, todosNow] = await Promise.all([
    req('/api/stats'), req('/api/items/memory'), req('/api/items/resources'), req('/api/accounts'), req('/api/todos'),
  ]);
  check('GET /api/stats totals match list counts',
    stats.status === 200
    && stats.body.totals.memory === memNow.body.items.length
    && stats.body.totals.resources === resNow.body.items.length
    && stats.body.totals.accounts === accNow.body.accounts.length
    && stats.body.totals.todos === todosNow.body.todos.length);
  check('stats recent activity recorded test writes',
    (stats.body.recent || []).some((a) => a.section === 'todos' && (a.action === 'soft_delete' || a.action === 'destroy')));

  const cross = await req('/api/search?q=' + encodeURIComponent('示例'));
  check('GET /api/search finds across sections',
    cross.status === 200 && cross.body.memory.length >= 1 && cross.body.resources.length >= 1 && cross.body.todos.length >= 1);

  // ---- metadata index: default lists + search run off the index ----
  // (Resources join memory in the excerpt-index regime: the default
  // list returns index rows built from data/<type>/index.json, full=1
  // still returns whole bodies, and /api/search matches the stored
  // excerpts instead of fanning out to every item file.)
  const resLongBody = '资源长正文' + '填充'.repeat(150);
  const resLong = await req('/api/items/resources', { method: 'POST', ...J({ title: '索引长资源测试', tags: [], body: resLongBody }) });
  check('POST long resource for index checks', resLong.status === 201);
  const resListDefault = await req('/api/items/resources');
  const resRow = (resListDefault.body.items || []).find((i) => i.id === resLong.body.id);
  check('resources list default: long body becomes an excerpt index row',
    !!resRow && resRow.excerpt === true && resRow.body.length <= 201 && resRow.body.endsWith('…'));
  const resListFull = await req('/api/items/resources?full=1');
  const resRowFull = (resListFull.body.items || []).find((i) => i.id === resLong.body.id);
  check('resources list full=1 returns the full body', !!resRowFull && resRowFull.body === resLongBody);
  const memKw = await req('/api/items/memory', { method: 'POST', ...J({ title: '索引搜索测试', tags: [], body: '独一无二的关键词xyz 就在正文开头部分', source: 'GPT' }) });
  const kwSearch = await req('/api/search?q=' + encodeURIComponent('独一无二的关键词xyz'));
  check('GET /api/search matches body-excerpt text via the index',
    kwSearch.status === 200 && (kwSearch.body.memory || []).some((i) => i.id === memKw.body.id));
  await req(`/api/items/resources/${encodeURIComponent(resLong.body.id)}`, { method: 'DELETE' });
  await req(`/api/items/memory/${encodeURIComponent(memKw.body.id)}`, { method: 'DELETE' });

  // ---- automations (read-only mirror) ----
  const autos = await req('/api/automations');
  check('GET /api/automations returns the mirrored entries',
    autos.status === 200
    && (autos.body.automations || []).some((a) => a.name === '待办同步谷歌日历' && a.status === 'active'));

  console.log(`\n${passed} checks passed, ${failed} failed`);
} finally {
  child.kill();
  // Restore snapshotted registry/todo/activity files so data/ is untouched.
  for (const [p, content] of Object.entries(snapshots)) {
    if (content !== null) await writeFile(p, content, 'utf8');
  }
}
