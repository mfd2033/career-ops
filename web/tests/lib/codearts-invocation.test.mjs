import assert from "node:assert/strict";
import { test } from "node:test";
import { CODEARTS_READONLY_AGENT } from "../../src/lib/codearts-runtime.mjs";
import { codeartsCliArgs, parseCodeartsEvent } from "../../src/lib/codearts-invocation.mjs";

// 码道 CLI（v26.12.8.5，2026-12-30 实测抓包）的 argv 与事件解析守卫。

test("worker argv: 可写 kind 用默认 build 代理，只读 kind 强制 career-ops-ro", () => {
  const evaluate = codeartsCliArgs({ kind: "evaluate", prompt: "评估这个岗位" });
  assert.deepEqual(evaluate.slice(0, 4), ["run", "--format", "json", "--auto"]);
  assert.equal(evaluate.at(-1), "评估这个岗位", "prompt 必须是最后一个 positional");
  assert.ok(!evaluate.includes("--agent"), "可写 kind 不该被限制成只读代理");

  for (const kind of ["pdf", "research", "something-unreviewed"]) {
    const args = codeartsCliArgs({ kind, prompt: "p" });
    const i = args.indexOf("--agent");
    assert.ok(i > 0, `${kind} 必须指定只读代理`);
    assert.equal(args[i + 1], CODEARTS_READONLY_AGENT);
    assert.ok(args.includes("--auto"));
    assert.equal(args.at(-1), "p");
  }
});

test("parseCodeartsEvent：复用 OpenCode 事件形状（text / tool_use / step_finish）", () => {
  assert.deepEqual(
    parseCodeartsEvent(
      JSON.stringify({
        type: "text",
        timestamp: 1798626899025,
        sessionID: "ses_d397bb076ffevfdwJCvK6oVX1U",
        part: { type: "text", text: "好的" },
      }),
    ),
    { text: "好的\n" },
  );

  assert.deepEqual(
    parseCodeartsEvent(
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_x",
        part: {
          type: "tool",
          tool: "read",
          state: { status: "completed", input: { filePath: "F:\\workspace\\career-ops\\package.json", limit: 5 } },
        },
      }),
    ),
    { tool: "Read", detail: "F:\\workspace\\career-ops\\package.json" },
  );

  assert.deepEqual(
    parseCodeartsEvent(
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_x",
        part: {
          reason: "stop",
          tokens: { total: 32129, input: 251, output: 6, reasoning: 0, cache: { write: 0, read: 31872 } },
          cost: 0,
        },
      }),
    ),
    { tokens: 257 },
  );
});

test("parseCodeartsEvent：认证失败的 ANSI 提示行还原成 error 事件，其余噪声仍返回 null", () => {
  const line = "\u001b[90m|\u001b[39m\n\u001b[34m■\u001b[39m 认证失败，没有设置环境变量CODEARTS_CLI_AK/CODEARTS_CLI_SK";
  const ev = parseCodeartsEvent(line);
  assert.ok(ev && typeof ev.error === "string", "认证失败必须变成 error 事件");
  assert.match(ev.error, /认证失败/);
  assert.ok(!ev.error.includes("\u001b["), "error 文本不应带 ANSI 转义");
  assert.equal(parseCodeartsEvent("not json at all"), null);
  assert.equal(parseCodeartsEvent(""), null);
  assert.equal(parseCodeartsEvent("null"), null);
});
