import { test } from "node:test";
import assert from "node:assert/strict";
import { parseClaudeEvent } from "../../src/lib/run-cli-support.mjs";

// fixture 取自 QwenWorkCN 捆绑 qwen-code 0.29.8 `-o stream-json` 的真实输出
// （2026-12-29 探测）。qwen-code 的 stream-json 是 Claude Code 兼容格式，故
// qwenwork 直接复用 parseClaudeEvent 即可把工具步骤/用量还原出来。
const INIT = '{"type":"system","subtype":"init","session_id":"s","model":"flash","permission_mode":"plan"}';
const TOOL =
  '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"call_1","name":"read_file","input":{"file_path":"F:\\\\x\\\\package.json","limit":30}}]}}';
const TEXT = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"career-ops"}]}}';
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

test("qwen stream-json: assistant 纯文本不加 tool 行", () => {
  assert.equal(parseClaudeEvent(TEXT), null);
});

test("qwen stream-json: result usage → tokens = input + output", () => {
  const ev = parseClaudeEvent(RESULT);
  assert.equal(ev.tokens, 41730 + 85);
  assert.equal(ev.costUsd, undefined);
});