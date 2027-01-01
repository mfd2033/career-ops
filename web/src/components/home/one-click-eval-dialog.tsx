"use client";

// 一键评估（今日页 hero CTA → 本弹窗）：web 端做全部业务编排，扩展只当通道。
//
//   收集：extRequest("one-click-eval-collect") → SW 逐站开后台 tab 抓四站投递
//         记录（进度经 one-click-eval-progress 事件推回），应答带完整清单。
//   对账：清单 URL 经 normalizeUrl 与 /api/report-status（已评估索引）和
//         /api/active-runs（在途/排队池）比对，筛出未评估项。
//   评估：复用 pipeline 批量同一引擎 —— POST /api/batch-evaluate（engines 多选
//         轮流分配 + engineOffset 跨批顺延），NDJSON 事件驱动逐项状态行；
//         单批上限 20 条（服务端 MAX_URLS），超出自动分批串行。
//   收尾：失败项主按钮跳工作器页失败页签（?filter=failed），重试用工作器既有能力。

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, X } from "lucide-react";
import { extRequest, onExtEvent } from "@/lib/ext-bridge";
import { platformLabelFor } from "@/lib/followup-platform.mjs";
import { normalizeUrl } from "@/lib/core/url-key.mjs";
import { useEvalEngineMenu, type EvalEnginePicks } from "@/components/eval-engine-menu";
import { useI18n } from "@/lib/i18n/context";

// 四站逐站开 tab + 51job 翻页，全程可能超过一分钟：与一键同步投递日期同一
// 超时口径，期间进度事件持续到达，应答只负责失败兜底。
const COLLECT_TIMEOUT_MS = 420_000;
// 服务端 /api/batch-evaluate 的单批上限（route 内 MAX_URLS = 20）。
const BATCH_SIZE = 20;

const COLLECT_PLATFORMS = ["51job", "zhaopin", "liepin", "boss"] as const;

type PlatStatus = "pending" | "running" | "done" | "limited" | "error" | "stopped";

type PlatRow = {
  platform: string;
  status: PlatStatus;
  count: number;
  detail: string;
  error: string;
};

type CollectedItem = { url: string; date: string; platform: string };

type EvalRowState = "pending" | "running" | "done" | "failed";

type EvalRow = {
  url: string;
  platform: string;
  date: string;
  status: EvalRowState;
  score: number | null;
  reportNum?: number;
  cliId?: string;
  reason?: string;
};

type Phase = "collecting" | "confirm" | "evaluating" | "done" | "error";

function initialPlatforms(): PlatRow[] {
  return COLLECT_PLATFORMS.map((platform) => ({ platform, status: "pending", count: 0, detail: "", error: "" }));
}

/** URL 展示尾段：路径末截（可读 slug），查询串丢弃。 */
function urlTail(url: string): string {
  try {
    const u = new URL(url);
    const segs = u.pathname.split("/").filter(Boolean);
    return segs[segs.length - 1] || u.host;
  } catch {
    return url;
  }
}

export function OneClickEvalDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const router = useRouter();
  const evalMenu = useEvalEngineMenu("evaluate");

  const [phase, setPhase] = useState<Phase>("collecting");
  const [platforms, setPlatforms] = useState<PlatRow[]>(initialPlatforms);
  const [pending, setPending] = useState<CollectedItem[]>([]);
  const [evaluatedCount, setEvaluatedCount] = useState(0);
  const [inflightCount, setInflightCount] = useState(0);
  const [picks, setPicks] = useState<EvalEnginePicks | null>(null);
  const [rows, setRows] = useState<EvalRow[]>([]);
  const [errorMsg, setErrorMsg] = useState("");
  const stoppedRef = useRef(false);
  const runningRef = useRef(false);
  const evalAbortRef = useRef<AbortController | null>(null);
  const evalStopRef = useRef(false);

  // —— 对账：URL 归一后对报告索引 + 在途池，筛未评估 —— //
  const reconcile = useCallback(async (items: CollectedItem[]) => {
    const [statusRes, runsRes] = await Promise.all([
      fetch("/api/report-status", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({})),
      fetch("/api/active-runs", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    const evaluatedKeys = new Set(Object.keys(statusRes && typeof statusRes === "object" ? statusRes : {}));
    const inflightKeys = new Set<string>();
    if (runsRes && typeof runsRes === "object") {
      for (const list of [runsRes.running, runsRes.queued]) {
        for (const row of Array.isArray(list) ? list : []) {
          if (row && typeof row.url === "string" && /^https?:\/\//i.test(row.url)) inflightKeys.add(normalizeUrl(row.url));
        }
      }
    }
    const pendingItems: CollectedItem[] = [];
    let evaluated = 0;
    let inflight = 0;
    for (const it of items) {
      if (!it || typeof it.url !== "string" || !/^https?:\/\//i.test(it.url)) continue;
      const key = normalizeUrl(it.url);
      if (inflightKeys.has(key)) {
        inflight++;
        continue;
      }
      if (evaluatedKeys.has(key)) {
        evaluated++;
        continue;
      }
      pendingItems.push(it);
    }
    setPending(pendingItems);
    setEvaluatedCount(evaluated);
    setInflightCount(inflight);
    return pendingItems.length;
  }, []);

  // —— 收集：扩展通道 + 事件流进度 —— //
  const collect = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    stoppedRef.current = false;
    setPhase("collecting");
    setPlatforms(initialPlatforms());
    setPending([]);
    setPicks(null);
    setRows([]);
    setErrorMsg("");
    const res = await extRequest({ type: "one-click-eval-collect", maxPages: 10 }, COLLECT_TIMEOUT_MS);
    runningRef.current = false;
    if (stoppedRef.current) return;
    if (res.ok === true && res.stopped === true) {
      setErrorMsg(t("home.oce.stopped"));
      setPhase("error");
      return;
    }
    if (res.ok !== true || !Array.isArray(res.items)) {
      setErrorMsg(typeof res.error === "string" && res.error ? res.error : t("home.oce.extUnavailable"));
      setPhase("error");
      return;
    }
    const items = (res.items as CollectedItem[]).filter((it) => it && typeof it.url === "string");
    const pendingCount = await reconcile(items);
    if (stoppedRef.current) return;
    // 应答里的 platforms 快照兜底事件丢失（与收集态同构，仅补确认态显示）
    if (Array.isArray(res.platforms) && res.platforms.length) {
      setPlatforms(res.platforms as PlatRow[]);
    }
    setPhase("confirm");
    // 无待评估项也进确认态：清单区显示「全部已评估」空态文案
    void pendingCount;
  }, [reconcile, t]);

  // 打开即开始收集；订阅扩展 SW 的逐站进度（终态由 extRequest 应答收尾兜底）
  useEffect(() => {
    void collect();
    const offProgress = onExtEvent((event, data) => {
      if (event !== "one-click-eval-progress" || stoppedRef.current) return;
      if (!data || typeof data !== "object") return;
      const p = data as { phase?: string; platforms?: PlatRow[] };
      if (Array.isArray(p.platforms) && p.platforms.length) setPlatforms(p.platforms);
    });
    return () => {
      offProgress();
      // 卸载时若还在收集/评估，按停止处理（SW 停采集、流 abort）
      if (runningRef.current) {
        stoppedRef.current = true;
        void extRequest({ type: "one-click-eval-stop" }, 4000);
      }
      if (evalAbortRef.current) evalAbortRef.current.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stopCollect = useCallback(() => {
    stoppedRef.current = true;
    runningRef.current = false;
    void extRequest({ type: "one-click-eval-stop" }, 4000);
    setPhase("error");
    setErrorMsg(t("home.oce.stopped"));
  }, [t]);

  // —— 评估：分批派发 /api/batch-evaluate，NDJSON 驱动行状态 —— //
  const runBatch = useCallback(
    async (urls: string[], offset: number, engines: EvalEnginePicks, onRow: (patch: Partial<EvalRow> & { url: string }) => void) => {
      const controller = new AbortController();
      evalAbortRef.current = controller;
      const res = await fetch("/api/batch-evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          urls,
          engines: engines.map((e) => ({
            cliId: e.cliId,
            ...(e.model ? { model: e.model } : {}),
            ...(e.accountId ? { accountId: e.accountId } : {}),
          })),
          engineOffset: offset,
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `batch-evaluate HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (ev.type === "item-running" && typeof ev.url === "string") {
            onRow({
              url: ev.url,
              status: "running",
              ...(typeof ev.label === "string" && ev.label ? { reason: undefined } : {}),
              ...(typeof ev.cliId === "string" ? { cliId: ev.cliId } : {}),
            });
          } else if (ev.type === "item" && typeof ev.url === "string") {
            onRow({
              url: ev.url,
              status: ev.ok ? "done" : "failed",
              score: typeof ev.score === "number" ? ev.score : null,
              ...(typeof ev.reportNum === "number" ? { reportNum: ev.reportNum } : {}),
              ...(typeof ev.cliId === "string" ? { cliId: ev.cliId } : {}),
              ...(typeof ev.reason === "string" && ev.reason ? { reason: ev.reason.slice(0, 120) } : { reason: undefined }),
            });
          } else if (ev.type === "error") {
            // 整批级错误（全部失败/取消）——细节已在逐项 reason 里，这里只留一条
            throw new Error(typeof ev.msg === "string" ? ev.msg : "batch failed");
          }
        }
      }
    },
    [],
  );

  const startEval = useCallback(async () => {
    if (!picks || picks.length === 0 || pending.length === 0) return;
    evalStopRef.current = false;
    setPhase("evaluating");
    setRows(
      pending.map((it) => ({ url: it.url, platform: it.platform, date: it.date, status: "pending" as EvalRowState, score: null })),
    );
    const patchRow = (patch: Partial<EvalRow> & { url: string }) => {
      setRows((prev) => prev.map((r) => (r.url === patch.url ? { ...r, ...patch } : r)));
    };
    let offset = 0;
    let failedBatch: string | null = null;
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      if (evalStopRef.current) break;
      const chunk = pending.slice(i, i + BATCH_SIZE).map((it) => it.url);
      try {
        await runBatch(chunk, offset, picks, patchRow);
      } catch (err) {
        if (evalStopRef.current || (err instanceof DOMException && err.name === "AbortError")) break;
        failedBatch = err instanceof Error ? err.message : String(err);
        // 本批未逐项回报的行标记失败，继续下一批（若有）
        setRows((prev) =>
          prev.map((r) =>
            chunk.includes(r.url) && r.status !== "done" ? { ...r, status: "failed", reason: failedBatch ?? undefined } : r,
          ),
        );
        break;
      }
      offset += chunk.length;
    }
    if (stoppedRef.current) return;
    evalAbortRef.current = null;
    // 评估结果已写回 tracker/报告库：广播让今日页刷新（等待你的决定等区块）
    window.dispatchEvent(new CustomEvent("co-job-done", { detail: { kind: "batch-evaluate" } }));
    setPhase("done");
  }, [picks, pending, runBatch]);

  const stopEval = useCallback(() => {
    evalStopRef.current = true;
    evalAbortRef.current?.abort();
  }, []);

  const failedCount = rows.filter((r) => r.status === "failed").length;
  const doneCount = rows.filter((r) => r.status === "done").length;
  const finishedCount = doneCount + failedCount;
  const failedPlatforms = platforms.filter((p) => p.status === "error");

  const dot = (status: EvalRowState | PlatStatus) => {
    const cls =
      status === "running"
        ? "bg-brand animate-pulse"
        : status === "done"
          ? "bg-emerald-500"
          : status === "failed" || status === "error"
            ? "bg-red-500"
            : status === "limited"
              ? "bg-zinc-400"
              : "bg-border";
    return <span className={`size-2 shrink-0 rounded-full ${cls}`} aria-hidden />;
  };

  const platChip = (row: PlatRow) => {
    if (row.status === "running")
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-semibold text-brand-text">
          <Loader2 className="size-3 animate-spin" aria-hidden /> {row.count > 0 ? row.count : ""}
        </span>
      );
    if (row.status === "done")
      return (
        <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-semibold text-brand-text tabular-nums">✓ {row.count}</span>
      );
    if (row.status === "limited")
      return <span className="rounded-full bg-surface-hover px-2 py-0.5 text-[11px] font-semibold text-muted">{t("followups.appliedSync.limited")}</span>;
    if (row.status === "error")
      return <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-semibold text-red-500">{t("home.oce.skipped")}</span>;
    if (row.status === "stopped")
      return <span className="rounded-full bg-surface-hover px-2 py-0.5 text-[11px] font-semibold text-muted">{t("followups.appliedSync.stopped")}</span>;
    return <span className="rounded-full bg-surface-hover px-2 py-0.5 text-[11px] font-semibold text-faint">{t("followups.appliedSync.pending")}</span>;
  };

  const pendingByPlatform = new Map<string, CollectedItem[]>();
  for (const it of pending) {
    const list = pendingByPlatform.get(it.platform) ?? [];
    list.push(it);
    pendingByPlatform.set(it.platform, list);
  }
  const orderedPlatforms = COLLECT_PLATFORMS.filter((p) => pendingByPlatform.has(p));

  const pickSummary = picks && picks.length > 0 ? picks.map((p) => p.cliId).join(" + ") : "";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && phase !== "collecting" && phase !== "evaluating") onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("home.oce.title")}
        className="hide-scrollbar max-h-[calc(100dvh-2rem)] w-full max-w-xl overflow-y-auto rounded-2xl border border-border bg-surface p-5 shadow-xl"
      >
        <div className="flex items-start justify-between gap-4">
          <h2 className="font-display text-lg">{t("home.oce.title")}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("followups.close")}
            className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        {/* —— 收集态 —— */}
        {phase === "collecting" && (
          <>
            <div className="mt-3 grid gap-1.5">
              {platforms.map((row) => (
                <div key={row.platform} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
                  {dot(row.status)}
                  <span className="min-w-20 text-[13px] font-semibold">{platformLabelFor(row.platform, row.platform)}</span>
                  <span className="flex-1 truncate text-xs text-muted">{row.status === "error" && row.error ? row.error : row.detail}</span>
                  {platChip(row)}
                </div>
              ))}
            </div>
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={stopCollect}
                className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground"
              >
                {t("home.oce.stop")}
              </button>
              <button
                type="button"
                disabled
                className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground opacity-70"
              >
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
                {t("home.oce.collecting")}
              </button>
            </div>
          </>
        )}

        {/* —— 确认态 —— */}
        {phase === "confirm" && (
          <>
            <div className="mt-3 flex flex-wrap gap-1.5">
              <span className="rounded-md bg-brand-soft px-2 py-1 text-xs font-semibold text-brand-text tabular-nums">
                {t("home.oce.pendingBadge", { n: pending.length })}
              </span>
              <span className="rounded-md bg-surface-hover px-2 py-1 text-xs text-muted tabular-nums">
                {t("home.oce.evaluatedBadge", { n: evaluatedCount })}
              </span>
              {inflightCount > 0 && (
                <span className="rounded-md bg-surface-hover px-2 py-1 text-xs text-muted tabular-nums">
                  {t("home.oce.inflightBadge", { n: inflightCount })}
                </span>
              )}
              {failedPlatforms.map((p) => (
                <span key={p.platform} className="rounded-md bg-amber-500/10 px-2 py-1 text-xs font-semibold text-amber-700 dark:text-amber-400">
                  {platformLabelFor(p.platform, p.platform)}
                  {t("home.oce.skipped")}
                </span>
              ))}
            </div>

            {pending.length === 0 ? (
              <p className="mt-4 text-sm text-muted">{t("home.oce.nothingPending")}</p>
            ) : (
              <div className="hide-scrollbar mt-3 grid max-h-52 gap-2 overflow-y-auto overscroll-contain">
                {orderedPlatforms.map((platform) => {
                  const items = pendingByPlatform.get(platform) ?? [];
                  return (
                    <div key={platform} className="overflow-hidden rounded-lg border border-border">
                      <div className="flex items-center gap-2 bg-surface-hover px-3 py-1.5 text-xs font-semibold">
                        {platformLabelFor(platform, platform)}
                        <span className="ml-auto text-faint tabular-nums">{items.length}</span>
                      </div>
                      <ul className="px-3 py-1">
                        {items.map((it) => (
                          <li key={it.url} className="flex items-center gap-2 py-1 text-xs">
                            <span className="shrink-0 text-faint tabular-nums">{it.date || "—"}</span>
                            <span className="truncate text-foreground/80" title={it.url}>
                              {urlTail(it.url)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            )}

            {/* AI 工具选择：与 pipeline 批量评估同一菜单（多选 + 逐工具模型/账号 + 记忆） */}
            {pending.length > 0 && (
              <div className="mt-4 border-t border-border pt-3">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold">{t("home.oce.toolsTitle")}</span>
                  <button
                    type="button"
                    onClick={(e) => evalMenu.toggleAt(e.currentTarget, (choice) => setPicks(choice as EvalEnginePicks), pending.length)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted transition-colors hover:bg-surface-hover hover:text-foreground"
                  >
                    {pickSummary || t("home.oce.toolsPick")}
                  </button>
                </div>
              </div>
            )}

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setPhase("collecting");
                  void collect();
                }}
                className="cursor-pointer rounded-md border border-border px-3 py-2 text-sm text-muted transition hover:bg-surface-hover"
              >
                {t("home.oce.recollect")}
              </button>
              {pending.length === 0 ? (
                <button
                  type="button"
                  onClick={onClose}
                  className="cursor-pointer rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200"
                >
                  {t("followups.close")}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!picks || picks.length === 0}
                  onClick={() => void startEval()}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t("home.oce.start")}
                </button>
              )}
            </div>
          </>
        )}

        {/* —— 评估中 / 收尾 —— */}
        {(phase === "evaluating" || phase === "done") && (
          <>
            <div className="mt-3 flex flex-wrap gap-1.5">
              <span className="rounded-md bg-brand-soft px-2 py-1 text-xs font-semibold text-brand-text tabular-nums">
                {t("home.oce.doneBadge", { n: doneCount })}
              </span>
              {failedCount > 0 && (
                <span className="rounded-md bg-red-500/10 px-2 py-1 text-xs font-semibold text-red-500 tabular-nums">
                  {t("home.oce.failedBadge", { n: failedCount })}
                </span>
              )}
              <span className="rounded-md bg-surface-hover px-2 py-1 text-xs text-muted tabular-nums">
                {t("home.oce.remainingBadge", { n: rows.length - finishedCount })}
              </span>
            </div>
            <div className="hide-scrollbar mt-3 grid max-h-72 gap-0 overflow-y-auto overscroll-contain">
              {rows.map((r) => (
                <div key={r.url} className="flex items-center gap-2.5 border-b border-border py-1.5 text-[13px] last:border-b-0">
                  {dot(r.status)}
                  <span className="min-w-0 flex-1 truncate" title={r.reason || urlTail(r.url)}>
                    {urlTail(r.url)}
                  </span>
                  {r.reason && r.status === "failed" && <span className="shrink-0 text-[11px] text-red-500">{r.reason}</span>}
                  {r.cliId && <span className="shrink-0 text-[11px] text-faint">{r.cliId}</span>}
                  {r.status === "done" && r.score != null && (
                    <span className={`shrink-0 font-semibold tabular-nums ${r.score < 3 ? "text-amber-600 dark:text-amber-400" : ""}`}>
                      {r.score}
                    </span>
                  )}
                  {r.status === "done" && r.reportNum != null && (
                    <span className="shrink-0 text-[11px] tabular-nums text-faint">#{r.reportNum}</span>
                  )}
                  {r.status === "running" && <Loader2 className="size-3 shrink-0 animate-spin text-brand" aria-hidden />}
                </div>
              ))}
            </div>
            <div className="mt-4 flex items-center justify-end gap-2">
              {phase === "evaluating" ? (
                <>
                  <button
                    type="button"
                    onClick={stopEval}
                    className="cursor-pointer rounded-md border border-border px-3 py-2 text-sm text-muted transition hover:bg-surface-hover"
                  >
                    {t("home.oce.stop")}
                  </button>
                  <button
                    type="button"
                    disabled
                    className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground opacity-70"
                  >
                    <Loader2 className="size-3.5 animate-spin" aria-hidden />
                    {t("home.oce.evaluating", { done: finishedCount, n: rows.length })}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    className="cursor-pointer rounded-md border border-border px-3 py-2 text-sm text-muted transition hover:bg-surface-hover"
                  >
                    {t("followups.close")}
                  </button>
                  {failedCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        router.push("/jobs?filter=failed");
                      }}
                      className="inline-flex cursor-pointer items-center rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200"
                    >
                      {t("home.oce.viewFailed")}
                    </button>
                  )}
                </>
              )}
            </div>
          </>
        )}

        {/* —— 错误（扩展未装 / 应答超时 / 用户停止） —— */}
        {phase === "error" && (
          <>
            <p className="mt-3 text-xs text-red-500">{errorMsg || t("home.oce.extUnavailable")}</p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-md border border-border px-3 py-2 text-sm text-muted transition hover:bg-surface-hover"
              >
                {t("followups.close")}
              </button>
              <button
                type="button"
                onClick={() => void collect()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200"
              >
                {t("home.oce.recollect")}
              </button>
            </div>
          </>
        )}

        {evalMenu.node}
      </div>
    </div>
  );
}
