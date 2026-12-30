// applied-date-pure.js：招聘站日期归一 + BOSS 会话时间解析。
// Run:  node --test tests/lib/applied-date-pure.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "applied-date-pure.js")).href);
const { isISODate, extractISODate, parseBossTime, earliestBossDate } = mod.default ?? mod;

const NOW = new Date(2026, 11, 30, 15, 0, 0); // 2026-12-30 周三

test("isISODate: 真实日历日才为真", () => {
  assert.equal(isISODate("2026-12-29"), true);
  assert.equal(isISODate("2026-02-30"), false);
  assert.equal(isISODate("2026-13-01"), false);
  assert.equal(isISODate("2026-1-1"), false);
});

test("extractISODate: 从带前缀的卡片文本里取日期", () => {
  assert.equal(extractISODate("2026-12-29"), "2026-12-29");
  assert.equal(extractISODate("申请于 2026-12-17"), "2026-12-17");
  assert.equal(extractISODate("2026-02-30"), null);
  assert.equal(extractISODate(""), null);
});

test("parseBossTime: 无年份月日按当年，落在未来则回退上一年", () => {
  assert.equal(parseBossTime("12-07 12:54", NOW), "2026-12-07");
  assert.equal(parseBossTime("12-30 15:00", NOW), "2026-12-30");
  // 12-31 在 12-30 看属于去年
  assert.equal(parseBossTime("12-31 09:00", NOW), "2025-12-31");
});

test("parseBossTime: 完整日期 / 相对日 / 星期 / 时间", () => {
  assert.equal(parseBossTime("2025-08-06 10:00", NOW), "2025-08-06");
  assert.equal(parseBossTime("昨天 18:20", NOW), "2026-12-29");
  assert.equal(parseBossTime("前天", NOW), "2026-12-28");
  assert.equal(parseBossTime("今天 09:10", NOW), "2026-12-30");
  assert.equal(parseBossTime("刚刚", NOW), "2026-12-30");
  assert.equal(parseBossTime("14:25", NOW), "2026-12-30");
  assert.equal(parseBossTime("星期三 11:00", NOW), "2026-12-30");
  assert.equal(parseBossTime("星期一 11:00", NOW), "2026-12-28");
  assert.equal(parseBossTime("12月7日 09:00", NOW), "2026-12-07");
  assert.equal(parseBossTime("乱七八糟", NOW), null);
});

test("earliestBossDate: 取可解析的最早日期", () => {
  assert.equal(earliestBossDate(["12-07 12:54", "12-07 14:19", "14:36"], NOW), "2026-12-07");
  assert.equal(earliestBossDate([], NOW), null);
  assert.equal(earliestBossDate(["不是时间"], NOW), null);
});
