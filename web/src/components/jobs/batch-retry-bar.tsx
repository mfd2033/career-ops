"use client";

import { useState } from "react";
import { Check, RotateCcw, X } from "lucide-react";
import type { Job } from "@/components/jobs/job-store";
import { useI18n } from "@/lib/i18n/context";
import { jobFilterBucket, retryableJobIds, visibleSelectedIds } from "@/lib/jobs-filter.mjs";
import { cn } from "@/lib/cn";

// ADR-0103：工作器列表的批量重试条。
//
// 常显于筛选行下方（与 pipeline / 收件箱的批量条同口径）：未勾选是常态而不是
// 空态，按钮置灰、计数位写「未选择」。可勾选集合不在这里重判——`retryableJobIds`
// 复用 `canRetryJob`（ADR-0061/0095），「全选」与实际能派发的集合同源。
//
// 派发本身由父级逐张调用 `retryJob`（原卡复用），本组件只管范围说明、二次确认
// 与一次性回执。确认弹窗沿用行内重试的内嵌弹窗模式（ADR-0057），不用
// window.confirm。
export function BatchRetryBar({
  viewJobs,
  selected,
  onSelectAll,
  onClearSelection,
  onRetry,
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
  /** 上一次批量派发的条数；null = 没有待确认的回执。 */
  receipt: number | null;
  onDismissReceipt: () => void;
}) {
  const { t } = useI18n();
  const [confirmOpen, setConfirmOpen] = useState(false);

  const retryable = retryableJobIds(viewJobs);
  const picked = visibleSelectedIds(viewJobs, selected);
  const n = picked.length;
  const needSelection = n === 0;
  const allPicked = retryable.length > 0 && n === retryable.length;
  // 失败段里不可重试的卡（全成功却落成 error、池源投影、ledger-only 批量）
  // 要与可勾选数分开说清，否则「为什么这张勾不上」只能靠猜。
  const skipped = viewJobs.filter((job) => jobFilterBucket(job) === "failed").length - retryable.length;

  const confirm = () => {
    setConfirmOpen(false);
    onRetry(picked);
  };

  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-brand/30 bg-brand-soft/40 px-3 py-2 text-xs">
        <label className="inline-flex cursor-pointer items-center gap-2 text-foreground">
          <input
            type="checkbox"
            checked={allPicked}
            disabled={retryable.length === 0}
            onChange={(e) => onSelectAll(e.target.checked)}
            aria-label={t("jobs.batchSelectAllRetryable")}
            className="size-4 cursor-pointer rounded border-border accent-brand disabled:cursor-not-allowed"
          />
          {t("jobs.batchSelectAllRetryable")}
        </label>
        <span className="shrink-0 font-medium text-brand-text tabular-nums">
          {needSelection ? t("jobs.batchNoneSelected") : t("jobs.batchSelected", { n })}
        </span>
        {receipt != null ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-brand-text" role="status">
            <Check className="size-3.5 shrink-0" /> {t("jobs.batchRetryReceipt", { n: receipt })}
          </span>
        ) : (
          <>
            {retryable.length > 0 && (
              <span className="text-muted">{t("jobs.batchRetryableHint", { n: retryable.length })}</span>
            )}
            {skipped > 0 && (
              <span className="text-muted">{t("jobs.batchRetryableSkipped", { n: skipped })}</span>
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
                onClick={() => setConfirmOpen(true)}
                disabled={needSelection}
                title={needSelection ? t("jobs.batchNeedSelection") : t("jobs.batchRetrySelectedTitle", { n })}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-1 font-medium text-brand-foreground transition-colors hover:bg-brand-200",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                )}
              >
                <RotateCcw className="size-3.5 shrink-0" /> {t("jobs.batchRetrySelected", { n })}
              </button>
            </>
          )}
        </span>
      </div>

      {confirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
            <h3 className="font-display text-base">{t("jobs.batchRetryConfirmTitle", { n })}</h3>
            <p className="mt-2 text-sm text-muted">{t("jobs.batchRetryConfirmBody")}</p>
            <p className="mt-1 text-xs text-faint">{t("jobs.batchRetryConfirmAfter")}</p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmOpen(false)}
                className="cursor-pointer rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground"
              >
                {t("jobs.retryConfirmCancel")}
              </button>
              <button
                type="button"
                onClick={confirm}
                className="cursor-pointer rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground transition-colors hover:bg-brand-200"
              >
                {t("jobs.batchRetryConfirmConfirm", { n })}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
