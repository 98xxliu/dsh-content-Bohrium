# dsh-content-Bohrium

> **非官方插件 · Unofficial plugin**
> 本项目是社区第三方插件，与 Bohrium（深势科技）、SciX、DeepSeek（深度求索）官方均无关联，
> 未获其授权、认可或背书。插件通过本机已有的 Bohrium 登录态和非公开接口读取额度、换取模型网关
> Key 并调用模型，相关接口随时可能变更或失效；请自行评估账号与额度风险。

把本机已登录的 **Bohrium 模型网关 / Coding Plan** 账号接进 DeepSeek Harness (DSH)：
注册 provider `codingplan`（显示名「Bohrium」），按账号的光子（photons）或套餐额度调用模型，
并在 **设置 → Bohrium** 提供可视化面板；模型选择器旁显示光子余额，每条回复的「用量」旁显示本轮消耗的光子。

<img src="assets/icon.png" alt="Bohrium" width="96">

## 登录与账号池

登录态按账号池管理（`accounts`，持久化在 `$DSH_HOME/dsh-connect-coding-plan.json`（设置文件名保持不变，兼容已有账号池与逐模型设置））：

- **本地桌面端优先**：启动时自动读取 SciX 桌面端 WebView 里已登录的 Bohrium token
  （`scix-auth:prod` JWT），作为账号加入池中。
- **网页扫码登录**：面板里「网页扫码登录 / 添加账号」弹出内嵌的
  `https://platform.bohrium.com/login`（Bohrium App 扫码），平台 `postMessage` 回来的 token
  经 `overview` 校验后作为账号加入池中；同一用户重复登录只更新 token 与有效期。
- 每个账号显示 **用户名**（`Bohrium 用户 <userId>`）、**登录有效期**（JWT `exp`）、来源。
- **多账号切换**：账号列表的单选按钮切换当前账号；Key 按账号分别 reveal 与缓存。
- **账号池自动换号**（`autoSwitchAccounts`，默认开）：
  - reveal Key / 列模型失败时自动尝试池中下一个账号，成功的账号成为当前账号；
  - 流式调用时先缓冲事件，若在产生任何输出前以错误 finish 失败（额度不足/限流/凭据失效/上游错误），
    自动换下一个账号重试；已经输出后不再换号。每个账号最多试一次。
- **删除账号**：逐账号「删除」，或「退出登录」清空全部账号与保存的 token；删除后
  模型目录清空、模型选择器里的 provider（Bohrium 分组）同步消失，调用被拒绝；
  重新点「网页扫码登录」扫码即可恢复。
- 退出后若本机 SciX 仍登录着，可点「使用本机 SciX 桌面端登录」恢复。

## 逐模型设置

面板「可用模型」每行：

- **启用勾选**：取消勾选后从 provider 的 `listModels` 移除（模型选择器立即刷新、不再可选），
  直接调用也被 adapter 拒绝；写入 `disabledModelIds`。
- **图片输入**（仅声明支持图片的模型）：取消勾选把该模型 `input` 收窄为 `["text"]`，
  图片会在发送前被拦截；写入 `modelSettings.<id>.images = false`。
- **默认推理**：模型支持 `high` 时默认选 `high`（没配过就按 high 生效）；可选 `跟随模型默认`（存 `auto`，用上游默认）或该模型支持的档位之一（`low/high/max` 等）；
  未显式指定 effort 的请求会自动带上这个档位；写入 `modelSettings.<id>.defaultReasoningEffort`。
- 每次修改都写回设置文件，并广播 `llm/adapters-updated` 让打开的模型选择器刷新目录，不需要刷新页面。
- 支持图片的模型按 DSH 标准预算（20 MiB 请求体 / 4 MiB 像素 / 1 MiB 单图）发送图片；修复此前因 profile 缺少图片预算而报 `Image request width must be a positive integer.` 的问题。
- 模型调用错误统一中文化（凭据失效、额度不足、限流、超时、网络失败、上下文超限、图片尺寸无效等），设置页与对话里的报错都显示中文。

## 模型选择器旁的余额读数

- 当当前会话选中的模型属于本插件（provider `codingplan` / 分组「Bohrium」）时，输入框的
  模型选择器左侧显示一行余额读数，形如 **玻尔光子 · 20,556**（与 workbuddy 插件的读数位置一致，
  通过 `conversation.input.right` 槽位注册）。
- 读数每 60 秒刷新一次，鼠标悬停显示光子数与账户余额；未登录时显示「玻尔光子 · 未登录」。
- 订阅当前会话的模型选择，只有使用 Bohrium 模型时才出现；默认模型 Provider 由模型目录决定，
  新会话未手动选模型时也会正确显示。
- 读取 `GET /plugins/dsh-content-Bohrium/balance`：短缓存地查询当前账号的 portal `overview`，
  只返回光子/余额等公开字段，不返回 token 或完整 Key；切换/增删账号后缓存立即失效。

## 本轮光子消耗

- 每条助手回复底栏的「用量 N tok」旁边显示 **Bohrium · 本轮消耗 X 光子**（通过
  `conversation.chat.assistant-actions` 槽位注册，和 workbuddy 的「本轮消耗 N 积分」同一位置）。
- 计算方式：adapter 在每次模型调用的 `usage` 事件上补 `bohriumPhotons` / `bohriumCostCny`，
  按 Bohrium 门户模型价目（`GET /portal-api/models`，元 / 百万 token；支持
  `min_input_tokens` / `max_input_tokens` 分段档位）分别计算未缓存输入、缓存读、缓存写和输出，
  再按 1 元 = 100 光子折算。与门户「调用明细」的 `amount` 对齐（amount × 100 = 光子）。
- 同一次回复里的多个模型步骤会按 turn 汇总；请求中断或拿不到价格时，该轮不显示或标注
  「本轮已报」，不会猜测数字。旧会话里没有该字段的回复不会补显示。
- 价目表缓存 10 分钟；价格请求失败不影响模型调用，只是不显示本轮光子。

## 换 Key 与拉模型

- 门户 `https://coding-plan.dp.tech/portal-api/`（`X-Bohrium-Token`）：
  - `GET overview` → 账户/套餐
  - `GET api-keys` → 按量 Key（或 `keyId`），`POST api-keys/{id}/reveal`
  - 有套餐且 `preferPlanKey` 时 `POST plans/{planId}/key/reveal`
- 模型目录 `GET https://open.bohrium.com/openapi/model-gateway/v1/models`：只留 `chat` + `active`，
  上下文/最大输出/输入模态/reasoning 档位取自网关元数据
- 注册 `PiAiAdapter` 子类，OpenAI Chat Completions 直连网关，每笔调用按账号额度扣费

## 宿主路由与页面

```
GET  /plugins/dsh-content-Bohrium/status          状态（脱敏：账号池、Key 元数据、模型、设置）
GET  /plugins/dsh-content-Bohrium/balance         模型选择器旁的玻尔光子余额读数（轻量接口）
POST /plugins/dsh-content-Bohrium/refresh         重新 reveal Key + 拉模型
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
注册 `settings.section`（id `codingplan`，label「Bohrium」），读取上述路由渲染面板。

## 设置文件

`$DSH_HOME/dsh-connect-coding-plan.json`（文件名保持旧名以兼容已有设置；可用 `CODING_PLAN_SETTINGS_FILE` 覆盖）：

```json
{
  "accounts": [{ "id": "1234567", "label": "Bohrium 用户 1234567", "token": "...", "source": "web-login", "addedAt": 0, "expiresAt": 1900000000000 }],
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
    # portalToken: eyJ...           # 直接给 Bohrium 平台 token
    # keyId: 0123456789abcdef0123456789abcdef
    preferPlanKey: false
    refreshIntervalMinutes: 30
    advertiseReasoning: true
```

## 使用

在 设置 → Bohrium 查看账号池/额度/模型；在模型选择器里选「Bohrium」分组下的模型
（如 `deepseek-v4.1-flash-1214`、`glm-5.4`、`kimi-k3`、`qwen4-max` 等）。
可在 设置 → 模型 里把 `codingplan / <model>` 设为默认。

## 排障

- 模型列表为空 / 未登录：在面板扫码登录，或确保 SciX 桌面端已登录；也可配 `apiKey`。
- 登录有效期显示「已过期」：删除该账号重新扫码，或点「刷新状态」后切换其他账号。
- 计费：按量 Key 按创建时的 `payment_method` 扣费（光子优先或余额优先，面板会显示当前账号的扣费方式）。
