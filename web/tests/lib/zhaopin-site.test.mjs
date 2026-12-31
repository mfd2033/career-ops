// site-zhaopin 适配对象契约测试（ADR-0006）。
//
// 覆盖 ADR 测试清单里可脱离 DOM 的部分：
//   • isDetailPath —— /jobdetail/{id}.htm 识别、列表/其他路径排除；
//   • site 对象契约形状 —— hostMatch、选择器非空、extraTrackingParams 全量
//     (refcode/srccode/preactionid)、evaluateInlineJd 声明、右栏能力声明
//     (智联是有右栏面板的两栏站,与猎聘相反,ids/extractListPaneJd/
//     currentActiveUrl 都提供;ensureRightPaneButton 保留但只做旧按钮清理,
//     右栏注入按钮已于 2026-12-31 下线);
// DOM 依赖的提取/取 URL 函数（extractDetailJd / extractPosterName /
// extractListPaneJd / cardUrl / currentActiveUrl）在真实浏览器手工验证
// (已随智联功能验证通过),node 无 jsdom 不重复测 —— 与 site-liepin 测试同口径。
//
// Run:  node --test tests/lib/zhaopin-site.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "site-zhaopin.js")).href);
// CJS 互操作: module.exports 对象即 default; 具名导出走 cjs-module-lexer 也能拿到。
const { ZHAOPIN_SITE, isDetailPath, chatPositionFromKey, extractWorkLocationFromText, extractDetailJd, jobNumberDetailUrl, zhaopinOfflineFromSession } = mod.default ?? mod;

test("isDetailPath: /jobdetail/{id}.htm is a detail page", () => {
  assert.equal(isDetailPath("/jobdetail/CC445905420J40842265001.htm"), true);
  assert.equal(isDetailPath("/jobdetail/123.htm"), true);
});

test("isDetailPath: list/search/other paths are NOT detail pages", () => {
  for (const p of [
    "/jobs",
    "/jobs?jl=489&kw=javascript",
    "/",
    "/jobdetail/",
    "/jobdetail/abc",
    "/companydetail/CZ445905420.htm",
    "",
  ]) {
    assert.equal(isDetailPath(p), false, `pathname=${JSON.stringify(p)}`);
  }
});

test("ZHAOPIN_SITE: contract shape required keys are present and non-empty", () => {
  assert.ok(ZHAOPIN_SITE, "site object must be exported");
  assert.ok(ZHAOPIN_SITE.hostMatch instanceof RegExp, "hostMatch must be a RegExp");
  assert.equal(ZHAOPIN_SITE.hostMatch.test("www.zhaopin.com"), true);
  assert.equal(ZHAOPIN_SITE.hostMatch.test("sou.zhaopin.com"), true);
  assert.equal(ZHAOPIN_SITE.hostMatch.test("x.zhaopin.com"), true);
  assert.equal(ZHAOPIN_SITE.hostMatch.test("zhipin.com"), false);
  assert.equal(ZHAOPIN_SITE.hostMatch.test("liepin.com"), false);
  assert.ok(typeof ZHAOPIN_SITE.cardSelector === "string" && ZHAOPIN_SITE.cardSelector.length > 0);
  assert.ok(typeof ZHAOPIN_SITE.linkSelector === "string" && ZHAOPIN_SITE.linkSelector.length > 0);
  assert.equal(typeof ZHAOPIN_SITE.isDetailPath, "function");
  assert.equal(typeof ZHAOPIN_SITE.cardIsList, "function");
  assert.equal(typeof ZHAOPIN_SITE.cardUrl, "function");
  assert.equal(typeof ZHAOPIN_SITE.extractDetailJd, "function");
  assert.equal(typeof ZHAOPIN_SITE.extractPosterName, "function");
});

test("ZHAOPIN_SITE: cardSelector covers all three page skeletons (search / collect / schedule)", () => {
  // 三套骨架互斥但同站：搜索 DIV.job-card、收藏 DIV.joblist-box__item、
  // 求职进展 DIV.scheduletab DIV.js-item。少认一套 = 那页整页不注入。
  assert.match(ZHAOPIN_SITE.cardSelector, /div\.job-card/);
  assert.match(ZHAOPIN_SITE.cardSelector, /div\.joblist-box__item/);
  assert.match(ZHAOPIN_SITE.cardSelector, /div\.scheduletab\s+div\.js-item/);
  assert.equal(typeof ZHAOPIN_SITE.cardActionMounts, "function");
  assert.equal(typeof ZHAOPIN_SITE.cardCompany, "function");
  assert.equal(typeof ZHAOPIN_SITE.fetchCardJd, "function");
});

test("ZHAOPIN_SITE: right-pane capabilities ARE declared (cleanup-only ensureRightPaneButton)", () => {
  // 智联搜索页是"左列表+右描述面板"两栏布局,与猎聘(无右栏,全部缺失)形成对比。
  // 右栏注入按钮已下线:ensureRightPaneButton 仅保留作旧按钮清理,ids 供 core
  // 完成回调按 id 探测(元素不存在即跳过),extractListPaneJd/currentActiveUrl 仍导出。
  assert.equal(typeof ZHAOPIN_SITE.ids, "object");
  assert.equal(typeof ZHAOPIN_SITE.ensureRightPaneButton, "function");
  assert.equal(typeof ZHAOPIN_SITE.extractListPaneJd, "function");
  assert.equal(typeof ZHAOPIN_SITE.currentActiveUrl, "function");
});

test("ZHAOPIN_SITE: evaluateInlineJd is declared (detail-page eval inlines DOM JD)", () => {
  assert.equal(ZHAOPIN_SITE.evaluateInlineJd, true);
});

test("ZHAOPIN_SITE: extraTrackingParams covers the full ADR-0006 denylist", () => {
  const PARAMS = ["refcode", "srccode", "preactionid"];
  assert.ok(Array.isArray(ZHAOPIN_SITE.extraTrackingParams));
  assert.equal(ZHAOPIN_SITE.extraTrackingParams.length, PARAMS.length,
    `expected ${PARAMS.length} entries, got ${ZHAOPIN_SITE.extraTrackingParams.length}`);
  for (const name of PARAMS) {
    assert.ok(
      ZHAOPIN_SITE.extraTrackingParams.some((re) => re.test(name)),
      `tracking param ${name} must be stripped`,
    );
  }
});

test("ZHAOPIN_SITE: fetchRestPages relay declared and degrades to empty in node (ADR-0008)", async () => {
  // 翻页采集 relay:core 以 typeof 守卫拉起;node 无 window.__careerExtCore(C=null)
  // → 回调空数组,不抛错 — 保证纯函数路径可测、浏览器路径走 sendMsg relay。
  assert.equal(typeof ZHAOPIN_SITE.fetchRestPages, "function");
  const metas = await new Promise((resolve) => ZHAOPIN_SITE.fetchRestPages(resolve));
  assert.deepEqual(metas, []);
});

test("ZHAOPIN_SITE: 聊天操作行钩子已声明（CO-69）", () => {
  assert.equal(typeof ZHAOPIN_SITE.chatMount, "function");
  assert.equal(typeof ZHAOPIN_SITE.chatKey, "function");
  assert.equal(typeof ZHAOPIN_SITE.resolveChatJob, "function");
});

test("chatPositionFromKey: 头部「查看详情」链接归一为规范职位 URL", () => {
  const key = JSON.stringify({
    href: "https://jobs.zhaopin.com/CC445905420J40842265001.htm?refcode=abc",
    company: "集好家伙(郑州)科技",
    title: "中后台产品经理",
  });
  const pos = chatPositionFromKey(key);
  assert.ok(pos);
  assert.equal(pos.url, "https://www.zhaopin.com/jobdetail/CC445905420J40842265001.htm");
  assert.equal(pos.company, "集好家伙(郑州)科技");
  assert.equal(pos.title, "中后台产品经理");
});

test("chatPositionFromKey: 头部 .html 链接同样归一为 .htm 规范 URL", () => {
  const key = JSON.stringify({
    href: "https://www.zhaopin.com/jobdetail/CC545002320J40906904510.html",
    company: "示例公司",
    title: "产品经理",
  });
  const pos = chatPositionFromKey(key);
  assert.ok(pos);
  assert.equal(pos.url, "https://www.zhaopin.com/jobdetail/CC545002320J40906904510.htm");
});

test("chatPositionFromKey: 认不出职位链接 → null", () => {
  assert.equal(chatPositionFromKey(""), null);
  assert.equal(chatPositionFromKey("not json"), null);
  assert.equal(chatPositionFromKey(JSON.stringify({ href: "https://www.zhaopin.com/companydetail/x.htm" })), null);
});

test("ZHAOPIN_SITE: 消息列表行钩子已声明", () => {
  assert.equal(ZHAOPIN_SITE.msgListSelector, ".im-session-item");
  assert.equal(typeof ZHAOPIN_SITE.msgListRowKey, "function");
  assert.equal(typeof ZHAOPIN_SITE.msgListMount, "function");
  assert.equal(typeof ZHAOPIN_SITE.prepareMsgListRow, "function");
  assert.equal(typeof ZHAOPIN_SITE.resolveMsgListJob, "function");
});

test("jobNumberDetailUrl: 会话 jobNumber 归一为 www 规范详情 URL，非法值返回 null", () => {
  assert.equal(jobNumberDetailUrl("CCL1485465150J40827850009"), "https://www.zhaopin.com/jobdetail/CCL1485465150J40827850009.htm");
  assert.equal(jobNumberDetailUrl(" 12345abc "), "https://www.zhaopin.com/jobdetail/12345abc.htm");
  assert.equal(jobNumberDetailUrl(""), null);
  assert.equal(jobNumberDetailUrl(null), null);
  assert.equal(jobNumberDetailUrl("a/b"), null);
  assert.equal(jobNumberDetailUrl("a b"), null);
});

test("extractWorkLocationFromText：读取「工作地点」标签后的详细地址", () => {
  assert.equal(
    extractWorkLocationFromText("技术副总监\n1.5-2万\n工作地点\n郑州中原区国弘大厦B座17楼\n职位描述"),
    "郑州中原区国弘大厦B座17楼",
  );
  assert.equal(extractWorkLocationFromText("工作地点：郑州-中原区\n5-10年"), "郑州-中原区");
  assert.equal(extractWorkLocationFromText("工作地点\n面议\n任职要求"), "");
  assert.equal(extractWorkLocationFromText(""), "");
});

test("extractDetailJd：详情页带「工作地点」卡片时 JD 文本包含地点", () => {
  const titleEl = { innerText: "技术副总监" };
  const priceEl = { innerText: "1.5-2万" };
  const descEl = { innerText: "岗位职责：" + "负责研发管理、架构设计与团队建设。".repeat(6) };
  const locCard = { innerText: "工作地点\n郑州中原区国弘大厦B座17楼", textContent: "" };
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  globalThis.location = { pathname: "/jobdetail/CCL1485465150J40827850009.htm" };
  globalThis.document = {
    body: { innerText: "" },
    querySelector(sel) {
      if (sel === "h1") return titleEl;
      if (sel.includes("summary-planes__salary")) return priceEl;
      if (sel.includes("describtion-card")) return descEl;
      if (sel.includes("job-location")) return locCard;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  try {
    const jd = extractDetailJd();
    assert.equal(jd.title, "技术副总监");
    assert.match(jd.text, /^工作地点：郑州中原区国弘大厦B座17楼$/m);
    assert.ok(jd.text.includes("岗位职责："));
  } finally {
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
  }
});

test("ZHAOPIN_SITE: 下线判定与全部评估挂载钩子已声明", () => {
  assert.equal(typeof ZHAOPIN_SITE.checkMsgJobOffline, "function");
  assert.equal(typeof ZHAOPIN_SITE.msgListBulkMount, "function");
});

test("zhaopinOfflineFromSession: jobStatus/positionStatus 4=下线、3=在线，未知返回 null", () => {
  assert.equal(zhaopinOfflineFromSession({ jobStatus: "4" }), true);
  assert.equal(zhaopinOfflineFromSession({ positionStatus: 4 }), true);
  assert.equal(zhaopinOfflineFromSession({ jobStatus: 3 }), false);
  assert.equal(zhaopinOfflineFromSession({ jobStatusDesc: "职位已下线" }), true);
  assert.equal(zhaopinOfflineFromSession({ offline: true }), true);
  assert.equal(zhaopinOfflineFromSession({ jobStatus: "1" }), null);
  assert.equal(zhaopinOfflineFromSession(null), null);
});