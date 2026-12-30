// 千问办公（qwenwork / qwen-code）的 headless argv 与逐 kind 工具权限。
//
// 2026-12-29 的实案：`--approval-mode auto-edit` 在 headless 下拿不到 shell（auto-edit
// 只自动批准编辑，shell 仍需人工审批），智联评估因此死在
// `extraction via bsk failed (no_shell_tool)`。修复靠 qwen-code 的两个逐工具开关
// `--allowed-tools` / `--exclude-tools`，口径仍是 claude-invocation.mjs 的
// toolScopeFor(kind)。本文件把真正下发的 argv 当值来断言。
//
// Run:  node --test tests/lib/qwenwork-invocation.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_KINDS, argValue, toolNames, toolScopeFor } from "../../src/lib/claude-invocation.mjs";
import {
  QWENWORK_EXTRA_DENIED,
  QWENWORK_TOOL_MAP,
  qwenworkCliArgs,
  qwenworkPermissionFlags,
  qwenworkToolName,
} from "../../src/lib/qwenwork-invocation.mjs";

const argv = qwenworkCliArgs({ kind: "evaluate", prompt: "PROMPT" });

// --- argv -------------------------------------------------------------------

test("the argv keeps the structured stream + recording flags and the audited approval mode", () => {
  assert.equal(argv[0], "-p");
  assert.equal(argv[1], "PROMPT");
  assert.equal(argValue(argv, "--approval-mode"), "auto-edit");
  assert.equal(argValue(argv, "-o"), "stream-json");
  assert.ok(argv.includes("--chat-recording"), "--chat-recording keeps --resume working");
});

test("the prompt appears once and before the permission flags (model/session flags get appended after)", () => {
  assert.equal(argv.filter((a) => a === "PROMPT").length, 1);
  assert.ok(argv.indexOf("PROMPT") < argv.indexOf("--allowed-tools"));
});

test("no kind may ask for a blanker permission mode than the audited one", () => {
  for (const kind of KNOWN_KINDS) {
    const args = qwenworkCliArgs({ kind, prompt: "p" });
    assert.equal(argValue(args, "--approval-mode"), "auto-edit", `${kind} must not change the mode`);
    for (const blanket of ["--yolo", "-y", "--always-approve", "--yes", "--dangerously-skip-permissions"]) {
      assert.ok(!args.includes(blanket), `${kind} must not carry ${blanket}`);
    }
  }
});

// --- the single source of truth for tool scope ------------------------------

test("persisting kinds get shell back, translated to qwen-code's own tool ids", () => {
  // evaluate 要跑 `node browser-extract.mjs`（智联/猎聘/BOSS 的登录态抽取），
  // 所以 run_shell_command 必须在 allow 列表里——这正是本次修复的目标。
  assert.equal(
    argValue(qwenworkPermissionFlags("evaluate"), "--allowed-tools"),
    "read_file,web_fetch,web_search,write_file,edit,run_shell_command,glob,grep_search",
  );
});

test("read-only kinds ship a literal deny list without shell or write tools", () => {
  // A LITERAL expectation, deliberately not recomputed from the implementation:
  // a derived expectation would keep passing while both sides rotted together.
  assert.equal(
    argValue(qwenworkPermissionFlags("pdf"), "--exclude-tools"),
    "write_file,edit,MultiEdit,notebook_edit,run_shell_command,task,monitor",
  );
  const allowed = new Set(toolNames(argValue(qwenworkPermissionFlags("pdf"), "--allowed-tools")));
  for (const tool of ["run_shell_command", "write_file", "edit", "notebook_edit"]) {
    assert.ok(!allowed.has(tool), `pdf must not be allowed ${tool}`);
  }
  for (const kind of ["pdf", "research"]) {
    const args = qwenworkCliArgs({ kind, prompt: "p" });
    const excluded = new Set(toolNames(argValue(args, "--exclude-tools")));
    for (const tool of ["run_shell_command", "write_file", "edit", "notebook_edit", "task"]) {
      assert.ok(excluded.has(tool), `${kind} must exclude ${tool}`);
    }
  }
});

test("every kind's allow / exclude lists are toolScopeFor(kind) translated to qwen-code names", () => {
  for (const kind of KNOWN_KINDS) {
    const scope = toolScopeFor(kind);
    assert.equal(
      argValue(qwenworkPermissionFlags(kind), "--allowed-tools"),
      [...new Set(toolNames(scope.allowed).map(qwenworkToolName))].join(","),
      `${kind}: allow list must come from toolScopeFor(kind).allowed`,
    );
    assert.equal(
      argValue(qwenworkPermissionFlags(kind), "--exclude-tools"),
      [...new Set([...toolNames(scope.disallowed).map(qwenworkToolName), ...QWENWORK_EXTRA_DENIED])].join(","),
      `${kind}: exclude list must be toolScopeFor(kind).disallowed ∪ QWENWORK_EXTRA_DENIED`,
    );
  }
});

test("a tool is never granted and excluded at once", () => {
  for (const kind of KNOWN_KINDS) {
    const allowed = new Set(toolNames(argValue(qwenworkPermissionFlags(kind), "--allowed-tools")));
    const excluded = toolNames(argValue(qwenworkPermissionFlags(kind), "--exclude-tools"));
    const overlap = excluded.filter((t) => allowed.has(t));
    assert.deepEqual(overlap, [], `${kind}: granted and excluded at once: ${overlap.join(", ")}`);
  }
});

test("qwen-code tool names are qwen-code's own ids, not Claude's", () => {
  assert.equal(QWENWORK_TOOL_MAP.Bash, "run_shell_command");
  assert.equal(QWENWORK_TOOL_MAP.Read, "read_file");
  assert.equal(QWENWORK_TOOL_MAP.Write, "write_file");
  assert.equal(QWENWORK_TOOL_MAP.Edit, "edit");
  assert.equal(QWENWORK_TOOL_MAP.Grep, "grep_search");
  assert.equal(QWENWORK_TOOL_MAP.Glob, "glob");
  assert.equal(QWENWORK_TOOL_MAP.WebFetch, "web_fetch");
  assert.equal(QWENWORK_TOOL_MAP.WebSearch, "web_search");
  assert.equal(QWENWORK_TOOL_MAP.NotebookEdit, "notebook_edit");
  // qwen-code has no MultiEdit tool — it must NOT map onto edit (that would put
  // `edit` in both the allow and the exclude list of a persisting kind).
  assert.equal(qwenworkToolName("MultiEdit"), "MultiEdit");
  // unmapped names pass through untouched
  assert.equal(qwenworkToolName("SomethingNew"), "SomethingNew");
});

test("the extra deny list covers qwen-code's own execution path (monitor)", () => {
  // qwen-code 文档把 monitor 与 shell 并列：headless 默认摘掉、allow 规则能放回来，
  // 即它同样是命令执行面；只读 kind 必须把它排除。
  assert.ok(QWENWORK_EXTRA_DENIED.includes("monitor"));
  const excluded = new Set(toolNames(argValue(qwenworkPermissionFlags("research"), "--exclude-tools")));
  assert.ok(excluded.has("monitor"));
});

// --- wiring -----------------------------------------------------------------
//
// clis.ts is TypeScript and this suite is .mjs, so the row is asserted as text
// (the repo's other clis.ts guards do the same).

const CLIS_TS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "lib", "clis.ts");
const clisSrc = readFileSync(CLIS_TS, "utf8");
const qwenworkRow = /id:\s*"qwenwork"[\s\S]*?\n  \},/.exec(clisSrc)?.[0] ?? "";

test("the qwenwork row takes its stream argv from qwenworkCliArgs", () => {
  assert.notEqual(qwenworkRow, "", "KNOWN has no qwenwork row");
  assert.match(qwenworkRow, /streamArgsFor:\s*qwenworkCliArgs/, "the row must take its stream argv from qwenworkCliArgs");
  assert.ok(!/streamArgs:\s*\(/.test(qwenworkRow), "the old inline streamArgs must be gone — it carried no tool flags");
  assert.match(qwenworkRow, /parseEvent:\s*parseQwenworkEvent/);
});
