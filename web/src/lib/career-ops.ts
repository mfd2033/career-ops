import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { atomicWrite } from "@/lib/core/safe-write";
import { parseApplications } from "@/lib/tracker-table.mjs";
// One definition of the `{n}-RESERVED.md` convention, shared with
// run-cli-support.mjs — see report-files.mjs for why it lives there.
import { isReservedReportFile, reportFileIndex } from "@/lib/report-files.mjs";
// Reuse the canonical tolerant report parser (format.ts is explicitly shared
// by server + client, no fs). One definition of `**URL:**` extraction.
import { parseReport } from "@/lib/format";
// Durable inbox score map (URL → tracker score) — pure + client-importable, so
// the triage view can show already-evaluated postings after a refresh.
import { buildScoreByUrl } from "@/lib/inbox-score.mjs";
// Pending-chapter reader for pipeline.md — pure parser in .mjs (node --test
// locked), keeps the inbox from reading user scratch chapters as offers.
import { pendingSectionLines } from "@/lib/pipeline-sections.mjs";
// 收件箱薪资（ADR-0023）：note 尾段 → salaryText / salaryUnknown。纯 .mjs
// （node --test locked），解析口径复用探索页 parseSalaryText。
import { inboxSalaryFromNote } from "@/lib/inbox-salary.mjs";
// 报告薪资（ADR-0037）：tracker 行的薪资 = 该行报告 Machine Summary 的
// `advertised_comp` → 归一化月薪 K 区间。纯 .mjs（node --test locked），口径与
// 上面收件箱的采集卡片薪资**刻意分开**（ADR-0023 决议 5 的口径边界）。
import { extractAdvertisedComp, parseReportSalary } from "@/lib/report-salary.mjs";
// Eval timing summary (评估用时) — pure parser in .mjs (node --test locked),
// file read here like every other user-layer data file.
import { evalTimingSummary } from "@/lib/eval-timings.mjs";
import type { EvalTimingEntry } from "@/lib/eval-timing";
// 公司体检台账 (ADR-0025) — tolerant reader mirror of lib/log-checkup.mjs,
// keyed by tracker#; display-only, never a scoring input.
import { checkupIndex, suggestsCheckup } from "@/lib/company-checkups.mjs";
import type { CheckupEntry } from "@/lib/format";
// 收件箱关键词条（ADR-0068）：纯逻辑层（词节提取/三源词表/词典匹配/装配）全在
// inbox-keywords.mjs（node --test locked），这里只做 fs/yaml 读取与 join。
import {
  extractSectionKeywords,
  cvSkillsFromMd,
  parseSkillTokens,
  buildVocab,
  assembleRowKeywords,
} from "@/lib/inbox-keywords.mjs";
import { normalizeUrl } from "@/lib/core/url-key.mjs";
// 定制简历目标解析（findTailorTarget 纯内核，node --test 锁定）：这里只把 deps 接成
// 真实读盘，判定/取值顺序全在 tailor-target.mjs。
import { resolveTailorTarget } from "@/lib/tailor-target.mjs";

/**
 * careerOpsRoot() 的进程内记忆：一次渲染里它会被调 ~2000 次（每次 `read()`、每行
 * `resolveReportPathFor()`），而每次探测都要跑最多 8 个 `fs.existsSync`。生产壳里
 * cwd 不是仓库根（standalone 会 chdir 到 runtime 目录），得向上爬 3 层才命中，
 * 于是首页一次渲染光「找根」就烧掉 ~390ms 的同步 stat（CPU profile 实测：existsSync
 * 是首页自耗时榜首）。根在进程生命周期内不会移动，所以按 (env, cwd) 记忆即可：
 * 键变（改了 CAREER_OPS_ROOT 或 chdir）就重新探测，语义与每次现探完全一致。
 */
let careerOpsRootCache: { key: string; root: string } | null = null;

/**
 * Resolve the career-ops "home" — the directory holding the user's sibling
 * files (cv.md, data/, reports/). In production the web/ app lives inside the
 * career-ops checkout, so the home is its parent (..). Dev overrides via
 * CAREER_OPS_ROOT to read the user's real (gitignored) data from a separate
 * checkout — see web/.env.local.
 *
 * The cwd-based default must not assume where the server was started from:
 * `next dev` runs with cwd = web/ (so ".." is home), but the standalone
 * production server (web/.next/standalone/server.js) calls process.chdir() on
 * itself, making the cwd's parent web/.next — not home. So when the fast path
 * does not look like a career-ops root, probe upward until a directory that
 * actually holds the user's files (cv.md or data/applications.md) is found.
 */
export function careerOpsRoot(): string {
  const env = process.env.CAREER_OPS_ROOT?.trim();
  const key = `${env ?? ""}\u0000${process.cwd()}`;
  if (careerOpsRootCache && careerOpsRootCache.key === key) return careerOpsRootCache.root;
  const root = resolveCareerOpsRoot(env);
  careerOpsRootCache = { key, root };
  return root;
}

function resolveCareerOpsRoot(env: string | undefined): string {
  if (env) return env;
  // Fast path: dev layout (cwd = web/), where the parent already is home.
  const devHome = path.resolve(process.cwd(), "..");
  if (looksLikeHome(devHome)) return devHome;
  // Standalone layout: probe upward from the cwd, capped so a stray marker
  // far up the tree cannot hijack the root.
  let dir = path.resolve(process.cwd());
  for (let depth = 0; depth < 8; depth++) {
    if (looksLikeHome(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return devHome;
}

/** True when `dir` holds the user's files — the career-ops home marker. */
function looksLikeHome(dir: string): boolean {
  try {
    return (
      fs.existsSync(path.join(dir, "cv.md")) ||
      fs.existsSync(path.join(dir, "data", "applications.md"))
    );
  } catch {
    return false;
  }
}

/**
 * Absolute path to a core root script (e.g. doctor, verify-portals). The `.mjs`
 * is assembled here from the bare name so the literal never appears as a direct
 * `execFile`/`spawn` argument — Next's bundler statically traces such literals
 * as module imports and fails the production build otherwise.
 */
export function rootScript(nameNoExt: string): string {
  return path.join(careerOpsRoot(), `${nameNoExt}.mjs`);
}

// Feature-detect the core's `tracker.mjs delete --num` row-delete (#1200) by probing
// the local script source — older checkouts lack it, so the delete UI hides itself.
export function trackerCanDelete(): boolean {
  try {
    const src = fs.readFileSync(rootScript("tracker"), "utf8");
    return src.includes("delete") && src.includes("--num");
  } catch {
    return false;
  }
}

function read(rel: string): string | null {
  try {
    return fs.readFileSync(path.join(careerOpsRoot(), rel), "utf8");
  } catch {
    return null;
  }
}

export type InboxJob = { url: string; company: string; role: string; location?: string; compensation?: string; done: boolean; postedAt?: string; salaryText?: string; salaryUnknown?: boolean; keywords: string[] };

/** A pipeline-row segment like `posted: 2026-07-14`, `trust: 62 stale` or
 *  `note: …` — the core appends these LABELED segments after whatever
 *  positional shape a row has (3/4/5 columns), so a naive positional reader
 *  would misread them as location/compensation on short rows. Any
 *  `word:`-prefixed segment is treated as labeled (forward-compatible with
 *  labels the core hasn't invented yet). */
const LABELED_SEGMENT = /^([a-z][a-z_-]*):\s*(.*)$/i;

/** Parse data/pipeline.md — `- [ ] URL | Company | Role [| Location [| Compensation]] [| label: …]*`.
 *  Positional split for the first columns (the optional 4th `location` #1015
 *  and 5th `compensation` #1017 must NOT bleed into `role`); labeled segments
 *  (posted:/trust:/note:/…) are filtered out of positional assignment wherever
 *  they appear and surfaced when useful (posted: → postedAt). Unknown labels
 *  and further trailing columns are ignored gracefully. */
export function readInbox(): InboxJob[] {
  const md = read("data/pipeline.md");
  if (!md) return [];
  const jobs: InboxJob[] = [];
  // Section-scoped (pipeline-sections.mjs): the inbox is the Pending chapter
  // only. A whole-file checkbox scan dragged user scratch chapters (`## 非郑州`,
  // `## 暂存`) into the triage view — 49 rows on 2026-09-14, 25 already scored.
  for (const line of pendingSectionLines(md)) {
    const m = line.match(/^\s*-\s*\[([ xX])\]\s*(.+)$/);
    if (!m) continue;
    const all = m[2].split("|").map((s) => s.trim());
    const labels = new Map<string, string>();
    const parts: string[] = [];
    for (const [i, seg] of all.entries()) {
      // the URL cell can contain a colon-y value but is always position 0
      const lm = i >= 3 ? seg.match(LABELED_SEGMENT) : null;
      if (lm) labels.set(lm[1].toLowerCase(), lm[2].trim());
      else parts.push(seg);
    }
    if (parts.length < 3 || !parts[0]) continue; // need at least url | company | role
    const posted = labels.get("posted");
    // the URL cell is commonly written with Markdown auto-link angle brackets
    // (`<https://…>`); strip them so downstream URL keys match their clean
    // `**URL:**` counterparts in reports / scan rows (normalizeUrl & the exact
    // inbox-url lookup both see the raw cell). Harmless no-op on plain URLs.
    const rawUrl = parts[0].trim();
    const url = rawUrl.startsWith("<") && rawUrl.endsWith(">") ? rawUrl.slice(1, -1) : rawUrl;
    // 收件箱薪资（ADR-0023）：只认 note 尾段里确认入管写入的薪资形态；无尾段/
    // 手写 note 的行一律 salaryUnknown（放行、打标、排序沉底——「不误删」取向）。
    const salary = inboxSalaryFromNote(labels.get("note"), url);
    jobs.push({
      done: m[1].toLowerCase() === "x",
      url,
      company: parts[1],
      role: parts[2],
      location: parts[3] || undefined, // optional 4th column (#1015)
      compensation: parts[4] || undefined, // optional 5th column (#1017); 6th+ ignored
      // the row's own posting date (scan.mjs `posted:` label) — a more direct
      // freshness signal than the scan-history join, which stays as fallback
      postedAt: posted && /^\d{4}-\d{2}-\d{2}$/.test(posted) ? posted : undefined,
      salaryText: salary.salaryText,
      salaryUnknown: salary.salaryUnknown,
      // 读盘层不装配关键词（explore 快照等消费方不依赖它）；管道页在
      // pipelineSummary 里 join 词节+词典命中覆盖这个空数组（ADR-0068）。
      keywords: [],
    });
  }
  return jobs;
}

/**
 * Read data/scan-history.tsv → Map<url, first_seen(YYYY-MM-DD)>. The scanner
 * already stamps every discovered posting with the date it was first seen
 * (col 2), so we derive the inbox's freshness signal here WITHOUT touching the
 * core (see the inbox-triage build: freshness = option A, no scanner change).
 * Tolerant by construction: no file → empty map (freshness facet just hides);
 * a malformed row is skipped, never thrown (missing ≠ corrupt).
 */
export function readScanDates(): Map<string, string> {
  const tsv = read("data/scan-history.tsv");
  const dates = new Map<string, string>();
  if (!tsv) return dates;
  const lines = tsv.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || (i === 0 && line.startsWith("url\t"))) continue; // skip header
    const tab = line.indexOf("\t");
    if (tab < 1) continue;
    const url = line.slice(0, tab);
    const firstSeen = line.slice(tab + 1).split("\t")[0]?.trim();
    // keep the EARLIEST first_seen if a url recurs (it's "first" seen, after all)
    if (/^\d{4}-\d{2}-\d{2}$/.test(firstSeen) && !dates.has(url)) dates.set(url, firstSeen);
  }
  return dates;
}

/** 报告薪资的月薪 K 区间（ADR-0037）：minK/maxK 是展示用的区间，medianK 是排序值
 *  （中位值，与收件箱 ADR-0024 同口径）。 */
export type ReportSalaryRange = { minK: number; maxK: number; medianK: number };
/** 报告薪资（ADR-0037）。`range` 为 null = 字段有原文但解析不出月薪（列表显示
 *  「—」，原文仍在悬停提示里）；整个对象为 null = 连原文都没有（无报告，或字段是
 *  `null`/`~`/空）。 */
export type ReportSalary = { text: string; range: ReportSalaryRange | null };

export type Application = {
  n: string;
  date: string;
  /** Most recent re-evaluation date ("" when never re-evaluated). The Date
   *  column keeps the INITIAL evaluation date (#2808, 方向 A); this field
   *  carries the freshest `Re-eval YYYY-MM-DD` marker lifted from the notes. */
  revalDate: string;
  company: string;
  /** Intermediary channel (#1596): agency/recruiter firm, "—" for direct, "" when the tracker has no Via column. */
  via: string;
  role: string;
  /** 追踪表可选 Location 列（表头有该列时才有值，否则为空串）。 */
  location?: string;
  score: string;
  status: string;
  pdf: string;
  report: string;
  notes: string;
  /** Posting URL from the tracker's URL column, "" when the tracker has none. */
  url: string;
  /** 计划投递日（ISO 日期，如 2026-10-22），来自 tracker 的 Planned 列；缺省/空 = 未计划。
   *  看板「明日投递计划」卡片与 CLI `tracker.mjs plan` 据此筛选 Evaluated 待投；解析器（tracker-table.mjs）
   *  从共享别名表映射，写门不走 set-status.mjs。 */
  planned?: string;
  /** 评估用时 (ADR-0016): seconds of the latest eval session up to report
   *  delivery, joined from data/eval-timings.tsv by the pipeline page; null
   *  when no timing was recorded. Attached at page level, not by the parser. */
  evalDuration?: number | null;
  /** 报告头 `**Via:**` 的发帖/代招方名。仅对 Company 为 `?`（未知终端雇主）的行读取 ——
   * 那是代招方名字唯一的落点（tracker 没有 Via 列），列表页按未知雇主策略回退显示
   * （ADR-0004 D1）。同 evalDuration，页面级附加，解析器不管。 */
  reportVia?: string;
  /** 报告薪资（ADR-0037）：本行报告的 Machine Summary `advertised_comp`。同
   *  evalDuration/reportVia，页面级附加字段——解析器（tracker-table.mjs）不读报告。
   *  null/缺省 = 无可用原文，列表显示「—」。 */
  reportSalary?: ReportSalary | null;
  /** 体检分数（ADR-0064）：本行最近一次公司体检的 star，由列表页从 checkupIndex
   *  join 到行上供排序用；未体检/无台账 → null（恒沉底）。同 evalDuration，
   *  页面级附加字段，解析器不管。只喂 sort，不喂 filter/score/任何门禁。 */
  checkupStar?: number | null;
};

/**
 * Parse data/applications.md — the tracker table (source of truth).
 * The header-aware parsing lives in tracker-table.mjs, which resolves headers
 * through the SAME alias table the Node tooling uses (tracker-aliases.json,
 * exported by tracker-parse.mjs as HEADER_ALIASES) — one shared source, no
 * web-side mirror to drift (#954, PR #1598 review).
 */
export function readApplications(): Application[] {
  const md = read("data/applications.md");
  if (!md) return [];
  return parseApplications(md, careerOpsRoot());
}

/**
 * Raw data/status-log.tsv text for the weekly pace send-date resolution
 * (CO-52): set-status.mjs appends one line per real status transition with its
 * event date, which is the authoritative "actually sent on" day. Missing file
 * → null (computeWeeklyPace falls back to the row Date for every row).
 */
export function readStatusLog(): string | null {
  return read("data/status-log.tsv");
}

/**
 * 周投递节奏目标 (CO-52) —— 读 config/profile.yml 的 `pace.weekly_applications_target`。
 * 文件/键缺失或值非正 → 回退 8，与核心 stats.mjs 的 readPaceTarget() 同口径，
 * 保证 CLI 报表与 Analytics 卡片对同一个 profile 给出同一个目标线。
 */
export function readWeeklyPaceTarget(): number {
  try {
    const doc = yaml.load(read("config/profile.yml") ?? "") as
      | { pace?: { weekly_applications_target?: unknown } }
      | null;
    const v = Number(doc?.pace?.weekly_applications_target);
    return Number.isFinite(v) && v > 0 ? Math.round(v) : 8;
  } catch {
    return 8;
  }
}

/**
 * 评估模式目录（CO-51 / CO-65）—— 读 `config/profile.yml` 的 `language.modes_dir` 原值。
 * 由 `market-modes.mjs` 的 resolveMarketMode 决定实际读哪个评估模式文件；
 * 缺失 / 解析失败 / 非字符串 → null（调用方回落根版 `modes/oferta.md`）。
 */
export function readMarketModesDir(): string | null {
  try {
    const doc = yaml.load(read("config/profile.yml") ?? "") as
      | { language?: { modes_dir?: unknown } }
      | null;
    const v = doc?.language?.modes_dir;
    return typeof v === "string" && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 实际存在的模式目录 slug 列表（`modes/*` 下带 `_shared.md` 的子目录）。
 * 两个用途：① 让 resolveMarketMode 判断配置的目录真的存在；
 * ② 配置页列出可选模式（扫描磁盘，不维护第二份清单）。
 */
export function listMarketModes(): string[] {
  const dir = path.join(careerOpsRoot(), "modes");
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .filter((name) => fs.existsSync(path.join(dir, name, "_shared.md")))
      .sort();
  } catch {
    return [];
  }
}

/**
 * 评估用时 map (report number → latest eval session summary), from the user's
 * data/eval-timings.tsv — see CONTEXT.md「评估用时」and ADR-0016 for the
 * report-delivery-only scope. Missing file / empty data → {} (the UI shows "—").
 */
export function readEvalTimings(): Record<string, EvalTimingEntry> {
  return evalTimingSummary(read("data/eval-timings.tsv") ?? "");
}

/**
 * Server-side lifecycle of the user's setup — mirrors the prerequisite list that
 * doctor.mjs uses (cv.md, config/profile.yml, modes/_profile.md, portals.yml), by
 * plain file-stat (no subprocess). Drives the home branch: first-run (no CV) →
 * the CV takeover; in-between (CV but no profile) → gentle nudges; established.
 */
export type LifecyclePhase = "first-run" | "in-between" | "established";
/**
 * Server-side lifecycle, mirroring the core doctor.mjs prerequisite list with the
 * SAME existsSync semantics (the SSOT the OnboardingBanner already reads via
 * /api/doctor). The 4 user-layer prereqs: cv.md, config/profile.yml,
 * modes/_profile.md, portals.yml.
 *   - first-run  → a TRULY empty install (no cv AND no data): the CV takeover.
 *     CRITICAL back-compat (maintainer): NEVER force onboarding on a user who
 *     already has data (a full pipeline/tracker with no cv.md is valid).
 *   - in-between → has cv/data but setup incomplete: dashboard + the nudge banner.
 *   - established → all 4 prereqs present.
 * onboardingNeeded mirrors doctor.mjs: true if ANY prereq is missing → show banner.
 */
export function doctorState(): {
  phase: LifecyclePhase;
  onboardingNeeded: boolean;
  missing: string[];
  hasCv: boolean;
  hasData: boolean;
} {
  const has = (rel: string) => {
    try {
      return fs.existsSync(path.join(careerOpsRoot(), rel));
    } catch {
      return false;
    }
  };
  const prereqs: [string, string][] = [
    ["cv.md", "cv.md"],
    ["config/profile.yml", "config/profile.yml"],
    ["modes/_profile.md", "modes/_profile.md"],
    ["portals.yml", "portals.yml"],
  ];
  const missing = prereqs.filter(([rel]) => !has(rel)).map(([, label]) => label);
  const hasCv = has("cv.md");
  const hasData = readApplications().length > 0 || readInbox().some((j) => !j.done);
  const onboardingNeeded = missing.length > 0;
  const phase: LifecyclePhase = !hasCv && !hasData ? "first-run" : onboardingNeeded ? "in-between" : "established";
  return { phase, onboardingNeeded, missing, hasCv, hasData };
}

export type PipelineSummary = {
  root: string;
  rootExists: boolean;
  inbox: InboxJob[];
  applications: Application[];
  /** Durable evaluation map: normalized posting URL → tracker score string,
   *  built from reports' `**URL:**` headers. Lets the inbox triage show real
   *  scores for postings evaluated outside this browser (CLI, batch, prior
   *  sessions) instead of a false "not scored". */
  scoredUrls: Record<string, { score: string }>;
  /** 公司体检 (ADR-0025): tracker# → latest company-checkup entry. Empty
   *  ledger / missing file → {} (graceful degradation, badge simply absent).
   *  Feeds display and the checkup sort key (ADR-0064) — never filter, score,
   *  or any gate. */
  checkups: Record<string, CheckupEntry>;
};

export function pipelineSummary(): PipelineSummary {
  const root = careerOpsRoot();
  const scanDates = readScanDates();
  const applications = readApplications();
  // 一次读盘拿齐每行的报告事实（URL 头 / 报告薪资 / `?` 行的 Via，ADR-0037 决议 9）
  // —— 三者此前分别读一趟，合并后页面加载仍是「一行一读」。
  const facts = readReportFacts(applications);
  // 收件箱关键词条（ADR-0068）：词节 map 复用同一次报告读盘；词表/jds 归档
  // 另读几份小文件（portals/cv/skill-extract/keywords.yml + jds/ 目录下十余个）。
  const kwCtx = readKeywordContext();
  const keywordsByUrl = new Map<string, string[]>();
  for (const a of applications) {
    const f = facts.get(a.n);
    if (!f?.url || !f.keywords?.length) continue;
    const k = normalizeUrl(f.url);
    if (k && !keywordsByUrl.has(k)) keywordsByUrl.set(k, f.keywords);
  }
  return {
    root,
    rootExists: fs.existsSync(root),
    // join the freshness date (first_seen) onto each raw posting — the inbox's
    // triage view orders/faceted-filters on it entirely client-side.
    inbox: readInbox().map((j) => {
      const row = { ...j, postedAt: j.postedAt ?? scanDates.get(j.url) };
      // done 行不会出现在收件箱 triage 面，不浪费匹配周期（ADR-0068）。
      if (!row.done) row.keywords = inboxRowKeywords(row, kwCtx, keywordsByUrl);
      return row;
    }),
    // 每行带上报告薪资（列展示 + salary 排序）；`?`（未知雇主）行另带上报告的
    // `**Via:**` 头，让列表在 agency 策略下显示「{代招方}（代招）」而无需客户端读文件。
    applications: applications.map((a) => {
      const f = facts.get(a.n);
      return {
        ...a,
        reportSalary: f?.salary ?? null,
        ...(f && f.via !== undefined ? { reportVia: f.via } : null),
      };
    }),
    // score map 用同一次读盘取到的 `**URL:**` 头（每个 URL 首个 app 胜出）。
    scoredUrls: buildScoreByUrl(applications, (a) => facts.get(a.n)?.url),
    // 公司体检台账 (ADR-0025) — missing/empty file degrades to {} (badge absent).
    checkups: checkupIndex(read("data/company-checkups.tsv")),
  };
}

/** 一行的报告事实：一次读盘能拿到的四样（ADR-0037 决议 9 + ADR-0068 词节）。 */
export type ReportFacts = {
  /** 报告 `**URL:**` 头（仅当是 http(s) 绝对链接时存在）。 */
  url?: string;
  /** 报告薪资；无报告 / 无原文 → null。 */
  salary: ReportSalary | null;
  /** 报告 `**Via:**` 头（发帖/代招方）——**仅** `?`（未知雇主）行才取值；其它行
   *  undefined 表示「不需要」。读不到时是 ""（调用方保持 `?`）。 */
  via?: string;
  /** `## Keywords extracted` 节的词条（ADR-0068，已评估行的词节词源）；无节 → 缺省。
   *  只认这一节，报告其余正文不参与（红线）。 */
  keywords?: string[];
};

/**
 * 报告事实的进程内缓存（口径同 tracker-table.mjs 的 aliasCache）：按
 * (是否 `?` 行, 报告路径) 缓存，每次命中只跑一个 statSync，mtime+size 变了才
 * 重新读盘解析。报告正文只在评估/补写时变动，所以重复渲染（导航、预取）不再
 * 重复读 700+ 个文件——这是首页渲染里 readFileUtf8 那 ~250ms 的来源。
 * 读失败不入缓存，下一次请求会重试（缺失不等于损坏，不能让一次失败粘住）。
 */
const reportFactsCache = new Map<string, { mtimeMs: number; size: number; facts: ReportFacts }>();

/** 单个报告的事实（缓存包裹）。调用方只读返回值， NEVER 就地改。 */
function reportFactsFor(file: string, isUnknownEmployer: boolean): ReportFacts {
  const empty: ReportFacts = { salary: null, ...(isUnknownEmployer ? { via: "" } : null) };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return empty; // 报告不可读：保持空事实（pipelineSummary 的旧行为）
  }
  const key = `${isUnknownEmployer ? "?" : "-"}${file}`;
  const cached = reportFactsCache.get(key);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.facts;

  const facts: ReportFacts = { salary: null, ...(isUnknownEmployer ? { via: "" } : null) };
  try {
    const md = fs.readFileSync(file, "utf8");
    const fields = parseReport(md).fields;
    const url = fields.find((f) => f.label === "URL")?.value;
    if (url && /^https?:\/\//i.test(url)) facts.url = url;
    facts.salary = parseReportSalary(extractAdvertisedComp(md)) as ReportSalary | null;
    if (isUnknownEmployer) facts.via = fields.find((f) => f.label === "Via")?.value ?? "";
    const kws = extractSectionKeywords(md);
    if (kws.length) facts.keywords = kws;
  } catch {
    return empty; // 解析失败：不入缓存，下次重试
  }
  reportFactsCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, facts });
  return facts;
}

/**
 * 逐行读报告并把三样事实取齐（ADR-0037 决议 9）：`**URL:**` 头（喂 score map）、
 * Machine Summary 的 `advertised_comp`（报告薪资）、`?` 行的 `**Via:**`。
 *
 * 合并 NOT 是为了省事：URL 头原本单独读一趟、Via 再读一趟，薪资列若各自读一趟就是
 * 三趟全量报告读盘。这里按行只读一次，调用方各自 join。
 * 报告缺失/读失败不是错误——返回空事实（无 url、薪资 null），`?` 行的 via 退化为 ""，
 * 与合并前 `readReportVia` 的行为一致。
 * 同一份报告的事实走 reportFactsCache（只 stat 不读盘），因此重复渲染近乎零成本。
 */
export function readReportFacts(apps: Application[]): Map<string, ReportFacts> {
  const out = new Map<string, ReportFacts>();
  for (const app of apps) {
    const isUnknownEmployer = app.company.trim() === "?";
    const file = resolveReportPathFor(app);
    out.set(app.n, file ? reportFactsFor(file, isUnknownEmployer) : { salary: null, ...(isUnknownEmployer ? { via: "" } : null) });
  }
  return out;
}

/** 把报告薪资（+ `?` 行的 reportVia）join 到行上。报告详情页在 `sortKey=salary`
 *  下用它复现列表页的顺序 —— 不 join 的话每行的薪资都是 null，「下一个」会退化成
 *  与列表页完全不同的顺序（ADR-0036 的不漂移约束，ADR-0037 决议 9）。 */
export function withReportSalaries(apps: Application[]): Application[] {
  const facts = readReportFacts(apps);
  return apps.map((a) => {
    const f = facts.get(a.n);
    return {
      ...a,
      reportSalary: f?.salary ?? null,
      ...(f && f.via !== undefined ? { reportVia: f.via } : null),
    };
  });
}

/** 报告头 `**Via:**`（发帖/代招方），按需读**单行**报告（`?` 行的体检对象判定，
 *  ADR-0026 决议 6）。走 readReportFacts 而不另写一份解析，via 的语义只有一个实现；
 *  只传一行，故仍是一次读盘。读不到报告 → ""，调用方保持 `?`。 */
function readReportVia(app: Application): string {
  return readReportFacts([app]).get(app.n)?.via ?? "";
}

/**
 * 词表来源（ADR-0068 决议 2 的运行时三源 + 用户增量/抑制）：
 * 1. portals.yml `title_filter.positive`；
 * 2. cv.md Skills 节技能词；
 * 3. skill-extract.mjs 的 SKILL_TOKENS（源码文本解析，格式变更由
 *    inbox-keywords.test.mjs 的用例先红报信）；
 * 4. config/keywords.yml 的增量与 `exclude:` 抑制（可不存在）。
 *
 * 单独抽出是因为收件箱关键词条与探索页结果标签必须用同一份词表：「什么算一个
 * 关键词」只能有一个口径，否则同一条岗位在两个页面会被标成不同的词。
 */
function readVocabSources(): { vocab: string[]; exclude: string[] } {
  // 词源 1：portals.yml title_filter.positive（扫描配置里的职位词表）
  let portalsPositive: string[] = [];
  try {
    const doc = yaml.load(read("portals.yml") ?? "") as { title_filter?: { positive?: unknown } } | null;
    portalsPositive = yamlStrList(doc?.title_filter?.positive);
  } catch {
    /* portals 坏了：少一个词源，不阻塞页面 */
  }
  // 词源 2/3：cv.md Skills 节 + skill-extract.mjs 的 SKILL_TOKENS
  const cvSkills = cvSkillsFromMd(read("cv.md") ?? "");
  const skillTokens = parseSkillTokens(read("skill-extract.mjs") ?? "");
  // 用户增量层：config/keywords.yml 可不存在；坏了也只当没有增量
  let userKeywords: string[] = [];
  let exclude: string[] = [];
  const kys = read("config/keywords.yml");
  if (kys) {
    try {
      const doc = yaml.load(kys) as { keywords?: unknown; exclude?: unknown } | null;
      userKeywords = yamlStrList(doc?.keywords);
      exclude = yamlStrList(doc?.exclude);
    } catch {
      /* ignore */
    }
  }
  return { vocab: buildVocab({ portalsPositive, cvSkills, skillTokens, userKeywords }), exclude };
}

/**
 * 探索页结果标签的词典（下发给客户端做零 token 词典匹配）。
 *
 * 只给词表 + 抑制词，不带宽 jds 归档正文：探索结果都是「刚发现、还没归档」的
 * 岗位，没有可关联的归档；也不会去读报告词节（它们评估后才会出现）。
 */
export function readTagVocab(): { vocab: string[]; exclude: string[] } {
  return readVocabSources();
}

/** 关键词装配上下文（ADR-0068）：运行时三源并集词表 + 用户增量/抑制 + jds 归档正文。
 *  每个管道页请求装配一次（纯函数在 inbox-keywords.mjs，这里只负责读盘）。 */
type KeywordContext = { vocab: string[]; exclude: string[]; jdsBodies: Map<string, string> };

const yamlStrList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function readKeywordContext(): KeywordContext {
  const { vocab, exclude } = readVocabSources();
  // jds 归档关联：按 frontmatter `url:` 的归一键存正文（不重建 apify 的文件名 hash，
  // 两边归一化口径不同会漂）。正文 < 50 字的空壳归档不参匹配（防噪声）。
  const jdsBodies = new Map<string, string>();
  try {
    const dir = path.join(careerOpsRoot(), "jds");
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".md")) continue;
      try {
        const txt = fs.readFileSync(path.join(dir, f), "utf8");
        const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(txt);
        if (!m) continue;
        const fm = yaml.load(m[1]) as { url?: unknown } | null;
        if (typeof fm?.url !== "string") continue;
        const k = normalizeUrl(fm.url);
        const body = txt.slice(m[0].length);
        if (k && body.trim().length >= 50) jdsBodies.set(k, body);
      } catch {
        /* 坏归档：跳过 */
      }
    }
  } catch {
    /* 无 jds/ 目录 → 无归档 */
  }
  return { vocab, exclude, jdsBodies };
}

/** 装配一个收件箱 pending 行的最终关键词（ADR-0068 决议 1）：
 *  词节来源（已评估行）∪ 词典命中（行标题文本 + 能关联到的 jds 归档正文）。
 *  `local:jds/x.md` 行直读路径；http 行按归一 URL 查归档表。 */
function inboxRowKeywords(j: InboxJob, kwCtx: KeywordContext, keywordsByUrl: Map<string, string[]>): string[] {
  const sectionKeywords = keywordsByUrl.get(normalizeUrl(j.url)) ?? [];
  const face = [j.company, j.role, j.location].filter(Boolean).join(" ");
  let body = "";
  if (/^local:jds\/.+\.md$/i.test(j.url)) {
    body = read(j.url.slice("local:".length)) ?? "";
  } else {
    const k = normalizeUrl(j.url);
    if (k) body = kwCtx.jdsBodies.get(k) ?? "";
  }
  return assembleRowKeywords({
    sectionKeywords,
    faces: body ? [face, body] : [face],
    vocab: kwCtx.vocab,
    exclude: kwCtx.exclude,
  });
}

export type ReportData = { content: string; file: string };

/** Locate the evaluation report for an application number.
 *  The tracker row's own report link is authoritative: report FILE numbers can
 *  differ from application numbers (e.g. app #309 → reports/308-…), so
 *  resolving only by leading filename number misses those. Links are
 *  normalized relative to the tracker file's directory (see #760). Falls back
 *  to the filename scan (reports/{n}-{slug}-{date}.md, possibly zero-padded)
 *  for rows without a parseable link.
 *
 *  Both the linked lookup and the fallback scan skip `{n}-RESERVED.md`
 *  placeholder files.
 *  `reserve-report-num.mjs` writes an empty `NNN-RESERVED.md` sentinel to
 *  claim a report number before a worker has actually written the report;
 *  it's normally deleted once the real report lands (or GC'd after 4h if
 *  abandoned). But "RESERVED" sorts alphabetically before nearly every real
 *  slug (company names start with lowercase/uppercase letters after the
 *  number-dash, "R" often lands mid-alphabet or earlier), so if a sentinel
 *  outlives its report — e.g. a worker was driven directly instead of
 *  through the orchestrator that owns cleanup — `.find()` could return the
 *  empty sentinel instead of the real report, making the report body and the
 *  Apply/PDF-ready checks disappear. */
export function findReportFile(n: string): string | null {
  const target = parseInt(n, 10);
  if (Number.isNaN(target)) return null;
  const root = careerOpsRoot();
  const app = readApplications().find((a) => parseInt(a.n, 10) === target);
  const linked = app?.report.match(/\]\(([^)]+)\)/)?.[1];
  if (linked) {
    const p = path.resolve(root, "data", linked);
    // Containment: a hand-edited link must not resolve outside the project.
    if (p.endsWith(".md") && !isReservedReportFile(p) && containedRealpath(p, root)) return p;
  }
  let files: string[];
  try {
    files = fs.readdirSync(path.join(root, "reports"));
  } catch {
    return null;
  }
  const match = files.find(
    (f) => f.endsWith(".md") && !isReservedReportFile(f) && parseInt(f, 10) === target,
  );
  if (!match) return null;
  const p = path.join(root, "reports", match);
  return containedRealpath(p, root) ? p : null;
}

/** 目录 → 真实路径（进程级 memo）。
 *
 *  ADR-0098 决议 6：`fs.realpathSync()` 在 Windows 上约 0.3ms，而报告链路里它被
 *  按行调用（816 行 = 241ms）。目录的真实路径在一次进程生命周期里不会变（本仓库
 *  D:\workspace\career-ops 本身就是 F:\workspace\career-ops 的目录联接，更要记住），
 *  所以按目录 memo，只留每个候选文件自己的一次 lstat。 */
const realDirCache = new Map<string, string>();

function realDirOf(dir: string): string {
  const hit = realDirCache.get(dir);
  if (hit !== undefined) return hit;
  let real = "";
  try {
    real = fs.realpathSync(dir);
  } catch {
    real = ""; // 目录不存在——调用方按「不包含」处理，不缓存空结果以外的语义
  }
  realDirCache.set(dir, real);
  return real;
}

/** 包含性校验：文件必须落在 `root` 之内。
 *
 *  ADR-0098：原实现对每个候选文件 `realpathSync(p)` + `realpathSync(root)`（两次，
 *  816 行 = 484ms，占整条链路一半以上）。现在：
 *    • 两次 realpath 换成「目录」级 memo（同一目录只算一次）；
 *    • 文件本身只在 **lstat 说是符号链接时** 才再解一层。
 *  强度不变：名字来自 `readdir` 不含分隔符，真正的越界手段只有「目录被替换成联接」
 *  （目录真实路径不在 root 内 → 拒绝）与「文件是符号链接」（解一层再比）。 */
function containedRealpath(p: string, root: string): boolean {
  const realRoot = realDirOf(root);
  const realDir = realDirOf(path.dirname(p));
  if (!realRoot || !realDir) return false;
  if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) return false;
  try {
    // 缺失的文件照旧算「不包含」，与 realpathSync 抛错的旧行为一致。
    if (fs.lstatSync(p).isSymbolicLink()) {
      return fs.realpathSync(p).startsWith(realRoot + path.sep);
    }
    return true;
  } catch {
    return false; // missing file or unresolvable link — treat as not found
  }
}

export function readReport(n: string): ReportData | null {
  const file = findReportFile(n);
  if (!file) return null;
  try {
    return { content: fs.readFileSync(file, "utf8"), file: path.basename(file) };
  } catch {
    return null;
  }
}

export function findApplication(n: string): Application | null {
  return readApplications().find((a) => a.n === n) ?? null;
}

/** 体检对象判定（ADR-0026 决议 6）：company 非 `?` → company 本身；
 *  `?` 行（未知雇主）→ 报告 Via（招聘主体——尽调价值最高的对象）；
 *  Via 缺失 → ok:false + 稳定 reason 码（报告页按钮据此禁用并给文案，宿主范围见 ADR-0032）。 */
export function findCheckupTarget(
  n: string,
): { ok: true; company: string; source: "company" | "via" } | { ok: false; reason: "row-not-found" | "no-via" } {
  const app = findApplication(n);
  if (!app) return { ok: false, reason: "row-not-found" };
  const company = app.company.trim();
  if (company !== "?") return { ok: true, company, source: "company" };
  const via = readReportVia(app).trim();
  if (!via || via === "—") return { ok: false, reason: "no-via" };
  return { ok: true, company: via, source: "via" };
}

/** 单一类型来源：按钮组件与报告视图从这里 import，不再各自手写形状。 */
export type CheckupTargetResult = ReturnType<typeof findCheckupTarget>;

/**
 * 定制简历目标解析结果（findTailorTarget 的契约形状，与 CheckupTargetResult 对称）。
 * 显式声明而不是 ReturnType<typeof resolveTailorTarget>——纯内核是 .mjs 无类型，
 * 从它推会得 any；这里定死一份，路由与 worker 都 import 它。
 */
export type TailorTargetResult =
  | { ok: true; company: string; role: string; jdText: string; reportPath: string }
  | { ok: false; reason: "row-not-found" | "missing-jd" };

/** 按报告号命中 `jds/` 里的文本类归档（.md/.txt）绝对路径，取最近改动的一份；无则 null。
 *  与 jd-capture.mjs 的号匹配同规则（比较前缀整数，`64` 不误取 `640` 的归档），但只取
 *  能当 jdText 直读的文本格式——pdf 归档留给 CLI 侧处理，web 定制链路不二进制抽取。
 *  过 containment 校验：手放的符号链接不能把 jds/ 外的文件带进来。 */
function findJdCapturePath(n: string): string | null {
  const target = parseInt(n, 10);
  if (Number.isNaN(target)) return null;
  const root = careerOpsRoot();
  const dir = path.join(root, "jds");
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null; // 无 jds/ 目录 → 无归档
  }
  const matches = entries.filter((name) => {
    if (!name.endsWith(".md") && !name.endsWith(".txt")) return false;
    const m = /^(\d+)-/.exec(name);
    return m ? parseInt(m[1], 10) === target : false;
  });
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    try {
      return fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs;
    } catch {
      return 0;
    }
  });
  const p = path.join(dir, matches[0]);
  return containedRealpath(p, root) ? p : null;
}

/**
 * 定制简历生成目标判定（工单 generate-tailored-cv/01）：给定 tracker 编号，解析出
 * 生成链路所需 company / role / jdText / reportPath。纯判定在 tailor-target.mjs，
 * 这里只把读取依赖接成真实读盘（findApplication / findCheckupTarget / findReportFile /
 * findJdCapturePath）。整条链路的入口服务，worker 与端点都依赖它；本身不碰网络或写。
 */
export function findTailorTarget(n: string): TailorTargetResult {
  return resolveTailorTarget(n, {
    findApplication: (k) => findApplication(k),
    findCheckupTarget: (k) => findCheckupTarget(k),
    findReportFilePath: (k) => findReportFile(k),
    readTextFile: (abs) => {
      try {
        return fs.readFileSync(abs, "utf8");
      } catch {
        return null;
      }
    },
    findJdCapturePath: (k) => findJdCapturePath(k),
  }) as TailorTargetResult;
}

/** 本行的最近一次公司体检（checkupIndex 按 tracker# 索引）；无台账/无记录 → null。 */
export function readCheckupFor(n: string): CheckupEntry | null {
  const idx = checkupIndex(read("data/company-checkups.tsv")) as Record<string, CheckupEntry>;
  return idx[n] ?? null;
}

/** 把最近一次体检 star（checkupStar）join 到行上。报告详情页在 `sortKey=checkup`
 *  下用它复现列表页的顺序 —— 与 withReportSalaries 同一条不漂移约束（ADR-0064
 *  决议 8，ADR-0037 决议 9 的按排序键付费模式）；台账整份读一次建索引，不逐行读盘。 */
export function withCheckupStars(apps: Application[]): Application[] {
  const idx = checkupIndex(read("data/company-checkups.tsv")) as Record<string, CheckupEntry>;
  return apps.map((a) => ({ ...a, checkupStar: idx[a.n]?.star ?? null }));
}

/**
 * 单行「建议体检」判定（ADR-0041 决议 2 的详情页延伸）：与 readCheckupSuggestions
 * 同一口径（suggestsCheckup）。score 优先取 tracker 行值、缺失时回退报告头 Score
 * （与 ReportView 显示的分数同源），legitimacy 取报告头 —— 详情页两处 RSC 直接调用，
 * 不经列表页的懒加载 API。
 */
export function readCheckupSuggestion(id: string): boolean {
  const app = findApplication(id);
  const report = readReport(id);
  if (!app && !report) return false;
  let legitimacy: string | null = null;
  let scoreField: string | undefined;
  if (report) {
    const meta = parseReport(report.content);
    legitimacy = meta.legitimacy;
    scoreField = meta.fields.find((f) => f.label === "Score")?.value;
  }
  const scoreNum = parseFloat(app?.score || scoreField || "");
  return suggestsCheckup({
    score: Number.isFinite(scoreNum) ? scoreNum : null,
    legitimacy,
    hasCheckup: readCheckupFor(id) != null,
  });
}

/**
 * 「建议体检」候选（ADR-0041 决议 2）：逐行解析报告头的 Legitimacy + tracker 分数，
 * 用 suggestsCheckup 纯函数判定，返回 { [n]: true }。镜像 readApplicationUrls 的
 * 懒加载供给方式 —— pipeline 普通浏览不做报告头读取，这个读取只发生在已评估 tab
 * 的客户端拉取（/api/pipeline/checkup-suggest）时。台账整份读一次建索引，不逐行查。
 */
export function readCheckupSuggestions(apps: Application[]): Record<string, true> {
  const ledgerIdx = checkupIndex(read("data/company-checkups.tsv") ?? "") as Record<string, CheckupEntry>;
  const out: Record<string, true> = {};
  // ADR-0098：目录只扫一次。原实现在循环里调 resolveReportPathFor，缺链的行各扫
  // 一遍 reports/（824 个条目）——那是这条路由最大的同步成本。
  const reportIndex = reportsIndexOf();
  for (const app of apps) {
    const file = resolveReportPathFor(app, reportIndex);
    if (!file) continue;
    let legitimacy: string | null = null;
    try {
      legitimacy = parseReport(fs.readFileSync(file, "utf8")).legitimacy;
    } catch {
      continue; // 读不出的报告不产生建议 —— 宁缺毋假
    }
    const scoreNum = parseFloat(app.score);
    if (!suggestsCheckup({ score: Number.isFinite(scoreNum) ? scoreNum : null, legitimacy, hasCheckup: ledgerIdx[app.n] != null })) continue;
    out[app.n] = true;
  }
  return out;
}

/**
 * Resolve the report file path for an ALREADY-parsed Application, without the
 * `readApplications()` re-read that `findReportFile(n)` does. Same containment +
 * RESERVED-sentinel rules as `findReportFile`. Used by batch read paths that
 * loop over many applications — re-reading the tracker file per app would be
 * O(n²) FS reads (#749-class regression). Returns null if the link is missing
 * or the file can't be resolved safely.
 *
 * ADR-0098：`index` 是「一次 readdir 建好的号→文件名」索引（reportFileIndex）。
 * 不传则退回自己扫一次目录——便于单个调用，但**循环调用方必须传**，否则 816 行
 * 就是 816 次目录扫描。
 *
 * @param app - tracker 行
 * @param index - 可选的号→文件名索引
 * @returns 报告绝对路径或 null
 */
export function resolveReportPathFor(app: Application, index?: Map<number, string>): string | null {
  const root = careerOpsRoot();
  const linked = app.report.match(/\]\(([^)]+)\)/)?.[1];
  if (linked) {
    const p = path.resolve(root, "data", linked);
    if (p.endsWith(".md") && !isReservedReportFile(p) && containedRealpath(p, root)) return p;
  }
  // Fallback: look up reports/ by the leading number of the filename.
  // Mirrors findReportFile's fallback so a hand-edited or missing link still
  // resolves the right report.
  const target = parseInt(app.n, 10);
  if (Number.isNaN(target)) return null;
  let match: string | undefined;
  if (index) {
    match = index.get(target);
  } else {
    let files: string[];
    try {
      files = fs.readdirSync(path.join(root, "reports"));
    } catch {
      return null;
    }
    match = reportFileIndex(files).get(target);
  }
  if (!match) return null;
  const p = path.join(root, "reports", match);
  return containedRealpath(p, root) ? p : null;
}

/** 报告正文 → 职位 URL（无则 null）。ADR-0098：`readApplicationUrl` 的拆解版，
 *  读盘与解析分开，好让缓存层按 (mtimeMs, size) 跳过重复读取。 */
export function reportUrlFromMarkdown(md: string): string | null {
  const url = parseReport(md).fields.find((f) => f.label === "URL")?.value;
  return url && /^https?:\/\//i.test(url) ? url : null;
}

/** 异步读一份报告的职位 URL。读盘异常/无 URL 一律 null（宁缺毋假）。 */
export async function readReportUrl(file: string): Promise<string | null> {
  try {
    return reportUrlFromMarkdown(await fs.promises.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/** Read a single application's posting URL from its report's `**URL:**` header
 *  field. Returns undefined when the report is missing, has no URL field, or
 *  the URL isn't an http(s) link (the re-evaluate worker requires an absolute
 *  URL — see ReevaluateButton's `url.startsWith("http")` guard). */
export function readApplicationUrl(app: Application): string | undefined {
  const file = resolveReportPathFor(app);
  if (!file) return undefined;
  try {
    return reportUrlFromMarkdown(fs.readFileSync(file, "utf8")) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Batch read posting URLs for a set of applications → Record<n, url> covering
 * ONLY the apps whose report resolves to a real http(s) URL. Drives the batch
 * re-evaluate flow: the client fires one `kind:"evaluate"` job per entry here.
 * Tolerant by construction — a missing report or non-http URL simply drops
 * that entry from the map; the caller surfaces "N of M re-evaluatable".
 */
export function readApplicationUrls(apps: Application[]): Record<string, string> {
  const out: Record<string, string> = {};
  const reportIndex = reportsIndexOf();
  for (const app of apps) {
    const file = resolveReportPathFor(app, reportIndex);
    if (!file) continue;
    try {
      const url = reportUrlFromMarkdown(fs.readFileSync(file, "utf8"));
      if (url) out[app.n] = url;
    } catch {
      /* 读不出的报告直接跳过：批量重评只关心能重评的那部分 */
    }
  }
  return out;
}

/** `reports/` 的「号 → 文件名」索引；目录不存在/不可读 → 空索引。
 *
 *  给循环调用方共用（ADR-0098 决议 7）。只用于解析**路径**，读完仍需
 *  `containedRealpath` 把关，所以从清单拿名字不会把越界文件带进来。 */
export function reportsIndexOf(): Map<number, string> {
  try {
    return reportFileIndex(fs.readdirSync(path.join(careerOpsRoot(), "reports")));
  } catch {
    return new Map();
  }
}

/** The CANONICAL user-customization file the CLI/TUI reads. Durable facts the
 *  web assistant learns go HERE (single source of truth) inside a managed marker
 *  block — so the CLI sees them too. No web-only memory store (that would drift). */
export function profilePath(): string {
  return path.join(careerOpsRoot(), "modes", "_profile.md");
}

const NOTES_START = "<!-- co-web-notes:start -->";
const NOTES_END = "<!-- co-web-notes:end -->";

/** Read back ONLY the web-assistant managed notes from modes/_profile.md (small,
 *  focused — the agent reads the rest of the canonical files itself). Falls back
 *  to the legacy web-only memory file for back-compat. */
export function readMemory(): string {
  try {
    const md = fs.readFileSync(profilePath(), "utf8");
    const i = md.indexOf(NOTES_START);
    const j = md.indexOf(NOTES_END);
    if (i !== -1 && j !== -1 && j > i) return md.slice(i + NOTES_START.length, j).trim();
  } catch {
    /* no _profile.md yet */
  }
  try {
    return fs.readFileSync(path.join(careerOpsRoot(), ".career-ops-web", "memory.md"), "utf8").trim();
  } catch {
    return "";
  }
}

/** Append a durable fact to the canonical modes/_profile.md (creating the file +
 *  managed block if needed), PRESERVING existing user content. */
export function rememberFact(fact: string): "ok" | "deduped" | "error" {
  const f = fact.trim().replace(/\s+/g, " ").slice(0, 300);
  if (!f) return "deduped";
  const p = profilePath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    let md = "";
    try {
      md = fs.readFileSync(p, "utf8");
    } catch {
      md = "";
    }
    const i = md.indexOf(NOTES_START);
    const j = md.indexOf(NOTES_END);
    if (i !== -1 && j !== -1 && j > i) {
      if (md.slice(i, j).includes(f)) return "deduped";
      atomicWrite(p, md.slice(0, j) + `- ${f}\n` + md.slice(j));
      return "ok";
    }
    if (md.includes(f)) return "deduped";
    const section = `\n\n## Notes from the web assistant\n${NOTES_START}\n- ${f}\n${NOTES_END}\n`;
    const base = md.trim() ? md.replace(/\n*$/, "\n") : "# Profile customization\n";
    atomicWrite(p, base + section);
    return "ok";
  } catch {
    return "error";
  }
}
