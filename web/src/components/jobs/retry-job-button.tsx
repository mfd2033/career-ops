"use client";

import { useState } from "react";
import { ChevronDown, RotateCcw } from "lucide-react";
import { useJobs, type Job } from "@/components/jobs/job-store";
import { useEvalEngineMenu, type EvalEngineChoice, type EvalEnginePick } from "@/components/eval-engine-menu";
import { EngineSplitBox } from "@/components/engine-split-box";
import { useI18n } from "@/lib/i18n/context";
import { batchRetryPlan, canRetryJob } from "@/lib/job-retry.mjs";
import { cn } from "@/lib/cn";

// ADR-0061 决议 1/6/7：error 卡的手动重试按钮（/jobs 行 + 详情页共用）。
// 单任务一键直达；批量（urls/ns 条数 > 1）先弹确认框，明示重跑范围与条数
// （复用 ADR-0057 的内嵌弹窗模式，不用 window.confirm）。canRetryJob 不通过
// 的卡（取消/完成/池源/ledger-only/无失败项可跑）完全不渲染。
// ADR-0095：批量评估的重跑范围是「失败/无结论子集」，弹窗要说清跳过了多少
// 已成功项——否则用户会按旧文案以为整批又要重烧一遍。
export function RetryJobButton({
  job,
  withLabel = false,
  className,
}: {
  job: Job;
  /** 详情页 = 带文字的常规按钮；/jobs 行 = chevron 同款的紧凑行外按钮。 */
  withLabel?: boolean;
  className?: string;
}) {
  const { retryJob } = useJobs();
  const { t } = useI18n();
  // 单任务保持单选菜单；批量卡（本轮要重跑 > 1 项）用可多选 + 逐工具选模型的批量菜单。
  const singleMenu = useEvalEngineMenu();
  const batchMenu = useEvalEngineMenu("retry");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingChoice, setPendingChoice] = useState<EvalEngineChoice | EvalEnginePick[]>(null);
  if (!canRetryJob(job)) return null;
  // 重跑条数：ADR-0095 批量评估取「本轮失败/无结论子集」，其余（单任务、
  // checkup 批量、无 items 的旧卡）仍是 urls/ns 全量（与派发二分同口径）。
  const plan = batchRetryPlan(job);
  const failedOnly = plan?.scoped === true && plan.kept.length > 0 ? plan : null;
  const n = failedOnly ? failedOnly.retry.length : (job.urls?.length ?? job.ns?.length ?? 0);
  const needsConfirm = n > 1;

  const requestRetry = (choice: EvalEngineChoice | EvalEnginePick[] = null) => {
    if (needsConfirm) {
      setPendingChoice(choice);
      setConfirmOpen(true);
    } else {
      retryJob(job, choice);
    }
  };

  return (
    <>
      <span className={cn("inline-flex items-stretch", withLabel ? "max-md:flex-1" : className)}>
        <button
          type="button"
          onClick={(e) => {
            // 行内使用时外层可能是 Link——重试绝不触发导航。
            e.preventDefault();
            e.stopPropagation();
            requestRetry(null);
          }}
          title={t("jobs.retry")}
          aria-label={t("jobs.retry")}
          className={cn(
            withLabel
              ? "inline-flex items-center gap-1.5 rounded-l-md border border-r-0 border-border bg-surface px-3 py-1.5 text-xs text-muted transition-colors hover:bg-surface-hover hover:text-foreground"
              : "flex items-center rounded-l-md px-1.5 py-1 text-faint transition-colors hover:bg-surface-hover hover:text-foreground",
            withLabel ? className : undefined,
          )}
        >
          <RotateCcw className="size-3.5 shrink-0" />
          {withLabel && <span>{t("jobs.retry")}</span>}
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (needsConfirm) {
              batchMenu.toggleAt(e.currentTarget, (choice) => requestRetry(choice), n);
            } else {
              singleMenu.toggleAt(e.currentTarget, (choice) => requestRetry(choice));
            }
          }}
          title={t("jobs.evalMenuRetryToggle")}
          aria-label={t("jobs.evalMenuRetryToggle")}
          aria-haspopup="menu"
          className={cn(
            withLabel
              ? "inline-flex items-center justify-center rounded-r-md border border-l border-brand border-l-black/15 bg-brand px-2 text-brand-foreground transition-colors hover:bg-brand-200"
              : "flex items-center rounded-r-md px-1 py-1 text-faint transition-colors hover:bg-surface-hover hover:text-foreground",
          )}
        >
          <ChevronDown className="size-3 shrink-0" />
        </button>
      </span>
      {confirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
            <h3 className="font-display text-base">{t("jobs.retryConfirmTitle")}</h3>
            <p className="mt-2 text-sm text-muted">
              {failedOnly
                ? t("jobs.retryFailedOnlyBody", { n, kept: failedOnly.kept.length })
                : t("jobs.retryConfirmBody", { n })}
            </p>
            {Array.isArray(pendingChoice) && pendingChoice.length > 0 && (
              <EngineSplitBox engines={pendingChoice} totalItems={n} />
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setConfirmOpen(false);
                  setPendingChoice(null);
                }}
                className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground"
              >
                {t("jobs.retryConfirmCancel")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmOpen(false);
                  retryJob(job, pendingChoice);
                  setPendingChoice(null);
                }}
                className="rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground transition-colors hover:bg-brand-200"
              >
                {failedOnly ? t("jobs.retryFailedOnlyConfirm") : t("jobs.retryConfirmConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}
      {singleMenu.node}
      {batchMenu.node}
    </>
  );
}
