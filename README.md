# 玻尔Bohrium（dsh-content-Bohrium）

> **非官方插件 · Unofficial plugin**
> 本项目是社区第三方插件，与玻尔Bohrium（Bohrium，深势科技）、SciX、DeepSeek（深度求索）官方均无关联，
> 未获其授权、认可或背书。插件通过本机已有的玻尔Bohrium 登录态调用官方网页会话接口读取额度、调用模型，
> 相关接口随时可能变更或失效；请自行评估账号与额度风险。

把本机已登录的 **玻尔Bohrium 账号**接进 DeepSeek Harness (DSH)：
注册 provider `codingplan`（显示名「玻尔Bohrium」），默认通过 **www.bohrium.com 网页会话**（`sb-cloud`）调用模型并消耗账号光子，
并在 **设置 → 玻尔Bohrium** 提供可视化面板；模型选择器旁显示光子余额（点击弹出账号余额面板），
每条回复的「用量」旁显示本轮消耗的光子；模型选择器里显示官方的消耗倍率。

<img src="assets/icon.png" alt="Bohrium" width="96">

## 登录与账号池

登录态按账号池管理（`accounts`，持久化在 `$DSH_HOME/dsh-connect-coding-plan.json`（设置文件名保持不变，兼容已有账号池与逐模型设置））：

- **本地桌面端优先**：启动时自动读取 SciX 桌面端 WebView 里已登录的 Bohrium token
  （`scix-auth:prod` JWT），作为账号加入池中。
- **网页扫码登录**：面板里「网页扫码登录 / 添加账号」弹出内嵌的
  `https://platform.bohrium.com/login`（玻尔Bohrium App 扫码），平台 `postMessage` 回来的 token
  经 `overview` 校验后作为账号加入池中；同一用户重复登录只更新 token 与有效期。
- 每个账号显示 **用户名**（`玻尔Bohrium 用户 <userId>`）、**登录有效期**（JWT `exp`）、来源。
- **多账号切换**：账号列表的单选按钮切换当前账号；Key 按账号分别 reveal 与缓存。
- **账号池自动换号**（`autoSwitchAccounts`，默认开）：
  - reveal Key / 列模型失败时自动尝试池中下一个账号，成功的账号成为当前账号；
  - 流式调用时先缓冲事件，若在产生任何输出前以错误 finish 失败（额度不足/限流/凭据失效/上游错误），
    自动换下一个账号重试；已经输出后不再换号。每个账号最多试一次。
- **删除账号**：逐账号「删除」，或「退出登录」清空全部账号与保存的 token；删除后
  模型目录清空、模型选择器里的 provider（玻尔Bohrium 分组）同步消失，调用被拒绝；
  重新点「网页扫码登录」扫码即可恢复。
- 退出后若本机 SciX 仍登录着，可点「使用本机 SciX 桌面端登录」恢复。

## 逐模型设置

面板「可用模型」每行：

- **启用勾选**：取消勾选后从 provider 的 `listModels` 移除（模型选择器立即刷新、不再可选），
  直接调用也被 adapter 拒绝；写入 `disabledModelIds`。
- **图片输入**（仅声明支持图片的模型；网页会话模式的图片能力直接取官方模型目录的 `input`）：
  取消勾选把该模型 `input` 收窄为 `["text"]`，图片会在发送前被拦截；写入 `modelSettings.<id>.images = false`。
  当前官方目录里 DeepSeek V4.1 Flash 1214 / V4 Pro 是纯文本；Kimi K3、Kimi K3.1 Pro、GLM-5.3-Flash、GLM-5.4、Qwen4-Max 支持图片。
- **默认推理**：模型支持 `low` 时默认选 `low`（没配过就按 low 生效，网页会话更快）；可选 `跟随模型默认`（存 `auto`，用上游默认）或该模型支持的档位之一（`low/high/max` 等）；
  未显式指定 effort 的请求会自动带上这个档位；写入 `modelSettings.<id>.defaultReasoningEffort`。
- 每次修改都写回设置文件，并广播 `llm/adapters-updated` 让打开的模型选择器刷新目录，不需要刷新页面。
- 支持图片的模型按 DSH 标准预算（20 MiB 请求体 / 4 MiB 像素 / 1 MiB 单图）发送图片；修复此前因 profile 缺少图片预算而报 `Image request width must be a positive integer.` 的问题。
- 模型调用错误统一中文化（凭据失效、额度不足、限流、超时、网络失败、上下文超限、图片尺寸无效等），设置页与对话里的报错都显示中文。

## 网页会话调用（默认，消耗光子）

`webSession` 默认开启：不再向 API Key 网关发模型请求，而是用网页登录 token 走官方网页 Agent 会话，按账号光子扣费。

- 发起：`POST https://sb-cloud.bohrium.com/api/v1/chat`
  - Header：`Authorization: Bearer <网页登录 token>`、`Idempotency-Key: <每次请求随机 UUID>`
  - Body：`{ sessionId, agentId: "default", text, modelSelectionOptionId, reasoningEffort?, fileIds?, fileAttachments? }`
- 接收：`GET /api/v1/chat/stream?workflowId=<id>`（`Accept: text/event-stream`）
  - 把 `reasoning-delta` / `text-delta` 转成 DSH 的 reasoning / text 块；
  - 从 `span-end` 汇总 token 用量（缺失时回退读 `GET /api/v1/workflows/{id}/tasks`）；
  - `done` 事件结束回复，失败/取消/过期映射为中文错误或 aborted。
- 会话复用：同一 DSH 会话按 `options.sessionId` 复用官方网页会话；后续轮次只发新增的用户文本/图片（不再重发 DSH 系统提示和全量历史）。
  如果 DSH 历史被编辑/回退、发生错误或插件进程重启，就自动回退到新官方会话 + 全量发送。标题生成/上下文压缩（`purpose` 非空）始终使用独立会话。
- 图片输入（按官方模型能力）：
  - DSH 的 `image` 块通过附件服务按 pi-ai 同一套尺寸/字节预算读取，依次
    `POST /api/v1/sessions/{sessionId}/files`（JSON：`id/name/mediaType/sizeBytes/sha256`）→
    `PUT /api/v1/sessions/{sessionId}/files/{id}/content`（原始图片字节）；
  - 聊天请求带 `fileIds: ["sandbox:/bohr-workspace/session-files/<sessionId>/<name>"]` 和
    `fileAttachments: [{ id, filename, kind:"sandbox", fileCategory:"image", data:{ path, sessionId }, path, sourceId }]`；
  - 上传文件按官方会话缓存，同一会话里重复引用不会重复上传；图片文件名由 DSH 附件名生成，重名时官方服务端自动加 `(1)` 后缀；
  - 官方网页 Agent 需要先用它自己的 `Read` 工具读取附件图片再回答，所以带图首轮会明显慢于纯文本（实测约 15 秒，图片轮 19.8K token / 1.06 光子，纯文本追问约 3.5 秒 / 0.24 光子）；
  - DeepSeek V4.1 Flash 1214 / V4 Pro 官方目录为纯文本，不能发图；要发图请选 Kimi K3、Kimi K3.1 Pro、GLM-5.3-Flash、GLM-5.4 或 Qwen4-Max。模型选择器/设置页会按官方 `input` 显示「不支持图片」或图片开关。
- 提速默认值：
  - `webSessionDirectAnswer: true`（默认）：纯文本请求前加「直接基于你自己的知识回答，不要调用搜索/代码/文件或其他工具」的指令；
    带图请求改用「请基于随附图片回答；允许读取随附图片文件，但不要调用搜索、代码或其他工具」的指令（否则网页 Agent 会因禁止读文件而看不到图）。
    这两种指令都是为了避开官方网页 Agent 自己跑搜索/工具造成几十秒的长尾；关闭后允许网页 Agent 使用它自己的服务端工具。
  - 默认推理强度为 `low`（逐模型设置里仍可改成 `high`/`max`/`auto`），短回复一般从 high 的 8 秒左右降到 3 秒左右。
  - 标题生成/压缩等辅助调用也走同一传输，但不复用对话会话。
- 模型目录：直接读官方模型目录 `GET /api/v1/models?tag=shrimp-brain-v2` 的 7 个可见对话模型
  （DeepSeek V4.1 Flash 1214、DeepSeek V4 Pro、Kimi K3、Kimi K3.1 Pro、GLM-5.3-Flash、GLM-5.4、Qwen4-Max），
  不再依赖 API Key 网关列模型。模型 id 保持原有映射（`dsflash-high` → `deepseek-v4.1-flash-1214` 等）。
- 账号池：每次调用使用当前账号的网页 token；在产生任何可见输出前失败（401/403、额度不足、网络错误等）时
  自动换池中下一个账号重试，已输出后不再换号。
- 限制：图片输入按官方模型能力开放（DeepSeek V4.1 Flash 1214 / V4 Pro 官方目录为纯文本）；
  DSH 工具（文件编辑、终端等）不会传给网页 Agent——网页 Agent 使用的是它自己的系统提示、技能和服务端工具。
- 设置 `webSession: false` 可回到旧的 API Key 网关模式（`open.bohrium.com/openapi/model-gateway/v1`，OpenAI Chat Completions）。

## 模型选择器旁的余额读数

- 当当前会话选中的模型属于本插件（provider `codingplan` / 分组「玻尔Bohrium」）时，输入框的
  模型选择器左侧显示一行余额读数，形如 **玻尔光子 · 20,556**（与 workbuddy 插件的读数位置一致，
  通过 `conversation.input.right` 槽位注册）。
- 读数每 60 秒刷新一次，鼠标悬停显示光子数与账户余额；未登录时显示「玻尔光子 · 未登录」。
- 订阅当前会话的模型选择，只有使用玻尔Bohrium 模型时才出现；默认模型 Provider 由模型目录决定，
  新会话未手动选模型时也会正确显示。
- 读取 `GET /plugins/dsh-content-Bohrium/balance`：短缓存地查询当前账号的 portal `overview`，
  只返回光子/余额等公开字段，不返回 token 或完整 Key；切换/增删账号后缓存立即失效。

## 余额弹出面板

- 点击模型选择器旁的「玻尔光子 · N」读数，弹出账号面板（`div[role="dialog"]`）：
  - 标题「玻尔Bohrium 光子」；
  - 账号表：每行显示账号名、账号 ID、当前账号的「当前选用」、该项光子余额；
  - 右上角「⟳ 刷新」强制重新读取账号池所有账号的 portal `overview`；
  - 右上角「⚙ 设置」直接打开 **设置 → 玻尔Bohrium**；
  - 底部显示「最近刷新 HH:MM」；
  - 点击非当前账号的行可切换当前账号（调用 `account/switch`），切换后自动刷新账号余额。
- 数据来自 `GET/POST /plugins/dsh-content-Bohrium/balance/accounts`：按账号池逐个查 `overview`，
  POST 强制刷新并覆盖 15 秒缓存；只返回脱敏字段。

## 模型选择器倍率与标签

- 模型选择器的每个模型行显示 `· x<倍率>`，**倍率直接取玻尔Bohrium 官方 Agent 模型目录的
  `usageMultiplier`**（`https://sb-cloud.bohrium.com/api/v1/models?tag=shrimp-brain-v2`，
  用当前账号的 Bearer token 请求，缓存 10 分钟），和官方 App 的「消耗速度」一致：
  DeepSeek V4.1 Flash 1214 为 0.11x、DeepSeek V4 Pro 为 0.5x、GLM-5.3-Flash 为 0.27x、
  GLM-5.4 为 2.48x、Qwen4-Max 为 1.26x、Kimi K3 / Kimi K3.1 Pro 为 2.0x。
- 网页会话模式的模型目录就是官方目录里的 7 个可见模型；DeepSeek V4.1 Flash 1017、Step-5 等不在官方目录里的模型不再列出；
  插件**不再**用门户价格自行折算倍率，避免和官方数字对不上。
- 官方目录 id 与门户 id 不同时按别名/名称映射：`dsflash-high` → `deepseek-v4.1-flash-1214`、
  `dspro-high` → `deepseek-v4-pro-0813`、`glm-5.3f` → `glm-5.3-flash`；其余按 id 或显示名匹配。
- 鼠标悬停仍显示门户的输入/输出/缓存读单价与档位数（来自 `portal-api/models`，仅作参考价目）。
- 标签（彩色胶囊）来自官方目录的 `presentation.badge`（如 `上新 · 限时折扣`、`限时折扣`）以及门户实际给出的字段；
  官方当前没有给夜间折扣或订阅优先的标记，插件不会按时间或猜测补造。
- 模型标签使用宿主的 `conversation.input.model.label` 单槽位（priority `-110`，比 WorkBuddy 的 `-105` 更靠前）。
  对非玻尔Bohrium 模型，会把渲染转交给原本胜出的标签组件（如 WorkBuddy），因此 WorkBuddy 的倍率/促销标签仍然正常显示。
- 数据接口：`GET /plugins/dsh-content-Bohrium/models/meta`；`official` 字段会返回官方目录的加载状态、错误与来源 URL。

## 本轮光子消耗

- 每条助手回复底栏的「用量 N tok」旁边显示 **玻尔Bohrium · 本轮消耗 X 光子**（通过
  `conversation.chat.assistant-actions` 槽位注册，和 workbuddy 的「本轮消耗 N 积分」同一位置）。
- 计算方式：adapter 在每次模型调用的 `usage` 事件上补 `bohriumPhotons` / `bohriumCostCny`，
  按玻尔Bohrium 门户模型价目（`GET /portal-api/models`，元 / 百万 token；支持
  `min_input_tokens` / `max_input_tokens` 分段档位）分别计算未缓存输入、缓存读、缓存写和输出，
  再按 1 元 = 100 光子折算。与门户「调用明细」的 `amount` 对齐（amount × 100 = 光子）。
- 网页会话模式：token 用量取自官方 SSE 的 `span-end` 事件（缺失时回退 `GET /api/v1/workflows/{id}/tasks`），
  `inputTokens` 是含缓存的总输入，先减去 `cacheReadTokens` / `cacheWriteTokens` 得到未缓存输入，再按同一价目公式折算光子。
- 同一次回复里的多个模型步骤会按 turn 汇总；请求中断或拿不到价格时，该轮不显示或标注
  「本轮已报」，不会猜测数字。旧会话里没有该字段的回复不会补显示。
- 价目表缓存 10 分钟；价格请求失败不影响模型调用，只是不显示本轮光子。

## 换 Key 与拉模型（仅 `webSession: false` 的 API Key 网关回退）

- 门户 `https://coding-plan.dp.tech/portal-api/`（`X-Bohrium-Token`）：
  - `GET overview` → 账户/套餐
  - `GET api-keys` → 按量 Key（或 `keyId`），`POST api-keys/{id}/reveal`
  - 有套餐且 `preferPlanKey` 时 `POST plans/{planId}/key/reveal`
- 模型目录 `GET https://open.bohrium.com/openapi/model-gateway/v1/models`：只留 `chat` + `active`，
  上下文/最大输出/输入模态/reasoning 档位取自网关元数据
- 注册 `PiAiAdapter` 子类，OpenAI Chat Completions 直连网关，每笔调用按账号额度扣费

## 宿主路由与页面

```
GET  /plugins/dsh-content-Bohrium/status          状态（脱敏：账号池、传输模式、模型、设置）
GET  /plugins/dsh-content-Bohrium/balance         模型选择器旁的玻尔光子余额读数（轻量接口）
GET  /plugins/dsh-content-Bohrium/balance/accounts 账号池每个账号的光子余额（弹出面板）
POST /plugins/dsh-content-Bohrium/balance/accounts 强制刷新账号池余额
GET  /plugins/dsh-content-Bohrium/models/meta      模型倍率与上游标签元数据
POST /plugins/dsh-content-Bohrium/refresh         重新拉模型（网页会话模式刷新官方模型目录）
GET  /plugins/dsh-content-Bohrium/login           网页登录页（内嵌 platform.bohrium.com）
POST /plugins/dsh-content-Bohrium/login           { token } 校验并加入账号池
POST /plugins/dsh-content-Bohrium/login/desktop   使用本机 SciX 桌面端登录
POST /plugins/dsh-content-Bohrium/account/switch  { id } 切换当前账号
POST /plugins/dsh-content-Bohrium/account/delete  { id } 删除账号
POST /plugins/dsh-content-Bohrium/account/auto    { enabled } 账号池自动换号
POST /plugins/dsh-content-Bohrium/logout          退出登录（清空账号池）
POST /plugins/dsh-content-Bohrium/models          { id, enabled } 启用/停用模型
POST /plugins/dsh-content-Bohrium/models/settings { id, images?, defaultReasoningEffort? } 逐模型设置
```

所有 POST 做同源校验；`status` 不返回完整 Key、token 或密码。浏览器半边 `lib/client.js`
注册 `settings.section`（id `codingplan`，label「玻尔Bohrium」），读取上述路由渲染面板。

## 设置文件

`$DSH_HOME/dsh-connect-coding-plan.json`（文件名保持旧名以兼容已有设置；可用 `CODING_PLAN_SETTINGS_FILE` 覆盖）：

```json
{
  "accounts": [{ "id": "1234567", "label": "玻尔Bohrium 用户 1234567", "token": "...", "source": "web-login", "addedAt": 0, "expiresAt": 1900000000000 }],
  "activeAccountId": "1234567",
  "autoSwitchAccounts": true,
  "loggedOut": false,
  "disabledModelIds": ["step-5"],
  "modelSettings": { "glm-5.4": { "defaultReasoningEffort": "high" }, "deepseek-v4.1-flash-1214": { "images": false } }
}
```

## 安装

```sh
# 直接从 GitHub 安装到 web profile（也可通过 awesome-dsh-plugin 插件市场收录后安装）
dsh plugin --profile web add github:98xxliu/dsh-content-Bohrium
```

仓库根 `package.json` 声明了 `dsh.bundle`（`cordis.patch.yml`）与 `dsh.client`（浏览器半边），
`"icon": "icons/bohrium.svg"` 是插件图标；需要 DSH 0.2.x 与 Node >= 22。
修改宿主机代码后重启 DSH 进程（或触发 HMR reconcile）生效；设置页与面板改动刷新页面即可。

## 配置（profile 的 cordis.patch.yml，均可省略）

```yaml
- id: dsh-content-Bohrium
  name: dsh-content-Bohrium
  config:
    # apiKey: cpa_xxx              # 直接给网关 Key，跳过门户 reveal
    # portalToken: eyJ...           # 直接给玻尔Bohrium 平台 token
    # keyId: 0123456789abcdef0123456789abcdef
    # brainCloudUrl: https://sb-cloud.bohrium.com   # 官方网页会话 origin（模型目录/SSE）
    webSession: true                # true=网页会话（消耗光子）；false=API Key 网关
    webSessionDirectAnswer: true    # true=要求模型直接回答，不调用网页 Agent 的搜索/工具（更快）
    preferPlanKey: false
    refreshIntervalMinutes: 30
    advertiseReasoning: true
```

## 使用

在 设置 → 玻尔Bohrium 查看账号池/额度/模型；在模型选择器里选「玻尔Bohrium」分组下的模型
（如 `deepseek-v4.1-flash-1214`、`glm-5.4`、`kimi-k3`、`qwen4-max` 等）。
可在 设置 → 模型 里把 `codingplan / <model>` 设为默认。

## 版本更新记录

完整记录见 [CHANGELOG.md](CHANGELOG.md)。

- **0.11.0**：网页会话支持图片输入：按官方模型 `input` 开放 Kimi K3 / K3.1 Pro、GLM-5.3-Flash / 5.4、Qwen4-Max 的图片能力；通过 `/api/v1/sessions/{id}/files` + `/content` 上传，聊天请求带 `fileIds` / `fileAttachments`。图片请求改用允许读取附件的指令；DeepSeek V4.1 Flash 1214 / V4 Pro 官方目录仍为纯文本。实测带图首轮约 15 秒 / 1.06 光子，纯文本追问约 3.5 秒 / 0.24 光子。
- **0.10.0**：网页会话提速：同一 DSH 会话复用官方网页会话、后续只发新增用户文本；默认低推理（low）；默认加「直接回答、不调用工具」指令，避免网页 Agent 自己跑搜索/工具；修复复用时的 `Idempotency-Key` 冲突。实测短回复约 2.5–4 秒，400 字短文约 3.8 秒。
- **0.9.0**：默认改用玻尔Bohrium 网页会话（`www.bohrium.com` 网页登录 token → `sb-cloud` 的 `/api/v1/chat` + `/api/v1/chat/stream`）调用模型并消耗账号光子；模型目录改为官方目录里的 7 个网页会话模型；API Key 网关改为 `webSession: false` 回退。网页会话模式暂不支持图片输入与 DSH 工具调用。
- **0.8.3**：模型选择器的倍率改用玻尔Bohrium 官方模型目录的 `usageMultiplier`（DeepSeek V4.1 Flash 1214 = 0.11x 等），修复与官方数字对不上的问题；官方目录没有的模型不显示倍率；官方 `badge` 显示为标签。
- **0.8.2**：修复插件更新/热更新后模型选择器里「玻尔Bohrium」分组消失、「请选择模型」的问题（模型目录加载完成后主动广播 `llm/adapters-updated`）。
- **0.8.1**：插件显示名改为「玻尔Bohrium」（设置导航、模型选择器分组、面板标题），描述开头加「玻尔Bohrium」；旧账号标签同步迁移。
- **0.8.0**：余额读数点击弹出账号面板（账号池余额、刷新、设置跳转、点击切换账号）；模型选择器显示倍率与上游促销标签（玻尔Bohrium 当前无夜间/订阅优先字段，不虚构）。
- **0.7.0**：每条回复的「用量」旁显示本轮消耗光子。
- **0.6.0**：模型选择器旁显示光子余额；报错中文化；默认推理 `high`；修复图片请求预算。
- **0.5.1**：标注非官方插件。
- **0.5.0**：插件改名 `dsh-content-Bohrium`。
- **0.4.0**：账号池、多账号切换/自动换号、逐模型设置。
- **0.3.0**：初版。

## 排障

- 模型列表为空 / 未登录：在面板扫码登录，或确保 SciX 桌面端已登录；`webSession: false` 时也可配 `apiKey`。
- 网页会话报未授权 / 光子不足：重新网页登录；确认该账号有光子。发图报「不支持图片输入」时，换用 Kimi K3、Kimi K3.1 Pro、GLM-5.3-Flash、GLM-5.4 或 Qwen4-Max；DeepSeek V4.1 Flash 1214 / V4 Pro 官方目录为纯文本。图片上传失败时看错误里的 HTTP 状态和官方返回文本（会原样截取前 200 字）。
- 网页会话调用失败时会显示中文错误；账号池开启自动换号时，未产生任何输出前失败会自动换下一个账号重试。
- 觉得慢：先看模型选择器上的推理档位，`high` 会明显慢于 `low`；默认已是 `low`。不要关闭 `webSessionDirectAnswer`，否则网页 Agent 可能自行调用搜索/工具，长尾会到几十秒。同一 DSH 会话会复用官方会话，重启 DSH 后的第一轮需要重新建会话。
- 登录有效期显示「已过期」：删除该账号重新扫码，或点「刷新状态」后切换其他账号。
- 计费：按量 Key 按创建时的 `payment_method` 扣费（光子优先或余额优先，面板会显示当前账号的扣费方式）。
