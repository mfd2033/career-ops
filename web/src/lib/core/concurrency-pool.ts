// Per-tool CLI-concurrency pool — caps how many heavy agent CLI sub-processes
// run at once **for each AI tool** across every entry (web single-run, web
// batch/checkup, cv-tailor, and the BOSS直聘 extension, all of which live in
// this same Node process).
//
// Why per-tool: different tools have independent quotas/rate limits, and the
// user's rule is "global limit N" = each AI tool may run up to N tasks at the
// same time. Picking 4 tools with N=1 therefore runs 4 tasks concurrently (one
// per tool), not 1. Tasks that carry no cliId (legacy callers / cv-tailor)
// share one fallback bucket of size N.
//
// Why it exists: before this, /api/run spawned one CLI per request with no cap
// and /api/batch-evaluate capped each batch at MAX_PARALLEL=3 but not across
// batches — fire N batches from the frontend and N×3 claude/openCode processes
// chew through the machine. ADR-0014 decides the unit of scheduling is ONE CLI
// (per worker, not per batch) and the pool reads its size from app-config with
// a default of 4, re-reading it on every dispatch so a config-page change takes
// effect without restart.
//
// The pool is module-level state, the same single-process reasoning as
// run-registry.ts / active-runs.ts: the web server is one local Node process
// and every spawner imports this module, so a shared in-memory scheduler is
// the whole point — a cross-process coordinator would be a different feature.
//
// API surface:
//   acquire(meta) -> handle    queue the task, resolve handle.ready when a slot
//                              is granted (true) or the task is cancelled while
//                              still queued (false). Never blocks the spinner.
//   release(id)                free a slot after the CLI settles (re-dispatch).
//   cancel(id)                 dequeue a QUEUED task (no child to kill yet); for
//                              a RUNNING task it only marks it — the owning route
//                              keeps owning tree-termination of its child.
//   list()                     {running, queued} snapshot for /api/active-runs.
// Ticket: .scratch/concurrency-pool/issues/01-global-pool-core.md / ADR-0014.
//
// Size source: the pool is deliberately decoupled from app-config so it stays
// importable by `node --test` (no `@/` alias). The run/batch routes (which DO
// import app-config) register a live getter via __setSizeSource; absent that,
// it falls back to DEFAULT_POOL_SIZE.

export const DEFAULT_POOL_SIZE = 4;

// Registered by the transport routes so the pool re-reads the configured size on
// EVERY dispatch (a config-page change takes effect without restart, ADR-0014 Q3).
let sizeSource: () => number = () => DEFAULT_POOL_SIZE;
export function __setSizeSource(fn: () => number): void {
  if (typeof fn === "function") sizeSource = fn;
}

export type PoolSource = "run" | "batch";
export type PoolTaskMeta = {
  url: string;
  title: string;
  reportNum?: number;
  source: PoolSource;
  // ADR-0043 运行引擎: the CLI runtime + model requested at dispatch. Carried
  // into the /api/active-runs snapshot because an extension-dispatched worker
  // has NO other channel onto the worker list — without these it would read as
  // 「未记录」 on a task that was in fact dispatched with a known engine.
  // Display-only facts: the pool never inspects them, it just holds them.
  cliId?: string;
  model?: string;
  // 同账号串行（CodeBuddy）：codebuddy 的桶按「账号」切——同一账号（同一 home/auth）
  // 同一时刻只允许 1 个 CLI 进程（上限恒为 1），不同账号各 1 个、可并行。
  // 缺省 "default"（真实 USERPROFILE）。其它引擎忽略此字段。
  accountId?: string;
  // 影子卡片接通：/api/run 的事件总线 runId（UUID）。/api/events 的帧按这个
  // UUID 索引，而工作器卡片按 pool id 键控——快照不带它，前端就无法把别的
  // 页签/扩展发起的单任务接到步骤流上，卡片永远停在「处理中」占位。仅
  // source "run" 的单任务携带（批量 worker 走自己的 NDJSON 响应，不经过总线）。
  // Display-only fact：池不检查它，只把它带进快照。
  runId?: string;
  // 影子卡片接通的配套：/api/run 的任务类型（evaluate/pdf/checkup…）。
  // 接管卡没有 kind 就会被误标成展示型批量卡，重试判定与 co-job-done 事件
  // 都跟着错；同 runId 一样只由单任务路由携带，池本身不消费。
  kind?: string;
};

export type PoolHandle = {
  id: string;
  /** true when the task has been granted an execution slot; false when dequeued. */
  ready: Promise<boolean>;
  isRunning: () => boolean;
  cancel: () => void;
};

type Entry = {
  id: string;
  url: string;
  title: string;
  reportNum?: number;
  source: PoolSource;
  cliId?: string;
  model?: string;
  accountId?: string;
  runId?: string;
  kind?: string;
  enqueuedAt: number;
  // ADR-0044: the moment this entry was granted a slot and its CLI spawned.
  // Distinct from enqueuedAt (dispatch/receive time, which includes any queue
  // wait) — a task that sat behind a full pool must not report a 40-minute
  // execution when it only started running 2 minutes ago. Undefined while the
  // entry is still queued; set by dispatch() the instant the slot is granted.
  startedAt?: number;
  running: boolean;
  cancelled: boolean;
  resolveReady: (granted: boolean) => void;
};

let seq = 0;
const queue: Entry[] = [];
const running: Entry[] = [];

/** Per-tool cap — re-read on EVERY dispatch so config-page edits apply live. */
function currentPoolSize(): number {
  if (_testSize != null) return _testSize;
  return sizeSource();
}

let _testSize: number | null = null;

// 同账号串行的引擎：桶键 = `<cliId>:<accountId>`，桶上限恒为 1（不随 concurrencyPool 放宽）。
// 原因：CodeBuddy CLI 的登录态是「一个 home 一份 auth」，多个进程同时启动会各自
// AuthRefresh；refresh token 一次一换，并发刷新时其余进程拿到 401 且整条会话作废
// （2026-12-29 日志：多进程同时 refresh，一个成功其余 401）。按账号串行从源头避开。
const PER_ACCOUNT_ENGINES = new Set(["codebuddy"]);
export const PER_ACCOUNT_CAP = 1;

/** 并发池分桶键：普通引擎 = cliId；codebuddy = `codebuddy:<账号 id>`（缺省 default）。 */
export function poolBucketKey(meta: { cliId?: string; accountId?: string }): string {
  const cliId = typeof meta.cliId === "string" ? meta.cliId.trim() : "";
  if (!cliId) return "";
  if (PER_ACCOUNT_ENGINES.has(cliId)) {
    const acct = typeof meta.accountId === "string" && meta.accountId.trim() ? meta.accountId.trim() : "default";
    return `${cliId}:${acct}`;
  }
  return cliId;
}

/** 该桶的上限：同账号串行引擎恒为 1；其余 = 每工具并发上限（concurrencyPool）。 */
export function poolBucketCap(key: string, perToolCap: number): number {
  const ci = key.indexOf(":");
  const cliId = ci >= 0 ? key.slice(0, ci) : key;
  if (PER_ACCOUNT_ENGINES.has(cliId)) return PER_ACCOUNT_CAP;
  return Math.max(1, Math.trunc(perToolCap) || 1);
}

/** 并发槽按 AI 工具分桶：同 cliId 的任务共用「每个工具 N 个」的名额；缺省合入默认桶。
 *  codebuddy 例外：按账号分桶（poolBucketKey / poolBucketCap）。 */
function engineKey(meta: { cliId?: string; accountId?: string }): string {
  return poolBucketKey(meta);
}

/** Grant slots while room remains in the task's own tool bucket; FIFO within each bucket. */
function dispatch(): void {
  const cap = Math.max(1, Math.trunc(currentPoolSize()) || 1);
  const busy = new Map<string, number>();
  for (const e of running) {
    const key = engineKey(e);
    busy.set(key, (busy.get(key) ?? 0) + 1);
  }
  let i = 0;
  while (i < queue.length) {
    const entry = queue[i];
    const key = engineKey(entry);
    const used = busy.get(key) ?? 0;
    if (used >= poolBucketCap(key, cap)) {
      i++;
      continue;
    }
    queue.splice(i, 1);
    running.push(entry);
    busy.set(key, used + 1);
    entry.running = true;
    // ADR-0044: stamp the real execution start when the slot is granted, NOT at
    // enqueue. This is the value /api/active-runs reports as startedAt so the
    // worker UI's 「始于」 and tick reflect actual run time, not queue wait.
    entry.startedAt = Date.now();
    entry.resolveReady(true);
  }
}

export function acquire(meta: PoolTaskMeta): PoolHandle {
  const id = `pool-${++seq}`;
  let resolveReady!: (granted: boolean) => void;
  const ready = new Promise<boolean>((res) => {
    resolveReady = res;
  });
  const entry: Entry = {
    id,
    url: meta.url,
    title: meta.title,
    reportNum: meta.reportNum,
    source: meta.source,
    cliId: meta.cliId,
    model: meta.model,
    accountId: meta.accountId,
    runId: meta.runId,
    kind: meta.kind,
    enqueuedAt: Date.now(),
    running: false,
    cancelled: false,
    resolveReady,
  };
  queue.push(entry);
  dispatch();
  return {
    id,
    ready,
    isRunning: () => entry.running,
    cancel: () => {
      if (entry.cancelled) return;
      const qi = queue.findIndex((e) => e.id === id);
      if (qi !== -1) {
        // Still queued (no child spawned) — remove it and let the awaiting route
        // abort without spawning. This is the "dequeue" path of ADR-0014 Q5.
        entry.cancelled = true;
        queue.splice(qi, 1);
        resolveReady(false);
        return;
      }
      // Running — dequeue can't touch it. Mark for the owner (it terminates its
      // own child and frees the slot via release()); the //comment above never
      // leaves, so callers must not rely on this marking alone to stop it.
      if (running.some((e) => e.id === id)) {
        entry.cancelled = true;
      }
    },
  };
}

/** Free a slot after a task settles; re-dispatch waiting tasks. */
export function release(id: string): void {
  const idx = running.findIndex((e) => e.id === id);
  if (idx === -1) return;
  running.splice(idx, 1);
  dispatch();
}

/** Dequeue a queued task by id (no-op for running/unknown). Returns the outcome. */
export function cancel(id: string): { removed: boolean; wasRunning: boolean } {
  const qi = queue.findIndex((e) => e.id === id);
  if (qi !== -1) {
    const entry = queue[qi];
    entry.cancelled = true;
    queue.splice(qi, 1);
    entry.resolveReady(false);
    return { removed: true, wasRunning: false };
  }
  if (running.some((e) => e.id === id)) return { removed: false, wasRunning: true };
  return { removed: false, wasRunning: false };
}

export type PoolRunningTask = {
  id: string;
  url: string;
  title: string;
  reportNum?: number;
  source: PoolSource;
  cliId?: string;
  model?: string;
  accountId?: string;
  runId?: string;
  kind?: string;
  startedAt: number;
  // ADR-0044: enqueue time kept alongside the corrected startedAt so a reader
  // can tell how long a running task waited for a slot (startedAt - enqueuedAt).
  enqueuedAt: number;
};
export type PoolQueuedTask = {
  id: string;
  url: string;
  title: string;
  reportNum?: number;
  source: PoolSource;
  cliId?: string;
  model?: string;
  accountId?: string;
  runId?: string;
  kind?: string;
  enqueuedAt: number;
  position: number; // 1-based slot in the FIFO queue
};

/** Snapshot for /api/active-runs. */
export function listPool(): { running: PoolRunningTask[]; queued: PoolQueuedTask[] } {
  return {
    running: running.map((e) => ({
      id: e.id,
      url: e.url,
      title: e.title,
      reportNum: e.reportNum,
      source: e.source,
      cliId: e.cliId,
      model: e.model,
      accountId: e.accountId,
      runId: e.runId,
      kind: e.kind,
      // ADR-0044: real execution start (slot granted). A running entry always
      // has startedAt set by dispatch(); the enqueuedAt fallback is defensive
      // for an entry captured mid-transition and keeps the field non-optional.
      startedAt: e.startedAt ?? e.enqueuedAt,
      enqueuedAt: e.enqueuedAt,
    })),
    queued: queue.map((e, i) => ({
      id: e.id,
      url: e.url,
      title: e.title,
      reportNum: e.reportNum,
      source: e.source,
      cliId: e.cliId,
      model: e.model,
      accountId: e.accountId,
      runId: e.runId,
      kind: e.kind,
      enqueuedAt: e.enqueuedAt,
      position: i + 1,
    })),
  };
}

// --- test hooks (unit tests only; not part of the runtime surface) ----------

export function __setPoolSizeForTest(n: number | null): void {
  _testSize = n;
}
export function __resetPoolForTest(): void {
  __setPoolSizeForTest(null);
  queue.length = 0;
  running.length = 0;
}