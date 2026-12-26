// 岗位职责关键词提取 / 职位描述模糊匹配的纯函数单测。
// Run:  node --test tests/lib/jd-match.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractDutyKeywords, scoreJdMatch, normalizeMatchText } from "../../src/lib/jd-match.mjs";

const DUTIES =
  "负责软件项目的整体规划、进度与交付管理，把控范围、成本与风险；协调跨部门团队与外部供应商，推动需求落地；熟悉敏捷开发与 PMP 项目管理方法。";

const PM_DUTIES = `1、负责软件项目从立项、需求评审、排期规划、研发跟进、测试验收到上线复盘的端到端管理，制定清晰的项目计划；
2、结合团队实际情况不断推进开发项目，组织每日站会、迭代规划、评审及复盘会议，持续提升研发效能；
3、打造良好团队氛围，组织技术分享、代码辅导，持续提升团队技术能力；
4、对接产品、业务方，做需求评审、工作量评估、任务拆解、排期规划，落地敏捷开发流程；
5、协调前后端开发、测试、及运维，拉通信息壁垒，高效解决跨部门协作卡点;定期向管理层汇报项目进度；
6、识别项目中的技术瓶颈、资源冲突及外部依赖风险，提前制定应对预案;严格把控需求蔓延，规范评估并管理需求变更流程；
7、设定上线质量门禁，沉淀项目管理文档、知识库与最佳实践，推动部门级研发流程标准化。`;

test("extractDutyKeywords: 从一段岗位职责里提取中文短语与英文技术词", () => {
  const kws = extractDutyKeywords(DUTIES);
  for (const want of ["软件项目", "交付管理", "成本", "风险", "跨部门", "外部供应商", "需求落地", "敏捷开发", "项目管理", "PMP"]) {
    assert.ok(kws.includes(want), `缺少关键词「${want}」，实际：${kws.join("、")}`);
  }
  assert.ok(kws.every((k) => k.length >= 2), "不保留单字噪声");
  assert.ok(!kws.includes("负责"), "引导动词不进入关键词");
});

test("extractDutyKeywords: 按职责词表最长匹配，不把固定搭配切成半截", () => {
  const kws = extractDutyKeywords(PM_DUTIES);
  for (const want of [
    "需求评审", "排期规划", "研发跟进", "测试验收", "上线复盘", "端到端", "项目计划",
    "每日站会", "迭代规划", "复盘会议", "跨部门协作", "需求变更", "质量门禁", "最佳实践",
  ]) {
    assert.ok(kws.includes(want), `缺少关键词「${want}」，实际：${kws.join("、")}`);
  }
  assert.ok(!kws.includes("端管理"), "「端到端」不能被切掉首字");
  assert.ok(!kws.some((k) => k.includes("负责")), "引导动词不混进关键词");
  assert.ok(!kws.some((k) => k.length > 8), "关键词应是短词而非整句");
});

test("extractDutyKeywords: 词表认不出的文本退回通用切分", () => {
  const kws = extractDutyKeywords("负责星际航线规划和黑洞纪念品设计");
  assert.ok(kws.length > 0);
  assert.ok(kws.some((k) => k.includes("星际航线")), `应保留通用切分出的候选，实际：${kws.join("、")}`);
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

test("scoreJdMatch: 按加权命中比例打分，大小写/空白不影响命中", () => {
  const kws = ["软件项目", "PMP", "交付管理", "外部供应商"];
  const hit = scoreJdMatch("负责软件项目\n的整体交付管理，拥有 pmp 认证", kws);
  assert.deepEqual(hit.matched, ["软件项目", "PMP", "交付管理"]);
  assert.equal(hit.matchedCount, 3);
  assert.equal(hit.total, 4);
  // 技术词 PMP 权重高于普通长词：7/9 ≈ 78，而不是 3/4 = 75
  assert.equal(hit.score, 78);
});

test("scoreJdMatch: 中文长词允许按二字切片部分命中（模糊搜索）", () => {
  const hit = scoreJdMatch("负责项目和日常事务管理", ["项目管理", "PMP"]);
  assert.deepEqual(hit.matched, ["项目管理"]);
  assert.ok(hit.score > 0 && hit.score < 50, `部分命中权重应低于精确命中，实际 ${hit.score}`);
});

test("scoreJdMatch: 全不命中/空 JD/空关键词表都是 0 分", () => {
  assert.deepEqual(scoreJdMatch("行政前台岗位", ["软件项目", "PMP"]).matched, []);
  assert.equal(scoreJdMatch("行政前台岗位", ["软件项目", "PMP"]).score, 0);
  assert.equal(scoreJdMatch("", ["软件项目"]).score, 0);
  assert.deepEqual(scoreJdMatch("负责软件项目", []), { matched: [], matchedCount: 0, total: 0, score: 0 });
  assert.equal(scoreJdMatch("负责软件项目", ["软件项目", "软件项目"]).total, 1, "重复关键词只计一次");
});

test("scoreJdMatch: 职责吻合的项目经理 JD 分数明显高于无关岗位 JD", () => {
  const kws = extractDutyKeywords(PM_DUTIES);
  const pmJd =
    "岗位职责：负责软件项目立项、需求评审、排期规划、研发跟进与上线复盘，组织每日站会与迭代规划会议；" +
    "对接业务方推动需求变更，管理跨部门协作与项目进度，识别资源冲突与外部依赖风险并制定应对预案；" +
    "沉淀项目管理文档、知识库与最佳实践。";
  const salesJd =
    "岗位职责：负责公司软件产品的客户拜访与销售推广，完成季度销售指标；维护客户关系，整理销售报表，配合市场活动。";
  const pm = scoreJdMatch(pmJd, kws);
  const sales = scoreJdMatch(salesJd, kws);
  assert.ok(pm.matchedCount >= 8, `PM JD 应命中多个关键词，实际命中：${pm.matched.join("、")}`);
  assert.ok(pm.score >= 40, `PM JD 分数应明显，实际 ${pm.score}`);
  assert.ok(pm.score > sales.score + 10, `PM JD(${pm.score}) 应高于销售 JD(${sales.score})`);
});

test("normalizeMatchText: 全角转半角、小写、去空白", () => {
  assert.equal(normalizeMatchText("ＰＭＰ\n 认证 a b"), "pmp认证ab");
});
