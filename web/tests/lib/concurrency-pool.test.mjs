// Global concurrency pool: single-acquire, FIFO queue ordering, queued-cancel,
// and live size re-reading (ADR-0014 Q1-Q5, Q8).
//
// The pool is intentionally decoupled from app-config (no @/ alias) so it is
// importable directly here; tests drive its size via the __setPoolSizeForTest
// hook so config isn't needed.
//
// Run:  node --test tests/lib/concurrency-pool.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  acquire,
  release,
  cancel,
  listPool,
  __setPoolSizeForTest,
  __resetPoolForTest,
} from "../../src/lib/core/concurrency-pool.ts";

const meta = (url) => ({ url, title: url, source: "run" });

test.beforeEach(() => __resetPoolForTest());

test("with a full initial pool, later tasks stay queued with increasing positions", async () => {
  __setPoolSizeForTest(2);
  const a = acquire(meta("a"));
  const b = acquire(meta("b"));
  const c = acquire(meta("c"));
  assert.equal(await a.ready, true, "first slot granted immediately");
  assert.equal(await b.ready, true, "second slot granted immediately");
  assert.equal(listPool().running.length, 2);
  assert.equal(listPool().queued.length, 1);
  assert.equal(listPool().queued[0].url, "c");
  assert.equal(listPool().queued[0].position, 1, "newest is 1st in line by itself");
  // c is still waiting — its ready is not yet settled.
  let cSettled = false;
  void c.ready.then(() => (cSettled = true));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cSettled, false, "queued task must NOT be reported ready while waiting");
});

test("releasing a slot re-dispatches the FIFO head and shifts remaining positions", async () => {
  __setPoolSizeForTest(1);
  const a = acquire(meta("a"));
  const b = acquire(meta("b"));
  const c = acquire(meta("c"));
  assert.equal(await a.ready, true);
  assert.equal(listPool().queued.map((q) => q.url).join(","), "b,c");

  release(a.id);
  await b.ready; // head of line b takes the freed slot
  assert.equal(listPool().running.map((r) => r.url).join(","), "b");
  assert.equal(listPool().queued.map((q) => q.url).join(","), "c");
  assert.equal(listPool().queued[0].position, 1);
});

test("cancel() dequeues a queued task (ready resolves false, it never runs)", async () => {
  __setPoolSizeForTest(1);
  const a = acquire(meta("a"));
  const doomed = acquire(meta("doomed"));
  assert.equal(await a.ready, true);
  const r = cancel(doomed.id);
  assert.deepEqual(r, { removed: true, wasRunning: false });
  assert.equal(await doomed.ready, false, "dequeued task reports not-granted");
  assert.equal(listPool().queued.length, 0, "dequeued task leaves the queue");
  // The slot for the cancelled task is never consumed; the pool size is unchanged.
  assert.equal(listPool().running.length, 1);
});

test("handle.cancel() (used by a client disconnect) also dequeues cleanly", async () => {
  __setPoolSizeForTest(1);
  const a = acquire(meta("a"));
  const doomed = acquire(meta("doomed"));
  assert.equal(await a.ready, true);
  doomed.cancel();
  assert.equal(await doomed.ready, false);
  assert.equal(listPool().queued.length, 0);
});

test("a running task's cancel only marks it — it stays in the running set (route owns termination)", async () => {
  __setPoolSizeForTest(1);
  const a = acquire(meta("a"));
  assert.equal(await a.ready, true);
  a.cancel(); // running + marked, slot not freed by the pool alone
  assert.equal(listPool().running.length, 1);
  release(a.id); // route frees after terminating the child
  assert.equal(listPool().running.length, 0);
});

test("resizing the pool live re-admits queued tasks on the next dispatch", async () => {
  __setPoolSizeForTest(1);
  const a = acquire(meta("a"));
  const b = acquire(meta("b"));
  assert.equal(await a.ready, true);
  assert.equal(listPool().queued.length, 1);

  __setPoolSizeForTest(2); // config-page save; no restart
  release(a.id); // any release re-runs dispatch and sees the new size
  assert.equal(await b.ready, true, "enlarged pool admits the queued head");
  assert.equal(listPool().queued.length, 0);
});

test("acquire is granted immediately when the pool has free slots", async () => {
  __setPoolSizeForTest(3);
  const h = acquire(meta("x"));
  assert.equal(await h.ready, true);
  assert.equal(h.isRunning(), true);
  assert.equal(listPool().running.length, 1);
});

test("ADR-0043: the engine requested at dispatch rides along in the snapshot", async () => {
  // The extension-dispatched worker has NO other channel onto the worker list —
  // without these fields /api/active-runs could not show its 运行引擎 at all.
  __setPoolSizeForTest(1);
  const running = acquire({ url: "a", title: "a", source: "run", cliId: "claude", model: "agnes-2.5-flash" });
  const queued = acquire({ url: "b", title: "b", source: "batch", cliId: "claude" });
  assert.equal(await running.ready, true);

  const [r] = listPool().running;
  assert.equal(r.cliId, "claude");
  assert.equal(r.model, "agnes-2.5-flash");
  const [q] = listPool().queued;
  assert.equal(q.cliId, "claude");
  assert.equal(q.model, undefined, "no model requested stays undefined, not an empty string");
});

test("ADR-0043: a task dispatched without an engine carries none (pre-feature callers)", async () => {
  __setPoolSizeForTest(2);
  const h = acquire(meta("legacy"));
  assert.equal(await h.ready, true);
  const [r] = listPool().running;
  assert.equal(r.cliId, undefined);
  assert.equal(r.model, undefined);
});

test("ADR-0044: a queued-then-granted task reports a startedAt later than its enqueuedAt", async () => {
  // The honesty fix: while a task waits behind a full pool its execution clock
  // must not run. Only when the slot is granted does startedAt get stamped —
  // so it is strictly later than the enqueue time, and the two are distinct.
  __setPoolSizeForTest(1);
  const a = acquire(meta("a"));
  const b = acquire(meta("b")); // b enqueues while the single slot is busy
  assert.equal(await a.ready, true);

  const [bq] = listPool().queued;
  assert.ok(bq.enqueuedAt > 0, "queued entry exposes its enqueue time");

  await new Promise((r) => setTimeout(r, 5)); // ensure a measurable gap
  release(a.id); // b takes the freed slot → dispatch stamps startedAt
  assert.equal(await b.ready, true);

  const [rb] = listPool().running;
  assert.ok(rb.startedAt >= bq.enqueuedAt, "startedAt is at or after enqueue");
  assert.ok(rb.startedAt > bq.enqueuedAt, "a task that waited has a strictly later start");
  assert.equal(rb.enqueuedAt, bq.enqueuedAt, "enqueue time is preserved alongside the corrected start");
});

test("shadow-card fix: a single run's event-bus runId rides along in the snapshot", async () => {
  // /api/events frames are keyed by the run UUID while the worker list keys
  // cards by pool id — without this field the frontend cannot join the two,
  // so foreign-tab runs stay permanent 「处理中」 placeholders.
  __setPoolSizeForTest(1);
  const running = acquire({ url: "a", title: "a", source: "run", runId: "uuid-running" });
  const queued = acquire({ url: "b", title: "b", source: "run", runId: "uuid-queued" });
  assert.equal(await running.ready, true);

  assert.equal(listPool().running[0].runId, "uuid-running");
  assert.equal(listPool().queued[0].runId, "uuid-queued", "queued entries carry it too — the bus registers before the pool grants");
});

test("shadow-card fix: batch workers and pre-feature callers carry no runId", async () => {
  __setPoolSizeForTest(2);
  const batch = acquire({ url: "b1", title: "b1", source: "batch" });
  const legacy = acquire(meta("b2"));
  assert.equal(await batch.ready, true);
  const [r1, r2] = listPool().running;
  assert.equal(r1.runId, undefined, "batch workers stream on their own NDJSON response, not the bus");
  assert.equal(r2.runId, undefined);
});

// ── 每个 AI 工具独立并发名额（配置值 = 每个工具的上限） ────────────────────

test("不同工具各有独立名额：上限 1 时 4 个工具可同时运行 4 个任务", async () => {
  __setPoolSizeForTest(1);
  const a = acquire({ url: "a", title: "a", source: "batch", cliId: "claude" });
  const b = acquire({ url: "b", title: "b", source: "batch", cliId: "codex" });
  const c = acquire({ url: "c", title: "c", source: "batch", cliId: "opencode" });
  const d = acquire({ url: "d", title: "d", source: "batch", cliId: "gemini" });
  assert.equal(await a.ready, true);
  assert.equal(await b.ready, true);
  assert.equal(await c.ready, true);
  assert.equal(await d.ready, true);
  assert.equal(listPool().running.length, 4);
  assert.equal(listPool().queued.length, 0);
});

test("同一工具超过上限排队，其他工具照常放行且不被队头阻塞", async () => {
  __setPoolSizeForTest(1);
  const a1 = acquire({ url: "a1", title: "a1", source: "batch", cliId: "claude" });
  const a2 = acquire({ url: "a2", title: "a2", source: "batch", cliId: "claude" });
  const b1 = acquire({ url: "b1", title: "b1", source: "batch", cliId: "codex" });
  assert.equal(await a1.ready, true);
  assert.equal(await b1.ready, true, "另一个工具的名额不受 claude 队列影响");
  assert.deepEqual(
    listPool().running.map((r) => r.url).sort(),
    ["a1", "b1"],
  );
  assert.deepEqual(listPool().queued.map((q) => q.url), ["a2"]);

  release(a1.id);
  assert.equal(await a2.ready, true, "同一工具释放后按 FIFO 轮到下一个");
  assert.deepEqual(listPool().running.map((r) => r.url).sort(), ["a2", "b1"]);
  assert.equal(listPool().queued.length, 0);
});

test("没有 cliId 的任务合入默认桶，仍受同一个上限约束，且不占工具桶名额", async () => {
  __setPoolSizeForTest(1);
  const legacy1 = acquire(meta("legacy1"));
  const legacy2 = acquire(meta("legacy2"));
  const claude = acquire({ url: "c", title: "c", source: "batch", cliId: "claude" });
  assert.equal(await legacy1.ready, true);
  assert.equal(await claude.ready, true);
  assert.deepEqual(listPool().queued.map((q) => q.url), ["legacy2"]);
  assert.equal(listPool().running.length, 2);
});

test("同一工具上限 2 时同工具第 3 个才排队", async () => {
  __setPoolSizeForTest(2);
  const a1 = acquire({ url: "a1", title: "a1", source: "batch", cliId: "claude" });
  const a2 = acquire({ url: "a2", title: "a2", source: "batch", cliId: "claude" });
  const a3 = acquire({ url: "a3", title: "a3", source: "batch", cliId: "claude" });
  assert.equal(await a1.ready, true);
  assert.equal(await a2.ready, true);
  assert.equal(listPool().running.length, 2);
  assert.equal(listPool().queued.length, 1);
  let a3Settled = false;
  void a3.ready.then(() => (a3Settled = true));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(a3Settled, false);
  release(a1.id);
  assert.equal(await a3.ready, true);
});

test("ADR-0044: an immediately-granted task has startedAt ~= enqueuedAt (no meaningful queue wait)", async () => {
  __setPoolSizeForTest(2);
  const h = acquire(meta("x"));
  assert.equal(await h.ready, true);
  const [r] = listPool().running;
  assert.ok(r.startedAt >= r.enqueuedAt, "start is never before enqueue");
  assert.ok(r.startedAt - r.enqueuedAt < 1000, "an unqueued task starts within the same tick");
});

// ── 同账号串行：CodeBuddy 按账号分桶，每桶上限恒为 1（不随 concurrencyPool 放宽） ──

test("codebuddy：同一账号（缺省 = default）只放行 1 个进程，其余排队", async () => {
  __setPoolSizeForTest(4); // 配置页并发上限再大，同账号也串行
  const a = acquire({ url: "a", title: "a", source: "batch", cliId: "codebuddy" });
  const b = acquire({ url: "b", title: "b", source: "batch", cliId: "codebuddy", accountId: "default" });
  assert.equal(await a.ready, true);
  assert.equal(listPool().running.length, 1, "同账号只放行 1 个");
  assert.equal(listPool().queued.length, 1, "同账号第二个进程必须排队");
  assert.equal(listPool().queued[0].url, "b");
  let bSettled = false;
  void b.ready.then(() => (bSettled = true));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bSettled, false, "排队中的同账号任务不得被放行");
  release(a.id);
  assert.equal(await b.ready, true, "前一个结束后 FIFO 放行下一个");
  assert.equal(listPool().running[0].url, "b");
  assert.equal(listPool().queued.length, 0);
});

test("codebuddy：不同账号各自 1 个可并行，同账号第 2 个仍排队", async () => {
  __setPoolSizeForTest(4);
  const a1 = acquire({ url: "a1", title: "a1", source: "batch", cliId: "codebuddy", accountId: "cb-1" });
  const a2 = acquire({ url: "a2", title: "a2", source: "batch", cliId: "codebuddy", accountId: "cb-1" });
  const b1 = acquire({ url: "b1", title: "b1", source: "batch", cliId: "codebuddy", accountId: "cb-2" });
  assert.equal(await a1.ready, true);
  assert.equal(await b1.ready, true);
  assert.equal(listPool().running.length, 2, "两个账号各跑一个");
  assert.deepEqual(listPool().queued.map((q) => q.url), ["a2"]);
});

test("codebuddy 账号 id 随快照带出；accountId 不影响其它引擎的桶", async () => {
  __setPoolSizeForTest(2);
  const cb = acquire({ url: "cb", title: "cb", source: "run", cliId: "codebuddy", accountId: "cb-1" });
  const a = acquire({ url: "a", title: "a", source: "run", cliId: "claude", accountId: "cb-1" });
  const b = acquire({ url: "b", title: "b", source: "run", cliId: "claude" });
  assert.equal(await cb.ready, true);
  assert.equal(await a.ready, true);
  assert.equal(await b.ready, true, "claude 仍按工具桶（上限 2）计，不受 accountId 影响");
  const running = listPool().running;
  assert.equal(running.find((r) => r.url === "cb").accountId, "cb-1", "账号 id 带进池快照");
  assert.equal(running.find((r) => r.url === "a").accountId, "cb-1");
  assert.equal(running.find((r) => r.url === "b").accountId, undefined);
});