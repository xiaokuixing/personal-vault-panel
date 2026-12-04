// The vault writing guide (仓库写入规范) — the SINGLE source of truth for
// how every AI client (大肥鱼 / 哦鲸鲸 / Claude / ...) must write to this
// vault: memory title format, the mandatory `date`, tag naming rules,
// long- vs short-term levels, read layering, delete semantics.
//
// The same text is served through three doors, all reading THIS module:
//   * MCP tool  vault_guide          (src/mcp.mjs)
//   * REST      GET /api/guide       (src/api.mjs)
//   * Repo file GUIDE.md             (generated from this module; a test
//                                     in server/mcp-test.mjs fails if the
//                                     file drifts from GUIDE_MD)
// Regenerate GUIDE.md after editing with:
//   node -e "import('./src/guide.mjs').then(async m => { const fs = await import('node:fs'); fs.writeFileSync('GUIDE.md', m.GUIDE_MD); })"
//
// Authoring constraint: GUIDE_MD lives in a template literal, so the
// text must not contain backticks or a dollar sign followed by a brace.

export const GUIDE_MD = `# personal-vault 仓库写入规范

所有接入本仓库的 AI（大肥鱼、哦鲸鲸、Claude 等）写入前先读本规范，
按同一标准执行。本规范全文只有一个版本：MCP 的 vault_guide 工具、
REST 的 GET /api/guide、仓库根目录的 GUIDE.md，三处是同一份正文。

## 总则

1. 写之前先查重：先用 search 或对应的 list 查一遍，同一件事已经有
   条目就更新它，不要重复新建。
2. 改之前先读原文：先 list / get_item 读到现值，确认 id 和现有字段
   再改；更新时只传要改的字段，不要凭记忆拼一份全量覆盖。
3. 绝不写入任何密码、令牌、密钥、恢复码。本仓库只存非敏感信息，
   密码只在 Bitwarden 里。
4. 标签和来源是封闭词表：只能用注册表里已有的名字。没有合适的，
   先新建（标签用 add_tag、来源用 add_source）再写内容；未注册的
   名字会被服务器拒绝（400）。

## 记忆（memory）

- 标题格式：YYYY-MM-DD · 一句话标题。日期在最前，中间是空格、
  间隔号、空格，后面一句话说清这条记的是什么事。
- 标题里的日期必须与 date 字段完全一致。
- date 必填：记哪一天的事就填哪一天。补记旧事就填旧事的日期，
  不要填录入当天。只有「当天记当天的事」才可以省略，省略时服务
  器默认填今天。
- source 必填：填自己在来源注册表里的名字（如 大肥鱼、哦鲸鲸、
  Claude）；没注册先 add_source 再写。
- level 必填意识：长期记忆填 long，短期记忆填 short，不填默认
  short。分法见下一节。
- 正文：分条记录，只记事实和结论。不要整段粘贴聊天原文、网页原
  文等大段材料；需要引用时摘关键句并注明出处。
- 标签：只从记忆池里选，没有合适的先在记忆池建（见「标签命名」）。

## 长期与短期

判断标准只有一句：这条信息三个月后还成立吗？

- 还成立 → 长期（long）：持久事实、个人偏好、已经做出的决定、
  长期约定、长期目标。
- 只是当天发生的事 → 短期（short）：日记、当天进展、一次性事件。
- 日记里沉淀出长期结论时，另写一条长期记忆提炼结论，不要把整
  篇日记改成长期。

## 读取建议

- 接入后先读长期记忆：list_memory 传 level=long，全文读。长期记
  忆数量少、条条是结论，先把这部分装进上下文。
- 短期记忆不要默认全文拉取：先用 list_memory 看索引（默认返回
  excerpt 摘要，含标题、日期、标签、来源），或用 search 按关键词
  定位；找到目标后用 get_item 读单条全文。需要批量全文时才给
  list_memory 传 full=true。

## 标签命名

- 先查后建：建新标签前先 list_tags 看本区池里有没有现成的，有近
  义的就用现成的，不要另起一个。
- 用中文短词，约 2 到 6 个字，说清类别即可（如 日记、工作、偏好）。
- 禁止同义词另建：已有「日记」就不要再建「日志」「记录」。
- 不带空格和符号，不自创英文缩写词。
- 标签分区分池：记忆池、资源池、账号池、待办池互不相通。给哪一
  区的内容打标签，就只能用哪一区的池；找不到合适的，只在那个区
  的池里新建。

## 待办（todos）

- 标题一句话说清要做的事。
- due 是截止日期（YYYY-MM-DD）；remind_at 是提醒时间
  （YYYY-MM-DDTHH:mm，本地时间）。
- 想要谷歌日历提醒，必须给 due 或 remind_at（至少一个）：同步任
  务每 15 分钟按这两个字段在谷歌日历里建日程，两样都没有就不会
  有日历提醒。
- 周期性待办目前没有原生支持：在标题里注明周期（如「每三天 ·
  换滤芯」），按最近一次的时间建单条。
- 删除是软删除：进「已删除」栏，可恢复；确认要彻底删才用
  permanent。

## 账号（accounts）

- 只记目录信息：站点名 name、登录地址 login_url、分类 category、
  用户名提示 username_hint（非敏感，如邮箱尾号）、备注 note、标签。
- 绝不写密码、令牌、恢复码：字段里没有这些位置，备注里也不许写。
  密码只在 Bitwarden。

## 资源（resources）

- 一条资源 = 标题 + 链接 + 一句说明：正文里把链接放清楚，再用
  一句话说清这是什么、什么时候用得上。

## 删除语义汇总

- 待办：软删除，可恢复；permanent=true 才是真删。
- 记忆 / 资源 / 账号：删除即真删，不可恢复，删之前务必确认 id
  和标题无误。
`;

// Short form handed to MCP clients in the initialize result: enough to
// behave correctly on the first write, plus the pointer to the full
// text. Kept in this module so the short and long forms live together.
export const GUIDE_INSTRUCTIONS = [
  'personal-vault 个人仓库：账号目录（无密码）、记忆、资源、待办。',
  '写入规范简版：记忆标题用「YYYY-MM-DD · 一句话标题」，标题日期与 date 字段一致，date 记哪天填哪天；',
  'source 填自己在注册表里的名字；长期成立的信息 level=long，当天日记 level=short；',
  '标签和来源是封闭词表，写前先用 list_tags / list_sources 查，没有合适的可用 add_tag / add_source 新建；',
  '短期记忆默认只返回摘要索引，读全文用 get_item；绝不写入密码/令牌/密钥（只进 Bitwarden）。',
  '首次写入前先调用 vault_guide 工具读规范全文。',
].join('');
