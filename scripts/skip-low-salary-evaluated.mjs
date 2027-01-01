#!/usr/bin/env node
/**
 * 只读建议：列出「广告薪资上限偏低且评分偏低」的已评估行，供人工判断是否跳过。
 *
 *   node scripts/skip-low-salary-evaluated.mjs
 *   node scripts/skip-low-salary-evaluated.mjs --max-k 25 --max-score 3
 *   node scripts/skip-low-salary-evaluated.mjs --max-k=25 --max-score=3
 *
 * 为什么只建议、不写状态：
 * 招聘页上的薪资上限常常不准（区间只写底、打包价/总包、漏算年终），也可能在面试后
 * 与 HR 谈高。仅凭广告薪资就把状态批量写成 SKIP 太草率，因此本脚本永远不调用
 * set-status、不改 tracker：确认要跳过的行由用户自己经界面 / set-status.mjs 改。
 *
 * 判定条件：广告月薪区间上限 < --max-k（默认 25K）且 tracker 评分 < --max-score（默认 3）。
 * 薪资未披露或评分无法解析的行不列入（不猜）。仅统计 status 为 Evaluated 的行。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseApplications } from "../web/src/lib/tracker-table.mjs";
import { canonStatus } from "../web/src/lib/status-alias.mjs";
import { scoreNum } from "../web/src/lib/score-num.mjs";
import { extractAdvertisedComp, parseReportSalary } from "../web/src/lib/report-salary.mjs";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const APPS_FILE = path.join(ROOT, "data", "applications.md");

const args = process.argv.slice(2);

// 兼容 `--max-k 25` 与 `--max-k=25` 两种写法（旧版只认等号，按头部用法传参会静默回落默认值）
function flagValue(name) {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  return undefined;
}

function positiveNumber(name, fallback) {
  const raw = flagValue(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`ERROR: ${name} 需为正数，收到 "${raw}"`);
    process.exit(1);
  }
  return n;
}

// 本脚本已改为只读建议模式：显式拒绝 --apply，避免复用旧命令误以为仍在写状态
if (args.includes("--apply")) {
  console.error("ERROR: --apply 已移除。本脚本只输出「建议跳过」清单，不写任何状态；");
  console.error("       确认要跳过的行请自行走界面或 `node set-status.mjs --row <N> SKIP`。");
  process.exit(2);
}

const MAX_K = positiveNumber("--max-k", 25);
const MAX_SCORE = positiveNumber("--max-score", 3);

const apps = parseApplications(fs.readFileSync(APPS_FILE, "utf8"), ROOT);

const candidates = [];
let evaluatedTotal = 0;
let unknownSalary = 0;
let unknownScore = 0;

for (const a of apps) {
  if (canonStatus(a.status) !== "EVALUATED") continue;
  evaluatedTotal++;
  const s = scoreNum(a.score);
  if (Number.isNaN(s)) { unknownScore++; continue; }
  const linked = a.report.match(/\]\(([^)]+)\)/)?.[1];
  let salary = null;
  if (linked) {
    const p = path.resolve(ROOT, "data", linked);
    try {
      salary = parseReportSalary(extractAdvertisedComp(fs.readFileSync(p, "utf8")));
    } catch { /* report unreadable → treat as unknown */ }
  }
  const range = salary?.range;
  if (!range) { unknownSalary++; continue; }
  if (range.maxK < MAX_K && s < MAX_SCORE) {
    candidates.push({ n: a.n, company: a.company, role: a.role, score: s, maxK: range.maxK, text: salary?.text ?? "" });
  }
}

console.log(`EVALUATED 总行数: ${evaluatedTotal}`);
console.log(`评分缺失/无法解析（不列入）: ${unknownScore}`);
console.log(`薪资未知/未披露（不列入）: ${unknownSalary}`);
console.log(`建议跳过候选（上限<${MAX_K}K 且 评分<${MAX_SCORE}）: ${candidates.length}`);
console.log("─".repeat(60));
for (const c of candidates) {
  console.log(`#${c.n}  ${c.company} — ${c.role}  | 评分 ${c.score}  | 上限 ${c.maxK}K  | 原文: ${c.text}`);
}
console.log("─".repeat(60));
console.log("仅建议，未写入任何状态。广告薪资可能不准或可谈薪，请人工核实后再决定是否跳过。");
