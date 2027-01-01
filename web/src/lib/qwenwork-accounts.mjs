// qwenwork-accounts.mjs — 千问办公（QwenWorkCN）多账号：账号登记表 + 登录态快照。
//
// 背景：千问办公的登录态落在 Electron userData 目录（默认 %APPDATA%\QwenWorkCN）里的
// auth-v2.dat / auth.dat，由 Chromium safeStorage（DPAPI 保护）加密。千问办公 2.9.4
// 起主进程启动时强制校验 userData 必须等于默认目录，带 --user-data-dir 启动
// 会直接抛 SELECTIVE_STARTUP_DIRECTORY_MISMATCH，所以独立数据目录的多开方案已不可行。
//
// 现在的「多账号」= 登录态快照：千问办公本身只保留单实例登录，每次只登录一个账号；
// 用户在千问办公里登录目标账号后点「保存当前登录为账号」，把默认 userData 里的
//   Local State（OSCrypt AES key）+ auth-v2.dat / auth.dat
// 复制到 data/qwenwork-homes/<id>/。评估时按「使用中」账号读各自的快照铸造 MaaS key，
// 切换账号只是换一份快照，不需要同时运行多个千问办公窗口。
// 默认账号（id "default"）不登记、不落盘：直接读本机默认目录，跟随千问办公当前登录。
// 页面只读取展示信息（昵称 / 用户名 / 是否已登录 / 是否过期），绝不返回 token 或 refreshToken。
import fs from "node:fs";
import path from "node:path";
import { decryptSafeStorageFile, qwenworkUserDataDir, warmAesKey } from "./qwenwork-runtime.mjs";

const ACCOUNTS_FILE = path.join("data", "qwenwork-accounts.json");
const HOMES_DIR = path.join("data", "qwenwork-homes");
/** 默认账号 id：本机默认 userData 目录，不登记、不落盘。 */
export const QWENWORK_DEFAULT_ACCOUNT_ID = "default";

function cleanText(value, max = 80) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

/** 登录态是否已过期（缺 expiresAt 或格式不对时按未过期处理）。 */
export function isQwenworkAuthExpired(expiresAt, now = Date.now()) {
  if (typeof expiresAt !== "string" || !expiresAt.trim()) return false;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) && ms <= now;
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
    return {
      hasAuth: true,
      name,
      username,
      ...(isQwenworkAuthExpired(parsed?.expiresAt) ? { expired: true } : {}),
    };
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

/**
 * 某登记账号的登录态快照目录（同时充当 qwen-code 子进程的 userDataDir）。
 */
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
 * 预热各账号目录的 OSCrypt AES key（异步，不阻塞事件循环）。
 *
 * DPAPI 解 encrypted_key 要拉 PowerShell 子进程（实测冷态 ~0.85s/次），请求路径
 * 不允许同步子进程（ADR-0098 决议 3）；先异步解好写进签名缓存，后面同步的
 * `listQwenworkAccounts` / `readQwenworkAccountInfo` 直接命中缓存，不再 spawn。
 *
 * @param {string} root
 * @param {{ defaultDir?: string }} [opts]
 */
export async function warmQwenworkAesKeys(root, opts = {}) {
  const defaultDir = qwenworkAccountUserDataDir(QWENWORK_DEFAULT_ACCOUNT_ID, root, opts);
  const homes = readQwenworkStore(root).accounts.map((a) => qwenworkAccountHome(a.id, root));
  const dirs = [defaultDir, ...homes].filter((dir) => typeof dir === "string" && dir);
  await Promise.all(dirs.map((dir) => warmAesKey(dir)));
}

/**
 * 账号列表（含隐含的 default 账号）。只给展示信息：id / 别名 / 展示名 / 用户名 / 是否已登录 / 是否过期。
 * 绝不返回 token、refreshToken 或邮箱。
 * @param {string} root
 * @param {{ defaultDir?: string, readInfo?: (dir: string) => { hasAuth: boolean, name?: string, username?: string, expired?: boolean } }} [opts]
 */
export function listQwenworkAccounts(root, opts = {}) {
  const readInfo = typeof opts.readInfo === "function" ? opts.readInfo : readQwenworkAccountInfo;
  const defaultDir = qwenworkAccountUserDataDir(QWENWORK_DEFAULT_ACCOUNT_ID, root, opts);
  const def = {
    id: QWENWORK_DEFAULT_ACCOUNT_ID,
    alias: "默认账号",
    isDefault: true,
    ...readInfo(defaultDir),
  };
  const extra = readQwenworkStore(root).accounts.map((a) => ({
    id: a.id,
    alias: a.alias,
    isDefault: false,
    ...(a.createdAt ? { createdAt: a.createdAt } : {}),
    ...readInfo(qwenworkAccountHome(a.id, root)),
  }));
  return [def, ...extra];
}

/** 快照需要复制的文件：Local State 提供 OSCrypt AES key，auth 文件是加密后的登录态。 */
const SNAPSHOT_FILES = ["Local State", "auth-v2.dat", "auth.dat"];

/**
 * 把默认 userData 里的登录态文件复制到账号快照目录。
 * 每个文件先写临时文件再改名，避免中途失败留下半份凭据。
 * @param {string} sourceDir
 * @param {string} targetDir
 * @returns {boolean}
 */
function copyLoginSnapshot(sourceDir, targetDir) {
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const file of SNAPSHOT_FILES) {
      const source = path.join(sourceDir, file);
      const target = path.join(targetDir, file);
      if (!fs.existsSync(source)) {
        // auth 文件以源为准：源里没有的旧 auth 文件要清掉，否则读取时会先命中过期快照
        if (file !== "Local State") fs.rmSync(target, { force: true });
        continue;
      }
      const tmp = `${target}.${process.pid}.tmp`;
      fs.copyFileSync(source, tmp);
      fs.renameSync(tmp, target);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 把千问办公当前登录态保存为账号快照。
 * 同一用户名（快照里已有）时覆盖原账号的登录态，不重复建档；新增不改「使用中」账号。
 * 当前默认目录没有可读登录态时返回 { ok: false, reason: "no-auth" }，不建空账号。
 *
 * @param {string} alias
 * @param {string} root
 * @param {{ defaultDir?: string, readInfo?: (dir: string) => { hasAuth: boolean, name?: string, username?: string } }} [opts]
 */
export function addQwenworkAccount(alias, root, opts = {}) {
  const readInfo = typeof opts.readInfo === "function" ? opts.readInfo : readQwenworkAccountInfo;
  const defaultDir = qwenworkAccountUserDataDir(QWENWORK_DEFAULT_ACCOUNT_ID, root, opts);
  const current = readInfo(defaultDir);
  if (!current?.hasAuth) return { ok: false, reason: "no-auth" };

  const store = readQwenworkStore(root);
  const username = typeof current.username === "string" ? current.username : "";
  // 先按用户名命中已有快照；没命中时兜底复用第一条空快照（旧版「新增账号」留下的空目录），
  // 避免升级后保存登录态凭空多出一条重复账号。
  const existing =
    (username
      ? store.accounts.find((account) => readInfo(qwenworkAccountHome(account.id, root))?.username === username)
      : null) ||
    store.accounts.find((account) => !readInfo(qwenworkAccountHome(account.id, root))?.hasAuth);
  if (existing) {
    const home = qwenworkAccountHome(existing.id, root);
    if (!copyLoginSnapshot(defaultDir, home) || !readInfo(home)?.hasAuth) {
      return { ok: false, reason: "snapshot-failed" };
    }
    return { ok: true, updated: true, account: { ...existing, userDataDir: home } };
  }

  const next = store.accounts.reduce((max, account) => Math.max(max, Number(account.id.slice(3)) || 0), 0) + 1;
  const id = `qw-${next}`;
  const requested = readAlias(alias);
  const name = requested || `千问办公 ${next}`;
  const home = qwenworkAccountHome(id, root);
  if (!copyLoginSnapshot(defaultDir, home) || !readInfo(home)?.hasAuth) {
    return { ok: false, reason: "snapshot-failed" };
  }
  const entry = { id, alias: name, createdAt: new Date().toISOString() };
  writeQwenworkStore(root, { ...store, accounts: [...store.accounts, entry] });
  return { ok: true, updated: false, account: { ...entry, userDataDir: home } };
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
