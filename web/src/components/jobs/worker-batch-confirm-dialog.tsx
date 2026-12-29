"use client";

import type { Job } from "@/components/jobs/job-store";
import type { EvalEnginePick } from "@/components/eval-engine-menu";
import { EngineSplitBox } from "@/components/engine-split-box";
import { retryItemCount } from "@/lib/job-retry.mjs";
import { useI18n } from "@/lib/i18n/context";

/** 批量工作器动作的一次确认请求；scope 区分「所选」与「全部」两套文案。 */
export type WorkerBatchConfirmRequest = {
  kind: "stop" | "retry";
  scope: "selected" | "all";
  targets: Job[];
  /** 批量菜单勾选的工具组合；缺省 = 走配置页当前设置，不展示分配框。 */
  engines?: EvalEnginePick[];
};

// ADR-0103 修订 5/6：批量停止与批量重试的二次确认弹窗（所选、页内全部、侧栏全部
// 三处共用一份）。沿用行内动作的内嵌弹窗模式（ADR-0057），不用 window.confirm。
// 停止按目标里的运行中 / 排队中分别报数与说明后果；重试只承诺「按当前模型设置
// 重新派发」，不承诺「全部从头重跑」（ADR-0095 后批量评估只重跑失败/无结论项）。
export function WorkerBatchConfirmDialog({
  request,
  onCancel,
  onConfirm,
}: {
  request: WorkerBatchConfirmRequest | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  if (!request || request.targets.length === 0) return null;

  const { kind, scope, targets, engines } = request;
  const n = targets.length;
  const all = scope === "all";

  if (kind === "stop") {
    const running = targets.filter((job) => job.status === "running").length;
    const queued = targets.filter((job) => job.status === "queued").length;
    const queuedOnly = running === 0;
    const title = queuedOnly
      ? t(all ? "jobs.batchStopAllQueuedConfirmTitle" : "jobs.batchStopQueuedConfirmTitle", { n })
      : t(all ? "jobs.batchStopAllConfirmTitle" : "jobs.batchStopConfirmTitle", { n });
    const body = queuedOnly
      ? t("jobs.batchStopQueuedConfirmBody")
      : running > 0 && queued > 0
        ? t("jobs.batchStopMixedConfirmBody", { running, queued })
        : t("jobs.stopConfirmBody");
    const confirm = queuedOnly
      ? t("jobs.batchStopQueuedConfirmConfirm", { n })
      : t("jobs.batchStopConfirmConfirm", { n });
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" role="dialog" aria-modal="true">
        <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
          <h3 className="font-display text-base">{title}</h3>
          <p className="mt-2 text-sm text-muted">{body}</p>
          <p className="mt-1 text-xs text-faint">{t("jobs.stopConfirmAfter")}</p>
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="cursor-pointer rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground"
            >
              {t(all ? "jobs.batchStopAllConfirmCancel" : "jobs.batchStopConfirmCancel")}
            </button>
            <button
              type="button"
              onClick={onConfirm}
              className="cursor-pointer rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-red-700"
            >
              {confirm}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
        <h3 className="font-display text-base">
          {t(all ? "jobs.batchRetryAllConfirmTitle" : "jobs.batchRetryConfirmTitle", { n })}
        </h3>
        <p className="mt-2 text-sm text-muted">{t("jobs.batchRetryConfirmBody")}</p>
        <p className="mt-1 text-xs text-faint">{t("jobs.batchRetryConfirmAfter")}</p>
        {engines && engines.length > 0 && (
          <EngineSplitBox
            engines={engines}
            totalItems={targets.reduce((sum, job) => sum + retryItemCount(job), 0)}
          />
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="cursor-pointer rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground"
          >
            {t("jobs.retryConfirmCancel")}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="cursor-pointer rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground transition-colors hover:bg-brand-200"
          >
            {t(all ? "jobs.batchRetryAllConfirmConfirm" : "jobs.batchRetryConfirmConfirm", { n })}
          </button>
        </div>
      </div>
    </div>
  );
}
