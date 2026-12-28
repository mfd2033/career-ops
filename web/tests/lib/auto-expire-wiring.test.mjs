// 接线守卫：评估链路在报告落盘后对「职位已关闭/失效」自动置 Expired。
//
// 两处持久化入口（单条 /api/run、批量 /api/batch-evaluate）都必须在报告/tracker
// 落盘之后调用 expireClosedReport；prompt 与模式文档同步要求已关闭岗位写 Expired。
// 少任一环，worker 仍会把已关闭岗位按 Evaluated 落库（历史上 8 条 Applied 行的来路）。
//
// Run:  node --test tests/lib/auto-expire-wiring.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const RUN = read("../../src/app/api/run/route.ts");
const BATCH = read("../../src/app/api/batch-evaluate/route.ts");
const OFERTA = read("../../../modes/oferta.md");
const OFERTA_ZH = read("../../../modes/zh/oferta.md");

test("/api/run: 评估收尾对已关闭报告调用自动置 Expired", () => {
  assert.match(RUN, /import \{ expireClosedReport \} from "@\/lib\/closed-report-status\.mjs"/);
  assert.match(RUN, /expireClosedReport\(\{[\s\S]{0,200}reportNum: String\(num\)\.padStart\(3, "0"\)/);
});

test("/api/batch-evaluate: 合并 tracker 后对已关闭报告调用自动置 Expired", () => {
  assert.match(BATCH, /import \{ expireClosedReport \} from "@\/lib\/closed-report-status\.mjs"/);
  assert.match(BATCH, /const expireClosedReports = async \(\) => \{[\s\S]*?expireClosedReport\(/);
  const merged = BATCH.indexOf("await mergeTrackerRows();");
  const expired = BATCH.indexOf("await expireClosedReports();");
  assert.ok(merged !== -1 && expired > merged, "expireClosedReports 必须排在 mergeTrackerRows 之后");
});

test("存活门禁文档：无头 Web/批量运行对已关闭岗位仍落报告并写 Expired", () => {
  assert.match(OFERTA, /headless web\/batch runs/i);
  assert.match(OFERTA, /write `Expired` \(not `Evaluated`\)/);
  assert.match(OFERTA_ZH, /无头 Web\/批量运行/);
  assert.match(OFERTA_ZH, /写 `Expired`（不是 `Evaluated`）/);
});
