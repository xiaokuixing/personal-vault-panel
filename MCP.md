# personal-vault MCP 服务 —— AI 连接器接入说明

面板除了 REST API（见 `API.md`）之外，还提供一个标准 **MCP（Model
Context Protocol）服务端点**。支持 MCP 的 AI（Claude、ChatGPT、
Muse、Cursor 等）把仓库加成「自定义连接器」之后，就能直接
调用工具读写仓库——不需要再把接口文档贴给它，也不需要它自己拼
HTTP 请求。这正是「指令由机主本人在 AI 设置里配置」而不是「AI 听
文件的话」，各家 AI 的安全检查都认这种方式。

## 端点与鉴权

| 项 | 值 |
|---|---|
| 端点 URL | `https://vault.040914.xyz/mcp` |
| 传输 | Streamable HTTP（`POST /mcp`，JSON-RPC 2.0，无状态、无会话） |
| 协议版本 | `2025-03-26` / `2024-11-05`（initialize 时协商） |
| 鉴权 | 三选一：`Authorization: Bearer <令牌>`（两个令牌见下节），或 OAuth 2.1 授权码流程签发的 access_token（网页版 / 手机 App 聊天 AI 用，见「网页版 / 手机 App 聊天 AI 接入」一节） |
| 令牌来源 | Worker 机密 `API_TOKEN`（自动化用；本机副本在项目根目录 `.api-token`，gitignored）或 `MCP_TOKEN`（机主自设、给自己配置的 AI 用） |

注意：

- 主地址是自定义域名 `https://vault.040914.xyz`；原来的
  `https://personal-vault.kuixingxiao.workers.dev` 仍然可用（同一个
  Worker 的 workers.dev 地址），两边连的是同一份数据，任选其一。
  OAuth 元数据里的 issuer 会跟随你访问的域名返回，两个地址各自
  独立走登录流程、互不影响。
- **面板的登录 Cookie 对 `/mcp` 无效**，只认 Bearer 令牌或 OAuth
  access_token；没凭证或凭证错 → 401（响应带 `WWW-Authenticate`
  指向 OAuth 发现文档，支持 OAuth 的客户端会自动走登录流程）。
- `PANEL_PASSWORD`（面板密码）不要给任何 AI，它只是浏览器登录用的。
- 令牌只发给正在用的那个 AI；换 AI 时可以在 Cloudflare 里
  轮换对应机密，旧令牌立即失效。
- 工具背后的字段规则与 REST API 完全一致：账号没有密码字段、标签
  是分区分池的封闭词表、记忆来源是封闭词表，校验不过会把 API 的
  中文错误信息原样作为工具错误返回。

## 用户自己的令牌（MCP_TOKEN）

`/mcp` 和 `/api/*` 接受**同一组两个**令牌，任一通过即可：

- `API_TOKEN` —— 自动化令牌（面板 CLI、定时提醒在用），由 Muse
  生成和管理，机主手里没有文本，**不适合**拿去填其他 AI。
- `MCP_TOKEN` —— **机主自己的令牌**，专门给机主亲手在其他 AI 里
  配置接入时用。它对 `/mcp` 和 `/api/*` **都有效**——MCP 的
  24 个工具与 REST API 背后是同一套数据面，两个入口认同一令牌
  不多给任何权限；只会拼 HTTP 请求、不会说 MCP 的 AI 客户端也
  可以直接拿它按 `API.md` 调 REST 接口。轮换或删除它**不影响**
  面板自动化（CLI、晨间提醒、到点提醒都走 `API_TOKEN`）。

设置方法（机主本人操作，一次即可）：

1. 打开 Cloudflare 控制台 → Workers & Pages → `personal-vault`
   → Settings → Variables and Secrets，新增一个 **Secret**，
   名字填 `MCP_TOKEN`。
2. 值由机主自定：建议打开 Bitwarden 的密码生成器，生成一个
   **32 位以上的随机串**，先存进 Bitwarden（条目名如
   「personal-vault MCP 令牌」），再把同一个值粘进 Cloudflare
   的 Secret 输入框，保存并部署。
3. 之后在其他 AI 的连接器配置里，`Authorization` 就填
   `Bearer <MCP_TOKEN 的值>`（值从自己的 Bitwarden 里复制）；
   走 REST API 的客户端同样填这个请求头。
4. 想停用某个 AI：回 Cloudflare 改掉 `MCP_TOKEN` 的值（或删
   除它），旧值立刻失效；面板和自动化毫发无损。

## 网页版 / 手机 App 聊天 AI 接入（OAuth 登录）

claude.ai、ChatGPT 这类网页版和手机 App 的连接器界面**没有填
令牌的地方**，只认「跳转登录」：添加时填服务器地址，客户端自动
跳到仓库的登录页，机主输面板密码并点同意，它就连上了。为此服务
端实现了一套标准 OAuth 2.1 授权流程（PKCE S256、动态客户端
注册）：

| 端点 | 用途 |
|---|---|
| `GET /.well-known/oauth-protected-resource` | 资源元数据（指向本授权服务器） |
| `GET /.well-known/oauth-authorization-server` | 授权服务器元数据 |
| `POST /oauth/register` | 动态客户端注册（公共客户端，无 secret，强制 PKCE） |
| `GET/POST /oauth/authorize` | 登录页（只输面板密码）+ 同意页 |
| `POST /oauth/token` | 授权码换令牌 / refresh_token 轮换续期 |

令牌规则：

- **access_token** 有效期 1 小时，自包含签名（密钥由面板密码
  派生），服务端本地验签。
- **refresh_token** 长期有效、每次使用自动轮换（旧的立即作废；
  旧的被重复使用会吊销该应用的全部令牌）。
- 授权码和 refresh_token 在服务端**只存哈希**（`data/oauth.json`）。
- **修改面板密码 = 全部 OAuth 令牌立即失效**，所有 AI 需要重新
  登录一次——这也是「想断开某个 AI」的最彻底做法。
- 每个 AI **只需登录一次**：添加连接器时跳登录页输一次面板密码
  点同意，之后客户端靠 refresh_token 自动续期，日常使用不再打扰。

### 在 claude.ai（网页版 / 手机 App）里添加

1. 设置 → 连接器（Connectors）→「添加自定义连接器」。
2. 名称填 `personal-vault`，URL 填
   `https://vault.040914.xyz/mcp`，保存。
3. 它会自动跳到仓库的授权页：输入**面板密码**登录 → 看到同意页
   （会写明是哪个应用要接入）→ 点「同意接入」。
4. 自动跳回 claude.ai 即连上。之后正常聊天使唤它即可（「查我
   仓库里有多少账号」能答上来就是通了）。

### 在 ChatGPT（网页版 / 手机 App）里添加

1. 设置 → 应用与连接器（Apps & Connectors）→ 高级设置里打开
   「开发者模式」。
2. 回到连接器列表 → 新建连接器：名称 `personal-vault`，MCP
   服务器 URL 填上面的端点地址，身份验证选 OAuth（默认）。
3. 同样自动跳到仓库授权页：输面板密码 → 点「同意接入」→ 跳回
   即连上。

> 桌面版 / 编程类客户端（Claude Code、桌面版配置文件）继续用
> 下面的令牌方式即可，两条路互不影响。

## 写入规范（先读再写）

所有接入的 AI 按同一份《仓库写入规范》写记忆、建标签：记忆标题
格式、date 必填、长期/短期分法、标签命名、读取分层、删除语义都
以它为准。三个出口同源同文：

- MCP：`vault_guide` 工具（无参数，返回全文）；initialize 响应
  的 instructions 里有简版，接好后客户端一般会自动带上。
- REST：`GET /api/guide`。
- 仓库文件：根目录 `GUIDE.md`（由服务端同一份正文生成）。

## 工具清单（24 个）

| 工具 | 作用 |
|---|---|
| `vault_stats` | 总览：各分区总数、本周增减、待整理数量、最近动态 |
| `vault_guide` | 仓库写入规范全文（首次写入前先读） |
| `get_item` | 按 type + id 读单条全文（记忆/资源/账号/待办） |
| `list_memory` | 列记忆（可按 q / tag / source / level 过滤；按记忆的 `date` 从新到旧排；分层返回：long 全文、short 只给 excerpt 索引，`full=true` 才全给全文） |
| `list_resources` | 列资源（可按 q / tag 过滤） |
| `list_accounts` | 列账号目录（可按 q / tag 过滤） |
| `list_todos` | 列待办（`include_deleted` 可连已软删一起） |
| `search` | 全站搜索（四区一次查） |
| `add_memory` | 新增记忆（source 填 AI 自己的来源名；`date` 是记忆归属的那一天 YYYY-MM-DD，不传默认今天，与录入时间无关；`level` long 长期 / short 短期，不传默认 short） |
| `add_resource` | 新增资源 |
| `add_account` | 新增账号目录记录（无密码字段） |
| `add_todo` | 新增待办（due / remind_at 格式同 API 文档） |
| `update_memory` | 局部更新记忆（含改 `date`、`level`；created 不会被动） |
| `update_resource` | 局部更新资源 |
| `update_account` | 局部更新账号目录记录 |
| `update_todo` | 局部更新待办，含 `done` 完成/取消完成、`restore` 撤销软删 |
| `delete_item` | 按分区删一条（待办默认软删，`permanent` 才真删） |
| `list_tags` | 查标签池（标签必须已注册，缺了可用 `add_tag` 新建） |
| `add_tag` | 在某个分区的标签池里新建标签 |
| `rename_tag` | 标签改名（本区引用自动跟随） |
| `merge_tag` | 把一个标签合并进另一个（引用改写后删源标签） |
| `delete_tag` | 删标签（本区引用一并清掉） |
| `list_sources` | 查记忆来源词表 |
| `add_source` | 新建记忆来源 |

## 在 Claude 里添加

### Claude Code（命令行，最稳）

```bash
claude mcp add --transport http personal-vault \
  https://vault.040914.xyz/mcp \
  --header "Authorization: Bearer <API_TOKEN>"
```

### Claude 桌面版 / 其他读 mcpServers 配置的客户端

在 MCP 配置文件里加一段（把 `<API_TOKEN>` 换成真实令牌）：

```json
{
  "mcpServers": {
    "personal-vault": {
      "url": "https://vault.040914.xyz/mcp",
      "headers": { "Authorization": "Bearer <API_TOKEN>" }
    }
  }
}
```

### claude.ai 网页版（自定义连接器）

走 OAuth 登录流程，见上面「网页版 / 手机 App 聊天 AI 接入」一节：
设置 → 连接器 →「添加自定义连接器」，名称填 `personal-vault`，
URL 填端点地址，之后跳到仓库授权页输面板密码、点同意即可。

## 在 ChatGPT 里添加

桌面 / 编程类客户端：设置 → 连接器（Connectors）→ 打开「开发者
模式」→ 新建连接器：名称 `personal-vault`，MCP 服务器 URL 填
端点地址，身份验证选 API 密钥 / Bearer 令牌并填令牌（不同版本
界面选项略有差异）。网页版 / 手机 App 走 OAuth 登录流程，见
上面「网页版 / 手机 App 聊天 AI 接入」一节。

## 连通性自检（curl）

```bash
BASE=https://vault.040914.xyz
TOKEN=$(cat .api-token)   # 在项目根目录执行

# 握手
curl -s -X POST $BASE/mcp -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

# 工具列表
curl -s -X POST $BASE/mcp -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# 调一次总览
curl -s -X POST $BASE/mcp -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"vault_stats","arguments":{}}}'
```

OAuth 发现流程自检（不需要任何凭证）：

```bash
# 授权服务器元数据
curl -s $BASE/.well-known/oauth-authorization-server

# 资源元数据
curl -s $BASE/.well-known/oauth-protected-resource

# /mcp 无凭证应返回 401 且带 WWW-Authenticate 指向资源元数据
curl -s -D - -o /dev/null -X POST $BASE/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'
```
