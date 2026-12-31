"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ChatJumpButton } from "@/components/followups/chat-jump-button";
import { PlatformTag } from "@/components/followups/platform-tag";
import { extRequest } from "@/lib/ext-bridge";
import { platformKeyFor } from "@/lib/followup-platform.mjs";
import {
  buildBackfillNotes,
  CHAT_REPLIED_STATUS_NOTE,
  classifyChatCheck,
  jobIdFromPostingUrl,
} from "@/lib/followup-batch.mjs";
import { type CadenceEntry, localISODate } from "@/lib/followups";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";

// 批量检查聊天记录（跟进页批量操作条 → 检查聊天记录）。
// 读：扩展扫回三站消息列表的会话（平台 + 职位编号 + HR 身份 + 最后一条消息的日期/发送方/原文），
// 纯逻辑 classifyChatCheck 判出「未记录的跟进 / 对方已回复 / 无新情况 / 不支持或失败」。
// 写：补录走 POST /api/followups/log（渠道 Platform，备注带「聊天记录补录」前缀），
//     改状态走 POST /api/status（已回复，status-log 留痕）。不发送任何消息。

const CHECK_TIMEOUT_MS = 120_000;

export type BatchCheckScope = { mode: "selected" | "all"; rows: CadenceEntry[] };

type CheckRow = {
  entry: CadenceEntry;
  platform: string;
  jobId: string | null;
  lastFollowupDate: string | null;
};

type Session = {
  platform: string;
  jobId: string;
  hrId?: string;
  hrName?: string;
  hrKey?: string;
  lastText?: string;
  lastDate?: string | null;
  lastFrom?: string | null;
};

type UnrecItem = { entry: CadenceEntry; date: string; text: string; contact: string };
type RepliedItem = { entry: CadenceEntry; date: string; text: string; contact: string };
type IssueItem = { entry: CadenceEntry; platform: string; kind: "unsupported" | "failed"; reasonKey: string };

function latestFollowupDate(entry: CadenceEntry): string | null {
  const dates = (entry.followups ?? []).map((f) => f.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (!dates.length) return null;
  return dates.sort()[dates.length - 1];
}

export function BatchCheckDialog({
  scope,
  onClose,
  onChanged,
  onToast,
}: {
  scope: BatchCheckScope;
  onClose: () => void;
  onChanged: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<"checking" | "results">("checking");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [platformErrors, setPlatformErrors] = useState<Record<string, string>>({});
  const [extFailed, setExtFailed] = useState(false);
  const [activeTab, setActiveTab] = useState<"unrecorded" | "replied" | "none" | "issues">("unrecorded");
  const [selUnrec, setSelUnrec] = useState<Set<number>>(new Set());
  const [selReplied, setSelReplied] = useState<Set<number>>(new Set());
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  // 已处理完的行（补录 / 改已回复成功）：从列表里移除，但窗口留着继续处理其它结果
  const [handled, setHandled] = useState<Set<number>>(new Set());
  const stoppedRef = useRef(false);

  const checkRows = useMemo<CheckRow[]>(
    () =>
      scope.rows.map((entry) => {
        const url = entry.postingUrl ?? "";
        return {
          entry,
          platform: platformKeyFor(url || null),
          jobId: jobIdFromPostingUrl(url),
          lastFollowupDate: latestFollowupDate(entry),
        };
      }),
    [scope.rows],
  );
  const checkable = useMemo(() => checkRows.filter((r) => r.platform !== "51job"), [checkRows]);
  const excludedCount = checkRows.length - checkable.length;

  useEffect(() => {
    stoppedRef.current = false;
    const payload = checkable.filter((r) => r.jobId).map((r) => ({
      num: r.entry.num,
      platform: r.platform,
      jobId: r.jobId,
      url: r.entry.postingUrl ?? "",
    }));
    if (!payload.length) {
      setPhase("results");
      return;
    }
    (async () => {
      const res = await extRequest({ type: "followup-chat-check", rows: payload }, CHECK_TIMEOUT_MS);
      if (stoppedRef.current) return;
      if (res.ok === true) {
        setSessions(Array.isArray(res.sessions) ? (res.sessions as Session[]) : []);
        const pe = res.platformErrors;
        setPlatformErrors(pe && typeof pe === "object" ? (pe as Record<string, string>) : {});
      } else {
        // 扩展未装 / 未重载 / 超时：整批按「检查失败」呈现，绝不伪装成「没有沟通」
        setExtFailed(true);
        const platforms = Array.from(new Set(payload.map((p) => p.platform)));
        const pe: Record<string, string> = {};
        for (const p of platforms) pe[p] = typeof res.error === "string" ? res.error : "ext-unavailable";
        setPlatformErrors(pe);
      }
      setPhase("results");
    })();
    return () => {
      stoppedRef.current = true;
    };
    // 只在打开时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  type Classified = { num: number; kind: string; date?: string; text?: string; contact?: string };
  const classified = useMemo(
    () =>
      classifyChatCheck(
        checkRows.map((r) => ({
          num: r.entry.num,
          platform: r.platform,
          jobId: r.jobId,
          lastFollowupDate: r.lastFollowupDate,
        })),
        sessions,
      ) as Classified[],
    [checkRows, sessions],
  );

  const buckets = useMemo(() => {
    const byNum = new Map(checkRows.map((r) => [r.entry.num, r]));
    const unrec: UnrecItem[] = [];
    const replied: RepliedItem[] = [];
    const none: CadenceEntry[] = [];
    const issues: IssueItem[] = [];
    for (const c of classified) {
      if (handled.has(c.num)) continue;
      const row = byNum.get(c.num);
      if (!row) continue;
      const platform = row.platform;
      const platformFailed = Object.prototype.hasOwnProperty.call(platformErrors, platform);
      if (c.kind === "unrecorded") {
        unrec.push({ entry: row.entry, date: c.date ?? "", text: c.text ?? "", contact: c.contact ?? "" });
      } else if (c.kind === "replied") {
        replied.push({ entry: row.entry, date: c.date ?? "", text: c.text ?? "", contact: c.contact ?? "" });
      } else if (c.kind === "unsupported") {
        if (platform !== "51job") {
          issues.push({ entry: row.entry, platform, kind: "failed", reasonKey: "followups.batch.check.jobIdReason" });
        }
        // 51job 行单列在「不支持」区里按平台汇总，不进逐行 issues
      } else if (platformFailed) {
        issues.push({ entry: row.entry, platform, kind: "failed", reasonKey: "followups.batch.check.extensionReason" });
      } else if (c.kind === "unknown") {
        issues.push({ entry: row.entry, platform, kind: "failed", reasonKey: "followups.batch.check.unknownReason" });
      } else {
        none.push(row.entry);
      }
    }
    return { unrec, replied, none, issues };
  }, [classified, checkRows, platformErrors, handled]);

  // 结果出来时默认全选（与原型一致：未记录 / 已回复 的发现默认都勾上）
  useEffect(() => {
    if (phase !== "results") return;
    setSelUnrec(new Set(buckets.unrec.map((x) => x.entry.num)));
    setSelReplied(new Set(buckets.replied.map((x) => x.entry.num)));
    setActiveTab(buckets.unrec.length ? "unrecorded" : buckets.replied.length ? "replied" : "none");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !applying) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, applying]);

  const stopCheck = () => {
    stoppedRef.current = true;
    onClose();
    onToast(t("followups.batch.check.stopped"));
  };

  // 处理完一批后：窗口不关；成功的行移出列表、提示条报数；只剩没有待处理项时才自动关闭
  const finishApplied = (kind: "unrec" | "replied", doneNums: number[], failed: boolean) => {
    if (doneNums.length) {
      const nextHandled = new Set(handled);
      for (const n of doneNums) nextHandled.add(n);
      setHandled(nextHandled);
      if (kind === "unrec") {
        setSelUnrec((prev) => {
          const next = new Set(prev);
          for (const n of doneNums) next.delete(n);
          return next;
        });
      } else {
        setSelReplied((prev) => {
          const next = new Set(prev);
          for (const n of doneNums) next.delete(n);
          return next;
        });
      }
      onToast(
        kind === "unrec"
          ? t("followups.batch.check.backfilledToast", { n: doneNums.length })
          : t("followups.batch.check.respondedToast", { n: doneNums.length }),
      );
      const remainingUnrec = buckets.unrec.filter((x) => !nextHandled.has(x.entry.num)).length;
      const remainingReplied = buckets.replied.filter((x) => !nextHandled.has(x.entry.num)).length;
      if (!failed && remainingUnrec + remainingReplied === 0) {
        onClose();
        return;
      }
      // 当前页签清空了就切到另一类待处理项
      if (kind === "unrec" && remainingUnrec === 0 && remainingReplied > 0) setActiveTab("replied");
      if (kind === "replied" && remainingReplied === 0 && remainingUnrec > 0) setActiveTab("unrecorded");
    }
    if (failed) setApplyError(t("followups.batch.check.applyError"));
  };

  const applyBackfill = async () => {
    const picked = buckets.unrec.filter((x) => selUnrec.has(x.entry.num));
    if (!picked.length || applying) return;
    setApplying(true);
    setApplyError(null);
    const doneNums: number[] = [];
    let failed = false;
    for (const item of picked) {
      try {
        const res = await fetch("/api/followups/log", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            appNum: item.entry.num,
            company: item.entry.company,
            role: item.entry.role,
            date: item.date || localISODate(),
            channel: "Platform",
            contact: item.contact,
            notes: buildBackfillNotes(item.text),
          }),
        });
        if (res.ok) doneNums.push(item.entry.num);
        else failed = true;
      } catch {
        failed = true;
      }
    }
    setApplying(false);
    onChanged();
    finishApplied("unrec", doneNums, failed);
  };

  const applyResponded = async () => {
    const picked = buckets.replied.filter((x) => selReplied.has(x.entry.num));
    if (!picked.length || applying) return;
    setApplying(true);
    setApplyError(null);
    const doneNums: number[] = [];
    let failed = false;
    for (const item of picked) {
      try {
        const res = await fetch("/api/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ n: String(item.entry.num), status: "Responded", note: CHAT_REPLIED_STATUS_NOTE }),
        });
        if (res.ok) doneNums.push(item.entry.num);
        else failed = true;
      } catch {
        failed = true;
      }
    }
    setApplying(false);
    onChanged();
    finishApplied("replied", doneNums, failed);
  };

  const platformBadge = (platform: string) => <PlatformTag platform={platform} />;

  const scopeText =
    scope.mode === "all"
      ? t("followups.batch.check.scopeAll", { n: checkable.length })
      : t("followups.batch.check.scopeSelected", { n: scope.rows.length });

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
        aria-label={phase === "checking" ? t("followups.batch.check.title") : t("followups.batch.check.resultsTitle")}
        className="hide-scrollbar max-h-[calc(100dvh-2rem)] w-full max-w-2xl overflow-y-auto rounded-2xl border border-border bg-surface p-5 shadow-xl"
      >
        {phase === "checking" ? (
          <>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-lg">{t("followups.batch.check.title")}</h2>
                <p className="mt-0.5 text-sm text-muted">
                  {scopeText}
                  {excludedCount > 0 ? `（${t("followups.batch.check.excluded", { n: excludedCount })}）` : ""}
                </p>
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
            <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-surface-hover">
              <div className="h-full w-1/2 animate-pulse rounded-full bg-brand" />
            </div>
            <p className="mt-2 flex items-center gap-2 text-xs text-muted">
              <Loader2 className="size-3.5 animate-spin" /> {t("followups.batch.check.opening")}
            </p>
            <p className="mt-3 rounded-md border-l-2 border-faint bg-surface-hover px-2.5 py-1.5 text-[11px] leading-relaxed text-muted">
              {t("followups.batch.check.hint")}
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
                <h2 className="font-display text-lg">{t("followups.batch.check.resultsTitle")}</h2>
                <p className="mt-0.5 text-sm text-muted">
                  {scopeText}
                  {excludedCount > 0 ? ` · ${t("followups.batch.check.excluded", { n: excludedCount })}` : ""}
                </p>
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
                  buckets.unrec.length ? "bg-brand-soft text-brand-text" : "bg-surface-hover text-muted",
                )}
              >
                {t("followups.batch.check.tab.unrecorded")} {buckets.unrec.length}
              </span>
              <Badge tone={buckets.replied.length ? "info" : "muted"}>
                {t("followups.batch.check.tab.replied")} {buckets.replied.length}
              </Badge>
              <Badge tone="muted">
                {t("followups.batch.check.tab.none")} {buckets.none.length}
              </Badge>
              <Badge tone="muted">
                {t("followups.batch.check.tab.issues")} {excludedCount + buckets.issues.length}
              </Badge>
            </div>
            {extFailed && <p className="mt-2 text-xs text-red-500">{t("followups.batch.check.extUnavailable")}</p>}

            <div className="mt-3 flex flex-wrap gap-1 border-b border-border">
              {tabBtn("unrecorded", t("followups.batch.check.tab.unrecorded"), buckets.unrec.length)}
              {tabBtn("replied", t("followups.batch.check.tab.replied"), buckets.replied.length)}
              {tabBtn("none", t("followups.batch.check.tab.none"), buckets.none.length)}
              {tabBtn("issues", t("followups.batch.check.tab.issues"), excludedCount + buckets.issues.length)}
            </div>

            <div className="mt-3">
              {activeTab === "unrecorded" &&
                (buckets.unrec.length === 0 ? (
                  <Empty>
                    {handled.size
                      ? t("followups.batch.check.allHandled")
                      : t("followups.batch.check.unrecordedEmpty")}
                  </Empty>
                ) : (
                  <>
                    <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.check.unrecordedHint")}</p>
                    <div className="mt-2 flex flex-col gap-2">
                      {buckets.unrec.map((x) => (
                        <div key={x.entry.num} className="flex items-start gap-2.5 rounded-lg border border-border bg-surface p-2.5">
                          <input
                            id={`batch-chk-unrec-${x.entry.num}`}
                            type="checkbox"
                            checked={selUnrec.has(x.entry.num)}
                            onChange={(e) => {
                              setSelUnrec((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(x.entry.num);
                                else next.delete(x.entry.num);
                                return next;
                              });
                            }}
                            className="mt-1 size-3.5 shrink-0 cursor-pointer accent-brand"
                          />
                          <label htmlFor={`batch-chk-unrec-${x.entry.num}`} className="min-w-0 flex-1 cursor-pointer">
                            <span className="flex flex-wrap items-center gap-1.5 text-sm">
                              <b>{x.entry.company}</b>
                              <span className="text-faint">
                                {x.entry.role} · #{x.entry.num}
                              </span>
                              {platformBadge(platformKeyFor(x.entry.postingUrl ?? null))}
                              <span className="ml-auto whitespace-nowrap text-[11px] text-faint tabular-nums">
                                {t("followups.batch.check.unrecMeta", { date: x.date, contact: x.contact || "—" })}
                              </span>
                            </span>
                            <span className="mt-1.5 block rounded-lg bg-surface-hover px-2.5 py-1.5 text-xs leading-relaxed text-muted">
                              <span className="mr-1 text-[11px] text-faint">{t("followups.batch.check.excerptMe")}</span>「{x.text}」
                            </span>
                          </label>
                          <ChatJumpButton entry={x.entry} variant="row" onNotify={onToast} />
                        </div>
                      ))}
                    </div>
                  </>
                ))}

              {activeTab === "replied" &&
                (buckets.replied.length === 0 ? (
                  <Empty>
                    {handled.size
                      ? t("followups.batch.check.allHandled")
                      : t("followups.batch.check.repliedEmpty")}
                  </Empty>
                ) : (
                  <>
                    <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.check.repliedHint")}</p>
                    <div className="mt-2 flex flex-col gap-2">
                      {buckets.replied.map((x) => (
                        <div key={x.entry.num} className="flex items-start gap-2.5 rounded-lg border border-border bg-surface p-2.5">
                          <input
                            id={`batch-chk-replied-${x.entry.num}`}
                            type="checkbox"
                            checked={selReplied.has(x.entry.num)}
                            onChange={(e) => {
                              setSelReplied((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(x.entry.num);
                                else next.delete(x.entry.num);
                                return next;
                              });
                            }}
                            className="mt-1 size-3.5 shrink-0 cursor-pointer accent-brand"
                          />
                          <label htmlFor={`batch-chk-replied-${x.entry.num}`} className="min-w-0 flex-1 cursor-pointer">
                            <span className="flex flex-wrap items-center gap-1.5 text-sm">
                              <b>{x.entry.company}</b>
                              <span className="text-faint">
                                {x.entry.role} · #{x.entry.num}
                              </span>
                              {platformBadge(platformKeyFor(x.entry.postingUrl ?? null))}
                              <span className="ml-auto whitespace-nowrap text-[11px] text-faint tabular-nums">
                                {t("followups.batch.check.replyMeta", { date: x.date, contact: x.contact || "—" })}
                              </span>
                            </span>
                            <span className="mt-1.5 block rounded-lg bg-surface-hover px-2.5 py-1.5 text-xs leading-relaxed text-muted">
                              <span className="mr-1 text-[11px] text-faint">{t("followups.batch.check.excerptHr")}</span>「{x.text}」
                            </span>
                          </label>
                          <ChatJumpButton entry={x.entry} variant="row" onNotify={onToast} />
                        </div>
                      ))}
                    </div>
                  </>
                ))}

              {activeTab === "none" && <Empty>{t("followups.batch.check.noneText", { n: buckets.none.length })}</Empty>}

              {activeTab === "issues" && (
                <div className="flex flex-col gap-2">
                  {excludedCount > 0 && (
                    <div className="rounded-lg border border-border bg-surface p-2.5 text-sm">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <b>前程无忧</b>
                        <span className="text-faint">{excludedCount}</span>
                        <Badge tone="muted">{t("followups.batch.check.tab.issues")}</Badge>
                      </div>
                      <div className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
                        {t("followups.batch.check.unsupportedReason")}
                      </div>
                    </div>
                  )}
                  {buckets.issues.map((x) => (
                    <div key={x.entry.num} className="flex items-start justify-between gap-2 rounded-lg border border-border bg-surface p-2.5 text-sm">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <b>{x.entry.company}</b>
                          <span className="text-faint">
                            {x.entry.role} · #{x.entry.num}
                          </span>
                          {platformBadge(x.platform)}
                        </div>
                        <div className="mt-0.5 text-[11px] text-faint">{t(x.reasonKey)}</div>
                      </div>
                      <ChatJumpButton entry={x.entry} variant="row" onNotify={onToast} />
                    </div>
                  ))}
                  {excludedCount === 0 && buckets.issues.length === 0 && (
                    <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-faint">
                      {t("followups.batch.check.failedDesc")}
                    </div>
                  )}
                </div>
              )}
            </div>

            {applyError && <p className="mt-2 text-xs text-red-500">{applyError}</p>}

            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              {activeTab === "unrecorded" ? (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={applying}
                    className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground disabled:opacity-40"
                  >
                    {t("followups.cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void applyBackfill()}
                    disabled={applying || selUnrec.size === 0}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t("followups.batch.check.backfill", { n: selUnrec.size })}
                  </button>
                </>
              ) : activeTab === "replied" ? (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={applying}
                    className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground disabled:opacity-40"
                  >
                    {t("followups.batch.check.notNow")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void applyResponded()}
                    disabled={applying || selReplied.size === 0}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t("followups.batch.check.toResponded", { n: selReplied.size })}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={onClose}
                  className="cursor-pointer rounded-md border border-border bg-surface px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover"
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
