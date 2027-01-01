// site-boss 适配对象契约测试（CO-69 聊天操作行部分）。
//
// BOSS 聊天页 /web/geek/chat 不是职位页，职位 URL 由后台主世界读 chatStore 后
// 用 encryptJobId 拼回规范地址；这里钉住路径判定、URL 拼装与站点钩子契约。
//
// Run:  node --test tests/lib/boss-site.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "site-boss.js")).href);
const { BOSS_SITE, isChatPath, bossChatUrl, matchBossListEntry, bossBulkEntries, bossJobOfflineHint, fetchCardJd } = mod.default ?? mod;

test("isChatPath: 只认 /web/geek/chat 及其子路径", () => {
  assert.equal(isChatPath("/web/geek/chat"), true);
  assert.equal(isChatPath("/web/geek/chat/"), true);
  assert.equal(isChatPath("/web/geek/chat/abc"), true);
  assert.equal(isChatPath("/web/geek/jobs"), false);
  assert.equal(isChatPath("/web/geek/recommend"), false);
  assert.equal(isChatPath("/job_detail/abc.html"), false);
  assert.equal(isChatPath(""), false);
  assert.equal(isChatPath(null), false);
});

test("bossChatUrl: encryptJobId 拼回规范职位 URL，非法值返回空串", () => {
  assert.equal(bossChatUrl("abcDEF123_-="), "https://www.zhipin.com/job_detail/abcDEF123_-=.html");
  assert.equal(bossChatUrl("  abc123  "), "https://www.zhipin.com/job_detail/abc123.html");
  assert.equal(bossChatUrl(""), "");
  assert.equal(bossChatUrl(null), "");
  assert.equal(bossChatUrl("a/b"), "");
  assert.equal(bossChatUrl("a b"), "");
});

test("BOSS_SITE: 聊天操作行钩子已声明（CO-69）", () => {
  assert.equal(typeof BOSS_SITE.chatMount, "function");
  assert.equal(typeof BOSS_SITE.chatKey, "function");
  assert.equal(typeof BOSS_SITE.resolveChatJob, "function");
});

test("BOSS_SITE: 消息列表行钩子已声明", () => {
  assert.equal(BOSS_SITE.msgListSelector, ".friend-content");
  assert.equal(typeof BOSS_SITE.msgListRowKey, "function");
  assert.equal(typeof BOSS_SITE.msgListMount, "function");
  assert.equal(typeof BOSS_SITE.prepareMsgListRow, "function");
  assert.equal(typeof BOSS_SITE.resolveMsgListJob, "function");
});

test("BOSS_SITE: 全部评估全量会话枚举已声明", () => {
  assert.equal(typeof BOSS_SITE.msgBulkEnumerate, "function");
});

test("msgBulkEnumerate: 枚举前先把会话列表滚动分页拉完（否则未加载会话缺 encryptJobId）", () => {
  const site = readFileSync(join(ROOT, "extension", "site-boss.js"), "utf8");
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  const start = site.indexOf("function loadAllBossConversations(");
  assert.ok(start > -1);
  const body = site.slice(start, site.indexOf("async function msgBulkEnumerate(", start));
  // 循环滚到底触发下一页，并以 infoJobs >= infoTotal 判定加载完整，结束后还原滚动位置
  assert.match(body, /box\.scrollTop = box\.scrollHeight/);
  assert.match(body, /jobs >= total/);
  assert.match(body, /box\.scrollTop = origTop/);
  const enu = site.slice(site.indexOf("async function msgBulkEnumerate("));
  assert.match(enu.slice(0, 400), /await loadAllBossConversations\(onProgress\)/);
  // 后台 boss-chat-list 返回会话总数与带职位数供完整度判定
  assert.match(bg, /infoTotal: totalInfos, infoJobs: infosWithJob/);
});

test("matchBossListEntry: 按联系人身份匹配，lastText 区分同名行，不依赖下标", () => {
  const list = [
    { encryptJobId: "jobA", name: "甲", brandName: "星河智造", lastText: "方便聊一下吗" },
    { encryptJobId: "jobB", name: "甲", brandName: "星河智造", lastText: "明天面试" },
    { encryptJobId: "jobC", name: "乙", brandName: "云杉网络", lastText: "您好" },
    { encryptJobId: "", name: "无职位", brandName: "无", lastText: "" },
  ];
  assert.equal(matchBossListEntry(list, { name: "甲", company: "星河智造", lastText: "明天面试", index: 0 }).encryptJobId, "jobB");
  assert.equal(matchBossListEntry(list, { name: "乙", company: "云杉网络", lastText: "您好", index: 99 }).encryptJobId, "jobC");
  // 公司对不上时退回同名联系人；无任何身份线索则 null
  assert.equal(matchBossListEntry(list, { name: "甲", company: "别家公司", lastText: "", index: 0 }).encryptJobId, "jobA");
  assert.equal(matchBossListEntry(list, { name: "丙", company: "不存在", lastText: "", index: 0 }), null);
  assert.equal(matchBossListEntry([], { name: "甲", company: "星河智造" }), null);
  assert.equal(matchBossListEntry(list, null), null);
});

test("matchBossListEntry: 带 uniqueId 时按会话唯一号精确命中同名同消息的两段会话", () => {
  const list = [
    { encryptJobId: "jobA", uniqueId: "100-0", name: "甲", brandName: "星河智造", lastText: "您好" },
    { encryptJobId: "jobB", uniqueId: "100-1", name: "甲", brandName: "星河智造", lastText: "您好" },
  ];
  assert.equal(matchBossListEntry(list, { name: "甲", company: "星河智造", lastText: "您好", uniqueId: "100-1" }).encryptJobId, "jobB");
  // uniqueId 找不到时退回身份匹配（老 key 无 uniqueId 也照常工作）
  assert.equal(matchBossListEntry(list, { name: "甲", company: "星河智造", lastText: "您好", uniqueId: "404" }).encryptJobId, "jobA");
  assert.equal(matchBossListEntry(list, { name: "甲", company: "星河智造", lastText: "您好", index: 0 }).encryptJobId, "jobA");
});

test("bossBulkEntries: 全量会话转全部评估目标，剔除无职位/非法职位，键不含 DOM 下标", () => {
  const list = [
    { encryptJobId: "jobA", uniqueId: "100-0", name: "甲", brandName: "星河智造", lastText: "您好" },
    { encryptJobId: "jobB", uniqueId: "100-1", name: "甲", brandName: "星河智造", lastText: "您好" },
    { encryptJobId: "", uniqueId: "200-0", name: "乙", brandName: "云杉网络", lastText: "纯聊天" },
    { encryptJobId: "a/b", uniqueId: "300-0", name: "丙", brandName: "坏值", lastText: "" },
    { encryptJobId: "jobA", uniqueId: "100-0", name: "甲", brandName: "星河智造", lastText: "您好" },
  ];
  const out = bossBulkEntries(list);
  assert.equal(out.length, 2);
  assert.equal(out[0].url, "https://www.zhipin.com/job_detail/jobA.html");
  assert.equal(out[0].company, "星河智造");
  assert.equal(out[1].url, "https://www.zhipin.com/job_detail/jobB.html");
  const k0 = JSON.parse(out[0].key);
  const k1 = JSON.parse(out[1].key);
  assert.equal(k0.index, -1);
  assert.equal(k0.uniqueId, "100-0");
  assert.notEqual(out[0].key, out[1].key);
  assert.deepEqual(bossBulkEntries(null), []);
  assert.deepEqual(bossBulkEntries([]), []);
});

test("BOSS_SITE: 下线判定与全部评估挂载钩子已声明", () => {
  assert.equal(typeof BOSS_SITE.checkMsgJobOffline, "function");
  assert.equal(typeof BOSS_SITE.msgListBulkMount, "function");
});

test("bossJobOfflineHint: jobLimit=1 / jobValidStatus=2 / 文案判下线，未知返回 null", () => {
  assert.equal(bossJobOfflineHint({ jobLimit: 1 }), true);
  assert.equal(bossJobOfflineHint({ jobLimit: "0" }), false);
  assert.equal(bossJobOfflineHint({ job: { jobValidStatus: 2 } }), true);
  assert.equal(bossJobOfflineHint({ jobStatusDesc: "职位已关闭" }), true);
  assert.equal(bossJobOfflineHint({ jobStatusDesc: "招聘中" }), false);
  assert.equal(bossJobOfflineHint({ jobStatusDesc: "职位已不存在" }), true);
  assert.equal(bossJobOfflineHint({ jobStatus: "已不存在" }), true);
  assert.equal(bossJobOfflineHint({ offline: true }), true);
  assert.equal(bossJobOfflineHint({}), null);
  assert.equal(bossJobOfflineHint(null), null);
});

test("fetchCardJd: 职位已删除/下线（404/410 或「页面不存在」页）抛 job-offline，不报 HTTP 错误", async () => {
  const origFetch = globalThis.fetch;
  const url = "https://www.zhipin.com/job_detail/deletedJob.html";
  try {
    globalThis.fetch = async () => ({ ok: false, status: 404, url, text: async () => "" });
    await assert.rejects(fetchCardJd(url), (err) => err.code === "job-offline" && /404/.test(err.message));

    globalThis.fetch = async () => ({ ok: false, status: 410, url, text: async () => "" });
    await assert.rejects(fetchCardJd(url), (err) => err.code === "job-offline" && /410/.test(err.message));

    // 200 但正文是删岗提示页（「您访问的页面不存在-BOSS直聘」）同样判下线
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      url,
      text: async () => "<!doctype html><head><title>您访问的页面不存在-BOSS直聘</title></head><body>Oops!</body>",
    });
    await assert.rejects(fetchCardJd(url), (err) => err.code === "job-offline");

    // 其他 HTTP 错误保持原报错文案（不误判成下线）
    globalThis.fetch = async () => ({ ok: false, status: 500, url, text: async () => "" });
    await assert.rejects(fetchCardJd(url), (err) => !err.code && err.message === "详情页抓取失败：HTTP 500");
  } finally {
    globalThis.fetch = origFetch;
  }
});
