"use client";

import { useState } from "react";
import { ChevronDown, Sparkles } from "lucide-react";
import { useJobs } from "@/components/jobs/job-store";
import { CostHint } from "@/components/cost/cost-hint";
import { useEvalEngineMenu, type EvalEngineChoice } from "@/components/eval-engine-menu";
import { useI18n } from "@/lib/i18n/context";

// Auto-pipeline, one click: paste a job URL → fire a real evaluation worker
// (the same kind:"evaluate" that runs modes/oferta.md + writes the A–F report +
// tracker row). The worker pills + assistant cards show progress.
export function QuickEvaluate() {
  const { startJob } = useJobs();
  const [url, setUrl] = useState("");
  const [hint, setHint] = useState("");
  const { t } = useI18n();
  const evalMenu = useEvalEngineMenu();

  function run(choice: EvalEngineChoice = null) {
    const u = url.trim();
    if (!/^https?:\/\//i.test(u)) {
      setHint(t("pipeline.evaluateUrlHint"));
      return;
    }
    startJob({ title: t("jobs.evaluatePastedTitle"), subtitle: u, kind: "evaluate", input: u, page: "/", ...(choice ?? {}) });
    setUrl("");
    setHint(t("pipeline.evaluating"));
  }

  return (
    <div className="mt-7">
      <div className="flex max-w-xl items-center gap-2 rounded-full border border-border bg-surface/70 py-1.5 pl-4 pr-1.5 shadow-sm focus-within:border-brand/50">
        <Sparkles className="size-4 shrink-0 text-brand/70" />
        <input
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            if (hint) setHint("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") run();
          }}
          placeholder={t("pipeline.evaluatePlaceholder")}
          className="min-w-0 flex-1 bg-transparent py-1.5 text-sm outline-none placeholder:text-faint"
        />
        <span className="inline-flex shrink-0 items-stretch overflow-hidden rounded-full bg-brand text-brand-foreground">
          <button
            type="button"
            onClick={() => run()}
            className="px-4 py-1.5 text-sm font-medium transition-colors hover:bg-brand-200"
          >
            {t("pipeline.evaluate")}
          </button>
          <button
            type="button"
            onClick={(e) => evalMenu.toggleAt(e.currentTarget, (choice) => run(choice))}
            aria-label={t("jobs.evalMenuToggle")}
            title={t("jobs.evalMenuToggle")}
            aria-haspopup="menu"
            className="inline-flex w-7 items-center justify-center border-l border-black/15 transition-colors hover:bg-brand-200"
          >
            <ChevronDown className="size-3.5" />
          </button>
        </span>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <CostHint className="text-faint" />
        <span className="text-xs text-faint">{t("pipeline.evaluateNote")}</span>
      </div>
      {hint && <p className="mt-1 text-xs text-faint">{hint}</p>}
      {evalMenu.node}
    </div>
  );
}
