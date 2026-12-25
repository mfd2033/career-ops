/**
 * /jobs 工作器列表的状态分段与批量选择 — 纯函数，零 DOM 依赖，客户端可导入
 * （.mjs 供 node --test 锁定，同 job-retry.mjs / job-stop.mjs 模式）。
 *
 * ADR-0103：列表页要能「把失败的任务筛出来批量重试」。筛选是对 jobs +
 * ledgerOnlyJobs 合并投影的视图，不是对磁盘数据的查询，因此不进 URL。
 *
 * 分段口径（互斥且完备，五段之外没有第六种）：
 * - `running`：运行中 = running（真正占着并发槽）；
 * - `queued`：排队中 = queued（还在等并发槽）；
 * - `done`：已完成 = done；
 * - `failed`：其余即 error——**包含用户主动停止**（`cancelledByUser`）。停止与
 *   真失败同为 error 终态、同样可重试（job-stop.mjs 头部的口径），另立一段只会
 *   多出一个低频按钮；行内状态标签仍区分显示「已停止」，筛选口径与展示口径
 *   各管一件事。
 *
 * 修订 4 把原来的 `active`（running 或 queued）拆成 `running` 与 `queued` 两段：
 * 并发上限是 3 时「进行中 6」会让用户以为并发池超限，运行中（占槽）与排队中
 * （等槽）本来就是两种状态，分开报数后一眼能对上并发上限。
 *
 * 可勾选性不在这里重判：重试直接复用 `canRetryJob`、停止直接复用 `canStopJob`
 * （ADR-0061/0095 的唯一判定），批量条的可操作集合是两者的并集（修订 5），
 * 否则「全选」与实际能操作的集合必然分叉。
 *
 * 修订 5 把批量动作扩到「停止」：进行中的本地卡与排队中的池源投影卡可停，
 * 需要真实服务端句柄（`canStopJob` 的既有口径）。
 *
 * 台账是逐次 run 的记录，列表是逐任务的卡片（ADR-0061 原卡复用）：一次评估失败
 * 后又被重试，旧 run 的台账行仍会作为 ledger-only 卡出现，status 还是 error。
 * 那是「已过期的失败」，不是还要处理的失败——同一身份（kind + 规范化 input）
 * 只要后面又跑过（排队 / 进行中 / 已完成 / 再次失败），旧失败卡就从列表剔除
 * （ADR-0103 修订 2）。批量父卡不参与：台账 input 是「首个 URL + 数量」，scoped
 * 重试后会变，按它比对会误伤别的批次。
 *
 * 修订 3 再把这条口径推广到「职位链接重复」：同一个职位链接被重复评估时只留
 * 最新一张卡，被覆盖的旧卡不论状态都从列表剔除（ADR-0103 修订 3）。唯一的例外
 * 是「成功卡不隐藏」——最新一次失败时，组里最新那张已完成卡也留着，报告号入口
 * 不该因为一次失败的重复评估而消失。去重只作用于单条评估（kind=evaluate 且
 * input 是一条职位 URL），PDF / 体检按编号的旧口径不变。
 */

import { BATCH_JOB_KINDS, canRetryJob } from "./job-retry.mjs";
import { canStopJob } from "./job-stop.mjs";
import { jobPostingUrl } from "./job-posting-url.mjs";

/** 筛选段清单——顺序即页面分段控件的顺序（修订 4：运行中与排队中拆开）。 */
export const JOB_FILTER_BUCKETS = Object.freeze(["all", "running", "queued", "failed", "done"]);

/**
 * 一张卡落在哪个筛选段。
 * @param {{ status?: string } | null | undefined} job
 * @returns {"running" | "queued" | "failed" | "done"}
 */
export function jobFilterBucket(job) {
  const status = job?.status;
  if (status === "running") return "running";
  if (status === "queued") return "queued";
  if (status === "done") return "done";
  // error（含已停止 / 跨会话中断）。状态集合是封闭的（Job["status"]），
  // 缺省并非失败——未知值按「运行中」处理，宁可多留一格也不谎报失败。
  return status == null ? "running" : "failed";
}

/**
 * 五段计数（含 all）。列表页头与分段控件共用同一份数字，避免各算一遍。
 * @param {Array<{ status?: string }>} jobs
 * @returns {{ all: number, running: number, queued: number, failed: number, done: number }}
 */
export function jobFilterCounts(jobs) {
  const counts = { all: 0, running: 0, queued: 0, failed: 0, done: 0 };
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
 * 当前视图内可停止的卡 id（修订 5）。判定复用 `canStopJob`：本地卡与
 * adopt 卡进行中可停；池源投影卡只有排队中可停（运行中没有服务端句柄）。
 * @param {Array<Record<string, unknown>>} jobs
 * @returns {string[]}
 */
export function stoppableJobIds(jobs) {
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => canStopJob(job))
    .map((job) => String(job.id));
}

/**
 * 当前视图内可操作的卡 id = 可停止 ∪ 可重试（修订 5）。行复选框与「全选」
 * 都按这份集合走，保证「勾得上的」与「批量条能处理的」同源；按视图原序、
 * 无重复（同一张卡不可能同时可停与可重试——可停的是进行中，可重试的是 error）。
 * @param {Array<Record<string, unknown>>} jobs
 * @returns {string[]}
 */
export function actionableJobIds(jobs) {
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => canStopJob(job) || canRetryJob(job))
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

/**
 * Shift 连选的区间（闭区间，两端都在内）。
 *
 * 口径（ADR-0103 修订 1 / 修订 4：范围取「锚点 → 这一张」在当前视图可操作
 * 序列里的闭区间，**整段一律并入选择，不做取消**——Shift 的语义是扩展选择，
 * 用户按着 Shift 连点两张时不该有任何一张被减掉。序列取可操作集合（可停止 +
 * 可重试，修订 5 起进行中卡也有复选框），不可操作的卡（运行中的池源投影卡、
 * 全成功却落 error 的批量卡、ledger-only 批量卡）没有复选框，不占索引。
 *
 * 返回 `null` 表示退化单点：没有锚点、锚点已不在当前视图（切换筛选、卡被重试
 * 后离开失败段）、或目标本身不可操作。调用方照普通点击处理，不报错。
 *
 * @param {Array<Record<string, unknown>>} jobs 当前筛选后的视图
 * @param {string | null | undefined} anchorId 上一次点击的卡 id
 * @param {string} targetId 这次点击的卡 id
 * @returns {string[] | null}
 */
export function shiftRangeIds(jobs, anchorId, targetId) {
  if (!anchorId || !targetId) return null;
  const candidates = actionableJobIds(jobs);
  const from = candidates.indexOf(String(anchorId));
  const to = candidates.indexOf(String(targetId));
  if (from < 0 || to < 0) return null;
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  return candidates.slice(lo, hi + 1);
}

const HTTP_URL = /^https?:\/\//i;

/**
 * 身份比对用的 input：URL 只取 origin + pathname。
 *
 * 招聘站的查询串全是追踪参数（zhipin 的 securityId、liepin 的 pgRef、zhaopin
 * 的 refcode…），同一职位每次抓取都不同；按完整串比对会把一次评估认成两次，
 * 旧失败卡永远剔不掉。职位标识在这些站点都在路径里。非 URL 的 input（体检号、
 * 报告号、公司名）本来就是身份本身，用原文比对。
 * @param {string} input
 * @returns {string}
 */
function identityInput(input) {
  const raw = input.trim();
  if (!HTTP_URL.test(raw)) return raw;
  try {
    const url = new URL(raw);
    return `${url.origin.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return raw;
  }
}

/**
 * 一张卡的身份键：`kind|规范化 input`。返回 null = 不参与过期失败剔除。
 *
 * 批量父卡（batch-evaluate / batch-checkup）排除：它们的 input 是「首个 URL +
 * 数量」，ADR-0095 的 scoped 重试只跑失败子项，首个 URL 可能被跳过，重试前后
 * 对不上；拿它比对会误伤另一个批次（ADR-0103 修订 2 决策 4）。
 * @param {{ kind?: string, input?: string } | null | undefined} job
 * @returns {string | null}
 */
export function jobIdentityKey(job) {
  const kind = job?.kind;
  if (typeof kind !== "string" || kind.length === 0) return null;
  if (BATCH_JOB_KINDS.includes(kind)) return null;
  const input = job.input;
  if (typeof input !== "string" || input.trim().length === 0) return null;
  return `${kind}|${identityInput(input)}`;
}

/** 卡片落终态/起跑的时刻，用于判「谁更晚」；缺失按 0（最老）。 */
function attemptAt(job) {
  const t = job?.endedAt ?? job?.startedAt;
  return typeof t === "number" && Number.isFinite(t) ? t : 0;
}

/**
 * 已被后续尝试覆盖的失败卡 id 集合。
 *
 * 一条 `status=error` 的卡，只要同一身份下存在**更晚**的记录——排队中、进行中、
 * 已完成、再次失败都算——就视为过期失败（ADR-0103 修订 2 决策 2）：重试一旦
 * 发出，旧失败就不该继续挂在失败段（否则「全选重试」会为同一评估重复派发）。
 * 失败证据由最新那张卡承载。
 * @param {Array<Record<string, unknown>>} jobs 合并后的列表（本地卡 + 台账卡）
 * @returns {Set<string>}
 */
export function supersededFailureIds(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  /** @type {Map<string, Array<Record<string, unknown>>>} */
  const groups = new Map();
  for (const job of list) {
    const key = jobIdentityKey(job);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(job);
    else groups.set(key, [job]);
  }
  /** @type {Set<string>} */
  const stale = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const job of group) {
      if (job?.status !== "error" || typeof job.id !== "string") continue;
      const at = attemptAt(job);
      if (group.some((other) => other !== job && attemptAt(other) > at)) stale.add(job.id);
    }
  }
  return stale;
}

/**
 * 从列表里剔掉已被后续尝试覆盖的失败卡。无过期失败时原引用返回（调用方是
 * useMemo 里的排序结果，避免多造一份数组）。
 * @param {Array<Record<string, unknown>>} jobs
 * @returns {Array<Record<string, unknown>>}
 */
export function filterSupersededFailures(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const stale = supersededFailureIds(list);
  if (stale.size === 0) return list;
  return list.filter((job) => !stale.has(String(job?.id)));
}

/**
 * 一张卡的「职位链接」去重键。只有单条评估（kind=evaluate）且 input 恰好是
 * 一条可打开的 http(s) URL 时才有链接；批量卡（input 是多行清单）、PDF / 体检
 * （input 是编号）、fix-portal（公司名）一律返回 null，不参与链接去重。
 *
 * 链接按 origin + pathname 归一：招聘站的查询串全是追踪参数，同一职位每次抓取
 * 都不同，按完整串比对会把同一职位认成两个（与 ADR-0103 修订 2 同口径）。
 * @param {{ kind?: string, input?: string } | null | undefined} job
 * @returns {string | null}
 */
export function postingLinkKey(job) {
  if (job?.kind !== "evaluate") return null;
  const url = jobPostingUrl(job.input);
  return url ? identityInput(url) : null;
}

/**
 * 列表排序键（与 /jobs 合并排序同口径）：listAnchorAt 优先，其次 startedAt。
 * 缺时间按 0（最老），保证「最新」的判定和用户看到的顺序一致。
 */
function listOrderAt(job) {
  const t = job?.listAnchorAt ?? job?.startedAt;
  return typeof t === "number" && Number.isFinite(t) ? t : 0;
}

/**
 * 被同一职位链接的更新评估覆盖的旧卡 id 集合（ADR-0103 修订 3）。
 *
 * 同一个职位链接重复评估时只留最新一张：更旧的卡不论 done / error / running
 * 一律剔除——「全部」与各分段读同一份结果，不会出现同一职位两条记录。
 *
 * 例外是「成功卡不隐藏」：最新那张是 error 时，组里最新的已完成卡也留着。
 * 一次失败的重复评估不该把上一轮的报告号入口一起抹掉；此时列表里最多两条
 * （最新失败 + 最新完成），其余更旧的仍然剔除。
 * @param {Array<Record<string, unknown>>} jobs 已按最新在前的顺序排好的合并列表
 * @returns {Set<string>}
 */
export function duplicatePostingLinkIds(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  /** @type {Map<string, Array<Record<string, unknown>>>} */
  const groups = new Map();
  for (const job of list) {
    const key = postingLinkKey(job);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(job);
    else groups.set(key, [job]);
  }
  /** @type {Set<string>} */
  const stale = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // 同刻并列时保留列表靠前那张（`>` 而非 `>=`），与页面排序一致。
    const newest = group.reduce((a, b) => (listOrderAt(b) > listOrderAt(a) ? b : a));
    for (const job of group) {
      if (job === newest || typeof job?.id !== "string") continue;
      stale.add(job.id);
    }
    if (newest?.status === "error") {
      const done = group.filter((job) => job?.status === "done");
      if (done.length > 0) {
        const newestDone = done.reduce((a, b) => (listOrderAt(b) > listOrderAt(a) ? b : a));
        if (typeof newestDone?.id === "string") stale.delete(newestDone.id);
      }
    }
  }
  return stale;
}

/**
 * 剔除同一职位链接下被更新评估覆盖的旧卡。无重复时原引用返回（与
 * filterSupersededFailures 同口径，避免多造一份数组）。
 * @param {Array<Record<string, unknown>>} jobs
 * @returns {Array<Record<string, unknown>>}
 */
export function filterDuplicatePostingLinks(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const stale = duplicatePostingLinkIds(list);
  if (stale.size === 0) return list;
  return list.filter((job) => !stale.has(String(job?.id)));
}

/**
 * 工作器列表的合并入口（/jobs 页与侧栏托盘共用）：本地卡 + 台账卡按
 * `listAnchorAt ?? startedAt` 倒序排列，再剔除被后续尝试覆盖的旧失败
 * （修订 2），最后按职位链接去重（修订 3）。两处读同一份结果，页头计数、
 * 筛选视图与侧栏「全部重试 / 全部停止」的计数和目标集合不会各算一份。
 * @param {Array<Record<string, unknown>>} jobs 本地卡 + 池源投影
 * @param {Array<Record<string, unknown>>} ledgerOnlyJobs 纯台账卡
 * @returns {Array<Record<string, unknown>>}
 */
export function mergeWorkerList(jobs, ledgerOnlyJobs) {
  const local = Array.isArray(jobs) ? jobs : [];
  const ledger = Array.isArray(ledgerOnlyJobs) ? ledgerOnlyJobs : [];
  return filterDuplicatePostingLinks(
    filterSupersededFailures(
      [...local, ...ledger].sort(
        (a, b) => (b?.listAnchorAt ?? b?.startedAt ?? 0) - (a?.listAnchorAt ?? a?.startedAt ?? 0),
      ),
    ),
  );
}
