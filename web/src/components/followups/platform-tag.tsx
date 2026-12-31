"use client";

import { platformLabelFor } from "@/lib/followup-platform.mjs";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";

// 招聘平台小标签（批量检查 / 批量自动跟进弹窗用）：与平台筛选 chip 同一份平台表，
// 颜色按平台区分（BOSS 绿 / 智联 蓝 / 猎聘 青 / 前程无忧 琥珀），其余中性。

const TONES: Record<string, string> = {
  boss: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  zhaopin: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  liepin: "bg-cyan-500/15 text-cyan-700 dark:text-cyan-400",
  "51job": "bg-amber-500/15 text-amber-700 dark:text-amber-400",
};

export function PlatformTag({ platform }: { platform: string }) {
  const { t } = useI18n();
  return (
    <span
      className={cn(
        "inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium",
        TONES[platform] ?? "bg-surface-hover text-muted",
      )}
    >
      {platformLabelFor(platform, t("followups.platform.other"))}
    </span>
  );
}
