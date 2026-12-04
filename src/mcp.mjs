// MCP (Model Context Protocol) server endpoint for personal-vault.
// ----------------------------------------------------------------------------
// Exposes the vault as a set of MCP tools over Streamable HTTP
// (POST /mcp, JSON-RPC 2.0) so MCP-capable AI clients (Claude, ChatGPT,
// Muse, ...) can add the panel as a custom connector and read/write
// it directly. See MCP.md for client setup instructions.
//
// Design notes:
//   * Hand-rolled minimal protocol surface — initialize / ping /
//     tools/list / tools/call / notifications — no SDK, no build step,
//     matching the project's vanilla-JS rule. Protocol versions
//     2025-03-26 and 2024-11-05 are negotiated.
//   * Stateless: no session id is issued; every request stands alone.
//   * Tools do NOT re-implement vault logic. Each tool call is translated
//     into an internal call to the SAME REST handler (src/api.mjs) the
//     panel and CLI use, so field whitelists (accounts carry no password
//     field), the closed per-section tag vocabulary, the closed source
//     registry and the API's Chinese error messages apply verbatim.
//   * Auth lives in src/worker.js: /mcp accepts a Bearer token — the
//     automation API_TOKEN or the owner's own MCP_TOKEN (panel session
//     cookie is not valid here). Both tokens are equally valid on
//     /api/*; the MCP tools expose the same data surface either way.

import { GUIDE_MD, GUIDE_INSTRUCTIONS } from './guide.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const SERVER_INFO = { name: 'personal-vault', version: '0.1.0' };

const str = (description) => ({ type: 'string', description });
const tagList = { type: 'array', items: { type: 'string' }, description: '标签数组；只能用该分区标签池里已注册的标签（先用 list_tags 查）' };

const TOOLS = [
  {
    name: 'vault_stats',
    description: '仓库总览：各分区总数、本周增减、待整理（未打标签）数量、最近动态。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vault_guide',
    description: '仓库写入规范全文：记忆标题格式、date 必填规则、长期/短期分法、标签命名、读取分层、删除语义。首次写入前先读它。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_item',
    description: '按 id 读单条全文（记忆/资源/账号/待办）。短期记忆在 list 里只有摘要，读全文用这个。',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['memory', 'resources', 'accounts', 'todos'], description: '分区' },
        id: str('记录 id'),
      },
      required: ['type', 'id'],
    },
  },
  {
    name: 'list_memory',
    description: '列出记忆条目。可按关键词 q、标签 tag（标签名或 __none__ 表示未打标签）、来源 source（来源名或 __none__）、层级 level（long 长期 / short 短期）过滤。分层返回：长期记忆给全文，短期记忆只给索引（正文是 excerpt 摘要并带 excerpt 标记）；传 full=true 时短期也给全文。读单条全文用 get_item。',
    inputSchema: {
      type: 'object',
      properties: {
        q: str('关键词（匹配标题/正文/来源/标签）'), tag: str('标签名或 __none__'), source: str('来源名或 __none__'),
        level: { type: 'string', enum: ['long', 'short'], description: '只看长期或短期' },
        full: { type: 'boolean', description: 'true 时短期记忆也返回全文（默认 false，只给摘要索引）' },
      },
    },
  },
  {
    name: 'list_resources',
    description: '列出资源条目。可按关键词 q、标签 tag（标签名或 __none__）过滤。',
    inputSchema: {
      type: 'object',
      properties: { q: str('关键词'), tag: str('标签名或 __none__') },
    },
  },
  {
    name: 'list_accounts',
    description: '列出账号目录（只有站点名/分类/登录地址/用户名提示/备注，绝不含密码）。可按关键词 q、标签 tag（标签名或 __none__）过滤。',
    inputSchema: {
      type: 'object',
      properties: { q: str('关键词'), tag: str('标签名或 __none__') },
    },
  },
  {
    name: 'list_todos',
    description: '列出待办。默认不含已软删的；include_deleted=true 时连「已删除」栏一起返回。',
    inputSchema: {
      type: 'object',
      properties: { include_deleted: { type: 'boolean', description: '是否包含已软删待办' } },
    },
  },
  {
    name: 'search',
    description: '全站搜索：一次查记忆、资源、账号、待办四区（待办不含已软删），返回命中的 id 与标题。',
    inputSchema: {
      type: 'object',
      properties: { q: str('搜索关键词') },
      required: ['q'],
    },
  },
  {
    name: 'add_memory',
    description: '新增一条记忆。标题按规范用「YYYY-MM-DD · 一句话标题」且与 date 一致。source 必须是来源词表里已注册的名字（先用 list_sources 查），AI 应填自己对应的来源名；不传默认「手动录入」。tags 只能用记忆池已注册标签（先用 list_tags 查）。date 是这条记忆所归属的那一天（YYYY-MM-DD，与录入时间无关），不传默认今天。level：long 长期（三个月后还成立的事实/偏好/决定）或 short 短期（日记、当天事件），不传默认 short。',
    inputSchema: {
      type: 'object',
      properties: {
        title: str('标题'), body: str('正文（Markdown）'), tags: tagList, source: str('来源名'),
        date: str('记忆日期 YYYY-MM-DD，可空（默认今天）'),
        level: { type: 'string', enum: ['long', 'short'], description: '长期 long / 短期 short（默认 short）' },
      },
      required: ['title'],
    },
  },
  {
    name: 'add_resource',
    description: '新增一条资源。tags 只能用资源池已注册标签（先用 list_tags 查）。',
    inputSchema: {
      type: 'object',
      properties: { title: str('标题'), body: str('正文（Markdown）'), tags: tagList },
      required: ['title'],
    },
  },
  {
    name: 'add_account',
    description: '新增一条账号目录记录。只有 name/category/login_url/username_hint/note/tags 字段，严禁写入密码、Token、恢复码（那些只进 Bitwarden）。tags 只能用账号池已注册标签。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('站点/服务名'), category: str('分类'), login_url: str('登录页地址'),
        username_hint: str('用户名提示（非敏感）'), note: str('备注'), tags: tagList,
      },
      required: ['name'],
    },
  },
  {
    name: 'add_todo',
    description: '新增一条待办。due 格式 YYYY-MM-DD；remind_at 格式 YYYY-MM-DDTHH:mm（本地时间）；tags 只能用待办池已注册标签。',
    inputSchema: {
      type: 'object',
      properties: {
        title: str('标题'), due: str('到期日 YYYY-MM-DD，可空'), remind_at: str('提醒时间 YYYY-MM-DDTHH:mm，可空'),
        note: str('备注'), tags: tagList,
      },
      required: ['title'],
    },
  },
  {
    name: 'update_todo',
    description: '局部更新一条待办：只传要改的字段。done=true 标记完成（服务端自动盖 done_at），done=false 取消完成；restore=true 撤销软删除（此时忽略其他字段）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('待办 id'), title: str('标题'), due: str('到期日 YYYY-MM-DD，可空'),
        remind_at: str('提醒时间 YYYY-MM-DDTHH:mm，可空'), note: str('备注'), tags: tagList,
        done: { type: 'boolean', description: '完成状态' },
        restore: { type: 'boolean', description: 'true 时撤销软删除' },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_item',
    description: '删除一条记录。待办是软删除（进「已删除」栏，可用 update_todo 的 restore 恢复；permanent=true 才是真删）；记忆/资源/账号为直接删除。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: ['memory', 'resources', 'accounts', 'todos'], description: '所属分区' },
        id: str('记录 id'),
        permanent: { type: 'boolean', description: '仅待办有意义：true 直接真删' },
      },
      required: ['section', 'id'],
    },
  },
  {
    name: 'update_memory',
    description: '局部更新一条记忆：只传要改的字段，未传的保持原值。date 改的是记忆所归属的那一天（YYYY-MM-DD），created 录入时间永远不会被改动。level 可改长期/短期。tags/source 仍受封闭词表校验。',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('记忆 id'), title: str('标题'), body: str('正文（Markdown）'), tags: tagList,
        source: str('来源名'), date: str('记忆日期 YYYY-MM-DD'),
        level: { type: 'string', enum: ['long', 'short'], description: '长期 long / 短期 short' },
      },
      required: ['id'],
    },
  },
  {
    name: 'update_resource',
    description: '局部更新一条资源：只传要改的字段，未传的保持原值。tags 仍受封闭词表校验。',
    inputSchema: {
      type: 'object',
      properties: { id: str('资源 id'), title: str('标题'), body: str('正文（Markdown）'), tags: tagList },
      required: ['id'],
    },
  },
  {
    name: 'update_account',
    description: '局部更新一条账号目录记录：只传要改的字段，未传的保持原值。字段白名单同 add_account，严禁写入密码。tags 仍受封闭词表校验。',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('账号 id'), name: str('站点/服务名'), category: str('分类'), login_url: str('登录页地址'),
        username_hint: str('用户名提示（非敏感）'), note: str('备注'), tags: tagList,
      },
      required: ['id'],
    },
  },
  {
    name: 'add_tag',
    description: '在某个分区的标签池里新建一个标签（标签分区分池、封闭词表，内容只能引用已注册的标签）。同名/近名（大小写、空格差异）已存在会报错。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: ['memory', 'resources', 'accounts', 'todos'], description: '标签所属分区' },
        name: str('标签名'),
      },
      required: ['section', 'name'],
    },
  },
  {
    name: 'rename_tag',
    description: '给某个分区池里的标签改名，本区所有引用它的记录会自动跟着改。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: ['memory', 'resources', 'accounts', 'todos'], description: '标签所属分区' },
        name: str('原标签名'), new_name: str('新标签名'),
      },
      required: ['section', 'name', 'new_name'],
    },
  },
  {
    name: 'merge_tag',
    description: '把某个分区池里的标签合并进另一个已有标签：引用全部改写到目标标签，源标签随即删除。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: ['memory', 'resources', 'accounts', 'todos'], description: '标签所属分区' },
        name: str('被合并的标签名'), into: str('合并到的目标标签名（必须已存在）'),
      },
      required: ['section', 'name', 'into'],
    },
  },
  {
    name: 'delete_tag',
    description: '删除某个分区池里的标签，本区所有记录对它的引用会一并清掉（返回 affected 是受影响的记录数）。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: ['memory', 'resources', 'accounts', 'todos'], description: '标签所属分区' },
        name: str('标签名'),
      },
      required: ['section', 'name'],
    },
  },
  {
    name: 'add_source',
    description: '在记忆来源词表里新建一个来源（写记忆前 source 必须已注册）。同名/近名已存在会报错。',
    inputSchema: {
      type: 'object',
      properties: { name: str('来源名') },
      required: ['name'],
    },
  },
  {
    name: 'list_tags',
    description: '查看标签池（按分区分池、封闭词表）。不传 section 返回四池全量及各自引用计数；传 section 只看该池。写数据前先查这里确认标签已注册。',
    inputSchema: {
      type: 'object',
      properties: { section: { type: 'string', enum: ['memory', 'resources', 'accounts', 'todos'], description: '分区（可选）' } },
    },
  },
  {
    name: 'list_sources',
    description: '查看记忆来源词表及每个来源的记忆条数。写记忆前先查这里确认 source 已注册。',
    inputSchema: { type: 'object', properties: {} },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}
function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

// MCP tool results carry the vault payload as one JSON text block. API
// failures become isError results whose text is the API's own error
// message, verbatim (per MCP convention tool errors are results, not
// protocol errors).
function toolResult(status, body) {
  if (status >= 400) {
    return { content: [{ type: 'text', text: (body && body.error) || `HTTP ${status}` }], isError: true };
  }
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], isError: false };
}

export function createMcpHandler(apiHandler) {
  // One internal REST call through the shared handler — same validation,
  // same activity logging, same error strings as the public API.
  async function callApi(method, path, payload) {
    const url = new URL(path, 'https://mcp.internal');
    const raw = payload === undefined ? '' : JSON.stringify(payload);
    return apiHandler(method, url, raw);
  }

  async function callTool(name, args) {
    const a = args && typeof args === 'object' ? args : {};
    const qs = (pairs) => {
      const p = new URLSearchParams();
      for (const [k, v] of pairs) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
      const s = p.toString();
      return s ? `?${s}` : '';
    };
    switch (name) {
      case 'vault_stats':
        return callApi('GET', '/api/stats');
      case 'get_item': {
        if (!a.id) return { status: 400, body: { error: 'get_item 需要 id' } };
        const id = encodeURIComponent(a.id);
        if (a.type === 'memory' || a.type === 'resources') {
          return callApi('GET', `/api/items/${a.type}/${id}`);
        }
        if (a.type === 'accounts' || a.type === 'todos') {
          // REST has no single-record GET for these two sections, so
          // resolve from the list — the same pattern update_account
          // uses. Todos are read with the bin included so a soft-
          // deleted id still resolves.
          const list = await callApi('GET', a.type === 'accounts' ? '/api/accounts' : '/api/todos?include_deleted=1');
          if (list.status >= 400) return list;
          const rows = a.type === 'accounts' ? (list.body.accounts || []) : (list.body.todos || []);
          const found = rows.find((x) => x.id === a.id);
          return found ? { status: 200, body: found } : { status: 404, body: { error: 'not found' } };
        }
        return { status: 400, body: { error: 'type 必须是 memory / resources / accounts / todos 之一' } };
      }
      case 'list_memory':
        return callApi('GET', `/api/items/memory${qs([['q', a.q], ['tag', a.tag], ['source', a.source], ['level', a.level], ['full', a.full ? '1' : '']])}`);
      case 'list_resources':
        return callApi('GET', `/api/items/resources${qs([['q', a.q], ['tag', a.tag]])}`);
      case 'list_accounts':
        return callApi('GET', `/api/accounts${qs([['q', a.q], ['tag', a.tag]])}`);
      case 'list_todos':
        return callApi('GET', `/api/todos${a.include_deleted ? '?include_deleted=1' : ''}`);
      case 'search':
        return callApi('GET', `/api/search${qs([['q', a.q]])}`);
      case 'add_memory':
        return callApi('POST', '/api/items/memory', { title: a.title, body: a.body || '', tags: a.tags || [], ...(a.source ? { source: a.source } : {}), ...(a.date ? { date: a.date } : {}), ...(a.level ? { level: a.level } : {}) });
      case 'add_resource':
        return callApi('POST', '/api/items/resources', { title: a.title, body: a.body || '', tags: a.tags || [] });
      case 'add_account':
        return callApi('POST', '/api/accounts', {
          name: a.name, category: a.category || '', login_url: a.login_url || '',
          username_hint: a.username_hint || '', note: a.note || '', tags: a.tags || [],
        });
      case 'add_todo':
        return callApi('POST', '/api/todos', {
          title: a.title, due: a.due || '', remind_at: a.remind_at || '', note: a.note || '', tags: a.tags || [],
        });
      case 'update_todo': {
        if (!a.id) return { status: 400, body: { error: 'update_todo 需要 id' } };
        if (a.restore) return callApi('POST', `/api/todos/${encodeURIComponent(a.id)}/restore`);
        const patch = {};
        for (const k of ['title', 'due', 'remind_at', 'note', 'tags', 'done']) {
          if (a[k] !== undefined) patch[k] = a[k];
        }
        return callApi('PUT', `/api/todos/${encodeURIComponent(a.id)}`, patch);
      }
      case 'delete_item': {
        if (!a.id) return { status: 400, body: { error: 'delete_item 需要 id' } };
        const id = encodeURIComponent(a.id);
        if (a.section === 'memory' || a.section === 'resources') return callApi('DELETE', `/api/items/${a.section}/${id}`);
        if (a.section === 'accounts') return callApi('DELETE', `/api/accounts/${id}`);
        if (a.section === 'todos') return callApi('DELETE', `/api/todos/${id}${a.permanent ? '?permanent=1' : ''}`);
        return { status: 400, body: { error: 'section 必须是 memory / resources / accounts / todos 之一' } };
      }
      case 'update_memory':
      case 'update_resource': {
        // Partial update like update_todo: the REST PUT for items
        // requires the title and keeps un-passed fields, so read the
        // current record first and merge the caller's fields over it.
        const type = name === 'update_memory' ? 'memory' : 'resources';
        if (!a.id) return { status: 400, body: { error: `${name} 需要 id` } };
        const cur = await callApi('GET', `/api/items/${type}/${encodeURIComponent(a.id)}`);
        if (cur.status >= 400) return cur;
        const merged = { title: cur.body.title, body: cur.body.body || '', tags: cur.body.tags || [] };
        if (type === 'memory') {
          merged.source = cur.body.source || '';
          if (cur.body.date) merged.date = cur.body.date;
          merged.level = cur.body.level || 'short';
        }
        for (const k of ['title', 'body', 'tags', 'source', 'date', 'level']) {
          if (a[k] !== undefined) merged[k] = a[k];
        }
        if (type === 'resources') { delete merged.source; delete merged.date; delete merged.level; }
        return callApi('PUT', `/api/items/${type}/${encodeURIComponent(a.id)}`, merged);
      }
      case 'update_account': {
        // Same merge-first pattern: the REST account PUT needs the
        // full record (name is mandatory), so overlay the caller's
        // fields on the stored one.
        if (!a.id) return { status: 400, body: { error: 'update_account 需要 id' } };
        const list = await callApi('GET', '/api/accounts');
        if (list.status >= 400) return list;
        const cur = (list.body.accounts || []).find((x) => x.id === a.id);
        if (!cur) return { status: 404, body: { error: 'not found' } };
        const merged = {
          name: cur.name, category: cur.category || '', login_url: cur.login_url || '',
          username_hint: cur.username_hint || '', note: cur.note || '', tags: cur.tags || [],
        };
        for (const k of ['name', 'category', 'login_url', 'username_hint', 'note', 'tags']) {
          if (a[k] !== undefined) merged[k] = a[k];
        }
        return callApi('PUT', `/api/accounts/${encodeURIComponent(a.id)}`, merged);
      }
      case 'add_tag':
        return callApi('POST', '/api/tags', { section: a.section, name: a.name });
      case 'rename_tag': {
        if (!a.name) return { status: 400, body: { error: 'rename_tag 需要 name（原标签名）' } };
        return callApi('PUT', `/api/tags/${encodeURIComponent(a.name)}?section=${encodeURIComponent(a.section || '')}`, { name: a.new_name });
      }
      case 'merge_tag': {
        if (!a.name) return { status: 400, body: { error: 'merge_tag 需要 name（被合并的标签名）' } };
        return callApi('POST', `/api/tags/${encodeURIComponent(a.name)}/merge?section=${encodeURIComponent(a.section || '')}`, { into: a.into });
      }
      case 'delete_tag': {
        if (!a.name) return { status: 400, body: { error: 'delete_tag 需要 name' } };
        return callApi('DELETE', `/api/tags/${encodeURIComponent(a.name)}?section=${encodeURIComponent(a.section || '')}`);
      }
      case 'add_source':
        return callApi('POST', '/api/sources', { name: a.name });
      case 'list_tags':
        return callApi('GET', `/api/tags${qs([['section', a.section]])}`);
      case 'list_sources':
        return callApi('GET', '/api/sources');
      default:
        return null; // unknown tool — handled by the caller as -32602
    }
  }

  async function handleOne(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(msg && 'id' in msg ? msg.id : null, -32600, 'Invalid Request');
    }
    const isNotification = !('id' in msg) || msg.id === undefined;
    if (isNotification) return null; // notifications/initialized & friends: accepted, no reply
    const { id, method, params } = msg;
    try {
      switch (method) {
        case 'initialize': {
          const requested = params && params.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
          return rpcResult(id, {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: GUIDE_INSTRUCTIONS,
          });
        }
        case 'ping':
          return rpcResult(id, {});
        case 'tools/list':
          return rpcResult(id, { tools: TOOLS });
        case 'tools/call': {
          const name = params && params.name;
          if (!name || !TOOL_NAMES.has(name)) {
            return rpcError(id, -32602, `Unknown tool: ${name ?? ''}`);
          }
          // vault_guide serves the writing guide straight from
          // src/guide.mjs — the same text as GET /api/guide and the
          // repo's GUIDE.md, no REST round-trip behind it.
          if (name === 'vault_guide') {
            return rpcResult(id, { content: [{ type: 'text', text: GUIDE_MD }], isError: false });
          }
          const { status, body } = await callTool(name, params.arguments);
          return rpcResult(id, toolResult(status, body));
        }
        default:
          return rpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      return rpcError(id, -32603, `Internal error: ${err && err.message ? err.message : 'unknown'}`);
    }
  }

  // Returns { status, body } — body null means "202 Accepted, no content"
  // (notification-only input), per the Streamable HTTP transport.
  return async function handleMcp(rawBody) {
    let msg;
    try {
      msg = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: rpcError(null, -32700, 'Parse error') };
    }
    if (Array.isArray(msg)) {
      // Batching existed in 2024-11-05; accept and answer per message.
      const out = [];
      for (const m of msg) {
        const r = await handleOne(m);
        if (r) out.push(r);
      }
      if (!out.length) return { status: 202, body: null };
      return { status: 200, body: out };
    }
    const r = await handleOne(msg);
    if (!r) return { status: 202, body: null };
    return { status: 200, body: r };
  };
}
