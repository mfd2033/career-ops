"use client";

import { ChevronDown, Loader2, RotateCcw } from "lucide-react";
import { useJobs } from "@/components/jobs/job-store";
import { useEvalEngineMenu, type EvalEngineChoice } from "@/components/eval-engine-menu";
import { useI18n } from "@/lib/i18n/context";
import { canRetryBatchItem, hasLiveEvaluateForUrl } from "@/lib/batch-item-retry.mjs";
import type { JobItem } from "@/components/jobs/job-store";
import { cn } from "@/lib/cn";

// ADR-0093 决议 1/2/4：批量评估的终态失败子项 → 重试按钮。重试不是重跑父批量，
// 而是把这一条 URL 作为独立单任务 evaluate 工作器重新派发——父批量的失败证据
// 原样保留；同 URL 已有在跑的 evaluate 卡时只剩「重试中…」，防连点重复消费。
// checkup 子项（tracker# key）需要 /api/checkup-request 前哨，本组件由纯函数
// canRetryBatchItem 天然拦掉。
// ADR-0093 修订 1：父批量已终态时，没有 reason 的「结论丢失」占位项也放出按钮
// （父卡还在跑则仍由纯函数拦住，避免与在跑的 worker 重复消费）。
// ADR-0093 修订 2：引擎不再传父批量快照——startJob 自己取派发那一刻的最新模型
// 配置（与整卡重试同口径）。父批量的引擎只用于卡片展示，不再左右重试选什么模型。
export function BatchItemRetryButton({
  item,
  parentTerminal = false,
  className,
}: {
  item: JobItem;
  /** 父批量是否已达终态（done/error）：决定无 reason 的失败项能否重试。 */
  parentTerminal?: boolean;
  className?: string;
}) {
  const { jobs, startJob } = useJobs();
  const { t } = useI18n();
  const evalMenu = useEvalEngineMenu();
  if (!canRetryBatchItem(item, { parentTerminal })) return null;
  if (hasLiveEvaluateForUrl(jobs, item.key)) {
    return (
      <span
        className={cn("inline-flex shrink-0 items-center gap-1 text-[11px] text-faint", className)}
        title={t("jobs.batchItemRetryRunning")}
      >
        <Loader2 className="size-3 animate-spin" /> {t("jobs.batchItemRetryRunning")}
      </span>
    );
  }
  const retry = (choice: EvalEngineChoice = null) => {
    startJob({
      title: t("jobs.batchItemRetryTitle"),
      subtitle: item.key,
      kind: "evaluate",
      input: item.key,
      ...(choice ?? {}),
    });
  };
  return (
    <span className={cn("inline-flex shrink-0 items-stretch", className)}>
      <button
        type="button"
        onClick={(e) => {
          // 子项卡片未来若变可点（成功项才是 Link，本按钮只出现在失败项），
          // 重试绝不触发导航——与 RetryJobButton 同口径。
          e.preventDefault();
          e.stopPropagation();
          retry(null);
        }}
        title={t("jobs.batchItemRetryHint")}
        aria-label={t("jobs.batchItemRetry")}
        className="inline-flex shrink-0 items-center gap-1 rounded-l px-1 py-0.5 text-[11px] text-muted transition-colors hover:bg-surface-hover hover:text-brand"
      >
        <RotateCcw className="size-3 shrink-0" /> {t("jobs.batchItemRetry")}
      </button>
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          evalMenu.toggleAt(e.currentTarget, (choice) => retry(choice));
        }}
        title={t("jobs.evalMenuRetryToggle")}
        aria-label={t("jobs.evalMenuRetryToggle")}
        aria-haspopup="menu"
        className="inline-flex shrink-0 items-center rounded-r border-l border-border px-1 py-0.5 text-muted transition-colors hover:bg-surface-hover hover:text-brand"
      >
        <ChevronDown className="size-3 shrink-0" />
      </button>
      {evalMenu.node}
    </span>
  );
}