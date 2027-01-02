"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw, X } from "lucide-react";
import { extRequest, onExtEvent } from "@/lib/ext-bridge";
import { platformLabelFor } from "@/lib/followup-platform.mjs";
import { useI18n } from "@/lib/i18n/context";

// 一键同步投递日期（跟进页批量操作条 → 同步投递日期）。
// 读：扩展 SW 逐平台打开记录页采集卡片上的真实投递日（进度经 applied-date-progress
//     事件逐站推送）；BOSS 自动遍历会话列表逐个点开会话采首条消息时间（上限可配）。
// 写：SW 整批 POST /api/applied-dates（tracker Notes 的 Applied 日期），本组件只
//     呈现进度与汇总，不直接写数据。

// 51job 逐页整页跳转 + 智联/猎聘加载 + BOSS 逐会话点开，全程可能超过一分钟：
// 给足超时，期间进度事件持续到达，即使应答超时弹窗也能靠事件走到终态
const SYNC_TIMEOUT_MS = 420_000;
// 任一项设了 0（全部页 / 全部会话）时可能跑很久，给足 6 小时（SW 侧同口径）
const UNLIMITED_SYNC_TIMEOUT_MS = 6 * 60 * 60 * 1000;

const SYNC_PLATFORMS = ["51job", "zhaopin", "liepin", "boss"] as const;
const MAX_PAGES_STORE_KEY = "career-ops:applied-sync-max-pages";
const BOSS_LIMIT_STORE_KEY = "career-ops:applied-sync-boss-limit";

type PlatStatus = "pending" | "running" | "done" | "limited" | "error" | "stopped";

type PlatRow = {
  platform: string;
  status: PlatStatus;
  count: number;
  detail: string;
  error: string;
};

type Totals = {
  collected: number;
  capped: number;
  updated: number;
  unchanged: number;
  unmatched: number;
  ambiguous: number;
  invalid: number;
};

type Progress = {
  phase: "collecting" | "writing" | "done" | "stopped";
  platforms: PlatRow[];
  totals: Totals | null;
  unmatched: { url: string; date: string }[];
  error: string;
};

function initialPlatforms(): PlatRow[] {
  return SYNC_PLATFORMS.map((platform) => ({ platform, status: "pending", count: 0, detail: "", error: "" }));
}

function initialProgress(): Progress {
  return { phase: "collecting", platforms: initialPlatforms(), totals: null, unmatched: [], error: "" };
}

function readMaxPages(): number {
  if (typeof window === "undefined") return 10;
  const raw = window.localStorage.getItem(MAX_PAGES_STORE_KEY);
  if (raw === null || raw === "") return 10;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(50, Math.trunc(n)) : 10; // 0 = 全部页
}

function readBossLimit(): number {
  if (typeof window === "undefined") return 20;
  const raw = window.localStorage.getItem(BOSS_LIMIT_STORE_KEY);
  if (raw === null || raw === "") return 20;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(50, Math.trunc(n)) : 20; // 0 = 全部会话
}

/** 平台行的状态 chip 文案与配色（与全局 4 种语义色对齐）。 */
function statusChip(status: PlatStatus, count: number, t: (key: string) => string) {
  if (status === "running")
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-semibold text-brand-text">
        <Loader2 className="size-3 animate-spin" aria-hidden /> {count > 0 ? count : ""}
      </span>
    );
  if (status === "done")
    return (
      <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-semibold text-brand-text tabular-nums">
        ✓ {count}
      </span>
    );
  if (status === "limited")
    return <span className="rounded-full bg-surface-hover px-2 py-0.5 text-[11px] font-semibold text-muted">{t("followups.appliedSync.limited")}</span>;
  if (status === "error")
    return <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-semibold text-red-500">{t("followups.appliedSync.failed")}</span>;
  if (status === "stopped")
    return <span className="rounded-full bg-surface-hover px-2 py-0.5 text-[11px] font-semibold text-muted">{t("followups.appliedSync.stopped")}</span>;
  return <span className="rounded-full bg-surface-hover px-2 py-0.5 text-[11px] font-semibold text-faint">{t("followups.appliedSync.pending")}</span>;
}

export function AppliedDateSyncDialog({
  onClose,
  onChanged,
  onToast,
}: {
  onClose: () => void;
  onChanged: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useI18n();
  // phase: idle 待开始 · running 同步中 · done 有汇总结果 · error 未开始就失败（扩展未装等）
  const [phase, setPhase] = useState<"idle" | "running" | "done" | "error">("idle");
  const [progress, setProgress] = useState<Progress>(initialProgress);
  const [maxPages, setMaxPages] = useState(10);
  const [bossLimit, setBossLimit] = useState(20);
  const [errorMsg, setErrorMsg] = useState("");
  const stoppedRef = useRef(false);
  const runningRef = useRef(false);

  useEffect(() => {
    setMaxPages(readMaxPages());
    setBossLimit(readBossLimit());
  }, []);

  const finish = useCallback(
    (ok: boolean, message: string) => {
      runningRef.current = false;
      if (stoppedRef.current) return;
      if (ok) {
        setPhase("done");
        onChanged();
      } else {
        // 已有进度走到终态（事件先到）就呈现进度里的汇总，否则整窗报错
        setProgress((prev) => {
          if (prev.totals) {
            setPhase("done");
            return prev;
          }
          setPhase("error");
          return prev;
        });
        setErrorMsg(message);
        onToast(message);
      }
    },
    [onChanged, onToast],
  );

  const start = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    stoppedRef.current = false;
    setProgress(initialProgress());
    setErrorMsg("");
    setPhase("running");
    window.localStorage.setItem(MAX_PAGES_STORE_KEY, String(maxPages));
    window.localStorage.setItem(BOSS_LIMIT_STORE_KEY, String(bossLimit));
    const timeoutMs = maxPages === 0 || bossLimit === 0 ? UNLIMITED_SYNC_TIMEOUT_MS : SYNC_TIMEOUT_MS;
    const res = await extRequest({ type: "applied-date-sync-all", maxPages, bossLimit }, timeoutMs);
    if (stoppedRef.current) return;
    if (res.ok === true) {
      // 进度事件丢失时用应答里的汇总兜底（SW 应答带 ...totals）
      setProgress((prev) =>
        prev.totals
          ? prev
          : {
              ...prev,
              totals: {
                collected: Number(res.collected) || 0,
                capped: Number(res.capped) || 0,
                updated: Number(res.updated) || 0,
                unchanged: Number(res.unchanged) || 0,
                unmatched: Number(res.unmatched) || 0,
                ambiguous: Number(res.ambiguous) || 0,
                invalid: Number(res.invalid) || 0,
              },
            },
      );
      finish(true, "");
    } else {
      finish(false, typeof res.error === "string" && res.error ? res.error : t("followups.appliedSync.extUnavailable"));
    }
  }, [finish, maxPages, bossLimit, t]);

  const stop = useCallback(() => {
    stoppedRef.current = true;
    void extRequest({ type: "applied-date-sync-stop" }, 4000);
    setPhase("idle");
  }, []);

  // 扩展 SW 逐站推进度（background.js → web-bridge.js → 这里）；终态事件先到时
  // 也照收，extRequest 的应答只负责失败兜底
  useEffect(() => {
    const offProgress = onExtEvent((event, data) => {
      if (event !== "applied-date-progress" || stoppedRef.current) return;
      if (!data || typeof data !== "object") return;
      const p = data as Progress;
      setProgress({
        phase: p.phase || "collecting",
        platforms: Array.isArray(p.platforms) && p.platforms.length ? p.platforms : initialPlatforms(),
        totals: p.totals || null,
        unmatched: Array.isArray(p.unmatched) ? p.unmatched : [],
        error: p.error || "",
      });
      if (p.phase === "done") finish(true, "");
      else if (p.phase === "stopped") {
        runningRef.current = false;
        setPhase("idle");
      }
    });
    return () => {
      offProgress();
    };
  }, [finish]);

  const totals = progress.totals;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && phase !== "running") onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("followups.appliedSync.title")}
        className="hide-scrollbar max-h-[calc(100dvh-2rem)] w-full max-w-xl overflow-y-auto rounded-2xl border border-border bg-surface p-5 shadow-xl"
      >
        <div className="flex items-start justify-between gap-4">
          <h2 className="font-display text-lg">{t("followups.appliedSync.title")}</h2>
          <button
            type="button"
            onClick={phase === "running" ? stop : onClose}
            aria-label={t("followups.close")}
            className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        {phase === "idle" && (
          <>
            <div className="mt-3 grid gap-1.5">
              {SYNC_PLATFORMS.map((platform) => (
                <div key={platform} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
                  <span className="min-w-20 text-[13px] font-semibold">{platformLabelFor(platform, platform)}</span>
                  <span className="flex-1 text-xs text-muted">
                    {platform === "boss" ? t("followups.appliedSync.descBoss") : t("followups.appliedSync.descRecord")}
                  </span>
                </div>
              ))}
            </div>
            <label className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted">
              {t("followups.appliedSync.maxPages")}
              <input
                type="number"
                min={0}
                max={50}
                value={maxPages}
                onChange={(e) => setMaxPages(Math.min(50, Math.max(0, Math.trunc(Number(e.target.value) || 0))))}
                className="w-16 rounded-md border border-border bg-surface px-2 py-1 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
              />
              <span className="text-[11px] text-faint">{t("followups.appliedSync.maxPagesAllHint")}</span>
            </label>
            <label className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">
              {t("followups.appliedSync.bossLimit")}
              <input
                type="number"
                min={0}
                max={50}
                value={bossLimit}
                onChange={(e) => setBossLimit(Math.min(50, Math.max(0, Math.trunc(Number(e.target.value) || 0))))}
                className="w-16 rounded-md border border-border bg-surface px-2 py-1 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
              />
              <span className="text-[11px] text-faint">{t("followups.appliedSync.bossLimitAllHint")}</span>
            </label>
            <div className="mt-4 flex items-center justify-between gap-3">
              <span className="text-[11px] text-faint">{t("followups.appliedSync.loginHint")}</span>
              <button
                type="button"
                onClick={start}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200"
              >
                <RefreshCw className="size-3.5" aria-hidden />
                {t("followups.appliedSync.start")}
              </button>
            </div>
          </>
        )}

        {phase === "running" && (
          <>
            <div className="mt-3 grid gap-1.5">
              {progress.platforms.map((row) => (
                <div key={row.platform} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
                  <span className="min-w-20 text-[13px] font-semibold">{platformLabelFor(row.platform, row.platform)}</span>
                  <span className="flex-1 truncate text-xs text-muted">
                    {row.error && row.status === "error" ? row.error : row.detail}
                  </span>
                  {statusChip(row.status, row.count, t)}
                </div>
              ))}
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={stop}
                className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground"
              >
                {t("followups.appliedSync.stop")}
              </button>
            </div>
          </>
        )}

        {phase === "done" && totals && (
          <>
            <div className="mt-3 flex flex-wrap gap-1.5">
              <span className="rounded-md bg-brand-soft px-2 py-1 text-xs font-semibold text-brand-text tabular-nums">
                {t("followups.appliedSync.updated")} {totals.updated}
              </span>
              <span className="rounded-md bg-surface-hover px-2 py-1 text-xs text-muted tabular-nums">
                {t("followups.appliedSync.unchanged")} {totals.unchanged}
              </span>
              <span className="rounded-md bg-surface-hover px-2 py-1 text-xs text-muted tabular-nums">
                {t("followups.appliedSync.unmatched")} {totals.unmatched + totals.ambiguous}
              </span>
              {totals.invalid > 0 && (
                <span className="rounded-md bg-surface-hover px-2 py-1 text-xs text-muted tabular-nums">
                  {t("followups.appliedSync.invalid")} {totals.invalid}
                </span>
              )}
              {totals.capped > 0 && (
                <span className="rounded-md bg-surface-hover px-2 py-1 text-xs text-muted tabular-nums">
                  {t("followups.appliedSync.capped", { n: totals.capped })}
                </span>
              )}
            </div>
            <div className="mt-3 grid gap-1.5">
              {progress.platforms.map((row) => (
                <div key={row.platform} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
                  <span className="min-w-20 text-[13px] font-semibold">{platformLabelFor(row.platform, row.platform)}</span>
                  <span className="flex-1 truncate text-xs text-muted">
                    {row.error && row.status === "error" ? row.error : row.detail}
                  </span>
                  {statusChip(row.status, row.count, t)}
                </div>
              ))}
            </div>
            {progress.unmatched.length > 0 && (
              <div className="mt-3 rounded-lg border border-border">
                <div className="bg-surface-hover px-3 py-1.5 text-[11px] text-muted">
                  {t("followups.appliedSync.unmatchedList", { n: progress.unmatched.length })}
                </div>
                <ul className="px-3 py-1.5 text-[11px] text-faint">
                  {progress.unmatched.map((it) => (
                    <li key={it.url} className="truncate py-0.5">
                      {/* 未匹配链接可点击：通常是 tracker 里没这条记录，点开核对是否漏跟踪 */}
                      <a
                        href={it.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-brand underline-offset-2 hover:underline"
                      >
                        {it.url}
                      </a>
                      <span className="ml-1 text-faint">（{it.date}）</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setProgress(initialProgress());
                  setPhase("idle");
                }}
                className="cursor-pointer rounded-md border border-border px-3 py-2 text-sm text-muted transition hover:bg-surface-hover"
              >
                {t("followups.appliedSync.again")}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200"
              >
                {t("followups.close")}
              </button>
            </div>
          </>
        )}

        {phase === "error" && (
          <>
            <p className="mt-3 text-xs text-red-500">{errorMsg || t("followups.appliedSync.extUnavailable")}</p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPhase("idle")}
                className="cursor-pointer rounded-md border border-border px-3 py-2 text-sm text-muted transition hover:bg-surface-hover"
              >
                {t("followups.appliedSync.back")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
