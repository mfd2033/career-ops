// followup-chat-scan-pure 单测：BOSS 聊天记录扫描结果整理。
//
// 背景：聊天页左侧 DOM 只渲染首屏几十条会话，早就跟进过、后来没新消息的会话排在后面读不到，
// 批量检查就会把「聊天里已经跟进过」的行当成「无新情况」。这里钉住：
//   • chatStore 全量会话（friendInfos）优先，DOM 只兜底；
//   • 发送方向取平台给的 lastIsSelf，不靠 DOM 样式猜；
//   • 时间取 lastTS，缺失时才用 DOM 的时间文本兜底。
//
// Run:  node --test web/tests/lib/followup-chat-scan-pure.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = (await import(pathToFileURL(join(ROOT, "extension", "followup-chat-scan-pure.js")).href)).default;
const { buildBossSessions, isoDateFromTs } = mod;

const ts = (y, m, d) => new Date(y, m - 1, d, 12, 0, 0).getTime();

test("chatStore 全量会话全部输出，不被首屏 DOM 行数限制", () => {
  const store = [
    { jobId: "jobA", hrId: "hr1", hrName: "王女士", company: "甲公司", lastText: "您好，想跟进一下", lastTS: ts(2026, 12, 20), lastIsSelf: true },
    { jobId: "jobB", hrId: "hr2", hrName: "李先生", company: "乙公司", lastText: "方便的话明天聊", lastTS: ts(2026, 12, 21), lastIsSelf: false },
    { jobId: "jobC", hrId: "hr3", hrName: "赵女士", company: "丙公司", lastText: "你好", lastTS: ts(2026, 12, 22), lastIsSelf: true },
  ];
  // 首屏 DOM 只有一条（jobC）
  const sessions = [
    { platform: "boss", jobId: "jobC", hrId: "hr3", hrName: "赵女士", company: "丙公司", lastText: "你好", lastDate: "2026-12-22", dir: "me" },
  ];
  const out = buildBossSessions({ store, sessions });
  assert.deepEqual(out.map((s) => s.jobId), ["jobA", "jobB", "jobC"]);
  assert.deepEqual(out.map((s) => s.dir), ["me", "other", "me"]);
  assert.deepEqual(out.map((s) => s.lastDate), ["2026-12-20", "2026-12-21", "2026-12-22"]);
  assert.ok(out.every((s) => s.platform === "boss"));
});

test("发送方向以 lastIsSelf 为准；缺 lastIsSelf 时用同职位 DOM 行的方向兜底", () => {
  const store = [
    { jobId: "jobA", hrId: "hr1", hrName: "王女士", company: "甲公司", lastText: "你撤回了一条消息", lastTS: ts(2026, 12, 30), lastIsSelf: true },
    { jobId: "jobB", hrId: "hr2", hrName: "李先生", company: "乙公司", lastText: "好的", lastTS: ts(2026, 12, 30), lastIsSelf: null },
  ];
  const sessions = [
    // DOM 行没有 .message-status，按样式猜会是 other（就是之前把撤回消息误判成对方回复的原因）
    { platform: "boss", jobId: "jobB", hrId: "hr2", hrName: "李先生", company: "乙公司", lastText: "好的", lastDate: "2026-12-30", dir: "other" },
  ];
  const out = buildBossSessions({ store, sessions });
  assert.equal(out.find((s) => s.jobId === "jobA").dir, "me");
  assert.equal(out.find((s) => s.jobId === "jobB").dir, "other");
});

test("同职位以 chatStore 为准（不被 DOM 的方向覆盖）；store 没有的会话由 DOM 补齐", () => {
  const store = [
    { jobId: "jobA", hrId: "hr1", hrName: "王女士", company: "甲公司", lastText: "您好，想跟进一下", lastTS: ts(2026, 12, 20), lastIsSelf: true },
  ];
  const sessions = [
    { platform: "boss", jobId: "jobA", hrId: "hr1", hrName: "王女士", company: "甲公司", lastText: "您好，想跟进一下", lastDate: "2026-12-20", dir: "other" },
    { platform: "boss", jobId: "jobD", hrId: "hr9", hrName: "孙女士", company: "丁公司", lastText: "在吗", lastDate: "2026-12-19", dir: "me" },
  ];
  const out = buildBossSessions({ store, sessions });
  assert.deepEqual(out.map((s) => s.jobId), ["jobA", "jobD"]);
  assert.equal(out[0].dir, "me");
  assert.equal(out[1].dir, "me");
  assert.equal(out[1].lastDate, "2026-12-19");
});

test("store 缺时间 / 缺文本时用同职位 DOM 行补齐；没职位编号的 store 条目不输出", () => {
  const store = [
    { jobId: "jobA", hrId: "hr1", hrName: "王女士", company: "甲公司", lastText: "", lastTS: 0, lastIsSelf: true },
    { jobId: "", hrId: "hr2", hrName: "无职位", company: "乙公司", lastText: "你好", lastTS: ts(2026, 12, 1), lastIsSelf: true },
  ];
  const sessions = [
    { platform: "boss", jobId: "jobA", hrId: "hr1", hrName: "王女士", company: "甲公司", lastText: "补上的文本", lastDate: "2026-12-18", dir: "me" },
  ];
  const out = buildBossSessions({ store, sessions });
  assert.equal(out.length, 1);
  assert.equal(out[0].lastText, "补上的文本");
  assert.equal(out[0].lastDate, "2026-12-18");
  assert.equal(out[0].dir, "me");
});

test("空输入与非法时间戳不抛错、不瞎猜日期", () => {
  assert.deepEqual(buildBossSessions(null), []);
  assert.deepEqual(buildBossSessions({}), []);
  assert.equal(isoDateFromTs(0), "");
  assert.equal(isoDateFromTs("abc"), "");
  assert.equal(isoDateFromTs(null), "");
  const out = buildBossSessions({
    store: [{ jobId: "jobA", lastText: "你好", lastTS: "bad", lastIsSelf: true }],
  });
  assert.equal(out[0].lastDate, "");
  assert.equal(out[0].dir, "me");
});

test("接线守卫：background.js 加载纯逻辑模块，BOSS 扫描走 buildBossSessions", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.match(bg, /importScripts\("followup-chat-scan-pure\.js"\)/);
  assert.match(bg, /CHAT_SCAN\.buildBossSessions\(res\)/);
  // 纯逻辑模块随扩展一起打包：manifest 里的关键文件清单不依赖构建步骤，这里只确认文件存在且可挂载
  const pure = readFileSync(join(ROOT, "extension", "followup-chat-scan-pure.js"), "utf8");
  assert.match(pure, /__careerOpsFollowupChatScanPure/);
});

test("接线守卫：智联 / 猎聘懒加载列表扫描前先滚到底加载全部会话，再执行提取", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.match(bg, /async function loadAllScanRows\(tabId, key\)/);
  assert.match(bg, /zhaopin: \{ item: "\.im-session-item", box: "\.im-side-panel__list" \}/);
  assert.match(bg, /liepin: \{ item: "\.im-ui-contact-list-item", box: "\.im-ui-contacts-wrap" \}/);
  const zi = bg.indexOf('await loadAllScanRows(tabId, "zhaopin")');
  const zr = bg.indexOf("res = await runScanScript(tabId, extScanZhaopin)");
  const li = bg.indexOf('await loadAllScanRows(tabId, "liepin")');
  const lr = bg.indexOf("res = await runScanScript(tabId, extScanLiepin)");
  assert.ok(zi > 0 && zr > zi, "智联必须先 loadAllScanRows 再 extScanZhaopin");
  assert.ok(li > 0 && lr > li, "猎聘必须先 loadAllScanRows 再 extScanLiepin");
});

test("接线守卫：智联 / 猎聘扫描前先轮询等会话列表渲染出来，等不到才按读不到处理", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  // 会话列表是页面加载后再异步渲染的：实测智联页面 complete 后约 1~2 秒才出现会话行
  assert.match(bg, /const SCAN_WAIT_ROWS_TIMEOUT_MS = \d+;/);
  assert.match(bg, /const SCAN_WAIT_ROWS_POLL_MS = \d+;/);
  assert.match(bg, /async function waitForScanRows\(tabId, key, timeoutMs\)/);
  assert.match(bg, /document\.querySelectorAll\(itemSel\)\.length/);
  // 智联：等列表出现 → 滚到底加载全部 → 提取
  const wz = bg.indexOf('await waitForScanRows(tabId, "zhaopin")');
  const lz = bg.indexOf('await loadAllScanRows(tabId, "zhaopin")');
  const sz = bg.indexOf("res = await runScanScript(tabId, extScanZhaopin)");
  assert.ok(wz > 0 && lz > wz && sz > lz, "智联必须先等会话列表出现，再滚到底，再提取");
  // 猎聘：抽屉打开后同样先等列表出现
  const wl = bg.indexOf('await waitForScanRows(tabId, "liepin")');
  const ll = bg.indexOf('await loadAllScanRows(tabId, "liepin")');
  const sl = bg.indexOf("res = await runScanScript(tabId, extScanLiepin)");
  assert.ok(wl > 0 && ll > wl && sl > ll, "猎聘必须先等会话列表出现，再滚到底，再提取");
});

test("接线守卫：BOSS 扫描前先等 chatStore.friendInfos / 首屏会话渲染出来", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.match(bg, /const BOSS_SCAN_WAIT_TIMEOUT_MS = \d+;/);
  assert.match(bg, /async function waitForBossScanData\(tabId, timeoutMs\)/);
  assert.match(bg, /window\.chatStore && window\.chatStore\.friendInfos/);
  assert.match(bg, /document\.querySelectorAll\("\.friend-content"\)\.length/);
  const wait = bg.indexOf("await waitForBossScanData(tabId)");
  const scan = bg.indexOf("res = await runScanScript(tabId, extScanBoss)");
  assert.ok(wait > 0 && scan > wait, "BOSS 必须先等会话数据就绪，再执行 extScanBoss");
});

test("接线守卫：HR 探测把猎聘放最后、给预算上限，并回传各站失败原因与扫描条数", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.match(bg, /const PROBE_LIEPIN_BUDGET_MS = \d+;/);
  assert.match(bg, /case "followup-hr-probe":/);
  const probeAt = bg.indexOf('case "followup-hr-probe":');
  const probeBody = bg.slice(probeAt, bg.indexOf('case "followup-chat-open":', probeAt));
  assert.match(probeBody, /\.sort\(\(a, b\) => \(a === "liepin" \? 1 : 0\) - \(b === "liepin" \? 1 : 0\)\)/, "猎聘必须排最后扫");
  assert.match(probeBody, /liepinBudgetMs: PROBE_LIEPIN_BUDGET_MS/);
  assert.match(probeBody, /platformErrors: out\.platformErrors \|\| \{\}/);
  assert.match(probeBody, /platformCounts: out\.platformCounts \|\| \{\}/);
  // 猎聘匹配阶段：到预算就停（记 liepin-timeout），目标职位全对上就早停
  assert.match(bg, /if \(liepinDeadline && Date\.now\(\) > liepinDeadline\) \{/);
  assert.match(bg, /if \(hitBudget\) platformErrors\[key\] = "liepin-timeout";/);
  assert.match(bg, /if \(liepinJobIds\.size > 0 && matched\.size >= liepinJobIds\.size\) break;/);
});

test("接线守卫：BOSS 会话对不上的行去职位详情补招聘者，按「公司 + 招聘者姓名」区分同一 HR", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.match(bg, /const BOSS_DETAIL_CONCURRENCY = \d+;/);
  assert.match(bg, /function securityIdFromZhipinUrl\(url\)/);
  assert.match(bg, /async function fetchBossDetailHr\(tabId, securityId\)/);
  assert.match(bg, /\/wapi\/zpgeek\/job\/detail\.json\?securityId=/);
  assert.match(bg, /boss:hr:\$\{probeTxt\(company\)\}:\$\{name\}/, "BOSS 同一 HR 统一按公司 + 招聘者姓名成 key");
  assert.match(bg, /if \(!s && !rejected && !off\) \{\s*if \(String\(r\.platform \|\| ""\)\.toLowerCase\(\) === "boss" && securityIdFromZhipinUrl\(r\.url\)\) unmatchedBoss\.push\(r\);/);
  assert.match(bg, /const tabId = await findOrOpenScanTab\("boss", createdTabs\)/);
  assert.match(bg, /const hit = await fetchBossDetailHr\(tabId, sid\)/);
  const dlg = readFileSync(join(ROOT, "web/src/components/followups/batch-auto-dialog.tsx"), "utf8");
  assert.match(dlg, /company: r\.company,/);
});
