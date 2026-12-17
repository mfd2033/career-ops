// cli-account-shared.mjs — 引擎账号适配器的纯逻辑（零 node 依赖）。
//
// 单独成文件的原因与 cli-session-shared.mjs 相同：配置页（client）需要知道
// 「哪些引擎有账号适配器」来决定显不显示账号行，而跑状态命令、读身份文件是
// 服务端的事（cli-account.mjs）。纯逻辑放这里，node --test 可直接覆盖解析规则。
//
// 纪律（ADR：AI 引擎账号行）：
//   • 只产出身份信息（是否登录、账号名、登录方式码），绝不回传任何 token/密钥；
//   • 登录方式用稳定的码（browser/oauth/api_key/chatgpt），文案留在 i18n，
//     服务端不拼人类可读句子（否则双语与后续改词都要改后端）；
//   • 解析不到就是解析不到（null），不猜「大概登录了」——页面据此区分
//     「未登录」与「无法读取」，两者对用户是两个动作。

/** 登录方式码 → i18n 键在消费方映射；这里只给码。 */
export const ACCOUNT_METHODS = Object.freeze(["browser", "oauth", "api_key", "chatgpt"]);

/**
 * 每引擎的账号适配器。
 *
 * 实测来源（2026-12，本机）：
 *   - claude:   `claude auth status --json` → {loggedIn, authMethod}，不返回邮箱；
 *               邮箱只在 `~/.claude.json` 的 oauthAccount.emailAddress 里（有则读）。
 *   - qoder-cn: `qoderclicn status --output json` → {logged_in, username, login_method}。
 *   - codex:    `codex login status`（「Logged in / Not logged in」文本）；
 *               文件兜底 `~/.codex/auth.json`（tokens 或 OPENAI_API_KEY）。
 * 不在表里的引擎（opencode、gemini、qwen、copilot…）没有账号适配器，
 * 配置页不显示账号行——它们的登录形态各自不同，没有实测过的命令就不编。
 */
export const ACCOUNT_ADAPTERS = Object.freeze({
  claude: {
    statusArgv: ["auth", "status", "--json"],
    // 切换账号 = 走 CLI 自己的登录流程；不在页面里存凭据。
    loginArgv: ["auth", "login"],
  },
  "qoder-cn": {
    statusArgv: ["status", "--output", "json"],
    loginArgv: ["login"],
  },
  codex: {
    statusArgv: ["login", "status"],
    loginArgv: ["login"],
  },
});

/** 该引擎是否有账号适配器（前后端共用的唯一判定）。 */
export function hasCliAccount(cliId) {
  return typeof cliId === "string" && Object.hasOwn(ACCOUNT_ADAPTERS, cliId);
}

/**
 * 只能「打开终端」，不能由页面代跑登录的引擎。
 *
 * CodeBuddy 的登录/登出是 TUI 内的斜杠命令（/login、/logout），CLI 没有
 * login/auth 子命令，也没有可读的账号接口。所以它不进 ACCOUNT_ADAPTERS
 * （不显示「当前账号」），只给一个拉起交互终端的入口，由用户自己在窗口里换号。
 * argv 为空 = 启动该 CLI 的交互会话。
 */
export const TUI_ENTRY_CLIS = Object.freeze({
  codebuddy: { argv: [] },
});

/** 该引擎是否只提供「打开终端」入口（不含账号读取）。 */
export function hasCliTui(cliId) {
  return typeof cliId === "string" && Object.hasOwn(TUI_ENTRY_CLIS, cliId);
}

/**
 * 「打开终端」的 argv。白名单之外一律 null，客户端无法借这个入口执行任意命令。
 * @param {string} cliId
 * @param {string} binPath
 * @returns {string[] | null}
 */
export function openTuiArgv(cliId, binPath) {
  if (!hasCliTui(cliId) || typeof binPath !== "string" || !binPath) return null;
  return [binPath, ...TUI_ENTRY_CLIS[cliId].argv];
}

/**
 * 账号名清洗：去掉控制字符、压缩首尾空白、限长。
 * 账号名来自第三方 CLI 的 stdout，长度不可控；页面虽然没有注入面（React 转义），
 * 但一个超长串会把账号条撑破，所以在这里收口。
 * @param {unknown} value
 * @returns {string | null}
 */
export function cleanAccountName(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned) return null;
  return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned;
}

/** JSON 对象解析：非对象/坏 JSON 一律 null（不抛）。 */
function parseJsonObject(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * Claude Code 的 `auth status --json`。
 * authMethod 只映射已知两种，其余留 null（页面只显示「已登录」）。
 * @param {string} stdout
 * @returns {{loggedIn: boolean, name: string | null, method: string | null} | null}
 */
export function parseClaudeStatus(stdout) {
  const data = parseJsonObject(stdout);
  if (!data || typeof data.loggedIn !== "boolean") return null;
  if (!data.loggedIn) return { loggedIn: false, name: null, method: null };
  const method = data.authMethod === "oauth_token" ? "oauth" : data.authMethod === "api_key" ? "api_key" : null;
  return { loggedIn: true, name: null, method };
}

/**
 * `~/.claude.json` 的身份兜底：只取 oauthAccount 里的邮箱，其余字段一概不碰。
 * @param {string} text
 * @returns {{name: string} | null}
 */
export function parseClaudeIdentity(text) {
  const data = parseJsonObject(text);
  const account = data?.oauthAccount;
  if (!account || typeof account !== "object") return null;
  const name = cleanAccountName(account.emailAddress ?? account.email);
  return name ? { name } : null;
}

/**
 * Qoder CN 的 `status --output json`。
 * @param {string} stdout
 * @returns {{loggedIn: boolean, name: string | null, method: string | null} | null}
 */
export function parseQoderStatus(stdout) {
  const data = parseJsonObject(stdout);
  if (!data || typeof data.logged_in !== "boolean") return null;
  if (!data.logged_in) return { loggedIn: false, name: null, method: null };
  return {
    loggedIn: true,
    name: cleanAccountName(data.username),
    method: data.login_method === "browser" ? "browser" : null,
  };
}

/**
 * Codex 的 `login status` 文本输出。
 * 版本间措辞有差异，这里认「否定优先」：先判未登录，再判已登录，
 * 否则 "Not logged in" 会被 /logged in/ 误判成已登录。
 * @param {string} stdout
 * @returns {{loggedIn: boolean, name: string | null, method: string | null} | null}
 */
export function parseCodexStatus(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return null;
  const text = stdout;
  const lower = text.toLowerCase();
  if (/not\s+(logged|signed)\s+in|not\s+authenticated|no\s+(credentials|auth)/.test(lower)) {
    return { loggedIn: false, name: null, method: null };
  }
  if (!/(logged|signed)\s+in|authenticated/.test(lower)) return null;
  const email = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  const method = /api[\s_-]?key/.test(lower) ? "api_key" : "chatgpt";
  return { loggedIn: true, name: email ? cleanAccountName(email[0]) : null, method };
}

/**
 * `~/.codex/auth.json` 兜底：只判「有没有凭据、属于哪种登录」，
 * tokens 本身一律不外传。空对象/坏 JSON 视为没有凭据（null），
 * 而不是「未登录」——文件存在但读不出凭据时，页面应说「无法读取」。
 * @param {string} text
 * @returns {{loggedIn: boolean, name: string | null, method: string | null} | null}
 */
export function parseCodexAuth(text) {
  const data = parseJsonObject(text);
  if (!data) return null;
  const hasApiKey = typeof data.OPENAI_API_KEY === "string" && data.OPENAI_API_KEY.trim() !== "";
  const tokens = data.tokens;
  const hasTokens =
    !!tokens &&
    typeof tokens === "object" &&
    ["access_token", "id_token", "refresh_token", "account_id"].some(
      (key) => typeof tokens[key] === "string" && tokens[key] !== "",
    );
  if (!hasApiKey && !hasTokens) return null;
  return { loggedIn: true, name: null, method: hasApiKey ? "api_key" : "chatgpt" };
}

/**
 * 「切换账号」的 argv（binPath 之后是登录子命令）。白名单之外一律 null，
 * 调用方据此拒绝——客户端不能借这个入口执行任意命令。
 * @param {string} cliId
 * @param {string} binPath
 * @returns {string[] | null}
 */
export function switchAccountArgv(cliId, binPath) {
  if (!hasCliAccount(cliId) || typeof binPath !== "string" || !binPath) return null;
  return [binPath, ...ACCOUNT_ADAPTERS[cliId].loginArgv];
}
