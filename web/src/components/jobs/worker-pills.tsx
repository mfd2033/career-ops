"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { History } from "lucide-react";
import { useJobs, type Job } from "@/components/jobs/job-store";
import type { EvalEngineChoice, EvalEnginePick } from "@/components/eval-engine-menu";
import { WorkerCard, pillTone, TONE } from "@/components/jobs/worker-card";
import { RetryJobButton } from "@/components/jobs/retry-job-button";
import { StopJobButton } from "@/components/jobs/stop-job-button";
import { RemoveJobButton } from "@/components/jobs/remove-job-button";
import { CliSessionButton } from "@/components/jobs/cli-session-button";
import { WorkerEtaSummary } from "@/components/jobs/worker-eta";
import { WorkerAllActionButtons } from "@/components/jobs/worker-all-actions";
import { WorkerBatchConfirmDialog, type WorkerBatchConfirmRequest } from "@/components/jobs/worker-batch-confirm-dialog";
import { pickTrayJobs } from "@/lib/tray-jobs.mjs";
import { mergeWorkerList } from "@/lib/jobs-filter.mjs";
import { canRetryJob, retryItemCount } from "@/lib/job-retry.mjs";
import { canStopJob, isJobActive } from "@/lib/job-stop.mjs";
import { useI18n } from "@/lib/i18n/context";
import { cn } from "@/lib/cn";

// Back-compat re-exports (app/jobs/page.tsx imports pillTone from here).
export { pillTone, TONE };

// 桌面端侧栏（fitToHeight）没有固定张数：按分配给列表的像素高度决定能完整
// 显示几张卡，让整侧栏恰好填满、不出现纵向滚动条。每张卡高度可变（有无用时/
// 引擎行），故用一个不可见的 ghost 列表量出每张真实高度再累加。移动端抽屉沿用
// 原来的固定名额，交给抽屉自身滚动。
const TRAY_LIMIT = 6;
// space-y-1.5 = 6px 行间距，累加高度时要算上。
const LIST_GAP = 6;

export function WorkerPills({ fitToHeight = false }: { fitToHeight?: boolean }) {
  const { jobs, ledgerOnlyJobs, clearFinished, retryJob, cancelJob } = useJobs();
  const pathname = usePathname();
  const { t } = useI18n();

  // 托盘与 /jobs「全部」读同一份合并去重结果（`mergeWorkerList`，ADR-0103 修订 2/3/6）：
  // 旧失败被后续尝试覆盖、同一职位链接只留最新。展示、计数与侧栏「全部」动作
  // 共用这一份，避免「托盘里看得到一张、全部重试却不包含它」的错位。
  const merged = useMemo(
    () => mergeWorkerList(jobs, ledgerOnlyJobs) as Job[],
    [jobs, ledgerOnlyJobs],
  );

  // 托盘合并纯台账卡：跨页签/扩展发起的终态任务以前只活在 /jobs 主列表，
  // 托盘彻底看不见。名额分配（进行中永不截断，终态新者优先填）在
  // lib/tray-jobs.mjs；ledger-only 卡不挂 ✕（对台账行无效的死按钮）。
  // fitToHeight 时先取全量（limit 传 Infinity），再由高度测量裁到能放下的张数；
  // 裁切只动终态卡，进行中卡永远保留（pickTrayJobs 规则 + 下方 activeCount 下限）。
  const full = useMemo(
    () => pickTrayJobs(merged, [], fitToHeight ? Number.MAX_SAFE_INTEGER : TRAY_LIMIT),
    [merged, fitToHeight],
  );

  const listRef = useRef<HTMLUListElement>(null);
  const ghostRef = useRef<HTMLUListElement>(null);
  const [fit, setFit] = useState(TRAY_LIMIT);
  // 侧栏「全部停止 / 全部重试」的待确认类型（ADR-0103 修订 6）；null = 无弹窗。
  const [confirmKind, setConfirmKind] = useState<"stop" | "retry" | null>(null);
  const [confirmChoice, setConfirmChoice] = useState<EvalEngineChoice | EvalEnginePick[]>(null);

  // 按可用高度重算可完整显示的张数：量 ghost 里每张真实高度累加，
  // 直到超出可见列表 clientHeight。是否保留进行中卡的下限在渲染处（visibleCount）处理。
  const recompute = useCallback(() => {
    if (!fitToHeight) return;
    const container = listRef.current;
    const ghost = ghostRef.current;
    if (!container || !ghost) return;
    const avail = container.clientHeight;
    const items = Array.from(ghost.children) as HTMLElement[];
    let used = 0;
    let count = 0;
    for (const it of items) {
      // 用 getBoundingClientRect 的小数高度累加（offsetHeight 会四舍五入低估真实
      // 高，末张卡易被内层列表裁掉几个像素→误弹滚动条）；留 1px 安全余量，宁可少一张。
      const h = it.getBoundingClientRect().height;
      const add = h + (count > 0 ? LIST_GAP : 0);
      if (used + add <= avail - 1) {
        used += add;
        count += 1;
      } else {
        break;
      }
    }
    // 放不下一张时 count=0：有进行中卡则由 visibleCount 下限托底（列表内部滚动），
    // 无进行中卡时 tray 为空、卡片区不渲染（头部始终保留，保证可用高度不随显隐抖动）。
    setFit(count);
  }, [fitToHeight, full]);

  // useLayoutEffect 而非 useEffect：数据（jobs/台账）到达的 commit 会以过期 fit
  // 先渲染若干张卡，useEffect 在 paint 后才收敛 → 每次数据到达都闪一帧滚动条。
  // layout effect 在 paint 前同步测量并 setFit，React 同帧完成重渲后才上屏，
  // 用户看不到溢出帧（刷新闪现两次滚动条的根因）。
  useLayoutEffect(() => {
    if (!fitToHeight) return;
    recompute();
    const container = listRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    // RO 回调发生在浏览器渲染步骤内（布局后、绘制前）。高度被外部变化（如底部
    // 用量计数据到达后 footer 变高）收缩的那一帧，普通 setState 异步调度、绘制
    // 仍用过期张数 → 滚动条闪现一帧。flushSync 强制 React 在本回调栈内同步
    // commit，绘制看到的已是收敛后的布局，无闪现帧。
    const ro = new ResizeObserver(() => flushSync(recompute));
    ro.observe(container);
    return () => ro.disconnect();
  }, [fitToHeight, recompute]);

  if (full.length === 0) return null;
  // 侧栏「全部」按整个合并后列表取目标（不是托盘当前可见的几张）；确认弹窗
  // 打开期间卡片可能自行终结，渲染与确认时都按最新 merged 重新求交集。
  const confirmTargets = confirmKind
    ? merged.filter(confirmKind === "stop" ? canStopJob : canRetryJob)
    : [];
  const confirmRequest: WorkerBatchConfirmRequest | null =
    confirmKind && confirmTargets.length > 0
      ? {
          kind: confirmKind,
          scope: "all",
          targets: confirmTargets,
          engines: confirmKind === "retry" && Array.isArray(confirmChoice) ? confirmChoice : undefined,
        }
      : null;
  const confirmAll = () => {
    if (!confirmKind) return;
    const kind = confirmKind;
    const choice = confirmChoice;
    setConfirmKind(null);
    setConfirmChoice(null);
    const targets = merged.filter(kind === "stop" ? canStopJob : canRetryJob);
    let engineOffset = 0;
    for (const job of targets) {
      if (kind === "stop") cancelJob(job.id);
      else {
        retryJob(job, choice, engineOffset);
        engineOffset += retryItemCount(job);
      }
    }
  };
  // 进行中卡永不裁掉（activeCount 下限）。只要还有卡数据就不因“放得下几张”而卸载
  // 本区（否则 ResizeObserver 目标消失、fit 永久卡在 0，放大窗口也回不来）：头部
  // 与测量容器始终渲染，卡放不下时只是可见列表为空。
  // 进行中（运行中 + 排队中）卡永不裁掉：fitToHeight 时作为下限托底。
  const activeCount = full.filter((j) => isJobActive(j)).length;
  const visibleCount = fitToHeight ? Math.max(activeCount, fit) : full.length;
  const tray = full.slice(0, visibleCount);
  // ADR-0103 修订 4：运行中与排队中分开报数。并发上限只限制 running，
  // 把 queued 合并进来会报出「进行中 6」而实际并发只有 3。
  const runningCount = tray.filter((j) => j.status === "running").length;
  const queuedCount = tray.filter((j) => j.status === "queued").length;
  const finished = tray.length - runningCount - queuedCount;

  const renderItem = (j: (typeof full)[number]) => {
    const active = pathname === `/jobs/${j.id}`;
    return (
      <li key={j.id}>
        <Link
          href={`/jobs/${j.id}`}
          className={cn(
            "group block rounded-lg border px-2.5 py-2 transition-colors",
            active ? "border-brand/50 bg-brand-soft" : "border-border bg-surface/60 hover:bg-surface-hover",
          )}
        >
          <WorkerCard
            job={j}
            variant="tray"
            trailing={
              // 纯台账卡没有本地可操作状态（停止/移除都会被台账合并回来），不渲染；
              // 各按钮自守卫，不通过时渲染 null，不会留下空位。
              // 动作常显：进行中「停止」、出错「重试」、终态「移除」互斥出现。
              // 停止与移除是两件事——运行中中断走停止并保留卡片，终态才移除。
              j.ledgerOnly ? undefined : (
              <span className="flex items-center gap-0.5">
                {/* 「查看 CLI 会话」：终态且有会话 id 才渲染，自守卫。 */}
                <CliSessionButton job={j} />
                <StopJobButton job={j} />
                <RetryJobButton job={j} />
                <RemoveJobButton job={j} />
              </span>
              )
            }
          />
        </Link>
      </li>
    );
  };

  return (
    <div
      className={cn(
        // fitToHeight 时整区是 flex-1 测量盒，且始终带分隔线/上边距/头部（高度固定），
        // 这样被观测的列表可用高度不随「卡片/头部是否渲染」变化，消除 fit 反馈抖动；
        // 卡放不下时只是标签下为空。移动端保持原样式。
        fitToHeight
          ? "mt-4 flex min-h-0 flex-1 flex-col border-t border-border pt-3"
          : "mt-4 border-t border-border pt-3",
      )}
    >
      <div className={cn("mb-2", fitToHeight && "shrink-0")}>
        <div className="flex items-center gap-1.5 px-1">
          <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-faint">{t("jobs.workers")}</span>
          {runningCount > 0 && <span className="text-[10px] tabular-nums text-brand">{t("jobs.running", { n: runningCount })}</span>}
          {runningCount > 0 && queuedCount > 0 && <span className="text-[10px] text-faint">·</span>}
          {queuedCount > 0 && <span className="text-[10px] tabular-nums text-faint">{t("jobs.queuedCount", { n: queuedCount })}</span>}
          <Link href="/jobs" className="ml-auto text-faint transition-colors hover:text-foreground" title={t("jobs.historyTitle")} aria-label={t("jobs.historyAria")}>
            <History className="size-3.5" />
          </Link>
          {finished > 0 && (
            <button onClick={clearFinished} className="text-[10px] text-faint transition-colors hover:text-foreground" title={t("jobs.clearFinished")}>
              {t("jobs.clear")}
            </button>
          )}
        </div>
        <WorkerEtaSummary jobs={merged} variant="tray" />
        <WorkerAllActionButtons
          jobs={merged}
          variant="tray"
          onRequest={(request) => {
            setConfirmKind(request.kind);
            setConfirmChoice(request.choice ?? null);
          }}
        />
      </div>
      {fitToHeight ? (
        // 相对容器里：可见列表 flex-1 min-h-0 拿到确切可用高度。
        // ghost 列表用于量每张真实高度（卡高可变），但它必须对侧栏的溢出区零贡献：
        // 用 absolute + h-0 overflow-hidden 包裹，高度为 0 的盒子裁掉内容，既不撑大
        // aside 的 scrollHeight、也不触发 Chrome scroll anchoring 位移；盒内子项仍按
        // 自身高度参与布局，offsetHeight 可正常读取。宽度 inset-x-0 与可见列表一致。
        // 进行中卡多于可用高度时可见列表内部滚动（overflow-y-auto）——此时无法完全不出
        // 滚动条，但至少不会把进行中的工作裁掉，侧栏整体仍不滚（overflow-anchor:none 防位移）。
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ul
            ref={listRef}
            className={cn(
              "min-h-0 flex-1 space-y-1.5 [overflow-anchor:none]",
              // 仅当进行中卡超出 fit、确需内部滚动时才放开 overflow-y:auto；其余时刻
              // hidden——高度被外部变化（如底部用量计数据到达后 footer 变高）收缩的
              // 过渡帧里，RO/flushSync 仍可能滞后一拍，auto 会让那一帧闪现滚动条，
              // hidden 则最多裁一瞬内容、立即被下一拍收敛。
              activeCount > fit ? "overflow-y-auto" : "overflow-y-hidden",
            )}
          >
            {tray.map(renderItem)}
          </ul>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-0 overflow-hidden"
            style={{ visibility: "hidden" }}
          >
            <ul ref={ghostRef} className="space-y-1.5">
              {full.map(renderItem)}
            </ul>
          </div>
        </div>
      ) : (
        <ul className="space-y-1.5">{tray.map(renderItem)}</ul>
      )}
      <WorkerBatchConfirmDialog
        request={confirmRequest}
        onCancel={() => {
          setConfirmKind(null);
          setConfirmChoice(null);
        }}
        onConfirm={confirmAll}
      />
    </div>
  );
}
