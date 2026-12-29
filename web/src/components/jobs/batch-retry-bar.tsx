"use client";

import { useState } from "react";
import { Check, ChevronDown, RotateCcw, Square, X } from "lucide-react";
import type { Job } from "@/components/jobs/job-store";
import { useEvalEngineMenu, type EvalEngineChoice, type EvalEnginePick } from "@/components/eval-engine-menu";
import { useI18n } from "@/lib/i18n/context";
import {
  actionableJobIds,
  jobFilterBucket,
  retryableJobIds,
  stoppableJobIds,
  visibleSelectedIds,
} from "@/lib/jobs-filter.mjs";
import { canRetryJob, retryItemCount } from "@/lib/job-retry.mjs";
import { canStopJob } from "@/lib/job-stop.mjs";
import { cn } from "@/lib/cn";
import { WorkerBatchConfirmDialog } from "@/components/jobs/worker-batch-confirm-dialog";

// ADR-0103：工作器列表的批量操作条（修订 5 起同时提供批量停止与批量重试）。
//
// 常显于筛选行下方（与 pipeline / 收件箱的批量条同口径）：未勾选是常态而不是
// 空态，按钮置灰、计数位写「未选择」。可勾选集合不在这里重判——`retryableJobIds`
// 复用 `canRetryJob`、`stoppableJobIds` 复用 `canStopJob`，两者的并集
// `actionableJobIds` 就是行内复选框与「全选」的范围，与批量条能处理的集合同源。
//
// 派发本身由父级逐张调用 `retryJob` / `cancelJob`（原卡复用），本组件只管范围
// 说明、二次确认与一次性回执。确认弹窗沿用行内重试/停止的内嵌弹窗模式
// （ADR-0057），不用 window.confirm。停止按运行中 / 排队中分别说明后果。
export function BatchRetryBar({
  viewJobs,
  selected,
  onSelectAll,
  onClearSelection,
  onRetry,
  onStop,
  receipt,
  onDismissReceipt,
}: {
  /** 当前筛选后的视图——勾选、全选与计数都只作用于它。 */
  viewJobs: Job[];
  selected: Set<string>;
  onSelectAll: (checked: boolean) => void;
  onClearSelection: () => void;
  /** 确认后回传本轮要派发的 id（已与视图求交，父级逐张 retryJob）与本次临时选定的工具。 */
  onRetry: (ids: string[], choice: EvalEngineChoice | EvalEnginePick[]) => void;
  /** 确认后回传本轮要停止的卡（已与视图求交，父级逐张 cancelJob）。 */
  onStop: (jobs: Job[]) => void;
  /** 上一次批量动作的条数与类型；null = 没有待确认的回执。 */
  receipt: { kind: "stop" | "retry"; n: number } | null;
  onDismissReceipt: () => void;
}) {
  const { t } = useI18n();
  const evalMenu = useEvalEngineMenu("retry");
  const [confirmKind, setConfirmKind] = useState<"stop" | "retry" | null>(null);
  const [pendingChoice, setPendingChoice] = useState<EvalEngineChoice | EvalEnginePick[]>(null);

  const retryable = retryableJobIds(viewJobs);
  const stoppable = stoppableJobIds(viewJobs);
  const actionable = actionableJobIds(viewJobs);
  const picked = visibleSelectedIds(viewJobs, selected);
  const viewById = new Map(viewJobs.map((job) => [job.id, job]));
  const pickedJobs = picked.map((id) => viewById.get(id)).filter((job): job is Job => !!job);
  // 停止与重试各按自己的可操作子集计数：混合勾选时两个按钮各报各的 N。
  const pickedStop = pickedJobs.filter((job) => canStopJob(job));
  const pickedRetryJobs = pickedJobs.filter((job) => canRetryJob(job));
  const pickedRetry = pickedRetryJobs.map((job) => String(job.id));
  // 批量菜单的分配预览按「本轮实际要重跑的任务项数」计数（批量卡只算失败项子集）。
  const retryItemTotal = pickedRetryJobs.reduce((sum, job) => sum + retryItemCount(job), 0);
  const needSelection = picked.length === 0;
  const allPicked = actionable.length > 0 && actionable.every((id) => selected.has(id));

  // 全选标签随当前视图的可操作构成变化：只可停 / 只可重试 / 两者都有。
  const selectAllLabel =
    stoppable.length === 0 && retryable.length > 0
      ? t("jobs.batchSelectAllRetryable")
      : retryable.length === 0 && stoppable.length > 0
        ? t("jobs.batchSelectAllStoppable")
        : t("jobs.batchSelectAllActionable");

  // 不可操作卡要与可勾选数分开说清，否则「为什么这张勾不上」只能靠猜：
  // 运行中的池源投影卡没有服务端句柄不可停；全成功却落 error 的批量卡/ledger-only
  // 批量卡没有可重跑项不可重试。
  const activeCards = viewJobs.filter((job) => job.status === "running" || job.status === "queued").length;
  const failedCards = viewJobs.filter((job) => jobFilterBucket(job) === "failed").length;
  const skippedStop = activeCards - stoppable.length;
  const skippedRetry = failedCards - retryable.length;

  const hint =
    stoppable.length > 0 && retryable.length > 0
      ? t("jobs.batchBothHint", { stoppable: stoppable.length, retryable: retryable.length })
      : stoppable.length > 0
        ? t("jobs.batchStoppableHint", { n: stoppable.length })
        : retryable.length > 0
          ? t("jobs.batchRetryableHint", { n: retryable.length })
          : t("jobs.batchNoActionableHint");

  // 停止确认按选中集合里的运行中 / 排队中分别报数，后果不同文案也不同。
  const confirmStop = () => {
    setConfirmKind(null);
    setPendingChoice(null);
    onStop(pickedStop);
  };

  const confirmRetry = () => {
    const choice = pendingChoice;
    setConfirmKind(null);
    setPendingChoice(null);
    onRetry(pickedRetry, choice);
  };

  // 确认弹窗抽到共用组件（ADR-0103 修订 6）：所选与全部共用一份文案与结构。
  const confirmRequest =
    confirmKind === "stop"
      ? ({ kind: "stop", scope: "selected", targets: pickedStop } as const)
      : confirmKind === "retry"
        ? ({
            kind: "retry",
            scope: "selected",
            targets: pickedRetryJobs,
            engines: Array.isArray(pendingChoice) ? pendingChoice : undefined,
          } as const)
        : null;

  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-brand/30 bg-brand-soft/40 px-3 py-2 text-xs">
        <label className="inline-flex cursor-pointer items-center gap-2 text-foreground">
          <input
            type="checkbox"
            checked={allPicked}
            disabled={actionable.length === 0}
            onChange={(e) => onSelectAll(e.target.checked)}
            aria-label={selectAllLabel}
            className="size-4 cursor-pointer rounded border-border accent-brand disabled:cursor-not-allowed"
          />
          {selectAllLabel}
        </label>
        <span className="shrink-0 font-medium text-brand-text tabular-nums">
          {needSelection ? t("jobs.batchNoneSelected") : t("jobs.batchSelected", { n: picked.length })}
        </span>
        {receipt != null ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-brand-text" role="status">
            <Check className="size-3.5 shrink-0" />{" "}
            {t(receipt.kind === "stop" ? "jobs.batchStopReceipt" : "jobs.batchRetryReceipt", { n: receipt.n })}
          </span>
        ) : (
          <>
            <span className="text-muted">{hint}</span>
            {skippedStop > 0 && (
              <span className="text-muted">{t("jobs.batchStoppableSkipped", { n: skippedStop })}</span>
            )}
            {skippedRetry > 0 && (
              <span className="text-muted">{t("jobs.batchRetryableSkipped", { n: skippedRetry })}</span>
            )}
          </>
        )}
        <span className="ml-auto inline-flex shrink-0 items-center gap-2">
          {receipt != null ? (
            <button
              type="button"
              onClick={onDismissReceipt}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-muted transition-colors hover:bg-surface-hover hover:text-foreground"
            >
              {t("jobs.batchRetryReceiptDismiss")}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onClearSelection}
                disabled={needSelection}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                <X className="size-3" /> {t("jobs.batchClearSelection")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPendingChoice(null);
                  setConfirmKind("stop");
                }}
                disabled={pickedStop.length === 0}
                title={
                  pickedStop.length === 0
                    ? t("jobs.batchStopNeedSelection")
                    : t("jobs.batchStopSelectedTitle", { n: pickedStop.length })
                }
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-red-500/35 bg-surface px-3 py-1 font-medium text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-400",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                )}
              >
                <Square className="size-3.5 shrink-0" /> {t("jobs.batchStopSelected", { n: pickedStop.length })}
              </button>
              <span className="inline-flex items-stretch">
                <button
                  type="button"
                  onClick={() => {
                    setPendingChoice(null);
                    setConfirmKind("retry");
                  }}
                  disabled={pickedRetry.length === 0}
                  title={
                    pickedRetry.length === 0
                      ? t("jobs.batchRetryNeedSelection")
                      : t("jobs.batchRetrySelectedTitle", { n: pickedRetry.length })
                  }
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-l-md bg-brand px-3 py-1 font-medium text-brand-foreground transition-colors hover:bg-brand-200",
                    "disabled:cursor-not-allowed disabled:opacity-50",
                  )}
                >
                  <RotateCcw className="size-3.5 shrink-0" /> {t("jobs.batchRetrySelected", { n: pickedRetry.length })}
                </button>
                <button
                  type="button"
                  onClick={(e) =>
                    evalMenu.toggleAt(
                      e.currentTarget,
                      (choice) => {
                        setPendingChoice(choice);
                        setConfirmKind("retry");
                      },
                      retryItemTotal,
                    )
                  }
                  disabled={pickedRetry.length === 0}
                  title={t("jobs.evalMenuRetryToggle")}
                  aria-label={t("jobs.evalMenuRetryToggle")}
                  aria-haspopup="menu"
                  className={cn(
                    "inline-flex cursor-pointer items-center rounded-r-md border-l border-black/15 bg-brand px-1.5 text-brand-foreground transition-colors hover:bg-brand-200",
                    "disabled:cursor-not-allowed disabled:opacity-50",
                  )}
                >
                  <ChevronDown className="size-3.5 shrink-0" />
                </button>
              </span>
            </>
          )}
        </span>
      </div>

      <WorkerBatchConfirmDialog
        request={confirmRequest}
        onCancel={() => {
          setConfirmKind(null);
          setPendingChoice(null);
        }}
        onConfirm={confirmKind === "stop" ? confirmStop : confirmRetry}
      />
      {evalMenu.node}
    </>
  );
}
