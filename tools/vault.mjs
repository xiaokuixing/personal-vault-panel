#!/usr/bin/env node
// vault.mjs — thin CLI over the personal-vault REST API (see API.md).
// No dependencies; Node >= 18 (global fetch).
//
//   VAULT_BASE   API base URL. Default: the live panel
//                (https://personal-vault.kuixingxiao.workers.dev).
//                Set VAULT_BASE=http://localhost:8787 for the local dev server.
//
// Read commands print JSON; write commands print a one-line summary.
// Tags are a closed, per-section vocabulary: if a write fails with
// 「标签未注册」, register the tag first (panel settings) — see API.md.

const BASE = (process.env.VAULT_BASE || 'https://personal-vault.kuixingxiao.workers.dev').replace(/\/+$/, '');

// Auth: the live panel sits behind the Worker's password gate. API calls
// carry `Authorization: Bearer <API_TOKEN>`; the token comes from the
// VAULT_TOKEN env var, else from ../.api-token in the project root
// (gitignored, mode 600). The local dev server has no gate and ignores it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

function loadToken() {
  if (process.env.VAULT_TOKEN) return process.env.VAULT_TOKEN.trim();
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return readFileSync(join(here, '..', '.api-token'), 'utf8').trim();
  } catch { return ''; }
}
const TOKEN = loadToken();

const USAGE = `用法：node tools/vault.mjs <命令> [参数]

  stats                                     总览统计（JSON）
  list memory|resources|accounts|todos      列表（JSON）
        [--tag 标签] [--q 关键词] [--include-deleted]   （--include-deleted 仅 todos）
  add-memory   --title T [--source S] [--tags a,b] [--body 正文]
  add-resource --title T [--tags a,b] [--body 正文]
  add-account  --name N [--category C] [--url 登录地址] [--hint 提示] [--note 备注] [--tags a,b]
  add-todo     --title T [--due YYYY-MM-DD] [--remind YYYY-MM-DDTHH:mm] [--note 备注] [--tags a,b]
  done <todo-id>                            标记完成（已完成的会提示，不重复翻转）
  del  <todo-id> [--permanent]              删除待办（默认软删进「已删除」栏；--permanent 真删）
  tags [memory|resources|accounts|todos]    看标签池（不带分区 = 全部四池）

环境变量：VAULT_BASE（默认线上地址；本地 dev 用 http://localhost:8787）
         VAULT_TOKEN（API 令牌；不设时自动读项目根目录的 .api-token 文件）`;

async function api(path, options = {}) {
  const headers = { 'content-type': 'application/json' };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const res = await fetch(BASE + path, { headers, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const post = (path, payload) => api(path, { method: 'POST', body: JSON.stringify(payload) });

// Split argv into positionals and --key value / --flag pairs.
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { flags[key] = argv[i + 1]; i += 1; }
      else flags[key] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

const splitTags = (v) => (typeof v === 'string' && v.trim())
  ? v.split(',').map((s) => s.trim()).filter(Boolean)
  : [];
const printJson = (v) => console.log(JSON.stringify(v, null, 2));

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);

  switch (cmd) {
    case 'stats': {
      printJson(await api('/api/stats'));
      break;
    }
    case 'list': {
      const what = positional[0];
      if (what === 'accounts') {
        const qs = new URLSearchParams();
        if (flags.tag) qs.set('tag', flags.tag);
        if (flags.q) qs.set('q', flags.q);
        printJson((await api(`/api/accounts?${qs}`)).accounts);
      } else if (what === 'todos') {
        const qs = new URLSearchParams();
        if (flags['include-deleted']) qs.set('include_deleted', '1');
        let todos = (await api(`/api/todos?${qs}`)).todos;
        if (flags.tag) todos = todos.filter((t) => (t.tags || []).includes(flags.tag));
        printJson(todos);
      } else if (what === 'memory' || what === 'resources') {
        const qs = new URLSearchParams();
        if (flags.tag) qs.set('tag', flags.tag);
        if (flags.q) qs.set('q', flags.q);
        // The CLI dumps records for the operator/agent, so it always
        // asks for full bodies — the API's default item list is an
        // excerpt index meant for AI context budgets.
        qs.set('full', '1');
        printJson((await api(`/api/items/${what}?${qs}`)).items);
      } else {
        throw new Error('list 需要指定 memory | resources | accounts | todos');
      }
      break;
    }
    case 'add-memory':
    case 'add-resource': {
      const type = cmd === 'add-memory' ? 'memory' : 'resources';
      if (!flags.title) throw new Error(`${cmd} 需要 --title`);
      const payload = { title: flags.title, tags: splitTags(flags.tags), body: flags.body || '' };
      if (type === 'memory' && flags.source) payload.source = flags.source;
      const item = await post(`/api/items/${type}`, payload);
      console.log(`已创建${type === 'memory' ? '记忆' : '资源'}：${item.title}（id=${item.id}）`);
      break;
    }
    case 'add-account': {
      if (!flags.name) throw new Error('add-account 需要 --name');
      const account = await post('/api/accounts', {
        name: flags.name,
        category: flags.category || '',
        login_url: flags.url || '',
        username_hint: flags.hint || '',
        note: flags.note || '',
        tags: splitTags(flags.tags),
      });
      console.log(`已创建账号：${account.name}（id=${account.id}）`);
      break;
    }
    case 'add-todo': {
      if (!flags.title) throw new Error('add-todo 需要 --title');
      const todo = await post('/api/todos', {
        title: flags.title,
        due: flags.due || '',
        remind_at: flags.remind || '',
        note: flags.note || '',
        tags: splitTags(flags.tags),
      });
      console.log(`已创建待办：${todo.title}（id=${todo.id}${todo.due ? `，到期 ${todo.due}` : ''}）`);
      break;
    }
    case 'done': {
      const id = positional[0];
      if (!id) throw new Error('done 需要 <todo-id>');
      const { todos } = await api('/api/todos?include_deleted=1');
      const todo = todos.find((t) => t.id === id);
      if (!todo) throw new Error(`待办不存在：${id}`);
      if (todo.done) { console.log(`已是完成状态，无需重复标记：${todo.title}`); break; }
      const updated = await post(`/api/todos/${encodeURIComponent(id)}/toggle`);
      console.log(`已完成：${updated.title}`);
      break;
    }
    case 'del': {
      const id = positional[0];
      if (!id) throw new Error('del 需要 <todo-id>');
      const qs = flags.permanent ? '?permanent=1' : '';
      const out = await api(`/api/todos/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
      console.log(out.destroyed ? `已彻底删除：${id}` : `已移到「已删除」：${out.title}（可恢复）`);
      break;
    }
    case 'tags': {
      const section = positional[0];
      if (section) printJson((await api(`/api/tags?section=${encodeURIComponent(section)}`)).tags);
      else printJson((await api('/api/tags')).sections);
      break;
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h': {
      console.log(USAGE);
      break;
    }
    default:
      throw new Error(`未知命令：${cmd}\n\n${USAGE}`);
  }
}

main().catch((err) => {
  console.error(`错误：${err.message}`);
  process.exit(1);
});
