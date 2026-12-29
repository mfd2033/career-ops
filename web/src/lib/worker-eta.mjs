/**
 * 工作器剩余任务预计完成时间 — 纯函数，零 React / DOM / Node 依赖，供
 * node --test 锁定（同 jobs-filter.mjs / tray-jobs.mjs 模式）。
 *
 * 口径：
 * - 剩余任务 = status 为 running 或 queued 的工作器；
 * - 历史平均用时 = 服务端台账（/api/runs/history）里最近完成（status=done）
 *   且起止时间有效的前 50 条 run 的实际执行耗时均值（有步骤时间戳时从首步
 *   算起，剔除排队等待），按 kind 分别统计；某个 kind 没有历史时退回全部完成
 *   的均值；一条都没有时返回 null（界面整行隐藏，不显示猜测值）；
 * - 并发池：配置的 concurrencyPool（默认 4）是「每个 AI 工具」的并发名额，
 *   任务按 cliId 分组（缺省合入默认桶），每个工具各有 concurrency 个槽位；
 *   running 任务先扣掉已耗时，queued 任务按完整均值排队，取各桶最晚槽位的
 *   释放时间作为完成时刻。
 */

export const DEFAULT_CONCURRENCY = 4;
export const HISTORY_LIMIT = 50;

// 单任务台账（/api/run）的 startedAt 取在排队前，耗时含并发等待；批量子项
// 台账（batch-*-item）的 startedAt 是拿到槽位后才落的，才代表「一个任务实际
// 跑多久」。单任务估算优先取同工种子项均值，避免把排队时间再叠加一次。
const EXECUTION_SAMPLE_KIND = {
  evaluate: "batch-evaluate-item",
  checkup: "batch-checkup-item",
};

/**
 * 一条台账 run 的实际执行起点：优先取最早一条步骤的 ts（单任务台账的
 * startedAt 取在排队前，会把并发等待算进耗时），没有步骤时间才退回 startedAt。
 */
function executionStartMs(run) {
  if (Array.isArray(run.steps)) {
    const stamps = run.steps
      .map((step) => (step && Number.isFinite(step.ts) ? step.ts : NaN))
      .filter((ts) => Number.isFinite(ts) && ts >= run.startedAt && ts <= run.finishedAt);
    if (stamps.length > 0) return Math.min(...stamps);
  }
  return run.startedAt;
}

/** 一条台账 run 的实际执行耗时（秒）；非完成态 / 时间无效 / 非正耗时返回 null。 */
function validDurationSeconds(run) {
  if (!run || run.status !== "done") return null;
  const { startedAt, finishedAt } = run;
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt)) return null;
  const seconds = (finishedAt - executionStartMs(run)) / 1000;
  return seconds > 0 ? seconds : null;
}

function meanSeconds(values) {
  if (values.length === 0) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  return Math.round(sum / values.length);
}

/**
 * 从台账行（新→旧）算历史平均用时。
 * @param {Array<{ kind?: string, status?: string, startedAt?: number, finishedAt?: number }>} runs
 * @param {{ limit?: number }} [options]
 * @returns {{ overall: number | null, byKind: Map<string, number> }}
 */
export function buildRunDurationAverages(runs, { limit = HISTORY_LIMIT } = {}) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : HISTORY_LIMIT;
  const overallValues = [];
  const kindValues = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    const seconds = validDurationSeconds(run);
    if (seconds == null) continue;
    if (overallValues.length < max) overallValues.push(seconds);
    const kind = typeof run.kind === "string" && run.kind ? run.kind : "evaluate";
    let values = kindValues.get(kind);
    if (!values) {
      values = [];
      kindValues.set(kind, values);
    }
    if (values.length < max) values.push(seconds);
  }
  const byKind = new Map();
  for (const [kind, values] of kindValues) {
    const avg = meanSeconds(values);
    if (avg != null) byKind.set(kind, avg);
  }
  return { overall: meanSeconds(overallValues), byKind };
}

/**
 * 估算剩余任务的完成时刻与剩余时长。
 *
 * @param {{
 *   activeJobs?: Array<{ status?: string, kind?: string, cliId?: string, startedAt?: number, runningStartedAt?: number }>,
 *   runs?: Array<{ kind?: string, status?: string, startedAt?: number, finishedAt?: number }>,
 *   concurrency?: number,
 *   nowMs?: number,
 * }} input
 * @returns {{ remainingCount: number, remainingSeconds: number, finishAtMs: number } | null}
 */
export function estimateRemainingEta({ activeJobs, runs, concurrency, nowMs = Date.now() } = {}) {
  const jobs = (Array.isArray(activeJobs) ? activeJobs : []).filter(
    (job) => job && (job.status === "running" || job.status === "queued"),
  );
  if (jobs.length === 0) return null;
  const { overall, byKind } = buildRunDurationAverages(runs);
  if (overall == null) return null;
  const slotCount =
    Number.isInteger(concurrency) && concurrency >= 1 ? concurrency : DEFAULT_CONCURRENCY;

  // 每个 AI 工具独立一组槽位（无 cliId 的旧任务合入默认桶），各组并行取最晚释放时刻。
  const groups = new Map();
  for (const job of jobs) {
    const kind = typeof job.kind === "string" && job.kind ? job.kind : "evaluate";
    const sampleKind = EXECUTION_SAMPLE_KIND[kind];
    const duration =
      (sampleKind ? byKind.get(sampleKind) : undefined) ?? byKind.get(kind) ?? overall;
    let remaining = duration;
    if (job.status === "running") {
      const start = Number.isFinite(job.runningStartedAt) ? job.runningStartedAt : job.startedAt;
      if (Number.isFinite(start)) {
        const elapsed = Math.max(0, (nowMs - start) / 1000);
        remaining = Math.max(0, duration - elapsed);
      }
    }
    const key = typeof job.cliId === "string" ? job.cliId : "";
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push({ status: job.status, remaining });
  }
  let makespan = 0;
  for (const tasks of groups.values()) {
    // 运行中的任务已经占着槽位，先放进模拟；排队任务随后按 FIFO 填最早空闲的槽。
    tasks.sort((a, b) => (a.status === b.status ? 0 : a.status === "running" ? -1 : 1));
    const slots = new Array(slotCount).fill(0);
    for (const task of tasks) {
      let earliest = 0;
      for (let i = 1; i < slots.length; i++) {
        if (slots[i] < slots[earliest]) earliest = i;
      }
      slots[earliest] += task.remaining;
    }
    makespan = Math.max(makespan, ...slots);
  }
  const remainingSeconds = Math.max(0, Math.round(makespan));
  return {
    remainingCount: jobs.length,
    remainingSeconds,
    finishAtMs: nowMs + remainingSeconds * 1000,
  };
}

/**
 * 剩余时长拆成 i18n 片段：不到 1 分钟 / N 分钟 / N 小时 / N 小时 M 分钟。
 * 向上取整到分钟，避免「约 0 分钟」这种无信息文案。
 * @param {number} seconds
 * @returns {{ unit: "underMinute" } | { unit: "minutes", minutes: number } | { unit: "hours", hours: number } | { unit: "hoursMinutes", hours: number, minutes: number }}
 */
export function etaDurationParts(seconds) {
  const value = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  if (value < 60) return { unit: "underMinute" };
  const totalMinutes = Math.max(1, Math.round(value / 60));
  if (totalMinutes < 60) return { unit: "minutes", minutes: totalMinutes };
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (minutes === 0) return { unit: "hours", hours };
  return { unit: "hoursMinutes", hours, minutes };
}
