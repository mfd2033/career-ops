import { test } from "node:test";
import assert from "node:assert/strict";
import { parseClaudeEvent, parseQwenworkEvent } from "../../src/lib/run-cli-support.mjs";

// fixture 取自 QwenWorkCN 捆绑 qwen-code 0.29.8 `-o stream-json` 的真实输出
// （2026-12-29 探测）。qwen-code 的 stream-json 是 Claude Code 兼容格式，但不开
// `--include-partial-messages` 时不发 stream_event 文本增量，文本只在 assistant
// 消息的 content text 块里——parseClaudeEvent 的 assistant 分支只认 tool_use，
// 会在路由侧把文本丢掉，所以 qwenwork 用自己的 parseQwenworkEvent。
const INIT = '{"type":"system","subtype":"init","session_id":"s","model":"flash","permission_mode":"plan"}';
const TOOL =
  '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"call_1","name":"read_file","input":{"file_path":"F:\\\\x\\\\package.json","limit":30}}]}}';
const TEXT = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"career-ops"}]}}';
const TEXT_WITH_TOOL =
  '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"No shell tool available."},{"type":"tool_use","id":"call_2","name":"read_file","input":{"file_path":"F:\\\\x\\\\report.md"}}]}}';
const RESULT =
  '{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":41730,"output_tokens":85,"cache_read_input_tokens":20608,"total_tokens":41815}}';

test("qwen stream-json: system/init → ready 状态", () => {
  assert.equal(parseClaudeEvent(INIT).status, "Agent ready");
});

test("qwen stream-json: assistant tool_use → tool 事件（带 detail）", () => {
  const ev = parseClaudeEvent(TOOL);
  assert.equal(ev.tool, "read_file");
  assert.equal(ev.detail, "F:\\x\\package.json");
});

test("parseClaudeEvent 不取 assistant 纯文本（Claude 文本来自 stream_event 增量）", () => {
  assert.equal(parseClaudeEvent(TEXT), null);
});

test("qwenwork parser: assistant 纯文本 → text 事件（不再被丢掉）", () => {
  const ev = parseQwenworkEvent(TEXT);
  assert.equal(ev.text, "career-ops");
  assert.equal(ev.tool, undefined);
});

test("qwenwork parser: 同一消息里文本与 tool_use 并存 → 两个字段都带出", () => {
  const ev = parseQwenworkEvent(TEXT_WITH_TOOL);
  assert.equal(ev.text, "No shell tool available.");
  assert.equal(ev.tool, "read_file");
  assert.equal(ev.detail, "F:\\x\\report.md");
});

test("qwenwork parser: 多个 text 块按顺序拼接", () => {
  const line =
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"a"},{"type":"thinking","thinking":"x"},{"type":"text","text":"b"}]}}';
  assert.equal(parseQwenworkEvent(line).text, "ab");
});

test("qwenwork parser: 只有 thinking 的消息不产生事件", () => {
  const line = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"x"}]}}';
  assert.equal(parseQwenworkEvent(line), null);
});

test("qwenwork parser: result usage → tokens = input + output", () => {
  const ev = parseQwenworkEvent(RESULT);
  assert.equal(ev.tokens, 41730 + 85);
  assert.equal(ev.costUsd, undefined);
});

test("qwenwork parser: 非 JSON 行安全返回 null", () => {
  assert.equal(parseQwenworkEvent("not json"), null);
});

test("qwenwork parser: 失败 result 的 error.message 对象 → error 事件（不再只剩裸 subtype）", () => {
  // qwen-code 0.29.8 buildResultMessage 的失败分支把死因放在对象字段
  // `error: { message: "…" }` 里（见 chunk-VL447F6G.js），不是字符串，
  // 也不是 CodeBuddy 的 errors/errors_info；不读它任务页只剩
  // error_during_execution，真实原因（限流、超时、上游报错）全部丢失。
  const line =
    '{"type":"result","subtype":"error_during_execution","is_error":true,"usage":{"input_tokens":0,"output_tokens":0},"error":{"message":"API Error: Request timed out."}}';
  const ev = parseQwenworkEvent(line);
  assert.equal(ev.error, "API Error: Request timed out.");
  assert.equal(ev.tokens, 0);
});

test("qwenwork parser: error.message 为空时退回 subtype", () => {
  const line =
    '{"type":"result","subtype":"error_during_execution","is_error":true,"error":{"message":"   "}}';
  const ev = parseQwenworkEvent(line);
  assert.equal(ev.error, "error_during_execution");
});
