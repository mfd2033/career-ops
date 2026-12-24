"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Compass, ChevronDown, RotateCcw, AlertTriangle, Sparkles, Settings, Globe } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { instrumentSerif } from "@/lib/fonts";
import { normalizeTextKey } from "@/lib/core/normalize-text-key.mjs";
import { paramsToFilters, paramsToAi, paramsToBrowser, type ExploreFilters } from "@/lib/explore";
import { hasMultipleKeywords } from "@/lib/browser-search.mjs";
import { carriesFilterParams, shouldAutoRunOnHandoff } from "@/lib/explore-params.mjs";
import { SCAN_SOURCES, readScanSources, type ScanSource } from "@/lib/scan-mode";
import { buildEvaluationIndex, evaluatedNoFromIndex } from "@/lib/results-view.mjs";
import { FilterBuilder } from "./filter-builder";
import { DiscoveringState } from "./discovering-state";
import { AiHuntView } from "./ai-hunt-view";
import { ExploreModeToggle } from "./explore-mode-toggle";
import { AiSearchBox } from "./ai-search-box";
import { ResultsList, type EnrichedOffer, type TagVocab } from "./results-list";
import { useExplore } from "./explore-provider";
import { useI18n } from "@/lib/i18n/context";
import { cliDisplayName } from "@/lib/cli-labels.mjs";
import { resolveEngineConfig } from "@/lib/saved-cli";

// Same shape as core normalizeTextKey(s, " ") — never [^a-z0-9] (#2666).
const norm = (s: string) => normalizeTextKey(s, " ");

/** 结果富化只需要的追踪表列（evaluatedNoFor / buildEvaluationIndex 的入参面）。
 *  整份 Application 里有 notes/report/score 等一大堆与探索页无关的字段，全量放进
 *  RSC 载荷会让刷新多下载几百 KB（见 app/explore/page.tsx）。 */
export type EvaluationRow = { n: string; company: string; role: string; url: string };

export function ExplorerView({
  seed,
  inboxUrls: inboxUrlList,
  appsSnapshot,
  rootExists,
  tagVocab,
}: {
  seed: { filters: ExploreFilters; seededFrom: string[] };
  /** 已入管岗位的 URL（只要 URL：页面只用来算「在管道里」这个布尔）。 */
  inboxUrls: string[];
  appsSnapshot: EvaluationRow[];
  rootExists: boolean;
  /** 标签词表（服务端已装配）：结果卡片标签 = 词表对职位名/公司/地点的词典匹配。
   *  与收件箱关键词条同一份词表（ADR-0068 决议 2），不接受客户端自编词条。 */
  tagVocab?: TagVocab;
}) {
  const { filters, setFilters, initFilters, phase, running, offers, discover, discoverBrowser, loadFresh, status, error, scannerMissing, mode, setMode, scanSource, setScanSource, enabledSources, aiIntent, setAiIntent, discoverAI, companiesScanned, companiesAvailable, capHit, droppedNoDate, partial, restored } = useExplore();
  const { t } = useI18n();
  const avail = companiesAvailable > companiesScanned ? t("explore.degraded.ofAvailable", { n: companiesAvailable.toLocaleString() }) : "";
  const partialTxt = partial ? t("explore.scanNotePartial") : "";
  const scanNote =
    companiesScanned > 0
      ? t(companiesScanned === 1 ? "explore.scanNoteOne" : "explore.scanNoteMany", {
          n: companiesScanned.toLocaleString(),
          avail,
          partial: partialTxt,
        })
      : undefined;
  const inited = useRef(false);
  const [refineOpen, setRefineOpen] = useState(false);
  const [cli, setCli] = useState<{ id: string | null; name?: string }>({ id: null });
  const [firstRun, setFirstRun] = useState(false);

  useEffect(() => {
    let alive = true;
    void resolveEngineConfig().then((engine) => {
      if (!alive) return;
      const id = engine.cliId || null;
      setCli({ id, name: id ? cliDisplayName(id) : undefined });
    });
    return () => {
      alive = false;
    };
  }, []);

  // Initialize once from the URL (shareable search) or the server seed — without
  // clobbering anything the assistant set before this mount.
  useEffect(() => {
    if (inited.current) return;
    inited.current = true;
    const sp = new URLSearchParams(window.location.search);
    const ai = paramsToAi(sp);
    if (ai !== null) {
      setMode("ai");
      setAiIntent(ai);
    } else {
      // Restore ON TOP OF the server seed, not on top of DEFAULT_FILTERS: the URL
      // carries the browser hunt's own conditions (query/city/salary floor), it
      // does not carry the long-term config. Without the base, a restored link
      // brought empty `positive`/`negative` — and those are exactly what the
      // browser-mode title gate filters by (ADR-0029 决议 2), so a shared hunt
      // would have run its gate against an empty word list and silently filtered
      // nothing. Same shape as the scan/ai restores below, which do pass a base.
      const browser = paramsToBrowser(sp, seed.filters);
      if (browser !== null) {
        // A restored browser hunt (?mode=browser&zh=…&sources=…) lands straight
        // back in the browser surface with its filters and URL intact.
        setMode("browser");
        initFilters(browser);
      } else if (sp.get("view") === "fresh") {
        // Today's "See all N" (#84) hands off here instead of a bare config form —
        // load the SAME /api/whats-new offers it already showed, through the normal
        // results-phase UI. The config form (Refine search / Re-cast) stays reachable.
        // Force scan mode: a session restored in "ai" mode (sessionStorage rehydrate)
        // must not show the AI-search UI for this scan-only hand-off.
        setMode("scan");
        initFilters(seed.filters);
        void loadFresh();
      } else {
        // Only a URL carrying FILTER params is a complete, shareable search
        // (filtersToParams' own key set) — decode that. An action param alone
        // (?run=1 onboarding hand-off) says nothing about filters, so the
        // server seed must survive: the old "URL had ANY param" test made
        // ?run=1 decode to all-empty filters, which serialized to an
        // annotations-only ephemeral portals.yml (an empty YAML document).
        // The scanner then died before printing its JSON, and the page showed
        // "The scanner returned no readable output."
        initFilters(carriesFilterParams(sp) ? paramsToFilters(sp) : seed.filters);
        // Onboarding hand-off: ?run=1 auto-fires the free scan + flags the first-run
        // banner (the "matches found from your CV, free" reveal) — but ONLY when
        // the configured scan sources include ATS. With BSK(-only) configured the
        // hand-off stops at the form: BSK collection needs keywords/city chosen
        // first and drives the user's own browser, so auto-firing a sweep the
        // user did not configure is the wrong arrival. Read localStorage
        // (authoritative) instead of the provider state — this mount's effects
        // run before the provider's own source re-read effect.
        if (sp.get("run") === "1") {
          setFirstRun(true);
          if (shouldAutoRunOnHandoff(readScanSources())) {
            // Pin the visible engine to ATS so the sub-tab matches what is
            // actually scanning (a multi-source config may default the view to bsk).
            setScanSource("ats");
            void discover();
          }
        }
      }
    }
  }, [seed.filters, initFilters, setMode, setAiIntent, discover, loadFresh]);

  const inboxUrls = useMemo(() => new Set(inboxUrlList), [inboxUrlList]);
  // 追踪表的归一索引只建一次（算 743 行，不是 200×743 行）——刷新 200 条结果时
  // 探针里此前 44% 的 CPU 花在重复 new URL() 上，见 results-view.mjs 的 buildEvaluationIndex。
  const evalIndex = useMemo(() => buildEvaluationIndex(appsSnapshot, norm), [appsSnapshot]);
  const enriched: EnrichedOffer[] = useMemo(
    () =>
      offers.map((o) => ({
        ...o,
        inPipeline: inboxUrls.has(o.url),
        // 匹配规则与「空键不是通配符」的来由见 results-view.mjs ——
        // company="" 的浏览器板卡片曾被追踪表里 company="?" 的行按岗位名误配成已评估。
        evaluatedN: evaluatedNoFromIndex(o, evalIndex, norm),
      })),
    [offers, inboxUrls, evalIndex],
  );

  const isAi = mode === "ai";
  // 老「浏览器」tab 并入扫描 tab 后，这里统一为"扫描 tab 内选中 BSK 引擎"即走浏览器抓取路径。
  // mode==="browser" 兼容旧会话恢复（URL ?mode=browser / 旧 sessionStorage）与旧深层链接。
  const isBsk = mode === "browser" || (!isAi && scanSource === "bsk");
  // 快照回灌完成前不画真页面：此时 phase/mode/offers 都还是初值，画出来的配置表单
  // （或 view=fresh 的「正在加载」整屏）不是真相——刷新一次就先闪一页再跳到结果区。
  // 服务端 HTML 与客户端首帧都是这份骨架，不存在 hydration 不匹配。
  if (!restored) return <RestoreSkeleton />;
  if (running) return isAi ? <AiHuntView cliName={cli.name} /> : <DiscoveringState />;

  const browserKeywordMissing = isBsk && !(filters.zhQuery ?? "").trim();
  // ADR-0066 单关键词门：多词（去首尾空格后含内部空白）时禁用发现按钮，与
  // provider 里 discoverBrowser 的兜底门同一谓词。
  const browserKeywordMulti = isBsk && hasMultipleKeywords(filters.zhQuery ?? "");
  const canDiscover = isBsk ? !browserKeywordMissing && !browserKeywordMulti : filters.ats.length > 0;
  const isResults = phase === "results";

  // 自适应浏览器宽度：铺满可用宽度，上限与今日页一致（max-w-[1600px]）
  return (
    <div className="mx-auto w-full max-w-[1600px] px-5 py-8 md:px-8">
      <header className="mb-6">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2.5">
            <Compass className="size-6 text-brand" />
            <h1 className={`${instrumentSerif.className} text-3xl text-foreground`}>{t("explore.title")}</h1>
          </div>
          <div className="w-full sm:ml-auto sm:w-auto">
            <ExploreModeToggle mode={mode} onChange={setMode} cliConfigured={!!cli.id} />
          </div>
        </div>
        {!isResults && (
          <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-muted">
            {isAi ? t("explore.aiDesc") : isBsk ? t("explore.browserDesc") : t("explore.scanDesc")}
          </p>
        )}
      </header>

      {!rootExists && (
        <div className="mb-5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
          {t("explore.rootNotSetup")}
        </div>
      )}

      {/* 扫描 tab 内子 tab：仅当配置勾选了多个扫描方式时出现，
          驱动开发者在 ATS（老「扫描」）与 BSK（老「浏览器」）间切换。 */}
      {!isAi && enabledSources.length >= 2 && (
        <div className="mb-5">
          <ScanSourceToggle
            enabled={enabledSources}
            active={isBsk ? "bsk" : "ats"}
            onChange={(s) => {
              setScanSource(s);
              // 子 tab 只在扫描 tab 内出现 —— 切引擎时确保顶层停在「扫描」。
              setMode("scan");
            }}
          />
        </div>
      )}

      {isAi ? (
        phase === "blocked" ? (
          <BlockedCard />
        ) : (
          <div className="space-y-6">
            <AiSearchBox
              intent={aiIntent}
              onIntent={setAiIntent}
              onSubmit={() => void discoverAI()}
              cliConfigured={!!cli.id}
              cliName={cli.name}
              onRunScan={() => setMode("scan")}
            />
            {phase === "results" && <ResultsList offers={enriched} tagVocab={tagVocab} />}
            {phase === "empty-loose" && (
              <EmptyState
                tone="loose"
                title={t("explore.empty.aiLooseTitle")}
                body={t("explore.empty.aiLooseBody")}
                onRerun={() => setMode("scan")}
                rerunLabel={t("explore.empty.aiLooseRerun")}
              />
            )}
            {phase === "failed" && <FailedCard msg={error || status} scannerMissing={scannerMissing} onRetry={() => void discoverAI()} />}
          </div>
        )
      ) : isBsk ? (
        phase === "blocked" ? (
          <BrowserBlockedCard />
        ) : (
          <div className="space-y-6">
            {isResults ? (
              <div className="mb-6 rounded-xl border border-border bg-surface/30">
                <button type="button" onClick={() => setRefineOpen((v) => !v)} className="flex w-full items-center gap-2 px-4 py-3 text-sm font-medium text-foreground">
                  <Globe className="size-4 text-brand" /> {t("explore.refineSearch")}
                  <ChevronDown className={cn("ml-auto size-4 text-muted transition-transform", refineOpen && "rotate-180")} />
                </button>
                {refineOpen && (
                  <div className="space-y-4 border-t border-border p-4">
                    <FilterBuilder filters={filters} onChange={setFilters} seededFrom={seed.seededFrom} mode="browser" />
                    <DiscoverBar canDiscover={canDiscover} onDiscover={discoverBrowser} label={t("explore.recastBrowser")} hint={browserKeywordMissing ? t("explore.discoverBrowserKeywordRequired") : browserKeywordMulti ? t("explore.discoverBrowserKeywordSingle") : undefined} />
                  </div>
                )}
              </div>
            ) : (
              <div className="mb-6 rounded-2xl border border-border bg-surface/30 p-5">
                <FilterBuilder filters={filters} onChange={setFilters} seededFrom={seed.seededFrom} mode="browser" />
                <div className="mt-5">
                  <DiscoverBar canDiscover={canDiscover} onDiscover={discoverBrowser} label={t("explore.discoverBrowser")} hint={browserKeywordMissing ? t("explore.discoverBrowserKeywordRequired") : browserKeywordMulti ? t("explore.discoverBrowserKeywordSingle") : undefined} />
                </div>
              </div>
            )}

            {isResults && <ResultsList offers={enriched} tagVocab={tagVocab} />}
            {phase === "empty-loose" && (
              <EmptyState
                tone="loose"
                title={t("explore.empty.browserLooseTitle")}
                body={t("explore.empty.browserLooseBody")}
                onRerun={() => void discoverBrowser()}
                rerunLabel={t("explore.empty.browserLooseRerun")}
              />
            )}
            {phase === "degraded" && (
              <DegradedCard
                onRetry={() => void discoverBrowser()}
                companiesScanned={companiesScanned}
                companiesAvailable={companiesAvailable}
                capHit={capHit}
                droppedNoDate={droppedNoDate}
                partial={partial}
              />
            )}
            {phase === "failed" && <FailedCard msg={error || status} scannerMissing={scannerMissing} onRetry={() => void discoverBrowser()} />}
          </div>
        )
      ) : (
        <>
          {isResults ? (
            <div className="mb-6 rounded-xl border border-border bg-surface/30">
                <button type="button" onClick={() => setRefineOpen((v) => !v)} className="flex w-full items-center gap-2 px-4 py-3 text-sm font-medium text-foreground">
                  <Compass className="size-4 text-brand" /> {t("explore.refineSearch")}
                  <ChevronDown className={cn("ml-auto size-4 text-muted transition-transform", refineOpen && "rotate-180")} />
                </button>
              {refineOpen && (
                <div className="space-y-4 border-t border-border p-4">
                   <FilterBuilder filters={filters} onChange={setFilters} seededFrom={seed.seededFrom} />
                   <DiscoverBar canDiscover={canDiscover} onDiscover={discover} label={t("explore.recastFree")} />
                </div>
              )}
            </div>
          ) : (
            <div className="mb-6 rounded-2xl border border-border bg-surface/30 p-5">
              <FilterBuilder filters={filters} onChange={setFilters} seededFrom={seed.seededFrom} />
              <div className="mt-5">
                <DiscoverBar canDiscover={canDiscover} onDiscover={discover} label={t("explore.discoverFree")} />
              </div>
            </div>
          )}

          {isResults && firstRun && (
            <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3">
              <Sparkles className="mt-0.5 size-4 shrink-0 text-emerald-500" />
              <p className="text-[13px] leading-relaxed text-foreground">
                {t("explore.firstRun.lead")}
                <span className="text-emerald-600 dark:text-emerald-400">{t("explore.firstRun.emph")}</span>
                {t("explore.firstRun.tail")}
              </p>
            </div>
          )}

          {isResults && capHit && (
            <CappedBanner companiesScanned={companiesScanned} companiesAvailable={companiesAvailable} onRefine={() => setRefineOpen(true)} />
          )}
          {isResults && <ResultsList offers={enriched} tagVocab={tagVocab} />}

          {phase === "empty-current" && (
            <EmptyState
              tone="good"
              title={t("explore.empty.caughtUpTitle")}
              body={t("explore.empty.caughtUpBody")}
              note={scanNote}
              onRerun={() => {
                setFilters({ ...filters, sinceDays: Math.max(filters.sinceDays, 30) });
                void discover();
              }}
              rerunLabel={t("explore.empty.lookBack30")}
            />
          )}
          {phase === "empty-loose" && (
            <EmptyState
              tone="loose"
              title={t("explore.empty.scanLooseTitle")}
              body={t("explore.empty.scanLooseBody")}
              note={scanNote}
              onRerun={() => {
                setFilters({ ...filters, sinceDays: 30, block: [], allow: [] });
                void discover();
              }}
              rerunLabel={t("explore.empty.scanLooseRerun")}
            />
          )}
          {phase === "degraded" && (
            <DegradedCard
              onRetry={() => void discover()}
              companiesScanned={companiesScanned}
              companiesAvailable={companiesAvailable}
              capHit={capHit}
              droppedNoDate={droppedNoDate}
              partial={partial}
            />
          )}
          {phase === "failed" && <FailedCard msg={error || status} scannerMissing={scannerMissing} onRetry={() => void discover()} />}
        </>
      )}
    </div>
  );
}

// 回灌骨架：只在 sessionStorage 快照读盘完成前出现（SSR HTML + hydration 那一瞬）。
// 刻意画成中性占位——既不是配置表单也不是「探索中」，所以刷新时不会先误导用户。
function RestoreSkeleton() {
  return (
    <div className="mx-auto w-full max-w-[1600px] px-5 py-8 md:px-8" aria-busy="true">
      <div className="flex items-center gap-2.5">
        <Compass className="size-6 text-brand" />
        <div className="h-8 w-32 animate-pulse rounded-md bg-surface/60" />
      </div>
      <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-28 animate-pulse rounded-xl border border-border bg-surface/30" />
        ))}
      </div>
    </div>
  );
}

function ScanSourceToggle({
  enabled,
  active,
  onChange,
}: {
  enabled: ScanSource[];
  active: ScanSource;
  onChange: (s: ScanSource) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex w-full rounded-xl border border-border bg-surface/40 p-1 sm:inline-flex">
      {SCAN_SOURCES.filter((s) => enabled.includes(s)).map((s) => (
        <button
          key={s}
          type="button"
          onClick={() => onChange(s)}
          aria-pressed={active === s}
          className={cn(
            "flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors sm:flex-none max-sm:min-h-[40px]",
            active === s ? "bg-brand-soft text-brand" : "text-muted hover:text-foreground",
          )}
        >
          {s === "bsk" ? <Globe className="size-3.5" /> : <Compass className="size-3.5" />}
          {s === "bsk" ? t("explore.scanSourceBsk") : t("explore.scanSourceAts")}
        </button>
      ))}
    </div>
  );
}

function DiscoverBar({ canDiscover, onDiscover, label, hint }: { canDiscover: boolean; onDiscover: () => void; label: string; hint?: string }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        disabled={!canDiscover}
        onClick={onDiscover}
        className="inline-flex items-center gap-2 rounded-xl bg-brand px-5 py-2.5 text-sm font-semibold text-brand-foreground shadow-sm transition-[filter] hover:brightness-110 disabled:opacity-50 max-sm:min-h-[44px]"
      >
        <Compass className="size-4" /> {label}
      </button>
      {hint ? (
        <span className="inline-flex items-center gap-1.5 text-[12px] text-amber-600 dark:text-amber-400">
          <AlertTriangle className="size-3.5" /> {hint}
        </span>
      ) : (
        <span className="inline-flex items-center gap-1.5 text-[12px] text-muted">
          <span className="size-1.5 rounded-full bg-emerald-500" />
          {t("explore.discoverNote")}
        </span>
      )}
    </div>
  );
}

function EmptyState({ tone, title, body, note, onRerun, rerunLabel }: { tone: "good" | "loose"; title: string; body: string; note?: string; onRerun: () => void; rerunLabel: string }) {
  return (
    <div className="rounded-2xl border border-border bg-surface/30 px-6 py-12 text-center">
      <div className={cn("mx-auto grid size-12 place-items-center rounded-full", tone === "good" ? "bg-emerald-500/12 text-emerald-500" : "bg-brand-soft text-brand")}>
        <Sparkles className="size-6" />
      </div>
      <h2 className={`${instrumentSerif.className} mt-4 text-2xl text-foreground`}>{title}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-sm text-muted">{body}</p>
      {note && <p className="mx-auto mt-1 max-w-md text-[12px] text-faint">{note}</p>}
      <button onClick={onRerun} className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface/50 px-3.5 py-2 text-sm font-medium text-foreground transition-colors hover:border-brand/40 hover:text-brand">
        <RotateCcw className="size-4" /> {rerunLabel}
      </button>
    </div>
  );
}

function DegradedCard({
  onRetry,
  companiesScanned,
  companiesAvailable,
  capHit,
  droppedNoDate,
  partial,
}: {
  onRetry: () => void;
  companiesScanned: number;
  companiesAvailable: number;
  capHit: boolean;
  droppedNoDate: number;
  partial: boolean;
}) {
  const { t } = useI18n();
  // 0 results, but the scan was NOT a clean full search → never "all caught up".
  // Pick the most informative reason (authoritative when the scanner's --json mode
  // is available; otherwise the 0-companies fallback).
  let title = t("explore.degraded.titleDefault");
  let body = t("explore.degraded.bodyDefault");
  if (companiesScanned > 0 && capHit) {
    title = t("explore.degraded.titleCapped");
    const avail = companiesAvailable > companiesScanned ? t("explore.degraded.ofAvailable", { n: companiesAvailable.toLocaleString() }) : "";
    body = t("explore.degraded.bodyCapped", { scanned: companiesScanned.toLocaleString(), avail });
  } else if (companiesScanned > 0 && droppedNoDate > 0) {
    title = t("explore.degraded.titleDropped");
    body = t(droppedNoDate === 1 ? "explore.degraded.bodyDroppedOne" : "explore.degraded.bodyDroppedMany", { n: droppedNoDate.toLocaleString() });
  } else if (companiesScanned > 0 && partial) {
    title = t("explore.degraded.titlePartial");
    body = t("explore.degraded.bodyPartial", { n: companiesScanned.toLocaleString() });
  }
  return (
    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-5 text-center">
      <AlertTriangle className="mx-auto size-6 text-amber-500" />
      <p className="mt-2 text-sm font-medium text-foreground">{title}</p>
      <p className="mx-auto mt-1 max-w-md text-[13px] text-muted">{body}</p>
      <button onClick={onRetry} className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-brand-soft px-3 py-1.5 text-sm font-medium text-brand">
        <RotateCcw className="size-4" /> {t("explore.degraded.retry")}
      </button>
    </div>
  );
}

function CappedBanner({ companiesScanned, companiesAvailable, onRefine }: { companiesScanned: number; companiesAvailable: number; onRefine: () => void }) {
  const { t } = useI18n();
  // Results ARE present, but the scan was capped — tell the user there's more, so a
  // partial list never reads as "everything there is".
  const avail = companiesAvailable > companiesScanned ? t("explore.degraded.ofAvailable", { n: companiesAvailable.toLocaleString() }) : "";
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.07] px-4 py-2.5 text-[13px]">
      <span className="text-foreground">
        {t("explore.capped.banner", { n: companiesScanned.toLocaleString(), avail })}
      </span>
      <button onClick={onRefine} className="font-medium text-brand hover:underline">
        {t("explore.capped.raiseDepth")}
      </button>
    </div>
  );
}

function FailedCard({ msg, scannerMissing, onRetry }: { msg: string; scannerMissing: boolean; onRetry: () => void }) {
  const { t } = useI18n();
  // The scanner-missing case (data-only / pre-scan-ats-full checkout) must NOT
  // offer a "Try again" that re-fails forever — give a real next step instead.
  // The caller decides this from the response body's SCANNER_MISSING code, never
  // from the error text and never from the bare 400: a runtime scan error ("The
  // scanner returned no readable output.") mentions the scanner too, and 400 is
  // a shared channel that also carries malformed-request and MODE_MISSING
  // failures. Neither may be misreported as a broken checkout.
  if (scannerMissing) {
    return (
      <div className="rounded-2xl border border-border bg-surface/30 px-6 py-10 text-center">
        <div className="mx-auto grid size-12 place-items-center rounded-full bg-brand-soft text-brand">
          <Compass className="size-6" />
        </div>
        <h2 className={`${instrumentSerif.className} mt-4 text-2xl text-foreground`}>{t("explore.failed.fullToolkitTitle")}</h2>
        <p className="mx-auto mt-1.5 max-w-md text-sm text-muted">
          {t("explore.failed.fullToolkitBody")}
        </p>
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          <Link href="/pipeline" className="inline-flex items-center gap-1.5 rounded-lg bg-brand px-3.5 py-2 text-sm font-semibold text-brand-foreground transition hover:brightness-110">
            {t("explore.failed.openPipeline")}
          </Link>
          <Link href="/config" className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3.5 py-2 text-sm font-medium text-foreground transition hover:border-brand/40 hover:text-brand">
            {t("explore.failed.openConfig")}
          </Link>
        </div>
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-5 text-center">
      <AlertTriangle className="mx-auto size-6 text-amber-500" />
      <p className="mt-2 text-sm font-medium text-foreground">{t("explore.failed.title")}</p>
      <p className="mt-1 text-[13px] text-muted">{msg}</p>
      <button onClick={onRetry} className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-brand-soft px-3 py-1.5 text-sm font-medium text-brand">
        <RotateCcw className="size-4" /> {t("explore.failed.tryAgain")}
      </button>
    </div>
  );
}

function BlockedCard() {
  const { t } = useI18n();
  return (
    <div className="rounded-2xl border border-border bg-surface/30 px-6 py-12 text-center">
      <div className="mx-auto grid size-12 place-items-center rounded-full bg-brand-soft text-brand">
        <Sparkles className="size-6" />
      </div>
      <h2 className={`${instrumentSerif.className} mt-4 text-2xl text-foreground`}>{t("explore.blocked.title")}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-sm text-muted">
        {t("explore.blocked.body")}
      </p>
      <Link href="/config" className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-brand px-3.5 py-2 text-sm font-semibold text-brand-foreground transition hover:brightness-110">
        <Settings className="size-4" /> {t("explore.failed.openConfig")}
      </Link>
    </div>
  );
}

function BrowserBlockedCard() {
  const { t } = useI18n();
  // The browser mode can't run without the Playwright collector — this is an
  // INSTALL guide, not a retry: the missing collector returned a structured
  // BROWSER_COLLECTOR_MISSING 400, so a "Try again" would re-fail forever until
  // the toolkit is present.
  return (
    <div className="rounded-2xl border border-border bg-surface/30 px-6 py-12 text-center">
      <div className="mx-auto grid size-12 place-items-center rounded-full bg-brand-soft text-brand">
        <Globe className="size-6" />
      </div>
      <h2 className={`${instrumentSerif.className} mt-4 text-2xl text-foreground`}>{t("explore.blockedBrowser.title")}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-sm text-muted">
        {t("explore.blockedBrowser.body")}
      </p>
    </div>
  );
}
