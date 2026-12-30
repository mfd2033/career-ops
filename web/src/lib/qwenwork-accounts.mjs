// qwenwork-accounts.mjs — 千问办公（QwenWorkCN）多账号：账号登记表 + 每账号独立 userData 目录。
//
// 背景：千问办公的登录态落在 Electron userData 目录（默认 %APPDATA%\QwenWorkCN）里的
// auth-v2.dat / auth.dat，由 Chromium safeStorage（DPAPI 保护）加密。它支持
// `--user-data-dir=<目录>` 启动第二个独立实例，所以「多账号」= 每个账号一份独立 userData：
//   data/qwenwork-homes/<id>/     新增账号的 userData（Local State / auth / 缓存都在这里）
// 默认账号（id "default"）不登记、不落盘：它直接用 %APPDATA%\QwenWorkCN，行为与改造前一致。
// 新增账号后，用户在配置页点「打开千问办公」启动该账号的独立窗口并登录；页面只读取
// auth 里的展示信息（昵称 / 用户名 / 是否已登录），绝不返回 token 或 refreshToken。
import fs from "node:fs";
import path from "node:path";
import { decryptSafeStorageFile, qwenworkUserDataDir } from "./qwenwork-runtime.mjs";

const ACCOUNTS_FILE = path.join("data", "qwenwork-accounts.json");
const HOMES_DIR = path.join("data", "qwenwork-homes");
/** 默认账号 id：本机默认 userData 目录，不登记、不落盘。 */
export const QWENWORK_DEFAULT_ACCOUNT_ID = "default";

function cleanText(value, max = 80) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

/** 从账号目录的 auth 文件里读展示信息（不返回任何 token）。 */
export function readQwenworkAccountInfo(userDataDir) {
  const dir = cleanText(userDataDir, 1024);
  if (!dir) return { hasAuth: false, name: "", username: "" };
  for (const file of ["auth-v2.dat", "auth.dat"]) {
    const text = decryptSafeStorageFile(path.join(dir, file), dir);
    if (!text) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const token = typeof parsed?.token === "string" ? parsed.token.trim() : "";
    if (!token) continue;
    const user = parsed?.user && typeof parsed.user === "object" ? parsed.user : {};
    const name = cleanText(user.name) || cleanText(user.username);
    const username = cleanText(user.username);
    return { hasAuth: true, name, username };
  }
  return { hasAuth: false, name: "", username: "" };
}

function sanitizeAccounts(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list) {
    if (!a || typeof a !== "object") continue;
    if (typeof a.id !== "string" || !/^qw-\d+$/.test(a.id)) continue;
    if (typeof a.alias !== "string" || !a.alias.trim()) continue;
    out.push({
      id: a.id,
      alias: a.alias.trim().slice(0, 40),
      ...(typeof a.createdAt === "string" && a.createdAt ? { createdAt: a.createdAt } : {}),
    });
  }
  return out;
}

function resolveActive(raw, accounts) {
  return typeof raw === "string" && (raw === QWENWORK_DEFAULT_ACCOUNT_ID || accounts.some((a) => a.id === raw))
    ? raw
    : QWENWORK_DEFAULT_ACCOUNT_ID;
}

/** 登记表全量（缺省 / 损坏按空表 + default 处理）。 */
function readQwenworkStore(root) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, ACCOUNTS_FILE), "utf8"));
    const accounts = sanitizeAccounts(j?.accounts);
    return { activeAccountId: resolveActive(j?.activeAccountId, accounts), accounts };
  } catch {
    return { activeAccountId: QWENWORK_DEFAULT_ACCOUNT_ID, accounts: [] };
  }
}

function writeQwenworkStore(root, store) {
  const file = path.join(root, ACCOUNTS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const accounts = sanitizeAccounts(store.accounts);
  const activeAccountId = resolveActive(store.activeAccountId, accounts);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ activeAccountId, accounts }, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 某登记账号的隔离 userData 目录。 */
export function qwenworkAccountHome(id, root) {
  return path.join(root, HOMES_DIR, id);
}

/**
 * 某账号实际使用的 Electron userData 目录。
 * 默认账号用本机默认目录（可用 opts.defaultDir 注入，测试不碰真实凭据）。
 */
export function qwenworkAccountUserDataDir(id, root, opts = {}) {
  if (!id || id === QWENWORK_DEFAULT_ACCOUNT_ID) {
    return typeof opts.defaultDir === "string" && opts.defaultDir ? opts.defaultDir : qwenworkUserDataDir();
  }
  return qwenworkAccountHome(id, root);
}

/** 当前激活账号 id（配置页「使用中」）；默认 "default"。 */
export function getActiveQwenworkAccountId(root) {
  return readQwenworkStore(root).activeAccountId;
}

/** 切换当前账号（"default" 或已登记账号）；返回是否成功。 */
export function setActiveQwenworkAccount(id, root) {
  const store = readQwenworkStore(root);
  const next = typeof id === "string" ? id : "";
  if (next !== QWENWORK_DEFAULT_ACCOUNT_ID && !store.accounts.some((a) => a.id === next)) return false;
  writeQwenworkStore(root, { ...store, activeAccountId: next });
  return true;
}

/**
 * 账号列表（含隐含的 default 账号）。只给展示信息：id / 别名 / 展示名 / 用户名 / 是否已登录。
 * 绝不返回 token、refreshToken 或邮箱。
 * @param {string} root
 * @param {{ defaultDir?: string }} [opts]
 */
export function listQwenworkAccounts(root, opts = {}) {
  const defaultDir = qwenworkAccountUserDataDir(QWENWORK_DEFAULT_ACCOUNT_ID, root, opts);
  const def = {
    id: QWENWORK_DEFAULT_ACCOUNT_ID,
    alias: "默认账号",
    isDefault: true,
    ...readQwenworkAccountInfo(defaultDir),
  };
  const extra = readQwenworkStore(root).accounts.map((a) => ({
    id: a.id,
    alias: a.alias,
    isDefault: false,
    ...(a.createdAt ? { createdAt: a.createdAt } : {}),
    ...readQwenworkAccountInfo(qwenworkAccountHome(a.id, root)),
  }));
  return [def, ...extra];
}

/**
 * 新增账号：只建隔离目录并登记，不涉及凭据（登录在独立窗口里做）。
 * 别名可空，默认「千问办公 N」。新增不改「使用中」账号。
 */
export function addQwenworkAccount(alias, root) {
  const store = readQwenworkStore(root);
  const next = store.accounts.reduce((m, a) => Math.max(m, Number(a.id.slice(3)) || 0), 0) + 1;
  const id = `qw-${next}`;
  const requested = readAlias(alias);
  const name = requested || `千问办公 ${next}`;
  const home = qwenworkAccountHome(id, root);
  fs.mkdirSync(home, { recursive: true });
  const entry = { id, alias: name, createdAt: new Date().toISOString() };
  writeQwenworkStore(root, { ...store, accounts: [...store.accounts, entry] });
  return { ...entry, userDataDir: home };
}

function readAlias(input) {
  const raw = typeof input === "string" ? input : input && typeof input === "object" ? input.alias : "";
  return typeof raw === "string" ? raw.trim().slice(0, 40) : "";
}

/** 移除登记账号（只摘登记，不删隔离目录；被移除的是当前账号时回落到 default）。 */
export function removeQwenworkAccount(id, root) {
  const store = readQwenworkStore(root);
  const left = store.accounts.filter((a) => a.id !== id);
  if (left.length === store.accounts.length) return false;
  const activeAccountId = store.activeAccountId === id ? QWENWORK_DEFAULT_ACCOUNT_ID : store.activeAccountId;
  writeQwenworkStore(root, { activeAccountId, accounts: left });
  return true;
}

/** 是否有该账号（default / 空视为有效）。 */
export function hasQwenworkAccount(id, root) {
  if (!id || id === QWENWORK_DEFAULT_ACCOUNT_ID) return true;
  return readQwenworkStore(root).accounts.some((a) => a.id === id);
}

/**
 * 并发池分桶 / 派发用的有效账号 id：qwenwork 给 "default" / "qw-N"（缺省取当前账号），
 * 其它引擎返回 ""。与 qwenworkAccountEnv 同一套「缺省 = 当前账号」语义。
 */
export function resolveQwenworkAccountId(cliId, accountId, root) {
  if (cliId !== "qwenwork") return "";
  if (typeof accountId === "string" && accountId.trim() !== "") return accountId.trim();
  return readQwenworkStore(root).activeAccountId;
}

/**
 * 派发子进程时叠加的账号标记：只有 qwenwork 引擎且最终账号不是 default 时带出，
 * spawn-cli.mjs 据此选择 prepareQwenworkRuntime 缓存的那份账号凭据。
 */
export function qwenworkAccountEnv(cliId, accountId, root) {
  if (cliId !== "qwenwork") return {};
  const effective = resolveQwenworkAccountId(cliId, accountId, root);
  if (!effective || effective === QWENWORK_DEFAULT_ACCOUNT_ID) return {};
  return { CAREER_OPS_QWENWORK_ACCOUNT: effective };
}
