"use client";

import { useI18n } from "@/lib/i18n/context";
import { distributeCounts, engineSlots } from "@/lib/batch-engines.mjs";
import { cliDisplayName } from "@/lib/cli-labels.mjs";
import type { EvalEnginePick } from "@/components/eval-engine-menu";
import { cn } from "@/lib/cn";

/**
 * 确认弹窗里的「工具与模型分配」框（已确认原型）：逐工具列出所用模型与分到的
 * 项数，并说明按顺序轮流分配到哪些序号。只在批量操作确实选了工具组合时渲染
 * （未选 = 走配置页当前设置，没有可展示的组合）。
 */
export function EngineSplitBox({
  engines,
  totalItems,
}: {
  engines: EvalEnginePick[];
  totalItems: number;
}) {
  const { t } = useI18n();
  if (!Array.isArray(engines) || engines.length === 0) return null;
  const total = Math.max(0, Math.trunc(totalItems) || 0);
  const counts = distributeCounts(total, engines);
  const slots = engineSlots(total, engines);
  const sepItems = t("jobs.evalMenuDistSepItems");
  const sepLines = t("jobs.evalMenuDistSepLines");
  const lines = engines
    .map((e, i) =>
      slots[i].length > 0
        ? t("jobs.evalMenuDistSlot", { items: slots[i].join(sepItems), name: cliDisplayName(e.cliId) })
        : null,
    )
    .filter((line): line is string => !!line);

  return (
    <div className="mt-3.5 rounded-[10px] border border-border bg-surface-hover/60 px-3 py-2.5">
      <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-muted">
        <span>{t("jobs.engineDistTitle")}</span>
        <span className="font-normal tabular-nums text-faint">{t("jobs.engineDistTotal", { n: total })}</span>
      </div>
      <ul className="mt-2 grid gap-1.5">
        {engines.map((e, i) => (
          <li key={e.cliId} className="flex items-center justify-between gap-3 text-xs text-foreground">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <i
                className={cn("size-1.5 shrink-0 rounded-full", i % 2 === 0 ? "bg-brand" : "bg-muted")}
                aria-hidden="true"
              />
              <span className="truncate font-medium">{cliDisplayName(e.cliId)}</span>
              {e.model && <span className="truncate font-mono text-[10.5px] text-faint">{e.model}</span>}
            </span>
            <span className="shrink-0 whitespace-nowrap tabular-nums text-muted">
              {t("jobs.engineDistItems", { n: counts[i] ?? 0 })}
            </span>
          </li>
        ))}
      </ul>
      {lines.length > 0 && engines.length > 1 && (
        <p className="mt-2 text-[10.5px] leading-[1.55] text-faint">
          {t("jobs.evalMenuDistNote", { lines: lines.join(sepLines) })}
        </p>
      )}
    </div>
  );
}
