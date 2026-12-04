# 公开镜像说明

> 这是个人数据仓库面板（personal-vault）的**代码公开镜像**，仅包含代码与文档，**不含任何用户数据**。实际运行数据（记忆、资源、账号目录、待办）存储在私有仓库中，不在此仓库内。本镜像的用途是方便 AI 与开发者审阅代码。

# personal-vault — 个人资料库面板

一个统一网页面板，把四类东西放在一个入口里浏览、搜索、编辑：

| 区 | 存什么 | 本体在哪 |
|---|---|---|
| 仪表盘 | 总数统计（本周增减）、待整理提醒、待办备忘、自动化任务、最近动态、全局搜索 | 由下面四类数据汇总 |
| AI 记忆 | AI 长期记忆、个人档案、偏好（带**来源**字段：哪个 AI 产生的） | Markdown 文件 `data/memory/*.md` |
| 资源 | 收集的文本类免费资源 | Markdown 文件 `data/resources/*.md` |
| 账号目录 | 网站名、分类、登录地址等**非敏感**信息 | `data/accounts/index.json` |
| 待办备忘 | 要做的事，可带到期日期、提醒时间、备注 | `data/todos.json` |

**密码和密钥永远不进这个系统**：它们存 Bitwarden。账号目录里每条只有
「去登录」（打开网站登录页，靠 Bitwarden 扩展自动填充）和
「看密码」（跳 Bitwarden 网页保险库搜索）两个按钮。

> 当前状态：**已部署**到 Cloudflare Workers，主地址是自定义域名
> https://vault.040914.xyz（原 workers.dev 地址
> https://personal-vault.kuixingxiao.workers.dev 仍可用），线上存储已接
> **GitHub 私有仓库**（`xiaokuixing/personal-vault` 的 `data/` 目录，
> 见下面「存储模式」），面板里的每次保存都会变成仓库里的一次提交，
> 数据真正持久。本地 `data/` 是同一套布局的开发副本，里面是明确标注
> 的示例占位。

## 关键设计

- **标签是封闭词表，而且按区分池**：`data/tags.json` 的结构是
  `{memory: [], resources: [], accounts: [], todos: []}`，每个区有自己的
  标签池。内容表单里只能**点选**本区的已有标签（带过滤框，只过滤不
  创建），不许自由输入；用别区的标签保存会直接被拒（400）。同名标签在
  不同区互不影响（改名/合并/删除只作用于本区）。新建/改名/合并/删除
  标签只在设置页做（先选区），改名和合并会自动改写本区引用它的条目，
  从根上防标签越用越多、出现重复。todos 池初始只有「重要」「一般」。
- **记忆来源同理**：来源名单在 `data/sources.json`（预置 GPT、Gemini、
  Claude、Muse、手动录入），记忆表单里单选点选，列表可按来源筛选。
- **活动日志**：`data/activity.json` 追加记录每次新增/修改/删除，
  仪表盘的「本周 +n / −m」和「最近动态」都读它。
- **侧边栏手风琴**：AI 记忆 / 资源 / 账号目录可展开，子项是该区在用的
  标签，点子项即按标签筛选；「设置」固定在侧栏最底部，与内容导航分开，
  布局切换、标签管理、来源管理都在设置页里。
- **自动化任务只是展示镜像**：`data/automations.json` + 只读接口
  `GET /api/automations`，在仪表盘与待办并排展示。真源是 Muse 的调度
  系统，面板里不能增删改；由主代理在开通/变更自动化时同步更新这个文件。
- **待办是软删除**：条目带 `deleted_at` 字段（null = 未删）。普通删除只
  盖时间戳，条目进面板待办区底部的「已删除」组（默认折叠），可一键恢复；
  在已删除组里「彻底删除」才真删。`GET /api/todos` 默认不返回已删除
  条目（晨间/到点提醒等消费者天然不受影响），面板带
  `?include_deleted=1` 拉全量自己分拣；统计口径（总数/未完成/待整理）
  一律不计已删除。活动日志把三种动作分开记：`soft_delete` /
  `restore` / `destroy`。
- **网站与来源图标**：账号条目按 `login_url` 自动配图标——知名品牌用
  Tabler 自带品牌图标 + 品牌色（`ti-brand-*`），其余**任意域名**都走
  Google favicon 服务（`s2/favicons?domain=<域名>&sz=128`）取该站自己的
  favicon；服务取不到、或只返回 16×16 通用地球图（即该站没有自己的
  favicon）时，降级为站点名首字头像，永远不会出现裂图。记忆来源徽章
  同理：GPT 用 Tabler 的 OpenAI 图标，Gemini / Claude 没有对应的
  Tabler 品牌图标，用各自官网的 favicon，失败降级为字形图标。
- **面板 logo**：`public/logo.svg` 为自制 SVG（Tabler 蓝渐变圆角方 +
  白色钥匙孔），用作 favicon（另有 `favicon-32.png` /
  `apple-touch-icon.png` 两个 PNG 兜底，由同一图样栅格化生成）和
  侧边栏 / 顶栏的品牌标志。

## 结构

```
personal-vault/
├── public/               # 面板页面（Tabler 皮肤，见下面「样式与布局」）
│   ├── index.html        # 仪表盘 / 分区 / 设置三视图 + 手风琴侧栏 + 顶部栏
│   ├── app.js            # 前端逻辑（原生 JS，无框架）+ 布局切换
│   ├── style.css         # Tabler 之上的少量自定义（含移动端规则）
│   └── logo.svg / favicon-32.png / apple-touch-icon.png  # 自制面板 logo 与 favicon
├── src/
│   ├── worker.js         # Cloudflare Worker 入口（生产版，选存储：有 GITHUB_TOKEN 用 GitHub，否则内存兜底）
│   ├── github-storage.mjs # GitHub Contents API 存储适配器（生产存储）
│   ├── api.mjs           # 本地与 Worker 共用的 REST API 处理器
│   └── lib.mjs           # 共用：frontmatter、注册表校验、待办/统计
├── server/
│   ├── dev.mjs           # 本地开发服务器（Node 原生，无依赖）：同款 API + 本地文件存储
│   ├── smoke-test.mjs    # API 自测脚本（43 项，含分池标签/待办含软删除/统计/自动化）
│   └── github-storage-test.mjs # GitHub 适配器离线自测（mock fetch，29 项）
├── data/                 # 本地数据（以后切换为 GitHub 私有仓库中的同名目录）
│   ├── memory/*.md  resources/*.md
│   ├── accounts/index.json
│   ├── tags.json  sources.json  todos.json  activity.json  automations.json
├── tools/
│   └── vault.mjs         # AI/脚本操作数据的薄封装 CLI（见「AI 操作」一节）
├── API.md                # REST API 完整文档（AI 操作手册）
├── wrangler.toml         # CF 部署配置（里面没有任何密钥）
└── package.json
```

## 数据格式

Markdown 文件带 frontmatter（记忆多一个 `source`）：

```markdown
---
title: 标题
tags: 标签1, 标签2
source: GPT
created: 2026-12-03T00:00:00.000Z
updated: 2026-12-03T00:00:00.000Z
---
正文（Markdown）
```

账号目录条目字段：`name / category / login_url / username_hint / note / tags`
（`username_hint` 只放非敏感提示，**禁止**放密码、Token、恢复码）。

待办条目字段：`title / due（YYYY-MM-DD，可空）/ remind_at
（YYYY-MM-DDTHH:mm 本地时间，可空）/ note / done / tags / done_at`。
仪表盘里待办是任务清单式行布局（左勾选框、中间标题、右边日期/时间/
倒计时）。**倒计时规则**（前端按本地时间在渲染时计算）：目标时刻 =
有 `remind_at` 用它，否则用 `due` 当天 23:59；两者都没有就不显示。
未到：>1 天显示「还剩 X 天」，≤1 天且 >1 小时「还剩 X 小时」，≤1 小时
「还剩 X 分钟」；`due` 是今天且没设具体时间显示「今天到期」。已过且
未完成显示「已逾期 X 天/小时/分钟」。取整一律向下取整、最小显示 1 个
单位。配色：常态灰、24 小时内橙、已逾期红；已完成的待办不显示倒计时。

自动化条目字段：`id / name / desc / schedule_text / status`
（`active` 运行中 / `planned` 计划中 / `paused` 已暂停），只读展示。

## API

```
GET    /api/health
GET    /api/stats                       仪表盘统计（总数/本周增减/待整理/最近动态）
GET    /api/search?q=                   跨区搜索
GET    /api/items/memory|resources?q=&tag=&source=
GET    /api/items/:type/:id
POST   /api/items/:type                 {title, tags[], body, source?}
PUT    /api/items/:type/:id
DELETE /api/items/:type/:id
GET    /api/accounts?q=&tag=
POST   /api/accounts                    {name, category, login_url, username_hint, note, tags[]}
PUT    /api/accounts/:id
DELETE /api/accounts/:id
GET    /api/tags                        {sections: {memory: [{name, count}], resources: [...], accounts: [...], todos: [...]}}
GET    /api/tags?section=X              {section, tags: [{name, count}]}（X = memory|resources|accounts|todos）
POST   /api/tags                        {section, name} 在该区池里新建（规范化查重，同名/近名 400）
PUT    /api/tags/:name?section=X        {name} 改名，自动改写本区引用
POST   /api/tags/:name/merge?section=X  {into} 合并到本区另一标签，自动改写引用
DELETE /api/tags/:name?section=X        删除并清掉本区所有引用，返回 affected
GET    /api/automations                 只读：自动化任务展示镜像 [{id, name, desc, schedule_text, status}]
GET    /api/sources                     [{name, count}]
POST   /api/sources                     {name}
PUT    /api/sources/:name               {name} 改名，自动改写记忆
GET    /api/todos                       默认只返回未删除的；?include_deleted=1 连已删除一起返回
POST   /api/todos                       {title, due?, remind_at?, note?, tags[]}（新条目 deleted_at 为 null）
PUT    /api/todos/:id
POST   /api/todos/:id/toggle            切换完成状态
POST   /api/todos/:id/restore           恢复软删除（清掉 deleted_at），返回条目
DELETE /api/todos/:id                   软删除：盖 deleted_at 时间戳，返回条目
DELETE /api/todos/:id?permanent=1       彻底删除（真删记录）；对已软删条目再发一次普通 DELETE 也是真删
```

条目保存时 tags 必须全部在本区的标签池里，未注册（或用了别区的标签）
返回 400；remind_at 格式或日期时间不合法返回 400。所有写操作都会记
一笔活动日志。

## AI 操作

AI 不需要打开网页、也不需要碰 GitHub，直接调 API 即可读写全部数据：

- **完整接口文档**：[API.md](API.md)——端点、字段、标签/来源封闭词表
  规则、软删除语义、curl 示例，以 `src/api.mjs` 实现为准。
- **薄封装 CLI**：`tools/vault.mjs`（Node ≥ 18，无依赖），常用操作
  一条命令：`stats`、`list memory|resources|accounts|todos`、
  `add-memory / add-resource / add-account / add-todo`、`done <id>`、
  `del <id> [--permanent]`、`tags [section]`。默认打线上地址，
  `VAULT_BASE=http://localhost:8787` 切本地 dev。用法见 API.md 文末。

## 样式与布局

皮肤用 **Tabler**（`@tabler/core` **1.8.0** + **Tabler Icons** webfont，
均为 jsDelivr CDN，在 `index.html` 里引用，无构建步骤；全站图标只用
Tabler Icons，不引入其它图标库）。`public/style.css` 只放 Tabler 之外
的少量自定义。CDN 不可达时 `app.js` 会检测到 Tabler 的 CSS 变量缺失，
给 `<html>` 加 `tabler-missing` 类，兜底规则保证页面结构不崩、功能可用。

**布局可随时切换**（只在设置页里，点选立即生效，存 `localStorage`
的 `pv-layout`，刷新不丢；`<head>` 内联脚本在首屏前先应用已保存的
布局，避免闪烁）：

| 选项 | 取值 | 实现 |
|---|---|---|
| 导航 | 垂直（默认）/ 顶部 | 两套 nav 并排放在 `index.html` 里，靠 Tabler 原生的 `<html data-bs-navbar-position="vertical\|horizontal">` 显隐。顶部布局下手风琴降级为普通分区链接，筛选用内容区上方的标签 chip 行 |
| 宽度 | 流体（默认）/ 定宽 | 内容容器带 `.width-slot`（叠加 `container-fluid`）；定宽时 `style.css` 按 `container-xl` 的断点加 `max-width`（1200px→1140px、1400px→1320px）并居中 |
| 主题 | 浅色（默认）/ 深色 | Tabler/Bootstrap 的 `<html data-bs-theme="light\|dark">` |

**移动端**：断点覆盖手机 360–430px、平板 768px、桌面 1200px+。
统计卡用 `col-6 col-lg-3` 栅格堆叠；标签/来源 chip 行横向可滚不溢出；
侧栏在手机上走 Tabler 折叠抽屉；设置与编辑表单窄屏单列；日期/时间
输入有 `min-width: 0` 防撑破，窄屏输入字号 16px 防 iOS 聚焦缩放。

## 本地运行

需要 Node ≥ 18，无需安装任何依赖：

```bash
cd ~/workspace/personal-vault
npm run dev          # 打开 http://localhost:8787
npm run test:api     # 自测：起服务并跑完 34 项检查（结束时自动恢复 data/）
npm run test:github  # 自测：GitHub 适配器离线测试（mock fetch，22 项，不联网）
```

存储适配层在 `server/dev.mjs` 的 `storage` 对象里，是唯一碰文件系统
的地方；Worker 版暴露同一套接口（见下面「存储模式」）。

## 存储模式

| 环境 | 适配器 | 数据在哪 |
|---|---|---|
| 本地 `npm run dev` | `server/dev.mjs` 本地文件 | 本机 `data/` 目录 |
| 线上 Worker（有 `GITHUB_TOKEN` 机密） | `src/github-storage.mjs` | GitHub 私有仓库 `xiaokuixing/personal-vault` 的 `data/` 目录 |
| 线上 Worker（缺机密，兜底） | `src/worker.js` 内存占位 | 内存，重启即失——只为让 health 能报错用 |

GitHub 适配器要点：

- 数据布局与本地 `data/` 完全一致：`data/memory/*.md`、
  `data/resources/*.md`、`data/accounts/index.json`、`data/tags.json`、
  `data/sources.json`、`data/todos.json`、`data/activity.json`、
  `data/automations.json`。仓库里还没有的文件读作空集合，第一次保存
  时自动创建（仓库为空也能正常开机）。
- 读走 Contents API（base64 解码）。**并发模型（单用户、顺序写安全）**：
  `data/` 下的 JSON 槽位文件（tags/sources/todos/accounts/activity/
  automations）**读不走缓存**——API 层对它们做整文件 read-modify-write，
  缓存的旧内容写回会冲掉别的请求刚写的数据，所以每次读都直查 GitHub；
  写/删之前也一律重新 GET 取最新 sha，遇 409/422 重新取最新内容与
  sha 后按调用方内容重试（单用户场景接受后写者胜）。只有 `.md` 条目
  文件保留 10 秒内存读缓存。commit message 形如 `panel: update todos`。
- 令牌是只限该仓库 Contents 读写的细粒度 PAT，只以 Worker 机密
  `GITHUB_TOKEN` 形式存在，绝不出现在代码、配置或页面里。
- `GET /api/health` 带只读诊断字段：`storage`（`github` / `memory` /
  `local-files`）、`github_token_present`（布尔，**只有真假、没有值**）、
  `github_repo`（`xiaokuixing/personal-vault`）。部署后先看这个接口
  确认存储模式对不对。

## 后续步骤

1. ~~选定页面模板/样式~~ **已完成**：Tabler 流体垂直布局（可切换）。
2. ~~部署预览版~~ **已完成**：经 Cloudflare API 部署为 Worker
   `personal-vault`（部署方法见 custom.cloudflare 连接器文档）。
3. ~~实现 GitHub 存储~~ **已完成**：`src/github-storage.mjs` 用 GitHub
   Contents API 读写私有仓库 `xiaokuixing/personal-vault` 的 `data/`
   目录（布局与本地一致）；细粒度 Token 只通过 Worker 机密
   `GITHUB_TOKEN` 注入。线上 health 已验证 `storage: "github"`。
4. **守门（代码已就绪，待部署）**：原计划用 Cloudflare Access 只放行
   机主本人，但改 Access 策略要先绑卡激活 Zero Trust，机主没卡，遂改
   为 **Worker 自带密码门**（`src/worker.js`）：网页走 `/login` 登录页
   + `PANEL_PASSWORD` 机密 + HMAC 会话 Cookie（30 天）；API 走
   `API_TOKEN` 机密的 Bearer 令牌（自动化/CLI 用，本机副本在
   `.api-token`，已 gitignore）；机密缺失时一律 503 fail closed。
   细节见 API.md「认证」一节。部署后把先前临时开启的 Cloudflare
   Access 关掉，避免双重门。
5. **填内容**（存储接好后另行进行）：注册 Bitwarden → 批量导入密码 →
   账号目录改为从 Bitwarden 非敏感信息自动生成 → 记忆/资源逐条迁入。

## 安全红线

- 本仓库/面板的任何文件里都不许出现真实密码、Token、私钥。
- 示例数据一律带 `example: true` 标注，正式填入时删除。
- 不要把这个项目推到任何公开仓库。
