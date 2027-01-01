// 批量检查 / 批量自动跟进 纯逻辑：配置校验、职位编号提取、同一 HR 归组与预演派生、聊天核对分类。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyAutoProbeProgress,
  applyCheckProgress,
  applySameHrProgress,
  BATCH_FOLLOWUP_DEFAULTS,
  BATCH_INTERVAL_OPTIONS,
  buildBackfillNotes,
  buildBatchPlan,
  buildSameHrDiscardNote,
  buildSameHrDiscardPlan,
  buildSameHrGroups,
  classifyChatCheck,
  DEFAULT_SEND_SECONDS,
  estimateBatchRemainingSeconds,
  formatEtaClock,
  groupByHr,
  initAutoProbeProgress,
  initCheckProgress,
  initSameHrProgress,
  isAlreadyRepliedStatus,
  isHrRejectionText,
  HR_REJECTION_RE,
  HR_REJECTED_STATUS,
  HR_REJECTED_STATUS_NOTE,
  CHAT_OFFLINE_STATUS_NOTE,
  isSystemNoticeText,
  SYSTEM_NOTICE_RE,
  isOpaqueSystemNotice,
  JOB_UNAVAILABLE_STATUS,
  JOB_UNAVAILABLE_STATUS_NOTE,
  SAME_HR_OFFLINE_STATUS_NOTE,
  jobIdFromPostingUrl,
  keepStillTracked,
  normalizeBatchConfig,
  platformErrorTextKey,
  SAME_HR_PLATFORM_ORDER,
  sameHrCompanyKey,
  sameHrKeptNum,
  sameHrReasonKey,
  sameHrTalkSignal,
  setAutoProbePrep,
  splitIntoBatches,
  summarizeAutoProbeProgress,
  summarizeCheckProgress,
  summarizeSameHrProgress,
  validateBatchConfig,
} from "../../src/lib/followup-batch.mjs";

function makeRow(num, company, extra = {}) {
  return { num, company, role: `岗位${num}`, platform: "boss", hrKey: `boss:hr${num}`, hrName: `HR${num}`, ...extra };
}

test("normalizeBatchConfig：空/脏输入回落默认，合法值保留", () => {
  assert.deepEqual(normalizeBatchConfig(null), BATCH_FOLLOWUP_DEFAULTS);
  assert.deepEqual(normalizeBatchConfig({ intervalMinSeconds: "abc", maxPerBatch: 0 }), BATCH_FOLLOWUP_DEFAULTS);
  assert.deepEqual(normalizeBatchConfig({ intervalMinSeconds: 90, intervalMaxSeconds: 60 }), BATCH_FOLLOWUP_DEFAULTS);
  assert.deepEqual(normalizeBatchConfig({ intervalMinSeconds: 60, intervalMaxSeconds: 90, maxPerBatch: 12 }), {
    intervalMinSeconds: 60,
    intervalMaxSeconds: 90,
    maxPerBatch: 12,
  });
});

test("validateBatchConfig：严格拒绝非整数、越界、max<min", () => {
  assert.equal(validateBatchConfig({ intervalMinSeconds: 30, intervalMaxSeconds: 60, maxPerBatch: 20 }).ok, true);
  assert.equal(validateBatchConfig({ intervalMinSeconds: 30.5, intervalMaxSeconds: 60, maxPerBatch: 20 }).ok, false);
  assert.equal(validateBatchConfig({ intervalMinSeconds: 1, intervalMaxSeconds: 60, maxPerBatch: 20 }).ok, false);
  assert.equal(validateBatchConfig({ intervalMinSeconds: 90, intervalMaxSeconds: 60, maxPerBatch: 20 }).ok, false);
  assert.equal(validateBatchConfig({ intervalMinSeconds: 30, intervalMaxSeconds: 60, maxPerBatch: 0 }).ok, false);
  assert.equal(validateBatchConfig({ intervalMinSeconds: 30, intervalMaxSeconds: 60, maxPerBatch: 201 }).ok, false);
  const ok = validateBatchConfig({ intervalMinSeconds: 60, intervalMaxSeconds: 90, maxPerBatch: 12 });
  assert.equal(ok.ok, true);
  assert.equal(ok.config.maxPerBatch, 12);
});

test("配置页下拉的每个区间都合法且不小于默认", () => {
  for (const [min, max] of BATCH_INTERVAL_OPTIONS) {
    const res = validateBatchConfig({ intervalMinSeconds: min, intervalMaxSeconds: max, maxPerBatch: 20 });
    assert.equal(res.ok, true, `${min}-${max} 应合法`);
  }
});

test("jobIdFromPostingUrl：三站取编号，其余返回 null", () => {
  assert.equal(jobIdFromPostingUrl("https://www.zhipin.com/job_detail/9a8b7c6d5e4f.html?lid=1"), "9a8b7c6d5e4f");
  assert.equal(jobIdFromPostingUrl("https://www.liepin.com/job/1986192773.shtml"), "1986192773");
  assert.equal(jobIdFromPostingUrl("https://www.liepin.com/a/1986192773.shtml"), "1986192773");
  assert.equal(jobIdFromPostingUrl("https://jobs.zhaopin.com/CC000000000J00000000000.htm"), "CC000000000J00000000000");
  assert.equal(jobIdFromPostingUrl("https://www.zhaopin.com/jobdetail/CC123.htm"), "CC123");
  assert.equal(jobIdFromPostingUrl("https://jobs.51job.com/all/171865790.html"), null);
  assert.equal(jobIdFromPostingUrl("https://example.com/job/1"), null);
  assert.equal(jobIdFromPostingUrl("not a url"), null);
  assert.equal(jobIdFromPostingUrl(null), null);
});

test("groupByHr：同一 hrKey 归一组，唯一 hrKey 进 singles，无 hrKey 进 noHr", () => {
  const rows = [
    makeRow(1, "科锐国际", { hrKey: "boss:li", hrName: "李女士" }),
    makeRow(2, "科锐国际", { hrKey: "boss:li", hrName: "李女士" }),
    makeRow(3, "曙光", { hrKey: "boss:zhang" }),
    makeRow(4, "双汇", { hrKey: null }),
  ];
  const res = groupByHr(rows);
  assert.equal(res.groups.length, 1);
  assert.equal(res.groups[0].key, "boss:li");
  assert.deepEqual(res.groups[0].rows.map((r) => r.num), [1, 2]);
  assert.deepEqual(res.singles.map((r) => r.num), [3]);
  assert.deepEqual(res.noHr.map((r) => r.num), [4]);
});

test("buildBatchPlan：同一 HR 默认留第一条，其余标已放弃；可改保留项", () => {
  const rows = [
    makeRow(1, "科锐国际", { hrKey: "boss:li" }),
    makeRow(2, "科锐国际", { hrKey: "boss:li" }),
    makeRow(3, "曙光", { hrKey: "boss:zhang" }),
  ];
  const plan = buildBatchPlan(rows);
  assert.deepEqual(plan.sendable.map((r) => r.num), [1, 3]);
  assert.deepEqual(plan.discarded.map((d) => [d.row.num, d.keepNum]), [[2, 1]]);
  assert.equal(plan.skipped.length, 0);

  const switched = buildBatchPlan(rows, { keepByHr: { "boss:li": 2 } });
  assert.deepEqual(switched.sendable.map((r) => r.num), [2, 3]);
  assert.deepEqual(switched.discarded.map((d) => [d.row.num, d.keepNum]), [[1, 2]]);

  const kept = buildBatchPlan(rows, { discardRestByHr: { "boss:li": false } });
  assert.deepEqual(kept.discarded, []);
  assert.deepEqual(kept.skipped.map((s) => [s.row.num, s.reason]), [[2, "hr-kept-other"]]);
});

test("buildBatchPlan：手填占位符跳过、认不出 HR 的同公司只发一条，超过单批上限不再跳过", () => {
  const rows = [
    makeRow(1, "郑州如阳"),
    makeRow(2, "甲", { hrKey: null, company: "甲" }),
    makeRow(3, "甲", { hrKey: null, company: "甲" }),
    makeRow(4, "乙", { hrKey: null, company: "乙" }),
  ];
  const plan = buildBatchPlan(rows, { manualMissing: { 1: ["{城市}"] } });
  assert.deepEqual(
    plan.skipped.map((s) => [s.row.num, s.reason]),
    [
      [1, "manual-placeholder"],
      [3, "same-company-unknown-hr"],
    ],
  );
  assert.deepEqual(plan.sendable.map((r) => r.num), [2, 4]);
  assert.deepEqual(plan.skipped[0].tokens, ["{城市}"]);

  // 预检拦下的行（HR 已拒绝/不合适、职位已失效）不进发送队列，按原因跳过
  const blockedPlan = buildBatchPlan(rows, {
    manualMissing: { 1: ["{城市}"] },
    blocked: { 2: "hr-rejected", 4: "job-offline" },
  });
  assert.deepEqual(
    blockedPlan.skipped.map((s) => [s.row.num, s.reason]),
    [
      [1, "manual-placeholder"],
      [2, "hr-rejected"],
      [4, "job-offline"],
    ],
  );
  assert.deepEqual(blockedPlan.sendable.map((r) => r.num), [3]);

  // 超过单批上限的行不再进跳过，全部进 sendable，由分批函数切开逐批自动执行
  const many = Array.from({ length: 5 }, (_, i) => makeRow(10 + i, `公司${i}`, { hrKey: `k${i}` }));
  const all = buildBatchPlan(many);
  assert.deepEqual(all.sendable.map((r) => r.num), [10, 11, 12, 13, 14]);
  assert.deepEqual(all.skipped, []);
  assert.deepEqual(
    splitIntoBatches(all.sendable, 2).map((b) => b.map((r) => r.num)),
    [[10, 11], [12, 13], [14]],
  );
});

test("splitIntoBatches：按单批上限顺序切批，空名单/非法上限回落默认", () => {
  const rows = Array.from({ length: 7 }, (_, i) => makeRow(i + 1, `公司${i}`));
  assert.deepEqual(
    splitIntoBatches(rows, 3).map((b) => b.map((r) => r.num)),
    [[1, 2, 3], [4, 5, 6], [7]],
  );
  assert.deepEqual(splitIntoBatches(rows, 20).map((b) => b.length), [7]);
  assert.deepEqual(splitIntoBatches([], 5), []);
  assert.deepEqual(splitIntoBatches(null, 5), []);
  assert.deepEqual(splitIntoBatches(rows, 0).map((b) => b.length), [7], "非法上限回落默认 20");
  const many = Array.from({ length: 45 }, (_, i) => makeRow(i + 1, `公司${i}`));
  assert.deepEqual(splitIntoBatches(many, -3).map((b) => b.length), [20, 20, 5]);
});

test("classifyChatCheck：未记录 / 已记录不再报 / 对方回复 / 认不出 / 不支持", () => {
  const rows = [
    { num: 1, platform: "boss", jobId: "j1", lastFollowupDate: null },
    { num: 2, platform: "boss", jobId: "j2", lastFollowupDate: "2026-12-26" },
    { num: 3, platform: "zhaopin", jobId: "j3", lastFollowupDate: null },
    { num: 4, platform: "liepin", jobId: "j4", lastFollowupDate: null },
    { num: 5, platform: "boss", jobId: "j5", lastFollowupDate: null },
    { num: 6, platform: "boss", jobId: "j6", lastFollowupDate: null },
    { num: 7, platform: "51job", jobId: null, lastFollowupDate: null },
  ];
  const sessions = [
    { platform: "boss", jobId: "j1", hrName: "张女士", lastText: "您好，想问下进度", lastDate: "2026-12-26", lastFrom: "me" },
    { platform: "boss", jobId: "j2", hrName: "李先生", lastText: "上次的消息", lastDate: "2026-12-26", lastFrom: "me" },
    { platform: "zhaopin", jobId: "j3", hrName: "王女士", lastText: "简历已收到", lastDate: "2026-12-29", lastFrom: "hr" },
    { platform: "liepin", jobId: "j4", hrName: "刘女士", lastText: "还在吗", lastDate: null, lastFrom: "me" },
    { platform: "boss", jobId: "j5", hrName: "赵先生", lastText: "之前沟通的岗位还在招吗", lastDate: "2026-12-15", lastFrom: "me" },
  ];
  const out = classifyChatCheck(rows, sessions);
  assert.deepEqual(out.map((x) => [x.num, x.kind]), [
    [1, "unrecorded"],
    [2, "none"],
    [3, "replied"],
    [4, "unknown"],
    [5, "unrecorded"],
    [6, "none"],
    [7, "unsupported"],
  ]);
  assert.equal(out[0].contact, "张女士");
  assert.equal(out[0].date, "2026-12-26");
  assert.equal(out[0].text, "您好，想问下进度");
});

test("HR 拒绝 / 不合适 / 平台已拒绝：归 rejected，不再当普通回复或要求继续跟进", () => {
  const rows = [
    { num: 1, platform: "boss", jobId: "j1", lastFollowupDate: null },
    { num: 2, platform: "boss", jobId: "j2", lastFollowupDate: null, status: "responded" },
    { num: 3, platform: "zhaopin", jobId: "j3", lastFollowupDate: null },
    { num: 4, platform: "boss", jobId: "j4", lastFollowupDate: "2026-12-20" },
    { num: 5, platform: "boss", jobId: "j5", lastFollowupDate: null },
  ];
  const sessions = [
    { platform: "boss", jobId: "j1", lastText: "不好意思，您的情况不太符合我们的要求", lastDate: "2026-12-31", lastFrom: "hr" },
    { platform: "boss", jobId: "j2", lastText: "岗位已经招满了，感谢关注", lastDate: "2026-12-30", lastFrom: "hr" },
    { platform: "zhaopin", jobId: "j3", lastText: "好的", lastDate: "2026-12-31", lastFrom: "me", rejected: true },
    { platform: "boss", jobId: "j4", lastText: "您好，我想跟进一下这个岗位的进度", lastDate: "2026-12-31", lastFrom: "me" },
    { platform: "boss", jobId: "j5", lastText: "方便发一份简历吗？", lastDate: "2026-12-31", lastFrom: "hr" },
  ];
  const out = classifyChatCheck(rows, sessions);
  assert.deepEqual(
    out.map((x) => [x.num, x.kind]),
    [
      [1, "rejected"],
      [2, "rejected"],
      [3, "rejected"],
      [4, "unrecorded"],
      [5, "replied"],
    ],
  );
  assert.equal(isHrRejectionText("不太合适，祝您找到好工作"), true);
  assert.equal(isHrRejectionText("方便发一份简历吗？"), false);
  // 与扩展侧判定同口径：同一组句子两边都判一致
  const bg = readFileSync(join(here, "../../../extension/background.js"), "utf8");
  const m = bg.match(/const SCAN_REJECTION_RE =\s*(\/[\s\S]*?\/);/);
  assert.ok(m, "background.js 缺 SCAN_REJECTION_RE");
  assert.equal(m[1], HR_REJECTION_RE.toString());
  assert.equal(HR_REJECTED_STATUS, "Rejected");
  assert.match(HR_REJECTED_STATUS_NOTE, /拒绝|不合适/);
  assert.match(CHAT_OFFLINE_STATUS_NOTE, /失效/);
});

test("系统提示语不算「对方已回复」：看不到内容/分不清谁发的（App 查看提示、附件、撤回）归 unknown，能看明白的（简历已发送/同意）归 none", () => {
  const rows = [
    { num: 1, platform: "liepin", jobId: "j1", lastFollowupDate: null },
    { num: 2, platform: "boss", jobId: "j2", lastFollowupDate: null },
    { num: 3, platform: "liepin", jobId: "j3", lastFollowupDate: null },
    { num: 4, platform: "boss", jobId: "j4", lastFollowupDate: null },
    { num: 5, platform: "boss", jobId: "j5", lastFollowupDate: null },
    { num: 6, platform: "boss", jobId: "j6", lastFollowupDate: null },
  ];
  const sessions = [
    {
      platform: "liepin",
      jobId: "j1",
      hrName: "曲先生",
      lastText: '不支持此消息查看，请登录"猎聘APP"查看消息内容！',
      lastDate: "2026-12-28",
      lastFrom: "hr",
    },
    { platform: "boss", jobId: "j2", hrName: "王女士", lastText: "对方已同意，您的附件简历已发送给对方", lastDate: "2026-12-28", lastFrom: "hr" },
    { platform: "liepin", jobId: "j3", hrName: "李先生", lastText: "方便的话明天下午两点电话聊一下", lastDate: "2026-12-28", lastFrom: "hr" },
    { platform: "boss", jobId: "j4", hrName: "张女士", lastText: "张三.pdf", lastDate: "2026-12-28", lastFrom: "hr" },
    // 撤回提示：DOM 没有 .message-status 会被当成对方发的，不能算「对方已回复」
    { platform: "boss", jobId: "j5", hrName: "朱女士", lastText: "你撤回了一条消息", lastDate: "2026-12-31", lastFrom: "hr" },
    // 我方发的撤回提示（lastIsSelf=true）同样不是一句跟进，归 unknown
    { platform: "boss", jobId: "j6", hrName: "钱女士", lastText: "你撤回了一条消息", lastDate: "2026-12-31", lastFrom: "me" },
  ];
  const out = classifyChatCheck(rows, sessions);
  assert.deepEqual(out.map((x) => [x.num, x.kind]), [
    [1, "unknown"],
    [2, "none"],
    [3, "replied"],
    [4, "unknown"],
    [5, "unknown"],
    [6, "unknown"],
  ]);
  assert.equal(isSystemNoticeText('不支持此消息查看，请登录"猎聘APP"查看消息内容！'), true);
  assert.equal(isSystemNoticeText("对方已同意，您的附件简历已发送给对方"), true);
  assert.equal(isSystemNoticeText("优先沟通"), true);
  assert.equal(isSystemNoticeText("你撤回了一条消息"), true);
  assert.equal(isSystemNoticeText("方便的话明天下午两点电话聊一下"), false);
  assert.equal(isSystemNoticeText(""), false);
  assert.equal(isSystemNoticeText(null), false);
});

test("三站系统消息不算「对方已回复」也不进「不支持/失败」：投递流水 / 简历通知 / 交换联系方式归 none，HR 问句与真话照常算回复", () => {
  const systemTexts = [
    // 智联：投递流水、更换沟通职位、催促提示
    "你投递了 研发部经理",
    "你投递了 高级产品经理",
    "你更换了与招聘者沟通的职位",
    "HR还未回复，再主动沟通一下吧~",
    "您已成功投递该职位",
    // BOSS / 猎聘：附件简历发送、查看、接收
    "对方已同意，您的附件简历已发送给对方",
    "您的附件简历已发送给对方",
    "对方已查看你的简历",
    "对方已查阅您的附件简历",
    "对方已接收你的附件简历",
    "对方已收到你的简历",
    "您已向对方发送了附件简历",
    "已向对方发送简历",
    "你已成功发送简历",
    "已发送附件简历",
    "优先沟通",
    // 联系方式交换
    "已交换电话",
    "已交换微信",
    "对方请求交换微信",
    "对方已同意与您交换电话",
    "你已成功交换微信",
    "已互换联系方式",
  ];
  for (const text of systemTexts) {
    assert.equal(isSystemNoticeText(text), true, `应是系统消息：${text}`);
    assert.equal(isOpaqueSystemNotice(text), false, `看得到内容的系统消息不进人工核对：${text}`);
  }
  // HR 真发的话不能被误伤
  for (const text of [
    "你投递了哪个岗位？",
    "你投递了哪个岗位",
    "你投递的简历我看到了",
    "你好，方便聊一下吗",
    "我收到你的简历了，方便聊聊吗",
    "你的简历已通过初筛，方便约面吗？",
    "简历已发你邮箱了，请查收",
    "对方已读不回怎么办",
  ]) {
    assert.equal(isSystemNoticeText(text), false, `不该当系统消息：${text}`);
  }
  // 看不到内容 / 分不清谁发的仍留给人工核对
  for (const text of ['不支持此消息查看，请登录"猎聘APP"查看消息内容！', "张三.pdf", "你撤回了一条消息"]) {
    assert.equal(isOpaqueSystemNotice(text), true, `应留给人工核对：${text}`);
  }

  const rows = [
    { num: 1, platform: "zhaopin", jobId: "j1", lastFollowupDate: null },
    { num: 2, platform: "zhaopin", jobId: "j2", lastFollowupDate: null },
    { num: 3, platform: "zhaopin", jobId: "j3", lastFollowupDate: null },
  ];
  const sessions = [
    { platform: "zhaopin", jobId: "j1", hrName: "孙雪梅", lastText: "你投递了 研发部经理", lastDate: "2026-12-29", lastFrom: "hr" },
    { platform: "zhaopin", jobId: "j2", hrName: "杜先生", lastText: "HR还未回复，再主动沟通一下吧~", lastDate: "2026-12-10", lastFrom: "hr" },
    { platform: "zhaopin", jobId: "j3", hrName: "金先生", lastText: "你投递了哪个岗位？", lastDate: "2026-12-11", lastFrom: "hr" },
  ];
  const out = classifyChatCheck(rows, sessions);
  assert.deepEqual(out.map((x) => [x.num, x.kind]), [
    [1, "none"],
    [2, "none"],
    [3, "replied"],
  ]);
  // 用户手动标记过的系统消息文案库：内置规则认不出的新文案，进库后同样归「无新情况」；
  // 只按整句精确匹配，HR 真说的别的话不受影响
  const learnedText = "提醒：对方暂未回复您的消息";
  const learnRows = [
    { num: 1, platform: "boss", jobId: "k1", lastFollowupDate: null },
    { num: 2, platform: "boss", jobId: "k2", lastFollowupDate: null },
  ];
  const learnSessions = [
    { platform: "boss", jobId: "k1", hrName: "张女士", lastText: learnedText, lastDate: "2026-12-30", lastFrom: "hr" },
    { platform: "boss", jobId: "k2", hrName: "张女士", lastText: "方便明天聊一下吗", lastDate: "2026-12-30", lastFrom: "hr" },
  ];
  assert.equal(isSystemNoticeText(learnedText), false, "这句先用内置规则认不出");
  assert.deepEqual(
    classifyChatCheck(learnRows, learnSessions).map((x) => [x.num, x.kind]),
    [
      [1, "replied"],
      [2, "replied"],
    ],
  );
  assert.deepEqual(
    classifyChatCheck(learnRows, learnSessions, { systemTexts: new Set([learnedText]) }).map((x) => [x.num, x.kind]),
    [
      [1, "none"],
      [2, "replied"],
    ],
  );
  // 库里的句子里多余空白不影响命中
  assert.equal(
    classifyChatCheck([learnRows[0]], learnSessions, { systemTexts: [`  ${learnedText}  `] })[0].kind,
    "none",
  );

  // 扩展侧 SCAN_SYSTEM_CARD_RE 与 web 侧 SYSTEM_NOTICE_RE 必须同口径
  const bg = repoFile("extension/background.js");
  const extMatch = bg.match(/const SCAN_SYSTEM_CARD_RE =\s*\/([^\n]+)\/i;/);
  assert.ok(extMatch, "找不到 SCAN_SYSTEM_CARD_RE");
  assert.equal(extMatch[1], SYSTEM_NOTICE_RE.source, "扩展与 web 侧的系统消息正则已不一致");
  assert.match(bg, /const SCAN_APPLIED_LOG_RE = \/\^\(\?:你\|您\)/);
  assert.match(bg, /const SCAN_SENT_LOG_RE = \/\^\(\?:你\|您\)/);
  assert.match(bg, /!isScanSystemNotice\(lastText\)/);
});

test("检查名单以当前跟进列表为准：已不在列表里的行（已放弃 / 已拒绝）剔掉，取不到最新列表时不过滤", () => {
  const rows = [{ num: 1 }, { num: 2 }, { num: 3 }];
  assert.deepEqual(
    keepStillTracked(rows, new Set([1, 3])).map((r) => r.num),
    [1, 3],
  );
  assert.deepEqual(keepStillTracked(rows, null).map((r) => r.num), [1, 2, 3]);
  assert.deepEqual(keepStillTracked(null, new Set([1])), []);
});

test("聊天记录补录备注与同 HR 放弃备注带来源前缀", () => {
  assert.equal(buildBackfillNotes("你好  在吗"), "聊天记录补录：你好 在吗");
  assert.equal(buildBackfillNotes("  "), "聊天记录补录（核对聊天记录发现）");
  assert.equal(buildSameHrDiscardNote(2103), "同一HR保留 #2103，其余标已放弃");
});

// ── 接线守卫：批量操作条 / 弹窗 / 扩展消息 / 中英文案键 ─────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const webSrc = (rel) => readFileSync(join(here, "../../src", rel), "utf8");
const repoFile = (rel) => readFileSync(join(here, "../../..", rel), "utf8");

test("跟进页接线：勾选列、批量操作条、两个批量弹窗都挂上了", () => {
  const view = webSrc("components/followups/followups-view.tsx");
  assert.match(view, /import \{ BatchCheckDialog \} from "@\/components\/followups\/batch-check-dialog"/);
  assert.match(view, /import \{ BatchAutoDialog \} from "@\/components\/followups\/batch-auto-dialog"/);
  assert.match(view, /data-row-check|selectRowAria|batch\.selectRowAria/);
  assert.match(view, /followups\.batch\.checkAll/);
  assert.match(view, /followups\.batch\.autoSelected/);
  assert.match(view, /followups\.batch\.row51Title/);
  assert.match(view, /<BatchCheckDialog/);
  assert.match(view, /<BatchAutoDialog/);
  // 展开行 colSpan 跟着多出来的勾选列 +1
  assert.match(view, /colSpan=\{COLUMNS\.length \+ 5\}/);
});

test("检查弹窗接线：调 followup-chat-check，补录走 /api/followups/log，改已回复走 /api/status", () => {
  const dlg = webSrc("components/followups/batch-check-dialog.tsx");
  assert.match(dlg, /type: "followup-chat-check"/);
  assert.match(dlg, /\/api\/followups\/log/);
  assert.match(dlg, /\/api\/status/);
  assert.match(dlg, /classifyChatCheck\(/);
  assert.match(dlg, /buildBackfillNotes\(/);
  assert.match(dlg, /CHAT_REPLIED_STATUS_NOTE/);
  // 处理完一批（补录 / 改已回复）不关窗：成功的行移出列表，窗口留给用户自己关；
  // 当前页签清空了就切到还有待处理项的页签（另一类结果 → 不支持 / 失败）
  assert.match(dlg, /const finishApplied = \(kind: "unrec" \| "replied" \| "rejected", doneNums: number\[\], failed: boolean\) => \{/);
  const faStart = dlg.indexOf("const finishApplied");
  const faEnd = dlg.indexOf("const applyBackfill", faStart);
  const faBody = dlg.slice(faStart, faEnd);
  assert.doesNotMatch(faBody, /onClose\(\)/, "补录 / 改为已回复后不得自动关窗");
  assert.match(faBody, /if \(remainingSelf === 0\) \{/);
  assert.match(faBody, /: remainingIssues > 0\s*\? "issues"/);
  assert.match(faBody, /const nextTab = \(\): typeof activeTab \| null =>/);
  assert.match(dlg, /setHandled\(nextHandled\)/);
  assert.match(dlg, /followups\.batch\.check\.allHandled/);
  // 检查结果每条可跳转到对应聊天窗口核对（复用既有 ChatJumpButton）
  assert.match(dlg, /import \{ ChatJumpButton \} from "@\/components\/followups\/chat-jump-button"/);
  assert.match(dlg, /<ChatJumpButton entry=\{x\.entry\} variant="row" onNotify=\{onToast\} \/>/);
  assert.equal((dlg.match(/<ChatJumpButton[\s>]/g) || []).length, 5, "未记录 / 对方已回复 / 已拒绝 / 职位已失效 / 失败 条目都应有聊天跳转入口");
  // 弹窗不超过视口、滚动条隐藏
  assert.match(dlg, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(dlg, /hide-scrollbar/);
});

test("已回复 / 面试中的行：对方回消息不再报「对方已回复」，归入无新情况；我方最后发仍算未记录", () => {
  const rows = [
    { num: 1, platform: "boss", jobId: "j1", lastFollowupDate: null, status: "applied" },
    { num: 2, platform: "boss", jobId: "j2", lastFollowupDate: null, status: "responded" },
    { num: 3, platform: "boss", jobId: "j3", lastFollowupDate: null, status: "Interview" },
    { num: 4, platform: "boss", jobId: "j4", lastFollowupDate: null, status: "responded" },
  ];
  const sessions = [
    { platform: "boss", jobId: "j1", lastText: "方便聊一下吗", lastDate: "2026-12-30", lastFrom: "hr" },
    { platform: "boss", jobId: "j2", lastText: "收到，谢谢", lastDate: "2026-12-30", lastFrom: "hr" },
    { platform: "boss", jobId: "j3", lastText: "约个时间面试", lastDate: "2026-12-30", lastFrom: "hr" },
    { platform: "boss", jobId: "j4", lastText: "您好，想再确认一下进度", lastDate: "2026-12-30", lastFrom: "me" },
  ];
  const out = classifyChatCheck(rows, sessions);
  assert.deepEqual(out.map((x) => [x.num, x.kind]), [
    [1, "replied"],
    [2, "none"],
    [3, "none"],
    [4, "unrecorded"],
  ]);
  assert.equal(isAlreadyRepliedStatus("responded"), true);
  assert.equal(isAlreadyRepliedStatus("INTERVIEW"), true);
  assert.equal(isAlreadyRepliedStatus("applied"), false);
  assert.equal(isAlreadyRepliedStatus(""), false);
  assert.equal(isAlreadyRepliedStatus(null), false);
});

test("已放弃 / 跳过的行不再出现在检查结果里：弹窗按最新跟进列表过滤名单，写回前再核对一次", () => {
  const dlg = webSrc("components/followups/batch-check-dialog.tsx");
  // 打开时和扫完时各重取一次当前跟进列表，scope 里的旧快照按 liveNums 过滤
  assert.match(dlg, /import \{[\s\S]*?keepStillTracked,[\s\S]*?\} from "@\/lib\/followup-batch\.mjs"/);
  assert.match(dlg, /const loadLiveNums = useCallback\(async \(\): Promise<Map<number, string> \| null> => \{/);
  assert.match(dlg, /fetch\("\/api\/followups\?full=1"\)/);
  assert.match(dlg, /const activeRows = useMemo\(\(\) => keepStillTracked\(scope\.rows, liveNums\), \[scope\.rows, liveNums\]\)/);
  // 弹窗开着期间别处改了状态（如改成跳过）：订阅数据变更事件重取名单，行随名单消失
  assert.match(dlg, /window\.addEventListener\("co-data-changed", onDataChanged\)/);
  assert.match(dlg, /window\.removeEventListener\("co-data-changed", onDataChanged\)/);
  // 补录 / 改为已回复 / 改为已拒绝 / 标记已回复 四个写入口都先重取最新名单，只动仍在跟进列表里的行
  // （同 HR 放弃写回已挪到独立弹窗 batch-same-hr-dialog.tsx，其写回入口单独断言）
  assert.equal((dlg.match(/const live = await loadLiveNums\(\);/g) || []).length, 4, "四个写回入口都要先核对最新名单");
  assert.match(dlg, /const targets = live \? picked\.filter\(\(x\) => live\.has\(x\.entry\.num\)\) : picked;/);
  assert.match(dlg, /if \(live && \(!live\.has\(num\) \|\| isAlreadyRepliedStatus\(live\.get\(num\)\)\)\) return;/);
  // 跟进页也订阅全局数据变更事件并重取，别处改了状态列表跟着更新
  const view = webSrc("components/followups/followups-view.tsx");
  assert.match(view, /window\.addEventListener\("co-data-changed", onDataChanged\)/);
  assert.match(view, /window\.removeEventListener\("co-data-changed", onDataChanged\)/);
});

test("已回复 / 面试中的行防回退：分类带当前状态、改为已回复跳过这类行、「标记已回复」不显示", () => {
  const dlg = webSrc("components/followups/batch-check-dialog.tsx");
  assert.match(dlg, /import \{[\s\S]*?isAlreadyRepliedStatus,[\s\S]*?\} from "@\/lib\/followup-batch\.mjs"/);
  // 分类时把当前状态一起传进去（最新名单优先）
  assert.match(dlg, /status: liveStatus\?\.get\(r\.entry\.num\) \?\? r\.entry\.status \?\? ""/);
  // 写回已回复时跳过已回复 / 面试中的行
  assert.match(dlg, /picked\.filter\(\(x\) => live\.has\(x\.entry\.num\) && !isAlreadyRepliedStatus\(live\.get\(x\.entry\.num\)\)\)/);
  // 「不支持 / 失败」页签里这类行不出现「标记已回复」按钮
  assert.match(dlg, /const isSettledRow = \(entry: CadenceEntry\) =>/);
  assert.match(dlg, /\{!isSettledRow\(x\.entry\) && \(/);
});

test("不支持 / 失败页签：逐条列出（含 51job），聊天看过回来可手动标记未跟进 / 已回复", () => {
  const dlg = webSrc("components/followups/batch-check-dialog.tsx");
  // 51job 不再只按平台汇总成一张卡，进逐行 issues，给聊天入口和手动标记
  assert.match(dlg, /kind: platform === "51job" \? "unsupported" : "failed"/);
  assert.doesNotMatch(dlg, /excludedCount > 0 && \(/);
  assert.match(dlg, /markIssue = async \(item: IssueItem, kind: "unfollowed" \| "replied"\)/);
  // 未跟进：不动数据，只从结果里划掉并持久化记住（见 followup-check-marks.test.mjs）
  assert.match(dlg, /onClick=\{\(\) => markIssue\(x, "unfollowed"\)\}/);
  assert.match(dlg, /saveIssueMark\(num, kind, item\.entry\.company, item\.reasonKey\)/);
  assert.match(dlg, /writeIssueMarks\(next\)/);
  assert.match(dlg, /followups\.batch\.check\.markedUnfollowedToast/);
  // 已回复：调 /api/status 改 Responded，并通知父级刷新
  assert.match(dlg, /onClick=\{\(\) => void markIssue\(x, "replied"\)\}/);
  assert.match(dlg, /status: "Responded", note: CHAT_REPLIED_STATUS_NOTE/);
  assert.match(dlg, /followups\.batch\.check\.respondedToast", \{ n: 1 \}/);
  // 文案键齐备（en/zh 一一对应由下面的文案测试兜底）
  for (const key of [
    "issuesHint",
    "issuesEmpty",
    "issuesAllHandled",
    "issuesHandledLine",
    "issueTagUnsupported",
    "markUnfollowed",
    "markReplied",
  ]) {
    assert.match(dlg, new RegExp(`followups\\.batch\\.check\\.${key}`), `缺少文案键 ${key}`);
  }
});

test("批量自动跟进弹窗接线：探测 HR 身份 → followup-send 逐条发 → 回填记录 / 放弃写 Discarded", () => {
  const dlg = webSrc("components/followups/batch-auto-dialog.tsx");
  assert.match(dlg, /type: "followup-hr-probe"/);
  assert.match(dlg, /type: "followup-send"/);
  assert.match(dlg, /\/api\/status/);
  assert.match(dlg, /status: "Discarded"/);
  assert.match(dlg, /\/api\/followups\/log/);
  assert.match(dlg, /buildBatchPlan\(/);
  assert.match(dlg, /buildSameHrDiscardNote\(/);
  assert.match(dlg, /\/config#followup/);
  // 没有默认折叠：不出现「展开其余 N 条」一类的收起交互
  assert.doesNotMatch(dlg, /展开其余/);
  // 弹窗不超过视口、滚动条隐藏
  assert.match(dlg, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(dlg, /hide-scrollbar/);
});

test("批量自动跟进自动连发：按单批上限切批，一批发完自动接下一批，不弹确认", () => {
  const dlg = webSrc("components/followups/batch-auto-dialog.tsx");
  // 预演与进度共用同一份切批结果（全部可发送行，不再因上限跳过）
  assert.match(dlg, /splitIntoBatches\(plan\.sendable, config\.maxPerBatch\)/);
  assert.doesNotMatch(dlg, /maxPerBatch: config\.maxPerBatch/, "buildBatchPlan 不再按上限截断");
  assert.doesNotMatch(dlg, /skip\.overLimit/);
  // 发送条目带批号，运行态记录总批数与批间提示
  assert.match(dlg, /batch: batchIndex/);
  assert.match(dlg, /totalBatches: batches\.length/);
  assert.match(dlg, /boundary: null/);
  // 跨批时进入批间等待：沿用同一随机间隔后直接开始下一条，不中断循环、不弹确认
  assert.match(dlg, /nextItem\.batch !== item\.batch/);
  assert.match(dlg, /run\.boundary = \{ from: item\.batch \+ 1, to: nextItem\.batch \+ 1 \}/);
  assert.match(dlg, /while \(Date\.now\(\) < until && !run\.stopped && aliveRef\.current\) await sleep\(250\)/);
  // 进度窗按批分组、显示第 X / K 批与批状态
  assert.match(dlg, /itemsByBatch/);
  assert.match(dlg, /followups\.batch\.progress\.batchPosition/);
  assert.match(dlg, /followups\.batch\.progress\.boundaryNext/);
  assert.match(dlg, /followups\.batch\.progress\.pausedBatch/);
  assert.match(dlg, /followups\.batch\.progress\.batchTag\.\$\{tagKind\}|followups\.batch\.progress\.batchTag\./);
  assert.match(dlg, /summaryPrefix", \{ batches: totalBatches \}/);
  // 预演窗按批分组并提示自动衔接
  assert.match(dlg, /followups\.batch\.auto\.willBatch/);
  assert.match(dlg, /followups\.batch\.auto\.batchHeading/);
  assert.match(dlg, /followups\.batch\.auto\.chainHint/);
  assert.match(dlg, /followups\.batch\.auto\.sendHeadingBatched/);
  assert.match(dlg, /followups\.batch\.auto\.batchPending/);

  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  const zhAt = cluster.indexOf("export const zh: Dict = {");
  assert.ok(zhAt > 0, "找不到 zh 段");
  const enPart = cluster.slice(0, zhAt);
  const zhPart = cluster.slice(zhAt);
  for (const key of [
    "auto.willBatch",
    "auto.batchHeading",
    "auto.batchMeta",
    "auto.batchPending",
    "auto.sendHeadingBatched",
    "auto.chainHint",
    "progress.batchPosition",
    "progress.batchTag.done",
    "progress.batchTag.now",
    "progress.batchTag.wait",
    "progress.boundaryNext",
    "progress.pausedBatch",
  ]) {
    assert.ok(enPart.includes(`"followups.batch.${key}"`), `en 缺 ${key}`);
    assert.ok(zhPart.includes(`"followups.batch.${key}"`), `zh 缺 ${key}`);
  }
  assert.ok(!enPart.includes('"followups.batch.auto.skip.overLimit"'), "旧的超上限跳过文案应删除");
  assert.ok(!zhPart.includes('"followups.batch.auto.skip.overLimit"'), "旧的超上限跳过文案应删除");
});

test("配置页接线：新增批量自动跟进设置卡片，读写 /api/followups/batch-config", () => {
  const form = webSrc("components/config-form.tsx");
  assert.match(form, /<BatchFollowupSettings \/>/);
  const comp = webSrc("components/followups/batch-followup-settings.tsx");
  assert.match(comp, /\/api\/followups\/batch-config/);
  assert.match(comp, /BATCH_INTERVAL_OPTIONS/);
});

test("扩展接线：后台有 followup-chat-check / followup-hr-probe，且三站扫描器都在", () => {
  const bg = repoFile("extension/background.js");
  assert.match(bg, /case "followup-chat-check":/);
  assert.match(bg, /case "followup-hr-probe":/);
  assert.match(bg, /function extScanBoss\(\)/);
  assert.match(bg, /function extScanZhaopin\(\)/);
  assert.match(bg, /function extScanLiepin\(\)/);
  assert.match(bg, /function ensureLiepinDrawerOpen\(/);
  // 扩展里三站扫的是消息列表摘要（不点进会话、不发消息）
  assert.match(bg, /\.friend-content/);
  assert.match(bg, /\.im-session-item/);
  assert.match(bg, /\.im-ui-contact-list-item/);
});

test("检查进度：三站动作逐个打勾，核对职位状态按已核对行数推进（不再只有一个总行数）", () => {
  // 5 行带职位编号：BOSS 2 行、智联 1 行、猎聘 2 行 → 动作数 4 + 5 + 7 = 16
  const payload = [
    { num: 1, platform: "boss" },
    { num: 2, platform: "boss" },
    { num: 3, platform: "zhaopin" },
    { num: 4, platform: "liepin" },
    { num: 5, platform: "liepin" },
  ];
  let st = initCheckProgress(payload);
  let sum = summarizeCheckProgress(st);
  assert.equal(sum.total, 16, "BOSS 4 + 智联 5 + 猎聘 7；检查没有准备话术动作");
  assert.equal(sum.completed, 0);
  assert.equal(sum.percent, 0);
  assert.deepEqual(
    sum.platforms.map((p) => [p.platform, p.status, p.steps.length]),
    [
      ["boss", "wait", 4],
      ["zhaopin", "wait", 5],
      ["liepin", "wait", 7],
    ],
  );
  assert.equal(sum.platforms[0].steps[3].code, "verifying");

  // BOSS：打开 → 等待 → 读取 → 逐行核对职位状态（2 行）
  st = applyCheckProgress(st, { platform: "boss", step: "opening", detail: "reuse" });
  st = applyCheckProgress(st, { platform: "boss", step: "waiting", count: 42 });
  st = applyCheckProgress(st, { platform: "boss", step: "reading", count: 42 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.completed, 2, "打开、等待已完成，正在读列表");
  assert.equal(sum.percent, 13);
  st = applyCheckProgress(st, { platform: "boss", step: "verifying", done: 1 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.current.platform, "boss");
  assert.equal(sum.current.step, "verifying");
  assert.equal(sum.percent, 22, "3 个动作 + 1/2 行 = 3.5 / 16");
  assert.equal(sum.platforms[0].steps[3].extra.done, 1);
  assert.equal(sum.platforms[0].steps[3].extra.rowTotal, 2);
  st = applyCheckProgress(st, { platform: "boss", step: "verifying", done: 2 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.percent, 25);
  st = applyCheckProgress(st, { platform: "boss", step: "done", done: 2 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.platforms[0].status, "done");
  assert.equal(sum.platforms[0].steps[3].extra.done, 2);
  assert.equal(sum.platforms[0].steps[3].extra.rowTotal, 2);
  assert.equal(sum.completed, 4);

  // 智联整站完成
  st = applyCheckProgress(st, { platform: "zhaopin", step: "opening", detail: "reuse" });
  st = applyCheckProgress(st, { platform: "zhaopin", step: "done", done: 1 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.completed, 9);
  assert.equal(sum.percent, 56);

  // 猎聘：逐条核对按会话数、核对职位状态按行数各自推进
  st = applyCheckProgress(st, { platform: "liepin", step: "opening", detail: "new" });
  st = applyCheckProgress(st, { platform: "liepin", step: "drawer" });
  st = applyCheckProgress(st, { platform: "liepin", step: "waiting", count: 30 });
  st = applyCheckProgress(st, { platform: "liepin", step: "expanding", count: 48 });
  st = applyCheckProgress(st, { platform: "liepin", step: "reading", count: 48 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.current.platform, "liepin");
  assert.equal(sum.current.step, "reading");
  assert.equal(sum.completed, 13);
  assert.equal(sum.percent, 81);
  st = applyCheckProgress(st, { platform: "liepin", step: "matching", sessionsDone: 0, sessionsTotal: 9 });
  st = applyCheckProgress(st, { platform: "liepin", step: "matching", sessionsDone: 3, sessionsTotal: 9 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.completed, 14);
  assert.equal(sum.percent, 90, "14 个动作 + 3/9 会话 = 14.33 / 16");
  st = applyCheckProgress(st, { platform: "liepin", step: "matching", sessionsDone: 9, sessionsTotal: 9 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.percent, 94);
  st = applyCheckProgress(st, { platform: "liepin", step: "verifying", done: 1 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.current.step, "verifying");
  assert.equal(sum.percent, 97, "15 个动作 + 1/2 行 = 15.5 / 16");
  assert.equal(sum.platforms[2].steps[6].extra.rowTotal, 2);
  st = applyCheckProgress(st, { platform: "liepin", step: "done", done: 2 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.completed, 16);
  assert.equal(sum.percent, 100);

  // 脏事件不动状态
  assert.equal(applyCheckProgress(st, { step: "opening" }), st);
  assert.equal(applyCheckProgress(st, { platform: "unknown", step: "opening" }), st);
  assert.equal(summarizeCheckProgress(null).percent, 0);
});

test("检查进度：某站没扫到时标出失败步骤（等情况归到等待列表），剩余动作跳过、继续下一站", () => {
  const payload = [
    { num: 1, platform: "boss" },
    { num: 2, platform: "boss" },
    { num: 3, platform: "zhaopin" },
    { num: 4, platform: "zhaopin" },
  ];
  let st = initCheckProgress(payload);
  let sum = summarizeCheckProgress(st);
  assert.equal(sum.total, 9, "BOSS 4 + 智联 5");

  st = applyCheckProgress(st, { platform: "boss", step: "opening", detail: "reuse" });
  st = applyCheckProgress(st, { platform: "boss", step: "done", done: 2 });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.completed, 4);
  assert.equal(sum.percent, 44);

  st = applyCheckProgress(st, { platform: "zhaopin", step: "opening", detail: "reuse" });
  st = applyCheckProgress(st, { platform: "zhaopin", step: "waiting" });
  st = applyCheckProgress(st, {
    platform: "zhaopin",
    step: "failed",
    done: 2,
    failedStep: "waiting",
    reason: "no-sessions",
  });
  sum = summarizeCheckProgress(st);
  assert.equal(sum.platforms[1].status, "failed");
  assert.equal(sum.platforms[1].step, "waiting");
  assert.deepEqual(
    sum.platforms[1].steps.map((s) => [s.code, s.status]),
    [
      ["opening", "done"],
      ["waiting", "fail"],
      ["expanding", "skip"],
      ["reading", "skip"],
      ["verifying", "skip"],
    ],
  );
  assert.equal(sum.platforms[1].steps[1].extra.reason, "no-sessions");
  assert.equal(sum.completed, 9, "失败站已了结，不把总进度卡在半路");
  assert.equal(sum.percent, 100);
});

test("检查进度接线：扩展逐站推送 → web-bridge 转发 → 弹窗订阅并渲染进度条/三站计数", () => {
  const bg = repoFile("extension/background.js");
  assert.match(bg, /function scanFollowupPlatforms\(platforms, opts\)/);
  assert.match(bg, /onProgress\(Object\.assign\(\{ platform, step, done: 0 \}/);
  assert.match(bg, /report\(key, "opening"\)/);
  assert.match(bg, /report\(key, "reading"\)/);
  assert.match(bg, /report\(key, "matching"/);
  assert.match(bg, /type: "followup-chat-progress"/);
  assert.match(bg, /scanFollowupPlatforms\(scanPlatformsOf\(rows\), \{ rows, onProgress \}\)/);
  // 逐行验活：每核完一行推一次 verifying，done 取已核行数；扫描成功的站最后才推 done 收尾
  assert.match(bg, /report\(key, "verifying", \{ done: Math\.min\(total, countedNums\.size\) \}\)/);
  assert.match(bg, /onVerified/);
  assert.match(bg, /if \(scanned\) report\(key, "done", \{ done: total \}\);/);
  // 验活已并进逐站扫描，两个入口不再各扫一遍
  assert.doesNotMatch(bg, /const offline = await checkRowsOffline\(rows\)/);

  const bridge = repoFile("extension/web-bridge.js");
  assert.match(bridge, /msg\.type === "followup-chat-progress"/);
  assert.match(bridge, /tag: `\$\{TAG\}:evt`, event: "followup-progress"/);

  const extBridge = webSrc("lib/ext-bridge.ts");
  assert.match(extBridge, /export function onExtEvent/);
  assert.match(extBridge, /__careerExt/);

  const dlg = webSrc("components/followups/batch-check-dialog.tsx");
  assert.match(dlg, /onExtEvent\(/);
  assert.match(dlg, /applyCheckProgress\(/);
  assert.match(dlg, /summarizeCheckProgress\(/);
  assert.match(dlg, /initCheckProgress\(payload\)/);
  assert.match(dlg, /<ScanActionsProgress summary=\{prog\} \/>/);
  assert.doesNotMatch(dlg, /animate-pulse rounded-full bg-brand/);

  // 检查与批量自动跟进共用同一个动作清单组件和同一套 i18n 键
  const shared = webSrc("components/followups/scan-actions-progress.tsx");
  assert.match(shared, /export function ScanActionsProgress/);
  assert.match(shared, /export function useScanActionText/);
  assert.match(shared, /style=\{\{ width: `\$\{summary\.percent\}%` \}\}/);
  assert.match(shared, /summary\.completed\} \/ \{summary\.total\}/);
  assert.match(shared, /followups\.batch\.scan\.step\./);
  assert.match(shared, /followups\.batch\.scan\.extra\.rows/);
  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  for (const key of ["verifying", "matching", "expanding", "waiting", "drawer"]) {
    const hits = cluster.split(`followups.batch.scan.step.liepin.${key}`).length - 1;
    assert.equal(hits, 2, `en/zh 各应有 liepin.${key} 动作文案`);
  }
});

test("识别招聘者进度：三站动作逐个打勾，展开会话计数随轮次涨，猎聘按会话比例推进", () => {
  let st = initAutoProbeProgress(["boss", "zhaopin", "liepin"], { prepTotal: 8 });
  let sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.total, 14, "准备话术 1 + BOSS 3 + 智联 4 + 猎聘 6");
  assert.equal(sum.completed, 0);
  assert.equal(sum.prep.status, "active");
  assert.deepEqual(
    sum.platforms.map((p) => [p.platform, p.status, p.steps.length]),
    [
      ["boss", "wait", 3],
      ["zhaopin", "wait", 4],
      ["liepin", "wait", 6],
    ],
  );

  // 准备话术：取到 4 / 8 条时总进度已开始动
  st = setAutoProbePrep(st, 4);
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.prep.done, 4);
  assert.equal(sum.percent, 4);
  st = setAutoProbePrep(st, 8);
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.prep.status, "done");
  assert.equal(sum.completed, 1);

  // BOSS：打开（复用已开标签页）→ 等待会话数据（42 条）→ 读取列表
  st = applyAutoProbeProgress(st, { platform: "boss", step: "opening", detail: "reuse" });
  st = applyAutoProbeProgress(st, { platform: "boss", step: "waiting", count: 42 });
  st = applyAutoProbeProgress(st, { platform: "boss", step: "reading" });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.current.platform, "boss");
  assert.equal(sum.current.step, "reading");
  assert.equal(sum.completed, 3, "准备 1 + BOSS 前 2 步");
  assert.deepEqual(
    sum.platforms[0].steps.map((s) => [s.code, s.status]),
    [
      ["opening", "done"],
      ["waiting", "done"],
      ["reading", "active"],
    ],
  );
  assert.equal(sum.platforms[0].steps[0].extra.detail, "reuse");
  assert.equal(sum.platforms[0].steps[1].extra.count, 42);
  st = applyAutoProbeProgress(st, { platform: "boss", step: "reading", count: 42 });
  st = applyAutoProbeProgress(st, { platform: "boss", step: "done" });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.platforms[0].status, "done");
  assert.equal(sum.platforms[0].steps[2].extra.count, 42);
  assert.equal(sum.completed, 4);

  // 智联：展开全部会话时「已加载 N 条」每轮更新，计数不能停着不动
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "opening", detail: "reuse" });
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "waiting", count: 20 });
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "expanding", count: 20 });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.current.platform, "zhaopin");
  assert.equal(sum.current.step, "expanding");
  assert.equal(sum.platforms[1].steps[2].extra.count, 20);
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "expanding", count: 40 });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.platforms[1].steps[2].extra.count, 40);
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "expanding", count: 60 });
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "reading", count: 60 });
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "done" });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.platforms[1].status, "done");
  assert.equal(sum.platforms[1].steps[3].extra.count, 60);

  // 猎聘：打开 → 展开抽屉 → 等待 → 展开联系人 → 读取 → 逐条核对（按会话比例计入总进度）
  st = applyAutoProbeProgress(st, { platform: "liepin", step: "opening", detail: "new" });
  st = applyAutoProbeProgress(st, { platform: "liepin", step: "drawer" });
  st = applyAutoProbeProgress(st, { platform: "liepin", step: "waiting", count: 30 });
  st = applyAutoProbeProgress(st, { platform: "liepin", step: "expanding", count: 48 });
  st = applyAutoProbeProgress(st, { platform: "liepin", step: "reading", count: 48 });
  st = applyAutoProbeProgress(st, { platform: "liepin", step: "matching", sessionsDone: 0, sessionsTotal: 30 });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.completed, 13);
  assert.equal(sum.current.platform, "liepin");
  assert.equal(sum.current.step, "matching");
  assert.equal(sum.platforms[2].steps[0].extra.detail, "new");

  st = applyAutoProbeProgress(st, { platform: "liepin", step: "matching", sessionsDone: 12, sessionsTotal: 30 });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.completed, 13);
  assert.equal(sum.percent, 96, "13 个动作 + 12/30 会话 = 13.4 / 14");
  assert.equal(sum.platforms[2].steps[5].extra.sessionsDone, 12);
  assert.equal(sum.platforms[2].steps[5].extra.sessionsTotal, 30);

  st = applyAutoProbeProgress(st, { platform: "liepin", step: "matching", sessionsDone: 30, sessionsTotal: 30 });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.percent, 100);
  st = applyAutoProbeProgress(st, { platform: "liepin", step: "done" });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.completed, 14);
  assert.equal(sum.percent, 100);

  // 脏事件不动状态
  assert.equal(applyAutoProbeProgress(st, { platform: "unknown", step: "opening" }), st);
  assert.equal(applyAutoProbeProgress(st, { step: "opening" }), st);
  assert.equal(applyAutoProbeProgress(null, { platform: "boss", step: "opening" }), null);
  assert.equal(summarizeAutoProbeProgress(null).percent, 0);
});

test("识别招聘者进度：某站失败时标出失败在哪一步，该站剩余动作跳过、继续下一站", () => {
  let st = initAutoProbeProgress(["boss", "zhaopin"], { prepTotal: 2 });
  st = setAutoProbePrep(st, 2);
  let sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.total, 8, "准备 1 + BOSS 3 + 智联 4");
  assert.equal(sum.completed, 1);

  st = applyAutoProbeProgress(st, { platform: "boss", step: "opening", detail: "new" });
  st = applyAutoProbeProgress(st, { platform: "boss", step: "waiting" });
  st = applyAutoProbeProgress(st, { platform: "boss", step: "failed", failedStep: "waiting", reason: "no-sessions" });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.platforms[0].status, "failed");
  assert.equal(sum.platforms[0].step, "waiting");
  assert.deepEqual(
    sum.platforms[0].steps.map((s) => [s.code, s.status]),
    [
      ["opening", "done"],
      ["waiting", "fail"],
      ["reading", "skip"],
    ],
  );
  assert.equal(sum.platforms[0].steps[1].extra.reason, "no-sessions");
  assert.equal(sum.completed, 4, "失败站已了结：准备 1 + BOSS 3");
  assert.equal(sum.percent, 50);

  // 下一站照常推进，最终 100%
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "opening", detail: "reuse" });
  st = applyAutoProbeProgress(st, { platform: "zhaopin", step: "done" });
  sum = summarizeAutoProbeProgress(st);
  assert.equal(sum.platforms[1].status, "done");
  assert.equal(sum.completed, 8);
  assert.equal(sum.percent, 100);

  // 重试识别（prepTotal=0）：准备话术动作视为已完成，不占待办
  let retry = initAutoProbeProgress(["boss"], { prepTotal: 0 });
  retry = applyAutoProbeProgress(retry, { platform: "boss", step: "opening" });
  const rsum = summarizeAutoProbeProgress(retry);
  assert.equal(rsum.total, 4);
  assert.equal(rsum.prep.status, "done");
  assert.equal(rsum.completed, 1);
});

test("识别进度接线：扩展 hr-probe 逐步上报（打开/等待/展开/读取/核对/失败步骤），弹窗订阅并渲染动作清单", () => {
  const bg = repoFile("extension/background.js");
  // 探测入口同样接进度回调（和检查聊天记录同一条通道）
  const probeAt = bg.indexOf('case "followup-hr-probe":');
  const probeBody = bg.slice(probeAt, bg.indexOf('case "followup-chat-open":', probeAt));
  assert.match(probeBody, /type: "followup-chat-progress"/);
  assert.match(probeBody, /onProgress/);
  assert.match(probeBody, /liepinBudgetMs: PROBE_LIEPIN_BUDGET_MS,\s*\n\s*onProgress/);
  // 每个动作都推一条：打开（复用/新建标签页）、等待列表、展开全部（已加载条数）、读取、猎聘抽屉
  assert.match(bg, /report\(key, "opening", \{ detail \}\)/);
  assert.match(bg, /note\("reuse"\)/);
  assert.match(bg, /note\("new"\)/);
  assert.match(bg, /report\(key, "drawer"\)/);
  assert.match(bg, /report\(key, "waiting"\)/);
  assert.match(bg, /report\(key, "waiting", \{ count: \w+ \}\)/);
  assert.match(bg, /report\(key, "expanding"\)/);
  assert.match(bg, /startScanRowCountTicker\(/);
  assert.match(bg, /report\(key, "expanding", \{ count \}\)/);
  // 失败事件带上是哪一步失败的（等待列表超时归到 waiting，其余归到当前动作）
  assert.match(bg, /const failedStep = scanError === "no-sessions" && waitTimedOut \? "waiting" : currentStep;/);
  assert.match(bg, /report\(key, "failed", \{ done: total, failedStep, reason: scanError \}\)/);

  const dlg = webSrc("components/followups/batch-auto-dialog.tsx");
  assert.match(dlg, /initAutoProbeProgress\(/);
  assert.match(dlg, /applyAutoProbeProgress\(/);
  assert.match(dlg, /summarizeAutoProbeProgress\(/);
  assert.match(dlg, /setAutoProbePrep\(/);
  assert.match(dlg, /onExtEvent\(/);
  assert.match(dlg, /"followup-progress"/);
  // 准备屏动作清单用两弹窗共用的组件，重新识别的紧凑进度条仍用同一份聚合数据
  assert.match(dlg, /<ScanActionsProgress summary=\{probeSum\} showPrep \/>/);
  assert.match(dlg, /style=\{\{ width: `\$\{probeSum\.percent\}%` \}\}/);
});

test("自动跟进失败诊断：首页 tab 不复用、下线岗位单独报 job-unavailable、no-input 带页面详情", () => {
  const bg = repoFile("extension/background.js");
  // 根路径 tab（站点首页，path=""）不能当同职位页复用："" 是任何路径的前缀
  assert.match(bg, /const key = urlMatchKey\(raw\);\s*if \(!key \|\| !key\.path\) return null;/);
  assert.match(bg, /if \(!k \|\| !k\.path \|\| k\.origin !== key\.origin\) return false;/);
  // 原始 URL 一起交给内容脚本，用来判断职位页有没有被重定向走
  assert.match(bg, /type: "followup-send", text, entryClicked, jobContact, url/);

  const send = repoFile("extension/followup-send.js");
  assert.match(send, /reason: "job-unavailable"/);
  assert.match(send, /function describePageState\(\)/);
  assert.match(send, /detail: `\$\{entryClicked \? "after-entry" : "job-page"\} \| \$\{describePageState\(\)\}`/);

  for (const rel of ["components/followups/batch-auto-dialog.tsx", "components/followups/auto-followup-dialog.tsx"]) {
    assert.match(webSrc(rel), /"job-unavailable"/, `${rel} 的原因码表缺 job-unavailable`);
  }
  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  const zhAt = cluster.indexOf("export const zh: Dict = {");
  assert.ok(cluster.slice(0, zhAt).includes('"followups.autoReason.job-unavailable"'), "en 缺 job-unavailable 文案");
  assert.ok(cluster.slice(zhAt).includes('"followups.autoReason.job-unavailable"'), "zh 缺 job-unavailable 文案");
});

test("岗位已下线：批量自动跟进把该行标成职位已失效（Expired），扩展把浏览器切回 career-ops 页面", () => {
  assert.equal(JOB_UNAVAILABLE_STATUS, "Expired");
  assert.ok(JOB_UNAVAILABLE_STATUS_NOTE.includes("岗位已下线"));

  const dlg = webSrc("components/followups/batch-auto-dialog.tsx");
  // 失败原因码 job-unavailable 时写 /api/status → Expired + 备注，并立刻刷新列表
  assert.match(dlg, /code === "job-unavailable"/);
  assert.match(dlg, /status: JOB_UNAVAILABLE_STATUS, note: JOB_UNAVAILABLE_STATUS_NOTE/);
  assert.match(dlg, /item\.expiredMark = await markJobExpired\(item\.row\.num\)/);
  assert.match(dlg, /followups\.batch\.progress\.expiredMarked/);
  assert.match(dlg, /followups\.batch\.progress\.expiredMarkFailed/);

  // 扩展：job-unavailable 时不等 5 秒停留，直接把焦点还给 career-ops 面板 tab
  const bg = repoFile("extension/background.js");
  assert.match(bg, /res\.reason === "job-unavailable"[\s\S]{0,260}refocusWebTab\(webTabId\)/);

  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  const zhAt = cluster.indexOf("export const zh: Dict = {");
  for (const key of ["expiredMarked", "expiredMarkFailed"]) {
    assert.ok(cluster.slice(0, zhAt).includes(`"followups.batch.progress.${key}"`), `en 缺 ${key}`);
    assert.ok(cluster.slice(zhAt).includes(`"followups.batch.progress.${key}"`), `zh 缺 ${key}`);
  }
});

test("文案：followups.batch.* 键在 en 与 zh 两块一一对应", () => {
  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  const zhAt = cluster.indexOf("export const zh: Dict = {");
  assert.ok(zhAt > 0, "找不到 zh 块");
  const enPart = cluster.slice(0, zhAt);
  const zhPart = cluster.slice(zhAt);
  const keysOf = (text) => new Set([...text.matchAll(/"(followups\.batch\.[a-zA-Z0-9_.]+)":/g)].map((m) => m[1]));
  const enKeys = keysOf(enPart);
  const zhKeys = keysOf(zhPart);
  assert.ok(enKeys.size > 50, `batch 文案键太少：${enKeys.size}`);
  const missingZh = [...enKeys].filter((k) => !zhKeys.has(k));
  const missingEn = [...zhKeys].filter((k) => !enKeys.has(k));
  assert.deepEqual(missingZh, [], `zh 缺键: ${missingZh.join(", ")}`);
  assert.deepEqual(missingEn, [], `en 缺键: ${missingEn.join(", ")}`);
});

test("扩展失败原因：按原因码给具体提示，未知码回落通用句；手动标记身份仍用通用键", () => {
  assert.equal(platformErrorTextKey("no-sessions"), "followups.batch.check.extensionNoSessions");
  assert.equal(platformErrorTextKey("drawer-unavailable"), "followups.batch.check.extensionDrawerUnavailable");
  assert.equal(platformErrorTextKey("scan-failed"), "followups.batch.check.extensionReason");
  assert.equal(platformErrorTextKey("Cannot access contents of the page"), "followups.batch.check.extensionReason");
  assert.equal(platformErrorTextKey(null), "followups.batch.check.extensionReason");
  assert.equal(platformErrorTextKey(undefined), "followups.batch.check.extensionReason");

  const dlg = webSrc("components/followups/batch-check-dialog.tsx");
  assert.match(dlg, /platformErrorTextKey\(platformErrors\[platform\]\)/);
  assert.match(dlg, /t\(x\.reasonTextKey \?\? x\.reasonKey\)/);
  // 之前按 extensionReason 确认过的行（本机标记）不因提示细化而重新冒出来
  assert.match(dlg, /reasonKey: "followups\.batch\.check\.extensionReason",\s*reasonTextKey:/);

  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  const zhAt = cluster.indexOf("export const zh: Dict = {");
  assert.ok(zhAt > 0, "找不到 zh 块");
  for (const key of ["extensionNoSessions", "extensionDrawerUnavailable"]) {
    assert.ok(cluster.slice(0, zhAt).includes(`"followups.batch.check.${key}"`), `en 缺 ${key}`);
    assert.ok(cluster.slice(zhAt).includes(`"followups.batch.check.${key}"`), `zh 缺 ${key}`);
  }
});

test("预计剩余时间：每条平均发送耗时 + 剩余条目之间的平均间隔，最后一条后不算等待", () => {
  // 1 条：只有发送耗时，没有间隔
  assert.equal(estimateBatchRemainingSeconds({ remaining: 1, sendAvgSeconds: 8, intervalMinSeconds: 30, intervalMaxSeconds: 60 }), 8);
  // 3 条：3×8 + 2×45 = 114
  assert.equal(
    estimateBatchRemainingSeconds({ remaining: 3, sendAvgSeconds: 8, intervalMinSeconds: 30, intervalMaxSeconds: 60 }),
    114,
  );
  // 没实测发送耗时时用默认值
  assert.equal(
    estimateBatchRemainingSeconds({ remaining: 2, intervalMinSeconds: 30, intervalMaxSeconds: 60 }),
    DEFAULT_SEND_SECONDS + (DEFAULT_SEND_SECONDS + 45),
  );
  // 脏输入不报错：没有剩余返回 0；间隔缺失按 0 算
  assert.equal(estimateBatchRemainingSeconds({ remaining: 0 }), 0);
  assert.equal(estimateBatchRemainingSeconds({ remaining: -2, sendAvgSeconds: 8 }), 0);
  assert.equal(estimateBatchRemainingSeconds({ remaining: 2, sendAvgSeconds: 8 }), 16);
  assert.equal(estimateBatchRemainingSeconds(), 0);
});

test("预计结束时刻：本地时钟 HH:MM 补零", () => {
  const at = new Date(2026, 11, 31, 9, 5, 30).getTime();
  assert.equal(formatEtaClock(at), "09:05");
  const late = new Date(2026, 11, 31, 14, 32, 0).getTime();
  assert.equal(formatEtaClock(late), "14:32");
});

test("批量自动跟进进度窗：显示预计结束时间与预计还需，运行中每秒刷新、暂停时改文案", () => {
  const dlg = webSrc("components/followups/batch-auto-dialog.tsx");
  assert.match(dlg, /estimateBatchRemainingSeconds/);
  assert.match(dlg, /formatEtaClock\(Date\.now\(\) \+ etaSeconds \* 1000\)/);
  assert.match(dlg, /run\.sendDurations\.push\(/);
  assert.match(dlg, /followups\.batch\.progress\.etaEnd/);
  assert.match(dlg, /followups\.batch\.progress\.etaRemaining/);
  assert.match(dlg, /followups\.batch\.progress\.etaPaused/);
  assert.match(dlg, /!current\.finished && !current\.paused/);
  assert.match(dlg, /setInterval\([\s\S]{0,220}1000\)/);

  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  const zhAt = cluster.indexOf("export const zh: Dict = {");
  assert.ok(zhAt > 0, "找不到 zh 块");
  for (const key of ["etaEnd", "etaRemaining", "etaPaused"]) {
    assert.ok(cluster.slice(0, zhAt).includes(`"followups.batch.progress.${key}"`), `en 缺 ${key}`);
    assert.ok(cluster.slice(zhAt).includes(`"followups.batch.progress.${key}"`), `zh 缺 ${key}`);
  }
});

test("批量自动跟进预演：探测失败/某站没扫到才提示原因并可重新识别，全认出时不显示", () => {
  const dlg = webSrc("components/followups/batch-auto-dialog.tsx");
  // 扩展返回的 platformErrors / platformCounts 收进 probeDiag；整体失败（超时/扩展没响应）也单独记
  assert.match(dlg, /diag\.platformErrors = stringRecord\(res\.platformErrors\)/);
  assert.match(dlg, /diag\.platformCounts = numberRecord\(res\.platformCounts\)/);
  assert.match(dlg, /diag\.failed = true/);
  // 只有整体失败、或某站没扫到且确有行因此认不出 HR 时才出提示条
  assert.match(dlg, /const showProbeNotice = probeDiag\.failed \|\| affectedPlatforms\.length > 0/);
  assert.match(dlg, /\{showProbeNotice && \(/);
  assert.match(dlg, /followups\.batch\.auto\.probePlatformFailed/);
  assert.match(dlg, /followups\.batch\.auto\.probeFailedTimeout/);
  assert.match(dlg, /followups\.batch\.auto\.probeFailed"/);
  // 「重新识别」只重跑探测，沿用已备好的基础行（不重新取话术），成功后重建分组
  assert.match(dlg, /const retryProbe = async \(\) => \{/);
  assert.match(dlg, /const base = baseRowsRef\.current;/);
  assert.match(dlg, /baseRowsRef\.current = prepped/);
  assert.match(dlg, /onClick=\{\(\) => void retryProbe\(\)\}/);
  assert.match(dlg, /followups\.batch\.auto\.probeRetry/);
  assert.match(dlg, /followups\.batch\.auto\.probeRetrying/);
  // 同公司重复被跳过的原因分三种：探测整体失败 / 该平台没扫到 / 正常情况说明同公司哪条会发（不说「没有聊天会话」）
  assert.match(dlg, /const unknownHrSkipText = \(s: PlanSkip\) => \{/);
  assert.match(dlg, /sameCompanyProbeTimeout/);
  assert.match(dlg, /sameCompanyProbeFailed/);
  assert.match(dlg, /sameCompanyKept/);
  assert.match(dlg, /const keeper = company \? plan\.sendable\.find/);
  // 跳过原因里的保留编号 #N 可点击打开那条职位页
  assert.match(dlg, /const skipReasonNode = \(s: PlanSkip\) => \{/);
  assert.match(dlg, /\{skipReasonNode\(s\)\}/);
  assert.match(dlg, /href=\{keeper\.url\}/);

  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  assert.ok(cluster.includes("同公司已有 #{num} 会发，先只发一条"), "缺同公司保留行的跳过文案");
  assert.ok(!cluster.includes("没有聊天会话"), "同公司重复的跳过原因不再写「没有聊天会话」");
  assert.ok(cluster.includes("身份没取到（{platform}没扫到）· 先按同公司只发一条"), "缺平台没扫到的跳过文案");
  assert.ok(cluster.includes("身份没取到（探测超时）· 先按同公司只发一条"), "缺探测超时的跳过文案");
  assert.ok(cluster.includes("重新识别"), "缺重新识别按钮文案");
});

test("批量自动跟进：职位名称可点击跳转职位页（跳过/待发送/进度/放弃/跳过列表共用 JobTitleLink）", () => {
  const dlg = webSrc("components/followups/batch-auto-dialog.tsx");
  assert.match(dlg, /function JobTitleLink\(\{ row, className \}/);
  assert.match(dlg, /href=\{row\.url\}/);
  assert.match(dlg, /target="_blank"/);
  assert.ok((dlg.match(/<JobTitleLink row=/g) || []).length >= 5, "各处行列表的职位名都要可点");
});

test("查同 HR 沟通信号：四站职位页按钮文案（继续沟通 / 继续聊 / 已投递）判定已沟通，初始按钮为未沟通，读不到为未判定", () => {
  assert.equal(sameHrTalkSignal("boss", "继续沟通", false), "yes");
  assert.equal(sameHrTalkSignal("boss", "立即沟通", false), "no");
  assert.equal(sameHrTalkSignal("boss", "", true), "yes");
  assert.equal(sameHrTalkSignal("boss", "", false), "na");
  assert.equal(sameHrTalkSignal("zhaopin", "继续沟通", false), "yes");
  assert.equal(sameHrTalkSignal("zhaopin", "立即沟通", false), "no");
  assert.equal(sameHrTalkSignal("liepin", "继续聊", false), "yes");
  assert.equal(sameHrTalkSignal("liepin", "立即沟通", false), "no");
  assert.equal(sameHrTalkSignal("51job", "已投递", false), "yes");
  assert.equal(sameHrTalkSignal("51job", "立即投递", false), "no");
  assert.equal(sameHrTalkSignal("51job", "", false), "na");
  assert.equal(sameHrTalkSignal("unknown", "继续沟通", false), "no");
});

test("查同 HR 公司归一键：统一全半角与空白，不跨公司猜", () => {
  assert.equal(sameHrCompanyKey(" 吉客印（郑州）数字科技 "), sameHrCompanyKey("吉客印(郑州)数字科技"));
  assert.notEqual(sameHrCompanyKey("吉客印"), sameHrCompanyKey("吉客印（郑州）数字科技有限公司"));
  assert.equal(sameHrCompanyKey(null), "");
});

test("查同 HR 归组：同平台 + 同公司 + 同招聘者才成组；跨平台 / 不同 HR 不并组；读不到招聘者的行进无法判定", () => {
  const rows = [
    { num: 1443, company: "吉客印", platform: "boss", role: "FDE" },
    { num: 1361, company: "吉客印", platform: "boss", role: "架构师" },
    { num: 1500, company: "吉客印", platform: "boss", role: "别的 HR" },
    { num: 1600, company: "吉客印", platform: "zhaopin", role: "智联张先生 A" },
    { num: 1700, company: "吉客印", platform: "zhaopin", role: "智联张先生 B" },
    { num: 1800, company: "河南卓米", platform: "liepin", role: "产品" },
    { num: 1900, company: "河南卓米", platform: "liepin", role: "研发" },
    { num: 2000, company: "打不开", platform: "boss", role: "失效" },
    { num: 2100, company: "无招聘者", platform: "boss", role: "无" },
    { num: 2200, company: "没结果", platform: "boss", role: "缺" },
  ];
  const results = {
    1443: { ok: true, hrName: "张先生", hrTitle: "HRBP", company: "吉客印", cta: "继续沟通" },
    1361: { ok: true, hrName: "张先生", hrTitle: "HRBP", company: "吉客印", cta: "立即沟通" },
    1500: { ok: true, hrName: "李女士", company: "吉客印", cta: "继续沟通" },
    1600: { ok: true, hrName: "张先生", company: "吉客印", cta: "立即沟通" },
    1700: { ok: true, hrName: "张先生", company: "吉客印", cta: "继续沟通" },
    1800: { ok: true, hrName: "王女士", hrTitle: "HR", company: "河南卓米", cta: "继续聊" },
    1900: { ok: true, hrName: "王女士", hrTitle: "HR", company: "河南卓米", cta: "" },
    2000: { ok: false, reason: "job-offline" },
    2100: { ok: true, hrName: "", company: "无招聘者", cta: "继续沟通" },
  };
  const out = buildSameHrGroups(rows, results);
  assert.equal(out.groups.length, 3);
  const summarized = out.groups.map((g) => [g.hrKey, g.rows.map((r) => r.num)]);
  assert.deepEqual(summarized, [
    ["boss|吉客印|张先生", [1443, 1361]],
    ["zhaopin|吉客印|张先生", [1600, 1700]],
    ["liepin|河南卓米|王女士", [1800, 1900]],
  ]);
  const boss = out.groups[0];
  assert.equal(boss.hrName, "张先生");
  assert.equal(boss.hrTitle, "HRBP");
  assert.equal(boss.platform, "boss");
  assert.equal(boss.rows[0].talk, "yes");
  assert.equal(boss.rows[0].signal, "继续沟通");
  assert.equal(boss.rows[1].talk, "no");
  assert.equal(out.groups[2].rows[0].talk, "yes");
  assert.equal(out.groups[2].rows[1].talk, "na");
  assert.deepEqual(out.unique.map((r) => r.num), [1500]);
  assert.deepEqual(
    out.unknown.map((u) => [u.row.num, u.reason]),
    [
      [2000, "job-offline"],
      [2100, "no-recruiter"],
      [2200, "fetch-failed"],
    ],
  );
  // 公司名用页面值回填进分组（空则回落 tracker 公司）
  const fallback = buildSameHrGroups(
    [
      { num: 1, company: "跳槽网", platform: "boss", role: "a" },
      { num: 2, company: "跳槽网", platform: "boss", role: "b" },
    ],
    {
      1: { ok: true, hrName: "陈先生", company: "", cta: "继续沟通" },
      2: { ok: true, hrName: "陈先生", company: "", cta: "立即沟通" },
    },
  );
  assert.equal(fallback.groups[0].company, "跳槽网");
  assert.deepEqual(buildSameHrGroups([], {}), { entries: [], groups: [], unknown: [], unique: [] });
});

test("查同 HR 无法判定原因码映射到各自文案键", () => {
  assert.equal(sameHrReasonKey("no-recruiter"), "followups.batch.sameHr.reason.noRecruiter");
  assert.equal(sameHrReasonKey("job-offline"), "followups.batch.sameHr.reason.jobOffline");
  assert.equal(sameHrReasonKey("blocked"), "followups.batch.sameHr.reason.blocked");
  assert.equal(sameHrReasonKey("fetch-failed"), "followups.batch.sameHr.reason.fetchFailed");
  assert.equal(sameHrReasonKey("http-403"), "followups.batch.sameHr.reason.fetchFailed");
  assert.equal(sameHrReasonKey("no-url"), "followups.batch.sameHr.reason.noUrl");
  assert.equal(sameHrReasonKey("login-required"), "followups.batch.sameHr.reason.loginRequired");
  assert.equal(sameHrReasonKey("ext-unavailable"), "followups.batch.sameHr.reason.extUnavailable");
  assert.equal(sameHrReasonKey("whatever"), "followups.batch.sameHr.reason.other");
});

test("查同 HR 保留哪个：用户选过的优先，否则默认保留职位页显示已沟通的那条，再退第一条", () => {
  const group = {
    key: "boss|吉客印|张先生",
    rows: [
      { num: 1361, talk: "no" },
      { num: 1443, talk: "yes" },
      { num: 1472, talk: "na" },
    ],
  };
  assert.equal(sameHrKeptNum(group, {}), 1443);
  assert.equal(sameHrKeptNum(group, { [group.key]: 1361 }), 1361);
  assert.equal(sameHrKeptNum(group, { [group.key]: 9999 }), 1443);
  // 没有已沟通的行 → 第一条
  assert.equal(sameHrKeptNum({ key: "k", rows: [{ num: 1, talk: "no" }, { num: 2, talk: "na" }] }, {}), 1);
  assert.equal(sameHrKeptNum({ key: "k", rows: [] }, {}), null);
  assert.equal(sameHrKeptNum(null, {}), null);
});

test("查同 HR 放弃计划：每组保留 1 条，其余进 discards 并带保留行号", () => {
  const groups = [
    {
      key: "boss|吉客印|张先生",
      rows: [
        { num: 1443, talk: "yes" },
        { num: 1361, talk: "no" },
        { num: 1472, talk: "no" },
      ],
    },
    { key: "liepin|卓米|王女士", rows: [{ num: 4, talk: "no" }, { num: 5, talk: "yes" }] },
  ];
  const plan = buildSameHrDiscardPlan(groups, {});
  assert.deepEqual(plan.keepNums, [1443, 5]);
  assert.deepEqual(
    plan.discards.map((d) => [d.row.num, d.keepNum]),
    [
      [1361, 1443],
      [1472, 1443],
      [4, 5],
    ],
  );
  const picked = buildSameHrDiscardPlan(groups, { "boss|吉客印|张先生": 1361 });
  assert.deepEqual(picked.keepNums, [1361, 5]);
  assert.deepEqual(
    picked.discards.map((d) => d.row.num),
    [1443, 1472, 4],
  );
  assert.deepEqual(buildSameHrDiscardPlan([], {}), { keepNums: [], discards: [] });
});

test("查同 HR 进度：四站统一 打开 → 读取（按行数折算）→ 归组，51job 也在内", () => {
  assert.deepEqual([...SAME_HR_PLATFORM_ORDER], ["boss", "zhaopin", "liepin", "51job"]);
  let st = initSameHrProgress([
    { num: 1, platform: "boss" },
    { num: 2, platform: "boss" },
    { num: 3, platform: "51job" },
    { num: 4, platform: "other" },
  ]);
  assert.deepEqual(st.order, ["boss", "51job"]);
  assert.equal(st.actionTotal, 6);
  assert.equal(st.rowTotals.boss, 2);
  assert.equal(st.rowTotals["51job"], 1);
  let sum = summarizeSameHrProgress(st);
  assert.equal(sum.total, 6);
  assert.equal(sum.completed, 0);
  st = applySameHrProgress(st, { platform: "boss", step: "opening", detail: "reuse" });
  st = applySameHrProgress(st, { platform: "boss", step: "reading", done: 1, rowTotal: 2, rowLabel: "FDE（#1）" });
  sum = summarizeSameHrProgress(st);
  assert.equal(sum.current.platform, "boss");
  assert.equal(sum.current.extra.rowLabel, "FDE（#1）");
  assert.equal(sum.current.extra.rowTotal, 2);
  const readingStep = sum.platforms[0].steps.find((s) => s.code === "reading");
  assert.equal(readingStep.status, "active");
  assert.equal(readingStep.extra.rowTotal, 2);
  assert.equal(sum.completed, 1);
  assert.equal(sum.percent, 25); // (1 + 1/2) / 6
  st = applySameHrProgress(st, { platform: "boss", step: "grouping" });
  st = applySameHrProgress(st, { platform: "boss", step: "done" });
  st = applySameHrProgress(st, { platform: "51job", step: "failed", failedStep: "opening", reason: "tab-open-failed" });
  sum = summarizeSameHrProgress(st);
  assert.equal(sum.completed, 6);
  assert.equal(sum.percent, 100);
  assert.equal(sum.platforms[1].status, "failed");
  assert.equal(sum.platforms[1].steps.find((s) => s.code === "opening").status, "fail");
});

test("查同 HR 接线：独立弹窗读进度、归组默认选已沟通、确认写 Discarded（带保留备注）；跟进页独立入口含四站", () => {
  const dlg = webSrc("components/followups/batch-same-hr-dialog.tsx");
  assert.match(dlg, /type: "followup-same-hr-check"/);
  assert.match(dlg, /initSameHrProgress\(payload\)/);
  assert.match(dlg, /applySameHrProgress\(prev, data\)/);
  assert.match(dlg, /summarizeSameHrProgress\(progress\)/);
  assert.match(dlg, /buildSameHrGroups\(checkRows, byNum\)/);
  assert.match(dlg, /sameHrKeptNum\(g, keepByHr\)/);
  assert.match(dlg, /buildSameHrDiscardPlan\(groups, keepByHr\)/);
  assert.match(dlg, /buildSameHrDiscardNote\(item\.keepNum\)/);
  assert.match(dlg, /status: "Discarded"/);
  assert.match(dlg, /onExtEvent\(\(event, data\) =>/);
  assert.match(dlg, /const loadLiveNums = useCallback/);
  assert.equal((dlg.match(/const live = await loadLiveNums\(\);/g) || []).length, 2, "两处写回（放弃 + 下线失效）都先核对最新名单");
  assert.match(dlg, /SAME_HR_OFFLINE_STATUS_NOTE/);
  assert.match(dlg, /JOB_UNAVAILABLE_STATUS/);
  assert.match(dlg, /status: JOB_UNAVAILABLE_STATUS, note: SAME_HR_OFFLINE_STATUS_NOTE/);
  assert.match(dlg, /t\("followups\.batch\.sameHr\.offlineMarked"/);
  assert.equal(SAME_HR_OFFLINE_STATUS_NOTE, "查同 HR 多职位：职位已下线");
  assert.equal(JOB_UNAVAILABLE_STATUS, "Expired");
  assert.match(dlg, /window\.addEventListener\("co-data-changed", onDataChanged\)/);
  assert.match(dlg, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(dlg, /hide-scrollbar/);
  assert.match(dlg, /stepKey=\{sameHrStepKey\}/);
  assert.match(dlg, /showRowLabel/);
  // 跟进页：独立入口按钮（全部 / 已选）+ 独立弹窗挂载，四站全纳入（含 51job）
  const view = webSrc("components/followups/followups-view.tsx");
  assert.match(view, /import \{ BatchSameHrDialog \} from "@\/components\/followups\/batch-same-hr-dialog"/);
  assert.match(view, /SAME_HR_PLATFORM_ORDER\.includes\(platformKeyFor\(e\.postingUrl \?\? null\)\)/);
  assert.match(view, /t\("followups\.batch\.sameHr\.buttonSelected"/);
  assert.match(view, /t\("followups\.batch\.sameHr\.buttonAll"/);
  assert.match(view, /<BatchSameHrDialog/);
  // 进度组件：reading 也按 done / rowTotal 显示行数，可换动作文案键与当前行
  const prog = webSrc("components/followups/scan-actions-progress.tsx");
  assert.match(prog, /code === "verifying" \|\| code === "reading"\) && typeof extra\.rowTotal === "number"/);
  assert.match(prog, /followups\.batch\.sameHr\.currentRow/);
  assert.match(prog, /options\?: \{ stepKey\?:/);
  // 扩展：新消息分支 + 四站读取（页面上下文 fetch / 51job 后台标签页渲染）
  const bg = repoFile("extension/background.js");
  assert.match(bg, /case "followup-same-hr-check":/);
  const caseAt = bg.indexOf('case "followup-same-hr-check":');
  const caseBody = bg.slice(caseAt, bg.indexOf('case "followup-hr-probe":', caseAt));
  assert.match(caseBody, /SAME_HR_PLATFORM_ORDER/);
  assert.match(caseBody, /sameHrRead51Job\(/);
  assert.match(caseBody, /sameHrReadBoss\(/);
  assert.match(caseBody, /sameHrReadViaFetch\(/);
  assert.match(bg, /function extSameHrReadBossDom\(\)/);
  assert.match(bg, /function extSameHr51JobProbe\(\)/);
  assert.match(bg, /sameHr51JobWaitReady\(/);
  assert.match(caseBody, /followup-chat-progress/);
  assert.match(bg, /function extSameHrFetchParse\(site, url\)/);
  assert.match(bg, /data-isfriend/);
  assert.match(bg, /summary-planes__action/);
  assert.match(bg, /chat-chat/);
  assert.match(bg, /recruiterName/);
  assert.match(bg, /function extSameHrRead51Job\(\)/);
  assert.match(bg, /apply-btn-new/);
  // 文案键 en/zh 成对
  const cluster = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");
  const zhAt = cluster.indexOf("export const zh: Dict = {");
  assert.ok(zhAt > 0, "找不到 zh 块");
  const enPart = cluster.slice(0, zhAt);
  const zhPart = cluster.slice(zhAt);
  const enKeys = [...new Set(enPart.match(/"followups\.batch\.sameHr\.[^"]+"/g) || [])].map((s) => s.slice(1, -1));
  const zhKeys = [...new Set(zhPart.match(/"followups\.batch\.sameHr\.[^"]+"/g) || [])].map((s) => s.slice(1, -1));
  assert.ok(enKeys.length >= 40, "sameHr 文案键数量不足");
  assert.deepEqual(enKeys.sort(), zhKeys.sort(), "en / zh 的 sameHr 文案键必须一一对应");
});

