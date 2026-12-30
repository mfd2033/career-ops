// site-boss 适配对象契约测试（CO-69 聊天操作行部分）。
//
// BOSS 聊天页 /web/geek/chat 不是职位页，职位 URL 由后台主世界读 chatStore 后
// 用 encryptJobId 拼回规范地址；这里钉住路径判定、URL 拼装与站点钩子契约。
//
// Run:  node --test tests/lib/boss-site.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "site-boss.js")).href);
const { BOSS_SITE, isChatPath, bossChatUrl, matchBossListEntry, bossJobOfflineHint } = mod.default ?? mod;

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
