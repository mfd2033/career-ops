// 岗位职责关键词提取 / 职位描述模糊匹配的纯函数单测。
// Run:  node --test tests/lib/jd-match.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractDutyKeywords, scoreJdMatch, searchQueryForSource, normalizeMatchText } from "../../src/lib/jd-match.mjs";

const DUTIES =
  "负责软件项目的整体规划、进度与交付管理，把控范围、成本与风险；协调跨部门团队与外部供应商，推动需求落地；熟悉敏捷开发与 PMP 项目管理方法。";

test("extractDutyKeywords: 从一段岗位职责里提取中文短语与英文技术词", () => {
  const kws = extractDutyKeywords(DUTIES);
  for (const want of ["软件项目", "整体规划", "进度", "交付管理", "跨部门", "外部供应商", "需求落地", "敏捷开发", "PMP"]) {
    assert.ok(kws.includes(want), `缺少关键词「${want}」，实际：${kws.join("、")}`);
  }
  assert.ok(kws.every((k) => k.length >= 2), "不保留单字噪声");
  assert.ok(!kws.includes("负责"), "引导动词不进入关键词");
  for (const generic of ["团队", "方法"]) assert.ok(!kws.includes(generic), `泛化尾词不应单独成为关键词：${generic}`);
});

test("extractDutyKeywords: 去除重复、全角转半角、空白分隔多个候选", () => {
  const kws = extractDutyKeywords("ＰＭＰ认证与 SQL 优化；SQL 优化");
  assert.equal(kws.filter((k) => k.toLowerCase() === "sql").length, 1, "同词只保留一次");
  assert.ok(kws.includes("PMP"));
  assert.ok(kws.includes("SQL"));
  assert.deepEqual(extractDutyKeywords("软件项目经理 技术经理"), ["软件项目经理", "技术经理"]);
});

test("extractDutyKeywords: 英文停用词被过滤，C++/C# 与带符号技术词保留", () => {
  const kws = extractDutyKeywords("the role requires C++ and SQL with team work");
  assert.ok(!kws.includes("the"));
  assert.ok(!kws.includes("and"));
  assert.ok(kws.includes("C++"));
  assert.ok(kws.includes("SQL"));
});

test("extractDutyKeywords: max 限制数量且优先保留技术词与长短语", () => {
  const kws = extractDutyKeywords(DUTIES, { max: 3 });
  assert.equal(kws.length, 3);
  assert.ok(kws.some((k) => k === "PMP"), "技术词优先保留");
  assert.ok(kws.every((k) => k.length >= 4 || k === "PMP"), "长短语优先于两字短词");
});

test("extractDutyKeywords: 空文本返回空数组，提不出词时退回整段作为唯一关键词", () => {
  assert.deepEqual(extractDutyKeywords(""), []);
  assert.deepEqual(extractDutyKeywords("   "), []);
  assert.deepEqual(extractDutyKeywords(undefined), []);
  assert.deepEqual(extractDutyKeywords("的的的"), ["的的的"]);
});

test("scoreJdMatch: 按命中比例打分，大小写/空白不影响命中", () => {
  const kws = ["软件项目", "PMP", "交付管理", "外部供应商"];
  const hit = scoreJdMatch("负责软件项目\n的整体交付管理，拥有 pmp 认证", kws);
  assert.deepEqual(hit.matched, ["软件项目", "PMP", "交付管理"]);
  assert.equal(hit.matchedCount, 3);
  assert.equal(hit.total, 4);
  assert.equal(hit.score, 75);
});

test("scoreJdMatch: 全不命中/空 JD/空关键词表都是 0 分", () => {
  assert.deepEqual(scoreJdMatch("行政前台岗位", ["软件项目", "PMP"]).matched, []);
  assert.equal(scoreJdMatch("行政前台岗位", ["软件项目", "PMP"]).score, 0);
  assert.equal(scoreJdMatch("", ["软件项目"]).score, 0);
  assert.deepEqual(scoreJdMatch("负责软件项目", []), { matched: [], matchedCount: 0, total: 0, score: 0 });
  assert.equal(scoreJdMatch("负责软件项目", ["软件项目", "软件项目"]).total, 1, "重复关键词只计一次");
});

test("normalizeMatchText: 全角转半角、小写、去空白", () => {
  assert.equal(normalizeMatchText("ＰＭＰ\n 认证 a b"), "pmp认证ab");
});

test("searchQueryForSource: 猎聘只取首个关键词，其余平台用 OR 连接最多 4 个", () => {
  const kws = ["软件项目", "整体规划", "进度", "交付管理", "PMP"];
  assert.equal(searchQueryForSource(kws, "liepin"), "软件项目");
  assert.equal(searchQueryForSource(kws, "zhipin"), "软件项目 OR 整体规划 OR 进度 OR 交付管理");
  assert.equal(searchQueryForSource(kws, "51job", 2), "软件项目 OR 整体规划");
  assert.equal(searchQueryForSource([], "zhipin"), "");
});
