// 猎聘 job-preview 请求来源的接线守卫。
//
// 背景：该接口校验请求来源，service worker 直连（Origin: chrome-extension://…）
// 返回 403，所有会话行都拿不到职位 → 评估/评分永远不显示。修复是把 fetch 放进
// 页面 MAIN world 的 executeScript 里发，让 Origin/Referer/cookie 与站点请求一致。
//
// Run:  node --test tests/lib/liepin-job-preview-fetch-wiring.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const BG = readFileSync(new URL("../../../extension/background.js", import.meta.url), "utf8");

function bodyOf(name) {
  const start = BG.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  const brace = BG.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < BG.length; i++) {
    if (BG[i] === "{") depth++;
    else if (BG[i] === "}") {
      depth--;
      if (depth === 0) return BG.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${name}`);
}

test("fetchLiepinJobPreview：job-preview 必须在页面 MAIN world 发起，不能 SW 直连", () => {
  const body = bodyOf("fetchLiepinJobPreview");
  const execAt = body.indexOf("chrome.scripting.executeScript(");
  const fetchAt = body.indexOf("api-c.liepin.com/api/com.liepin.im.c.chat.job-preview");
  assert.ok(execAt >= 0, "缺少 chrome.scripting.executeScript");
  assert.ok(fetchAt > execAt, "job-preview 的 fetch 必须在 executeScript 注入函数内");
  assert.match(body, /world:\s*"MAIN"/);
  assert.match(body, /func:\s*async\s*\(/);
});
