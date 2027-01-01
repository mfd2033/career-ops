"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Check, AlertTriangle, Loader2, Trash2, Clock, ChevronRight, Square } from "lucide-react";
import { useJobs } from "@/components/jobs/job-store";
import type { EvalEngineChoice, EvalEnginePick } from "@/components/eval-engine-menu";
import { pillTone } from "@/components/jobs/worker-pills";
import { useI18n } from "@/lib/i18n/context";
import { cn } from "@/lib/cn";
import { fmtDuration } from "@/lib/format";
import { fmtStartedAt } from "@/lib/started-at.mjs";
import { doneDurationSeconds, useJobTiming } from "@/lib/eval-duration-client";
import { ReportNumLink } from "@/components/report-num-link";
import { CheckupReportChip } from "@/components/checkup-report-chip";
import { useCheckupReport } from "@/lib/checkup-report-client";
import { formatRunEngines } from "@/lib/cli-labels.mjs";
import { batchSummary } from "@/lib/batch-summary.mjs";
import { mergeBatchItems, shouldPollBatch } from "@/lib/batch-live.mjs";
import { BatchItemList } from "@/components/jobs/batch-item-list";
import { BatchRetryBar } from "@/components/jobs/batch-retry-bar";
import { WorkerAllActionButtons } from "@/components/jobs/worker-all-actions";
import { WorkerBatchConfirmDialog, type WorkerBatchConfirmRequest } from "@/components/jobs/worker-batch-confirm-dialog";
import { WorkerEtaSummary } from "@/components/jobs/worker-eta";
import { RetryJobButton } from "@/components/jobs/retry-job-button";
import { StopJobButton } from "@/components/jobs/stop-job-button";
import { RemoveJobButton } from "@/components/jobs/remove-job-button";
import { CliSessionButton } from "@/components/jobs/cli-session-button";
import { PostingLinkButton } from "@/components/jobs/posting-link-button";
import { jobPostingUrl } from "@/lib/job-posting-url.mjs";
import { canRetryJob, retryItemCount } from "@/lib/job-retry.mjs";
import { canStopJob, isStopped, jobStatusLabelKey } from "@/lib/job-stop.mjs";
import { actionableJobIds, filterJobsByBucket, jobFilterCounts, mergeWorkerList, retryableJobIds, shiftRangeIds, stoppableJobIds } from "@/lib/jobs-filter.mjs";
import type { Job, JobItem } from "@/components/jobs/job-store";

/** ADR-0103 筛选段：顺序即分段控件顺序（修订 4：运行中 / 排队中拆开）。 */
type FilterBucket = "all" | "running" | "queued" | "failed" | "done";

const FILTER_ORDER: FilterBucket[] = ["all", "running", "queued", "failed", "done"];

/** 段名 -> i18n 键（五段各有自己的名字，不拼接）。 */
const FILTER_LABEL_KEY: Record<FilterBucket, string> = {
  all: "jobs.filterAll",
  running: "jobs.filterRunning",
  queued: "jobs.filterQueued",
  failed: "jobs.filterFailed",
  done: "jobs.filterDone",
};

const TONE_CHIP = {
  good: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  warn: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  bad: "bg-red-500/15 text-red-700 dark:text-red-400",
  muted: "bg-surface-hover text-muted",
} as const;


export default function JobsHistory() {
  const { jobs, ledgerOnlyJobs, clearFinished, retryJob, cancelJob } = useJobs();
  const { t } = useI18n();
  // ADR-0103：筛选与选择是页面本地状态，不写 URL——列表是实时投影，刷新后卡片
  // 集合本身就会变，写进 URL 只会让刷新后的视图与页面内容脱节。
  // 例外（只读）：支持 ?filter=<bucket> 一次性直达（一键评估弹窗「查看失败详情」
  // 跳失败页签等外部入口）；页面自身从不改写 URL，刷新后回到默认「全部」。
  const [bucket, setBucket] = useState<FilterBucket>("all");
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get("filter");
    if (raw && (FILTER_ORDER as string[]).includes(raw)) setBucket(raw as FilterBucket);
  }, []);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Shift 连选的锚点 = 上一次点的卡（ADR-0103 修订 1）。与选择集同生共死：
  // 切筛选、清除选择、派发后都清掉，不留一个指向旧视图的锚点。
  const [anchorId, setAnchorId] = useState<string | null>(null);
  // 上一次批量动作的条数与类型（一次性回执）；切换筛选或手动勾选即清空。
  const [receipt, setReceipt] = useState<{ kind: "stop" | "retry"; n: number } | null>(null);
  // 筛选行右侧「全部停止 / 全部重试」的待确认类型（ADR-0103 修订 6）；null = 无弹窗。
  const [allRequestKind, setAllRequestKind] = useState<"stop" | "retry" | null>(null);
  const [allChoice, setAllChoice] = useState<EvalEngineChoice | EvalEnginePick[]>(null);

  // Server run ledger (ADR-0027 follow-up): terminated runs dispatched outside
  // this browser (API, script, another tab) exist only in the server ledger.
  // 映射与去重已抽到 job-store 的 ledgerOnlyJobs（托盘与主列表吃同一份，
  // 本地卡凭 runId/serverBatchId 胜出），这里只剩合并排序。
  // 排序用 listAnchorAt（首次进入列表的时刻）而非 startedAt：重试会刷新
  // startedAt，若照它排序，点一下重试卡片就跳回列表顶部，滚动位置看着像被
  // 拉走。锚点让重试卡留在当前行，滚动条不动。
  // 合并排序后先剔掉「已被后续尝试覆盖」的旧失败卡（ADR-0103 修订 2），再按职位
  // 链接去重（修订 3）；两步与侧栏托盘共用 `mergeWorkerList`，页内计数、筛选视图
  // 与侧栏「全部」按钮读同一份结果。计数与列表都读这一份，五段仍然互斥完备。
  const merged = useMemo(
    () => mergeWorkerList(jobs, ledgerOnlyJobs) as Job[],
    [jobs, ledgerOnlyJobs],
  );
  // 五段计数与列表共用同一份合并结果，页头总数与分段计数不会各说各话。
  const counts = useMemo(() => jobFilterCounts(merged), [merged]);
  const visible = useMemo(() => filterJobsByBucket(merged, bucket) as Job[], [merged, bucket]);

  // 切筛选即清空选择与回执：选择集只活在一个视图里，避免出现「选中的卡在当前
  // 视图外」这种需要额外文案解释的中间态（ADR-0103 决策 2）。点当前段是空操作，
  // 不顺手把已勾选清掉。
  const switchBucket = (next: FilterBucket) => {
    if (next === bucket) return;
    setBucket(next);
    setSelected(new Set());
    setAnchorId(null);
    setReceipt(null);
    setAllRequestKind(null);
    setAllChoice(null);
  };

  const toggleRow = (id: string, shiftKey: boolean) => {
    setReceipt(null);
    // Shift：把「锚点 → 这一张」整段并入选择，只加不减（Shift 的语义是扩展
    // 选择，按着 Shift 连点两张时不该有任何一张被取消）。没有可用锚点时退化
    // 成单点选中，也不走 toggle。
    const range = shiftKey ? shiftRangeIds(visible, anchorId, id) : null;
    setSelected((prev) => {
      const next = new Set(prev);
      if (range) {
        for (const rangeId of range) next.add(rangeId);
        return next;
      }
      if (shiftKey) {
        next.add(id);
        return next;
      }
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setAnchorId(id);
  };

  // 「全选可操作」不动锚点（ADR-0103 修订 1 / 修订 5）：范围 = 当前视图内
  // 可停止与可重试的并集（与行复选框同源），它是一次视图级操作，不是某张卡
  // 的点击，不该改写下一次 Shift 的起点。
  const selectAllActionable = (checked: boolean) => {
    setReceipt(null);
    setSelected(checked ? new Set(actionableJobIds(visible)) : new Set());
  };

  // 批量重试 = 逐张复用 retryJob（原卡复用、ADR-0095 scoped 计划、引擎取派发
  // 这一刻的最新设置）。不合并成一张新批量卡：原卡才是失败证据的载体。
  const retrySelected = (ids: string[], choice: EvalEngineChoice | EvalEnginePick[] = null) => {
    const byId = new Map(visible.map((job) => [job.id, job]));
    const targets = ids.map((id) => byId.get(id)).filter((job): job is Job => !!job && canRetryJob(job));
    // 多张卡一起重试时，后一张卡接着前一张的累计项数继续轮流分配工具——
    // 整批任务才真正平均分给所选工具（与菜单/确认弹窗的分配预览同一口径）。
    let engineOffset = 0;
    for (const job of targets) {
      retryJob(job, choice, engineOffset);
      engineOffset += retryItemCount(job);
    }
    setSelected(new Set());
    setAnchorId(null);
    setReceipt({ kind: "retry", n: targets.length });
  };

  // 批量停止 = 逐张复用 cancelJob（修订 5）：排队中的池源卡从并发池出队，本地
  // 卡/批量卡中止进程树或 NDJSON 流，卡片一律落「已停止」保留在列表里可重试。
  // 父级再按当前视图核一遍 canStopJob，防止确认弹窗打开期间卡已自行终结。
  const stopSelected = (jobsToStop: Job[]) => {
    const byId = new Map(visible.map((job) => [job.id, job]));
    const targets = jobsToStop.map((job) => byId.get(job.id)).filter((job): job is Job => !!job && canStopJob(job));
    for (const job of targets) cancelJob(job.id);
    setSelected(new Set());
    setAnchorId(null);
    setReceipt({ kind: "stop", n: targets.length });
  };

  // 筛选行右侧「全部停止 / 全部重试」（ADR-0103 修订 6）：作用域 = 当前筛选视图，
  // 与「全选可操作」同口径。确认时再按当前 visible 取一次目标（与所选动作同口径，
  // 防止弹窗打开期间卡片自行终结），逐张复用既定派发 / 停止路径。
  const stopAllVisible = () => {
    const byId = new Map(visible.map((job) => [job.id, job]));
    stopSelected(
      stoppableJobIds(visible)
        .map((id) => byId.get(id))
        .filter((job): job is Job => !!job),
    );
  };
  const retryAllVisible = (choice: EvalEngineChoice | EvalEnginePick[] = null) => retrySelected(retryableJobIds(visible), choice);
  const confirmAll = () => {
    const kind = allRequestKind;
    const choice = allChoice;
    setAllRequestKind(null);
    setAllChoice(null);
    if (kind === "stop") stopAllVisible();
    else if (kind === "retry") retryAllVisible(choice);
  };
  const allConfirmRequest: WorkerBatchConfirmRequest | null = allRequestKind
    ? {
        kind: allRequestKind,
        scope: "all",
        targets: allRequestKind === "stop" ? visible.filter(canStopJob) : visible.filter(canRetryJob),
        engines: allRequestKind === "retry" && Array.isArray(allChoice) ? allChoice : undefined,
      }
    : null;

  return (
    <div className="mx-auto max-w-4xl px-6 py-10">
      <div className="flex items-end justify-between">
        <div>
          <h1 className="font-display text-2xl tracking-tight text-landing">{t("jobs.workers")}</h1>
          <p className="mt-1 text-sm text-muted">
            {t("jobs.historyIntro")}<span className="tabular-nums">{merged.length}</span>{t("jobs.total")}
          </p>
          <WorkerEtaSummary jobs={merged} variant="page" />
        </div>
        {merged.some((j) => j.status !== "running" && j.status !== "queued") && (
          <button
            onClick={clearFinished}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-xs text-muted transition-colors hover:bg-surface-hover hover:text-foreground"
          >
            <Trash2 className="size-3.5" /> {t("jobs.clearFinished")}
          </button>
        )}
      </div>

      {merged.length === 0 ? (
        <div className="mt-8 rounded-2xl border border-dashed border-border bg-surface/30 px-6 py-12 text-center text-sm text-muted">
          {t("jobs.empty")}
        </div>
      ) : (
        <>
          {/* 分段筛选（ADR-0103 修订 4）：单层五段、互斥且完备，每段带计数。
              修订 6：右侧放当前视图的「全部停止 / 全部重试」，与下方所选动作分开。 */}
          <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
            <div
              role="group"
              aria-label={t("jobs.filterAria")}
              className="inline-flex flex-wrap gap-1 rounded-lg border border-border bg-surface p-1"
            >
              {FILTER_ORDER.map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={() => switchBucket(b)}
                  aria-pressed={bucket === b}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors",
                    bucket === b
                      ? "bg-brand-soft font-semibold text-brand-text"
                      : "text-muted hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  {t(FILTER_LABEL_KEY[b])}
                  <span className={cn("font-medium tabular-nums", bucket === b ? "text-brand-text" : "text-faint")}>
                    {counts[b]}
                  </span>
                </button>
              ))}
            </div>
            <WorkerAllActionButtons
              jobs={visible}
              variant="page"
              onRequest={(request) => {
                setAllRequestKind(request.kind);
                setAllChoice(request.choice ?? null);
              }}
            />
          </div>

          {/* 批量条常显（未勾选是常态）：可勾选集合 = 当前视图内可停止或可重试的卡。 */}
          <BatchRetryBar
            viewJobs={visible}
            selected={selected}
            onSelectAll={selectAllActionable}
            onClearSelection={() => {
              setSelected(new Set());
              setAnchorId(null);
              setReceipt(null);
            }}
            onRetry={retrySelected}
            onStop={stopSelected}
            receipt={receipt}
            onDismissReceipt={() => setReceipt(null)}
          />

          {visible.length === 0 ? (
            // 筛选空态与「还没有工作器」是两件事：前者是筛没了，后者是从没跑过。
            <div className="mt-6 rounded-2xl border border-dashed border-border bg-surface/30 px-6 py-12 text-center text-sm text-muted">
              <p>{t("jobs.filterEmpty")}</p>
              <button
                type="button"
                onClick={() => switchBucket("all")}
                className="mt-3 cursor-pointer text-xs text-brand-text underline-offset-2 hover:underline"
              >
                {t("jobs.filterEmptyBack", { n: counts.all })}
              </button>
            </div>
          ) : (
            <ul className="mt-6 divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface/40">
              {visible.map((j) => (
                <JobsRow
                  key={j.id}
                  job={j}
                  selectable={canRetryJob(j) || canStopJob(j)}
                  checked={selected.has(j.id)}
                  onToggleSelect={(shiftKey) => toggleRow(j.id, shiftKey)}
                />
              ))}
            </ul>
          )}
        </>
      )}

      <WorkerBatchConfirmDialog
        request={allConfirmRequest}
        onCancel={() => {
          setAllRequestKind(null);
          setAllChoice(null);
        }}
        onConfirm={confirmAll}
      />
    </div>
  );
}

// One history row as its own component: the 评估用时 + report-number resolution
// needs hooks (useJobTiming), which can't be called inside the map callback.
function JobsRow({
  job: j,
  selectable,
  checked,
  onToggleSelect,
}: {
  job: Job;
  /** ADR-0103 修订 5：可停止（进行中）或可重试（失败）的卡给复选框；其余行留空槽保持列宽对齐。 */
  selectable: boolean;
  checked: boolean;
  /** shiftKey 为真时整段连选（ADR-0103 修订 1），由行内复选框的点击事件给出。 */
  onToggleSelect: (shiftKey: boolean) => void;
}) {
  const { t } = useI18n();
  const tone = pillTone(j);
  // 用户停止是主动终态：状态列读「已停止」，图标用中性方块而非红色失败三角。
  const stopped = isStopped(j);
  const { reportNum, entry } = useJobTiming(j);
  // 体检行：报告是独立的 HTML（/api/checkup-report），不是 #N 的评估报告页。
  const checkupReport = useCheckupReport(j);
  const secs = j.status === "done" ? doneDurationSeconds(entry, j) : null;
  // The pool cards carry "#N" as their subtitle — the report number now lives in
  // its own column, so a bare "#N" subtitle is suppressed instead of duplicated.
  const subtitleIsNum = !!j.subtitle && /^#\d+$/.test(j.subtitle);
  // ADR-0043 运行引擎：列表里缺失不占位（详情页才写「未记录」）。
  const engine = formatRunEngines(j.engines, j.cliId, j.model);
  const engineText = engine ? t("jobs.runEngine", { engine }) : null;
  // ADR-0044 始于：优先真实执行起点（本地卡排队后落的 runningStartedAt），
  // 否则回退 startedAt；ledger-only 行的 startedAt 来自服务端台账。缺失不占位。
  // 排队态尚无执行起点，改说「排队于」（与内联卡/详情页同口径），不谎称「始于」。
  const isQueued = j.status === "queued";
  const startedClock = isQueued ? null : fmtStartedAt(j.runningStartedAt ?? j.startedAt);
  const queuedClock = isQueued ? fmtStartedAt(j.enqueuedAt ?? j.startedAt) : null;
  // ADR-0045 决议 1/7/9：批量行可展开逐项清单——有 items 才有箭头（无数据不
  // 回填、不伪造），默认折叠；chevron 只切换展开态，行其余区域仍迚详情页。
  const isBatch = j.kind === "batch-evaluate" || j.kind === "batch-checkup";
  const isRunning = j.status === "running";
  const [batchOpen, setBatchOpen] = useState(false);
  // ADR-0045 决议 8：运行中批量展开时每 3s 轮询服务端登记表（与详情页同一
  // `/api/batch-items` 通道）；折叠/终态不拉，卸载与折叠都清定时器。瞬时失败
  // 静默等下个 tick（与详情页容错同口径，不闪错误态）。
  const [serverItems, setServerItems] = useState<JobItem[]>([]);
  // 待办 #14 防御性清理：serverBatchId 变化（防未来一键多批/卡片复用）时清空
  // 上一批的登记表快照，避免 mergeBatchItems 把旧批 items 并进新批展示。仅键控
  // 于 batchId 本身——运行态/折叠切换不触发，保持「终态已拉条目不回退不闪空」
  // 的既定口径；已空时原引用返回让 React bail-out，mount 不产生多余重渲染。
  useEffect(() => {
    setServerItems((prev) => (prev.length > 0 ? [] : prev));
  }, [j.serverBatchId]);
  useEffect(() => {
    if (!shouldPollBatch({ open: batchOpen, running: isBatch && isRunning, serverBatchId: j.serverBatchId })) return;
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch(`/api/batch-items?batchId=${encodeURIComponent(j.serverBatchId!)}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { items?: JobItem[] };
        if (alive && Array.isArray(data.items)) setServerItems(data.items);
      } catch {
        /* transient — next tick retries */
      }
    };
    poll();
    const timer = setInterval(poll, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [batchOpen, isBatch, isRunning, j.serverBatchId]);
  // 实时清单 = 登记表快照 ∪ 本地流累积（同键本地胜出）；折叠摘要也从此现算，
  // 运行中与终态同口径。run 终结后定时器停、已拉到的条目不回退不闪空。
  const batchItems = isBatch ? mergeBatchItems(serverItems, j.items) : [];
  const summary = isBatch ? batchSummary(batchItems, j.batchTotal) : null;
  // 箭头只在有数据时给（无数据不回填不伪造）；运行中的批量哪怕首项未出也
  // 允许展开——空态占位正是实时点亮的入口。
  const expandable = isBatch && (!!summary?.hasItems || (isRunning && !!j.serverBatchId));
  // 职位原帖：单任务卡的 input 就是招聘站 URL；批量是多行清单、pdf 是报告号、
  // fix-portal 是公司名，jobPostingUrl 一律给 null，按钮自守卫不渲染。
  const postingUrl = jobPostingUrl(j.input);
  return (
    <li>
      <div className="flex items-stretch">
        {/* ADR-0103 选择列：可停止或可重试的卡才有复选框，其余行留同宽空槽——
            不给按不动的控件画一个框。复选框是 Link 的兄弟节点，勾选不会触发导航。 */}
        <span className="flex w-7 shrink-0 items-center justify-center">
          {selectable && (
            <input
              type="checkbox"
              checked={checked}
              // Shift 连选（ADR-0103 修订 1）：ChangeEvent 自身不带 shiftKey，而
              // React 对复选框的 change 由原生 click 合成，nativeEvent 就是那次
              // 点击的 MouseEvent；取不到即按普通点击处理（退化单点）。
              onChange={(e) => onToggleSelect((e.nativeEvent as MouseEvent).shiftKey === true)}
              aria-label={t("jobs.batchSelectRow", { title: j.title })}
              className="size-4 cursor-pointer rounded border-border accent-brand"
            />
          )}
        </span>
        {expandable && (
          <button
            type="button"
            onClick={() => setBatchOpen((o) => !o)}
            aria-expanded={batchOpen}
            title={batchOpen ? t("jobs.batchCollapse") : t("jobs.batchExpand")}
            aria-label={batchOpen ? t("jobs.batchCollapse") : t("jobs.batchExpand")}
            className="flex items-center px-1.5 text-faint transition-colors hover:text-foreground"
          >
            <ChevronRight className={cn("size-3.5 transition-transform", batchOpen && "rotate-90")} />
          </button>
        )}
      <Link href={`/jobs/${j.id}`} className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-hover">
        <span className="hidden shrink-0 text-xs capitalize text-faint sm:block">{t(jobStatusLabelKey(j))}</span>
        {j.status === "queued" && j.queuedPos != null && (
          <span className="shrink-0 text-xs tabular-nums text-faint">#{j.queuedPos}</span>
        )}
        {j.attempt != null && j.attempt > 1 && (
          // ADR-0061 决议 3：attempt 徽章——第 2 次起才占位，done/error 都显示。
          <span className="shrink-0 text-xs text-faint">{t("jobs.retryAttempt", { n: j.attempt })}</span>
        )}
        {j.status === "queued" ? (
          <Clock className="size-4 shrink-0 text-zinc-400" />
        ) : j.status === "running" ? (
          <Loader2 className="size-4 shrink-0 animate-spin text-brand" />
        ) : stopped ? (
          <Square className="size-4 shrink-0 fill-current text-zinc-400" />
        ) : j.status === "error" ? (
          <AlertTriangle className="size-4 shrink-0 text-red-400" />
        ) : (
          <Check className="size-4 shrink-0 text-emerald-500" />
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{j.title}</div>
          {summary?.hasItems ? (
            // ADR-0045 决议 9：折叠态也一眼看到批量结果计数（溢出截断时 n 以 total 为准）。
            <div className="truncate text-xs text-muted">{t("jobs.batchCounters", { n: summary.n, ok: summary.ok, failed: summary.failed })}</div>
          ) : (
            !subtitleIsNum &&
            (j.subtitle || j.result?.summary) && (
              <div className="truncate text-xs text-muted">{j.result?.summary || j.subtitle}</div>
            )
          )}
          {engineText && (
            <div className="truncate text-[11px] text-faint" title={`${engineText} — ${t("jobs.runEngineHint")}`}>
              {engineText}
            </div>
          )}
        </div>
        {queuedClock && (
          <span className="hidden shrink-0 items-center gap-1 text-xs tabular-nums text-faint sm:flex" title={t("jobs.queuedAt", { time: queuedClock })}>
            {t("jobs.queuedAt", { time: queuedClock })}
          </span>
        )}
        {startedClock && (
          <span className="hidden shrink-0 items-center gap-1 text-xs tabular-nums text-faint sm:flex" title={t("jobs.startedAt", { time: startedClock })}>
            {t("jobs.startedAt", { time: startedClock })}
          </span>
        )}
        {secs != null && (
          <span className="hidden shrink-0 items-center gap-1 text-xs tabular-nums text-faint sm:flex" title={t("jobs.evalDuration")}>
            <Clock className="size-3" /> {fmtDuration(secs)}
          </span>
        )}
        {/* 报告号独立成列（原先是标题旁的附属 span）：移动端也保留——它是这一行
            的关键标识，短且不参与标题 truncate。 */}
        {checkupReport ? (
          <CheckupReportChip n={checkupReport.num} href={checkupReport.href} className="text-xs" />
        ) : (
          reportNum && <ReportNumLink n={reportNum} className="text-xs" />
        )}
        {j.result?.score != null && (
          <span className={cn("shrink-0 rounded-md px-1.5 py-0.5 text-xs font-semibold tabular-nums", TONE_CHIP[tone])}>
            {j.result.score}/5
          </span>
        )}
        <span className="hidden shrink-0 text-xs capitalize text-faint sm:block">{t(jobStatusLabelKey(j))}</span>
      </Link>
      {/* 「打开职位原帖」「查看 CLI 会话」与停止/重试/移除同为 Link 的行外兄弟节点
          （同一不劫持行点击的模式）；各按钮按自己的口径自守卫，不通过时渲染
          null，无数据不占位。进行中给「停止」，终态给「重试 + 移除」——两种语义
          不再挤在同一个 ✕ 上。 */}
      <PostingLinkButton url={postingUrl} className="shrink-0 self-center" />
      <CliSessionButton job={j} className="shrink-0 self-center" />
      <StopJobButton job={j} className="shrink-0 self-center" />
      <RetryJobButton job={j} className="shrink-0 self-center" />
      <RemoveJobButton job={j} className="mr-2 shrink-0 self-center" />
      </div>
      {expandable && batchOpen && (
        <div className="px-4 pb-4 pl-9">
          {batchItems.length > 0 ? (
            <BatchItemList
              items={batchItems}
              batchId={j.serverBatchId || j.runId}
              cliId={j.cliId}
              model={j.model}
              parentTerminal={j.status === "error" || j.status === "done"}
              retryKept={j.retryKept}
            />
          ) : (
            <p className="mt-2 text-xs text-muted">{t("jobs.batchWaiting")}</p>
          )}
        </div>
      )}
    </li>
  );
}
