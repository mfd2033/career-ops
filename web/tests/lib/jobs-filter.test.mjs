// /jobs 状态分段与批量选择的纯函数测试（ADR-0103）。
// 零 DOM 依赖：入参是 Job 卡的结构化最小形状，页面侧只做渲染与选择态接线。
//
// Run:  node --test tests/lib/jobs-filter.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  JOB_FILTER_BUCKETS,
  actionableJobIds,
  duplicatePostingLinkIds,
  filterDuplicatePostingLinks,
  filterJobsByBucket,
  filterSupersededFailures,
  jobFilterBucket,
  jobFilterCounts,
  jobIdentityKey,
  mergeWorkerList,
  postingLinkKey,
  retryableJobIds,
  shiftRangeIds,
  stoppableJobIds,
  supersededFailureIds,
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

test("段清单逐字锁定 — all/running/queued/failed/done，顺序即控件顺序", () => {
  assert.deepEqual([...JOB_FILTER_BUCKETS], ["all", "running", "queued", "failed", "done"]);
});

test("jobFilterBucket：running 与 queued 各自独立成段（ADR-0103 修订 4）", () => {
  assert.equal(jobFilterBucket(running), "running");
  assert.equal(jobFilterBucket(queued), "queued");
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

test("jobFilterBucket：状态缺失按运行中处理，不谎报失败", () => {
  assert.equal(jobFilterBucket({ id: "job-x" }), "running");
  assert.equal(jobFilterBucket(null), "running");
});

test("jobFilterCounts：五段互斥且完备，总和等于列表长度", () => {
  const counts = jobFilterCounts(all);
  assert.deepEqual(counts, { all: 7, running: 1, queued: 1, failed: 2, done: 3 });
  assert.equal(counts.running + counts.queued + counts.failed + counts.done, counts.all);
});

test("jobFilterCounts：空列表与非法入参给出全零", () => {
  assert.deepEqual(jobFilterCounts([]), { all: 0, running: 0, queued: 0, failed: 0, done: 0 });
  assert.deepEqual(jobFilterCounts(undefined), { all: 0, running: 0, queued: 0, failed: 0, done: 0 });
});

test("filterJobsByBucket：运行中只留 running，排队中只留 queued", () => {
  assert.deepEqual(filterJobsByBucket(all, "running").map((j) => j.id), ["job-run"]);
  assert.deepEqual(filterJobsByBucket(all, "queued").map((j) => j.id), ["job-queue"]);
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

test("stoppableJobIds：进行中的本地卡可停，终态不可停", () => {
  assert.deepEqual(stoppableJobIds(all), ["job-run", "job-queue"]);
  assert.deepEqual(stoppableJobIds(undefined), []);
});

test("stoppableJobIds：池源投影卡只有排队中可停，运行中没有服务端句柄不可停", () => {
  const poolQueued = { id: "active-pool-2", status: "queued", kind: "batch-evaluate", input: "https://x" };
  const poolRunning = { id: "active-pool-3", status: "running", kind: "batch-evaluate", input: "https://y" };
  assert.deepEqual(stoppableJobIds([poolQueued, poolRunning]), ["active-pool-2"]);
});

test("actionableJobIds：可停止与可重试的并集，按视图原序且不含终态成功卡", () => {
  assert.deepEqual(actionableJobIds(all), ["job-run", "job-queue", "job-fail", "job-stopped"]);
  const poolRunning = { id: "active-pool-4", status: "running", kind: "batch-evaluate", input: "https://z" };
  assert.deepEqual(actionableJobIds([doneOne, poolRunning, running, failedSingle]), ["job-run", "job-fail"]);
  assert.deepEqual(actionableJobIds(null), []);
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

test("shiftRangeIds：可操作序列包含进行中卡（修订 4），仍跳过不可操作卡", () => {
  const mixed = [
    { id: "m-run", status: "running", kind: "evaluate", input: "https://x/run" },
    { id: "active-pool-9", status: "running", kind: "batch-evaluate", input: "https://x/pool" },
    { id: "m-fail", status: "error", kind: "evaluate", input: "https://x/fail" },
    { id: "m-queue", status: "queued", kind: "evaluate", input: "https://x/queue" },
  ];
  assert.deepEqual(actionableJobIds(mixed), ["m-run", "m-fail", "m-queue"]);
  assert.deepEqual(shiftRangeIds(mixed, "m-run", "m-fail"), ["m-run", "m-fail"]);
  assert.deepEqual(shiftRangeIds(mixed, "m-run", "m-queue"), ["m-run", "m-fail", "m-queue"]);
});

// —— ADR-0103 修订 2：失败后被重试的旧台账行不再算「失败」 ——
// 台账逐 run 落盘，重试成功不会抹掉旧失败行；列表是逐任务投影，同一评估只该
// 有一张卡（最新一次）。身份 = kind + 规范化 input（URL 丢查询串与 hash）。

const failedRun = (id, extra = {}) => ({
  id,
  status: "error",
  kind: "evaluate",
  input: "https://www.zhipin.com/job_detail/abc.html?securityId=old",
  startedAt: 100,
  endedAt: 200,
  ...extra,
});
const doneRun = (id, extra = {}) => ({
  id,
  status: "done",
  kind: "evaluate",
  input: "https://www.zhipin.com/job_detail/abc.html?securityId=new",
  startedAt: 300,
  endedAt: 400,
  ...extra,
});

test("jobIdentityKey：URL 丢查询串与 hash，职位标识留在路径里", () => {
  assert.equal(jobIdentityKey(failedRun("e1")), jobIdentityKey(doneRun("d1")));
  assert.equal(jobIdentityKey(failedRun("e1")), "evaluate|https://www.zhipin.com/job_detail/abc.html");
  assert.equal(jobIdentityKey({ kind: "pdf", input: " 1093 " }), "pdf|1093");
  assert.equal(jobIdentityKey({ status: "error" }), null);
  assert.equal(jobIdentityKey(null), null);
});

test("supersededFailureIds：同一职位失败后又成功（查询串不同）→ 旧失败卡过期", () => {
  const jobs = [failedRun("old-fail"), doneRun("new-done")];
  assert.deepEqual([...supersededFailureIds(jobs)], ["old-fail"]);
  assert.deepEqual(filterSupersededFailures(jobs).map((j) => j.id), ["new-done"]);
});

test("supersededFailureIds：之后又跑过就算覆盖 — 进行中/排队/再次失败都剔旧失败", () => {
  for (const status of ["running", "queued", "error"]) {
    const jobs = [failedRun("old-fail"), doneRun("new-attempt", { status, endedAt: undefined, startedAt: 300 })];
    assert.deepEqual(filterSupersededFailures(jobs).map((j) => j.id), ["new-attempt"], status);
  }
});

test("supersededFailureIds：只有更早的成功 → 最新那次失败仍算失败", () => {
  const jobs = [doneRun("old-done", { startedAt: 1, endedAt: 2 }), failedRun("new-fail")];
  assert.deepEqual(filterSupersededFailures(jobs).map((j) => j.id), ["old-done", "new-fail"]);
});

test("supersededFailureIds：不同 kind 的同一 URL 不是同一次评估", () => {
  const jobs = [failedRun("fail"), doneRun("done", { kind: "pdf", input: "https://www.zhipin.com/job_detail/abc.html" })];
  assert.deepEqual(supersededFailureIds(jobs).size, 0);
  assert.equal(filterSupersededFailures(jobs).length, 2);
});

test("supersededFailureIds：批量父卡不参与（input 是「首个 URL + 数量」，重试后会变）", () => {
  const failedBatch = { id: "b1", status: "error", kind: "batch-evaluate", input: "https://x/1 +9", endedAt: 200 };
  const doneBatch = { id: "b2", status: "done", kind: "batch-evaluate", input: "https://x/1 +3", endedAt: 400 };
  assert.equal(jobIdentityKey(failedBatch), null);
  assert.deepEqual(supersededFailureIds([failedBatch, doneBatch]).size, 0);
});

test("supersededFailureIds：非 URL 的单条任务（PDF 号 / 体检号）同样按身份比对", () => {
  const jobs = [
    { id: "pdf-fail", status: "error", kind: "pdf", input: "1093", startedAt: 10, endedAt: 20 },
    { id: "pdf-done", status: "done", kind: "pdf", input: "1093", startedAt: 30, endedAt: 40 },
  ];
  assert.deepEqual(filterSupersededFailures(jobs).map((j) => j.id), ["pdf-done"]);
});

test("filterSupersededFailures：无过期失败时原引用返回；入参缺失不抛", () => {
  const jobs = [failedRun("only-fail")];
  assert.equal(filterSupersededFailures(jobs), jobs);
  assert.deepEqual(filterSupersededFailures(undefined), []);
});

test("剔除旧失败后五段计数仍然自洽", () => {
  const jobs = filterSupersededFailures([failedRun("old-fail"), doneRun("new-done"), running]);
  const counts = jobFilterCounts(jobs);
  assert.deepEqual(counts, { all: 2, running: 1, queued: 0, failed: 0, done: 1 });
  assert.equal(counts.running + counts.queued + counts.failed + counts.done, counts.all);
});

// —— ADR-0103 修订 3：同一职位链接只留最新一张卡 ——
// doneRun / failedRun 的 input 是同一职位路径（查询串不同），正好代表重复评估。

test("postingLinkKey：只认单条评估卡的职位链接，按 origin+pathname 归一", () => {
  assert.equal(postingLinkKey(failedRun("e1")), "https://www.zhipin.com/job_detail/abc.html");
  assert.equal(postingLinkKey(doneRun("d1")), postingLinkKey(failedRun("e1")));
  // 批量清单、其它 kind、非 URL 的 input 都不算职位链接。
  assert.equal(postingLinkKey({ kind: "evaluate", input: "https://a/1\nhttps://b/2" }), null);
  assert.equal(postingLinkKey({ kind: "batch-evaluate", input: "https://a/1" }), null);
  assert.equal(postingLinkKey({ kind: "pdf", input: "1093" }), null);
  assert.equal(postingLinkKey({ kind: "evaluate", input: "1093" }), null);
  assert.equal(postingLinkKey(null), null);
});

test("重复评估两次都完成 → 只留最新那张", () => {
  const jobs = [doneRun("new-done", { startedAt: 300 }), doneRun("old-done", { startedAt: 1 })];
  assert.deepEqual([...duplicatePostingLinkIds(jobs)], ["old-done"]);
  assert.deepEqual(filterDuplicatePostingLinks(jobs).map((j) => j.id), ["new-done"]);
});

test("旧失败 + 新完成 → 只留新的完成卡（与修订 2 结果一致）", () => {
  const jobs = [doneRun("new-done"), failedRun("old-fail")];
  assert.deepEqual(filterDuplicatePostingLinks(jobs).map((j) => j.id), ["new-done"]);
});

test("旧完成 + 新失败 → 成功卡不隐藏：两条都留，报告号入口不丢", () => {
  const jobs = [failedRun("new-fail"), doneRun("old-done", { startedAt: 1, endedAt: 2 })];
  assert.deepEqual(duplicatePostingLinkIds(jobs).size, 0);
  assert.deepEqual(filterDuplicatePostingLinks(jobs).map((j) => j.id), ["new-fail", "old-done"]);
});

test("只保留最新的完成卡：最新失败时，更旧的旧完成卡仍然剔除", () => {
  const jobs = [
    failedRun("new-fail"),
    doneRun("mid-done", { startedAt: 5, endedAt: 6 }),
    doneRun("old-done", { startedAt: 1, endedAt: 2 }),
  ];
  assert.deepEqual(filterDuplicatePostingLinks(jobs).map((j) => j.id), ["new-fail", "mid-done"]);
});

test("最新那张是进行中/排队 → 旧卡照常剔除（最新记录代表当前状态）", () => {
  for (const status of ["running", "queued"]) {
    const jobs = [doneRun("new-run", { status, startedAt: 300 }), doneRun("old-done", { startedAt: 1 })];
    assert.deepEqual(filterDuplicatePostingLinks(jobs).map((j) => j.id), ["new-run"], status);
  }
});

test("不同职位链接 / 不同 kind 的同一 URL 不互删", () => {
  const other = doneRun("other", { input: "https://www.zhipin.com/job_detail/xyz.html" });
  const asPdf = doneRun("pdf", { kind: "pdf", input: "https://www.zhipin.com/job_detail/abc.html" });
  const jobs = [doneRun("new-done"), doneRun("old-done", { startedAt: 1 }), other, asPdf];
  assert.deepEqual(filterDuplicatePostingLinks(jobs).map((j) => j.id), ["new-done", "other", "pdf"]);
});

test("时间并列时保留列表靠前那张；无重复时原引用返回", () => {
  const top = doneRun("top", { startedAt: 10 });
  const same = doneRun("same", { startedAt: 10 });
  assert.deepEqual(filterDuplicatePostingLinks([top, same]).map((j) => j.id), ["top"]);
  const single = [failedRun("only-fail")];
  assert.equal(filterDuplicatePostingLinks(single), single);
  assert.deepEqual(filterDuplicatePostingLinks(undefined), []);
});

test("按链接去重后五段计数仍然自洽", () => {
  const jobs = filterDuplicatePostingLinks([
    doneRun("new-done"),
    doneRun("old-done", { startedAt: 1 }),
    running,
  ]);
  const counts = jobFilterCounts(jobs);
  assert.deepEqual(counts, { all: 2, running: 1, queued: 0, failed: 0, done: 1 });
  assert.equal(counts.running + counts.queued + counts.failed + counts.done, counts.all);
});

// —— ADR-0103 修订 6：/jobs 与侧栏共用的合并入口 ——

test("mergeWorkerList：合并本地卡与台账卡，按 listAnchorAt ?? startedAt 倒序", () => {
  const local = { id: "local", status: "running", kind: "evaluate", input: "https://x/local", startedAt: 100 };
  const ledgerNew = { id: "ledger-new", status: "done", kind: "evaluate", input: "https://x/new", startedAt: 300 };
  const ledgerOld = { id: "ledger-old", status: "done", kind: "evaluate", input: "https://x/old", startedAt: 50 };
  assert.deepEqual(mergeWorkerList([local], [ledgerNew, ledgerOld]).map((j) => j.id), ["ledger-new", "local", "ledger-old"]);
  // listAnchorAt 优先于 startedAt（重试不改变列表位置）。
  const anchored = { id: "anchored", status: "done", kind: "pdf", input: "1", startedAt: 999, listAnchorAt: 10 };
  assert.deepEqual(mergeWorkerList([anchored], [ledgerOld]).map((j) => j.id), ["ledger-old", "anchored"]);
});

test("mergeWorkerList：沿用旧失败剔除与职位链接去重，结果与页面口径一致", () => {
  const jobs = mergeWorkerList([failedRun("old-fail")], [doneRun("new-done")]);
  assert.deepEqual(jobs.map((j) => j.id), ["new-done"]);
  const duplicated = mergeWorkerList([doneRun("newest", { startedAt: 300 }), doneRun("older", { startedAt: 100 })], []);
  assert.deepEqual(duplicated.map((j) => j.id), ["newest"]);
});

test("mergeWorkerList：入参缺失退化为空数组", () => {
  assert.deepEqual(mergeWorkerList(undefined, undefined), []);
  assert.deepEqual(mergeWorkerList(null, null), []);
});
