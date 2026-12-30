// 消息列表「职位已下线」与「全部评估」接线守卫。
//
// Run:  node --test tests/lib/msg-list-offline.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const BG = readFileSync(new URL("../../../extension/background.js", import.meta.url), "utf8");
const CORE = readFileSync(new URL("../../../extension/core.js", import.meta.url), "utf8");

function bodyOf(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  const brace = src.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${name}`);
}

test("detectJobOfflineFromHtml: 猎聘下线/在线/未知页", () => {
  const detect = new Function(`${bodyOf(BG, "detectJobOfflineFromHtml")}; return detectJobOfflineFromHtml;`)();
  const url = "https://www.liepin.com/a/81192191.shtml";
  assert.equal(detect(url, '<div class="stop-apply-header"><span class="apply-stop-title">该职位已暂停招聘</span></div>'), true);
  assert.equal(detect(url, '<div class="job-intro">职位描述</div>'), false);
  assert.equal(detect(url, "<html>verify</html>"), null);
});

test("detectJobOfflineFromHtml: 智联 jobStatus 3=在线、4=下线", () => {
  const detect = new Function(`${bodyOf(BG, "detectJobOfflineFromHtml")}; return detectJobOfflineFromHtml;`)();
  const url = "https://www.zhaopin.com/jobdetail/CC1.htm";
  assert.equal(detect(url, '<script>{"jobStatus":4,"positionStatus":4}</script>'), true);
  assert.equal(detect(url, '<script>{"jobStatus":3,"positionStatus":3}</script>'), false);
  assert.equal(detect(url, '<script>{"jobStatus":1}</script>'), null);
});

test("detectJobOfflineFromHtml: BOSS 已关闭/在线/风控页", () => {
  const detect = new Function(`${bodyOf(BG, "detectJobOfflineFromHtml")}; return detectJobOfflineFromHtml;`)();
  const url = "https://www.zhipin.com/job_detail/abc.html";
  assert.equal(detect(url, '<div class="job-status">职位已关闭</div>'), true);
  assert.equal(detect(url, '<script>var s="职位已关闭"</script><div class="job-sec-text">JD</div>'), false);
  assert.equal(detect(url, '<div class="job-sec-text">JD</div>'), false);
  assert.equal(detect(url, "<html>请完成安全验证</html>"), null);
});

test("detectJobOfflineFromHtml: BOSS 删岗 404 页（您访问的页面不存在）判下线", () => {
  const detect = new Function(`${bodyOf(BG, "detectJobOfflineFromHtml")}; return detectJobOfflineFromHtml;`)();
  const url = "https://www.zhipin.com/job_detail/0feab0c922d4aafb0nxz0t61F1ZZ.html";
  assert.equal(
    detect(url, '<title>您访问的页面不存在-BOSS直聘</title><h1>Oops!</h1><h2>您访问的页面不存在～</h2>'),
    true,
  );
  assert.equal(detect(url, '<div class="job-status">该职位已不存在</div>'), true);
});

test("check-job-offline: 详情页 HTTP 404/410 直接判下线", () => {
  const body = bodyOf(BG, "fetchRawHtml");
  assert.match(body, /!res\.ok\) return \{ ok: false, status: res\.status/);
  const bgCase = BG.slice(BG.indexOf('case "check-job-offline":'));
  assert.match(bgCase, /r\.status === 404 \|\| r\.status === 410/);
  assert.match(bgCase, /sendResponse\(\{ ok: true, offline: true \}\)/);
});

test("background: 已接入 check-job-offline 与原始 HTML 抓取", () => {
  assert.match(BG, /case "check-job-offline":/);
  assert.match(BG, /async function fetchRawHtml\(/);
});

test("site-boss: 详情页 404 判下线，且会话接口的「在线」不压过页面判定", () => {
  const BOSS = readFileSync(new URL("../../../extension/site-boss.js", import.meta.url), "utf8");
  const page = bodyOf(BOSS, "checkBossJobOfflineByPage");
  assert.match(page, /r\.status === 404 \|\| r\.status === 410\) return true/);
  assert.match(page, /您访问的页面不存在/);
  const check = bodyOf(BOSS, "checkMsgJobOffline");
  assert.doesNotMatch(check, /if \(hint != null\) return hint/);
  assert.match(check, /if \(hint === true\) return true/);
  assert.match(check, /if \(apiOnline\) return false/);
});

test("core: 消息列表渲染接入下线判定、全部评估栏与批量派发", () => {
  assert.match(CORE, /ensureMsgLiveness\(key, res\)/);
  assert.match(CORE, /msgLivenessOffline\(res\)/);
  assert.match(CORE, /renderMsgBulk\(bulkPending\)/);
  assert.match(CORE, /CHIPS\.msgBulkView\(/);
  assert.match(CORE, /async function onMsgBulkEval\(/);
  assert.match(CORE, /view\.offline/);
});
