// Tests for the report-side closing detector.
//
// The web evaluation path (single /api/run and /api/batch-evaluate) runs this on
// the freshly written report to auto-set the tracker row to Expired when the
// posting turned out to be closed. The detector must stay free of false
// positives: many healthy reports quote the closed wording while denying it
// ("未出现「已下线/已关闭/停止招聘」"), so only the structured fields and the
// Legitimacy header count — never the report body.
//
// Run:  node --test tests/lib/report-liveness.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { detectClosedPosting } from "../../src/lib/report-liveness.mjs";

function buildReport({
  legitimacy = "Suspicious",
  discardReasons = [],
  hardStops = [],
  nextAction = "",
  body = "",
} = {}) {
  const list = (items) => (items.length ? `\n${items.map((i) => `  - ${i}`).join("\n")}` : " []");
  return [
    "# Evaluation: Acme — 软件工程师",
    "",
    "**Date:** 2026-12-28",
    `**Legitimacy:** ${legitimacy}`,
    "**Verification:** unconfirmed (batch mode)",
    "",
    "## Machine Summary",
    "",
    "```yaml",
    'company: "Acme"',
    'role: "软件工程师"',
    'final_decision: "Skip"',
    `hard_stops:${list(hardStops)}`,
    `next_action: ${JSON.stringify(nextAction)}`,
    `discard_reasons:${list(discardReasons)}`,
    "```",
    "",
    body,
    "",
  ].join("\n");
}

test("detectClosedPosting: discard_reasons closure tokens mark the report closed", () => {
  for (const token of ["position_closed", "posting_closed", "expired_posting", '"job_closed"', "Position_Closed"]) {
    const res = detectClosedPosting(buildReport({ discardReasons: [token, "salary_too_low"] }));
    assert.equal(res.closed, true, `expected ${token} to be detected`);
    assert.match(res.evidence, /discard_reasons/);
  }
});

test("detectClosedPosting: inline flow-style discard_reasons are supported", () => {
  const md = buildReport().replace("discard_reasons: []", "discard_reasons: [salary_too_low, posting_closed]");
  assert.equal(detectClosedPosting(md).closed, true);
});

test("detectClosedPosting: hard_stops closure wording marks the report closed", () => {
  const cases = [
    "页面显示「职位已关闭」",
    "页面两处标注「职位已关闭」，链接已失效",
    "页面标注「岗位已失效」",
    "该职位已停止招聘",
    "已暂停招聘",
    "posting closed (职位已关闭)",
    "job is no longer available",
  ];
  for (const stop of cases) {
    const res = detectClosedPosting(buildReport({ hardStops: [stop] }));
    assert.equal(res.closed, true, `expected hard_stop ${JSON.stringify(stop)} to be detected`);
    assert.match(res.evidence, /hard_stops/);
  }
});

test("detectClosedPosting: Legitimacy header expiry wording marks the report closed", () => {
  for (const legit of [
    "Suspicious（已过期：页面两处标注「职位已关闭」）",
    "Suspicious（已过期/职位已关闭）",
    "疑似虚假/已过期 (Suspicious)",
    "Suspicious（已过期）",
  ]) {
    const res = detectClosedPosting(buildReport({ legitimacy: legit }));
    assert.equal(res.closed, true, `expected Legitimacy ${JSON.stringify(legit)} to be detected`);
    assert.match(res.evidence, /Legitimacy/);
  }
});

test("detectClosedPosting: an ordinary report with other hard stops stays open", () => {
  const res = detectClosedPosting(
    buildReport({
      legitimacy: "Proceed with Caution",
      hardStops: ["薪资上限 12K 低于候选人底线 20K", "学历要求本科，候选人最高学历为大专"],
      discardReasons: ["salary_too_low", "education_requirement"],
      nextAction: "Skip — 薪资上限 12K 低于 20K 底线",
    }),
  );
  assert.equal(res.closed, false);
  assert.equal(res.evidence, "");
});

test("detectClosedPosting: negated closure wording in the body or a hard stop is not evidence", () => {
  const bodyNegated = detectClosedPosting(
    buildReport({
      legitimacy: "High Confidence",
      discardReasons: ["salary_too_low"],
      body: "| 发布新鲜度 | 页面完整可读，未出现「已下线/已关闭/停止招聘/该职位已结束」，无「关闭」迹象 |",
    }),
  );
  assert.equal(bodyNegated.closed, false, "body text must not be scanned at all");

  const hardStopNegated = detectClosedPosting(
    buildReport({
      hardStops: ["未见暂停招聘提示", "页面无已关闭/停止招聘字样"],
    }),
  );
  assert.equal(hardStopNegated.closed, false, "a negated phrase inside a hard stop is not closure evidence");
});

test("detectClosedPosting: a hypothetical mention in next_action is not closure evidence", () => {
  const res = detectClosedPosting(
    buildReport({
      discardReasons: ["salary_too_low"],
      nextAction: "如仍感兴趣先向招聘方确认是否已关闭及合同 base 能否达到 20K",
    }),
  );
  assert.equal(res.closed, false);
});

test("detectClosedPosting: tolerates empty and malformed input", () => {
  for (const input of ["", "   ", null, undefined, 42, {}, "# Evaluation\nno summary"]) {
    const res = detectClosedPosting(input);
    assert.equal(res.closed, false);
  }
});
