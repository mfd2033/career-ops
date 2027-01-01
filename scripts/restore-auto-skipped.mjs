#!/usr/bin/env node
/**
 * 恢复「按薪资自动标跳过」的存量行：把 status=SKIP 且备注含「（自动标记跳过）」的行
 * 改回 Evaluated，并清掉那条自动标记备注（段内还有 Re-eval 记录的行只改状态、保留备注）。
 *
 *   node scripts/restore-auto-skipped.mjs            # 预览（默认，不写任何东西）
 *   node scripts/restore-auto-skipped.mjs --json     # 预览，机器可读
 *   node scripts/restore-auto-skipped.mjs --apply    # 真正恢复（逐条走 set-status.mjs）
 *   node scripts/restore-auto-skipped.mjs --only 1035 --apply   # 只处理单行（试跑用）
 *
 * 只认 status 为 SKIP 的行；其它状态带同备注的行不动（只做清单提示）。
 * 写入统一走 set-status.mjs（共享锁 + status-log 留痕），不直接改 applications.md。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseApplications } from "../web/src/lib/tracker-table.mjs";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const APPS_FILE = path.join(ROOT, "data", "applications.md");
const SET_STATUS = path.join(ROOT, "set-status.mjs");

const MARK = "自动标记跳过";
const EXACT_SEGMENTS = new Set([
  "薪资低于20K（自动标记跳过）",
  "薪资上限<25K 且评分<3（自动标记跳过）",
]);

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const json = args.includes("--json");
let only = null;
{
  const i = args.indexOf("--only");
  if (i >= 0) {
    if (!/^\d+$/.test(args[i + 1] ?? "")) {
      console.error("ERROR: --only 需要数字行号");
      process.exit(1);
    }
    only = String(parseInt(args[i + 1], 10));
  }
}
const unknown = args.filter((a) => !["--apply", "--json", "--only"].includes(a) && a !== (only ?? ""));
if (unknown.length) {
  console.error(`ERROR: 未知参数 ${unknown.join(" ")}`);
  process.exit(1);
}

const apps = parseApplications(fs.readFileSync(APPS_FILE, "utf8"), ROOT);

/** 找出 notes 里标记「自动标记跳过」的段。 */
function markedSegments(notes) {
  return String(notes || "")
    .split("; ")
    .map((s) => s.trim())
    .filter((s) => s.includes(MARK));
}

const targets = [];
const otherStatus = [];
for (const a of apps) {
  const segs = markedSegments(a.notes);
  if (!segs.length) continue;
  if (a.status !== "SKIP") {
    otherStatus.push({ n: a.n, status: a.status, company: a.company, notes: a.notes });
    continue;
  }
  // 整段恰好是两种自动标记之一 → 改回 Evaluated 并清掉该段；
  // 段里还带 Re-eval 等后续文字 → 只改状态，备注保留（避免把评估记录一起删掉）
  const exact = segs.filter((s) => EXACT_SEGMENTS.has(s));
  const keep = segs.filter((s) => !EXACT_SEGMENTS.has(s));
  const clearSeg = exact.length === 1 && keep.length === 0 ? exact[0] : null;
  targets.push({
    n: a.n,
    date: a.date,
    company: a.company,
    role: a.role,
    score: a.score,
    from: a.status,
    to: "Evaluated",
    noteClear: clearSeg,
    noteKept: clearSeg ? null : keep.join("; "),
    notes: a.notes,
    notesAfter: clearSeg
      ? String(a.notes || "")
          .split("; ")
          .map((s) => s.trim())
          .filter((s) => s !== clearSeg)
          .join("; ")
      : a.notes,
  });
}

const plan = only ? targets.filter((t) => t.n === only) : targets;

if (json) {
  console.log(
    JSON.stringify(
      {
        dryRun: !apply,
        totalAutoMarked: targets.length + otherStatus.length,
        restoreCount: targets.length,
        clearNoteCount: targets.filter((t) => t.noteClear).length,
        keepNoteCount: targets.filter((t) => !t.noteClear).length,
        otherStatusCount: otherStatus.length,
        plan,
        otherStatus,
        applied: null,
      },
      null,
      2
    )
  );
  process.exit(0);
}

console.log(`总行数: ${apps.length}`);
console.log(`待恢复（SKIP + 自动标记跳过）: ${targets.length}`);
console.log(`  其中 清掉自动标记备注: ${targets.filter((t) => t.noteClear).length}`);
console.log(`  其中 备注含 Re-eval 记录（只改状态，备注保留）: ${targets.filter((t) => !t.noteClear).length}`);
console.log(`同备注但非 SKIP（不动）: ${otherStatus.length}`);
if (only) console.log(`--only 过滤后本次处理: ${plan.length}`);
console.log("─".repeat(64));
for (const t of plan.slice(0, 12)) {
  console.log(
    `#${t.n} ${t.date} ${t.company} — ${t.role} | ${t.from} → ${t.to} | 备注${t.noteClear ? `清除: ${t.noteClear}` : "保留（含 Re-eval）"}`
  );
}
if (plan.length > 12) console.log(`… 其余 ${plan.length - 12} 条`);
console.log("─".repeat(64));

if (!apply) {
  console.log("预览模式：未写入任何数据。确认后加 --apply 执行。");
  process.exit(0);
}

let ok = 0;
const failures = [];
for (const t of plan) {
  const cmdArgs = ["--row", t.n, "Evaluated", "--json"];
  if (t.noteClear) cmdArgs.push("--note-clear", t.noteClear);
  try {
    const out = execFileSync(process.execPath, [SET_STATUS, ...cmdArgs], {
      cwd: ROOT,
      encoding: "utf8",
      env: process.env,
    });
    const r = JSON.parse(out);
    if (r.error) failures.push({ n: t.n, error: r.error });
    else ok++;
  } catch (err) {
    failures.push({ n: t.n, error: String(err.message || err).slice(0, 200) });
  }
}
console.log(`已恢复: ${ok}/${plan.length}`);
if (failures.length) {
  console.log(`失败: ${failures.length}`);
  for (const f of failures) console.log(`  #${f.n} ${f.error}`);
  process.exit(1);
}
