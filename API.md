# personal-vault REST API —— AI 操作手册

面板的全部数据都经由这套 REST API 读写。AI（或任何脚本）不需要碰
GitHub、不需要打开网页，按本文档调接口即可增删改查。本文件以
`src/api.mjs` 的实际实现为准；另有薄封装 CLI `tools/vault.mjs`
（见文末），常用操作一条命令完成。

## 基础信息

| 项 | 值 |
|---|---|
| 线上 Base URL | `https://vault.040914.xyz`（自定义域名，主用）；`https://personal-vault.kuixingxiao.workers.dev`（workers.dev 地址，仍可用，同一份数据） |
| 本地 Base URL | `http://localhost:8787`（`npm run dev`，与线上同一套 API） |
| 鉴权 | **密码门**：API 请求带 `Authorization: Bearer <API_TOKEN 或 MCP_TOKEN>`（两个令牌等效，见下「认证」一节）；浏览器访问先在 `/login` 输面板密码换会话 Cookie |
| 请求/响应 | 一律 JSON；请求头带 `Content-Type: application/json` |
| 错误 | `{ "error": "中文说明" }`，状态码 400（参数/校验）/ 401（未登录或令牌无效）/ 404（不存在）/ 500 / 503（面板密码尚未设置，门未配置时 fail closed） |
| 副作用 | **每一次写操作都会自动往活动日志记一笔**（仪表盘「最近动态」的数据来源），无需手动记 |

## 认证（密码门）

门在 Worker 入口（`src/worker.js`）统一把守，两个 Worker 机密驱动
（值只存在于机密里，不进代码/文档/仓库）：

- **`PANEL_PASSWORD`**：机主的面板登录密码（人在浏览器里用）。
- **`API_TOKEN`**：自动化专用令牌（随机生成），本机副本在项目根目录
  `.api-token`（已 gitignore，权限 600），或经环境变量 `VAULT_TOKEN` 传入。
- **`MCP_TOKEN`**：机主自己的令牌（机主在 Cloudflare 控制台自设，值存
  他自己的 Bitwarden）。与 `API_TOKEN` 在 `/api/*` 和 `/mcp` 上等效，
  区别只是归属：自动化只用 `API_TOKEN`，机主亲手配置的 AI 用
  `MCP_TOKEN`，轮换互不影响。机密未设置时该令牌不存在、不影响其余规则。

规则：

- **网页/静态资源**：没有有效会话 Cookie → 302 跳 `/login` 登录页
  （Tabler 风格，只有一个密码框）。密码对了种 Cookie 后跳回 `/`；
  错了回登录页提示「密码不对」。侧边栏底部有「退出登录」
  （`POST /logout` 清 Cookie）。
- **会话 Cookie**：`pv_session`，HttpOnly + Secure + SameSite=Lax，
  有效期 30 天；值是 `HMAC-SHA256(密码, "personal-vault-session-v1")`
  的 hex——不含密码原文，改密码即全员下线。
- **API（`/api/*`）**：带 `Authorization: Bearer <API_TOKEN>` 或
  `Bearer <MCP_TOKEN>` 放行；
  带有效会话 Cookie 也放行（面板前端就靠这个）；两者都没有 → 401
  `{ "error": "未登录或令牌无效" }`。
- **fail closed**：`PANEL_PASSWORD` 机密没写入时，所有请求一律 503
  「面板密码尚未设置」，绝不裸奔。
- CLI `tools/vault.mjs` 自动读 `VAULT_TOKEN` 或 `.api-token` 带上
  Bearer 头，无需手动处理。本地 dev server（`npm run dev`）没有门，
  令牌可有可无。

## 全局规则（写数据前必读）

1. **标签是封闭词表、且按分区分池**。`data/tags.json` 里有四个互不相通的
   标签池：`memory` / `resources` / `accounts` / `todos`。给某条内容打的
   标签必须**先在它所属分区的池里注册**，否则写入返回 400
   （`标签未注册（请先在设置里新建）：…`）。同名标签在不同池里是两个
   独立标签，互不影响。新标签先调 `POST /api/tags` 注册再用。
2. **记忆的 `source`（来源）也是封闭词表**（`data/sources.json`，如
   GPT / Gemini / Claude / Muse / 手动录入）。未注册的来源写入返回
   400；新建记忆不传 `source` 时默认 `手动录入`。AI 写记忆时应传自己
   对应的来源名。
3. **标签/来源名规范化**：首尾空格去掉、内部连续空白折叠为一个；池内
   按忽略大小写查重，同名/近名重复创建返回 400。内容里写的标签会被
   自动改成池中的标准写法。
4. **日期时间格式**：
   - `due`：`YYYY-MM-DD`，可为空字符串；
   - `remind_at`：`YYYY-MM-DDTHH:mm`（本地时间、Asia/Shanghai 语义的
     纯字符串，不带时区后缀），可为空字符串；格式或日期不合法 400；
   - `created` / `updated` / `done_at` / `deleted_at`：服务端生成的
     ISO 8601 UTC 时间戳（如 `2026-12-03T04:00:00.000Z`），只读。
5. **账号目录只存非敏感信息**：字段白名单见下，**严禁**写入密码、
   Token、恢复码——那些只进 Bitwarden。
6. **待办是软删除**：`DELETE` 先盖 `deleted_at` 时间戳（进「已删除」
   栏，可恢复）；对已软删的再删一次、或带 `?permanent=1` 才是真删。
   默认的列表/统计/搜索都不含已软删待办。
7. **写入规范只有一个版本**：记忆标题格式、date 规则、长期/短期的
   分法、标签命名、读取分层、删除语义，统一写在《仓库写入规范》里
   ——`GET /api/guide`、MCP 的 `vault_guide` 工具、仓库根目录的
   `GUIDE.md` 三处同源同文。写数据前先读它，按它执行。

## 端点一览

### 健康与统计

```
GET /api/health
→ { ok: true, storage: "github" | "local-files" | "memory", ...诊断字段（仅布尔/字符串） }

GET /api/guide
→ { guide: "《仓库写入规范》全文（Markdown）" }
  // 与 MCP 的 vault_guide 工具、仓库 GUIDE.md 同源同文；鉴权同其他 /api/*

GET /api/stats
→ {
    totals: { memory, resources, accounts, todos_open, todos },   // todos* 不含已软删
    week:   { memory: {added, removed}, resources: {...}, accounts: {...}, todos: {...} },  // 本周（周一起）增减
    tidy:   { untagged, untagged_by_section: {memory, resources, accounts, todos}, memory_no_source },
    recent: [ { ts, section, action, title }, ... ]               // 最近 10 条动态，新→旧
  }

GET /api/search?q=关键词
→ { memory: [{id, title}], resources: [{id, title}], accounts: [{id, title}], todos: [{id, title, done}] }
  // 匹配标题/正文摘要(excerpt)/来源/标签/备注；q 为空时四区都返回空数组；待办不含已软删
```

### 条目（记忆 memory / 资源 resources）

条目本体是带 frontmatter 的 Markdown，API 里呈现为：

```json
{
  "type": "memory", "id": "标题slug-时间戳后缀",
  "title": "…", "tags": ["…"], "source": "Muse", "date": "2026-12-03", "level": "short",
  "created": "2026-12-03T00:00:00.000Z", "updated": "2026-12-03T00:00:00.000Z",
  "example": false, "body": "正文（Markdown）"
}
```

`source` 仅记忆有意义；`example: true` 是种子示例数据的标记。

`date` 仅记忆有（YYYY-MM-DD）：**这条记忆所归属/所记录的那一天**，
和 `created`（真实录入时间戳，服务端生成、永不回填修改）是两回事。
新建时不传默认取当天（Asia/Shanghai），更新时可改。没有 `date` 的
老条目按 `created` 的上海日期兜底。

`level` 仅记忆有：`long`（长期：三个月后还成立的事实、偏好、决定）
或 `short`（短期：日记、当天事件），不传默认 `short`，其他值 400。
它决定列表的**分层返回**：`GET /api/items/memory` 默认对 long 给全
文、对 short 只给索引形（id/title/date/created/tags/source/level 全
保留，`body` 换成正文前 200 字的纯文本 excerpt，被截断时带
`excerpt: true`）；传 `full=1` 才对 short 也返回全文。单条 GET 永远
是全文。面板前端自己带 `full=1` 取数，不受 excerpt 影响。

**元数据索引**：`data/memory/index.json`、`data/resources/index.json`
各存一份条目元数据（除正文外的全部字段 + 正文 excerpt），写入/删除
条目时由存储层同步维护，文件缺失或损坏时自动从 `.md` 文件重建。
`/api/stats`、`/api/tags`、`/api/sources`、`/api/search` 和默认
（非 `full=1`、无 `q`）的条目列表都走索引——每区只读 1 个文件，
不再逐条拉正文（`/api/stats` 在 26 条记忆 + 18 条资源规模下是
7 个存储请求；此前逐条拉取要 51 个，曾打出 Workers 子请求上限）。
代价：`/api/search` 只匹配标题/标签/来源和正文摘要，正文深处
（200 字以后）才出现的词搜不到；列表带 `q` 时仍走全文匹配。
资源列表同理：默认返回 excerpt 索引行，`full=1` 返回全文。

```
GET    /api/items/:type?q=&tag=&source=&level=&full=   列表。tag 可传标签名或 __none__（未打标签）；
                                          source 仅 memory 用，可传来源名或 __none__（未标来源）；
                                          level 仅 memory 用（long | short）；full=1 返回全文
                                          （memory 的 short、resources 全部），不传则走元数据
                                          索引返回 excerpt 行（memory 的 long 仍给全文）；
                                          带 q 时走全文匹配。返回 { items: [...] }。排序：memory 按 `date`
                                          从新到旧（无 date 回退 created 的上海日期，
                                          同日再按 created 从新到旧），resources 按
                                          updated 从新到旧。
GET    /api/items/:type/:id               单条，不存在 404（永远全文）
POST   /api/items/:type                   { title*, tags[], body, source?, date?, level? } → 201 返回新条目
                                          （* = 必填；date/level 仅 memory 用，date 格式 YYYY-MM-DD
                                          不传默认今天，level 不传默认 short；created/updated 由服务端生成）
PUT    /api/items/:type/:id               局部更新：未传的字段保持原值（memory 的 date、level 可改，
                                          created 永不变），updated 自动刷新
DELETE /api/items/:type/:id               → { ok: true }
```

### 账号目录（accounts）

```json
{ "id": "item-…", "name": "GitHub", "category": "开发",
  "login_url": "https://github.com/login", "username_hint": "非敏感提示",
  "note": "…", "tags": ["开发"], "example": false }
```

字段白名单只有 `name / category / login_url / username_hint / note /
tags`（外加服务端管理的 `id` / `example`），传别的字段会被忽略。

```
GET    /api/accounts?q=&tag=    列表 → { accounts: [...] }；tag 同上（标签名或 __none__）
POST   /api/accounts            { name*, category, login_url, username_hint, note, tags[] } → 201
PUT    /api/accounts/:id        局部更新
DELETE /api/accounts/:id        → { ok: true }
```

### 待办（todos）

```json
{ "id": "item-…", "title": "…", "due": "2026-12-05", "remind_at": "2026-12-05T09:00",
  "note": "…", "done": false, "tags": ["重要"],
  "created": "…", "updated": "…", "done_at": null, "deleted_at": null }
```

```
GET    /api/todos                       → { todos: [...] }，默认只含未删除的
GET    /api/todos?include_deleted=1     连已软删的一起返回（面板渲染「已删除」栏用）
POST   /api/todos                       { title*, due?, remind_at?, note?, done?, tags[] } → 201
PUT    /api/todos/:id                   局部更新（改 done 时服务端同步维护 done_at）
POST   /api/todos/:id/toggle            完成状态翻转 → 返回更新后的条目
POST   /api/todos/:id/restore           撤销软删除（deleted_at 清空）→ 返回条目
DELETE /api/todos/:id                   软删除 → 返回带 deleted_at 的条目；
                                        若该条已软删，则真删 → { ok: true, destroyed: true }
DELETE /api/todos/:id?permanent=1       直接真删 → { ok: true, destroyed: true }
```

`done_at`：标完成时由服务端盖时间戳，取消完成时清回 `null`，调用方
不用管。`deleted_at` 同理只由 DELETE / restore 两个端点改动，PUT 编辑
不会动它。

### 标签（tags，分区分池）

所有操作都必须带分区：URL 查询参数 `?section=X` 或 POST 体里的
`section` 字段，`X ∈ memory | resources | accounts | todos`，缺失或
非法返回 400。

```
GET    /api/tags                        → { sections: { memory: [{name, count}], resources: [...], accounts: [...], todos: [...] } }
GET    /api/tags?section=X              → { section, tags: [{name, count}] }（count 只统计本区、待办不含已软删）
POST   /api/tags                        { section*, name* } → 201 { name, section }
PUT    /api/tags/:name?section=X        { name* } 改名 → { ok, from, name, section }，自动改写本区所有引用
POST   /api/tags/:name/merge?section=X  { into* } 合并 → { ok, from, into, affected, section }，引用改写后删源标签
DELETE /api/tags/:name?section=X        → { ok, affected, section }，同时清掉本区所有对它的引用
```

### 来源（sources，仅记忆用）

```
GET  /api/sources            → { sources: [{ name, count }] }
POST /api/sources            { name* } → 201 { name }
PUT  /api/sources/:name      { name* } 改名 → { ok, from, name }，自动改写所有记忆的 source
                             （没有 DELETE 端点：来源只增改、不删）
```

### 自动化（automations，只读）

```
GET /api/automations
→ { automations: [{ id, name, desc, schedule_text, status }] }
  status ∈ active（运行中）| planned（计划中）| paused（已暂停）
  这是展示镜像，真源头在调度系统侧，API 不提供写端点。
```

## MCP 服务（推荐给支持 MCP 的 AI）

支持 MCP 的客户端（Claude、ChatGPT、Muse 等）不必手拼
REST 请求：面板提供标准 MCP 端点 `POST /mcp`（Streamable HTTP，
JSON-RPC 2.0），鉴权同样是 `Authorization: Bearer <API_TOKEN 或 MCP_TOKEN>`
（或 OAuth 授权流程签发的 access_token；面板 Cookie 对它无效）。24 个工具与本文档的端点一一对应，字段
规则、封闭词表和错误信息完全一致。接入步骤与工具清单见仓库根
目录的 **`MCP.md`**；写入规范见 **`GUIDE.md`**（或 `GET /api/guide`、
MCP 的 `vault_guide` 工具，三处同源）。

## curl 示例

```bash
BASE=https://vault.040914.xyz

# 看总览
curl -s $BASE/api/stats

# 先看记忆池里有哪些标签、有哪些来源（写之前必查，封闭词表）
curl -s "$BASE/api/tags?section=memory"
curl -s $BASE/api/sources

# 新增标签（在记忆池）→ 再写一条带它的记忆
curl -s -X POST $BASE/api/tags -H 'Content-Type: application/json' \
  -d '{"section":"memory","name":"想法"}'
curl -s -X POST $BASE/api/items/memory -H 'Content-Type: application/json' \
  -d '{"title":"一条新记忆","tags":["想法"],"source":"Muse","body":"正文…"}'

# 新增待办（带提醒时间）→ 完成它 → 软删 → 恢复
curl -s -X POST $BASE/api/todos -H 'Content-Type: application/json' \
  -d '{"title":"交周报","due":"2026-12-05","remind_at":"2026-12-05T09:00","tags":["重要"]}'
curl -s -X POST $BASE/api/todos/<id>/toggle
curl -s -X DELETE $BASE/api/todos/<id>
curl -s -X POST $BASE/api/todos/<id>/restore
```

## CLI（tools/vault.mjs）

常用操作已封装成一条命令（Node ≥ 18，无依赖）。默认打线上，
`VAULT_BASE=http://localhost:8787` 可切到本地 dev：

```bash
node tools/vault.mjs stats                       # 总览（JSON）
node tools/vault.mjs list memory|resources|accounts|todos [--tag 标签] [--include-deleted]
node tools/vault.mjs add-memory   --title T --source Muse --tags 想法,档案 --body 正文
node tools/vault.mjs add-resource --title T --tags 资源 --body 正文
node tools/vault.mjs add-account  --name GitHub --category 开发 --url https://github.com/login --tags 开发
node tools/vault.mjs add-todo     --title T --due 2026-12-05 --remind 2026-12-05T09:00 --tags 重要 --note 备注
node tools/vault.mjs done <todo-id>              # 标记完成（已完成则提示、不重复翻转）
node tools/vault.mjs del  <todo-id> [--permanent]  # 默认软删；--permanent 真删
node tools/vault.mjs tags [memory|resources|accounts|todos]   # 不带分区 = 全部四池
```
