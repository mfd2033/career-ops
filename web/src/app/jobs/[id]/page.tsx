"use client";

import { useEffect, useState, use } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Loader2 } from "lucide-react";
import { useJobs, type Job, type JobItem } from "@/components/jobs/job-store";
import { useI18n } from "@/lib/i18n/context";
import { useJobTiming } from "@/lib/eval-duration-client";
import { useCheckupReport } from "@/lib/checkup-report-client";
import { goBackOr } from "@/lib/nav-history";
import { formatRunEngines } from "@/lib/cli-labels.mjs";
import { fmtStartedAt } from "@/lib/started-at.mjs";
import { ledgerCardFields } from "@/lib/ledger-display.mjs";
import { fmtDuration } from "@/lib/format";
import { BatchItemList } from "@/components/jobs/batch-item-list";
import { RetryJobButton } from "@/components/jobs/retry-job-button";
import { StopJobButton } from "@/components/jobs/stop-job-button";
import { CliSessionButton, canViewSession } from "@/components/jobs/cli-session-button";
import { canRetryJob } from "@/lib/job-retry.mjs";
import { canStopJob, isStopped } from "@/lib/job-stop.mjs";
import { jobPostingUrl } from "@/lib/job-posting-url.mjs";
import {
  JobDetailView,
  ReportActionButton,
  JOB_DANGER_ACTION,
  JOB_OUTLINE_ACTION,
  JOB_RETRY_PRIMARY_ACTION,
  type JobDetailReport,
  type JobDetailStatus,
} from "@/components/jobs/job-detail-view";

type RunLedgerEntry = {
  id: string;
  kind: string;
  input: string;
  title: string;
  page?: string;
  status: "done" | "error";
  startedAt: number;
  finishedAt: number;
  msg?: string;
  // ADR-0043 运行引擎：本功能前的记录没有这两个字段 → 「未记录」。
  cliId?: string;
  model?: string;
  // 多工具批量台账行：完整工具组合（旧行无此字段，回退 cliId/model）。
  engines?: { cliId: string; model?: string }[];
  // ADR-0045 决议 2/6：批量台账行的逐项快照与选中总数；旧行/单次 run 无此
  // 字段，按「无逐项数据」处理，不回填。
  items?: JobItem[];
  total?: number;
  // ADR-0047：单任务终结时折叠落盘的步骤流（工具/状态行）；旧行/批量行无此
  // 字段，按「无步骤流」处理，不回填。
  steps?: { kind: "tool" | "status"; label: string; ts?: number }[];
  // 「查看 CLI 会话」：recordEnd 落盘的 CLI 会话 id；旧行无此字段 = 按钮不渲染。
  sessionId?: string;
  // ADR-0046：批量子任务行的归属与报告目标。parentId 存在 = 这是一条子行，
  // 列表隐藏、详情页可解析；reportNum（evaluate）/trackerN（checkup）二选一。
  parentId?: string;
  reportNum?: number;
  trackerN?: string;
};

const KIND_LABEL_KEY: Record<string, string> = {
  evaluate: "jobs.kind.evaluate",
  "batch-evaluate": "jobs.kind.batchEvaluate",
  "batch-checkup": "jobs.kind.batchCheckup",
  pdf: "jobs.kind.pdf",
  research: "jobs.kind.research",
  "fix-portal": "jobs.kind.fixPortal",
  checkup: "jobs.kind.checkup",
};

function kindLabelFor(kind: string | undefined, t: (key: string) => string): string {
  if (!kind) return "";
  const key = KIND_LABEL_KEY[kind];
  return key ? t(key) : kind;
}

function wallDuration(startMs: number | null | undefined, endMs: number | null | undefined): string | null {
  if (startMs == null || endMs == null || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return fmtDuration(Math.max(0, Math.round((endMs - startMs) / 1000)));
}

// ADR-0042 决议 1：运行中每秒走一次的时钟，供「已耗时」显示（不估算、不预测——
// 只显示真实流逝）。
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

export default function JobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { jobs } = useJobs();
  const { t } = useI18n();
  const router = useRouter();
  const job = jobs.find((j) => j.id === id);
  // Hooks before the not-found early return; an unknown id just yields nulls.
  const { reportNum, entry } = useJobTiming(job ?? {});
  const subtitleIsNum = !!job?.subtitle && /^#\d+$/.test(job.subtitle);
  const running = job?.status === "running";
  // 用户主动停止：status 仍是 error，展示口径以标记为准（已停止 · 用户中断）。
  const stopped = isStopped(job);
  const now = useNow(!!running);

  // ADR-0042 决议 6：服务端批量逐项登记的恢复通道——另一个页签打开详情页、或
  // 本页签流式累积丢失时，凭 open 事件下发的 serverBatchId 每 3s 拉一次登记表。
  const serverBatchId = job?.serverBatchId;
  const [serverItems, setServerItems] = useState<JobItem[]>([]);
  useEffect(() => {
    if (!serverBatchId || !running) return;
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch(`/api/batch-items?batchId=${encodeURIComponent(serverBatchId)}`, { cache: "no-store" });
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
  }, [serverBatchId, running]);

  // ADR-0027 follow-up: runs dispatched outside this browser (API, another
  // tab) have no localStorage card — their record lives ONLY in the server
  // run ledger. When the id isn't local, fall back to the ledger so the
  // history page's detail links don't dead-end at "not in memory".
  const [ledgerEntry, setLedgerEntry] = useState<RunLedgerEntry | null>(null);
  const [ledgerLoaded, setLedgerLoaded] = useState(false);
  useEffect(() => {
    if (job) return; // local card wins — nothing to look up
    let alive = true;
    fetch("/api/runs/history")
      .then((r) => (r.ok ? r.json() : { runs: [] }))
      .then((d) => {
        if (!alive) return;
        setLedgerEntry((d.runs as RunLedgerEntry[]).find((r) => r.id === id) ?? null);
      })
      .catch(() => {})
      .finally(() => alive && setLedgerLoaded(true));
    return () => {
      alive = false;
    };
  }, [job, id]);

  // 体检任务：产物是独立 HTML（/api/checkup-report），不是 #N 的评估报告页。
  // 本地卡与台账行共用同一判定（hooks 在早退之前无条件调用）。
  const checkupReport = useCheckupReport(job ?? ledgerEntry);

  if (!job && ledgerEntry) {
    // Terminal-only ledger view: renders the honest subset — status, title,
    // duration, reason — plus, when the ledger carries it, the reconstructed
    // step stream (ADR-0047: single-run steps now persist at terminal time).
    const e = ledgerEntry;
    const ledgerEngine = formatRunEngines(e.engines, e.cliId, e.model);
    // ADR-0051 补丁（方案 A）：同历史页——服务端兜底标题在读取端派生成可读标题，
    // 否则扩展/CLI 发起的任务页会拿「evaluate <url>」当 H1，而下面一行又重复一遍 url。
    const display = ledgerCardFields({ kind: e.kind, input: e.input, title: e.title, page: e.page, t });
    // ADR-0046：子任务行（带 parentId）的 kind 读作「子任务」，并给报告跳转与返回父批量。
    const isChild = !!e.parentId;
    const kindLabel = isChild ? t("jobs.subtaskKind") : kindLabelFor(e.kind, t);
    // 职位原帖（evaluate 子行为的 input 是该条招聘站 URL）；批量行（多行清单）、
    // pdf 的报告号、体检的 tracker 号一律 null，只作为纯文本输入展示。
    const postingUrl = jobPostingUrl(e.input);
    const retryStub: Job = {
      id: e.id,
      title: display.title,
      subtitle: e.input,
      page: display.page,
      input: e.input,
      kind: e.kind,
      status: e.status,
      steps: [],
      text: "",
      startedAt: e.startedAt,
    };
    const sessionStub = { sessionId: e.sessionId, cliId: e.cliId, status: e.status };
    // ADR-0061 修订 1：ledger-only 单次 error 卡也可重试——本浏览器无本地卡，点重试
    // 会种子一张全新本地卡重发。批量子任务行（isChild）语义特殊，不提供重试与会话。
    const showSession = !isChild && canViewSession(sessionStub);
    const canRetryLedger = e.status === "error" && !isChild && canRetryJob(retryStub);
    // ADR-0046：子任务行给报告跳转（evaluate 站内 /report/{num}，checkup 新标签
    // /api/checkup-report）；无报告目标（异常缺字段）不显示死链。
    let report: JobDetailReport | null = null;
    if (checkupReport) {
      report = { href: checkupReport.href, external: true, num: checkupReport.num, labelKey: "jobs.viewCheckupReport" };
    } else if (e.reportNum != null) {
      report = { href: `/report/${e.reportNum}`, num: String(e.reportNum) };
    } else if (e.trackerN) {
      report = {
        href: `/api/checkup-report?n=${encodeURIComponent(e.trackerN)}`,
        external: true,
        num: e.trackerN,
        labelKey: "jobs.viewCheckupReport",
      };
    }
    const actions =
      report || showSession || canRetryLedger ? (
        <>
          {showSession && <CliSessionButton job={sessionStub} withLabel className={JOB_OUTLINE_ACTION} />}
          {report && <ReportActionButton report={report} />}
          {canRetryLedger && <RetryJobButton job={retryStub} withLabel className={JOB_RETRY_PRIMARY_ACTION} />}
        </>
      ) : null;
    // ADR-0045：UI 外发起的批量终结后，ledger-only 视图落盘的逐项快照同口径渲染。
    const itemsData =
      e.items && e.items.length > 0
        ? {
            list: e.items,
            content: (
              <BatchItemList embedded items={e.items} batchId={e.id} cliId={e.cliId} model={e.model} parentTerminal />
            ),
          }
        : null;
    const progressText =
      e.total != null ? (e.items && e.items.length > 0 ? `${e.items.length}/${e.total}` : String(e.total)) : null;
    return (
      <JobDetailView
        status={e.status}
        kindLabel={kindLabel}
        kindCode={e.kind}
        title={display.title}
        postingUrl={postingUrl}
        inputText={postingUrl ? null : e.input || null}
        errorText={e.status === "error" ? (e.msg ?? null) : null}
        actions={actions}
        report={report}
        steps={e.steps}
        items={itemsData}
        output={e.msg ? { kind: "text", text: e.msg } : null}
        engine={ledgerEngine}
        durationText={wallDuration(e.startedAt, e.finishedAt)}
        startedClock={fmtStartedAt(e.startedAt)}
        endedClock={fmtStartedAt(e.finishedAt)}
        progressText={progressText}
        sourceLabel={t("jobs.sourceLedger")}
        pageHref={display.page ?? null}
        note={t("jobs.ledgerNote")}
        parentHref={isChild ? `/jobs/${e.parentId}` : null}
        onBack={() => goBackOr(router, "/jobs")}
      />
    );
  }

  if (!job && ledgerLoaded) {
    return (
      <div className="mx-auto max-w-3xl px-6 py-10">
        <button
          type="button"
          onClick={() => goBackOr(router, "/jobs")}
          className="inline-flex items-center gap-1.5 text-sm text-muted transition-colors hover:text-brand"
        >
          <ArrowLeft className="size-4" /> {t("shared.back")}
        </button>
        <p className="mt-8 text-sm text-muted">
          {t("jobs.notInMemory")}
        </p>
      </div>
    );
  }

  if (!job) {
    // Ledger fetch still in flight — keep the previous quiet placeholder so a
    // ledger-backed detail never flashes "not in memory" first.
    return (
      <div className="mx-auto max-w-3xl px-6 py-10">
        <button
          type="button"
          onClick={() => goBackOr(router, "/jobs")}
          className="inline-flex items-center gap-1.5 text-sm text-muted transition-colors hover:text-brand"
        >
          <ArrowLeft className="size-4" /> {t("shared.back")}
        </button>
        <p className="mt-8 flex items-center gap-2 text-sm text-muted">
          <Loader2 className="size-3.5 animate-spin" /> {t("jobs.ledgerLoading")}
        </p>
      </div>
    );
  }

  // ADR-0043 决议 5：所有状态都显示运行引擎；缺失即明说「未记录」。
  const jobEngine = formatRunEngines(job.engines, job.cliId, job.model);
  // ADR-0044 诚实时间链：排队于 → 始于 → 止于，缺段省略、不回填。
  //  - 本地卡 startedAt 是派发时刻（含排队段），占槽后才有 runningStartedAt；
  //    池源卡 startedAt 本就是真实执行起点，enqueuedAt 另携带入队时刻。
  //  - 排队态尚无执行起点，只说「排队于」；一旦转 running，两者并列。
  const isQueued = job.status === "queued";
  const queuedClock = fmtStartedAt(job.enqueuedAt ?? (isQueued ? job.startedAt : NaN));
  const execStartMs = job.runningStartedAt ?? job.startedAt;
  const startedClock = isQueued ? null : fmtStartedAt(execStartMs);
  const endedClock = job.endedAt != null ? fmtStartedAt(job.endedAt) : null;
  // ADR-0042 决议 5：本地累积 ∪ 服务端登记表（本地优先——流式事件更实时；
  // 服务端补跨页签/恢复场景）。按 key 幂等合并。
  const itemMap = new Map<string, JobItem>();
  for (const it of serverItems) itemMap.set(it.key, it);
  for (const it of job.items ?? []) itemMap.set(it.key, it);
  const batchItems = [...itemMap.values()];
  // 职位原帖：evaluate 单任务的 input 就是招聘站 URL（批量是多行清单、pdf 是
  // 报告号、fix-portal 是公司名，一律 null → 原帖链接不渲染）。
  const postingUrl = jobPostingUrl(job.input);
  const interrupted = job.interruptedAt != null;
  const detailStatus: JobDetailStatus = interrupted
    ? "interrupted"
    : job.status === "running"
      ? "running"
      : job.status === "queued"
        ? "queued"
        : job.status === "done"
          ? "done"
          : stopped
            ? "stopped"
            : "error";
  // 状态行附注：收尾阶段 / 排队位次（不另占一行）。
  let statusNote: string | null = null;
  if (job.phase === "finalizing") statusNote = t("jobs.phaseFinalizing");
  else if (isQueued && job.queuedPos != null) statusNote = t("jobs.queuedPos", { n: job.queuedPos });

  // 报告跳转目标：体检 HTML 与评估报告是两个目标，文案说清是哪一个。
  let report: JobDetailReport | null = null;
  if (checkupReport) {
    report = { href: checkupReport.href, external: true, num: checkupReport.num, labelKey: "jobs.viewCheckupReport" };
  } else if (reportNum) {
    report = { href: `/report/${reportNum}`, num: reportNum };
  }
  // 副标题：纯报告号（#N）由主操作按钮承载，不再重复；与职位原帖 URL 相同的
  // 副标题也由下面的「原始链接」行承载，避免同一串 URL 出现两次；其余原样保留。
  const rawSubtitle = job.subtitle?.trim();
  const subtitle = rawSubtitle
    ? subtitleIsNum
      ? (reportNum ? null : job.subtitle)
      : postingUrl && rawSubtitle === postingUrl.trim()
        ? null
        : job.subtitle
    : null;
  const score = job.result?.score != null
    ? { score: job.result.score, tone: job.result.tone, summary: job.result.summary }
    : null;
  // 本地卡 error 的原因取最后一条状态行（job-store 的 finishJob 把错误消息写成
  // 状态步骤），没有再用输出文本兜底；已停止 / 中断残留由胶囊与步骤流表达。
  const lastStatusLabel = [...job.steps].reverse().find((step) => step.kind === "status")?.label;
  const errorText =
    job.status === "error" && !stopped && !interrupted ? lastStatusLabel || job.text.trim() || null : null;
  const durationText =
    job.status === "running"
      ? fmtDuration(Math.max(0, Math.round((now - execStartMs) / 1000)))
      : wallDuration(execStartMs, job.endedAt);
  const stepsEmpty: "running" | "queued" | null =
    job.steps.length > 0 ? null : job.status === "running" && !interrupted ? "running" : isQueued ? "queued" : null;
  const output = job.text.trim()
    ? { kind: (job.status === "error" ? "text" : "markdown") as "text" | "markdown", text: job.text }
    : null;
  // ADR-0042 决议 5：批量任务——逐项结果进「逐项结果」标签（面板内滚动）。
  const itemsData =
    batchItems.length > 0
      ? {
          list: batchItems,
          content: (
            <BatchItemList
              embedded
              items={batchItems}
              batchId={job.serverBatchId}
              cliId={job.cliId}
              model={job.model}
              parentTerminal={job.status === "error" || job.status === "done"}
              retryKept={job.retryKept}
            />
          ),
        }
      : null;
  const progressText = job.batchPos != null ? `${job.batchPos.i}/${job.batchPos.n}` : null;

  // Hero 操作区：查看会话 / 查看报告（主操作）/ 重试（主操作）/ 停止（危险）。
  // 各按钮组件仍按自身守卫（canRetryJob / canStopJob / canViewSession）渲染。
  const showSession = canViewSession(job);
  const showRetry = canRetryJob(job);
  const showStop = canStopJob(job);
  const actions =
    showSession || report || showRetry || showStop ? (
      <>
        {showSession && <CliSessionButton job={job} withLabel className={JOB_OUTLINE_ACTION} />}
        {report && <ReportActionButton report={report} />}
        {showRetry && <RetryJobButton job={job} withLabel className={JOB_RETRY_PRIMARY_ACTION} />}
        {showStop && <StopJobButton job={job} withLabel className={JOB_DANGER_ACTION} />}
      </>
    ) : null;

  return (
    <JobDetailView
      status={detailStatus}
      kindLabel={kindLabelFor(job.kind, t)}
      kindCode={job.kind}
      title={job.title}
      subtitle={subtitle}
      postingUrl={postingUrl}
      score={score}
      errorText={errorText}
      attempt={job.attempt}
      statusNote={statusNote}
      actions={actions}
      report={report}
      steps={job.steps}
      stepsEmpty={stepsEmpty}
      items={itemsData}
      output={output}
      timingEntry={entry}
      engine={jobEngine}
      durationText={durationText}
      queuedClock={queuedClock}
      startedClock={startedClock}
      endedClock={endedClock}
      progressText={progressText}
      sourceLabel={t("jobs.sourceLocal")}
      onBack={() => goBackOr(router, "/jobs")}
    />
  );
}
