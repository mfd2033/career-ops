import { toolNames, toolScopeFor } from "./claude-invocation.mjs";

// qwenwork（千问办公 / qwen-code）的 headless argv 与逐 kind 工具权限。
//
// 为什么需要这个文件：qwen-code 在 headless 文本输入下，Auto / Ask Permissions
// 模式会把 shell、monitor、edit、write_file 从模型可见的工具表里摘掉（见 qwen-code
// docs/features/approval-mode.md），而 `--approval-mode auto-edit` 只自动批准编辑，
// shell 仍需人工审批——无头下没人能批，worker 于是完全拿不到 shell。
// 2026-12-29 的 job-1798535288479-3（智联评估）就死在
// `ERROR: cannot extract JD for zhaopin.com — extraction via bsk failed (no_shell_tool)`。
//
// qwen-code 提供两个逐工具开关（`--help` 原文）：
//   --allowed-tools  "Tools to allow, will bypass confirmation" —— 显式 allow 规则把
//                    被 headless 摘掉的工具放回来，并免确认执行；
//   --exclude-tools  "Tools to exclude" —— 整工具从注册表移除（比运行期拒绝更硬）。
//
// 允许/禁止集合与 Claude 路径同源：claude-invocation.mjs 的 toolScopeFor(kind)。
// 这里只做名称翻译（qwen-code 的 canonical 工具 id 见其 docs/configuration/settings.md
// 的别名表：Bash→run_shell_command、Read→read_file …）并叠加 qwen-code 自有工具。

/**
 * Claude 审计名 → qwen-code 的 canonical 工具 id（qwen-code settings.md 别名表）。
 *
 * `MultiEdit` 有意不在表里：qwen-code 没有这个工具，也不能把它映射成 `edit`——
 * 那样 persisting kind 的 `edit` 会同时出现在允许表与排除表里。没有对应物的名字
 * 原样保留（拒绝表里的 `MultiEdit` 对 qwen-code 是无害的空操作，但审计口径完整）。
 */
export const QWENWORK_TOOL_MAP = Object.freeze({
  Read: "read_file",
  Write: "write_file",
  Edit: "edit",
  NotebookEdit: "notebook_edit",
  Bash: "run_shell_command",
  Glob: "glob",
  Grep: "grep_search",
  WebFetch: "web_fetch",
  WebSearch: "web_search",
  Task: "task",
});

/**
 * qwen-code 自有、Claude 审计表提不到的工具：只读 kind 必须显式排除。
 *
 * `monitor` 与 shell 同属可执行命令的工具（qwen-code 的 approval-mode / auto-mode
 * 文档把它与 shell 并列：headless 下默认摘掉，allow 规则又能把它放回来）。
 * `task`（子代理）来自 `Task` 的映射，已在 toolScopeFor 的禁止集合里。
 */
export const QWENWORK_EXTRA_DENIED = Object.freeze(["monitor"]);

/**
 * 把 Claude 审计口径里的工具名翻成 qwen-code 工具 id；没有对应物的名字原样保留。
 *
 * @param {string} name
 * @returns {string}
 */
export function qwenworkToolName(name) {
  return QWENWORK_TOOL_MAP[name] ?? name;
}

/**
 * 某个 worker kind 的工具权限参数。
 *
 * 允许值来自 toolScopeFor(kind).allowed（persisting kind 才含 Bash+Write），
 * 禁止值 = toolScopeFor(kind).disallowed ∪ QWENWORK_EXTRA_DENIED，两边都换成
 * qwen-code 工具名。
 *
 * @param {string} kind - Worker kind ("evaluate", "pdf", …)。
 * @returns {string[]} [--allowed-tools, --exclude-tools] flags。
 */
export function qwenworkPermissionFlags(kind) {
  const scope = toolScopeFor(kind);
  const allowed = [...new Set(toolNames(scope.allowed).map(qwenworkToolName))].join(",");
  const disallowed = [...new Set([...toolNames(scope.disallowed).map(qwenworkToolName), ...QWENWORK_EXTRA_DENIED])].join(",");
  return ["--allowed-tools", allowed, "--exclude-tools", disallowed];
}

/**
 * 一次 headless qwenwork worker run 的完整 argv。
 *
 * 装配在这个模块里而不是路由里，守卫才能断言真正下发的命令行（与
 * claudeCliArgs / qoderCliArgs / codebuddyCliArgs 同一个理由）。prompt 放在 `-p`
 * 之后；后续追加的 `--model …` / `--session-id …` 实测位置无关。
 *
 * @param {{kind: string, prompt: string}} args
 * @returns {string[]}
 */
export function qwenworkCliArgs({ kind, prompt }) {
  return [
    "-p", prompt,
    "--approval-mode", "auto-edit",
    "-o", "stream-json",
    "--chat-recording",
    ...qwenworkPermissionFlags(kind),
  ];
}
