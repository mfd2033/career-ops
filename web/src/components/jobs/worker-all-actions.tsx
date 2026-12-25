"use client";

import { useMemo } from "react";
import { RotateCcw, Square } from "lucide-react";
import type { Job } from "@/components/jobs/job-store";
import { useI18n } from "@/lib/i18n/context";
import { retryableJobIds, stoppableJobIds } from "@/lib/jobs-filter.mjs";

// ADR-0103 修订 6：整视图 / 整列表的「全部停止 / 全部重试」按钮。
//
// 目标集合直接复用 `stoppableJobIds` / `retryableJobIds`（即 canStopJob /
// canRetryJob 的唯一判定），计数与实际派发集合同源。页面筛选行右侧用 page
// 形态（两个按钮常显，无目标时置灰并说明）；侧栏工作器托盘用 tray 形态
// （空间紧，只渲染有目标的那一个，两者都没有时整行不渲染）。
export type WorkerAllActionRequest = { kind: "stop" | "retry"; targets: Job[] };

export function WorkerAllActionButtons({
  jobs,
  variant,
  onRequest,
}: {
  /** page = 当前筛选视图；tray = 整个工作器列表（合并去重后的结果）。 */
  jobs: Job[];
  variant: "page" | "tray";
  onRequest: (request: WorkerAllActionRequest) => void;
}) {
  const { t } = useI18n();
  const { stoppable, retryable } = useMemo(() => {
    const byId = new Map(jobs.map((job) => [String(job.id), job]));
    const lookup = (ids: string[]) => ids.map((id) => byId.get(id)).filter((job): job is Job => !!job);
    return { stoppable: lookup(stoppableJobIds(jobs)), retryable: lookup(retryableJobIds(jobs)) };
  }, [jobs]);

  if (variant === "tray") {
    if (stoppable.length === 0 && retryable.length === 0) return null;
    return (
      <div className="mt-1.5 flex items-center gap-1.5 px-1">
        {stoppable.length > 0 && (
          <button
            type="button"
            onClick={() => onRequest({ kind: "stop", targets: stoppable })}
            title={t("jobs.trayStopAllTitle", { n: stoppable.length })}
            className="inline-flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-red-500/35 bg-surface px-1.5 py-1 text-[11px] font-medium text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-400"
          >
            <Square className="size-3 shrink-0 fill-current" /> {t("jobs.trayStopAll", { n: stoppable.length })}
          </button>
        )}
        {retryable.length > 0 && (
          <button
            type="button"
            onClick={() => onRequest({ kind: "retry", targets: retryable })}
            title={t("jobs.trayRetryAllTitle", { n: retryable.length })}
            className="inline-flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-brand/40 bg-surface px-1.5 py-1 text-[11px] font-medium text-brand-text transition-colors hover:bg-brand-soft"
          >
            <RotateCcw className="size-3 shrink-0" /> {t("jobs.trayRetryAll", { n: retryable.length })}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => onRequest({ kind: "stop", targets: stoppable })}
        disabled={stoppable.length === 0}
        title={
          stoppable.length === 0
            ? t("jobs.batchStopAllNone")
            : t("jobs.batchStopAllTitle", { n: stoppable.length })
        }
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-red-500/35 bg-surface px-3 py-1 text-xs font-medium text-red-600 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-50 dark:text-red-400"
      >
        <Square className="size-3.5 shrink-0" /> {t("jobs.batchStopAll", { n: stoppable.length })}
      </button>
      <button
        type="button"
        onClick={() => onRequest({ kind: "retry", targets: retryable })}
        disabled={retryable.length === 0}
        title={
          retryable.length === 0
            ? t("jobs.batchRetryAllNone")
            : t("jobs.batchRetryAllTitle", { n: retryable.length })
        }
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-brand/40 bg-surface px-3 py-1 text-xs font-medium text-brand-text transition-colors hover:bg-brand-soft disabled:cursor-not-allowed disabled:opacity-50"
      >
        <RotateCcw className="size-3.5 shrink-0" /> {t("jobs.batchRetryAll", { n: retryable.length })}
      </button>
    </div>
  );
}
