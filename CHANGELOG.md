# Changelog

## 0.11.0 — 2026-12-16

- 网页会话支持图片输入：
  - 网页模型目录的 `input` 改为按官方目录开放（`item.input`）：DeepSeek V4.1 Flash 1214 / V4 Pro 仍为纯文本；Kimi K3、Kimi K3.1 Pro、GLM-5.3-Flash、GLM-5.4、Qwen4-Max 支持图片。设置页/模型选择器同步显示图片开关或「不支持图片」。
  - DSH 的 `image` 块通过 `ctx.attachments.readImageRequest`（与 pi-ai 相同的像素/字节预算）读取，上传到官方会话文件区：
    `POST /api/v1/sessions/{sessionId}/files`（JSON metadata）→ `PUT .../files/{id}/content`（原始字节）；
    聊天请求带 `fileIds` 和 `fileAttachments`（`kind:"sandbox"`、`fileCategory:"image"`、`data.path`、`sourceId`）。
  - 上传文件按官方会话缓存，同一会话重复引用复用路径；文件名重名时官方服务端自动追加 `(1)`。
  - 图片请求的「直接回答」指令改为允许官方 Agent 读取随附图片文件（否则它会因为禁止读文件而看不到图）；纯文本请求保持禁工具指令。
  - 图片会先由官方 Agent 用 `Read` 工具读取，所以带图首轮显著慢于纯文本；实测（GLM-5.3-Flash）：带图首轮约 15 秒、19.8K token、1.06 光子；纯文本追问约 3.5 秒、10K token、0.24 光子。
- README、设置页文案与排障说明更新。

## 0.10.0 — 2026-12-16

- 网页会话提速：
  - 同一 DSH 会话（`options.sessionId`）复用官方网页会话；后续轮次只发送新增的用户文本，不再每次新建会话、重发 DSH 系统提示和全量历史。
    历史被编辑/回退、请求失败或插件重启时自动回退到新会话 + 全量发送；标题生成和上下文压缩始终独立会话。
  - 默认推理档位从 `high` 改为 `low`（仍可在设置里逐模型改成 high/max/auto）。
  - 新增 `webSessionDirectAnswer`（默认开）：请求前加「直接基于知识回答，不要调用搜索/代码/文件或其他工具」的指令，
    避免官方网页 Agent 自行调用服务端工具而产生几十秒长尾；关闭后允许它使用自己的工具。
  - 修复会话复用后 `Idempotency-Key` 复用导致 `Idempotency-Key was already used with a different request` 的错误（现在每次请求生成随机 UUID）。
- 实测（临时 DSH 实例 + DeepSeek V4.1 Flash 1214）：短回复首轮约 2.5 秒、第二轮约 3.5 秒，用量约 0.2 / 0.08 光子；
  400 字短文在 low + 不调用工具下约 3.8 秒（high 约 8 秒，未加指令时 low 曾因网页 Agent 自行搜索拖到 37 秒）。
  调试日志确认第二轮命中了同一个官方会话，发送内容从首轮约 8271 字符降到 71 字符。
- 设置页文案补充「同会话复用、默认低推理」；README 与排障说明同步更新。

## 0.9.0 — 2026-12-16

- 默认传输从「API Key 网关」改为「玻尔Bohrium 网页会话」（`webSession: true`），用网页登录 token 调用
  `https://sb-cloud.bohrium.com/api/v1/chat` + `GET /api/v1/chat/stream?workflowId=...`（SSE），按账号光子扣费。
  - 支持 `reasoning-delta` / `text-delta` 流式输出、`span-end` token 用量、`done` 结束与中文错误映射；
  - 账号池自动换号在产生任何可见输出前失败时生效；
  - 用量事件继续补 `bohriumPhotons` / `bohriumCostCny`，本轮光子显示保持不变。
- 模型目录改为官方模型目录（`GET /api/v1/models?tag=shrimp-brain-v2`）里的 7 个可见对话模型：
  DeepSeek V4.1 Flash 1214、DeepSeek V4 Pro、Kimi K3、Kimi K3.1 Pro、GLM-5.3-Flash、GLM-5.4、Qwen4-Max；
  保持原有模型 id 映射，不再依赖 API Key 网关列模型。
- 设置页文案与「调用凭据」卡片按传输模式切换；网页会话模式隐藏 API Key 卡片，底部显示网页会话地址。
- 已知限制：网页会话模式目前只支持纯文本（不暴露图片输入），也不支持把 DSH 工具调用传给网页 Agent。
- 需要旧的 API Key 网关时可在插件配置里设 `webSession: false`（模型目录、Key reveal、OpenAI Chat Completions 与之前一致）。

## 0.8.3 — 2026-12-16

- 修复模型选择器的消耗倍率与官方对不上的问题：倍率改为直接读取玻尔Bohrium 官方 Agent 模型目录
  `https://sb-cloud.bohrium.com/api/v1/models?tag=shrimp-brain-v2` 的 `presentation.usageMultiplier`。
  - 官方数值：DeepSeek V4.1 Flash 1214 = 0.11x、DeepSeek V4 Pro = 0.5x、GLM-5.3-Flash = 0.27x、
    GLM-5.4 = 2.48x、Qwen4-Max = 1.26x、Kimi K3 / Kimi K3.1 Pro = 2.0x。
  - 官方目录没有的模型不再显示倍率；取消原先「相对 DeepSeek V4.1 Flash 1214 输入价折算」的错误算法。
  - 官方目录的 `presentation.badge`（如 `上新 · 限时折扣`、`限时折扣`）显示为彩色标签。
  - 新增配置项 `brainCloudUrl`（默认 `https://sb-cloud.bohrium.com`）。

## 0.8.2 — 2026-12-16

- 修复插件热更新或更新后，模型选择器里「玻尔Bohrium」分组消失、触发「请选择模型」的问题：
  模型目录加载完成后主动广播 `llm/adapters-updated`，客户端目录随之刷新；之前只在注册时广播一次（此时模型列表还是空的）。
- 更新了弹窗、模型标签与设置页热更新后的自动恢复逻辑。

## 0.8.1 — 2026-12-16

- 插件显示名改为「玻尔Bohrium」：设置导航、设置页标题、模型选择器分组、弹出面板标题统一使用该名称。
- `package.json` 的 `displayName` 改为「玻尔Bohrium」，描述开头加上「玻尔Bohrium」并保留非官方声明。
- README、市场条目与 GitHub 仓库描述同步，首次出现处统一写成「玻尔Bohrium（Bohrium）」。
- 旧账号标签「Bohrium 用户 …」自动迁移为「玻尔Bohrium 用户 …」。

## 0.8.0 — 2026-12-16

- 点击模型选择器旁的「玻尔光子 · N」读数弹出账号面板：
  - 列出账号池每个账号的光子余额，当前账号标绿点与「当前选用」；
  - 面板内「刷新」强制重新拉取各账号的 portal `overview`；
  - 「设置」直接跳到 设置 → Bohrium；
  - 点击非当前账号的行可切换当前账号。
- 新增 `GET/POST /plugins/dsh-content-Bohrium/balance/accounts`（按账号池返回光子余额，POST 强制刷新）。
- 模型选择器里显示倍率：
  - 倍率 = 模型首档未缓存输入价 ÷ DeepSeek V4.1 Flash 1214 的首档输入价（x1.00）；
  - 价格/缓存/档位数放在悬停提示里；`GET /plugins/dsh-content-Bohrium/models/meta` 提供数据。
- 模型选择器支持后端给出的促销标签（`限时免费` / `夜间折扣` / `订阅优先` 等）渲染为彩色胶囊。
  - ⚠️ 截至 0.8.0，Bohrium 门户 `/portal-api/models` 只提供价格与协议，没有夜间折扣、订阅优先或任何促销字段；
    插件不会按时间或猜测补造这些标签，只有上游实际给出时才显示。
- 模型标签占用了宿主的 `conversation.input.model.label` 单槽位，但对非 Bohrium 模型会转交给原来胜出的标签组件
  （例如 WorkBuddy 的倍率/促销标签），不会覆盖其它插件的显示。

## 0.7.0 — 2026-12-16

- 每条助手回复底栏的「用量 N tok」旁显示 `Bohrium · 本轮消耗 X 光子`；按门户模型价目表计算
  （未缓存输入 / 缓存读 / 缓存写 / 输出；1 元 = 100 光子），多步骤按 turn 汇总。
- 修复 DSH 的 `prepareCall` 冻结快照路径绕过子类 `stream()` 的问题，默认推理、账号池换号和光子折算改挂 `streamWithSnapshot`。
- 光子成本随 usage 写入会话日志，刷新后仍可见。

## 0.6.0 — 2026-12-16

- 模型选择器左侧显示玻尔光子余额（`conversation.input.right` 槽位，60 秒刷新）。
- 修复图片请求因缺少 `maxRequestImageBytes` / `requestImagePixelBudget` / `requestImageMaxBytes` 而报
  `Image request width must be a positive integer.` 的问题。
- 模型调用报错中文化（凭据失效、额度不足、限流、超时、网络失败、上下文超限、图片尺寸无效等）。
- 默认推理强度：模型支持 `high` 时默认按 `high` 生效。

## 0.5.1 — 2026-12-16

- 在仓库描述、README、package.json 与市场条目中标注「非官方插件」。

## 0.5.0 — 2026-12-16

- 插件改名 `dsh-content-Bohrium`；旧设置文件名 `dsh-connect-coding-plan.json` 保留以兼容已有配置。

## 0.4.0 — 2026-12-16

- 账号池：SciX 桌面端登录、网页扫码登录、多账号切换、失败自动换号、删除账号 / 退出登录。
- 逐模型设置：启用开关、图片输入开关、默认推理强度。
- 设置页可视化面板；宿主路由与持久化设置。

## 0.3.0 — 2026-12-16

- 初版：接入 Bohrium Coding Plan 门户，自动 reveal 网关 Key、拉取模型目录并注册 provider `codingplan`。
