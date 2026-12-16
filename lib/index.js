/**
 * dsh-content-Bohrium
 *
 * 把本机已登录的 Bohrium「Coding Plan / 模型网关」账号接入 DeepSeek Harness。
 *
 * 工作方式（与 dsh-connect-workbuddy 同一条路）：
 *   1. 从本机已登录的位置读出 Bohrium 平台 token：
 *        - 配置 portalToken / 环境变量 CODING_PLAN_TOKEN
 *        - SciX 桌面端 WebView Local Storage 里的 scix-auth:prod
 *        - Chromium 系浏览器 Session/Local Storage 里的 brmToken
 *   2. 用 X-Bohrium-Token 调 coding-plan 门户：列出/揭示按量 API Key（套餐 Key 亦可）。
 *   3. 用该 Key 调 https://open.bohrium.com/openapi/model-gateway/v1 的 /models，
 *      拿到模型目录（上下文、最大输出、模态、reasoning 档位）。
 *   4. 注册 provider `codingplan` 到 ctx.llm，走 OpenAI Chat Completions 协议，
 *      请求直接发给模型网关，按账号光子/套餐额度扣费。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { LlmError, ReasoningEffortId, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";

export const name = "dsh-content-Bohrium";
export const inject = ["llm"];

const PROVIDER = "codingplan";
const DISPLAY_NAME = "玻尔Bohrium";
const DEFAULT_BASE_URL = "https://open.bohrium.com/openapi/model-gateway/v1";
const DEFAULT_PORTAL_URL = "https://coding-plan.dp.tech";
/** 玻尔Bohrium 官方 Agent 模型目录：返回每个模型的官方倍率 usageMultiplier 与 badge。 */
const DEFAULT_BRAIN_CLOUD_URL = "https://sb-cloud.bohrium.com";
const OFFICIAL_MODEL_TAG = "shrimp-brain-v2";
/** 官方目录内部的模型 id 与门户模型 id 的别名（官方 id 省掉了版本后缀或用了缩写）。 */
const OFFICIAL_MODEL_ALIASES = [
  { officialId: "dsflash-high", modelIds: ["deepseek-v4.1-flash-1214"] },
  { officialId: "dspro-high", modelIds: ["deepseek-v4-pro-0813"] },
  { officialId: "glm-5.3f", modelIds: ["glm-5.3-flash"] },
];
const PRODUCT_ID = "dsh-content-Bohrium";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const NO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/* ------------------------------------------------------------------ */
/* 错误信息中文化                                                        */
/* ------------------------------------------------------------------ */

const ERROR_TRANSLATIONS = [
  [/Image request (?:width|height) must be a positive integer\.?/i, "图片请求参数无效：没有拿到有效的图片尺寸，请压缩或重新上传图片后重试。"],
  [/Image request .*positive integer|requiredImageOffload|IMAGE_OFFLOAD_REQUIRED|request images exceed/i, "图片请求超出限制（尺寸/大小/数量），请压缩图片或减少图片后重试。"],
  [/context (?:window|length).*(?:exceed|overflow)|context overflow|too many tokens/i, "上下文超出模型长度限制，请压缩会话或换用更大上下文的模型。"],
  [/API key validation failed|invalid_api_key|user authentication failed|unauthorized|not authenticated/i, "玻尔Bohrium 登录已失效，请在 设置 → 玻尔Bohrium 重新扫码登录。"],
  [/MISSING_CREDENTIAL|no credential for provider/i, "模型凭据不可用，请在 设置 → 玻尔Bohrium 登录或重新扫码。"],
  [/quota|insufficient|balance|credit/i, "账号额度不足，请充值或切换账号（可开启账号池自动换号）。"],
  [/rate[ _-]?limit|too many requests|\b429\b/i, "请求过于频繁（限流），请稍后重试或切换账号。"],
  [/timed? ?out|timeout|ETIMEDOUT/i, "模型请求超时，请稍后重试。"],
  [/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network error|socket hang up/i, "网络连接失败，无法连接玻尔Bohrium 模型网关，请检查网络后重试。"],
  [/model .*not found|unknown model|does not exist|\b404\b/i, "模型不存在或当前账号不可用，请在 设置 → 玻尔Bohrium 检查模型是否已启用。"],
  [/aborted|\bcancel|已取消/i, "请求已取消。"],
];

function zhErrorText(message, code) {
  const text = typeof message === "string" ? message : String(message ?? "");
  if (/[\u4e00-\u9fff]/.test(text)) return text;
  for (const [pattern, zh] of ERROR_TRANSLATIONS) {
    if (pattern.test(text) || (typeof code === "string" && pattern.test(code))) return zh;
  }
  return `模型调用失败：${text || "未知错误"}`;
}

/** 把流式 finish 事件里的英文错误转成中文；其它事件原样返回。 */
function localizeFinish(event) {
  if (!event || event.type !== "finish" || !event.reason || event.reason.kind !== "error") return event;
  const failure = event.reason.failure;
  if (!failure || typeof failure.message !== "string") return event;
  const message = zhErrorText(failure.message, failure.code);
  if (message === failure.message) return event;
  return { ...event, reason: { ...event.reason, failure: { ...failure, message } } };
}

function zhThrown(error) {
  if (!(error instanceof Error)) return error;
  const text = zhErrorText(error.message, error.code);
  if (text === error.message) return error;
  const next = new Error(text, { cause: error });
  if (error.code !== undefined) next.code = error.code;
  return next;
}

export const Config = z.object({
  apiKey: z.string().description("可选：直接填模型网关 API Key（cpa_...）。留空则自动从登录态 reveal。"),
  portalToken: z.string().description("可选：玻尔Bohrium 平台 token（作为 X-Bohrium-Token）。留空则自动读取本机已登录的 SciX/浏览器。"),
  keyId: z.string().description("可选：指定要 reveal 的按量 API Key ID。"),
  preferPlanKey: z.boolean().default(false).description("优先使用套餐（Coding Plan）Key 而不是按量 Key。"),
  baseUrl: z.string().default(DEFAULT_BASE_URL).description("模型网关 baseURL。"),
  portalUrl: z.string().default(DEFAULT_PORTAL_URL).description("Coding Plan 门户 origin。"),
  brainCloudUrl: z.string().default(DEFAULT_BRAIN_CLOUD_URL).description("玻尔Bohrium 官方 Agent 模型目录 origin（提供官方 usageMultiplier 倍率）。"),
  webSession: z.boolean().default(true).description("通过玻尔Bohrium 网页会话调用模型（消耗账号光子，使用网页登录 token）；关闭则走 API Key 模型网关。"),
  webSessionDirectAnswer: z.boolean().default(true).description("网页会话模式下默认要求模型直接回答、不要调用官方网页 Agent 的搜索/工具（更快、更省；关闭后允许网页 Agent 自行使用服务端工具）。"),
  refreshIntervalMinutes: z.number().default(30).description("模型目录刷新间隔（分钟），0 表示不自动刷新。"),
  defaultContextWindow: z.number().default(128000).description("网关没给上下文长度时的兜底值。"),
  defaultMaxTokens: z.number().default(32768).description("网关没给最大输出时的兜底值。"),
  advertiseReasoning: z.boolean().default(true).description("把网关声明的 reasoning 档位暴露给 DSH 选择器。"),
  includeModelPattern: z.string().description("可选：只保留 id 匹配该正则的模型。"),
  excludeModelPattern: z.string().description("可选：排除 id 匹配该正则的模型。"),
});

/* ------------------------------------------------------------------ */
/* 本机登录态读取                                                       */
/* ------------------------------------------------------------------ */

function readFileText(file) {
  try {
    return fs.readFileSync(file).toString("latin1");
  } catch {
    return undefined;
  }
}

function listLevelFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && /\.(log|ldb)$/i.test(entry.name))
    .map((entry) => path.join(dir, entry.name))
    .sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });
}

function decodeJwtPayload(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

function jwtUsable(token) {
  const payload = decodeJwtPayload(token);
  if (payload === undefined) return false;
  if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now() + 30_000) return false;
  return true;
}

function localAppData() {
  return process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
}

/** SciX 桌面端（WebView2）里登录 Bohrium 留下的 token。 */
function scixStoredTokens() {
  const found = [];
  const dir = path.join(localAppData(), "com.bohrium.scix", "EBWebView", "Default", "Local Storage", "leveldb");
  for (const file of listLevelFiles(dir)) {
    const text = readFileText(file);
    if (text === undefined || !text.includes("scix-auth")) continue;
    let index = text.lastIndexOf("scix-auth:prod");
    while (index >= 0) {
      const chunk = text.slice(index, index + 4096);
      for (const match of chunk.matchAll(JWT_RE)) {
        if (!jwtUsable(match[0])) continue;
        const payload = decodeJwtPayload(match[0]);
        // SciX 平台的账号 token 带 identity.userId；其它 JWT 跳过，避免误用。
        if (payload?.identity?.userId !== undefined) {
          found.push({ token: match[0], source: "scix-webview-storage" });
        }
        break;
      }
      index = index > 0 ? text.lastIndexOf("scix-auth:prod", index - 1) : -1;
    }
  }
  return found;
}

function chromiumRoots() {
  const local = localAppData();
  const roaming = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  return [
    path.join(local, "Google", "Chrome", "User Data"),
    path.join(local, "Microsoft", "Edge", "User Data"),
    path.join(local, "BraveSoftware", "Brave-Browser", "User Data"),
    path.join(local, "Chromium", "User Data"),
    path.join(local, "Tencent", "QQBrowser", "User Data"),
    path.join(roaming, "Opera Software", "Opera Stable"),
  ];
}

/** Chromium 系浏览器里 coding-plan 门户的 sessionStorage（brmToken）。 */
function browserStoredTokens() {
  const found = [];
  for (const root of chromiumRoots()) {
    let profiles;
    try {
      profiles = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const profile of profiles) {
      const dirs = [
        path.join(root, profile, "Session Storage"),
        path.join(root, profile, "Local Storage", "leveldb"),
      ];
      for (const dir of dirs) {
        for (const file of listLevelFiles(dir)) {
          const text = readFileText(file);
          if (text === undefined) continue;
          if (!text.includes("coding-plan.dp.tech") && !text.includes("brmToken")) continue;
          for (const match of text.matchAll(JWT_RE)) {
            if (jwtUsable(match[0])) found.push({ token: match[0], source: "browser-storage" });
          }
        }
      }
    }
  }
  return found;
}

function collectPortalTokenCandidates(config, webToken) {
  const out = [];
  const push = (token, source) => {
    if (typeof token !== "string") return;
    const value = token.trim();
    if (value.length < 20) return;
    if (out.some((entry) => entry.token === value)) return;
    out.push({ token: value, source });
  };
  push(config.portalToken, "config");
  push(process.env.CODING_PLAN_TOKEN, "env:CODING_PLAN_TOKEN");
  push(process.env.BOHRIUM_TOKEN, "env:BOHRIUM_TOKEN");
  // 本地桌面端（SciX WebView）已登录时优先用它；本机没有桌面端时回落到网页登录保存的 token。
  for (const entry of scixStoredTokens()) push(entry.token, entry.source);
  push(webToken, "web-login");
  for (const entry of browserStoredTokens()) push(entry.token, entry.source);
  return out;
}

/* ------------------------------------------------------------------ */
/* 门户 API：token -> 模型网关 Key                                      */
/* ------------------------------------------------------------------ */

async function portalRequest(portalUrl, apiPath, token, options = {}) {
  const base = `${String(portalUrl).replace(/\/+$/, "")}/`;
  const url = new URL(`portal-api/${apiPath.replace(/^\/+/, "")}`, base);
  const headers = { Accept: "application/json", "X-Bohrium-Token": token };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
    redirect: "error",
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok) {
    const detail = data?.error?.message ?? data?.message ?? data?.error ?? `HTTP ${response.status}`;
    const error = new Error(`Coding Plan 门户 ${apiPath}: ${detail}`);
    error.status = response.status;
    throw error;
  }
  return data ?? {};
}

function accountFromOverview(overview) {
  if (!overview || typeof overview !== "object") return null;
  const balances = overview.balances ?? {};
  const plans = Array.isArray(overview.plans) ? overview.plans : [];
  return {
    userId: overview.user_id ?? null,
    orgId: overview.org_id ?? null,
    photon: typeof balances.photon === "number" ? balances.photon : null,
    balanceCny: balances.balance_cny ?? null,
    paygEnabled: overview.payg_enabled === true,
    planCount: plans.length,
    planNames: plans
      .map((plan) => plan?.name ?? plan?.display_name ?? plan?.id)
      .filter((value) => value !== undefined && value !== null)
      .map(String)
      .slice(0, 8),
  };
}

/** 门户套餐价目：1 元 = 100 光子（Lite 29 元 = 2900 光子）。 */
const PHOTON_PER_CNY = 100;

/**
 * 从门户模型条目里提取可显示的促销标签。当前门户只给价格，没有任何
 * 夜间折扣 / 订阅优先字段；这里只读取上游确实给出的字段，绝不按时间或猜测补标签。
 */
function deriveModelTags(item, tiers) {
  const tags = [];
  const add = (value) => {
    if (typeof value === "string") {
      const text = value.trim();
      if (text && !tags.includes(text)) tags.push(text);
      return;
    }
    if (value && typeof value === "object") {
      add(value.label ?? value.name ?? value.text ?? value.title ?? value.badge?.label);
    }
  };
  for (const key of ["tags", "promos", "promotions"]) {
    if (Array.isArray(item?.[key])) item[key].forEach(add);
  }
  add(item?.promo);
  add(item?.badge);
  if (item?.night_discount === true || item?.nightDiscount === true) add("夜间折扣");
  if (item?.subscription_priority === true || item?.subscriptionPriority === true || item?.pro_only === true || item?.proOnly === true) {
    add("订阅优先");
  }
  if (item?.limited_free === true || item?.limitedFree === true) add("限时免费");
  if (Array.isArray(tiers) && tiers.length > 0) {
    const free = tiers.every((tier) => {
      if (!tier) return false;
      const n = (v) => Number(v);
      return n(tier.input) === 0 && n(tier.output) === 0 && n(tier.cache_read) === 0 && n(tier.cache_write) === 0;
    });
    if (free) add("限时免费");
  }
  return tags.slice(0, 3);
}

/** 按输入 token 总量选档位（门户 prices 支持 min_input_tokens / max_input_tokens 分段）。 */
function pickPriceTier(tiers, totalInputTokens) {
  if (!Array.isArray(tiers) || tiers.length === 0) return undefined;
  let fallback;
  for (const tier of tiers) {
    if (!tier || typeof tier !== "object") continue;
    fallback = tier;
    const min = Number(tier.min_input_tokens ?? 0);
    const maxRaw = tier.max_input_tokens;
    const max = maxRaw === null || maxRaw === undefined ? Infinity : Number(maxRaw);
    if (totalInputTokens >= (Number.isFinite(min) ? min : 0) && totalInputTokens < (Number.isFinite(max) ? max : Infinity)) {
      return tier;
    }
  }
  return fallback;
}

/**
 * 用门户价格表把一次调用的 usage 折算成人民币与光子。
 * 未缓存输入 / 缓存读 / 缓存写 / 输出分别按对应单价（元/百万 token）计费。
 * @returns {{ photons: number, costCny: number } | undefined}
 */
function photonUsageFromTiers(tiers, usage) {
  if (!Array.isArray(tiers) || tiers.length === 0 || !usage || typeof usage !== "object") return undefined;
  const rate = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };
  const input = Math.max(0, rate(usage.inputTokens));
  const cacheRead = Math.max(0, rate(usage.cacheReadTokens));
  const cacheWrite = Math.max(0, rate(usage.cacheWriteTokens));
  const output = Math.max(0, rate(usage.outputTokens));
  const tier = pickPriceTier(tiers, input + cacheRead + cacheWrite);
  if (!tier) return undefined;
  const costCny = (
    input * rate(tier.input)
    + cacheRead * rate(tier.cache_read)
    + cacheWrite * rate(tier.cache_write)
    + output * rate(tier.output)
  ) / 1_000_000;
  const photons = costCny * PHOTON_PER_CNY;
  if (!Number.isFinite(photons) || !Number.isFinite(costCny)) return undefined;
  return { photons: Math.max(0, photons), costCny: Math.max(0, costCny) };
}

async function revealKeyFromPortal(config, token, signal) {
  let lastError;
  let overview;
  try {
    overview = await portalRequest(config.portalUrl, "overview", token, { signal });
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) throw error;
    lastError = error;
  }
  const account = accountFromOverview(overview);
  const plans = Array.isArray(overview?.plans) ? overview.plans : [];
  const metaOf = (key, extra) => ({
    prefix: key.slice(0, 12),
    keyId: extra.keyId ?? null,
    name: extra.name ?? "",
    paymentMethod: extra.paymentMethod ?? "",
    kind: extra.kind,
    planId: extra.planId ?? null,
  });

  const tryPlanKeys = async () => {
    for (const plan of plans) {
      const planId = plan?.id ?? plan?.plan_id;
      if (planId === undefined || planId === null || planId === "") continue;
      try {
        const revealed = await portalRequest(
          config.portalUrl,
          `plans/${encodeURIComponent(String(planId))}/key/reveal`,
          token,
          { method: "POST", body: {}, signal },
        );
        if (typeof revealed?.key === "string" && revealed.key) {
          return {
            key: revealed.key,
            meta: metaOf(revealed.key, {
              kind: "plan",
              planId: String(planId),
              name: typeof plan?.name === "string" ? plan.name : "",
            }),
            account,
          };
        }
      } catch (error) {
        if (error?.status === 401 || error?.status === 403) throw error;
        lastError = error;
      }
    }
    return undefined;
  };

  if (config.preferPlanKey) {
    const planResult = await tryPlanKeys();
    if (planResult) return planResult;
  }

  try {
    const list = await portalRequest(config.portalUrl, "api-keys", token, { signal });
    const keys = Array.isArray(list?.data) ? list.data : [];
    let entry;
    if (config.keyId) entry = keys.find((item) => item?.id === config.keyId);
    else entry = keys.find((item) => item?.payment_method === "photon_only") ?? keys[0];
    if (entry?.id) {
      const revealed = await portalRequest(
        config.portalUrl,
        `api-keys/${encodeURIComponent(String(entry.id))}/reveal`,
        token,
        { method: "POST", body: {}, signal },
      );
      if (typeof revealed?.key === "string" && revealed.key) {
        return {
          key: revealed.key,
          meta: metaOf(revealed.key, {
            kind: "payg",
            keyId: entry.id,
            name: String(entry.name ?? ""),
            paymentMethod: String(entry.payment_method ?? ""),
          }),
          account,
        };
      }
    } else {
      lastError = new Error(
        `账号 ${overview?.user_id ?? ""} 没有可用的按量 API Key，请打开 ${config.portalUrl}/#access 创建一个，或在插件配置里直接填写 apiKey`,
      );
    }
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) throw error;
    lastError = error;
  }

  if (!config.preferPlanKey) {
    const planResult = await tryPlanKeys();
    if (planResult) return planResult;
  }
  throw lastError ?? new Error("Coding Plan 门户没有返回可用的 Key");
}

function createKeyResolver(config, state) {
  /** accountId -> { key, meta, overview } */
  const perAccount = new Map();
  const inflight = new Map();
  const get = async (accountId, force, signal) => {
    if (state?.loggedOut) {
      throw new LlmError("已退出登录：请重新扫码登录后再调用模型", "MISSING_CREDENTIAL");
    }
    const account = accountId ? state.accounts.find((item) => item.id === accountId) : undefined;
    if (!account) throw new LlmError("玻尔Bohrium 账号不存在或已退出登录", "MISSING_CREDENTIAL");
    if (!force && perAccount.has(accountId)) return perAccount.get(accountId);
    if (!force && inflight.has(accountId)) return inflight.get(accountId);
    const pending = (async () => {
      const revealed = await revealKeyFromPortal(config, account.token, signal);
      if (!revealed?.key) throw new Error("Coding Plan 门户没有返回可用的 Key");
      const entry = { key: revealed.key, meta: revealed.meta, overview: revealed.account };
      perAccount.set(accountId, entry);
      return entry;
    })().finally(() => {
      inflight.delete(accountId);
    });
    inflight.set(accountId, pending);
    return pending;
  };
  return {
    get,
    peek: (accountId) => (accountId ? perAccount.get(accountId) : undefined),
    invalidate: (accountId) => {
      if (accountId === undefined) perAccount.clear();
      else perAccount.delete(accountId);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 模型目录                                                             */
/* ------------------------------------------------------------------ */

function numberOr(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return undefined;
}

function safeRegExp(pattern) {
  if (typeof pattern !== "string" || pattern === "") return undefined;
  try {
    return new RegExp(pattern);
  } catch {
    return undefined;
  }
}

function normalizeModels(rawList, config) {
  const out = [];
  for (const raw of rawList) {
    if (!raw || typeof raw.id !== "string" || raw.id.length === 0) continue;
    const protocols = Array.isArray(raw.protocols) ? raw.protocols : [];
    if (!protocols.includes("chat")) continue;
    if (raw.lifecycle !== undefined && raw.lifecycle !== "active") continue;
    if (raw.deprecated_at) continue;

    const gateway = raw.gateway ?? {};
    const contextWindow = numberOr(
      raw.context_length,
      gateway.limits?.context_window_tokens,
      raw.max_input_tokens,
      config.defaultContextWindow,
    );
    let maxTokens = numberOr(
      raw.max_tokens,
      gateway.limits?.max_output_tokens,
      config.defaultMaxTokens,
    );
    if (maxTokens > contextWindow) maxTokens = contextWindow;

    const rawInput = gateway.modalities?.input;
    let input = Array.isArray(rawInput) && rawInput.length > 0
      ? rawInput.filter((modality) => modality === "text" || modality === "image")
      : raw.supports_image_in === true ? ["text", "image"] : ["text"];
    if (!input.includes("text")) input = ["text", ...input];

    let reasoning = false;
    let thinkingLevelMap;
    const levels = gateway.reasoning?.effort?.levels;
    const reasoningSupported = raw.supports_reasoning === true || gateway.reasoning?.supported === true;
    if (config.advertiseReasoning && reasoningSupported && Array.isArray(levels) && levels.length > 0) {
      thinkingLevelMap = {};
      for (const level of THINKING_LEVELS) {
        if (level === "off") thinkingLevelMap.off = levels.includes("off") ? "off" : null;
        else if (levels.includes(level)) thinkingLevelMap[level] = level;
        else thinkingLevelMap[level] = null;
      }
      reasoning = true;
    }

    out.push({
      id: raw.id,
      name: typeof raw.display_name === "string" && raw.display_name
        ? raw.display_name
        : typeof raw.name === "string" && raw.name ? raw.name : raw.id,
      contextWindow,
      maxTokens,
      input,
      reasoning,
      thinkingLevelMap,
    });
  }

  let filtered = out;
  const include = safeRegExp(config.includeModelPattern);
  if (include) filtered = filtered.filter((model) => include.test(model.id));
  const exclude = safeRegExp(config.excludeModelPattern);
  if (exclude) filtered = filtered.filter((model) => !exclude.test(model.id));
  return filtered;
}

async function fetchGatewayModels(baseUrl, key, signal) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}/models`;
  const response = await fetch(url, {
    headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
    signal,
    redirect: "error",
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok) {
    const detail = data?.error?.message ?? data?.message ?? `HTTP ${response.status}`;
    const error = new Error(`模型网关 /models 失败: ${detail}`);
    error.status = response.status;
    throw error;
  }
  return Array.isArray(data?.data) ? data.data : [];
}

/* ------------------------------------------------------------------ */
/* pi-ai 适配器                                                         */
/* ------------------------------------------------------------------ */

function toPiModel(info, baseUrl) {
  return {
    id: info.id,
    name: info.name,
    api: "openai-completions",
    provider: PROVIDER,
    baseUrl,
    input: info.input,
    cost: { ...NO_COST },
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    reasoning: info.reasoning,
    ...(info.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: info.thinkingLevelMap }),
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: info.reasoning,
      supportsUsageInStreaming: true,
      maxTokensField: "max_tokens",
      supportsFinishReason: true,
      supportsStrictMode: false,
      supportsMidConvoSystemMessages: false,
    },
  };
}

function buildProfiles(models, baseUrl) {
  const piProvider = createProvider({
    id: PROVIDER,
    name: DISPLAY_NAME,
    baseUrl,
    auth: {
      apiKey: {
        name: "Coding Plan API Key",
        async resolve({ credential }) {
          const apiKey = credential?.key;
          if (typeof apiKey !== "string" || apiKey.length === 0) return undefined;
          return { auth: { apiKey }, source: DISPLAY_NAME };
        },
      },
    },
    models: models.map((model) => toPiModel(model, baseUrl)),
    api: openAICompletionsApi(),
  });
  return new Map([
    [
      PROVIDER,
      {
        provider: PROVIDER,
        displayName: DISPLAY_NAME,
        streamIdleTimeoutMs: 600_000,
        // Image request budgets required by dsh-llm-pi-ai / dsh-attachment-local.
        // Without these the request target width is undefined and image turns
        // fail with "Image request width must be a positive integer.".
        maxRequestImageBytes: 20 * 1024 * 1024,
        requestImagePixelBudget: 4194304,
        requestImageMaxBytes: 1024 * 1024,
        retryPolicy: resolveRetryPolicy(undefined, `${name} retryPolicy`),
        configuredMaxTokens: new Map(),
        modelErrors: new Map(),
        piProvider,
      },
    ],
  ]);
}

function settingsNamespaceOf(ctx) {
  const entryId = ctx?.fiber?.entry?.options?.id;
  return typeof entryId === "string" && entryId.length > 0 ? entryId : PRODUCT_ID;
}

/* ------------------------------------------------------------------ */
/* 持久化设置：网页登录 token、手动停用的模型                           */
/* ------------------------------------------------------------------ */

function settingsFilePath() {
  const override = process.env.CODING_PLAN_SETTINGS_FILE;
  if (typeof override === "string" && override.trim()) return override.trim();
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), ".dsh");
  return path.join(home, "dsh-connect-coding-plan.json");
}

function normalizeAccount(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  if (typeof raw.id !== "string" || raw.id.length === 0) return undefined;
  if (typeof raw.token !== "string" || raw.token.length < 20) return undefined;
  return {
    id: raw.id,
    label: (() => {
      const rawLabel = typeof raw.label === "string" ? raw.label.trim() : "";
      const migrated = rawLabel.replace(/^Bohrium\s+用户\s+/, "玻尔Bohrium 用户 ");
      return migrated.length > 0 ? migrated : `玻尔Bohrium 用户 ${raw.id}`;
    })(),
    token: raw.token,
    source: raw.source === "web-login" ? "web-login" : "scix-webview-storage",
    addedAt: typeof raw.addedAt === "number" ? raw.addedAt : Date.now(),
    expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : null,
  };
}

function normalizeModelSettings(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object") continue;
    const entry = {};
    if (typeof value.images === "boolean") entry.images = value.images;
    if (typeof value.defaultReasoningEffort === "string" && value.defaultReasoningEffort.length > 0) {
      entry.defaultReasoningEffort = value.defaultReasoningEffort;
    }
    if (Object.keys(entry).length > 0) out[id] = entry;
  }
  return out;
}

function readPersistedSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFilePath(), "utf8"));
    const accounts = [];
    if (Array.isArray(parsed?.accounts)) {
      for (const raw of parsed.accounts) {
        const account = normalizeAccount(raw);
        if (account && !accounts.some((item) => item.id === account.id)) accounts.push(account);
      }
    }
    return {
      accounts,
      activeAccountId: typeof parsed?.activeAccountId === "string" && parsed.activeAccountId.length > 0
        ? parsed.activeAccountId
        : undefined,
      autoSwitchAccounts: parsed?.autoSwitchAccounts !== false,
      loggedOut: parsed?.loggedOut === true,
      webToken: typeof parsed?.webToken === "string" && parsed.webToken.length > 0 ? parsed.webToken : undefined,
      disabledModelIds: Array.isArray(parsed?.disabledModelIds)
        ? parsed.disabledModelIds.filter((id) => typeof id === "string")
        : [],
      modelSettings: normalizeModelSettings(parsed?.modelSettings),
    };
  } catch {
    return {
      accounts: [],
      activeAccountId: undefined,
      autoSwitchAccounts: true,
      loggedOut: false,
      webToken: undefined,
      disabledModelIds: [],
      modelSettings: {},
    };
  }
}

function writePersistedSettings(settings) {
  const file = settingsFilePath();
  const accounts = Array.isArray(settings.accounts)
    ? settings.accounts.map(normalizeAccount).filter(Boolean)
    : [];
  const payload = {
    ...(typeof settings.webToken === "string" && settings.webToken.length > 0 ? { webToken: settings.webToken } : {}),
    accounts,
    ...(typeof settings.activeAccountId === "string" && settings.activeAccountId.length > 0
      ? { activeAccountId: settings.activeAccountId }
      : {}),
    autoSwitchAccounts: settings.autoSwitchAccounts !== false,
    loggedOut: settings.loggedOut === true,
    disabledModelIds: [...new Set(Array.isArray(settings.disabledModelIds) ? settings.disabledModelIds : [])],
    modelSettings: normalizeModelSettings(settings.modelSettings),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, file);
    return true;
  } catch {
    return false;
  }
}

function tokenInfo(token) {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload !== "object") return {};
  const identity = payload.identity && typeof payload.identity === "object" ? payload.identity : {};
  const rawId = identity.userId ?? identity.bizUserId ?? payload.userId ?? payload.user_id;
  const info = {};
  if (rawId !== undefined && rawId !== null && String(rawId).length > 0) info.userId = String(rawId);
  if (typeof payload.exp === "number") info.expiresAt = payload.exp * 1000;
  return info;
}

function sameOriginRequest(req) {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin.length === 0) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
  ));
}

const PLATFORM_LOGIN_URL = "https://platform.bohrium.com/login";

/** 网页登录页：内嵌 Bohrium 平台登录 iframe，收到平台 postMessage 的 token 后回传宿主保存。 */
function loginPageHtml(platformLoginUrl) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>玻尔Bohrium 网页登录</title>
<style>
  :root { color-scheme: light dark; }
  html, body { height: 100%; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; display: flex; flex-direction: column; }
  header { padding: 10px 14px; font-size: 13px; line-height: 1.5; border-bottom: 1px solid rgba(128,128,128,.25); }
  #cp-status { opacity: .75; font-size: 12px; }
  #cp-status.err { color: #d03050; opacity: 1; }
  iframe { border: 0; flex: 1; width: 100%; min-height: 0; background: #fff; }
</style>
</head>
<body>
<header>
  <div>请在上方窗口完成玻尔Bohrium 登录，登录成功后会自动返回。</div>
  <div id="cp-status">等待登录…</div>
</header>
<iframe id="cp-login-frame" src="${escapeHtml(platformLoginUrl)}" allow="clipboard-read; clipboard-write"></iframe>
<script>
(function () {
  var statusEl = document.getElementById('cp-status');
  var finished = false;
  function show(kind, text) {
    statusEl.className = kind === 'err' ? 'err' : '';
    statusEl.textContent = text;
  }
  function success() {
    if (finished) return;
    finished = true;
    show('ok', '登录成功，正在返回…');
    try {
      if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'codingplan-login', ok: true }, window.location.origin);
      if (window.opener) window.opener.postMessage({ type: 'codingplan-login', ok: true }, window.location.origin);
    } catch (e) {}
    setTimeout(function () { try { window.close(); } catch (e) {} }, 900);
  }
  window.addEventListener('message', function (event) {
    if (event.origin !== 'https://platform.bohrium.com') return;
    var data = event.data || {};
    var token = typeof data.token === 'string' ? data.token : '';
    if (!token || data.brm_auth_code) return;
    show('ok', '已获取登录信息，正在校验…');
    fetch('login', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ token: token })
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) { return { ok: response.ok, body: body }; });
    }).then(function (result) {
      if (result.ok && result.body && result.body.ok) success();
      else show('err', '登录校验失败：' + ((result.body && (result.body.error || result.body.lastError)) || '未知错误'));
    }).catch(function (error) {
      show('err', '登录请求失败：' + (error && error.message ? error.message : String(error)));
    });
  });
})();
</script>
</body>
</html>`;
}

/* ------------------------------------------------------------------ */
/* 插件入口                                                             */
/* ------------------------------------------------------------------ */

export function apply(ctx, config) {
  const settingsNs = settingsNamespaceOf(ctx);
  const logger = ctx.logger;
  const persisted = readPersistedSettings();
  const state = {
    accounts: persisted.accounts,
    activeAccountId: persisted.activeAccountId,
    autoSwitchAccounts: persisted.autoSwitchAccounts,
    loggedOut: persisted.loggedOut,
    webToken: persisted.webToken,
    key: null,
    account: null,
    tokenSource: null,
    models: [],
    refreshedAt: null,
    lastError: null,
  };
  /** 用户取消勾选（停用）的模型 id；默认全部启用，新模型自动启用。 */
  const disabledModelIds = new Set(persisted.disabledModelIds);
  /** 每模型设置：{ [id]: { images?: boolean, defaultReasoningEffort?: string } } */
  const modelSettings = persisted.modelSettings;
  const persistSettings = () =>
    writePersistedSettings({
      accounts: state.accounts,
      activeAccountId: state.activeAccountId,
      autoSwitchAccounts: state.autoSwitchAccounts,
      loggedOut: state.loggedOut,
      webToken: state.webToken,
      disabledModelIds: [...disabledModelIds],
      modelSettings,
    });
  const resolver = createKeyResolver(config, state);

  let models = [];
  // Seed an empty profile before registerAdapter: providerInfo() reads the
  // profile's displayName, so an empty Map at registration time would make the
  // host cache the raw provider id ("codingplan") as the picker group name.
  let profiles = buildProfiles([], config.baseUrl);
  let modelsLoadedAt = 0;
  let loadPromise;
  let loaded = false;
  let stopped = false;
  /** 流式调用失败换号时正在尝试的账号；undefined 表示按当前 active 账号解析。 */
  let focusAccountId;

  const activeAccount = () =>
    state.accounts.find((item) => item.id === state.activeAccountId) ?? state.accounts[0] ?? null;

  const orderedAccounts = () => {
    const active = activeAccount();
    const list = [];
    if (active) list.push(active);
    if (state.autoSwitchAccounts) {
      for (const account of state.accounts) {
        if (!list.some((item) => item.id === account.id)) list.push(account);
      }
    }
    return list;
  };

  /**
   * 模型选择器旁的余额读数：短缓存地重新读一次门户 overview。
   * 只读当前账号；失败保留上一次的值，不打断对话。
   */
  let balanceRefreshedAt = 0;
  let balancePromise;
  const refreshBalance = async (force) => {
    if (state.loggedOut || state.accounts.length === 0) return null;
    if (!force && state.account && Date.now() - balanceRefreshedAt < 15_000) return state.account;
    if (balancePromise) return balancePromise;
    const account = activeAccount();
    if (!account) return state.account ?? null;
    const pending = (async () => {
      try {
        const overview = await portalRequest(config.portalUrl, "overview", account.token, {});
        const next = accountFromOverview(overview);
        if (next) {
          state.account = next;
          balanceRefreshedAt = Date.now();
        }
      } catch {
        // 保留上一次读数
      }
      return state.account ?? null;
    })().finally(() => {
      balancePromise = undefined;
    });
    balancePromise = pending;
    return pending;
  };
  /** 账号池里所有账号的余额（弹出面板用；只在面板打开/刷新时拉）。 */
  const accountBalanceCache = new Map();
  const accountBalanceErrors = new Map();
  let accountBalancesAt = 0;
  let accountBalancesPromise;
  const refreshAccountBalances = async (force) => {
    if (state.loggedOut || state.accounts.length === 0) return;
    if (!force && accountBalancesAt > 0 && Date.now() - accountBalancesAt < 15_000) return;
    if (accountBalancesPromise) return accountBalancesPromise;
    const snapshotAccounts = state.accounts.slice();
    accountBalancesPromise = (async () => {
      await Promise.all(snapshotAccounts.map(async (account) => {
        try {
          const overview = await portalRequest(config.portalUrl, "overview", account.token, {});
          const view = accountFromOverview(overview);
          if (!view) {
            accountBalanceErrors.set(account.id, "门户没有返回账户余额");
            return;
          }
          accountBalanceCache.set(account.id, view);
          accountBalanceErrors.delete(account.id);
          if (account.id === state.activeAccountId) {
            state.account = view;
            balanceRefreshedAt = Date.now();
          }
        } catch (error) {
          accountBalanceErrors.set(account.id, error instanceof Error ? error.message : String(error));
        }
      }));
      accountBalancesAt = Date.now();
    })().finally(() => {
      accountBalancesPromise = undefined;
    });
    return accountBalancesPromise;
  };

  /** 切换/增删账号后使余额缓存失效，让读数马上按新账号获取。 */
  const invalidateBalance = () => {
    balanceRefreshedAt = 0;
    accountBalancesAt = 0;
  };

  /* ---- 本轮光子消耗：按 Bohrium 门户模型价格把 token 用量折算成光子 ---- */

  let priceTiers = new Map();
  /** 门户模型条目原文（用于读取上游可能给出的促销标签）。 */
  let priceCatalog = new Map();
  let priceLoadedAt = 0;
  let pricePromise;

  /** 从门户拉一次模型价格表（CNY / 百万 token），缓存 10 分钟。 */
  const ensurePriceTiers = async () => {
    if (priceTiers.size > 0 && Date.now() - priceLoadedAt < 10 * 60_000) return priceTiers;
    if (pricePromise) return pricePromise;
    const account = activeAccount();
    if (!account || state.loggedOut) return priceTiers;
    pricePromise = (async () => {
      try {
        const raw = await portalRequest(config.portalUrl, "models", account.token, {});
        const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
        const next = new Map();
        const nextCatalog = new Map();
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const id = item.id ?? item.model;
          if (typeof id !== "string" || id.length === 0) continue;
          nextCatalog.set(id, item);
          if (Array.isArray(item.prices) && item.prices.length > 0) next.set(id, item.prices);
        }
        if (next.size > 0) {
          priceTiers = next;
          priceCatalog = nextCatalog;
          priceLoadedAt = Date.now();
        }
      } catch {
        // 拿不到价格时静默跳过本轮光子折算，不影响模型调用
      }
      return priceTiers;
    })().finally(() => {
      pricePromise = undefined;
    });
    return pricePromise;
  };

  /* ---- 模型倍率：直接取玻尔Bohrium 官方 Agent 模型目录的 usageMultiplier ---- */

  let officialModelMap = new Map();
  let officialCatalogEntries = [];
  let officialLoadedAt = 0;
  let officialPromise;
  let officialError = null;

  const normalizeModelKey = (value) => String(value ?? "").toLowerCase().replace(/[\s._\-]+/g, "");

  /** 从官方模型目录（sb-cloud.bohrium.com/api/v1/models?tag=shrimp-brain-v2）读官方倍率与 badge。 */
  const fetchOfficialModels = async (account, signal) => {
    const base = String(config.brainCloudUrl || DEFAULT_BRAIN_CLOUD_URL).replace(/\/+$/, "");
    const url = `${base}/api/v1/models?tag=${encodeURIComponent(OFFICIAL_MODEL_TAG)}`;
    const response = await fetch(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${account.token}` },
      credentials: "omit",
      signal: signal ?? AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`官方模型目录请求失败（HTTP ${response.status}）`);
    return response.json();
  };

  /**
   * 拉官方模型目录并映射到门户模型 id。
   * 官方只给部分模型标了 usageMultiplier；目录里没有的模型返回 undefined（界面上不显示倍率），
   * 不再用门户价格自行折算，避免和官方界面数字对不上。
   */
  const ensureOfficialModels = async (force) => {
    if (!force && officialLoadedAt > 0 && Date.now() - officialLoadedAt < 10 * 60_000) return officialModelMap;
    if (officialPromise) return officialPromise;
    const account = activeAccount();
    if (!account || state.loggedOut) return officialModelMap;
    officialPromise = (async () => {
      try {
        const payload = await fetchOfficialModels(account);
        const entries = Array.isArray(payload?.data) ? payload.data : [];
        const usable = [];
        for (const item of entries) {
          if (!item || typeof item !== "object") continue;
          const presentation = item.presentation && typeof item.presentation === "object" ? item.presentation : {};
          if (presentation.visible === false) continue;
          const multiplier = Number(presentation.usageMultiplier);
          if (!Number.isFinite(multiplier) || multiplier < 0) continue;
          usable.push({
            officialId: typeof item.id === "string" ? item.id : "",
            provider: typeof item.provider === "string" && item.provider ? item.provider : "sigma",
            optionId: `${typeof item.provider === "string" && item.provider ? item.provider : "sigma"}/${typeof item.id === "string" ? item.id : ""}`,
            officialName: typeof presentation.name === "string" && presentation.name
              ? presentation.name
              : (typeof item.name === "string" ? item.name : ""),
            multiplier,
            badge: typeof presentation.badge === "string" ? presentation.badge : "",
            description: typeof presentation.description === "string" ? presentation.description : "",
            input: Array.isArray(item.input)
              ? item.input.filter((modality) => modality === "text" || modality === "image")
              : ["text"],
            reasoningEfforts: Array.isArray(item.reasoning_efforts)
              ? item.reasoning_efforts.filter((level) => typeof level === "string")
              : (typeof item.reasoning_effort === "string" ? [item.reasoning_effort] : []),
          });
        }
        const next = new Map();
        for (const official of usable) {
          const alias = OFFICIAL_MODEL_ALIASES.find((item) => item.officialId === official.officialId);
          if (alias) for (const modelId of alias.modelIds) next.set(modelId, official);
          if (official.officialId) next.set(official.officialId, official);
        }
        const named = usable
          .map((official) => ({ official, key: normalizeModelKey(official.officialName) }))
          .filter((item) => item.key.length > 0);
        for (const model of models) {
          if (next.has(model.id)) continue;
          const keys = [normalizeModelKey(model.id), normalizeModelKey(model.name)];
          const hit = named.find((item) => keys.includes(item.key));
          if (hit) {
            next.set(model.id, hit.official);
            continue;
          }
          // 门户带版本后缀、官方省掉的情况，如 "DeepSeek V4 Pro 0813" ↔ "DeepSeek V4 Pro"；
          // 只接受纯数字后缀，避免把 "Kimi K3.1 Pro" 误配到 "Kimi K3"。
          const modelKey = normalizeModelKey(model.name);
          const prefixed = named.find((item) =>
            modelKey.length > item.key.length &&
            modelKey.startsWith(item.key) &&
            /^\d+$/.test(modelKey.slice(item.key.length)));
          if (prefixed) next.set(model.id, prefixed.official);
        }
        // 门户模型 id 本身与官方模型 id 相同的（kimi-k3 / glm-5.4 / qwen4-max 等）上面已按 id 命中。
        officialModelMap = next;
        officialCatalogEntries = entries;
        officialLoadedAt = Date.now();
        officialError = null;
      } catch (error) {
        officialError = error instanceof Error ? error.message : String(error);
      } finally {
        officialPromise = undefined;
      }
      return officialModelMap;
    })();
    return officialPromise;
  };

  /** 官方目录 id 映射到 DSH 里的模型 id（保持已有的模型 id 与逐模型设置不失效）。 */
  const officialModelIdFor = (officialId) => {
    const alias = OFFICIAL_MODEL_ALIASES.find((item) => item.officialId === officialId);
    return alias ? alias.modelIds[0] : officialId;
  };

  /** 用官方网页会话目录构建 DSH 模型目录（只含官方可见、带 usageMultiplier 的对话模型）。 */
  const buildWebModels = () => {
    const entries = officialCatalogEntries
      .filter((item) => item && typeof item === "object")
      .map((item) => ({
        item,
        presentation: item.presentation && typeof item.presentation === "object" ? item.presentation : {},
      }))
      .filter(({ item, presentation }) =>
        presentation.visible !== false &&
        typeof item.id === "string" && item.id.length > 0 &&
        Number.isFinite(Number(presentation.usageMultiplier)))
      .sort((a, b) => (Number(a.presentation.sortOrder) || 0) - (Number(b.presentation.sortOrder) || 0));
    const out = [];
    for (const { item, presentation } of entries) {
      const modelId = officialModelIdFor(item.id);
      const contextWindow = numberOr(item.context_window, config.defaultContextWindow);
      let maxTokens = numberOr(item.max_output_tokens, config.defaultMaxTokens);
      if (maxTokens !== undefined && contextWindow !== undefined && maxTokens > contextWindow) maxTokens = contextWindow;
      const efforts = Array.isArray(item.reasoning_efforts)
        ? item.reasoning_efforts.filter((level) => typeof level === "string")
        : (typeof item.reasoning_effort === "string" ? [item.reasoning_effort] : []);
      let reasoning = false;
      let thinkingLevelMap;
      if (config.advertiseReasoning && efforts.length > 0) {
        thinkingLevelMap = {};
        for (const level of THINKING_LEVELS) {
          if (level === "off") thinkingLevelMap.off = efforts.includes("off") ? "off" : null;
          else if (efforts.includes(level)) thinkingLevelMap[level] = level;
          else thinkingLevelMap[level] = null;
        }
        reasoning = efforts.some((level) => level !== "off");
      }
      out.push({
        id: modelId,
        // 图片输入按官方模型目录的 input 开放：DeepSeek V4.1 Flash 1214 / V4 Pro 为纯文本，
        // Kimi K3 / K3.1 Pro、GLM-5.3-Flash / 5.4、Qwen4-Max 支持图片；逐模型设置里还能关掉。
        input: Array.isArray(item.input) && item.input.includes("image") ? ["text", "image"] : ["text"],
        name: typeof presentation.name === "string" && presentation.name
          ? presentation.name
          : (typeof item.name === "string" && item.name ? item.name : modelId),
        contextWindow: contextWindow ?? config.defaultContextWindow,
        maxTokens: maxTokens ?? config.defaultMaxTokens,
        reasoning,
        thinkingLevelMap,
        webOptionId: `${typeof item.provider === "string" && item.provider ? item.provider : "sigma"}/${item.id}`,
      });
    }
    let filtered = out;
    const include = safeRegExp(config.includeModelPattern);
    if (include) filtered = filtered.filter((model) => include.test(model.id));
    const exclude = safeRegExp(config.excludeModelPattern);
    if (exclude) filtered = filtered.filter((model) => !exclude.test(model.id));
    return filtered;
  };

  const modelMetaFor = (modelId) => {
    const tiers = priceTiers.get(modelId);
    const hasTiers = Array.isArray(tiers) && tiers.length > 0;
    const official = officialModelMap.get(modelId);
    if (!hasTiers && !official) return undefined;
    const first = hasTiers ? (tiers[0] ?? {}) : {};
    const rate = (value) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };
    const tags = [];
    const addTag = (value) => {
      if (typeof value !== "string") return;
      const text = value.trim();
      if (text && !tags.includes(text)) tags.push(text);
    };
    for (const tag of deriveModelTags(priceCatalog.get(modelId), tiers)) addTag(tag);
    if (official?.badge) {
      for (const part of official.badge.split(/[·|,，]/)) addTag(part);
    }
    return {
      multiplier: official ? official.multiplier : null,
      multiplierSource: official ? "official" : null,
      officialName: official?.officialName ?? null,
      officialBadge: official?.badge || null,
      inputPrice: rate(first.input),
      outputPrice: rate(first.output),
      cacheReadPrice: rate(first.cache_read),
      cacheWritePrice: rate(first.cache_write),
      tiers: hasTiers ? tiers.length : null,
      tags: tags.slice(0, 3),
    };
  };

  const buildModelMeta = () => {
    const out = {};
    for (const model of models) {
      const meta = modelMetaFor(model.id);
      if (meta) out[model.id] = meta;
    }
    return out;
  };

  /**
   * 给一次模型调用的 usage 事件补上 Bohrium 光子成本：
   *   CNY = (未缓存输入 × input + 缓存读 × cache_read + 缓存写 × cache_write + 输出 × output) / 1e6
   *   光子 = CNY × 100（门户套餐价目 1 元 = 100 光子）
   */
  const withPhotonUsage = async (event, modelId) => {
    if (!event || event.type !== "usage" || !event.usage || typeof modelId !== "string" || modelId.length === 0) {
      return event;
    }
    try {
      let tiers = priceTiers.get(modelId);
      if (tiers === undefined) {
        await ensurePriceTiers();
        tiers = priceTiers.get(modelId);
      }
      const priced = photonUsageFromTiers(tiers, event.usage);
      if (!priced) return event;
      return {
        ...event,
        usage: {
          ...event.usage,
          bohriumPhotons: priced.photons,
          bohriumCostCny: priced.costCny,
        },
      };
    } catch {
      return event;
    }
  };

  /** 把一条模型流里的每个 usage 事件都折算成带光子成本的 usage。 */
  async function* withPhotonUsageStream(events, modelId) {
    for await (const event of events) {
      if (event && event.type === "usage") yield await withPhotonUsage(event, modelId);
      else yield event;
    }
  }

  /* ---- 网页会话传输：用 www.bohrium.com 网页登录 token 调 /api/v1/chat，消耗账号光子 ---- */

  const webBaseUrl = () => String(config.brainCloudUrl || DEFAULT_BRAIN_CLOUD_URL).replace(/\/+$/, "");

  const webErrorMessage = (status, data, text) => {
    const code = data && typeof data === "object" ? (data.code ?? data.failureCode) : undefined;
    const raw = data && typeof data === "object"
      ? (typeof data.error === "string" && data.error) ||
        (typeof data.message === "string" && data.message) ||
        (typeof data.code === "string" && data.code) ||
        ""
      : "";
    const fallback = raw || (typeof text === "string" && text.trim()) || `HTTP ${status}`;
    return {
      message: zhErrorText(fallback, code),
      code: status === 401 || status === 403 ? "AUTH" : (typeof code === "string" && code ? code : "WEB_SESSION_ERROR"),
    };
  };

  const WEB_DIRECT_ANSWER_DIRECTIVE = "【重要】直接基于你自己的知识回答，不要调用任何搜索、代码、文件或其他工具，也不要检索资料。";
  const WEB_IMAGE_DIRECT_ANSWER_DIRECTIVE = "【重要】请基于本轮随附的图片回答问题；允许你读取本轮随附的图片文件，但不要调用搜索、代码或其他工具，也不要检索资料。";

  const webApplyDirectAnswer = (text, imageCount = 0) => {
    if (config.webSessionDirectAnswer === false) return text;
    return `${imageCount > 0 ? WEB_IMAGE_DIRECT_ANSWER_DIRECTIVE : WEB_DIRECT_ANSWER_DIRECTIVE}\n\n${text}`;
  };

  const webImageExtension = (mediaType) => {
    const subtype = String(mediaType || "").split("/")[1]?.toLowerCase() || "png";
    return (subtype === "jpeg" ? "jpg" : subtype.replace(/[^a-z0-9]/g, "")) || "png";
  };

  const webImageFileName = (ref, mediaType) => {
    const raw = typeof ref?.name === "string" ? ref.name.trim() : "";
    let name = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 120);
    if (!name) name = `image-${String(ref?.attachmentId ?? randomUUID()).slice(0, 8)}`;
    if (!/\.[A-Za-z0-9]{1,8}$/.test(name)) name += `.${webImageExtension(mediaType)}`;
    return name;
  };

  /** 提取文本；图片块转成占位文本，并把 user 消息里的图片引用收集到 images。 */
  const webTextFromMessage = (message, images, collectImages = false) => {
    const texts = [];
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
      else if (block.type === "image") {
        const ref = block.attachment && typeof block.attachment === "object" ? block.attachment : undefined;
        if (!ref) {
          texts.push("[图片]");
          continue;
        }
        if (collectImages && Array.isArray(images)) {
          const name = webImageFileName(ref, ref.mediaType);
          images.push({ ref, name });
          texts.push(`[图片: ${name}]`);
        } else {
          texts.push("[图片]");
        }
      } else if (block.type === "tool-call" && typeof block.name === "string") {
        texts.push(`[调用工具 ${block.name}] ${typeof block.arguments === "string" ? block.arguments : ""}`);
      }
    }
    return texts.join("");
  };

  /** 每条消息一个稳定摘要，用来判断 DSH 历史是否是在上一轮之后追加的。 */
  const webMessageDigest = (message) => {
    const parts = [];
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text") parts.push(["text", block.text ?? ""]);
      else if (block.type === "image") {
        const ref = block.attachment && typeof block.attachment === "object" ? block.attachment : undefined;
        parts.push(["image", ref?.attachmentId ?? "", ref?.mediaType ?? "", ref?.bytes ?? ""]);
      } else if (block.type === "tool-call") parts.push(["tool-call", block.id ?? "", block.name ?? "", block.arguments ?? ""]);
      else parts.push([String(block.type ?? "")]);
    }
    return createHash("sha256").update(JSON.stringify([message?.role ?? "", parts])).digest("hex");
  };

  const webMessageDigests = (messages) =>
    (Array.isArray(messages) ? messages : []).map(webMessageDigest);

  /** 把 DSH 的消息历史拼成网页 Agent 的 text 输入。 */
  const webPromptFromOptions = (options, images = []) => {
    const parts = [];
    const push = (label, text) => {
      const value = typeof text === "string" ? text.trim() : "";
      if (!value) return;
      parts.push(label ? `[${label}]\n${value}` : value);
    };
    if (typeof options.system === "string") push("", options.system);
    for (const message of Array.isArray(options.messages) ? options.messages : []) {
      if (!message || typeof message !== "object") continue;
      const text = webTextFromMessage(message, images, message.role === "user");
      if (message.role === "assistant") push("助手", text);
      else if (message.role === "tool") push("工具结果", text);
      else if (message.role === "user") push("用户", text);
      else if (message.role === "system" || message.role === "developer") push("", text);
    }
    return parts.join("\n\n");
  };

  /** 复用官方会话时，只取上一轮之后新增的非 assistant 文本和图片。 */
  const webTailText = (messages, fromIndex, images = []) => {
    const list = Array.isArray(messages) ? messages : [];
    const parts = [];
    for (let i = fromIndex; i < list.length; i++) {
      const message = list[i];
      if (!message || typeof message !== "object" || message.role === "assistant") continue;
      const text = webTextFromMessage(message, images, message.role === "user");
      if (!text.trim()) continue;
      if (message.role === "tool") parts.push(`[工具结果]\n${text}`);
      else if (message.role === "user") parts.push(`[用户]\n${text}`);
      else if (message.role === "system" || message.role === "developer") parts.push(text);
    }
    return parts.join("\n\n");
  };

  /** DSH sessionId -> 官方网页会话；只存内存，DSH 重启后自动回到全量发送。 */
  const webSessionStates = new Map();

  const rememberWebSession = (key, officialSessionId, digests, files) => {
    if (typeof key !== "string" || key.length === 0) return;
    webSessionStates.set(key, {
      officialSessionId,
      digests,
      files: files instanceof Map ? files : new Map(),
      updatedAt: Date.now(),
    });
    if (webSessionStates.size > 128) {
      const oldest = [...webSessionStates.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
      if (oldest) webSessionStates.delete(oldest[0]);
    }
  };

  const forgetWebSession = (key) => {
    if (typeof key === "string" && key.length > 0) webSessionStates.delete(key);
  };

  /** 读取 DSH 附件服务里的图片（优先走 pi-ai 同一套请求尺寸/字节目标）。 */
  const readWebImage = async (attachments, adapterInstance, options, ref) => {
    if (!attachments) {
      throw new LlmError("当前环境没有可用的图片附件服务，无法上传图片。", "UNSUPPORTED_CONTENT");
    }
    let target;
    let readError;
    try {
      target = adapterInstance?.imageRequestTarget?.(options.provider, options.model, ref);
    } catch (error) {
      readError = error;
    }
    if (target) {
      try {
        return await attachments.readImageRequest(ref, target, options.signal);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        readError = error;
      }
    }
    let hostPath;
    try {
      hostPath = attachments.imageHostPath?.(ref);
    } catch (error) {
      readError = error;
    }
    if (typeof hostPath === "string" && hostPath.length > 0) {
      const data = await fs.promises.readFile(hostPath);
      return {
        data,
        mediaType: ref.mediaType || "image/png",
        bytes: data.length,
        width: ref.width,
        height: ref.height,
      };
    }
    throw new LlmError(
      `读取图片附件失败：${readError instanceof Error ? readError.message : "没有可用的图片读取方式"}`,
      "UNSUPPORTED_CONTENT",
    );
  };

  /**
   * 把 DSH 的图片附件上传到官方会话文件区（POST metadata → PUT bytes），
   * 返回官方聊天接口需要的 fileIds / fileAttachments。
   */
  const uploadWebImages = async (account, sessionId, base, images, attachments, adapterInstance, options, cache) => {
    const fileIds = [];
    const fileAttachments = [];
    const seenFileIds = new Set();
    for (const image of Array.isArray(images) ? images : []) {
      const ref = image?.ref;
      if (!ref || typeof ref !== "object") continue;
      const cacheKey = typeof ref.attachmentId === "string" && ref.attachmentId.length > 0
        ? ref.attachmentId
        : undefined;
      let uploaded = cacheKey ? cache.get(cacheKey) : undefined;
      if (!uploaded) {
        const prepared = await readWebImage(attachments, adapterInstance, options, ref);
        const data = Buffer.isBuffer(prepared?.data) ? prepared.data : Buffer.from(prepared?.data ?? []);
        if (data.length === 0) throw new LlmError("图片附件内容为空，无法上传。", "UNSUPPORTED_CONTENT");
        const mediaType = typeof prepared?.mediaType === "string" && prepared.mediaType
          ? prepared.mediaType
          : (ref.mediaType || "image/png");
        const sha256 = createHash("sha256").update(data).digest("hex");
        const fileId = randomUUID();
        const name = webImageFileName(ref, mediaType);
        const headers = { Authorization: `Bearer ${account.token}`, Accept: "application/json" };
        let response = await fetch(`${base}/api/v1/sessions/${encodeURIComponent(sessionId)}/files`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ id: fileId, name, mediaType, sizeBytes: data.length, sha256 }),
          signal: options.signal,
        });
        const postText = await response.text();
        let created;
        try {
          created = JSON.parse(postText);
        } catch {}
        if (!response.ok) {
          const detail = typeof created?.message === "string" && created.message ? created.message : postText;
          throw new LlmError(
            `图片上传失败（HTTP ${response.status}）：${String(detail || "未知错误").slice(0, 200)}`,
            response.status === 401 || response.status === 403 ? "AUTH" : "WEB_SESSION_ERROR",
          );
        }
        if (typeof created?.sandboxPath !== "string" || created.sandboxPath.length === 0) {
          throw new LlmError("图片上传没有返回存储路径。", "WEB_SESSION_ERROR");
        }
        response = await fetch(
          `${base}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(created.id || fileId)}/content`,
          {
            method: "PUT",
            headers: { ...headers, "Content-Type": mediaType },
            body: data,
            signal: options.signal,
          },
        );
        const putText = await response.text();
        let ready;
        try {
          ready = JSON.parse(putText);
        } catch {}
        if (!response.ok) {
          const detail = typeof ready?.message === "string" && ready.message ? ready.message : putText;
          throw new LlmError(
            `图片内容上传失败（HTTP ${response.status}）：${String(detail || "未知错误").slice(0, 200)}`,
            response.status === 401 || response.status === 403 ? "AUTH" : "WEB_SESSION_ERROR",
          );
        }
        if (ready?.state && ready.state !== "ready") {
          throw new LlmError(`图片上传未完成（状态：${ready.state}）。`, "WEB_SESSION_ERROR");
        }
        const sandboxPath = ready?.sandboxPath || created.sandboxPath;
        uploaded = {
          id: `sandbox:${sandboxPath}`,
          filename: ready?.name || created.name || name,
          kind: "sandbox",
          fileCategory: "image",
          data: { path: sandboxPath, sessionId },
          path: sandboxPath,
          sourceId: `session:${sessionId}`,
        };
        if (cacheKey) cache.set(cacheKey, uploaded);
      }
      if (!seenFileIds.has(uploaded.id)) {
        seenFileIds.add(uploaded.id);
        fileIds.push(uploaded.id);
        fileAttachments.push(uploaded);
      }
    }
    return { fileIds, fileAttachments };
  };

  const parseSseBlock = (raw) => {
    let event = "message";
    const dataLines = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return undefined;
    let data;
    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      data = dataLines.join("\n");
    }
    return { event, data };
  };

  /**
   * 在官方网页会话里跑一次模型调用：
   *   POST /api/v1/chat {sessionId, agentId:"default", text, modelSelectionOptionId, reasoningEffort?}
   *   GET  /api/v1/chat/stream?workflowId=...  → SSE: reasoning-delta / text-delta / span-end / done
   * DSH 的流式块：reasoning-delta、text-delta、usage、finish。
   */
  async function* webChatStream(account, model, options, adapterInstance) {
    const official = officialModelMap.get(model);
    const optionId = official?.optionId
      ?? (official?.provider && official?.officialId ? `${official.provider}/${official.officialId}` : undefined);
    if (!optionId) {
      throw new LlmError(`模型 ${model} 不在玻尔Bohrium 网页会话目录里，请在 设置 → 玻尔Bohrium 启用受支持的模型。`, "UNSUPPORTED_MODEL");
    }
    const purpose = typeof options.purpose === "string" ? options.purpose : undefined;
    const dshSessionId = typeof options.sessionId === "string" && options.sessionId.length > 0 ? options.sessionId : undefined;
    const stateKey = dshSessionId && purpose === undefined ? `${account.id}::${dshSessionId}` : undefined;
    const digests = webMessageDigests(options.messages);
    const previous = stateKey ? webSessionStates.get(stateKey) : undefined;
    const images = [];
    let uploadedFiles = new Map();
    let sessionId;
    let prompt;
    let reused = false;
    if (
      previous &&
      digests.length > previous.digests.length &&
      previous.digests.every((digest, index) => digest === digests[index])
    ) {
      const tailImages = [];
      const tail = webTailText(options.messages, previous.digests.length, tailImages);
      if (tail.trim() || tailImages.length > 0) {
        sessionId = previous.officialSessionId;
        images.push(...tailImages);
        uploadedFiles = new Map(previous.files instanceof Map ? previous.files : []);
        prompt = webApplyDirectAnswer(tail, images.length);
        reused = true;
      }
    }
    if (!reused) {
      sessionId = randomUUID();
      prompt = webApplyDirectAnswer(webPromptFromOptions(options, images), images.length);
    }
    if (images.length > 0) {
      const modelInfo = models.find((item) => item.id === model);
      if (modelInfo && Array.isArray(modelInfo.input) && !modelInfo.input.includes("image")) {
        throw new LlmError(
          `模型 ${model} 不支持图片输入，请换用支持图片的模型（Kimi K3、GLM-5.3-Flash 等）。`,
          "UNSUPPORTED_CONTENT",
        );
      }
    }
    if (!prompt.trim()) throw new LlmError("网页会话请求内容为空。", "INVALID_REQUEST");
    const base = webBaseUrl();
    const signal = options.signal;

    let nextIndex = 0;
    let reasoningIndex = null;
    let textIndex = null;
    let reasoningOpen = false;
    let textOpen = false;
    let reasoningText = "";
    let textText = "";
    const openReasoning = (delta) => {
      const out = [];
      if (reasoningIndex === null) {
        reasoningIndex = nextIndex++;
        reasoningOpen = true;
        out.push({ type: "block-start", index: reasoningIndex, blockType: "reasoning" });
      }
      if (reasoningOpen) {
        reasoningText += delta;
        out.push({ type: "reasoning-delta", index: reasoningIndex, text: delta });
      }
      return out;
    };
    const openText = (delta) => {
      const out = [];
      if (textIndex === null) {
        textIndex = nextIndex++;
        textOpen = true;
        out.push({ type: "block-start", index: textIndex, blockType: "text" });
      }
      if (textOpen) {
        textText += delta;
        out.push({ type: "text-delta", index: textIndex, text: delta });
      }
      return out;
    };
    const closeBlocks = () => {
      const out = [];
      if (reasoningOpen) {
        reasoningOpen = false;
        out.push({ type: "block-end", index: reasoningIndex, block: { type: "reasoning", text: reasoningText } });
      }
      if (textOpen) {
        textOpen = false;
        out.push({ type: "block-end", index: textIndex, block: { type: "text", text: textText } });
      }
      return out;
    };
    const appendFinalText = (finalText) => {
      if (typeof finalText !== "string" || finalText.length === 0) return [];
      if (textText.length === 0) return openText(finalText);
      if (finalText.startsWith(textText)) {
        const suffix = finalText.slice(textText.length);
        return suffix.length > 0 ? openText(suffix) : [];
      }
      return [];
    };

    try {
      const attached = images.length > 0
        ? await uploadWebImages(
            account,
            sessionId,
            base,
            images,
            ctx.get("attachments"),
            adapterInstance,
            options,
            uploadedFiles,
          )
        : { fileIds: [], fileAttachments: [] };
      const requestBody = { sessionId, agentId: "default", text: prompt, modelSelectionOptionId: optionId };
      if (attached.fileIds.length > 0) {
        requestBody.fileIds = attached.fileIds;
        requestBody.fileAttachments = attached.fileAttachments;
      }
      if (typeof options.reasoningEffort === "string" && options.reasoningEffort.length > 0) {
        const allowed = Array.isArray(official.reasoningEfforts) && official.reasoningEfforts.length > 0
          ? official.reasoningEfforts
          : undefined;
        if (!allowed || allowed.includes(options.reasoningEffort)) requestBody.reasoningEffort = options.reasoningEffort;
      }
      const postRes = await fetch(`${base}/api/v1/chat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${account.token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
          Accept: "application/json",
        },
        body: JSON.stringify(requestBody),
        signal,
      });
      const postText = await postRes.text();
      let postData;
      try {
        postData = JSON.parse(postText);
      } catch {}
      if (!postRes.ok) {
        const info = webErrorMessage(postRes.status, postData, postText);
        const error = new LlmError(info.message, info.code);
        error.status = postRes.status;
        throw error;
      }
      const workflowId = postData?.workflowId;
      if (typeof workflowId !== "string" || workflowId.length === 0) {
        throw new LlmError("网页会话没有返回 workflowId，无法接收回复。", "WEB_SESSION_ERROR");
      }

      const streamRes = await fetch(`${base}/api/v1/chat/stream?workflowId=${encodeURIComponent(workflowId)}`, {
        headers: { Authorization: `Bearer ${account.token}`, Accept: "text/event-stream" },
        signal,
      });
      if (!streamRes.ok) {
        const text = await streamRes.text().catch(() => "");
        let data;
        try {
          data = JSON.parse(text);
        } catch {}
        const info = webErrorMessage(streamRes.status, data, text);
        const error = new LlmError(info.message, info.code);
        error.status = streamRes.status;
        throw error;
      }
      if (!streamRes.body) throw new LlmError("网页会话事件流没有响应体。", "WEB_SESSION_ERROR");

      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let terminalSeen = false;
      let finalText = "";
      let errorMessage = null;
      let errorCode = null;
      let aborted = false;
      const usageBySpan = new Map();

      const handleEvent = (event, data) => {
        const chunks = [];
        if (event === "reasoning-delta") {
          const delta = typeof data?.delta === "string" ? data.delta : "";
          if (delta.length > 0) for (const chunk of openReasoning(delta)) chunks.push(chunk);
        } else if (event === "text-delta") {
          const delta = typeof data?.delta === "string" ? data.delta : (typeof data?.text === "string" ? data.text : "");
          if (delta.length > 0) for (const chunk of openText(delta)) chunks.push(chunk);
        } else if (event === "span-end") {
          if (
            typeof data?.spanId === "string" &&
            (typeof data.inputTokens === "number" || typeof data.outputTokens === "number")
          ) {
            usageBySpan.set(data.spanId, data);
          }
        } else if (event === "done") {
          terminalSeen = true;
          if (data && typeof data === "object") {
            if (typeof data.textAnswer?.text === "string") finalText = data.textAnswer.text;
            if (data.failed || (typeof data.error === "string" && data.error.length > 0)) {
              const raw = typeof data.error === "string" && data.error
                ? data.error
                : (typeof data.failureCode === "string" ? data.failureCode : "网页会话调用失败");
              errorMessage = zhErrorText(raw, data.failureCode || data.code);
              errorCode = data.failureCode || data.code || "WEB_SESSION_ERROR";
            } else if (data.cancelled) {
              aborted = true;
            } else if (data.expired) {
              errorMessage = "网页会话已过期，请重试。";
              errorCode = "SESSION_EXPIRED";
            }
          }
        } else if (event === "error") {
          terminalSeen = true;
          const raw = typeof data === "string"
            ? data
            : (typeof data?.error === "string" && data.error) ||
              (typeof data?.message === "string" && data.message) ||
              (typeof data?.code === "string" && data.code) ||
              "网页会话调用失败";
          errorMessage = zhErrorText(raw, data?.terminal ? data.code : undefined);
          errorCode = data?.code || "WEB_SESSION_ERROR";
        }
        return chunks;
      };

      const feed = (chunk, flush) => {
        buffer += chunk.replace(/\r\n/g, "\n");
        const events = [];
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const parsed = parseSseBlock(block);
          if (parsed) events.push(parsed);
        }
        if (flush && buffer.trim().length > 0) {
          const parsed = parseSseBlock(buffer);
          if (parsed) events.push(parsed);
          buffer = "";
        }
        return events;
      };

      for (;;) {
        const { value, done } = await reader.read();
        const events = feed(done ? decoder.decode() : decoder.decode(value, { stream: true }), done);
        for (const { event, data } of events) {
          for (const chunk of handleEvent(event, data)) yield chunk;
          if (terminalSeen) break;
        }
        if (done || terminalSeen) break;
      }
      try {
        await reader.cancel();
      } catch {}
      if (!terminalSeen) {
        let fallbackSeen = false;
        try {
          const stRes = await fetch(`${base}/api/v1/workflows/${encodeURIComponent(workflowId)}/status`, {
            headers: { Authorization: `Bearer ${account.token}`, Accept: "application/json" },
            signal,
          });
          if (stRes.ok) {
            const st = await stRes.json();
            if (typeof st?.textAnswer === "string") finalText = st.textAnswer;
            if (st?.status === "completed") fallbackSeen = true;
            else if (st?.status === "failed" || st?.state === "failed") {
              errorMessage = zhErrorText(typeof st.error === "string" && st.error ? st.error : "网页会话失败。", st.code);
              errorCode = st.code || "WEB_SESSION_ERROR";
              fallbackSeen = true;
            } else if (st?.status === "cancelled") {
              aborted = true;
              fallbackSeen = true;
            }
          }
        } catch {}
        if (!fallbackSeen && !aborted && !errorMessage) {
          errorMessage = "网页会话事件流意外结束，未收到完成信号。";
          errorCode = "STREAM_CLOSED";
        }
      }

      for (const chunk of appendFinalText(finalText)) yield chunk;
      for (const chunk of closeBlocks()) yield chunk;

      let input = 0;
      let output = 0;
      let cacheRead = 0;
      let cacheWrite = 0;
      let hasUsage = false;
      for (const item of usageBySpan.values()) {
        hasUsage = true;
        input += Number.isFinite(Number(item.inputTokens)) ? Number(item.inputTokens) : 0;
        output += Number.isFinite(Number(item.outputTokens)) ? Number(item.outputTokens) : 0;
        cacheRead += Number.isFinite(Number(item.cacheReadTokens)) ? Number(item.cacheReadTokens) : 0;
        cacheWrite += Number.isFinite(Number(item.cacheWriteTokens)) ? Number(item.cacheWriteTokens) : 0;
      }
      if (!hasUsage) {
        try {
          const tRes = await fetch(`${base}/api/v1/workflows/${encodeURIComponent(workflowId)}/tasks`, {
            headers: { Authorization: `Bearer ${account.token}`, Accept: "application/json" },
            signal,
          });
          if (tRes.ok) {
            const tData = await tRes.json();
            for (const task of Array.isArray(tData?.tasks) ? tData.tasks : []) {
              if (!task || typeof task !== "object") continue;
              if (typeof task.inputTokens !== "number" && typeof task.outputTokens !== "number") continue;
              hasUsage = true;
              input += Number(task.inputTokens) || 0;
              output += Number(task.outputTokens) || 0;
              cacheRead += Number(task.cacheReadTokens) || 0;
              cacheWrite += Number(task.cacheWriteTokens) || 0;
            }
          }
        } catch {}
      }
      if (hasUsage) {
        const uncachedInput = Math.max(0, input - cacheRead - cacheWrite);
        const usage = {
          inputTokens: uncachedInput,
          outputTokens: output,
          totalTokens: input + output,
        };
        if (cacheRead > 0) usage.cacheReadTokens = cacheRead;
        if (cacheWrite > 0) usage.cacheWriteTokens = cacheWrite;
        yield await withPhotonUsage({ type: "usage", usage }, model);
      }
      if (aborted) {
        forgetWebSession(stateKey);
        yield { type: "finish", reason: { kind: "aborted", failure: { message: "网页会话已中止。", code: "ABORTED" } } };
      } else if (errorMessage !== null) {
        forgetWebSession(stateKey);
        yield { type: "finish", reason: { kind: "error", failure: { message: errorMessage, code: errorCode || "WEB_SESSION_ERROR" } } };
      } else {
        // 只有成功结束时才记住官方会话；下一次同一 DSH 会话只发新增的用户文本。
        rememberWebSession(stateKey, sessionId, digests, uploadedFiles);
        yield { type: "finish", reason: { kind: "stop" } };
      }
    } catch (error) {
      forgetWebSession(stateKey);
      for (const chunk of closeBlocks()) yield chunk;
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        yield { type: "finish", reason: { kind: "aborted", failure: { message: "已停止。", code: "ABORTED" } } };
        return;
      }
      const localized = error instanceof LlmError ? error : zhThrown(error);
      yield {
        type: "finish",
        reason: {
          kind: "error",
          failure: {
            message: localized instanceof Error ? localized.message : String(localized),
            code: localized?.code ?? "WEB_SESSION_ERROR",
          },
        },
      };
    }
  }

  const applyActiveDisplay = () => {
    const account = activeAccount();
    state.tokenSource = account ? account.source : null;
    const entry = account ? resolver.peek(account.id) : undefined;
    state.account = entry?.overview ?? null;
    state.key = entry ? { ...entry.meta, source: account.source } : null;
  };

  const activateAccount = (id) => {
    if (!state.accounts.some((item) => item.id === id)) return false;
    if (state.activeAccountId !== id) {
      state.activeAccountId = id;
      persistSettings();
    }
    applyActiveDisplay();
    invalidateBalance();
    return true;
  };

  const clearSessionState = (message) => {
    models = [];
    modelsLoadedAt = 0;
    loaded = false;
    profiles = buildProfiles([], config.baseUrl);
    state.models = [];
    state.account = null;
    state.key = null;
    state.tokenSource = null;
    state.refreshedAt = null;
    state.lastError = message ?? null;
  };

  const emitAdapters = () => {
    try {
      ctx.llm.emitAdaptersUpdated?.();
    } catch {}
  };

  const rememberAccount = (account) => {
    const existing = state.accounts.find((item) => item.id === account.id);
    if (existing) {
      Object.assign(existing, {
        label: existing.label || account.label,
        token: account.token,
        source: account.source,
        expiresAt: account.expiresAt ?? existing.expiresAt ?? null,
      });
    } else {
      state.accounts.push(account);
    }
  };

  // Seed accounts from local desktop (SciX WebView) and the legacy webToken.
  const seedAccounts = () => {
    if (state.loggedOut) return;
    let changed = false;
    for (const entry of scixStoredTokens()) {
      const info = tokenInfo(entry.token);
      if (!info.userId) continue;
      const existing = state.accounts.find((item) => item.id === info.userId);
      if (!existing) {
        state.accounts.push({
          id: info.userId,
          label: `玻尔Bohrium 用户 ${info.userId}`,
          token: entry.token,
          source: entry.source,
          addedAt: Date.now(),
          expiresAt: info.expiresAt ?? null,
        });
        changed = true;
      } else if (existing.source === entry.source && existing.token !== entry.token) {
        existing.token = entry.token;
        existing.expiresAt = info.expiresAt ?? existing.expiresAt ?? null;
        changed = true;
      }
    }
    if (state.webToken) {
      const info = tokenInfo(state.webToken);
      if (info.userId) {
        const existing = state.accounts.find((item) => item.id === info.userId);
        if (!existing) {
          state.accounts.push({
            id: info.userId,
            label: `玻尔Bohrium 用户 ${info.userId}`,
            token: state.webToken,
            source: "web-login",
            addedAt: Date.now(),
            expiresAt: info.expiresAt ?? null,
          });
        } else if (existing.source !== "web-login") {
          existing.token = state.webToken;
          existing.source = "web-login";
        }
      }
      state.webToken = undefined;
      changed = true;
    }
    if (!state.activeAccountId || !state.accounts.some((item) => item.id === state.activeAccountId)) {
      state.activeAccountId = state.accounts[0]?.id ?? null;
      changed = true;
    }
    if (changed) persistSettings();
  };
  seedAccounts();

  const modelOverride = (id) => modelSettings[id] ?? {};
  const effectiveModels = () =>
    models.map((model) => {
      const override = modelOverride(model.id);
      if (override.images === false && model.input.includes("image")) {
        return { ...model, input: model.input.filter((modality) => modality !== "image") };
      }
      return model;
    });

  const levelsOf = (model) =>
    model.thinkingLevelMap
      ? THINKING_LEVELS.filter((level) => level !== "off" && typeof model.thinkingLevelMap[level] === "string")
      : [];

  /**
   * 逐模型默认推理强度：显式配置优先；配置成 "auto" 表示跟随模型默认；
   * 没配置时默认用 low（网页会话下更快、思考更少），否则跟随模型默认。
   */
  const resolveDefaultEffort = (model) => {
    const stored = modelOverride(model.id).defaultReasoningEffort;
    const levels = levelsOf(model);
    if (stored === "auto") return null;
    if (typeof stored === "string" && levels.includes(stored)) return stored;
    return levels.includes("low") ? "low" : (levels.includes("high") ? "high" : null);
  };

  const modelView = (model) => {
    const override = modelOverride(model.id);
    const supportsImage = Array.isArray(model.input) && model.input.includes("image");
    const levels = levelsOf(model);
    const effort = resolveDefaultEffort(model);
    return {
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      input: model.input,
      supportsImage,
      imagesEnabled: supportsImage && override.images !== false,
      reasoning: model.reasoning,
      levels,
      defaultReasoningEffort: effort,
      enabled: !disabledModelIds.has(model.id),
    };
  };

  const applyEnabledModels = () => {
    const enabled = effectiveModels().filter((model) => !disabledModelIds.has(model.id));
    profiles = buildProfiles(enabled, config.baseUrl);
    state.models = models.map(modelView);
  };

  const defaultEffortFor = (modelId) => {
    const model = models.find((item) => item.id === modelId);
    if (!model?.thinkingLevelMap) return undefined;
    return resolveDefaultEffort(model) ?? undefined;
  };

  class CodingPlanAdapter extends PiAiAdapter {
    modelInfo(snapshot, provider, model) {
      const info = super.modelInfo(snapshot, provider, model);
      try {
        const effort = defaultEffortFor(model);
        if (
          effort &&
          info?.reasoning &&
          Array.isArray(info.reasoning.efforts) &&
          info.reasoning.efforts.some((item) => item.id === effort)
        ) {
          return { ...info, reasoning: { ...info.reasoning, defaultEffort: ReasoningEffortId(effort) } };
        }
      } catch {}
      return info;
    }

    /**
     * DSH 的 LlmRuntime 走 prepareCall 冻结 step 快照，后者直接调用本方法，
     * 不会经过子类 stream()。所以默认推理强度、账号池换号和光子折算都挂在这里。
     */
    async *streamWithSnapshot(options, snapshot) {
      const effort = options && options.reasoningEffort === undefined ? defaultEffortFor(options.model) : undefined;
      const finalOptions = effort === undefined ? options : { ...options, reasoningEffort: effort };
      if (config.webSession !== false) {
        await ensureOfficialModels(false);
        yield* webPoolStream(this, finalOptions);
        return;
      }
      yield* poolStream(this, finalOptions, snapshot);
    }
  }

  const resolveApiKeyFor = async (provider, profile, force = false) => {
    if (state.loggedOut) throw new LlmError("已退出登录：请重新扫码登录后再调用模型", "MISSING_CREDENTIAL");
    const ids = [];
    if (focusAccountId) ids.push(focusAccountId);
    else {
      const active = activeAccount();
      if (active) ids.push(active.id);
      for (const account of orderedAccounts()) if (!ids.includes(account.id)) ids.push(account.id);
    }
    if (ids.length === 0) {
      throw new LlmError("还没有登录玻尔Bohrium 账号：请点「网页登录」扫码登录", "MISSING_CREDENTIAL");
    }
    let lastError;
    for (const id of ids) {
      try {
        const entry = await resolver.get(id, force, undefined);
        if (!focusAccountId && id !== state.activeAccountId) activateAccount(id);
        if (id === state.activeAccountId) applyActiveDisplay();
        return entry.key;
      } catch (error) {
        lastError = error;
      }
    }
    throw new LlmError(
      `无法从 Coding Plan 门户取得模型网关 Key：${lastError instanceof Error ? lastError.message : String(lastError)}`,
      "MISSING_CREDENTIAL",
    );
  };

  const adapter = new CodingPlanAdapter({
    profiles: () => profiles,
    resolveApiKey: async (provider, profile) => await resolveApiKeyFor(provider, profile, false),
    auth: {},
    resolveAttachments: () => ctx.get("attachments"),
  });

  /**
   * 账号池自动换号：先缓冲事件，若在产生任何正式输出前就以错误 finish 失败，
   * 换下一个账号重试；成功的账号成为当前账号。
   */
  async function* poolStream(adapterInstance, options, snapshot) {
    const accounts = orderedAccounts();
    const canFailover = state.autoSwitchAccounts === true && accounts.length > 1;
    const activeSnapshot = snapshot ?? adapterInstance.current();
    if (!canFailover) {
      try {
        const raw = PiAiAdapter.prototype.streamWithSnapshot.call(adapterInstance, options, activeSnapshot);
        for await (const event of withPhotonUsageStream(raw, options.model)) {
          yield localizeFinish(event);
        }
      } catch (error) {
        throw zhThrown(error);
      }
      return;
    }
    const previousFocus = focusAccountId;
    let lastErrorFinish;
    try {
      for (let index = 0; index < accounts.length; index++) {
        const account = accounts[index];
        focusAccountId = account.id;
        const buffered = [];
        let committed = false;
        let success = false;
        let retry = false;
        try {
          const stream = withPhotonUsageStream(
            PiAiAdapter.prototype.streamWithSnapshot.call(adapterInstance, options, activeSnapshot),
            options.model,
          );
          for await (const event of stream) {
            if (!committed) {
              if (event.type === "usage") {
                buffered.push(event);
                continue;
              }
              if (event.type === "finish") {
                const failure = event.reason && event.reason.kind === "error";
                if (failure && index < accounts.length - 1 && !options.signal?.aborted) {
                  lastErrorFinish = event;
                  retry = true;
                  break;
                }
                for (const item of buffered) yield localizeFinish(item);
                yield localizeFinish(event);
                if (!failure) success = true;
                committed = true;
                break;
              }
              for (const item of buffered) yield localizeFinish(item);
              buffered.length = 0;
              committed = true;
              success = true;
              yield localizeFinish(event);
              continue;
            }
            yield localizeFinish(event);
          }
        } catch (error) {
          if (committed || index >= accounts.length - 1 || options.signal?.aborted) throw zhThrown(error);
          retry = true;
        }
        if (retry) continue;
        if (success && account.id !== state.activeAccountId) {
          activateAccount(account.id);
        }
        return;
      }
      if (lastErrorFinish) yield localizeFinish(lastErrorFinish);
    } finally {
      focusAccountId = previousFocus;
    }
  }

  /**
   * 网页会话的账号池自动换号：只在产生任何可见输出之前失败时才重试下一个账号。
   */
  async function* webPoolStream(adapterInstance, options) {
    const accounts = orderedAccounts();
    if (accounts.length === 0) {
      throw new LlmError("还没有登录玻尔Bohrium 账号：请点「网页登录」扫码登录", "MISSING_CREDENTIAL");
    }
    const canFailover = state.autoSwitchAccounts === true && accounts.length > 1;
    const attempts = canFailover ? accounts : [activeAccount() ?? accounts[0]];
    const previousFocus = focusAccountId;
    let lastError;
    try {
      for (let index = 0; index < attempts.length; index++) {
        const account = attempts[index];
        focusAccountId = account.id;
        const buffered = [];
        let committed = false;
        let retry = false;
        let success = false;
        let finished = false;
        try {
          for await (const event of webChatStream(account, options.model, options, adapterInstance)) {
            if (!committed) {
              if (event.type === "finish") {
                const failed = event.reason?.kind === "error" || event.reason?.kind === "aborted";
                if (failed && canFailover && index < attempts.length - 1 && !options.signal?.aborted) {
                  lastError = new Error(event.reason?.failure?.message || "网页会话调用失败");
                  retry = true;
                  break;
                }
                for (const item of buffered) yield item;
                buffered.length = 0;
                yield event;
                if (!failed) success = true;
                finished = true;
                break;
              }
              buffered.push(event);
              if (event.type === "usage" || event.type === "block-start" || event.type === "block-end") continue;
              for (const item of buffered) yield item;
              buffered.length = 0;
              committed = true;
              yield event;
              continue;
            }
            yield event;
          }
        } catch (error) {
          if (committed || !canFailover || index >= attempts.length - 1 || options.signal?.aborted) throw zhThrown(error);
          lastError = error;
          retry = true;
        }
        if (retry) continue;
        if (finished && success && account.id !== state.activeAccountId) activateAccount(account.id);
        return;
      }
      if (lastError) throw zhThrown(lastError);
    } finally {
      focusAccountId = previousFocus;
    }
  }

  const loadModels = async (signal, force = false) => {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      try {
        if (state.loggedOut) throw new LlmError("已退出登录：请重新扫码登录后再调用模型", "MISSING_CREDENTIAL");
        if (state.accounts.length === 0) {
          throw new LlmError("还没有登录玻尔Bohrium 账号：请点「网页登录」扫码登录", "MISSING_CREDENTIAL");
        }
        if (config.webSession !== false) {
          await ensureOfficialModels(force);
          if (stopped) return models;
          if (officialCatalogEntries.length === 0) {
            throw new LlmError(
              `读取玻尔Bohrium 网页会话模型目录失败${officialError ? `：${officialError}` : ""}`,
              "MISSING_CREDENTIAL",
            );
          }
          const webModels = buildWebModels();
          if (webModels.length === 0) {
            throw new LlmError("玻尔Bohrium 网页会话模型目录为空，请检查 account 登录态或模型过滤配置。", "MISSING_CREDENTIAL");
          }
          models = webModels;
          applyEnabledModels();
          emitAdapters();
          modelsLoadedAt = Date.now();
          loaded = true;
          state.refreshedAt = Date.now();
          void ensurePriceTiers();
          state.lastError = null;
          return webModels;
        }
        let key = await resolveApiKeyFor(PROVIDER, undefined, false);
        let raw;
        try {
          raw = await fetchGatewayModels(config.baseUrl, key, signal);
        } catch (error) {
          if (error?.status === 401 || error?.status === 403) {
            resolver.invalidate();
            key = await resolveApiKeyFor(PROVIDER, undefined, true);
            raw = await fetchGatewayModels(config.baseUrl, key, signal);
          } else {
            throw error;
          }
        }
        if (stopped) return models;
        const normalized = normalizeModels(raw, config);
        models = normalized;
        applyEnabledModels();
        emitAdapters();
        modelsLoadedAt = Date.now();
        loaded = true;
        state.refreshedAt = Date.now();
        void ensurePriceTiers();
        state.lastError = null;
        return normalized;
      } catch (error) {
        state.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    })().finally(() => {
      loadPromise = undefined;
    });
    return loadPromise;
  };

  const ensureModels = async (signal) => {
    if (state.loggedOut || state.accounts.length === 0) return models;
    if (loaded && models.length > 0) {
      const ttlMs = Math.max(1, config.refreshIntervalMinutes || 30) * 60_000;
      if (Date.now() - modelsLoadedAt < ttlMs) return models;
    }
    try {
      return await loadModels(signal);
    } catch (error) {
      logger?.warn?.(`${PRODUCT_ID}: 模型目录加载失败（稍后重试）：${error instanceof Error ? error.message : String(error)}`);
      if (loaded) return models;
      throw error;
    }
  };

  // Register synchronously so the Models settings page sees the provider even
  // before the first network refresh completes.
  ctx.llm.registerAdapter([PROVIDER], adapter);
  ctx.llm.registerConfigurableProviders([
    {
      provider: PROVIDER,
      displayName: DISPLAY_NAME,
      settingsNs,
      settingsPath: [],
      declared: false,
    },
  ]);
  ctx.llm.registerModelDiscovery(settingsNs, async (request, signal) => {
    const list = await ensureModels(signal);
    return list.filter((model) => !disabledModelIds.has(model.id)).map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      inputModalities: model.input,
    }));
  });

  /* ---- UI 状态接口（只暴露脱敏后的账号/Key 元数据与模型清单） ---- */

  const routeBase = `/plugins/${PRODUCT_ID}`;
  const accountView = (account) => ({
    id: account.id,
    label: account.label || `玻尔Bohrium 用户 ${account.id}`,
    source: account.source,
    addedAt: account.addedAt ?? null,
    expiresAt: account.expiresAt ?? null,
    active: account.id === state.activeAccountId,
  });
  const snapshot = () => ({
    ok: state.lastError === null && state.models.length > 0,
    provider: PROVIDER,
    displayName: DISPLAY_NAME,
    baseUrl: config.baseUrl,
    portalUrl: config.portalUrl,
    brainCloudUrl: config.brainCloudUrl || DEFAULT_BRAIN_CLOUD_URL,
    webSession: config.webSession !== false,
    account: state.account,
    key: state.key,
    tokenSource: state.tokenSource,
    accounts: state.accounts.map(accountView),
    activeAccountId: state.activeAccountId ?? null,
    autoSwitchAccounts: state.autoSwitchAccounts === true,
    loggedIn: !state.loggedOut && state.accounts.length > 0,
    loggedOut: state.loggedOut === true,
    desktopAvailable: scixStoredTokens().length > 0,
    webLoginAvailable: state.accounts.some((account) => account.source === "web-login"),
    modelCount: state.models.length,
    enabledModelCount: state.models.filter((model) => model.enabled !== false).length,
    disabledModelIds: [...disabledModelIds],
    models: state.models,
    refreshedAt: state.refreshedAt,
    lastError: state.lastError,
    loading: loadPromise !== undefined,
  });

  const sendJson = (res, status, body) => {
    if (res.headersSent) return;
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(body));
  };

  ctx.inject(["webServer"], (webCtx) => {
    const postJson = async (req, res) => {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method not allowed" });
        return undefined;
      }
      if (!sameOriginRequest(req)) {
        sendJson(res, 403, { error: "origin not allowed" });
        return undefined;
      }
      try {
        return await readJsonBody(req);
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return undefined;
      }
    };

    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/status`,
      handler: async (req, res) => {
        if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        sendJson(res, 200, snapshot());
      },
    }));

    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/refresh`,
      handler: async (req, res) => {
        const body = await postJson(req, res);
        if (body === undefined) return;
        resolver.invalidate();
        try {
          await loadModels(undefined, true);
        } catch {
          // snapshot() carries lastError for the card
        }
        invalidateBalance();
        sendJson(res, 200, snapshot());
      },
    }));

    // 模型选择器旁的玻尔光子余额读数（轻量接口，不返回模型清单）
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/balance`,
      handler: async (req, res) => {
        if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        const account = await refreshBalance(false);
        const loggedIn = !state.loggedOut && state.accounts.length > 0;
        sendJson(res, 200, {
          ok: loggedIn && account !== null,
          provider: PROVIDER,
          displayName: DISPLAY_NAME,
          loggedIn,
          account,
          refreshedAt: balanceRefreshedAt || null,
        });
      },
    }));

    // 弹出面板：当前账号池里每个账号的光子余额；POST 强制刷新
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/balance/accounts`,
      handler: async (req, res) => {
        if (req.method !== "GET" && req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
        if (req.method === "POST") {
          if (!sameOriginRequest(req)) return sendJson(res, 403, { error: "origin not allowed" });
          try {
            await readJsonBody(req);
          } catch {}
          await refreshAccountBalances(true);
        } else {
          await refreshAccountBalances(false);
        }
        const loggedIn = !state.loggedOut && state.accounts.length > 0;
        const accounts = state.accounts.map((account) => {
          const balance = accountBalanceCache.get(account.id);
          return {
            ...accountView(account),
            photon: balance?.photon ?? null,
            balanceCny: balance?.balanceCny ?? null,
            paygEnabled: balance?.paygEnabled ?? null,
            planCount: balance?.planCount ?? null,
            error: accountBalanceErrors.get(account.id) ?? null,
          };
        });
        sendJson(res, 200, {
          ok: loggedIn,
          provider: PROVIDER,
          displayName: DISPLAY_NAME,
          loggedIn,
          accounts,
          activeAccountId: state.activeAccountId ?? null,
          refreshedAt: accountBalancesAt || null,
        });
      },
    }));

    // 模型选择器的倍率/标签元数据。倍率直接取玻尔Bohrium 官方 Agent 模型目录的 usageMultiplier；
    // 官方目录没给的模型不显示倍率（不再自行按价格折算），标签只渲染上游实际给出的字段。
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/models/meta`,
      handler: async (req, res) => {
        if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        try {
          await Promise.allSettled([ensurePriceTiers(), ensureOfficialModels()]);
        } catch {}
        sendJson(res, 200, {
          ok: true,
          official: {
            loaded: officialLoadedAt > 0,
            count: officialModelMap.size,
            error: officialError,
            updatedAt: officialLoadedAt || null,
            source: `${String(config.brainCloudUrl || DEFAULT_BRAIN_CLOUD_URL).replace(/\/+$/, "")}/api/v1/models?tag=${OFFICIAL_MODEL_TAG}`,
          },
          note: "倍率来自玻尔Bohrium 官方模型目录的 usageMultiplier（如 DeepSeek V4.1 Flash 1214 = 0.11x）；官方目录没给的模型不显示倍率",
          models: buildModelMeta(),
        });
      },
    }));

    // 网页登录页 + 平台 token 回传
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/login`,
      handler: async (req, res) => {
        if (req.method === "GET") {
          const host = typeof req.headers.host === "string" && req.headers.host ? req.headers.host : "127.0.0.1";
          const forwardedProto = req.headers["x-forwarded-proto"];
          const proto = typeof forwardedProto === "string" && forwardedProto.trim()
            ? forwardedProto.split(",")[0].trim()
            : "http";
          const params = new URLSearchParams({
            business: "Bohrium",
            lang: "zh-CN",
            redirect: `${proto}://${host}${routeBase}/login`,
            _t: String(Date.now()),
          });
          const html = loginPageHtml(`${PLATFORM_LOGIN_URL}?${params.toString()}`);
          if (res.headersSent) return;
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-frame-options": "SAMEORIGIN",
          });
          res.end(html);
          return;
        }
        if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
        if (!sameOriginRequest(req)) return sendJson(res, 403, { ok: false, error: "origin not allowed" });
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        const token = typeof body?.token === "string" ? body.token.trim() : "";
        if (token.length < 20) return sendJson(res, 400, { ok: false, error: "missing token" });
        try {
          const overview = await portalRequest(config.portalUrl, "overview", token, {});
          if (!overview || overview.user_id === undefined || overview.user_id === null) {
            throw new Error("token did not identify a Bohrium account");
          }
          const id = String(overview.user_id);
          const info = tokenInfo(token);
          const existing = state.accounts.find((item) => item.id === id);
          rememberAccount({
            id,
            label: existing?.label || `玻尔Bohrium 用户 ${id}`,
            token,
            source: "web-login",
            addedAt: existing?.addedAt ?? Date.now(),
            expiresAt: info.expiresAt ?? null,
          });
          state.activeAccountId = id;
          state.loggedOut = false;
          state.webToken = undefined;
          resolver.invalidate(id);
          persistSettings();
          state.account = accountFromOverview(overview) ?? state.account;
          state.tokenSource = "web-login";
          invalidateBalance();
          try {
            await loadModels(undefined);
          } catch {
            // snapshot() carries lastError
          }
          emitAdapters();
          sendJson(res, 200, { ...snapshot(), ok: true, userId: overview.user_id });
        } catch (error) {
          sendJson(res, 401, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    }));

    // 使用本机 SciX 桌面端登录（退出后想恢复桌面端登录时用）
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/login/desktop`,
      handler: async (req, res) => {
        const body = await postJson(req, res);
        if (body === undefined) return;
        let found;
        for (const entry of scixStoredTokens()) {
          const info = tokenInfo(entry.token);
          if (info.userId) { found = { entry, info }; break; }
        }
        if (!found) return sendJson(res, 400, { ok: false, error: "没有检测到本机已登录的 SciX 桌面端" });
        const id = found.info.userId;
        rememberAccount({
          id,
          label: `玻尔Bohrium 用户 ${id}`,
          token: found.entry.token,
          source: found.entry.source,
          addedAt: Date.now(),
          expiresAt: found.info.expiresAt ?? null,
        });
        state.activeAccountId = id;
        state.loggedOut = false;
        resolver.invalidate(id);
        persistSettings();
        invalidateBalance();
        try {
          await loadModels(undefined);
        } catch {}
        emitAdapters();
        sendJson(res, 200, { ...snapshot(), ok: true, userId: id });
      },
    }));

    // 账号切换
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/account/switch`,
      handler: async (req, res) => {
        const body = await postJson(req, res);
        if (body === undefined) return;
        const id = typeof body?.id === "string" ? body.id : "";
        if (!state.accounts.some((item) => item.id === id)) return sendJson(res, 404, { error: "unknown account" });
        state.loggedOut = false;
        activateAccount(id);
        persistSettings();
        try {
          await loadModels(undefined);
        } catch {}
        emitAdapters();
        sendJson(res, 200, snapshot());
      },
    }));

    // 删除单个账号
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/account/delete`,
      handler: async (req, res) => {
        const body = await postJson(req, res);
        if (body === undefined) return;
        const id = typeof body?.id === "string" ? body.id : "";
        const index = state.accounts.findIndex((item) => item.id === id);
        if (index < 0) return sendJson(res, 404, { error: "unknown account" });
        state.accounts.splice(index, 1);
        resolver.invalidate(id);
        if (state.activeAccountId === id) {
          state.activeAccountId = state.accounts[0]?.id ?? null;
        }
        invalidateBalance();
        if (state.accounts.length === 0) {
          state.loggedOut = true;
          persistSettings();
          clearSessionState("已退出登录：请重新扫码登录后再调用模型");
          emitAdapters();
          return sendJson(res, 200, snapshot());
        }
        persistSettings();
        try {
          await loadModels(undefined);
        } catch {}
        emitAdapters();
        sendJson(res, 200, snapshot());
      },
    }));

    // 账号池自动换号开关
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/account/auto`,
      handler: async (req, res) => {
        const body = await postJson(req, res);
        if (body === undefined) return;
        state.autoSwitchAccounts = body?.enabled === true;
        persistSettings();
        sendJson(res, 200, snapshot());
      },
    }));

    // 退出登录：清空所有账号与保存的 token
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/logout`,
      handler: async (req, res) => {
        const body = await postJson(req, res);
        if (body === undefined) return;
        state.accounts = [];
        state.activeAccountId = null;
        state.webToken = undefined;
        state.loggedOut = true;
        resolver.invalidate();
        persistSettings();
        invalidateBalance();
        clearSessionState("已退出登录：请重新扫码登录后再调用模型");
        emitAdapters();
        sendJson(res, 200, snapshot());
      },
    }));

    // 手动启用/停用模型（写回设置文件并重建可调用模型集合）
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/models`,
      handler: async (req, res) => {
        const body = await postJson(req, res);
        if (body === undefined) return;
        const id = typeof body?.id === "string" ? body.id : "";
        const enabled = body?.enabled === true;
        if (!id || !models.some((model) => model.id === id)) return sendJson(res, 404, { error: "unknown model" });
        if (enabled) disabledModelIds.delete(id);
        else disabledModelIds.add(id);
        persistSettings();
        applyEnabledModels();
        emitAdapters();
        sendJson(res, 200, snapshot());
      },
    }));

    // 逐模型设置：图片输入开关、默认推理强度
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: `${routeBase}/models/settings`,
      handler: async (req, res) => {
        const body = await postJson(req, res);
        if (body === undefined) return;
        const id = typeof body?.id === "string" ? body.id : "";
        const model = models.find((item) => item.id === id);
        if (!model) return sendJson(res, 404, { error: "unknown model" });
        const current = { ...(modelSettings[id] ?? {}) };
        if (typeof body?.images === "boolean") {
          if (!model.input.includes("image") && body.images === true) {
            return sendJson(res, 400, { error: "model does not support image input" });
          }
          if (body.images === false) current.images = false;
          else delete current.images;
        }
        if (body && Object.hasOwn(body, "defaultReasoningEffort")) {
          const effort = body.defaultReasoningEffort;
          if (effort === null || effort === "" || effort === undefined) {
            delete current.defaultReasoningEffort;
          } else if (effort === "auto") {
            current.defaultReasoningEffort = "auto";
          } else if (typeof effort === "string") {
            if (!levelsOf(model).includes(effort)) {
              return sendJson(res, 400, { error: "unsupported reasoning effort" });
            }
            current.defaultReasoningEffort = effort;
          } else {
            return sendJson(res, 400, { error: "invalid reasoning effort" });
          }
        }
        if (Object.keys(current).length === 0) delete modelSettings[id];
        else modelSettings[id] = current;
        persistSettings();
        applyEnabledModels();
        emitAdapters();
        sendJson(res, 200, snapshot());
      },
    }));
  });

  void loadModels(undefined).catch((error) => {
    logger?.warn?.(`${PRODUCT_ID}: 首次模型目录加载失败：${error instanceof Error ? error.message : String(error)}`);
  });

  const intervalMinutes = Number.isFinite(config.refreshIntervalMinutes) ? config.refreshIntervalMinutes : 30;
  let timer;
  if (intervalMinutes > 0) {
    timer = setInterval(() => {
      if (stopped || loadPromise || state.loggedOut || state.accounts.length === 0) return;
      void loadModels(undefined).catch((error) => {
        logger?.warn?.(`${PRODUCT_ID}: 定期刷新失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }, Math.max(1, intervalMinutes) * 60_000);
    timer.unref?.();
  }

  ctx.effect(() => () => {
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
  });
}

/** 给本地测试/诊断用的无名导出。 */
export const __internals = {
  PROVIDER,
  collectPortalTokenCandidates,
  portalRequest,
  revealKeyFromPortal,
  createKeyResolver,
  fetchGatewayModels,
  normalizeModels,
  toPiModel,
  buildProfiles,
  loginPageHtml,
  settingsFilePath,
  readPersistedSettings,
  writePersistedSettings,
  zhErrorText,
  localizeFinish,
  PHOTON_PER_CNY,
  pickPriceTier,
  photonUsageFromTiers,
};
