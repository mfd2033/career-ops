"use client";

import { useMemo, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { ExternalLink, Plus, Check, Loader2, ShieldQuestion, Sparkles, Coins, X, Ban, ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { instrumentSerif } from "@/lib/fonts";
import { ATS_LABEL, isSalaryUnknown, type AtsSource, type DiscoveredOffer } from "@/lib/explore";
import { isDragGesture, isExemptClickTarget, isTextSelectionActive } from "@/lib/row-click.mjs";
import { resolveJobReportNum } from "@/lib/report-num.mjs";
import { useReportIndex } from "@/lib/eval-duration-client";
import { useJobs } from "@/components/jobs/job-store";
import { useEvalEngineMenu, type EvalEngineChoice } from "@/components/eval-engine-menu";
import { useExplore } from "./explore-provider";
import { useI18n } from "@/lib/i18n/context";

function freshness(postedAt: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(postedAt)) return "";
  const days = Math.max(0, Math.round((Date.now() - new Date(postedAt + "T00:00:00Z").getTime()) / 86_400_000));
  return days === 0 ? "today" : days === 1 ? "1d ago" : `${days}d ago`;
}

// 公司标：字母组合。
//
// fork-local（2026-11-12）：/api/logo 不再外呼、只读磁盘缓存，探索页的雇主几乎
// 不可能命中缓存 —— 挂 <img> 等于每个卡片换一条 404 和一次闪烁。这里直接出字母块
// （与原 onError 兜底完全同一份样式）。
function Logo({ company }: { company: string }) {
  const letter = (company || "?").trim().charAt(0).toUpperCase();
  return <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-soft text-sm font-semibold text-brand">{letter}</div>;
}

// 卡片与表格行共用的单岗位动作状态：全局 worker 感知 + 入管/评估动作 + 薪资未知打标。
// 勾选（selectable/selected/onToggleSelect）不在这里——它归批量确认管（ADR-0021，
// 由 ResultsList 传入，组成「加入管道 (N)」）。
function useOfferActions(offer: DiscoveredOffer, inPipeline: boolean) {
  const { t } = useI18n();
  const { added, adding, addToPipeline } = useExplore();
  const { jobs, startJob } = useJobs();
  const evalMenu = useEvalEngineMenu();
  const WORKER_LABEL: Record<string, string> = {
    evaluate: t("explore.card.evaluating"),
    pdf: t("explore.card.preparingCv"),
    research: t("explore.card.researching"),
    apply: t("explore.card.filling"),
  };

  // GLOBAL worker awareness: any worker acting on this URL drives the CTA, here
  // and on every other surface that renders this offer (the jobs store is global).
  const job = useMemo(
    () => jobs.filter((j) => j.input === offer.url).sort((a, b) => b.startedAt - a.startedAt)[0],
    [jobs, offer.url],
  );
  const working = job?.status === "running";
  const doneEval = job?.status === "done" && job.kind === "evaluate";
  const statusLabel = WORKER_LABEL[job?.kind ?? ""] ?? t("explore.card.working");

  // 「已评估 · 查看报告」的落点（ADR-0018 同一口径）：报告页 /report/{n}，绝不
  // 落回工作器任务页 /jobs/{id}。evaluatedN 来自页面加载时的追踪表快照，本次
  // 会话刚评估完的行不在里面（appsSnapshot 不随 co-job-done 刷新）——此时按
  // ADR-0018 用任务记录 + /api/report-status 索引凭职位 URL 解析报告号（评估
  // 落定即失效重拉，缓存纪律见 eval-duration-client）。两处都解析不出 →
  // 退 /pipeline 列表。
  const reports = useReportIndex();
  const doneReportN = resolveJobReportNum(job, reports);

  const isAdded = added.has(offer.url) || inPipeline || working || doneEval;
  const isAdding = adding.has(offer.url);
  // 薪资未知（工单 03）：浏览器采集的行没带薪资文本、或文本解析不出月薪时打标。
  // 判定与门控开关无关——门控关闭只是「不过滤」，不改变展示口径。offer.salaryUnknown
  // 是落库侧的门控打标（pipeline.md note 用），不能替代这里的判定：没有填薪资下限时
  // 它一律不置位。只作用于浏览器行——AI 搜索的 offer 压根不带薪资字段，不该被误标。
  // 浏览器 ats 有两种形态：实时探索写 "browser"，持久化的见过台账（whats-new）里 ats
  // 取自 portal 列 = "browser-{平台}"，故用前缀匹配同时覆盖两者。
  const salaryUnknown = offer.ats.startsWith("browser") && isSalaryUnknown(offer);

  const evaluate = (choice: EvalEngineChoice = null) => {
    addToPipeline([offer]); // evaluating implies it's in the pipeline — record it
    startJob({ title: `${t("explore.card.evaluatePrefix")} ${offer.company}`, subtitle: offer.title, kind: "evaluate", input: offer.url, page: "/explore", ...(choice ?? {}) });
  };

  return { job, isAdded, isAdding, working, doneEval, doneReportN, statusLabel, salaryUnknown, evaluate, evalMenu, addOne: () => addToPipeline([offer]) };
}

// What a running worker is doing on this exact posting → the live CTA label.
// ADR-0021: 结果区可勾选（selectable/selected/onToggleSelect 由 ResultsList 传入，
// 组成「加入管道 (N)」的批量确认）；不传即无勾选框（旧调用方不受影响）。
export function DiscoveryCard({
  offer,
  inPipeline,
  evaluatedN,
  selectable,
  selected,
  onToggleSelect,
}: {
  offer: DiscoveredOffer;
  inPipeline: boolean;
  evaluatedN?: string;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
}) {
  const { t } = useI18n();
  const { removeOffers } = useExplore();
  const { isAdded, isAdding, working, doneEval, doneReportN, statusLabel, salaryUnknown, evaluate, evalMenu, addOne } = useOfferActions(offer, inPipeline);
  const unverified = offer.verification === "unconfirmed";
  const fresh = freshness(offer.postedAt) || offer.postedHint || "";

  return (
    <div className="co-rise group flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-surface/40 p-3.5 text-left transition-[transform,border-color,box-shadow] hover:-translate-y-0.5 hover:border-brand/30 hover:shadow-sm">
      <div className="flex items-start gap-3">
        {onToggleSelect && (
          <input
            type="checkbox"
            checked={!!selected}
            onChange={onToggleSelect}
            disabled={!selectable}
            aria-label={t("explore.results.selectAria", { title: offer.title })}
            className="mt-1 size-4 shrink-0 accent-brand max-sm:size-5"
          />
        )}
        <Logo company={offer.company} />
        <a href={offer.url} target="_blank" rel="noopener noreferrer" className="block min-w-0 flex-1 max-sm:min-h-[44px]">
          <h3 className={`${instrumentSerif.className} truncate text-[17px] leading-tight text-foreground transition-colors group-hover:text-brand`}>{offer.title}</h3>
          <p className="mt-0.5 truncate text-[13px] text-muted">
            {offer.company}
            {offer.location && <span className="text-faint"> · {offer.location}</span>}
          </p>
        </a>
        <a
          href={offer.url}
          target="_blank"
          rel="noopener noreferrer"
          title={t("explore.card.openPosting")}
          aria-label={t("explore.card.openPosting")}
          className="-m-1 inline-flex shrink-0 items-center justify-center rounded p-1 text-faint transition-colors hover:text-foreground max-sm:min-h-[44px] max-sm:min-w-[44px]"
        >
          <ExternalLink className="size-4" />
        </a>
        {/* 单卡移除：复用批量「移除所选」的显示层机制（removeOffers → removed 集合，
            provider 持久化到 localStorage），只隐去这一行，不写 pipeline.md。 */}
        <button
          type="button"
          onClick={() => removeOffers([offer.url])}
          title={t("explore.card.dismissTitle")}
          aria-label={t("explore.card.dismiss")}
          className="-m-1 inline-flex shrink-0 items-center justify-center rounded p-1 text-faint opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 max-sm:min-h-[44px] max-sm:min-w-[44px] max-sm:opacity-100 group-hover:opacity-100"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {/* 浏览器(BSK)来源无展示价值，隐藏；保留 ATS 来源标识 */}
        {offer.ats !== "browser" && (
          <span className="rounded border border-border px-1.5 py-0.5 font-medium text-muted">{ATS_LABEL[offer.ats as AtsSource] ?? offer.ats}</span>
        )}
        {fresh && <span className="text-faint">{fresh}</span>}
        {/* 薪资展示（工单 03）：原文直出；无薪资文本或解析不出月薪 → 并列追加
            「薪资未知」标记（不是二选一：原文能拿到就照常直出，只是同时说明它不算数）。 */}
        {offer.salaryText && (
          <span className="inline-flex items-center gap-1 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-medium text-emerald-600 dark:text-emerald-300">
            <Coins className="size-3" /> {offer.salaryText}
          </span>
        )}
        {salaryUnknown && (
          <span
            className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 font-medium text-faint"
            title={t("explore.card.salaryUnknownTitle")}
          >
            <Coins className="size-3" /> {t("explore.card.salaryUnknown")}
          </span>
        )}
        {unverified && (
          <span
            className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-medium text-amber-600 dark:text-amber-300"
            title={t("explore.card.unverifiedTitle")}
          >
            <ShieldQuestion className="size-3" /> {t("explore.card.unverified")}
          </span>
        )}
        {offer.matchedKeyword && (
          <span className="text-faint"             title={t("explore.card.keywordTitle")}>
            · matched <span className="text-brand/80">{offer.matchedKeyword}</span>
          </span>
        )}
      </div>

      {offer.why && (
        <p className="flex items-start gap-1.5 text-[12px] leading-snug text-brand/80">
          <Sparkles className="mt-0.5 size-3 shrink-0" />
          {offer.why}
        </p>
      )}

      <div className="mt-0.5">
        {evaluatedN || doneEval ? (
          <a
            href={evaluatedN ? `/report/${evaluatedN}` : doneReportN ? `/report/${doneReportN}` : "/pipeline"}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-brand-soft px-2.5 py-2 text-xs font-medium text-brand max-sm:min-h-[44px]"
          >
            <Check className="size-3.5" /> {t("explore.card.evaluatedView")}
          </a>
        ) : working ? (
          <div className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-brand/30 bg-brand-soft/60 px-2.5 py-2 text-xs font-medium text-brand">
            <Loader2 className="size-3.5 animate-spin" />
            {statusLabel}
            <span className="text-brand/60">{t("explore.card.inPipeline")}</span>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isAdded || isAdding}
              onClick={addOne}
              className={cn(
                "inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-2 text-xs font-medium transition-colors max-sm:min-h-[44px]",
                isAdded ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" : "bg-surface-hover text-foreground hover:bg-brand-soft hover:text-brand",
              )}
            >
               {isAdding ? <Loader2 className="size-3.5 animate-spin" /> : isAdded ? <Check className="size-3.5" /> : <Plus className="size-3.5" />}
              {isAdded ? t("explore.card.inPipelineLabel") : t("explore.card.addToPipeline")}
            </button>
            <span className="inline-flex flex-1 items-stretch">
              <button
                type="button"
                onClick={() => evaluate()}
                title={unverified ? t("explore.card.evaluateTitleUnverified") : t("explore.card.evaluateTitle")}
                className="inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-l-md border border-r-0 border-brand/30 px-2.5 py-2 text-xs font-medium text-brand transition-colors hover:bg-brand-soft max-sm:min-h-[44px]"
              >
                {t("explore.card.evaluate")} <Coins className="size-3.5 opacity-80" />
              </button>
              <button
                type="button"
                onClick={(e) => evalMenu.toggleAt(e.currentTarget, (choice) => evaluate(choice))}
                title={t("jobs.evalMenuToggle")}
                aria-label={t("jobs.evalMenuToggle")}
                aria-haspopup="menu"
                className="inline-flex shrink-0 items-center justify-center rounded-r-md border border-brand/30 px-1.5 text-brand transition-colors hover:bg-brand-soft max-sm:min-h-[44px] max-sm:min-w-[36px]"
              >
                <ChevronDown className="size-3.5" />
              </button>
            </span>
          </div>
        )}
      </div>
      {evalMenu.node}
    </div>
  );
}

// 结果表格行（列头表格版，与 DiscoveryCard 同一数据面）：结果区从卡片网格换成
// 带列头的表格后，每行的勾选 / 入管 / 评估 / 移除 / 外链能力一概不缩水——动作
// 状态与卡片共用 useOfferActions，只是排版更紧凑（单行主信息 + 次行徽标）。
export function DiscoveryRow({
  offer,
  inPipeline,
  evaluatedN,
  selectable,
  selected,
  onToggleSelect,
  onBlacklist,
  showJdMatch,
}: {
  offer: DiscoveredOffer;
  inPipeline: boolean;
  evaluatedN?: string;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  /** 单行拉黑：由 ResultsList 接入标题门黑名单草稿（与工具栏「拉黑所选」同一回路）。
   *  不传 = 这条路径没有标题门（ATS），按钮不渲染——点了没反应的按钮比没有更糟。 */
  onBlacklist?: () => void;
  /** 是否显示「职责匹配」列（浏览器采集的职责模糊匹配路径为真）。 */
  showJdMatch?: boolean;
}) {
  const { t } = useI18n();
  const { removeOffers } = useExplore();
  const { isAdded, isAdding, working, doneEval, doneReportN, statusLabel, salaryUnknown, evaluate, evalMenu, addOne } = useOfferActions(offer, inPipeline);
  const unverified = offer.verification === "unconfirmed";
  const fresh = freshness(offer.postedAt) || offer.postedHint || "";

  // 点行 = 勾选（ADR-0060 的行点击判定沿用，判定全在 row-click.mjs 纯函数里，
  // 这里只接线）：行内控件命中 a/button/input 一律让路——标题外链、加入管道、
  // 评估、单行移除都保持自己的语义；拖选复制标语的松手 click 由位移与选区两道闸
  // 挡住。不可勾选的行（已入管/已评估）与它那颗 disabled 的复选框同语义：点了不动。
  //
  // 整行仍用默认箭头，不挂 cursor-pointer：点行是勾选而非跳转，手型只代表链接/导航
  // （ADR-0062 增补 #2）；行内真链接与复选框各自保留手型。
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const canToggle = !!onToggleSelect && !!selectable;
  const onRowClick = (e: ReactMouseEvent<HTMLTableRowElement>) => {
    if (!canToggle) return;
    if (isExemptClickTarget(e.target as Element)) return;
    if (isDragGesture(pointerDownRef.current, { x: e.clientX, y: e.clientY })) return;
    if (isTextSelectionActive(window.getSelection?.())) return;
    onToggleSelect?.();
  };

  return (
    <tr
      onPointerDown={(e) => {
        pointerDownRef.current = { x: e.clientX, y: e.clientY };
      }}
      onClick={onRowClick}
      // 选中底色是行点击的可见回报（复选框之外第二个信号）；未选中时保留原有 hover。
      className={cn("group transition-colors", selected ? "bg-brand-soft/40" : "hover:bg-surface-hover/40")}
    >
      <td className="px-3 py-2 align-middle">
        {onToggleSelect && (
          <input
            type="checkbox"
            checked={!!selected}
            onChange={onToggleSelect}
            disabled={!selectable}
            aria-label={t("explore.results.selectAria", { title: offer.title })}
            // 手型显式挂在复选框上（行本身是箭头）：与 tracker 表、收件箱同口径。
            className="size-4 shrink-0 cursor-pointer accent-brand"
          />
        )}
      </td>
      <td className="max-w-[340px] px-3 py-2">
        <a href={offer.url} target="_blank" rel="noopener noreferrer" className="block min-w-0">
          <span className={`${instrumentSerif.className} block truncate text-[15px] leading-tight text-foreground transition-colors group-hover:text-brand`}>
            {offer.title}
          </span>
        </a>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-faint">
          {fresh && <span>{fresh}</span>}
          {unverified && (
            <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-medium text-amber-600 dark:text-amber-300" title={t("explore.card.unverifiedTitle")}>
              <ShieldQuestion className="size-3" /> {t("explore.card.unverified")}
            </span>
          )}
          {offer.matchedKeyword && (
            <span title={t("explore.card.keywordTitle")}>
              · matched <span className="text-brand/80">{offer.matchedKeyword}</span>
            </span>
          )}
          {offer.why && <span className="truncate text-brand/80">{offer.why}</span>}
        </div>
        {/* 职责模糊匹配：列出命中这段岗位职责的关键词（按提取顺序）。 */}
        {offer.jdMatched && offer.jdMatched.length > 0 && (
          <div className="mt-0.5 text-[11px] text-muted">
            {t("explore.results.jdHits")}
            {offer.jdMatched.map((kw, i) => (
              <span key={kw}>
                {i > 0 ? " · " : ""}
                <span className="font-medium text-brand-text">{kw}</span>
              </span>
            ))}
          </div>
        )}
      </td>
      <td className="px-3 py-2">
        {/* 薪资原文直出；解析不出月薪 → 并列「薪资未知」（与卡片同一口径，不是二选一） */}
        {offer.salaryText ? (
          <span className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-300">
            <Coins className="size-3" /> {offer.salaryText}
          </span>
        ) : salaryUnknown ? (
          <span className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-border px-1.5 py-0.5 text-[11px] font-medium text-faint" title={t("explore.card.salaryUnknownTitle")}>
            <Coins className="size-3" /> {t("explore.card.salaryUnknown")}
          </span>
        ) : (
          <span className="text-faint">—</span>
        )}
      </td>
      {showJdMatch && (
        <td className="whitespace-nowrap px-3 py-2 text-right">
          {typeof offer.jdScore === "number" ? (
            <span
              className={cn(
                "inline-flex items-center gap-1.5 text-[12.5px] font-semibold tabular-nums",
                offer.jdScore >= 70 ? "text-emerald-600 dark:text-emerald-300" : "text-amber-700 dark:text-amber-300",
              )}
            >
              <span className="size-1.5 rounded-full bg-current" />
              {offer.jdScore}%
              <span className="inline-block h-1 w-9 overflow-hidden rounded-full bg-foreground/10 align-middle">
                <span className="block h-full rounded-full bg-current" style={{ width: `${Math.max(4, Math.min(100, offer.jdScore))}%` }} />
              </span>
            </span>
          ) : offer.jdUnmatched ? (
            <span className="text-[11px] text-faint">{t("explore.results.jdUnmatched")}</span>
          ) : (
            <span className="text-faint">—</span>
          )}
        </td>
      )}
      <td className="px-3 py-2">
        {/* 浏览器(BSK)来源无展示价值，隐藏；保留 ATS 来源标识（与卡片同一口径） */}
        {offer.ats !== "browser" ? (
          <span className="whitespace-nowrap rounded border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted">{ATS_LABEL[offer.ats as AtsSource] ?? offer.ats}</span>
        ) : (
          <span className="text-faint">—</span>
        )}
      </td>
      <td className="px-3 py-2">
        <div className="flex items-center justify-end gap-1.5">
          {evaluatedN || doneEval ? (
            <a
              href={evaluatedN ? `/report/${evaluatedN}` : doneReportN ? `/report/${doneReportN}` : "/pipeline"}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-brand-soft px-2.5 py-1.5 text-xs font-medium text-brand"
            >
              <Check className="size-3.5" /> {t("explore.card.evaluatedView")}
            </a>
          ) : working ? (
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-brand/30 bg-brand-soft/60 px-2.5 py-1.5 text-xs font-medium text-brand">
              <Loader2 className="size-3.5 animate-spin" />
              {statusLabel}
            </span>
          ) : (
            <>
              <button
                type="button"
                disabled={isAdded || isAdding}
                onClick={addOne}
                className={cn(
                  "inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-1.5 text-xs font-medium transition-colors",
                  isAdded ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" : "bg-surface-hover text-foreground hover:bg-brand-soft hover:text-brand",
                )}
              >
                {isAdding ? <Loader2 className="size-3.5 animate-spin" /> : isAdded ? <Check className="size-3.5" /> : <Plus className="size-3.5" />}
                {isAdded ? t("explore.card.inPipelineLabel") : t("explore.card.addToPipeline")}
              </button>
              <span className="inline-flex items-stretch">
                <button
                  type="button"
                  onClick={() => evaluate()}
                  title={unverified ? t("explore.card.evaluateTitleUnverified") : t("explore.card.evaluateTitle")}
                  className="inline-flex items-center gap-1 whitespace-nowrap rounded-l-md border border-r-0 border-brand/30 px-2 py-1.5 text-xs font-medium text-brand transition-colors hover:bg-brand-soft"
                >
                  {t("explore.card.evaluate")}
                </button>
                <button
                  type="button"
                  onClick={(e) => evalMenu.toggleAt(e.currentTarget, (choice) => evaluate(choice))}
                  title={t("jobs.evalMenuToggle")}
                  aria-label={t("jobs.evalMenuToggle")}
                  aria-haspopup="menu"
                  className="inline-flex shrink-0 items-center justify-center rounded-r-md border border-brand/30 px-1.5 text-brand transition-colors hover:bg-brand-soft"
                >
                  <ChevronDown className="size-3.5" />
                </button>
              </span>
            </>
          )}
          {/* 单行拉黑：与工具栏「拉黑所选」同一条回路（打开标题门弹窗、候选词只取这
              一行的标题、保存前先试算），只是不必先勾选再回工具栏。排在 × 左侧——
              移除是隐去本次显示，拉黑是让下一次扫描不再回来，后者语义更重。 */}
          {onBlacklist && (
            <button
              type="button"
              onClick={onBlacklist}
              title={t("explore.results.blacklistRowTitle")}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-border px-2 py-1.5 text-xs font-medium text-muted transition-colors hover:border-brand/30 hover:bg-brand-soft hover:text-brand"
            >
              <Ban className="size-3.5" /> {t("explore.results.blacklistRow")}
            </button>
          )}
          {/* 单行移除：复用批量「移除所选」的显示层机制（removeOffers → removed 集合），
              只隐去这一行，不写 pipeline.md。表格行密度高，× 常显（不玩卡片那套
              悬停浮现），否则窄屏/触屏上几乎点不到。 */}
          <button
            type="button"
            onClick={() => removeOffers([offer.url])}
            title={t("explore.card.dismissTitle")}
            aria-label={t("explore.card.dismiss")}
            className="inline-flex items-center justify-center rounded p-1 text-faint transition-colors hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
        {evalMenu.node}
      </td>
    </tr>
  );
}
