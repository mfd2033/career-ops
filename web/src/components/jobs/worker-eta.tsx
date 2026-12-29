"use client";

import { useEffect, useMemo, useState } from "react";
import { Clock } from "lucide-react";
import { estimateRemainingEta, etaDurationParts } from "@/lib/worker-eta.mjs";
import { fmtStartedAt } from "@/lib/started-at.mjs";
import { useI18n } from "@/lib/i18n/context";

type EtaJob = {
  status?: string;
  kind?: string;
  cliId?: string;
  startedAt?: number;
  runningStartedAt?: number;
};

type RunRow = {
  kind?: string;
  status?: string;
  startedAt?: number;
  finishedAt?: number;
};

const DEFAULT_CONCURRENCY = 4;

// 历史台账与并发上限是低频变化的只读数据：模块级 promise 缓存，多个挂载点
// （/jobs 页 + 侧栏托盘）共享一次请求；工作器完成后清缓存重读（同
// eval-duration-client 的 co-job-done 重验证口径）。
let runsCache: Promise<RunRow[]> | null = null;
let concurrencyCache: Promise<number> | null = null;

function loadRuns(): Promise<RunRow[]> {
  if (!runsCache) {
    runsCache = fetch("/api/runs/history", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { runs: [] }))
      .then((data: { runs?: unknown }) => (Array.isArray(data.runs) ? (data.runs as RunRow[]) : []))
      .catch(() => []);
  }
  return runsCache;
}

function loadConcurrency(): Promise<number> {
  if (!concurrencyCache) {
    concurrencyCache = fetch("/api/config", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : {}))
      .then((data: { concurrencyPool?: unknown }) =>
        typeof data.concurrencyPool === "number" &&
        Number.isInteger(data.concurrencyPool) &&
        data.concurrencyPool >= 1
          ? data.concurrencyPool
          : DEFAULT_CONCURRENCY,
      )
      .catch(() => DEFAULT_CONCURRENCY);
  }
  return concurrencyCache;
}

function useRunsHistory(): RunRow[] | null {
  const [runs, setRuns] = useState<RunRow[] | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let live = true;
    loadRuns().then((rows) => {
      if (live) setRuns(rows);
    });
    return () => {
      live = false;
    };
  }, [revision]);
  useEffect(() => {
    const onSettled = () => {
      runsCache = null;
      setRevision((r) => r + 1);
    };
    window.addEventListener("co-job-done", onSettled);
    return () => window.removeEventListener("co-job-done", onSettled);
  }, []);
  return runs;
}

function useConcurrencyPool(): number {
  const [value, setValue] = useState(DEFAULT_CONCURRENCY);
  useEffect(() => {
    let live = true;
    loadConcurrency().then((n) => {
      if (live) setValue(n);
    });
    return () => {
      live = false;
    };
  }, []);
  return value;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function formatEtaDuration(
  seconds: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const parts = etaDurationParts(seconds);
  if (parts.unit === "underMinute") return t("jobs.etaUnderMinute");
  if (parts.unit === "minutes") return t("jobs.etaMinutes", { n: parts.minutes });
  if (parts.unit === "hours") return t("jobs.etaHours", { h: parts.hours });
  return t("jobs.etaHoursMinutes", { h: parts.hours, m: parts.minutes });
}

/**
 * 工作器剩余任务（运行中 + 排队中）的预计完成时间。
 * 放在 /jobs 页头与侧栏托盘两处，口径共用；无剩余任务或无历史用时数据时整行隐藏。
 */
export function WorkerEtaSummary({
  jobs,
  variant,
}: {
  jobs: EtaJob[];
  variant: "page" | "tray";
}) {
  const { t } = useI18n();
  const runs = useRunsHistory();
  const concurrency = useConcurrencyPool();
  const activeJobs = useMemo(
    () => jobs.filter((job) => job.status === "running" || job.status === "queued"),
    [jobs],
  );
  const active = activeJobs.length > 0;
  const now = useNow(active);
  const eta = useMemo(() => {
    if (!active || !runs) return null;
    return estimateRemainingEta({ activeJobs, runs, concurrency, nowMs: now });
  }, [active, activeJobs, runs, concurrency, now]);
  if (!eta) return null;
  const time = fmtStartedAt(eta.finishAtMs, now);
  if (!time) return null;
  const duration = formatEtaDuration(eta.remainingSeconds, t);
  const about = t("jobs.etaAbout", { duration });
  const text =
    variant === "page"
      ? t("jobs.etaSummary", { n: eta.remainingCount, time, duration: about })
      : t("jobs.etaTray", { time, duration: about });
  if (variant === "page") {
    return (
      <p
        className="mt-1.5 flex items-center gap-1 text-xs text-muted tabular-nums"
        title={t("jobs.etaHint")}
      >
        <Clock className="size-3 shrink-0 text-faint" />
        {text}
      </p>
    );
  }
  return (
    <div
      className="mt-1 flex items-center gap-1 px-1 text-[10px] text-faint tabular-nums"
      title={t("jobs.etaHint")}
    >
      <Clock className="size-2.5 shrink-0" />
      {text}
    </div>
  );
}
