#!/usr/bin/env node
/**
 * 批量检查中文招聘站职位链接是否失效（BOSS/智联/猎聘），对确认失效的行可自动写 Expired。
 *
 *   node scripts/check-restored-liveness.mjs            # 检查并打印结果（不写状态）
 *   node scripts/check-restored-liveness.mjs --apply    # 检查后把 closed 行写 Expired
 *   node scripts/check-restored-liveness.mjs --limit 5  # 只检查前 N 条（试跑）
 *   node scripts/check-restored-liveness.mjs --status=Applied,Responded --list
 *       # 只按 tracker 状态选行并列清单，不访问任何站点（存活巡检，随 followup 触发）
 *   node scripts/check-restored-liveness.mjs --status=Applied,Responded [--apply]
 *       # 对 Applied/Responded 且带 URL 的行做存活巡检；closed 行经 --apply 写 Expired
 *
 * 默认检查范围：status-log 里 --day（默认今天）由 SKIP → Evaluated 的恢复行；可用 --day 指定日期。
 * --status= 模式：直接按 tracker 状态筛行（忽略 --day），与默认模式互不混用。
 * 页面读取走 bsk-extract（用户已登录的真实浏览器），逐条串行；结果逐条落盘到
 * output/liveness-check-<范围>.jsonl，可断点续跑（已检查过的行直接复用）。
 *
 * 判定：
 *   closed   页面明确显示职位已关闭/已下线/停止招聘等，或详情页跳转离开了本职位页，或猎聘页已无职位介绍
 *   active   页面含本职位 JD 内容（职位描述/职位介绍），且 URL 仍是原职位
 *   uncertain  抓取失败 / 验证墙 / 无法判定 —— 不自动改状态
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const APPS_FILE = path.join(ROOT, "data", "applications.md");
const STATUS_LOG = path.join(ROOT, "data", "status-log.tsv");
const SET_STATUS = path.join(ROOT, "set-status.mjs");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const listOnly = args.includes("--list");
const recheckUncertain = args.includes("--recheck-uncertain");
let day = localToday();
let limit = 0;
for (const a of args) {
  if (a.startsWith("--day=")) day = a.slice("--day=".length);
  else if (a.startsWith("--limit=")) limit = Number(a.slice("--limit=".length)) || 0;
}
if (args.includes("--day") || args.includes("--limit")) {
  console.error("ERROR: 用 --day=YYYY-MM-DD / --limit=N 的等号写法");
  process.exit(1);
}

function localToday() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ── 1) 选行：--status= 模式按 tracker 状态筛（存活巡检）；默认读 status-log 当天恢复行 ──
const VALID_STATES = new Set([
  "evaluated", "applied", "responded", "interview", "offer",
  "rejected", "expired", "discarded", "skip", "hired",
]);
const statusArg = args.find((a) => a.startsWith("--status="));
let statusFilter = null;
if (statusArg) {
  const wanted = statusArg.slice("--status=".length).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = wanted.filter((s) => !VALID_STATES.has(s));
  if (bad.length) {
    console.error(`ERROR: --status 含非法状态 ${bad.join(",")}（可用: ${[...VALID_STATES].join(", ")}）`);
    process.exit(1);
  }
  statusFilter = new Set(wanted);
}

const { parseApplications } = await import("../web/src/lib/tracker-table.mjs");
const apps = parseApplications(fs.readFileSync(APPS_FILE, "utf8"), ROOT);
const byNum = new Map(apps.map((a) => [a.n, a]));

let rows;
let selectionTag;
if (statusFilter) {
  rows = apps.filter((a) => statusFilter.has(String(a.status || "").trim().toLowerCase()) && a.url);
  selectionTag = `${[...statusFilter].sort().join("+")}-${day}`;
  if (!rows.length) {
    console.error(`没有找到状态 ${[...statusFilter].join(",")} 且带 URL 的 tracker 行`);
    process.exit(1);
  }
} else {
  const logLines = fs.readFileSync(STATUS_LOG, "utf8").split(/\r?\n/).filter(Boolean).slice(1);
  const rowNums = [
    ...new Set(
      logLines
        .map((l) => l.split("\t"))
        .filter((c) => c[1] === day && c[2] === "SKIP" && c[3] === "Evaluated")
        .map((c) => c[0])
    ),
  ];
  rows = rowNums.map((n) => byNum.get(n)).filter(Boolean);
  selectionTag = day;
  if (!rows.length) {
    console.error(`没有找到 ${day} 的恢复行（status-log SKIP→Evaluated）`);
    process.exit(1);
  }
}

if (listOnly) {
  console.log(`待检 ${rows.length} 条（${selectionTag}，未访问任何站点）：`);
  for (const r of rows) {
    console.log(`  #${r.n} ${r.date} ${r.company} ${r.role} — ${String(r.url).slice(0, 90)}`);
  }
  process.exit(0);
}

// ── 3) 分类规则 ─────────────────────────────────────────────────────────────
const CLOSED_RE =
  /(?:该|此)?(?:职位|岗位)(?:已关闭|已下线|已失效|已结束|已下架|不存在)|停止招聘|已停止招聘|暂停招聘|已暂停招聘|已招满|招聘已结束|您访问的页面不存在|页面(?:不小心)?走丢|该岗位已招满/;

const BOARD_RULES = {
  zhipin: { host: /zhipin\.com/i, idRe: /\/job_detail\/([^/?#]+)\.html?/i, jdRe: /职位描述|职位详情|招聘中/ },
  zhaopin: { host: /zhaopin\.com/i, idRe: /\/jobdetail\/([^/?#]+)\.html?/i, jdRe: /职位描述|职位详情/ },
  liepin: { host: /liepin\.com/i, idRe: /\/(?:job|a)\/(\d+)\.shtml/i, jdRe: /职位介绍|职位描述/ },
};

function boardOf(url) {
  for (const [k, v] of Object.entries(BOARD_RULES)) if (v.host.test(url)) return k;
  return null;
}

function stripInjected(text) {
  const s = String(text || "");
  const i = s.indexOf("career-ops");
  return (i >= 0 ? s.slice(0, i) : s).replace(/\s+/g, " ").trim();
}

function classify(row, page) {
  const originalUrl = row.url || "";
  const board = boardOf(originalUrl);
  if (!board) return { verdict: "uncertain", reason: "unsupported_board" };
  const rule = BOARD_RULES[board];
  const text = stripInjected(page?.text || "");
  const pageUrl = String(page?.url || "");
  const title = String(page?.title || "");

  // 1) 明确关闭文案
  const cm = text.match(CLOSED_RE);
  if (cm) {
    const i = text.indexOf(cm[0]);
    return {
      verdict: "closed",
      reason: `${board}_closed_text`,
      evidence: text.slice(Math.max(0, i - 40), i + cm[0].length + 40),
    };
  }

  // 2) 被站点跳离本职位页（登录/验证页除外）
  const idM = originalUrl.match(rule.idRe);
  if (idM) {
    const id = idM[1];
    const stillOnJob = pageUrl.includes(id);
    const loginWall = /passport|login|signin|verify|captcha/i.test(pageUrl);
    if (!stillOnJob && !loginWall && pageUrl) {
      return { verdict: "closed", reason: `${board}_closed_redirect`, evidence: pageUrl };
    }
  }

  // 3) 验证墙 / 风控页
  if (/安全验证|人机验证|滑动验证|拖动滑块|完成验证|账号行为异常|请完成验证/.test(text) && text.length < 600) {
    return { verdict: "uncertain", reason: "captcha_or_wall" };
  }

  // 4) 页面仍含本职位 JD
  if (rule.jdRe.test(text)) return { verdict: "active", reason: `${board}_jd_present` };

  // 5) 猎聘：失效后整页退化成推荐职位列表（没有「职位介绍」）
  if (board === "liepin" && text.length >= 400) {
    return { verdict: "closed", reason: "liepin_closed_nodata", evidence: title.slice(0, 80) };
  }

  return { verdict: "uncertain", reason: "no_jd_marker" };
}

// ── 4) 逐条抓取（串行） ─────────────────────────────────────────────────────
const outFile = path.join(ROOT, "output", `liveness-check-${selectionTag}.jsonl`);
const results = new Map();
if (fs.existsSync(outFile)) {
  for (const line of fs.readFileSync(outFile, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && r.n) results.set(String(r.n), r);
    } catch {
      /* 跳过坏行 */
    }
  }
}

const { extractWithBsk } = await import("../bsk-extract.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TIMEOUT_MS = 90_000;

const target = limit > 0 ? rows.slice(0, limit) : rows;
let checked = 0;
let reused = 0;
let failed = 0;

for (const row of target) {
  const n = String(row.n);
  const prev = results.get(n);
  if (prev && !args.includes("--force") && !(recheckUncertain && prev.verdict === "uncertain")) {
    reused++;
    continue;
  }
  checked++;
  let rec;
  try {
    const page = await Promise.race([
      extractWithBsk({ url: row.url, mode: "jd", maxChars: 8000 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("extract_timeout")), TIMEOUT_MS)),
    ]);
    const c = classify(row, page);
    rec = { n, date: day, url: row.url, company: row.company, role: row.role, title: page.title, finalUrl: page.url, ...c };
  } catch (err) {
    failed++;
    rec = { n, date: day, url: row.url, company: row.company, role: row.role, verdict: "uncertain", reason: "extract_error", error: String(err?.message || err).slice(0, 160) };
  }
  results.set(n, rec);
  fs.appendFileSync(outFile, JSON.stringify(rec) + "\n");
  const tag = rec.verdict === "closed" ? "CLOSED" : rec.verdict === "active" ? "active" : "UNKNOWN";
  console.log(`[${checked}/${target.length}] #${n} ${tag} ${rec.reason || ""} ${rec.evidence ? "| " + String(rec.evidence).slice(0, 60) : ""}`);
  await sleep(600 + Math.floor(Math.random() * 900));
}

// ── 5) 汇总 ─────────────────────────────────────────────────────────────────
const all = [...results.values()];
const closed = all.filter((r) => r.verdict === "closed");
const active = all.filter((r) => r.verdict === "active");
const uncertain = all.filter((r) => r.verdict === "uncertain");
console.log("─".repeat(60));
console.log(`已检查 ${all.length}/${rows.length}（本轮新查 ${checked}，复用 ${reused}，抓取异常 ${failed}）`);
console.log(`closed ${closed.length} | active ${active.length} | uncertain ${uncertain.length}`);
fs.writeFileSync(
  path.join(ROOT, "output", `liveness-check-${selectionTag}-summary.json`),
  JSON.stringify({ day, selection: selectionTag, total: rows.length, checked: all.length, closed: closed.length, active: active.length, uncertain: uncertain.length, closedRows: closed, uncertainRows: uncertain }, null, 2)
);
console.log(`明细: output/liveness-check-${selectionTag}.jsonl`);

if (!apply) {
  console.log("未写状态（加 --apply 把 closed 行改为 Expired）");
  process.exit(0);
}

let ok = 0;
const failures = [];
for (const r of closed) {
  const note = /_nodata$/.test(r.reason)
    ? `URL存活检查：职位页已无该职位内容，疑似已下线（${r.reason}，${day} 自动核查）`
    : `URL存活检查：页面显示职位已关闭/已失效（${r.reason}，${day} 自动核查）`;
  try {
    const out = execFileSync(process.execPath, [SET_STATUS, "--row", String(r.n), "Expired", "--note", note, "--json"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const j = JSON.parse(out);
    if (j.error) failures.push({ n: r.n, error: j.error });
    else ok++;
  } catch (e) {
    failures.push({ n: r.n, error: String(e.message || e).slice(0, 160) });
  }
}
console.log(`已写 Expired: ${ok}/${closed.length}`);
if (failures.length) {
  console.log(`写入失败: ${failures.length}`);
  for (const f of failures) console.log(`  #${f.n} ${f.error}`);
  process.exit(1);
}
