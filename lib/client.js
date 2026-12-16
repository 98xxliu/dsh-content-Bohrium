/**
 * dsh-content-Bohrium — browser half.
 *
 * Settings → Bohrium page: account pool (switch / delete / logout / auto
 * failover), per-model enable + image-input + default reasoning-effort
 * settings, and the chat model catalog served by
 * https://open.bohrium.com/openapi/model-gateway/v1.
 */
window.__ModuleLoader__.load({
  id: "dsh-content-Bohrium",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    let ReactDOM = null;
    try {
      ReactDOM = require("react-dom");
    } catch {}

    const BASE = "plugins/dsh-content-Bohrium";
    const STATUS_PATH = `${BASE}/status`;
    const REFRESH_PATH = `${BASE}/refresh`;
    const MODELS_PATH = `${BASE}/models`;
    const MODEL_SETTINGS_PATH = `${BASE}/models/settings`;
    const MODEL_META_PATH = `${BASE}/models/meta`;
    const LOGIN_PATH = `${BASE}/login`;
    const DESKTOP_LOGIN_PATH = `${BASE}/login/desktop`;
    const ACCOUNT_SWITCH_PATH = `${BASE}/account/switch`;
    const ACCOUNT_DELETE_PATH = `${BASE}/account/delete`;
    const ACCOUNT_AUTO_PATH = `${BASE}/account/auto`;
    const LOGOUT_PATH = `${BASE}/logout`;
    const BALANCE_PATH = `${BASE}/balance`;
    const BALANCE_ACCOUNTS_PATH = `${BASE}/balance/accounts`;
    const POLL_MS = 30_000;

    const MUTED = "var(--dsw-alias-label-tertiary, rgba(127,127,127,0.95))";
    const BORDER = "var(--dsw-alias-border-l2, rgba(128,128,128,0.28))";
    const OK = "#18a058";
    const BAD = "#d03050";
    const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

    function resolveUrl(path) {
      try {
        return new URL(path, document.baseURI).toString();
      } catch {
        return "/" + path;
      }
    }

    async function readJson(response) {
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = data?.error?.message ?? data?.error ?? data?.message ?? "HTTP " + response.status;
        throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
      }
      return data;
    }

    async function requestJson(path, method = "GET", body) {
      const headers = { Accept: "application/json" };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const response = await fetch(resolveUrl(path), {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return await readJson(response);
    }

    const loadStatus = () => requestJson(STATUS_PATH, "GET");
    const refreshStatus = () => requestJson(REFRESH_PATH, "POST", {});

    function formatInt(value) {
      if (typeof value !== "number" || !Number.isFinite(value)) return "—";
      return value.toLocaleString("zh-CN");
    }

    function formatAmount(value) {
      if (value === null || value === undefined || value === "") return "—";
      return "¥ " + String(value);
    }

    function formatContext(value) {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "—";
      if (value >= 1000000) return (value / 1000000).toFixed(value % 1000000 === 0 ? 0 : 1) + "M";
      if (value >= 1000) return Math.round(value / 1000) + "K";
      return String(value);
    }

    function formatTime(ms) {
      if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
      try {
        return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
      } catch {
        return String(ms);
      }
    }

    function formatExpiry(ms) {
      if (typeof ms !== "number" || !Number.isFinite(ms)) return "未知";
      try {
        const text = new Date(ms).toLocaleString("zh-CN", { hour12: false });
        return ms <= Date.now() ? `已过期（${text}）` : text;
      } catch {
        return String(ms);
      }
    }

    function formatSource(source) {
      switch (source) {
        case "config":
          return "插件配置";
        case "env:CODING_PLAN_KEY":
        case "env:CODING_PLAN_TOKEN":
        case "env:BOHRIUM_TOKEN":
          return "环境变量";
        case "scix-webview-storage":
          return "SciX 桌面端登录";
        case "web-login":
          return "网页登录";
        case "browser-storage":
          return "浏览器登录";
        default:
          return source ? String(source) : "—";
      }
    }

    function formatKind(kind) {
      switch (kind) {
        case "payg":
          return "按量 Key";
        case "plan":
          return "套餐 Key";
        case "config":
          return "手动 Key";
        default:
          return kind ? String(kind) : "—";
      }
    }

    function formatPayment(payment) {
      switch (payment) {
        case "photon_only":
          return "仅光子";
        case "balance_only":
          return "仅账户余额";
        case "photon_then_balance":
          return "光子优先，其次余额";
        case "balance_then_photon":
          return "余额优先，其次光子";
        default:
          return payment ? String(payment) : "—";
      }
    }

    function zhPanelError(message) {
      const text = typeof message === "string" ? message : String(message ?? "");
      if (/[\u4e00-\u9fff]/.test(text)) return text;
      const rules = [
        [/Image request (?:width|height) must be a positive integer/i, "图片请求参数无效：没有拿到有效的图片尺寸，请压缩或重新上传图片后重试。"],
        [/Image request .*positive integer|requiredImageOffload|IMAGE_OFFLOAD_REQUIRED|request images exceed/i, "图片请求超出限制（尺寸/大小/数量），请压缩图片或减少图片后重试。"],
        [/API key validation failed|invalid_api_key|user authentication failed|unauthorized|not authenticated/i, "玻尔Bohrium 登录已失效，请在账号卡里重新扫码登录。"],
        [/MISSING_CREDENTIAL|no credential for provider/i, "模型凭据不可用，请重新扫码登录。"],
        [/quota|insufficient|balance|credit/i, "账号额度不足，请充值或切换账号。"],
        [/rate[ _-]?limit|too many requests|\b429\b/i, "请求过于频繁（限流），请稍后重试。"],
        [/timed? ?out|timeout|ETIMEDOUT/i, "请求超时，请稍后重试。"],
        [/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network error|network_error/i, "网络连接失败，请检查网络后重试。"],
        [/missing token|token did not identify/i, "登录令牌无效，请重新扫码登录。"],
        [/origin not allowed/i, "请求被同源校验拒绝，请刷新页面后重试。"],
        [/not found|unknown model|unknown account/i, "未找到对应的模型或账号。"],
        [/aborted|cancelled/i, "请求已取消。"],
      ];
      for (const [pattern, zh] of rules) if (pattern.test(text)) return zh;
      return `操作失败：${text || "未知错误"}`;
    }

    const styles = {
      page: { display: "flex", flexDirection: "column", gap: "14px", maxWidth: "760px", width: "100%" },
      head: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" },
      title: { margin: 0, fontSize: "18px", fontWeight: 600 },
      sub: { margin: 0, fontSize: "13px", lineHeight: 1.55, color: MUTED },
      chipRow: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" },
      chip: {
        display: "inline-flex",
        alignItems: "center",
        padding: "2px 9px",
        borderRadius: "999px",
        border: "1px solid " + BORDER,
        fontSize: "12px",
        lineHeight: "18px",
        color: MUTED,
        whiteSpace: "nowrap",
      },
      okChip: {
        display: "inline-flex",
        alignItems: "center",
        padding: "2px 9px",
        borderRadius: "999px",
        border: "1px solid " + OK,
        color: OK,
        fontSize: "12px",
        lineHeight: "18px",
        whiteSpace: "nowrap",
      },
      button: {
        border: "1px solid " + BORDER,
        background: "transparent",
        color: "inherit",
        borderRadius: "8px",
        padding: "5px 12px",
        fontSize: "13px",
        lineHeight: "20px",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      smallButton: {
        border: "1px solid " + BORDER,
        background: "transparent",
        color: "inherit",
        borderRadius: "7px",
        padding: "2px 9px",
        fontSize: "12px",
        lineHeight: "18px",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      card: {
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        padding: "14px 16px",
        border: "1px solid " + BORDER,
        borderRadius: "12px",
      },
      cardHead: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" },
      cardTitle: { fontSize: "13px", fontWeight: 600 },
      cardActions: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
      grid: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
        gap: "10px",
      },
      cell: {
        display: "flex",
        flexDirection: "column",
        gap: "3px",
        padding: "10px 12px",
        border: "1px solid " + BORDER,
        borderRadius: "10px",
        minWidth: 0,
      },
      cellLabel: { fontSize: "12px", color: MUTED },
      cellValue: { fontSize: "15px", fontWeight: 600, fontVariantNumeric: "tabular-nums", wordBreak: "break-all" },
      accountRow: {
        display: "flex",
        alignItems: "center",
        gap: "8px",
        padding: "8px 0",
        borderTop: "1px solid " + BORDER,
        flexWrap: "wrap",
      },
      accountMain: { display: "flex", flexDirection: "column", gap: "2px", flex: "1 1 240px", minWidth: 0 },
      accountName: { fontSize: "13px", fontWeight: 600, wordBreak: "break-all" },
      accountMeta: { fontSize: "12px", color: MUTED, wordBreak: "break-all" },
      checkInline: { display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: MUTED, cursor: "pointer" },
      modelRow: {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "8px",
        padding: "9px 0",
        borderTop: "1px solid " + BORDER,
      },
      modelMain: { display: "flex", flexDirection: "column", gap: "2px", flex: "1 1 220px", minWidth: 0 },
      modelName: { fontSize: "13px", fontWeight: 600 },
      modelId: { fontSize: "12px", color: MUTED, fontFamily: MONO, wordBreak: "break-all" },
      modelRowDisabled: { opacity: 0.55 },
      modelControls: {
        display: "flex",
        alignItems: "center",
        gap: "14px",
        flexWrap: "wrap",
        flexBasis: "100%",
        paddingLeft: "26px",
      },
      checkbox: { width: "16px", height: "16px", margin: "0 2px 0 0", accentColor: "#6067f0", cursor: "pointer", flex: "none" },
      radio: { margin: "0 2px 0 0", accentColor: "#6067f0", cursor: "pointer", flex: "none" },
      select: {
        border: "1px solid " + BORDER,
        background: "transparent",
        color: "inherit",
        borderRadius: "6px",
        padding: "2px 6px",
        fontSize: "12px",
        lineHeight: "18px",
      },
      actions: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
      modalBackdrop: {
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--dsw-alias-bg-mask-drop, rgba(0,0,0,0.45))",
        padding: "16px",
      },
      modalCard: {
        display: "flex",
        flexDirection: "column",
        width: "min(560px, 94vw)",
        height: "min(740px, 90vh)",
        background: "var(--dsw-alias-bg-layer-1, #fff)",
        color: "inherit",
        border: "1px solid " + BORDER,
        borderRadius: "12px",
        overflow: "hidden",
        boxShadow: "0 18px 50px rgba(0,0,0,0.35)",
      },
      modalHead: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "10px",
        padding: "10px 14px",
        borderBottom: "1px solid " + BORDER,
        fontSize: "13px",
        fontWeight: 600,
      },
      loginFrame: { border: 0, flex: 1, width: "100%", minHeight: 0, background: "#fff" },
      error: { fontSize: "13px", lineHeight: 1.5, color: BAD },
      foot: { fontSize: "12px", lineHeight: 1.5, color: MUTED, wordBreak: "break-all" },
    };

    function cell(label, value) {
      return React.createElement(
        "div",
        { style: styles.cell },
        React.createElement("span", { style: styles.cellLabel }, label),
        React.createElement("span", { style: styles.cellValue }, value),
      );
    }

    function CodingPlanSection() {
      const [status, setStatus] = React.useState(null);
      const [error, setError] = React.useState("");
      const [inlineError, setInlineError] = React.useState("");
      const [busy, setBusy] = React.useState(false);
      const [loading, setLoading] = React.useState(true);
      const [savingModel, setSavingModel] = React.useState("");
      const [savingSetting, setSavingSetting] = React.useState("");
      const [actionBusy, setActionBusy] = React.useState("");
      const [savedAt, setSavedAt] = React.useState(0);
      const [confirmLogout, setConfirmLogout] = React.useState(false);
      const [confirmDeleteId, setConfirmDeleteId] = React.useState("");
      const [loginOpen, setLoginOpen] = React.useState(0);

      const refresh = React.useCallback(async (quiet) => {
        if (!quiet) {
          setBusy(true);
          setInlineError("");
        }
        try {
          const data = quiet ? await loadStatus() : await refreshStatus();
          setStatus(data);
          setError("");
        } catch (e) {
          if (!quiet) setInlineError(zhPanelError(e instanceof Error ? e.message : String(e)));
          setLoading(false);
        } finally {
          setLoading(false);
          if (!quiet) setBusy(false);
        }
      }, []);

      const afterChange = (data, ...reset) => {
        setStatus(data);
        setError("");
        setInlineError("");
        setSavedAt(Date.now());
        setConfirmDeleteId("");
        setConfirmLogout(false);
        for (const fn of reset) fn("");
      };

      const toggleModel = React.useCallback(async (id, enabled) => {
        setSavingModel(id);
        setInlineError("");
        try {
          const data = await requestJson(MODELS_PATH, "POST", { id, enabled });
          afterChange(data, setSavingModel);
        } catch (e) {
          setInlineError(zhPanelError(e instanceof Error ? e.message : String(e)));
          setSavingModel("");
        }
      }, []);

      const updateModelSetting = React.useCallback(async (id, patch) => {
        setSavingSetting(id);
        setInlineError("");
        try {
          const data = await requestJson(MODEL_SETTINGS_PATH, "POST", { id, ...patch });
          afterChange(data, setSavingSetting);
        } catch (e) {
          setInlineError(zhPanelError(e instanceof Error ? e.message : String(e)));
          setSavingSetting("");
        }
      }, []);

      const runAccountAction = React.useCallback(async (key, path, body) => {
        setActionBusy(key);
        setInlineError("");
        try {
          const data = await requestJson(path, "POST", body ?? {});
          afterChange(data, setActionBusy);
        } catch (e) {
          setInlineError(zhPanelError(e instanceof Error ? e.message : String(e)));
          setActionBusy("");
        }
      }, []);

      const deleteAccount = (id) => {
        if (confirmDeleteId !== id) {
          setConfirmDeleteId(id);
          setConfirmLogout(false);
          return;
        }
        void runAccountAction("delete:" + id, ACCOUNT_DELETE_PATH, { id });
      };

      const logout = () => {
        if (!confirmLogout) {
          setConfirmLogout(true);
          setConfirmDeleteId("");
          return;
        }
        void runAccountAction("logout", LOGOUT_PATH, {});
      };

      React.useEffect(() => {
        void refresh(true);
        const onMessage = (event) => {
          if (event.origin !== window.location.origin) return;
          if (event.data && event.data.type === "codingplan-login") {
            setLoginOpen(0);
            setInlineError("");
            setSavedAt(Date.now());
            void refresh(true);
          }
        };
        window.addEventListener("message", onMessage);
        const timer = window.setInterval(() => {
          void refresh(true);
        }, POLL_MS);
        return () => {
          window.clearInterval(timer);
          window.removeEventListener("message", onMessage);
        };
      }, [refresh]);

      const h = React.createElement;
      const account = status?.account ?? null;
      const key = status?.key ?? null;
      const models = Array.isArray(status?.models) ? status.models : [];
      const accounts = Array.isArray(status?.accounts) ? status.accounts : [];
      const activeAccount = accounts.find((item) => item.active) ?? accounts[0] ?? null;
      const loggedIn = status?.loggedIn === true;
      const ok = status?.ok === true;

      const pill = loading
        ? h("span", { style: styles.chip }, "加载中…")
        : ok
          ? h("span", { style: styles.okChip }, "已连接")
          : status && !loggedIn
            ? h("span", { style: { ...styles.chip, color: BAD, borderColor: BAD } }, "未登录")
            : h("span", { style: { ...styles.chip, color: BAD, borderColor: BAD } }, "未就绪");

      const actions = h(
        "div",
        { style: styles.actions },
        h(
          "button",
          {
            type: "button",
            style: styles.button,
            onClick: () => {
              setInlineError("");
              setLoginOpen(Date.now());
            },
          },
          accounts.length > 0 ? "添加账号 / 重新扫码" : "网页扫码登录",
        ),
        h(
          "button",
          {
            type: "button",
            style: { ...styles.button, opacity: busy ? 0.6 : 1 },
            disabled: busy,
            onClick: () => void refresh(false),
          },
          busy ? "刷新中…" : "刷新状态",
        ),
      );

      const head = h(
        "div",
        { style: styles.head },
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "6px", minWidth: 0 } },
          h("h2", { style: styles.title }, "玻尔Bohrium 模型网关"),
          h(
            "p",
            { style: styles.sub },
            status?.webSession === false
              ? "Agent 走 open.bohrium.com 的模型网关；支持多个玻尔Bohrium 账号切换与账号池自动换号，逐模型可配置图片输入和默认推理强度。"
              : "Agent 通过玻尔Bohrium 网页会话（www.bohrium.com / sb-cloud 登录态）调用模型，消耗账号光子；默认低推理、同一会话复用官方会话、默认要求直接回答以提速；图片输入按官方模型能力开放（DeepSeek V4.1 Flash 1214 / V4 Pro 为纯文本，Kimi K3、GLM-5.3-Flash 等支持图片）。",
          ),
        ),
        actions,
      );

      const enabledCount = typeof status?.enabledModelCount === "number"
        ? status.enabledModelCount
        : models.filter((model) => model.enabled !== false).length;

      const chips = h(
        "div",
        { style: styles.chipRow },
        pill,
        status?.displayName ? h("span", { style: styles.chip }, status.displayName) : null,
        typeof status?.modelCount === "number" ? h("span", { style: styles.chip }, "已启用 " + enabledCount + " / " + status.modelCount + " 个模型") : null,
        accounts.length > 0 ? h("span", { style: styles.chip }, "账号 " + accounts.length + " 个") : null,
        typeof status?.refreshedAt === "number" ? h("span", { style: styles.chip }, "刷新于 " + formatTime(status.refreshedAt)) : null,
        savedAt > 0 ? h("span", { style: styles.okChip }, "已保存 " + formatTime(savedAt)) : null,
      );

      /* ---- 账号池 ---- */
      const accountRows = accounts.map((item) =>
        h(
          "div",
          { key: item.id, style: styles.accountRow },
          h("input", {
            type: "radio",
            name: "codingplan-account",
            checked: item.active === true,
            disabled: actionBusy === "switch:" + item.id,
            onChange: () => void runAccountAction("switch:" + item.id, ACCOUNT_SWITCH_PATH, { id: item.id }),
            style: styles.radio,
            "aria-label": "切换到账号 " + item.id,
            title: item.active ? "当前账号" : "切换到这个账号",
          }),
          h(
            "div",
            { style: styles.accountMain },
            h("span", { style: styles.accountName }, item.label || "玻尔Bohrium 用户 " + item.id),
            h(
              "span",
              { style: styles.accountMeta },
              "账号 " + item.id + " · " + formatSource(item.source) + " · 登录有效期至 " + formatExpiry(item.expiresAt),
            ),
          ),
          item.active ? h("span", { style: styles.okChip }, "当前") : null,
          h(
            "button",
            {
              type: "button",
              style: { ...styles.smallButton, ...(confirmDeleteId === item.id ? { color: BAD, borderColor: BAD } : {}) },
              disabled: actionBusy === "delete:" + item.id,
              onClick: () => deleteAccount(item.id),
              title: "删除这个账号的登录态",
            },
            confirmDeleteId === item.id ? "确认删除？" : "删除",
          ),
        ),
      );

      const accountCard = h(
        "section",
        { style: styles.card },
        h(
          "div",
          { style: styles.cardHead },
          h("div", { style: styles.cardTitle }, "玻尔Bohrium 账号"),
          h(
            "div",
            { style: styles.cardActions },
            status?.desktopAvailable && !loggedIn
              ? h(
                  "button",
                  {
                    type: "button",
                    style: styles.smallButton,
                    disabled: actionBusy === "desktop",
                    onClick: () => void runAccountAction("desktop", DESKTOP_LOGIN_PATH, {}),
                  },
                  "使用本机 SciX 桌面端登录",
                )
              : null,
            accounts.length > 0
              ? h(
                  "button",
                  {
                    type: "button",
                    style: { ...styles.smallButton, ...(confirmLogout ? { color: BAD, borderColor: BAD } : {}) },
                    disabled: actionBusy === "logout",
                    onClick: logout,
                    title: "删除所有已保存的玻尔Bohrium 账号并停止模型调用",
                  },
                  confirmLogout ? "确认退出登录？" : "退出登录",
                )
              : null,
          ),
        ),
        accounts.length === 0
          ? h(
              "p",
              { style: styles.sub },
              status?.desktopAvailable
                ? "当前未登录。点「网页扫码登录」用玻尔Bohrium App 扫码登录，或点「使用本机 SciX 桌面端登录」。"
                : "当前未登录。点「网页扫码登录」用玻尔Bohrium App 扫码登录。",
            )
          : h("div", { style: { display: "flex", flexDirection: "column" } }, accountRows),
        accounts.length > 0
          ? h(
              "label",
              { style: { ...styles.checkInline, marginTop: "2px" } },
              h("input", {
                type: "checkbox",
                checked: status?.autoSwitchAccounts === true,
                disabled: actionBusy === "auto",
                onChange: (event) => void runAccountAction("auto", ACCOUNT_AUTO_PATH, { enabled: event.target.checked }),
                style: { ...styles.checkbox, width: "15px", height: "15px" },
              }),
              "账号池自动换号：调用失败（额度不足 / 限流 / 凭据失效）时自动换下一个账号重试",
            )
          : null,
        account && activeAccount
          ? h(
              "div",
              { style: styles.grid },
              cell("用户名", activeAccount.label || "玻尔Bohrium 用户 " + activeAccount.id),
              cell("登录有效期", formatExpiry(activeAccount.expiresAt)),
              cell("光子", formatInt(account.photon)),
              cell("账户余额", formatAmount(account.balanceCny)),
              cell("用户 ID", account.userId === null || account.userId === undefined ? "—" : String(account.userId)),
              cell("组织 ID", account.orgId === null || account.orgId === undefined ? "—" : String(account.orgId)),
            )
          : null,
        account
          ? h(
              "p",
              { style: styles.sub },
              account.planCount > 0
                ? "生效套餐：" + (account.planNames.length > 0 ? account.planNames.join("、") : account.planCount + " 个")
                : account.paygEnabled
                  ? "没有生效的月套餐，按量计费已开启（默认扣光子）。"
                  : "没有生效的月套餐，按量计费未开启。",
            )
          : null,
      );

      const keyCard = status?.webSession === false && key
        ? h(
            "section",
            { style: styles.card },
            h("div", { style: styles.cardTitle }, "调用凭据"),
            h(
              "div",
              { style: styles.grid },
              cell("Key 前缀", (key.prefix || "—") + "…"),
              cell("类型", formatKind(key.kind)),
              cell("扣费方式", formatPayment(key.paymentMethod)),
              cell("登录态来源", formatSource(key.source)),
            ),
            key.name || key.keyId
              ? h(
                  "p",
                  { style: styles.sub },
                  "Key 名称：" + (key.name || "—") + (key.keyId ? " · ID " + key.keyId : "") + (key.planId ? " · 套餐 " + key.planId : ""),
                )
              : null,
          )
        : null;

      /* ---- 模型列表 ---- */
      const modelRows = models.map((model) => {
        const enabled = model.enabled !== false;
        const busyRow = savingSetting === model.id;
        return h(
          "div",
          { key: model.id, style: enabled ? styles.modelRow : { ...styles.modelRow, ...styles.modelRowDisabled } },
          h("input", {
            type: "checkbox",
            checked: enabled,
            disabled: savingModel === model.id,
            onChange: () => void toggleModel(model.id, !enabled),
            style: { ...styles.checkbox, cursor: savingModel === model.id ? "default" : "pointer" },
            "aria-label": (enabled ? "停用模型 " : "启用模型 ") + model.id,
            title: enabled ? "已启用：取消勾选后从模型选择器隐藏，并禁止调用" : "已停用：勾选后恢复可用",
          }),
          h(
            "div",
            { style: styles.modelMain },
            h("span", { style: styles.modelName }, model.name || model.id),
            h("span", { style: styles.modelId }, model.id),
          ),
          h("span", { style: styles.chip }, formatContext(model.contextWindow) + " 上下文"),
          h("span", { style: styles.chip }, "输出 " + formatContext(model.maxTokens)),
          model.reasoning && Array.isArray(model.levels) && model.levels.length > 0
            ? h("span", { style: styles.chip }, "推理 " + model.levels.join("/"))
            : null,
          h(
            "div",
            { style: styles.modelControls },
            model.supportsImage
              ? h(
                  "label",
                  { style: styles.checkInline, title: "关闭后该模型只接收文字输入（图片会在发送前被拦截）" },
                  h("input", {
                    type: "checkbox",
                    checked: model.imagesEnabled !== false,
                    disabled: busyRow,
                    onChange: () => void updateModelSetting(model.id, { images: !(model.imagesEnabled !== false) }),
                    style: { ...styles.checkbox, width: "15px", height: "15px" },
                    "aria-label": "图片输入开关 " + model.id,
                  }),
                  "图片输入",
                )
              : h("span", { style: styles.checkInline }, "不支持图片"),
            Array.isArray(model.levels) && model.levels.length > 0
              ? h(
                  "label",
                  { style: styles.checkInline, title: "未显式选择推理强度时，该模型使用的默认档位" },
                  "默认推理",
                  h(
                    "select",
                    {
                      value: model.defaultReasoningEffort ?? "",
                      disabled: busyRow,
                      onChange: (event) =>
                        void updateModelSetting(model.id, { defaultReasoningEffort: event.target.value || "auto" }),
                      style: styles.select,
                      "aria-label": "默认推理强度 " + model.id,
                    },
                    h("option", { value: "" }, "跟随模型默认"),
                    model.levels.map((level) => h("option", { key: level, value: level }, level)),
                  ),
                )
              : null,
          ),
        );
      });

      const modelsCard = h(
        "section",
        { style: styles.card },
        h(
          "div",
          { style: styles.cardHead },
          h("div", { style: styles.cardTitle }, "可用模型"),
          h(
            "span",
            { style: styles.sub },
            status?.webSession === false
              ? "勾选启用 · 逐模型图片输入 / 默认推理 · chat/completions"
              : "勾选启用 · 逐模型图片输入 / 默认推理 · 网页会话（消耗光子，图片按模型能力开放）",
          ),
        ),
        models.length > 0
          ? h("div", { style: { display: "flex", flexDirection: "column" } }, modelRows)
          : h(
              "p",
              { style: styles.sub },
              loading
                ? "正在读取模型目录…"
                : !loggedIn
                  ? "未登录，暂无可用模型。登录后自动拉取模型目录。"
                  : "模型目录为空（检查登录态或点刷新重试）。",
            ),
      );

      const rawMessage = error || inlineError || status?.lastError || "";
      const message = rawMessage ? zhPanelError(rawMessage) : "";
      const errorLine = message
        ? h("div", { style: styles.error, role: "alert" }, "提示：" + message)
        : null;

      const foot = h(
        "div",
        { style: styles.foot },
        status?.webSession === false
          ? "网关：" + (status?.baseUrl ?? "https://open.bohrium.com/openapi/model-gateway/v1")
          : "网页会话：" + (status?.brainCloudUrl ?? "https://sb-cloud.bohrium.com") + "（/api/v1/chat，消耗账号光子）" +
            (status?.tokenSource ? " · 当前账号来源：" + formatSource(status.tokenSource) : "") +
            (status?.loading ? " · 正在刷新" : ""),
      );

      const loginModal = loginOpen
        ? h(
            "div",
            {
              style: styles.modalBackdrop,
              role: "dialog",
              "aria-modal": "true",
              "aria-label": "玻尔Bohrium 网页登录",
              onClick: (event) => {
                if (event.target === event.currentTarget) setLoginOpen(0);
              },
            },
            h(
              "div",
              { style: styles.modalCard },
              h(
                "div",
                { style: styles.modalHead },
                h("span", null, "玻尔Bohrium 网页登录（扫码登录；登录态只保存在本机）"),
                h(
                  "button",
                  { type: "button", style: { ...styles.button, padding: "3px 10px" }, onClick: () => setLoginOpen(0) },
                  "关闭",
                ),
              ),
              h("iframe", {
                src: resolveUrl(LOGIN_PATH) + "?t=" + loginOpen,
                style: styles.loginFrame,
                title: "玻尔Bohrium 网页登录",
                allow: "clipboard-read; clipboard-write",
              }),
            ),
          )
        : null;

      return h(
        "div",
        null,
        h("div", { style: styles.page }, head, chips, errorLine, accountCard, keyCard, modelsCard, foot),
        loginModal,
      );
    }

    const name = "dsh-content-Bohrium";
    const inject = ["slots"];

    /* ---- 模型选择器旁的玻尔光子余额读数 ---- */

    const balanceCache = { at: 0, data: null };

    async function loadBalance() {
      const now = Date.now();
      if (balanceCache.data && now - balanceCache.at < 15_000) return balanceCache.data;
      const response = await fetch(resolveUrl(BALANCE_PATH), {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const data = await readJson(response);
      balanceCache.data = data;
      balanceCache.at = Date.now();
      return data;
    }

    /** 与 workbuddy 的读数一致：只在当前会话选中 Bohrium（codingplan）模型时渲染。 */
    function selectedProviderOf(projection) {
      const provider = (projection?.next ?? projection?.lastUsed)?.provider;
      if (typeof provider !== "string" || provider === "") return undefined;
      return provider.endsWith("-vision") ? provider.slice(0, -7) : provider;
    }

    function formatShortTime(ms) {
      if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
      try {
        return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
      } catch {
        return "—";
      }
    }

    const balanceStyle = {
      display: "inline-flex",
      alignItems: "center",
      fontSize: "12px",
      lineHeight: "18px",
      color: MUTED,
      whiteSpace: "nowrap",
      userSelect: "none",
      cursor: "pointer",
      padding: "0 2px",
      margin: 0,
      border: "none",
      background: "transparent",
      fontFamily: "inherit",
      appearance: "none",
    };

    const PANEL_WIDTH = 300;
    const accountsBalanceCache = { at: 0, data: null };

    async function loadAccountBalances(force) {
      const now = Date.now();
      if (!force && accountsBalanceCache.data && now - accountsBalanceCache.at < 15_000) {
        return accountsBalanceCache.data;
      }
      const data = force
        ? await requestJson(BALANCE_ACCOUNTS_PATH, "POST", {})
        : await requestJson(BALANCE_ACCOUNTS_PATH, "GET");
      accountsBalanceCache.data = data;
      accountsBalanceCache.at = Date.now();
      return data;
    }

    const panelPopupStyle = {
      position: "fixed",
      zIndex: 1300,
      width: PANEL_WIDTH + "px",
      maxHeight: "70vh",
      overflowY: "auto",
      padding: "14px 16px",
      border: "1px solid " + BORDER,
      borderRadius: "12px",
      background: "var(--dsw-alias-bg-layer-2, #fff)",
      color: "inherit",
      boxShadow: "0 12px 32px rgba(0,0,0,0.18)",
      fontSize: "12px",
      lineHeight: "18px",
    };
    const panelTextButtonStyle = {
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      border: "none",
      background: "transparent",
      color: MUTED,
      padding: "2px 4px",
      margin: 0,
      fontSize: "12px",
      lineHeight: "18px",
      cursor: "pointer",
      whiteSpace: "nowrap",
      fontFamily: "inherit",
    };
    const panelPillButtonStyle = {
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      border: "1px solid " + BORDER,
      background: "var(--dsw-alias-bg-layer-3, transparent)",
      color: "inherit",
      borderRadius: "999px",
      padding: "2px 9px",
      margin: 0,
      fontSize: "12px",
      lineHeight: "18px",
      cursor: "pointer",
      whiteSpace: "nowrap",
      fontFamily: "inherit",
    };

    function ComposerPhotonBalance(props) {
      const openSettings = props && props.openSettings;
      const h = React.createElement;
      const [data, setData] = React.useState(balanceCache.data);
      const [open, setOpen] = React.useState(false);
      const [accountsData, setAccountsData] = React.useState(null);
      const [panelLoading, setPanelLoading] = React.useState(false);
      const [panelError, setPanelError] = React.useState("");
      const [switchingId, setSwitchingId] = React.useState("");
      const [panelPos, setPanelPos] = React.useState(null);
      const rootRef = React.useRef(null);
      const panelRef = React.useRef(null);

      React.useEffect(() => {
        let alive = true;
        const tick = async () => {
          try {
            const next = await loadBalance();
            if (alive) setData(next);
          } catch {
            // 保留上一次读数
          }
        };
        void tick();
        const timer = window.setInterval(() => void tick(), 60_000);
        return () => {
          alive = false;
          window.clearInterval(timer);
        };
      }, []);

      const loadAccounts = React.useCallback(async (force) => {
        setPanelLoading(true);
        setPanelError("");
        try {
          const next = await loadAccountBalances(force);
          setAccountsData(next);
          const active = Array.isArray(next?.accounts) ? next.accounts.find((item) => item.active) : undefined;
          setData((previous) => {
            const base = previous && typeof previous === "object" ? previous : {};
            if (!active) return { ...base, loggedIn: next?.loggedIn !== false };
            return {
              ...base,
              loggedIn: next?.loggedIn !== false,
              account: { ...(base.account ?? {}), photon: active.photon, balanceCny: active.balanceCny },
            };
          });
        } catch (error) {
          setPanelError(zhPanelError(error instanceof Error ? error.message : String(error)));
        } finally {
          setPanelLoading(false);
        }
      }, []);

      React.useEffect(() => {
        if (!open) return undefined;
        void loadAccounts(false);
        return undefined;
      }, [open, loadAccounts]);

      React.useLayoutEffect(() => {
        if (!open) return undefined;
        const update = () => {
          const element = rootRef.current;
          if (!element) return;
          const rect = element.getBoundingClientRect();
          const margin = 8;
          const left = Math.min(
            Math.max(rect.left + rect.width / 2 - PANEL_WIDTH / 2, margin),
            Math.max(margin, window.innerWidth - PANEL_WIDTH - margin),
          );
          setPanelPos(rect.top >= 260
            ? { left, bottom: Math.max(margin, window.innerHeight - rect.top + 8) }
            : { left, top: Math.max(margin, Math.min(rect.bottom + 8, window.innerHeight - 320)) });
        };
        update();
        window.addEventListener("resize", update);
        window.addEventListener("scroll", update, true);
        return () => {
          window.removeEventListener("resize", update);
          window.removeEventListener("scroll", update, true);
        };
      }, [open]);

      React.useEffect(() => {
        if (!open) return undefined;
        const onPointerDown = (event) => {
          if (rootRef.current && rootRef.current.contains(event.target)) return;
          if (panelRef.current && panelRef.current.contains(event.target)) return;
          setOpen(false);
        };
        const onKeyDown = (event) => {
          if (event.key === "Escape") setOpen(false);
        };
        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown);
        return () => {
          document.removeEventListener("pointerdown", onPointerDown, true);
          document.removeEventListener("keydown", onKeyDown);
        };
      }, [open]);

      const switchAccount = async (id) => {
        if (!id || switchingId || !accountsData) return;
        if (accountsData.activeAccountId === id) return;
        setSwitchingId(id);
        setPanelError("");
        try {
          await requestJson(ACCOUNT_SWITCH_PATH, "POST", { id });
          await loadAccounts(true);
        } catch (error) {
          setPanelError(zhPanelError(error instanceof Error ? error.message : String(error)));
        } finally {
          setSwitchingId("");
        }
      };

      const openSettingsPanel = () => {
        setOpen(false);
        if (typeof openSettings === "function") {
          try {
            openSettings();
          } catch {}
        }
      };

      const account = data?.account ?? null;
      const loggedIn = data ? data.loggedIn !== false : true;
      const photon = account && typeof account.photon === "number" && Number.isFinite(account.photon)
        ? account.photon
        : null;
      let text;
      if (!loggedIn) text = "玻尔光子 · 未登录";
      else text = photon === null ? "玻尔光子 · —" : "玻尔光子 · " + formatInt(photon);

      const title = [];
      title.push("玻尔Bohrium 光子余额");
      if (loggedIn && photon !== null) title.push(formatInt(photon) + " 光子");
      if (account && account.balanceCny !== null && account.balanceCny !== undefined) {
        title.push("账户余额 ¥" + account.balanceCny);
      }
      if (!loggedIn) title.push("未登录：在 设置 → 玻尔Bohrium 扫码登录");
      title.push("点击查看账号余额");

      const badge = h(
        "button",
        {
          type: "button",
          ref: rootRef,
          style: { ...balanceStyle, ...(open ? { color: "var(--dsw-alias-label-primary, inherit)" } : {}) },
          title: title.join(" · "),
          "aria-label": title.join(" · "),
          "aria-haspopup": "dialog",
          "aria-expanded": open,
          onClick: () => setOpen((value) => !value),
        },
        text,
      );

      const accounts = Array.isArray(accountsData?.accounts) ? accountsData.accounts : [];
      const panelLoggedIn = accountsData ? accountsData.loggedIn !== false : loggedIn;
      const rows = accounts.map((item) => {
        const active = item.active === true;
        const photonText = typeof item.photon === "number" && Number.isFinite(item.photon)
          ? formatInt(item.photon)
          : "—";
        const rowTitle = item.error ? String(item.error) : active
          ? "当前账号"
          : switchingId === item.id ? "切换中…" : "点击切换到这个账号";
        return h(
          "div",
          {
            key: item.id,
            role: "button",
            tabIndex: active ? -1 : 0,
            title: rowTitle,
            "aria-label": (item.label || "玻尔Bohrium 用户 " + item.id) + "，" + photonText + " 光子",
            onClick: () => {
              if (!active && !switchingId) void switchAccount(item.id);
            },
            onKeyDown: (event) => {
              if (!active && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                void switchAccount(item.id);
              }
            },
            style: {
              display: "flex",
              alignItems: "center",
              gap: "8px",
              padding: "10px 0",
              borderBottom: "1px solid " + BORDER,
              cursor: active ? "default" : "pointer",
              opacity: switchingId && switchingId !== item.id ? 0.55 : 1,
            },
          },
          h("span", {
            style: {
              width: "8px",
              height: "8px",
              borderRadius: "50%",
              background: active ? OK : "transparent",
              border: active ? "none" : "1px solid " + BORDER,
              flex: "none",
            },
          }),
          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0, flex: "1 1 auto" } },
            h(
              "span",
              {
                style: {
                  fontSize: "13px",
                  fontWeight: active ? 600 : 400,
                  color: "var(--dsw-alias-label-primary, inherit)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                },
              },
              item.label || "玻尔Bohrium 用户 " + item.id,
            ),
            active ? h("span", { style: { fontSize: "12px", fontWeight: 600, color: OK } }, "当前选用") : null,
            item.error
              ? h("span", { style: { fontSize: "11px", color: BAD, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }, title: String(item.error) }, "余额读取失败")
              : null,
          ),
          h(
            "span",
            { style: { flex: "none", fontVariantNumeric: "tabular-nums", fontSize: "13px", color: "inherit" } },
            photonText,
          ),
        );
      });

      const panel = h(
        "div",
        {
          ref: panelRef,
          role: "dialog",
          "aria-modal": "false",
          "aria-label": "玻尔Bohrium 光子",
          style: { ...panelPopupStyle, ...(panelPos ?? { left: 8, bottom: 8 }) },
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "10px" } },
          h(
            "strong",
            { style: { fontSize: "13px", fontWeight: 600, color: "var(--dsw-alias-label-primary, inherit)", whiteSpace: "nowrap" } },
            "玻尔Bohrium 光子",
          ),
          h(
            "div",
            { style: { display: "flex", alignItems: "center", gap: "6px" } },
            h(
              "button",
              {
                type: "button",
                style: panelTextButtonStyle,
                disabled: panelLoading,
                title: "刷新光子余额",
                onClick: () => void loadAccounts(true),
              },
              panelLoading ? "刷新中…" : "⟳ 刷新",
            ),
            h(
              "button",
              {
                type: "button",
                style: panelPillButtonStyle,
                title: "打开 设置 → 玻尔Bohrium",
                onClick: openSettingsPanel,
              },
              "⚙ 设置",
            ),
          ),
        ),
        h(
          "div",
          {
            style: {
              display: "grid",
              gridTemplateColumns: "1fr auto",
              gap: "8px",
              padding: "6px 0",
              borderBottom: "1px solid " + BORDER,
              color: MUTED,
              fontSize: "12px",
            },
          },
          h("span", null, "账号"),
          h("span", null, "光子"),
        ),
        accounts.length > 0
          ? h("div", null, rows)
          : h(
              "div",
              { style: { padding: "12px 0", color: MUTED, fontSize: "12px" } },
              panelLoading ? "正在读取账号余额…" : panelLoggedIn ? "账号池为空。" : "未登录玻尔Bohrium，先到设置里登录。",
            ),
        panelError ? h("div", { style: { marginTop: "8px", color: BAD, fontSize: "12px", lineHeight: "18px" } }, panelError) : null,
        h(
          "div",
          { style: { marginTop: "10px", color: MUTED, fontSize: "12px" } },
          "最近刷新 " + (accountsData?.refreshedAt ? formatShortTime(accountsData.refreshedAt) : "—"),
        ),
      );

      const panelView = open
        ? (ReactDOM && typeof ReactDOM.createPortal === "function" ? ReactDOM.createPortal(panel, document.body) : panel)
        : null;

      return h(React.Fragment, null, badge, panelView);
    }

    function ComposerPhotonBalanceGate(props) {
      const useProjection = props.useProjection;
      const sessionId = props.sessionId;
      const modelDirectories = typeof props.getModelDirectories === "function" ? props.getModelDirectories() : undefined;
      const projection = typeof useProjection === "function" ? useProjection("modelSelection") : undefined;
      const [directoryProvider, setDirectoryProvider] = React.useState(undefined);

      React.useEffect(() => {
        if (!sessionId || !modelDirectories || typeof modelDirectories.directoryFor !== "function") {
          setDirectoryProvider(undefined);
          return undefined;
        }
        let directory;
        try {
          directory = modelDirectories.directoryFor(sessionId);
        } catch {
          setDirectoryProvider(undefined);
          return undefined;
        }
        if (!directory || !directory.store) {
          setDirectoryProvider(undefined);
          return undefined;
        }
        const read = () => {
          try {
            const snapshot = directory.store.getSnapshot();
            return snapshot && snapshot.current ? snapshot.current.provider : undefined;
          } catch {
            return undefined;
          }
        };
        setDirectoryProvider(read());
        const unsubscribe = typeof directory.store.subscribe === "function"
          ? directory.store.subscribe(() => setDirectoryProvider(read()))
          : undefined;
        return () => {
          if (typeof unsubscribe === "function") unsubscribe();
        };
      }, [sessionId, modelDirectories]);

      const provider = directoryProvider ?? selectedProviderOf(projection);
      if (provider !== "codingplan") return null;
      return React.createElement(ComposerPhotonBalance, { openSettings: props.openSettings });
    }

    /* ---- 消息底栏：本轮消耗的光子（紧挨内置的“用量”读数） ---- */

    const turnPhotonIndexes = new WeakMap();
    const photonNumberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

    function formatPhotonAmount(value) {
      if (typeof value !== "number" || !Number.isFinite(value)) return "—";
      if (value > 0 && value < 0.01) return "<0.01";
      return photonNumberFormat.format(value);
    }

    /** 读本轮所有 assistant 节点的 bohriumPhotons，和内置“用量”按 turn 归组。 */
    function turnPhotonsForMessage(nodes, messageId) {
      let index = turnPhotonIndexes.get(nodes);
      if (index === undefined) {
        index = new Map();
        const turns = new Map();
        for (const value of nodes) {
          if (typeof value !== "object" || value === null) continue;
          const { kind, messageId: nodeMessageId, turn, usage, interrupted } = value;
          if (kind !== "assistant" || typeof turn !== "number") continue;
          let entry = turns.get(turn);
          if (entry === undefined) {
            entry = { photons: 0, priced: false, partial: false };
            turns.set(turn, entry);
          }
          if (typeof nodeMessageId === "string" && !index.has(nodeMessageId)) index.set(nodeMessageId, entry);
          const amount = usage?.bohriumPhotons;
          if (typeof amount === "number" && Number.isFinite(amount) && amount >= 0) {
            entry.photons += amount;
            entry.priced = true;
          } else if (amount !== undefined) {
            entry.partial = true;
          }
          if (interrupted === true) entry.partial = true;
        }
        turnPhotonIndexes.set(nodes, index);
      }
      return index.get(messageId);
    }

    function TurnPhotonReading({ useChat, ...owner }) {
      return typeof useChat === "function" ? React.createElement(TurnPhotonCost, { ...owner, useChat }) : null;
    }

    function TurnPhotonCost({ messageId, useChat }) {
      const label = useChat((snapshot) => {
        const nodes = snapshot.legacy?.nodes;
        if (!Array.isArray(nodes)) return undefined;
        const entry = turnPhotonsForMessage(nodes, messageId);
        if (entry === undefined || !entry.priced) return undefined;
        return (entry.partial ? "玻尔Bohrium · 本轮已报 " : "玻尔Bohrium · 本轮消耗 ") + formatPhotonAmount(entry.photons) + " 光子";
      });
      if (label === undefined) return null;
      return React.createElement(
        "span",
        {
          style: {
            fontSize: "12px",
            lineHeight: "18px",
            color: MUTED,
            whiteSpace: "nowrap",
            userSelect: "none",
          },
          title: "按玻尔Bohrium 门户目录价把本轮 token 用量折算为光子（1 元 = 100 光子）",
        },
        label,
      );
    }

    /* ---- 模型选择器：倍率 + 上游标签（标签只渲染真实给出的字段） ---- */

    const modelMetaCache = { at: 0, data: null, promise: null };

    async function loadModelMeta() {
      if (modelMetaCache.data && Date.now() - modelMetaCache.at < 5 * 60_000) return modelMetaCache.data;
      if (modelMetaCache.promise) return modelMetaCache.promise;
      modelMetaCache.promise = (async () => {
        try {
          const response = await fetch(resolveUrl(MODEL_META_PATH), {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store",
            headers: { Accept: "application/json" },
          });
          const payload = await readJson(response);
          modelMetaCache.data = payload;
          modelMetaCache.at = Date.now();
        } catch {
          // 拉不到价目就不显示倍率，模型列表照常可用
        } finally {
          modelMetaCache.promise = null;
        }
        return modelMetaCache.data;
      })();
      return modelMetaCache.promise;
    }

    function useModelMeta() {
      const [data, setData] = React.useState(modelMetaCache.data);
      React.useEffect(() => {
        let alive = true;
        loadModelMeta().then((next) => {
          if (alive) setData(next);
        });
        return () => {
          alive = false;
        };
      }, []);
      return data;
    }

    function modelTagStyle(tag) {
      const color = tag === "限时免费" || tag === "限时折扣" ? "#d03050"
        : tag === "夜间折扣" ? "#18a058"
          : tag === "上新" ? "#2f6fed"
            : "#6b7280";
      return {
        marginLeft: "6px",
        padding: "1px 7px",
        borderRadius: "999px",
        border: "1px solid " + color,
        color,
        fontSize: "11px",
        lineHeight: "16px",
        whiteSpace: "nowrap",
        flex: "none",
      };
    }

    function formatMultiplier(value) {
      if (typeof value !== "number" || !Number.isFinite(value)) return "";
      return value.toFixed(2).replace(/0$/, "");
    }

    function CodingPlanModelLabelInner(props) {
      const { model, placement } = props;
      const payload = useModelMeta();
      const meta = payload && payload.models && model ? payload.models[model.id] : undefined;
      const name = model && model.name ? model.name : "";
      const multiplier = meta && typeof meta.multiplier === "number" ? meta.multiplier : null;
      const tags = meta && Array.isArray(meta.tags) ? meta.tags : [];
      const compact = placement === "trigger";
      const children = [];
      children.push(React.createElement(
        "span",
        { key: "name", style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "0 1 auto" } },
        name,
      ));
      if (multiplier !== null) {
        children.push(React.createElement(
          "span",
          { key: "rate", style: { color: MUTED, fontSize: "11px", lineHeight: "16px", whiteSpace: "nowrap", flex: "none" } },
          " · x" + formatMultiplier(multiplier),
        ));
      }
      if (!compact) {
        for (let index = 0; index < tags.length; index++) {
          const tag = tags[index];
          children.push(React.createElement("span", { key: "tag-" + index, style: modelTagStyle(tag), title: tag }, tag));
        }
      }
      const title = [];
      if (meta) {
        if (typeof meta.inputPrice === "number") title.push("输入 ¥" + meta.inputPrice + "/百万 token");
        if (typeof meta.outputPrice === "number") title.push("输出 ¥" + meta.outputPrice + "/百万 token");
        if (typeof meta.cacheReadPrice === "number") title.push("缓存读 ¥" + meta.cacheReadPrice + "/百万 token");
        if (typeof meta.tiers === "number" && meta.tiers > 1) title.push("共 " + meta.tiers + " 个输入档位（官方只给一个消耗倍率）");
      }
      if (multiplier !== null) {
        title.push(meta && meta.multiplierSource === "official"
          ? "官方消耗速度（玻尔Bohrium 模型选择器 usageMultiplier）"
          : "倍率来源：玻尔Bohrium 官方模型目录");
      }
      return React.createElement(
        "span",
        { style: { display: "inline-flex", alignItems: "center", minWidth: 0 }, title: title.length > 0 ? title.join(" · ") : undefined },
        children,
      );
    }

    let slotsService = null;

    function findOtherModelLabel() {
      try {
        const entries = slotsService && typeof slotsService.entries === "function"
          ? slotsService.entries("conversation.input.model.label")
          : [];
        let best;
        for (const entry of entries) {
          if (!entry || entry.component === CodingPlanModelLabel) continue;
          const priority = entry.options && typeof entry.options.priority === "number" ? entry.options.priority : 0;
          if (best === undefined || priority < best.priority) best = { entry, priority };
        }
        return best && best.entry;
      } catch {
        return undefined;
      }
    }

    function CodingPlanModelLabel(props) {
      const provider = props.provider;
      if (!provider || provider.id !== "codingplan") {
        const other = findOtherModelLabel();
        if (other && other.component) {
          return React.createElement(other.component, props);
        }
        return React.createElement("span", null, (props.model && props.model.name) || "");
      }
      return React.createElement(CodingPlanModelLabelInner, props);
    }

    function apply(ctx) {
      try {
        slotsService = (() => {
          try {
            return ctx.get("slots") ?? ctx.slots;
          } catch {
            return ctx.slots;
          }
        })();
      } catch {
        slotsService = null;
      }
      const openSettingsSection = () => {
        try {
          const seat = slotsService && typeof slotsService.entries === "function"
            ? slotsService.entries("sidebar.settings")[0]?.store
            : undefined;
          if (seat && typeof seat.create === "function") {
            const instance = seat.create();
            const actions = instance && instance.actions;
            if (actions && typeof actions.openSection === "function") {
              actions.openSection("codingplan");
              return;
            }
            if (actions && typeof actions.open === "function") {
              actions.open();
              return;
            }
          }
        } catch {}
        // 兜底：直接操作设置面板（store seat 不可用时）
        try {
          const isOpen = () => document.querySelector('[data-shortcut-modal="settings"]') !== null;
          if (!isOpen()) {
            const trigger = Array.from(document.querySelectorAll('button[aria-haspopup="dialog"][aria-expanded]'))
              .find((button) => button.getAttribute("aria-expanded") !== "true");
            if (trigger) trigger.click();
          }
          let attempts = 12;
          const clickRow = () => {
            if (attempts <= 0) return;
            attempts -= 1;
            const row = Array.from(document.querySelectorAll('button, [role="tab"], a'))
              .find((element) => (element.textContent || "").trim() === "玻尔Bohrium");
            if (row) {
              row.click();
              return;
            }
            window.setTimeout(clickRow, 100);
          };
          window.setTimeout(clickRow, 100);
        } catch {}
      };
      ctx.slots.inject("settings.section", () =>
        ctx.slots.register(
          {
            name: "settings.section",
            id: "codingplan",
            order: 36,
            label: () => "玻尔Bohrium",
            inject: () => ({}),
          },
          CodingPlanSection,
        ),
      );
      try {
        ctx.slots.inject("conversation.input.right", () =>
          ctx.slots.register(
            {
              name: "conversation.input.right",
              id: "dsh-content-Bohrium-composer-balance",
              order: 4,
              inject: () => ({
                getModelDirectories: () => {
                  try {
                    return ctx.get("modelDirectories");
                  } catch {
                    return undefined;
                  }
                },
                openSettings: openSettingsSection,
              }),
            },
            ComposerPhotonBalanceGate,
          ),
        );
      } catch (error) {
        console.error("[dsh-content-Bohrium] composer balance slot failed to register:", error);
      }
      try {
        ctx.slots.inject("conversation.chat.assistant-actions", () =>
          ctx.slots.register(
            {
              name: "conversation.chat.assistant-actions",
              id: "dsh-content-Bohrium-turn-photons",
              order: 36,
              inject: () => ({}),
            },
            TurnPhotonReading,
          ),
        );
      } catch (error) {
        console.error("[dsh-content-Bohrium] turn photon slot failed to register:", error);
      }
      try {
        ctx.slots.inject("conversation.input.model.label", () =>
          ctx.slots.register(
            {
              name: "conversation.input.model.label",
              priority: -110,
              inject: () => ({}),
            },
            CodingPlanModelLabel,
          ),
        );
      } catch (error) {
        console.error("[dsh-content-Bohrium] model label slot failed to register:", error);
      }
    }

    exports.name = name;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
