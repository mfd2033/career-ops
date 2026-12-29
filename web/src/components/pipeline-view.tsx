"use client";

import { Fragment, memo, useCallback, useEffect, useDeferredValue, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Search, ChevronsUpDown, ChevronDown, X, Compass, ArrowRight, RotateCcw, Loader2, SkipForward, HeartPulse, ExternalLink } from "lucide-react";
import type { Application, InboxJob } from "@/lib/career-ops";
import { Badge } from "@/components/ui/badge";
import { CompanyLogo } from "@/components/company-logo";
import { RowSlot } from "@/components/row-slot";
// 投递时机常驻条（Kaneo CO-44 / ADR-0085）：把四平台黄金时间矩阵变成页头一句建议。
import { DeliveryTimeHint, LEVEL_TONE } from "@/components/delivery-time-hint";
import { canonStatus, fmtDuration, scoreTone, statusDot, checkupTone, CANONICAL_STATES } from "@/lib/format";
// 批量改状态的失败文案沿用单选写回的同一套映射（ADR-0036）：不猜原因，能说清就说清。
import { describeStatusWriteError, offlineStatusWriteError } from "@/lib/status-write-error.mjs";
import type { CheckupEntry } from "@/lib/format";
import { CHECKUP_RISK_LABELS } from "@/lib/company-checkups.mjs";
import { orderApplications, buildContextQuery, countSelectedOffView, defaultPipelineTab } from "@/lib/pipeline-order.mjs";
import { normalizeUrl } from "@/lib/core/url-key.mjs";
// 行内「打开职位原帖」：只有通过 http(s) 校验的 URL 才可点（手粘行可能是坏链）。
import { openableUrl } from "@/lib/inbox-url.mjs";
// 收件箱关键词条（ADR-0068）：kwd 是视图型 URL 参数（与 tab/q/company 同语言），
// 只作用于 INBOX 行集——有意不进 orderApplications/buildContextQuery 共享链。
import { parseKwdParam, serializeKwd } from "@/lib/inbox-keywords.mjs";
// 报告薪资（ADR-0037）：列里显示归一化月薪区间，字段原文进悬停提示。
import { formatSalaryRange } from "@/lib/report-salary.mjs";
import { sourceLabel, sourcePlatform } from "@/lib/source-label.mjs";
import { windowAt } from "@/lib/delivery-window.mjs";
import type { DeliveryLevel } from "@/lib/delivery-window.mjs";
import { InboxTriage } from "@/components/inbox/inbox-triage";
import { useJobs } from "@/components/jobs/job-store";
import { useEvalEngineMenu, type EvalEngineChoice, type EvalEnginePick } from "@/components/eval-engine-menu";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";
import { useUnknownEmployerPolicy } from "@/lib/use-unknown-employer";
import { resolveCompanyLabel } from "@/lib/unknown-employer.mjs";

// 无 tab 参数时的默认视图由 defaultPipelineTab 决定：已评估队列非空 → EVALUATED，
// 否则 ALL。INBOX 是分诊队列，仍只通过它自己的 tab 进入。
const TABS = [
  "INBOX",
  "ALL",
  "EVALUATED",
  "APPLIED",
  "RESPONDED",
  "INTERVIEW",
  "OFFER",
  "HIRED",
  "REJECTED",
  "EXPIRED",
  "DISCARDED",
  "SKIP",
] as const;
type Tab = (typeof TABS)[number];

// Column order == this array's order (the header and the body both follow it):
// salary (报告薪资, ADR-0037) sits right after score — the two numbers a user
// trades off against each other; checkup (体检★, ADR-0064) follows salary so
// all three evaluative numbers stay adjacent in one band.
const SORT_KEYS = ["company", "role", "score", "salary", "checkup", "duration", "status", "date"] as const;
type SortKey = (typeof SORT_KEYS)[number];

export function PipelineView({
  applications,
  inbox,
  scoredUrls,
  checkups,
}: {
  applications: Application[];
  inbox: InboxJob[];
  scoredUrls?: Record<string, { score: string }>;
  /** 公司体检 (ADR-0025): tracker# → latest checkup. Absent/empty → no badges
   *  (graceful degradation). Feeds the ★ badge, the 体检 column, and the
   *  checkup sort key (ADR-0064) — never filter, score, or any gate. */
  checkups?: Record<string, CheckupEntry>;
}) {
  // Tooltip text for one tracker#'s checkup badge: star, date, zh risk labels,
  // history when re-checked. No entry → null (badge not rendered).
  const checkupTitle = (n: string): string | null => {
    const c = checkups?.[n];
    if (!c) return null;
    const risks = c.risks.map((r) => (CHECKUP_RISK_LABELS as Record<string, string>)[r] ?? r).join(" / ");
    const parts = [`公司体检 ★${c.star.toFixed(1)}（${c.date}）`];
    if (risks) parts.push(risks);
    if (c.note) parts.push(c.note);
    if (c.count > 1) parts.push(`共 ${c.count} 次（最低 ★${c.minStar.toFixed(1)}）`);
    return parts.join(" · ");
  };
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { t } = useI18n();
  // 未知雇主策略（挂载后读取，避免 SSR/hydration 不一致）。与详情页共用同一条显示规则，
  // 所以 `?` 行在列表里也会显示成「{代招方}（代招）」而不是一个孤零零的问号。
  const employerPolicy = useUnknownEmployerPolicy();
  const companyLabel = (r: Application) =>
    resolveCompanyLabel({ company: r.company, agency: r.reportVia, policy: employerPolicy });

  // Display labels for tabs/sort keys/statuses. The URL param values stay the
  // canonical English strings; only the visible text is localized.
  const TAB_LABELS: Record<Tab, string> = {
    INBOX: t("pipeline.tab.inbox"),
    ALL: t("pipeline.tab.all"),
    EVALUATED: t("pipeline.tab.evaluated"),
    APPLIED: t("pipeline.tab.applied"),
    RESPONDED: t("pipeline.tab.responded"),
    INTERVIEW: t("pipeline.tab.interview"),
    OFFER: t("pipeline.tab.offer"),
    HIRED: t("pipeline.tab.hired"),
    REJECTED: t("pipeline.tab.rejected"),
    EXPIRED: t("pipeline.tab.expired"),
    DISCARDED: t("pipeline.tab.discarded"),
    SKIP: t("pipeline.tab.skip"),
  };
  const SORT_LABELS: Record<SortKey, string> = {
    company: t("pipeline.col.company"),
    role: t("pipeline.col.role"),
    score: t("pipeline.col.score"),
    salary: t("pipeline.col.salary"),
    checkup: t("pipeline.col.checkup"),
    duration: t("pipeline.col.duration"),
    status: t("pipeline.col.status"),
    date: t("pipeline.col.date"),
  };
  const statusLabel = (s: string) => {
    const key = `pipeline.status.${s.toLowerCase()}`;
    const v = t(key);
    return v === key ? s : v;
  };

  // The URL is the SINGLE source of truth for tab/min/max/sort/dir, so the home stat
  // tiles' deep links, the analytics drilldown links (ADR-0067) AND the assistant's
  // filterPipeline/navigate actions drive
  // the table identically (no useState mirror → no desync).
  const pTab = (params.get("tab") ?? "").toUpperCase();
  // 缺省值随数据走（见 defaultPipelineTab）：已评估 > 0 落 EVALUATED，否则 ALL。
  // URL 里有合法 tab 时它永远优先——深链、助手 navigate、返回链接都不受影响。
  const tab: Tab = (TABS as readonly string[]).includes(pTab)
    ? (pTab as Tab)
    : (defaultPipelineTab(applications) as Tab);
  const pMin = parseFloat(params.get("min") ?? "");
  const minFilter: number | null = Number.isFinite(pMin) ? pMin : null;
  // max（ADR-0067）：分数上限，与 min 组成半开区间 [min, max)——分析页分数桶下钻的落地端。
  const pMax = parseFloat(params.get("max") ?? "");
  const maxFilter: number | null = Number.isFinite(pMax) ? pMax : null;
  // company（ADR-0067）：公司名全等筛选——分析页 Top 公司下钻的落地端。URLSearchParams
  // 已负责解码，这里不再加工（全等口径与分析页 Map 分组同源）。
  const companyFilter = params.get("company") || null;
  const pSort = params.get("sort") ?? "";
  const sortKey: SortKey = (SORT_KEYS as readonly string[]).includes(pSort) ? (pSort as SortKey) : "score";
  const sort = { key: sortKey, dir: (params.get("dir") === "1" ? 1 : -1) as 1 | -1 };

  // Search stays LOCAL for snappy typing; seeded from the URL and re-synced only
  // when the URL's q changes (i.e. the assistant set it) — never per keystroke.
  const [q, setQ] = useState(params.get("q") ?? "");
  const lastUrlQ = useRef(params.get("q") ?? "");
  useEffect(() => {
    const urlQ = params.get("q") ?? "";
    if (urlQ !== lastUrlQ.current) {
      lastUrlQ.current = urlQ;
      setQ(urlQ);
    }
  }, [params]);

  // 投递时机列（ADR-0085 修订）：该行来源平台在当前时刻的可投结论（best/ok/avoid）。
  // 与页头 DeliveryTimeHint 同一引擎、同一纪律——时钟只在浏览器里算，首帧 now=null 走
  // 「—」占位，避免 hydration 文案不一致；每 30 秒重算一次，跨窗口边界时结论才真正翻面。
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const deliveryLevelOf = (url: string): DeliveryLevel | null => {
    const platform = sourcePlatform(url);
    if (!platform || !now) return null;
    return windowAt(platform, now).level as DeliveryLevel;
  };

  const setParams = useCallback(
    (updates: Record<string, string | number | null>) => {
      const sp = new URLSearchParams(params.toString());
      for (const [k, v] of Object.entries(updates)) {
        if (v == null || v === "") sp.delete(k);
        else sp.set(k, String(v));
      }
      const qs = sp.toString();
      router.replace(`${pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
    },
    [params, router, pathname],
  );

  // 关键词条选中态（ADR-0068 决议 5）：URL 是唯一真相（与 tab/min/company 同姿态），
  // 刷新/前进后退/assistant navigate 都直接恢复；`kwd=` 非法段在 parseKwdParam 里丢弃。
  const kwdSet = useMemo(() => parseKwdParam(params.get("kwd") ?? ""), [params]);
  const toggleKwd = useCallback(
    (word: string) => {
      const next = new Set(kwdSet);
      if (next.has(word)) next.delete(word);
      else next.add(word);
      setParams({ kwd: next.size ? serializeKwd(next) : null });
    },
    [kwdSet, setParams],
  );
  const clearKwd = useCallback(() => setParams({ kwd: null }), [setParams]);
  // 死词剪枝落地（ADR-0068 后续修复）：只从 URL 里去掉已无存活命中的词，
  // 幸存词保留选中态（部分剪枝）。
  const pruneKwd = useCallback(
    (terms: string[]) => {
      const next = new Set(kwdSet);
      for (const t of terms) next.delete(t);
      if (next.size === kwdSet.size) return;
      setParams({ kwd: next.size ? serializeKwd(next) : null });
    },
    [kwdSet, setParams],
  );

  // Pending + deduped by CANONICAL url key (normalizeUrl) so header count, tab
  // count and triage list all agree on one number even when pipeline.md lists
  // the same posting under two raw urls (http/https twin, tracking params).
  const pendingInbox = useMemo(() => {
    const seen = new Set<string>();
    const out: InboxJob[] = [];
    for (const j of inbox) {
      const key = normalizeUrl(j.url);
      if (j.done || seen.has(key)) continue;
      seen.add(key);
      out.push(j);
    }
    return out;
  }, [inbox]);

  // Filtering/sorting live in pipeline-order.mjs — the single source of truth
  // shared with the report detail page so its prev/next navigation reproduces
  // this exact context (the list view and the detail nav must never drift).
  // 搜索框输入即时回显（q），但喂给过滤/排序与行链接的是 useDeferredValue 的延迟值：
  // 快速连打时 React 先用旧 deferredQ 低优先级渲染，避免每个字符都重排整表。
  const deferredQ = useDeferredValue(q);

  const filtered = useMemo(
    () => orderApplications(applications, { tab, min: minFilter, max: maxFilter, company: companyFilter ?? "", q: deferredQ, sortKey: sort.key, dir: sort.dir }),
    [applications, tab, minFilter, maxFilter, companyFilter, deferredQ, sort],
  );

  // The context a row link carries into the report page (and back out again):
  // tab/min/max/company/sort/dir are URL params, q is the local search state. Passing it
  // means "previous/next" and the back link return to THIS view, not the
  // default one. Built by the shared buildContextQuery so the report page's
  // prev/next/back links serialize the context IDENTICALLY. tab==="INBOX"
  // never reaches here (no tracker rows to link).
  const contextQuery = useMemo(
    () => buildContextQuery({ tab, min: minFilter, max: maxFilter, company: companyFilter ?? "", sortKey: sort.key, dir: sort.dir, q: deferredQ }),
    [tab, minFilter, maxFilter, companyFilter, sort.key, sort.dir, deferredQ],
  );

  // 虚拟滚动（B）：只渲染视口内的行 + overscan。A 阶段抽了 memo 行，但勾选/切 tab/排序
  // 会改 contextQuery（tab/sort/q 都在其中）→ 每行 href 变 → 整表 700 行仍同步 reconcile；
  // memo 拦不住这个。虚拟化把任意交互都钉在视口规模，才是 #2 卡顿的根治。
  // 行高用 measureElement 动态测（重评行有第二行，比估算高）。overscan 12 行 ≫ 粘性表头
  // 高度，把「表头占位导致的顶部偏移」自然吃进 overscan 余量，不另算 paddingStart。
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowVirtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 52,
    overscan: 12,
    getItemKey: (index) => filtered[index]?.n ?? index,
  });

  // ── Batch re-evaluate ──
  // Selection is keyed by application number (r.n). Posting URLs are resolved
  // lazily from each row's report `**URL:**` header via /api/pipeline/urls the
  // moment the user checks the first box — never on a plain page visit — so
  // the default pipeline browse path stays free of report-header reads. The
  // batch fires ONE kind:"batch-evaluate" job carrying all selected http(s)
  // URLs: the backend (/api/batch-evaluate) runs the SAME engine as single
  // evaluation — the config-page CLI + model — sequentially over all URLs
  // while holding the tracker write token, instead of N separate single-evaluate agent
  // runs. When it finishes it emits co-job-done → router.refresh() picks up
  // the new scores / statuses / report bodies in one refresh.
  const { startJob } = useJobs();
  const evalMenu = useEvalEngineMenu("evaluate");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [urlMap, setUrlMap] = useState<Record<string, string> | null>(null);
  const [urlMapLoading, setUrlMapLoading] = useState(false);
  const [lastBatchId, setLastBatchId] = useState<string | null>(null);
  const urlMapFetched = useRef(false);
  // Batch skip (EVALUATED tab only): marks selected rows SKIP — the canonical
  // "don't apply" state (its own 跳过 tab), same write as the report-page single
  // skip since ADR-0040.
  const [skipBusy, setSkipBusy] = useState(false);
  const selectAllRef = useRef<HTMLInputElement>(null);

  // Lazy-fetch the URL map the first time a row is checked. Reset on clear so
  // the next batch cycle refetches against the freshest reports (a finished
  // job may have written a URL the cache predates).
  useEffect(() => {
    if (selected.size === 0 || urlMapFetched.current) return;
    urlMapFetched.current = true;
    setUrlMapLoading(true);
    fetch("/api/pipeline/urls")
      .then((r) => r.json())
      .then((m) => setUrlMap(typeof m === "object" && m ? (m as Record<string, string>) : {}))
      .catch(() => setUrlMap({}))
      .finally(() => setUrlMapLoading(false));
  }, [selected.size]);

  const reevaluableCount = useMemo(
    () => (urlMap ? [...selected].filter((n) => urlMap[n]).length : 0),
    [selected, urlMap],
  );

  // 批量条常显后未勾选是常态而不是空态：三个动作按钮一律置灰，title 改成同一句
  // 「先勾选」指引（条体自己说明白了它在那里能干什么）。
  const needSelection = selected.size === 0;

  // 勾选与筛选是两件事：在「全部」勾、切到某个 tab 或输入搜索词后再确认，是这个持久
  // 批量条的正当用法（勾选集就是批次，筛选只是当前窗口）。所以这里不把计数收窄——收窄
  // 会把半批勾选静默丢掉——而是把「有多少勾选在屏幕外」说出来。重新评估按 URL 烧评估
  // 成本，唯一不能发生的是对看不见的行动手却不说（对照探索页批量条：那里的文案承诺
  // 「全选可加入」，故必须收窄到可见集合，见 results-view.mjs / ADR-0021）。
  const selectedOffView = useMemo(
    () => countSelectedOffView(applications, filtered, selected),
    [applications, filtered, selected],
  );

  // 「建议体检」角标（ADR-0041 决议 2）：已评估 tab 激活时懒加载一次（同
  // /api/pipeline/urls 的纪律 —— 普通浏览不做报告头读取），co-job-done 后重拉。
  // 纯提示，不参与勾选或任何自动决策。
  const [suggests, setSuggests] = useState<Set<string> | null>(null);
  const fetchSuggests = useCallback(() => {
    fetch("/api/pipeline/checkup-suggest")
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => setSuggests(m && typeof m === "object" ? new Set(Object.keys(m as Record<string, true>)) : new Set()))
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (tab === "EVALUATED") fetchSuggests();
  }, [tab, fetchSuggests]);

  // Header checkbox checked / indeterminate state tracks the VISIBLE (filtered)
  // rows, not all applications — so "select all" means "all on this tab".
  useEffect(() => {
    const el = selectAllRef.current;
    if (!el) return;
    const checkedCount = filtered.filter((r) => selected.has(r.n)).length;
    el.checked = filtered.length > 0 && checkedCount === filtered.length;
    el.indeterminate = checkedCount > 0 && checkedCount < filtered.length;
  }, [filtered, selected]);

  // Refresh the server snapshot whenever the batch evaluate finishes — the
  // evaluator wrote real tracker rows / reports the page doesn't yet see.
  useEffect(() => {
    if (!lastBatchId) return;
    const onDone = (e: Event) => {
      const detail = (e as CustomEvent).detail as { kind?: string } | undefined;
      if (detail?.kind === "evaluate" || detail?.kind === "batch-evaluate" || detail?.kind === "batch-checkup") {
        router.refresh();
        fetchSuggests(); // 体检写入后「建议体检」集合会变（新记录的行不再建议）
      }
    };
    window.addEventListener("co-job-done", onDone);
    return () => window.removeEventListener("co-job-done", onDone);
  }, [lastBatchId, router, fetchSuggests]);

  const reevaluateSelected = useCallback((choice: EvalEngineChoice | EvalEnginePick[] = null) => {
    if (selected.size === 0 || !urlMap || urlMapLoading) return;
    const targets = [...selected].filter((n) => urlMap[n]);
    if (targets.length === 0) return;
    const batchId = `batch-${Date.now()}`;
    setLastBatchId(batchId);
    startJob({
      title: t("pipeline.batchReevaluate", { count: targets.length }),
      subtitle: t("pipeline.reevaluateSubtitle"),
      kind: "batch-evaluate",
      input: targets.map((n) => urlMap[n]).join("\n"),
      urls: targets.map((n) => urlMap[n]),
      page: "/pipeline",
      batchId,
      ...(Array.isArray(choice) ? { engines: choice } : (choice ?? {})),
    });
    // Clear selection + reset URL cache so the next cycle refetches fresh.
    setSelected(new Set());
    setUrlMap(null);
    urlMapFetched.current = false;
  }, [selected, urlMap, urlMapLoading, startJob, t]);

  // Batch checkup (EVALUATED tab only, ADR-0041): fire ONE kind:"batch-checkup"
  // job carrying every selected row number. The backend resolves each row's
  // checkup target (company / Via) at dispatch and unresolvable rows come back
  // as failed items — the client does no eligibility filtering of its own, so
  // the batch bar's count never lies about what was sent. Selection clears on
  // launch like batch re-evaluate (the card on /jobs carries the progress).
  const CHECKUP_BATCH_MAX = 20; // same per-batch cap as /api/batch-evaluate
  const checkupSelected = useCallback(() => {
    if (selected.size === 0 || selected.size > CHECKUP_BATCH_MAX) return;
    const targets = [...selected];
    const batchId = `batch-checkup-${Date.now()}`;
    setLastBatchId(batchId);
    startJob({
      title: t("pipeline.batchCheckup", { count: targets.length }),
      kind: "batch-checkup",
      input: targets.join(","),
      ns: targets,
      page: "/pipeline",
      batchId,
    });
    setSelected(new Set());
  }, [selected, startJob, t]);

  // Row click toggles selection (the blank area outside the checkbox). Links and
  // the checkbox cell stop propagation so navigation / checkbox toggle are not
  // hijacked by the row click.
  //
  // 整行用默认箭头，不挂 cursor-pointer：点行 = 勾选而非跳转，而手型按团队规范只代表
  // 链接/导航（ADR-0062 增补），否则又回到「点哪都跳」的错觉。行内的原生 checkbox 与
  // 公司名真链接各自保留手型，不在本规则约束内。可勾选线索靠 hover 底色，不靠光标。
  const toggleRow = useCallback((n: string) => {
    // 上一批的回执只对那一批成立；勾选一变就撤掉，避免旧失败数挂在新选择上。
    setStatusResult(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });
  }, []);

  // Batch skip: write SKIP for every selected row — the canonical "don't apply"
  // state (its own 跳过 tab). Only offered on the EVALUATED tab, so every target
  // is currently Evaluated → a legal forward terminal transition. Sequential
  // POSTs (not concurrent) so they don't fight over the tracker lock (503); a
  // self-built confirm dialog guards the blast radius of a terminal, non-undoable
  // bulk write（window.confirm 已换自研弹窗，UI 审计 2026-10-31 FAIL #12，复用
  // ADR-0057/0061 的内嵌弹窗模式）。
  const [skipConfirmOpen, setSkipConfirmOpen] = useState(false);
  const requestSkip = useCallback(() => {
    if (selected.size === 0 || skipBusy) return;
    setSkipConfirmOpen(true);
  }, [selected.size, skipBusy]);
  const skipSelected = useCallback(async () => {
    if (selected.size === 0 || skipBusy) return;
    const targets = [...selected];
    setSkipConfirmOpen(false);
    setSkipBusy(true);
    try {
      for (const n of targets) {
        await fetch("/api/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ n, status: "SKIP" }),
        });
      }
      router.refresh();
      setSelected(new Set());
    } finally {
      setSkipBusy(false);
    }
  }, [selected, skipBusy, router, t]);

  // Batch status change (EVALUATED tab only): pick a canonical target, confirm, then
  // write row by row. Same serial-POST discipline as batch skip — concurrent writes
  // fight over the tracker lock. Failed rows stay selected, so retrying is just
  // picking the target again; successes are cleared (they leave this tab on refresh).
  const [statusTarget, setStatusTarget] = useState<string>("");
  const [statusConfirmOpen, setStatusConfirmOpen] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusResult, setStatusResult] = useState<{ ok: number; failed: number; status: string; detail: string } | null>(null);
  const requestStatusChange = useCallback(
    (target: string) => {
      if (!target || selected.size === 0 || statusBusy) return;
      setStatusResult(null);
      setStatusTarget(target);
      setStatusConfirmOpen(true);
    },
    [selected.size, statusBusy],
  );
  const cancelStatusChange = useCallback(() => {
    setStatusConfirmOpen(false);
    setStatusTarget("");
  }, []);
  const applyStatusSelected = useCallback(async () => {
    if (!statusTarget || selected.size === 0 || statusBusy) return;
    const targets = [...selected];
    const target = statusTarget;
    setStatusConfirmOpen(false);
    setStatusBusy(true);
    let ok = 0;
    const failedRows: string[] = [];
    // 第一条失败原因就够定位问题：批量里每行可能撞同一种失败（锁、行号重复、
    // 服务未起），逐行堆同一句只会把条体撑爆。
    let detail = "";
    try {
      for (const n of targets) {
        try {
          const res = await fetch("/api/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ n, status: target }),
          });
          if (!res.ok) {
            const err = describeStatusWriteError(res.status, await res.json().catch(() => null));
            if (!detail) detail = t(err.key, err.detail ? { detail: err.detail } : undefined);
            failedRows.push(n);
            continue;
          }
          ok += 1;
        } catch {
          const err = offlineStatusWriteError();
          if (!detail) detail = t(err.key);
          failedRows.push(n);
        }
      }
      router.refresh();
      setSelected(new Set(failedRows));
      setStatusTarget("");
      if (failedRows.length > 0) setStatusResult({ ok, failed: failedRows.length, status: target, detail });
    } finally {
      setStatusBusy(false);
    }
  }, [statusTarget, selected, statusBusy, router, t]);
  // 失败回执一次算好，正文与悬停 title 共用——条体用 truncate 截断，全文不能被丢掉。
  const statusResultText = statusResult
    ? statusResult.ok > 0
      ? t("pipeline.batchStatusPartial", {
          ok: statusResult.ok,
          total: statusResult.ok + statusResult.failed,
          status: statusLabel(statusResult.status),
          failed: statusResult.failed,
          detail: statusResult.detail,
        })
      : t("pipeline.batchStatusFailed", { failed: statusResult.failed, detail: statusResult.detail })
    : "";

  return (
    /* 内容区宽度自适应（ADR-0065）：外层不设 mx-auto/max-w，铺满左侧栏右侧的全部可用宽度
       （原 ADR-0011 语境里的 mx-auto max-w-6xl 已退役）；定高/滚动布局仍按 ADR-0011。 */
    <div className="px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24 md:flex md:h-screen md:flex-col">
      <div className="flex items-end justify-between gap-4 md:shrink-0">
        <div>
          <h1 className="font-display text-2xl tracking-tight text-landing">{t("pipeline.title")}</h1>
          {/* 「N 在收件箱 · M 已追踪」摘要行已按用户要求移除（2026-10-28）：
              收件箱数在 INBOX tab 批量条有呈现，tracker 总数分析页可见，标题下不再挂。 */}
        </div>
        {/* the tracker has its own search; the inbox brings its own facet filters */}
        {tab !== "INBOX" && (
          <div className="relative w-64 max-w-[40vw]">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("pipeline.searchPlaceholder")}
              className="w-full rounded-md border border-border bg-surface/60 py-2 pl-9 pr-9 text-sm outline-none transition-colors placeholder:text-faint focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40"
            />
            {/* 一键清除：仅在有输入时显示。q 是本地态，清除即时生效；若 URL 也带了
                q（assistant 深链设置），一并清掉，避免刷新后被旧值重新 seed 回来。 */}
            {q && (
              <button
                type="button"
                onClick={() => {
                  setQ("");
                  if (params.get("q")) setParams({ q: null });
                }}
                title={t("pipeline.clearSearch")}
                aria-label={t("pipeline.clearSearch")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-faint transition-colors hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* 投递时机（ADR-0085）：常驻槽位，首帧渲染同高占位，不会把下面的表格顶开。 */}
      <DeliveryTimeHint />

      {/* tabs */}
      <div className="mt-6 flex flex-wrap gap-1 border-b border-border md:shrink-0">
        {TABS.map((tabKey) => {
          const count =
            tabKey === "INBOX"
              ? pendingInbox.length
              : tabKey === "ALL"
                ? applications.length
                : applications.filter((r) => canonStatus(r.status).includes(tabKey)).length;
          return (
            <button
              key={tabKey}
              onClick={() => setParams({ tab: tabKey })}
              className={cn(
                "-mb-px inline-flex items-center justify-center border-b-2 px-3 py-2 text-xs font-medium transition-colors max-sm:min-h-[44px]",
                tab === tabKey
                  ? "border-brand text-foreground"
                  : "border-transparent text-muted hover:text-foreground",
              )}
            >
              {TAB_LABELS[tabKey]} <span className="text-faint tabular-nums">{count}</span>
            </button>
          );
        })}
        {/* 分数筛选 chip 住进 tabs 行（ADR-0039 决议 5）：它原先是 tabs 下面的独立一行，
            点 X 清除时整行消失会把列表上跳——同一类位移。tabs 行本就常驻，chip 的挂载/
            卸载不再改变列表高度。窄屏下它仍可能让 tabs 行多/少折一行：已知残差。 */}
        {tab !== "INBOX" && (minFilter != null || maxFilter != null || companyFilter != null) && (
          <div className="ml-auto flex items-center gap-2 pl-2">
            <span className="text-xs text-faint">{t("pipeline.filtered")}</span>
            {/* 分数 chip 按自身维度挂载（ADR-0067 决议 5）：只有 company 筛选时不得
                渲染分数 chip——容器门比成员宽会把 null 推进 toFixed，company-only
                落地实测即撞此坑。 */}
            {(minFilter != null || maxFilter != null) && (
              <button
                type="button"
                onClick={() => setParams({ min: null, max: null })}
                className="inline-flex items-center gap-1.5 rounded-full border border-brand/40 bg-brand-soft px-2.5 py-1 text-xs font-medium text-brand transition-colors hover:bg-brand/15"
                title={t("pipeline.clearScoreFilter")}
              >
                {/* 分数是一个维度、一枚 chip（ADR-0067 决议 5）：有 max 时单枚显示完整
                    区间，清除上下限一起清；无 max 时维持现状「分数 ≥ x」只清 min。 */}
                {maxFilter != null
                  ? minFilter != null
                    ? t("pipeline.scoreRange", { min: minFilter.toFixed(1), max: maxFilter.toFixed(1) })
                    : t("pipeline.scoreLt", { max: maxFilter.toFixed(1) })
                  : t("pipeline.scoreGte", { min: minFilter!.toFixed(1) })}
                <X className="size-3" />
              </button>
            )}
            {/* 公司 chip（ADR-0067 决议 5）：独立一枚，与分数 chip、搜索框 AND 叠加。 */}
            {companyFilter != null && (
              <button
                type="button"
                onClick={() => setParams({ company: null })}
                className="inline-flex max-w-[16rem] items-center gap-1.5 rounded-full border border-brand/40 bg-brand-soft px-2.5 py-1 text-xs font-medium text-brand transition-colors hover:bg-brand/15"
                title={t("pipeline.clearCompanyFilter")}
              >
                <span className="truncate">{t("pipeline.companyIs", { company: companyFilter })}</span>
                <X className="size-3 shrink-0" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* 批量条（ADR-0039 决议 1/2/3）：非 INBOX tab 恒在。2026-10-28 用户要求由「勾选后才
          出现」改为整条常显（与收件箱批量条同口径）：未勾选时按钮置灰、计数位显「未选择」，
          提示语不再挂（条体已自解释）。
          `md:` 以下没有定高布局，条体从此刻起也始终占一行——与收件箱一致的取舍。 */}
      {tab !== "INBOX" && (
        <RowSlot hint="">
          <div className="flex flex-wrap items-center gap-2 rounded-full border border-brand/30 bg-brand-soft/40 px-3 py-1.5 text-xs max-md:mt-3 md:flex-nowrap md:overflow-x-auto">
            <span className="shrink-0 font-medium text-brand tabular-nums">
              {needSelection ? t("pipeline.batchNoneSelected") : t("pipeline.batchSelected", { count: selected.size })}
            </span>
            {selectedOffView > 0 && (
              <span className="min-w-0 truncate text-muted">{t("pipeline.batchOffView", { count: selectedOffView })}</span>
            )}
            {/* 批量改状态的进度与失败回执（2026-12-10）：成功项已离开本 tab，失败项
                留在勾选集里，这条回执是唯一能说明「哪几项没写进去、为什么」的地方。 */}
            {statusBusy && (
              <span className="inline-flex shrink-0 items-center gap-1 text-muted">
                <Loader2 className="size-3 animate-spin" /> {t("pipeline.batchStatusWriting", { count: selected.size })}
              </span>
            )}
            {statusResult && !statusBusy && (
              <span className="min-w-0 truncate font-medium text-red-600 dark:text-red-400" role="alert" title={statusResultText}>
                {statusResultText}
              </span>
            )}
            {needSelection
              ? null
              : urlMapLoading ? (
                <span className="inline-flex shrink-0 items-center gap-1 text-muted">
                  <Loader2 className="size-3 animate-spin" /> {t("pipeline.batchUrlsLoading")}
                </span>
              ) : urlMap ? (
                <span className="min-w-0 truncate text-muted">
                  {reevaluableCount === 0
                    ? t("pipeline.batchNoneHasUrl")
                    : t("pipeline.batchReevaluableHint", { count: reevaluableCount, total: selected.size })}
                </span>
              ) : null}
            <span className="inline-flex shrink-0 items-stretch">
              <button
                type="button"
                onClick={() => reevaluateSelected()}
                disabled={needSelection || reevaluableCount === 0 || urlMapLoading || urlMap === null}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-l-full bg-brand px-3 py-1 font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                title={needSelection ? t("pipeline.batchNeedSelection") : t("pipeline.batchReevaluateTitle", { count: reevaluableCount })}
              >
                <RotateCcw className="size-3.5" /> {t("pipeline.batchReevaluate", { count: reevaluableCount })}
              </button>
              <button
                type="button"
                onClick={(e) => evalMenu.toggleAt(e.currentTarget, (choice) => reevaluateSelected(choice), reevaluableCount)}
                disabled={needSelection || reevaluableCount === 0 || urlMapLoading || urlMap === null}
                aria-label={t("jobs.evalMenuToggle")}
                title={t("jobs.evalMenuToggle")}
                aria-haspopup="menu"
                className="inline-flex shrink-0 items-center justify-center rounded-r-full border-l border-black/15 bg-brand px-1.5 text-brand-foreground transition-colors hover:bg-brand-200 disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
              >
                <ChevronDown className="size-3.5" />
              </button>
            </span>
            {tab === "EVALUATED" && (
              <>
                <button
                  type="button"
                  onClick={checkupSelected}
                  disabled={needSelection || selected.size > CHECKUP_BATCH_MAX}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border px-3 py-1 font-medium text-muted transition-colors hover:border-brand/50 hover:text-brand disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                  title={needSelection ? t("pipeline.batchNeedSelection") : t(selected.size > CHECKUP_BATCH_MAX ? "pipeline.batchCheckupTooMany" : "pipeline.batchCheckupTitle", { count: selected.size, max: CHECKUP_BATCH_MAX })}
                >
                  <HeartPulse className="size-3.5" /> {t("pipeline.batchCheckup", { count: selected.size })}
                </button>
                {/* 批量改状态（2026-12-10）：普通控件用 md 档圆角（DESIGN.md：
                    全圆胶囊只给首页主行动与快速评估条），与同条既有按钮的胶囊
                    形态属历史偏差，不在本次范围内改动。 */}
                <select
                  aria-label={t("pipeline.batchStatusAria")}
                  value={statusTarget}
                  onChange={(e) => requestStatusChange(e.target.value)}
                  disabled={needSelection || statusBusy}
                  title={needSelection ? t("pipeline.batchNeedSelection") : t("pipeline.batchStatusTitle", { count: selected.size })}
                  className="inline-flex shrink-0 cursor-pointer rounded-md border border-border bg-surface px-2.5 py-1 text-xs text-muted outline-none transition-colors hover:border-brand/50 hover:text-foreground focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                >
                  <option value="">{t("pipeline.batchStatusPlaceholder")}</option>
                  {CANONICAL_STATES.map((s) => (
                    <option key={s} value={s}>
                      {t(`pipeline.status.${s.toLowerCase()}`)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={requestSkip}
                  disabled={skipBusy || needSelection}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border px-3 py-1 font-medium text-muted transition-colors hover:border-red-400/50 hover:text-red-400 disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                  title={needSelection ? t("pipeline.batchNeedSelection") : t("pipeline.batchSkipTitle", { count: selected.size })}
                >
                  {skipBusy ? <Loader2 className="size-3.5 animate-spin" /> : <SkipForward className="size-3.5" />} {t("pipeline.batchSkip", { count: selected.size })}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setSelected(new Set());
                setStatusResult(null);
              }}
              disabled={needSelection}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-2.5 py-1 text-muted transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
            >
              <X className="size-3" /> {t("pipeline.batchClear")}
            </button>
            {evalMenu.node}
          </div>
        </RowSlot>
      )}

      {tab === "INBOX" ? (
        /* ── Inbox: the triage surface (Abundance → Triage → Shortlist → Score) ── */
        pendingInbox.length > 0 ? (
          <InboxTriage inbox={pendingInbox} scoredUrls={scoredUrls} kwdSet={kwdSet} onToggleKwd={toggleKwd} onClearKwd={clearKwd} onPruneKwd={pruneKwd} />
        ) : (
          <InboxEmpty count={0} filtered={false} />
        )
      ) : filtered.length > 0 ? (
        /* ── Tracker table ──
           overflow-x-auto, not overflow-hidden: the rounded corners still clip,
           but a table too wide for the viewport can now be scrolled to instead
           of being silently cut off. min-w keeps the columns readable rather
           than letting w-full crush them on a phone.
           44rem 是薪资/用时/体检三列加入前的旧值（ADR-0064 决议 11）：10 列下
           被挤压的总是公司/职位两列——窄窗口靠横向滚动，不靠换行撑高行。 */
        <div ref={scrollRef} className="mt-4 overflow-x-auto rounded-2xl border border-border md:min-h-0 md:flex-1 md:overflow-y-auto">
          <table className="w-full min-w-[64rem] text-sm">
            <thead className="sticky top-0 z-10 border-b border-border bg-surface text-left text-xs uppercase tracking-wide text-faint">
              <tr>
                <th className="w-10 px-2 py-2.5">
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    aria-label={t("pipeline.batchSelectAll")}
                    onChange={(e) => {
                      setStatusResult(null);
                      const next = new Set(selected);
                      if (e.target.checked) filtered.forEach((r) => next.add(r.n));
                      else filtered.forEach((r) => next.delete(r.n));
                      setSelected(next);
                    }}
                    className="size-4 cursor-pointer rounded border-border text-brand accent-brand align-middle"
                  />
                </th>
                {/* 报告号列：纯展示，不参与排序（tracker# 即报告文件名前缀），置于公司列前。 */}
                <th className="whitespace-nowrap px-4 py-2.5 font-medium">{t("pipeline.col.reportNo")}</th>
                {SORT_KEYS.map((k) => (
                  <Fragment key={k}>
                    <th
                      className={cn(
                        "cursor-pointer select-none whitespace-nowrap px-4 py-2.5 font-medium hover:text-foreground",
                        // 数值列（分数/薪资/体检/耗时）右对齐 + 等宽数字，与表单数字输入同一
                        // 口径（globals.css .num-col，UI 审计统一建议 #4）；编号/日期是标识符，
                        // 保持左对齐。
                        (k === "score" || k === "salary" || k === "checkup" || k === "duration") && "num-col",
                      )}
                      onClick={() => setParams({ sort: k, dir: sort.key === k ? sort.dir * -1 : -1 })}
                    >
                      <span className="inline-flex items-center gap-1">
                        {SORT_LABELS[k]}
                        <ChevronsUpDown className="size-3" />
                      </span>
                    </th>
                    {/* 投递时机列（ADR-0085 修订）：纯展示、不排序——结论是实时时钟量，
                        排序无意义。紧随薪资列插入（同为「投不投这份」的即时判断量）。
                        仅在「已评估」tab 显示：该列是决定要不要投的即时判断量，只看已评估行。 */}
                    {tab === "EVALUATED" && k === "salary" && (
                      <th className="whitespace-nowrap px-4 py-2.5 font-medium">{t("pipeline.col.deliveryTiming")}</th>
                    )}
                  </Fragment>
                ))}
                {/* 来源列：纯展示，不参与排序，置于日期列后 */}
                <th className="whitespace-nowrap px-4 py-2.5 font-medium">{t("pipeline.col.source")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {(() => {
                const items = rowVirtualizer.getVirtualItems();
                if (items.length === 0) return null;
                const topPad = items[0].start;
                const bottomPad = rowVirtualizer.getTotalSize() - items[items.length - 1].end;
                return (
                  <>
                    {topPad > 0 && (
                      <tr aria-hidden="true"><td colSpan={12} style={{ height: topPad, padding: 0, border: 0 }} /></tr>
                    )}
                    {items.map((vi) => {
                      const r = filtered[vi.index];
                      // 投递时机（ADR-0085 修订）：按行算等级，文案在父层本地化——行组件只收
                      // 原始值字符串，memo 的浅比较才拦得住无关重渲染（同 suggestLabel 惯例）。
                      // 仅在「已评估」tab 算/传，其它 tab 该列不存在。
                      const deliveryLevel = tab === "EVALUATED" ? deliveryLevelOf(r.url) : null;
                      return (
                        <TrackerRow
                          key={vi.key}
                          row={r}
                          dataIndex={vi.index}
                          innerRef={rowVirtualizer.measureElement}
                          isSelected={selected.has(r.n)}
                          href={`/pipeline/${r.n}${contextQuery}`}
                          companyText={companyLabel(r)}
                          statusText={statusLabel(r.status)}
                          checkupStar={checkups?.[r.n]?.star ?? null}
                          checkupTitleText={checkupTitle(r.n)}
                          showSuggest={tab === "EVALUATED" && !!suggests?.has(r.n)}
                          suggestLabel={t("pipeline.suggestCheckup")}
                          suggestTitle={t("pipeline.suggestCheckupTitle")}
                          postingUrl={openableUrl(r.url)}
                          postingLabel={t("pipeline.openPosting")}
                          noPostingLabel={t("pipeline.noPostingTitle")}
                          revalText={r.revalDate && r.revalDate !== r.date ? t("pipeline.revalOn", { date: r.revalDate }) : null}
                          deliveryLevel={deliveryLevel}
                          deliveryLabel={deliveryLevel ? t(`delivery.level.${deliveryLevel}`) : null}
                          deliveryTitle={deliveryLevel ? undefined : t("delivery.noSource")}
                          showDelivery={tab === "EVALUATED"}
                          onToggle={toggleRow}
                        />
                      );
                    })}
                    {bottomPad > 0 && (
                      <tr aria-hidden="true"><td colSpan={12} style={{ height: bottomPad, padding: 0, border: 0 }} /></tr>
                    )}
                  </>
                );
              })()}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="mt-4 rounded-2xl border border-dashed border-border bg-surface/30 px-6 py-12 text-center">
          <p className="font-display text-lg">{t("pipeline.noMatches")}</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted">{t("pipeline.noMatchesHint")}</p>
        </div>
      )}
      {/* 批量跳过确认弹窗：自研 Dialog 替代 window.confirm（FAIL #12），样式基底同
          retry-job-button 的 ADR-0061 弹窗。 */}
      {skipConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
            <h3 className="font-display text-base">{t("pipeline.batchSkip", { count: selected.size })}</h3>
            <p className="mt-2 text-sm text-muted">{t("pipeline.batchSkipConfirm", { count: selected.size })}</p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSkipConfirmOpen(false)}
                className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground"
              >
                {t("pipeline.batchSkipCancel")}
              </button>
              <button
                type="button"
                autoFocus
                onClick={skipSelected}
                className="rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground transition-colors hover:bg-brand-200"
              >
                {t("pipeline.batchSkipGo")}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 批量改状态确认弹窗（2026-12-10）：与批量跳过同基底、同理由——一次写多行，
          先把目标状态和影响面说清。 */}
      {statusConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
            <h3 className="font-display text-base">{t("pipeline.batchStatusConfirmTitle", { count: selected.size })}</h3>
            <p className="mt-2 text-sm text-muted">
              {t("pipeline.batchStatusConfirm", { count: selected.size, status: statusLabel(statusTarget) })}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={cancelStatusChange}
                className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted hover:text-foreground"
              >
                {t("pipeline.batchStatusCancel")}
              </button>
              <button
                type="button"
                autoFocus
                onClick={applyStatusSelected}
                className="rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground transition-colors hover:bg-brand-200"
              >
                {t("pipeline.batchStatusGo")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// 单行抽成 memo 组件：勾选/切 tab 时只重渲染真正变化的行。原表格 key 带索引 i，
// 搜索改序会连带 key 变化，逼所有 CompanyLogo remount（开着 Logo 时会各重发一次本地
// 缓存请求）——现在 key 稳定
// 为 r.n，配合 memo，即便重排也不再重挂。父层只传需要本地化的字符串（其余纯展示
// 逻辑用纯函数在组件内从 row 现算），保证 props 尽量为原始值以便浅比较命中。
const TrackerRow = memo(function TrackerRow({
  row,
  dataIndex,
  innerRef,
  isSelected,
  href,
  companyText,
  statusText,
  checkupStar,
  checkupTitleText,
  showSuggest,
  suggestLabel,
  suggestTitle,
  postingUrl,
  postingLabel,
  noPostingLabel,
  revalText,
  deliveryLevel,
  deliveryLabel,
  deliveryTitle,
  showDelivery,
  onToggle,
}: {
  row: Application;
  /** 虚拟器用于将 DOM 行关联回数据项（measureElement 读 data-index）。 */
  dataIndex: number;
  /** 行元素 ref，交给 react-virtual 动态测行高。 */
  innerRef?: (el: HTMLTableRowElement | null) => void;
  isSelected: boolean;
  href: string;
  companyText: string;
  statusText: string;
  checkupStar: number | null;
  checkupTitleText: string | null;
  showSuggest: boolean;
  suggestLabel: string;
  suggestTitle: string;
  /** 已校验的职位 URL；空串/非法链接已在父层归一为 null。 */
  postingUrl: string | null;
  postingLabel: string;
  noPostingLabel: string;
  revalText: string | null;
  deliveryLevel: DeliveryLevel | null;
  deliveryLabel: string | null;
  deliveryTitle: string | undefined;
  showDelivery: boolean;
  onToggle: (n: string) => void;
}) {
  return (
    <tr ref={innerRef} data-index={dataIndex} onClick={() => onToggle(row.n)} className="group transition-colors hover:bg-surface/40">
      <td className="w-10 px-2 py-3" onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => onToggle(row.n)}
          className="size-4 cursor-pointer rounded border-border text-brand accent-brand align-middle"
          aria-label={companyText}
        />
      </td>
      {/* 报告号：tracker# = 报告文件名前缀，与 /pipeline/{n} 详情页同号。 */}
      <td className="whitespace-nowrap px-4 py-3 text-faint tabular-nums">#{row.n}</td>
      <td className="px-4 py-3 font-medium">
        {/* ADR-0062：公司名是全行唯一的站内导航入口。ADR-0064/0065：格内只剩
            logo + 名称，超长单行截断、全名进悬停 title，上限 24rem。 */}
        <div className="flex max-w-[24rem] items-center">
          <Link
            href={href}
            onClick={(e) => e.stopPropagation()}
            title={companyText}
            className="inline-flex min-w-0 max-w-full items-center gap-2.5 transition-colors group-hover:text-brand"
          >
            <CompanyLogo name={companyText} size={20} />
            <span className="truncate">{companyText}</span>
          </Link>
        </div>
      </td>
      <td className="px-4 py-3 text-muted">
        {/* 职位常带括号后缀（方向/城市），单行截断 + 全文悬停，上限 32rem。
            行内「打开职位原帖」图标（方案 A）：外链是独立 <a>，不参与站内导航；
            必须 stopPropagation，否则点图标会连带勾选整行。无有效 URL 时置灰
            占位而非隐藏，保持图标位置与列宽稳定。 */}
        <div className="flex max-w-[32rem] items-center gap-1">
          <span className="min-w-0 truncate" title={row.role}>{row.role}</span>
          {postingUrl ? (
            <a
              href={postingUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              title={postingLabel}
              aria-label={postingLabel}
              className="inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-surface-hover hover:text-foreground"
            >
              <ExternalLink className="size-3.5 shrink-0" />
            </a>
          ) : (
            <span
              title={noPostingLabel}
              aria-label={noPostingLabel}
              aria-disabled="true"
              className="inline-flex h-[26px] w-[26px] shrink-0 cursor-not-allowed items-center justify-center rounded-md text-faint opacity-60"
            >
              <ExternalLink className="size-3.5 shrink-0" />
            </span>
          )}
        </div>
      </td>
      <td className="px-4 py-3 num-col">
        {/* 分数只做展示（ADR-0062）。 */}
        <Badge tone={scoreTone(row.score)}>{row.score || "—"}</Badge>
      </td>
      {/* 报告薪资（ADR-0037）：归一化月薪区间，报告字段原文进悬停提示；未披露 →「—」。 */}
      <td
        className={cn(
          "whitespace-nowrap px-4 py-3 tabular-nums num-col",
          row.reportSalary?.range ? "text-muted" : "text-faint",
        )}
        title={row.reportSalary?.text || undefined}
      >
        {row.reportSalary?.range ? formatSalaryRange(row.reportSalary.range) : "—"}
      </td>
      {/* 投递时机列（ADR-0085 修订）：该行来源平台在当前时刻的可投结论，与页头建议条同一
          引擎同口径；非四平台来源（拉勾/ATS/公司官网）→「—」，悬停如实说明没有规律。
          仅在「已评估」tab 渲染该列。 */}
      {showDelivery && (
        <td className="whitespace-nowrap px-4 py-3" title={deliveryTitle}>
          {deliveryLevel && deliveryLabel ? (
            <Badge tone={LEVEL_TONE[deliveryLevel]}>{deliveryLabel}</Badge>
          ) : (
            <span className="text-faint">—</span>
          )}
        </td>
      )}
      {/* 体检列三态（ADR-0064 修订决议 5）：有记录 → ★；无记录但命中建议 → chip；
          皆无 → 空格（不是「★0」）。 */}
      {checkupStar != null ? (
        <td className="whitespace-nowrap px-4 py-3 tabular-nums num-col" title={checkupTitleText || undefined}>
          <Badge tone={checkupTone(checkupStar)}>★{checkupStar.toFixed(1)}</Badge>
        </td>
      ) : showSuggest ? (
        <td className="whitespace-nowrap px-4 py-3" title={suggestTitle}>
          <Badge tone="warn">{suggestLabel}</Badge>
        </td>
      ) : (
        <td className="whitespace-nowrap px-4 py-3" />
      )}
      <td className="whitespace-nowrap px-4 py-3 text-muted tabular-nums num-col">
        {fmtDuration(row.evalDuration ?? null)}
      </td>
      <td className="whitespace-nowrap px-4 py-3 text-muted">
        <span className="inline-flex items-center gap-1.5">
          <span className={cn("size-1.5 shrink-0 rounded-full", statusDot(row.status))} />
          {statusText}
        </span>
      </td>
      <td className="whitespace-nowrap px-4 py-3 text-faint tabular-nums">
        {row.date}
        {revalText && <span className="block text-[11px] leading-4 text-faint/70">{revalText}</span>}
      </td>
      <td className="whitespace-nowrap px-4 py-3 text-faint">{sourceLabel(row.url) ?? "—"}</td>
    </tr>
  );
});

// Empty inbox. Self-sufficient for the mainstream user (a primary in-web action),
// honest for devs (the CLI/file path stays, demoted to progressive transparency).
function InboxEmpty({ count, filtered }: { count: number; filtered: boolean }) {
  const { t } = useI18n();
  if (filtered) {
    return (
      <div className="mt-4 rounded-2xl border border-dashed border-border bg-surface/30 px-6 py-12 text-center">
        <p className="font-display text-lg">{t("pipeline.noMatches")}</p>
        <p className="mx-auto mt-1 max-w-sm text-sm text-muted">{t("pipeline.clearSearchInbox")}</p>
      </div>
    );
  }
  return (
    <div className="dot-bg mt-4 overflow-hidden rounded-2xl border border-border bg-surface/50 bg-origin-border bg-gradient-to-tr from-brand/10 via-transparent to-transparent shadow-lg">
      <div className="flex items-center gap-2 border-b border-foreground/10 px-5 py-3">
        <span className="size-2.5 rounded-full bg-foreground/15" aria-hidden="true" />
        <span className="size-2.5 rounded-full bg-foreground/15" aria-hidden="true" />
        <span className="size-2.5 rounded-full bg-foreground/15" aria-hidden="true" />
        <span className="ml-3 font-mono text-xs tracking-wide text-muted">{t("pipeline.inboxHeader")}</span>
      </div>
      <div className="px-6 py-10 text-center">
        <p className="font-display text-lg">
          {t("pipeline.inboxEmpty")}
        </p>
        {count > 0 ? (
          <p className="mx-auto mt-2 max-w-sm text-sm text-muted">{t("pipeline.inboxEmptyPending")}</p>
        ) : (
          <>
            <p className="mx-auto mt-2 max-w-sm text-sm text-muted">{t("pipeline.inboxEmptyFind")}</p>
            <Link
              href="/explore?run=1"
              className="mt-5 inline-flex items-center gap-2 rounded-full bg-brand px-5 py-2.5 text-sm font-medium text-brand-foreground shadow-sm transition-[background-color,transform,box-shadow] duration-200 hover:bg-brand-200 hover:-translate-y-0.5 hover:shadow-md"
            >
              <Compass className="size-4" /> {t("pipeline.runFirstScan")} <ArrowRight className="size-4" />
            </Link>
            <p className="mx-auto mt-4 max-w-sm text-xs text-muted">
              {t("pipeline.inboxEmptyTerminal")}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
