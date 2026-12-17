// cli-account.mjs — 引擎账号读取的服务端部分（子进程 + 身份文件兜底）。
//
// 纯逻辑（适配器清单、输出解析、argv 白名单）在 cli-account-shared.mjs；
// 本文件顶层 import 了 node:child_process / node:fs，不能进 client chunk。
//
// 读取顺序（用户已确认的方案）：
//   1. 调 CLI 自己的状态命令（statusArgv），能答就以它为准；
//   2. 状态命令答不上来（没这条子命令、超时、非零退出）→ 读身份文件兜底；
//   3. 两边都答不上 → loggedIn:null + code:"probe-failed"，页面显示「无法读取」，
//      不冒充「未登录」——后者会让用户去点一次多余的登录。
//
// 只回身份（是否登录 / 账号名 / 登录方式码 / 失败码），绝不回传 token、cookie、
// 端点地址等任何凭据字段。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stdoutOf } from "./exec-async.mjs";
import { spawnTargetFor } from "./spawn-cli.mjs";
import {
  ACCOUNT_ADAPTERS,
  cleanAccountName,
  hasCliAccount,
  parseClaudeIdentity,
  parseClaudeStatus,
  parseCodexAuth,
  parseCodexStatus,
  parseQoderStatus,
} from "./cli-account-shared.mjs";

/** 状态命令的超时：账号探测不该把页面卡在「正在读取」上。 */
const STATUS_TIMEOUT_MS = 12_000;

/** 每个引擎的解析器（与 ACCOUNT_ADAPTERS 的键一一对应）。 */
const STATUS_PARSERS = {
  claude: parseClaudeStatus,
  "qoder-cn": parseQoderStatus,
  codex: parseCodexStatus,
};

/** 唯一的文件读取入口：文件缺失/权限不足都只是「没有兜底证据」。 */
function readTextFile(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export const UNREADABLE = Object.freeze({ supported: true, loggedIn: null, name: null, method: null, code: "probe-failed" });

/**
 * 读一个引擎的当前账号。
 *
 * @param {{
 *   cliId: string,
 *   binPath: string | null,
 *   exec?: (file: string, args: string[], options: {timeoutMs: number, env: Record<string, string>}) => Promise<string>,
 *   readFile?: (file: string) => string | null,
 *   home?: string,
 * }} args
 * @returns {Promise<
 *   | {supported: false}
 *   | {supported: true, loggedIn: boolean, name: string | null, method: string | null}
 *   | {supported: true, loggedIn: null, name: null, method: null, code: "probe-failed"}
 * >}
 */
export async function readCliAccount({ cliId, binPath, exec = stdoutOf, readFile = readTextFile, home = os.homedir() }) {
  if (!hasCliAccount(cliId)) return { supported: false };

  let status = null;
  if (typeof binPath === "string" && binPath) {
    try {
      // 与派发/探测同一条「怎么启动这个二进制」的规则（ADR-0053）：
      // node 脚本型入口要过解释器，直接 spawn 会 ENOENT。
      const target = spawnTargetFor(binPath);
      const stdout = await exec(target.command, [...target.args, ...ACCOUNT_ADAPTERS[cliId].statusArgv], {
        timeoutMs: STATUS_TIMEOUT_MS,
        env: { ...process.env, ...target.env },
      });
      status = STATUS_PARSERS[cliId](stdout);
    } catch {
      // 状态命令跑不起来：落到下面的文件兜底，不提前判死。
    }
  }

  // Claude：命令只回登录方式，邮箱只在 ~/.claude.json 里。命令说「未登录」时
  // 不再看文件——过期的 oauthAccount 不能把已注销的状态翻回已登录。
  if (cliId === "claude") {
    if (status && status.loggedIn) {
      const identity = parseClaudeIdentity(readFile(path.join(home, ".claude.json")) ?? "");
      return { supported: true, loggedIn: true, name: identity?.name ?? status.name, method: status.method };
    }
    if (!status) {
      const identity = parseClaudeIdentity(readFile(path.join(home, ".claude.json")) ?? "");
      if (identity) return { supported: true, loggedIn: true, name: identity.name, method: "oauth" };
    }
  }

  // Codex：`login status` 没有子命令的老版本会抛错，auth.json 是唯一证据。
  if (cliId === "codex" && !status) {
    const auth = parseCodexAuth(readFile(path.join(home, ".codex", "auth.json")) ?? "");
    if (auth) return { supported: true, ...auth, name: auth.name };
  }

  if (!status) return { ...UNREADABLE };
  if (!status.loggedIn) return { supported: true, loggedIn: false, name: null, method: null };
  return {
    supported: true,
    loggedIn: true,
    name: cleanAccountName(status.name),
    method: status.method ?? null,
  };
}
