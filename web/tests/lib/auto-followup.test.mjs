// 自动跟进（跟进页 ⚡）源码守卫：入口存在、发送必经确认按钮、记录字段齐全、
// 三站表两侧不漂移、i18n 成对、扩展清单已挂上新脚本。
//
// 量结构不量散文：先剥注释再计数（同 followup-log-entry.test.mjs 的口径）。
//
// Run:  node --test web/tests/lib/auto-followup.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");

const readWeb = (rel) => readFileSync(join(HERE, "..", "..", "src", rel), "utf8");
const readRepo = (rel) => readFileSync(join(ROOT, rel), "utf8");

/** 剥掉块注释与行内注释，守卫量结构不量散文；先剥行注释，避免行注释里的 /* 被当成块注释起点。 */
function stripComments(src) {
  return src.replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

const VIEW = stripComments(readWeb("components/followups/followups-view.tsx"));
const ENTRY_BUTTON = stripComments(readWeb("components/followups/auto-followup-button.tsx"));
const REPORT = stripComments(readWeb("components/report-view.tsx"));
const HOME_CARD = stripComments(readWeb("components/home/follow-up-card.tsx"));
const DIALOG = stripComments(readWeb("components/followups/auto-followup-dialog.tsx"));
const DICT = readWeb("lib/i18n/clusters/followups.ts");
const EXT_JS = stripComments(readRepo("extension/followup-send.js"));
const BG = stripComments(readRepo("extension/background.js"));
const MANIFEST = JSON.parse(readRepo("extension/manifest.json"));

const SETTLE_BAR = stripComments(readRepo("extension/followup-settle-bar.js"));

const count = (haystack, needle) => haystack.split(needle).length - 1;

// ---- 入口 ------------------------------------------------------------------

test("行操作区首位有 ⚡ 入口，并接到弹窗状态", () => {
  assert.ok(VIEW.includes("<Zap className=\"size-3.5\" />"), "行操作区必须有 Zap（⚡）图标按钮");
  assert.ok(
    VIEW.includes("onAuto={() => setAutoFor(e)}"),
    "每行必须把 onAuto 接回 setAutoFor（行内入口 → 弹窗）",
  );
  assert.ok(
    VIEW.includes("<AutoFollowupDialog entry={autoFor}"),
    "视图必须在 autoFor 存在时渲染 AutoFollowupDialog",
  );
});

test("⚡ 排在记录按钮之前（主操作唯一，其余降级）", () => {
  const autoAt = VIEW.indexOf("onClick={onAuto}");
  const logAt = VIEW.indexOf("onClick={onLog}");
  assert.ok(autoAt > 0 && logAt > 0, "两个 onClick 都要在行操作区里");
  assert.ok(autoAt < logAt, "自动跟进是主操作，必须排在「记录」之前");
});

test("报告页与今日卡片也挂 ⚡，且都排在「记录跟进」左侧", () => {
  for (const [name, src] of [
    ["report-view.tsx", REPORT],
    ["home/follow-up-card.tsx", HOME_CARD],
  ]) {
    const autoAt = src.indexOf("<AutoFollowupButton");
    const logAt = src.indexOf("<LogFollowupButton");
    assert.ok(autoAt > 0, `${name} 缺自动跟进入口`);
    assert.ok(logAt > 0, `${name} 缺「记录跟进」入口`);
    assert.ok(autoAt < logAt, `${name} 的自动跟进必须排在「记录跟进」之前（左侧）`);
  }
});

test("新入口复用同一枚弹窗，成功轻提示与「记录跟进」同口径", () => {
  assert.ok(ENTRY_BUTTON.includes("<AutoFollowupDialog"), "入口必须复用跟进页的同一枚弹窗");
  assert.ok(ENTRY_BUTTON.includes('t("followups.autoAction")'), "名称取自既有的 followups.autoAction");
  assert.ok(ENTRY_BUTTON.includes('t("followups.loggedToast")'), "轻提示文案与「记录跟进」同键");
  assert.ok(ENTRY_BUTTON.includes("setTimeout(() => setToast(null), 5000)"), "轻提示必须 5 秒后自动消失");
});

// ---- 发送必须经过确认 ------------------------------------------------------

test("startSend 只由确认阶段的按钮触发一次（点下即发，不重试不批量）", () => {
  assert.equal(count(DIALOG, "startSend"), 2, "startSend 应只有「定义 + 一次 onClick」两处");
  assert.equal(count(DIALOG, "onClick={startSend}"), 1, "确认按钮必须唯一");
  const confirmPhase = DIALOG.indexOf('{phase === "confirm" ? (');
  const loggingPhase = DIALOG.indexOf("<OutcomeBanner");
  const sendAt = DIALOG.indexOf("onClick={startSend}");
  assert.ok(confirmPhase > 0 && loggingPhase > confirmPhase, "两阶段分支要按顺序出现");
  assert.ok(sendAt > confirmPhase && sendAt < loggingPhase, "发送按钮必须落在「确认话术」阶段里");
});

test("发送走扩展桥的 followup-send 消息，不是页面内自造请求", () => {
  assert.ok(DIALOG.includes('extRequest({ type: "followup-send"'), "必须经 extRequest 发 followup-send");
  assert.ok(DIALOG.includes("SEND_TIMEOUT_MS"), "必须有显式超时，避免弹窗永久挂住");
});

test("发送前先把话术写进剪贴板（扩展缺席时的兜底）", () => {
  const sendAt = DIALOG.indexOf("const startSend");
  const copyAt = DIALOG.indexOf("await copyToClipboard(message)", sendAt);
  const requestAt = DIALOG.indexOf("await extRequest(", sendAt);
  assert.ok(copyAt > sendAt && requestAt > copyAt, "顺序必须是：先落剪贴板，再请扩展发送");
});

// ---- 记录字段齐全 ----------------------------------------------------------

test("记录走 POST /api/followups/log，七个字段一个不少", () => {
  assert.ok(DIALOG.includes('fetch("/api/followups/log"'), "必须写 /api/followups/log");
  for (const field of [
    "appNum: entry.num",
    "company: entry.company",
    "role: entry.role",
    "date,",
    "channel,",
    "contact: tableSafe(contact)",
    "notes: tableSafe(notes)",
  ]) {
    assert.ok(DIALOG.includes(field), `记录请求缺字段：${field}`);
  }
});

test("「对方未读」标注已下线：没有勾选框，也没有自动勾选", () => {
  assert.ok(!DIALOG.includes("setUnread"), "不许再留未读状态");
  assert.ok(!DIALOG.includes("unreadCheckbox"), "勾选框已删");
});

test("备注自动写实际发出的话术，不再写固定的站点模板", () => {
  assert.ok(DIALOG.includes("setNotes(message)"), "备注要回填发出去的那句");
  assert.ok(!DIALOG.includes("站内信发送跟进话术"), "固定模板已废弃，不该再出现");
});

// ---- 三站表两侧不漂移 ------------------------------------------------------

const extPure = (await import(pathToFileURL(join(ROOT, "extension", "followup-send-pure.js")).href)).default;
const webPure = await import(pathToFileURL(join(HERE, "..", "..", "src", "lib", "followup-auto.mjs")).href);

test("扩展与 web 的三站表逐字一致", () => {
  assert.deepEqual(
    extPure.SITES.map(({ id, label, host }) => ({ id, label, host })),
    webPure.AUTO_SEND_SITES.map(({ id, label, host }) => ({ id, label, host })),
  );
});

test("压行规则两侧同结果（确认的文本 = 发出的文本）", () => {
  const samples = [
    "您好\n\n我有 16 年经验   PMP\n这个岗位还在招人吗？",
    "  单行  ",
    "第一行\r\n第二行",
    "",
  ];
  for (const sample of samples) {
    assert.equal(webPure.toSingleLine(sample), extPure.joinMessage(sample), `压行结果不一致：${JSON.stringify(sample)}`);
  }
});

test("web 侧站点识别与扩展侧同判定", () => {
  for (const url of ["https://www.zhipin.com/x", "https://www.liepin.com/y", "https://jobs.zhaopin.com/z", "https://careers.tencent.com/a", "bad"]) {
    assert.equal(
      webPure.autoSiteForUrl(url)?.id ?? null,
      extPure.siteForUrl(url)?.id ?? null,
      `两侧对 ${url} 判定不一致`,
    );
  }
});

test("BOSS 聊天页只在本次从岗位页点进去时才发（ADR-0100 修订版）", () => {
  assert.ok(EXT_JS.includes("clickedChatEntry"), "必须记录本次有没有点过继续沟通");
  assert.ok(EXT_JS.includes('reason: "unknown-target"'), "没有点进去要报 unknown-target，不能照发");
  assert.ok(DIALOG.includes('"unknown-target"'), "原因码要进 REASON_CODES 才会翻译");
});

test("联系人读不到时回落到岗位页（用户口径 2026-11-12）", () => {
  assert.ok(EXT_JS.includes("function readJobPageContact"), "要能从岗位页读招聘者姓名");
  assert.ok(EXT_JS.includes("msg.jobContact"), "聊天窗读不到时要吃 SW 带回来的岗位页姓名");
  assert.ok(
    EXT_JS.includes("readJobPageContact(site ? site.id : null)"),
    "点入口那一跳要按站点把岗位页姓名交回去",
  );
  assert.ok(EXT_JS.includes("P.JOB_CONTACT_SELECTORS"), "三站职位页的联系人位置走纯逻辑选择器表");
  assert.ok(BG.includes("jobContact"), "SW 要把它接力给第二段");
});

test("聊天页联系人只从会话头部读，不再全容器按位置猜", () => {
  assert.ok(EXT_JS.includes("CHAT_HEADER_SELECTOR"), "要有会话头部选择器");
  assert.ok(EXT_JS.includes("chatHeaderOf(scope)"), "readContact 必须先定位头部容器");
  assert.ok(
    EXT_JS.includes("if (!header) return \"\""),
    "头部找不到就留空，交给岗位页兜底，不能退回全容器扫描",
  );
});

test("BOSS 聊天页会话头部（.top-info-content）能定位，联系人读得到", () => {
  assert.ok(
    EXT_JS.includes('[class*="top-info-content"]'),
    "BOSS 会话头部类名必须进 CHAT_HEADER_SELECTOR，否则 readContact 恒为空",
  );
  assert.ok(EXT_JS.includes("P.extractJobPosterName"), "职位页兜底要能从「刘女士 安数 招聘BP」里取出刘女士");
});

test("猎聘聊天弹窗头部（.im-ui-chat-container 第 1 个子节点）能定位，联系人读得到", () => {
  assert.ok(EXT_JS.includes('[class*="im-ui-chat-container"]'), "猎聘弹窗容器必须能结构化定位到头部");
  assert.ok(EXT_JS.includes("posterNameIn("), "猎聘头部没有稳定 name 类名，要能按「姓 + 称呼」兜底");
  assert.ok(
    EXT_JS.includes("readJobPageContact(site ? site.id : null);"),
    "聊天弹窗已开在职位页上时，runSend 也要直接读职位页招聘者兜底",
  );
});

test("送达状态读取随「对方未读」一起下线，不再回传 readState", () => {
  assert.ok(!EXT_JS.includes("readDeliveryState"), "扩展不该再读送达状态");
  assert.ok(!EXT_JS.includes("readState"), "结果里不再带 readState");
  assert.ok(!DIALOG.includes("readState"), "弹窗不再消费 readState");
});

test("点完「继续沟通」由 SW 接力：跳页会换掉文档，标志必须随消息传回", () => {
  assert.ok(EXT_JS.includes('status: "navigating"'), "点完入口要先交回 SW，不能原地等一个马上被销毁的文档");
  assert.ok(EXT_JS.includes("msg.entryClicked === true"), "新文档必须能从消息里知道自己是从岗位页进来的");
  assert.ok(BG.includes('res.status === "navigating"'), "SW 要识别 navigating 并等页面加载");
  assert.ok(BG.includes("entryClicked = true"), "SW 要在第二次下发时带上 entryClicked");
});

test("会话作用域交给纯逻辑挑，不再用「最近的近邻」拍板（智联联系人读空）", () => {
  assert.ok(EXT_JS.includes("P.pickChatScope("), "chatScopeOf 必须走纯逻辑 pickChatScope");
  assert.ok(
    !/from\.closest\('\[class\*="chat"\]/.test(EXT_JS),
    "最近的 closest 命中会把作用域锁在输入框外壳（im-sender__input-wrapper）上",
  );
  assert.ok(
    EXT_JS.includes('[class*="timeline"],[class*="message"],[class*="msg"],[class*="bubble"]'),
    "人名只在会话头部，消息区节点必须排除",
  );
});

// ---- 51job 暂不参与自动跟进 --------------------------------------------------

test("51job 没有 web 端聊天，暂不进自动发送三站表，且三处入口按排除名单门控", () => {
  for (const url of [
    "https://jobs.51job.com/all/174536450.html",
    "https://we.51job.com/pc/search?jobArea=170200",
    "https://www.51job.com/",
  ]) {
    assert.equal(webPure.autoSiteForUrl(url), null, `${url} 不该被当成自动发送站点`);
    assert.equal(extPure.siteForUrl(url), null, `扩展侧 ${url} 也不该认作可发送站点`);
    assert.equal(webPure.isAutoFollowupExcluded(url), true, `${url} 应命中自动跟进排除名单`);
  }
  for (const url of [
    "https://www.zhipin.com/x",
    "https://www.liepin.com/y",
    "https://jobs.zhaopin.com/z",
    "https://careers.tencent.com/a",
    "bad",
    "",
  ]) {
    assert.equal(webPure.isAutoFollowupExcluded(url), false, `${url} 不该被排除`);
  }
  assert.ok(
    VIEW.includes("!isAutoFollowupExcluded(e.postingUrl)") && VIEW.includes('onClick={onAuto}'),
    "跟进页行内 ⚡ 必须按排除名单门控",
  );
  assert.ok(
    ENTRY_BUTTON.includes("if (isAutoFollowupExcluded(entry.postingUrl)) return null;"),
    "今日卡片 / 报告页共用的入口按钮必须按排除名单门控",
  );
});

test("manifest：51job 站点脚本块保留，但不再注入自动跟进脚本", () => {
  const block51 = MANIFEST.content_scripts.find((b) => b.matches.some((m) => /51job/.test(m)));
  assert.ok(block51, "51job 站点脚本块应保留（扫描 / 评估 / 投递日期同步仍需要）");
  for (const script of ["followup-send-pure.js", "followup-send.js", "followup-settle-bar.js"]) {
    assert.ok(!block51.js.includes(script), `51job 不该注入 ${script}`);
  }
  assert.ok(block51.js.includes("applied-date-pure.js"), "投递日期同步脚本不受影响");
});

// ---- i18n ----------------------------------------------------------------

test("followups.auto* 键 en/zh 成对且集合相同", () => {
  const keysOf = (segment) => {
    const from = DICT.indexOf(segment === "en" ? "export const en" : "export const zh");
    const to = DICT.indexOf("};", from);
    const body = DICT.slice(from, to);
    return [...body.matchAll(/"(followups\.auto[^"]*)":/g)].map((m) => m[1]).sort();
  };
  const en = keysOf("en");
  const zh = keysOf("zh");
  assert.ok(en.length >= 25, `自动跟进的界面键太少（${en.length}），确认没漏文案`);
  assert.deepEqual(zh, en);
});

// ---- 扩展侧 --------------------------------------------------------------

test("manifest 挂上了发送脚本，版本已升到 0.2.0", () => {
  assert.equal(MANIFEST.version, "0.2.0");
  const siteBlocks = MANIFEST.content_scripts.filter((block) => block.matches.some((m) => /zhipin|liepin|zhaopin/.test(m)));
  assert.equal(siteBlocks.length, 3, "三站各一段 content_scripts");
  for (const block of siteBlocks) {
    assert.ok(block.js.includes("followup-send-pure.js"), `${block.matches[0]} 缺纯逻辑模块`);
    assert.ok(block.js.includes("followup-send.js"), `${block.matches[0]} 缺发送脚本`);
    assert.ok(block.js.includes("followup-settle-bar.js"), `${block.matches[0]} 缺停留倒计时条`);
    const pure = block.js.indexOf("followup-send-pure.js");
    const send = block.js.indexOf("followup-send.js");
    const settle = block.js.indexOf("followup-settle-bar.js");
    assert.ok(pure < send, `${block.matches[0]} 的纯逻辑必须排在发送脚本之前`);
    assert.ok(send < settle, `${block.matches[0]} 的倒计时条排在发送脚本之后`);
  }
});

test("SW 有 followup-send 分支，且转发给内容脚本", () => {
  assert.ok(BG.includes('case "followup-send"'), "background.js 缺 followup-send 分支");
  assert.ok(
    BG.includes('chrome.tabs.sendMessage(tab.id, { type: "followup-send"'),
    "SW 必须把消息转发给内容脚本",
  );
  assert.ok(BG.includes("sendFollowup(msg, sender)"), "分支必须调用 sendFollowup，并带上 sender");
});

test("发送成功后停留 5 秒再切回面板，用户点「留在本页」可取消", () => {
  // 直接读原文：常量定义行紧跟在 // 注释之后，会随注释一起被 stripComments 剥掉。
  const raw = readRepo("extension/background.js");
  assert.ok(raw.includes("sendFollowup(msg, sender)"), "sendFollowup 要接 sender，才知道发起面板的 tab");
  assert.ok(raw.includes("async function refocusWebTab"), "SW 要有还焦点的助手");
  assert.ok(/FOLLOWUP_SETTLE_MS\s*=\s*5000\s*;/.test(raw), "停留时长必须是 5 秒");
  assert.ok(raw.includes("function beginSettleWait(tabId)"), "停留必须是可中断的等待，不能再直接 sleep");
  const sentAt = raw.indexOf('if (res.status === "sent")');
  assert.ok(sentAt > 0, "只有 sent 才切回面板：uncertain 要留在招聘页核对，failed 要留在原地补救");
  const block = raw.slice(sentAt, raw.indexOf("return { ...res", sentAt));
  const waitAt = block.indexOf("beginSettleWait(tab.id)");
  const refocusAt = block.indexOf("refocusWebTab(webTabId)");
  assert.ok(waitAt > 0, "发送成功后必须先停留，不能立刻切走");
  assert.ok(refocusAt > waitAt, "停留要在 refocus 之前：立即切走会让消息发不出去");
  assert.ok(block.includes("if (!stayed)"), "用户中断（stayed）时必须不回切面板");
});

test("SW 接受页面中断消息，只认正在等待的那条 tab", () => {
  const raw = readRepo("extension/background.js");
  const at = raw.indexOf('case "followup-settle-stop"');
  assert.ok(at > 0, "SW 必须有 followup-settle-stop 分支");
  const block = raw.slice(at, raw.indexOf("case ", at + 10));
  assert.ok(block.includes("settleWait.tabId !== tabId"), "中断要校验发起 tab，别让任意页面取消");
  assert.ok(block.includes("settleWait.cancel()"), "中断必须真正结束等待");
  assert.ok(block.includes("sendResponse({ ok: true })"), "中断成功要回执，页面据此提示「留在本页」");
  const waitAt = raw.indexOf("function beginSettleWait");
  const waitBody = raw.slice(waitAt, raw.indexOf("async function sendFollowup", waitAt));
  assert.ok(
    waitBody.includes('{ type: "followup-settle", ms: FOLLOWUP_SETTLE_MS }'),
    "开始停留时要通知招聘页浮出倒计时条",
  );
  assert.ok(waitBody.includes("setTimeout(() => finish(false), FOLLOWUP_SETTLE_MS)"), "没人中断也要有 5 秒兜底");
});

test("停留条：顶部居中、G3-B 圆角、可中断、带降级", () => {
  assert.ok(SETTLE_BAR.includes('msg.type !== "followup-settle"'), "只应答 followup-settle");
  assert.ok(SETTLE_BAR.includes('type: "followup-settle-stop"'), "「留在本页」必须发中断消息");
  assert.ok(SETTLE_BAR.includes('const BTN_STAY = "留在本页"'), "中断按钮文案是「留在本页」");
  assert.ok(SETTLE_BAR.includes("corner-shape:squircle"), "圆角走 G3-B（squircle 曲率连续）");
  assert.ok(SETTLE_BAR.includes("border-radius:18px"), "胶囊端头 18px");
  assert.ok(SETTLE_BAR.includes("border-radius:11px"), "按钮 11px + squircle");
  assert.ok(SETTLE_BAR.includes("position:fixed;top:14px;left:50%;translate:-50% 0"), "条固定在页面顶部居中");
  assert.ok(SETTLE_BAR.includes("prefers-reduced-motion"), "动效要能降级");
  assert.ok(SETTLE_BAR.includes("TEXT_CANCEL_FAILED"), "取消失败要如实回执，不能假成功");
});

test("内容脚本只应答 followup-send 与 followup-open-chat 两条消息", () => {
  assert.ok(
    EXT_JS.includes('msg.type !== "followup-send" && msg.type !== "followup-open-chat"'),
    "内容脚本必须只应答 followup-send / followup-open-chat",
  );
  assert.ok(EXT_JS.includes("P.verifySend("), "必须调用纯逻辑层的回读校验");
  assert.ok(EXT_JS.includes("waitCleared("), "必须等输入框清空");
  assert.ok(EXT_JS.includes("readMessages("), "必须读聊天流做回显比对");
  // 一次点击只发一条：发送动作在脚本里只有一处调用点
  assert.equal(count(EXT_JS, "button.click()"), 1, "发送点击只能有一处");
});
