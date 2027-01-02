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
const {
  BOSS_SITE, isChatPath, bossChatUrl, matchBossListEntry, bossBulkEntries, bossJobOfflineHint, fetchCardJd,
  planBossChatPacing, normalizeBossChatCache, BOSS_CHAT_CACHE_TTL_MS,
} = mod.default ?? mod;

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

test("planBossChatPacing: 会话间 3~7s，每 15~25 个会话小歇 25~50s，每 100~130 个长冷却 3~6min", () => {
  const low = () => 0;
  const high = () => 0.999999;
  // 首轮：随机源取下界
  const p0 = planBossChatPacing(0, {}, low);
  assert.equal(p0.kind, "none");
  assert.equal(p0.restMs, 0);
  assert.equal(p0.gapMs, 3000);
  assert.equal(p0.restAt, 15);
  assert.equal(p0.cooldownAt, 100);
  // 首轮：随机源取上界
  const p1 = planBossChatPacing(0, {}, high);
  assert.equal(p1.gapMs, 7000);
  assert.equal(p1.restAt, 25);
  assert.equal(p1.cooldownAt, 130);
  // 到点小歇：25~50s，歇完重新起算
  const rest = planBossChatPacing(15, { restAt: 15, cooldownAt: 100 }, low);
  assert.equal(rest.kind, "rest");
  assert.equal(rest.restMs, 25000);
  assert.equal(rest.restAt, 30);
  assert.equal(rest.cooldownAt, 100);
  // 到点长冷却：3~6min，同时重置小歇与下一次冷却
  const cooldown = planBossChatPacing(115, { restAt: 120, cooldownAt: 115 }, high);
  assert.equal(cooldown.kind, "cooldown");
  assert.ok(cooldown.restMs >= 3 * 60 * 1000 && cooldown.restMs <= 6 * 60 * 1000);
  assert.equal(cooldown.cooldownAt, 245);
  assert.equal(cooldown.restAt, 140);
});

test("planBossChatPacing: 446 个会话全量遍历的有效速率落在 4~8 次/分钟（旧节奏 ~19 次/分钟撞风控）", () => {
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  let pace = { restAt: NaN, cooldownAt: NaN };
  let elapsedMs = 0;
  const clicks = 446;
  let restCount = 0;
  let cooldownCount = 0;
  for (let i = 1; i <= clicks; i++) {
    const plan = planBossChatPacing(i, pace, rnd);
    pace = { restAt: plan.restAt, cooldownAt: plan.cooldownAt };
    elapsedMs += plan.gapMs + plan.restMs;
    if (plan.kind === "rest") {
      restCount++;
      assert.ok(plan.restMs >= 25000 && plan.restMs <= 50000);
    }
    if (plan.kind === "cooldown") {
      cooldownCount++;
      assert.ok(plan.restMs >= 180000 && plan.restMs <= 360000);
    }
  }
  const perMinute = clicks / (elapsedMs / 60000);
  assert.ok(perMinute <= 8, `有效速率 ${perMinute.toFixed(2)} 次/分钟应 ≤ 8`);
  assert.ok(perMinute >= 4, `有效速率 ${perMinute.toFixed(2)} 次/分钟应 ≥ 4`);
  assert.ok(restCount >= 15 && cooldownCount >= 2, `小歇 ${restCount} 次 · 长冷却 ${cooldownCount} 次`);
});

test("normalizeBossChatCache: 只保留带 url+date 且未过期条目（7 天后重采）", () => {
  const now = 2_000_000_000_000;
  const raw = {
    v: 1,
    entries: {
      a: { url: "https://www.zhipin.com/job_detail/aa.html", date: "2026-12-01", name: "甲", at: now - 1000 },
      expired: {
        url: "https://www.zhipin.com/job_detail/bb.html",
        date: "2026-12-01",
        at: now - BOSS_CHAT_CACHE_TTL_MS - 1,
      },
      noDate: { url: "https://www.zhipin.com/job_detail/cc.html", at: now - 1000 },
      badUrl: { url: "", date: "2026-12-01", at: now - 1000 },
      none: { at: now - 1000 },
    },
  };
  const got = normalizeBossChatCache(raw, now);
  assert.deepEqual(Object.keys(got), ["a"]);
  assert.equal(got.a.url, "https://www.zhipin.com/job_detail/aa.html");
  assert.equal(got.a.date, "2026-12-01");
  assert.deepEqual(normalizeBossChatCache(null, now), {});
  assert.deepEqual(normalizeBossChatCache({ v: 2, entries: raw.entries }, now), {});
  assert.equal(BOSS_CHAT_CACHE_TTL_MS, 7 * 24 * 60 * 60 * 1000);
});

test("collectAppliedChats: 跨轮缓存命中直接复用不点开；节奏走 planBossChatPacing + 可心跳歇息", () => {
  const site = readFileSync(join(ROOT, "extension", "site-boss.js"), "utf8");
  const start = site.indexOf("function collectAppliedChats(");
  const body = site.slice(start, site.indexOf("const BOSS_SITE = {", start));
  assert.match(body, /if \(unlimited\) chatCache = await bossChatCacheRead\(\)/);
  assert.match(body, /bossChatCacheWrite\(chatCache\)/);
  // 缓存命中分支在 processRow 之前直接返回，不触发点击/等选中
  const hitAt = body.indexOf("const hit = chatCache && freshKey");
  assert.ok(hitAt > -1);
  assert.ok(body.indexOf("await processRow(row, freshKey)", hitAt) > hitAt);
  assert.match(body, /planBossChatPacing\(scanned, paceState\)/);
  assert.match(body, /politeRest\(plan\.restMs\)/);
});

test("appliedDateCollectBoss: 进度显示已处理数（点开 + 复用）与歇息状态", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  const start = bg.indexOf("async function appliedDateCollectBoss(");
  const body = bg.slice(start, bg.indexOf("async function postAppliedDates(", start));
  assert.match(body, /if \(typeof st\.cached === "number"\) cached = st\.cached/);
  assert.match(body, /if \(typeof st\.resting === "boolean"\) resting = st\.resting/);
  assert.match(body, /const processed = scanned \+ cached/);
  assert.match(body, /拟人歇息中/);
});

test("appliedDateCollectBoss: 长跑期间把 BOSS 页切前台、结束还原（防后台标签页节流冻结）", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  const start = bg.indexOf("async function appliedDateCollectBoss(");
  const body = bg.slice(start, bg.indexOf("async function postAppliedDates(", start));
  assert.match(body, /chrome\.tabs\.update\(chatTab\.id, \{ active: true \}\)/);
  assert.match(body, /await restoreActiveTab\(\)/);
});
