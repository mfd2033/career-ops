"use client";

import { useState } from "react";
import { Check, RotateCcw, Square, X } from "lucide-react";
import type { Job } from "@/components/jobs/job-store";
import { useI18n } from "@/lib/i18n/context";
import {
  actionableJobIds,
  jobFilterBucket,
  retryableJobIds,
  stoppableJobIds,
  visibleSelectedIds,
} from "@/lib/jobs-filter.mjs";
import { canRetryJob } from "@/lib/job-retry.mjs";
import { canStopJob } from "@/lib/job-stop.mjs";
import { cn } from "@/lib/cn";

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
  /** 确认后回传本轮要派发的 id（已与视图求交，父级逐张 retryJob）。 */
  onRetry: (ids: string[]) => void;
  /** 确认后回传本轮要停止的卡（已与视图求交，父级逐张 cancelJob）。 */
  onStop: (jobs: Job[]) => void;
  /** 上一次批量动作的条数与类型；null = 没有待确认的回执。 */
  receipt: { kind: "stop" | "retry"; n: number } | null;
  onDismissReceipt: () => void;
}) {
  const { t } = useI18n();
  const [confirmKind, setConfirmKind] = useState<"stop" | "retry" | null>(null);

  const retryable = retryableJobIds(viewJobs);
  const stoppable = stoppableJobIds(viewJobs);
  const actionable = actionableJobIds(viewJobs);
  const picked = visibleSelectedIds(viewJobs, selected);
  const viewById = new Map(viewJobs.map((job) => [job.id, job]));
  const pickedJobs = picked.map((id) => viewById.get(id)).filter((job): job is Job => !!job);
  // 停止与重试各按自己的可操作子集计数：混合勾选时两个按钮各报各的 N。
  const pickedStop = pickedJobs.filter((job) => canStopJob(job));
  const pickedRetry = pickedJobs.filter((job) => canRetryJob(job)).map((job) => String(job.id));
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
  const runningCount = pickedStop.filter((job) => job.status === "running").length;
  const queuedCount = pickedStop.filter((job) => job.status === "queued").length;
  const queuedOnly = runningCount === 0;

  const confirmStop = () => {
    setConfirmKind(null);
    onStop(pickedStop);
  };

  const confirmRetry = () => {
    setConfirmKind(null);
    onRetry(pickedRetry);
  };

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
                onClick={() => setConfirmKind("stop")}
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
              <button
                type="button"
                onClick={() => setConfirmKind("retry")}
                disabled={pickedRetry.length === 0}
                title={
                  pickedRetry.length === 0
                    ? t("jobs.batchRetryNeedSelection")
                    : t("jobs.batchRetrySelectedTitle", { n: pickedRetry.length })
                }
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-1 font-medium text-brand-foreground transition-colors hover:bg-brand-200",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                )}
              >
                <RotateCcw className="size-3.5 shrink-0" /> {t("jobs.batchRetrySelected", { n: pickedRetry.length })}
              </button>
            </>
          )}
        </span>
      </div>

      {confirmKind === "stop" && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
            <h3 className="font-display text-base">
              {queuedOnly
                ? t("jobs.batchStopQueuedConfirmTitle", { n: pickedStop.length })
                : t("jobs.batchStopConfirmTitle", { n: pickedStop.length })}
            </h3>
            <p className="mt-2 text-sm text-muted">
              {queuedOnly
                ? t("jobs.batchStopQueuedConfirmBody")
                : runningCount > 0 && queuedCount > 0
                  ? t("jobs.batchStopMixedConfirmBody", { running: runningCount, queued: queuedCount })
                  : t("jobs.stopConfirmBody")}
            </p>
            <p className="mt-1 text-xs text-faint">{t("jobs.stopConfirmAfter")}</p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmKind(null)}
                className="cursor-pointer rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground"
              >
                {t("jobs.batchStopConfirmCancel")}
              </button>
              <button
                type="button"
                onClick={confirmStop}
                className="cursor-pointer rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-red-700"
              >
                {queuedOnly
                  ? t("jobs.batchStopQueuedConfirmConfirm", { n: pickedStop.length })
                  : t("jobs.batchStopConfirmConfirm", { n: pickedStop.length })}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmKind === "retry" && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
            <h3 className="font-display text-base">{t("jobs.batchRetryConfirmTitle", { n: pickedRetry.length })}</h3>
            <p className="mt-2 text-sm text-muted">{t("jobs.batchRetryConfirmBody")}</p>
            <p className="mt-1 text-xs text-faint">{t("jobs.batchRetryConfirmAfter")}</p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmKind(null)}
                className="cursor-pointer rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground"
              >
                {t("jobs.retryConfirmCancel")}
              </button>
              <button
                type="button"
                onClick={confirmRetry}
                className="cursor-pointer rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground transition-colors hover:bg-brand-200"
              >
                {t("jobs.batchRetryConfirmConfirm", { n: pickedRetry.length })}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
