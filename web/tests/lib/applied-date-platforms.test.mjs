// 智联 / 猎聘 投递记录页日期提取 + 评估 prompt 携带真实投递日期。
// Run:  node --test tests/lib/applied-date-platforms.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const zpMod = await import(pathToFileURL(join(ROOT, "extension", "site-zhaopin.js")).href);
const lpMod = await import(pathToFileURL(join(ROOT, "extension", "site-liepin.js")).href);
const { collectAppliedDates: collectZp, scheduleCardAppliedDate } = zpMod.default ?? zpMod;
const { collectAppliedDates: collectLp, appliedRecordFromCard } = lpMod.default ?? lpMod;
const { buildPrompt } = await import("../../src/lib/run-prompts.mjs");

function zpCard({ status = "成功投递", date = "2026-12-30", href = "https://jobs.zhaopin.com/CC230223130J40988108815.htm?refcode=4034" } = {}) {
  const nodes = {
    ".ji-item-status p": { textContent: status },
    ".ji-item-status-timer span": { textContent: date },
    "a.ji-item-info-jobName": { getAttribute: (name) => (name === "href" ? href : null) },
  };
  return { querySelector: (sel) => nodes[sel] || null };
}

test("智联：只有「成功投递」卡片的日期才是投递日，且转成 tracker 的 www jobdetail URL", () => {
  const good = zpCard();
  assert.equal(scheduleCardAppliedDate(good), "2026-12-30");
  assert.deepEqual(collectZp({ querySelectorAll: () => [good] }), [
    { url: "https://www.zhaopin.com/jobdetail/CC230223130J40988108815.htm", date: "2026-12-30" },
  ]);
  const viewed = zpCard({ status: "被HR查看", date: "2026-12-28" });
  assert.equal(scheduleCardAppliedDate(viewed), null);
  assert.deepEqual(collectZp({ querySelectorAll: () => [viewed] }), []);
});

function lpCard({ status = "已投递", date = "2026-12-29 11:21", href = "https://www.liepin.com/job/1985305711.shtml?pgRef=x&d_sfrom=y" } = {}) {
  const statusBox = {
    querySelector: (sel) => {
      if (sel.includes("title--")) return { textContent: status };
      if (sel.includes("date--")) return { textContent: date };
      return null;
    },
  };
  const container = {};
  return {
    matches: () => false,
    querySelector: (sel) => {
      if (sel.includes("jobCardPcContainer")) return container;
      if (sel.includes("status-box")) return statusBox;
      if (sel.includes("liepin.com/job/")) return { getAttribute: (name) => (name === "href" ? href : null) };
      return null;
    },
  };
}

test("猎聘：只有状态为「已投递」的卡片写入投递日，已查看/反馈超时跳过；URL 去参", () => {
  const applied = lpCard();
  assert.deepEqual(appliedRecordFromCard(applied), {
    url: "https://www.liepin.com/job/1985305711.shtml",
    date: "2026-12-29",
  });
  assert.deepEqual(collectLp({ querySelectorAll: () => [applied] }), [
    { url: "https://www.liepin.com/job/1985305711.shtml", date: "2026-12-29" },
  ]);
  const viewed = lpCard({ status: "已查看" });
  assert.equal(appliedRecordFromCard(viewed), null);
  const timeout = lpCard({ status: "反馈超时" });
  assert.equal(appliedRecordFromCard(timeout), null);
  assert.deepEqual(collectLp({ querySelectorAll: () => [viewed, timeout] }), []);
});

test("buildPrompt(evaluate): 带 appliedDate 时要求 Notes 以 Applied YYYY-MM-DD; 开头；不带时无该指令", () => {
  const base = { kind: "evaluate", input: "https://www.liepin.com/job/1985305711.shtml", memory: "", today: "2026-12-30" };
  const withDate = buildPrompt({ ...base, appliedDate: "2026-12-29" });
  assert.match(withDate, /Notes \(9th\) field MUST begin with exactly "Applied 2026-12-29; "/);
  const without = buildPrompt(base);
  assert.ok(!without.includes("APPLIED DATE:"));
});
