"use client";

import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Circle, ExternalLink, Loader2, Pause, Play, Square, X, Zap, Check } from "lucide-react";
import { PlatformTag } from "@/components/followups/platform-tag";
import { AUTO_SEND_SITES, placeholderTokens, toSingleLine } from "@/lib/followup-auto.mjs";
import { suggestScriptIndex } from "@/lib/followup-scripts.mjs";
import { extRequest, onExtEvent } from "@/lib/ext-bridge";
import { platformKeyFor, platformLabelFor } from "@/lib/followup-platform.mjs";
import {
  applyAutoProbeProgress,
  AUTO_PROBE_ORDER,
  BATCH_FOLLOWUP_DEFAULTS,
  buildBatchPlan,
  buildSameHrDiscardNote,
  estimateBatchRemainingSeconds,
  formatEtaClock,
  groupByHr,
  HR_REJECTED_STATUS,
  HR_REJECTED_STATUS_NOTE,
  initAutoProbeProgress,
  isHrRejectionText,
  JOB_UNAVAILABLE_STATUS,
  JOB_UNAVAILABLE_STATUS_NOTE,
  jobIdFromPostingUrl,
  normalizeBatchConfig,
  setAutoProbePrep,
  splitIntoBatches,
  summarizeAutoProbeProgress,
} from "@/lib/followup-batch.mjs";
import { type CadenceEntry, localISODate } from "@/lib/followups";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";

// 批量自动跟进（跟进页批量操作条 → 批量自动跟进）。
// 流程与原型一致：
//   1) 准备：读批量配置（间隔 / 上限）+ 每行按同一套 suggestScriptIndex 取话术 + 扩展探测招聘者身份（followup-hr-probe）；
//   2) 预演：同一 HR 重复的行让你选保留哪条（其余标「已放弃」），手填占位符 / 认不出 HR 的同公司重复 / 超上限的跳过；
//   3) 分批发送：全部可发送行按单批上限顺序切成若干批；先把同一 HR 其余行写成 Discarded，
//      再按间隔逐条走既有 followup-send（一次一条），成功 / 不确定都回填记录，失败不重试；
//      一批发完沿用同一随机间隔自动开始下一批，直到全部发完（无需用户确认），可暂停 / 停止。

// 与检查聊天记录同一套扫描（智联 / 猎聘先加载全部会话，猎聘逐条 job-preview），给足 5 分钟
const PROBE_TIMEOUT_MS = 300_000;
const SEND_TIMEOUT_MS = 30_000;
const SITE_IDS = new Set(AUTO_SEND_SITES.map((s) => s.id));

/** 与 AutoFollowupDialog 同一份原因码 → i18n 键映射。 */
const REASON_CODES = [
  "no-url",
  "no-tab",
  "no-input",
  "job-unavailable",
  "no-send",
  "unknown-target",
  "input-not-registered",
  "unverified",
  "input-not-cleared",
  "no-echo",
  "input-rejected",
  "chat-rejected",
  "no-content-script",
  "empty-text",
  "exception",
  "ext-bridge-timeout",
];

type BatchConfig = { intervalMinSeconds: number; intervalMaxSeconds: number; maxPerBatch: number };

type UiRow = {
  entry: CadenceEntry;
  num: number;
  company: string;
  role: string;
  score: string;
  days: number;
  platform: string;
  url: string;
  hrKey: string;
  hrName: string;
  message: string;
  missing: string[];
  /** 预检拦下的原因：hr-rejected（HR 已拒绝/不合适）或 job-offline（职位已失效）。 */
  blockedReason?: "hr-rejected" | "job-offline";
  /** 聊天最后一条消息（HR 拒绝时用来给用户看依据）。 */
  lastText?: string;
};

type PlanSkip = { row: UiRow; reason: string; tokens?: string[]; keptNum?: number };
type PlanDiscard = { row: UiRow; keepNum: number };
type Plan = { sendable: UiRow[]; discarded: PlanDiscard[]; skipped: PlanSkip[] };

type ProbeHit = {
  hrKey: string;
  hrName: string;
  lastText: string;
  lastFrom: string;
  rejected: boolean;
  offline: boolean;
};

/** 身份探测的结果状态：探测器整体失败（超时/扩展没响应）与各站扫描失败分开记，弹窗据此提示原因。 */
type ProbeDiag = {
  failed: boolean;
  error: string;
  platformErrors: Record<string, string>;
  platformCounts: Record<string, number>;
};

const EMPTY_PROBE_DIAG: ProbeDiag = { failed: false, error: "", platformErrors: {}, platformCounts: {} };

/** 识别进度聚合结果（summarizeAutoProbeProgress 的返回结构）：逐站动作清单与当前进行中的站。 */
type ProbePlatformView = {
  platform: string;
  status: "wait" | "active" | "done" | "failed";
  step: string;
  extra: Record<string, unknown>;
  steps: { code: string; status: "done" | "active" | "wait" | "fail" | "skip"; extra: Record<string, unknown> }[];
};
type ProbeSummary = {
  percent: number;
  completed: number;
  total: number;
  prep: { total: number; done: number; status: "done" | "active" };
  platforms: ProbePlatformView[];
  current: ProbePlatformView | null;
};

const stringRecord = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object") return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string" && val) out[k] = val;
  }
  return out;
};

const numberRecord = (v: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (!v || typeof v !== "object") return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
  }
  return out;
};

/** 向扩展探一次招聘者身份；不抛异常，失败写进 diag（failed=整体失败，platformErrors=各站失败原因）。 */
async function probeRecruiters(baseRows: UiRow[]): Promise<{ map: Map<number, ProbeHit>; diag: ProbeDiag }> {
  const map = new Map<number, ProbeHit>();
  const diag: ProbeDiag = { failed: false, error: "", platformErrors: {}, platformCounts: {} };
  const probeRows = baseRows
    .filter((r) => SITE_IDS.has(r.platform) && r.url && jobIdFromPostingUrl(r.url))
    .map((r) => ({ num: r.num, platform: r.platform, jobId: jobIdFromPostingUrl(r.url) as string, url: r.url }));
  if (!probeRows.length) return { map, diag };
  try {
    const res = await extRequest({ type: "followup-hr-probe", rows: probeRows }, PROBE_TIMEOUT_MS);
    if (res.ok === true && Array.isArray(res.probe)) {
      diag.platformErrors = stringRecord(res.platformErrors);
      diag.platformCounts = numberRecord(res.platformCounts);
      for (const p of res.probe as {
        num?: number;
        hrKey?: string;
        hrName?: string;
        lastText?: string;
        lastFrom?: string;
        rejected?: boolean;
        offline?: boolean;
      }[]) {
        if (typeof p?.num !== "number") continue;
        const lastText = typeof p.lastText === "string" ? p.lastText : "";
        const lastFrom = typeof p.lastFrom === "string" ? p.lastFrom : "";
        map.set(p.num, {
          hrKey: typeof p.hrKey === "string" ? p.hrKey : "",
          hrName: typeof p.hrName === "string" ? p.hrName : "",
          lastText,
          lastFrom,
          rejected: p.rejected === true || (lastFrom === "hr" && isHrRejectionText(lastText)),
          offline: p.offline === true,
        });
      }
    } else {
      diag.failed = true;
      diag.error = typeof res.error === "string" ? res.error : "";
    }
  } catch {
    diag.failed = true;
    diag.error = "ext-bridge-timeout";
  }
  return { map, diag };
}

/** 把探测结果并回基础行；没有命中的行保持 hrKey 为空（回落到同公司只发一条）。 */
function applyProbeResult(baseRows: UiRow[], map: Map<number, ProbeHit>): UiRow[] {
  return baseRows.map((r) => {
    const hit = map.get(r.num);
    if (!hit) return { ...r, hrKey: "", hrName: "", blockedReason: undefined };
    const blockedReason = hit.rejected ? "hr-rejected" : hit.offline ? "job-offline" : undefined;
    return {
      ...r,
      hrKey: hit.hrKey,
      hrName: hit.hrName,
      lastText: hit.lastText,
      blockedReason,
    } as UiRow;
  });
}

type ProgressItem = {
  row: UiRow;
  /** 所属批次下标（从 0 开始）；按 splitIntoBatches 顺序切批 */
  batch: number;
  status: "queued" | "sending" | "sent" | "uncertain" | "failed" | "stopped";
  reasonCode?: string;
  reasonText?: string;
  detail?: string;
  /** job-unavailable 后自动改状态的结果：marked=已标职位已失效，failed=改状态失败需手动处理 */
  expiredMark?: "marked" | "failed";
};

type RunState = {
  items: ProgressItem[];
  totalBatches: number;
  /** 批间等待：上一批已发完，正在自动开始下一批（显示提示用）；不在批间时 null */
  boundary: { from: number; to: number } | null;
  discarded: PlanDiscard[];
  skipped: { row: UiRow; reasonText: string }[];
  /** 已完成发送的实测耗时（秒），用于预计剩余时间；没发过时按默认值估算。 */
  sendDurations: number[];
  paused: boolean;
  stopped: boolean;
  finished: boolean;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 把该行 tracker 状态改成指定状态；失败不重试，进度窗提示手动处理。 */
async function markRowStatus(num: number, status: string, note: string): Promise<boolean> {
  try {
    const res = await fetch("/api/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ n: String(num), status, note }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** job-unavailable → 把这行 tracker 状态改成 Expired（职位已失效）；失败不重试，进度窗提示手动处理。 */
async function markJobExpired(num: number): Promise<boolean> {
  try {
    const res = await fetch("/api/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ n: String(num), status: JOB_UNAVAILABLE_STATUS, note: JOB_UNAVAILABLE_STATUS_NOTE }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 职位名称：有职位链接时新标签打开职位页（与「同一 HR」分组里的职位链接同一套样式）。 */
function JobTitleLink({ row, className }: { row: UiRow; className?: string }) {
  const { t } = useI18n();
  if (!row.url) return <span className={className}>{row.role}</span>;
  return (
    <a
      href={row.url}
      target="_blank"
      rel="noopener noreferrer"
      title={t("followups.batch.auto.jobAria")}
      className={cn("text-brand-text underline decoration-dotted underline-offset-2 hover:decoration-solid", className)}
    >
      {row.role}
      <ExternalLink className="ml-0.5 inline size-3 align-[-1px]" aria-hidden />
    </a>
  );
}

export function BatchAutoDialog({
  entries,
  onClose,
  onChanged,
}: {
  entries: CadenceEntry[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<"preparing" | "preview" | "sending">("preparing");
  const [rows, setRows] = useState<UiRow[]>([]);
  const [config, setConfig] = useState<BatchConfig>({ ...BATCH_FOLLOWUP_DEFAULTS });
  const [keepByHr, setKeepByHr] = useState<Record<string, number>>({});
  const [discardByHr, setDiscardByHr] = useState<Record<string, boolean>>({});
  const [probeDiag, setProbeDiag] = useState<ProbeDiag>(EMPTY_PROBE_DIAG);
  const [probeRetrying, setProbeRetrying] = useState(false);
  const [, force] = useReducer((x: number) => x + 1, 0);
  const runRef = useRef<RunState | null>(null);
  const aliveRef = useRef(true);
  // 话术/行信息准备好、但还没并探测结果的基础行：点「重新识别」时只重跑探测，不用重新取话术
  const baseRowsRef = useRef<UiRow[]>([]);

  // 识别招聘者身份的逐步进度：准备话术 + 三站各动作（打开页面 → 等待列表 → 展开全部 → 读取 → 猎聘逐条核对）
  const probePlatforms = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries) {
      const url = entry.postingUrl ?? "";
      const platform = platformKeyFor(url || null);
      if (SITE_IDS.has(platform) && jobIdFromPostingUrl(url)) set.add(platform);
    }
    return AUTO_PROBE_ORDER.filter((p: string) => set.has(p));
  }, [entries]);
  const [probeProg, setProbeProg] = useState(() =>
    initAutoProbeProgress(probePlatforms, { prepTotal: entries.length }),
  );
  const probeSum = summarizeAutoProbeProgress(probeProg) as ProbeSummary;
  const probingRef = useRef(false);

  // 扩展扫描时逐动作推 followup-progress（background.js → web-bridge.js → 这里）
  useEffect(() => {
    return onExtEvent((event, data) => {
      if (event !== "followup-progress" || !probingRef.current) return;
      if (!data || typeof data !== "object") return;
      setProbeProg((prev) => applyAutoProbeProgress(prev, data));
    });
  }, []);

  // ---- 进度区文案助手（准备屏动作清单 / 预演页重新识别的紧凑进度共用） ----
  const probeStepLabel = (platform: string, code: string) => t(`followups.batch.auto.probeStep.${platform}.${code}`);
  const probeFailReason = (reason?: string) => {
    if (reason === "no-sessions") return t("followups.batch.auto.probeFailReason.noSessions");
    if (reason === "drawer-unavailable") return t("followups.batch.auto.probeFailReason.drawer");
    if (reason === "liepin-timeout") return t("followups.batch.auto.probeFailReason.liepinTimeout");
    return t("followups.batch.auto.probeFailReason.other");
  };
  /** 动作右侧的小字：打开方式（复用/新建）、等到的条数、已加载条数、逐条核对进度、失败原因。 */
  const probeStepExtra = (
    platform: string,
    code: string,
    status: string,
    extra: Record<string, unknown> | undefined,
  ) => {
    if (!extra) return "";
    if (status === "fail") return probeFailReason(typeof extra.reason === "string" ? extra.reason : "");
    if (code === "opening" && typeof extra.detail === "string" && extra.detail) {
      return t(extra.detail === "reuse" ? "followups.batch.auto.probeExtra.reuse" : "followups.batch.auto.probeExtra.newTab");
    }
    if (code === "matching" && typeof extra.sessionsTotal === "number") {
      return t("followups.batch.auto.probeExtra.ratio", {
        done: Number(extra.sessionsDone) || 0,
        total: extra.sessionsTotal,
      });
    }
    if (code === "expanding" && typeof extra.count === "number") {
      return t("followups.batch.auto.probeExtra.loaded", { n: extra.count });
    }
    if ((code === "waiting" || code === "reading") && typeof extra.count === "number") {
      return t("followups.batch.auto.probeExtra.items", { n: extra.count });
    }
    return "";
  };
  /** 当前正在做的那句话：准备话术 → 某站 · 某动作（带上这个动作自己的进度）。 */
  const probeCurrentText = (sum: ProbeSummary) => {
    if (!sum) return t("followups.batch.auto.probing");
    if (sum.prep && sum.prep.status === "active") return t("followups.batch.auto.probePrepping");
    const cur = sum.current;
    if (!cur) return t("followups.batch.auto.probing");
    const label = platformLabelFor(cur.platform, cur.platform);
    const stepText = probeStepLabel(cur.platform, cur.step);
    const extra = probeStepExtra(cur.platform, cur.step, cur.status, cur.extra);
    return `${label} · ${stepText}${extra ? `（${extra}）` : ""}…`;
  };
  /** 重新识别时提示条里的每站一句话：已完成 / 进行中+当前动作进度 / 没扫到 / 等待中。 */
  const probeCompactState = (p: ProbePlatformView) => {
    if (p.status === "done") return t("followups.batch.auto.probeStatus.done");
    if (p.status === "failed") return t("followups.batch.auto.probeStatus.failed");
    if (p.status === "active") {
      const stepText = probeStepLabel(p.platform, p.step);
      const extra = probeStepExtra(p.platform, p.step, p.status, p.extra);
      return extra ? `${stepText} ${extra}` : stepText;
    }
    return t("followups.batch.auto.probeStatus.wait");
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (runRef.current) runRef.current.stopped = true;
    };
  }, []);

  // 准备：配置 + 话术 + HR 身份，三件事并行；失败都不阻塞（配置回落默认、探测失败按认不出 HR 处理）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let cfg: BatchConfig = { ...BATCH_FOLLOWUP_DEFAULTS };
      try {
        const r = await fetch("/api/followups/batch-config");
        if (r.ok) {
          const j = (await r.json()) as { config?: unknown };
          cfg = normalizeBatchConfig(j?.config);
        }
      } catch {
        /* 配置读不到用默认 */
      }

      let scriptsDone = 0;
      const prepped = await Promise.all(
        entries.map(async (entry) => {
          let message = "";
          let missing: string[] = [];
          try {
            const r = await fetch(`/api/followups/scripts?num=${entry.num}`);
            const j = (await r.json().catch(() => null)) as { available?: boolean; scripts?: unknown[] } | null;
            if (j?.available && Array.isArray(j.scripts)) {
              const scripts = j.scripts as { lines?: { text?: string }[] }[];
              const idx = suggestScriptIndex(j.scripts as never[], entry);
              const script = idx >= 0 ? scripts[idx] : null;
              message = toSingleLine((script?.lines ?? []).map((l) => l.text ?? "").join("\n"));
              missing = placeholderTokens(message);
            }
          } catch {
            /* 取不到话术 → 下面按缺话术跳过 */
          }
          if (!message) missing = ["{话术}"];
          const url = entry.postingUrl ?? "";
          const platform = platformKeyFor(url || null);
          const row = {
            entry,
            num: entry.num,
            company: entry.company,
            role: entry.role,
            score: entry.score || "—",
            days: entry.daysSinceApplication,
            platform,
            url,
            hrKey: "",
            hrName: "",
            message,
            missing,
          } as UiRow;
          // 每取到一条话术，进度区的「准备回复话术」计数 +1
          scriptsDone += 1;
          if (!cancelled) setProbeProg((prev) => setAutoProbePrep(prev, scriptsDone));
          return row;
        }),
      );

      if (cancelled) return;
      baseRowsRef.current = prepped;
      // 只有探测期间才接收扩展进度事件，避免把检查聊天记录等其它扫描的进度混进来
      probingRef.current = true;
      let probeResult: { map: Map<number, ProbeHit>; diag: ProbeDiag };
      try {
        probeResult = await probeRecruiters(prepped);
      } finally {
        probingRef.current = false;
      }
      const { map: probeMap, diag } = probeResult;
      if (cancelled) return;
      const withHr = applyProbeResult(prepped, probeMap);
      const grouped = groupByHr(withHr);
      const keep: Record<string, number> = {};
      const disc: Record<string, boolean> = {};
      for (const g of grouped.groups) {
        keep[g.key] = g.rows[0].num;
        disc[g.key] = true;
      }
      setConfig(cfg);
      setProbeDiag(diag);
      setRows(withHr);
      setKeepByHr(keep);
      setDiscardByHr(disc);
      setPhase("preview");
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hrGroups = useMemo(() => {
    const grouped = groupByHr(rows);
    return grouped.groups.map((g) => ({ ...g, rows: g.rows as UiRow[] }));
  }, [rows]);

  const plan = useMemo<Plan>(() => {
    const capable = rows.filter((r) => SITE_IDS.has(r.platform) && r.url && jobIdFromPostingUrl(r.url));
    const incapable: PlanSkip[] = rows
      .filter((r) => !(SITE_IDS.has(r.platform) && r.url && jobIdFromPostingUrl(r.url)))
      .map((row) => ({ row, reason: "unsupported" }));
    const manualMissing: Record<number, string[]> = {};
    const blocked: Record<number, string> = {};
    for (const r of rows) {
      if (r.missing.length) manualMissing[r.num] = r.missing;
      if (r.blockedReason) blocked[r.num] = r.blockedReason;
    }
    const base = buildBatchPlan(capable, {
      keepByHr,
      discardRestByHr: discardByHr,
      manualMissing,
      blocked,
    });
    return {
      sendable: base.sendable as UiRow[],
      discarded: base.discarded as PlanDiscard[],
      skipped: [...(base.skipped as PlanSkip[]), ...incapable],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, keepByHr, discardByHr]);

  // 全部可发送行按单批上限顺序切批：预演窗按批分组，发送时一批结束自动接下一批
  const batches = useMemo(
    () => splitIntoBatches(plan.sendable, config.maxPerBatch) as UiRow[][],
    [plan.sendable, config.maxPerBatch],
  );

  /** 只重跑招聘者身份探测（不再重新取话术），成功后重建同一 HR 分组与跳过原因。 */
  const retryProbe = async () => {
    if (probeRetrying) return;
    const base = baseRowsRef.current;
    if (!base.length) return;
    setProbeRetrying(true);
    // 重试不再经历准备话术：从 0 重新显示三站动作的进度
    setProbeProg(initAutoProbeProgress(probePlatforms, { prepTotal: 0 }));
    probingRef.current = true;
    try {
      const { map, diag } = await probeRecruiters(base);
      if (!aliveRef.current) return;
      const withHr = applyProbeResult(base, map);
      const grouped = groupByHr(withHr);
      const keep: Record<string, number> = {};
      const disc: Record<string, boolean> = {};
      for (const g of grouped.groups) {
        keep[g.key] = g.rows[0].num;
        disc[g.key] = true;
      }
      setProbeDiag(diag);
      setRows(withHr);
      setKeepByHr(keep);
      setDiscardByHr(disc);
    } finally {
      probingRef.current = false;
      if (aliveRef.current) setProbeRetrying(false);
    }
  };

  /** 同公司重复被跳过的原因：探测整体失败 / 该行所在平台没扫到 / 正常情况说明同公司哪条会发。 */
  const unknownHrSkipText = (s: PlanSkip) => {
    const row = s.row;
    if (probeDiag.failed) {
      return t("followups.batch.auto.skip.sameCompanyProbeTimeout");
    }
    if (probeDiag.platformErrors[row.platform]) {
      return t("followups.batch.auto.skip.sameCompanyProbeFailed", {
        platform: platformLabelFor(row.platform, row.platform),
      });
    }
    const company = String(row.company || "").trim();
    const keeper = company ? plan.sendable.find((r) => String(r.company || "").trim() === company) : null;
    return keeper
      ? t("followups.batch.auto.skip.sameCompanyKept", { num: keeper.num })
      : t("followups.batch.auto.skip.sameCompanyUnknownHr");
  };

  const skipReasonText = (s: PlanSkip) => {
    switch (s.reason) {
      case "manual-placeholder":
        return t("followups.batch.auto.skip.manual", { tokens: (s.tokens ?? []).join(" ") });
      case "hr-kept-other":
        return t("followups.batch.auto.skip.hrKeptOther");
      case "same-company-unknown-hr":
        return unknownHrSkipText(s);
      case "hr-rejected":
        return t("followups.batch.auto.skip.hrRejected");
      case "job-offline":
        return t("followups.batch.auto.skip.jobOffline");
      case "unsupported":
        return t("followups.batch.auto.skip.unsupported");
      default:
        return s.reason;
    }
  };

  const reasonTextFor = (code?: string) =>
    t(code && REASON_CODES.includes(code) ? `followups.autoReason.${code}` : "followups.autoReason.unknown");

  const startSend = async () => {
    if (!plan.sendable.length || runRef.current) return;
    const run: RunState = {
      items: batches.flatMap((batchRows, batchIndex) =>
        batchRows.map((row) => ({ row, batch: batchIndex, status: "queued" as const })),
      ),
      totalBatches: batches.length,
      boundary: null,
      discarded: [],
      skipped: plan.skipped.map((s) => ({ row: s.row, reasonText: skipReasonText(s) })),
      sendDurations: [],
      paused: false,
      stopped: false,
      finished: false,
    };
    runRef.current = run;
    setPhase("sending");
    force();

    // 0) 预检拦下的行：HR 已拒绝/不合适 → 已拒绝；职位已失效 → 职位已失效。
    //    状态写回失败也不发送（计划里已经排除），进度窗里保留跳过原因。
    for (const s of plan.skipped) {
      if (!aliveRef.current) {
        run.stopped = true;
        break;
      }
      if (s.reason === "hr-rejected") {
        await markRowStatus(s.row.num, HR_REJECTED_STATUS, HR_REJECTED_STATUS_NOTE);
      } else if (s.reason === "job-offline") {
        await markRowStatus(s.row.num, JOB_UNAVAILABLE_STATUS, JOB_UNAVAILABLE_STATUS_NOTE);
      }
    }

    // 1) 同一 HR 其余行标「已放弃」（真实写 /api/status，status-log 留痕）
    for (const d of plan.discarded) {
      if (!aliveRef.current) {
        run.stopped = true;
        break;
      }
      try {
        const res = await fetch("/api/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ n: String(d.row.num), status: "Discarded", note: buildSameHrDiscardNote(d.keepNum) }),
        });
        if (res.ok) run.discarded.push(d);
        else run.skipped.push({ row: d.row, reasonText: t("followups.batch.auto.skip.discardFailed") });
      } catch {
        run.skipped.push({ row: d.row, reasonText: t("followups.batch.auto.skip.discardFailed") });
      }
      force();
    }

    // 2) 逐条发送：一次一条，成功 / 不确定都回填记录；失败不重试
    for (let i = 0; i < run.items.length; i++) {
      const item = run.items[i];
      while (run.paused && !run.stopped) await sleep(250);
      if (run.stopped || !aliveRef.current) break;
      item.status = "sending";
      force();

      let res: Record<string, unknown>;
      const sendStartedAt = Date.now();
      try {
        res = await extRequest({ type: "followup-send", url: item.row.url, text: item.row.message }, SEND_TIMEOUT_MS);
      } catch {
        res = { ok: false, error: "ext-bridge-timeout" };
      }
      run.sendDurations.push((Date.now() - sendStartedAt) / 1000);
      const status = typeof res.status === "string" ? res.status : "";
      const sent = res.ok === true && status === "sent";
      const uncertain = status === "uncertain";
      if (sent || uncertain) {
        const contact = typeof res.contact === "string" ? res.contact : "";
        let logged = false;
        try {
          const lr = await fetch("/api/followups/log", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              appNum: item.row.num,
              company: item.row.company,
              role: item.row.role,
              date: localISODate(),
              channel: "Platform",
              contact,
              notes: item.row.message,
            }),
          });
          logged = lr.ok;
        } catch {
          logged = false;
        }
        if (logged) {
          item.status = sent ? "sent" : "uncertain";
          if (uncertain) item.reasonText = t("followups.batch.progress.reasonUnverified");
        } else {
          item.status = "uncertain";
          item.reasonText = t("followups.batch.progress.logFailed");
        }
      } else {
        item.status = "failed";
        const code = typeof res.reason === "string" ? res.reason : typeof res.error === "string" ? res.error : "";
        item.reasonCode = code;
        item.detail = typeof res.detail === "string" ? res.detail : undefined;
        // 岗位已下线/停招：职位页已被站点弹回别处，这条没必要再留在跟进列表里，
        // 直接标成「职位已失效」（扩展侧同时会把浏览器切回 career-ops 页面）。
        if (code === "job-unavailable") {
          item.expiredMark = await markJobExpired(item.row.num) ? "marked" : "failed";
          if (item.expiredMark === "marked") onChanged();
        } else if (code === "chat-rejected") {
          // 聊天窗口里已经明确出现 HR 拒绝/不合适（预检没扫到，例如会话不在列表首屏）：
          // 直接改「已拒绝」，避免下一批再被选进来。
          await markRowStatus(item.row.num, HR_REJECTED_STATUS, HR_REJECTED_STATUS_NOTE);
          onChanged();
        }
      }
      force();

      // 一条发完后的等待：下一批若属于新的一批，显示「正在自动开始第 N 批」提示，
      // 沿用同一条随机间隔，到点直接开始下一条，不弹窗、不等用户确认。
      const nextItem = run.items.slice(i + 1).find((x) => x.status === "queued");
      if (nextItem && !run.stopped) {
        if (nextItem.batch !== item.batch) {
          run.boundary = { from: item.batch + 1, to: nextItem.batch + 1 };
          force();
        }
        const min = config.intervalMinSeconds;
        const max = Math.max(min, config.intervalMaxSeconds);
        const waitMs = (min + Math.random() * (max - min)) * 1000;
        const until = Date.now() + waitMs;
        while (Date.now() < until && !run.stopped && aliveRef.current) await sleep(250);
        if (run.boundary) {
          run.boundary = null;
          force();
        }
      }
    }

    for (const it of run.items) if (it.status === "queued") it.status = "stopped";
    run.boundary = null;
    run.finished = true;
    force();
    onChanged();
  };

  const togglePause = () => {
    const run = runRef.current;
    if (!run || run.finished) return;
    run.paused = !run.paused;
    force();
  };

  const stopSend = () => {
    const run = runRef.current;
    if (!run || run.finished) return;
    run.stopped = true;
    run.paused = false;
    force();
  };

  const sendingLocked = phase === "sending" && !!runRef.current && !runRef.current.finished;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !sendingLocked) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, sendingLocked]);

  // 运行中每秒刷新一次：进度窗的「预计 X 结束 / 预计还需」随当前时间走，不至于停在上一张卡片完成时。
  useEffect(() => {
    if (phase !== "sending") return;
    const id = window.setInterval(() => {
      const current = runRef.current;
      if (current && !current.finished && !current.paused) force();
    }, 1000);
    return () => window.clearInterval(id);
  }, [phase]);

  const backdropClose = () => {
    if (!sendingLocked) onClose();
  };

  const wrapClass =
    "fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4";
  const modalClass =
    "hide-scrollbar max-h-[calc(100dvh-2rem)] w-full max-w-2xl overflow-y-auto rounded-2xl border border-border bg-surface p-5 shadow-xl";

  if (phase === "preparing") {
    return (
      <div className={wrapClass} onMouseDown={(e) => e.target === e.currentTarget && backdropClose()}>
        <div role="dialog" aria-modal="true" aria-label={t("followups.batch.auto.title")} className={modalClass}>
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="font-display text-lg">{t("followups.batch.auto.title")}</h2>
              <p className="mt-0.5 text-sm text-muted">{t("followups.batch.selected", { n: entries.length })}</p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t("followups.close")}
              className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-hover">
            <div
              className="h-full rounded-full bg-brand transition-[width] duration-200"
              style={{ width: `${probeSum.percent}%` }}
            />
          </div>
          <div className="mt-2 flex items-center gap-2 text-xs text-muted">
            <Loader2 className="size-3.5 shrink-0 animate-spin" />
            <span>{probeCurrentText(probeSum)}</span>
            <span className="ml-auto whitespace-nowrap tabular-nums text-faint">
              {probeSum.completed} / {probeSum.total}
            </span>
          </div>

          {probeSum.prep.total > 0 && (
            <div className="mt-3 flex items-center gap-1.5 px-0.5 text-xs">
              {probeSum.prep.status === "done" ? (
                <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Loader2 className="size-3.5 shrink-0 animate-spin text-brand-text" />
              )}
              <span className={probeSum.prep.status === "done" ? "text-muted" : "font-medium text-foreground"}>
                {t("followups.batch.auto.probeStep.prep")}
              </span>
              <span className="ml-auto text-[11px] tabular-nums text-faint">
                {probeSum.prep.done} / {probeSum.prep.total}
              </span>
            </div>
          )}

          {probeSum.platforms.map(
            (p: ProbePlatformView) => {
              const skippedCount = p.steps.filter((s) => s.status === "skip").length;
              return (
                <div
                  key={p.platform}
                  className={cn(
                    "mt-2 rounded-[10px] border px-3 py-2",
                    p.status === "active"
                      ? "border-brand bg-brand-soft"
                      : p.status === "failed"
                        ? "border-amber-500/35 bg-surface"
                        : "border-border bg-surface",
                  )}
                >
                  <div className="flex items-center gap-2 text-[13px] font-semibold leading-tight">
                    <span>{platformLabelFor(p.platform, p.platform)}</span>
                    <span
                      className={cn(
                        "ml-auto whitespace-nowrap rounded-full px-2 py-px text-[11px] font-medium",
                        p.status === "done" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                        p.status === "active" && "bg-surface font-semibold text-brand-text",
                        p.status === "wait" && "border border-border bg-surface text-faint",
                        p.status === "failed" && "bg-amber-500/10 text-amber-700 dark:text-amber-300",
                      )}
                    >
                      {t(
                        p.status === "active"
                          ? "followups.batch.auto.probeStatus.now"
                          : p.status === "done"
                            ? "followups.batch.auto.probeStatus.done"
                            : p.status === "failed"
                              ? "followups.batch.auto.probeStatus.failed"
                              : "followups.batch.auto.probeStatus.wait",
                      )}
                    </span>
                  </div>
                  {p.steps.map((step) => {
                    if (step.status === "skip") return null;
                    const extraText = probeStepExtra(p.platform, step.code, step.status, step.extra);
                    return (
                      <div
                        key={step.code}
                        className={cn(
                          "flex items-start gap-1.5 pt-0.5 text-xs leading-[1.5]",
                          step.status === "done" && "text-muted",
                          step.status === "active" && "font-medium text-foreground",
                          step.status === "wait" && "text-faint",
                          step.status === "fail" && "font-medium text-amber-700 dark:text-amber-300",
                        )}
                      >
                        {step.status === "done" && (
                          <Check className="mt-[3px] size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        )}
                        {step.status === "active" && (
                          <Loader2 className="mt-[3px] size-3.5 shrink-0 animate-spin text-brand-text" />
                        )}
                        {step.status === "wait" && <Circle className="mt-[3px] size-3.5 shrink-0 text-faint" />}
                        {step.status === "fail" && <X className="mt-[3px] size-3.5 shrink-0" />}
                        <span className="min-w-0">{probeStepLabel(p.platform, step.code)}</span>
                        {extraText && (
                          <span
                            className={cn(
                              "ml-auto whitespace-nowrap pl-2 text-[11px] tabular-nums",
                              step.status === "active"
                                ? "font-medium text-brand-text"
                                : step.status === "fail"
                                  ? "text-amber-700 dark:text-amber-300"
                                  : "text-faint",
                            )}
                          >
                            {extraText}
                          </span>
                        )}
                      </div>
                    );
                  })}
                  {p.status === "failed" && skippedCount > 0 && (
                    <div className="pl-[19px] pt-0.5 text-[11px] text-faint">
                      {t("followups.batch.auto.probeSkipNote", { n: skippedCount })}
                    </div>
                  )}
                </div>
              );
            },
          )}

          <p className="mt-3 rounded-md border-l-2 border-faint bg-surface-hover px-2.5 py-1.5 text-[11px] leading-relaxed text-muted">
            {t("followups.batch.auto.probeHint")}
          </p>
        </div>
      </div>
    );
  }

  if (phase === "preview") {
    const selectedCount = rows.length;
    const subParts = [
      t("followups.batch.selected", { n: selectedCount }),
      t("followups.batch.auto.willSend", { n: plan.sendable.length }),
      ...(batches.length > 1 ? [t("followups.batch.auto.willBatch", { n: batches.length })] : []),
      ...(plan.discarded.length ? [t("followups.batch.auto.willDiscard", { n: plan.discarded.length })] : []),
      t("followups.batch.auto.willSkip", { n: plan.skipped.length }),
    ];
    // 只有探测整体失败或某站没扫到、且确实有行因此认不出 HR 时才出提示条；全识别到时完全不显示
    const capableRows = rows.filter((r) => SITE_IDS.has(r.platform) && r.url && jobIdFromPostingUrl(r.url));
    const affectedPlatforms = Array.from(new Set(capableRows.map((r) => r.platform)))
      .filter((p) => probeDiag.platformErrors[p])
      .map((p) => ({ platform: p, n: capableRows.filter((r) => r.platform === p && !r.hrKey).length }))
      .filter((x) => x.n > 0);
    const showProbeNotice = probeDiag.failed || affectedPlatforms.length > 0;
    return (
      <div className={wrapClass} onMouseDown={(e) => e.target === e.currentTarget && backdropClose()}>
        <div role="dialog" aria-modal="true" aria-label={t("followups.batch.auto.title")} className={modalClass}>
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="font-display text-lg">{t("followups.batch.auto.title")}</h2>
              <p className="mt-0.5 text-sm text-muted">{subParts.join(" · ")}</p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t("followups.close")}
              className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>

          {showProbeNotice && (
            <div
              className={cn(
                "mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-lg border border-l-[3px] px-3 py-2 text-xs leading-relaxed",
                probeDiag.failed
                  ? "border-red-500/35 border-l-red-500 bg-red-500/10"
                  : "border-amber-500/35 border-l-amber-500 bg-amber-500/10",
              )}
            >
              <div className="min-w-0 flex-1">
                {probeDiag.failed ? (
                  <>
                    {t(
                      probeDiag.error === "ext-bridge-timeout"
                        ? "followups.batch.auto.probeFailedTimeout"
                        : "followups.batch.auto.probeFailed",
                    )}
                  </>
                ) : (
                  affectedPlatforms.map((x, i) => (
                    <div key={x.platform}>
                      {i > 0 && " · "}
                      <b>{platformLabelFor(x.platform, x.platform)}</b>{" "}
                      {t("followups.batch.auto.probePlatformFailed", { n: x.n })}
                    </div>
                  ))
                )}
              </div>
              <button
                type="button"
                onClick={() => void retryProbe()}
                disabled={probeRetrying}
                className="inline-flex flex-none cursor-pointer items-center gap-1 whitespace-nowrap rounded-md border border-border bg-surface-hover px-2.5 py-1 text-xs text-foreground transition hover:border-brand hover:text-brand-text disabled:pointer-events-none disabled:opacity-55"
              >
                {probeRetrying ? (
                  <>
                    <Loader2 className="size-3 animate-spin" /> {t("followups.batch.auto.probeRetrying")}
                  </>
                ) : (
                  t("followups.batch.auto.probeRetry")
                )}
              </button>
              {probeRetrying && (
                <div className="basis-full">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-hover">
                    <div
                      className="h-full rounded-full bg-brand transition-[width] duration-200"
                      style={{ width: `${probeSum.percent}%` }}
                    />
                  </div>
                  <div className="mt-1.5 flex items-center gap-2 text-muted">
                    <span className="min-w-0 truncate">{probeCurrentText(probeSum)}</span>
                    <span className="ml-auto whitespace-nowrap tabular-nums text-faint">
                      {probeSum.completed} / {probeSum.total}
                    </span>
                  </div>
                  {probeSum.platforms.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-faint">
                      {probeSum.platforms.map(
                        (p: ProbePlatformView) => (
                          <span
                            key={p.platform}
                            className={cn(
                              p.status === "done" && "text-emerald-700 dark:text-emerald-400",
                              p.status === "active" && "font-medium text-brand-text",
                              p.status === "failed" && "text-amber-700 dark:text-amber-300",
                            )}
                          >
                            {platformLabelFor(p.platform, p.platform)} {probeCompactState(p)}
                          </span>
                        ),
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {hrGroups.length > 0 && (
            <>
              <p className="mt-3 text-[11px] font-semibold text-muted">
                {t("followups.batch.auto.hrHeading", { n: hrGroups.length })}
              </p>
              {hrGroups.map((g) => {
                const keepNum = Object.prototype.hasOwnProperty.call(keepByHr, g.key) ? keepByHr[g.key] : g.rows[0].num;
                const discardRest = discardByHr[g.key] !== false;
                return (
                  <div key={g.key} className="mt-1.5 rounded-lg border border-border border-l-[3px] border-l-brand bg-surface/70 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-sm">
                      <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand-text">
                        同一 HR
                      </span>
                      <b>{g.hrName || "—"}</b>
                      <span className="flex flex-wrap items-center gap-1 text-xs text-faint">
                        · {g.company} <PlatformTag platform={g.platform} /> · {t("followups.batch.auto.hrMeta", { n: g.rows.length })}
                      </span>
                    </div>
                    {g.rows.map((r) => {
                      const on = r.num === keepNum;
                      return (
                        <label
                          key={r.num}
                          className={cn(
                            "mt-1.5 flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-sm",
                            on ? "border-brand bg-brand-soft" : "border-border bg-surface hover:bg-surface-hover",
                          )}
                        >
                          <input
                            type="radio"
                            name={`keep-${g.key}`}
                            checked={on}
                            onChange={() => setKeepByHr((prev) => ({ ...prev, [g.key]: r.num }))}
                            className="size-3.5 accent-brand"
                          />
                          <span className="min-w-0">
                            <a
                              href={r.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={t("followups.batch.auto.jobAria")}
                              className="inline-flex items-center gap-0.5 font-semibold text-brand-text underline decoration-dotted underline-offset-2 hover:decoration-solid"
                            >
                              {r.role}
                              <ExternalLink className="size-3" aria-hidden />
                            </a>{" "}
                            <span className="text-xs text-faint">
                              {t("followups.batch.auto.hrRowMeta", { num: r.num, score: r.score, days: r.days })}
                            </span>
                          </span>
                          <span className={cn("ml-auto whitespace-nowrap text-[11px]", on ? "font-medium text-brand-text" : "text-faint")}>
                            {on ? t("followups.batch.auto.keepHint") : t("followups.batch.auto.otherDiscardHint")}
                          </span>
                        </label>
                      );
                    })}
                    <label className="mt-1.5 flex cursor-pointer items-center gap-1.5 text-xs text-muted">
                      <input
                        type="checkbox"
                        checked={discardRest}
                        onChange={(e) => setDiscardByHr((prev) => ({ ...prev, [g.key]: e.target.checked }))}
                        className="size-3.5 accent-brand"
                      />
                      {t("followups.batch.auto.discardRest", { n: g.rows.length - 1 })}
                    </label>
                  </div>
                );
              })}
            </>
          )}

          {plan.skipped.length > 0 && (
            <>
              <p className="mt-3 text-[11px] font-semibold text-muted">
                {t("followups.batch.auto.skippedHeading", { n: plan.skipped.length })}
              </p>
              <div className="mt-1.5 flex flex-col gap-1.5">
                {plan.skipped.map((s) => (
                  <div
                    key={s.row.num}
                    className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm"
                  >
                    <span className="min-w-0">
                      <b>{s.row.company}</b>{" "}
                      <span className="text-faint">
                        <JobTitleLink row={s.row} /> · #{s.row.num}
                      </span>{" "}
                      <span className="text-amber-700 dark:text-amber-300">{skipReasonText(s)}</span>
                    </span>
                    <span className="ml-auto">
                      <PlatformTag platform={s.row.platform} />
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}

          <p className="mt-3 text-[11px] font-semibold text-muted">
            {batches.length > 1
              ? t("followups.batch.auto.sendHeadingBatched", { n: plan.sendable.length })
              : t("followups.batch.auto.sendHeading", { n: plan.sendable.length })}
          </p>
          {plan.sendable.length ? (
            <div className="mt-1.5 flex flex-col gap-1.5">
              {batches.map((batchRows, batchIndex) => (
                <div key={batchIndex} className="flex flex-col gap-1.5">
                  {batches.length > 1 && (
                    <div
                      className={cn(
                        "flex items-center justify-between gap-2 px-0.5",
                        batchIndex > 0 && "mt-1 border-t border-dashed border-border pt-1.5",
                      )}
                    >
                      <span className="text-xs font-semibold text-foreground">
                        {t("followups.batch.auto.batchHeading", { n: batchIndex + 1 })}
                        <span className="ml-1 font-normal text-faint">
                          {t("followups.batch.auto.batchMeta", { n: batchRows.length })}
                        </span>
                      </span>
                      <span className="whitespace-nowrap rounded-full border border-border bg-surface px-2 py-px text-[11px] text-muted">
                        {t("followups.batch.auto.batchPending")}
                      </span>
                    </div>
                  )}
                  {batchRows.map((r) => (
                    <div
                      key={r.num}
                      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm"
                    >
                      <span className="min-w-0">
                        <b>{r.company}</b>{" "}
                        <span className="text-faint">
                          <JobTitleLink row={r} /> · #{r.num}
                        </span>
                      </span>
                      <PlatformTag platform={r.platform} />
                      <details className="ml-auto text-[11px] open:ml-0 open:basis-full">
                        <summary className="cursor-pointer list-none text-brand-text [&::-webkit-details-marker]:hidden">
                          {t("followups.batch.auto.script")}
                        </summary>
                        <div className="mt-1.5 rounded-lg bg-surface-hover px-2.5 py-2 text-xs leading-relaxed text-foreground">
                          {r.message}
                        </div>
                      </details>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <div className="mt-1.5 rounded-lg border border-dashed border-border px-3 py-4 text-center text-sm text-faint">
              {t("followups.batch.auto.sendEmpty")}
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-[11px] text-faint">
              {t("followups.batch.auto.intervalFooter", {
                min: config.intervalMinSeconds,
                maxSeconds: config.intervalMaxSeconds,
                limit: config.maxPerBatch,
              })}{" "}
              {batches.length > 1 && (
                <>{t("followups.batch.auto.chainHint", { n: plan.sendable.length, k: batches.length })}{" · "}</>
              )}
              <a
                href="/config#followup"
                className="text-brand-text underline decoration-dotted underline-offset-2 hover:decoration-solid"
              >
                {t("followups.batch.auto.config")}
              </a>
            </span>
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground"
            >
              {t("followups.cancel")}
            </button>
            <button
              type="button"
              onClick={() => void startSend()}
              disabled={plan.sendable.length === 0}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:pointer-events-none disabled:opacity-45"
            >
              <Zap className="size-3.5" />
              {plan.discarded.length
                ? t("followups.batch.auto.startWithDiscard", { n: plan.sendable.length, m: plan.discarded.length })
                : t("followups.batch.auto.start", { n: plan.sendable.length })}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---------- 进度 ----------
  const run = runRef.current;
  if (!run) return null;
  const counts = { sent: 0, uncertain: 0, failed: 0, queued: 0, sending: 0, stopped: 0 };
  for (const it of run.items) counts[it.status] += 1;
  const total = run.items.length;
  const done = counts.sent + counts.uncertain + counts.failed;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const discardedCount = run.discarded.length;
  const skippedCount = run.skipped.length;
  const remaining = counts.sending + counts.queued;
  // 当前批：正在发送的那条所属批；否则第一条排队的所属批；全都结束（或已停止）时取最后一批。
  const totalBatches = Math.max(1, run.totalBatches || 1);
  const sendingItem = run.items.find((it) => it.status === "sending");
  const firstQueued = run.items.find((it) => it.status === "queued");
  const currentBatchIndex = sendingItem ? sendingItem.batch : firstQueued ? firstQueued.batch : totalBatches - 1;
  const itemsByBatch: ProgressItem[][] = Array.from({ length: totalBatches }, () => []);
  for (const it of run.items) itemsByBatch[Math.min(Math.max(it.batch, 0), totalBatches - 1)].push(it);
  const avgSendSeconds = run.sendDurations.length
    ? run.sendDurations.reduce((sum, v) => sum + v, 0) / run.sendDurations.length
    : undefined;
  const etaSeconds = remaining
    ? estimateBatchRemainingSeconds({
        remaining,
        sendAvgSeconds: avgSendSeconds,
        intervalMinSeconds: config.intervalMinSeconds,
        intervalMaxSeconds: config.intervalMaxSeconds,
      })
    : 0;
  const durationText = (totalSeconds: number) => {
    const sec = Math.max(1, Math.round(totalSeconds));
    if (sec < 60) return t("followups.batch.progress.durationSeconds", { s: sec });
    if (sec < 3600) {
      const minutes = Math.floor(sec / 60);
      const seconds = sec % 60;
      return seconds === 0
        ? t("followups.batch.progress.durationMinutes", { m: minutes })
        : t("followups.batch.progress.durationMinutesSeconds", { m: minutes, s: seconds });
    }
    const totalMinutes = Math.round(sec / 60);
    return t("followups.batch.progress.durationHoursMinutes", { h: Math.floor(totalMinutes / 60), m: totalMinutes % 60 });
  };

  const subParts = [
    t("followups.batch.progress.batchPosition", {
      current: (run.finished ? totalBatches - 1 : currentBatchIndex) + 1,
      total: totalBatches,
    }),
    t("followups.batch.progress.done", { done, total }),
    t("followups.batch.progress.sentCount", { n: counts.sent }),
    t("followups.batch.progress.uncertainCount", { n: counts.uncertain }),
    t("followups.batch.progress.failedCount", { n: counts.failed }),
    t("followups.batch.progress.skippedCount", { n: skippedCount }),
    ...(discardedCount ? [t("followups.batch.progress.discardedCount", { n: discardedCount })] : []),
  ];

  const statusOf = (it: ProgressItem) => {
    switch (it.status) {
      case "sent":
        return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-emerald-700 dark:text-emerald-400"><Check className="size-3.5" />{t("followups.batch.progress.status.sent")}</span>;
      case "uncertain":
        return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-amber-700 dark:text-amber-300">{t("followups.batch.progress.status.uncertain")}</span>;
      case "failed":
        return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-red-600 dark:text-red-400"><X className="size-3.5" />{t("followups.batch.progress.status.failed")}</span>;
      case "stopped":
        return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-faint"><Square className="size-3" />{t("followups.batch.progress.status.stopped")}</span>;
      case "sending":
        return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-brand-text"><Loader2 className="size-3.5 animate-spin" />{t("followups.batch.progress.status.sending")}</span>;
      default:
        return <span className="whitespace-nowrap text-xs text-faint">{run.paused ? t("followups.batch.progress.status.pausedQueued") : t("followups.batch.progress.status.queued")}</span>;
    }
  };

  const summaryParts: string[] = [];
  if (counts.sent) summaryParts.push(t("followups.batch.progress.summarySent", { n: counts.sent }));
  if (counts.uncertain) summaryParts.push(t("followups.batch.progress.summaryUncertain", { n: counts.uncertain }));
  if (counts.failed) summaryParts.push(t("followups.batch.progress.summaryFailed", { n: counts.failed }));
  if (counts.stopped) summaryParts.push(t("followups.batch.progress.summaryStopped", { n: counts.stopped }));
  if (discardedCount) summaryParts.push(t("followups.batch.progress.summaryDiscarded", { n: discardedCount }));

  return (
    <div className={wrapClass} onMouseDown={(e) => e.target === e.currentTarget && backdropClose()}>
      <div role="dialog" aria-modal="true" aria-label={t("followups.batch.progress.title")} className={modalClass}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="font-display text-lg">{t("followups.batch.progress.title")}</h2>
            <p className="mt-0.5 text-sm text-muted">{subParts.join(" · ")}</p>
          </div>
          {run.finished && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t("followups.close")}
              className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          )}
        </div>

        <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-hover">
          <div className="h-full rounded-full bg-brand transition-[width] duration-200" style={{ width: `${pct}%` }} />
        </div>

        {!run.finished && remaining > 0 && etaSeconds > 0 && (
          <p className="mt-2 text-xs text-muted">
            {run.paused ? (
              t("followups.batch.progress.etaPaused", { duration: durationText(etaSeconds) })
            ) : (
              <>
                {t("followups.batch.progress.etaEnd", { time: formatEtaClock(Date.now() + etaSeconds * 1000) })}
                {" · "}
                {t("followups.batch.progress.etaRemaining", { duration: durationText(etaSeconds) })}
              </>
            )}
          </p>
        )}

        {!run.finished && run.boundary && !run.paused && (
          <p className="mt-2 rounded-md border-l-2 border-brand bg-brand-soft px-2.5 py-1.5 text-xs leading-relaxed text-brand-text">
            {t("followups.batch.progress.boundaryNext", { from: run.boundary.from, to: run.boundary.to })}
          </p>
        )}
        {!run.finished && run.paused && (
          <p className="mt-2 rounded-md border-l-2 border-faint bg-surface-hover px-2.5 py-1.5 text-xs leading-relaxed text-muted">
            {t("followups.batch.progress.pausedBatch", { batch: currentBatchIndex + 1 })}
          </p>
        )}

        <div className="mt-3 flex flex-col gap-1.5">
          {itemsByBatch.map((batchItems, batchIndex) => {
            const allSettled = batchItems.every((it) => it.status !== "queued" && it.status !== "sending");
            const anyStarted = batchItems.some((it) => it.status !== "queued");
            const tagKind: "done" | "now" | "wait" = allSettled ? "done" : anyStarted ? "now" : "wait";
            return (
              <div key={batchIndex} className="flex flex-col gap-1.5">
                <div
                  className={cn(
                    "flex items-center justify-between gap-2 px-0.5",
                    totalBatches > 1 && batchIndex > 0 && "mt-1 border-t border-dashed border-border pt-1.5",
                  )}
                >
                  <span className="text-xs font-semibold text-foreground">
                    {t("followups.batch.auto.batchHeading", { n: batchIndex + 1 })}
                    <span className="ml-1 font-normal text-faint">
                      {t("followups.batch.auto.batchMeta", { n: batchItems.length })}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "whitespace-nowrap rounded-full px-2 py-px text-[11px]",
                      tagKind === "done" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                      tagKind === "now" && "bg-brand-soft font-semibold text-brand-text",
                      tagKind === "wait" && "border border-border bg-surface text-faint",
                    )}
                  >
                    {t(`followups.batch.progress.batchTag.${tagKind}`)}
                  </span>
                </div>
                {batchItems.map((it) => (
                  <div key={it.row.num} className="flex items-start justify-between gap-3 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm">
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <b>{it.row.company}</b>
                        <span className="text-faint">
                          <JobTitleLink row={it.row} /> · #{it.row.num}
                        </span>
                        <PlatformTag platform={it.row.platform} />
                      </span>
                      {it.status === "sent" && (
                        <span className="mt-0.5 block text-[11px] text-faint">{t("followups.batch.progress.sentNote")}</span>
                      )}
                      {(it.status === "uncertain" || it.status === "failed") && (
                        <span className="mt-0.5 block text-[11px] text-faint">
                          {it.status === "uncertain" ? it.reasonText : reasonTextFor(it.reasonCode)}
                          {it.expiredMark === "marked" && (
                            <> · {t("followups.batch.progress.expiredMarked")}</>
                          )}
                          {it.expiredMark === "failed" && (
                            <> · {t("followups.batch.progress.expiredMarkFailed")}</>
                          )}
                          {!it.expiredMark && (
                            <>
                              {" "}
                              <a
                                href={it.row.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-brand-text underline decoration-dotted underline-offset-2"
                              >
                                {t("followups.batch.progress.openChat")}
                              </a>
                            </>
                          )}
                        </span>
                      )}
                      {it.status === "failed" && it.detail && it.detail !== it.reasonCode && (
                        <span className="mt-0.5 block break-words font-mono text-[11px] text-faint">{it.detail}</span>
                      )}
                    </span>
                    {statusOf(it)}
                  </div>
                ))}
              </div>
            );
          })}
        </div>

        {discardedCount > 0 && (
          <>
            <p className="mt-3 text-[11px] font-semibold text-muted">
              {t("followups.batch.progress.discardedHeading", { n: discardedCount })}
            </p>
            <div className="mt-1.5 flex flex-col gap-1.5">
              {run.discarded.map((d) => (
                <div key={d.row.num} className="flex items-start justify-between gap-3 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm">
                  <span className="min-w-0">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <b>{d.row.company}</b>
                      <span className="text-faint">
                        <JobTitleLink row={d.row} /> · #{d.row.num}
                      </span>
                      <PlatformTag platform={d.row.platform} />
                    </span>
                    <span className="mt-0.5 block text-[11px] text-faint">{t("followups.batch.progress.discardNote")}</span>
                  </span>
                  <span className="whitespace-nowrap text-xs text-faint">{t("followups.batch.progress.discardedTag")}</span>
                </div>
              ))}
            </div>
          </>
        )}

        {skippedCount > 0 && (
          <>
            <p className="mt-3 text-[11px] font-semibold text-muted">
              {t("followups.batch.auto.skippedHeading", { n: skippedCount })}
            </p>
            <div className="mt-1.5 flex flex-col gap-1.5">
              {run.skipped.map((s) => (
                <div key={s.row.num} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm">
                  <span className="min-w-0">
                    <b>{s.row.company}</b>{" "}
                    <span className="text-faint">
                      <JobTitleLink row={s.row} /> · #{s.row.num}
                    </span>{" "}
                    <span className="text-amber-700 dark:text-amber-300">{s.reasonText}</span>
                  </span>
                  <span className="whitespace-nowrap text-xs text-faint">{t("followups.batch.progress.skippedTag")}</span>
                </div>
              ))}
            </div>
          </>
        )}

        {run.finished && (
          <div className="mt-3 rounded-lg border border-border bg-surface-hover px-2.5 py-2 text-xs leading-relaxed text-muted">
            {t("followups.batch.progress.summaryPrefix", { batches: totalBatches })}
            {summaryParts.join(t("followups.batch.progress.listSep"))}
            {t("followups.batch.progress.summaryTail", { n: skippedCount })}
          </div>
        )}

        <p className="mt-3 text-[11px] leading-relaxed text-faint">
          {run.finished ? "" : run.paused ? t("followups.batch.progress.hintPaused") : t("followups.batch.progress.hintRunning")}
        </p>

        <div className="mt-3 flex items-center justify-end gap-2">
          {run.finished ? (
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200"
            >
              {t("followups.batch.progress.finishing")}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={togglePause}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
              >
                {run.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                {run.paused ? t("followups.batch.progress.resume") : t("followups.batch.progress.pause")}
              </button>
              <button
                type="button"
                onClick={stopSend}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-muted transition hover:text-foreground"
              >
                <Square className="size-3.5" />
                {t("followups.batch.progress.stop")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
