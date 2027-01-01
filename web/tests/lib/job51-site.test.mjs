// site-51job 适配对象契约测试（ADR-0104）。
//
// 覆盖可脱离 DOM 的部分：
//   • parseSensors51 —— 埋点 JSON → 职位字段，缺 jobId/标题即判失败；
//   • detailUrlOf / isDetailPath —— /all/<id>.html 与 /<城市拼音>/<id>.html 都算详情页，
//     公司页 /all/co….html 必须排除；
//   • site 对象契约形状 —— hostMatch、选择器、分页扫描声明、evaluateInlineJd、
//     跟踪参数表，以及前三站专属能力键不声明（core 以 typeof 守卫）。
// 真实 DOM 提取（extractDetailJd / cardIsList / extractPosterName）依赖登录态页面，
// 在浏览器里手工验证，node 无 jsdom 不重复测。
//
// Run:  node --test tests/lib/job51-site.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "site-51job.js")).href);
// CJS 互操作: module.exports 对象即 default。
const { JOB51_SITE, isDetailPath, parseSensors51, parseApplyCard, collectAppliedDates, detailUrlOf, cardMeta } = mod.default ?? mod;
// cardIsList 读 location.pathname 判详情页；node 无浏览器全局，这里给个投递记录页桩。
globalThis.location = { pathname: "/userset/my_apply.php" };

// 投递记录页（i.51job.com/userset/my_apply.php）卡片桩：真实 DOM 是
// .exrt .e > (.li.l1 > a.zhn.gt + .xz + a.gs + .dq) + .li.l2，无 [sensorsdata]。
function applyCardStub({
  href = "https://jobs.51job.com/all/173810234.html?s=mysq_sq_sqlb&t=0",
  title = "运维工程师-郑州",
  salary = "1-2万",
  company = "示例科技有限公司",
  city = "郑州-金水区",
  appliedDate = "2026-12-29",
} = {}) {
  const anchor = {
    getAttribute: (name) => (name === "href" ? href : name === "title" ? title : null),
    innerText: title,
    textContent: title,
  };
  const textNode = (text) => ({
    getAttribute: (name) => (name === "title" ? text : null),
    innerText: text,
    textContent: text,
  });
  const nodes = {
    "a.zhn.gt": anchor,
    ".xz": textNode(salary),
    ".gs": textNode(company),
    ".dq": textNode(city),
    ".li.l2 .rq span": textNode(appliedDate),
  };
  return {
    matches: (sel) => sel === ".exrt .e",
    closest: () => null,
    querySelector: (sel) => nodes[sel] || null,
    querySelectorAll: (sel) => (sel === "a[href]" ? [anchor] : []),
  };
}

// 真实埋点形态（2026-12-15 登录态搜索页 .joblist-item 取证，字段裁剪到本适配关心的那几个）。
const SENSORS = JSON.stringify({
  jobId: "171078064",
  jobTitle: "系统运维工程师（郑州）(J13286)",
  jobSalary: "7千-1.4万",
  jobArea: "郑州·金水区",
  companyId: "244442",
  jobTime: "2026-05-15 17:23:18",
});

test("parseSensors51: 埋点 JSON 还原职位字段", () => {
  assert.deepEqual(parseSensors51(SENSORS), {
    jobId: "171078064",
    title: "系统运维工程师（郑州）(J13286)",
    salary: "7千-1.4万",
    city: "郑州·金水区",
  });
});

test("parseSensors51: 缺 jobId / 标题 / 坏 JSON 一律判失败（不产出半条职位）", () => {
  assert.equal(parseSensors51(JSON.stringify({ jobTitle: "运维" })), null);
  assert.equal(parseSensors51(JSON.stringify({ jobId: "171078064" })), null);
  assert.equal(parseSensors51(JSON.stringify({ jobId: "abc", jobTitle: "运维" })), null);
  assert.equal(parseSensors51("not json"), null);
  assert.equal(parseSensors51(""), null);
  assert.equal(parseSensors51(undefined), null);
});

test("parseSensors51: 标题里的连续空白归一成单空格", () => {
  const s = parseSensors51(JSON.stringify({ jobId: "1", jobTitle: "  运维\n工程师  " }));
  assert.equal(s.title, "运维 工程师");
});

test("detailUrlOf: 纯数字 id 拼 /all/ 兜底地址，非数字返回空串", () => {
  assert.equal(detailUrlOf("172996306"), "https://jobs.51job.com/all/172996306.html");
  assert.equal(detailUrlOf(""), "");
  assert.equal(detailUrlOf("coUzcFZQJlAjgGZ1My"), "");
  assert.equal(detailUrlOf(undefined), "");
});

test("isDetailPath: /all/ 与 /<城市拼音>/ 两种详情地址都算", () => {
  assert.equal(isDetailPath("/all/172996306.html"), true);
  assert.equal(isDetailPath("/zhengzhou/172996306.html"), true);
  assert.equal(isDetailPath("/jinshuiqu/172996306.html"), true);
});

test("isDetailPath: 公司页 / 搜索页 / 其他路径都不算详情页", () => {
  for (const p of [
    "/all/coUzcFZQJlAjgGZ1My.html",
    "/pc/search",
    "/",
    "/all/",
    "/all/172996306.html/",
    "",
  ]) {
    assert.equal(isDetailPath(p), false, `pathname=${JSON.stringify(p)}`);
  }
});

test("cardMeta: 结构化字段优先取埋点，公司名取卡片 DOM", () => {
  // 最小卡片桩：只实现本函数用到的 querySelector 面。
  const nodes = {
    "[sensorsdata]": { getAttribute: (name) => (name === "sensorsdata" ? SENSORS : null) },
    ".cname": { innerText: " 曙光信息产业股份有限公司 " },
  };
  const card = { querySelector: (sel) => nodes[sel] || null };
  const meta = cardMeta(card);
  assert.equal(meta.url, "https://jobs.51job.com/all/171078064.html");
  assert.equal(meta.title, "系统运维工程师（郑州）(J13286)");
  assert.equal(meta.company, "曙光信息产业股份有限公司");
  assert.equal(meta.salary, "7千-1.4万");
  assert.equal(meta.city, "郑州·金水区");
});

test("JOB51_SITE: 契约形状（选择器、宿主、分页、详情内联评估）", () => {
  assert.ok(JOB51_SITE, "site object must be exported");
  assert.ok(JOB51_SITE.hostMatch instanceof RegExp);
  assert.equal(JOB51_SITE.hostMatch.test("we.51job.com"), true);
  assert.equal(JOB51_SITE.hostMatch.test("jobs.51job.com"), true);
  assert.equal(JOB51_SITE.hostMatch.test("www.51job.com"), true);
  assert.equal(JOB51_SITE.hostMatch.test("not51job.com"), false);
  assert.equal(JOB51_SITE.source, "51job");
  // 两套骨架：搜索页 .joblist-item（埋点 JSON）、投递记录页 .exrt .e（真实职位锚点）。
  assert.match(JOB51_SITE.cardSelector, /\.joblist-item/);
  assert.match(JOB51_SITE.cardSelector, /\.exrt\s+\.e/);
  assert.match(JOB51_SITE.linkSelector, /\[sensorsdata\]/);
  assert.match(JOB51_SITE.linkSelector, /a\.zhn\.gt/);
  assert.equal(JOB51_SITE.isPageMode, true, "51job 搜索页是分页型，不是懒加载滚动");
  assert.equal(typeof JOB51_SITE.findNextPageBtn, "function");
  assert.equal(JOB51_SITE.evaluateInlineJd, true);
  for (const key of ["isDetailPath", "cardIsList", "cardUrl", "extractDetailJd", "extractPosterName", "cardActionMounts", "cardCompany", "fetchCardJd"]) {
    assert.equal(typeof JOB51_SITE[key], "function", `${key} must be a function`);
  }
});

test("投递记录卡片：无埋点也能识别，URL/字段从真实职位锚点与 DOM 取", () => {
  const card = applyCardStub();
  assert.equal(JOB51_SITE.cardIsList(card), true);
  assert.equal(JOB51_SITE.cardUrl(card), "https://jobs.51job.com/all/173810234.html");
  assert.deepEqual(cardMeta(card), {
    url: "https://jobs.51job.com/all/173810234.html",
    title: "运维工程师-郑州",
    company: "示例科技有限公司",
    salary: "1-2万",
    city: "郑州-金水区",
  });
  assert.equal(JOB51_SITE.cardCompany(card), "示例科技有限公司");
});

test("投递记录卡片：只有公司页链接的卡不认（不把公司页当职位）", () => {
  const card = applyCardStub({ href: "https://jobs.51job.com/all/co244442.html" });
  assert.equal(JOB51_SITE.cardIsList(card), false);
  assert.equal(JOB51_SITE.cardUrl(card), null);
});

test("投递记录卡片：操作行挂在卡片自身末尾（.e 内 .li.l2 之后）", () => {
  const card = applyCardStub();
  const mounts = JOB51_SITE.cardActionMounts(card);
  assert.ok(mounts && mounts.row);
  assert.equal(mounts.row.parent, card);
});

test("JOB51_SITE: 跟踪参数表只剥详情链接的 s/t/req（不动全局去重口径）", () => {
  const params = JOB51_SITE.extraTrackingParams;
  assert.ok(Array.isArray(params));
  for (const name of ["s", "t", "req"]) {
    assert.ok(params.some((re) => re.test(name)), `tracking param ${name} must be stripped`);
  }
  // 通用词之外的参数不剥（宁可多留一个参数，也不误伤别的站/别的语义）。
  for (const name of ["jobId", "page", "keyword"]) {
    assert.equal(params.some((re) => re.test(name)), false, `${name} must NOT be stripped`);
  }
});

test("JOB51_SITE: 前三站专属能力键不声明（typeof 守卫契约）", () => {
  assert.equal("ids" in JOB51_SITE, false);
  assert.equal("ensureRightPaneButton" in JOB51_SITE, false);
  assert.equal("extractListPaneJd" in JOB51_SITE, false);
  assert.equal("currentActiveUrl" in JOB51_SITE, false);
  assert.equal("fetchRestPages" in JOB51_SITE, false);
});

test("投递记录页：parseApplyCard 读出「申请于」日期并转成规范 URL", () => {
  const card = applyCardStub({ appliedDate: "2026-12-29" });
  const parsed = parseApplyCard(card);
  assert.equal(parsed.appliedDate, "2026-12-29");
  assert.equal(JOB51_SITE.cardAppliedDate(card), "2026-12-29");
  const items = collectAppliedDates({ querySelectorAll: () => [card] });
  assert.deepEqual(items, [{ url: "https://jobs.51job.com/all/173810234.html", date: "2026-12-29" }]);
});

test("JOB51_SITE: 投递记录页「全部评估」挂载点与分页信息接口已声明", () => {
  assert.equal(typeof JOB51_SITE.applyBulkMount, "function");
  assert.equal(typeof JOB51_SITE.applyPageInfo, "function");
  // node 环境无 document → 直接返回 null，不抛错。
  assert.equal(JOB51_SITE.applyBulkMount(), null);
  assert.equal(JOB51_SITE.applyPageInfo(), null);
});

test("applyBulkMount: 仅投递记录页有效，挂在 .exmsg 内、.apox 之前", () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  try {
    globalThis.document = { querySelector: () => null };
    assert.equal(JOB51_SITE.applyBulkMount(), null, "没有 .exmsg 时返回 null");

    const apox = { name: "apox" };
    const exmsg = {
      name: "exmsg",
      querySelector: (sel) => (sel === ".apox" ? apox : null),
    };
    apox.parentNode = exmsg;
    globalThis.document = { querySelector: (sel) => (sel === ".exmsg" ? exmsg : null) };
    globalThis.location = { pathname: "/userset/my_apply.php" };
    assert.deepEqual(JOB51_SITE.applyBulkMount(), { parent: exmsg, before: apox });

    globalThis.location = { pathname: "/pc/search" };
    assert.equal(JOB51_SITE.applyBulkMount(), null, "非投递记录页不挂载");
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test("applyPageInfo: 读 ?page= 与「共N页」，下一页链接绝对化，首页地址去 page 参数保留筛选", () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  try {
    const nextAnchor = {
      textContent: "下一页",
      getAttribute: (name) =>
        name === "href" ? "my_apply.php?tagType=1&page=3" : null,
    };
    const prevAnchor = {
      textContent: "上一页",
      getAttribute: (name) =>
        name === "href" ? "my_apply.php?tagType=1&page=1" : null,
    };
    const dw = {
      textContent: "共3页",
      querySelectorAll: (sel) => {
        if (sel === "a[href]") return [prevAnchor, nextAnchor];
        if (sel === ".p_in li") return [{ textContent: "1" }, { textContent: "2" }, { textContent: "3" }];
        return [];
      },
    };
    const exmsg = { querySelector: () => null };
    const on = { textContent: "2" };
    globalThis.document = {
      querySelector: (sel) => {
        if (sel === ".exmsg") return exmsg;
        if (sel === ".dw_page .p_in li.on") return on;
        if (sel === ".dw_page") return dw;
        return null;
      },
    };
    globalThis.location = {
      href: "https://i.51job.com/userset/my_apply.php?tagType=1&page=2",
      pathname: "/userset/my_apply.php",
    };
    const info = JOB51_SITE.applyPageInfo();
    assert.equal(info.page, 2);
    assert.equal(info.totalPages, 3);
    assert.equal(info.nextUrl, "https://i.51job.com/userset/my_apply.php?tagType=1&page=3");
    assert.equal(info.page1Url, "https://i.51job.com/userset/my_apply.php?tagType=1");

    // 末页（无「下一页」）：nextUrl 为空串
    globalThis.location = {
      href: "https://i.51job.com/userset/my_apply.php?tagType=1&page=3",
      pathname: "/userset/my_apply.php",
    };
    const dwLast = {
      textContent: "共3页",
      querySelectorAll: (sel) => {
        if (sel === "a[href]") return [prevAnchor];
        if (sel === ".p_in li") return [{ textContent: "1" }, { textContent: "2" }, { textContent: "3" }];
        return [];
      },
    };
    globalThis.document = {
      querySelector: (sel) => {
        if (sel === ".exmsg") return exmsg;
        if (sel === ".dw_page .p_in li.on") return { textContent: "3" };
        if (sel === ".dw_page") return dwLast;
        return null;
      },
    };
    const last = JOB51_SITE.applyPageInfo();
    assert.equal(last.page, 3);
    assert.equal(last.totalPages, 3);
    assert.equal(last.nextUrl, "");

    // 没有分页条（仅 1 页）：默认 1 页
    globalThis.location = {
      href: "https://i.51job.com/userset/my_apply.php?tagType=1",
      pathname: "/userset/my_apply.php",
    };
    globalThis.document = {
      querySelector: (sel) => (sel === ".exmsg" ? exmsg : null),
    };
    const single = JOB51_SITE.applyPageInfo();
    assert.equal(single.page, 1);
    assert.equal(single.totalPages, 1);
    assert.equal(single.nextUrl, "");
    assert.equal(single.page1Url, "https://i.51job.com/userset/my_apply.php?tagType=1");

    // 非投递记录页不返回分页信息
    globalThis.location = { href: "https://i.51job.com/pc/search", pathname: "/pc/search" };
    assert.equal(JOB51_SITE.applyPageInfo(), null);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});
