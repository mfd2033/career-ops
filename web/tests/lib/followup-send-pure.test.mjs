// followup-send-pure 纯逻辑单测：三站识别、话术压行、输入框/发送按钮候选打分、
// 发送结果核对、联系人挑选、备注模板。
//
// 这些判断决定「自动跟进」会不会点错按钮、会不会把没发出去的消息报成成功，
// 所以逐条钉住：显隐/只读/搜索框必须被挡、投递类按钮必须被挡、两项回读缺一不可。
//
// Run:  node --test web/tests/lib/followup-send-pure.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "followup-send-pure.js")).href);
const {
  SITES,
  JOB_CONTACT_SELECTORS,
  siteForUrl,
  joinMessage,
  placeholderTokens,
  fingerprint,
  isJobPosterName,
  extractJobPosterName,
  scoreInputCandidate,
  scoreSendCandidate,
  pickInputCandidate,
  pickSendCandidate,
  pickContactCandidate,
  pickChatScope,
  verifySend,
} = mod.default ?? mod;

/** 一个「长得像聊天框」的基准描述，各用例按需覆盖字段。 */
const chatBox = (over = {}) => ({
  tag: "textarea",
  type: "",
  contentEditable: false,
  visible: true,
  width: 320,
  height: 60,
  bottomGap: 60,
  placeholder: "输入消息…",
  classText: "chat-input",
  idText: "",
  ariaLabel: "",
  readOnly: false,
  disabled: false,
  ...over,
});

// ---- 站点识别 --------------------------------------------------------------

test("三站表只认这三家，子域也算", () => {
  assert.deepEqual(
    SITES.map((s) => s.host),
    ["zhipin.com", "liepin.com", "zhaopin.com"],
  );
  assert.equal(siteForUrl("https://www.zhipin.com/job_detail/abc.html").id, "boss");
  assert.equal(siteForUrl("https://m.zhipin.com/wapi/x").id, "boss");
  assert.equal(siteForUrl("https://www.liepin.com/job/123.shtml").id, "liepin");
  assert.equal(siteForUrl("https://c.liepin.com/im/chat").id, "liepin");
  assert.equal(siteForUrl("https://jobs.zhaopin.com/CC123.htm").id, "zhaopin");
});

test("企业官网与非法输入一律返回 null（回落复制+打开）", () => {
  assert.equal(siteForUrl("https://careers.tencent.com/job/1"), null);
  assert.equal(siteForUrl("https://www.meituan.com/jobs/2"), null);
  assert.equal(siteForUrl("javascript:alert(1)"), null);
  assert.equal(siteForUrl("not a url"), null);
  assert.equal(siteForUrl(""), null);
  assert.equal(siteForUrl(null), null);
  // 后缀匹配不能把 zhipin.com.evil.cn 当成 BOSS
  assert.equal(siteForUrl("https://www.zhipin.com.evil.cn/job/1"), null);
});

// ---- 文本规整 --------------------------------------------------------------

test("多行话术压成一行：空行丢掉、空白压缩，字一个不丢", () => {
  const raw = "您好，我是候选人\r\n\r\n我有 16 年经验   PMP\n\n这个岗位还在招人吗？";
  assert.equal(joinMessage(raw), "您好，我是候选人 我有 16 年经验 PMP 这个岗位还在招人吗？");
});

test("joinMessage 对单行文本是恒等（除首尾空白）", () => {
  assert.equal(joinMessage("  你好  "), "你好");
  assert.equal(joinMessage(null), "");
});

test("占位符枚举：去重、保序", () => {
  assert.deepEqual(placeholderTokens("你好{城市}，{城市}这个岗位{时间}还在招吗"), ["{城市}", "{时间}"]);
  assert.deepEqual(placeholderTokens("没有占位符"), []);
});

test("指纹取末 24 个非空白字符；太短返回空串", () => {
  assert.equal(fingerprint("这个岗位还在招人吗？"), "这个岗位还在招人吗？");
  assert.equal(fingerprint("一二三四五"), "一二三四五");
  assert.equal(fingerprint("短"), "");
  // 长文本只留末尾 24 字：会话列表预览里的同模板话术不会整句撞上
  assert.equal(
    fingerprint("您好，我是候选人，想跟进一下简历筛选的进度 这个岗位目前还在招人吗？方便的话可以约个时间聊聊。"),
    "个岗位目前还在招人吗？方便的话可以约个时间聊聊。",
  );
});

// ---- 输入框打分 ------------------------------------------------------------

test("贴底的多行聊天框能过阈值", () => {
  assert.ok(scoreInputCandidate(chatBox()) >= 5);
});

test("隐藏 / 只读 / 禁用的输入框直接判死", () => {
  assert.equal(scoreInputCandidate(chatBox({ visible: false })), -1);
  assert.equal(scoreInputCandidate(chatBox({ readOnly: true })), -1);
  assert.equal(scoreInputCandidate(chatBox({ disabled: true })), -1);
  assert.equal(scoreInputCandidate(chatBox({ height: 4 })), -1);
  assert.equal(scoreInputCandidate(null), -1);
});

test("页面搜索框不当聊天框", () => {
  const search = chatBox({ tag: "input", type: "text", placeholder: "搜索职位", classText: "search-input", bottomGap: 120 });
  assert.ok(scoreInputCandidate(search) < 5, `搜索框不该过阈值，实得 ${scoreInputCandidate(search)}`);
  // 单行输入框只靠位置与尺寸，不给高分
  const bare = chatBox({ tag: "input", type: "text", placeholder: "", classText: "", bottomGap: 60 });
  assert.ok(scoreInputCandidate(bare) < 5);
});

test("页面顶部的「聊天」搜索框即使类名带 chat 也不当聊天框", () => {
  // BOSS 聊天页实测：侧栏搜索框 class 里有 chat/search，位置在页面顶部。
  const topSearch = chatBox({
    tag: "input",
    type: "text",
    placeholder: "搜索",
    classText: "chat-search-input",
    bottomGap: 1000,
  });
  assert.ok(scoreInputCandidate(topSearch) < 5, `顶部搜索框不该过阈值，实得 ${scoreInputCandidate(topSearch)}`);
  const editor = chatBox({ contentEditable: true, classText: "chat-input", bottomGap: 40 });
  assert.equal(pickInputCandidate([topSearch, editor]).index, 1);
});

test("pickInputCandidate 取分最高的那个，全不达标返回 null", () => {
  const list = [
    chatBox({ visible: false }),
    chatBox({ tag: "input", type: "text", placeholder: "搜索", classText: "search", bottomGap: 40 }),
    chatBox({ bottomGap: 40 }),
  ];
  const best = pickInputCandidate(list);
  assert.equal(best.index, 2);
  assert.equal(pickInputCandidate([chatBox({ visible: false })]), null);
});

// ---- 发送按钮打分 ----------------------------------------------------------

test("「发送」按钮得分够、可被选中", () => {
  const btn = { text: "发送", tag: "button", visible: true, disabled: false, width: 60, height: 28, classText: "send-btn" };
  assert.ok(scoreSendCandidate(btn) >= 3);
});

test("投递 / 简历 / 申请类按钮一律不可选（绝不误触代投）", () => {
  for (const text of ["发送简历", "立即投递", "申请职位", "APPLY"]) {
    assert.equal(
      scoreSendCandidate({ text, tag: "button", visible: true, disabled: false, width: 80, height: 28, classText: "send-btn" }),
      -1,
      `${text} 不该被当成发送按钮`,
    );
  }
});

test("隐藏/禁用/过小的按钮不选；全部不达标返回 null", () => {
  assert.equal(scoreSendCandidate({ text: "发送", tag: "button", visible: false, width: 60, height: 28 }), -1);
  assert.equal(scoreSendCandidate({ text: "发送", tag: "button", visible: true, disabled: true, width: 60, height: 28 }), -1);
  assert.equal(scoreSendCandidate({ text: "发送", tag: "button", visible: true, width: 6, height: 28 }), -1);
  assert.equal(pickSendCandidate([{ text: "取消", tag: "button", visible: true, width: 60, height: 28 }]), null);
});

test("智联空框：工具栏「换微信」不能顶替禁用的发送按钮（2026-11-18 实测 DOM）", () => {
  // 现场实测（i.zhaopin.com/im）：空框时 BUTTON.im-sender__send-btn 原生 disabled，
  // 同高度还有 BUTTON.im-send-wechat__chip「换微信」。旧打分为换微信 3 分、发送 -1，
  // 于是自动跟进点开了「绑定微信号」弹窗，话却留在输入框里。
  const wechat = { text: "换微信", tag: "button", visible: true, disabled: false, width: 48, height: 24, classText: "im-send-wechat__chip" };
  const sendDisabled = { text: "发送", tag: "button", visible: true, disabled: true, width: 48, height: 28, classText: "im-sender__send-btn" };
  assert.equal(scoreSendCandidate(wechat), -1, "换微信不该被当成发送按钮");
  assert.equal(
    scoreSendCandidate({ text: "交换手机号", tag: "button", visible: true, disabled: false, width: 80, height: 24, classText: "im-send-phone__chip" }),
    -1,
  );
  assert.equal(pickSendCandidate([wechat, sendDisabled]), null, "空框时无可发目标，调用方必须填字后重找");
  // 填字后发送按钮解除原生 disabled，才是唯一可取的目标
  const sendEnabled = { ...sendDisabled, disabled: false };
  assert.equal(pickSendCandidate([wechat, sendEnabled]).index, 1);
});

test("类名里的 send 必须独立成词：im-sender 外壳没有发送语义", () => {
  // 智联输入区外壳 im-sender / im-sender__input-wrapper 含 "send" 子串，裸 includes
  // 会把它们当发送件加分。
  assert.ok(
    scoreSendCandidate({ text: "", tag: "div", visible: true, disabled: false, width: 100, height: 40, classText: "im-sender__input-wrapper" }) < 3,
  );
  // 真正的发送件仍然认得：BOSS 的 btn-send、常见 send-btn、智联 im-sender__send-btn
  for (const classText of ["btn-send", "send-btn", "im-sender__send-btn"]) {
    assert.ok(
      scoreSendCandidate({ text: "", tag: "button", visible: true, disabled: false, width: 48, height: 28, classText }) >= 3,
      `${classText} 应被识别为发送按钮`,
    );
  }
});

// ---- 回读校验 --------------------------------------------------------------

test("输入框清空 + 聊天流出现该句 = 已发送", () => {
  const text = "您好，我是候选人，这个岗位还在招人吗？";
  const v = verifySend({ after: "", messages: ["在的，方便聊聊吗", text], expectText: text });
  assert.deepEqual(v, { ok: true, cleared: true, echoed: true });
});

test("两项缺一不可：只清空 / 只回显都算不确定", () => {
  const text = "您好，我是候选人，这个岗位还在招人吗？";
  const onlyCleared = verifySend({ after: "", messages: ["在的"], expectText: text });
  assert.equal(onlyCleared.ok, false);
  assert.equal(onlyCleared.cleared, true);
  assert.equal(onlyCleared.echoed, false);

  const onlyEcho = verifySend({ after: text, messages: [text], expectText: text });
  assert.equal(onlyEcho.ok, false);
  assert.equal(onlyEcho.cleared, false);
  assert.equal(onlyEcho.echoed, true);
});

test("核对文案里的换行不影响命中", () => {
  const text = "您好\n这个岗位还在招人吗？";
  const v = verifySend({ after: "", messages: ["您好 这个岗位还在招人吗？"], expectText: text });
  assert.equal(v.ok, true);
});

// ---- 联系人 ----------------------------------------------------------------

test("联系人取聊天头部名字，页面噪音不算", () => {
  const picked = pickContactCandidate([
    { text: "搜索", classText: "search-name", top: 10, visible: true },
    { text: "张三 · 招聘负责人", classText: "chat-title-name", top: 120, visible: true },
    { text: "这条消息预览预览预览预览", classText: "msg-name", top: 300, visible: true },
  ]);
  assert.equal(picked, "张三 · 招聘负责人");
});

test("没有像样的候选就返回 null，不编人名", () => {
  assert.equal(pickContactCandidate([]), null);
  assert.equal(pickContactCandidate([{ text: "搜", classText: "x-name", top: 0, visible: true }]), null);
  assert.equal(pickContactCandidate([{ text: "张三", classText: "x-name", top: 0, visible: false }]), null);
});

test("猎聘聊天头的操作标签不进联系人（实证 2026-11-16 #6）", () => {
  // 「交换手机号」在猎聘不是 button/a（closest 拦不住），文本又不命中旧反特征表，
  // 曾被填进联系人。真名在旁边时必须让位给真名；没有真名就返回 null，不留标签。
  const leak = { text: "交换手机号", classText: "dialog-header-title", top: 80, visible: true };
  assert.equal(
    pickContactCandidate([leak, { text: "王莉娜", classText: "chat-header-name", top: 110, visible: true }]),
    "王莉娜",
  );
  assert.equal(pickContactCandidate([leak]), null);
});

test("会话列表首项不得压过当前会话头部（#1273 / #1270，2026-11-20）", () => {
  // 聊天作用域里同时挂着左侧会话列表，列表首项（上一个会话的孙女士）比头部更靠上，
  // 旧打分（类名 3 分 - 位置）必然选她。旧值就是这么被回填进跟进记录的。
  const picked = pickContactCandidate([
    { text: "孙女士", classText: "im-session-item__name", top: 40, visible: true },
    { text: "周先生", classText: "im-chat-header__name", top: 140, visible: true },
  ]);
  assert.equal(picked, "周先生");

  // 即便列表节点的类名不含排除词，头部身份分也要压过位置差。
  const byHeaderWeight = pickContactCandidate([
    { text: "孙女士", classText: "im-peer-name", top: 30, visible: true },
    { text: "周先生", classText: "im-chat-header__name", top: 140, visible: true },
  ]);
  assert.equal(byHeaderWeight, "周先生");
});

test("推荐位的 HR 姓名不得进入联系人", () => {
  // 猎聘职位页「猜你喜欢」里也挂着「孙女士 HR」。只靠位置分时推荐位会赢。
  assert.equal(
    pickContactCandidate([
      { text: "孙女士", classText: "recommend-hr-name", top: 20, visible: true },
      { text: "周先生", classText: "recruiter-name", top: 160, visible: true },
    ]),
    "周先生",
  );
  assert.equal(pickContactCandidate([{ text: "孙女士", classText: "recommend-hr-name", top: 20, visible: true }]), null);
});

test("职位页招聘者姓名只认「姓 + 称呼」", () => {
  for (const name of ["周先生", "赵女士", "徐先生", "欧阳女士", "Mary女士"]) {
    assert.equal(isJobPosterName(name), true, `${name} 应被当作招聘者姓名`);
  }
  for (const noise of ["创始人", "信息化总监", "项目经理", "孙女士HR", "交换手机号", "已认证", "高级猎头顾问张女士"]) {
    assert.equal(isJobPosterName(noise), false, `${noise} 不该被当作招聘者姓名`);
  }
});

test("职位页招聘者节点把公司 / 头衔拼在一起时，只取开头的称呼", () => {
  assert.equal(extractJobPosterName("刘女士 安数 招聘BP"), "刘女士");
  assert.equal(extractJobPosterName("刘女士安数招聘BP"), "刘女士");
  assert.equal(extractJobPosterName("欧阳女士·招聘经理"), "欧阳女士");
  assert.equal(extractJobPosterName("周先生"), "周先生");
  assert.equal(extractJobPosterName("高级猎头顾问张女士"), "");
  assert.equal(extractJobPosterName("创始人"), "");
  assert.equal(extractJobPosterName(""), "");
});

test("BOSS 会话头部姓名：name-text 压过公司 / 头衔节点", () => {
  // 真机头部：.top-info-content .name-content > span.name-text，旁边还有公司、.base-title
  const picked = pickContactCandidate([
    { text: "刘女士", classText: "name-content", top: 120, visible: true },
    { text: "刘女士", classText: "name-text", top: 122, visible: true },
    { text: "招聘BP", classText: "base-title", top: 122, visible: true },
  ]);
  assert.equal(picked, "刘女士");
});

test("三站职位页联系人选择器与实测位置一致", () => {
  assert.ok(JOB_CONTACT_SELECTORS.boss.some((s) => s.includes(".job-boss-info")), "BOSS 在 .job-boss-info");
  assert.ok(JOB_CONTACT_SELECTORS.liepin.some((s) => s.includes(".recruiter-container")), "猎聘在 .recruiter-container");
  assert.ok(JOB_CONTACT_SELECTORS.zhaopin.some((s) => s.includes(".publisher-seo__name")), "智联在 .publisher-seo__name");
});

// ---- 会话作用域 ------------------------------------------------------------
//
// 作用域选错 = 读不到联系人、也读不到消息流。智联实测那条链原样搬进来当夹具：
// 输入框外壳 `im-sender__input-wrapper` 自己就命中 `im-`，只取最近命中的话
// 作用域永远停在输入区，头部（`im-chat-header__name`）在圈外。

/** 智联聊天页（i.zhaopin.com/im，2026-11-12 现场实测）的输入框祖先链，由近到远。 */
const ZHAOPIN_CHAIN = [
  { tag: "div", classText: "im-sender__input-wrapper" },
  { tag: "div", classText: "im-sender__panel" },
  { tag: "div", classText: "im-sender" },
  { tag: "div", classText: "im-main-panel__chat" },
  { tag: "div", classText: "im-main-panel" },
  { tag: "main", classText: "im-page__main km-main" },
  { tag: "section", classText: "im-container km-layout" },
  { tag: "main", classText: "im-page__inner km-main" },
  { tag: "section", classText: "im-page km-layout" },
  { tag: "div", classText: "im-page-wrap" },
  { tag: "div", classText: "zp-im-root" },
];

test("智联：作用域跳过输入框外壳，落到 im-main-panel__chat", () => {
  const idx = pickChatScope(ZHAOPIN_CHAIN);
  assert.equal(ZHAOPIN_CHAIN[idx].classText, "im-main-panel__chat");
});

test("输入框外壳再像会话也不算作用域（input/sender/panel 组合）", () => {
  // 外壳单拎出来时链里只有它：宁可回落调用方，也不要把输入区当会话区。
  assert.equal(pickChatScope([{ tag: "div", classText: "im-sender__input-wrapper" }]), -1);
  assert.equal(pickChatScope([{ tag: "div", classText: "im-sender__panel" }]), -1);
});

test("带 chat 语义词的容器直接算数（BOSS / 猎聘骨架）", () => {
  assert.equal(
    pickChatScope([
      { tag: "div", classText: "chat-editor" },
      { tag: "div", classText: "chat-conversation" },
      { tag: "div", classText: "chat-panel" },
    ]),
    1,
  );
  assert.equal(
    pickChatScope([
      { tag: "div", classText: "ant-im-input im-ui-textarea-wrap" },
      { tag: "div", classText: "im-ui-dialog" },
    ]),
    1,
  );
});

test("链上没有会话容器就返回 -1，由调用方回落输入框父节点", () => {
  assert.equal(pickChatScope([]), -1);
  assert.equal(pickChatScope(undefined), -1);
  assert.equal(pickChatScope([{ tag: "div", classText: "form-row" }, { tag: "div", classText: "wrapper" }]), -1);
});
