// codebuddy-accounts.mjs — CodeBuddy CLI 多账号：账号登记表 + 每账号独立 home（USERPROFILE 隔离）。
//
// 背景：CodeBuddy CLI 的登录态落在 `<os.homedir()>\AppData\Local\CodeBuddyExtension\
// Data\Public\auth\Tencent-Cloud.coding-copilot.info`，配置文件落在 `<os.homedir()>\.codebuddy\`。
// CLI 没有 `--user-data-dir`，也没有切换账号的命令；但它的 home 来自 `os.homedir()`
// （Windows 读 USERPROFILE）。实测把子进程的 USERPROFILE 指到一个临时目录后，CLI 会从
// 新 home 读 auth（restore-probe 路径与 userId 都来自新 home），真实凭据不受影响。
// 所以「多账号」= 每账号一个独立 home + 派发时按账号覆盖 USERPROFILE / HOME。
//
// 存储（都在 gitignored 的 data/ 下，不进仓库）：
//   data/codebuddy-accounts.json   { "activeAccountId": "default", "accounts": [ { "id": "cb-1", "alias": "…", "createdAt": "…" } ] }
//   data/codebuddy-homes/<id>/     USERPROFILE 目录（含 AppData/Local/CodeBuddyExtension/… 与 .codebuddy/）
//
// 默认账号（id "default"）不登记、不覆盖：它用的就是真实 USERPROFILE，行为与改造前一致。
// 派发时 accountId 缺省 → 用登记表里的 activeAccountId（配置页「当前账号」可切换）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** auth 文件相对 home 的路径（CLI FilePathServiceImpl.getAuthSavePath 的落点）。 */
export const CODEBUDDY_AUTH_REL = Object.freeze([
  "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info",
]);

const ACCOUNTS_FILE = path.join("data", "codebuddy-accounts.json");
const HOMES_DIR = path.join("data", "codebuddy-homes");

/** 真实用户 home（默认账号用它，不覆盖）。 */
function realHome() {
  return process.env.USERPROFILE || os.homedir();
}

/** 某 home 下 CLI 的 auth 文件路径。 */
export function codebuddyAuthFile(home) {
  return path.join(home, ...CODEBUDDY_AUTH_REL);
}

/** 只读取展示信息（昵称 / uid / 是否有 auth），绝不返回 token。 */
export function readCodebuddyAuthInfo(home) {
  try {
    const raw = fs.readFileSync(codebuddyAuthFile(home), "utf8");
    const j = JSON.parse(raw);
    return {
      hasAuth: true,
      nickname: typeof j?.account?.nickname === "string" ? j.account.nickname : "",
      uid: typeof j?.account?.uid === "string" ? j.account.uid : "",
    };
  } catch {
    return { hasAuth: false, nickname: "", uid: "" };
  }
}

function sanitizeAccounts(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (a) => a && typeof a.id === "string" && /^cb-\d+$/.test(a.id) && typeof a.alias === "string",
  );
}

/** 登记表全量（accounts + activeAccountId）。文件坏/缺失一律当空表 + default。 */
function readCodebuddyStore(root) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, ACCOUNTS_FILE), "utf8"));
    const accounts = sanitizeAccounts(j?.accounts);
    const active =
      typeof j?.activeAccountId === "string" &&
      (j.activeAccountId === "default" || accounts.some((a) => a.id === j.activeAccountId))
        ? j.activeAccountId
        : "default";
    return { activeAccountId: active, accounts };
  } catch {
    return { activeAccountId: "default", accounts: [] };
  }
}

/** 账号登记表（原始条目）。文件坏/缺失一律当空表。 */
export function readCodebuddyAccounts(root) {
  return readCodebuddyStore(root).accounts;
}

/** 原子写登记表。 */
function writeCodebuddyStore(root, store) {
  const file = path.join(root, ACCOUNTS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const accounts = sanitizeAccounts(store.accounts);
  const activeAccountId =
    typeof store.activeAccountId === "string" &&
    (store.activeAccountId === "default" || accounts.some((a) => a.id === store.activeAccountId))
      ? store.activeAccountId
      : "default";
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ activeAccountId, accounts }, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

/** 当前激活账号 id（配置页「当前账号」）。 */
export function getActiveCodebuddyAccountId(root) {
  return readCodebuddyStore(root).activeAccountId;
}

/** 切换当前激活账号（"default" 或已登记账号）；返回是否切换成功。 */
export function setActiveCodebuddyAccount(id, root) {
  const store = readCodebuddyStore(root);
  const next = typeof id === "string" ? id : "";
  if (next !== "default" && !store.accounts.some((a) => a.id === next)) return false;
  writeCodebuddyStore(root, { ...store, activeAccountId: next });
  return true;
}

/** 某登记账号的 home 目录。 */
export function codebuddyAccountHome(id, root) {
  return path.join(root, HOMES_DIR, id);
}

/**
 * 账号列表（含隐含的 default 账号）。只给展示信息，不含 token。
 * @param {string} root
 * @param {{ defaultHome?: string }} [opts] 测试可注入默认 home（不碰本机真实凭据）。
 */
export function listCodebuddyAccounts(root, opts = {}) {
  const home = opts.defaultHome || realHome();
  const def = { id: "default", alias: "默认账号", isDefault: true, ...readCodebuddyAuthInfo(home) };
  const extra = readCodebuddyAccounts(root).map((a) => {
    const h = codebuddyAccountHome(a.id, root);
    const info = readCodebuddyAuthInfo(h);
    return {
      id: a.id,
      alias: a.alias,
      isDefault: false,
      createdAt: a.createdAt || "",
      ...info,
    };
  });
  return [def, ...extra];
}

/** 新增一个账号（只建目录与种子 settings，不涉及任何凭据；登录在 TUI 里做）。 */
export function addCodebuddyAccount(alias, root) {
  const name = typeof alias === "string" ? alias.trim().slice(0, 40) : "";
  if (!name) throw new Error("alias required");
  const store = readCodebuddyStore(root);
  const next = store.accounts.reduce((m, a) => Math.max(m, Number(a.id.slice(3)) || 0), 0) + 1;
  const id = `cb-${next}`;
  const home = codebuddyAccountHome(id, root);
  fs.mkdirSync(path.join(home, ".codebuddy"), { recursive: true });
  fs.mkdirSync(path.dirname(codebuddyAuthFile(home)), { recursive: true });
  // 种子 settings：把本机默认账号的 settings.json 拷一份过去（不含凭据，是全局配置）。
  try {
    const src = path.join(realHome(), ".codebuddy", "settings.json");
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(home, ".codebuddy", "settings.json"));
  } catch {
    /* 可选：没有默认 settings 也能首次启动 */
  }
  const entry = { id, alias: name, createdAt: new Date().toISOString() };
  writeCodebuddyStore(root, { ...store, accounts: [...store.accounts, entry] });
  return { ...entry, home };
}

/** 注销一个账号（只摘登记，不删 home 目录——目录里有该账号的登录态，留给用户决定）。 */
export function removeCodebuddyAccount(id, root) {
  const store = readCodebuddyStore(root);
  const left = store.accounts.filter((a) => a.id !== id);
  if (left.length === store.accounts.length) return false;
  const activeAccountId = store.activeAccountId === id ? "default" : store.activeAccountId;
  writeCodebuddyStore(root, { activeAccountId, accounts: left });
  return true;
}

/** 是否有该登记账号（"default"/空 视为有效）。 */
export function hasCodebuddyAccount(id, root) {
  if (!id || id === "default") return true;
  return readCodebuddyAccounts(root).some((a) => a.id === id);
}

/**
 * 并发池分桶用的有效账号 id：codebuddy → "default" / "cb-N"（缺省取登记表当前账号）；
 * 其它引擎返回 ""。与 codebuddyAccountEnv 同一套「缺省 = 当前账号」语义。
 */
export function resolveCodebuddyAccountId(cliId, accountId, root) {
  if (cliId !== "codebuddy") return "";
  if (typeof accountId === "string" && accountId !== "") return accountId;
  return readCodebuddyStore(root).activeAccountId;
}

/**
 * 派发子进程时要叠加的环境变量。
 * 只对 codebuddy 引擎且最终账号不是 default 时覆盖 USERPROFILE / HOME（否则 {}，行为不变）。
 * accountId 缺省 / 空 → 用登记表里的当前账号 activeAccountId（配置页可切换）。
 */
export function codebuddyAccountEnv(cliId, accountId, root) {
  if (cliId !== "codebuddy") return {};
  const store = readCodebuddyStore(root);
  const effective =
    typeof accountId === "string" && accountId !== "" ? accountId : store.activeAccountId;
  if (!effective || effective === "default") return {};
  if (!store.accounts.some((a) => a.id === effective)) return {};
  const home = codebuddyAccountHome(effective, root);
  return { USERPROFILE: home, HOME: home };
}
