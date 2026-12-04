// Offline test for the MCP endpoint (src/mcp.mjs, wired in src/worker.js):
// JSON-RPC 2.0 over POST /mcp (Streamable HTTP) — initialize handshake and
// version negotiation, tools/list, tools/call round-trips through the real
// REST handler, Bearer-token-only auth (session cookie rejected), and
// fail-closed behaviour when PANEL_PASSWORD is missing.
//
// Run: npm run test:mcp

import worker, { sessionCookieValue } from '../src/worker.js';
import { readFileSync } from 'node:fs';
import { GUIDE_MD } from '../src/guide.mjs';

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed += 1; console.log(`ok   ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}`); }
}

const PASSWORD = 'correct horse battery';
const TOKEN = 'test-api-token-0123456789abcdef';

function fakeAssets() {
  return {
    async fetch() {
      return new Response(new Blob(['<html>panel</html>']), { status: 200, headers: { etag: '"x"' } });
    },
  };
}
const env = { PANEL_PASSWORD: PASSWORD, API_TOKEN: TOKEN, ASSETS: fakeAssets() };
const B = 'https://panel.example';

const rpc = (payload, headers = {}) => worker.fetch(new Request(B + '/mcp', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers },
  body: typeof payload === 'string' ? payload : JSON.stringify(payload),
}), env);

const call = async (name, args = {}) => {
  const res = await rpc({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name, arguments: args } });
  return res.json();
};
const toolJson = (res) => JSON.parse(res.result.content[0].text);

// ---- fail closed ----------------------------------------------------------
{
  const bare = { API_TOKEN: TOKEN, ASSETS: fakeAssets() };
  const res = await worker.fetch(new Request(B + '/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }), bare);
  check('no PANEL_PASSWORD: /mcp -> 503', res.status === 503);
}

// ---- auth: Bearer token only ----------------------------------------------
{
  const noToken = await worker.fetch(new Request(B + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }), env);
  check('/mcp without token -> 401', noToken.status === 401);

  const wrong = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: 'Bearer nope' });
  check('/mcp with wrong token -> 401', wrong.status === 401);

  const cookie = await sessionCookieValue(PASSWORD);
  const cookieOnly = await worker.fetch(new Request(B + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `pv_session=${cookie}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }), env);
  check('/mcp with session cookie only -> 401 (cookie not accepted)', cookieOnly.status === 401);

  const get = await worker.fetch(new Request(B + '/mcp', {
    method: 'GET', headers: { authorization: `Bearer ${TOKEN}` },
  }), env);
  check('/mcp GET -> 405', get.status === 405);
}

// ---- auth: MCP_TOKEN (owner's own token, /mcp + /api) -----------------------
const MCP_TOKEN = 'owner-mcp-token-fedcba9876543210';
{
  const env2 = { PANEL_PASSWORD: PASSWORD, API_TOKEN: TOKEN, MCP_TOKEN, ASSETS: fakeAssets() };
  const rpc2 = (payload, token) => worker.fetch(new Request(B + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  }), env2);

  const viaMcpToken = await rpc2({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vault_stats', arguments: {} } }, MCP_TOKEN);
  check('MCP_TOKEN: tools/call -> 200', viaMcpToken.status === 200);
  const statsBody = await viaMcpToken.json();
  check('MCP_TOKEN: vault_stats isError=false', statsBody.result.isError === false);

  const viaApiToken = await rpc2({ jsonrpc: '2.0', id: 2, method: 'ping' }, TOKEN);
  check('API_TOKEN still accepted on /mcp when MCP_TOKEN is set', viaApiToken.status === 200);

  const wrongBoth = await rpc2({ jsonrpc: '2.0', id: 3, method: 'ping' }, 'neither-token');
  check('wrong token with MCP_TOKEN set -> 401', wrongBoth.status === 401);

  const apiWithMcpToken = await worker.fetch(new Request(B + '/api/stats', {
    method: 'GET', headers: { authorization: `Bearer ${MCP_TOKEN}` },
  }), env2);
  check('MCP_TOKEN on /api/* -> 200 (owner token accepted at both doors)', apiWithMcpToken.status === 200);

  const apiWrong = await worker.fetch(new Request(B + '/api/stats', {
    method: 'GET', headers: { authorization: 'Bearer neither-token' },
  }), env2);
  check('wrong token on /api/* with MCP_TOKEN set -> 401', apiWrong.status === 401);

  const apiWithApiToken = await worker.fetch(new Request(B + '/api/stats', {
    method: 'GET', headers: { authorization: `Bearer ${TOKEN}` },
  }), env2);
  check('API_TOKEN on /api/* still works when MCP_TOKEN is set', apiWithApiToken.status === 200);
}

// ---- handshake --------------------------------------------------------------
{
  const res = await rpc({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
  });
  check('initialize -> 200', res.status === 200);
  const body = await res.json();
  check('initialize echoes 2025-03-26', body.result.protocolVersion === '2025-03-26');
  check('initialize serverInfo.name', body.result.serverInfo.name === 'personal-vault');
  check('initialize advertises tools capability', !!body.result.capabilities.tools);

  const old = await (await rpc({
    jsonrpc: '2.0', id: 2, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
  })).json();
  check('initialize negotiates 2024-11-05', old.result.protocolVersion === '2024-11-05');

  const future = await (await rpc({
    jsonrpc: '2.0', id: 3, method: 'initialize',
    params: { protocolVersion: '2999-01-01', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
  })).json();
  check('initialize with unknown version -> defaults to 2025-03-26', future.result.protocolVersion === '2025-03-26');

  const notif = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
  check('notifications/initialized -> 202', notif.status === 202);
  check('notification response has no body', (await notif.text()) === '');

  const ping = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'ping' })).json();
  check('ping -> empty result', ping.result && Object.keys(ping.result).length === 0);

  const unknown = await (await rpc({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).json();
  check('unknown method -> -32601', unknown.error && unknown.error.code === -32601);

  const garbage = await rpc('this is not json');
  check('unparseable body -> 400', garbage.status === 400);
  check('unparseable body -> -32700', (await garbage.json()).error.code === -32700);
}

// ---- tools/list ---------------------------------------------------------------
const EXPECTED_TOOLS = [
  'vault_stats', 'vault_guide', 'get_item',
  'list_memory', 'list_resources', 'list_accounts', 'list_todos',
  'search', 'add_memory', 'add_resource', 'add_account', 'add_todo',
  'update_todo', 'delete_item', 'list_tags', 'list_sources',
  'update_memory', 'update_resource', 'update_account',
  'add_tag', 'rename_tag', 'merge_tag', 'delete_tag', 'add_source',
];
{
  const body = await (await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/list' })).json();
  const names = body.result.tools.map((t) => t.name);
  check('tools/list returns 24 tools', names.length === 24);
  check('tools/list names match the expected set', EXPECTED_TOOLS.every((n) => names.includes(n)));
  check('every tool has an object inputSchema', body.result.tools.every((t) => t.inputSchema && t.inputSchema.type === 'object'));
}

// ---- tools/call: stats + todo round-trip --------------------------------------
{
  const stats = await call('vault_stats');
  check('vault_stats isError=false', stats.result.isError === false);
  check('vault_stats returns totals', typeof toolJson(stats).totals === 'object');

  const added = await call('add_todo', { title: 'MCP 测试待办', due: '2026-12-05', remind_at: '2026-12-05T09:00' });
  check('add_todo isError=false', added.result.isError === false);
  const todo = toolJson(added);
  check('add_todo returns the created todo with id', !!todo.id && todo.title === 'MCP 测试待办');

  const listed = toolJson(await call('list_todos'));
  check('list_todos contains the new todo', listed.todos.some((t) => t.id === todo.id));

  const done = toolJson(await call('update_todo', { id: todo.id, done: true }));
  check('update_todo done=true sets done + done_at', done.done === true && !!done.done_at);

  const del = await call('delete_item', { section: 'todos', id: todo.id });
  check('delete_item (todo) soft-deletes', toolJson(del).deleted_at != null);
  const afterDel = toolJson(await call('list_todos'));
  check('soft-deleted todo hidden by default', !afterDel.todos.some((t) => t.id === todo.id));
  const withBin = toolJson(await call('list_todos', { include_deleted: true }));
  check('soft-deleted todo visible with include_deleted', withBin.todos.some((t) => t.id === todo.id));

  const restored = toolJson(await call('update_todo', { id: todo.id, restore: true }));
  check('update_todo restore clears deleted_at', restored.deleted_at === null);
  const destroyed = await call('delete_item', { section: 'todos', id: todo.id, permanent: true });
  check('delete_item permanent destroys', toolJson(destroyed).destroyed === true);
}

// ---- tools/call: closed vocabularies + unknown tool -----------------------------
{
  const badTag = await call('add_memory', { title: '不该成功', tags: ['不存在的标签xyz'] });
  check('add_memory with unregistered tag -> isError', badTag.result.isError === true);
  check('error text is the API message', badTag.result.content[0].text.includes('标签未注册'));

  const unknownTool = await (await rpc({
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope_tool', arguments: {} },
  })).json();
  check('unknown tool -> -32602', unknownTool.error && unknownTool.error.code === -32602);

  const tags = toolJson(await call('list_tags', { section: 'todos' }));
  check('list_tags returns the todos pool', tags.section === 'todos' && Array.isArray(tags.tags));
  const sources = toolJson(await call('list_sources'));
  check('list_sources returns registry', Array.isArray(sources.sources) && sources.sources.length > 0);
}

// ---- tools/call: tag/source management + partial updates + memory date ------
{
  const tagAdded = await call('add_tag', { section: 'memory', name: 'mcp-test-tag' });
  check('add_tag creates a tag', tagAdded.result.isError === false && toolJson(tagAdded).name === 'mcp-test-tag');
  const tagDup = await call('add_tag', { section: 'memory', name: ' MCP-Test-Tag ' });
  check('add_tag duplicate (case/space variant) -> isError', tagDup.result.isError === true);

  const dated = toolJson(await call('add_memory', { title: 'MCP 旧日期记忆', tags: ['mcp-test-tag'], date: '2026-11-01' }));
  check('add_memory keeps an explicit past date', dated.date === '2026-11-01');
  const fresh = toolJson(await call('add_memory', { title: 'MCP 今日记忆', tags: ['mcp-test-tag'] }));
  const memList = toolJson(await call('list_memory'));
  check('list_memory orders by memory date: today first, backfilled 2026-11-01 after',
    memList.items[0].id === fresh.id && memList.items[1].id === dated.id);

  const updDate = toolJson(await call('update_memory', { id: dated.id, date: '2026-11-02' }));
  check('update_memory changes date only (title + created untouched)',
    updDate.date === '2026-11-02' && updDate.title === 'MCP 旧日期记忆' && updDate.created === dated.created);
  const updBadTag = await call('update_memory', { id: dated.id, tags: ['还是不存在的标签xyz'] });
  check('update_memory with unregistered tag -> isError', updBadTag.result.isError === true);

  const renamed = await call('rename_tag', { section: 'memory', name: 'mcp-test-tag', new_name: 'mcp-test-tag-b' });
  check('rename_tag succeeds', renamed.result.isError === false);
  const afterRename = toolJson(await call('list_memory'));
  const renamedItem = afterRename.items.find((i) => i.id === dated.id);
  check('rename_tag rewrites item references', !!renamedItem && renamedItem.tags.includes('mcp-test-tag-b'));

  const extraTag = await call('add_tag', { section: 'memory', name: 'mcp-test-tag-c' });
  check('add_tag (merge source) succeeds', extraTag.result.isError === false);
  const merged = await call('merge_tag', { section: 'memory', name: 'mcp-test-tag-c', into: 'mcp-test-tag-b' });
  check('merge_tag succeeds', merged.result.isError === false);
  const poolAfterMerge = toolJson(await call('list_tags', { section: 'memory' }));
  check('merge_tag removes the source tag from the pool',
    !poolAfterMerge.tags.some((t) => t.name === 'mcp-test-tag-c'));

  const delTag = await call('delete_tag', { section: 'memory', name: 'mcp-test-tag-b' });
  check('delete_tag succeeds and reports affected items', delTag.result.isError === false && toolJson(delTag).affected >= 1);
  const afterDelTag = toolJson(await call('list_memory'));
  const stripped = afterDelTag.items.find((i) => i.id === dated.id);
  check('delete_tag strips references from items', !!stripped && !(stripped.tags || []).includes('mcp-test-tag-b'));

  const srcAdded = await call('add_source', { name: 'MCP测试来源' });
  check('add_source creates a source', srcAdded.result.isError === false && toolJson(srcAdded).name === 'MCP测试来源');
  const srcDup = await call('add_source', { name: 'MCP测试来源' });
  check('add_source duplicate -> isError', srcDup.result.isError === true);
  const withNewSource = toolJson(await call('add_memory', { title: 'MCP 新来源记忆', source: 'MCP测试来源' }));
  check('add_memory accepts the freshly registered source', withNewSource.source === 'MCP测试来源');

  const res = toolJson(await call('add_resource', { title: 'MCP 资源原标题', body: '原始正文' }));
  const resUpd = toolJson(await call('update_resource', { id: res.id, title: 'MCP 资源新标题' }));
  check('update_resource updates title, keeps body', resUpd.title === 'MCP 资源新标题' && resUpd.body === '原始正文');

  const acc = toolJson(await call('add_account', { name: 'mcp-test-site', note: '原始备注' }));
  const accUpd = toolJson(await call('update_account', { id: acc.id, note: '改过的备注' }));
  check('update_account updates note, keeps name', accUpd.note === '改过的备注' && accUpd.name === 'mcp-test-site');
  const accMissing = await call('update_account', { id: 'item-does-not-exist', note: 'x' });
  check('update_account with unknown id -> isError', accMissing.result.isError === true);

  // cleanup everything this block created
  for (const m of [dated, fresh, withNewSource]) await call('delete_item', { section: 'memory', id: m.id });
  await call('delete_item', { section: 'resources', id: res.id });
  await call('delete_item', { section: 'accounts', id: acc.id });
}

// ---- vault_guide + initialize instructions --------------------------------
{
  const guide = await call('vault_guide');
  check('vault_guide isError=false', guide.result.isError === false);
  const text = guide.result.content[0].text;
  check('vault_guide returns the full guide text',
    text.includes('仓库写入规范') && text.includes('三个月后还成立吗')
    && text.includes('Bitwarden') && text.includes('先查后建'));
  check('vault_guide text is exactly src/guide.mjs GUIDE_MD', text === GUIDE_MD);
  const guideFile = readFileSync(new URL('../GUIDE.md', import.meta.url), 'utf8');
  check('repo GUIDE.md matches the served guide (no drift)', guideFile === GUIDE_MD);

  const initBody = await (await rpc({
    jsonrpc: '2.0', id: 42, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
  })).json();
  check('initialize instructions carry the short guide + vault_guide pointer',
    (initBody.result.instructions || '').includes('vault_guide')
    && (initBody.result.instructions || '').includes('YYYY-MM-DD · 一句话标题'));
}

// ---- get_item (all four types) + layered list_memory reads ------------------
{
  const longBody = '长期正文' + '内容'.repeat(150);
  const shortBody = '短期正文' + '流水'.repeat(150);
  const longMem = toolJson(await call('add_memory', { title: '层级测试长期', body: longBody, level: 'long' }));
  check('add_memory level=long sticks', longMem.level === 'long');
  const shortMem = toolJson(await call('add_memory', { title: '层级测试短期', body: shortBody }));
  check('add_memory defaults level=short', shortMem.level === 'short');
  const badLevel = await call('add_memory', { title: '层级非法', level: 'forever' });
  check('add_memory with invalid level -> isError', badLevel.result.isError === true);

  const idx = toolJson(await call('list_memory'));
  const idxLong = idx.items.find((i) => i.id === longMem.id);
  const idxShort = idx.items.find((i) => i.id === shortMem.id);
  check('list default: long memory returns the FULL body', !!idxLong && idxLong.body === longBody && !idxLong.excerpt);
  check('list default: short memory returns an excerpt index row',
    !!idxShort && idxShort.excerpt === true && idxShort.body.length <= 201 && idxShort.body.endsWith('…'));
  check('list default: short index row keeps id/title/date/tags/source/level',
    !!idxShort && idxShort.title === '层级测试短期' && !!idxShort.date
    && Array.isArray(idxShort.tags) && 'source' in idxShort && idxShort.level === 'short');
  const fullList = toolJson(await call('list_memory', { full: true }));
  check('list full=true: short memory returns the full body',
    (fullList.items.find((i) => i.id === shortMem.id) || {}).body === shortBody);
  const onlyLong = toolJson(await call('list_memory', { level: 'long' }));
  check('list level=long: only long memories',
    onlyLong.items.length >= 1 && onlyLong.items.every((i) => i.level === 'long'));
  const onlyShort = toolJson(await call('list_memory', { level: 'short' }));
  check('list level=short: only short memories', onlyShort.items.every((i) => i.level === 'short'));

  const promoted = toolJson(await call('update_memory', { id: shortMem.id, level: 'long' }));
  check('update_memory can promote short -> long (body untouched)',
    promoted.level === 'long' && promoted.body === shortBody);

  const gotMem = toolJson(await call('get_item', { type: 'memory', id: longMem.id }));
  check('get_item memory returns the full record', gotMem.body === longBody && gotMem.level === 'long');
  const res = toolJson(await call('add_resource', { title: 'get_item 资源', body: '资源全文' }));
  const gotRes = toolJson(await call('get_item', { type: 'resources', id: res.id }));
  check('get_item resources returns the full record', gotRes.body === '资源全文');
  const acc = toolJson(await call('add_account', { name: 'get-item-site', note: '备注' }));
  const gotAcc = toolJson(await call('get_item', { type: 'accounts', id: acc.id }));
  check('get_item accounts resolves the record', gotAcc.name === 'get-item-site' && gotAcc.id === acc.id);
  const td = toolJson(await call('add_todo', { title: 'get_item 待办' }));
  const gotTodo = toolJson(await call('get_item', { type: 'todos', id: td.id }));
  check('get_item todos resolves the record', gotTodo.title === 'get_item 待办' && gotTodo.id === td.id);
  const missing = await call('get_item', { type: 'memory', id: 'item-does-not-exist' });
  check('get_item with unknown id -> isError', missing.result.isError === true);
  const badType = await call('get_item', { type: 'nope', id: 'x' });
  check('get_item with an invalid type -> isError', badType.result.isError === true);

  await call('delete_item', { section: 'memory', id: longMem.id });
  await call('delete_item', { section: 'memory', id: shortMem.id });
  await call('delete_item', { section: 'resources', id: res.id });
  await call('delete_item', { section: 'accounts', id: acc.id });
  await call('delete_item', { section: 'todos', id: td.id, permanent: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
