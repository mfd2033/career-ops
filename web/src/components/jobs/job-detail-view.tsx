"use client";

import { Fragment, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Clock,
  ExternalLink,
  Info,
  Loader2,
  Square,
} from "lucide-react";
import { HeroGlow } from "@/components/hero-glow";
import { Badge } from "@/components/ui/badge";
import { EvalTimingPanel } from "@/components/eval-timing-panel";
import { StepTimeline } from "@/components/jobs/step-timeline";
import { useI18n } from "@/lib/i18n/context";
import { cn } from "@/lib/cn";
import type { JobItem } from "@/components/jobs/job-store";
import type { EvalTimingEntry } from "@/lib/eval-timing";

export type JobDetailStatus = "done" | "running" | "error" | "queued" | "stopped" | "interrupted";

export type JobDetailReport = {
  href: string;
  external?: boolean;
  num?: string;
  /** i18n key for link text；缺省用 jobs.viewReport。 */
  labelKey?: string;
};

export type JobDetailStep = { kind: "tool" | "status"; label: string; ts?: number };

// 详情页 Hero 操作区按钮（与原型 .btn 对齐：36px 高、13px 字号）；现有按钮组件
// 通过 className 覆盖尺寸，twMerge 负责解决冲突（见 cn.ts）。
export const JOB_OUTLINE_ACTION = "h-9 whitespace-nowrap px-3.5 text-[13px] font-medium max-md:flex-1";
export const JOB_RETRY_PRIMARY_ACTION =
  "h-9 whitespace-nowrap border-brand bg-brand px-3.5 text-[13px] font-medium text-brand-foreground hover:bg-brand-200 hover:text-brand-foreground max-md:flex-1";
export const JOB_DANGER_ACTION = "h-9 whitespace-nowrap px-3.5 text-[13px] font-medium text-red-700 dark:text-red-400 max-md:flex-1";
const JOB_PRIMARY_ACTION =
  "inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-brand px-3.5 text-[13px] font-medium text-brand-foreground transition-colors hover:bg-brand-200 max-md:flex-1";

/** Hero 主操作：查看报告 / 查看体检报告（站内报告走 Link，体检 HTML 新标签打开）。 */
export function ReportActionButton({ report }: { report: JobDetailReport }) {
  const { t } = useI18n();
  const label = t(report.labelKey ?? "jobs.viewReport");
  const content = (
    <>
      <span>{label}</span>
      {report.num && <span className="tabular-nums">#{report.num}</span>}
      <ArrowRight className="size-3.5 shrink-0" />
    </>
  );
  if (report.external) {
    return (
      <a href={report.href} target="_blank" rel="noopener noreferrer" className={JOB_PRIMARY_ACTION}>
        {content}
      </a>
    );
  }
  return (
    <Link href={report.href} className={JOB_PRIMARY_ACTION}>
      {content}
    </Link>
  );
}

export type JobDetailViewProps = {
  status: JobDetailStatus;
  kindLabel: string;
  kindCode?: string;
  title: string;
  subtitle?: string | null;
  postingUrl?: string | null;
  /** 台账行非 URL 输入（如定制简历的报告号、修复门户的公司名）的纯文本回退。 */
  inputText?: string | null;
  score?: { score: number; tone: "good" | "warn" | "bad" | "muted"; summary?: string } | null;
  errorText?: string | null;
  attempt?: number;
  /** 状态行附注：收尾中 / 排队位次（不抢占状态胶囊）。 */
  statusNote?: string | null;
  actions?: ReactNode;
  report?: JobDetailReport | null;
  steps?: JobDetailStep[];
  stepsEmpty?: "running" | "queued" | null;
  items?: { list: JobItem[]; content: ReactNode } | null;
  output?: { kind: "markdown" | "text"; text: string } | null;
  timingEntry?: EvalTimingEntry | null;
  engine?: string | null;
  durationText?: string | null;
  queuedClock?: string | null;
  startedClock?: string | null;
  endedClock?: string | null;
  progressText?: string | null;
  sourceLabel: string;
  pageHref?: string | null;
  note?: string | null;
  parentHref?: string | null;
  onBack: () => void;
};

type TabId = "items" | "steps" | "output" | "info";

function StatusPill({ status }: { status: JobDetailStatus }) {
  const { t } = useI18n();
  const meta: Record<JobDetailStatus, { label: string; tone: string; icon: ReactNode }> = {
    done: { label: t("jobs.statusDone"), tone: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400", icon: <Check className="size-3" /> },
    running: { label: t("jobs.statusWorking"), tone: "bg-brand-soft text-brand-text", icon: <Loader2 className="size-3 animate-spin" /> },
    error: { label: t("jobs.statusError"), tone: "bg-red-500/15 text-red-700 dark:text-red-400", icon: <AlertTriangle className="size-3" /> },
    queued: { label: t("jobs.queued"), tone: "bg-surface-hover text-muted", icon: <Clock className="size-3" /> },
    stopped: { label: t("jobs.statusStopped"), tone: "bg-surface-hover text-muted", icon: <Square className="size-3 fill-current" /> },
    interrupted: { label: t("jobs.interrupted"), tone: "bg-amber-500/15 text-amber-700 dark:text-amber-400", icon: <AlertTriangle className="size-3" /> },
  };
  const current = meta[status];
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs leading-normal font-semibold whitespace-nowrap", current.tone)}>
      {current.icon}
      {current.label}
    </span>
  );
}

export function JobDetailView({
  status,
  kindLabel,
  kindCode,
  title,
  subtitle,
  postingUrl,
  inputText,
  score,
  errorText,
  attempt,
  statusNote,
  actions,
  report,
  steps,
  stepsEmpty = null,
  items,
  output,
  timingEntry,
  engine,
  durationText,
  queuedClock,
  startedClock,
  endedClock,
  progressText,
  sourceLabel,
  pageHref,
  note,
  parentHref,
  onBack,
}: JobDetailViewProps) {
  const { t } = useI18n();
  // 宽屏（xl，≥1280px）显示右侧任务信息栏；较窄时任务信息收进标签页。SSR 首帧
  // 先按窄屏渲染（多一个任务信息标签），挂载后再按媒体查询切换。
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1280px)");
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const [tab, setTab] = useState<TabId | null>(null);

  const itemList = items?.list ?? [];
  const okCount = itemList.filter((it) => it.ok && !it.skipped).length;
  const failedCount = itemList.filter((it) => !it.ok && !it.skipped).length;
  const skippedCount = itemList.filter((it) => it.skipped).length;
  const resultSummary =
    skippedCount > 0
      ? t("jobs.resultSummarySkipped", { ok: okCount, failed: failedCount, skipped: skippedCount })
      : t("jobs.resultSummary", { ok: okCount, failed: failedCount });
  const itemsSummary = `${t("jobs.itemsCount", { n: itemList.length })} · ${resultSummary}`;
  const stepCount = steps?.length ?? 0;
  const hasStepsTab = stepCount > 0 || !!stepsEmpty;

  const contentTabs: { id: TabId; label: string; count?: number }[] = [];
  if (itemList.length > 0) contentTabs.push({ id: "items", label: t("jobs.batchItems"), count: itemList.length });
  if (hasStepsTab) {
    contentTabs.push({ id: "steps", label: t("jobs.stepsTab"), ...(stepCount > 0 ? { count: stepCount } : {}) });
  }
  if (output?.text) contentTabs.push({ id: "output", label: t("jobs.output") });
  const allTabs = wide ? contentTabs : [...contentTabs, { id: "info" as TabId, label: t("jobs.taskInfo") }];
  const activeTab: TabId = tab && allTabs.some((item) => item.id === tab) ? tab : (allTabs[0]?.id ?? "info");

  const timeParts: { key: string; text: string }[] = [];
  if (queuedClock) timeParts.push({ key: "queued", text: t("jobs.queuedAt", { time: queuedClock }) });
  if (startedClock) timeParts.push({ key: "started", text: t("jobs.startedAt", { time: startedClock }) });
  if (endedClock) timeParts.push({ key: "ended", text: t("jobs.endedAt", { time: endedClock }) });

  const infoRows: { key: string; label: string; value: ReactNode }[] = [];
  infoRows.push({ key: "status", label: t("jobs.taskStatus"), value: <StatusPill status={status} /> });
  if (kindLabel || kindCode) {
    const typeText = kindLabel || kindCode || "";
    const showCode = !!kindCode && kindCode !== typeText;
    infoRows.push({
      key: "kind",
      label: t("jobs.taskType"),
      value: (
        <>
          {typeText}
          {showCode && <span className="ml-1.5 font-mono text-xs text-faint">{kindCode}</span>}
        </>
      ),
    });
  }
  infoRows.push({
    key: "engine",
    label: t("jobs.engineLabel"),
    value: engine ? (
      <span title={t("jobs.runEngineHint")}>{engine}</span>
    ) : (
      <span className="text-faint">{t("jobs.runEngineNotRecorded")}</span>
    ),
  });
  if (durationText) {
    infoRows.push({
      key: "duration",
      label: status === "running" ? t("jobs.elapsed") : t("jobs.durationLabel"),
      value: <span className="tabular-nums">{durationText}</span>,
    });
  }
  if (timeParts.length > 0) {
    infoRows.push({
      key: "time",
      label: t("jobs.timeLabel"),
      value: (
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
          {timeParts.map((part, index) => (
            <Fragment key={part.key}>
              {index > 0 && <span className="text-faint">→</span>}
              <span>{part.text}</span>
            </Fragment>
          ))}
        </span>
      ),
    });
  }
  if (progressText) {
    infoRows.push({
      key: "progress",
      label: t("jobs.progressLabel"),
      value: <span className="tabular-nums">{progressText}</span>,
    });
  }
  if (itemList.length > 0) {
    infoRows.push({
      key: "result",
      label: t("jobs.resultLabel"),
      value: <span className="tabular-nums">{resultSummary}</span>,
    });
  }
  if (report) {
    const reportLabel = t(report.labelKey ?? "jobs.viewReport");
    const reportText = `${report.num ? `#${report.num} ` : ""}${reportLabel}`;
    infoRows.push({
      key: "report",
      label: t("jobs.reportLabel"),
      value: report.external ? (
        <a
          href={report.href}
          target="_blank"
          rel="noopener noreferrer"
          className="tabular-nums text-brand-text transition-colors hover:underline"
        >
          {reportText}
        </a>
      ) : (
        <Link href={report.href} className="tabular-nums text-brand-text transition-colors hover:underline">
          {reportText}
        </Link>
      ),
    });
  }
  if (pageHref) {
    infoRows.push({
      key: "page",
      label: t("jobs.sourcePage"),
      value: (
        <Link href={pageHref} className="text-brand-text transition-colors hover:underline">
          {pageHref}
        </Link>
      ),
    });
  }
  infoRows.push({ key: "source", label: t("jobs.sourceLabel"), value: sourceLabel });

  const infoCard = (
    <section className="flex-none rounded-2xl border border-border bg-surface/40 px-[18px] py-4">
      <h3 className="mb-3 flex items-center gap-2 text-[13px] font-semibold text-foreground">
        <Info className="size-3.5 shrink-0 text-brand" />
        <span>{t("jobs.taskInfo")}</span>
      </h3>
      <dl className="m-0 flex flex-col">
        {infoRows.map((row) => (
          <div
            key={row.key}
            className="grid grid-cols-[66px_minmax(0,1fr)] items-start gap-2.5 border-t border-border/60 py-2 text-[13px] leading-normal first:border-t-0 first:pt-0 last:pb-0"
          >
            <dt className="m-0 pt-px text-xs text-faint">{row.label}</dt>
            <dd className="m-0 min-w-0 text-foreground [overflow-wrap:anywhere]">{row.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
  const timingCard = timingEntry ? <EvalTimingPanel entry={timingEntry} variant="card" /> : null;
  const noteCard = note ? (
    <div className="flex-none rounded-xl border border-border/80 bg-surface/30 px-3.5 py-3 xl:mt-auto">
      <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-muted">
        <Info className="size-[13px]" />
        <span>{t("jobs.recordNote")}</span>
      </div>
      <p className="m-0 text-xs leading-[1.65] text-faint">{note}</p>
    </div>
  ) : null;

  return (
    <div className="hide-scrollbar mx-auto flex h-screen w-full max-w-[1600px] flex-col gap-3 overflow-y-auto px-3.5 pt-3.5 pb-[5.5rem] md:gap-3.5 md:overflow-hidden md:px-6 md:pt-4 md:pb-5">
      <div className="flex min-h-6 shrink-0 items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-[13px] text-muted transition-colors hover:text-brand-text"
        >
          <ArrowLeft className="size-4" />
          <span>{t("shared.back")}</span>
        </button>
        {parentHref && (
          <Link
            href={parentHref}
            className="inline-flex items-center gap-1 text-[13px] text-muted transition-colors hover:text-brand-text"
          >
            <ArrowLeft className="size-3.5" />
            <span>{t("jobs.batchChildParent")}</span>
          </Link>
        )}
      </div>

      <section className="dot-bg relative flex shrink-0 flex-col gap-3.5 overflow-hidden rounded-2xl border border-border bg-surface/40 p-4 md:px-[22px] md:py-[18px] xl:flex-row xl:items-start xl:justify-between xl:gap-x-6">
        {status === "running" && (
          <>
            <HeroGlow />
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 z-[1] bg-surface/55 backdrop-blur-[2px] dark:bg-background/45"
            />
          </>
        )}
        <div className="relative z-10 w-full min-w-0 xl:w-auto xl:flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill status={status} />
            {kindLabel && <span className="text-[12.5px] text-muted">{kindLabel}</span>}
            {attempt != null && attempt > 1 && (
              <span className="text-xs text-muted">{t("jobs.retryAttempt", { n: attempt })}</span>
            )}
            {statusNote && <span className="text-xs text-faint">· {statusNote}</span>}
          </div>
          <h1 className="mt-2 font-display text-[25px] leading-[1.2] font-normal tracking-[-0.012em] text-landing [overflow-wrap:anywhere] md:text-[27px] md:leading-[1.16] xl:text-[30px]">
            {title}
          </h1>
          {subtitle && <p className="mt-1 text-[13px] leading-normal text-muted [overflow-wrap:anywhere]">{subtitle}</p>}
          {postingUrl ? (
            <div className="mt-2 flex min-w-0 items-center gap-2 text-xs leading-normal">
              <span className="shrink-0 text-faint">{t("jobs.rawLink")}</span>
              <a
                href={postingUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={postingUrl}
                aria-label={t("jobs.openPosting")}
                className="inline-flex min-w-0 items-center gap-1 font-mono text-xs text-muted transition-colors hover:text-brand-text"
              >
                <span className="truncate">{postingUrl}</span>
                <ExternalLink className="size-3 shrink-0" />
              </a>
            </div>
          ) : inputText ? (
            <div className="mt-2 flex min-w-0 items-center gap-2 text-xs leading-normal">
              <span className="shrink-0 text-faint">{t("jobs.ledgerInput")}</span>
              <span className="truncate font-mono text-xs text-muted" title={inputText}>
                {inputText}
              </span>
            </div>
          ) : null}
          {score && (
            <div className="mt-2 flex min-w-0 items-center gap-2.5">
              <Badge tone={score.tone} className="flex-none">
                {score.score}/5
              </Badge>
              {score.summary && (
                <span className="min-w-0 truncate text-[13px] text-muted" title={score.summary}>
                  {score.summary}
                </span>
              )}
            </div>
          )}
          {errorText && (
            <div
              className="mt-2 flex max-w-[760px] items-start gap-[7px] text-[13px] leading-normal text-red-700 dark:text-red-400"
              title={errorText}
            >
              <AlertTriangle className="mt-[3px] size-3.5 shrink-0" />
              <span className="line-clamp-2 [overflow-wrap:anywhere]">{errorText}</span>
            </div>
          )}
        </div>
        {actions && (
          <div className="relative z-10 flex w-full flex-none flex-wrap items-center justify-start gap-2 xl:w-auto xl:justify-end xl:pt-0.5">
            {actions}
          </div>
        )}
      </section>

      <div className="flex min-h-0 flex-col gap-3.5 md:grid md:flex-1 md:grid-cols-1 md:gap-4 xl:grid-cols-[minmax(0,1fr)_316px]">
        <section
          aria-label={t("jobs.taskContent")}
          className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-surface/40 md:h-full md:min-h-0 max-md:overflow-visible"
        >
          {allTabs.length > 0 && (
            <div className="flex h-[46px] shrink-0 items-center justify-between gap-3 border-b border-border px-3.5 md:h-12 md:px-5">
              <div role="tablist" className="flex h-full min-w-0 items-stretch gap-[22px] overflow-x-auto hide-scrollbar">
                {allTabs.map((item) => {
                  const active = item.id === activeTab;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setTab(item.id)}
                      className={cn(
                        "relative inline-flex h-full items-center gap-1.5 border-0 bg-transparent px-px text-[13px] font-medium whitespace-nowrap transition-colors",
                        active ? "text-foreground" : "text-muted hover:text-foreground",
                        active &&
                          "after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-t-[2px] after:bg-brand after:content-['']",
                        item.id === "info" && "xl:hidden",
                      )}
                    >
                      {item.label}
                      {item.count != null && (
                        <span
                          className={cn(
                            "rounded-[5px] px-1.5 py-px text-xs leading-[1.35] font-medium tabular-nums",
                            active ? "bg-brand-soft text-brand-text" : "bg-surface-hover text-faint",
                          )}
                        >
                          {item.count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === "items" && items && itemList.length > 0 && (
            <>
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/65 px-3.5 py-2 md:px-4 md:py-[9px]">
                <span className="text-xs tabular-nums text-faint">{itemsSummary}</span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-3.5 pb-[18px] hide-scrollbar max-md:flex-none max-md:overflow-visible">
                {items.content}
              </div>
            </>
          )}

          {activeTab === "steps" && <StepTimeline steps={steps} empty={stepsEmpty} />}

          {activeTab === "output" && output?.text && (
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[22px] pt-[18px] pb-[26px] hide-scrollbar max-md:flex-none max-md:overflow-visible">
              {output.kind === "markdown" ? (
                <div className="report-prose [overflow-wrap:break-word] [&_td:first-child]:min-w-[4.5em] [&_td:first-child]:whitespace-nowrap [&_th]:whitespace-nowrap max-md:[&_table]:block max-md:[&_table]:overflow-x-auto">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{output.text}</ReactMarkdown>
                </div>
              ) : (
                <pre className="m-0 rounded-xl border border-border bg-[var(--pre-bg)] px-4 py-3.5 font-mono text-xs leading-[1.65] whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
                  {output.text}
                </pre>
              )}
            </div>
          )}

          {activeTab === "info" && !wide && (
            <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain px-4 pt-3.5 pb-[18px] hide-scrollbar max-md:flex-none max-md:overflow-visible">
              {infoCard}
              {timingCard}
              {noteCard}
            </div>
          )}

          {wide && allTabs.length === 0 && (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-7 text-center text-[13px] text-muted max-md:flex-none">
              <Info className="size-[18px] text-brand-text" />
              <span>{t("jobs.noRunDetail")}</span>
            </div>
          )}
        </section>

        <aside
          aria-label={t("jobs.taskInfo")}
          className="hidden min-h-0 flex-col gap-3.5 overflow-y-auto pb-14 hide-scrollbar xl:flex"
        >
          {infoCard}
          {timingCard}
          {noteCard}
        </aside>
      </div>
    </div>
  );
}
