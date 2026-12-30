import { grantsWriteCapability, toolScopeFor } from "./claude-invocation.mjs";
import { CODEARTS_READONLY_AGENT } from "./codearts-runtime.mjs";
import { parseOpencodeEvent } from "./opencode-invocation.mjs";

// 码道 CLI（CodeArts Agent CLI）的无头 argv 与事件解析（2026-12-30，v26.12.8.5 实测）。
//
// 1. 事件流与 OpenCode 同形：step_start / tool_use / text / step_finish / error，
//    每条顶层带 sessionID、part 结构与 tokens 口径一致 —— `codearts run --format json`
//    的实测抓包直接被 parseOpencodeEvent 吃下，因此解析直接复用，不另写一份。
// 2. 权限：`run` 的默认权限模式是 auto（工作区可写、沙箱内 AI 自动审批），显式传
//    `--auto` 以免用户把持久默认模式切成 manual 后无头 worker 卡在人工审批上。
//    只读类 kind（pdf / research 及任何未审过的 kind）改用配置里的 career-ops-ro
//    代理：它只启用 read/list/glob/grep/webfetch，关掉 bash/write/edit/task/todowrite
//    （实测要求它写文件时只回 NO_TOOLS，文件未创建）。定义由 codearts-runtime.mjs
//    在派发前写进 CLI 配置的 agent 段（OPENCODE_CONFIG）。
// 3. 认证失败时 CLI 退出码仍是 0，stdout 打的是带 ANSI 的中文提示行而不是 JSON ——
//    原样忽略会让无头运行表现为「无输出」，这里还原成 error 事件让服务端如实报出。

const AUTH_FAILURE_RE = /认证失败|CODEARTS_CLI_AK|CODEARTS_CLI_SK/;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * 完整的 headless 码道 CLI argv（写 worker 路径）。
 *
 * @param {{kind: string, prompt: string}} args
 * @returns {string[]}
 */
export function codeartsCliArgs({ kind, prompt }) {
  const args = ["run", "--format", "json", "--auto"];
  if (!grantsWriteCapability(toolScopeFor(kind))) args.push("--agent", CODEARTS_READONLY_AGENT);
  args.push(prompt);
  return args;
}

/**
 * 一行 stdout → 仪表盘事件。JSON 事件委托 parseOpencodeEvent；非 JSON 只认认证失败提示。
 *
 * @param {string} line
 * @returns {import("./run-cli-support.mjs").ParsedEvent | null}
 */
export function parseCodeartsEvent(line) {
  const ev = parseOpencodeEvent(line);
  if (ev) return ev;
  const clean = String(line ?? "").replace(ANSI_RE, "").trim();
  if (!clean) return null;
  if (AUTH_FAILURE_RE.test(clean)) return { error: clean.slice(0, 300) };
  return null;
}
