// apply-bulk-pure 纯逻辑单测：投递记录页「全部评估（自动翻页）」的状态序列化、
// 空闲提示、进度栏视图与收尾汇总文案。
//
// Run:  node --test web/tests/lib/apply-bulk-pure.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "apply-bulk-pure.js")).href);
const {
  APPLY_BULK_TTL_MS,
  newCounts,
  cleanCounts,
  cleanPicks,
  parseApplyRun,
  serializeApplyRun,
  skippedCount,
  applyIdleHint,
  applyBulkView,
  applySummary,
} = mod.default ?? mod;

test("cleanCounts / cleanPicks：只保留已知字段与合法工具项", () => {
  assert.deepEqual(newCounts(), { eval: 0, skipEvaluated: 0, skipInFlight: 0, fail: 0 });
  assert.deepEqual(cleanCounts({ eval: "3", skipEvaluated: -1, skipInFlight: 2.9, fail: null, extra: 9 }), {
    eval: 3,
    skipEvaluated: 0,
    skipInFlight: 2,
    fail: 0,
  });
  assert.deepEqual(
    cleanPicks([
      { cliId: " claude ", model: " m1 ", accountId: " a1 " },
      { cliId: "" },
      null,
      { cliId: "codex" },
    ]),
    [{ cliId: "claude", model: "m1", accountId: "a1" }, { cliId: "codex" }],
  );
  assert.deepEqual(cleanPicks(null), []);
});

test("parseApplyRun：有效状态解码，去重 seenUrls", () => {
  const now = 1_800_000_000_000;
  const run = {
    active: true,
    startedAt: now - 60_000,
    picks: [{ cliId: "claude", model: "m1" }],
    counts: { eval: 2, skipEvaluated: 5, skipInFlight: 1, fail: 0 },
    seenUrls: ["https://a/1", "https://a/1", "https://a/2"],
  };
  const parsed = parseApplyRun(JSON.stringify(run), now);
  assert.equal(parsed.active, true);
  assert.equal(parsed.startedAt, run.startedAt);
  assert.deepEqual(parsed.picks, [{ cliId: "claude", model: "m1" }]);
  assert.deepEqual(parsed.counts, run.counts);
  assert.deepEqual(parsed.seenUrls, ["https://a/1", "https://a/2"]);
});

test("parseApplyRun：未激活 / 坏 JSON / 超时 / 时间倒挂一律作废", () => {
  const now = 1_800_000_000_000;
  assert.equal(parseApplyRun("not json", now), null);
  assert.equal(parseApplyRun(JSON.stringify({ active: false, startedAt: now }), now), null);
  assert.equal(parseApplyRun(JSON.stringify({ active: true, startedAt: 0 }), now), null);
  assert.equal(parseApplyRun(JSON.stringify({ active: true, startedAt: now - APPLY_BULK_TTL_MS - 1 }), now), null);
  assert.equal(parseApplyRun(JSON.stringify({ active: true, startedAt: now + 10 * 60_000 }), now), null);
  // 刚好在 TTL 内仍有效
  assert.ok(parseApplyRun(JSON.stringify({ active: true, startedAt: now - APPLY_BULK_TTL_MS }), now));
});

test("serializeApplyRun：往返一致，失效状态也能写出（active=false）", () => {
  const now = 1_800_000_000_000;
  const text = serializeApplyRun({
    active: false,
    startedAt: now,
    picks: [{ cliId: "claude" }],
    counts: { eval: 1, skipEvaluated: 0, skipInFlight: 0, fail: 0 },
    seenUrls: ["https://a/1", "https://a/1"],
  });
  const data = JSON.parse(text);
  assert.equal(data.active, false);
  assert.equal(data.startedAt, now);
  assert.deepEqual(data.seenUrls, ["https://a/1"]);
  assert.equal(serializeApplyRun(null), "");
  assert.equal(parseApplyRun(text, now), null);
});

test("skippedCount：已评估 + 在途", () => {
  assert.equal(skippedCount({ eval: 1, skipEvaluated: 3, skipInFlight: 2, fail: 9 }), 5);
});

test("applyIdleHint：共 N 页 · 本页待评估 M 个 / 本页已全部评估", () => {
  assert.equal(applyIdleHint(1, 3, 2), "共 3 页 · 本页待评估 2 个");
  assert.equal(applyIdleHint(2, 3, 0), "共 3 页 · 本页已全部评估");
  assert.equal(applyIdleHint(1, 0, 0), "共 1 页 · 本页已全部评估");
});

test("applyBulkView：idle / busy / done / stopped 四态", () => {
  const idle = applyBulkView({ phase: "idle", text: "共 3 页 · 本页待评估 2 个" });
  assert.equal(idle.showSplit, true);
  assert.equal(idle.showStop, false);
  assert.equal(idle.showSpin, false);
  assert.equal(idle.tone, "idle");
  assert.equal(idle.text, "共 3 页 · 本页待评估 2 个");

  const busy = applyBulkView({ phase: "busy", text: "第 2/3 页 · 评估中 1/4", title: "提示" });
  assert.equal(busy.busy, true);
  assert.equal(busy.showSplit, false);
  assert.equal(busy.showStop, true);
  assert.equal(busy.showSpin, true);
  assert.equal(busy.text, "第 2/3 页 · 评估中 1/4");
  assert.equal(busy.title, "提示");
  assert.equal(applyBulkView({ phase: "busy" }).text, "正在评估…");

  for (const phase of ["done", "stopped"]) {
    const v = applyBulkView({ phase, text: "x" });
    assert.equal(v.busy, false);
    assert.equal(v.showSplit, false);
    assert.equal(v.showStop, false);
    assert.equal(v.showSpin, false);
    assert.equal(v.tone, phase);
  }
});

test("applySummary：完成 / 没有需要评估 / 停止", () => {
  const done = applySummary({ eval: 3, skipEvaluated: 4, skipInFlight: 2, fail: 1 });
  assert.equal(done.tone, "done");
  assert.equal(done.text, "完成：评估 3 · 跳过 6");
  assert.match(done.title, /完成：评估 3 个/);
  assert.match(done.title, /已评估 4/);
  assert.match(done.title, /在途 2/);
  assert.match(done.title, /失败 1/);
  assert.equal(done.toast, done.title);

  const none = applySummary({ eval: 0, skipEvaluated: 5, skipInFlight: 1, fail: 0 });
  assert.equal(none.text, "没有需要评估的职位");
  assert.equal(none.tone, "done");
  assert.match(none.title, /已评估 5/);
  assert.match(none.title, /在途 1/);
  assert.match(none.toast, /没有需要评估的职位/);

  const stopped = applySummary({ eval: 2, skipEvaluated: 1, skipInFlight: 0, fail: 0 }, { stopped: true });
  assert.equal(stopped.tone, "stopped");
  assert.equal(stopped.text, "已停止：已派发 2 个");
  assert.match(stopped.title, /已派发的评估继续在后台运行/);
});
