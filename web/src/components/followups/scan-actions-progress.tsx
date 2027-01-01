"use client";

import { Check, Circle, Loader2, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { platformLabelFor } from "@/lib/followup-platform.mjs";
import { useI18n } from "@/lib/i18n/context";

// 三站扫描的逐动作进度视图：进度条 + 当前动作一行 + 可选「准备回复话术」行 + 每站动作清单卡片。
// 批量自动跟进「识别同一 HR」（batch-auto-dialog）和「正在检查聊天记录」（batch-check-dialog）共用，
// 数据来自 followup-batch.mjs 的 summarizeAutoProbeProgress / summarizeCheckProgress。

export type ScanActionStepView = {
  code: string;
  status: "done" | "active" | "wait" | "fail" | "skip";
  extra: Record<string, unknown>;
};
export type ScanActionPlatformView = {
  platform: string;
  status: "wait" | "active" | "done" | "failed";
  step: string;
  extra: Record<string, unknown>;
  steps: ScanActionStepView[];
};
export type ScanActionSummary = {
  percent: number;
  completed: number;
  total: number;
  prep?: { total: number; done: number; status: "done" | "active" };
  platforms: ScanActionPlatformView[];
  current: ScanActionPlatformView | null;
};

/** 动作清单文案与当前动作文本：弹窗默认共用 followups.batch.scan.* 这一套 i18n 键；
 *  「查同 HR 多职位」按 stepKey 换成自己的四站统一动作键（followups.batch.sameHr.step.*）。 */
export function useScanActionText(options?: { stepKey?: (platform: string, code: string) => string }) {
  const { t } = useI18n();
  const platformLabel = (platform: string) => platformLabelFor(platform, platform);
  const stepKey = options && options.stepKey ? options.stepKey : (platform: string, code: string) => `followups.batch.scan.step.${platform}.${code}`;
  const stepLabel = (platform: string, code: string) => t(stepKey(platform, code));
  const failReason = (reason?: string) => {
    if (reason === "no-sessions") return t("followups.batch.scan.failReason.noSessions");
    if (reason === "drawer-unavailable") return t("followups.batch.scan.failReason.drawer");
    if (reason === "liepin-timeout") return t("followups.batch.scan.failReason.liepinTimeout");
    return t("followups.batch.scan.failReason.other");
  };
  /** 动作右侧的小字：打开方式（复用/新建）、等到的条数、已加载条数、逐条核对进度、已核对行数、失败原因。 */
  const stepExtra = (
    platform: string,
    code: string,
    status: string,
    extra: Record<string, unknown> | undefined,
  ) => {
    if (!extra) return "";
    if (status === "fail") return failReason(typeof extra.reason === "string" ? extra.reason : "");
    if (code === "opening" && typeof extra.detail === "string" && extra.detail) {
      return t(extra.detail === "reuse" ? "followups.batch.scan.extra.reuse" : "followups.batch.scan.extra.newTab");
    }
    if (code === "matching" && typeof extra.sessionsTotal === "number") {
      return t("followups.batch.scan.extra.ratio", {
        done: Number(extra.sessionsDone) || 0,
        total: extra.sessionsTotal,
      });
    }
    if ((code === "verifying" || code === "reading") && typeof extra.rowTotal === "number") {
      // 逐行核对职位状态（verifying）与「查同 HR 多职位」逐条读详情（reading）都按已读行数 / 总行数显示
      return t("followups.batch.scan.extra.rows", {
        done: typeof extra.done === "number" ? extra.done : 0,
        total: extra.rowTotal,
      });
    }
    if (code === "expanding" && typeof extra.count === "number") {
      return t("followups.batch.scan.extra.loaded", { n: extra.count });
    }
    if ((code === "waiting" || code === "reading") && typeof extra.count === "number") {
      return t("followups.batch.scan.extra.items", { n: extra.count });
    }
    return "";
  };
  /** 当前正在做的那句话：准备话术 → 某站 · 某动作（带上这个动作自己的进度）。 */
  const currentText = (summary: ScanActionSummary | null) => {
    if (!summary) return t("followups.batch.auto.probing");
    if (summary.prep && summary.prep.status === "active") return t("followups.batch.scan.prepping");
    const current = summary.current;
    if (!current) return t("followups.batch.auto.probing");
    const stepText = stepLabel(current.platform, current.step);
    const extra = stepExtra(current.platform, current.step, current.status, current.extra);
    return `${platformLabel(current.platform)} · ${stepText}${extra ? `（${extra}）` : ""}…`;
  };
  /** 紧凑进度里每站一句话：已完成 / 进行中+当前动作进度 / 没扫到 / 待开始。 */
  const compactState = (p: ScanActionPlatformView) => {
    if (p.status === "done") return t("followups.batch.scan.status.done");
    if (p.status === "failed") return t("followups.batch.scan.status.failed");
    if (p.status === "active") {
      const stepText = stepLabel(p.platform, p.step);
      const extra = stepExtra(p.platform, p.step, p.status, p.extra);
      return extra ? `${stepText} ${extra}` : stepText;
    }
    return t("followups.batch.scan.status.wait");
  };
  return { platformLabel, stepLabel, stepExtra, currentText, compactState };
}

const EXTRA_CLASS: Record<string, string> = {
  active: "font-medium text-brand-text",
  fail: "text-amber-700 dark:text-amber-300",
  done: "text-faint",
  wait: "text-faint",
};

/** 进度条 + 当前动作 + 动作清单（准备行可选）。stepKey 可换一套动作文案键；
 *  showRowLabel 在当前动作下加一行「当前：职位（#编号）」（「查同 HR 多职位」逐条读详情用）。 */
export function ScanActionsProgress({
  summary,
  showPrep = false,
  stepKey,
  showRowLabel = false,
}: {
  summary: ScanActionSummary;
  showPrep?: boolean;
  stepKey?: (platform: string, code: string) => string;
  showRowLabel?: boolean;
}) {
  const { t } = useI18n();
  const { platformLabel, stepLabel, stepExtra, currentText } = useScanActionText({ stepKey });
  const currentRowLabel =
    showRowLabel && summary.current && typeof summary.current.extra?.rowLabel === "string"
      ? summary.current.extra.rowLabel
      : "";
  return (
    <>
      <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-hover">
        <div
          className="h-full rounded-full bg-brand transition-[width] duration-200"
          style={{ width: `${summary.percent}%` }}
        />
      </div>
      <div className="mt-2 flex items-center gap-2 text-xs text-muted">
        <Loader2 className="size-3.5 shrink-0 animate-spin" />
        <span>{currentText(summary)}</span>
        <span className="ml-auto whitespace-nowrap tabular-nums text-faint">
          {summary.completed} / {summary.total}
        </span>
      </div>
      {currentRowLabel && (
        <p className="mt-0.5 ml-[22px] text-[11px] tabular-nums text-faint">
          {t("followups.batch.sameHr.currentRow", { label: currentRowLabel })}
        </p>
      )}

      {showPrep && summary.prep && summary.prep.total > 0 && (
        <div className="mt-3 flex items-center gap-1.5 px-0.5 text-xs">
          {summary.prep.status === "done" ? (
            <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-brand-text" />
          )}
          <span className={summary.prep.status === "done" ? "text-muted" : "font-medium text-foreground"}>
            {t("followups.batch.scan.step.prep")}
          </span>
          <span className="ml-auto text-[11px] tabular-nums text-faint">
            {summary.prep.done} / {summary.prep.total}
          </span>
        </div>
      )}

      {summary.platforms.map((p) => {
        const skippedCount = p.steps.filter((s) => s.status === "skip").length;
        return (
          <div
            key={p.platform}
            className={cn(
              "mt-2 rounded-[10px] border px-3 py-2",
              p.status === "active"
                ? "border-brand bg-brand-soft"
                : p.status === "failed"
                  ? "border-amber-500/35 bg-surface"
                  : "border-border bg-surface",
            )}
          >
            <div className="flex items-center gap-2 text-[13px] font-semibold leading-tight">
              <span>{platformLabel(p.platform)}</span>
              <span
                className={cn(
                  "ml-auto whitespace-nowrap rounded-full px-2 py-px text-[11px] font-medium",
                  p.status === "done" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                  p.status === "active" && "bg-surface font-semibold text-brand-text",
                  p.status === "wait" && "border border-border bg-surface text-faint",
                  p.status === "failed" && "bg-amber-500/10 text-amber-700 dark:text-amber-300",
                )}
              >
                {t(
                  p.status === "active"
                    ? "followups.batch.scan.status.now"
                    : p.status === "done"
                      ? "followups.batch.scan.status.done"
                      : p.status === "failed"
                        ? "followups.batch.scan.status.failed"
                        : "followups.batch.scan.status.wait",
                )}
              </span>
            </div>
            {p.steps.map((step) => {
              if (step.status === "skip") return null;
              const extraText = stepExtra(p.platform, step.code, step.status, step.extra);
              return (
                <div
                  key={step.code}
                  className={cn(
                    "flex items-start gap-1.5 pt-0.5 text-xs leading-[1.5]",
                    step.status === "done" && "text-muted",
                    step.status === "active" && "font-medium text-foreground",
                    step.status === "wait" && "text-faint",
                    step.status === "fail" && "font-medium text-amber-700 dark:text-amber-300",
                  )}
                >
                  {step.status === "done" && (
                    <Check className="mt-[3px] size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                  {step.status === "active" && (
                    <Loader2 className="mt-[3px] size-3.5 shrink-0 animate-spin text-brand-text" />
                  )}
                  {step.status === "wait" && <Circle className="mt-[3px] size-3.5 shrink-0 text-faint" />}
                  {step.status === "fail" && <X className="mt-[3px] size-3.5 shrink-0" />}
                  <span className="min-w-0">{stepLabel(p.platform, step.code)}</span>
                  {extraText && (
                    <span
                      className={cn(
                        "ml-auto whitespace-nowrap pl-2 text-[11px] tabular-nums",
                        EXTRA_CLASS[step.status] ?? "text-faint",
                      )}
                    >
                      {extraText}
                    </span>
                  )}
                </div>
              );
            })}
            {p.status === "failed" && skippedCount > 0 && (
              <div className="pl-[19px] pt-0.5 text-[11px] text-faint">
                {t("followups.batch.scan.skipNote", { n: skippedCount })}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
