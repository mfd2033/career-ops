import { test } from "node:test";
import assert from "node:assert/strict";
import { appsIncludeReport, ensureEvaluateTrackerRow } from "../../src/lib/core/tracker-merge-guard.mjs";

test("appsIncludeReport: 命中（数值比较，容忍前导零）", () => {
  const apps = [{ n: "2195" }, { n: "2196" }, { n: "042" }];
  assert.equal(appsIncludeReport(apps, 2196), true);
  assert.equal(appsIncludeReport(apps, "2196"), true);
  assert.equal(appsIncludeReport(apps, 42), true); // "042" == 42
});

test("appsIncludeReport: 未命中 / 非数组 / 非法号", () => {
  assert.equal(appsIncludeReport([{ n: "2195" }], 2196), false);
  assert.equal(appsIncludeReport(null, 2196), false);
  assert.equal(appsIncludeReport([{ n: "2195" }], NaN), false);
  assert.equal(appsIncludeReport([null, undefined, { n: "1" }], 2), false);
});

test("ensureEvaluateTrackerRow: 已在追踪器 → already，不跑 merge", async () => {
  let merged = false;
  const r = await ensureEvaluateTrackerRow({
    num: 2196,
    hasRow: () => true,
    runMerge: async () => { merged = true; },
  });
  assert.deepEqual(r, { ok: true, already: true });
  assert.equal(merged, false);
});

test("ensureEvaluateTrackerRow: 缺行 → 补跑 merge 后命中 → merged", async () => {
  let merged = false;
  let present = false;
  const notes = [];
  const r = await ensureEvaluateTrackerRow({
    num: 2196,
    hasRow: () => present,
    runMerge: async () => { merged = true; present = true; return { ok: true }; },
    note: (t) => notes.push(t),
  });
  assert.deepEqual(r, { ok: true, merged: true });
  assert.equal(merged, true);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /2196/);
});

test("ensureEvaluateTrackerRow: merge 后仍无行 → ok:false 并带原因", async () => {
  const notes = [];
  const r = await ensureEvaluateTrackerRow({
    num: 2196,
    hasRow: () => false,
    runMerge: async () => ({ ok: false, error: "no tsv" }),
    note: (t) => notes.push(t),
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, "no tsv");
  assert.match(notes[0], /未能写入/);
});

test("ensureEvaluateTrackerRow: runMerge 抛错 → 兜住并报 ok:false", async () => {
  const r = await ensureEvaluateTrackerRow({
    num: 2196,
    hasRow: () => false,
    runMerge: async () => { throw new Error("boom"); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, "boom");
});