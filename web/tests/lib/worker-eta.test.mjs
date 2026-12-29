// 工作器剩余任务预计完成时间（worker-eta.mjs）纯函数测试。
//
// Run:  node --test web/tests/lib/worker-eta.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONCURRENCY,
  buildRunDurationAverages,
  estimateRemainingEta,
  etaDurationParts,
} from "../../src/lib/worker-eta.mjs";

const doneRun = (seconds, extra = {}) => ({
  kind: "evaluate",
  status: "done",
  startedAt: 1_000_000,
  finishedAt: 1_000_000 + seconds * 1000,
  ...extra,
});

test("历史平均用时：只算 status=done 且起止有效的 run，最近 limit 条", () => {
  const runs = [
    doneRun(100),
    doneRun(200),
    { kind: "evaluate", status: "error", startedAt: 1_000_000, finishedAt: 1_500_000 },
    { kind: "evaluate", status: "done", startedAt: 1_000_000, finishedAt: 1_000_000 },
    doneRun(300),
  ];
  assert.equal(buildRunDurationAverages(runs, { limit: 2 }).overall, 150);
  assert.equal(buildRunDurationAverages(runs, { limit: 3 }).overall, 200);
});

test("历史平均用时：有步骤时间戳时从首步算起，剔除排队等待", () => {
  const run = {
    kind: "evaluate",
    status: "done",
    startedAt: 1_000_000,
    finishedAt: 1_000_000 + 600_000,
    steps: [
      { kind: "tool", label: "Read", ts: 1_000_000 + 500_000 },
      { kind: "status", label: "done", ts: 1_000_000 + 590_000 },
    ],
  };
  assert.equal(buildRunDurationAverages([run]).overall, 100);
});

test("历史平均用时：按 kind 分别统计，无历史的 kind 在估算时退回整体均值", () => {
  const runs = [
    doneRun(600, { kind: "evaluate" }),
    doneRun(1200, { kind: "checkup" }),
  ];
  const { overall, byKind } = buildRunDurationAverages(runs);
  assert.equal(overall, 900);
  assert.equal(byKind.get("evaluate"), 600);
  assert.equal(byKind.get("checkup"), 1200);
  assert.equal(byKind.has("pdf"), false);

  const eta = estimateRemainingEta({
    activeJobs: [{ status: "queued", kind: "pdf" }],
    runs,
    concurrency: 4,
    nowMs: 10_000,
  });
  assert.equal(eta.remainingSeconds, 900);
});

test("单任务评估优先用批量子项均值（不含排队等待），无子项样本才退回自身 kind", () => {
  const runsWithSample = [
    doneRun(3600, { kind: "evaluate" }),
    doneRun(600, { kind: "batch-evaluate-item" }),
  ];
  assert.equal(
    estimateRemainingEta({
      activeJobs: [{ status: "queued", kind: "evaluate" }],
      runs: runsWithSample,
      concurrency: 4,
      nowMs: 0,
    }).remainingSeconds,
    600,
  );
  const runsWithoutSample = [doneRun(900, { kind: "evaluate" })];
  assert.equal(
    estimateRemainingEta({
      activeJobs: [{ status: "queued", kind: "evaluate" }],
      runs: runsWithoutSample,
      concurrency: 4,
      nowMs: 0,
    }).remainingSeconds,
    900,
  );
});

test("无历史完成数据 / 无剩余任务 → null（界面整行隐藏）", () => {
  assert.equal(estimateRemainingEta({ activeJobs: [{ status: "queued" }], runs: [], nowMs: 0 }), null);
  assert.equal(
    estimateRemainingEta({
      activeJobs: [{ status: "done" }],
      runs: [doneRun(600)],
      nowMs: 0,
    }),
    null,
  );
});

test("排队任务按并发槽位分批：3 个任务 / 并发 2 / 均值 600s → 1200s", () => {
  const now = 5_000_000;
  const eta = estimateRemainingEta({
    activeJobs: [
      { status: "queued", kind: "evaluate" },
      { status: "queued", kind: "evaluate" },
      { status: "queued", kind: "evaluate" },
    ],
    runs: [doneRun(600)],
    concurrency: 2,
    nowMs: now,
  });
  assert.deepEqual(eta, {
    remainingCount: 3,
    remainingSeconds: 1200,
    finishAtMs: now + 1200 * 1000,
  });
});

test("运行中任务先扣已耗时：并发 1 时剩余 300s + 排队 600s = 900s", () => {
  const now = 10_000_000;
  const running = {
    status: "running",
    kind: "evaluate",
    startedAt: now - 300_000,
  };
  const queued = { status: "queued", kind: "evaluate" };
  const base = { runs: [doneRun(600)], nowMs: now };

  assert.equal(
    estimateRemainingEta({ ...base, activeJobs: [queued, running], concurrency: 1 }).remainingSeconds,
    900,
  );
  assert.equal(
    estimateRemainingEta({ ...base, activeJobs: [queued, running], concurrency: 2 }).remainingSeconds,
    600,
  );
});

test("已耗时超过历史均值时剩余按 0 算，不影响后续排队任务", () => {
  const now = 10_000_000;
  const eta = estimateRemainingEta({
    activeJobs: [
      { status: "running", kind: "evaluate", startedAt: now - 900_000 },
      { status: "queued", kind: "evaluate" },
    ],
    runs: [doneRun(600)],
    concurrency: 2,
    nowMs: now,
  });
  assert.equal(eta.remainingSeconds, 600);
});

test("并发上限非法时回落默认 4", () => {
  const now = 1_000_000;
  const activeJobs = Array.from({ length: 5 }, () => ({ status: "queued", kind: "evaluate" }));
  const eta = estimateRemainingEta({
    activeJobs,
    runs: [doneRun(100)],
    concurrency: 0,
    nowMs: now,
  });
  assert.equal(DEFAULT_CONCURRENCY, 4);
  assert.equal(eta.remainingSeconds, 200);
});

test("并发按工具分桶：上限 1 时 4 个工具各 1 个任务可同时完成（≈600s），同工具 2 个排到 1200s", () => {
  const now = 5_000_000;
  const fourTools = estimateRemainingEta({
    activeJobs: [
      { status: "queued", kind: "evaluate", cliId: "claude" },
      { status: "queued", kind: "evaluate", cliId: "codex" },
      { status: "queued", kind: "evaluate", cliId: "opencode" },
      { status: "queued", kind: "evaluate", cliId: "gemini" },
    ],
    runs: [doneRun(600)],
    concurrency: 1,
    nowMs: now,
  });
  assert.equal(fourTools.remainingSeconds, 600, "4 个工具各占 1 个槽，互不排队");
  const sameTool = estimateRemainingEta({
    activeJobs: [
      { status: "queued", kind: "evaluate", cliId: "claude" },
      { status: "queued", kind: "evaluate", cliId: "claude" },
      { status: "queued", kind: "evaluate", cliId: "codex" },
    ],
    runs: [doneRun(600)],
    concurrency: 1,
    nowMs: now,
  });
  assert.equal(sameTool.remainingSeconds, 1200, "claude 两个串行，codex 并行不拖后腿");
  assert.equal(sameTool.remainingCount, 3);
});

test("剩余时长文案片段：不到 1 分钟 / 分钟 / 小时 / 小时+分钟", () => {
  assert.deepEqual(etaDurationParts(30), { unit: "underMinute" });
  assert.deepEqual(etaDurationParts(90), { unit: "minutes", minutes: 2 });
  assert.deepEqual(etaDurationParts(3600), { unit: "hours", hours: 1 });
  assert.deepEqual(etaDurationParts(3900), { unit: "hoursMinutes", hours: 1, minutes: 5 });
});
