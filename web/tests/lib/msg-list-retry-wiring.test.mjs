// 消息列表解析失败重试的接线守卫。
//
// 背景：scheduleMsgResolveRetry 曾在 failed map 同时存在「已到期」与「未到期」记录时
// 同步调用 renderMsgList()：未到期行再次进入本函数，仍看到已到期记录留在 map 里
// （重试是异步的，失败前不会移除）→ 无限递归，Edge 扩展错误页实测
// Uncaught RangeError: Maximum call stack size exceeded。
//
// Run:  node --test tests/lib/msg-list-retry-wiring.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const CORE = readFileSync(new URL("../../../extension/core.js", import.meta.url), "utf8");

function bodyOf(name) {
  const start = CORE.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  const brace = CORE.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < CORE.length; i++) {
    if (CORE[i] === "{") depth++;
    else if (CORE[i] === "}") {
      depth--;
      if (depth === 0) return CORE.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${name}`);
}

test("scheduleMsgResolveRetry：只对未到期条目排定时器，不得同步递归 renderMsgList", () => {
  const body = bodyOf("scheduleMsgResolveRetry");
  assert.doesNotMatch(body, /if\s*\(\s*delay\s*<=\s*0\s*\)/);
  assert.match(body, /if\s*\(\s*remain\s*<=\s*0\s*\)\s*continue;/);
  // renderMsgList 只能出现在 setTimeout 回调里（一次），不能在函数体同步调用。
  assert.equal((body.match(/renderMsgList\(\)/g) ?? []).length, 1);
  assert.match(body, /setTimeout\(\(\)\s*=>\s*\{[\s\S]*?renderMsgList\(\);/);
  assert.match(body, /msgResolveRetryTimer\s*=\s*trackTimer\(/);
});
