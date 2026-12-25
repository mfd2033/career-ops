// 重试不挪列表位置的接线守卫。
//
// 症状：在 /jobs 工作器列表里点某一行的「重试」，卡片立刻跳到列表最顶部，
// 用户当前视口里的内容整列位移，看起来像页面被滚走了。
//
// 根因：重试把 startedAt 重置为本次时刻（执行起点确实变了），而 /jobs 直接按
// startedAt 倒序排序——排序键一刷新，卡片就换了位置。
//
// 修法：卡片带一个首次进入列表的排序锚点 listAnchorAt，重试时保留；/jobs 按
// 锚点排序。少任何一环（重置不写锚点 / 页面仍读 startedAt）问题都会回来。
//
// Run:  node --test tests/lib/job-retry-list-position-wiring.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const PAGE = read("../../src/app/jobs/page.tsx");
const FILTER = read("../../src/lib/jobs-filter.mjs");
const STORE = read("../../src/components/jobs/job-store.tsx");
const RETRY = read("../../src/lib/job-retry.mjs");

test("Job 类型声明列表位置锚点", () => {
  assert.match(STORE, /listAnchorAt\?: number;/);
});

test("重试重置写入锚点：沿用原值，缺省退化为本次时刻", () => {
  assert.match(RETRY, /listAnchorAt: job\.listAnchorAt \?\? job\.startedAt \?\? now,/);
});

test("/jobs 主列表按锚点排序，而不是按会被重试刷新的 startedAt", () => {
  // 排序已随 ADR-0103 修订 6 抽进共用合并入口 mergeWorkerList（/jobs 与侧栏共用）。
  assert.match(PAGE, /mergeWorkerList\(jobs, ledgerOnlyJobs\)/);
  assert.match(FILTER, /sort\(\s*\(a, b\) => \(b\?\.listAnchorAt \?\? b\?\.startedAt \?\? 0\) - \(a\?\.listAnchorAt \?\? a\?\.startedAt \?\? 0\),?\s*\)/);
  assert.equal(/sort\(\(a, b\) => b\.startedAt - a\.startedAt\)/.test(PAGE + FILTER), false, "不应退回按 startedAt 排序");
});
