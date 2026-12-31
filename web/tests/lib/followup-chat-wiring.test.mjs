// 聊天跳转（💬）接线守卫：两处入口、只开不发的扩展通道、51job 二维码弹窗。
// 纯口径单测在 followup-chat.test.mjs；这里锁「接到了哪里 + 没接错」。
// Run:  node --test web/tests/lib/followup-chat-wiring.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const readWeb = (rel) => readFileSync(join(HERE, "..", "..", "src", rel), "utf8");
const readRepo = (rel) => readFileSync(join(HERE, "..", "..", "..", rel), "utf8");
// 先剥行注释再剥块注释：行注释里出现的 /*（如 URL 通配 /api/*-accounts）不能
// 被当成块注释起点，否则会一路吞掉后面的代码。
const stripComments = (src) =>
  src.replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

const HOME_CARD = stripComments(readWeb("components/home/follow-up-card.tsx"));
const VIEW = stripComments(readWeb("components/followups/followups-view.tsx"));
const BUTTON = stripComments(readWeb("components/followups/chat-jump-button.tsx"));
const QR_DIALOG = stripComments(readWeb("components/followups/qr-chat-dialog.tsx"));
const BG = stripComments(readRepo("extension/background.js"));
const EXT_JS = stripComments(readRepo("extension/followup-send.js"));
const DICT = readWeb("lib/i18n/clusters/followups.ts");

test("两处入口：今日待跟进卡片 + 跟进页行操作，都排在 ⚡ 左侧", () => {
  const cardChat = HOME_CARD.indexOf("<ChatJumpButton entry={followup} />");
  const cardAuto = HOME_CARD.indexOf("<AutoFollowupButton");
  assert.ok(cardChat > 0, "今日待跟进卡片缺 💬 聊天入口");
  assert.ok(cardAuto > 0 && cardChat < cardAuto, "今日卡片 💬 必须排在自动跟进 ⚡ 左侧");

  const rowChat = VIEW.indexOf('<ChatJumpButton entry={e} variant="row" />');
  const rowAuto = VIEW.indexOf("onClick={onAuto}");
  assert.ok(rowChat > 0, "跟进页行操作缺 💬 聊天入口");
  assert.ok(rowAuto > 0 && rowChat < rowAuto, "跟进页 💬 必须排在 ⚡ 左侧");
});

test("入口按钮：只在四家平台渲染；先探扩展再发 followup-chat-open；扩展缺席直开职位页", () => {
  assert.ok(BUTTON.includes("chatJumpForUrl(entry.postingUrl)"), "平台识别必须走 followup-chat.mjs");
  assert.ok(BUTTON.includes("if (!site) return null;"), "其它来源 / 无链接不渲染入口");
  const pingAt = BUTTON.indexOf('extRequest({ type: "ext-ping" }');
  const openAt = BUTTON.indexOf('extRequest({ type: "followup-chat-open", url, followup }');
  assert.ok(pingAt > 0 && openAt > pingAt, "必须先探扩展（ext-ping），再发 followup-chat-open，避免无扩展时干等 30 秒");
  assert.ok(BUTTON.includes("if (ping.ok !== true)"), "扩展不在要有兜底分支");
  assert.ok(BUTTON.includes('window.open(url, "_blank", "noopener")'), "兜底直接打开职位页");
  assert.ok(BUTTON.includes('t("followups.chatFallback")'), "兜底提示走 i18n");
  assert.ok(BUTTON.includes('t("followups.chatOpened"'), "成功轻提示走 i18n");
  assert.ok(BUTTON.includes("<QrChatDialog"), "前程无忧入口要接二维码弹窗");
  assert.ok(!BUTTON.includes("followups/log"), "聊天跳转不许写跟进记录");
  assert.ok(!BUTTON.includes("/api/status"), "聊天跳转不许改状态");
  // 从检查结果打开的聊天带行上下文（行号/公司/失败原因/职位链接），聊天页据此出「未跟进」
  assert.ok(BUTTON.includes("checkMark?: ChatCheckMark"), "ChatJumpButton 要接收检查结果行上下文");
  assert.ok(BUTTON.includes("num: checkMark.num, company: checkMark.company, reasonKey: checkMark.reasonKey, url"), "followup 要带全行上下文与职位链接");
});

test("检查结果弹窗：有网页聊天的平台撤掉行内标记按钮，改传 checkMark 给聊天入口；51job 保留", () => {
  const DIALOG = stripComments(readWeb("components/followups/batch-check-dialog.tsx"));
  assert.ok(DIALOG.includes('x.platform === "51job" && ('), "只有前程无忧保留行内标记按钮");
  assert.ok(DIALOG.includes("checkMark={"), "聊天入口要带检查上下文");
  assert.ok(DIALOG.includes("num: x.entry.num, company: x.entry.company, reasonKey: x.reasonKey"), "checkMark 字段要对上");
  // 聊天页回传的标记事件：落本机标记 + toast + 已回复时刷新父级列表
  assert.ok(DIALOG.includes('event !== "followup-issue-mark"'), "弹窗要监听 followup-issue-mark");
  assert.ok(DIALOG.includes("saveIssueMark(num, kind, company, reasonKey)"), "收到标记事件要落本机");
  assert.ok(!DIALOG.includes("markIssue(x, \"unfollowed\")}\n                              </button>\n                              {!isSettledRow"), "非 51job 行不再渲染未跟进按钮");
});

test("聊天窗口直接标记与返回：SW 上下文/标记/返回三分支 + web-bridge 转发 + core 按钮", () => {
  const CORE = stripComments(readRepo("extension/core.js"));
  const BRIDGE = stripComments(readRepo("extension/web-bridge.js"));
  const BG = stripComments(readRepo("extension/background.js"));
  for (const type of ["followup-chat-context", "followup-issue-mark", "followup-return-panel"]) {
    assert.ok(BG.includes(`case "${type}"`), `background.js 缺 ${type} 分支`);
    assert.ok(CORE.includes(`type: "${type}"`), `core.js 缺 ${type} 调用`);
  }
  assert.ok(BG.includes("chatFollowupByTab.set(tab.id, { webTabId, num, company, reasonKey, url: rowUrl })"), "SW 要记住聊天标签页的来源面板与检查行");
  assert.ok(BG.includes("openFollowupChat(msg, sender)"), "openFollowupChat 要拿 sender 取得来源标签页");
  assert.ok(BG.includes('type: "followup-context-changed"'), "复用旧聊天标签页时要通知内容脚本刷新上下文");
  assert.ok(BG.includes('url: `http://127.0.0.1:${port}/followups`'), "来源标签页已关时返回要新开跟进页");
  assert.ok(BRIDGE.includes('msg.type === "followup-issue-mark"'), "web-bridge 要转发标记事件");
  assert.ok(BRIDGE.includes('event: "followup-issue-mark"'), "web-bridge 事件名要对上");
  assert.ok(CORE.includes("renderChatFollowupOps"), "core 缺聊天页跟进按钮渲染");
  assert.ok(CORE.includes('data-career-action="followup-unfollow"'), "聊天操作行缺未跟进按钮");
  assert.ok(CORE.includes('data-career-action="followup-return"'), "聊天操作行缺返回按钮");
  assert.ok(CORE.includes("已标记未跟进 ✓"), "未跟进成功后按钮要变成已标记态");
  assert.ok(CORE.includes('if (raw === "Responded" && canMark) markFollowupIssue("replied")'), "聊天页改已回复时要回传确认标记");
  assert.ok(CORE.includes("res.keys.indexOf(normalizeUrl(followupCtx.url)) >= 0"), "只有当前会话就是检查行时才允许标记");
});

test("51job 二维码弹窗：本地生成二维码，支持 Esc 与点遮罩关闭", () => {
  assert.ok(QR_DIALOG.includes('from "qrcode-generator"'), "二维码必须本地生成，不依赖外部服务");
  assert.ok(QR_DIALOG.includes("chatQrContentForUrl(url)"), "51job 二维码内容必须走官方深链（普通职位链接 App 扫不了）");
  assert.ok(QR_DIALOG.includes("qr.addData(qrContent)"), "二维码编码的是深链内容，不是 postingUrl 本身");
  assert.ok(!QR_DIALOG.includes("qr.addData(url)"), "不能直接编码职位网页链接");
  assert.ok(QR_DIALOG.includes("createSvgTag("), "二维码输出 SVG（矢量缩放不发虚）");
  assert.ok(QR_DIALOG.includes("data:image/svg+xml"), "二维码经 data URL 给 img，不落外链");
  assert.ok(QR_DIALOG.includes('e.key === "Escape"'), "Esc 关闭");
  assert.ok(QR_DIALOG.includes("e.target === e.currentTarget"), "点遮罩关闭");
  assert.ok(QR_DIALOG.includes("bg-white"), "二维码区域固定白底（深色主题可扫）");
});

test("扩展只打开聊天、不发送：runOpenChat 不碰输入框与发送按钮", () => {
  const start = EXT_JS.indexOf("async function runOpenChat");
  const end = EXT_JS.indexOf("async function runSend");
  assert.ok(start > 0 && end > start, "followup-send.js 缺 runOpenChat");
  const body = EXT_JS.slice(start, end);
  assert.ok(body.includes("clickChatEntry()"), "复用发送链路同一枚「立即沟通 / 继续沟通」入口点击");
  assert.ok(body.includes("currentInput()"), "已在聊天窗口（输入框可见）直接算成功");
  assert.ok(body.includes('status: "navigating"'), "点完入口交给 SW 接力（BOSS 整页跳转）");
  assert.ok(!body.includes("fillInput"), "打开聊天绝不能填字");
  assert.ok(!body.includes("findSendButton"), "打开聊天绝不能找发送按钮");
  assert.ok(!body.includes("button.click"), "打开聊天绝不能点发送");
  assert.ok(
    EXT_JS.includes('msg.type !== "followup-send" && msg.type !== "followup-open-chat"'),
    "内容脚本只应答 followup-send / followup-open-chat",
  );
});

test("扩展 SW：followup-chat-open 分支 + 接力 + 只认三站（前程无忧不走扩展）", () => {
  assert.ok(BG.includes('case "followup-chat-open"'), "background.js 缺 followup-chat-open 分支");
  assert.ok(BG.includes("openFollowupChat(msg, sender)"), "分支要调用 openFollowupChat 并带 sender");
  assert.ok(BG.includes('type: "followup-open-chat", entryClicked'), "SW 要把消息转发给内容脚本并带接力标志");
  assert.ok(BG.includes("FOLLOWUP_CHAT_HOSTS"), "SW 要用三站 host 白名单");
  for (const host of ["zhipin.com", "liepin.com", "zhaopin.com"]) {
    assert.ok(BG.includes(`"${host}"`), `白名单缺 ${host}`);
  }
  assert.ok(!BG.includes('"51job.com"'), "前程无忧不该进扩展聊天跳转白名单（web 侧弹二维码）");
  const openAt = BG.indexOf("async function openFollowupChat");
  const chatCase = BG.indexOf('case "followup-chat-open"');
  assert.ok(openAt > 0 && chatCase > openAt, "openFollowupChat 必须先定义后接线");
  const endAt = BG.indexOf("const LIEPIN_JOB_OK_TTL_MS", openAt);
  assert.ok(endAt > openAt, "找不到 openFollowupChat 的结束边界");
  const body = BG.slice(openAt, endAt);
  assert.ok(body.includes('res.status === "navigating"'), "SW 要识别 navigating 并等页面加载");
  assert.ok(body.includes("entryClicked = true"), "第二次下发要带 entryClicked");
  assert.ok(!body.includes("followup-send"), "打开聊天分支不许转去发送通道");
});

test("i18n：聊天跳转新键 en/zh 成对", () => {
  const keys = [
    "followups.chatAction",
    "followups.chatActionQr",
    "followups.chatOpened",
    "followups.chatFallback",
    "followups.chatQrTitle",
    "followups.chatQrHint",
    "followups.chatQrClose",
    "followups.chatQrAlt",
    "followups.chatQrUnavailable",
  ];
  for (const key of keys) {
    assert.equal(DICT.split(`"${key}":`).length - 1, 2, `${key} 应在 en 与 zh 各出现一次`);
  }
});
