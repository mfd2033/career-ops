"use client";

import { Clock } from "lucide-react";
import { fmtDuration } from "@/lib/format";
import { useI18n } from "@/lib/i18n/context";
import type { EvalTimingEntry } from "@/lib/eval-timing";

// The 评估用时 breakdown (latest eval session, all steps) on the detail
// surfaces: /pipeline/{n} below the report and /jobs/{id} in the info rail /
// info tab. The counted report-delivery steps vs the not-counted delayed ones
// (pdf/answers/tracker, ADR-0016) are visually separated so the total's scope
// is legible without reading the ADR.
const STEP_KEYS: Record<string, string> = {
  extract: "pipeline.timing.step.extract",
  liveness: "pipeline.timing.step.liveness",
  eval: "pipeline.timing.step.eval",
  report: "pipeline.timing.step.report",
  pdf: "pipeline.timing.step.pdf",
  answers: "pipeline.timing.step.answers",
  tracker: "pipeline.timing.step.tracker",
};

const COUNTED_STEPS = ["extract", "liveness", "eval", "report"];

export function EvalTimingPanel({
  entry,
  variant = "default",
}: {
  entry: EvalTimingEntry | null;
  /** "card" = 工作器详情页右栏 / 任务信息标签里的紧凑卡片（已确认原型）。 */
  variant?: "default" | "card";
}) {
  const { t } = useI18n();
  if (!entry || entry.steps.length === 0) return null;
  const stepLabel = (s: string) => {
    const key = STEP_KEYS[s];
    return key ? t(key) : s;
  };
  const counted = entry.steps.filter((s) => COUNTED_STEPS.includes(s.step));
  const deferred = entry.steps.filter((s) => !COUNTED_STEPS.includes(s.step));

  if (variant === "card") {
    return (
      <section className="flex-none rounded-2xl border border-border bg-surface/40 px-[18px] py-4">
        <h3 className="mb-3 flex items-center gap-2 text-[13px] font-semibold text-foreground">
          <Clock className="size-3.5 shrink-0 text-brand" />
          <span>{t("pipeline.timing.title")}</span>
          {entry.finishedAt && (
            <span className="ml-auto text-xs font-normal tabular-nums text-faint">
              {t("pipeline.timing.finishedAt", { date: entry.finishedAt })}
            </span>
          )}
        </h3>
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <span className="text-[22px] leading-[1.2] font-medium tracking-[-0.02em] tabular-nums text-foreground">
            {fmtDuration(entry.duration)}
          </span>
          <span className="text-xs leading-normal text-faint">{t("pipeline.timing.scopeHint")}</span>
        </div>
        <ul className="m-0 mt-3 list-none p-0">
          {counted.map((s, i) => (
            <li
              key={`c-${i}`}
              className="flex items-center justify-between gap-3 border-t border-border/60 py-[7px] text-[13px] first:border-t-0 first:pt-0"
            >
              <span className="text-muted">{stepLabel(s.step)}</span>
              <span className="tabular-nums text-muted">{fmtDuration(s.seconds)}</span>
            </li>
          ))}
          {deferred.length > 0 && (
            <li className="border-0 pt-1.5 pb-0.5 text-xs text-faint">{t("pipeline.timing.deferredHint")}</li>
          )}
          {deferred.map((s, i) => (
            <li
              key={`d-${i}`}
              className="flex items-center justify-between gap-3 border-0 pt-0.5 pb-[7px] text-[13px] text-faint"
            >
              <span>{stepLabel(s.step)}</span>
              <span className="tabular-nums">{fmtDuration(s.seconds)}</span>
            </li>
          ))}
        </ul>
      </section>
    );
  }

  return (
    <div className="mt-8">
      <h2 className="text-xs font-semibold uppercase tracking-[0.2em] text-muted">
        <Clock className="mr-1.5 inline size-3.5" />
        {t("pipeline.timing.title")}
      </h2>
      <div className="mt-3 rounded-2xl border border-border bg-surface/40 px-5 py-4 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="font-display text-xl tabular-nums">{fmtDuration(entry.duration)}</span>
          <span className="text-xs text-faint">{t("pipeline.timing.scopeHint")}</span>
          {entry.finishedAt && (
            <span className="ml-auto text-xs tabular-nums text-faint">
              {t("pipeline.timing.finishedAt", { date: entry.finishedAt })}
            </span>
          )}
        </div>
        <ul className="mt-3 divide-y divide-border/60">
          {counted.map((s, i) => (
            <li key={`c-${i}`} className="flex items-center justify-between py-1.5">
              <span className="text-muted">{stepLabel(s.step)}</span>
              <span className="tabular-nums text-faint">{fmtDuration(s.seconds)}</span>
            </li>
          ))}
          {deferred.length > 0 && (
            <li className="pt-2 text-[11px] text-faint">{t("pipeline.timing.deferredHint")}</li>
          )}
          {deferred.map((s, i) => (
            <li key={`d-${i}`} className="flex items-center justify-between py-1.5 text-faint">
              <span className="text-faint/80">{stepLabel(s.step)}</span>
              <span className="tabular-nums">{fmtDuration(s.seconds)}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
