// /jobs 状态分段与批量选择的纯函数测试（ADR-0103）。
// 零 DOM 依赖：入参是 Job 卡的结构化最小形状，页面侧只做渲染与选择态接线。
//
// Run:  node --test tests/lib/jobs-filter.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  JOB_FILTER_BUCKETS,
  filterJobsByBucket,
  jobFilterBucket,
  jobFilterCounts,
  retryableJobIds,
  shiftRangeIds,
  visibleSelectedIds,
} from "../../src/lib/jobs-filter.mjs";

// 一批贴近真实形态的卡：进行中 2、失败 2（含已停止）、已完成 3。
const running = { id: "job-run", status: "running", kind: "evaluate", input: "https://x/run" };
const queued = { id: "job-queue", status: "queued", kind: "evaluate", input: "https://x/queue" };
const failedSingle = { id: "job-fail", status: "error", kind: "evaluate", input: "https://x/fail" };
const stoppedBatch = {
  id: "job-stopped",
  status: "error",
  cancelledByUser: true,
  kind: "batch-evaluate",
  input: "3 urls",
  urls: ["https://a", "https://b"],
  items: [{ key: "https://a", ok: true }],
};
const doneOne = { id: "job-done", status: "done", kind: "evaluate", input: "https://x/done" };
const doneTwo = { id: "job-done-2", status: "done", kind: "pdf", input: "1294" };
const doneThree = { id: "job-done-3", status: "done", kind: "evaluate", input: "https://x/done3" };

const all = [running, queued, failedSingle, stoppedBatch, doneOne, doneTwo, doneThree];

test("段清单逐字锁定 — all/active/failed/done，顺序即控件顺序", () => {
  assert.deepEqual([...JOB_FILTER_BUCKETS], ["all", "active", "failed", "done"]);
});

test("jobFilterBucket：running/queued 落进行中", () => {
  assert.equal(jobFilterBucket(running), "active");
  assert.equal(jobFilterBucket(queued), "active");
});

test("jobFilterBucket：done 落已完成", () => {
  assert.equal(jobFilterBucket(doneOne), "done");
});

test("jobFilterBucket：error 落失败段", () => {
  assert.equal(jobFilterBucket(failedSingle), "failed");
});

test("jobFilterBucket：用户停止计入失败段 — 同为 error 终态、同样可重试", () => {
  assert.equal(jobFilterBucket(stoppedBatch), "failed");
});

test("jobFilterBucket：状态缺失按进行中处理，不谎报失败", () => {
  assert.equal(jobFilterBucket({ id: "job-x" }), "active");
  assert.equal(jobFilterBucket(null), "active");
});

test("jobFilterCounts：四段互斥且完备，总和等于列表长度", () => {
  const counts = jobFilterCounts(all);
  assert.deepEqual(counts, { all: 7, active: 2, failed: 2, done: 3 });
  assert.equal(counts.active + counts.failed + counts.done, counts.all);
});

test("jobFilterCounts：空列表与非法入参给出全零", () => {
  assert.deepEqual(jobFilterCounts([]), { all: 0, active: 0, failed: 0, done: 0 });
  assert.deepEqual(jobFilterCounts(undefined), { all: 0, active: 0, failed: 0, done: 0 });
});

test("filterJobsByBucket：失败段只留 error 卡（含已停止）", () => {
  const ids = filterJobsByBucket(all, "failed").map((j) => j.id);
  assert.deepEqual(ids, ["job-fail", "job-stopped"]);
});

test("filterJobsByBucket：all 与非法段名原样返回，不清空列表", () => {
  assert.equal(filterJobsByBucket(all, "all").length, 7);
  assert.equal(filterJobsByBucket(all, "nope").length, 7);
});

test("retryableJobIds：只并 canRetryJob 为真的卡", () => {
  const ids = retryableJobIds(all);
  assert.deepEqual(ids, ["job-fail", "job-stopped"]);
});

test("retryableJobIds：全成功却落成 error 的批量卡不可勾选", () => {
  const allSucceeded = {
    id: "job-batch-ok",
    status: "error",
    kind: "batch-evaluate",
    input: "2 urls",
    urls: ["https://a", "https://b"],
    items: [
      { key: "https://a", ok: true },
      { key: "https://b", skipped: true },
    ],
  };
  assert.equal(jobFilterBucket(allSucceeded), "failed");
  assert.deepEqual(retryableJobIds([allSucceeded]), []);
});

test("retryableJobIds：池源卡与 ledger-only 批量卡不可勾选", () => {
  const pool = { id: "active-pool-1", status: "error", kind: "evaluate", input: "https://x" };
  const ledgerBatch = { id: "run-9", status: "error", kind: "batch-evaluate", input: "3 urls", ledgerOnly: true };
  assert.deepEqual(retryableJobIds([pool, ledgerBatch]), []);
});

test("visibleSelectedIds：选择集与当前视图求交，视图外选中不计入", () => {
  const view = filterJobsByBucket(all, "failed");
  const selected = new Set(["job-fail", "job-done"]);
  assert.deepEqual(visibleSelectedIds(view, selected), ["job-fail"]);
});

test("visibleSelectedIds：空选择与空视图都给空数组", () => {
  assert.deepEqual(visibleSelectedIds(all, new Set()), []);
  assert.deepEqual(visibleSelectedIds([], new Set(["job-fail"])), []);
});

// Shift 连选的视图：可重试卡之间夹一张「全成功却落 error」的批量卡（不可勾选）。
const shiftView = [
  { id: "s1", status: "error", kind: "evaluate", input: "https://x/1" },
  { id: "s2", status: "error", kind: "evaluate", input: "https://x/2" },
  {
    id: "s-block",
    status: "error",
    kind: "batch-evaluate",
    input: "2 urls",
    urls: ["https://a", "https://b"],
    items: [
      { key: "https://a", ok: true },
      { key: "https://b", skipped: true },
    ],
  },
  { id: "s3", status: "error", kind: "evaluate", input: "https://x/3" },
  { id: "s4", status: "error", kind: "evaluate", input: "https://x/4" },
];

test("shiftRangeIds：锚点与新点之间的卡整段给出（含两端），跳过不可重试卡", () => {
  assert.deepEqual(shiftRangeIds(shiftView, "s1", "s3"), ["s1", "s2", "s3"]);
  assert.deepEqual(shiftRangeIds(shiftView, "s2", "s4"), ["s2", "s3", "s4"]);
});

test("shiftRangeIds：向上 Shift 与同一张都成立", () => {
  assert.deepEqual(shiftRangeIds(shiftView, "s4", "s2"), ["s2", "s3", "s4"]);
  assert.deepEqual(shiftRangeIds(shiftView, "s2", "s2"), ["s2"]);
});

test("shiftRangeIds：没有锚点 / 锚点不在当前视图 → null，退化单点", () => {
  assert.equal(shiftRangeIds(shiftView, null, "s3"), null);
  assert.equal(shiftRangeIds(shiftView, undefined, "s3"), null);
  assert.equal(shiftRangeIds(shiftView, "ghost", "s3"), null);
});

test("shiftRangeIds：目标本身不可重试 → null（不可重试的卡没有复选框，也接不了 Shift）", () => {
  assert.equal(shiftRangeIds(shiftView, "s1", "s-block"), null);
  assert.deepEqual(retryableJobIds(shiftView), ["s1", "s2", "s3", "s4"]);
});
