"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import {
  DEFAULT_FILTERS,
  ATS_LABEL,
  BROWSER_LABEL,
  BROWSER_SOURCES,
  filtersToParams,
  aiToParams,
  isBroadSearch,
  parseExplorePatch,
  browserToParams,
  applyBrowserSalaryGate,
  applyBrowserCityGate,
  applyBrowserTitleGate,
  effectiveBrowserCity,
  extractDutyKeywords,
  scoreJdMatch,
  searchQueryForSource,
  type AtsSource,
  type BrowserSource,
  type DiscoveredOffer,
  type ExploreFilters,
  type ExploreMode,
  type ScanEvent,
} from "@/lib/explore";
import { makeAiStreamParser, type AiTraceChunk } from "@/lib/explore-ai";
import { extRequest } from "@/lib/ext-bridge";
import { MAX_OFFER_LIMIT } from "@/lib/whats-new.mjs";
import { readRemovedUrls, writeRemovedUrls } from "@/lib/explore-removed.mjs";
import { isScannerMissing, isBrowserCollectorMissing } from "@/lib/explore-error.mjs";
import { expandSearchTargets } from "@/lib/browser-search.mjs";
import { extractJdTextFromHtml } from "@/lib/jd-html.mjs";
import { maxSnapshotByBoard } from "@/lib/browser-progress.mjs";
import { computeBottomHalfBounds } from "@/lib/explore-window-bounds.mjs";
import { readScanMax } from "@/lib/scan-max.mjs";
import { resolveEngineConfig } from "@/lib/saved-cli";
import { useI18n } from "@/lib/i18n/context";
import {
  readScanSources,
  SCAN_SOURCE_DEFAULT,
  type ScanSource,
} from "@/lib/scan-mode";

/**
 * 把被采集门毙掉的岗位记一行「见过」台账（status=skipped_title，ADR-0029 决议 4）。
 *
 * 两条 driver 统一由页面 POST：服务端 browser-scan 的 dropped 先经 kind:"folded"
 * 事件送到这里，扩展路径的 dropped 本来就是页面侧算出来的——两路同一个写入点，
 * 就不会出现「一边写了、一边忘了」。
 *
 * best-effort：台账是审计旁路，一次网络抖动不该把已经采到的结果变成失败。
 */
async function recordFiltered(offers: DiscoveredOffer[], scanId: string): Promise<void> {
  if (offers.length === 0) return;
  try {
    await fetch("/api/explore/seen", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ offers, scanId, status: "skipped_title" }),
    });
  } catch {
    /* audit side-channel — never fails the scan */
  }
}

export type Phase =
  | "idle"
  | "casting"
  | "scanning"
  | "revealing"
  | "results"
  | "empty-current"
  | "empty-loose"
  | "failed"
  | "degraded" // scan completed but searched nothing (transient fetch/rate-limit) — not "all caught up"
  | "hunting" // AI search streaming
  | "blocked"; // AI search needs a CLI
export type AiCost = { searches: number; candidates: number; fetches: number };
export type SourceState = {
  state: "queued" | "active" | "swept" | "noisy";
  companies?: number;
  done?: number;
  total?: number;
  matches?: number;
  unreachable?: number;
};
/** Per-source progress. Keys are AtsSource ids in scan mode and BrowserSource
 *  ids in browser mode — a string key keeps both surfaces on one shape. */
export type SourceMap = Partial<Record<string, SourceState>>;

/** 职责模糊匹配进行中的进度（门后逐岗读取职位描述）。 */
export type JdProgress = { done: number; total: number; matched: number };
/** 职责模糊匹配结果的汇总：比对了几份 JD、其中命中几条。 */
export type JdStats = { checked: number; total: number; matches: number };

type ExploreCtx = {
  filters: ExploreFilters;
  setFilters: (f: ExploreFilters) => void;
  /** Set filters from a seed/URL only if the user/assistant hasn't touched them
   *  yet — so a fresh page mount can't clobber assistant-set filters. */
  initFilters: (f: ExploreFilters) => void;
  phase: Phase;
  running: boolean;
  offers: DiscoveredOffer[];
  /** 被采集门毙掉的岗位（ADR-0029 决议 4）。它们**不进 offers** —— 采集落地门的定义
   *  就是「不进结果区」——但结果区的只读「已过滤」折叠区要展示它们，台账里那行
   *  skipped_title 也由它们产生。只在 browser 模式有值；随扫描生命周期，不落盘。 */
  folded: DiscoveredOffer[];
  sources: SourceMap;
  matchCount: number;
  companiesScanned: number;
  companiesAvailable: number;
  capHit: boolean;
  droppedNoDate: number;
  status: string;
  /** 职责模糊匹配实时进度（仅浏览器采集门后读取 JD 阶段有值）。 */
  jdProgress: JdProgress;
  /** 职责模糊匹配结果汇总；非浏览器 JD 搜索时为 null。 */
  jdStats: JdStats | null;
  partial: boolean;
  error: string;
  /** The failure was the structured "scanner absent from this checkout" 400,
   *  not a runtime scan error, so it drives the "full toolkit" panel over a retry. */
  scannerMissing: boolean;
  added: Set<string>;
  /** 结果区被用户显式移除（点「移除所选」）的 URL。持久化在 localStorage：
   *  刷新、切 mode、下一次搜索都保持隐藏；清空入口是 restoreRemoved。 */
  removed: Set<string>;
  /** sessionStorage 快照的读盘是否已完成。false = 首帧（含 SSR HTML），此时任何
   *  真页面都不是真相：配置表单、或 view=fresh 的「正在加载」整屏，都只是回灌
   *  还没跑完的中间态。视图层据此先画骨架，避免刷新时先闪一页再跳到结果区。 */
  restored: boolean;
  /** 把 URL 并入「已移除」集合（只影响结果区显示，不写 pipeline.md）。 */
  removeOffers: (urls: string[]) => void;
  /** 清空「已移除」集合，让被隐藏的行重新出现在结果区。 */
  restoreRemoved: () => void;
  /** 从 localStorage 回灌「已移除」集合（跨 tab 同步：另一 tab 写入触发 storage 事件时调）。 */
  syncRemovedFromStorage: () => void;
  adding: Set<string>;
  discover: () => Promise<void>;
  /** Browser mode over the Chinese boards (BOSS直聘/猎聘/智联) via the user's
   *  own logged-in browser — free, needs the bsk CLI + a connected browser. */
  discoverBrowser: () => Promise<void>;
  /** Load the SUPPLY-loop offers Today's "Fresh matches this week" already
   *  fetched from /api/whats-new, straight into the results phase — no scan. */
  loadFresh: () => Promise<void>;
  addToPipeline: (offers: DiscoveredOffer[]) => Promise<number>;
  /** ADR-0021 候选恢复：把「近期采集、未入管」的见过台账行并入结果区，返回并入数。 */
  restoreSeen: () => Promise<number>;
  restoring: boolean;
  applyPatch: (raw: Record<string, unknown>, opts?: { merge?: boolean; run?: boolean }) => void;
  reset: () => void;
  // ── AI search (modes/discover.md) ──
  mode: ExploreMode;
  setMode: (m: ExploreMode) => void;
  /** 扫描 tab 内当前选中的扫描引擎（ATS 或 BSK）。 */
  scanSource: ScanSource;
  setScanSource: (s: ScanSource) => void;
  /** 配置勾选的「扫描方式」集合 —— 决定扫描 tab 内可见的子 tab。 */
  enabledSources: ScanSource[];
  aiIntent: string;
  setAiIntent: (s: string) => void;
  discoverAI: () => Promise<void>;
  aiTrace: AiTraceChunk[];
  aiCost: AiCost;
};

const Ctx = createContext<ExploreCtx | null>(null);
export function useExplore(): ExploreCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useExplore must be used within <ExploreProvider>");
  return c;
}

// 快照回灌必须在浏览器绘制之前落地，否则刷新时第一帧画的是配置表单（服务端 HTML
// 就是它），用户先看到一页「探索」表单再跳到结果区。layout effect 在 hydration
// 提交后、绘制前同步执行；服务端渲染阶段退回 useEffect（isomorphic 写法，避免
// useLayoutEffect 在 SSR 下的告警）。
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

// Explore results are expensive (a scan walks the ATS network; an AI search spends
// tokens). Persist the SETTLED result set per-tab so a reload or a mode toggle never
// throws the work away (disc#5 — "came back to explore, work is lost").
const RESULTS_KEY = "career-ops:explore-results";
// 「移除所选」的持久层键名/读写集中在 lib/explore-removed.mjs——今日页的
// 「本周新匹配」也要读同一份记录，键名只能有一个出处。
type ResultSnapshot = {
  v: number;
  mode: ExploreMode;
  scanSource?: ScanSource;
  phase: Phase;
  offers: DiscoveredOffer[];
  matchCount: number;
  companiesScanned: number;
  companiesAvailable: number;
  capHit: boolean;
  droppedNoDate: number;
  sources: SourceMap;
  partial: boolean;
  status: string;
  error: string;
  scannerMissing: boolean;
  jdStats?: JdStats | null;
  added: string[];
  aiTrace: AiTraceChunk[];
  aiCost: AiCost;
  aiIntent: string;
};

// 扩展桥（页面 → 扩展 SW）的调用口径已抽到 @/lib/ext-bridge：探索页的扫描驱动与
// 跟进页的自动跟进共用同一套 postMessage 标签与超时语义。
export function ExploreProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { t } = useI18n();
  const [filters, setFiltersState] = useState<ExploreFilters>({ ...DEFAULT_FILTERS, ats: [...DEFAULT_FILTERS.ats] });
  const touched = useRef(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [offers, setOffers] = useState<DiscoveredOffer[]>([]);
  const [folded, setFolded] = useState<DiscoveredOffer[]>([]);
  const [sources, setSources] = useState<SourceMap>({});
  const [matchCount, setMatchCount] = useState(0);
  const [companiesScanned, setCompaniesScanned] = useState(0);
  // Authoritative scan-health signals (scanner --json mode, #1199): tell a capped /
  // degraded scan from a genuinely empty one, and power a "scanned X of Y" banner.
  const [companiesAvailable, setCompaniesAvailable] = useState(0);
  const [capHit, setCapHit] = useState(false);
  const [droppedNoDate, setDroppedNoDate] = useState(0);
  const [status, setStatus] = useState("");
  const [jdProgress, setJdProgress] = useState<JdProgress>({ done: 0, total: 0, matched: 0 });
  const [jdStats, setJdStats] = useState<JdStats | null>(null);
  const [partial, setPartial] = useState(false);
  const [error, setError] = useState("");
  const [scannerMissing, setScannerMissing] = useState(false);
  const [added, setAdded] = useState<Set<string>>(new Set());
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  // 守卫：localStorage 读取完成前不要把空集合写回去（会抹掉上次的移除记录）。
  const [removedLoaded, setRemovedLoaded] = useState(false);
  const [adding, setAdding] = useState<Set<string>>(new Set());
  const [restoring, setRestoring] = useState(false);
  const [mode, setModeState] = useState<ExploreMode>("scan");
  const [scanSource, setScanSource] = useState<ScanSource>(SCAN_SOURCE_DEFAULT[0]);
  const [enabledSources, setEnabledSources] = useState<ScanSource[]>([...SCAN_SOURCE_DEFAULT]);
  const [aiIntent, setAiIntent] = useState("");
  const [aiTrace, setAiTrace] = useState<AiTraceChunk[]>([]);
  const [aiCost, setAiCost] = useState<AiCost>({ searches: 0, candidates: 0, fetches: 0 });
  // 快照回灌是否已跑完（见 useIsomorphicLayoutEffect 的注释）。
  const [restored, setRestored] = useState(false);
  const runningRef = useRef(false);
  const aiIntentRef = useRef(aiIntent);
  aiIntentRef.current = aiIntent;
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  // 结果集镜像：loadFresh 要在「快照已回灌、但组件 effect 闭包还是首帧值」的时刻做
  // 判断（要不要走 casting 整屏），只能读 ref 里已提交的最新值。
  const offersRef = useRef(offers);
  offersRef.current = offers;
  // 本次挂载是否回灌到了带结果的快照（layout effect 里同步置位）。它必须在任何
  // 被动 effect 读之前就生效，所以不能只靠上面的 offersRef（首帧闭包会把旧值读空）。
  const bootRestoredRef = useRef(false);

  const setFilters = useCallback((f: ExploreFilters) => {
    touched.current = true;
    filtersRef.current = f;
    setFiltersState(f);
  }, []);
  const initFilters = useCallback((f: ExploreFilters) => {
    if (touched.current) return;
    filtersRef.current = f;
    setFiltersState(f);
  }, []);

  const discover = useCallback(async () => {
    if (runningRef.current) return;
    const f = filtersRef.current;
    runningRef.current = true;
    setPhase("casting");
    setOffers([]);
    setMatchCount(0);
    setCompaniesScanned(0);
    setCompaniesAvailable(0);
    setCapHit(false);
    setDroppedNoDate(0);
    setPartial(false);
    setError("");
    setScannerMissing(false);
    setFolded([]);
    setJdProgress({ done: 0, total: 0, matched: 0 });
    setJdStats(null);
    setStatus(t("explore.disc.castingNet"));
    const init: Partial<Record<AtsSource, SourceState>> = {};
    for (const a of f.ats) init[a] = { state: "queued" };
    setSources(init);
    if (typeof window !== "undefined") {
      const qs = filtersToParams(f);
      window.history.replaceState(null, "", `/explore${qs ? `?${qs}` : ""}`);
    }

    const acc: DiscoveredOffer[] = [];
    let sawError = "";
    let sawScannerMissing = false; // the structured 400 (data-only checkout), not a runtime scan error
    let companiesScannedAcc = 0; // 0 at the end = the directories never downloaded → degraded, not empty
    let capHitAcc = false; // scan was capped (only a slice of the universe searched)
    let datasetIssueAcc = false; // some ATS dataset was stale/empty/unreachable
    let droppedNoDateAcc = 0; // postings dropped for lacking a publish date
    try {
      const r = await fetch("/api/explore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(f),
      });
      // Every non-OK response is decided from the parsed body, not the status.
      // A failed response never carries a scan stream, so reading one would
      // parse a JSON error object as scan events and report "no readable
      // output" instead of the server's actual message.
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        sawScannerMissing = isScannerMissing(d);
        sawError = d.error || (sawScannerMissing ? t("explore.err.scannerUnavailable") : t("explore.err.discoveryFailed", { status: r.status }));
      } else if (!r.body) {
        sawError = t("explore.err.noStream");
      } else {
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let ev: ScanEvent;
            try {
              ev = JSON.parse(line) as ScanEvent;
            } catch {
              continue;
            }
            switch (ev.kind) {
              case "atsStart":
                setPhase("scanning");
                setStatus(t("explore.disc.walking", { ats: ATS_LABEL[ev.ats as AtsSource] ?? ev.ats, n: ev.companies.toLocaleString() }));
                setSources((s) => ({ ...s, [ev.ats]: { ...s[ev.ats as AtsSource], state: "active", companies: ev.companies } }));
                break;
              case "progress":
                // `matches` is the GLOBAL running total (the engine batches the
                // offer list to the very end), so it drives the live hero counter.
                setMatchCount((m) => Math.max(m, ev.matches));
                setSources((s) => ({ ...s, [ev.ats]: { ...s[ev.ats as AtsSource], state: "active", done: ev.scanned, total: ev.total } }));
                break;
              case "atsDone":
                setSources((s) => ({ ...s, [ev.ats]: { ...s[ev.ats as AtsSource], state: ev.unreachable > 0 ? "noisy" : "swept", unreachable: ev.unreachable } }));
                break;
              case "offer":
                acc.push(ev.offer);
                setOffers((o) => [...o, ev.offer]);
                break;
              case "summary": {
                companiesScannedAcc = ev.companiesScanned;
                setCompaniesScanned(ev.companiesScanned);
                if (typeof ev.companiesAvailable === "number") setCompaniesAvailable(ev.companiesAvailable);
                if (ev.capHit) {
                  capHitAcc = true;
                  setCapHit(true);
                }
                const datasetIssue = ev.datasetStatus ? Object.values(ev.datasetStatus).some((s) => s !== "ok") : false;
                if (datasetIssue) datasetIssueAcc = true;
                if (typeof ev.postingsDroppedNoDate === "number" && ev.postingsDroppedNoDate > 0) {
                  droppedNoDateAcc = ev.postingsDroppedNoDate;
                  setDroppedNoDate(ev.postingsDroppedNoDate);
                }
                if (ev.unreachable > 0 || datasetIssue) setPartial(true);
                break;
              }
              case "error":
                sawError = ev.message;
                break;
              default:
                break;
            }
          }
        }
      }
    } catch (e) {
      sawError = e instanceof Error ? e.message : t("explore.err.streamError");
    }

    // Mark any still-active sources as swept (stream ended).
    setSources((s) => {
      const next = { ...s };
      for (const k of Object.keys(next) as AtsSource[]) if (next[k]?.state === "active" || next[k]?.state === "queued") next[k] = { ...next[k]!, state: "swept" };
      return next;
    });

    runningRef.current = false;
    if (acc.length > 0) {
      setMatchCount(acc.length);
      setPhase("revealing");
      setStatus(t(acc.length === 1 ? "explore.disc.foundFreeOne" : "explore.disc.foundFreeMany", { n: acc.length }));
      window.setTimeout(() => setPhase("results"), 850);
    } else if (sawError) {
      setError(sawError);
      setScannerMissing(sawScannerMissing);
      setPhase("failed");
    } else if (capHitAcc || datasetIssueAcc || droppedNoDateAcc > 0 || companiesScannedAcc === 0) {
      // Maintainer's RULE (#1199): it is NOT "all caught up" if the scan was capped,
      // a dataset was stale/unreachable, postings were dropped for missing a date, OR
      // nothing was searched at all (legacy 0-companies fallback when --json is absent).
      // Truly-empty is only when live datasets were fully searched and found nothing.
      setPhase("degraded");
    } else {
      setPhase(isBroadSearch(f) ? "empty-current" : "empty-loose");
    }
  }, [t]);

  // Browser mode — walk the Chinese boards (BOSS直聘/猎聘/智联) through an
  // independent job-seeking Edge profile via zh-collect.mjs (Playwright). Shares
  // the ScanEvent stream grammar with discover(), so the surface state machine is
  // nearly identical; the differences are the URL codec, the source chips
  // (platforms, not ATS), and the collector gate (a structured
  // BROWSER_COLLECTOR_MISSING 400 → "blocked", not "failed").
  const discoverBrowser = useCallback(async () => {
    if (runningRef.current) return;
    const f = filtersRef.current;
    const platforms = f.browserSources?.length ? f.browserSources : BROWSER_SOURCES;
    const query = f.zhQuery?.trim() ?? "";
    // 从岗位职责文本里提取用于职位描述模糊匹配的关键词（两条 driver 共用同一口径）。
    const keywords = extractDutyKeywords(query);
    runningRef.current = true;
    setPhase("casting");
    setOffers([]);
    setMatchCount(0);
    setCompaniesScanned(0);
    setCompaniesAvailable(0);
    setCapHit(false);
    setDroppedNoDate(0);
    setPartial(false);
    setError("");
    setScannerMissing(false);
    setFolded([]);
    setJdProgress({ done: 0, total: 0, matched: 0 });
    setJdStats(null);
    const init: SourceMap = {};
    for (const p of platforms) init[p] = { state: "queued" };
    setSources(init);
    setStatus(t("explore.disc.castingBrowser"));
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `/explore?${browserToParams(query, platforms as unknown as string[], f.zhCity, f.zhSalaryMin)}`);
    }

    // 扩展驱动的探索页采集(ADR-0007 E2/E5/E6 seam):逐平台查/开 tab 驱动 content
    // script 采集,前端 2s 轮询 scan-progress;扩展未连通则走下方 Playwright 兜底流。
    // 端口/搜索 URL 与 runBrowserDiscovery 同源(buildSearchUrls + " OR " 展开)。
    const driveViaExtension = async (): Promise<void> => {
      // 与服务端 runBrowserDiscovery 同一解析（ADR-0029 决议 6）：显式选择覆盖偏好、
      // 「全国」哨兵关门、未设置回落 zhCityPreference。解析值同时喂搜索 URL 与城市门。
      const city = effectiveBrowserCity(f);
      // 搜索框用提取出的关键词（整段岗位职责不适合直接粘进搜索框）：猎聘只取首个
      // 关键词，其余平台最多 4 个用 OR 连接；目标仍成对展开（见 expandSearchTargets）。
      const targets = platforms.flatMap((p) =>
        expandSearchTargets([p as unknown as string], searchQueryForSource(keywords, p as unknown as string), city),
      );
      // 每站采集上限走用户配置（配置页可改，默认猎聘 1200 / BOSS/智联 400），随消息
      // 传给扩展 content script 的累积器，防分页型大关键词被 400 硬上限截掉末页。
      const scanMax = readScanMax();
      // ADR-0066 下半屏平铺：单关键词下 targets.length = 选中平台数 ≤3，按此数与发起页
      // 所在显示器的可用区算每个采集窗口的 bounds，随驱动消息下发给扩展开窗。
      const winBounds = computeBottomHalfBounds(targets.length, typeof window !== "undefined" ? window.screen : {});
      // 分母快照（ADR-0069 决议 3）：发起时一次性冻结每平台上限合计（猎聘拆词时各词
      // 求和）——扫描途中改配置页不影响本次进度条。驱动消息与快照共用同一份列表，
      // 两处不会漂移。
      const driveTargets = targets.map((t, i) => ({
        source: t.source as string,
        url: t.url as string,
        maxCount: scanMax[t.source as keyof typeof scanMax] ?? 400,
        bounds: winBounds[i],
      }));
      // Record<string, number> 宽化：.mjs 纯模块的返回型在 TS 里是固定三键字面量，
      // 而平台 id 在这里是 string（与 SourceMap 的开放键同形），按字符串索引需宽化。
      const maxSnap: Record<string, number> = maxSnapshotByBoard(driveTargets);
      setSources((s) => {
        const next = { ...s };
        for (const p of platforms) next[p as string] = { ...next[p as string], state: "queued", total: maxSnap[p as string] ?? 0 };
        return next;
      });
      const scanId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `ext-scan-${Date.now()}`;
      setPhase("scanning");
      setStatus(t("explore.disc.castingExtension"));

      const drive = await extRequest(
        {
          type: "drive-scan",
          scanId,
          // ADR-0066：旧「扫描收尾」开关已移除，扫完自动关窗（不可配）。
          sources: driveTargets,
        },
        45_000, // 开窗 + content 注入可能比默认 4s 久,放宽等全部平台驱动完成
      );
      const tasks = Array.isArray(drive.tasks) ? (drive.tasks as Array<{ source: string; status: string }>) : [];
      const failed = tasks.filter((x) => x && x.status === "failed");
      const failedSet = new Set(failed.map((x) => x.source));
      if (failed.length) {
        setSources((s) => {
          const next = { ...s };
          for (const tsk of failed) next[tsk.source] = { state: "noisy", unreachable: 1 };
          return next;
        });
      }

      // 温和轮询(2s):条数走 scan-progress,收尾走桥 scan-status 的 active 列表为空。
      // 超时 180s 兜底(防 SW/tab 意外丢失卡死)。drive 全败 → 直接跳过等待。
      // ADR-0069: 同一轮响应里顺手拿 perSource 逐平台采到数，并把 active 列表灌进
      // chip 状态机——浏览器模式的 active/swept 流转首次由轮询真实驱动，而不是全程
      // 灰着等收尾一次性置 swept。
      type ScanProgress = { collected?: number; perSource?: Record<string, number> };
      const pollProgress = async (): Promise<ScanProgress> => {
        try {
          return (await fetch(`/api/explore/scan-progress?scanId=${encodeURIComponent(scanId)}`).then((r) => r.json()).catch(() => ({}))) as ScanProgress;
        } catch {
          return {};
        }
      };
      const everActive = new Set<string>(); // 出现过 active 的平台：从列表消失即视为采完
      let tick = 0;
      const maxTicks = 90;
      while (tick < maxTicks) {
        tick += 1;
        await new Promise((r) => setTimeout(r, 2000));
        const progress = await pollProgress();
        const collected = Number(progress.collected) || 0;
        const perSource = progress.perSource && typeof progress.perSource === "object" ? progress.perSource : {};
        let active: string[] = [];
        try {
          const st = await extRequest({ type: "scan-status", scanId });
          active = Array.isArray(st.active) ? (st.active as string[]).filter((x) => !failedSet.has(x)) : [];
        } catch {
          /* transient — keep polling */
        }
        for (const a of active) everActive.add(a);
        const activeSet = new Set(active);
        setSources((s) => {
          const next = { ...s };
          for (const p of platforms) {
            const id = p as string;
            if (failedSet.has(id)) continue; // noisy 保持原样，采到数定格在上一次更新
            const cur = next[id];
            if (cur?.state === "swept") {
              next[id] = { ...cur, done: perSource[id] ?? cur.done ?? 0, total: maxSnap[id] ?? cur.total ?? 0 };
              continue;
            }
            let state: SourceState["state"] = "queued";
            if (activeSet.has(id)) state = "active";
            else if (everActive.has(id)) state = "swept";
            next[id] = { ...cur, state, done: perSource[id] ?? 0, total: maxSnap[id] ?? 0 };
          }
          return next;
        });
        setStatus(t("explore.disc.collected", { n: collected }));
        if (active.length === 0) break;
      }
      
      // 收尾:标记仍 active/queued 的平台为 swept,取回本 scanId 采集到的最前端显示。
      // 最后一轮再读一次 scan-progress：采完到退出循环之间可能还有批次落表，chip 的
      // ✓n 要定格在真实采到数而不是最后一次轮询快照。
      const finalProgress = await pollProgress();
      const finalPerSource = finalProgress.perSource && typeof finalProgress.perSource === "object" ? finalProgress.perSource : {};
      setSources((s) => {
        const next = { ...s };
        for (const k of Object.keys(next)) {
          if (failedSet.has(k)) continue;
          if (next[k]?.state === "queued" || next[k]?.state === "active") next[k] = { ...next[k]!, state: "swept" };
          if (next[k]?.state === "swept") next[k] = { ...next[k]!, done: finalPerSource[k] ?? next[k]!.done ?? 0, total: maxSnap[k] ?? next[k]!.total ?? 0 };
        }
        return next;
      });
      const offersRes = await extRequest({ type: "scan-offers", scanId });
      const found = Array.isArray(offersRes.offers) ? (offersRes.offers as DiscoveredOffer[]) : [];
      // 采集门（ADR-0029，页面侧）：扩展路径的 offer 不经过 browser-scan 服务端门，
      // 在取回处套用与服务端**逐字相同**的组合（薪资门 → 城市门 → 标题门）；三道都是
      // browser-search.mjs 的纯函数，两条 driver 的 keep/drop 因此由同一段代码保证。
      // 城市门此前只接在服务端路径上（ADR-0007 E4 声称两路都有，实际没有），带城市
      // 条件的扩展扫描因此漏进异地卡片；标题门则是两路都缺，搜索页的「相关推荐」位
      // 才会整页搬进收件箱。
      // 词表取 f.positive/f.negative——由服务端 seedExploreFilters 从 portals.yml 播
      // 种而来，与 CLI 扫描器同一份（ADR-0029 决议 2）；刻意不回读 portals.yml。
      const gated = applyBrowserTitleGate(applyBrowserCityGate(applyBrowserSalaryGate(found, f.zhSalaryMin), city), {
        positive: f.positive,
        negative: f.negative,
      });
      const kept = gated.kept;
      // 被毙掉的也要落台账（status=skipped_title），与 bsk 路径同一个写入点。
      void recordFiltered(gated.dropped, scanId);
      setFolded(gated.dropped);
      // ── 职责模糊匹配（扩展路径）：只读取通过城市/薪资/标题门的岗位的职位描述正文 ──
      // 页面经 web-bridge 向 background 要 fetch-detail-html（SW fetch / 51job 后台标签页），
      // 用 DOMParser 按站点选择器取正文。读不到（风控/登录墙/抓取失败）标 jdUnmatched，
      // 读过但零命中标 jdScore:0——两者都不算命中、进只读折叠区。某平台连续 3 次读不到
      // 就跳过该平台剩余岗位，避免在受限平台上逐个空等。
      setJdProgress({ done: 0, total: kept.length, matched: 0 });
      if (kept.length > 0) setStatus(t("explore.disc.readingJdStatus"));
      const jdHits: DiscoveredOffer[] = [];
      const jdRejected: DiscoveredOffer[] = [];
      let jdChecked = 0;
      if (keywords.length > 0) {
        const failStreak = new Map<string, number>();
        for (let i = 0; i < kept.length; i++) {
          const offer = kept[i];
          const board = (offer.source ?? "").replace(/^browser-/, "");
          let jdText = "";
          if ((failStreak.get(board) ?? 0) < 3) {
            const res = await extRequest({ type: "fetch-detail-html", url: offer.url }, 20_000);
            if (res && res.ok && typeof res.html === "string") jdText = extractJdTextFromHtml(res.html, board);
            failStreak.set(board, jdText ? 0 : (failStreak.get(board) ?? 0) + 1);
          }
          if (!jdText) {
            jdRejected.push({ ...offer, jdUnmatched: true });
          } else {
            jdChecked += 1;
            const scored = scoreJdMatch(jdText, keywords);
            if (scored.matchedCount > 0) jdHits.push({ ...offer, jdScore: scored.score, jdMatched: scored.matched });
            else jdRejected.push({ ...offer, jdScore: 0, jdMatched: [] });
          }
          setJdProgress({ done: i + 1, total: kept.length, matched: jdHits.length });
        }
      } else {
        // 提不出关键词（极少数脏输入）：不做职责过滤，保留门后结果。
        jdHits.push(...kept);
        jdChecked = kept.length;
      }
      const matchedOffers = [...jdHits].sort((a, b) => (b.jdScore ?? 0) - (a.jdScore ?? 0));
      setJdStats({ checked: jdChecked, total: kept.length, matches: matchedOffers.length });
      if (jdRejected.length > 0) setFolded((prev) => [...prev, ...jdRejected]);
      setOffers(matchedOffers);
      if (matchedOffers.length > 0) {
        setMatchCount(matchedOffers.length);
        setCompaniesScanned(matchedOffers.length);
        setPhase("revealing");
        setStatus(t(matchedOffers.length === 1 ? "explore.disc.browserFoundOne" : "explore.disc.browserFoundMany", { n: matchedOffers.length }));
        window.setTimeout(() => setPhase("results"), 850);
      } else if (failed.length) {
        setPhase("degraded");
      } else {
        setPhase("empty-loose");
      }
      runningRef.current = false;
    };

    const extPing = await extRequest({ type: "ext-ping" });
    if (extPing && extPing.ok) {
      await driveViaExtension();
      return;
    }

    // bsk 路径此前从不写「见过」台账（它的台账首行出现在确认入管那一刻），所以这里
    // 自己造一个 scanId 供幂等命名空间使用——它只服务本次扫描的 filtered 批次。
    const bskScanId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `bsk-scan-${Date.now()}`;
    const acc: DiscoveredOffer[] = [];
    // 被采集门毙掉的岗位，来自服务端的 kind:"folded" 事件（ADR-0029 决议 4）。
    // 名字避开组件态的 folded —— 同名局部会把它遮住，届时 setFolded 拿不到本批数据。
    const foldedAcc: DiscoveredOffer[] = [];
    // 门后读过但未命中/没能读取职位描述的岗位（kind:"jdRejected"）：只进折叠区，不落台账。
    const jdRejectedAcc: DiscoveredOffer[] = [];
    let jdCheckedAcc = 0;
    let jdTotalAcc = 0;
    let sawError = "";
    let sawCollectorMissing = false; // Playwright collector absent — structured 400 → blocked
    let reachedAcc = 0; // platforms that completed a real sweep
    let unreachableAcc = 0;
    try {
      const r = await fetch("/api/explore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...f, mode: "browser" }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        sawCollectorMissing = isBrowserCollectorMissing(d);
        sawError = d.error || (sawCollectorMissing ? t("explore.err.collectorMissing") : t("explore.err.discoveryFailed", { status: r.status }));
      } else if (!r.body) {
        sawError = t("explore.err.noStream");
      } else {
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let ev: ScanEvent;
            try {
              ev = JSON.parse(line) as ScanEvent;
            } catch {
              continue;
            }
            switch (ev.kind) {
              case "atsStart":
                setPhase("scanning");
                setStatus(t("explore.disc.browsing", { platform: BROWSER_LABEL[ev.ats as BrowserSource] ?? ev.ats }));
                setSources((s) => ({ ...s, [ev.ats]: { ...s[ev.ats], state: "active" } }));
                break;
              case "atsDone":
                unreachableAcc += ev.unreachable;
                setSources((s) => ({ ...s, [ev.ats]: { ...s[ev.ats], state: ev.unreachable > 0 ? "noisy" : "swept", unreachable: ev.unreachable } }));
                break;
              case "offer":
                acc.push(ev.offer);
                setOffers((o) => [...o, ev.offer]);
                break;
              case "folded":
                // 被采集门毙掉的岗位：不进结果区，只进台账（下方统一 POST）与只读
                // 「已过滤」折叠区。
                foldedAcc.push(...ev.offers);
                break;
              case "jdRejected":
                // 门后读 JD 未命中/未读取的岗位：只进只读折叠区，不算命中。
                jdRejectedAcc.push(...ev.offers);
                break;
              case "jdProgress":
                jdTotalAcc = ev.total;
                if (typeof ev.checked === "number") jdCheckedAcc = ev.checked;
                setJdProgress({ done: ev.scanned, total: ev.total, matched: ev.matched });
                setStatus(t("explore.disc.readingJdStatus"));
                break;
              case "summary":
                reachedAcc = ev.companiesScanned;
                setCompaniesScanned(ev.companiesScanned);
                if (ev.unreachable > 0) setPartial(true);
                break;
              case "error":
                if (!sawError) sawError = ev.message;
                break;
              default:
                break;
            }
          }
        }
      }
    } catch (e) {
      sawError = e instanceof Error ? e.message : t("explore.err.streamError");
    }

    // Mark any still-active sources as swept (stream ended).
    setSources((s) => {
      const next = { ...s };
      for (const k of Object.keys(next)) if (next[k]?.state === "active" || next[k]?.state === "queued") next[k] = { ...next[k]!, state: "swept" };
      return next;
    });

    runningRef.current = false;
    // 服务端 browser-scan 把「被标题门毙掉」的岗位经 folded 事件送过来，在这里统一
    // 落台账（status=skipped_title）——与扩展路径同一个写入点（ADR-0029 决议 4）。
    void recordFiltered(foldedAcc, bskScanId);
    setFolded(foldedAcc);
    if (jdRejectedAcc.length > 0) setFolded((prev) => [...prev, ...jdRejectedAcc]);
    if (jdTotalAcc > 0) setJdStats({ checked: jdCheckedAcc, total: jdTotalAcc, matches: acc.length });
    if (acc.length > 0) {
      // 命中岗位按职责匹配度从高到低排（稳定排序，同分保持采集顺序）。
      setOffers([...acc].sort((a, b) => (b.jdScore ?? 0) - (a.jdScore ?? 0)));
      setMatchCount(acc.length);
      setPhase("revealing");
      setStatus(t(acc.length === 1 ? "explore.disc.browserFoundOne" : "explore.disc.browserFoundMany", { n: acc.length }));
      window.setTimeout(() => setPhase("results"), 850);
    } else if (sawCollectorMissing) {
      setError(sawError);
      setPhase("blocked");
    } else if (sawError) {
      setError(sawError);
      setPhase("failed");
    } else if (reachedAcc === 0 && unreachableAcc > 0) {
      setPhase("degraded");
    } else {
      setPhase("empty-loose");
    }
  }, [t]);

  // Today's "See all N" link (#84) routes here with ?view=fresh instead of leaving
  // the user on a bare config form. Re-fetch the same free, zero-token /api/whats-new
  // history the dashboard already reads and drop it straight into the results phase
  // — no scan, so it never touches sources/companiesScanned like discover() does.
  const loadFresh = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    // 刷新重入（今日页「查看全部」→ /explore?view=fresh 的 URL 在刷新后依然生效）：
    // 快照里已经有一份结果集，就没必要再清空 + 走一遍 casting 整屏。那一次请求是
    // 本地、零 token 的，静默替换即可——列表原地换成最新一批，页面不再先闪「正在
    // 加载新匹配…」再回到结果区（用户报的「刷新先显示探索中」）。
    const silent = offersRef.current.length > 0 || bootRestoredRef.current;
    if (!silent) {
      setPhase("casting");
      setStatus(t("explore.disc.loadingFresh"));
      setOffers([]);
      setFolded([]);
      setMatchCount(0);
      setCompaniesScanned(0);
      setCompaniesAvailable(0);
      setCapHit(false);
      setDroppedNoDate(0);
      setPartial(false);
      setSources({});
      setError("");
      setJdStats(null);
      setJdProgress({ done: 0, total: 0, matched: 0 });
    }
    try {
      // A finite ceiling, not `all`: explorer-view renders every offer it gets,
      // so an unbounded list would be an unbounded DOM. `count` below stays the
      // complete total, which is what the header actually reports.
      const r = await fetch(`/api/whats-new?limit=${MAX_OFFER_LIMIT}`);
      if (!r.ok) {
        if (silent) return; // 静默刷新失败：保留已经显示的结果，不弹整页错误
        setError(t("explore.err.loadFreshFailed", { status: r.status }));
        setPhase("failed");
        return;
      }
      const d = await r.json().catch(() => null);
      if (!d || !Array.isArray(d.offers)) {
        if (silent) return;
        setError(t("explore.err.loadFreshUnexpected"));
        setPhase("failed");
        return;
      }
      const list: DiscoveredOffer[] = d.offers;
      // 静默模式下空列表不擦已有结果区（本周没有新匹配时用户看到的还是上一份）。
      if (silent && list.length === 0) return;
      setOffers(list);
      const count = Number(d.count);
      setMatchCount(Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : list.length);
      setPhase(list.length > 0 ? "results" : "empty-current");
    } catch (e) {
      if (silent) return;
      setError(e instanceof Error ? e.message : t("explore.err.loadFresh"));
      setPhase("failed");
    } finally {
      runningRef.current = false;
    }
  }, [t]);

  // 结果区「移除所选」：只并入显示层集合，不写 pipeline.md。存在 provider 里是因为
  // 它要跨组件生命周期与跨搜索存活 —— 刷新/新一次搜索都会重新拿到完整结果集，
  // 状态若只活在 ResultsList 的组件内存里，被移除的行就会全部画回来。
  const removeOffers = useCallback((urls: string[]) => {
    if (urls.length === 0) return;
    setRemoved((r) => new Set([...r, ...urls]));
  }, []);
  const restoreRemoved = useCallback(() => setRemoved(new Set()), []);
  // 跨 tab：另一 tab 的移除/恢复只改了它自己的 localStorage + provider，本 tab 的
  // provider 不会自动跟（storage 事件只在源 tab 之外触发）。这里主动重读存储回灌，
  // 让单一事实源在所有 tab 保持一致。
  const syncRemovedFromStorage = useCallback(() => setRemoved(readRemovedUrls()), []);

  // 挂载时回灌 localStorage；读完后才允许写入，避免首帧空集合覆盖历史记录。
  useEffect(() => {
    setRemoved(readRemovedUrls());
    setRemovedLoaded(true);
  }, []);
  useEffect(() => {
    if (!removedLoaded) return;
    writeRemovedUrls(removed);
  }, [removed, removedLoaded]);

  const addToPipeline = useCallback(async (list: DiscoveredOffer[]) => {
    const fresh = list.filter((o) => !added.has(o.url));
    if (fresh.length === 0) return 0;
    setAdding((s) => new Set([...s, ...fresh.map((o) => o.url)]));
    try {
      const r = await fetch("/api/explore/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offers: fresh }),
      });
      const d = (await r.json()) as { added?: number };
      if (d.added && d.added > 0) {
        setAdded((s) => new Set([...s, ...fresh.map((o) => o.url)]));
        // The new inbox rows were written server-side. Invalidate the Next router
        // cache so the (server-rendered) Pipeline view shows them instead of a stale
        // snapshot, and ping live listeners (today's dashboard, pipeline provider) —
        // otherwise the user adds a job, opens Pipeline, and sees it empty (disc#5).
        router.refresh();
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("co-job-done", { detail: { kind: "explore-add" } }));
        }
      }
      return d.added ?? 0;
    } catch {
      return 0;
    } finally {
      setAdding((s) => {
        const next = new Set(s);
        for (const o of fresh) next.delete(o.url);
        return next;
      });
    }
  }, [added, router]);

  // ADR-0021 候选恢复：见过台账是未确认候选的持久层。把「近期采集、未入管」的行
  // 并入当前结果区（按 url 去重，不覆盖本次扫描的结果）；恢复出的条目带
  // source:"explore-restore"，结果区不把它们算进「默认全选本次新采」。
  const restoreSeen = useCallback(async () => {
    setRestoring(true);
    try {
      const r = await fetch("/api/explore/candidates");
      const d = (await r.json().catch(() => null)) as { offers?: DiscoveredOffer[] } | null;
      const list = d && Array.isArray(d.offers) ? d.offers : [];
      let merged = 0;
      setOffers((cur) => {
        const have = new Set(cur.map((o) => o.url));
        const add = list.filter((o) => o?.url && !have.has(o.url));
        merged = add.length;
        return merged > 0 ? [...cur, ...add] : cur;
      });
      return merged;
    } catch {
      return 0;
    } finally {
      setRestoring(false);
    }
  }, []);

  const applyPatch = useCallback((raw: Record<string, unknown>, opts?: { merge?: boolean; run?: boolean }) => {
    const next = parseExplorePatch(raw, filtersRef.current, opts?.merge ?? false);
    setFilters(next);
    filtersRef.current = next;
    if (opts?.run) void discover();
  }, [discover]);

  const reset = useCallback(() => {
    runningRef.current = false;
    setPhase("idle");
    setOffers([]);
    setFolded([]);
    setSources({});
    setMatchCount(0);
    setCompaniesScanned(0);
    setStatus("");
    setJdStats(null);
    setJdProgress({ done: 0, total: 0, matched: 0 });
    setPartial(false);
    setError("");
    setScannerMissing(false);
    setAiTrace([]);
    setAiCost({ searches: 0, candidates: 0, fetches: 0 });
    try {
      sessionStorage.removeItem(RESULTS_KEY);
    } catch {
      /* ignore */
    }
  }, []);

  // AI search — orchestrate modes/discover.md via the user's CLI, streamed.
  const discoverAI = useCallback(async () => {
    if (runningRef.current) return;
    const intent = aiIntentRef.current.trim();
    if (!intent) return;
    const engine = await resolveEngineConfig();
    const cliId = engine.cliId;
    const model = engine.model;
    if (!cliId) {
      setPhase("blocked");
      return;
    }
    runningRef.current = true;
    setPhase("casting");
    setOffers([]);
    setMatchCount(0);
    setAiTrace([]);
    setAiCost({ searches: 0, candidates: 0, fetches: 0 });
    setError("");
    setScannerMissing(false);
    setStatus(t("explore.disc.castingWeb"));
    if (typeof window !== "undefined") window.history.replaceState(null, "", `/explore?${aiToParams(intent)}`);

    let knownUrls = new Set<string>();
    try {
      const k = await fetch("/api/explore/ai/known").then((r) => r.json());
      knownUrls = new Set<string>(Array.isArray(k.urls) ? k.urls : []);
    } catch {
      /* best-effort dedup */
    }
    const parser = makeAiStreamParser({ knownUrls });

    const acc: DiscoveredOffer[] = [];
    let sawError = "";
    let sawScannerMissing = false; // the structured 400 (capability absent from this checkout), not a runtime error
    const handle = (chunks: AiTraceChunk[]) => {
      for (const ch of chunks) {
        if (ch.kind === "offer") {
          acc.push(ch.offer);
          setOffers((o) => [...o, ch.offer]);
          setMatchCount(acc.length);
          setAiCost((c) => ({ ...c, candidates: acc.length }));
          setPhase("hunting");
        } else {
          setAiTrace((t) => [...t, ch]);
          if (ch.kind === "narration") {
            const s = (ch.text.match(/\bsearch(ing|ed)?\b/gi) || []).length;
            const f = (ch.text.match(/\bfetch(ing|ed)?\b/gi) || []).length;
            if (s || f) setAiCost((c) => ({ ...c, searches: c.searches + s, fetches: c.fetches + f }));
            setPhase((p) => (p === "casting" ? "hunting" : p));
          }
        }
      }
    };

    try {
      const r = await fetch("/api/explore/ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: intent, cliId, model: model || undefined }),
      });
      if (r.status === 404) {
        runningRef.current = false;
        setPhase("blocked");
        return;
      }
      // Same rule as the scan path, and this is the call site the status-based
      // check actually broke: /api/explore/ai returns three different 400s
      // (malformed JSON, missing parameters, MODE_MISSING), and all three were
      // reported as "this checkout has no scanner". MODE_MISSING carries its own
      // copy about AI search, which the scanner panel overwrote.
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        sawScannerMissing = isScannerMissing(d);
        sawError = d.error || (sawScannerMissing ? t("explore.err.aiUnavailable") : t("explore.err.aiFailed", { status: r.status }));
      } else if (!r.body) {
        sawError = t("explore.err.noStream");
      } else {
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          handle(parser.feed(dec.decode(value, { stream: true })));
        }
        handle(parser.flush());
      }
    } catch (e) {
      sawError = e instanceof Error ? e.message : t("explore.err.streamError");
    }

    runningRef.current = false;
    if (acc.length > 0) {
      setMatchCount(acc.length);
      setPhase("revealing");
      setStatus(t(acc.length === 1 ? "explore.disc.candidatesFoundOne" : "explore.disc.candidatesFoundMany", { n: acc.length }));
      window.setTimeout(() => setPhase("results"), 850);
    } else if (sawError) {
      setError(sawError);
      setScannerMissing(sawScannerMissing);
      setPhase("failed");
    } else {
      setPhase("empty-loose");
    }
  }, [t]);

  // Switch surface but PRESERVE the current results + filters — toggling scan↔AI must
  // not throw away a completed search (disc#5). A new search (discover/discoverAI)
  // clears + repopulates; an explicit reset() clears. Just stop any half-run.
  const setMode = useCallback((m: ExploreMode) => {
    runningRef.current = false;
    setModeState(m);
  }, []);

  // 扫描 tab 内的子 tab 集合由配置「扫描方式」决定（勾选了才显示，默认 BSK）。
  // ExploreProvider 是 shell 级单例、跨软导航不重挂载——所以不能在挂载时读一次就完事，
  // 否则在 /config 改了扫描方式再回到 /explore，集合仍是旧的（# 配置不同步 bug）。
  // 改为随路由路径变化重读配置并校正当前引擎，覆盖首次挂载 + 每次跨页软导航。
  const pathname = usePathname();
  useEffect(() => {
    const list = readScanSources();
    setEnabledSources(list);
    setScanSource((s) => (list.includes(s) ? s : list[0]));
  }, [pathname]); // 修复：跨页/挂载都重读配置

  // Rehydrate the last settled result set on mount (per-tab sessionStorage), unless a
  // search is already running. Done in a LAYOUT effect so it lands before the first
  // paint: the server HTML for this shell is the idle config form, and restoring it
  // after paint made a reload flash that page (or, with ?view=fresh, the "loading"
  // screen) before the results the user asked to keep.
  useIsomorphicLayoutEffect(() => {
    if (runningRef.current) {
      setRestored(true);
      return;
    }
    let snap: ResultSnapshot | null = null;
    try {
      snap = JSON.parse(sessionStorage.getItem(RESULTS_KEY) || "null") as ResultSnapshot | null;
    } catch {
      snap = null;
    }
    if (!snap || snap.v !== 1 || !Array.isArray(snap.offers)) {
      bootRestoredRef.current = false;
      setRestored(true);
      return;
    }
    bootRestoredRef.current = snap.offers.length > 0;
    setModeState(snap.mode === "ai" ? "ai" : snap.mode === "browser" ? "browser" : "scan");
    setScanSource(snap.scanSource ?? (snap.mode === "browser" ? "bsk" : SCAN_SOURCE_DEFAULT[0]));
    setOffers(snap.offers);
    setMatchCount(typeof snap.matchCount === "number" ? snap.matchCount : snap.offers.length);
    setCompaniesScanned(snap.companiesScanned ?? 0);
    setCompaniesAvailable(snap.companiesAvailable ?? 0);
    setCapHit(!!snap.capHit);
    setDroppedNoDate(snap.droppedNoDate ?? 0);
    setSources(snap.sources ?? {});
    setPartial(!!snap.partial);
    setStatus(typeof snap.status === "string" ? snap.status : "");
    setError(typeof snap.error === "string" ? snap.error : "");
    setScannerMissing(!!snap.scannerMissing);
    setJdStats(snap.jdStats ?? null);
    setAdded(new Set(Array.isArray(snap.added) ? snap.added : []));
    setAiTrace(Array.isArray(snap.aiTrace) ? snap.aiTrace : []);
    setAiCost(snap.aiCost ?? { searches: 0, candidates: 0, fetches: 0 });
    if (typeof snap.aiIntent === "string") setAiIntent(snap.aiIntent);
    // Never rehydrate INTO a running phase — no live stream backs it.
    const RUNNING = new Set<Phase>(["casting", "scanning", "revealing", "hunting"]);
    setPhase(RUNNING.has(snap.phase) ? (snap.offers.length ? "results" : "idle") : snap.phase);
    setRestored(true);
  }, []);

  // Persist only SETTLED states (never mid-stream) so a reload restores a complete set.
  useEffect(() => {
    const SETTLED = new Set<Phase>(["results", "empty-current", "empty-loose", "failed", "degraded", "blocked"]);
    if (!SETTLED.has(phase)) return;
    try {
      const snap: ResultSnapshot = {
        v: 1, mode, scanSource, phase, offers, matchCount, companiesScanned, companiesAvailable, capHit, droppedNoDate, sources,
        partial, status, error, scannerMissing, jdStats, added: [...added], aiTrace, aiCost, aiIntent,
      };
      sessionStorage.setItem(RESULTS_KEY, JSON.stringify(snap));
    } catch {
      /* sessionStorage full/unavailable — non-fatal */
    }
  }, [phase, mode, scanSource, offers, matchCount, companiesScanned, companiesAvailable, capHit, droppedNoDate, sources, partial, status, error, scannerMissing, jdStats, added, aiTrace, aiCost, aiIntent]);

  const value = useMemo(
    () => ({
      filters, setFilters, initFilters, phase,
      running: phase === "casting" || phase === "scanning" || phase === "revealing" || phase === "hunting",
      offers, folded, sources, matchCount, companiesScanned, companiesAvailable, capHit, droppedNoDate, status, jdProgress, jdStats, partial, error, scannerMissing, added, removed, restored, removeOffers, restoreRemoved, syncRemovedFromStorage, adding,
      discover, discoverBrowser, loadFresh, addToPipeline, restoreSeen, restoring, applyPatch, reset,
      mode, setMode, scanSource, setScanSource, enabledSources, aiIntent, setAiIntent, discoverAI, aiTrace, aiCost,
    }),
    [filters, setFilters, initFilters, phase, offers, folded, sources, matchCount, companiesScanned, companiesAvailable, capHit, droppedNoDate, status, jdProgress, jdStats, partial, error, scannerMissing, added, removed, restored, removeOffers, restoreRemoved, syncRemovedFromStorage, adding, discover, discoverBrowser, loadFresh, addToPipeline, restoreSeen, restoring, applyPatch, reset, mode, setMode, scanSource, setScanSource, enabledSources, aiIntent, discoverAI, aiTrace, aiCost],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
