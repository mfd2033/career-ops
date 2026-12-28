// OpenCode（含经它运行的 Loomy）结构化事件流：argv + 解析 + clis.ts 接线。
//
// 事件样例按 2026-12-28 本机实测的 `opencode run --format json` 输出裁剪而来：
// 成功路径 6 行（step_start / tool_use / step_finish / step_start / text /
// step_finish），失败路径单行 error（error.data.message 是死因）。
//
// Run:  node --test tests/lib/opencode-invocation.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { opencodeStreamArgs, parseOpencodeEvent } from "../../src/lib/opencode-invocation.mjs";

const json = (o) => JSON.stringify(o);
const SESSION = "ses_e405af519ffeZanSoMNrAmtzc4";

// --- argv -------------------------------------------------------------------

test("streamArgs 打开 JSON 事件流，纯文本 args 仍单独留在 clis.ts", () => {
  assert.deepEqual(opencodeStreamArgs("PROMPT"), ["run", "--format", "json", "PROMPT"]);
});

// --- 事件解析 ----------------------------------------------------------------

test("text 事件转成文本；缺尾换行时补一个，避免多条消息粘行", () => {
  const noNewline = json({ type: "text", sessionID: SESSION, part: { type: "text", text: "hello" } });
  assert.deepEqual(parseOpencodeEvent(noNewline), { text: "hello\n" });
  const withNewline = json({ type: "text", sessionID: SESSION, part: { type: "text", text: "hello\n" } });
  assert.deepEqual(parseOpencodeEvent(withNewline), { text: "hello\n" });
  // 空文本不产生事件（否则会给运行日志加空行、破坏 pdf 行锚信封）
  assert.equal(parseOpencodeEvent(json({ type: "text", sessionID: SESSION, part: { type: "text", text: "" } })), null);
});

test("tool_use 事件：工具名映射到可辨识显示名，主参数原样进 detail", () => {
  const read = json({
    type: "tool_use",
    sessionID: SESSION,
    part: {
      type: "tool",
      tool: "read",
      callID: "call_1",
      state: { status: "completed", input: { filePath: "cv.md" }, output: "…" },
    },
  });
  assert.deepEqual(parseOpencodeEvent(read), { tool: "Read", detail: "cv.md" });

  const bash = json({
    type: "tool_use",
    sessionID: SESSION,
    part: { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls   -la\n| head" } } },
  });
  assert.deepEqual(parseOpencodeEvent(bash), { tool: "Bash", detail: "ls -la | head" });

  const grep = json({
    type: "tool_use",
    sessionID: SESSION,
    part: { type: "tool", tool: "grep", state: { status: "completed", input: { pattern: "VERDICT:", path: "reports" } } },
  });
  assert.deepEqual(parseOpencodeEvent(grep), { tool: "Grep", detail: "VERDICT:" });

  const webfetch = json({
    type: "tool_use",
    sessionID: SESSION,
    part: { type: "tool", tool: "webfetch", state: { status: "completed", input: { url: "https://example.com/jd" } } },
  });
  assert.deepEqual(parseOpencodeEvent(webfetch), { tool: "WebFetch", detail: "https://example.com/jd" });
});

test("tool_use：无主参数的工具只回工具名；未知工具首字母大写", () => {
  const todowrite = json({
    type: "tool_use",
    sessionID: SESSION,
    part: { type: "tool", tool: "todowrite", state: { status: "completed", input: { todos: [] } } },
  });
  assert.deepEqual(parseOpencodeEvent(todowrite), { tool: "TodoWrite" });

  const unknown = json({
    type: "tool_use",
    sessionID: SESSION,
    part: { type: "tool", tool: "customtool", state: { status: "completed", input: {} } },
  });
  assert.deepEqual(parseOpencodeEvent(unknown), { tool: "Customtool" });
});

test("tool_use：pending/running 中间态跳过，completed 与 error 才出行", () => {
  for (const status of ["pending", "running"]) {
    const line = json({
      type: "tool_use",
      sessionID: SESSION,
      part: { type: "tool", tool: "read", state: { status, input: { filePath: "cv.md" } } },
    });
    assert.equal(parseOpencodeEvent(line), null, `${status} 不应产生重复步骤`);
  }
  const failed = json({
    type: "tool_use",
    sessionID: SESSION,
    part: { type: "tool", tool: "read", state: { status: "error", input: { filePath: "missing.md" }, error: "ENOENT" } },
  });
  assert.deepEqual(parseOpencodeEvent(failed), { tool: "Read", detail: "missing.md" });
});

test("tool_use：detail 压成单行并截断到 120 字符", () => {
  const long = "x".repeat(200);
  const line = json({
    type: "tool_use",
    sessionID: SESSION,
    part: { type: "tool", tool: "bash", state: { status: "completed", input: { command: long } } },
  });
  const ev = parseOpencodeEvent(line);
  assert.equal(ev.tool, "Bash");
  assert.equal(ev.detail.length, 120);
  assert.ok(ev.detail.endsWith("…"));
});

test("step_finish：只计全价 token（input+output+reasoning+cache.write），不重复计缓存读", () => {
  const line = json({
    type: "step_finish",
    sessionID: SESSION,
    part: {
      reason: "stop",
      tokens: { total: 12160, input: 11972, output: 28, reasoning: 32, cache: { write: 0, read: 128 } },
      cost: 0,
    },
  });
  assert.deepEqual(parseOpencodeEvent(line), { tokens: 12032 });
});

test("step_finish：全零/脏值不产生 tokens 事件", () => {
  const zeros = json({
    type: "step_finish",
    sessionID: SESSION,
    part: { tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { write: 0, read: 0 } } },
  });
  assert.equal(parseOpencodeEvent(zeros), null);
  assert.equal(parseOpencodeEvent(json({ type: "step_finish", sessionID: SESSION, part: {} })), null);
  const junk = json({
    type: "step_finish",
    sessionID: SESSION,
    part: { tokens: { input: -5, output: 1.5, reasoning: "x", cache: { write: null } } },
  });
  assert.equal(parseOpencodeEvent(junk), null);
});

test("error 事件：实测形状取 error.data.message 作死因", () => {
  const line = json({
    type: "error",
    timestamp: 1798472955487,
    sessionID: SESSION,
    error: { name: "UnknownError", data: { message: "Unexpected server error. Check server logs for details.", ref: "err_d6dc00c7" } },
  });
  assert.deepEqual(parseOpencodeEvent(line), {
    error: "Unexpected server error. Check server logs for details.",
  });
});

test("error 事件：字符串与兜底形状也能给出可读死因", () => {
  assert.deepEqual(parseOpencodeEvent(json({ type: "error", error: "quota exhausted" })), { error: "quota exhausted" });
  assert.deepEqual(parseOpencodeEvent(json({ type: "error", error: { name: "APIError" } })), { error: "APIError" });
  assert.deepEqual(parseOpencodeEvent(json({ type: "error" })), { error: "OpenCode reported an error" });
});

test("无关事件与坏输入一律忽略", () => {
  assert.equal(parseOpencodeEvent(json({ type: "step_start", sessionID: SESSION, part: { type: "step-start" } })), null);
  assert.equal(parseOpencodeEvent(json({ type: "reasoning", sessionID: SESSION, part: { text: "..." } })), null);
  assert.equal(parseOpencodeEvent("not json"), null);
  assert.equal(parseOpencodeEvent("null"), null);
  assert.equal(parseOpencodeEvent("42"), null);
  assert.equal(parseOpencodeEvent(""), null);
});

// --- clis.ts 接线 ------------------------------------------------------------

const CLIS_TS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "lib", "clis.ts");
const clisSrc = readFileSync(CLIS_TS, "utf8");

test("clis.ts：opencode 与 loomy 行都接入 streamArgs + parseEvent，plain args 保持原样", () => {
  for (const id of ["opencode", "loomy"]) {
    const row = new RegExp(`id:\\s*"${id}"[^\\n]*`).exec(clisSrc);
    assert.ok(row, `KNOWN 缺少 ${id} 行`);
    assert.match(row[0], /args:\s*\(p\)\s*=>\s*\["run",\s*p\]/, `${id} 的纯文本 args 不能被改掉`);
    assert.match(row[0], /streamArgs:\s*opencodeStreamArgs/, `${id} 必须用 opencodeStreamArgs`);
    assert.match(row[0], /parseEvent:\s*parseOpencodeEvent/, `${id} 必须用 parseOpencodeEvent`);
  }
});
