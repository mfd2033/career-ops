// Tests for the per-CLI stream parsers and run bookkeeping helpers, using
// Node's built-in test runner. Imports directly from run-cli-support.mjs (the
// single source of truth) so the test and production code can never drift.
//
// Each case reads Given (the raw CLI line / listing) → When (parse it) → Then
// (the dashboard event it must become).
//
// Run:  node --test tests/lib/run-cli-support.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accumulateTokens,
  authExpiredHint,
  classifyFatalStderr,
  codexStreamArgs,
  completedReportNames,
  failureEvidence,
  failureLedgerMsg,
  fatalStopMessage,
  hasNewCompletedReport,
  isFatalClaudeStderr,
  isFatalCodexStderr,
  isFatalGenericStderr,
  isFatalOpenCodeStderr,
  parseClaudeEvent,
  parseCodexEvent,
  persistRunOutcome,
  RUN_SILENCE_MS,
  silenceStopMessage,
  usageLimitHint,
  withModelFlag,
} from "../../src/lib/run-cli-support.mjs";
import { createCvEnvelopeFilter } from "../../src/lib/cv-envelope.mjs";

// ---------------------------------------------------------------------------
// ADR-0094 — cross-engine fail-fast classification.
//
// 2026-11-03 实测：OpenCode 的免费模型额度耗尽后，进程既不退出也不把错误写进
// stdout/stderr，只写它自己的日志文件；career-ops 只等 `close` 事件，于是池槽被
// 占满 61 分钟，后面排队的 worker 一起饿死。下面每个用例锁定「不论哪个引擎、哪个
// 模型，这类错误必须被判为致命」。
test("OpenCode 的 Free usage limit reached 被判为额度致命（原正则漏这一整个类别）", () => {
  const hit = classifyFatalStderr(
    'level=ERROR message="stream error" error="AI_APICallError: Free usage limit reached. Free models work in OpenCode; subscribe to OpenCode Go to keep going"',
  );
  assert.equal(hit?.category, "usage");
});

test("同一类额度失败的各家措辞都能识别", () => {
  const lines = [
    "Claude usage limit reached",
    "quota exceeded for this billing period",
    "429 Too Many Requests",
    "402 payment required",
    "insufficient credits to run this model",
    "credit balance is too low",
  ];
  for (const line of lines) {
    assert.equal(classifyFatalStderr(line)?.category, "usage", line);
  }
});

test("认证/模型/传输层的致命错误同样跨引擎识别", () => {
  assert.equal(classifyFatalStderr("Invalid API key · please run /login")?.category, "auth");
  assert.equal(classifyFatalStderr("unknown model: foo/bar")?.category, "model");
  assert.equal(classifyFatalStderr("model gpt-5.9 not found")?.category, "model");
  assert.equal(classifyFatalStderr("fetch failed")?.category, "transport");
  assert.equal(classifyFatalStderr("connect ECONNREFUSED 127.0.0.1:443")?.category, "transport");
});

test("CLI 自报重试中的限流不判死（它还在自己处理）", () => {
  assert.equal(classifyFatalStderr("429 rate limit — retrying in 5s"), null);
  assert.equal(classifyFatalStderr("quota exceeded, will retry"), null);
});

// ADR-0094 决议 6 的豁免只给「额度 / 传输」两侧：选错模型不靠重试自愈。
test("选错模型即使行内写着 retrying 也照样判死", () => {
  assert.equal(classifyFatalStderr("unknown model: foo/bar (retrying)")?.category, "model");
  assert.equal(classifyFatalStderr("model gpt-5.9 not found, will retry")?.category, "model");
});

test("普通进度遥测不判死（误杀就是杀掉一个能写完报告的评估）", () => {
  const noise = [
    "",
    "[mcp] server ready",
    "Analyzing 12 postings — 0 errors",
    "wrote reports/1239-acme-2026-11-03.md",
    "tool: WebSearch (3 results)",
  ];
  for (const line of noise) assert.equal(classifyFatalStderr(line), null, line);
});

test("Node 的 NODE_TLS_REJECT_UNAUTHORIZED 警告不判死（变量名里藏着 UNAUTHORIZED）", () => {
  // 2026-12-29 job-1798534458774-8：qwenwork（千问办公）评估 3 秒就挂
  // 「Authentication failed」，stderr 里只有这一行 Node 警告 —— 正则没锚词边界，
  // /unauthorized/ 命中了环境变量名，跨引擎 fail-fast 把健康 run 直接杀掉。
  const line =
    "(node:16288) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification.";
  assert.equal(classifyFatalStderr(line), null);
  assert.equal(isFatalGenericStderr(line), false);
  // 真正的 401 措辞一个都不能因此漏掉
  for (const real of ["HTTP 401 unauthorized", "unauthorized — please log in", "403 forbidden"]) {
    assert.equal(classifyFatalStderr(real)?.category, "auth", real);
  }
});

test("fatalStopMessage：一句结论 + 引擎原文，压成单行供台账", () => {
  const hit = classifyFatalStderr("Free usage limit reached.\nSubscribe to keep going.");
  const msg = fatalStopMessage(hit);
  assert.match(msg, /quota\/usage limit/i);
  assert.match(msg, /Free usage limit reached\. Subscribe to keep going\./);
  assert.doesNotMatch(msg, /\n/);
});

// 2026-11-09 实测：opencode 额度耗尽后进程不退出、错误只写它自己的日志文件，子进程
// 根本没有任何字节可判 —— 派发侧 `--print-logs --log-level ERROR` 把 ERROR 行镜像到
// stderr（7 秒内可见），静默看门狗兜住「错误连日志都不写」的其它引擎。文案同样不许
// 把人带去「查装没装 CLI」的方向。
test("静默看门狗的文案：报出几分钟没输出、只说挂死，不提安装/登录", () => {
  const msg = silenceStopMessage();
  assert.match(msg, /15 minutes/);
  assert.match(msg, /hung/);
  assert.doesNotMatch(msg, /install|authenticat/i);
  // 与批量路径的 WORKER_SILENCE_MS 同口径：慢速 CLI 的工具间隔实测可达 1-4 分钟。
  assert.equal(RUN_SILENCE_MS, 900_000);
});

test("persistRunOutcome：死因**替掉**「装没装/登没登」的猜测文案，而不是拼在前面", () => {
  // ADR-0094 决议 4：「模型额度用尽」不能再显示成 is it installed and authenticated?。
  // 拼接会把那句错误的排错方向留在卡片上，用户照着查一遍 CLI 才回来重试。
  const gated = persistRunOutcome({
    kind: "evaluate",
    cleanExit: false,
    sawError: false,
    emittedText: false,
    persisted: false,
    fatalReason: "Model quota/usage limit reached",
  });
  assert.equal(gated.ok, false);
  assert.equal(gated.message, "Model quota/usage limit reached");
  assert.doesNotMatch(gated.message, /installed and authenticated/);

  const noOutput = persistRunOutcome({
    kind: "evaluate",
    cleanExit: true,
    sawError: false,
    emittedText: false,
    persisted: false,
    fatalReason: "Authentication failed — the CLI is not signed in",
  });
  assert.equal(noOutput.message, "Authentication failed — the CLI is not signed in");
  assert.doesNotMatch(noOutput.message, /installed and authenticated/);
});

test("persistRunOutcome：具体死因优先于通用门文案", () => {
  const outcome = persistRunOutcome({
    kind: "evaluate",
    cleanExit: false,
    sawError: true,
    emittedText: true,
    persisted: true,
    fatalReason: "Model quota/usage limit reached",
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /^Model quota\/usage limit reached — /);
});

test("persistRunOutcome：没有死因时「装没装」的猜测文案原样保留", () => {
  const outcome = persistRunOutcome({
    kind: "evaluate",
    cleanExit: false,
    sawError: false,
    emittedText: false,
    persisted: false,
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /is it installed and authenticated/);
});

test("persistRunOutcome：没有死因时文案保持原样", () => {
  const outcome = persistRunOutcome({
    kind: "evaluate",
    cleanExit: false,
    sawError: true,
    emittedText: true,
    persisted: true,
  });
  assert.match(outcome.message, /^This run hit an error before finishing/);
});

test("Codex agent message becomes dashboard text, newline-terminated", () => {
  // Given: Codex sends complete messages with NO trailing newline ("hello", not
  // "hello\n"), so without termination consecutive messages glue mid-line —
  // which runs narration together in the log and breaks the line-anchored
  // <<cv-html>> markers in pdf mode.
  const event = parseCodexEvent(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "VERDICT: 4.2/5 — strong fit" },
  }));
  assert.deepEqual(event, { text: "VERDICT: 4.2/5 — strong fit\n" });
});

test("an already newline-terminated Codex message gains no second newline", () => {
  const event = parseCodexEvent(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "done\n" },
  }));
  assert.deepEqual(event, { text: "done\n" });
});

test("a cv envelope in its own Codex message survives preceding narration", () => {
  // Given: the real pdf-mode failure — narration in one agent_message (no
  // trailing newline), the envelope in the next. Unterminated, the opener lands
  // mid-line and the fail-closed parser reports "no envelope" for a run whose
  // CV was fully emitted.
  const narration = parseCodexEvent(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "Tailoring done, emitting the envelope." },
  }));
  const envelope = parseCodexEvent(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: '<<cv-html format="a4">>\n<!DOCTYPE html><html><body>CV</body></html>\n<</cv-html>>' },
  }));

  // When: both flow through the same filter the route feeds via sendAgentText.
  const filter = createCvEnvelopeFilter();
  filter.push(narration.text);
  filter.push(envelope.text);
  filter.flush();

  // Then: the envelope parses — the run's CV is recovered, not refused.
  const result = filter.result();
  assert.equal(result.ok, true);
  assert.equal(result.format, "a4");
  assert.match(result.html, /<\/html>/);
});

test("Codex turn.started maps to a kind-agnostic working status", () => {
  // Given: the parser serves every run kind (evaluate, pdf, research), so the
  // status must not claim one of them — "Evaluating the role" showed on CV PDF runs.
  const event = parseCodexEvent(JSON.stringify({ type: "turn.started" }));
  assert.deepEqual(event, { status: "Agent working" });
});

test("Codex usage subtracts cached input, the opposite of Claude's formula", () => {
  // Given: OpenAI's convention puts cached_input_tokens INSIDE input_tokens, so
  // input + output folds discounted cache reads back into a metric defined as
  // tokens billed at FULL rate — inflating Codex ~4.7x against Claude in the
  // very comparison people use to control cost (formula adapted from #2689).
  const event = parseCodexEvent(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 120, cached_input_tokens: 80, output_tokens: 30 },
  }));
  // Then: (120 − 80) + 30, and no invented cost — Codex reports none.
  assert.deepEqual(event, { tokens: 70, costUsd: null });
});

test("a real captured Codex turn reports full-rate tokens, not the raw input", () => {
  // Given: an actual codex-cli 0.146.0 turn (input 13956 / cached 11008 / output 44).
  const event = parseCodexEvent(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 13956, cached_input_tokens: 11008, output_tokens: 44 },
  }));
  assert.equal(event.tokens, 2992); // not 14000
});

test("fractional and non-finite usage figures are ignored, not counted", () => {
  // Given: a token count is a whole number, so anything else in a usage block is
  // junk from a malformed event and must not reach the running total.
  const event = parseCodexEvent(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 1.5, cached_input_tokens: 0, output_tokens: 10 },
  }));
  assert.deepEqual(event, { tokens: 10, costUsd: null });

  const claude = parseClaudeEvent(JSON.stringify({
    type: "result",
    usage: { input_tokens: 2.7, output_tokens: 10, cache_creation_input_tokens: 5 },
  }));
  assert.deepEqual(claude, { tokens: 15 });

  // And a non-finite figure, which needs RAW JSONL to construct: JSON.stringify
  // turns Infinity into null, so a fixture built the usual way silently tests
  // something else. `1e400` is how an overflow actually arrives on the wire.
  assert.deepEqual(
    parseCodexEvent('{"type":"turn.completed","usage":{"input_tokens":1e400,"output_tokens":10}}'),
    { tokens: 10, costUsd: null },
  );
  assert.deepEqual(
    parseClaudeEvent('{"type":"result","usage":{"input_tokens":1e400,"output_tokens":10}}'),
    { tokens: 10 },
  );
});

test("malformed Codex usage never reports negative tokens", () => {
  // Given: cached exceeding input can only come from a malformed block — the
  // clamp keeps a nonsense figure from becoming a negative one.
  const event = parseCodexEvent(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 10, cached_input_tokens: 999, output_tokens: 5 },
  }));
  assert.deepEqual(event, { tokens: 5, costUsd: null });
});

test("Codex turn.completed without usage is ignored, not zeroed", () => {
  const event = parseCodexEvent(JSON.stringify({ type: "turn.completed" }));
  assert.equal(event, null);
});

test("invalid and irrelevant Codex lines are ignored", () => {
  assert.equal(parseCodexEvent("not json"), null);
  assert.equal(parseCodexEvent('{"type":"item.completed","item":{"type":"command_execution"}}'), null);
});

test("a line that parses to a non-object is ignored, not thrown on", () => {
  // Given: JSON.parse("null") SUCCEEDS and yields null, so the try/catch around
  // the parse never fires and reading .type off it would throw out of the
  // parser and into the route's stdout handler. Same for bare scalars.
  for (const line of ["null", "42", '"a string"', "true", "[]"]) {
    assert.equal(parseCodexEvent(line), null, `codex: ${line}`);
    assert.equal(parseClaudeEvent(line), null, `claude: ${line}`);
  }
});

test("a null nested payload is survived, not thrown on", () => {
  // Given: the root guard above only covers a non-object ROOT. A well-formed
  // event can still carry a null where an object belongs, and reading through it
  // would throw past the parser into the route's stdout handler just the same.
  // The optional chaining that prevents this has no other coverage, so a
  // regression removing one `?.` would go unnoticed.
  assert.equal(parseCodexEvent('{"type":"item.started","item":null}'), null);
  assert.equal(parseCodexEvent('{"type":"item.completed","item":null}'), null);
  assert.equal(parseCodexEvent('{"type":"turn.completed","usage":null}'), null);
  assert.equal(parseClaudeEvent('{"type":"stream_event","event":null}'), null);
  assert.equal(parseClaudeEvent('{"type":"result","usage":null}'), null);

  // A null `error` still yields the default diagnostic rather than throwing —
  // the event announced a failure, so it must not be silently dropped.
  assert.deepEqual(parseCodexEvent('{"type":"error","error":null}'), { error: "Codex failed before finishing" });
});

test("an empty Codex agent message emits nothing", () => {
  // Given: emitting it would put a blank line in the run log and an extra
  // newline inside pdf mode's line-anchored envelope stream.
  const event = parseCodexEvent(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "" },
  }));
  assert.equal(event, null);
});

test("a syntactically-valid but unrecognized Codex event type is ignored", () => {
  assert.equal(parseCodexEvent(JSON.stringify({ type: "session.diff" })), null);
});

test("Codex item.started maps command_execution to the Bash tool", () => {
  const event = parseCodexEvent(JSON.stringify({ type: "item.started", item: { type: "command_execution" } }));
  assert.deepEqual(event, { tool: "Bash" });
});

test("Codex item.started maps web_search to the WebSearch tool", () => {
  const event = parseCodexEvent(JSON.stringify({ type: "item.started", item: { type: "web_search" } }));
  assert.deepEqual(event, { tool: "WebSearch" });
});

test("Codex item.started maps a named mcp_tool_call to its tool name", () => {
  const event = parseCodexEvent(JSON.stringify({ type: "item.started", item: { type: "mcp_tool_call", tool: "reserve-report-num" } }));
  assert.deepEqual(event, { tool: "reserve-report-num" });
});

test("Codex item.started falls back to Working for an unnamed mcp_tool_call", () => {
  const event = parseCodexEvent(JSON.stringify({ type: "item.started", item: { type: "mcp_tool_call" } }));
  assert.deepEqual(event, { tool: "Working" });
});

test("Codex turn.failed extracts the error.message", () => {
  const event = parseCodexEvent(JSON.stringify({ type: "turn.failed", error: { message: "model unavailable" } }));
  assert.deepEqual(event, { error: "model unavailable" });
});

test("Codex error event falls back to a top-level message", () => {
  const event = parseCodexEvent(JSON.stringify({ type: "error", message: "connection reset" }));
  assert.deepEqual(event, { error: "connection reset" });
});

test("Codex error event with no message uses the default fallback", () => {
  const event = parseCodexEvent(JSON.stringify({ type: "error" }));
  assert.deepEqual(event, { error: "Codex failed before finishing" });
});

test("a transient Codex reconnect notice is progress, not a run failure", () => {
  // Given: Codex emits `error`-type events for conditions it recovers from, then
  // completes the turn — treating one as fatal fails a run that actually worked.
  const event = parseCodexEvent(JSON.stringify({ type: "error", message: "Reconnecting... (attempt 1)" }));
  // Then: reported as a status, so the caller never sets sawError.
  assert.deepEqual(event, { status: "Reconnecting…" });
});

test("a terminal turn.failed stays an error even when it mentions reconnecting", () => {
  // Given: turn.failed is terminal by definition — the reconnect wording must not
  // launder a genuine failure into a status.
  const event = parseCodexEvent(JSON.stringify({ type: "turn.failed", error: { message: "gave up reconnecting" } }));
  assert.deepEqual(event, { error: "gave up reconnecting" });
});

test("benign Codex stderr diagnostics are not fatal", () => {
  assert.equal(isFatalCodexStderr("ERROR codex_models_manager::cache: failed to load models cache: schema mismatch"), false);
});

test("Codex auth-failure stderr phrases are fatal", () => {
  assert.equal(isFatalCodexStderr("Error: unauthorized"), true);
  assert.equal(isFatalCodexStderr("please log in to continue"), true);
  assert.equal(isFatalCodexStderr("credential file missing"), true);
  assert.equal(isFatalCodexStderr("403 forbidden"), true);
  assert.equal(isFatalCodexStderr("not authenticated"), true);
  assert.equal(isFatalCodexStderr("sign in required"), true);
});

test("Codex quota/rate-limit stderr is fatal", () => {
  assert.equal(isFatalCodexStderr("Error: quota exceeded"), true);
  assert.equal(isFatalCodexStderr("429 rate limit hit"), true);
});

test("a self-retrying rate-limit stderr line is transient, not fatal", () => {
  // Given: the CLI announces it is handling the 429 itself — the run can still
  // complete cleanly, and flagging it fatal re-creates the false-red the
  // narrow classifier exists to remove (#2085).
  assert.equal(isFatalCodexStderr("429 rate limit hit, retrying in 2s..."), false);
  assert.equal(isFatalClaudeStderr("rate limited, will retry"), false);
});

test("an auth failure stays fatal even when it mentions retrying", () => {
  // Given: auth never heals by retrying, so the transient carve-out must not
  // apply to it.
  assert.equal(isFatalCodexStderr("unauthorized — please log in and retry"), true);
  assert.equal(isFatalClaudeStderr("Invalid API key · Please run /login and retry"), true);
});

test("terminal retry wording does not trigger the transient carve-out", () => {
  // Given: only a retry the CLI announces as IN PROGRESS is transient — wording
  // that says retrying is over or pointless is a real failure.
  assert.equal(isFatalCodexStderr("quota exceeded — do not retry"), true);
  assert.equal(isFatalCodexStderr("rate limit: retry limit exhausted"), true);
});

test("benign OpenCode stderr diagnostics are not fatal", () => {
  // OpenCode streams its own banner/progress and the MCP surface's stdout/stderr
  // to stderr — a bare "error"/"not found" in that noise must not fail a clean
  // run (the generic fallback's false positive on exactly this kind of line).
  assert.equal(isFatalOpenCodeStderr("error: some MCP tool failed but the run completed"), false);
  assert.equal(isFatalOpenCodeStderr("command not found: foo (non-fatal)"), false);
  assert.equal(isFatalOpenCodeStderr("[playwright] Error: element not found, retrying selector"), false);
});

test("OpenCode auth-failure stderr phrases are fatal", () => {
  assert.equal(isFatalOpenCodeStderr("Error: unauthorized"), true);
  assert.equal(isFatalOpenCodeStderr("please log in to continue"), true);
  assert.equal(isFatalOpenCodeStderr("credential file missing"), true);
  assert.equal(isFatalOpenCodeStderr("403 forbidden"), true);
  assert.equal(isFatalOpenCodeStderr("not authenticated"), true);
  assert.equal(isFatalOpenCodeStderr("sign in required"), true);
});

test("OpenCode quota/rate-limit stderr is fatal unless self-retrying", () => {
  assert.equal(isFatalOpenCodeStderr("Error: quota exceeded"), true);
  assert.equal(isFatalOpenCodeStderr("429 rate limit hit"), true);
  assert.equal(isFatalOpenCodeStderr("429 rate limit hit, retrying in 2s..."), false);
});

test("a benign Claude stderr line mentioning an error is not fatal", () => {
  // Given: the generic fallback regex matches a bare "error", which fails a run
  // over any diagnostic that merely says the word — the same false positive the
  // Codex classifier exists to avoid.
  assert.equal(isFatalClaudeStderr("(node:5) Warning: error handler already attached"), false);
});

test("Claude auth and quota stderr phrases are fatal", () => {
  assert.equal(isFatalClaudeStderr("Invalid API key · Please run /login"), true);
  assert.equal(isFatalClaudeStderr("Credit balance is too low"), true);
  assert.equal(isFatalClaudeStderr("Usage limit reached — resets at 4pm"), true);
  // The auth/quota vocabulary shared with every other CLI still applies.
  assert.equal(isFatalClaudeStderr("401 unauthorized"), true);
  assert.equal(isFatalClaudeStderr("rate limit exceeded"), true);
});

test("Claude tool_use stream event becomes a dashboard tool", () => {
  const event = parseClaudeEvent(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_start", content_block: { type: "tool_use", name: "WebFetch" } },
  }));
  assert.deepEqual(event, { tool: "WebFetch" });
});

test("Claude text delta becomes dashboard text", () => {
  const event = parseClaudeEvent(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { text: "Evaluating..." } },
  }));
  assert.deepEqual(event, { text: "Evaluating..." });
});

test("Claude system init becomes the ready status", () => {
  const event = parseClaudeEvent(JSON.stringify({ type: "system", subtype: "init" }));
  assert.deepEqual(event, { status: "Agent ready" });
});

test("Claude result usage becomes tokens + cost", () => {
  const event = parseClaudeEvent(JSON.stringify({
    type: "result",
    usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 5 },
    total_cost_usd: 0.012,
  }));
  assert.deepEqual(event, { tokens: 125, costUsd: 0.012 });
});

test("Claude result without usage is ignored, not zeroed", () => {
  const event = parseClaudeEvent(JSON.stringify({ type: "result" }));
  assert.equal(event, null);
});

test("a terminal Claude result surfaces its diagnostic instead of a silent success", () => {
  // Given: is_error is the authoritative flag on a terminal result. Dropping it
  // left the gate inferring failure from the exit code alone — and a run that
  // failed while exiting 0 would then be banked as a confident score.
  const event = parseClaudeEvent(JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: "",
    error: "tool execution failed: permission denied",
    usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 5 },
    total_cost_usd: 0.012,
  }));

  // Then: the diagnostic reaches the run log, AND the tokens and cost it burned
  // are still reported — a failed run costs real money. Asserting the cost here
  // pins it against a refactor that early-returns on the error and drops usage.
  assert.deepEqual(event, {
    tokens: 125,
    costUsd: 0.012,
    error: "tool execution failed: permission denied",
  });
});

test("a failed Claude result names the failure when it carries no diagnostic", () => {
  // Given: the real subtypes are error_max_turns / error_during_execution —
  // never a bare "error" — so the match is by prefix, and the subtype is the
  // last usable description when no error string is supplied.
  const event = parseClaudeEvent(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }));
  assert.deepEqual(event, { error: "error_max_turns" });
});

test("a successful Claude result is never mistaken for a failure", () => {
  const event = parseClaudeEvent(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "VERDICT: 4.5/5 — strong fit",
    usage: { input_tokens: 10, output_tokens: 2 },
  }));
  assert.deepEqual(event, { tokens: 12 });
});

test("invalid and irrelevant Claude lines are ignored", () => {
  assert.equal(parseClaudeEvent("not json"), null);
  assert.equal(parseClaudeEvent('{"type":"stream_event","event":{"type":"content_block_stop"}}'), null);
});

test("a syntactically-valid but unrecognized Claude event type is ignored", () => {
  assert.equal(parseClaudeEvent(JSON.stringify({ type: "assistant" })), null);
});

test("accumulateTokens sums across multiple turns instead of overwriting", () => {
  let total = 0;
  total = accumulateTokens(total, { tokens: 100 });
  total = accumulateTokens(total, { tokens: 50 });
  assert.equal(total, 150);
});

test("accumulateTokens ignores events without a token count", () => {
  assert.equal(accumulateTokens(120, { status: "Evaluating the role" }), 120);
});

test("accumulateTokens ignores a null event (unparseable or unrecognized line)", () => {
  assert.equal(accumulateTokens(120, null), 120);
});

test("completedReportNames filters out RESERVED sentinels", () => {
  const names = completedReportNames(["020-existing.md", "021-RESERVED.md", "readme.txt"]);
  assert.deepEqual([...names].sort(), ["020-existing.md"]);
});

test("completedReportNames uses the shared predicate, so an unnumbered file is a real report", () => {
  // Given: only a NUMBERED sentinel comes from the reservation path. This is the
  // case where the two former copies of this convention disagreed — career-ops.ts
  // called it a real report, run-cli-support.mjs did not. One definition now.
  const names = completedReportNames(["notes-RESERVED.md", "030-RESERVED.md"]);
  assert.deepEqual([...names], ["notes-RESERVED.md"]);
});

test("replacing a reservation with a report counts as persistence", () => {
  // Given: reserve-report-num.mjs wrote 021-RESERVED.md, which the finished report
  // then REPLACED — so the .md count never changed and a count-delta gate reported
  // "didn't save a report" for an evaluation that saved fine (#2085).
  const before = ["020-existing.md", "021-RESERVED.md"];
  assert.equal(hasNewCompletedReport(before, ["020-existing.md", "021-new-company.md"]), true);
});

test("reservation churn alone does not count as persistence", () => {
  const before = ["020-existing.md", "021-RESERVED.md"];
  assert.equal(hasNewCompletedReport(before, ["020-existing.md", "022-RESERVED.md"]), false);
});

test("codexStreamArgs turns on the JSONL that parseCodexEvent reads", () => {
  // Given/When: the structured-stream argv for a prompt. This is the invocation
  // /api/run uses; CliSpec.args stays plain `["exec", prompt]` because every other
  // surface reads codex's stdout as raw text (envelopes, the planners' JSON array),
  // and JSONL there would corrupt all of them.
  const args = codexStreamArgs("PROMPT");

  // Then: --json produces the events, --color never keeps ANSI out of the strings,
  // and the prompt stays last (a positional, not a flag value).
  assert.deepEqual(args, ["exec", "--json", "--color", "never", "PROMPT"]);
});

test("the argv keeps --json and the parser reads the JSONL it turns on", () => {
  // Two halves of one contract, asserted separately BY NECESSITY: proving the
  // linkage for real would mean running codex, which a unit test cannot do. So
  // this pins each half — the flag that produces JSONL, and the parser that
  // reads codex's documented first event — and the name says exactly that
  // rather than claiming a round-trip it never performs.
  assert.ok(codexStreamArgs("p").includes("--json"));
  assert.deepEqual(parseCodexEvent(JSON.stringify({ type: "thread.started" })), { status: "Agent ready" });
});

// ── the fallback stderr classifier (#1974) ──────────────────────────────────
//
// Only claude, codex, and opencode define `stderrIsFatal`, so five of the eight
// entries in KNOWN reach this path. It lived as an inline regex inside route.ts's
// stream closure, where nothing could assert it — which is how `auth` came to match
// inside "author" and a success message came to fail a run.

// ── withModelFlag (#model-select) ────────────────────────────────────────────
//
// The config page's model picker must reach the spawn argv for EVERY CLI, but the
// argv builders differ per CLI (claudeCliArgs, spec.streamArgs, spec.args, inline
// arrays). One pure helper appends the model flag uniformly, so no route has to
// know how each CLI spells "--model".

test("withModelFlag appends [flag, model] to a plain args array", () => {
  // Given an argv without a model flag and a selected model
  const args = withModelFlag(["-p", "prompt"], { flag: "--model" }, "claude-sonnet-5");
  // Then the flag+value pair is appended
  assert.deepEqual(args, ["-p", "prompt", "--model", "claude-sonnet-5"]);
});

test("withModelFlag keeps the prompt last even when a stream argv appends the model", () => {
  // Given a codex stream argv where the prompt is a trailing positional
  const args = withModelFlag(["exec", "--json", "--color", "never", "PROMPT"], { flag: "-m" }, "gpt-5.4");
  // Then the model flag goes after it — every CLI parses flags position-independently
  assert.deepEqual(args, ["exec", "--json", "--color", "never", "PROMPT", "-m", "gpt-5.4"]);
});

test("withModelFlag leaves args untouched when no model is selected", () => {
  // Given the common case: the user never picked a model → the CLI keeps its default
  const base = ["-p", "prompt"];
  assert.deepEqual(withModelFlag(base, { flag: "--model" }, undefined), base);
  assert.deepEqual(withModelFlag(base, { flag: "--model" }, ""), base);
});

test("withModelFlag leaves args untouched when the CLI spells no model flag", () => {
  // Given a CLI that offers no model selection (spec has no flag)
  const base = ["-p", "prompt"];
  assert.deepEqual(withModelFlag(base, {}, "some-model"), base);
  assert.deepEqual(withModelFlag(base, { flag: "" }, "some-model"), base);
});

test("withModelFlag never mutates the caller's array", () => {
  // Given a shared argv that a route may reuse
  const base = ["-p", "prompt"];
  const out = withModelFlag(base, { flag: "--model" }, "claude-opus-5");
  // Then the original is untouched and a new array is returned
  assert.deepEqual(base, ["-p", "prompt"]);
  assert.notEqual(out, base);
});

test("the fallback does not fail a run because a word appeared", () => {
  for (const line of [
    "Authentication successful",      // a SUCCESS message
    "Authorized to work in the US",
    "warning: no author found",       // "auth" inside "author"
    "fetching author metadata",
    "Errors: 0",
    "Logged in as santifer",
    "npm notice New minor version",
  ]) {
    assert.equal(isFatalGenericStderr(line), false, `benign line treated as fatal: ${line}`);
  }
});

test("the fallback still catches every real failure it caught before", () => {
  // Anchoring, not narrowing: this list must not shrink when the regex is edited.
  for (const line of [
    "Error: connection refused",
    "HTTP 401 unauthorized",
    "not authenticated",
    "authentication failed",
    "please log in",
    "invalid api key",
    "missing credentials",
    "quota exceeded",
    "rate limit hit",
    "permission denied",
    "fatal: not a git repository",
    "command not found",
  ]) {
    assert.equal(isFatalGenericStderr(line), true, `real failure no longer detected: ${line}`);
  }
});

// ── ADR-0034：失败终态的证据尾巴 ────────────────────────────────────────────
// 原始症状（#119 悠桦林，2026-09-17）：体检 worker 零产物收场，账本里只有门禁那一句话，
// 而真因躺在 stdout 的 agent 正文里——26× `API Error: Content block not found` 与一条
// 代理拒绝语。下面用那次会话的真实文本形状锁住规则：挑行 / 相邻折叠 / 靠后保留 / 上限。

const REAL_119_TAIL = [
  "Let me try different search queries to find information about 悠桦林.",
  "Web search results for query: 悠桦林 公司信息 规模",
  "REMINDER: You MUST include the sources above in your response",
  "API Error: Content block not found",
  "API Error: Content block not found",
  "API Error: Content block not found",
  "抱歉，内容可能包含敏感信息，请修改后重新发送。",
].join("\n");

test("failureEvidence: 挑出错误/拒绝行，相邻重复折叠成 ×N，普通正文不入账本", () => {
  const ev = failureEvidence(REAL_119_TAIL);
  assert.match(ev, /API Error: Content block not found ×3/);
  assert.match(ev, /敏感/);
  assert.doesNotMatch(ev, /Web search results/);
  assert.doesNotMatch(ev, /REMINDER/);
});

test("failureEvidence: 无命中 → 空串（调用方据此不加这一段）", () => {
  assert.equal(failureEvidence("一切正常，正在写入报告"), "");
  assert.equal(failureEvidence(""), "");
  assert.equal(failureEvidence(undefined), "");
  assert.equal(failureEvidence(null), "");
});

test("failureEvidence: 超上限保留靠后的行（离退出最近）", () => {
  const text = ["API Error: one", "Error: two", "timeout three", "quota four", "rate limit five", "ECONN six", "Error: seven"].join("\n");
  const ev = failureEvidence(text, { maxLines: 3 });
  assert.match(ev, /ECONN six/);
  assert.match(ev, /Error: seven/);
  assert.doesNotMatch(ev, /API Error: one/);
});

test("failureEvidence: 容忍 CRLF 与空行", () => {
  assert.match(failureEvidence("ok\r\n\r\nAPI Error: x\r\n"), /API Error: x/);
});

test("failureEvidence: 非相邻的同一行不折叠，整体字数上限生效", () => {
  const ev = failureEvidence(["API Error: x", "Error: y", "API Error: x"].join("\n"));
  assert.equal((ev.match(/API Error: x/g) ?? []).length, 2);
  assert.ok(failureEvidence(`API Error: ${"z".repeat(2000)}`, { maxChars: 120 }).length <= 120);
});

// 2026-10-06 实捕：CodeBuddy 登录态失效时，死因只走 stdout 正文，result 行 error/result
// 字段皆空——证据通道不认这句，账本就只剩裸 error_during_execution 哑巴错误。
const AUTH_REQUIRED_LINE = "Authentication required. Please use /login command to sign in to your account";

test("failureEvidence: 认得认证失效正文（实捕行）", () => {
  assert.match(failureEvidence(`一些工具回显\n${AUTH_REQUIRED_LINE}`), /Authentication required/);
});

test("authExpiredHint: 命中失败搭配 → 给出 /login 行动指引", () => {
  const hint = authExpiredHint(`\n${AUTH_REQUIRED_LINE}`);
  assert.match(hint, /登录态失效/);
  assert.match(hint, /\/login/);
});

test("authExpiredHint: #1974 教训——成功文案与无关正文不得误判", () => {
  assert.equal(authExpiredHint("Authentication successful. Welcome!"), "");
  assert.equal(authExpiredHint("正在读取报告并评估匹配度"), "");
  assert.equal(authExpiredHint(""), "");
  assert.equal(authExpiredHint(undefined), "");
  assert.equal(authExpiredHint(null), "");
});

test("authExpiredHint: not authenticated / /login command 句式也命中", () => {
  assert.notEqual(authExpiredHint("Error: not authenticated"), "");
  assert.notEqual(authExpiredHint("please run the /login command first"), "");
});

test("failureLedgerMsg: 一句话原因 + 认证证据拼成可读终态", () => {
  const msg = failureLedgerMsg("error_during_execution", { stdoutTail: failureEvidence(AUTH_REQUIRED_LINE) });
  assert.match(msg, /^error_during_execution ｜ 输出尾部: Authentication required/);
});

test("failureLedgerMsg: 一句话原因 + 输出尾部", () => {
  const msg = failureLedgerMsg("This checkup finished without adding a row to the checkup ledger.", {
    stdoutTail: failureEvidence(REAL_119_TAIL),
  });
  assert.match(msg, /^This checkup finished/);
  assert.match(msg, /｜ 输出尾部: /);
  assert.match(msg, /API Error: Content block not found ×3/);
  assert.ok(msg.length <= 800);
});

test("failureLedgerMsg: stderr 段只取尾部 200 字，不挤掉 stdout 证据", () => {
  const msg = failureLedgerMsg("boom", { stderrTail: `${"x".repeat(500)}TAIL_MARKER`, stdoutTail: "API Error: y" });
  assert.match(msg, /TAIL_MARKER/);
  assert.match(msg, /输出尾部: API Error: y/);
  assert.doesNotMatch(msg, /x{300}/);
});

test("failureLedgerMsg: 只有原因时逐字保留（ADR-0030 门禁文案不漂移）；整体仍受 800 上限约束", () => {
  const one = "This evaluation didn't save a report, so it's not in your tracker. Full evaluation is verified on Claude Code.";
  assert.equal(failureLedgerMsg(one, {}), one);
  assert.equal(failureLedgerMsg(one), one);
  assert.ok(failureLedgerMsg("m".repeat(2000), {}).length <= 800);
});

// ── 模型使用量/限流：任务页必须说清「是什么、何时恢复、下一步」 ───────────────
// 2026-12-28 实捕（CodeBuddy hy4.1-flash）：任务页只显示 error_during_execution，
// 实际是 429「您的使用量已超出频率限制，将在 2026-12-29 11:02:22 UTC+8 重置」。
const REAL_429_LINE = "429 您的使用量已超出频率限制，将在 2026-12-29 11:02:22 UTC+8 重置，您也可以切换其他模型继续使用。";

test("failureEvidence: 认得 CodeBuddy 中文 429 限流正文（实捕行）", () => {
  assert.match(failureEvidence(`一些工具回显\n${REAL_429_LINE}`), /使用量已超出频率限制/);
});

test("classifyFatalStderr: 中文频率限制措辞也归入额度类", () => {
  assert.equal(classifyFatalStderr(REAL_429_LINE)?.category, "usage");
  assert.equal(classifyFatalStderr("您的使用量已超出频率限制，请稍后再试")?.category, "usage");
});

test("usageLimitHint: 429 文案给出限流结论、重置时刻与可行动的下一步", () => {
  const hint = usageLimitHint(`\n${REAL_429_LINE}`);
  assert.match(hint, /频率限制（429）/);
  assert.match(hint, /2026-12-29 11:02:22 UTC\+8/);
  assert.match(hint, /切换其他模型/);
});

test("usageLimitHint: 没有重置时刻时不编造时间，仍说明额度问题与下一步", () => {
  const hint = usageLimitHint("429 Too Many Requests");
  assert.match(hint, /频率限制（429）/);
  assert.doesNotMatch(hint, /\d{4}-\d{2}-\d{2}/);
  assert.match(hint, /切换其他模型/);
  assert.match(usageLimitHint("credit balance is too low"), /额度或使用量已用尽/);
});

test("usageLimitHint: 普通正文、成功文案与报告号里的 429 不误判", () => {
  assert.equal(usageLimitHint("一切正常，正在写入报告"), "");
  assert.equal(usageLimitHint("wrote reports/429-acme-2026-12-28.md"), "");
  assert.equal(usageLimitHint("Authentication successful. Welcome!"), "");
  assert.equal(usageLimitHint(""), "");
  assert.equal(usageLimitHint(undefined), "");
  assert.equal(usageLimitHint(null), "");
});
