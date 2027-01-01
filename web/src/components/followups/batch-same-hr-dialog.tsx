"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ExternalLink, Loader2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { PlatformTag } from "@/components/followups/platform-tag";
import { ScanActionsProgress, type ScanActionSummary } from "@/components/followups/scan-actions-progress";
import { extRequest, onExtEvent } from "@/lib/ext-bridge";
import { platformKeyFor, platformLabelFor } from "@/lib/followup-platform.mjs";
import {
  applySameHrProgress,
  buildSameHrDiscardNote,
  buildSameHrDiscardPlan,
  buildSameHrGroups,
  initSameHrProgress,
  JOB_UNAVAILABLE_STATUS,
  keepStillTracked,
  SAME_HR_OFFLINE_STATUS_NOTE,
  SAME_HR_PLATFORM_ORDER,
  sameHrKeptNum,
  sameHrReasonKey,
  summarizeSameHrProgress,
} from "@/lib/followup-batch.mjs";
import type { CadenceEntry } from "@/lib/followups";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";

// 「查同 HR 多职位」独立弹窗（跟进页批量操作条 → 查同 HR 多职位）。
// 读：扩展逐站读职位详情页的招聘者姓名 / 职称 / 公司 / 沟通按钮文案
//     （BOSS、智联「继续沟通」，猎聘「继续聊」，前程无忧「已投递」＝已沟通过）。
// 归组：web 侧纯函数 buildSameHrGroups 按「平台 + 公司 + 招聘者姓名」组 ≥2 个职位的组。
// 写：用户为每组点选保留哪个职位（默认选职位页显示已沟通的那条），确认后其余走
//     POST /api/status → Discarded（备注「同一HR保留 #编号，其余标已放弃」）；不发送任何消息。

// 四站逐条读详情页，前程无忧每条还要开标签页等渲染，给足 15 分钟
const SAME_HR_TIMEOUT_MS = 900_000;

export type BatchSameHrScope = { mode: "selected" | "all"; rows: CadenceEntry[] };

type ExtRowResult = {
  ok?: boolean;
  hrName?: string;
  hrTitle?: string;
  company?: string;
  cta?: string;
  isFriend?: boolean;
  reason?: string;
};

type CheckRow = CadenceEntry & { platform: string };

type SameHrEntry = CheckRow & {
  hrName: string;
  hrTitle: string;
  talk: "yes" | "no" | "na";
  signal: string;
};

type SameHrGroup = {
  key: string;
  hrName: string;
  hrTitle: string;
  company: string;
  platform: string;
  rows: SameHrEntry[];
};

type UnknownItem = { row: CheckRow; reason: string };

function sameHrStepKey(_platform: string, code: string) {
  return `followups.batch.sameHr.step.${code}`;
}

export function BatchSameHrDialog({
  scope,
  onClose,
  onChanged,
  onToast,
}: {
  scope: BatchSameHrScope;
  onClose: () => void;
  onChanged: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<"checking" | "results">("checking");
  const [results, setResults] = useState<Record<number, ExtRowResult>>({});
  const [extError, setExtError] = useState("");
  const [activeTab, setActiveTab] = useState<"groups" | "unknown" | "unique">("groups");
  const [keepByHr, setKeepByHr] = useState<Record<string, number>>({});
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [done, setDone] = useState<{ keeps: number[]; discards: number } | null>(null);
  const stoppedRef = useRef(false);

  // 打开时 / 扫完时 / 弹窗开着期间别处改了状态都重取当前跟进列表：已不在列表里的行不查、不写回
  const [liveStatus, setLiveStatus] = useState<Map<number, string> | null>(null);
  const loadLiveNums = useCallback(async (): Promise<Map<number, string> | null> => {
    try {
      const res = await fetch("/api/followups?full=1");
      if (!res.ok) return null;
      const data = (await res.json()) as { available?: boolean; entries?: { num?: number; status?: string }[] };
      if (!data?.available || !Array.isArray(data.entries)) return null;
      const statusByNum = new Map<number, string>();
      for (const e of data.entries) {
        if (typeof e.num === "number") statusByNum.set(e.num, String(e.status ?? "").toLowerCase());
      }
      setLiveStatus(statusByNum);
      return statusByNum;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    let timer: number | null = null;
    const onDataChanged = () => {
      if (timer !== null) clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void loadLiveNums();
      }, 300);
    };
    window.addEventListener("co-data-changed", onDataChanged);
    return () => {
      window.removeEventListener("co-data-changed", onDataChanged);
      if (timer !== null) clearTimeout(timer);
    };
  }, [loadLiveNums]);

  const liveNums = useMemo(() => (liveStatus ? new Set(liveStatus.keys()) : null), [liveStatus]);
  const activeRows = useMemo(() => keepStillTracked(scope.rows, liveNums) as CadenceEntry[], [scope.rows, liveNums]);
  const checkRows = useMemo<CheckRow[]>(
    () =>
      activeRows
        .map((entry) => ({ ...entry, platform: platformKeyFor(entry.postingUrl ?? null) }))
        .filter((r) => SAME_HR_PLATFORM_ORDER.includes(r.platform)),
    [activeRows],
  );

  const payload = useMemo(
    () =>
      checkRows.map((r) => ({
        num: r.num,
        platform: r.platform,
        url: r.postingUrl ?? "",
        role: r.role,
      })),
    [checkRows],
  );

  const [progress, setProgress] = useState(() => initSameHrProgress(payload));
  const prog = summarizeSameHrProgress(progress) as ScanActionSummary;

  useEffect(() => {
    stoppedRef.current = false;
    void loadLiveNums();
    if (!payload.length) {
      setPhase("results");
      return;
    }
    const offProgress = onExtEvent((event, data) => {
      if (event !== "followup-progress" || stoppedRef.current) return;
      if (!data || typeof data !== "object") return;
      setProgress((prev) => applySameHrProgress(prev, data));
    });
    (async () => {
      const res = await extRequest({ type: "followup-same-hr-check", rows: payload }, SAME_HR_TIMEOUT_MS);
      if (stoppedRef.current) return;
      if (res.ok === true) {
        const r = res.results && typeof res.results === "object" ? (res.results as Record<string, ExtRowResult>) : {};
        setResults(r);
      } else {
        // 扩展未装 / 未重载 / 超时：整批按无法判定（扩展不可用）呈现，不当作没有重复
        setExtError(typeof res.error === "string" && res.error ? res.error : "ext-unavailable");
        const failed: Record<number, ExtRowResult> = {};
        for (const p of payload) failed[p.num] = { ok: false, reason: "ext-unavailable" };
        setResults(failed);
      }
      void loadLiveNums();
      setPhase("results");
    })();
    return () => {
      stoppedRef.current = true;
      offProgress();
    };
    // 只在打开时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const grouped = useMemo(() => {
    const byNum: Record<number, ExtRowResult> = {};
    for (const [k, v] of Object.entries(results)) byNum[Number(k)] = v;
    return buildSameHrGroups(checkRows, byNum) as {
      entries: SameHrEntry[];
      groups: SameHrGroup[];
      unknown: UnknownItem[];
      unique: SameHrEntry[];
    };
  }, [checkRows, results]);

  const groups = grouped.groups;
  // 检查发现已下线的职位：自动改成「职位已失效」（只做一次；写路失败留在无法判定列表里）
  const offlineMarkedRef = useRef<Set<number>>(new Set());
  const [offlineDone, setOfflineDone] = useState<Set<number>>(new Set());
  useEffect(() => {
    if (phase !== "results") return;
    const pending = grouped.unknown.filter((u) => u.reason === "job-offline" && !offlineMarkedRef.current.has(u.row.num));
    if (!pending.length) return;
    void (async () => {
      const live = await loadLiveNums();
      const marked: number[] = [];
      let changed = false;
      for (const u of pending) {
        const num = u.row.num;
        offlineMarkedRef.current.add(num);
        if (live && !live.has(num)) continue;
        try {
          const res = await fetch("/api/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ n: String(num), status: JOB_UNAVAILABLE_STATUS, note: SAME_HR_OFFLINE_STATUS_NOTE }),
          });
          if (res.ok) {
            marked.push(num);
            changed = true;
          }
        } catch {
          /* 写状态失败不拦，仍留在无法判定列表里 */
        }
      }
      if (marked.length) {
        setOfflineDone((prev) => {
          const next = new Set(prev);
          for (const n of marked) next.add(n);
          return next;
        });
      }
      if (changed) onChanged();
    })();
  }, [phase, grouped.unknown, loadLiveNums, onChanged]);
  const unknown = useMemo(() => {
    const platformByNum = new Map(checkRows.map((r) => [r.num, r]));
    return grouped.unknown
      .map((u) => {
        const row = platformByNum.get(u.row.num);
        return row ? { row, reason: u.reason } : null;
      })
      .filter((x): x is UnknownItem => x != null)
      .filter((x) => !(x.reason === "job-offline" && offlineDone.has(x.row.num)));
  }, [grouped.unknown, checkRows, offlineDone]);
  const uniqueCount = grouped.unique.length;
  const totalGroupRows = groups.reduce((n, g) => n + g.rows.length, 0);
  const discardCount = totalGroupRows - groups.length;

  const confirm = async () => {
    const plan = buildSameHrDiscardPlan(groups, keepByHr) as {
      keepNums: number[];
      discards: { row: SameHrEntry; keepNum: number }[];
    };
    if (!plan.discards.length) {
      setDone({ keeps: plan.keepNums, discards: 0 });
      return;
    }
    setApplying(true);
    setApplyError(null);
    const live = await loadLiveNums();
    let written = 0;
    try {
      for (const item of plan.discards) {
        if (live && !live.has(item.row.num)) continue;
        const res = await fetch("/api/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            n: String(item.row.num),
            status: "Discarded",
            note: buildSameHrDiscardNote(item.keepNum),
          }),
        });
        if (!res.ok) throw new Error("status-failed");
        written++;
      }
      setDone({ keeps: plan.keepNums, discards: written });
      onToast(
        t("followups.batch.sameHr.appliedToast", {
          keeps: plan.keepNums.map((n) => `#${n}`).join("、"),
          discards: written,
        }),
      );
      onChanged();
    } catch {
      setApplyError(t("followups.batch.sameHr.applyError"));
      if (written > 0) onChanged();
      void loadLiveNums();
    } finally {
      setApplying(false);
    }
  };

  const stopCheck = () => {
    onClose();
    onToast(t("followups.batch.check.stopped"));
  };

  const platformCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of payload) counts[r.platform] = (counts[r.platform] || 0) + 1;
    return SAME_HR_PLATFORM_ORDER.filter((p) => counts[p]).map((p) => `${platformLabelFor(p, p)} ${counts[p]}`);
  }, [payload]);

  const scopeText =
    scope.mode === "all"
      ? t("followups.batch.sameHr.scopeAll", { n: payload.length })
      : t("followups.batch.sameHr.scopeSelected", { n: scope.rows.length });

  const tabBtn = (key: typeof activeTab, label: string, count: number) => (
    <button
      key={key}
      type="button"
      onClick={() => setActiveTab(key)}
      className={cn(
        "-mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
        activeTab === key ? "border-brand text-foreground" : "border-transparent text-muted hover:text-foreground",
      )}
    >
      {label} <span className="text-faint tabular-nums">{count}</span>
    </button>
  );

  const talkBadge = (r: SameHrEntry) => {
    const label =
      r.talk === "yes"
        ? t("followups.batch.sameHr.talkYes")
        : r.talk === "no"
          ? t("followups.batch.sameHr.talkNo")
          : t("followups.batch.sameHr.talkNa");
    const tip =
      r.talk === "yes"
        ? t("followups.batch.sameHr.tipYes")
        : r.talk === "no"
          ? t("followups.batch.sameHr.tipNo")
          : t("followups.batch.sameHr.tipNa");
    const signal = r.signal ? t("followups.batch.sameHr.talkSignal", { signal: r.signal }) : "";
    return (
      <span
        title={tip}
        className={cn(
          "inline-block whitespace-nowrap rounded-full px-1.5 py-px text-[11px] font-medium leading-[1.5]",
          r.talk === "yes" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
          r.talk === "no" && "bg-surface-hover text-muted",
          r.talk === "na" && "border border-border text-faint",
        )}
      >
        {label}
        {signal}
      </span>
    );
  };

  const jobLink = (r: CheckRow) => {
    const url = r.postingUrl ?? "";
    if (!url) {
      return <span className="font-semibold text-foreground">{r.role}</span>;
    }
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        title={t("followups.batch.sameHr.openJob")}
        className="inline-flex items-center gap-1 font-semibold text-brand-text underline decoration-dotted underline-offset-2 hover:decoration-solid"
      >
        {r.role}
        <ExternalLink className="size-3 shrink-0" aria-hidden />
      </a>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !applying) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={phase === "checking" ? t("followups.batch.sameHr.title") : t("followups.batch.sameHr.resultsTitle")}
        className="hide-scrollbar max-h-[calc(100dvh-2rem)] w-full max-w-2xl overflow-y-auto rounded-2xl border border-border bg-surface p-5 shadow-xl"
      >
        {phase === "checking" ? (
          <>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-lg">{t("followups.batch.sameHr.title")}</h2>
                <p className="mt-0.5 text-sm text-muted">{scopeText}</p>
              </div>
              <button
                type="button"
                onClick={stopCheck}
                aria-label={t("followups.close")}
                className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
            <div className="mt-3">
              <ScanActionsProgress
                summary={prog}
                stepKey={sameHrStepKey}
                showRowLabel
                showPrep={false}
              />
            </div>
            <p className="mt-3 rounded-md border-l-2 border-faint bg-surface-hover px-2.5 py-1.5 text-[11px] leading-relaxed text-muted">
              {t("followups.batch.sameHr.hint")}
            </p>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={stopCheck}
                className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground"
              >
                {t("followups.batch.check.stop")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-lg">{t("followups.batch.sameHr.resultsTitle")}</h2>
                <p className="mt-0.5 text-sm text-muted">{scopeText}</p>
                {platformCounts.length > 0 && (
                  <p className="mt-0.5 text-[11px] text-faint">{platformCounts.join(" / ")}</p>
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                disabled={applying}
                aria-label={t("followups.close")}
                className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="mt-3 flex flex-wrap gap-1.5">
              <span
                className={cn(
                  "inline-block rounded-md px-1.5 py-0.5 text-xs font-semibold tabular-nums",
                  (done ? 0 : groups.length) > 0 ? "bg-brand-soft text-brand-text" : "bg-surface-hover text-muted",
                )}
              >
                {t("followups.batch.sameHr.tab.groups")} {done ? 0 : groups.length}
              </span>
              <Badge tone={unknown.length ? "warn" : "muted"}>
                {t("followups.batch.sameHr.tab.unknown")} {unknown.length}
              </Badge>
              <Badge tone="muted">
                {t("followups.batch.sameHr.tab.unique")} {uniqueCount}
              </Badge>
            </div>
            {extError && (
              <p className="mt-2 text-xs text-red-500">
                {t("followups.batch.sameHr.extFailed", { error: extError })}
              </p>
            )}
            {offlineDone.size > 0 && (
              <p className="mt-2 text-[11px] leading-relaxed text-muted">
                {t("followups.batch.sameHr.offlineMarked", { n: offlineDone.size })}
              </p>
            )}

            <div className="mt-3 flex flex-wrap gap-1 border-b border-border">
              {tabBtn("groups", t("followups.batch.sameHr.tab.groups"), done ? 0 : groups.length)}
              {tabBtn("unknown", t("followups.batch.sameHr.tab.unknown"), unknown.length)}
              {tabBtn("unique", t("followups.batch.sameHr.tab.unique"), uniqueCount)}
            </div>

            <div className="mt-3">
              {activeTab === "groups" && (
                <>
                  {done ? (
                    <div className="rounded-[10px] border border-border bg-surface-hover p-3.5 text-center text-[13px] leading-relaxed text-muted">
                      <b className="text-foreground">
                        {t("followups.batch.sameHr.doneSummary", {
                          groups: done.keeps.length,
                          keeps: done.keeps.map((n) => `#${n}`).join("、"),
                          discards: done.discards,
                        })}
                      </b>
                      <span className="mt-1 block text-[11px] text-faint">{t("followups.batch.sameHr.doneNote")}</span>
                    </div>
                  ) : groups.length === 0 ? (
                    <Empty>{t("followups.batch.sameHr.groupsEmpty")}</Empty>
                  ) : (
                    <>
                      <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.sameHr.resultHint")}</p>
                      <div className="mt-2 flex flex-col gap-2">
                        {groups.map((g) => {
                          const kept = sameHrKeptNum(g, keepByHr);
                          const talked = g.rows.find((r) => r.talk === "yes");
                          return (
                            <div
                              key={g.key}
                              className="rounded-[10px] border border-border border-l-[3px] border-l-brand bg-surface p-2.5"
                            >
                              <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
                                <span className="rounded-full bg-brand-soft px-2 py-px text-[11px] font-medium text-brand-text">
                                  {t("followups.batch.sameHr.sameHrPill")}
                                </span>
                                <b>{g.hrName}</b>
                                {g.hrTitle && <span className="text-[11px] text-faint">{g.hrTitle}</span>}
                                <span className="inline-flex flex-wrap items-center gap-1.5 text-xs text-faint">
                                  · {t("followups.batch.sameHr.groupMeta", { company: g.company || "—", n: g.rows.length })}
                                  <PlatformTag platform={g.platform} />
                                </span>
                              </div>
                              <div className="mt-1.5 flex flex-col gap-1.5">
                                {g.rows.map((r) => {
                                  const on = kept === r.num;
                                  return (
                                    <label
                                      key={r.num}
                                      className={cn(
                                        "flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[13px] transition-colors",
                                        on ? "border-brand bg-brand-soft" : "border-border bg-surface hover:bg-surface-hover",
                                      )}
                                    >
                                      <input
                                        type="radio"
                                        name={`samehr-keep-${g.key}`}
                                        checked={on}
                                        onChange={() => setKeepByHr((prev) => ({ ...prev, [g.key]: r.num }))}
                                        className="size-3.5 shrink-0 cursor-pointer accent-brand"
                                      />
                                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                                        {jobLink(r)}
                                        <span className="text-[11px] tabular-nums text-faint">
                                          #{r.num}
                                          {r.score ? ` · ${r.score}` : ""}
                                          {typeof r.daysSinceApplication === "number"
                                            ? ` · ${t("followups.batch.sameHr.appliedDays", { n: r.daysSinceApplication })}`
                                            : ""}
                                        </span>
                                        {talkBadge(r)}
                                      </span>
                                      <span
                                        className={cn(
                                          "shrink-0 whitespace-nowrap text-[11px]",
                                          on ? "font-medium text-brand-text" : "text-faint",
                                        )}
                                      >
                                        {on
                                          ? t("followups.batch.sameHr.keepThis")
                                          : t("followups.batch.sameHr.discardOther")}
                                      </span>
                                    </label>
                                  );
                                })}
                              </div>
                              {talked && kept !== talked.num && (
                                <div className="mt-1.5 rounded-md bg-amber-500/10 px-2 py-1.5 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
                                  {t("followups.batch.sameHr.warnSwitched", { num: talked.num, role: talked.role })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </>
                  )}
                </>
              )}

              {activeTab === "unknown" &&
                (unknown.length === 0 ? (
                  <Empty>{t("followups.batch.sameHr.unknownEmpty")}</Empty>
                ) : (
                  <>
                    <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.sameHr.unknownHint")}</p>
                    <div className="mt-2 flex flex-col gap-2">
                      {unknown.map((x) => (
                        <div
                          key={x.row.num}
                          className="flex items-start justify-between gap-2 rounded-lg border border-border bg-surface p-2.5 text-sm"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <b>{x.row.company}</b>
                              <span className="text-faint">
                                {x.row.role} · #{x.row.num}
                              </span>
                              <PlatformTag platform={x.row.platform} />
                            </div>
                            <div className="mt-1 rounded-md bg-surface-hover px-2 py-1 text-[11px] leading-relaxed text-muted">
                              <span className="mr-1.5 text-faint">{t("followups.batch.sameHr.reasonLabel")}</span>
                              {t(sameHrReasonKey(x.reason))}
                            </div>
                          </div>
                          {(x.row.postingUrl ?? "") && (
                            <a
                              href={x.row.postingUrl ?? ""}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-[11px] text-muted transition-colors hover:bg-surface-hover hover:text-foreground"
                            >
                              <ExternalLink className="size-3" aria-hidden />
                              {t("followups.batch.sameHr.openJob")}
                            </a>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                ))}

              {activeTab === "unique" && (
                <Empty>{t("followups.batch.sameHr.uniqueEmpty", { n: uniqueCount })}</Empty>
              )}
            </div>

            {applyError && <p className="mt-2 text-xs text-red-500">{applyError}</p>}

            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              {activeTab === "groups" && !done && groups.length > 0 ? (
                <>
                  <span className="mr-auto text-[11px] text-faint">
                    {t("followups.batch.sameHr.footSummary", {
                      groups: groups.length,
                      total: totalGroupRows,
                      keeps: groups.length,
                      discards: discardCount,
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={applying}
                    className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground disabled:opacity-40"
                  >
                    {t("followups.batch.sameHr.notNow")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void confirm()}
                    disabled={applying || discardCount === 0}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t("followups.batch.sameHr.confirm", { n: discardCount })}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={onClose}
                  disabled={applying}
                  className="cursor-pointer rounded-md border border-border bg-surface px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover disabled:opacity-40"
                >
                  {t("followups.close")}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-sm text-faint">{children}</div>
  );
}
