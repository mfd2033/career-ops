"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { scoreTone } from "@/lib/format";
import { resolveEngineConfig } from "@/lib/saved-cli";
import { useI18n } from "@/lib/i18n/context";
import { reconcileJobsWithLedger } from "@/lib/job-ledger-reconcile.mjs";
import { canRetryJob, batchRetryPlan, nextAttempt, resetJobForRetry } from "@/lib/job-retry.mjs";
import { canStopJob } from "@/lib/job-stop.mjs";
import { pickAdoptableRuns, ADOPT_PREFIX } from "@/lib/job-adopt.mjs";
import { ledgerRunsToCards } from "@/lib/ledger-display.mjs";
import type { EvalEngineChoice, EvalEnginePick } from "@/components/eval-engine-menu";
import { engineForIndex, assignedEngines } from "@/lib/batch-engines.mjs";

export type JobStep = { kind: "tool" | "status"; label: string; ts: number };
// ADR-0042 决议 5：批量逐项结论（batch-evaluate/batch-checkup 的 item 事件）。
// skipped 单列、不算失败（ADR-0041 决议 5 的对齐）。
export type JobItem = {
  key: string;
  label: string;
  ok: boolean;
  skipped?: boolean;
  score?: number | null;
  star?: number | null;
  // ADR-0046：batch-evaluate 成功项的报告号（跳 /report/{num} 用）；失败/旧数据不带。
  reportNum?: number;
  // ADR-0046：子 worker 执行起止（ms），供卡片时长；缺任一则卡片不显示时长。
  startedAt?: number;
  finishedAt?: number;
  reason?: string;
  // ADR-0049：per-item 逐工具步骤（批量运行中实时更新，终态后保留供展开查看）。
  steps?: Array<{ kind: "tool" | "status"; label: string; ts: number }>;
  // 多工具批量：该项实际分到的工具与模型（单工具旧事件缺省时回退批量的 cliId/model）。
  cliId?: string;
  model?: string;
  ts: number;
};
// ADR-0042 决议 1：粗阶段——route 层自己真实执行的编排段，终态无阶段。
export type JobPhase = "queued" | "running" | "finalizing";
export type JobResult = { score: number | null; summary: string; tone: "good" | "warn" | "bad" | "muted" };

// Server snapshot shape — see /api/active-runs and lib/core/concurrency-pool.ts.
// The pool is the single authority on what's running vs queued, for EVERY source
// (web single-run = source "run", web/extension batch = source "batch").
type PoolEntry = {
  id: string;
  url: string;
  title: string;
  reportNum?: number;
  source: "run" | "batch";
  // ADR-0043 运行引擎：池快照携带的派发请求值（扩展源卡片唯一的来源）。
  cliId?: string;
  model?: string;
  // 影子卡片接通：/api/run 的事件总线 runId——把 /api/events 的帧接到接管
  // 卡片的键（见 lib/job-adopt.mjs）；批量 worker 不带。
  runId?: string;
  // 任务类型（evaluate/pdf/checkup…）——随 meta 入池后快照才能带出，
  // 接管卡凭它显示真实 kind，而不是一律误标 batch-evaluate。
  kind?: string;
};
type PoolRunning = PoolEntry & { startedAt: number; enqueuedAt?: number };
type PoolQueued = PoolEntry & { enqueuedAt: number; position: number };
type ActiveRunApi = { running: PoolRunning[]; queued: PoolQueued[] };

export type Job = {
  id: string;
  title: string;
  subtitle?: string;
  page?: string; // route the job was launched from / refers to
  input?: string; // the URL/posting it processed (links inbox rows to their worker)
  kind?: string;
  // ADR-0043 运行引擎：本工作器派发时请求的 CLI 运行时 + 模型（快照）。缺失 =
  // 未记录（早于该功能 / 老扩展）——列表不占位，详情页写「未记录」。
  cliId?: string;
  model?: string;
  // 多工具批量：本次派发用到的工具与模型组合（按分配顺序；只有 1 个时不占位，
  // 由 cliId/model 表达）。单工具 / 旧卡没有该字段。
  engines?: EvalEnginePick[];
  // The report this worker references. Known at LAUNCH for pdf (its `input` is the
  // number); for evaluate it's the dispatcher's pre-reserved number, written here
  // ONLY when the run settles as done (see reservedReportNum below), so a failed /
  // empty run never advertises a number it didn't produce. Resolution for records
  // without it falls back to the posting-URL index (ADR-0018) — no longer the
  // primary path, since tracker merges land after the done event.
  reportNum?: string;
  // ADR-0089 跟进（展示侧）：服务端在派发时预占、随 POST /api/run 响应或池快照到达
  // 的独占号。它只是「本 run 名下的号」，done 之前不展示、不跳转——done 事件本身
  // 已经由诚实门确认 reports/{num}-*.md 落盘，那时才提升为 reportNum。
  reservedReportNum?: number;
  batchId?: string; // groups jobs fired together (e.g. "evaluate all Anthropic")
  /** The server-side run id (from /api/run's {runId}), when known. Joins the
   *  localStorage card to the server run ledger so /jobs can dedupe the two. */
  runId?: string;
  status: "running" | "queued" | "done" | "error";
  // 用户主动停止（不是失败）：status 仍是 error，以沿用 ADR-0061 的可重试判定；
  // 展示与状态列读作「已停止 · 用户中断」，托盘 / /jobs 行 / 详情页同口径。
  cancelledByUser?: boolean;
  // Set ONLY by the localStorage restore when it guess-marks a previously
  // "running" card as interrupted (ADR-0031): the marker lets the run-ledger
  // reconciliation tell a guess apart from a real SSE-delivered error and
  // upgrade it to the ledger's true terminal state.
  interruptedAt?: number;
  // For a server-sourced (pool) card: its pool id + whether it was queued, so the
  // dismiss action can route to the right cancel path (dequeue via API).
  active?: boolean;
  // 纯台账卡（ledgerRunsToCards 生成）：不是本地状态，不进 jobs state、
  // 不落盘；托盘凭这个标记不挂「✕ 忽略」这种对台账行无效的死按钮。
  ledgerOnly?: boolean;
  queuedPos?: number; // 1-based FIFO position while waiting for a pool slot
  // ADR-0042 决议 1：当前粗阶段（仅进行中任务有；终态清除）。
  phase?: JobPhase;
  // ADR-0042 决议 5：批量任务的逐项结论（item 事件累积）与计数行数据
  // （[i/n] status 事件）。serverBatchId 是服务端 open 事件下发的登记键，
  // 区别于本地分组的 batchId——凭它 GET /api/batch-items 可跨页签恢复清单。
  items?: JobItem[];
  batchPos?: { i: number; n: number };
  serverBatchId?: string;
  // ADR-0045 决议 2/6：批量选中总数。ledger-only 行从落盘记录带出（items 被
  // cap 截断时计数仍以此为准）；本地卡暂不填（batchPos.n 已承载同信息）。
  batchTotal?: number;
  // ADR-0061 任务重试：批量派发参数快照——整卡重跑时唯一可靠的取参来源
  // （items 只是结论清单、可能被 cap 截断，不能反推原始清单）。ADR-0095：批量
  // 评估重试会把它收窄成「本轮要跑的失败项子集」，成功项不在其中。
  urls?: string[];
  ns?: string[];
  // ADR-0095：本轮重试跳过、结论沿用上一轮的成功（或跳过）项键——子项清单
  // 据此标注「未重跑」，避免看起来像本轮刚跑完的。
  retryKept?: string[];
  // ADR-0061 任务重试：尝试次数（缺省 = 1）；重试时 +1，>1 时列表/详情展示。
  attempt?: number;
  // 「查看 CLI 会话」：本次 run 的 CLI 会话 id（服务端 init 帧捕获 / opencode
  // 反查，经 session 事件或台账行到达）。缺失 = 未记录（老任务、无会话恢复能力
  // 的引擎）——按钮不渲染，与「无数据不占位」同口径。
  sessionId?: string;
  steps: JobStep[];
  text: string;
  result?: JobResult;
  cost?: { tokens: number; usd?: number }; // per-run token cost (Claude result event) — local only
  startedAt: number;
  // 列表位置锚点：卡片首次进入列表时的排序时刻。重试会重置 startedAt（本轮执行
  // 起点变了），但列表仍按这个锚点排序——否则点重试后卡片立刻跳回列表顶部，
  // 用户正在看的那一行连同滚动位置一起消失。
  listAnchorAt?: number;
  // ADR-0044 诚实时间链：真实执行起点。本地单卡派发即 startedAt（含排队段），
  // 首次收到 `phase:running`（route 占槽后发出）时才落这个值；缺失 = 未经排队
  // 或早于该功能，展示回退 startedAt。池源卡片的 startedAt 本就是真实执行起点，
  // 不另设此字段。
  runningStartedAt?: number;
  // ADR-0044：池源卡片的入队时刻（`/api/active-runs` 的 enqueuedAt），详情页据
  // 此显示「排队于」并算出排队等待时长。仅进行中（池快照）卡片有。
  enqueuedAt?: number;
  endedAt?: number;
};

type StartOpts = { title: string; subtitle?: string; kind: string; input: string; page?: string; batchId?: string; urls?: string[]; ns?: string[]; reportNum?: string; cliId?: string; model?: string; accountId?: string; engines?: EvalEnginePick[]; engineOffset?: number };

// /api/runs/history 的台账行形状（服务端 run 账本，终态）。tolerant reader：
// 旧行可能缺字段（ADR-0043 前无 cliId/model，ADR-0045 前无 items/total）。
// /jobs 主列表与侧栏托盘共用 ledgerRunsToCards 这一份映射。
type RunLedgerRow = {
  id?: string;
  kind?: string;
  input?: string;
  title?: string;
  page?: string;
  status?: string;
  startedAt?: number;
  finishedAt?: number;
  msg?: string;
  cliId?: string;
  model?: string;
  engines?: EvalEnginePick[];
  items?: JobItem[];
  total?: number;
  parentId?: string;
  // ADR-0089：台账行显式携带的报告号（捕获值）；ledger-only 卡凭它跳报告。
  reportNum?: number | string;
  // 「查看 CLI 会话」：服务端 recordEnd 落盘的 CLI 会话 id；旧行无此字段。
  sessionId?: string;
};

type Ctx = {
  jobs: Job[];
  // 跨页签/扩展发起、本页签没有卡的终态任务（从服务端台账派生）——
  // /jobs 主列表与侧栏托盘都合并它，去重口径本地卡胜出。
  ledgerOnlyJobs: Job[];
  startJob: (opts: StartOpts) => string | null;
  retryJob: (job: Job, choice?: EvalEngineChoice | EvalEnginePick[], engineOffset?: number) => void;
  removeJob: (id: string) => void;
  cancelJob: (id: string) => void;
  clearFinished: () => void;
};

const JobsContext = createContext<Ctx | null>(null);
export function useJobs() {
  const c = useContext(JobsContext);
  if (!c) throw new Error("useJobs must be used within <JobsProvider>");
  return c;
}

const JOBS_KEY = "career-ops:jobs";

// ADR-0042 决议 3：步骤滚动窗口——内存保留最近 50 条，localStorage 持久化截断
// 最近 20 条。一个体检任务能发出上百次工具调用，无界增长会刷屏并撑爆存储。
const STEPS_CAP_MEMORY = 50;
const STEPS_CAP_PERSIST = 20;
const capSteps = (steps: JobStep[]): JobStep[] =>
  steps.length > STEPS_CAP_MEMORY ? steps.slice(-STEPS_CAP_MEMORY) : steps;

function parseVerdict(text: string): JobResult {
  const m = text.match(/VERDICT:\s*([\d.]+)\s*\/\s*5\s*[—:|-]+\s*(.+)/i);
  if (m) {
    const score = parseFloat(m[1]);
    return { score, summary: m[2].trim().replace(/\s+/g, " ").slice(0, 90), tone: scoreTone(`${score}`) };
  }
  const s = text.match(/\b([0-5](?:\.\d)?)\s*\/\s*5\b/);
  if (s) {
    const score = parseFloat(s[1]);
    return { score, summary: "", tone: scoreTone(`${score}`) };
  }
  return { score: null, summary: "", tone: "muted" };
}

// ADR-0043 / ADR-0061 修订 2 / ADR-0093 修订 2：派发引擎的唯一来源——服务端
// 镜像持有的 cliId + model（缺失才回退本地镜像 / 本机默认 CLI）。**新任务、整卡
// 重试、批量失败子项重试全部走这里**，一律取派发那一刻的最新设置：失败往往就是
// 因为那个模型不好用，重试必须能吃到用户刚改好的配置，而不是原样再失败一次。
// 多工具批量时调用方传入显式 engines 列表（每项自带模型），这里统一折成单元素数组。
async function resolveEngineFallback(): Promise<EvalEnginePick[]> {
  const engine = await resolveEngineConfig();
  return engine.cliId ? [{ cliId: engine.cliId, ...(engine.model ? { model: engine.model } : {}) }] : [];
}

/** 把重试入口传来的单选 / 多选覆盖值折成 startJob 的 opts 字段（ledger-only 卡重试用）。 */
function engineChoiceOpts(choice: EvalEngineChoice | EvalEnginePick[]): { cliId?: string; model?: string; accountId?: string; engines?: EvalEnginePick[] } {
  if (Array.isArray(choice)) return choice.length ? { engines: choice } : {};
  if (choice?.cliId)
    return {
      cliId: choice.cliId,
      model: choice.model,
      ...(choice.accountId ? { accountId: choice.accountId } : {}),
    };
  return {};
}

// Per-job accumulation for a single-run worker whose events arrive on the
// /api/events multiplexed channel (ADR-0020) — the old transport kept these as
// closure locals of the per-task stream reader.
type RunAcc = {
  opts: StartOpts;
  text: string;
  verdictLine: string; // latched separately so the 8000-char tail can't drop it
  doneTokens: number; // per-run token cost, forwarded on the done event (#6)
  doneCostUsd: number | null;
  steps: JobStep[];
  lastSeq: number; // bus replay dedup: skip events already applied before a reconnect
  serverFinishedAt?: number; // 批量终态事件携带的服务端结束时刻；卡片用它算时长，
                             // 不受页签休眠/断流污染前端墙钟（#885 卡 1h03m 实为 30m）。
};

export function JobsProvider({ children }: { children: React.ReactNode }) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [activeRuns, setActiveRuns] = useState<ActiveRunApi>({ running: [], queued: [] });
  const [ledgerRuns, setLedgerRuns] = useState<RunLedgerRow[]>([]); // 终态台账行（reconcile 轮询顺带刷新）
  const batchControllers = useRef(new Map<string, AbortController>()); // batch jobs only — they still hold their own NDJSON stream
  const runIds = useRef(new Map<string, string>()); // server runId -> local jobId (single-run workers, ADR-0020)
  const accs = useRef(new Map<string, RunAcc>());
  const removed = useRef(new Set<string>()); // cards removed before their POST /api/run even returned
  const jobsRef = useRef<Job[]>([]); // retryJob 读最新卡的镜像（回调闭包不追 jobs，避免 stale）
  const activeRunsRef = useRef<ActiveRunApi>({ running: [], queued: [] }); // stopJob 查池源排队卡（投影卡不在 jobs state）
  const channelCtl = useRef<AbortController | null>(null); // /api/events 当前连接（每次重连新建一个）
  const replayChannel = useRef<() => void>(() => {}); // abort 当前连接 → 重连循环服务端全量重放缓冲区
  const terminalRunIds = useRef(new Set<string>()); // 本页签已收到终态的 runId——轮询响应晚于 done 落地时防重建定局卡
  const seq = useRef(0);
  const loaded = useRef(false);
  const { t } = useI18n();

  // Poll the server-wide global concurrency-pool snapshot. Evaluations started
  // from the BOSS直聘 EXTENSION never touch this process's job-store, so this is
  // the only channel that surfaces them in the worker list; it also reports which
  // tasks are still QUEUED behind a full pool (so a worker shows 排队中, not a lie
  // that it's running). Cleaned up on unmount; entries vanish as the server
  // unregisters/settles them.
  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const res = await fetch("/api/active-runs");
        if (!res.ok) return;
        const data = (await res.json()) as ActiveRunApi;
        if (live) setActiveRuns({
          running: Array.isArray(data.running) ? data.running : [],
          queued: Array.isArray(data.queued) ? data.queued : [],
        });
      } catch {
        /* transient — leave the last good snapshot */
      }
    };
    poll();
    const timer = setInterval(poll, 3000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  // 池快照镜像：stopJob 需要判「这张 active- 投影卡是不是还在排队」。单独同步，
  // 不并进 persist effect——否则 3s 轮询会让 localStorage 每轮全量序列化一次。
  useEffect(() => {
    activeRunsRef.current = activeRuns;
  }, [activeRuns]);

  // 影子卡片接管（adopt）：别的页签/扩展发起、或本页签刷新后失配的单任务，
  // 以前只有轮询合成的「处理中」占位卡——/api/events 的帧按 run UUID 索引，
  // 而影子卡按 pool id 键控，两套 ID 之间没有连接。现在快照携带 runId，因
  // 此这里为它建一张真卡（id = adopt-<runId>，不落轮询投影）、登记映射、
  // 装好事件累加器，然后重连一次事件通道让服务端重放缓冲区——历史步骤
  // 从此回填（seq 去重保护既有卡）。选取规则与幂等守卫在 lib/job-adopt.mjs。
  useEffect(() => {
    const localActiveInputs = new Set<string>();
    for (const j of jobsRef.current) {
      if ((j.status === "running" || j.status === "queued") && j.input) localActiveInputs.add(j.input);
    }
    const adoptables = pickAdoptableRuns(activeRuns, {
      mappedRunIds: new Set(runIds.current.keys()),
      localActiveInputs,
      terminalRunIds: terminalRunIds.current,
    });
    let adopted = false;
    const now = Date.now();
    for (const a of adoptables) {
      const jobId = `${ADOPT_PREFIX}${a.runId}`;
      const kind = a.kind ?? "batch-evaluate"; // 快照没带 kind（旧服务端）时回退展示型默认值
      // ADR-0089 跟进（展示侧）：池快照带着服务端派发时预占的报告号，接管卡据它
      // 在 done 后直接显示/跳转，不再等 URL 索引（tracker 合并晚于 done 事件）。
      const subtitle = a.reportNum != null ? `#${a.reportNum}` : undefined;
      // 刷新后重新接管同一 run：先剔除同 id 旧卡、以及 restore 恢复出的同
      // runId 旧卡（interrupted 猜标牌），绝不让同一 run 在列表里出现两张。
      accs.current.set(jobId, { opts: { title: a.title, subtitle, kind, input: a.url, page: "/jobs" }, text: "", verdictLine: "", doneTokens: 0, doneCostUsd: null, steps: [], lastSeq: 0 });
      runIds.current.set(a.runId, jobId);
      const card: Job = {
        id: jobId,
        title: a.title,
        subtitle,
        page: "/jobs",
        input: a.url,
        kind,
        cliId: a.cliId,
        model: a.model,
        runId: a.runId,
        reservedReportNum: a.reportNum,
        status: a.status,
        active: true,
        queuedPos: a.queuedPos,
        steps: [{ kind: "status", label: a.status === "queued" ? t("jobs.queued") : t("jobs.working"), ts: now }],
        text: "",
        startedAt: a.startedAt,
        enqueuedAt: a.enqueuedAt,
      };
      setJobs((js) => [card, ...js.filter((j) => j.id !== jobId && j.runId !== a.runId)]);
      adopted = true;
    }
    // 快照同步：接管的排队卡获槽后翻成 running（handleEvent 的 phase 只更新
    // 徽章字段，不改 status；终态卡不回翻，避免 done 与快照的竞态覆盖结论）。
    const snapStatus = new Map<string, "running" | "queued">();
    for (const r of activeRuns.running) if (r.runId) snapStatus.set(r.runId, "running");
    for (const q of activeRuns.queued) if (q.runId) snapStatus.set(q.runId, "queued");
    // 终态守卫剪枝：run 已从池快照消失（settle 后被 unregister）时，它的
    // terminal 标记不再有意义——集合必须随快照有界，防长跑页面无限增长。
    for (const rid of terminalRunIds.current) if (!snapStatus.has(rid)) terminalRunIds.current.delete(rid);
    if (snapStatus.size) {
      setJobs((js) => {
        let changed = false;
        const next = js.map((j) => {
          if (!j.id.startsWith(ADOPT_PREFIX) || !j.runId) return j;
          if (j.status !== "running" && j.status !== "queued") return j;
          const s = snapStatus.get(j.runId);
          if (!s || s === j.status) return j;
          changed = true;
          return { ...j, status: s, queuedPos: s === "queued" ? j.queuedPos : undefined };
        });
        return changed ? next : js;
      });
    }
    if (adopted) replayChannel.current();
  }, [activeRuns, t]);

  // The ONE worker-event channel (ADR-0020): every single-run worker publishes
  // its tool/status/text/done/error events to /api/events tagged with its
  // runId, and this effect holds ONE connection for all of them (with
  // reconnect + buffer replay; per-event `seq` dedups the replay). Before
  // ADR-0020 each task held its own streaming response, and ~6 concurrent
  // tasks exhausted the browser's 6 sockets per HTTP/1.1 host — every click
  // on the page stalled until tasks finished.
  useEffect(() => {
    let live = true;
    // 连接级 controller 改为每次尝试新建：abort 当前连接后，下面的重连循环会
    // 重新建连，服务端对新连接全量重放所有在册 run 的缓冲区——接管卡凭这个
    // 回填历史步骤（既有卡靠 acc.lastSeq 去重，不会二次应用）。
    // replayRequested：接管触发的故意 abort 走 0 退避立即重连（回填不该等
    // 2s），只有意外断流才吃 2s 退避；标志在消费时复位。
    let replayRequested = false;
    replayChannel.current = () => {
      replayRequested = true;
      channelCtl.current?.abort();
    };

    const finishJob = (id: string, status: "done" | "error", lastLabel?: string) => {
      const acc = accs.current.get(id);
      if (!acc) return;
      const result = status === "done" ? parseVerdict(acc.verdictLine || acc.text) : undefined;
      const cost = status === "done" && acc.doneTokens > 0 ? { tokens: acc.doneTokens, usd: acc.doneCostUsd ?? undefined } : undefined;
      setJobs((js) =>
        js.map((j) =>
          j.id === id
            ? {
                ...j,
                status,
                phase: undefined,
                result,
                cost,
                endedAt: Date.now(),
                // ADR-0089 跟进（展示侧）：本 run 的预占号在 done 时才落为卡片的
                // 报告号——done 由服务端诚实门在 reports/{num}-*.md 落盘后发出，
                // 所以这不是猜测。失败/空跑卡走不到这里，号已在服务端退回。
                reportNum:
                  status === "done" && j.reservedReportNum != null ? String(j.reservedReportNum) : j.reportNum,
                // 用户停止的终态已由 stopJob 写过「用户中断」行；服务端随后到达的
                // error 事件（msg 常为 cancelled by user）不得再覆盖成一条失败行。
                steps:
                  status === "error" && j.cancelledByUser
                    ? j.steps
                    : lastLabel
                      ? capSteps([...j.steps, { kind: "status", label: lastLabel, ts: Date.now() }])
                      : j.steps,
              }
            : j,
        ),
      );
      // persist a readable log file so the CLI/assistant can read past runs
      if (status === "done") {
        // 接管卡不另落一条历史：服务端 run 台账已记了这个 run（recordEnd +
        // ADR-0047 步骤折叠），发起页签也会各自 save——再写就是同一 run 双份。
        if (!id.startsWith(ADOPT_PREFIX)) {
          fetch("/api/runs/save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id, title: acc.opts.title, subtitle: acc.opts.subtitle, page: acc.opts.page, input: acc.opts.input, result, cost, steps: acc.steps, output: acc.text }),
          }).catch(() => {});
        }
        // Tell server-snapshot surfaces (Today, pipeline) to refetch — the
        // worker just wrote a real tracker row / report they don't yet see.
        if (typeof window !== "undefined" && ["evaluate", "pdf", "batch-evaluate", "checkup"].includes(acc.opts.kind)) {
          window.dispatchEvent(new CustomEvent("co-job-done", { detail: { kind: acc.opts.kind, input: acc.opts.input } }));
        }
      }
      accs.current.delete(id);
      for (const [runId, jid] of runIds.current) {
        if (jid !== id) continue;
        runIds.current.delete(runId);
        // 记住本页签已见终态的 runId：轮询响应可能晚于这个 done 事件落地，
        // adopt 选取凭它跳过，绝不把定局卡重建成「处理中」抹掉结论。
        terminalRunIds.current.add(runId);
      }
    };

    const handleEvent = (jobId: string, ev: { type: string; [key: string]: unknown }) => {
      const acc = accs.current.get(jobId);
      if (!acc) return;
      // Replay dedup: after a channel reconnect /api/events replays each run's
      // buffer — skip anything this job already applied.
      if (typeof ev.seq === "number") {
        if (ev.seq <= acc.lastSeq) return;
        acc.lastSeq = ev.seq;
      }
      if (ev.type === "tool") {
        const name = ev.name as string;
        const detail = typeof ev.detail === "string" && ev.detail ? ev.detail : undefined;
        // ADR-0042 决议 2：assistant 完整块的 detail 并进已有的同名步骤行
        // （content_block_start 已建行），而非追加一条——一次工具调用一行。
        let merged = false;
        if (detail) {
          for (let i = acc.steps.length - 1; i >= 0; i--) {
            if (acc.steps[i].kind === "tool" && acc.steps[i].label === name) {
              acc.steps[i] = { ...acc.steps[i], label: `${name}: ${detail}` };
              merged = true;
              break;
            }
          }
        }
        if (!merged) acc.steps.push({ kind: "tool", label: name, ts: Date.now() });
        if (acc.steps.length > STEPS_CAP_MEMORY) acc.steps.splice(0, acc.steps.length - STEPS_CAP_MEMORY);
        setJobs((js) =>
          js.map((j) => {
            if (j.id !== jobId) return j;
            if (merged) {
              const steps = j.steps.slice();
              for (let i = steps.length - 1; i >= 0; i--) {
                if (steps[i].kind === "tool" && steps[i].label === name) {
                  steps[i] = { ...steps[i], label: `${name}: ${detail}` };
                  break;
                }
              }
              return { ...j, steps };
            }
            return { ...j, steps: capSteps([...j.steps, { kind: "tool", label: name, ts: Date.now() }]) };
          }),
        );
      } else if (ev.type === "status") {
        const label = ev.label as string;
        // ADR-0042 决议 1：阶段事件更新徽章字段，不入步骤流。finalizing 可带
        // kind-tail 后缀（render/persist），解析只取主段。
        if (typeof label === "string" && label.startsWith("phase:")) {
          const phase = label.slice("phase:".length).split(":")[0];
          if (phase === "queued" || phase === "running" || phase === "finalizing") {
          // ADR-0044: the first time a local card reaches its running phase (the
          // route emits `phase:running` only after the pool granted a slot), latch
          // the real execution start once. A card that never queued keeps this
          // undefined and its display falls back to startedAt (dispatch time).
          setJobs((js) =>
            js.map((j) =>
              j.id === jobId
                ? phase === "running" && j.runningStartedAt == null
                  ? { ...j, phase, runningStartedAt: Date.now() }
                  : { ...j, phase }
                : j,
            ),
          );
          return;
        }
        }
        acc.steps.push({ kind: "status", label, ts: Date.now() });
        if (acc.steps.length > STEPS_CAP_MEMORY) acc.steps.splice(0, acc.steps.length - STEPS_CAP_MEMORY);
        setJobs((js) => js.map((j) => (j.id === jobId ? { ...j, steps: capSteps([...j.steps, { kind: "status", label, ts: Date.now() }]) } : j)));
      } else if (ev.type === "text") {
        const full = acc.text + (ev.text as string);
        const vm = full.match(/VERDICT:[^\n]*/i);
        if (vm) acc.verdictLine = vm[0];
        acc.text = full.slice(-8000);
        const tail = acc.text;
        setJobs((js) => js.map((j) => (j.id === jobId ? { ...j, text: tail } : j)));
      } else if (ev.type === "session") {
        // 「查看 CLI 会话」：服务端 init 帧捕获（claude/qoder-cn）或 opencode 终态
        // 反查后补发。只写卡片的 sessionId 字段，不入步骤流、不触发状态变化；
        // 重放去重由 seq 保证，重复到达同值幂等。
        const sid = typeof ev.sessionId === "string" ? ev.sessionId : "";
        if (sid) {
          setJobs((js) => js.map((j) => (j.id === jobId && j.sessionId !== sid ? { ...j, sessionId: sid } : j)));
        }
      } else if (ev.type === "done") {
        if (typeof ev.tokens === "number") acc.doneTokens = ev.tokens;
        if (typeof ev.costUsd === "number") acc.doneCostUsd = ev.costUsd;
        // 接管卡（招聘站扩展发起的单次评估）运行期间标题只有 URL 或雇主名：报告落盘后
        // 服务端随 done 发来「公司 · 岗位」，就地升级，列表不必等刷新。/jobs 列表与
        // 侧栏托盘吃同一个 Job，两处一起变。本地派发卡有自己的标题，不动。
        if (typeof ev.title === "string" && ev.title && jobId.startsWith(ADOPT_PREFIX)) {
          const title = ev.title;
          setJobs((js) => js.map((j) => (j.id === jobId ? { ...j, title } : j)));
        }
        finishJob(jobId, "done", t("jobs.stepDone"));
      } else if (ev.type === "error") {
        finishJob(jobId, "error", (ev.msg as string) || t("jobs.stepError"));
      }
      // keepalive / unknown event types: ignored.
    };

    const connect = async () => {
      // Reconnect loop: on a dropped channel, re-subscribe (the server replays
      // live runs' buffers so no worker output is lost across the gap).
      for (;;) {
        if (!live) return;
        try {
          const ctl = new AbortController();
          channelCtl.current = ctl;
          const res = await fetch("/api/events", { signal: ctl.signal, cache: "no-store" });
          if (!res.ok || !res.body) throw new Error(`events channel unavailable (${res.status})`);
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf("\n")) !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              try {
                // 线协议（ADR-0020，见 api/events/route.ts）：每帧 = {runId, ev}，
                // 事件本体在 frame.ev 里。此前这里按扁平帧读（frame.type/label/…），
                // 单任务事件自 ADR-0020 起就从未到达过 job-store——卡片全靠
                // ADR-0031 对账治愈（30–45s 滞后），详情页则永远黑盒（2026-09-18
                // 诊断：web/qa-events-channel.mjs 服务端 90 工具帧 vs 客户端 0 步骤）。
                // 通道级心跳（无 runId）保持扁平检查。
                const frame = JSON.parse(line) as {
                  runId?: string;
                  ev?: { type: string; [key: string]: unknown };
                  type?: string;
                  [key: string]: unknown;
                };
                if (frame.type === "keepalive") continue;
                // 用户层数据变更（ADR-0101）：无 runId 的通道级帧。这条单连接由
                // job-store 持有，所以转发也在这里做——转成窗口事件交给
                // DataFreshnessBridge 防抖后 router.refresh()，job-store 不关心
                // 数据本身。放在 `!frame.runId` 之前，否则会被下一行直接丢掉。
                if (frame.type === "data-changed") {
                  window.dispatchEvent(
                    new CustomEvent("co-data-changed", { detail: { scope: frame.scope } }),
                  );
                  continue;
                }
                if (!frame.runId) continue;
                const jobId = runIds.current.get(frame.runId);
                if (!jobId) continue; // another tab's / extension's run — surfaced via the active-runs poll instead
                if (!frame.ev) continue;
                handleEvent(jobId, frame.ev);
              } catch {
                /* skip malformed frame */
              }
            }
          }
        } catch {
          /* dropped — fall through to the backoff */
        }
        if (!live) return;
        const wait = replayRequested ? 0 : 2000;
        replayRequested = false;
        await new Promise((r) => setTimeout(r, wait));
      }
    };
    connect();
    return () => {
      live = false;
      channelCtl.current?.abort();
      replayChannel.current = () => {};
    };
    // finishJob/handleEvent close over `t` (stable per locale) and refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Merge server pool entries into the visible job list.
  //
  //   * source "batch" (in-app batch + BOSS extension) becomes its own ephemeral
  //     worker card — each batch URL is a separate worker, queued or running.
  //   * source "run" (single-card evaluate/pdf) is started by THIS process's
  //     job-store, so it already has a local card; we DO NOT add a duplicate, we
  //     only OVERTIDE that card to "排队中" while the pool reports it queued.
  //
  // Cards are keyed by a stable `active-{id}` id (NOT the URL, which could
  // collide with an in-app job's input); active cards are never persisted.
  const queuePosByRunInput = new Map<string, number>();
  for (const q of activeRuns.queued) if (q.source === "run") queuePosByRunInput.set(q.url, q.position);
  const activeCards: Job[] = [
    ...activeRuns.running
      .filter((r) => !(r.source === "run" && jobs.some((j) => j.input === r.url)))
      .map((r): Job => ({
        id: `active-${r.id}`,
        title: r.title,
        subtitle: r.reportNum != null ? `#${r.reportNum}` : undefined,
        page: "/jobs",
        input: r.url,
        kind: "batch-evaluate",
        cliId: r.cliId,
        model: r.model,
        status: "running",
        active: true,
        steps: [{ kind: "status", label: t("jobs.working"), ts: r.startedAt }],
        text: "",
        startedAt: r.startedAt,
        // ADR-0044: a running pool card's startedAt IS the real execution start
        // (post-ticket-01); carry its enqueue time so the detail page can show the
        // 「排队于」 segment and the queue-wait gap.
        enqueuedAt: r.enqueuedAt,
      })),
    ...activeRuns.queued
      .filter((q) => !(q.source === "run" && jobs.some((j) => j.input === q.url)))
      .map((q): Job => ({
        id: `active-${q.id}`,
        title: q.title,
        subtitle: q.reportNum != null ? `#${q.reportNum}` : undefined,
        page: "/jobs",
        input: q.url,
        kind: "batch-evaluate",
        cliId: q.cliId,
        model: q.model,
        status: "queued",
        active: true,
        queuedPos: q.position,
        steps: [{ kind: "status", label: t("jobs.queued"), ts: q.enqueuedAt }],
        text: "",
        startedAt: q.enqueuedAt,
        enqueuedAt: q.enqueuedAt,
      })),
  ];
  // Local single-run jobs flip to 排队中 when the pool reports them queued
  // (their events keep flowing on the channel in the background, ADR-0020).
  const localDisplay = jobs.map((j) => {
    const pos = j.input ? queuePosByRunInput.get(j.input) : undefined;
    return pos != null ? { ...j, status: "queued" as const, queuedPos: pos } : j;
  });
  const visibleJobs: Job[] = [...activeCards, ...localDisplay];

  // 纯台账卡：去重口径与 /jobs 主列表同一份（ledgerRunsToCards 内部走
  // ledgerOnlyRuns，本地卡凭 runId/serverBatchId 胜出）。派生而非入 jobs
  // state：不落盘、不被 clearFinished 假删，刷新后凭台账重拉重建。
  const ledgerOnlyJobs = ledgerRunsToCards(visibleJobs, ledgerRuns, t) as Job[];

  // restore history
  useEffect(() => {
    try {
      const raw = localStorage.getItem(JOBS_KEY);
      const arr = raw ? JSON.parse(raw) : null;
      if (Array.isArray(arr)) {
        // anything left "running" from a previous session is stale → mark interrupted.
        // The interruptedAt marker keeps this a GUESS (ADR-0031): the run-ledger
        // reconciliation below can still upgrade such cards to the ledger's real
        // terminal state, which a plain "error" status would block forever.
        setJobs(arr.map((j: Job) => (j.status === "running" ? { ...j, status: "error", interruptedAt: Date.now(), steps: [...(j.steps || []), { kind: "status", label: t("jobs.stepInterrupted"), ts: Date.now() }] } : j)));
      }
    } catch {
      /* ignore */
    }
    loaded.current = true;
  }, []);

  // Zombie-card reconciliation (ADR-0031): a card whose /api/events terminal
  // event was missed (tab sleep / dropped connection — or the channel dropped
  // right at settle, where the reconnect replay no longer covers a settled
  // run, #73) stays "running" forever, and /jobs's "card wins" merge then
  // shadows the server ledger's real outcome. Poll the TERMINATED-run ledger
  // at low frequency and let reconcileJobsWithLedger cure stale cards once
  // their ledger record is older than the grace window. No co-job-done /
  // runs/save side effects here: a reconciled card has no trustworthy local
  // accumulation.
  useEffect(() => {
    const reconcile = async () => {
      try {
        const res = await fetch("/api/runs/history", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { runs?: unknown[] };
        const runs = Array.isArray(data.runs) ? data.runs : [];
        // 台账行顺带存下来：托盘要合并 ledger-only 终态卡（跨页签/扩展发起
        // 的任务在本页签没有卡）。15s 节奏对展示端足够，不另开轮询。
        // 台账是追加式（新终态行只出现在头部）：长度 + 首行 id 未变即无增量，
        // 保持旧引用——稳态下不每 15s 惊动整个 Context 消费方重渲染（与下面
        // 「无 heal 就返回原 js」的既有口径同构）。
        setLedgerRuns((prev) =>
          prev.length === runs.length && prev[0]?.id === (runs[0] as RunLedgerRow | undefined)?.id ? prev : (runs as RunLedgerRow[]),
        );
        setJobs((js) => {
          const r = reconcileJobsWithLedger(js, runs as never[], {
            now: Date.now(),
            graceMs: 30000, // the live SSE path delivers within ~1s of settle — never races this
            doneLabel: t("jobs.stepDone"),
            errorLabel: t("jobs.stepError"),
          });
          let next = r.healed.length ? r.jobs : js;
          // 「查看 CLI 会话」兜底：本地卡若从未收到 session 事件（页签重载、断流、
          // opencode 终态后补发落在 acc 清理之后），台账行带 sessionId 就补上——
          // 缺 sessionId 的终态卡不显示按钮，宁可这里多补一次也不漏。
          const sidByRunId = new Map<string, string>();
          for (const row of runs as RunLedgerRow[]) {
            if (row?.id && typeof row.sessionId === "string" && row.sessionId) sidByRunId.set(row.id, row.sessionId);
          }
          if (sidByRunId.size > 0) {
            let sidChanged = false;
            next = next.map((j) => {
              if (j.sessionId || !j.runId) return j;
              const sid = sidByRunId.get(j.runId);
              if (!sid) return j;
              sidChanged = true;
              return { ...j, sessionId: sid };
            });
            if (sidChanged) return next;
          }
          return next; // no heal → no re-render
        });
      } catch {
        /* transient — the next tick retries */
      }
    };
    reconcile();
    const timer = setInterval(reconcile, 15000);
    return () => clearInterval(timer);
    // reconcile closes over refs and `t` (stable per locale) only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // persist
  useEffect(() => {
    jobsRef.current = jobs; // ADR-0061：retryJob 凭镜像找卡，不走闭包里的旧 state

    if (!loaded.current) return;
    try {
      // ADR-0042 决议 3：持久化时步骤截断到最近 20 条，防 localStorage 膨胀。
      // 接管卡不落盘：active 卡永不持久化是既有不变量（「inferred card」投影
      // 刷新后由快照 + 重放重建），落盘只会留下幽灵 error 卡污染下次启动。
      localStorage.setItem(
        JOBS_KEY,
        JSON.stringify(
          jobs.filter((j) => !j.id.startsWith(ADOPT_PREFIX)).slice(0, 40).map((j) => ({ ...j, steps: j.steps.slice(-STEPS_CAP_PERSIST) })),
        ),
      );
    } catch {
      /* quota */
    }
  }, [jobs]);

  const patch = useCallback((id: string, fn: (j: Job) => Job) => {
    setJobs((js) => js.map((j) => (j.id === id ? fn(j) : j)));
  }, []);

  // ADR-0061 任务重试：startJob 与 retryJob 共用的派发体——卡片就绪后按
  // urls/ns 二分（单任务 POST /api/run，批量 POST batch-* 端点 + NDJSON 流），
  // 事件接线与抽取前逐行保真；服务端零改动。engine 是本次实际派发的引擎，
  // 两处调用方都来自 resolveEngineFallback（派发那一刻的最新设置）。
  // 卡片上的 cliId/model 只记录「上一轮尝试请求了什么」，由下面的 patch 在
  // 本次真正派发前改写成本次的值。
  const dispatchJob = useCallback(
    (id: string, opts: StartOpts, engines: EvalEnginePick[], engineOffset = 0) => {
      if (!opts.urls && !opts.ns) {
        // Single-run worker (evaluate/pdf/fix-portal): POST returns {runId}
        // immediately (ADR-0020) and the worker's events arrive on the shared
        // /api/events channel — this tab holds NO per-task connection.
        (async () => {
          // 单任务：多张卡一起重试时按累计顺位轮流取一个工具（与批量分配同一套规则）。
          const engine = engineForIndex(engines, 0, engineOffset) ?? engines[0] ?? {};
          const { cliId, model, accountId } = engine;
          if (!cliId) {
            patch(id, (j) => ({
              ...j,
              status: "error",
              endedAt: Date.now(),
              steps: [...j.steps, { kind: "status", label: t("jobs.stepNoCli"), ts: Date.now() }],
            }));
            return;
          }
          // ADR-0043 运行引擎：把「派发给」的引擎记在卡片上——就是下面送进
          // /api/run 的同一对值，不另取一份、不回读「当前使用」。
          patch(id, (j) => ({ ...j, cliId, model, engines: undefined }));
          accs.current.set(id, { opts, text: "", verdictLine: "", doneTokens: 0, doneCostUsd: null, steps: [], lastSeq: 0 });
          try {
            const res = await fetch("/api/run", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                kind: opts.kind,
                input: opts.input,
                cliId,
                model,
                ...(accountId ? { accountId } : {}),
              }),
            });
            if (!res.ok) {
              const e = await res.json().catch(() => ({}));
              const reason =
                e.code === "bsk-unavailable" ? t("jobs.bskUnavailable") : e.error || t("jobs.stepFailedToStart");
              accs.current.delete(id);
              patch(id, (j) => ({
                ...j,
                status: "error",
                endedAt: Date.now(),
                steps: [...j.steps, { kind: "status", label: reason, ts: Date.now() }],
              }));
              return;
            }
            const { runId, error, title, reportNum } = (await res.json()) as {
              runId?: string;
              error?: string;
              title?: string;
              // ADR-0089 跟进：服务端派发时预占的独占报告号（仅 evaluate 有）。
              reportNum?: number;
            };
            if (!runId) {
              accs.current.delete(id);
              patch(id, (j) => ({
                ...j,
                status: "error",
                endedAt: Date.now(),
                steps: [...j.steps, { kind: "status", label: error || t("jobs.stepFailedToStart"), ts: Date.now() }],
              }));
              return;
            }
            if (removed.current.has(id)) {
              // The card was dismissed while the POST was in flight — cancel the
              // just-registered run instead of letting it work headless unowned.
              fetch("/api/run/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId }) }).catch(() => {});
              accs.current.delete(id);
              return;
            }
            runIds.current.set(runId, id);
            // Persist the runId onto the card so /jobs can dedupe this card
            // against the server run ledger (same run, one history row).
            // ADR-0089 跟进：预占号同批落卡（done 时才提升为 reportNum）。
            patch(id, (j) => ({
              ...j,
              runId,
              reservedReportNum: typeof reportNum === "number" ? reportNum : j.reservedReportNum,
            }));
            // 派发标签（「公司 · 岗位」，/api/run 从 pipeline/tracker 行诚实解析）：
            // 就地升级「评估 · 粘贴的链接」这类通用标题，评估中就能看出在评谁；
            // 拼不出时 undefined，保留原兜底形状（不编造）。副标题与标题里的岗位
            // 重复（探索卡的 role 副标题）时去掉，一行里岗位不出现两遍。
            if (typeof title === "string" && title) {
              patch(id, (j) => ({
                ...j,
                title,
                subtitle: j.subtitle && title.endsWith(` · ${j.subtitle}`) ? undefined : j.subtitle,
              }));
            }
            // Events (including the tail of anything published between the
            // server registering the run and this map write) are recovered by
            // the channel's buffer replay; `seq` dedup keeps it exactly-once.
          } catch {
            accs.current.delete(id);
            patch(id, (j) => ({
              ...j,
              status: "error",
              endedAt: Date.now(),
              steps: [...j.steps, { kind: "status", label: t("jobs.stepConnectionError"), ts: Date.now() }],
            }));
          }
        })();
        return;
      }

      // Batch mode goes to the dedicated batch endpoints — one
      // bounded-concurrency run for all items instead of N single agent runs
      // (batch-evaluate for URLs; batch-checkup for selected tracker rows,
      // ADR-0041). It STILL streams NDJSON on its own response (the BOSS直聘
      // extension parses the evaluate endpoint too, and one batch = one held
      // connection, well inside the 6-socket budget).
      const isCheckupBatch = (opts.ns?.length ?? 0) > 0;
      const batchEndpoint = isCheckupBatch ? "/api/batch-checkup" : "/api/batch-evaluate";
      const acc: RunAcc = { opts, text: "", verdictLine: "", doneTokens: 0, doneCostUsd: null, steps: [], lastSeq: 0 };
      accs.current.set(id, acc);
      // AbortController so a batch card can be truly cancelled (the stream's
      // server-side cancel() terminates the whole batch run).
      const controller = new AbortController();
      batchControllers.current.set(id, controller);

      (async () => {
        // 第 1 项分到的工具作为本卡的主引擎；多工具时其余组合记在 engines（卡片引擎行）。
        const first = engineForIndex(engines, 0, engineOffset) ?? engines[0];
        if (!first?.cliId) {
          accs.current.delete(id);
          patch(id, (j) => ({
            ...j,
            status: "error",
            endedAt: Date.now(),
            steps: [...j.steps, { kind: "status", label: t("jobs.stepNoCli"), ts: Date.now() }],
          }));
          return;
        }
        const cliId = first.cliId;
        const model = first.model;
        const accountId = first.accountId;
        const itemCount = (opts.urls ?? opts.ns ?? []).length;
        const effective = assignedEngines(itemCount, engines, engineOffset);
        // ADR-0043 运行引擎：与送进批量路由的同一套值（批量卡片也在 /jobs 上）。
        patch(id, (j) => ({ ...j, cliId, model, engines: effective.length > 1 ? effective : undefined }));
        // 多工具：发完整 engines + engineOffset 让服务端按同一顺位逐项分配；
        // 单工具仍发旧的 {cliId, model}，扩展/旧服务端契约不变（accountId 仅 CodeBuddy 多账号带）。
        const engineBody =
          engines.length > 1
            ? {
                engines: engines.map((e) => ({
                  cliId: e.cliId,
                  ...(e.model ? { model: e.model } : {}),
                  ...(e.accountId ? { accountId: e.accountId } : {}),
                })),
                engineOffset,
              }
            : { cliId, model, ...(accountId ? { accountId } : {}) };
        const finish = (status: "done" | "error", lastLabel?: string) => {
        const result = status === "done" ? parseVerdict(acc.verdictLine || acc.text) : undefined;
        const cost = status === "done" && acc.doneTokens > 0 ? { tokens: acc.doneTokens, usd: acc.doneCostUsd ?? undefined } : undefined;
        patch(id, (j) => ({
          ...j,
          status,
          phase: undefined, // 终态清除阶段（ADR-0042 决议 1）
          result,
          cost,
          endedAt: acc.serverFinishedAt ?? Date.now(),
          // 用户停止：保留 stopJob 写下的「用户中断」行，不被流里的失败文案覆盖。
          steps:
            status === "error" && j.cancelledByUser
              ? j.steps
              : lastLabel
                ? capSteps([...j.steps, { kind: "status", label: lastLabel, ts: Date.now() }])
                : j.steps,
        }));
          if (status === "done") {
            fetch("/api/runs/save", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ id, title: opts.title, subtitle: opts.subtitle, page: opts.page, input: opts.input, result, cost, steps: acc.steps, output: acc.text }),
            }).catch(() => {});
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("co-job-done", { detail: { kind: opts.kind, input: opts.input } }));
            }
          }
          accs.current.delete(id);
        };

        try {
          const res = await fetch(batchEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(isCheckupBatch ? { ns: opts.ns, ...engineBody } : { urls: opts.urls, ...engineBody }),
            signal: controller.signal,
          });
          if (!res.ok || !res.body) {
            const e = await res.json().catch(() => ({}));
            finish(
              "error",
              e.code === "bsk-unavailable" ? t("jobs.bskUnavailable") : e.error || t("jobs.stepFailedToStart"),
            );
            return;
          }
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf("\n")) !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              try {
                const ev = JSON.parse(line);
                if (ev.type === "open") {
                  // ADR-0042 决议 6：服务端逐项登记键——详情页凭它跨页签恢复清单。
                  patch(id, (j) => ({ ...j, serverBatchId: typeof ev.batchId === "string" ? ev.batchId : undefined }));
                } else if (ev.type === "item-running") {
                  // ADR-0049：worker spawn 即时宣告，建立 reportNum→key 映射并创建占位 item。
                  // 服务端随事件带来的派发标签（「公司 · 岗位」）优先——运行中逐项行
                  // 不再是裸 URL；旧服务端无 label 时回退 URL。
                  const rNum = typeof ev.reportNum === "number" ? ev.reportNum : 0;
                  const itemUrl = typeof ev.url === "string" ? ev.url : "";
                  const itemLabel0 = typeof ev.label === "string" && ev.label ? ev.label : itemUrl;
                  const runCliId = typeof ev.cliId === "string" && ev.cliId ? ev.cliId : undefined;
                  const runModel = typeof ev.model === "string" && ev.model ? ev.model : undefined;
                  patch(id, (j) => ({
                    ...j,
                    items: [
                      ...(j.items ?? []).filter((it) => it.key !== itemUrl),
                      {
                        key: itemUrl,
                        label: itemLabel0,
                        ok: false,
                        reportNum: rNum,
                        steps: [],
                        ...(runCliId ? { cliId: runCliId } : {}),
                        ...(runModel ? { model: runModel } : {}),
                        ts: Date.now(),
                      },
                    ].slice(-100),
                  }));
                } else if (ev.type === "tool") {
                  // ADR-0049：带 itemKey 的 tool 事件路由到对应 item 的 steps；无 itemKey 则走批量级步骤流（旧行为）。
                  if (typeof ev.itemKey === "number") {
                    const name = String(ev.name ?? "");
                    const detail = typeof ev.detail === "string" && ev.detail ? String(ev.detail).slice(0, 80) : undefined;
                    patch(id, (j) => ({
                      ...j,
                      items: (j.items ?? []).map((it) => {
                        if (it.reportNum !== ev.itemKey) return it;
                        const prev = it.steps ?? [];
                        // detail 事件就地并入最近同名裸行（与 buildRunLedgerSteps 同口径）。
                        if (detail) {
                          for (let si = prev.length - 1; si >= 0; si--) {
                            if (prev[si].kind === "tool" && prev[si].label === name) {
                              const next = prev.slice();
                              next[si] = { ...next[si], label: `${name}: ${detail}` };
                              return { ...it, steps: next };
                            }
                          }
                        }
                        const label = detail ? `${name}: ${detail}` : name;
                        return { ...it, steps: [...prev, { kind: "tool" as const, label, ts: Date.now() }].slice(-50) };
                      }),
                    }));
                  } else {
                    acc.steps.push({ kind: "tool", label: ev.name, ts: Date.now() });
                    if (acc.steps.length > STEPS_CAP_MEMORY) acc.steps.splice(0, acc.steps.length - STEPS_CAP_MEMORY);
                    patch(id, (j) => ({ ...j, steps: capSteps([...j.steps, { kind: "tool", label: ev.name, ts: Date.now() }]) }));
                  }
                } else if (ev.type === "status") {
                  // ADR-0042 决议 5：[i/n] 计数行入 batchPos（徽章用），原行仍进步骤流。
                  const m = typeof ev.label === "string" ? ev.label.match(/^\[(\d+)\/(\d+)\]/) : null;
                  if (m) {
                    const bp = { i: parseInt(m[1], 10), n: parseInt(m[2], 10) };
                    patch(id, (j) => ({ ...j, batchPos: bp }));
                  }
                  acc.steps.push({ kind: "status", label: ev.label, ts: Date.now() });
                  if (acc.steps.length > STEPS_CAP_MEMORY) acc.steps.splice(0, acc.steps.length - STEPS_CAP_MEMORY);
                  patch(id, (j) => ({ ...j, steps: capSteps([...j.steps, { kind: "status", label: ev.label, ts: Date.now() }]) }));
                } else if (ev.type === "item") {
                  // 逐项成败（batch-checkup，ADR-0041 决议 6/7）：一个 item 事件 =
                  // 一家公司的验收结论，直接进卡片步骤流。标记用语言中立符号；
                  // reason 是服务端产出的数据（同 batch-evaluate 的 text 行）。
                  const isCheckup = typeof ev.n === "string" || typeof ev.n === "number";
                  const reason = typeof ev.reason === "string" ? ev.reason : undefined;
                  // ADR-0046：子项起止时刻（服务端仅对成功项下发），卡片据此算时长。
                  const itemStartedAt = typeof ev.startedAt === "number" ? ev.startedAt : undefined;
                  const itemFinishedAt = typeof ev.finishedAt === "number" ? ev.finishedAt : undefined;
                  const itemCliId = typeof ev.cliId === "string" && ev.cliId ? ev.cliId : undefined;
                  const itemModel = typeof ev.model === "string" && ev.model ? ev.model : undefined;
                  const engineFields = {
                    ...(itemCliId ? { cliId: itemCliId } : {}),
                    ...(itemModel ? { model: itemModel } : {}),
                  };
                  const jobItem: JobItem = isCheckup
                    ? { key: String(ev.n), label: `#${ev.n} ${ev.company ?? ""}`.trim(), ok: !!ev.ok, skipped: reason?.startsWith("skipped-running"), star: typeof ev.star === "number" ? ev.star : null, startedAt: itemStartedAt, finishedAt: itemFinishedAt, reason, ...engineFields, ts: Date.now() }
                    : { key: String(ev.url ?? ""), label: String(ev.url ?? ""), ok: !!ev.ok, score: typeof ev.score === "number" ? ev.score : null, reportNum: typeof ev.reportNum === "number" ? ev.reportNum : undefined, startedAt: itemStartedAt, finishedAt: itemFinishedAt, reason, ...engineFields, ts: Date.now() };
                  // 标记用语言中立符号；批量评估（url 形）此前渲染成
                  // "#undefined"——改用 jobItem.label 统一两种形状。
                  const itemLabel = jobItem.ok
                    ? `\u2705 ${jobItem.label}${jobItem.star != null ? ` \u2605${jobItem.star}/5` : ""}${jobItem.score != null ? ` ${jobItem.score}/5` : ""}`
                    : `${jobItem.skipped ? "\u23F8" : "\u26A0\uFE0F"} ${jobItem.label}${reason ? ` — ${reason}` : ""}`;
                  acc.steps.push({ kind: "status", label: itemLabel, ts: Date.now() });
                  if (acc.steps.length > STEPS_CAP_MEMORY) acc.steps.splice(0, acc.steps.length - STEPS_CAP_MEMORY);
                  patch(id, (j) => ({
                    ...j,
                    // ADR-0042 决议 5：结构化逐项清单（详情页渲染）；按 key 幂等。
                    // ADR-0049：保留 item-running 占位时累积的 steps。
                    items: [...(j.items ?? []).filter((it) => {
                      if (it.key !== jobItem.key) return true;
                      // 同 key 的旧行是 item-running 占位——把它的 steps 带入最终结果。
                      if (it.steps?.length && !jobItem.steps) jobItem.steps = it.steps;
                      return false;
                    }), jobItem].slice(-100),
                    steps: capSteps([...j.steps, { kind: "status", label: itemLabel, ts: Date.now() }]),
                  }));
                } else if (ev.type === "text") {
                  const full = acc.text + ev.text;
                  const vm = full.match(/VERDICT:[^\n]*/i);
                  if (vm) acc.verdictLine = vm[0];
                  acc.text = full.slice(-8000);
                  const tail = acc.text;
                  patch(id, (j) => ({ ...j, text: tail }));
                } else if (ev.type === "done") {
                  if (typeof ev.tokens === "number") acc.doneTokens = ev.tokens;
                  if (typeof ev.costUsd === "number") acc.doneCostUsd = ev.costUsd;
                  // 批量服务端墙钟终点（batchCheckupFinalEvent 透传）：卡片用它算时长。
                  if (typeof ev.finishedAt === "number") acc.serverFinishedAt = ev.finishedAt;
                } else if (ev.type === "error") {
                  if (typeof ev.finishedAt === "number") acc.serverFinishedAt = ev.finishedAt;
                  finish("error", ev.msg || t("jobs.stepError"));
                  return;
                }
              } catch {
                /* skip */
              }
            }
          }
          finish("done", t("jobs.stepDone"));
        } catch (e) {
          // 用户停止批量：controller.abort() 断开流后这里收到 AbortError。卡片不再
          // 被移除（stopJob 已落「用户中断」），补一次终态收尾即可——label 用停止
          // 文案，finish 会因 cancelledByUser 保留已有步骤行。
          if ((e as Error)?.name === "AbortError") {
            finish("error", t("jobs.stoppedByUser"));
            return;
          }
          finish("error", t("jobs.stepConnectionError"));
        }
      })();

    },
    [patch, t],
  );

  // 新任务派发：建卡（含批量参数快照）→ 解析当前设置引擎 → 交给共享派发体。
  const startJob = useCallback(
    (opts: StartOpts): string | null => {
      const id = `job-${Date.now()}-${seq.current++}`;
      const job: Job = {
        id,
        title: opts.title,
        subtitle: opts.subtitle,
        page: opts.page,
        input: opts.input,
        kind: opts.kind,
        reportNum: opts.reportNum,
        batchId: opts.batchId,
        // ADR-0061 任务重试：批量派发参数随卡落 localStorage——整卡重跑时
        // 原样取用；单任务卡为 undefined（凭 kind+input 即可重发）。
        urls: opts.urls,
        ns: opts.ns,
        status: "running",
        steps: [{ kind: "status", label: t("jobs.stepStarting"), ts: Date.now() }],
        text: "",
        startedAt: Date.now(),
      };
      setJobs((js) => [job, ...js]);
      removed.current.delete(id);
      (async () => {
        // ADR-0093 修订 2：批量失败子项重试不再沿用父批量的引擎快照——与整卡
        // 重试同口径，取派发这一刻的最新模型配置（原因通常就是旧模型跑不动）。
        // 入口的「可选工具」是本次派发的显式覆盖（单工具 cliId/model 或多工具
        // engines 列表），只影响这一次，不写配置页的「当前使用」；没传就仍走共享
        // 的 server-first 解析。
        const engines = opts.engines?.length
          ? opts.engines
          : opts.cliId
            ? [
                {
                  cliId: opts.cliId,
                  ...(opts.model ? { model: opts.model } : {}),
                  ...(opts.accountId ? { accountId: opts.accountId } : {}),
                },
              ]
            : await resolveEngineFallback();
        dispatchJob(id, opts, engines, opts.engineOffset ?? 0);
      })();
      return id;
    },
    [dispatchJob, t],
  );

  // ADR-0061 决议 1/3/4 + 修订 1/2：手动重试。本地 error 卡原卡复用（attempt+1、
  // 时间线追加「第 N 次尝试」分隔行、运行态清空），引擎**取重试这一刻的最新设置**
  // （修订 2 推翻决议 5 的卡上快照）。ledger-only 卡（扩展/CLI/别的页签发起，本浏览器
  // 无本地卡）不在 store jobs 里、无法原卡复用：按卡上 kind+input 种子一张全新本地卡
  // 走 startJob 同一条派发路径（新 runId、attempt 从 1 起，引擎同样取最新设置）。
  const retryJob = useCallback(
    (job: Job, choice?: EvalEngineChoice | EvalEnginePick[], engineOffset = 0) => {
      if (!canRetryJob(job)) return;
      const local = jobsRef.current.find((j) => j.id === job.id);
      if (!local) {
        // 修订 1：ledger-only 单次卡——种子全新本地卡（批量 ledger-only 无 urls/ns，
        // canRetryJob 已拦，走不到这里）。
        const seedChoice = engineChoiceOpts(choice ?? null);
        // engineOffset 必须透传：全部/批量重试多张 ledger-only 卡时，累计顺位决定
        // 每张卡轮到的工具；丢了它每张卡都只拿到 engines[0]，所选工具形同没选。
        startJob({ title: job.title, subtitle: job.subtitle, kind: job.kind!, input: job.input!, page: job.page, ...seedChoice, engineOffset });
        return;
      }
      const n = nextAttempt(local);
      // ADR-0095：批量评估只重跑失败/无结论项（已成功项跳过，不重复烧 token）；
      // 非 scoped（checkup 批量、无 items 的旧卡）仍是整批重跑。重置后的卡就是
      // 本轮的真实派发参数——直接用它下发，不另算一份。
      const reset = resetJobForRetry(local, {
        now: Date.now(),
        separatorLabel: t("jobs.retryAttemptSeparator", { n }),
        retry: batchRetryPlan(local),
      }) as Job;
      patch(local.id, () => reset);
      (async () => {
        // 重试入口的覆盖值：单工具 {cliId, model}（单条菜单）或多工具数组（批量
        // 菜单），都没选就取重试这一刻的最新设置。多张卡一起重试时 engineOffset
        // 让后一张卡接着前一张的顺位继续轮流分配，整批任务才是真正平均分给各工具。
        const engines = Array.isArray(choice)
          ? choice.length > 0
            ? choice
            : await resolveEngineFallback()
          : choice?.cliId
            ? [
                {
                  cliId: choice.cliId,
                  ...(choice.model ? { model: choice.model } : {}),
                  ...(choice.accountId ? { accountId: choice.accountId } : {}),
                },
              ]
            : await resolveEngineFallback();
        dispatchJob(
          local.id,
          {
            title: reset.title,
            subtitle: reset.subtitle,
            kind: reset.kind!,
            input: reset.input!,
            page: reset.page,
            batchId: reset.batchId,
            reportNum: reset.reportNum,
            urls: reset.urls,
            ns: reset.ns,
          },
          engines,
          engineOffset,
        );
      })();
    },
    [dispatchJob, patch, startJob, t],
  );

  // 移除（提示性动作）：把卡片从列表拿掉；若卡片还在跑，顺手取消对端执行。
  // 运行中的卡不再提供这个入口（UI 只给「停止」），保留此路径给终态卡。
  const removeJob = useCallback((id: string) => {
    removed.current.add(id);
    // Batch job → abort its NDJSON stream (the server-side stream cancel
    // terminates the whole batch run).
    batchControllers.current.get(id)?.abort();
    batchControllers.current.delete(id);
    // Single-run job (ADR-0020) → explicit cancel by runId: queued runs are
    // dequeued before spawning, running ones get their CLI tree terminated.
    for (const [runId, jid] of runIds.current) {
      if (jid !== id) continue;
      runIds.current.delete(runId);
      fetch("/api/run/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId }),
      }).catch(() => {});
    }
    accs.current.delete(id);
    setJobs((js) => js.filter((j) => j.id !== id));
    // Server-sourced (pool) card → dequeue on the server by its pool id; the
    // next poll then no longer reports it (a running batch worker is left to the
    // batch's own whole-stream cancel, matching the existing running-cancel path).
    if (id.startsWith("active-")) {
      const poolId = id.slice("active-".length);
      fetch("/api/active-runs/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: poolId }),
      }).catch(() => {});
      setActiveRuns((s) => ({
        running: s.running.filter((r) => r.id !== poolId),
        queued: s.queued.filter((q) => q.id !== poolId),
      }));
    }
  }, []);

  // 停止（破坏性动作）：中断执行但保留卡片，落「已停止 · 用户中断」终态。
  // 该终态仍是 status=error，沿用 ADR-0061 的可重试判定（单条 kind+input、
  // 批量 urls/ns 都在卡上），所以停止后同一张卡可以直接重试。
  const stopJob = useCallback((id: string) => {
    // 池源投影卡不在 jobs state（只在 visibleJobs 里），按池快照单独判定：只有
    // 排队项可停（running 批量没有服务端句柄，UI 也不渲染入口）。它的派发参数
    // 不在本页签，无法固化成可重试的本地卡，出队后随投影自然消失。
    if (id.startsWith("active-")) {
      const poolId = id.slice("active-".length);
      if (!activeRunsRef.current.queued.some((q) => q.id === poolId)) return;
      fetch("/api/active-runs/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: poolId }),
      }).catch(() => {});
      setActiveRuns((s) => ({
        running: s.running.filter((r) => r.id !== poolId),
        queued: s.queued.filter((q) => q.id !== poolId),
      }));
      return;
    }

    const job = jobsRef.current.find((j) => j.id === id);
    if (!canStopJob(job)) return;

    const now = Date.now();
    patch(id, (j) => ({
      ...j,
      status: "error",
      cancelledByUser: true,
      phase: undefined,
      queuedPos: undefined,
      endedAt: now,
      steps: capSteps([...j.steps, { kind: "status", label: t("jobs.stoppedByUser"), ts: now }]),
    }));

    // 批量：abort 本页签持有的 NDJSON 流 → 服务端流的 cancel() 终止整批。
    const controller = batchControllers.current.get(id);
    if (controller) {
      batchControllers.current.delete(id);
      controller.abort();
      return;
    }

    // 单条（本地卡 / adopt 卡）：runId → /api/run/cancel（排队中出队，运行中杀
    // CLI 进程树）。映射保留到终态事件到达，finishJob 还要凭它找卡片；
    // terminalRunIds 防轮询把收尾中的 run 重建回「处理中」。
    for (const [runId, jid] of runIds.current) {
      if (jid !== id) continue;
      terminalRunIds.current.add(runId);
      fetch("/api/run/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId }),
      }).catch(() => {});
      return;
    }

    // POST /api/run 尚未返回 runId：登记 removed，派发拿到 runId 后立即取消。
    removed.current.add(id);
  }, [patch, t]);

  // 兼容旧名：cancelJob 的语义已从「移除卡片」改为「停止任务」。
  const cancelJob = stopJob;

  const clearFinished = useCallback(() => setJobs((js) => js.filter((j) => j.status === "running" || j.status === "queued")), []);

  return <JobsContext.Provider value={{ jobs: visibleJobs, ledgerOnlyJobs, startJob, retryJob, removeJob, cancelJob, clearFinished }}>{children}</JobsContext.Provider>;
}
