/**
 * /jobs 工作器列表的状态分段与批量选择 — 纯函数，零 DOM 依赖，客户端可导入
 * （.mjs 供 node --test 锁定，同 job-retry.mjs / job-stop.mjs 模式）。
 *
 * ADR-0103：列表页要能「把失败的任务筛出来批量重试」。筛选是对 jobs +
 * ledgerOnlyJobs 合并投影的视图，不是对磁盘数据的查询，因此不进 URL。
 *
 * 分段口径（互斥且完备，四段之外没有第五种）：
 * - `active`：进行中 = running 或 queued（还占着并发槽或槽位排队）；
 * - `done`：已完成 = done；
 * - `failed`：其余即 error——**包含用户主动停止**（`cancelledByUser`）。停止与
 *   真失败同为 error 终态、同样可重试（job-stop.mjs 头部的口径），另立一段只会
 *   多出一个低频按钮；行内状态标签仍区分显示「已停止」，筛选口径与展示口径
 *   各管一件事。
 *
 * 可勾选性不在这里重判：直接复用 `canRetryJob`（ADR-0061/0095 的唯一判定），
 * 否则「全选」与实际能派发的集合必然分叉。
 */

import { canRetryJob } from "./job-retry.mjs";

/** 筛选段清单——顺序即页面分段控件的顺序。 */
export const JOB_FILTER_BUCKETS = Object.freeze(["all", "active", "failed", "done"]);

/**
 * 一张卡落在哪个筛选段。
 * @param {{ status?: string } | null | undefined} job
 * @returns {"active" | "failed" | "done"}
 */
export function jobFilterBucket(job) {
  const status = job?.status;
  if (status === "running" || status === "queued") return "active";
  if (status === "done") return "done";
  // error（含已停止 / 跨会话中断）。状态集合是封闭的（Job["status"]），
  // 缺省并非失败——未知值按「进行中」处理，宁可多留一格也不谎报失败。
  return status == null ? "active" : "failed";
}

/**
 * 四段计数（含 all）。列表页头与分段控件共用同一份数字，避免各算一遍。
 * @param {Array<{ status?: string }>} jobs
 * @returns {{ all: number, active: number, failed: number, done: number }}
 */
export function jobFilterCounts(jobs) {
  const counts = { all: 0, active: 0, failed: 0, done: 0 };
  for (const job of Array.isArray(jobs) ? jobs : []) {
    counts.all += 1;
    counts[jobFilterBucket(job)] += 1;
  }
  return counts;
}

/**
 * 按段过滤；`all` 与非合法段名原样返回（段名非法时不静默清空列表）。
 * @param {Array<Record<string, unknown>>} jobs
 * @param {string} bucket
 * @returns {Array<Record<string, unknown>>}
 */
export function filterJobsByBucket(jobs, bucket) {
  const list = Array.isArray(jobs) ? jobs : [];
  if (bucket === "all" || !JOB_FILTER_BUCKETS.includes(bucket)) return list;
  return list.filter((job) => jobFilterBucket(job) === bucket);
}

/**
 * 当前视图内可勾选（= 可重试）的卡 id。「全选可重试」只并这一批。
 * @param {Array<Record<string, unknown>>} jobs
 * @returns {string[]}
 */
export function retryableJobIds(jobs) {
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => canRetryJob(job))
    .map((job) => String(job.id));
}

/**
 * 选择集与当前视图求交后的 id 清单——批量条计数与派发集合都读它，
 * 保证「点了 N 项」与「实际派发 N 项」同源。
 * @param {Array<Record<string, unknown>>} jobs 当前筛选后的视图
 * @param {Set<string> | Iterable<string>} selected 选择集
 * @returns {string[]}
 */
export function visibleSelectedIds(jobs, selected) {
  const picked = selected instanceof Set ? selected : new Set(selected ?? []);
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => picked.has(String(job.id)))
    .map((job) => String(job.id));
}
