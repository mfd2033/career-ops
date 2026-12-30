// codearts-accounts.mjs — 码道 CLI（CodeArts）多账号：账号登记 + 每账号独立数据目录。
//
// 背景：codearts 的非交互 `run` 只认环境变量里的 AK/SK（浏览器登录只在 TUI 生效），
// 所以「多账号」= career-ops 自己保存每份 AK/SK，派发时按账号注入子进程环境，并给
// 每个账号一份独立的 KERNEL_DATA_DIR / KERNEL_STATE_DIR / KERNEL_CONFIG_DIR（CLI 的
// 会话、配置、目录信任互不串）。
//
// 存储（都在 gitignored 的 data/ 下，不进仓库、不被提交）：
//   data/codearts-accounts.json   { "activeAccountId": "env", "accounts": [ { "id": "ca-1", "alias": "…", "userName": "…", "ak": "…", "sk": "…", "createdAt": "…" } ] }
//   data/codearts-homes/<id>/     cli-data/ + state/ + config/（该账号的隔离目录）
//
// 默认账号（id "env"）不登记、不落盘：它直接用进程环境变量 CODEARTS_CLI_AK / CODEARTS_CLI_SK
// 和 CLI 安装目录下的数据目录，行为与多账号改造前完全一致。列表 API 只返回展示信息
// （别名 / AK 尾号 / 是否已配置），绝不回传 Secret Access Key。
//
// 新增账号 = 上传华为云「我的凭证 → 访问密钥」下载的 credentials.csv（解析在
// codearts-credentials-csv.mjs，服务端保存前再解析一次，不信任客户端预览）。

import fs from "node:fs";
import path from "node:path";
import { akTailOf, parseCodeartsCredentialsCsv } from "./codearts-credentials-csv.mjs";

const ACCOUNTS_FILE = path.join("data", "codearts-accounts.json");
const HOMES_DIR = path.join("data", "codearts-homes");
/** 默认账号 id：进程环境变量那一对 AK/SK，不登记、不落盘。 */
export const CODEARTS_ENV_ACCOUNT_ID = "env";

function sanitizeAccounts(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list) {
    if (!a || typeof a !== "object") continue;
    if (typeof a.id !== "string" || !/^ca-\d+$/.test(a.id)) continue;
    if (typeof a.alias !== "string" || typeof a.ak !== "string" || typeof a.sk !== "string") continue;
    if (!a.ak || !a.sk) continue;
    out.push({
      id: a.id,
      alias: a.alias,
      ...(typeof a.userName === "string" && a.userName ? { userName: a.userName } : {}),
      ak: a.ak,
      sk: a.sk,
      ...(typeof a.createdAt === "string" && a.createdAt ? { createdAt: a.createdAt } : {}),
    });
  }
  return out;
}

function resolveActive(raw, accounts) {
  return typeof raw === "string" && (raw === CODEARTS_ENV_ACCOUNT_ID || accounts.some((a) => a.id === raw))
    ? raw
    : CODEARTS_ENV_ACCOUNT_ID;
}

/** 登记表全量（含密钥，仅服务端内部使用）。缺失/损坏按空表 + env 处理。 */
function readCodeartsStore(root) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, ACCOUNTS_FILE), "utf8"));
    const accounts = sanitizeAccounts(j?.accounts);
    return { activeAccountId: resolveActive(j?.activeAccountId, accounts), accounts };
  } catch {
    return { activeAccountId: CODEARTS_ENV_ACCOUNT_ID, accounts: [] };
  }
}

function writeCodeartsStore(root, store) {
  const file = path.join(root, ACCOUNTS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const accounts = sanitizeAccounts(store.accounts);
  const activeAccountId = resolveActive(store.activeAccountId, accounts);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ activeAccountId, accounts }, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 某登记账号的隔离目录（CLI 的 data / state / config 都放这里）。 */
export function codeartsAccountHome(id, root) {
  return path.join(root, HOMES_DIR, id);
}

/** 当前激活账号 id（配置页「当前使用」）；默认 "env"。 */
export function getActiveCodeartsAccountId(root) {
  return readCodeartsStore(root).activeAccountId;
}

/** 切换当前账号（"env" 或已登记账号）；返回是否成功。 */
export function setActiveCodeartsAccount(id, root) {
  const store = readCodeartsStore(root);
  const next = typeof id === "string" ? id : "";
  if (next !== CODEARTS_ENV_ACCOUNT_ID && !store.accounts.some((a) => a.id === next)) return false;
  writeCodeartsStore(root, { ...store, activeAccountId: next });
  return true;
}

/**
 * 账号列表（含隐含的 env 账号）。只给展示信息：id / 别名 / AK 尾号 / 是否已配置，
 * 绝不返回 AK 全文与 Secret Access Key。
 *
 * @param {string} root
 * @param {{ env?: Record<string, string | undefined> }} [opts] 测试可注入环境变量，不读本机真实凭据
 */
export function listCodeartsAccounts(root, opts = {}) {
  const env = opts.env ?? process.env;
  const envAk = typeof env.CODEARTS_CLI_AK === "string" ? env.CODEARTS_CLI_AK.trim() : "";
  const envSk = typeof env.CODEARTS_CLI_SK === "string" ? env.CODEARTS_CLI_SK.trim() : "";
  const def = {
    id: CODEARTS_ENV_ACCOUNT_ID,
    alias: "本机环境变量",
    isDefault: true,
    hasCredentials: Boolean(envAk && envSk),
    akTail: envAk ? akTailOf(envAk) : "",
  };
  const extra = readCodeartsStore(root).accounts.map((a) => ({
    id: a.id,
    alias: a.alias,
    isDefault: false,
    hasCredentials: true,
    akTail: akTailOf(a.ak),
    ...(a.userName ? { userName: a.userName } : {}),
    ...(a.createdAt ? { createdAt: a.createdAt } : {}),
  }));
  return [def, ...extra];
}

/**
 * 新增账号（上传 credentials.csv）。别名缺省取 CSV 的 User Name；同一 AK 已登记时抛
 * 带 code="duplicate" 的错误（不覆盖原账号）。
 *
 * @param {{ csv: unknown, alias?: unknown }} input
 * @param {string} root
 */
export function addCodeartsAccount(input, root) {
  const parsed = parseCodeartsCredentialsCsv(input?.csv);
  if (!parsed.ok) {
    const err = new Error("invalid-csv");
    err.code = "invalid-csv";
    throw err;
  }
  const store = readCodeartsStore(root);
  const exists = store.accounts.find((a) => a.ak === parsed.ak);
  if (exists) {
    const err = new Error("duplicate");
    err.code = "duplicate";
    err.alias = exists.alias;
    throw err;
  }
  const requestedAlias = typeof input?.alias === "string" ? input.alias.trim().slice(0, 40) : "";
  const next = store.accounts.reduce((m, a) => Math.max(m, Number(a.id.slice(3)) || 0), 0) + 1;
  const id = `ca-${next}`;
  const alias = requestedAlias || parsed.userName || `CodeArts ${next}`;
  const createdAt = new Date().toISOString();
  const entry = {
    id,
    alias,
    ...(parsed.userName ? { userName: parsed.userName } : {}),
    ak: parsed.ak,
    sk: parsed.sk,
    createdAt,
  };
  // 隔离目录先建好：data / state / config 对应 codearts-runtime 的 account 布局。
  const home = codeartsAccountHome(id, root);
  for (const sub of ["cli-data", "state", "config"]) {
    fs.mkdirSync(path.join(home, sub), { recursive: true });
  }
  // 原型确认：新增后直接设为「当前使用」，用户可以立刻用它评估。
  writeCodeartsStore(root, { activeAccountId: id, accounts: [...store.accounts, entry] });
  return {
    id,
    alias,
    hasCredentials: true,
    akTail: akTailOf(parsed.ak),
    ...(parsed.userName ? { userName: parsed.userName } : {}),
    createdAt,
  };
}

/** 移除登记账号（只摘登记，不删隔离目录；被移除的是当前账号时回落到 env）。 */
export function removeCodeartsAccount(id, root) {
  const store = readCodeartsStore(root);
  const left = store.accounts.filter((a) => a.id !== id);
  if (left.length === store.accounts.length) return false;
  const activeAccountId = store.activeAccountId === id ? CODEARTS_ENV_ACCOUNT_ID : store.activeAccountId;
  writeCodeartsStore(root, { activeAccountId, accounts: left });
  return true;
}

/** 是否有该账号（env / 空 视为有效）。 */
export function hasCodeartsAccount(id, root) {
  if (!id || id === CODEARTS_ENV_ACCOUNT_ID) return true;
  return readCodeartsStore(root).accounts.some((a) => a.id === id);
}

/**
 * 并发池 / 派发用的有效账号 id：codearts → "env" / "ca-N"（缺省取登记表当前账号）；
 * 其它引擎返回 ""。与 codeartsAccountEnv 同一套「缺省 = 当前账号」语义。
 */
export function resolveCodeartsAccountId(cliId, accountId, root) {
  if (cliId !== "codearts") return "";
  if (typeof accountId === "string" && accountId.trim() !== "") return accountId.trim();
  return readCodeartsStore(root).activeAccountId;
}

/**
 * 派发子进程时叠加的环境变量。只对 codearts 引擎生效：
 *   • env 账号（或缺省且当前为 env）→ {}（沿用进程环境变量与安装目录默认布局）
 *   • 登记账号 → 注入该账号的 AK/SK 与 CODEARTS_ACCOUNT_HOME（隔离目录），
 *     spawn-cli.mjs 据 CODEARTS_ACCOUNT_HOME 生成 KERNEL_* / OPENCODE_CONFIG。
 */
export function codeartsAccountEnv(cliId, accountId, root) {
  if (cliId !== "codearts") return {};
  const store = readCodeartsStore(root);
  const effective =
    typeof accountId === "string" && accountId.trim() !== "" ? accountId.trim() : store.activeAccountId;
  if (!effective || effective === CODEARTS_ENV_ACCOUNT_ID) return {};
  const entry = store.accounts.find((a) => a.id === effective);
  if (!entry) return {};
  return {
    CODEARTS_CLI_AK: entry.ak,
    CODEARTS_CLI_SK: entry.sk,
    CODEARTS_ACCOUNT_HOME: codeartsAccountHome(effective, root),
    CODEARTS_ACCOUNT_ID: effective,
  };
}

/**
 * 模型目录探测用：当前「当前使用」账号的隔离目录与凭据（env 账号返回空）。
 *
 * @param {string} root
 * @returns {{ accountHome: string, credentialEnv: Record<string, string> }}
 */
export function codeartsActiveAccountEnv(root) {
  const store = readCodeartsStore(root);
  const id = store.activeAccountId;
  if (!id || id === CODEARTS_ENV_ACCOUNT_ID) return { accountHome: "", credentialEnv: {} };
  const entry = store.accounts.find((a) => a.id === id);
  if (!entry) return { accountHome: "", credentialEnv: {} };
  return {
    accountHome: codeartsAccountHome(id, root),
    credentialEnv: { CODEARTS_CLI_AK: entry.ak, CODEARTS_CLI_SK: entry.sk },
  };
}
