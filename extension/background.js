// BOSS直聘 就地评估 — background service worker (the hub).
//
// Owns everything that needs a fetch to the local web dashboard, because the
// content script runs in zhipin.com's origin and its cross-origin fetches would
// be refused by the backend's origin-guard. Everything here goes through the
// extension's own chrome-extension://{id} origin, which the backend explicitly
// trusts on loopback (web/src/lib/extension-origin.mjs) and the extension's
// host_permissions let it read without CORS.
//
// Responsibilities:
//   • probe localhost:3000 /api/version → web port (3000 first, 3001-3040 only as
//     a dev-entry fallback; cache, re-probe)
//   • resolve cliId/model from the web config page's saved pick (/api/config)
//   • load + refresh the "evaluated" map (/api/report-status)
//   • run batch evaluation (/api/batch-evaluate) and stream NDJSON to the popup
//   • open the web report page for an evaluated position
//   • fetch report bodies (markdown / checkup HTML) on behalf of the detail-page
//     reader modal —— the page itself cannot (https 页面拉 http 本地服务被混合内容拦下)

// ---- port probing ---------------------------------------------------------

// 端口固定 3000（ADR-0063 决策 1），探测口径随之改为「3000 优先，不通再放宽到
// 3001-3040」。备选区间只为 dev 入口留着（`node local/dev-web.mjs -p 3101`，3000 上
// 通常跑着托盘壳）；常规路径只发 1 个探活请求。判定逻辑全在 probe-pure.js（可单测），
// 这里只做 fetch + abort 计时 + 缓存。
importScripts("probe-pure.js");
const PROBE = self.__careerOpsProbePure;
if (!PROBE) throw new Error("[bg] probe-pure.js 未加载:扩展文件不完整");
importScripts("events-bus-pure.js");
const EVENTS_BUS = self.__careerOpsEventsBusPure;
if (!EVENTS_BUS) throw new Error("[bg] events-bus-pure.js 未加载:扩展文件不完整");
importScripts("eval-menu-pure.js");
const EVAL_MENU = self.__careerOpsEvalMenuPure;
if (!EVAL_MENU) throw new Error("[bg] eval-menu-pure.js 未加载:扩展文件不完整");
importScripts("followup-chat-scan-pure.js");
const CHAT_SCAN = self.__careerOpsFollowupChatScanPure;
if (!CHAT_SCAN) throw new Error("[bg] followup-chat-scan-pure.js 未加载:扩展文件不完整");

const PRIMARY_PORT = PROBE.PRIMARY_PORT;
// 报告正文比版本探活大得多，也要等 Next 真的读完盘、渲染完响应，给 10s：超了就是
// 服务挂了 / 盘在另一台机器上转不动，报错比让用户盯着一个空弹窗强。
const FETCH_CONTENT_TIMEOUT_MS = 10000;

let cachedPort = null;
let probing = null;

// Latest DOM diagnostics reported by the content script (for the popup's
// debug box, since BOSS blocks DevTools by resizing/kicking the page).
let lastContentDiag = null;

// 最近一轮探测的逐端口结果（probe-pure.diagOf）：popup 诊断框据此分清「3000 超时 =
// 服务忙」与「3000 拒连 = 没起服务」。以前的单值 lastProbeErr 会被最后 settle 的那个
// 端口覆盖，区间扫描下永远是最慢的那个赢，看不出真因。
let lastProbe = { at: 0, port: null, reason: null, table: {}, inflight: 0 };

// ---- 本地请求在飞计数（诊断用）---------------------------------------------
//
// 同源 HTTP/1.1 只有 6 条连接。池子被长连接占满时，探针连 socket 都拿不到，
// abort 计时器一到就报 timeout —— 与「服务端事件循环被占住」的症状一模一样。
// 实测（6 条 /api/events 占满、池外裸连接 3ms ok）：primary 6001ms timeout、
// retry 4000ms timeout。这两个计数是唯一能在诊断里区分二者的东西。
let inflightLocal = 0;

function enterLocal() {
  inflightLocal += 1;
}

function exitLocal() {
  inflightLocal = Math.max(0, inflightLocal - 1);
}

/**
 * 一次 /api/version 探测 → probe-pure 的归一形状（附 port）。
 * 这里只负责把「超时 / 异常 / 状态码 / 正文」摊平成 classifyProbe 的入参。
 */
async function probeVersion(port, timeoutMs) {
  enterLocal();
  const started = Date.now();
  const ctrl = new AbortController();
  // 超时那一刻的在飞请求数：探针自己也算一条，所以池满时这个值会贴着 6。
  let inflightAtEnd = 0;
  const timer = setTimeout(() => {
    inflightAtEnd = inflightLocal;
    ctrl.abort();
  }, timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/version`, { signal: ctrl.signal });
    let body = null;
    try {
      body = await res.json();
    } catch (e) {
      // 正文被截断 / 不是 JSON：abort 造成的不算「无效服务」，交给外层按超时判。
      if (ctrl.signal.aborted) throw e;
      body = null;
    }
    return { port, inflight: inflightAtEnd, ...PROBE.classifyProbe({ ms: Date.now() - started, status: res.status, body }) };
  } catch (e) {
    const timedOut = ctrl.signal.aborted || (e && e.name === "AbortError");
    return {
      port,
      inflight: inflightAtEnd,
      ...PROBE.classifyProbe({
        ms: Date.now() - started,
        timedOut,
        // 剩下的都是拒连 / CORS / host_permissions 缺失这类立刻失败的错
        error: timedOut ? null : (e && e.message) || String(e),
      }),
    };
  } finally {
    clearTimeout(timer);
    exitLocal();
  }
}

/** 已缓存端口的复核（返回布尔：这次是否仍然通）。 */
async function versionOk(port) {
  const r = await probeVersion(port, PROBE.PROBE_TIMEOUT_MS);
  return r.ok;
}

/** 备选区间 3001-3040 并发短扫（只为 dev 实例）。 */
function sweepAltPorts() {
  return Promise.all(PROBE.altPorts().map((port) => probeVersion(port, PROBE.ALT_PROBE_TIMEOUT_MS)));
}

/**
 * 采集一次：3000 主探 → 备选区间短扫 → 3000 二次复探（兜住冷启动的预热延迟）。
 * 三段结果一起交给 decideProbe 定端口，并留在 lastProbe 里供诊断。
 */
async function discoverPort() {
  const primary = await probeVersion(PRIMARY_PORT, PROBE.PROBE_TIMEOUT_MS);
  const alt = primary.ok ? [] : await sweepAltPorts();
  let retry = null;
  if (!primary.ok && !alt.some((o) => o.ok)) {
    retry = await probeVersion(PRIMARY_PORT, PROBE.RETRY_TIMEOUT_MS);
  }
  const d = PROBE.decideProbe({ primary, alt, retry });
  lastProbe = {
    at: Date.now(),
    port: d.port,
    reason: d.reason,
    table: PROBE.diagOf({ primary, alt, retry }),
    // 超时那一瞬的在飞请求数（取主探/复探里大的那个）。≥6 就是连接池被占满，
    // 而不是服务端慢 —— 这两种情况给用户的建议完全相反。
    inflight: Math.max(primary.inflight || 0, retry ? retry.inflight || 0 : 0),
  };
  return d.port;
}

function probePort() {
  if (cachedPort) return Promise.resolve(cachedPort);
  if (probing) return probing;
  probing = discoverPort().then(
    (port) => {
      probing = null;
      cachedPort = port;
      return cachedPort;
    },
    (err) => {
      // discoverPort 内部已吞掉所有网络错，这里只是不让 probing 卡在非 null 上。
      probing = null;
      throw err;
    },
  );
  return probing;
}

/** Drop the cached port so the next request re-probes (web restarted elsewhere). */
function invalidatePort() {
  cachedPort = null;
}

async function needPort() {
  const port = await probePort();
  if (port == null) throw new Error(portErrorText());
  return port;
}

/**
 * 探不通时给用户的那句话。
 *
 * timeout 与 refused 必须分开：前者是端口在听、服务进程在，只是没答复（事件循环被
 * 占住，或扩展自己把同源连接池占满）；后者才是真没起服务。把前者说成「未运行」
 * 会把用户指向一个根本没停的服务 —— 这正是本次排查里用户看到的那句话。
 */
function portErrorText() {
  const reason = lastProbe.reason;
  if (reason === "timeout") {
    const secs = Math.round(PROBE.PROBE_TIMEOUT_MS / 1000);
    const busy = lastProbe.inflight >= 6 ? "（扩展自身连接占满）" : "";
    return `本地服务在忙：${PRIMARY_PORT} 在 ${secs}s 内没答复${busy}；服务进程还在，稍后重试`;
  }
  if (reason === "http" || reason === "invalid") {
    return `${PRIMARY_PORT} 端口上的不是本项目的 web 服务（${reason}）；检查端口是否被别的程序占用`;
  }
  return `本地 web 服务未运行（${PRIMARY_PORT} 拒连，已放宽扫过 3001-3040）`;
}

/**
 * Port guaranteed live right now: verify the cached port first (it may have
 * gone away since it was probed), else re-probe. Prevents clicking an evaluated
 * badge from opening a dead localhost link when the dashboard restarted.
 */
async function ensureLivePort() {
  console.log("[bg] ensureLivePort cachedPort=", cachedPort);
  if (cachedPort && (await versionOk(cachedPort))) {
    console.log("[bg] cached port live:", cachedPort);
    return cachedPort;
  }
  invalidatePort();
  const p = await needPort();
  console.log("[bg] re-probed port:", p);
  return p;
}

// 本 SW 发往本机服务的普通请求统一走这里：fetch 没有默认超时，一个永远不回的响应
// 会一直占着浏览器对该源的连接（HTTP/1.1 同源上限 6 条），后面连 /api/version 探针
// 都只能在队尾等自己的 abort 计时 —— popup 就报「本地服务在忙」，而服务其实活着。
// ADR-0098 治的是服务端事件循环，治不了浏览器连接池。长连接（事件流 / NDJSON 批评估）
// 不走这里，它们的时长由评估本身决定。
const LOCAL_FETCH_TIMEOUT_MS = 15000;

async function localFetch(url, { timeoutMs = LOCAL_FETCH_TIMEOUT_MS, ...init } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  enterLocal();
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (ctrl.signal.aborted) {
      // 这次端口没答上来：丢掉缓存，让下一次探针重新发现（服务可能刚换端口/重启）。
      invalidatePort();
      throw new Error(`本地服务 ${timeoutMs}ms 未响应：${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    exitLocal();
  }
}

// ---- 共享事件通道（对齐服务端 ADR-0020 的多路复用总线）----------------------
//
// 服务端 /api/events 本来就是「一条连接多路复用所有 run」（帧 `{runId, ev}`，ev 带
// 单调 seq）。改造前扩展没吃这个设计：每次单职位评估各 fetch 一条 /api/events，
// 几条评估叠上快评就能占满同源 6 条连接，探针于是拿不到 socket、6s 后 abort ——
// 用户看到「服务在忙 / 未检测到服务」，服务其实 1-3ms 就能答。
//
// 现在全 SW 共用一条通道，runSingleViaApi 只是按 runId 订阅。
const EVENTS_IDLE_TIMEOUT_MS = 45000; // 服务端 15s 一帧心跳，三拍不来即判死
const EVENTS_RECONNECT_DELAY_MS = 1000;
const EVENTS_RECONNECT_MAX = 3;

const EVENTS_IDLE_CLOSE_MS = 60000; // 没有订阅者后留 60s，然后放掉这条连接让 SW 能睡

const runEvents = EVENTS_BUS.createBus();
// { base, ctrl, attempt }；null = 没建或已彻底放弃
let eventsChannel = null;
let channelIdleClose = null;

/** 确保通道在（不等待建连：总线会缓冲，订阅者按 runId 收）。 */
function ensureEventsChannel(base) {
  if (eventsChannel && eventsChannel.base === base && !eventsChannel.ctrl.signal.aborted) return;
  // 先换对象再 abort 旧连接：旧 pump 的 catch 会看到 ctrl 不匹配而放弃重连，
  // 同时旧连接立刻释放（否则换端口后老监听上那条会一直挂着占池子）。
  const prev = eventsChannel;
  const ctrl = new AbortController();
  eventsChannel = { base, ctrl, attempt: 0 };
  if (prev) prev.ctrl.abort();
  void pumpEventsChannel(base, ctrl, 0);
}

/**
 * 没有订阅者时延迟关掉通道。
 *
 * 常驻的连接会一直让 MV3 service worker 处于活跃态（未结束的 fetch 算活动），
 * SW 就再也睡不下去。所以评估结束后留 60s 热身窗口，之后放掉。
 */
function scheduleChannelIdleClose() {
  if (channelIdleClose) clearTimeout(channelIdleClose);
  channelIdleClose = setTimeout(() => {
    channelIdleClose = null;
    if (!eventsChannel || runEvents.subscribers() > 0) return;
    const ctrl = eventsChannel.ctrl;
    eventsChannel = null;
    ctrl.abort(); // pump 的 catch 见到 eventsChannel 已置空 → 不重连
  }, EVENTS_IDLE_CLOSE_MS);
}

/**
 * 读 /api/events 到断流为止。断流后按退避重连：服务端会在重连时整段回放
 * 所有在飞 run 的缓冲，events-bus 的 seq 去重保证重放不产生重复步骤 ——
 * 所以一次瞬时抖动不该让正在跑的评估直接失败。
 */
async function pumpEventsChannel(base, ctrl, attempt) {
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ctrl.abort(), EVENTS_IDLE_TIMEOUT_MS);
  };
  enterLocal();
  // 建连阶段也要计时：服务端在没有 in-flight run 时不立刻回响应头（首帧要等 15s
  // 心跳），万一连头都不回，不能让它无限挂着变成一条僵尸连接。
  armIdle();
  try {
    const res = await fetch(`${base}/api/events`, { signal: ctrl.signal, cache: "no-store" });
    if (!res.ok || !res.body) throw new Error(`事件通道不可用（${res.status}）`);
    armIdle();
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armIdle();
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        runEvents.publish(frame);
      }
    }
    throw new Error("事件通道提前结束");
  } catch (err) {
    // 已被更新的通道取代（端口变化 / 主动重建）：不重连，也不要覆盖新状态。
    if (!eventsChannel || eventsChannel.ctrl !== ctrl) return;
    const reason = err instanceof Error ? err.message : String(err);
    const next = attempt + 1;
    if (next > EVENTS_RECONNECT_MAX) {
      eventsChannel = null;
      runEvents.failAll(`事件通道断开（已重试 ${EVENTS_RECONNECT_MAX} 次）：${reason}`);
      return;
    }
    const nextCtrl = new AbortController();
    eventsChannel = { base, ctrl: nextCtrl, attempt: next };
    setTimeout(() => {
      if (eventsChannel && eventsChannel.ctrl === nextCtrl) void pumpEventsChannel(base, nextCtrl, next);
    }, EVENTS_RECONNECT_DELAY_MS);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    exitLocal();
  }
}

/** 订阅某条 run；返回退订函数（不立刻关共享通道 —— 它要留给下一个评估）。 */
function subscribeRunEvents(base, runId, handler) {
  if (channelIdleClose) {
    clearTimeout(channelIdleClose);
    channelIdleClose = null;
  }
  ensureEventsChannel(base);
  const off = runEvents.subscribe(runId, handler);
  return function unsubscribe() {
    off();
    if (runEvents.subscribers() === 0) scheduleChannelIdleClose();
  };
}

// ---- toolbar connection-status badge (ADR-0050) ---------------------------
//
// 把「本地 web 服务是否在线」外显到工具栏图标，不用点开 popup。连接状态是全局
// 属性，故 setBadge* 不带 tabId（全局常显）。二值：连上=绿✓、未连=红!（版本校验
// 失败按未连处理，无第三态；probing 不单独显示）。节流与视觉映射的纯逻辑抽到
// badge-pure.js（可单测），此处只做 chrome 接线。
importScripts("badge-pure.js");
const BADGE = self.__careerOpsBadgePure;
if (!BADGE) throw new Error("[bg] badge-pure.js 未加载:扩展文件不完整");

let lastBadgeAt = 0;
let lastBadgeConnected = null; // null=尚未确定（首次必探）

/**
 * 依当前连接状态重绘徽章。force=true 绕过 5s 节流（reprobe / 批量结束等明确信号）。
 * 节流命中时复用上次结果，不重新扫 3000-3040。
 */
async function updateBadge(force) {
  const d = BADGE.decideBadge({
    now: Date.now(),
    lastAt: lastBadgeAt,
    lastConnected: lastBadgeConnected,
    force: !!force,
  });
  if (!d.probe) {
    await paintBadge(d.connected);
    return;
  }
  lastBadgeAt = Date.now();
  const port = await ensureLivePort().catch(() => null);
  lastBadgeConnected = port != null;
  await paintBadge(lastBadgeConnected);
}

/** 落徽章（不含探测，供 updateBadge / get-state 复用）。 */
async function paintBadge(connected) {
  const v = BADGE.badgeVisual(connected);
  try {
    await chrome.action.setBadgeBackgroundColor({ color: v.color });
    await chrome.action.setBadgeText({ text: v.text });
  } catch {
    /* 无 action API / 极端环境：忽略，下次事件再刷 */
  }
}

// 冷启动即点亮：安装/更新、浏览器启动各探一次（不依赖用户先开 popup）。
chrome.runtime.onInstalled.addListener(() => {
  updateBadge(true).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  updateBadge(true).catch(() => {});
});
// 浏览中保持实时：切标签页、页面加载完成各刷一次（5s 节流兜底防端口扫描风暴）。
chrome.tabs.onActivated.addListener(() => {
  updateBadge().catch(() => {});
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo && changeInfo.status === "complete") updateBadge().catch(() => {});
});

// ---- cliId / model resolution ---------------------------------------------

/** Reuse the CLI + model picked on the web config page; fall back to sole installed. */
async function resolveEvalConfig(base) {
  let cliId = null;
  let model = null;
  let unknownEmployer = null;
  try {
    const cfg = await (await localFetch(`${base}/api/config`, { timeoutMs: 5000 })).json();
    if (cfg && typeof cfg.cliId === "string" && cfg.cliId) cliId = cfg.cliId;
    if (cfg && typeof cfg.model === "string" && cfg.model) model = cfg.model;
    if (cfg && cfg.unknownEmployer === "agency") unknownEmployer = "agency";
  } catch {
    /* server config missing — fall back below */
  }
  if (!cliId) {
    try {
      // /api/clis 冷启动要探一遍已装 CLI（ADR-0098 后约 3s），给 10s 上限。
      const d = await (await localFetch(`${base}/api/clis`, { timeoutMs: 10000 })).json();
      const installed = (d && d.clis ? d.clis : []).filter((c) => c.installed);
      // No single installed CLI to fall back to → pick a sensible default (the
      // career-ops flagship CLI first, else the first installed) instead of
      // leaving cliId empty and failing downstream with "CLI '' not found".
      if (installed.length === 1) cliId = installed[0].id;
      else {
        const preferred = installed.find((c) => c.id === "opencode") || installed[0];
        if (preferred) cliId = preferred.id;
      }
    } catch {
      /* no CLIs readable */
    }
  }
  return { cliId, model, unknownEmployer };
}

// ---- evaluated map --------------------------------------------------------

// normalizedUrl → { score, reportNum }; refreshed from /api/report-status.
let evaluated = {};

// ---- quick-eval scores ----------------------------------------------------

// normalizedUrl → { score, grade, reason }; persisted in chrome.storage.local so
// the quick score survives page navigation/reload (the detail page must still
// show it after a list-page quick eval). Independent of `evaluated` (full report).
let quickScores = {};

function quickKey(url) {
  if (typeof url !== "string") return "";
  try {
    const u = new URL(url.trim());
    u.protocol = "https:";
    u.hostname = u.hostname.toLowerCase();
    u.hash = "";
    return u.toString();
  } catch {
    return "";
  }
}

chrome.storage.local.get(["quickScores"], (r) => {
  quickScores = r && r.quickScores && typeof r.quickScores === "object" ? r.quickScores : {};
});

/** Tell every supported-board tab (zhipin/liepin/zhaopin) to refresh quick-score + re-render. */
async function notifyQuickUpdated() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.id) continue;
    if (tab.url && /^https?:\/\/([^/]*\.)?(zhipin|liepin|zhaopin)\.com\//.test(tab.url)) {
      try {
        await chrome.tabs.sendMessage(tab.id, { type: "quick-updated" });
      } catch {
        /* tab closed or content not injected — ignore */
      }
    }
  }
}

let evaluatedLoading = null;

async function loadEvaluated(base) {
  // 并发合并：多个 tab / 多轮刷新会同时要这份索引，/api/report-status 体积大，并发几份
  // 就把同源连接池占满，连探针都没位置。一次只跑一份，其余等同一次结果。
  if (evaluatedLoading) return evaluatedLoading;
  evaluatedLoading = (async () => {
    try {
      const res = await localFetch(`${base}/api/report-status`);
      console.log("[bg] loadEvaluated", base, "status=", res.status);
      const j = await res.json();
      evaluated = j && typeof j === "object" ? j : {};
      console.log("[bg] report-status keys=", Object.keys(evaluated).length);
      return evaluated;
    } catch (err) {
      // 保留上一次成功的索引：瞬时超时不该把全站徽章抹成空白，下一轮刷新会再来。
      console.log("[bg] loadEvaluated error:", err.message);
      return evaluated;
    }
  })();
  try {
    return await evaluatedLoading;
  } finally {
    evaluatedLoading = null;
  }
}

// ---- extension-driven explore scan (ADR-0007 E2/E5) -----------------------

// 探索页浏览器采集驱动从 Playwright 换到扩展:background 收「驱动扫描」后查既存
// 三站 tab,命中向该 tab content script 发 start-scan;无则 chrome.tabs.create 开
// 对应搜索 URL 再驱动。复用用户真实登录态,不新开独立 profile(E2)。
//
// 三站列表/详情 pathname 判定(与 site-*.js isDetailPath 保持一致,仅用于选既存
// tab 时尽量避开详情页;content 侧 start-scan 仍会再拦,双保险)。
// 扫描收尾判定(ADR-0007 E9)的纯逻辑层。manifest 未声明 "type":"module",本 SW 是
// 经典脚本,故用 importScripts —— 必须顶层同步调用(SW 起不来就全废)。
importScripts("wrapup-pure.js");
// 同包加载,理论上不会缺;缺了说明扩展文件不完整 —— 在加载期就炸出来,而不是让每条
// scan-done 静默失效。(与 core.js 对 SCAN 缺失的容忍口径不同:那里 content script 与
// SW 的版本会在"扩展重载"窗口期真实错配,这里两个文件同属一个 SW,不会。)
const WRAPUP = self.__careerWrapupPure;
if (!WRAPUP) throw new Error("[bg] wrapup-pure.js 未加载:扩展文件不完整");

const DRIVE_SOURCES = {
  zhipin: {
    hostRe: /^https?:\/\/([^/]*\.)?zhipin\.com\//i,
    isDetail: (p) => p.includes("/job_detail/"),
  },
  liepin: {
    hostRe: /^https?:\/\/([^/]*\.)?liepin\.com\//i,
    isDetail: (p) => /^\/(job|a)\/\d+\.shtml$/i.test(p),
  },
  zhaopin: {
    hostRe: /^https?:\/\/([^/]*\.)?zhaopin\.com\//i,
    isDetail: (p) => /^\/jobdetail\/[^/?#]+\.htm$/i.test(p),
  },
  // 前程无忧：详情页是 /<目录>/<纯数字>.html（/all/ 与 /<城市拼音>/ 两种），
  // 公司页 /all/co….html 不是纯数字，不会被当成详情页。
  "51job": {
    hostRe: /^https?:\/\/([^/]*\.)?51job\.com\//i,
    isDetail: (p) => /^\/[A-Za-z0-9_-]+\/\d+\.html$/i.test(p),
  },
};

// {source, url} → { scanId, tabId };同一 source+url 已有活跃驱动时,重复 drive-scan
// 直接回报 "active" 且不新开 tab(防连点/重放产生重复采集 tab)。key 为
// `${source}|${url}`:拆词扫描时猎聘同 source 多条不同关键词 URL 需独立 tab 各自
// 采集,不能按 source 去重 —— 否则第二条词会被 activeDrives 吞掉(采不全)。
const activeDrives = new Map();
const driveKey = (source, url) => `${source}|${url}`;

// ADR-0066：本次扫描开出的采集窗口账（scanId → [{scanId,windowId,tabId,source,originalUrl}]）。
// activeDrives 会随每条采集结束逐条摘除，收尾时点已读不到"这次一共开了哪些窗口"，
// 故单列一份存活到整轮 settle 的窗口账，供关窗判定用。窗口/其 tab 被关时同步剔除。
const scanWindows = new Map();
function recordScanWindow(rec) {
  if (!rec || typeof rec.windowId !== "number") return;
  const list = scanWindows.get(rec.scanId) || [];
  list.push(rec);
  scanWindows.set(rec.scanId, list);
}
function dropScanWindow(tabId) {
  for (const [sid, list] of scanWindows) {
    const kept = list.filter((r) => r.tabId !== tabId);
    if (kept.length === list.length) continue;
    if (kept.length) scanWindows.set(sid, kept);
    else scanWindows.delete(sid);
  }
}

// scanId → DiscoveredOffer[];content script 分批上报的增量本地缓冲,供探索页在采集
// 收尾后一次取回用于结果渲染(ADR-0021:上报只记「见过」台账,结果区是这些候选的
// 展示面;入管由用户在结果区勾选后显式确认)。
const scanOffers = new Map();

// ---- 扫描收尾(ADR-0007 E9) ------------------------------------------------

// 发起本次扫描的探索页 tab(由 localhost 桥的 sender.tab 给出),随 drive-scan 一起
// 进来。同一时刻只有一次探索页驱动的扫描(前端 runningRef 拦连点),故用单份模块状态
// 而非按 scanId 存表。
let exploreTabId = null;

// 已收尾过的 scanId:幂等,挡掉迟到的 scan-done 与事件竞态下的重复收尾。有条数上限 ——
// SW 常驻期内扫描次数无上限,不设界就是慢性泄漏。
const wrappedUpScans = new Set();
const WRAPPED_SCANS_MAX = 20;

/** 只切 active tab,**不动窗口焦点**:浏览器在后台时不该被拽到前台(E9)。 */
function activateExploreTab(tabId) {
  try {
    const p = chrome.tabs.update(tabId, { active: true });
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch (e) {
    console.log("[bg] wrap-up activate failed:", (e && e.message) || e);
  }
}

/** 向采集 tab 发停止采集(content 侧 stop-scan 处理器已存在,收尾会把剩余批次上报)。 */
function stopDriveTab(tabId) {
  try {
    const p = chrome.tabs.sendMessage(tabId, { type: "stop-scan" });
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch (e) {
    /* tab 已关 / content 未注入 —— 无需处理 */
  }
}

/** 收尾判定要的登记快照。判定自行按 scanId 归口(见 wrapup-pure 的 decideWrapUp)。 */
function driveSnapshots() {
  return [...activeDrives].map(([key, entry]) => ({ key, scanId: entry.scanId }));
}

/**
 * 摘掉某个 tab 在登记表里的全部登记 —— 「采集结束(scan-done)」与「采集 tab 被关」两条
 * 路径共用。tabId 优先,URL 后缀兜底(sender.tab 缺失时的老认领方式)。key 形状是
 * `${source}|${url}`,故必须按 key 精确摘,不能按 source 一把清(猎聘拆词时同 source
 * 有多条 URL 各自独立登记)。
 * @returns {string|null} 被摘掉的登记所属的 scanId;无匹配时 null(登记必然带 scanId,
 *   故 null 恒等于"没摘到东西")。
 */
function endDrivesForTab(tabId, url) {
  const keys = [];
  for (const [key, entry] of activeDrives) {
    if ((tabId != null && entry.tabId === tabId) || (url && key.endsWith(`|${url}`))) keys.push(key);
  }
  let endedScanId = null;
  for (const key of keys) {
    const entry = activeDrives.get(key);
    if (entry && entry.scanId) endedScanId = entry.scanId;
    activeDrives.delete(key);
  }
  return endedScanId;
}

/** 收尾判定 → 动作。ADR-0066：settle 为真(本次扫描全部采完)则按保护规则关闭本次
 *  开出的采集窗口，并把焦点还给探索页所在窗口。切旧「激活探索页 tab」行为已删除。 */
function runWrapUp(facts) {
  const decision = WRAPUP.decideWrapUp({ ...facts, wrappedUpScans: [...wrappedUpScans] });
  if (decision.settle) {
    wrappedUpScans.add(decision.scanId);
    while (wrappedUpScans.size > WRAPPED_SCANS_MAX) {
      // Set 保持插入序,淘汰最老的:SW 常驻期内扫描次数无上限,不设界就是慢性泄漏。
      wrappedUpScans.delete(wrappedUpScans.values().next().value);
    }
  }
  console.log(
    "[bg] scan wrap-up:",
    decision.reason,
    decision.settle ? `→ close windows for ${decision.scanId}` : "(not settled)",
  );
  if (decision.settle) closeScanWindows(decision.scanId, facts.exploreTabId).catch(() => {});
  return decision;
}

/** 关闭本次 scanId 应关的采集窗口：读各窗口当前 URL → decideCloseWindows 判保护
 *  → 关之，最后把焦点还给探索页所在窗口。已被用户关掉的 tab 读 URL 会抛错，按原样剔除。 */
async function closeScanWindows(scanId, exploreTabId) {
  const recs = scanWindows.get(scanId);
  scanWindows.delete(scanId);
  const facts = [];
  for (const r of recs || []) {
    let currentUrl = r.originalUrl;
    try {
      const tab = await chrome.tabs.get(r.tabId);
      if (tab && typeof tab.url === "string") currentUrl = tab.url;
    } catch {
      /* tab 已关：currentUrl 回落 originalUrl，归一化相等→被当作应关；窗口关不存在→静默 */
    }
    facts.push({ scanId: r.scanId, windowId: r.windowId, originalUrl: r.originalUrl, currentUrl, isDetailPath: isDetailPathFor(r.source, currentUrl), isAuthPage: isAuthUrl(currentUrl) });
  }
  const { closeWindowIds, keepWindowIds } = WRAPUP.decideCloseWindows({ drives: facts, scanId });
  console.log(
    "[bg] closeScanWindows", scanId,
    "close:", closeWindowIds.join(",") || "(none)",
    "keep:", keepWindowIds.join(",") || "(none)",
    "urls:", facts.map((f) => `${f.windowId}=${f.currentUrl}`).join(" | "),
  );
  for (const wid of closeWindowIds) {
    try {
      await chrome.windows.remove(wid); // Chrome 关窗 API 是 windows.remove（没有 windows.close）
      console.log("[bg] closeScanWindows closed", wid);
    } catch (e) {
      console.log("[bg] closeScanWindows FAILED to close", wid, ":", (e && e.message) || String(e));
    }
  }
  if (exploreTabId != null) await refocusExploreWindow(exploreTabId);
}

/** 把探索页所在窗口提到前台并激活其 tab（ADR-0066：多窗口扫完后焦点回探索页）。 */
async function refocusExploreWindow(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && typeof tab.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    activateExploreTab(tabId);
  } catch {
    /* 探索页 tab 已关：静默 */
  }
}

/** 粗判登录/验证页 URL（重定向到登录页多半已被 host/路径变更盖盖，这里给同站登录态页兜底）。 */
function isAuthUrl(url) {
  if (typeof url !== "string") return false;
  return /(\/(login|signin|register)(\b|[/?#])|web\/user|passport|\/(verify|captcha|security|checkcode)(\b|[/?#]))/i.test(url);
}

/** 该站当前 URL 是否职位详情页（用 DRIVE_SOURCES[source].isDetail 判 pathname）。
 *  用作关窗保护的"用户已点进去看"信号——比 pathname 与原始 URL 是否相等更准，
 *  不会误伤 BOSS 这类会把列表页自身路径 job→jobs 改写的站。 */
function isDetailPathFor(source, url) {
  const spec = DRIVE_SOURCES[source];
  if (!spec || typeof url !== "string") return false;
  try {
    return !!spec.isDetail(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** 问一句采集 tab:内容脚本按自己的状态答。无应答(tab 已关 / content 没注入 / 被换页)
 *  一律当死 —— fail-closed,理由见 wrapup-pure 的 decideDeadDrives(漏判会让收尾永不触发)。 */
async function pingDriveTab(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: "scan-ping" });
    return !!(r && r.active);
  } catch (e) {
    return false;
  }
}

/**
 * 采集端存活探测(ADR-0007 E10):反爬把采集 tab 整页跳到验证页 / 换域名时,content
 * script 连同它的定时器一起被销毁,`scan-done` 永远发不出来 —— 登记一直留着,收尾也
 * 永不触发,用户就停在验证页上。这里借前端 2s 一次的 scan-status 轮询顺手问一句:内容
 * script 按自己的状态回答,答不出或答"不在采集"就按该驱动结束处理(摘登记 + 走收尾)。
 * 只探已完成启动握手的登记 —— tab 刚开、content 还没注入时的无应答是正常的。
 */
async function probeDeadDrives() {
  const drives = [...activeDrives].map(([key, entry]) => ({
    key,
    scanId: entry.scanId,
    started: !!entry.started,
    tabId: entry.tabId,
  }));
  const probes = [];
  for (const d of drives) {
    if (!d.started) continue;
    probes.push({ key: d.key, alive: await pingDriveTab(d.tabId) });
  }
  const { deadKeys, scanId } = WRAPUP.decideDeadDrives({ drives, probes });
  if (deadKeys.length === 0) return;
  for (const key of deadKeys) activeDrives.delete(key);
  console.log("[bg] drive went silent → ended", deadKeys.length, "drive(s)");
  if (scanId) {
    runWrapUp({ drives: driveSnapshots(), scanId, exploreTabId });
  }
}

/**
 * tab 关闭的两条路径(E9):
 *   ① 探索页被关 → 结果再也无处展示(结果只活在原 tab 的 state 与 per-tab
 *      sessionStorage 里),停掉所有仍在跑的采集 —— 本动作**不受收尾开关管辖**,省的是
 *      浪费而非「回到页面」。已采到的由内容脚本收尾时照常上报落库,不丢数据。
 *   ② 采集 tab 被关 → 摘掉它的登记。残留登记会让 scan-status 永远报该平台 active
 *      (探索页进度轮询固定空转到 180s 兜底才退出),并让下一次相同条件的扫描被
 *      driveSource 判为「已在驱动中」而静默不打开任何 tab。
 */
chrome.tabs.onRemoved.addListener((tabId) => {
  chatFollowupByTab.delete(tabId);
  if (exploreTabId != null && tabId === exploreTabId) {
    const drives = [...activeDrives].map(([key, entry]) => ({ key, tabId: entry.tabId }));
    const abort = WRAPUP.decideAfterExploreGone({ drives });
    for (const key of abort.clearKeys) activeDrives.delete(key);
    for (const id of abort.stopTabIds) stopDriveTab(id);
    // ADR-0066 决议 4：探索页被关=中止采集，本次开出的采集窗口按同一保护规则关掉，
    // 并把窗口账清空——否则窗口留在桌面、scanWindows 残留到下次扫描。探索页已关，
    // closeScanWindows 的焦点归还传 null 自然跳过。
    for (const sid of [...scanWindows.keys()]) closeScanWindows(sid, null).catch(() => {});
    exploreTabId = null; // 之后迟到的 scan-done 只会 settle,不再切焦点
    console.log("[bg] explore tab closed → stopped", abort.stopTabIds.length, "drive(s)");
    return;
  }
  const endedScanId = endDrivesForTab(tabId, null);
  dropScanWindow(tabId); // 采集窗口/其 tab 被用户关掉 → 从窗口账剔除，免得收尾去关已不存在的窗口
  if (endedScanId) {
    runWrapUp({ drives: driveSnapshots(), scanId: endedScanId, exploreTabId });
  }
});

/** 向某 tab 的 content script 发 start-scan(tab 未注入/已关闭时返回 {ok:false})。
 *  maxCount:该站采集条数上限(来自 web 配置),透传给累积器覆盖硬编码 SCAN_MAX。 */
async function tryStartScan(tabId, scanId, maxCount) {
  try {
    const msg = { type: "start-scan", scanId };
    if (typeof maxCount === "number" && maxCount > 0) msg.maxCount = maxCount;
    return (await chrome.tabs.sendMessage(tabId, msg)) || { ok: false };
  } catch {
    return { ok: false, error: "no-receiver" };
  }
}

/** 等 tab 加载到 status complete,或超时放行(SPA 注入可能晚于 complete,放行后再试)。 */
function waitTabLoaded(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

/** 新开搜索窗口、等加载完成、驱动扫描;content 未及时就绪时多等 800ms 重试一轮。
 *  ADR-0066:每平台一个下半屏独立窗口(取代在当前窗口开 tab)。bounds 来自探索页
 *  (window.screen 算好下发),缺失或尺寸非法时退回默认窗口位置。 */
async function openAndDrive(source, url, scanId, maxCount, bounds) {
  try {
    const key = driveKey(source, url);
    const winOpts = { url };
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      winOpts.left = bounds.left;
      winOpts.top = bounds.top;
      winOpts.width = bounds.width;
      winOpts.height = bounds.height;
    }
    const win = await chrome.windows.create(winOpts);
    // chrome.windows.create 的创建期 bounds 在部分环境(尤其 SW 刚唤醒的第一个窗口)会被
    // 忽略、退化成级联默认位置。拿到窗口后用 windows.update 再钉一次位置/尺寸——这是
    // 已知更可靠的做法;create 已生效时 update 为幂等空操作。
    if (win && win.id != null && bounds && bounds.width > 0 && bounds.height > 0) {
      await chrome.windows
        .update(win.id, { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height, state: "normal" })
        .catch(() => {});
    }
    const tabId = win.tabs && win.tabs[0] ? win.tabs[0].id : undefined;
    activeDrives.set(key, { scanId, tabId, windowId: win.id, originalUrl: url, started: false });
    await waitTabLoaded(tabId);
    let res = await tryStartScan(tabId, scanId, maxCount);
    if (!res || !res.ok) {
      await new Promise((r) => setTimeout(r, 800));
      res = await tryStartScan(tabId, scanId, maxCount);
    }
    if (res && res.ok) {
      // 握上手才算"这个采集端应该活着":在此之前无应答是正常的,存活探测必须让开这段窗口。
      const entry = activeDrives.get(key);
      if (entry) entry.started = true;
      recordScanWindow({ scanId, windowId: win.id, tabId, source, originalUrl: url });
      return { source, status: "created", tabId, windowId: win.id, scanId: res.scanId || scanId };
    }
    activeDrives.delete(key); // 启动失败:清登记,允许后续重试驱动
    return { source, status: "failed", tabId, windowId: win.id, error: (res && res.error) || "content not ready" };
  } catch (e) {
    return { source, status: "failed", error: (e && e.message) || String(e) };
  }
}

/**
 * 驱动单个平台:查既存 hosts 命中 tab,优先取列表页驱动;都不可用/被拒则新开搜索
 * tab。activeDrives 按 {source,url} 登记成功来源,scan-done 时清除,避免重复驱动。
 */
async function driveSource(source, url, scanId, maxCount, bounds) {
  const spec = DRIVE_SOURCES[source];
  const key = driveKey(source, url);
  const active = activeDrives.get(key);
  if (active) return { source, status: "active", tabId: active.tabId, windowId: active.windowId, scanId: active.scanId };
  if (!spec) return { source, status: "failed", error: "unknown source" };
  return openAndDrive(source, url, scanId, maxCount, bounds);
}

/**
 * 收「驱动扫描」:遍历请求的平台,查/开 tab 并驱动。scanId 缺省时生成一次会话 id
 * 并随结果返回(web 侧后续重放同 id 走路由幂等)。返回每平台 task 状态。
 */
async function driveScan(msg, sender) {
  const scanId = typeof msg.scanId === "string" && msg.scanId.trim() ? msg.scanId.trim() : `ext-scan-${Date.now()}`;
  const requested = Array.isArray(msg.sources)
    ? msg.sources
        .map((s) => (s && typeof s.source === "string" ? s : { source: s }))
        .filter((s) => s && typeof s.source === "string" && DRIVE_SOURCES[s.source] && typeof s.url === "string" && /^https?:\/\//i.test(s.url))
        .map((s) => ({ source: s.source, url: s.url, maxCount: typeof s.maxCount === "number" && s.maxCount > 0 ? s.maxCount : undefined, bounds: s.bounds && typeof s.bounds === "object" ? s.bounds : undefined }))
    : [];
  // 收尾上下文:web-bridge 是注入在本地面板上的 content script,故 sender.tab 就是发起
  // 本次扫描的探索页 tab —— 不用猜端口,也不用从页面 URL 反推。扫完据此把焦点还回此窗口。
  exploreTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
  if (requested.length === 0) return { ok: true, scanId, connected: true, tasks: [] };
  const tasks = [];
  for (const s of requested) {
    // 顺序驱动(每平台一次采集会话,避免同时弹多个搜索 tab)。每步失败不中断其它平台。
    tasks.push(await driveSource(s.source, s.url, scanId, s.maxCount, s.bounds));
  }
  // 全部平台一个都没起来:openAndDrive 是先开 tab 再握手,失败时 tab 留着(只摘登记),
  // 用户已经被带到那个空 tab 上 —— 立即收尾把他送回探索页(E9)。部分失败不在此列,
  // 仍等成功启动的平台跑完(它们各自的 scan-done 会触发收尾)。
  if (!tasks.some((t) => t && (t.status === "created" || t.status === "active"))) {
    runWrapUp({ drives: driveSnapshots(), scanId, exploreTabId });
  }
  return { ok: true, scanId, connected: true, tasks };
}

/**
 * content script 分批上报 → SW 转发 web /api/explore/seen(ADR-0021,改自 E5 的
 * /api/explore/add)。采集只记「见过」台账(scan-history.tsv),不写 pipeline.md ——
 * 「扫描 ≠ 加入管道」,入管由用户在探索页结果区勾选后经 /api/explore/add 显式确认。
 * 批量上报本身即活动事件,间隔常醒来 SW,无需额外 keepalive。环回同源走
 * host_permissions,CORS 豁免。
 */
async function relayScanBatch(scanId, offers) {
  const base = `http://127.0.0.1:${await ensureLivePort()}`;
  const res = await localFetch(`${base}/api/explore/seen`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scanId, offers }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) console.log(`[bg] scan-batch relay ${res.status}:`, j && j.error);
  return j;
}

// ---- 报告跳转目标解析（ADR-0055）------------------------------------------
//
// 点击「已评估」徽章不再无条件新开标签页：先在已开标签页里找一个本项目 web 端，
// 命中就激活它并把报告开在它里面，找不到才退回 chrome.tabs.create。候选筛选、端口
// 优先、「最近活跃」近似规则、同 URL 幂等、兜底与报错分支全在 report-target-pure.js
// （可单测），此处只做 chrome 接线。
importScripts("report-target-pure.js");
const REPORT_TARGET = self.__careerOpsReportTargetPure;
if (!REPORT_TARGET) throw new Error("[bg] report-target-pure.js 未加载:扩展文件不完整");

// 前端路由跳转应声窗口:页面 hydrate 后是同步应答的;这段只用来兜住「还没 hydrate /
// 老版本 web 没有监听器」——那时必须回退整页导航,不能让点击悬空。
const NAV_ROUTE_TIMEOUT_MS = 1200;

/**
 * 请 web 端在自己页面里前端路由跳到 path（不刷新，ADR-0055 修订）。
 * 经 web-bridge.js 的 career-navigate 入口转发给页面,页面 ExtNavBridge 跳转后回 ack。
 * 没 ack（旧版 web / 未 hydrate / content script 不在）→ 用 url 整页导航兜底。
 * @returns {Promise<"routed"|"reloaded">}
 */
async function navigateInWebTab(tabId, path, url) {
  const ack = await Promise.race([
    chrome.tabs.sendMessage(tabId, { type: "career-navigate", path }).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), NAV_ROUTE_TIMEOUT_MS)),
  ]);
  if (ack && ack.ok) return "routed";
  await chrome.tabs.update(tabId, { url, active: true });
  return "reloaded";
}

/**
 * open-report / open-web 共用的候选池与「当前窗口」采集（ADR-0055 / ADR-0078）。
 * 「当前窗口」取最近聚焦窗口，取不到则退化用发起本次点击的招聘站 tab 所在窗口
 * （content script 的 sender.tab 就是它）。
 */
async function collectWebTabContext(sender) {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  let currentWindowId = null;
  try {
    const w = await chrome.windows.getLastFocused({});
    currentWindowId = w && typeof w.id === "number" ? w.id : null;
  } catch {
    /* 窗口接口不可用：退到 sender.tab（下面兜） */
  }
  if (currentWindowId == null && sender && sender.tab) {
    currentWindowId = typeof sender.tab.windowId === "number" ? sender.tab.windowId : null;
  }
  return { tabs, currentWindowId };
}

/**
 * 复用分支的统一 choreography（ADR-0055 修订 / ADR-0078）：先把 web 端标签页提到
 * 前台（聚焦先于跳转，点击立即有反馈），再按落点性质决定怎么「到达」。返回最终 mode。
 *   - forceReload：落点不是前端路由页（体检 API 端点）→ 整页导航；
 *   - 其余：navigate=true 走前端路由（无 ack 回退整页），false 只聚焦不重载。
 * 不 tabs.move 搬家，也不关不动招聘站页面——用户切回去仍在原职位页。
 */
async function revealWebTab(target, forceReload) {
  await chrome.tabs.update(target.tabId, { active: true });
  if (target.windowId != null) {
    await chrome.windows.update(target.windowId, { focused: true }).catch(() => {});
  }
  if (forceReload) {
    await chrome.tabs.update(target.tabId, { url: target.url, active: true });
    return "reloaded";
  }
  return target.navigate ? await navigateInWebTab(target.tabId, target.path, target.url) : "focused";
}

/**
 * open-report 的落点解析与跳转编排（ADR-0055 修订 / ADR-0078）。open-web 带报告号
 * 时也走这条链（🌐 的主落点是当前职位的报告页）。返回值直接作为 sendResponse 载荷。
 */
async function resolveReportJump(msg, sender) {
  // 端口探测失败即报错、不跳转：把一个已经连不上的页面推到用户面前，比直说
  // 「web 服务没跑」更困惑（ADR-0055 决策 8，纯层负责把 null port 变成 error）。
  // 注意探测与 API base 走 127.0.0.1，而打开给用户看的页面一律用 localhost——
  // 两者是不同 origin，勿「顺手统一」（见 report-target-pure.js 的 reportUrl）。
  const port = await ensureLivePort().catch(() => null);
  // 候选池与「当前窗口」的采集口径 open-report / open-web 共用（ADR-0078）。
  const { tabs, currentWindowId } = await collectWebTabContext(sender);
  const target = REPORT_TARGET.pickReportTarget({
    livePort: port,
    tabs,
    currentWindowId,
    num: msg.num,
    kind: msg.kind,
  });
  if (target.action === "error") return { ok: false, error: target.error };
  if (target.action === "create") {
    // 服务活着但没有任何 web 端标签页：退回今天的行为，别让用户点不动徽章。
    await chrome.tabs.create({ url: target.url });
    return { ok: true, reportUrl: target.url, mode: "created" };
  }
  // 复用：先把 web 端标签页提到前台，再请它自己前端路由跳过去（不刷新页面，
  // ADR-0055 修订）；web 端没应声才回退整页导航。体检报告的落点是一个 API
  // 端点（直接返回那份自包含 HTML），不是 web 端的应用路由：让页面自己
  // router.push 过去会撞上 404 页，只能整页导航（forceReload）。
  const mode = await revealWebTab(target, msg.kind === "checkup" && target.navigate);
  return { ok: true, reportUrl: target.url, mode };
}

// ---- 列表卡「评估中 / 排队中」------------------------------------------------
//
// 扩展发起的评估经 web 端 /api/run 进全局并发池，池里此刻在跑 / 在排队的任务由
// /api/active-runs 统一给出（running + queued 两段，都带 runId 与 url）。列表卡靠它
// 知道自己这一条是不是正在评估、以及在排队第几位 —— 卡片本身收不到任何任务事件。
//
// 轮询频率由 content script 决定（3s）。这里再加 2s 的短缓存：同一屏上十几种卡片
// 一次 applyAllInjections 会各自问一次，没有缓存就等于一次批量打十六七个请求。
const ACTIVE_RUNS_TTL_MS = 2000;
let activeRunsCache = { at: 0, payload: null };

/** 只把卡片需要的字段透出去：runId / url / 状态 / 排队位次。 */
function normalizeActiveRuns(snapshot) {
  const pick = (t, status) => {
    if (!t || typeof t !== "object") return null;
    if (typeof t.runId !== "string" || !t.runId) return null;
    const out = { runId: t.runId, url: typeof t.url === "string" ? t.url : "", status };
    if (status === "queued" && Number.isFinite(Number(t.position))) out.position = Number(t.position);
    return out;
  };
  const running = (snapshot && Array.isArray(snapshot.running) ? snapshot.running : []).map((t) => pick(t, "running")).filter(Boolean);
  const queued = (snapshot && Array.isArray(snapshot.queued) ? snapshot.queued : []).map((t) => pick(t, "queued")).filter(Boolean);
  return { running, queued };
}

async function loadActiveRuns() {
  const now = Date.now();
  if (activeRunsCache.payload && now - activeRunsCache.at < ACTIVE_RUNS_TTL_MS) return activeRunsCache.payload;
  let payload;
  const port = await ensureLivePort().catch(() => null);
  if (port == null) {
    payload = { ok: false, connected: false, running: [], queued: [] };
  } else {
    try {
      // 「评估中/排队中」胶囊每 3s 轮询一次，读不到就该尽快回落，不能无限挂着占连接。
      const res = await localFetch(`http://127.0.0.1:${port}/api/active-runs`, { timeoutMs: 5000 });
      const j = res.ok ? await res.json().catch(() => null) : null;
      payload = j
        ? { ok: true, connected: true, ...normalizeActiveRuns(j) }
        : { ok: false, connected: true, error: `任务列表读不出来（${res.status}）`, running: [], queued: [] };
    } catch (err) {
      payload = { ok: false, connected: true, error: `任务列表读取失败：${(err && err.message) || err}`, running: [], queued: [] };
    }
  }
  activeRunsCache = { at: now, payload };
  return payload;
}

/** 「评估中 / 排队中」胶囊的落点解析与跳转（同 resolveReportJump 的编排）。 */
async function resolveJobJump(msg, sender) {
  const port = await ensureLivePort().catch(() => null);
  const { tabs, currentWindowId } = await collectWebTabContext(sender);
  const target = REPORT_TARGET.pickJobTarget({ livePort: port, tabs, currentWindowId, runId: msg && msg.runId });
  if (target.action === "error") return { ok: false, error: target.error };
  if (target.action === "create") {
    await chrome.tabs.create({ url: target.url });
    return { ok: true, jobUrl: target.url, mode: "created" };
  }
  const mode = await revealWebTab(target, false);
  return { ok: true, jobUrl: target.url, mode };
}

// ---- 智联列表卡的 JD 代抓 ----------------------------------------------------
//
// 智联搜索页是 i.zhaopin.com / www.zhaopin.com、收藏页是 i.zhaopin.com 抓
// jobs.zhaopin.com 的详情页，页面上下文被 CORS 挡死（实测 Failed to fetch）。
// service worker 有 host_permissions（https://*.zhaopin.com/*），由它代抓再把
// HTML 文本回给 content script，解析仍在站点侧（选择器归 site-*.js）。
//
// 只放白名单三站：这条消息的入参是页面给的一个 URL，扩成任意 URL 等于把 SW 变成
// 一个跳过 CORS 的通用代理。体积上限针对「剥掉脚本后的净标记」——智联真实详情页
// 实测可到 1.6MB+（内嵌大量 JSON/脚本，2026-11 实例 1.69MB 仍是正常职位页），
// 原始体积已无判别力；剥掉 script/style/noscript/注释后正常页远小于 400KB，
// 超限才是异常膨胀。被拦到验证/登录页由消费端「JD 文本过短」兜住。
const FETCH_HTML_TIMEOUT_MS = 15000;
const FETCH_HTML_MAX_CHARS = 400000;
const FETCH_HTML_HOSTS = [/(^|\.)zhaopin\.com$/i, /(^|\.)zhipin\.com$/i, /(^|\.)liepin\.com$/i, /(^|\.)51job\.com$/i];

/** 把详情页 HTML 瘦身并做体积校验。两个抓取通道（SW fetch / 后台标签页）共用，
 *  保证返回形状与错误文案一致：消费端只用 DOM 选择器取正文，脚本样式对它无用。 */
function shapeDetailHtml(html, finalUrl) {
  const slim = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  if (slim.length > FETCH_HTML_MAX_CHARS) {
    // 净标记仍超限才是真异常：带出页面标题与最终 URL，复制错误信息即可定位。
    const m = slim.match(/<title[^>]*>([^<]{0,120})/i);
    const title = m ? m[1].trim() : "";
    return {
      ok: false,
      error:
        `详情页返回内容异常（过大）：净内容 ${slim.length} 字符（上限 ${FETCH_HTML_MAX_CHARS}）` +
        (title ? `\n返回页面标题：${title}` : "") +
        (finalUrl ? `\n最终 URL：${finalUrl}` : ""),
    };
  }
  return { ok: true, html: slim };
}

/** 等后台标签页加载到 complete。监听挂上之前页面可能已经加载完，所以先探一次现状，
 *  否则会白等到超时（本地缓存命中的详情页几百毫秒就 complete）。 */
function waitTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        chrome.tabs.onUpdated.removeListener(onUpdated);
      } catch {
        /* 扩展正在卸载 */
      }
      fn(arg);
    };
    const timer = setTimeout(() => finish(reject, new Error("详情页加载超时")), timeoutMs);
    function onUpdated(id, info) {
      if (id === tabId && info && info.status === "complete") finish(resolve);
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab && tab.status === "complete") finish(resolve);
      })
      .catch(() => {
        /* tab 已被关掉，交给超时或后续 updated 事件处理 */
      });
  });
}

/**
 * 51job 专用：用后台标签页抓详情页。
 *
 * 为什么不用 SW fetch：前程无忧对无会话的详情请求直接回 405（实测同源带 cookie 是
 * 200 + 195KB 完整 JD，去掉 cookie 只有 405 + 2.5KB 空壳）。扩展 SW 的跨站 fetch
 * 不携带站点会话 cookie，拿回来必然没有正文。改成开一个不抢焦点的后台标签页做同源
 * 导航，cookie 由浏览器正常带上，加载完成后取 outerHTML，用完立即关闭。
 *
 * 只在 51job 上走这条通道：另三站用 SW fetch 一直正常，不动它们的行为。
 */
async function fetchDetailHtmlViaTab(u) {
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: u.toString(), active: false });
    tabId = tab && tab.id;
    if (tabId == null) return { ok: false, error: "详情页抓取失败：无法打开后台标签页" };
    await waitTabComplete(tabId, FETCH_HTML_TIMEOUT_MS);
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.documentElement.outerHTML,
    });
    const html = String((res && res.result) || "");
    if (!html) return { ok: false, error: "详情页抓取失败：后台标签页没有返回内容" };
    return shapeDetailHtml(html, "");
  } catch (err) {
    const msg = (err && err.message) || String(err || "");
    return { ok: false, error: /超时/.test(msg) ? "详情页抓取超时" : `详情页抓取失败：${msg}` };
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* tab 已被用户或浏览器关掉 */
      }
    }
  }
}

async function fetchDetailHtml(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch {
    return { ok: false, error: "详情页地址无效" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, error: "详情页地址无效" };
  if (!FETCH_HTML_HOSTS.some((re) => re.test(u.hostname))) return { ok: false, error: "详情页地址不在支持的站点内" };
  // 51job 的会话 cookie 不随 SW 跨站请求发送，必须走标签页通道（见上方注释）。
  if (/(^|\.)51job\.com$/i.test(u.hostname)) return fetchDetailHtmlViaTab(u);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_HTML_TIMEOUT_MS);
  try {
    const res = await fetch(u.toString(), { credentials: "include", signal: ctrl.signal });
    const html = await res.text();
    if (!res.ok) return { ok: false, error: `详情页抓取失败：HTTP ${res.status}` };
    return shapeDetailHtml(html, res.url && res.url !== u.toString() ? res.url : "");
  } catch (err) {
    const aborted = err && (err.name === "AbortError" || err.code === 20);
    return { ok: false, error: aborted ? "详情页抓取超时" : `详情页抓取失败：${(err && err.message) || err}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 抓原始详情 HTML（不剥离 script/style）：职位下线状态可能藏在页面 JSON 里。 */
async function fetchRawHtml(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch {
    return { ok: false, error: "详情页地址无效" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, error: "详情页地址无效" };
  if (!FETCH_HTML_HOSTS.some((re) => re.test(u.hostname))) return { ok: false, error: "详情页地址不在支持的站点内" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_HTML_TIMEOUT_MS);
  try {
    const res = await fetch(u.toString(), { credentials: "include", signal: ctrl.signal });
    const html = await res.text();
    if (!res.ok) return { ok: false, status: res.status, error: `详情页抓取失败：HTTP ${res.status}` };
    return { ok: true, status: res.status, html, url: res.url && res.url !== u.toString() ? res.url : "" };
  } catch (err) {
    const aborted = err && (err.name === "AbortError" || err.code === 20);
    return { ok: false, error: aborted ? "详情页抓取超时" : `详情页抓取失败：${(err && err.message) || err}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 从详情页 HTML 判定职位是否已下线：true=下线、false=在线、null=无法判断。 */
function detectJobOfflineFromHtml(rawUrl, html) {
  const text = String(html || "");
  if (!text) return null;
  let host = "";
  try {
    host = new URL(String(rawUrl || "")).hostname;
  } catch {
    host = "";
  }
  if (/(^|\.)liepin\.com$/i.test(host)) {
    if (/stop-apply-header|apply-stop-title|该职位已暂停招聘|该职位已下线|职位已下线/.test(text)) return true;
    if (/job-intro|职位描述|job-detail/.test(text)) return false;
    return null;
  }
  if (/(^|\.)zhaopin\.com$/i.test(host)) {
    const m = text.match(/"jobStatus"\s*:\s*(\d+)/) || text.match(/"positionStatus"\s*:\s*(\d+)/);
    if (m) {
      const n = Number(m[1]);
      if (n === 4) return true;
      if (n === 3) return false;
    }
    return null;
  }
  if (/(^|\.)zhipin\.com$/i.test(host)) {
    const slim = text
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
    if (/职位已关闭|该职位已关闭|职位已下线|该职位已下线|停止招聘|职位不存在|职位已不存在/.test(slim)) return true;
    // 已删除/不存在的职位 BOSS 返回 404 页「您访问的页面不存在-BOSS直聘」，不是「职位已关闭」。
    if (/您访问的页面不存在|页面不存在-BOSS直聘/.test(slim)) return true;
    if (/"jobStatusDesc"\s*:\s*"[^"]*(?:关闭|下线|停止招聘|不存在)/.test(text)) return true;
    if (/class="[^"]*job-sec-text|class="[^"]*job-detail/.test(text)) return false;
    return null;
  }
  return null;
}

// ---- 自动跟进：把用户已确认的一条消息交给招聘站页面的 followup-send.js ----
//
// 边界：一次点击只发一条。这里的重试只针对「消息送不到内容脚本」（刚开的 tab /
// 扩展刚重载），一旦送达就不再发第二次——发送本身绝不重试。结果原样回 web
// （sent / uncertain / failed + 原因码），记录由 web 侧决定。

const FOLLOWUP_CONTENT_RETRY = 3;
const FOLLOWUP_CONTENT_RETRY_MS = 700;
// 发送成功后先在招聘站页面停 5 秒再切回面板：回读校验通过只代表按钮点了、字进了
// 聊天流，站点侧的收尾（提交、入库、状态同步）还没走完。立刻把页面切到后台
// （失焦 + 定时器降频）会让这条消息停在半路发不出去。这 5 秒也留给用户看一眼回显。
const FOLLOWUP_SETTLE_MS = 5000;

/** URL → 比较键（origin + 去尾斜杠的路径）；非法 URL 返回 null。 */
function urlMatchKey(raw) {
  try {
    const u = new URL(raw);
    return { origin: u.origin, path: u.pathname.replace(/\/+$/, "") };
  } catch {
    return null;
  }
}

/** 找已开的同职位页（同 origin，路径相同或互为前缀）。 */
async function findFollowupTab(raw) {
  const key = urlMatchKey(raw);
  if (!key || !key.path) return null;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const hits = tabs.filter((tab) => {
    if (!tab.url) return false;
    const k = urlMatchKey(tab.url);
    // 根路径 tab（站点首页，path=""）不能当同职位页复用："" 是任何路径的前缀，
    // 一旦站点有首页 tab（含上一个岗位已下线被弹回首页的情况），后续每个职位都会
    // 被塞进这个首页 tab 里找不到聊天框 → no-input（2026-12-31 实证：#1900 弹回首页后
    // #1899 紧接着复用该 tab 失败）。
    if (!k || !k.path || k.origin !== key.origin) return false;
    return k.path === key.path || k.path.startsWith(`${key.path}/`) || key.path.startsWith(`${k.path}/`);
  });
  if (!hits.length) return null;
  return hits.find((tab) => tab.active) || hits[0];
}

/** 没开就新开并等加载；content script 在 document_idle 注入，多留 800ms。 */
async function openFollowupTab(raw) {
  const tab = await chrome.tabs.create({ url: raw, active: true });
  await waitTabLoaded(tab.id, 15000);
  await new Promise((resolve) => setTimeout(resolve, 800));
  return tab;
}

/** 发送收尾把焦点还给本地面板 tab（同探索页收尾 refocusExploreWindow 的口径）：
 *  只聚焦窗口 + 切 active，不动招聘站页面。面板跑在 Electron 壳里时没有 tab，
 *  sender.tab 为 null，这里自然空转。 */
async function refocusWebTab(tabId) {
  if (tabId == null) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && typeof tab.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    const p = chrome.tabs.update(tabId, { active: true });
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {
    /* 面板 tab 已关：静默 */
  }
}

/** 当前停留等待：{ tabId, cancel } | null。页面点「留在本页」时经 onMessage 取消。 */
let settleWait = null;

/**
 * 发送成功后停在招聘页 N 毫秒；期间页面浮出倒计时条（followup-settle-bar.js）。
 * 用户点「留在本页」→ 页面发 followup-settle-stop → 这里立即结束并回 true
 * （不切回面板，用户继续待在招聘页）；没人中断则等满 5 秒回 false（照旧切回）。
 * 页面拿不到通知（脚本缺失 / 扩展刚重载）也照样等满，只是没有中断入口。
 */
function beginSettleWait(tabId) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (stayed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (settleWait && settleWait.cancel === cancel) settleWait = null;
      resolve(stayed === true);
    };
    const cancel = () => finish(true);
    const timer = setTimeout(() => finish(false), FOLLOWUP_SETTLE_MS);
    settleWait = { tabId, cancel };
    // 页面没挂脚本时这一步会失败：照样等满 5 秒，只是没有中断入口，不影响主流程。
    try {
      const p = chrome.tabs.sendMessage(tabId, { type: "followup-settle", ms: FOLLOWUP_SETTLE_MS });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      /* 通知发不到：忽略 */
    }
  });
}

async function sendFollowup(msg, sender) {
  const url = typeof (msg && msg.url) === "string" ? msg.url.trim() : "";
  const text = typeof (msg && msg.text) === "string" ? msg.text : "";
  if (!/^https?:\/\//i.test(url)) return { ok: false, status: "failed", reason: "no-url" };
  if (!text.trim()) return { ok: false, status: "failed", reason: "empty-text" };
  // 发起方是本地面板上的 web-bridge（localhost 桥），sender.tab 就是那个面板 tab。
  // 发送收尾（sent）时把焦点还给它，用户接着在弹窗里完成「记录跟进」这一步。
  const webTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;

  // 页面已开 → 提到前台（用户要能看见填了什么、发出去了什么）；没开 → 新开。
  let tab = await findFollowupTab(url);
  if (tab && typeof tab.id === "number") {
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    if (typeof tab.windowId === "number") await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  } else {
    tab = await openFollowupTab(url);
  }
  if (!tab || typeof tab.id !== "number") return { ok: false, status: "failed", reason: "no-tab" };

  let lastError = null;
  // 「点过继续沟通」这件事必须由 SW 记住：点完页面就跳走，旧文档里的脚本随之
  // 销毁，新文档不知道自己是怎么进来的。这里等页面加载完，把标志带给下一次。
  let entryClicked = false;
  let jobContact = "";
  for (let attempt = 0; attempt < FOLLOWUP_CONTENT_RETRY; attempt += 1) {
    try {
      const res = await chrome.tabs.sendMessage(tab.id, { type: "followup-send", text, entryClicked, jobContact, url });
      if (res && res.status === "navigating") {
        // 上一次一个字都没写，只是点了入口：等聊天页加载完再来一次，不算发送重试。
        // 岗位页上读到的招聘者姓名一起带过去，聊天窗读不到名字时用它兜。
        jobContact = typeof res.entryContact === "string" ? res.entryContact : "";
        await waitTabLoaded(tab.id, 8000);
        await new Promise((resolve) => setTimeout(resolve, 800));
        entryClicked = true;
        continue;
      }
      if (res && typeof res === "object") {
        // 只有 sent 才切走：uncertain 要留在招聘页核对回显（followup-send.js 的口径），
        // failed 要留在原地补救（ADR-0100：从岗位页点继续沟通再试）。招聘站 tab 不关不动。
        // 切走前先停留 5 秒——消息发出去不等于站点收完，见 FOLLOWUP_SETTLE_MS。
        if (res.status === "sent") {
          // 停留期间页面会浮出倒计时条；点「留在本页」就取消这次切回，只提前结束
          // 等待、不动招聘页，用户继续在站点上看回显。
          const stayed = await beginSettleWait(tab.id);
          if (!stayed) await refocusWebTab(webTabId);
        } else if (res.status === "failed" && res.reason === "job-unavailable") {
          // 岗位已下线/停招：职位页已被站点弹到首页或列表页，留在那只是个空壳；
          // 直接把焦点还给 career-ops 面板（批量自动跟进时 web 侧会同步把该行标成职位已失效）。
          await refocusWebTab(webTabId);
        }
        return { ...res, tabId: tab.id };
      }
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, FOLLOWUP_CONTENT_RETRY_MS));
    }
  }
  return {
    ok: false,
    status: "failed",
    reason: "no-content-script",
    detail: (lastError && lastError.message) || null,
    tabId: tab.id,
  };
}

// ---- 聊天跳转：只带用户到该职位的聊天窗口，不填字、不发送（💬 入口）----------
//
// 三站与「自动跟进」共用同一跳定位：职位页 → 点「立即沟通 / 继续沟通」→ 聊天窗口。
// BOSS 点完是整页跳转，所以同样由 SW 接力（navigating → 等加载 → entryClicked）。
// 前程无忧网页端没有聊天，不走扩展，由 web 侧直接弹二维码。

const FOLLOWUP_CHAT_HOSTS = ["zhipin.com", "liepin.com", "zhaopin.com"];
// 从 career-ops 页面打开的聊天标签页 → 来源面板：返回按钮切回来源标签页；
// 从检查结果进来的还带行号与失败原因，聊天页的「未跟进」/「已回复」标记据此回传。
// { webTabId, num, company, reasonKey }（非检查入口 num 为 null，只显示「返回」）。
const chatFollowupByTab = new Map();

function isFollowupChatUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return FOLLOWUP_CHAT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * 点完「立即沟通 / 继续沟通」后等页面稳定再让内容脚本判断聊天框在不在：
 * 整页跳转（BOSS）等 complete；同页弹窗（猎聘等，tab 一直 complete）只给一拍渲染。
 * 不复用 waitTabLoaded 直接等：页面没跳转时它要挂满超时，用户会觉得点了没反应。
 */
async function settleAfterChatEntry(tabId) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    tab = null;
  }
  if (tab && tab.status === "loading") await waitTabLoaded(tabId, 8000);
  await new Promise((resolve) => setTimeout(resolve, 600));
}

async function openFollowupChat(msg, sender) {
  const url = typeof (msg && msg.url) === "string" ? msg.url.trim() : "";
  if (!isFollowupChatUrl(url)) return { ok: false, status: "failed", reason: "unsupported-site" };
  // 发起方（career-ops 标签页）：后面「返回」按钮与标记回传都要用到它。
  const webTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
  const info = msg && msg.followup && typeof msg.followup === "object" ? msg.followup : null;
  const num = info && Number.isFinite(Number(info.num)) ? Number(info.num) : null;
  const company = info && typeof info.company === "string" ? info.company.slice(0, 80) : "";
  const reasonKey = info && typeof info.reasonKey === "string" ? info.reasonKey.slice(0, 120) : "";
  const rowUrl = info && typeof info.url === "string" && /^https?:\/\//i.test(info.url) ? info.url.trim() : "";

  // 同一职位页已开 → 提到前台复用；没开 → 新开并等加载。
  let tab = await findFollowupTab(url);
  if (tab && typeof tab.id === "number") {
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    if (typeof tab.windowId === "number") await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  } else {
    tab = await openFollowupTab(url);
  }
  if (!tab || typeof tab.id !== "number") return { ok: false, status: "failed", reason: "no-tab" };
  if (webTabId != null) chatFollowupByTab.set(tab.id, { webTabId, num, company, reasonKey, url: rowUrl });
  else chatFollowupByTab.delete(tab.id);
  // 复用的旧标签页里内容脚本早已就位：通知它重取一次来源上下文（新标签页会自己取）。
  try {
    const p = chrome.tabs.sendMessage(tab.id, { type: "followup-context-changed" });
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {
    /* 新开的标签页还没注入内容脚本：忽略 */
  }

  let lastError = null;
  let entryClicked = false;
  for (let attempt = 0; attempt < FOLLOWUP_CONTENT_RETRY; attempt += 1) {
    try {
      const res = await chrome.tabs.sendMessage(tab.id, { type: "followup-open-chat", entryClicked });
      if (res && res.status === "navigating") {
        // 与发送链路同一接力：点完入口后由 SW 等页面稳定，再让（新）文档看聊天框在不在。
        await settleAfterChatEntry(tab.id);
        entryClicked = true;
        continue;
      }
      if (res && typeof res === "object") return { ...res, tabId: tab.id };
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, FOLLOWUP_CONTENT_RETRY_MS));
    }
  }
  return {
    ok: false,
    status: "failed",
    reason: "no-content-script",
    detail: (lastError && lastError.message) || null,
    tabId: tab.id,
  };
}

// ---- 消息列表职位解析（BOSS / 智联 / 猎聘） --------------------------------
//
// 总原则：不动 host_permissions，也不把「职位 ID」写进会话列表。BOSS 的职位
// 加密 ID 在页面主世界 chatStore（boss-chat-list 一次取全量精简映射）；智联的
// jobNumber 在各会话项自身的 Vue $props.session 里（zhaopin-session-list 按
// DOM 顺序取）；猎聘列表本身没有职位字段，只能用 job-preview 按 oppositeImId
// 串行预取并缓存。任何一步失败都回 null，让该行保持原样、不显示无效按钮。

const LIEPIN_JOB_OK_TTL_MS = 30 * 60 * 1000;
const LIEPIN_JOB_FAIL_TTL_MS = 5 * 60 * 1000;
const LIEPIN_JOB_MEM_LIMIT = 500;
const liepinJobCache = new Map(); // `${imId}|${imUserType}|${oppositeImId}` → { at, ok, job }
let liepinJobChain = Promise.resolve(); // 串行队列：一次只打一拍 job-preview，避免风控
const liepinSelfByTab = new Map(); // tabId → { imId, imUserType }
const liepinSelfFailedAt = new Map(); // tabId → 最近一次读取失败时间（短暂退避）

function randomTraceId() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * 读猎聘「我的沟通」列表里自己一方的 imId / imUserType：会话项由 React 渲染，
 * 主世界沿 fiber.return 找 memoizedProps.contact。多个列表项都采样一遍，优先取
 * 「所有项都相同」的字段（本人资料在每项复用同一个对象），避免把对方 id 当自己。
 */
async function readLiepinSelfContact(tabId) {
  if (liepinSelfByTab.has(tabId)) return liepinSelfByTab.get(tabId);
  const failedAt = liepinSelfFailedAt.get(tabId);
  if (failedAt && Date.now() - failedAt < 5000) return null;
  let info = null;
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        try {
          const items = Array.from(document.querySelectorAll(".im-ui-contact-list-item")).slice(0, 5);
          const readContact = (item) => {
            const fk = Object.keys(item).find(
              (k) => k.indexOf("__reactInternalInstance$") === 0 || k.indexOf("__reactFiber$") === 0,
            );
            let fiber = fk ? item[fk] : null;
            for (let i = 0; fiber && i < 24; i++, fiber = fiber.return) {
              const p = fiber.memoizedProps;
              if (p && typeof p === "object" && p.contact && typeof p.contact === "object") return p.contact;
            }
            return null;
          };
          const contacts = [];
          for (const item of items) {
            const c = readContact(item);
            if (c) contacts.push(c);
          }
          if (!contacts.length) return { ok: false };
          const constValue = (names, typeCheck) => {
            for (const name of names) {
              let value = null;
              let valid = true;
              for (const c of contacts) {
                const v = c[name];
                if (v == null || v === "" || typeof v === "object" || typeof v === "function") {
                  valid = false;
                  break;
                }
                if (typeCheck && !typeCheck(v)) {
                  valid = false;
                  break;
                }
                if (value == null) value = v;
                else if (String(value) !== String(v)) {
                  valid = false;
                  break;
                }
              }
              if (valid && value != null) return value;
            }
            return null;
          };
          const imId = constValue([
            "myImId",
            "selfImId",
            "fromImId",
            "ownerImId",
            "imId",
            "imid",
            "im_id",
            "userId",
            "user_id",
            "uid",
            "id",
          ]);
          if (imId == null || imId === "") return { ok: false };
          const isNumeric = (v) => typeof v === "number" || /^\d+$/.test(String(v));
          const userType = constValue(
            ["myImUserType", "imUserType", "im_user_type", "userType", "user_type"],
            isNumeric,
          );
          return { ok: true, imId: String(imId), imUserType: Number(userType) || 0 };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      },
    });
    const r = res && res[0] && res[0].result;
    if (r && r.ok && r.imId) info = { imId: r.imId, imUserType: r.imUserType || 0 };
  } catch {
    info = null;
  }
  if (info) {
    liepinSelfByTab.set(tabId, info);
    liepinSelfFailedAt.delete(tabId);
  } else {
    liepinSelfFailedAt.set(tabId, Date.now());
  }
  return info;
}

async function fetchLiepinJobPreview(tabId, oppositeImId) {
  const id = String(oppositeImId == null ? "" : oppositeImId).trim();
  if (!id) return null;
  const self = await readLiepinSelfContact(tabId);
  if (!self) return null;
  const cacheKey = `${self.imId}|${self.imUserType}|${id}`;
  const hit = liepinJobCache.get(cacheKey);
  if (hit) {
    const ttl = hit.ok ? LIEPIN_JOB_OK_TTL_MS : LIEPIN_JOB_FAIL_TTL_MS;
    if (Date.now() - hit.at < ttl) return hit.ok ? hit.job : null;
  }
  let job = null;
  try {
    // job-preview 会校验请求来源：service worker 直连（Origin: chrome-extension://…）
    // 返回 403；放进页面 MAIN world 发，Origin/Referer/cookie 与站点自身请求一致。
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [self.imId, self.imUserType, id, randomTraceId()],
      func: async (imId, imUserType, oppositeImId, traceId) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
          const r = await fetch("https://api-c.liepin.com/api/com.liepin.im.c.chat.job-preview", {
            method: "POST",
            credentials: "include",
            signal: controller.signal,
            headers: {
              "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
              "X-Client-Type": "web",
              "X-Requested-With": "XMLHttpRequest",
              "X-Fscp-Version": "1.1",
              "X-Fscp-Std-Info": JSON.stringify({ client_id: "40108" }),
              "X-Fscp-Trace-Id": traceId,
            },
            body:
              `imUserType=${encodeURIComponent(String(imUserType))}` +
              `&imId=${encodeURIComponent(imId)}` +
              `&imApp=1&oppositeImId=${encodeURIComponent(oppositeImId)}`,
          });
          if (!r || !r.ok) return { status: r && r.status, ok: false };
          const j = await r.json().catch(() => null);
          let d = j && j.data;
          if (d && typeof d === "object" && d.data && typeof d.data === "object" && d.data.jobId != null) d = d.data;
          if (d && typeof d === "object" && d.jobId != null) {
            const pick = (keys) => {
              for (const k of keys) {
                if (d[k] != null && d[k] !== "") return d[k];
              }
              return null;
            };
            const flag = d.offline === true || d.isOffline === true || d.jobOffline === true
              ? true
              : d.offline === false || d.isOffline === false || d.jobOffline === false
                ? false
                : null;
            return {
              status: r.status,
              ok: true,
              flag: j && j.flag,
              job: {
                jobId: String(d.jobId),
                jobKind: Number(d.jobKind) || 1,
                jobTitle: typeof d.jobTitle === "string" ? d.jobTitle : "",
                jobCompany: typeof d.jobCompany === "string" ? d.jobCompany : "",
                jobStatus: pick(["jobStatus", "positionStatus", "jobState"]),
                jobStatusDesc: pick(["jobStatusDesc", "positionStatusDesc", "jobStateDesc"]),
                jobLimit: pick(["jobLimit"]),
                offline: flag,
              },
            };
          }
          return { status: r.status, ok: true, flag: j && j.flag, msg: j && (j.msg || j.message), job: null };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        } finally {
          clearTimeout(timer);
        }
      },
    });
    const r = res && res[0] && res[0].result;
    if (r && r.ok && r.job) job = r.job;
  } catch {
    job = null;
  }
  if (liepinJobCache.size >= LIEPIN_JOB_MEM_LIMIT) {
    const oldest = liepinJobCache.keys().next().value;
    if (oldest !== undefined) liepinJobCache.delete(oldest);
  }
  liepinJobCache.set(cacheKey, { at: Date.now(), ok: !!job, job: job || undefined });
  return job;
}

/** 串行排队取 job-preview：并发调用也按队首顺序逐个打，结果各自 resolve。 */
function requestLiepinJobPreview(tabId, oppositeImId) {
  const run = liepinJobChain
    .then(() => fetchLiepinJobPreview(tabId, oppositeImId))
    .catch(() => null);
  liepinJobChain = run.catch(() => null);
  return run;
}

// ---- 批量检查聊天记录 / 同一 HR 身份探测（followup-chat-check / followup-hr-probe） ----
// 只读三站「消息列表」的会话摘要（不点进会话、不发任何消息）：
//   BOSS  /web/geek/chat            window.chatStore.friendInfos 全量会话（encryptJobId / lastTS / lastIsSelf）；
//                                   DOM .friend-content 行只兜底（首屏只渲染几十条，排在后面的老会话看不到）
//   智联  i.zhaopin.com/im          .im-session-item 行 + Vue $props.session（jobNumber / staffName / id）；
//                                   列表一次只加载 20 条，扫描前先滚到底把全部会话加载出来
//   猎聘  c.liepin.com 我的沟通抽屉  .im-ui-contact-list-item 行 + data-tlg-ext 的 to_imid，职位靠 job-preview 对；
//                                   列表一次只加载 30 条，同样先滚到底加载全部会话
// 会话摘要：{ platform, jobId, hrId, hrName, hrKey, company, lastText, lastDate(YYYY-MM-DD), lastFrom("me"|"hr"|"") }
// 谁发的 / 是否晚于已记录跟进 的判定在 web 侧 followup-batch.mjs 的 classifyChatCheck（纯函数，单测覆盖）。
const FOLLOWUP_SCAN_TABS = {
  boss: {
    open: "https://www.zhipin.com/web/geek/chat",
    match: (u) => /zhipin\.com\/web\/geek\/chat/i.test(u),
  },
  zhaopin: {
    open: "https://i.zhaopin.com/im",
    match: (u) => /i\.zhaopin\.com\/im/i.test(u),
  },
  liepin: {
    open: "https://www.liepin.com/",
    match: (u) => /^https?:\/\/(?:c|www)\.liepin\.com\/(\?.*)?$/i.test(u),
  },
};

// ---- 一键同步投递日期（web 面板驱动，跨平台采集 → /api/applied-dates） ----
//
// 与 followup-chat-check 同构：web 弹窗发 applied-date-sync-all → 本 SW 逐平台
// findOrOpenConfigTab 打开/复用记录页 → chrome.tabs.sendMessage 让内容脚本读
// 卡片上的真实投递日（collect-applied-dates / collect-applied-chat）→ 整批 POST
// /api/applied-dates 写回 tracker。进度经 applied-date-progress 推回发起面板。
const APPLIED_DATE_TABS = {
  "51job": {
    open: "https://i.51job.com/userset/my_apply.php",
    match: (u) => /i\.51job\.com\/userset\/my_apply\.php/i.test(u),
  },
  zhaopin: {
    // 求职进展页；collect-applied-dates 里 ensureAppliedTab 会自动点回「成功投递」tab
    open: "https://i.zhaopin.com/schedule",
    match: (u) => /i\.zhaopin\.com\/schedule/i.test(u),
  },
  liepin: {
    open: "https://c.liepin.com/job/record/apply",
    match: (u) => /liepin\.com\/job\/record\/apply/i.test(u),
  },
  boss: {
    // 聊天页：没有记录页，自动遍历会话列表逐个点开会话采首条消息时间
    open: "https://www.zhipin.com/web/geek/chat",
    match: (u) => /zhipin\.com\/web\/geek\/chat/i.test(u),
  },
};
const APPLIED_DATE_PLATFORMS = ["51job", "zhaopin", "liepin", "boss"];
const APPLIED_DATE_MAX_ITEMS = 300; // /api/applied-dates 的单批上限
const APPLIED_DATE_COLLECT_TRIES = 4; // SPA 首屏可能还没渲染完：0 条时重试几轮再下结论

let appliedDateStopFlag = null; // 当前一轮一键同步的停止开关（web 发 stop 消息时置位）
let oneClickEvalStopFlag = null; // 一键评估收集阶段的停止开关（同上，两个长任务互不干扰）

function appliedDateProgressSnapshot(state, platformsOverride) {
  return {
    phase: state.phase,
    platforms: (platformsOverride || state.platforms).map((p) => ({ ...p })),
    totals: state.totals ? { ...state.totals } : null,
    unmatched: state.unmatched ? state.unmatched.slice(0, 10) : [],
    error: state.error || "",
  };
}

/** 等一个 tab 到 load complete（新建/整页跳转后都要等）；超时返回 false 不视为致命。 */
async function appliedDateWaitTabComplete(tabId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cur = await chrome.tabs.get(tabId).catch(() => null);
    if (cur && cur.status === "complete" && cur.url) return true;
    await scanSleep(500);
  }
  return false;
}

// 内容脚本应答超时：sendMessage 在页面是空壳/内容脚本卡住时可能永不 settle，
// 不设上限会把整轮同步堵死在这一站（其余平台根本轮不到）。
const APPLIED_DATE_TAB_MSG_TIMEOUT_MS = 10000;
/** 向标签页发消息并带超时：超时 / 无接收方 / 抛错统一回 null（不抛，调用方按「未响应」处理）。 */
async function appliedDateTabMessage(tabId, msg, timeoutMs = APPLIED_DATE_TAB_MSG_TIMEOUT_MS) {
  let timer = null;
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(tabId, msg).catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 整个平台采集环节的总预算（防止某一站静默拖死全局）：到点抛错，由上层按失败跳过。 */
function withTimeout(promise, ms, message) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 让某记录页 tab 采集当前 DOM 的投递日期。0 条时短等重试（SPA 首屏 / 智联切 tab
 * 后卡片重渲染有延迟）；非分页站点（无 pageInfo）短等一轮仍 0 条就认输——
 * 那大概率是本页真没有记录。返回 { items, pageInfo, error }。
 */
async function appliedDateCollectFromTab(tabId, allowReload = true) {
  let last = { items: [], pageInfo: null, error: "" };
  let blank = 0;
  for (let attempt = 0; attempt < APPLIED_DATE_COLLECT_TRIES; attempt++) {
    if (attempt > 0) await scanSleep(1200);
    let res = null;
    try {
      res = await appliedDateTabMessage(tabId, { type: "collect-applied-dates" });
    } catch {
      res = null; // 内容脚本未注入（未登录跳到登录页 / 扩展刚重载）
    }
    if (!res) {
      // 无应答（未注入或超时）：重试一次仍无应答就认输，转去刷新自愈，别空等
      blank += 1;
      last = { items: [], pageInfo: null, error: "页面未响应采集（可能未登录或不在记录页）" };
      if (blank >= 2) break;
      continue;
    }
    blank = 0;
    if (res.ok && Array.isArray(res.items) && res.items.length) {
      return { items: res.items, pageInfo: res.pageInfo || null, error: "" };
    }
    if (res.ok) {
      last = { items: [], pageInfo: res.pageInfo || null, error: "" };
      // 非分页站点没有翻页信息可等：短等一轮仍 0 条即收
      if (!last.pageInfo && attempt >= 1) return last;
      continue;
    }
    last = {
      items: [],
      pageInfo: null,
      error: res && res.error ? String(res.error) : "页面未响应采集（可能未登录或不在记录页）",
    };
  }
  // 全部失败且是「无应答」型（脚本失效/未注入）：刷新该页再试一轮（扩展重载后
  // 旧页脚本 orphaned 的自愈，与 BOSS 通道同口径）；刷新后仍失败才认输
  if (allowReload && last.error.includes("未响应")) {
    await chrome.tabs.reload(tabId).catch(() => {});
    await appliedDateWaitTabComplete(tabId);
    await scanSleep(1200);
    return appliedDateCollectFromTab(tabId, false);
  }
  return last;
}

/** 51job 记录页逐页采集：从当前页开始沿 nextUrl 整页跳转，maxPages 封顶防失控；
 *  maxPages=0 表示不设上限（0 = 全部页，仍留安全硬上限防 nextUrl 异常死循环）。 */
async function appliedDateCollect51job(tabId, maxPages, onPlatform) {
  const SAFETY_MAX_PAGES = 500;
  const unlimited = maxPages === 0;
  const pageLimit = unlimited ? SAFETY_MAX_PAGES : maxPages;
  const all = [];
  let detail = "";
  let error = "";
  const seenNext = new Set();
  // 0 = 全部页：必须从第 1 页开始。findOrOpenConfigTab 复用已打开的 tab，它可能停在上一次
  // 采完的第 N 页，直接从当前页出发只会采到后半段（实测停在第 2 页时只采到 4 条，漏掉第 1 页 15 条）。
  if (unlimited) {
    await appliedDateWaitTabComplete(tabId);
    // 0 = 全部页：必须从第 1 页开始。复用的 tab 可能停在上次采完的第 N 页，直接从当前页
    // 出发只会采到后半段。看 tab URL 的 page 参数判页，不依赖 DOM 分页器是否已渲染出来
    // （分页器没渲染时拿不到 pageInfo，会跳过回第 1 页：实测停在 page=2 只采到 4 条）。
    const cur = await chrome.tabs.get(tabId).catch(() => null);
    let page1Url = "";
    try {
      const u = new URL((cur && cur.url) || "");
      const p = Number(u.searchParams.get("page") || "1");
      if (Number.isFinite(p) && p > 1) {
        u.searchParams.delete("page");
        page1Url = u.href;
      }
    } catch {
      page1Url = "";
    }
    if (page1Url) {
      onPlatform({ status: "running", count: 0, detail: "回到第 1 页从头采集…" });
      await chrome.tabs.update(tabId, { url: page1Url }).catch(() => {});
      await scanSleep(1200);
      await appliedDateWaitTabComplete(tabId);
    }
  }
  for (let pageIndex = 0; pageIndex < pageLimit; pageIndex++) {
    await appliedDateWaitTabComplete(tabId);
    const out = await appliedDateCollectFromTab(tabId);
    all.push(...out.items);
    error = out.error;
    const info = out.pageInfo;
    const page = info ? info.page : pageIndex + 1;
    const totalPages = info ? info.totalPages : pageIndex + 1;
    const capped = info && totalPages > pageLimit;
    const cappedText = unlimited ? `（超过安全上限 ${pageLimit} 页，只采前几页）` : "（超过翻页上限，只采前几页）";
    const totalText = unlimited || !info ? totalPages : Math.min(totalPages, pageLimit);
    detail = `第 ${page}/${totalText} 页 · 已采 ${all.length} 条${capped ? cappedText : ""}`;
    onPlatform({ status: "running", count: all.length, detail, error });
    const hasNext =
      info && typeof info.nextUrl === "string" && info.nextUrl && (!totalPages || page < totalPages) && pageIndex + 1 < pageLimit;
    if (!hasNext) break;
    if (seenNext.has(info.nextUrl)) break; // nextUrl 循环：防止无上限模式下死循环
    seenNext.add(info.nextUrl);
    await chrome.tabs.update(tabId, { url: info.nextUrl }).catch(() => {});
    await scanSleep(1200);
  }
  return { items: all, detail, error };
}

// ---- BOSS 遍历 v2：storage 收割通道 ----
// 内容脚本每采完一个会话就把累计快照写进 chrome.storage.local（按 runId 隔离），
// SW 发起后轮询收割；不再长挂一条 sendMessage 等最终 sendResponse（MV3 长任务下
// 应答链会断），SW 中途死亡也不丢已采数据。
const BOSS_APPLIED_STATE_KEY = "careerOps.appliedDateBoss.v2";
const BOSS_APPLIED_STOP_KEY = "careerOps.appliedDateBoss.v2.stop";
const BOSS_APPLIED_POLL_MS = 1200;
// 卡死看门狗：内容脚本可能停在某个会话上（弹窗应答丢失 / 页面冻结 / 脚本失效），
// 之后既没有新进度也不写完成标记。连续这么久没有任何进展就按超时收尾，把已采到的
// 条目写回，而不是干等到总超时（0=全部时总超时是 6 小时）。
const BOSS_APPLIED_STALL_MS = 120000;

function bossAppliedReadState() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(BOSS_APPLIED_STATE_KEY, (got) => {
        resolve((got && got[BOSS_APPLIED_STATE_KEY]) || null);
      });
    } catch {
      resolve(null);
    }
  });
}

function bossAppliedWriteState(state) {
  try {
    chrome.storage.local.set({ [BOSS_APPLIED_STATE_KEY]: state }).catch(() => {});
  } catch {
    /* 忽略：轮询会按超时收尾 */
  }
}

function bossAppliedRequestStop(runId) {
  try {
    chrome.storage.local.set({ [BOSS_APPLIED_STOP_KEY]: runId }).catch(() => {});
  } catch {
    /* 忽略 */
  }
}

/** 向会话页发起采集：只等「启动确认」立即应答（内容脚本在后台写 storage）。 */
async function bossAppliedStartCollect(tabId, runId, bossLimit) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await scanSleep(1200);
    let res = null;
    try {
      res = await Promise.race([
        chrome.tabs.sendMessage(tabId, { type: "collect-applied-chat-list", limit: bossLimit, runId }),
        scanSleep(6000).then(() => ({ ok: false, error: "start-ack-timeout" })),
      ]);
    } catch {
      res = null; // 内容脚本未注入 / 旧页脚本已随扩展重载失效（orphaned）
    }
    if (res && res.ok && res.started) return true;
  }
  return false;
}

/** BOSS：没有记录页，自动遍历会话列表（collect-applied-chat-list）逐个点开
 *  会话采首条消息时间；没有可用会话页时新开一个（计入 createdTabs，结束自动关）。
 *  bossLimit=0 表示不设上限（点开全部会话，虚拟列表边滚边扫）。
 *  进度与结果统一从 storage 收割（每 BOSS_APPLIED_POLL_MS 读一次）。 */
async function appliedDateCollectBoss(onPlatform, bossLimit, createdTabs, stopFlag) {
  const unlimited = bossLimit === 0;
  let all = [];
  let error = "";
  let scanned = 0;
  let cached = 0;
  let total = 0;
  let noDate = 0;
  let noUrl = 0;
  let stage = "";
  let resting = false;
  let names = [];
  let finished = null;
  let aborted = false;
  const CHAT_URL_RE = /\/web\/geek\/chat/i;
  const runId = `boss-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // 等 tab URL 真正落到会话页（SPA 完成后还可能整页跳转：登录态检查/安全验证）
  const waitChatUrl = async (tabId) => {
    await appliedDateWaitTabComplete(tabId);
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const cur = await chrome.tabs.get(tabId).catch(() => null);
      if (cur && cur.url && CHAT_URL_RE.test(cur.url)) return true;
      await scanSleep(800);
    }
    return false;
  };
  const applyState = (st) => {
    if (!st || st.v !== 2 || st.runId !== runId) return false;
    if (Array.isArray(st.items)) {
      all = st.items.filter((it) => it && it.url && it.date).map((it) => ({ url: it.url, date: it.date }));
    }
    if (typeof st.scanned === "number") scanned = st.scanned;
    if (typeof st.cached === "number") cached = st.cached;
    if (typeof st.total === "number") total = st.total;
    if (typeof st.noDate === "number") noDate = st.noDate;
    if (typeof st.noUrl === "number") noUrl = st.noUrl;
    if (typeof st.stage === "string") stage = st.stage;
    if (typeof st.resting === "boolean") resting = st.resting;
    if (Array.isArray(st.names)) names = st.names.slice(0, 1000);
    return true;
  };
  const pushProgress = () => {
    const skipText = noDate || noUrl ? `（无消息时间 ${noDate} · 无职位 URL ${noUrl}）` : "";
    const restText = resting ? " · 拟人歇息中" : "";
    const reuseText = cached ? `（点开 ${scanned} · 复用 ${cached}）` : "";
    const processed = scanned + cached;
    const capText = unlimited
      ? `已处理 ${processed}${total ? `/${total}` : ""} 个会话${reuseText}${restText}`
      : `已点开 ${Math.min(scanned, bossLimit)}${total ? `/${Math.min(total, bossLimit)}` : ""} 个会话${restText}`;
    const loadingAll = unlimited && processed === 0 && stage === "load-all";
    onPlatform({
      status: "running",
      count: all.length,
      detail: loadingAll ? "正在加载全部会话列表…" : `${capText} · 采到 ${all.length} 条${skipText}`,
    });
  };
  let chatTab = null;
  let started = false;
  let restoreTab = null; // 采集期间切到前台的 BOSS 页结束后要还原的原活动标签页
  const restoreActiveTab = async () => {
    if (!restoreTab) return;
    const target = restoreTab;
    restoreTab = null;
    await chrome.tabs.update(target.id, { active: true }).catch(() => {});
  };
  try {
    // 清理上一轮状态 + 写入本轮初始状态（runId 隔离，旧轮次残留不会被当成本轮结果）
    try {
      await new Promise((resolve) => {
        chrome.storage.local.remove(BOSS_APPLIED_STOP_KEY, () => resolve());
      });
    } catch {
      /* 忽略 */
    }
    bossAppliedWriteState({
      v: 2,
      runId,
      items: [],
      scanned: 0,
      total: 0,
      noDate: 0,
      noUrl: 0,
      names: [],
      done: false,
      error: "",
      aborted: false,
      updatedAt: Date.now(),
    });
    // 定位会话 tab：优先复用已打开的；复用页无应答先刷新自愈，仍无应答再兜底开新页
    const tabs = await chrome.tabs.query({ url: "https://*.zhipin.com/*" }).catch(() => []);
    const candidates = (tabs || []).filter((t) => typeof t.id === "number" && CHAT_URL_RE.test(t.url || ""));
    for (const tab of candidates) {
      if (stopFlag && stopFlag.stopped) break;
      started = await bossAppliedStartCollect(tab.id, runId, bossLimit);
      if (started) {
        chatTab = tab;
        break;
      }
    }
    if (!started && candidates.length && !(stopFlag && stopFlag.stopped)) {
      const tab = candidates[0];
      onPlatform({ status: "running", count: 0, detail: "会话页脚本失效，刷新重试…" });
      await chrome.tabs.reload(tab.id).catch(() => {});
      await waitChatUrl(tab.id);
      started = await bossAppliedStartCollect(tab.id, runId, bossLimit);
      if (started) chatTab = tab;
    }
    if (!started && !(stopFlag && stopFlag.stopped)) {
      const tab = await chrome.tabs.create({ url: APPLIED_DATE_TABS.boss.open, active: false }).catch(() => null);
      if (!tab || typeof tab.id !== "number") {
        const err = "无法打开 BOSS 会话页";
        onPlatform({ status: "error", count: 0, detail: "", error: err });
        return { items: [], detail: "", error: err };
      }
      if (Array.isArray(createdTabs)) createdTabs.push(tab.id);
      await waitChatUrl(tab.id);
      await scanSleep(1200);
      started = await bossAppliedStartCollect(tab.id, runId, bossLimit);
      if (started) chatTab = tab;
    }
    if (!started) {
      if (stopFlag && stopFlag.stopped) {
        onPlatform({ status: "stopped", count: 0, detail: "已停止" });
        return { items: [], detail: "", error: "" };
      }
      error = "会话页未响应采集（可能未登录或不在会话页）";
      onPlatform({ status: "error", count: 0, detail: "", error });
      return { items: [], detail: "", error };
    }
    // 长跑（0=全部 约 1 小时）期间把 BOSS 会话页切到前台：后台标签页会被浏览器节流/
    // 休眠冻结（此前 262/287 处停摆即此），拟人节奏也会被拖到不可用。结束再切回原页。
    if (chatTab && typeof chatTab.id === "number" && typeof chatTab.windowId === "number") {
      const activeRows = await chrome.tabs
        .query({ windowId: chatTab.windowId, active: true })
        .catch(() => []);
      const prev = (activeRows || []).find((t) => t && typeof t.id === "number" && t.id !== chatTab.id);
      if (prev) restoreTab = { id: prev.id };
      await chrome.tabs.update(chatTab.id, { active: true }).catch(() => {});
    }
    // 轮询收割：每轮读 storage 快照，直到完成标记 / 超时 / 用户停止
    const timeoutMs = unlimited ? 6 * 60 * 60 * 1000 : Math.max(180000, bossLimit * 20000 + 90000);
    const deadline = Date.now() + timeoutMs;
    let lastStamp = "";
    let lastAdvanceAt = Date.now();
    while (Date.now() < deadline) {
      if (stopFlag && stopFlag.stopped) {
        aborted = true;
        bossAppliedRequestStop(runId);
        break;
      }
      const st = await bossAppliedReadState();
      if (applyState(st)) {
        const stamp = `${st.scanned || 0}|${st.done ? 1 : 0}|${st.updatedAt || 0}`;
        if (stamp !== lastStamp) {
          lastStamp = stamp;
          lastAdvanceAt = Date.now();
        }
        pushProgress();
        if (st.done) {
          finished = st;
          break;
        }
      }
      if (Date.now() - lastAdvanceAt > BOSS_APPLIED_STALL_MS) {
        error = `会话采集无进展（停在 ${scanned}${total ? `/${total}` : ""} 个会话，已采 ${all.length} 条）`;
        bossAppliedRequestStop(runId);
        break;
      }
      await scanSleep(BOSS_APPLIED_POLL_MS);
    }
    if (!finished && !aborted) {
      if (!error) error = `等待会话采集超时（已收割 ${all.length} 条）`;
      bossAppliedRequestStop(runId);
    } else if (finished) {
      error = finished.error ? String(finished.error) : "";
      if (typeof finished.aborted === "boolean") aborted = aborted || finished.aborted;
    }
  } catch (err) {
    error = (err && err.message) || String(err);
  }
  await restoreActiveTab();
  if (aborted && stopFlag && stopFlag.stopped) {
    const stoppedDetail = scanned ? `已点开 ${scanned} 个会话 · 已采 ${all.length} 条` : "";
    onPlatform({ status: "stopped", count: all.length, detail: stoppedDetail });
    return { items: all, detail: stoppedDetail, error: "" };
  }
  const processed = scanned + cached;
  const capText = processed
    ? unlimited
      ? `已处理 ${processed}${total ? `/${total}` : ""} 个会话${cached ? `（点开 ${scanned} · 复用 ${cached}）` : ""}${names.length ? `（${names.slice(0, 20).join("、")}${names.length > 20 ? " 等" : ""}）` : ""}`
      : `已点开 ${Math.min(scanned, bossLimit)} 个会话${names.length ? `（${names.slice(0, bossLimit).join("、")}）` : ""}`
    : "会话列表为空";
  const skipText = noDate || noUrl ? `（无消息时间 ${noDate} · 无职位 URL ${noUrl}）` : "";
  const detail = `${capText} · 采到 ${all.length} 条${skipText}${error && all.length ? `（${error}）` : ""}`;
  onPlatform({ status: all.length ? "done" : error ? "error" : "done", count: all.length, detail, error: all.length ? "" : error });
  return { items: all, detail, error };
}

/** 整批 POST /api/applied-dates（sync-applied-dates 单站路径复用同一通道）。 */
async function postAppliedDates(items) {
  const base = `http://127.0.0.1:${await ensureLivePort()}`;
  const res = await localFetch(`${base}/api/applied-dates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.ok !== true) {
    const err = new Error((body && body.error) || `投递日期同步失败（HTTP ${res.status}）`);
    err.httpStatus = res.status;
    throw err;
  }
  return body;
}

/**
 * 四站投递记录采集（一键同步投递日期与一键评估共用的通道层）：
 * 51job / 智联 / 猎聘记录页逐站开后台 tab 采集（51job 沿 nextUrl 翻页），
 * BOSS 只读当前已打开的会话页。只采集，不写任何数据——写回（applied-dates）
 * 与对账（未评估筛选）是上层业务，留在各调用方。
 *
 * @param {object} opts
 * @param {number} opts.maxPages 51job 翻页上限
 * @param {number} opts.bossLimit BOSS 会话遍历上限
 * @param {{stopped:boolean}} opts.stopFlag web 发 stop 消息时置位
 * @param {() => void} opts.onPlatform 每次平台行变化时回调（调用方据此推进度）
 * @param {number[]} opts.createdTabs 本次新建的 tab id push 进这里，调用方负责关闭
 * @returns {{platforms: Array<{platform:string,status:string,count:number,detail:string,error:string}>,
 *            all: Array<{url:string,date:string,platform:string}>, byPlatform: Map<string, Array>}}
 */
async function collectAppliedPlatforms({ maxPages, bossLimit, stopFlag, onPlatform, createdTabs }) {
  const platforms = APPLIED_DATE_PLATFORMS.map((platform) => ({ platform, status: "pending", count: 0, detail: "", error: "" }));
  const byPlatform = new Map();
  const all = [];
  const setPlat = (platform, patch) => {
    const row = platforms.find((p) => p.platform === platform);
    if (row) Object.assign(row, patch);
    onPlatform(platforms);
  };
  try {
    for (const platform of ["51job", "zhaopin", "liepin"]) {
      if (stopFlag.stopped) break;
      setPlat(platform, { status: "running", detail: "打开记录页…" });
      // 平台级总预算：任何一步卡住到点就放弃该站、接着跑下一站
      const budgetMs =
        platform === "51job"
          ? maxPages === 0
            ? 6 * 60 * 60 * 1000
            : Math.max(180000, maxPages * 150000 + 120000)
          : 180000;
      let collected;
      const runPlatform = async () => {
        const tabId = await findOrOpenConfigTab(APPLIED_DATE_TABS[platform], createdTabs);
        if (platform === "51job") {
          return appliedDateCollect51job(tabId, maxPages, (patch) => setPlat(platform, patch));
        }
        await appliedDateWaitTabComplete(tabId);
        const out = await appliedDateCollectFromTab(tabId);
        setPlat(platform, {
          status: "running",
          count: out.items.length,
          detail: out.items.length ? `本页 ${out.items.length} 条` : out.error || "本页 0 条",
          error: out.error,
        });
        return out;
      };
      try {
        collected = await withTimeout(runPlatform(), budgetMs, "采集超时，已跳过该平台");
      } catch (err) {
        collected = { items: [], detail: "", error: (err && err.message) || String(err) };
      }
      const platformItems = collected.items.map((it) => ({ url: it.url, date: it.date, platform }));
      byPlatform.set(platform, platformItems);
      all.push(...platformItems);
      const failed = !!collected.error && collected.items.length === 0;
      setPlat(platform, {
        status: stopFlag.stopped ? "stopped" : failed ? "error" : collected.items.length || !collected.error ? "done" : "error",
        count: collected.items.length,
        detail: collected.detail || (collected.items.length ? `${collected.items.length} 条` : collected.error || "0 条"),
        error: collected.error,
      });
    }
    if (!stopFlag.stopped) {
      setPlat("boss", { status: "running", detail: "打开会话页，逐个点开会话…" });
      const boss = await appliedDateCollectBoss((patch) => setPlat("boss", patch), bossLimit, createdTabs, stopFlag);
      const bossItems = boss.items.map((it) => ({ url: it.url, date: it.date, platform: "boss" }));
      byPlatform.set("boss", bossItems);
      all.push(...bossItems);
    } else {
      setPlat("boss", { status: "stopped" });
    }
  } finally {
    onPlatform(platforms);
  }
  return { platforms, all, byPlatform };
}
// 系统卡片类预览（「附件简历已发送」之类）不是一句人发的话，分不清谁发的就留给用户核对
// 「撤回了一条消息」也是系统提示（不是一句真话），谁撤的都不能当成跟进或回复
// 智联等平台的投递流水/催促提示（「你投递了 研发部经理」「HR还未回复，再主动沟通一下吧~」）同理；
// 与 web/src/lib/followup-batch.mjs 的 SYSTEM_NOTICE_RE 同口径
const SCAN_SYSTEM_CARD_RE =
  /不支持此消息查看|查看消息内容|请登录[^，。]{0,20}(?:APP|App|app)|(?:前往|打开|下载)[^，。]{0,10}(?:APP|App|app)[^，。]{0,10}查看|对方已(?:同意|查看|查阅|收到|接收|下载|打开|拒绝|转发|请求|索要|交换|标记|将(?:您|你))|对方(?:请求|索要)(?:交换|查看|简历|您的|你的|电话|微信|附件)|(?:附件)?简历已(?:被)?(?:对方)?(?:发送|送达|查看|查阅|接收|下载|投递)|已发送附件简历|已向对方(?:发送|投递)|(?:已|成功)(?:交换|互换)(?:了)?(?:电话|手机号?|微信|联系方式)|优先沟通|系统消息|撤回了一条消息|\.pdf\b|\.docx?\b|更换了与招聘者沟通的职位|(?:HR|hr|招聘者|对方)还未?回复[，,\s]*再主动沟通|再主动沟通一下吧|已成功投递|投递成功/i;
// 「你投递了 XX」开头是平台自动记的投递流水，「您已向对方发送了附件简历」同理；
// 带问号或疑问词（你投递了哪个岗位？）当人话
const SCAN_APPLIED_LOG_RE = /^(?:你|您)(?:已|成功|已成功)?投递(?:了|成功|该|此|本|完|的?职位)/;
const SCAN_SENT_LOG_RE = /^(?:你|您)(?:已|成功|已成功)?(?:向对方|和对方)?(?:发送|交换|互换)[^。？！?!]{0,16}(?:简历|电话|手机|微信|联系方式)/;
// HR 明确拒绝/不合适的话术；与 web/src/lib/followup-batch.mjs 的 HR_REJECTION_RE 同口径。
const SCAN_REJECTION_RE =
  /不合适|不太合适|不适合|不符合|不太符合|不匹配|不太匹配|不吻合|未通过|没通过|没有通过|不通过|不满足|暂不考虑|不予考虑|不考虑|暂不安排|暂不合适|暂不需要|不需要了|已经招满|已招满|招满了|名额已满|招到人|找到合适|已有人选|有人选了|不太感兴趣|职位已关闭|岗位已关闭|职位已下线|岗位已下线|已停止招聘|停止招聘|暂停招聘|不再招聘/;
function isScanRejection(text) {
  const s = normScanText(text);
  return !!s && SCAN_REJECTION_RE.test(s);
}
function isScanSystemNotice(text) {
  const s = normScanText(text);
  if (!s) return false;
  if (SCAN_SYSTEM_CARD_RE.test(s)) return true;
  const question = /[?？]|哪|什么|怎么|如何|吗|呢/.test(s);
  if (SCAN_SENT_LOG_RE.test(s)) return !question;
  return SCAN_APPLIED_LOG_RE.test(s) && !question;
}

function scanSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normScanText(v) {
  return v == null ? "" : String(v).replace(/\s+/g, " ").trim();
}

/** 把某一站的原始会话行归一成统一口径（谁发的、缺日期就留空，不猜）。 */
function normalizeScanSession(platform, raw) {
  const lastText = normScanText(raw && raw.lastText).replace(/^\[(送达|已读|未读)\]\s*/, "");
  const dirRaw = raw && raw.dir === "me" ? "me" : raw && raw.dir === "other" ? "other" : "";
  let lastFrom = "";
  if (dirRaw === "me") lastFrom = "me";
  else if (dirRaw === "other" && lastText && !isScanSystemNotice(lastText)) lastFrom = "hr";
  const hrName = normScanText(raw && raw.hrName);
  const company = normScanText(raw && raw.company);
  const hrId = normScanText(raw && raw.hrId);
  const hrKey = hrId ? `${platform}:${hrId}` : hrName ? `${platform}:name:${company}:${hrName}` : "";
  const lastDate = raw && typeof raw.lastDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastDate) ? raw.lastDate : "";
  // 平台/会话明确标出的已拒绝（智联会话状态字段或会话行标签），或者 HR 最后一句明确拒绝。
  // 系统通知/我方消息不参与关键词判定，避免把「你更换了…」之类误当拒绝。
  const explicitRejected = !!(raw && raw.rejected === true);
  const rejected =
    explicitRejected || (dirRaw === "other" && !!lastText && !isScanSystemNotice(lastText) && isScanRejection(lastText));
  return {
    platform,
    jobId: normScanText(raw && raw.jobId),
    hrId,
    hrName,
    hrKey,
    company,
    lastText,
    lastDate,
    lastFrom,
    rejected,
    offline: !!(raw && raw.offline === true),
    toImId: platform === "liepin" ? normScanText(raw && raw.toImId) : "",
  };
}

async function findOrOpenConfigTab(cfg, created, onNote) {
  const note = (detail) => {
    if (typeof onNote !== "function") return;
    try {
      onNote(detail);
    } catch {
      /* 进度备注失败不影响扫描 */
    }
  };
  const tabs = await chrome.tabs.query({});
  const hit = (tabs || []).find((t) => t && t.url && cfg.match(t.url));
  if (hit && typeof hit.id === "number") {
    note("reuse");
    return hit.id;
  }
  const tab = await chrome.tabs.create({ url: cfg.open, active: false });
  created.push(tab.id);
  note("new");
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    await scanSleep(500);
    const cur = await chrome.tabs.get(tab.id).catch(() => null);
    if (cur && cur.status === "complete" && cur.url) break;
  }
  await scanSleep(1800); // SPA 首屏渲染
  return tab.id;
}

async function findOrOpenScanTab(key, created, onNote) {
  return findOrOpenConfigTab(FOLLOWUP_SCAN_TABS[key], created, onNote);
}

// 滚动展开会话列表期间定时数一次已渲染行数（loadAllScanRows 每轮滚动也是 900ms），
// 供进度界面显示「已加载 N 条」；返回停止函数。
async function countScanRows(tabId, key) {
  const cfg = SCAN_LOAD_ALL[key];
  if (!cfg) return 0;
  return chrome.scripting
    .executeScript({
      target: { tabId },
      args: [cfg.item],
      func: (itemSel) => document.querySelectorAll(itemSel).length,
    })
    .then((r) => (r && r[0] && typeof r[0].result === "number" ? r[0].result : 0))
    .catch(() => 0);
}

function startScanRowCountTicker(tabId, key, onTick) {
  let stopped = false;
  (async () => {
    while (!stopped) {
      const n = await countScanRows(tabId, key);
      if (!stopped) {
        try {
          onTick(n);
        } catch {
          /* 进度失败不影响扫描 */
        }
      }
      await scanSleep(900);
    }
  })();
  return () => {
    stopped = true;
  };
}

async function runScanScript(tabId, func) {
  const res = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func });
  return res && res[0] ? res[0].result : { ok: false, error: "no-result" };
}

// 智联 / 猎聘的消息列表是懒加载（首屏 20 / 30 条，滚到底才继续加载）。只读 DOM 现有行会漏掉
// 排在后面的老会话，所以扫描前先把列表容器滚到底，直到条数连续 3 轮不再增加（最多 40 轮），
// 再把滚动位置还原。只滚动、不点会话、不发消息。
const SCAN_LOAD_ALL = {
  zhaopin: { item: ".im-session-item", box: ".im-side-panel__list" },
  liepin: { item: ".im-ui-contact-list-item", box: ".im-ui-contacts-wrap" },
};
async function loadAllScanRows(tabId, key) {
  const cfg = SCAN_LOAD_ALL[key];
  if (!cfg) return;
  await chrome.scripting
    .executeScript({
      target: { tabId },
      world: "MAIN",
      args: [cfg.item, cfg.box],
      func: async (itemSel, boxSel) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const count = () => document.querySelectorAll(itemSel).length;
        const findBox = () => {
          const direct = document.querySelector(boxSel);
          if (direct && direct.scrollHeight > direct.clientHeight + 10) return direct;
          return (
            Array.from(document.querySelectorAll("*")).find(
              (e) =>
                e.scrollHeight > e.clientHeight + 20 &&
                /(auto|scroll)/.test(getComputedStyle(e).overflowY) &&
                e.querySelector(itemSel),
            ) || null
          );
        };
        const box = findBox();
        if (!box) return;
        const origTop = box.scrollTop;
        let last = count();
        let stable = 0;
        for (let i = 0; i < 40 && stable < 3; i++) {
          box.scrollTop = box.scrollHeight;
          box.dispatchEvent(new Event("scroll", { bubbles: true }));
          await sleep(900);
          const n = count();
          if (n === last) stable += 1;
          else {
            last = n;
            stable = 0;
          }
        }
        box.scrollTop = origTop;
      },
    })
    .catch(() => null);
}

// 智联 / 猎聘的会话列表是页面加载完后再异步渲染的（智联实测页面 complete 后约 1~2 秒才出现会话行）。
// 复用的已有标签页可能还在加载，新建标签页也只按页面 complete 粗等；列表还没渲染出来就扫会读到 0 条，
// 被误判成「没有会话」。所以扫描前先轮询等列表出现，超时再按读不到处理。
const SCAN_WAIT_ROWS_TIMEOUT_MS = 15000;
const SCAN_WAIT_ROWS_POLL_MS = 400;
async function waitForScanRows(tabId, key, timeoutMs) {
  const cfg = SCAN_LOAD_ALL[key];
  if (!cfg) return true;
  const waitMs = typeof timeoutMs === "number" ? timeoutMs : SCAN_WAIT_ROWS_TIMEOUT_MS;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const count = await chrome.scripting
      .executeScript({
        target: { tabId },
        args: [cfg.item],
        func: (itemSel) => document.querySelectorAll(itemSel).length,
      })
      .then((r) => (r && r[0] && typeof r[0].result === "number" ? r[0].result : 0))
      .catch(() => 0);
    if (count > 0) return count; // 返回等到时已渲染的行数（进度界面显示「N 条」），等不到返回 0
    if (Date.now() >= deadline) return 0;
    await scanSleep(SCAN_WAIT_ROWS_POLL_MS);
  }
}

// BOSS 聊天页也是重 SPA：页面 complete 后 window.chatStore.friendInfos 还要过一会儿才灌进来。
// 新建/刚打开的标签页立刻扫会读到 0 条会话，整站被记 no-sessions、批量自动跟进预演时所有 BOSS 行
// 都认不出 HR。扫描前先轮询等会话数据（chatStore 或首屏 DOM 行）出现，超时再照常扫并报错。
const BOSS_SCAN_WAIT_TIMEOUT_MS = 15000;
const BOSS_SCAN_WAIT_POLL_MS = 400;
async function waitForBossScanData(tabId, timeoutMs) {
  const waitMs = typeof timeoutMs === "number" ? timeoutMs : BOSS_SCAN_WAIT_TIMEOUT_MS;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const count = await chrome.scripting
      .executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => {
          try {
            const raw = window.chatStore && window.chatStore.friendInfos;
            let n = 0;
            if (raw) {
              if (typeof raw.forEach === "function" && typeof raw.get === "function") {
                raw.forEach(() => {
                  n += 1;
                });
              } else if (typeof raw === "object") {
                n = Object.keys(raw).length;
              }
            }
            if (!n) n = document.querySelectorAll(".friend-content").length;
            return n;
          } catch (e) {
            return 0;
          }
        },
      })
      .then((r) => (r && r[0] && typeof r[0].result === "number" ? r[0].result : 0))
      .catch(() => 0);
    if (count > 0) return count; // 返回等到时已就绪的会话数，等不到返回 0
    if (Date.now() >= deadline) return 0;
    await scanSleep(BOSS_SCAN_WAIT_POLL_MS);
  }
}

// 猎聘一条会话要串行问一次 job-preview（单个最长 12 秒）才能认出职位；联系人一多就会把整批探测
// 拖过网页端 300 秒等待，前面 BOSS/智联 已扫到的结果也一起丢掉。探测（批量自动跟进预演）只关心
// 选中行的职位，给猎聘匹配阶段设个预算上限，超时先返回已拿到的结果并记下原因。
const PROBE_LIEPIN_BUDGET_MS = 90000;

// BOSS 同一个 HR 的会话只挂一个职位编号：同公司/同 HR 重复发的其他岗位（以及 HR 换过沟通职位的老会话）
// 在消息列表里对不上号。这类行改成去职位详情接口补招聘者姓名，按「公司 + 招聘者姓名」认同一 HR，
// 免得同公司不同 HR 被误当成同一人只发一条。详情接口一次一个 securityId（取自 tracker 里的职位链接）。
const BOSS_DETAIL_CONCURRENCY = 4;
function securityIdFromZhipinUrl(url) {
  try {
    const u = new URL(String(url || ""));
    if (!/(^|\.)zhipin\.com$/i.test(u.hostname)) return "";
    return String(u.searchParams.get("securityId") || "").trim();
  } catch {
    return "";
  }
}

async function fetchBossDetailHr(tabId, securityId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [securityId],
      func: async (sid) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
          const r = await fetch("/wapi/zpgeek/job/detail.json?securityId=" + encodeURIComponent(sid), {
            credentials: "include",
            signal: controller.signal,
          });
          if (!r || !r.ok) return { ok: false, status: r && r.status };
          const j = await r.json().catch(() => null);
          if (!j || j.code !== 0 || !j.zpData) return { ok: false, code: j && j.code };
          const zp = j.zpData;
          const boss = zp.bossInfo || {};
          return {
            ok: true,
            name: String(boss.name || "").trim(),
            bossId: String(boss.encryptBossId || boss.bossId || zp.encryptBossId || "").trim(),
          };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        } finally {
          clearTimeout(timer);
        }
      },
    });
    const r = res && res[0] && res[0].result;
    return r && r.ok ? r : null;
  } catch {
    return null;
  }
}

// ---- 三站 MAIN-world 提取器（executeScript 序列化执行：函数内不能引用外部变量） ----

function extScanBoss() {
  try {
    const norm = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const iso = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
    const parseDate = (raw) => {
      const s = norm(raw);
      if (!s) return "";
      if (/^\d{1,2}:\d{2}$/.test(s) || /^今天/.test(s)) return iso(now);
      if (/^昨天/.test(s)) return iso(new Date(now.getTime() - 86400000));
      if (/^前天/.test(s)) return iso(new Date(now.getTime() - 2 * 86400000));
      let m = s.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
      if (m) return m[1] + "-" + pad(m[2]) + "-" + pad(m[3]);
      m = s.match(/^(\d{1,2})[-/.月](\d{1,2})/);
      if (m) return iso(new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2])));
      const wm = s.match(/^(?:星期|周)([一二三四五六日天])/);
      if (wm) {
        const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
        let back = (now.getDay() - map[wm[1]] + 7) % 7;
        if (back === 0) back = 7;
        return iso(new Date(now.getTime() - back * 86400000));
      }
      const rm = s.match(/^(\d+)\s*(分钟|小时|天)前/);
      if (rm) {
        const n = Number(rm[1]);
        const ms = rm[2] === "分钟" ? n * 60000 : rm[2] === "小时" ? n * 3600000 : n * 86400000;
        return iso(new Date(now.getTime() - ms));
      }
      return "";
    };
    // chatStore → 与 boss-chat-list 相同口径的合并（拿 encryptJobId / encryptBossId）
    const store = window.chatStore || {};
    const rawInfos = store.friendInfos;
    const infoList = [];
    const infoMap = new Map();
    if (rawInfos) {
      if (typeof rawInfos.forEach === "function" && typeof rawInfos.get === "function") {
        rawInfos.forEach((v, k) => {
          if (v && typeof v === "object") {
            infoList.push(v);
            infoMap.set(String(k), v);
          }
        });
      } else if (typeof rawInfos === "object") {
        Object.keys(rawInfos).forEach((k) => {
          const v = rawInfos[k];
          if (v && typeof v === "object") {
            infoList.push(v);
            infoMap.set(String(k), v);
          }
        });
      }
    }
    const rawFriends = Array.isArray(store.friends)
      ? store.friends
      : store.friends && typeof store.friends === "object"
        ? Object.values(store.friends)
        : [];
    const infoForFriend = (f) => {
      if (!f || typeof f !== "object") return null;
      const keys = [f.encryptFriendId, f.encryptUserId, f.friendId, f.userId, f.uid, f.id];
      for (const k of keys) {
        if (k != null && infoMap.has(String(k))) return infoMap.get(String(k));
      }
      if (f.encryptJobId) return f;
      return null;
    };
    let entries = rawFriends.map((f) => {
      if (f && typeof f === "object") return Object.assign({}, f, infoForFriend(f) || {});
      const info = f != null ? infoMap.get(String(f)) : null;
      return info || {};
    });
    if (!entries.some((e) => e && e.encryptJobId)) entries = infoList.slice();
    for (const info of infoList) {
      if (info && info.encryptJobId && !entries.some((e) => e && e.encryptJobId === info.encryptJobId && e.name === info.name)) {
        entries.push(info);
      }
    }
    const list = entries.filter((e) => e && typeof e === "object");
    // chatStore.friendInfos 是账号全部会话（DOM 只渲染首屏几十条）；lastIsSelf 是平台给的
    // 发送方，lastTS 是最后一条消息时间。合并口径与兜底在 followup-chat-scan-pure.js 里做。
    const storeRows = [];
    for (const e of list) {
      if (!e || typeof e !== "object" || !e.encryptJobId) continue;
      const descText = [e.jobStatusDesc, e.jobStateDesc, e.jobStatusName, e.statusDesc].filter((v) => v != null && v !== "").join(" ");
      const ownText = Object.keys(e)
        .map((k) => e[k])
        .filter((v) => typeof v === "string" && v && v.length <= 200)
        .join(" ");
      const rejected = /已拒绝|不合适|不符合|不匹配|未通过|暂不考虑/.test(ownText);
      const offline =
        Number(e.jobLimit) === 1 ||
        Number(e.jobValidStatus) === 2 ||
        e.offline === true ||
        e.isOffline === true ||
        e.jobOffline === true ||
        /下线|关闭|暂停|停止招聘|失效|过期|不存在/.test(descText);
      storeRows.push({
        jobId: String(e.encryptJobId),
        hrId: String(e.encryptBossId || e.bossId || e.encryptUserId || ""),
        hrName: norm(e.name),
        company: norm(e.brandName),
        lastText: norm(e.lastText),
        lastTS: typeof e.lastTS === "number" ? e.lastTS : Number(e.lastTS) || 0,
        lastIsSelf: typeof e.lastIsSelf === "boolean" ? e.lastIsSelf : null,
        rejected,
        offline,
      });
    }
    const rows = Array.from(document.querySelectorAll(".friend-content"));
    const out = [];
    for (const row of rows) {
      const name = norm((row.querySelector(".name-text") || {}).textContent);
      let company = "";
      const nameBox = row.querySelector(".name-box");
      if (nameBox) {
        for (const sp of nameBox.children) {
          if (sp.classList && sp.classList.contains("name-text")) continue;
          if (sp.tagName === "I") break;
          const tx = norm(sp.textContent);
          if (tx) {
            company = tx;
            break;
          }
        }
      }
      const lastEl = row.querySelector(".last-msg-text");
      const lastText = norm(lastEl ? lastEl.textContent : "");
      const timeEl = row.querySelector(".time");
      // 我方发出的消息带 .message-status（[送达]/[已读]），对方消息没有
      const statusEl = row.querySelector(".message-status");
      const lastHit = (e) => {
        const tt = norm(e && e.lastText);
        return !!(tt && lastText && (tt === lastText || tt.includes(lastText) || lastText.includes(tt)));
      };
      let hit = null;
      const byNC = list.filter((e) => (!name || norm(e.name) === name) && (!company || norm(e.brandName) === company));
      if (byNC.length) hit = (lastText && byNC.find(lastHit)) || byNC[0];
      if (!hit && name) {
        const byN = list.filter((e) => norm(e.name) === name);
        if (byN.length) hit = (lastText && byN.find(lastHit)) || byN[0];
      }
      if (!hit && company) hit = list.find((e) => norm(e.brandName) === company) || null;
      out.push({
        platform: "boss",
        jobId: hit && hit.encryptJobId ? String(hit.encryptJobId) : "",
        hrId: hit ? String(hit.encryptBossId || hit.bossId || hit.encryptUserId || "") : "",
        hrName: name,
        company,
        lastText,
        lastDate: parseDate(timeEl ? timeEl.textContent : ""),
        dir: lastText ? (statusEl ? "me" : "other") : "",
      });
    }
    return { ok: true, store: storeRows, sessions: out };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function extScanZhaopin() {
  try {
    const norm = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const iso = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
    const parseDate = (raw) => {
      const s = norm(raw);
      if (!s) return "";
      if (/^\d{1,2}:\d{2}$/.test(s) || /^今天/.test(s)) return iso(now);
      if (/^昨天/.test(s)) return iso(new Date(now.getTime() - 86400000));
      if (/^前天/.test(s)) return iso(new Date(now.getTime() - 2 * 86400000));
      let m = s.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
      if (m) return m[1] + "-" + pad(m[2]) + "-" + pad(m[3]);
      m = s.match(/^(\d{1,2})[-/.月](\d{1,2})/);
      if (m) return iso(new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2])));
      const wm = s.match(/^(?:星期|周)([一二三四五六日天])/);
      if (wm) {
        const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
        let back = (now.getDay() - map[wm[1]] + 7) % 7;
        if (back === 0) back = 7;
        return iso(new Date(now.getTime() - back * 86400000));
      }
      const rm = s.match(/^(\d+)\s*(分钟|小时|天)前/);
      if (rm) {
        const n = Number(rm[1]);
        const ms = rm[2] === "分钟" ? n * 60000 : rm[2] === "小时" ? n * 3600000 : n * 86400000;
        return iso(new Date(now.getTime() - ms));
      }
      return "";
    };
    // 与 zhaopin-session-list 相同的 Vue $props.session 读取（拿 jobNumber / staffName / 身份 id）
    const readSession = (node) => {
      if (!node || typeof node !== "object") return null;
      const vmKey = Object.keys(node).find((k) => k.indexOf("__vue__") === 0);
      const vm = vmKey ? node[vmKey] : null;
      if (!vm) return null;
      const queue = [[vm, 0]];
      const seen = new Set();
      while (queue.length) {
        const item = queue.shift();
        const v = item[0];
        const depth = item[1];
        if (!v || typeof v !== "object" || seen.has(v) || depth > 4) continue;
        seen.add(v);
        const p = v.$props;
        if (p && typeof p === "object") {
          const cand = p.session && typeof p.session === "object" ? p.session : p.jobNumber || p.sessionid ? p : null;
          if (cand && (cand.jobNumber || cand.sessionid)) return cand;
        }
        const d = v.$data;
        if (d && typeof d === "object") {
          const cand = d.session && typeof d.session === "object" ? d.session : d.jobNumber || d.sessionid ? d : null;
          if (cand && (cand.jobNumber || cand.sessionid)) return cand;
        }
        for (const c of v.$children || []) queue.push([c, depth + 1]);
      }
      return null;
    };
    const probeNodes = (item) => {
      const out = [item];
      let level = [item];
      for (let depth = 0; depth < 2; depth++) {
        const next = [];
        for (const el of level) {
          if (!el || !el.children) continue;
          for (const child of el.children) {
            next.push(child);
            if (out.length < 24) out.push(child);
          }
        }
        level = next.slice(0, 12);
      }
      return out;
    };
    const findSession = (item) => {
      for (const node of probeNodes(item)) {
        const s = readSession(node);
        if (s) return s;
      }
      let p = item.parentElement;
      for (let i = 0; p && i < 2; i++, p = p.parentElement) {
        const s = readSession(p);
        if (s) return s;
      }
      return null;
    };
    const ink = (el) => {
      let t = "";
      for (const n of el.childNodes) {
        if (n.nodeType === 3) t += n.textContent || "";
        else if (n.nodeType === 1) {
          if (n.hasAttribute && n.hasAttribute("data-career-msg")) continue;
          t += ink(n);
        }
      }
      return t;
    };
    const TIME_RE =
      /^(\d{1,2}:\d{2}|今天|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|\d{1,2}[-/.月]\d{1,2}日?|\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d+\s*(分钟|小时|天)前)(\s+\d{1,2}:\d{2})?$/;
    const items = Array.from(document.querySelectorAll(".im-session-item"));
    const out = [];
    for (const item of items) {
      const s = findSession(item) || {};
      const pick = (keys) => {
        for (const k of keys) {
          if (s[k] != null && s[k] !== "") return s[k];
        }
        return "";
      };
      const jobId = String(pick(["jobNumber", "jobNo", "positionNumber"]) || "");
      const hrName = String(pick(["staffName", "name", "hrName"]) || "");
      const hrId = String(
        pick(["staffId", "hrId", "hrUserId", "oppositeImId", "toUserId", "encryptStaffId", "imId", "userId"]) || "",
      );
      const company = String(pick(["companyName", "company"]) || "");
      let timeText = "";
      let preview = "";
      const line = item.querySelector(".im-session-item__preview-row");
      if (line) {
        let timeEl = null;
        for (const child of line.children) {
          if (child.hasAttribute && child.hasAttribute("data-career-msg")) continue;
          const tx = norm(ink(child));
          if (!tx) continue;
          const cls = typeof child.className === "string" ? child.className : "";
          if (TIME_RE.test(tx) || /(^|[\s_-])time([\s_-]|$)/i.test(cls)) timeEl = child;
        }
        if (timeEl) timeText = norm(ink(timeEl));
        let lineText = "";
        for (const child of line.children) {
          if (child === timeEl) continue;
          if (child.hasAttribute && child.hasAttribute("data-career-msg")) continue;
          const tx = norm(ink(child));
          if (tx) lineText += " " + tx;
        }
        preview = norm(lineText);
      }
      const fromMe = /^\[(送达|已读|未读)\]/.test(preview);
      const lastText = preview.replace(/^\[(送达|已读|未读)\]\s*/, "");
      // 智联会话对象/会话行上的投递结果与职位状态：已拒绝/不合适 → 不再跟进；
      // 职位下线 → 标职位已失效。
      const itemText = norm((item.innerText || item.textContent || "").slice(0, 300));
      const sessionStrings = Object.keys(s)
        .map((k) => s[k])
        .filter((v) => typeof v === "string" && v && v.length <= 120);
      const statusText = [
        s.resumeStatusDesc,
        s.resumeStatus,
        s.deliverStatusDesc,
        s.deliverStatus,
        s.applyStatusDesc,
        s.applyStatus,
        s.statusDesc,
        s.interviewStatusDesc,
        ...sessionStrings,
      ]
        .filter((v) => v != null && v !== "")
        .join(" ");
      const rejected =
        /已拒绝|拒绝|不合适|未通过|不通过|暂不考虑|淘汰|不符合/.test(statusText) ||
        /已拒绝|不合适|未通过|不符合/.test(itemText);
      const jobStatusText = [s.jobStatusDesc, s.positionStatusDesc, s.jobStateDesc]
        .filter((v) => v != null && v !== "")
        .join(" ");
      const statusNum = Number(s.jobStatus != null ? s.jobStatus : s.positionStatus);
      const offline =
        /下线|关闭|暂停|停止招聘|失效|过期/.test(jobStatusText) || statusNum === 4 || s.offline === true || s.isOffline === true;
      out.push({
        platform: "zhaopin",
        jobId,
        hrId,
        hrName,
        company,
        lastText,
        lastDate: parseDate(timeText),
        dir: lastText ? (fromMe ? "me" : "other") : "",
        rejected,
        offline,
      });
    }
    return { ok: true, sessions: out, empty: items.length === 0 };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function extScanLiepin() {
  try {
    const norm = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const iso = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
    const parseDate = (raw) => {
      const s = norm(raw);
      if (!s) return "";
      if (/^\d{1,2}:\d{2}$/.test(s) || /^今天/.test(s)) return iso(now);
      if (/^昨天/.test(s)) return iso(new Date(now.getTime() - 86400000));
      if (/^前天/.test(s)) return iso(new Date(now.getTime() - 2 * 86400000));
      let m = s.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
      if (m) return m[1] + "-" + pad(m[2]) + "-" + pad(m[3]);
      m = s.match(/^(\d{1,2})[-/.月](\d{1,2})/);
      if (m) return iso(new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2])));
      const rm = s.match(/^(\d+)\s*(分钟|小时|天)前/);
      if (rm) {
        const n = Number(rm[1]);
        const ms = rm[2] === "分钟" ? n * 60000 : rm[2] === "小时" ? n * 3600000 : n * 86400000;
        return iso(new Date(now.getTime() - ms));
      }
      return "";
    };
    const rows = Array.from(document.querySelectorAll(".im-ui-contact-list-item"));
    const out = [];
    for (const row of rows) {
      const extEl = row.hasAttribute("data-tlg-ext") ? row : row.querySelector("[data-tlg-ext]");
      const rawExt = extEl ? extEl.getAttribute("data-tlg-ext") : "";
      let toImId = "";
      try {
        const parsed = JSON.parse(decodeURIComponent(String(rawExt || "")));
        toImId = String(parsed.to_imid || parsed.toImId || "");
      } catch (e1) {
        try {
          const parsed = JSON.parse(String(rawExt || ""));
          toImId = String(parsed.to_imid || parsed.toImId || "");
        } catch (e2) {
          toImId = "";
        }
      }
      const name = norm((row.querySelector(".im-ui-contact-title-name") || {}).textContent);
      const sub = norm((row.querySelector(".im-ui-contact-title-sub") || {}).textContent);
      const parts = sub.split("·");
      const company = parts.length > 1 ? parts.slice(1).join("·") : "";
      const timeEl = row.querySelector(".contact-time");
      const msgEl = row.querySelector(".im-ui-last-message");
      let status = "";
      let lastText = "";
      if (msgEl) {
        const stEl = msgEl.querySelector(".im-ui-message-read-status");
        status = norm(stEl ? stEl.textContent : "");
        const copy = msgEl.cloneNode(true);
        const st2 = copy.querySelector(".im-ui-message-read-status");
        if (st2) st2.remove();
        lastText = norm(copy.textContent);
      }
      out.push({
        platform: "liepin",
        toImId,
        hrName: name,
        company,
        lastText,
        lastDate: parseDate(timeEl ? timeEl.textContent : ""),
        // [未读]/[已读] 是「我方发出那条」的回执标记；没有标记的是对方消息或系统卡片
        dir: lastText ? (status ? "me" : "other") : "",
      });
    }
    return { ok: true, sessions: out, empty: rows.length === 0 };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/** 猎聘的「我的沟通」是首页上的抽屉：还没展开就点开等列表出现（最多 3 次尝试）。 */
async function ensureLiepinDrawerOpen(tabId) {
  const count = async () =>
    chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => document.querySelectorAll(".im-ui-contact-list-item").length,
      })
      .then((r) => (r && r[0] && typeof r[0].result === "number" ? r[0].result : 0))
      .catch(() => 0);
  if ((await count()) > 0) return true;
  for (let attempt = 0; attempt < 3; attempt++) {
    await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const els = Array.from(document.querySelectorAll(".im-ui-basic-entry, .im-ui-basic-entry-title"));
          const hit = els.find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          if (hit) hit.click();
        },
      })
      .catch(() => null);
    for (let i = 0; i < 6; i++) {
      await scanSleep(500);
      if ((await count()) > 0) return true;
    }
  }
  return false;
}

async function scanFollowupPlatforms(platforms, opts) {
  const sessions = [];
  const platformErrors = {};
  const platformCounts = {};
  const offline = {};
  const created = [];
  const rows = opts && Array.isArray(opts.rows) ? opts.rows : [];
  const onProgress = opts && typeof opts.onProgress === "function" ? opts.onProgress : null;
  // 每站待核对的行数（进度条分母）；猎聘再按 jobId 记已核对上的行
  const rowsPerPlatform = {};
  const liepinJobIds = new Set();
  for (const r of rows) {
    const p = String((r && r.platform) || "").toLowerCase();
    if (!p) continue;
    rowsPerPlatform[p] = (rowsPerPlatform[p] || 0) + 1;
    if (p === "liepin" && r.jobId != null) liepinJobIds.add(String(r.jobId).toLowerCase());
  }
  // 只探测 HR 身份时没有 rows（不抓详情页验活），但同样要知道目标猎聘职位，才能对上就早停
  if (opts && Array.isArray(opts.liepinJobIds)) {
    for (const jid of opts.liepinJobIds) {
      const s = String(jid == null ? "" : jid).toLowerCase();
      if (s) liepinJobIds.add(s);
    }
  }
  const liepinBudgetMs = opts && Number.isFinite(opts.liepinBudgetMs) ? opts.liepinBudgetMs : 0;
  const report = (platform, step, extra) => {
    if (!onProgress) return;
    try {
      onProgress(Object.assign({ platform, step, done: 0 }, extra || {}));
    } catch {
      /* 进度只是提示，推失败不影响检查本身 */
    }
  };
  // 逐行抓职位详情页验活（判是否已失效）。每核完一行就推一次该站 done，
  // 让进度随每行核对结果逐格上涨，而不是扫完一站从 0 直接跳到满格。
  // countedNums：本站已经计入 done 的行（猎聘匹配阶段按对上的职位先计入的那部分）。
  const verifyRowsOfPlatform = async (key, total, countedNums, silent) => {
    const list = rows.filter((r) => r && typeof r.num === "number" && String(r.platform || "").toLowerCase() === key);
    if (!list.length) return;
    const local = await checkRowsOffline(list, {
      onVerified: (nums) => {
        let added = 0;
        for (const n of nums) {
          if (countedNums.has(n)) continue;
          countedNums.add(n);
          added += 1;
        }
        if (added > 0 && !silent) report(key, "verifying", { done: Math.min(total, countedNums.size) });
      },
    });
    Object.assign(offline, local);
  };
  try {
    for (const key of platforms) {
      const total = rowsPerPlatform[key] || 0;
      const countedNums = new Set();
      let scanned = false;
      // 当前动作（步骤码）：失败事件带上它，进度界面据此把对应那一步标红；等待列表超时单独记为 waiting
      let currentStep = "opening";
      let waitTimedOut = false;
      try {
        report(key, "opening");
        const tabId = await findOrOpenScanTab(key, created, (detail) => report(key, "opening", { detail }));
        let res = null;
        let scanError = "";
        if (key === "boss") {
          currentStep = "waiting";
          report(key, "waiting");
          const bossCount = await waitForBossScanData(tabId);
          if (bossCount > 0) report(key, "waiting", { count: bossCount });
          else waitTimedOut = true;
          currentStep = "reading";
          report(key, "reading");
          res = await runScanScript(tabId, extScanBoss);
          // 以 chatStore 全量会话为准，DOM 行只兜底；先整理再走下面的统一归一
          if (res && res.ok === true) res = { ok: true, sessions: CHAT_SCAN.buildBossSessions(res) };
        } else if (key === "zhaopin") {
          currentStep = "waiting";
          report(key, "waiting");
          const zhCount = await waitForScanRows(tabId, "zhaopin");
          if (zhCount > 0) report(key, "waiting", { count: zhCount });
          else waitTimedOut = true;
          currentStep = "expanding";
          report(key, "expanding");
          const stopTicker = startScanRowCountTicker(tabId, key, (count) => report(key, "expanding", { count }));
          try {
            await loadAllScanRows(tabId, "zhaopin");
          } finally {
            stopTicker();
          }
          report(key, "expanding", { count: await countScanRows(tabId, key) });
          currentStep = "reading";
          report(key, "reading");
          res = await runScanScript(tabId, extScanZhaopin);
        } else if (key === "liepin") {
          currentStep = "drawer";
          report(key, "drawer");
          const opened = await ensureLiepinDrawerOpen(tabId);
          if (!opened) scanError = "drawer-unavailable";
          else {
            currentStep = "waiting";
            report(key, "waiting");
            const lpCount = await waitForScanRows(tabId, "liepin");
            if (lpCount > 0) report(key, "waiting", { count: lpCount });
            else waitTimedOut = true;
            currentStep = "expanding";
            report(key, "expanding");
            const stopTicker = startScanRowCountTicker(tabId, key, (count) => report(key, "expanding", { count }));
            try {
              await loadAllScanRows(tabId, "liepin");
            } finally {
              stopTicker();
            }
            report(key, "expanding", { count: await countScanRows(tabId, key) });
            currentStep = "reading";
            report(key, "reading");
            res = await runScanScript(tabId, extScanLiepin);
          }
        } else continue;
        if (!scanError && (!res || res.ok !== true)) scanError = (res && res.error) || "scan-failed";
        const rawList = !scanError && Array.isArray(res.sessions) ? res.sessions : [];
        if (!scanError && (res.empty || rawList.length === 0)) scanError = "no-sessions";
        if (!scanError) report(key, "reading", { count: rawList.length });
        if (scanError) {
          platformErrors[key] = scanError;
          const failedStep = scanError === "no-sessions" && waitTimedOut ? "waiting" : currentStep;
          report(key, "failed", { done: total, failedStep, reason: scanError });
        } else if (key === "liepin") {
          // 猎聘：一条会话要问一次 job-preview 才能认出职位，逐条报已核对会话数
          const matched = new Set();
          const liepinRows = rows.filter(
            (r) => r && typeof r.num === "number" && String(r.platform || "").toLowerCase() === "liepin",
          );
          const liepinDeadline = liepinBudgetMs > 0 ? Date.now() + liepinBudgetMs : 0;
          let hitBudget = false;
          currentStep = "matching";
          report(key, "matching", { done: countedNums.size, sessionsDone: 0, sessionsTotal: rawList.length });
          for (let i = 0; i < rawList.length; i++) {
            // 预算到点就带着已对上的会话先返回，不让猎聘把整批探测拖过网页端等待；还差目标职位时记原因
            if (liepinDeadline && Date.now() > liepinDeadline) {
              hitBudget = true;
              break;
            }
            const s = normalizeScanSession(key, rawList[i]);
            if (s.toImId) {
              const job = await requestLiepinJobPreview(tabId, s.toImId).catch(() => null);
              if (job && job.jobId) {
                s.jobId = Number(job.jobKind) === 1 ? String(job.jobId) : `19${job.jobId}`;
                s.hrId = s.toImId;
                s.hrKey = `liepin:${s.toImId}`;
                delete s.toImId;
                sessions.push(s);
                const jid = String(s.jobId).toLowerCase();
                if (liepinJobIds.has(jid) && !matched.has(jid)) {
                  matched.add(jid);
                  for (const r of liepinRows) {
                    if (r.jobId != null && String(r.jobId).toLowerCase() === jid) countedNums.add(r.num);
                  }
                }
              }
            }
            report(key, "matching", {
              done: countedNums.size,
              sessionsDone: i + 1,
              sessionsTotal: rawList.length,
            });
            // 目标职位全都对上了，剩下的联系人不必再问（探测/检查都只关心选中的行）
            if (liepinJobIds.size > 0 && matched.size >= liepinJobIds.size) break;
          }
          if (hitBudget) platformErrors[key] = "liepin-timeout";
          scanned = true;
        } else {
          for (const raw of rawList) {
            sessions.push(normalizeScanSession(key, raw));
          }
          scanned = true;
        }
        platformCounts[key] = sessions.filter((s) => s && s.platform === key).length;
      } catch (e) {
        platformErrors[key] = String((e && e.message) || e || "scan-failed");
        report(key, "failed", { done: total, failedStep: currentStep, reason: platformErrors[key] });
      }
      // 不管本站扫描成败都要验活（结果供「职位已失效」判定）；扫描失败的站进度停在失败态
      await verifyRowsOfPlatform(key, total, countedNums, !scanned);
      if (scanned) report(key, "done", { done: total });
    }
  } finally {
    for (const id of created) {
      try {
        await chrome.tabs.remove(id);
      } catch {
        /* 已关闭就算了 */
      }
    }
  }
  return { ok: true, sessions, platformErrors, platformCounts, offline };
}

function scanPlatformsOf(rows) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const p = String((r && r.platform) || "").toLowerCase();
    if ((p === "boss" || p === "zhaopin" || p === "liepin") && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 按职位链接逐条验活（只读抓详情页 HTML，判下线）。只用于「聊天记录检查 / 自动跟进预检」
 * 里的行：会话列表里看不到职位是否已关闭，必须看详情页。并发 4、失败/无法判断不计下线，
 * 返回 { [num]: true|false }（拉取失败的行不写入）。
 * opts.onVerified(nums)：每行（或共用同一 URL 的一组行）核对完时回调，用于逐行推进进度。
 */
async function checkRowsOffline(rows, opts) {
  const onVerified = opts && typeof opts.onVerified === "function" ? opts.onVerified : null;
  const list = Array.isArray(rows) ? rows : [];
  const urls = [];
  const byUrl = new Map();
  // 每行核对完（含地址无效、不用抓取的行）就通知一次，供逐行推进进度
  const notify = (nums) => {
    if (!onVerified) return;
    try {
      onVerified(nums);
    } catch {
      /* 进度回调失败不影响验活结果 */
    }
  };
  for (const r of list) {
    if (!r || typeof r.num !== "number") continue;
    let u = "";
    try {
      u = new URL(String(r.url || "")).toString();
    } catch {
      notify([r.num]);
      continue;
    }
    const hostOk = FETCH_HTML_HOSTS.some((re) => re.test(new URL(u).hostname));
    if (!hostOk) {
      notify([r.num]);
      continue;
    }
    if (!byUrl.has(u)) {
      byUrl.set(u, { url: u, offline: null, nums: [r.num] });
      urls.push(u);
    } else {
      // 去重后的 URL 可能对应多个行号：查一次结果共用，核完一起计入进度
      byUrl.get(u).nums.push(r.num);
    }
  }
  let cursor = 0;
  const worker = async () => {
    while (cursor < urls.length) {
      const u = urls[cursor++];
      const rec = byUrl.get(u);
      try {
        const raw = await fetchRawHtml(u);
        if (raw.ok) {
          rec.offline = detectJobOfflineFromHtml(u, raw.html);
        } else if (raw.status === 404 || raw.status === 410) {
          rec.offline = true;
        }
      } catch {
        rec.offline = null;
      }
      notify(rec.nums);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, worker));
  const out = {};
  for (const rec of byUrl.values()) {
    if (rec.offline === null || rec.offline === undefined) continue;
    for (const n of rec.nums) out[n] = rec.offline;
  }
  return out;
}

// ---- 「查同 HR 多职位」四站职位详情读取 --------------------------------------
//
// 独立于聊天记录检查：从各站职位详情页读招聘者姓名 / 职称 / 公司 / 沟通按钮文案
// （BOSS、智联「继续沟通」，猎聘「继续聊」，前程无忧「已投递」＝已沟通过）。
// 智联 / 猎聘：详情页是 SSG 直出的 HTML，在站点同源标签页里 fetch 后解析 DOM；
// 必须在页面上下文 fetch —— 扩展 SW 的跨站 fetch 不带站点会话 cookie，拿回的是未登录页。
// BOSS：批量 fetch 会触发站点安全验证（返回「请稍候 - BOSS直聘」验证页，页面里没有招聘者信息），
// 即使放慢速度也会被整段拦截；改用后台标签页逐条加载（浏览器会自己跑完验证跳转），读完 DOM 再换下一条。
// 前程无忧：已投递状态由页面加载后的 XHR 回填，必须开后台标签页等渲染完再读 DOM。
const SAME_HR_PLATFORM_ORDER = ["boss", "zhaopin", "liepin", "51job"];
const SAME_HR_CONCURRENCY = 4;
const SAME_HR_51JOB_TIMEOUT_MS = 15000;
const SAME_HR_51JOB_READY_MS = 8000;
const SAME_HR_51JOB_APPLIED_MS = 4000;
const SAME_HR_BOSS_TIMEOUT_MS = 15000;
const SAME_HR_BOSS_SETTLE_MS = 500;

function sameHrTxt(v) {
  return v == null ? "" : String(v).replace(/\s+/g, " ").trim();
}

function sameHrNormalizeUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    // tracker 里有少量旧 http 链接：四站都支持 https，统一升级后再按同源比较 / 抓取
    if (u.protocol === "http:") u.protocol = "https:";
    return u.toString();
  } catch {
    return "";
  }
}

function sameHrOriginOf(rawUrl) {
  const norm = sameHrNormalizeUrl(rawUrl);
  if (!norm) return "";
  try {
    return new URL(norm).origin;
  } catch {
    return "";
  }
}

/** 在已打开的站点同源标签页里取职位详情（页面上下文 fetch 带站点 cookie）。 */
function extSameHrFetchParse(site, url) {
  const norm = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  const txt = (el) => (el ? norm(el.textContent) : "");
  return (async () => {
    let html = "";
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      const res = await fetch(url, { credentials: "include", signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) {
        return { ok: false, reason: res.status === 404 || res.status === 410 ? "job-offline" : "fetch-failed" };
      }
      html = await res.text();
    } catch (e) {
      return { ok: false, reason: "fetch-failed" };
    }
    let doc;
    try {
      doc = new DOMParser().parseFromString(html, "text/html");
    } catch (e) {
      return { ok: false, reason: "fetch-failed" };
    }
    const bodyText = norm(doc.body ? doc.body.textContent : "");
    if (site === "boss") {
      if (/职位已关闭|该职位已关闭|职位已下线|停止招聘|职位不存在|您访问的页面不存在/.test(bodyText)) {
        return { ok: false, reason: "job-offline" };
      }
      const nameEl = doc.querySelector(".job-boss-info h2.name") || doc.querySelector(".job-boss-info .name");
      let hrName = "";
      if (nameEl) {
        const clone = nameEl.cloneNode(true);
        clone.querySelectorAll("span").forEach((s) => s.remove());
        hrName = norm(clone.textContent);
      }
      if (!hrName) return { ok: false, reason: "no-recruiter" };
      const attr = txt(doc.querySelector(".job-boss-info .boss-info-attr"));
      const parts = attr
        .split(/[·•・|｜]/)
        .map((s) => norm(s))
        .filter(Boolean);
      const company =
        parts[0] || txt(doc.querySelector(".company-info .company-name, .job-company-info .company-name, .company-name"));
      const hrTitle = parts.slice(1).join(" · ");
      const btn = doc.querySelector(".btn-startchat, .op-btn-chat, .btn-startchat-wrap .btn");
      const cta = norm(btn ? btn.textContent : "");
      const isFriend = !!((btn && btn.getAttribute("data-isfriend") === "true") || doc.querySelector('[data-isfriend="true"]'));
      return { ok: true, hrName, hrTitle, company, cta: cta.slice(0, 40), isFriend };
    }
    if (site === "zhaopin") {
      const actEl = doc.querySelector(".summary-planes__action");
      if (!actEl && /职位已下线|该职位已关闭|职位不存在/.test(bodyText)) {
        return { ok: false, reason: "job-offline" };
      }
      const nameEl = doc.querySelector(".publisher-seo__name");
      let hrName = nameEl ? norm(nameEl.getAttribute("title")) || txt(nameEl) : "";
      if (nameEl && hrName) {
        // 去掉「在线」等状态小标签
        const clone = nameEl.cloneNode(true);
        clone.querySelectorAll("span, i, em").forEach((s) => s.remove());
        const cleaned = norm(clone.textContent);
        if (cleaned) hrName = cleaned;
      }
      let staffCompany = "";
      const staffMatch = html.match(/\\?"staff\\?"\s*:\s*\{[^{}]*\}/);
      const staffChunk = staffMatch ? staffMatch[0] : html;
      if (!hrName) {
        const m = staffChunk.match(/\\?"staffName\\?"\s*:\s*\\?"([^"\\]+)/);
        if (m) hrName = norm(m[1]);
      }
      const cm = staffChunk.match(/\\?"companyName\\?"\s*:\s*\\?"([^"\\]+)/);
      if (cm) staffCompany = norm(cm[1]);
      if (!hrName) return { ok: false, reason: "no-recruiter" };
      const company = txt(doc.querySelector(".company-info__name")) || staffCompany;
      const hrTitle = txt(doc.querySelector(".publisher-seo__job-title"));
      const cta = actEl ? norm(actEl.textContent) : "";
      return { ok: true, hrName, hrTitle, company, cta: cta.slice(0, 40), isFriend: false };
    }
    if (site === "liepin") {
      const chatEl = doc.querySelector('[data-selector="chat-chat"]');
      const cta = chatEl ? norm(chatEl.textContent) : "";
      let hrName = "";
      let hrTitle = "";
      const paramsRaw = chatEl ? chatEl.getAttribute("data-params") || "" : "";
      if (paramsRaw) {
        try {
          const obj = JSON.parse(paramsRaw);
          hrName = norm(obj.recruiterName || obj.recruiter_name || (obj.data && obj.data.recruiterName) || "");
          hrTitle = norm(obj.recruiterTitle || obj.recruiter_title || (obj.data && obj.data.recruiterTitle) || "");
        } catch (e) {
          const m = paramsRaw.match(/\\?"recruiterName\\?"\s*:\s*\\?"([^"\\]+)/);
          if (m) hrName = norm(m[1]);
          const tm = paramsRaw.match(/\\?"recruiterTitle\\?"\s*:\s*\\?"([^"\\]+)/);
          if (tm) hrTitle = norm(tm[1]);
        }
      }
      if (!hrName) {
        const m = html.match(/\\?"recruiterName\\?"\s*:\s*\\?"([^"\\]+)/);
        if (m) hrName = norm(m[1]);
      }
      if (!hrName) {
        const el = doc.querySelector('[class*="recruiter"] .name, .recruiter-name, [data-selector="recruiter-name"]');
        if (el) hrName = txt(el);
      }
      if (!hrName) {
        return { ok: false, reason: /已暂停招聘|该职位已下线|职位已下线|职位已关闭/.test(bodyText) ? "job-offline" : "no-recruiter" };
      }
      let company = "";
      for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
        try {
          const j = JSON.parse(s.textContent || "");
          const arr = Array.isArray(j) ? j : [j];
          for (const item of arr) {
            const name = item && item.hiringOrganization && item.hiringOrganization.name;
            if (name) {
              company = norm(name);
              break;
            }
          }
        } catch (e) {
          /* 跳过非 JSON 的 ld+json 块 */
        }
        if (company) break;
      }
      if (!company) {
        company = txt(doc.querySelector(".company-name.ellipsis-1")) || txt(doc.querySelector(".company-name"));
      }
      if (!hrTitle) {
        const tEl = doc.querySelector('[data-selector="recruiter-title"], .recruiter-title');
        if (tEl) hrTitle = txt(tEl);
      }
      return { ok: true, hrName, hrTitle, company, cta: cta.slice(0, 40), isFriend: false };
    }
    return { ok: false, reason: "fetch-failed" };
  })();
}

/** 前程无忧：读已渲染的职位页 DOM（「已投递」按钮 / 招聘者卡 / 下线提示）。 */
function extSameHrRead51Job() {
  const norm = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  const txt = (el) => (el ? norm(el.textContent) : "");
  const bodyText = norm(document.body ? document.body.textContent : "");
  const hrCard = document.querySelector(".hr-card");
  const nameEl = document.querySelector(".hr-card .iname .at") || document.querySelector(".hr-card .iname");
  const hrName = txt(nameEl);
  const hrTitle = txt(document.querySelector(".hr-card .itag"));
  const cta = txt(document.querySelector(".apply-btn-new"));
  if (!hrCard && /当前职位审核中或已下线|职位已下线|该职位已关闭|职位不存在|页面不存在/.test(bodyText)) {
    return { ok: false, reason: "job-offline" };
  }
  if (!hrName) {
    return { ok: false, reason: /请登录|登录后查看|登录\/注册/.test(bodyText) ? "login-required" : "no-recruiter" };
  }
  // 公司名不从此页取：统一回落到 tracker 公司名，保证同一平台内归组键一致
  return { ok: true, hrName, hrTitle, company: "", cta: cta.slice(0, 40), isFriend: false };
}

/** 前程无忧：页面是否已经渲染出可读内容（招聘者卡 / 投递按钮 / 下线或登录提示）。 */
function extSameHr51JobProbe() {
  const norm = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  if (document.querySelector(".hr-card") || document.querySelector(".apply-btn-new")) return true;
  const bodyText = norm(document.body ? document.body.textContent : "");
  return /当前职位审核中或已下线|职位已下线|该职位已关闭|职位不存在|页面不存在|请登录|登录后查看|登录\/注册/.test(bodyText);
}

/** 前程无忧：「已投递」是页面加载后 XHR 回填的（初始 HTML 是「立即投递」），等回填好再读。 */
function extSameHr51JobAppliedProbe() {
  const b = document.querySelector(".apply-btn-new");
  if (!b) return false;
  const t = String(b.textContent || "").replace(/\s+/g, "");
  return /已投递/.test(t) || /\bdisabled\b/.test(String(b.className || ""));
}

/** BOSS 直聘：读已渲染的职位页 DOM（后台标签页加载，页面自己跑完安全验证跳转）。 */
function extSameHrReadBossDom() {
  const norm = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  const txt = (el) => (el ? norm(el.textContent) : "");
  const href = String(location.href || "");
  const title = norm(document.title || "");
  // 安全验证中转页：等页面脚本自己跳到 _security_check 后的真实职位页
  if (/请稍候|安全验证/.test(title) || /\/web\/passport\/zp\/security/.test(href)) return { pending: true };
  const nameEl = document.querySelector(".job-boss-info h2.name") || document.querySelector(".job-boss-info .name");
  let hrName = "";
  if (nameEl) {
    const clone = nameEl.cloneNode(true);
    clone.querySelectorAll("span").forEach((s) => s.remove());
    hrName = norm(clone.textContent);
  }
  if (!hrName) {
    if (document.readyState !== "complete") return { pending: true };
    const bodyText = norm(document.body ? document.body.textContent : "");
    if (/职位已关闭|该职位已关闭|职位已下线|停止招聘|职位不存在|您访问的页面不存在/.test(bodyText)) {
      return { ok: false, reason: "job-offline", href };
    }
    if (/请登录|登录后查看|登录\/注册/.test(bodyText) && !document.querySelector(".job-boss-info")) {
      return { ok: false, reason: "login-required", href };
    }
    return { ok: false, reason: "no-recruiter", href };
  }
  const attr = txt(document.querySelector(".job-boss-info .boss-info-attr"));
  const parts = attr
    .split(/[·•・|｜]/)
    .map((s) => norm(s))
    .filter(Boolean);
  const company =
    parts[0] || txt(document.querySelector(".company-info .company-name, .job-company-info .company-name, .company-name"));
  const hrTitle = parts.slice(1).join(" · ");
  const btn = document.querySelector(".btn-startchat, .op-btn-chat, .btn-startchat-wrap .btn");
  const cta = norm(btn ? btn.textContent : "");
  const isFriend = !!((btn && btn.getAttribute("data-isfriend") === "true") || document.querySelector('[data-isfriend="true"]'));
  return { ok: true, hrName, hrTitle, company, cta: cta.slice(0, 40), isFriend, href };
}

/** 找同源已开标签页（同 origin），没有就新建一个后台标签页打开 anchorUrl。 */
async function sameHrAnchorTab(anchorUrl) {
  const origin = sameHrOriginOf(anchorUrl);
  const tabs = await chrome.tabs.query({});
  const hit = (tabs || []).find((t) => t && typeof t.id === "number" && t.url && sameHrOriginOf(t.url) === origin);
  if (hit) return { tabId: hit.id, created: false };
  const tab = await chrome.tabs.create({ url: anchorUrl, active: false });
  await waitTabComplete(tab.id, FETCH_HTML_TIMEOUT_MS);
  await scanSleep(500);
  return { tabId: tab.id, created: true };
}

async function sameHrWaitTabLoaded(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && tab.status === "complete" && /^https?:/i.test(String(tab.url || ""))) return true;
    await scanSleep(250);
  }
  return false;
}

/**
 * 读取一个站点的职位详情（BOSS / 智联 / 猎聘，走同源标签页 fetch）。
 * 逐行推送 reading 进度（done / rowTotal / rowLabel）；异常整站标 failed，不拖累其它站。
 */
async function sameHrReadViaFetch(platform, rows, emit) {
  const total = rows.length;
  const results = {};
  emit({ platform, step: "opening" });
  const anchorUrl = rows.map((r) => sameHrNormalizeUrl(r.url)).find(Boolean);
  if (!anchorUrl) {
    for (const r of rows) results[r.num] = { ok: false, reason: "no-url" };
    emit({ platform, step: "failed", failedStep: "opening", reason: "no-url" });
    return results;
  }
  const anchorOrigin = sameHrOriginOf(anchorUrl);
  let tabId = null;
  let created = false;
  try {
    const t = await sameHrAnchorTab(anchorUrl);
    tabId = t.tabId;
    created = t.created;
    emit({ platform, step: "opening", detail: created ? "new" : "reuse" });
  } catch (err) {
    emit({ platform, step: "failed", failedStep: "opening", reason: "tab-open-failed" });
    return results;
  }
  let done = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < rows.length) {
      const row = rows[cursor++];
      const label = `${sameHrTxt(row.role)}（#${row.num}）`;
      const u = sameHrNormalizeUrl(row.url);
      let rec = null;
      if (!u) rec = { ok: false, reason: "no-url" };
      else if (sameHrOriginOf(u) !== anchorOrigin) rec = { ok: false, reason: "fetch-failed" };
      else {
        try {
          const res = await chrome.scripting.executeScript({
            target: { tabId },
            args: [platform, u],
            func: extSameHrFetchParse,
          });
          rec = res && res[0] && res[0].result;
        } catch {
          rec = { ok: false, reason: "fetch-failed" };
        }
      }
      if (!rec || typeof rec !== "object") rec = { ok: false, reason: "fetch-failed" };
      results[row.num] = rec;
      done++;
      emit({ platform, step: "reading", done, rowTotal: total, rowLabel: label });
      await scanSleep(80);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(SAME_HR_CONCURRENCY, rows.length) }, () => worker()));
    emit({ platform, step: "grouping" });
    await scanSleep(120);
    emit({ platform, step: "done" });
  } catch (err) {
    emit({ platform, step: "failed", failedStep: "reading", reason: "fetch-failed" });
  } finally {
    if (created && tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* 已关闭就算了 */
      }
    }
  }
  return results;
}

/** 从 BOSS 职位链接里取职位 id（/job_detail/<id>.html），用来判断标签页是否已切到目标职位。 */
function sameHrBossJobKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const m = u.pathname.match(/\/job_detail\/([^/]+?)\.html/);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

/** 等 BOSS 后台标签页落到目标职位并渲染出招聘者（途中的安全验证页会被页面自己跳走）。 */
async function sameHrBossWaitRead(tabId, key, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let blocked = false;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const url = String((tab && tab.url) || "");
    if (tab && tab.status === "complete" && /zhipin\.com/i.test(url)) {
      if (/\/web\/user\/|\/login(\b|\/|\?|$)/i.test(url)) return { ok: false, reason: "login-required" };
    }
    if (tab && tab.status === "complete" && /zhipin\.com/i.test(url) && (!key || url.includes(key))) {
      let r = null;
      try {
        const res = await chrome.scripting.executeScript({ target: { tabId }, func: extSameHrReadBossDom });
        r = res && res[0] && res[0].result;
      } catch {
        r = null;
      }
      if (r && r.pending) {
        blocked = true;
      } else if (r && typeof r === "object") {
        if (!key || String(r.href || "").includes(key)) {
          delete r.href;
          return r;
        }
      }
    }
    await scanSleep(400);
  }
  return { ok: false, reason: blocked ? "blocked" : "fetch-failed" };
}

/**
 * BOSS 直聘：后台标签页逐条打开职位页读 DOM。
 * 页面上下文 fetch 批量跑会被 BOSS 安全验证拦下（返回「请稍候 - BOSS直聘」验证页，没有招聘者信息）；
 * 标签页导航会由页面脚本自己完成验证跳转（_security_check），所以这条路线在验证状态下也能读。
 */
async function sameHrReadBoss(rows, emit) {
  const total = rows.length;
  const results = {};
  emit({ platform: "boss", step: "opening" });
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: "about:blank", active: false });
    tabId = tab && tab.id;
    if (tabId == null) throw new Error("no-tab");
    emit({ platform: "boss", step: "opening", detail: "new" });
  } catch {
    emit({ platform: "boss", step: "failed", failedStep: "opening", reason: "tab-open-failed" });
    return results;
  }
  let done = 0;
  try {
    for (const row of rows) {
      const label = `${sameHrTxt(row.role)}（#${row.num}）`;
      const u = sameHrNormalizeUrl(row.url);
      const key = sameHrBossJobKey(u);
      let rec = null;
      if (!u) {
        rec = { ok: false, reason: "no-url" };
      } else {
        try {
          await chrome.tabs.update(tabId, { url: u });
          await scanSleep(350);
          rec = await sameHrBossWaitRead(tabId, key, SAME_HR_BOSS_TIMEOUT_MS);
        } catch {
          rec = { ok: false, reason: "fetch-failed" };
        }
      }
      if (!rec || typeof rec !== "object") rec = { ok: false, reason: "fetch-failed" };
      results[row.num] = rec;
      done++;
      emit({ platform: "boss", step: "reading", done, rowTotal: total, rowLabel: label });
      await scanSleep(SAME_HR_BOSS_SETTLE_MS);
    }
    emit({ platform: "boss", step: "grouping" });
    await scanSleep(120);
    emit({ platform: "boss", step: "done" });
  } catch (err) {
    emit({ platform: "boss", step: "failed", failedStep: "reading", reason: "fetch-failed" });
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* 已关闭就算了 */
      }
    }
  }
  return results;
}

/** 前程无忧 id 轮询：职位页由前端 XHR 回填，等招聘者卡 / 投递按钮 / 下线登录提示出现再读。 */
async function sameHr51JobWaitReady(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let ready = false;
    try {
      const res = await chrome.scripting.executeScript({ target: { tabId }, func: extSameHr51JobProbe });
      ready = !!(res && res[0] && res[0].result);
    } catch {
      ready = false;
    }
    if (ready) return true;
    await scanSleep(400);
  }
  return false;
}

/** 前程无忧：等「已投递」状态回填（初始 HTML 只有「立即投递」），超时就读当前 DOM。 */
async function sameHr51JobWaitApplied(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let applied = false;
    try {
      const res = await chrome.scripting.executeScript({ target: { tabId }, func: extSameHr51JobAppliedProbe });
      applied = !!(res && res[0] && res[0].result);
    } catch {
      applied = false;
    }
    if (applied) return true;
    await scanSleep(300);
  }
  return false;
}

/** 前程无忧：用一个后台标签页逐条导航到职位页，等页面渲染完再读 DOM（含「已投递」状态）。 */
async function sameHrRead51Job(rows, emit) {
  const total = rows.length;
  const results = {};
  emit({ platform: "51job", step: "opening" });
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: "about:blank", active: false });
    tabId = tab && tab.id;
    if (tabId == null) throw new Error("no-tab");
    emit({ platform: "51job", step: "opening", detail: "new" });
  } catch {
    emit({ platform: "51job", step: "failed", failedStep: "opening", reason: "tab-open-failed" });
    return results;
  }
  let done = 0;
  try {
    for (const row of rows) {
      const label = `${sameHrTxt(row.role)}（#${row.num}）`;
      const u = sameHrNormalizeUrl(row.url);
      let rec = null;
      if (!u) {
        rec = { ok: false, reason: "no-url" };
      } else {
        try {
          await chrome.tabs.update(tabId, { url: u });
          await scanSleep(350);
          const loaded = await sameHrWaitTabLoaded(tabId, SAME_HR_51JOB_TIMEOUT_MS);
          if (!loaded) {
            rec = { ok: false, reason: "fetch-failed" };
          } else {
            await sameHr51JobWaitReady(tabId, SAME_HR_51JOB_READY_MS);
            await sameHr51JobWaitApplied(tabId, SAME_HR_51JOB_APPLIED_MS);
            const res = await chrome.scripting.executeScript({ target: { tabId }, func: extSameHrRead51Job });
            rec = res && res[0] && res[0].result;
          }
        } catch {
          rec = { ok: false, reason: "fetch-failed" };
        }
      }
      if (!rec || typeof rec !== "object") rec = { ok: false, reason: "fetch-failed" };
      results[row.num] = rec;
      done++;
      emit({ platform: "51job", step: "reading", done, rowTotal: total, rowLabel: label });
    }
    emit({ platform: "51job", step: "grouping" });
    await scanSleep(120);
    emit({ platform: "51job", step: "done" });
  } catch (err) {
    emit({ platform: "51job", step: "failed", failedStep: "reading", reason: "fetch-failed" });
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* 已关闭就算了 */
      }
    }
  }
  return results;
}

// ---- message routing ------------------------------------------------------

const selectionByTab = new Map(); // tabId → string[] (selected posting URLs)

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg && msg.type) {
      case "get-state": {
        if (msg && msg.force) invalidatePort();
        const port = await ensureLivePort().catch(() => null);
        // reason 只在未连通时有意义：timeout=服务在忙 / refused=没起服务 / http|invalid=端口上是别的服务。
        // popup 靠它把「未检测到本地 web 服务」拆成两句话（否则用户会去重启一个根本没停的服务）。
        sendResponse({
          ok: true,
          connected: port != null,
          port,
          reason: port == null ? lastProbe.reason : null,
          timeoutMs: PROBE.PROBE_TIMEOUT_MS,
        });
        // 徽章与 popup 读同一状态：复用刚探到的 port 立即重绘（不重复扫描），
        // 并同步节流缓存。force（手动 reprobe）因上方已 invalidatePort 会重扫真值。
        lastBadgeAt = Date.now();
        lastBadgeConnected = port != null;
        await paintBadge(port != null);
        break;
      }
      case "get-eval-tools": {
        // 评估工具菜单（▾）的数据源：当前设置 + 本机已安装工具。与 web 菜单同源：
        // /api/config 取「当前使用」，/api/clis 取已安装列表（服务端进程内缓存，
        // 不会每次重新探测 CLI）。每次打开菜单都重新读一次，配置页刚改的工具立刻可见。
        try {
          const port = await ensureLivePort();
          const base = `http://127.0.0.1:${port}`;
          const [cfgRes, clisRes, accRes, caAccRes, qwAccRes, lmAccRes] = await Promise.all([
            localFetch(`${base}/api/config`, { timeoutMs: 5000 }),
            localFetch(`${base}/api/clis`, { timeoutMs: 10000 }),
            localFetch(`${base}/api/codebuddy-accounts`, { timeoutMs: 5000 }),
            localFetch(`${base}/api/codearts-accounts`, { timeoutMs: 5000 }),
            localFetch(`${base}/api/qwenwork-accounts`, { timeoutMs: 5000 }),
            localFetch(`${base}/api/loomy-accounts`, { timeoutMs: 5000 }),
          ]);
          const cfg = await cfgRes.json().catch(() => ({}));
          const clisData = await clisRes.json().catch(() => ({}));
          const accData = await accRes.json().catch(() => ({}));
          const caAccData = await caAccRes.json().catch(() => ({}));
          const qwAccData = await qwAccRes.json().catch(() => ({}));
          const lmAccData = await lmAccRes.json().catch(() => ({}));
          if (!clisRes.ok) {
            sendResponse({ ok: false, error: `工具列表读取失败（HTTP ${clisRes.status}）` });
            break;
          }
          // 按引擎归组的多账号展示信息（/api/*-accounts 都不含凭据/token）。
          const engineAccountOf = (res, data, fallbackActiveId) => ({
            accounts: res.ok && Array.isArray(data.accounts) ? data.accounts : [],
            activeAccountId:
              res.ok && typeof data.activeAccountId === "string" ? data.activeAccountId : fallbackActiveId,
          });
          const cbAccount = engineAccountOf(accRes, accData, "default");
          sendResponse({
            ok: true,
            current: {
              cliId: cfg && typeof cfg.cliId === "string" ? cfg.cliId : "",
              model: cfg && typeof cfg.model === "string" ? cfg.model : "",
            },
            clis: Array.isArray(clisData.clis) ? clisData.clis : [],
            // CodeBuddy 账号保留旧字段；三种多账号引擎统一从 engineAccounts 取。
            accounts: cbAccount.accounts,
            activeAccountId: cbAccount.activeAccountId,
            engineAccounts: {
              codebuddy: cbAccount,
              codearts: engineAccountOf(caAccRes, caAccData, "env"),
              qwenwork: engineAccountOf(qwAccRes, qwAccData, "default"),
              // Loomy 的账号来自密钥库里的 Loomy 密钥，使用中账号 id 由接口回传（空串 = 没有使用中的）。
              loomy: engineAccountOf(lmAccRes, lmAccData, ""),
            },
            evalMemory: EVAL_MENU.cleanMemory(cfg && cfg.evalMemory),
            // 配置页拖拽设置的工具顺序：菜单按它排序，批量派发也按它轮流分配。
            toolOrder: EVAL_MENU.sanitizeToolOrder(cfg && cfg.toolOrder),
            configUrl: `${base}/config#engine`,
          });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "remember-eval-memory": {
        // 菜单「上次选择」记忆：增量写服务端 ~/.career-ops-web/config.json，
        // Web 端与扩展共用同一份；失败不影响本次派发。
        try {
          const port = await ensureLivePort();
          const base = `http://127.0.0.1:${port}`;
          const res = await localFetch(`${base}/api/config`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ evalMemory: msg.memory || {} }),
            timeoutMs: 5000,
          });
          sendResponse({ ok: !!res.ok });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "open-config": {
        // 菜单里的「管理 AI 工具 →」：由 SW 新开标签页，不受招聘站页面 CSP 影响。
        try {
          const port = await ensureLivePort();
          await chrome.tabs.create({ url: `http://127.0.0.1:${port}/config#engine` });
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "get-evaluated": {
        const port = await ensureLivePort().catch(() => null);
        if (port == null) {
          sendResponse({ ok: false, connected: false, map: {} });
          break;
        }
        const map = await loadEvaluated(`http://127.0.0.1:${port}`);
        sendResponse({ ok: true, connected: true, port, map, keys: Object.keys(map).length });
        break;
      }
      case "get-quick": {
        sendResponse({ ok: true, map: quickScores, keys: Object.keys(quickScores).length });
        break;
      }
      case "get-diagnostics": {
        const port = await ensureLivePort().catch(() => null);
        sendResponse({
          ok: true,
          connected: port != null,
          port,
          cachedPort,
          extensionId: (chrome.runtime && chrome.runtime.id) || null,
          // 单值版本错误已退役：它会被最后 settle 的端口覆盖。改成「3000 一句结论
          // + 逐端口明细表」，下次一眼看出是超时、拒连还是端口上坐着别的服务。
          versionErr: lastProbe.reason ? `${PRIMARY_PORT}:${lastProbe.reason}` : null,
          probeDiag: lastProbe.table,
          probeAt: lastProbe.at || null,
          probeTimeoutMs: PROBE.PROBE_TIMEOUT_MS,
          // 超时那一瞬的在飞本地请求数 + 常驻的共享事件通道状态。这是区分
          // 「服务端慢」与「扩展把同源 6 条连接占满」的唯一现场证据。
          probeInflight: lastProbe.inflight || 0,
          probeInflightNow: inflightLocal,
          eventsChannel: eventsChannel ? { attempt: eventsChannel.attempt, subscribers: runEvents.subscribers() } : null,
          evalKeys: Object.keys(evaluated).length,
          contentDiag: lastContentDiag,
        });
        break;
      }
      case "diag-report": {
        lastContentDiag = msg && msg.data ? msg.data : null;
        sendResponse({ ok: true });
        break;
      }
      case "selection-update": {
        const tabId = sender.tab ? sender.tab.id : null;
        const urls = Array.isArray(msg.urls) ? msg.urls.filter((u) => typeof u === "string") : [];
        if (tabId != null) {
          if (urls.length) selectionByTab.set(tabId, urls);
          else selectionByTab.delete(tabId);
        }
        sendResponse({ ok: true });
        break;
      }
      case "get-selection": {
        const urls = selectionByTab.get(msg.tabId) || [];
        sendResponse({ ok: true, urls });
        break;
      }
      case "open-report": {
        try {
          const result = await resolveReportJump(msg, sender);
          sendResponse(result);
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        break;
      }
      case "open-web": {
        // 浮窗标题栏 🌐 的面板级 Web 端入口（ADR-0078 修订）：主落点 = 当前职位的
        // 报告页（msg.num 来自浮窗的已评估行，与徽章/行级链路同一来源）；未评估
        // （无报告号）时兜底进 /pipeline 收件箱——面板级入口在任何状态下都得有去处。
        // 两条支路与 open-report 走同一套解析口径（collectWebTabContext + 纯层）。
        // 端口探测失败报错不跳转：把一个已经连不上的页面推到用户面前，比直说
        // 「web 服务没跑」更困惑（ADR-0055 决策 8 同款语义）。
        try {
          const num = Number(msg.num);
          if (Number.isFinite(num) && num > 0) {
            const result = await resolveReportJump({ ...msg, kind: "report" }, sender);
            sendResponse({ ...result, webUrl: result.reportUrl });
            break;
          }
          const port = await ensureLivePort().catch(() => null);
          const { tabs, currentWindowId } = await collectWebTabContext(sender);
          const target = REPORT_TARGET.pickWebTarget({ livePort: port, tabs, currentWindowId });
          if (target.action === "error") {
            sendResponse({ ok: false, error: target.error });
            break;
          }
          if (target.action === "create") {
            // 服务活着但没有任何 web 端标签页：新开一个，别让用户点不动。
            await chrome.tabs.create({ url: target.url });
            sendResponse({ ok: true, webUrl: target.url, mode: "created" });
            break;
          }
          // /pipeline 是应用路由，永远走前端路由优先（无 ack 回退整页导航）。
          const mode = await revealWebTab(target, false);
          sendResponse({ ok: true, webUrl: target.url, mode });
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        break;
      }
      case "get-active-runs": {
        // 列表卡轮询这一条判断「本卡是不是正在评估 / 在排队」（2s 缓存，见上方注释）。
        // 服务没起时回 ok:false 但空数组 —— content script 据此把临时态胶囊全部收掉，
        // 不会因为读不到任务列表就把旧状态一直贴在那儿。
        sendResponse(await loadActiveRuns());
        break;
      }
      case "open-job": {
        // 「评估中 / 排队中」胶囊可点：跳 web 端工作器里对应的那条任务。
        try {
          sendResponse(await resolveJobJump(msg, sender));
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        break;
      }
      case "followup-send": {
        // 跟进页「自动跟进」的发送通道：web 面板把确认过的文本交来，本 SW 负责
        // 定位/打开职位页并转发给 followup-send.js，结果原样回传（含失败原因码）。
        // sender 带过来是为了记住发起面板的 tab：sent 收尾时把焦点还给面板。
        try {
          sendResponse(await sendFollowup(msg, sender));
        } catch (err) {
          sendResponse({ ok: false, status: "failed", reason: "exception", detail: (err && err.message) || String(err) });
        }
        break;
      }
      case "followup-chat-check": {
        // 批量检查聊天记录：只读三站消息列表的会话摘要（谁发的 / 日期 / 原文 / HR 身份），
        // 不点进会话、不发消息；判定留给 web 侧纯函数。某站读不到 → platformErrors 记下原因，
        // 由 web 把该站行呈现为「检查失败」，不伪装成「没有沟通」。
        try {
          const rows = Array.isArray(msg && msg.rows) ? msg.rows : [];
          // 扫描期间逐站把进度推回发起检查的 web 面板（web-bridge.js 转成页面事件）
          const webTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
          const onProgress =
            webTabId == null
              ? null
              : (progress) => {
                  try {
                    chrome.tabs.sendMessage(webTabId, { type: "followup-chat-progress", progress }).catch(() => {});
                  } catch {
                    /* 面板已关就丢弃进度 */
                  }
                };
          const out = await scanFollowupPlatforms(scanPlatformsOf(rows), { rows, onProgress });
          const offline = Object.assign({}, out.offline);
          // 会话对象自带职位下线提示的（智联 jobStatus/状态文案、BOSS jobLimit 等）一并算进去
          for (const r of rows) {
            if (!r || typeof r.num !== "number" || offline[r.num] === true) continue;
            const hit = out.sessions.find(
              (s) =>
                s &&
                s.offline === true &&
                String(s.platform || "").toLowerCase() === String(r.platform || "").toLowerCase() &&
                String(s.jobId || "").toLowerCase() === String(r.jobId || "").toLowerCase(),
            );
            if (hit) offline[r.num] = true;
          }
          sendResponse({ ...out, offline });
        } catch (err) {
          sendResponse({
            ok: false,
            error: (err && err.message) || String(err),
            sessions: [],
            platformErrors: {},
          });
        }
        break;
      }
      case "followup-same-hr-check": {
        // 「查同 HR 多职位」：四站逐行读职位详情页的招聘者姓名 / 职称 / 公司 / 沟通按钮文案，
        // 归组与写回由 web 侧决定；这里只读，不点按钮、不发消息、不改任何状态。
        try {
          const rows = (Array.isArray(msg && msg.rows) ? msg.rows : []).filter(
            (r) => r && typeof r.num === "number" && SAME_HR_PLATFORM_ORDER.includes(String(r.platform || "").toLowerCase()),
          );
          const webTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
          const onProgress =
            webTabId == null
              ? null
              : (progress) => {
                  try {
                    chrome.tabs.sendMessage(webTabId, { type: "followup-chat-progress", progress }).catch(() => {});
                  } catch {
                    /* 面板已关就丢弃进度 */
                  }
                };
          const emit = (evt) => {
            if (!onProgress) return;
            try {
              onProgress(evt);
            } catch {
              /* 进度推送失败不影响读取 */
            }
          };
          const results = {};
          for (const platform of SAME_HR_PLATFORM_ORDER) {
            const list = rows.filter((r) => String(r.platform || "").toLowerCase() === platform);
            if (!list.length) continue;
            const out =
              platform === "51job"
                ? await sameHrRead51Job(list, emit)
                : platform === "boss"
                  ? await sameHrReadBoss(list, emit)
                  : await sameHrReadViaFetch(platform, list, emit);
            Object.assign(results, out);
          }
          sendResponse({ ok: true, results });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err), results: {} });
        }
        break;
      }
      case "followup-hr-probe": {
        // 批量自动跟进预演前：按职位编号取招聘者的稳定身份（hrKey），用于判断同一 HR 重复。
        // 读不到 → 该行没有 hrKey，web 回落到「同公司只发一条」而不是瞎猜。
        // 猎聘逐联系人 job-preview 最慢，放到最后扫并有预算上限，免得拖到网页端 300 秒超时把
        // 前面 BOSS/智联 的结果一起丢掉；结果里带上各站扫描失败的 reason，web 据此区分「没扫到」与「没聊过」。
        try {
          const rows = Array.isArray(msg && msg.rows) ? msg.rows : [];
          const platforms = scanPlatformsOf(rows)
            .slice()
            .sort((a, b) => (a === "liepin" ? 1 : 0) - (b === "liepin" ? 1 : 0));
          const liepinJobIds = rows
            .filter((r) => r && String(r.platform || "").toLowerCase() === "liepin" && r.jobId != null)
            .map((r) => String(r.jobId));
          // 探测逐动作推进度给 web 弹窗（和检查聊天记录同一条通道）：打开页面 → 等待列表 → 展开全部 → 读取 → 猎聘逐条核对
          const webTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
          const onProgress =
            webTabId == null
              ? null
              : (progress) => {
                  try {
                    chrome.tabs.sendMessage(webTabId, { type: "followup-chat-progress", progress }).catch(() => {});
                  } catch {
                    /* 网页已关就丢掉这条进度 */
                  }
                };
          const out = await scanFollowupPlatforms(platforms, {
            liepinJobIds,
            liepinBudgetMs: PROBE_LIEPIN_BUDGET_MS,
            onProgress,
          });
          const offline = out.offline || {};
          const byKey = new Map();
          for (const s of out.sessions) {
            if (!s || !s.platform || !s.jobId) continue;
            const k = `${s.platform}:${String(s.jobId).toLowerCase()}`;
            if (!byKey.has(k)) byKey.set(k, []);
            byKey.get(k).push(s);
          }
          const probeTxt = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
          // BOSS 统一按「公司 + 招聘者姓名」做同一 HR 判定：会话匹配到的和详情接口补到的能对齐
          const bossHrKey = (company, hrName, fallback) => {
            const name = probeTxt(hrName);
            if (name) return `boss:hr:${probeTxt(company)}:${name}`;
            return fallback || "";
          };
          const probe = [];
          const unmatchedBoss = [];
          for (const r of rows) {
            if (!r || typeof r.num !== "number") continue;
            const k = `${String(r.platform || "").toLowerCase()}:${String(r.jobId || "").toLowerCase()}`;
            const hits = (byKey.get(k) || []).slice().sort((a, b) => String(b.lastDate || "").localeCompare(String(a.lastDate || "")));
            const s = hits.find((x) => x.hrKey) || hits[0] || null;
            const rejected = hits.some((x) => x.rejected === true);
            const off = offline[r.num] === true || hits.some((x) => x.offline === true);
            if (!s && !rejected && !off) {
              if (String(r.platform || "").toLowerCase() === "boss" && securityIdFromZhipinUrl(r.url)) unmatchedBoss.push(r);
              continue;
            }
            const platform = String(r.platform || "").toLowerCase();
            const company = probeTxt(r.company || (s && s.company) || "");
            const hrKey = platform === "boss" ? bossHrKey(company, s && s.hrName, s && s.hrKey) : (s && s.hrKey) || "";
            probe.push({
              num: r.num,
              hrId: (s && s.hrId) || "",
              hrName: (s && s.hrName) || "",
              hrKey,
              lastText: (s && s.lastText) || "",
              lastFrom: (s && s.lastFrom) || "",
              lastDate: (s && s.lastDate) || "",
              rejected,
              offline: off,
            });
          }
          // 会话里对不上号（同 HR 会话挂在别的职位编号上 / 没聊过）的 BOSS 行：去职位详情补招聘者姓名
          if (unmatchedBoss.length) {
            const createdTabs = [];
            try {
              const tabId = await findOrOpenScanTab("boss", createdTabs);
              const queue = unmatchedBoss.slice();
              const details = new Map();
              const worker = async () => {
                while (queue.length) {
                  const r = queue.shift();
                  const sid = securityIdFromZhipinUrl(r.url);
                  if (!sid) continue;
                  const hit = await fetchBossDetailHr(tabId, sid);
                  if (hit && hit.name) details.set(r.num, hit);
                  await scanSleep(120);
                }
              };
              await Promise.all(
                Array.from({ length: Math.min(BOSS_DETAIL_CONCURRENCY, queue.length) }, () => worker()),
              );
              for (const r of unmatchedBoss) {
                const hit = details.get(r.num);
                if (!hit) continue;
                const company = probeTxt(r.company || "");
                probe.push({
                  num: r.num,
                  hrId: hit.bossId || "",
                  hrName: hit.name,
                  hrKey: bossHrKey(company, hit.name, hit.bossId ? `boss:${hit.bossId}` : ""),
                  lastText: "",
                  lastFrom: "",
                  lastDate: "",
                  rejected: false,
                  offline: false,
                });
              }
            } catch {
              /* 补不到招聘者姓名就照旧：这些行没有 hrKey，回落到同公司只发一条 */
            } finally {
              for (const id of createdTabs) {
                try {
                  await chrome.tabs.remove(id);
                } catch {
                  /* 已关闭就算了 */
                }
              }
            }
          }
          sendResponse({
            ok: true,
            probe,
            platformErrors: out.platformErrors || {},
            platformCounts: out.platformCounts || {},
          });
        } catch (err) {
          sendResponse({
            ok: false,
            error: (err && err.message) || String(err),
            probe: [],
            platformErrors: {},
            platformCounts: {},
          });
        }
        break;
      }
      case "followup-chat-open": {
        // 💬 聊天跳转：只打开该职位的聊天窗口，不填字、不发送。与 followup-send
        // 分开，发送路径的「确认话术」门槛不因这个入口降低。
        try {
          sendResponse(await openFollowupChat(msg, sender));
        } catch (err) {
          sendResponse({ ok: false, status: "failed", reason: "exception", detail: (err && err.message) || String(err) });
        }
        break;
      }
      case "followup-chat-context": {
        // 聊天页内容脚本问：这个标签页是不是从 career-ops 打开的？要不要显示
        // 「未跟进」/「返回」按钮（只有检查结果进来的才带行号，可标记）。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        const ctx = tabId != null ? chatFollowupByTab.get(tabId) : null;
        const fromPanel = !!(ctx && typeof ctx.webTabId === "number");
        sendResponse({
          ok: true,
          fromPanel,
          canMark: !!(fromPanel && ctx.num != null),
          url: fromPanel && typeof ctx.url === "string" ? ctx.url : "",
          company: fromPanel && typeof ctx.company === "string" ? ctx.company : "",
        });
        break;
      }
      case "followup-issue-mark": {
        // 聊天页点「未跟进」或状态胶囊选「已回复」：把确认标记回传给发起检查的
        // career-ops 标签页（web-bridge 转成页面事件，弹窗落 localStorage 并划掉该行）。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        const ctx = tabId != null ? chatFollowupByTab.get(tabId) : null;
        const kind =
          msg && msg.kind === "replied"
            ? "replied"
            : msg && msg.kind === "unfollowed"
              ? "unfollowed"
              : msg && msg.kind === "system"
                ? "system"
                : "";
        if (!ctx || typeof ctx.webTabId !== "number" || ctx.num == null || !kind) {
          sendResponse({ ok: false, error: "no-context" });
          break;
        }
        try {
          const res = await chrome.tabs.sendMessage(ctx.webTabId, {
            type: "followup-issue-mark",
            mark: { num: ctx.num, kind, company: ctx.company, reasonKey: ctx.reasonKey },
          });
          if (res && res.ok === true) sendResponse({ ok: true });
          else sendResponse({ ok: false, error: (res && res.error) || "panel-no-ack" });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "followup-return-panel": {
        // 聊天页「返回」：切回发起检查的 career-ops 标签页；那个标签页已关就新开跟进页。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        const ctx = tabId != null ? chatFollowupByTab.get(tabId) : null;
        const webTabId = ctx && typeof ctx.webTabId === "number" ? ctx.webTabId : null;
        let focused = false;
        if (webTabId != null) {
          try {
            const tab = await chrome.tabs.get(webTabId);
            if (tab) {
              if (typeof tab.windowId === "number") {
                await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
              }
              await chrome.tabs.update(webTabId, { active: true }).catch(() => {});
              focused = true;
            }
          } catch {
            focused = false;
          }
        }
        if (focused) {
          sendResponse({ ok: true, mode: "focused" });
          break;
        }
        try {
          const port = await ensureLivePort();
          await chrome.tabs.create({ url: `http://127.0.0.1:${port}/followups`, active: true });
          sendResponse({ ok: true, mode: "created" });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "followup-settle-stop": {
        // 招聘页倒计时条的「留在本页」：只结束本次停留、不切回面板。
        // 只认正在等待的那条 tab，别的页面发不来。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        if (!settleWait || tabId == null || settleWait.tabId !== tabId) {
          sendResponse({ ok: false, reason: "no-settle" });
          break;
        }
        settleWait.cancel();
        sendResponse({ ok: true });
        break;
      }
      case "set-status": {
        // 列表卡状态胶囊的写回通道：/api/status 只认 tracker 行号 n，content script
        // 因混合内容不能直连本机服务，统一经这里转发（同 quick-evaluate 的口径）。
        try {
          const n = msg && msg.n != null ? String(msg.n).trim() : "";
          const status = typeof msg.status === "string" ? msg.status.trim() : "";
          if (!n || !status) {
            sendResponse({ ok: false, error: "n and status required" });
            break;
          }
          const base = `http://127.0.0.1:${await ensureLivePort()}`;
          const res = await localFetch(`${base}/api/status`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ n, status }),
          });
          const body = await res.json().catch(() => null);
          if (!res.ok || !body || body.ok !== true) {
            // 服务端错误串是可操作中文（状态非法 / 行不存在 / 锁被占用），原样透出。
            sendResponse({ ok: false, error: (body && body.error) || `状态更新失败（HTTP ${res.status}）` });
            break;
          }
          const canon = typeof body.status === "string" ? body.status : status;
          // 本地索引立即同步：reportNum 就是 tracker 行号，不必等下一次整表重拉。
          for (const key of Object.keys(evaluated)) {
            const entry = evaluated[key];
            if (entry && String(entry.reportNum) === n) entry.status = canon;
          }
          sendResponse({ ok: true, status: canon });
          notifyContentScripts(); // 其他标签页同步；页面已乐观更新，不阻塞本次写入
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "sync-applied-dates": {
        // 投递记录页读到的真实投递日批量回写 tracker：content script 不能直连
        // http://127.0.0.1（混合内容），由 SW 代发到 /api/applied-dates。
        try {
          const items = Array.isArray(msg && msg.items) ? msg.items : [];
          if (!items.length) {
            sendResponse({ ok: true, updated: 0, unchanged: 0, unmatched: 0, ambiguous: 0, invalid: 0, items: [] });
            break;
          }
          const body = await postAppliedDates(items);
          if (body.updated > 0) notifyContentScripts();
          sendResponse(body);
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "applied-date-sync-all": {
        // 一键同步投递日期：四平台逐站采集（collectAppliedPlatforms 共享通道）
        // → 整批写回。长任务，进度与结果全部经 applied-date-progress 事件推回
        // 发起面板（web 弹窗订阅）。
        try {
          const webTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
          // maxPages=0 = 全部页；1..50 为翻页上限；缺省/非法回退默认 10
          const rawMaxPages = Math.trunc(Number(msg && msg.maxPages != null ? msg.maxPages : NaN));
          const maxPages = rawMaxPages === 0 ? 0 : Number.isFinite(rawMaxPages) && rawMaxPages >= 1 ? Math.min(50, rawMaxPages) : 10;
          // bossLimit=0 = 全部会话；1..50 为会话数上限；缺省/非法回退默认 20
          const rawBossLimit = Math.trunc(Number(msg && msg.bossLimit != null ? msg.bossLimit : NaN));
          const bossLimit =
            rawBossLimit === 0 ? 0 : Number.isFinite(rawBossLimit) && rawBossLimit >= 1 ? Math.min(50, rawBossLimit) : 20;
          const stopFlag = { stopped: false };
          appliedDateStopFlag = stopFlag;
          const state = {
            phase: "collecting",
            platforms: APPLIED_DATE_PLATFORMS.map((platform) => ({ platform, status: "pending", count: 0, detail: "", error: "" })),
            totals: null,
            unmatched: [],
            error: "",
          };
          const emit = (platformsOverride) => {
            if (webTabId == null) return;
            try {
              chrome.tabs
                .sendMessage(webTabId, {
                  type: "applied-date-progress",
                  progress: appliedDateProgressSnapshot(state, platformsOverride),
                })
                .catch(() => {});
            } catch {
              /* 面板已关就丢弃进度 */
            }
          };
          const createdTabs = [];
          try {
            const collected = await collectAppliedPlatforms({ maxPages, bossLimit, stopFlag, onPlatform: emit, createdTabs });
            state.platforms = collected.platforms;
            emit();

            if (stopFlag.stopped) {
              state.phase = "stopped";
              state.error = "已停止（本次未写入任何数据）";
              emit();
              sendResponse({ ok: true, stopped: true });
              break;
            }

            state.phase = "writing";
            emit();
            // 不分批上限丢弃：按每批 APPLIED_DATE_MAX_ITEMS 逐批 POST 并合并汇总
            // （此前 slice(0, 300) 会静默丢掉全部会话采集的后段，如 BOSS 389 条只写前 300）
            const totals = { updated: 0, unchanged: 0, unmatched: 0, ambiguous: 0, invalid: 0, items: [] };
            for (let i = 0; i < collected.all.length; i += APPLIED_DATE_MAX_ITEMS) {
              const chunk = collected.all.slice(i, i + APPLIED_DATE_MAX_ITEMS);
              const part = await postAppliedDates(chunk);
              for (const k of ["updated", "unchanged", "unmatched", "ambiguous", "invalid"]) {
                totals[k] += Number(part && part[k]) || 0;
              }
              if (Array.isArray(part && part.items)) totals.items.push(...part.items);
            }
            if (totals.updated > 0) notifyContentScripts();
            const resultItems = Array.isArray(totals.items) ? totals.items : [];
            state.totals = {
              collected: collected.all.length,
              capped: 0,
              updated: totals.updated || 0,
              unchanged: totals.unchanged || 0,
              unmatched: totals.unmatched || 0,
              ambiguous: totals.ambiguous || 0,
              invalid: totals.invalid || 0,
            };
            state.unmatched = resultItems
              .filter((it) => it && it.status === "unmatched")
              .map((it) => ({ url: it.url, date: it.date }));
            state.phase = "done";
            emit();
            sendResponse({ ok: true, ...state.totals });
          } finally {
            if (appliedDateStopFlag === stopFlag) appliedDateStopFlag = null;
            // 只关本次新建的 tab，复用的用户标签页原样保留
            for (const id of createdTabs) chrome.tabs.remove(id).catch(() => {});
          }
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "applied-date-sync-stop": {
        if (appliedDateStopFlag) appliedDateStopFlag.stopped = true;
        sendResponse({ ok: true });
        break;
      }
      case "one-click-eval-collect": {
        // 一键评估（web 今日页驱动）的通道层：只采集四站投递记录并原样回传
        // 清单（url/date/platform），不写回、不对账、不派评估——业务编排全部
        // 在 web 弹窗。进度经 one-click-eval-progress 事件推回发起面板。
        try {
          const webTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
          // maxPages=0 = 全部页；1..50 为翻页上限；缺省/非法回退默认 10（与 applied-date-sync-all 同口径）
          const rawMaxPages = Math.trunc(Number(msg && msg.maxPages != null ? msg.maxPages : NaN));
          const maxPages = rawMaxPages === 0 ? 0 : Number.isFinite(rawMaxPages) && rawMaxPages >= 1 ? Math.min(50, rawMaxPages) : 10;
          // bossLimit 缺省/非法回退默认 20；0 = 全部会话（与 applied-date-sync-all 同口径）
          const rawBossLimit = Math.trunc(Number(msg && msg.bossLimit != null ? msg.bossLimit : NaN));
          const bossLimit =
            rawBossLimit === 0 ? 0 : Number.isFinite(rawBossLimit) && rawBossLimit >= 1 ? Math.min(50, rawBossLimit) : 20;
          const stopFlag = { stopped: false };
          oneClickEvalStopFlag = stopFlag;
          const state = {
            phase: "collecting",
            platforms: APPLIED_DATE_PLATFORMS.map((platform) => ({ platform, status: "pending", count: 0, detail: "", error: "" })),
            error: "",
          };
          const emit = (platformsOverride) => {
            if (webTabId == null) return;
            try {
              chrome.tabs.sendMessage(webTabId, {
                type: "one-click-eval-progress",
                progress: {
                  phase: state.phase,
                  platforms: (platformsOverride || state.platforms).map((p) => ({ ...p })),
                  error: state.error || "",
                },
              }).catch(() => {});
            } catch {
              /* 面板已关就丢弃进度 */
            }
          };
          const createdTabs = [];
          try {
            const collected = await collectAppliedPlatforms({ maxPages, bossLimit, stopFlag, onPlatform: emit, createdTabs });
            state.platforms = collected.platforms;
            if (stopFlag.stopped) {
              state.phase = "stopped";
              state.error = "已停止";
              emit();
              sendResponse({ ok: true, stopped: true });
              break;
            }
            state.phase = "done";
            emit();
            sendResponse({
              ok: true,
              items: collected.all,
              platforms: state.platforms,
              collected: collected.all.length,
            });
          } finally {
            if (oneClickEvalStopFlag === stopFlag) oneClickEvalStopFlag = null;
            for (const id of createdTabs) chrome.tabs.remove(id).catch(() => {});
          }
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "one-click-eval-stop": {
        if (oneClickEvalStopFlag) oneClickEvalStopFlag.stopped = true;
        sendResponse({ ok: true });
        break;
      }
      case "fetch-detail-html": {
        // 站点侧被 CORS 挡住的详情页由 SW 代抓（智联跨子域），解析仍在 content script。
        sendResponse(await fetchDetailHtml(msg && msg.url));
        break;
      }
      case "check-job-offline": {
        // 消息列表行下线判定兜底：按详情页原始 HTML 判断（猎聘/智联），BOSS 优先走页内会话接口。
        const rawUrl = msg && msg.url ? String(msg.url) : "";
        const r = await fetchRawHtml(rawUrl);
        if (!r.ok) {
          // 详情页 404/410 即职位已不存在（BOSS 删岗后返回「页面不存在」），直接判下线。
          if (r.status === 404 || r.status === 410) {
            sendResponse({ ok: true, offline: true });
            break;
          }
          sendResponse({ ok: false, offline: null, error: r.error });
          break;
        }
        sendResponse({ ok: true, offline: detectJobOfflineFromHtml(rawUrl, r.html) });
        break;
      }
      case "fetch-report-content": {
        // 页内阅读弹窗的正文来源（ADR-0074）。招聘站页面是 https，在它里面直接
        // fetch http://localhost 会被混合内容规则拦掉（不是 CORS 问题，绕不过）；
        // service worker 有 host_permissions，由它代发再把文本回给 content script。
        // 这里只当搬运工：报告 markdown / 体检 HTML 都原样透传，渲染口径在 content
        // script 一侧（markdown 先转义再上标记，HTML 进 sandbox iframe）。超时必须有：
        // 开发服务器挂住时没有超时 = 弹窗永远停在「加载中」，比报错更让用户以为坏了。
        const num = String(msg.num == null ? "" : msg.num).replace(/[^0-9]/g, "");
        if (!num) {
          sendResponse({ ok: false, error: "无效报告号" });
          break;
        }
        const apiPath = msg.kind === "checkup" ? REPORT_TARGET.checkupPath(num) : `/api/report-source?n=${num}`;
        try {
          const port = await ensureLivePort().catch(() => null);
          if (port == null) {
            sendResponse({ ok: false, error: REPORT_TARGET.NO_SERVICE_ERROR });
            break;
          }
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), FETCH_CONTENT_TIMEOUT_MS);
          let res;
          let text;
          try {
            res = await fetch(`http://127.0.0.1:${port}${apiPath}`, { signal: ctrl.signal });
            // 读体也必须在超时保护里：开发服务器可能头已发出、正文卡住不写完，那时
            // 早一步 clearTimeout 等于没有超时，弹窗永远停在「加载中」。
            text = await res.text();
          } finally {
            clearTimeout(timer);
          }
          if (!res.ok) {
            // 404 = 这一号没有可读的报告文件；其余状态一律当作读不出来报给用户。
            sendResponse({ ok: false, error: `本地报告读不出来（${res.status}）` });
            break;
          }
          sendResponse({ ok: true, text, kind: msg.kind === "checkup" ? "checkup" : "report" });
        } catch (err) {
          sendResponse({ ok: false, error: `本地报告取正文失败：${(err && err.message) || err}` });
        }
        break;
      }
      case "refresh-evaluated": {
        try {
          const port = await ensureLivePort();
          await loadEvaluated(`http://127.0.0.1:${port}`);
          await notifyContentScripts();
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        break;
      }
      case "single-evaluate": {
        // Detail-page single evaluation (ADR-0051): one job goes through the
        // single-task channel — POST /api/run + the /api/events bus — so it lands
        // in /jobs as an `evaluate` card with its own step timeline and report jump,
        // exactly like a URL pasted into the web UI. A server too old to accept the
        // inline JD on /api/run is detected once per dispatch (capability flag) and
        // falls back to the batch endpoint, which is what this button always did.
        // Progress still streams to any attached popup eval port; on completion the
        // map refreshes and content scripts re-render badges (the detail button
        // reads it via evaluated-updated, with its 3s poll as the safety net).
        const url = typeof msg.url === "string" ? msg.url.trim() : "";
        if (!/^https?:\/\//i.test(url)) {
          sendResponse({ ok: false, error: "无效职位 URL" });
          break;
        }
        sendResponse({ ok: true });
        const tabId = sender.tab ? sender.tab.id : null;
        // 内联 JD/雇主名/职位标题(详情页 DOM 提取,猎聘等登录墙站点绕开服务端抓取)。
        // role 只用于服务端任务卡标题——被门禁拦下的评估没有报告可回填职位名。
        const jdText = typeof msg.jdText === "string" && msg.jdText.trim() ? msg.jdText.trim() : "";
        const company = typeof msg.company === "string" && msg.company.trim() ? msg.company.trim() : "";
        const role = typeof msg.role === "string" && msg.role.trim() ? msg.role.trim() : "";
        // 真实投递日期（投递记录页卡片 DOM）：YYYY-MM-DD 才透传，服务端再校验一次。
        const appliedDate = typeof msg.appliedDate === "string" && /^20\d{2}-\d{2}-\d{2}$/.test(msg.appliedDate.trim())
          ? msg.appliedDate.trim()
          : "";
        (async () => {
          const base = `http://127.0.0.1:${await ensureLivePort()}`;
          const cfg = await resolveEvalConfig(base);
          // 本次派发可选其他工具（菜单 ▾）：显式换工具时不继承配置页的 model，
          // 避免把当前工具的模型带到另一个引擎上（服务端也会再丢一次脏模型）。
          const engine = EVAL_MENU.resolveDispatchEngine({
            cfgCliId: cfg.cliId,
            cfgModel: cfg.model,
            cliId: msg.cliId,
            model: msg.model,
            accountId: msg.accountId,
          });
          const cliId = engine.cliId;
          const model = engine.model;
          const accountId = engine.accountId || "";
          if ((await probeEvalRoute(base)) === "run") {
            await runSingleViaApi({ base, url, cliId, model, accountId, jdText, company, role, appliedDate, tabId });
            return;
          }
          // 回落路径逐字保留：老 exe / 老 dev 服务上这个按钮的行为与 ADR-0051 之前一致。
          try {
            await runBatch([url], cliId, model, { jdText, company, accountId });
          } catch (err) {
            announce({ stage: "error", error: err.message });
            // The action popup auto-closes when the user clicks the page button, so
            // `announce`'s eval port is usually gone. Route the failure back to the
            // detail tab instead so the page can toast it and reset the button.
            if (tabId != null) {
              try {
                await chrome.tabs.sendMessage(tabId, { type: "single-eval-error", url, error: err.message });
              } catch {
                /* tab closed or content not injected — ignore */
              }
            }
          }
        })().catch((err) => {
          // Nothing else catches this promise: a dead local server must not fail
          // silently and leave the button stuck on "评估中".
          announce({ stage: "error", error: err instanceof Error ? err.message : String(err) });
          if (tabId != null) {
            chrome.tabs.sendMessage(tabId, { type: "single-eval-error", url, error: err instanceof Error ? err.message : String(err) }).catch(() => {});
          }
        });
        break;
      }
      case "quick-evaluate": {
        // 快评：直连本地 /api/quick-eval（DOM 已提取 JD 文本，无需服务端抓取）。
        // 独立于 single-evaluate；失败只回传给详情页 toast，不越权改跑完整评估。
        const tabId = sender.tab ? sender.tab.id : null;
        const sendTab = (ev) => {
          if (tabId == null) {
            announce(ev);
            return;
          }
          chrome.tabs.sendMessage(tabId, ev).catch(() => {});
        };
        try {
          const port = await ensureLivePort();
          const base = `http://127.0.0.1:${port}`;
          // 快评跟随未知雇主策略：「显示代招名」时，把发帖公司名前缀进 JD 文本，
          // 使快评与完整评估口径一致（代招/"?" 不两张皮）。未配置策略 → 不前缀。
          let text = typeof msg.text === "string" ? msg.text : "";
          const poster = typeof msg.poster === "string" ? msg.poster.trim() : "";
          const cfg = await resolveEvalConfig(base);
          if (cfg.unknownEmployer === "agency" && poster) {
            text = `发布方公司：${poster}\n${text}`;
          }
          // 快评最长占 18s 一条连接，也是同源 6 条池子的常客 —— 计入在飞数
          // （否则超时诊断里看不到它，只会看到「服务在忙」这种误导性结论）。
          let qres;
          let j = {};
          enterLocal();
          try {
            qres = await fetch(`${base}/api/quick-eval`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                url: typeof msg.url === "string" ? msg.url : "",
                title: typeof msg.title === "string" ? msg.title : "",
                text,
              }),
              // 外层预算必须大于服务端内层 QUICK_EVAL_TIMEOUT_MS（15s），好让内层先超时、
              // 回一个可读的「快评超时…」文案；若外层先 abort，只会落到下方 catch 的笼统提示。
              // 18s < route maxDuration 60s。
              signal: AbortSignal.timeout(18000),
            });
            j = await qres.json().catch(() => ({}));
          } finally {
            // 正文读完才算这条连接用完了 —— 计数放得太早会让诊断低估占用。
            exitLocal();
          }
          if (!qres.ok) {
            const notice =
              j && j.error === "quickEvalNotConfigured"
                ? "快评不可用：未配置 AI 密钥（设置页 → 粘贴 AI 密钥）"
                : "快评失败：" + ((j && j.error) || `HTTP ${qres.status}`);
            sendTab({ type: "quick-eval-error", error: notice });
            break;
          }
          const result = { type: "quick-eval-result", grade: j.grade, score: j.score, reason: j.reason };
          const key = quickKey(msg.url) || quickKey(msg.title);
          if (key && j.score != null) {
            quickScores[key] = { score: j.score, grade: j.grade || "", reason: j.reason || "" };
            chrome.storage.local.set({ quickScores });
            notifyQuickUpdated();
          }
          announce(result);
          sendTab(result);
        } catch (err) {
          sendTab({ type: "quick-eval-error", error: "快评不可用：本地 web 服务/接口异常" });
        }
        sendResponse({ ok: true });
        break;
      }
      case "drive-scan": {
        // 探索页发起(经 localhost 桥转发)→ 查/开三站 tab 并驱动采集(E2)。异步
        // 完成,稍后 sendResponse,保持通道打开。失败不影响响应:错误落 tasks 内。
        // sender 带过来是为了记住探索页 tab(收尾切回它,E9)。
        driveScan(msg, sender).then((r) => sendResponse(r));
        break;
      }
      case "ext-ping": {
        // 连通性探测(探索页切换采集驱动前走一遍,ADR-0007 E6):SW 活着即答 ok。
        sendResponse({ ok: true });
        break;
      }
      case "ext-reload": {
        // career-ops 面板发现磁盘上的扩展文件变了（改代码 / 打包）时，让扩展自己从磁盘重载，
        // 用户不必再去 Edge 扩展页手动点「重新加载」。只认本地面板标签页，其它来源一律拒绝。
        const senderUrl = sender && sender.tab && typeof sender.tab.url === "string" ? sender.tab.url : "";
        if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(senderUrl)) {
          sendResponse({ ok: false, error: "forbidden" });
          break;
        }
        sendResponse({ ok: true, reloading: true });
        setTimeout(() => {
          try {
            chrome.runtime.reload();
          } catch {
            /* 重载失败就下次再说 */
          }
        }, 150);
        break;
      }
      case "zp-get-state": {
        // 智联职位 url 数据源:扩展 isolated world 读不到 window.__INITIAL_STATE__
        // (页面主世界属性隔离,ADR-0007 时代直接可读已退化)。用 chrome.scripting
        // programmatic 注入到 MAIN world 读取(命中页面 CSP script-src,扩展注入豁免),
        // 精简 {url,name,city}[] 回传 content script,由它写 html[data-zpstate] 缓存。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        if (!tabId) {
          sendResponse({ ok: false, error: "no tab" });
          break;
        }
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: "MAIN",
            func: () => {
              try {
                const L = (window && window.__INITIAL_STATE__ && window.__INITIAL_STATE__.positionList) || [];
                return L.map((p) => ({ url: (p && (p.positionUrl || p.positionURL)) || "", name: (p && p.name) || "", city: (p && p.workCity) || "" }));
              } catch (e) {
                return [];
              }
            },
          })
          .then((res) => {
            const list = (res && res[0] && Array.isArray(res[0].result) && res[0].result) || [];
            sendResponse({ ok: true, list });
          })
          .catch((err) => {
            sendResponse({ ok: false, error: String((err && err.message) || err) });
          });
        break;
      }
      case "boss-chat-state": {
        // BOSS 聊天页（/web/geek/chat）：职位加密 ID 在页面主世界 window.chatStore
        // 的 friendInfos 里，isolated world 读不到；注入 MAIN world 按选中会话
        // （联系人 + 公司 + 列表索引）找到对应条目，回传 encryptJobId / 公司 / 标题。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        if (!tabId) {
          sendResponse({ ok: false, error: "no tab" });
          break;
        }
        const expect = msg && msg.expect && typeof msg.expect === "object" ? msg.expect : null;
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: "MAIN",
            args: [expect],
            func: (expect) => {
              try {
                const selected = document.querySelector(".friend-content.selected");
                if (!selected) return { ok: false, error: "no selected conversation" };
                const nameEl = selected.querySelector(".name-text");
                const name = nameEl ? (nameEl.textContent || "").trim() : "";
                let company = "";
                selected.querySelectorAll(".name-box > span").forEach((span) => {
                  if (company || (span.classList && span.classList.contains("name-text"))) return;
                  const t = (span.textContent || "").trim();
                  if (t) company = t;
                });
                const all = Array.from(document.querySelectorAll(".friend-content"));
                const index = all.indexOf(selected);
                if (
                  expect &&
                  ((expect.name && expect.name !== name) ||
                    (expect.company && expect.company !== company) ||
                    (expect.index != null && expect.index !== index))
                ) {
                  return { ok: false, stale: true };
                }
                const store = window.chatStore || {};
                const rawInfos = store.friendInfos;
                const infoList = [];
                const infoMap = new Map();
                if (rawInfos) {
                  if (typeof rawInfos.forEach === "function" && typeof rawInfos.get === "function") {
                    rawInfos.forEach((v, k) => {
                      if (v && typeof v === "object") {
                        infoList.push(v);
                        infoMap.set(String(k), v);
                      }
                    });
                  } else if (typeof rawInfos === "object") {
                    Object.keys(rawInfos).forEach((k) => {
                      const v = rawInfos[k];
                      if (v && typeof v === "object") {
                        infoList.push(v);
                        infoMap.set(String(k), v);
                      }
                    });
                  }
                }
                const rawFriends = Array.isArray(store.friends)
                  ? store.friends
                  : store.friends && typeof store.friends === "object"
                    ? Object.values(store.friends)
                    : [];
                const infoForFriend = (f) => {
                  if (!f || typeof f !== "object") return null;
                  const keys = [f.encryptFriendId, f.encryptUserId, f.friendId, f.userId, f.uid, f.id];
                  for (const k of keys) {
                    if (k != null && infoMap.has(String(k))) return infoMap.get(String(k));
                  }
                  if (f.encryptJobId) return f;
                  return null;
                };
                let entries = rawFriends.map((f) => {
                  if (f && typeof f === "object") return Object.assign({}, f, infoForFriend(f) || {});
                  const info = f != null ? infoMap.get(String(f)) : null;
                  return info || {};
                });
                if (!entries.some((e) => e && e.encryptJobId)) entries = infoList.slice();
                for (const info of infoList) {
                  if (
                    info &&
                    info.encryptJobId &&
                    !entries.some((e) => e && e.encryptJobId === info.encryptJobId && e.name === info.name)
                  ) {
                    entries.push(info);
                  }
                }
                const hasId = (e) => !!(e && e.encryptJobId);
                const found =
                  entries.find(
                    (e) => hasId(e) && (!name || e.name === name) && (!company || e.brandName === company),
                  ) ||
                  entries.find((e) => hasId(e) && name && e.name === name) ||
                  (index >= 0 && hasId(entries[index]) ? entries[index] : null) ||
                  entries.find((e) => hasId(e) && company && e.brandName === company) ||
                  (entries.length === 1 && hasId(entries[0]) ? entries[0] : null);
                if (!found) return { ok: false, error: "no job id for selected conversation" };
                const titleEl = document.querySelector(".chat-position-content .position-name");
                return {
                  ok: true,
                  encryptJobId: String(found.encryptJobId),
                  company: String(found.brandName || company || "").trim().slice(0, 40),
                  title: titleEl ? (titleEl.textContent || "").trim() : String(found.jobName || ""),
                };
              } catch (e) {
                return { ok: false, error: String((e && e.message) || e) };
              }
            },
          })
          .then((res) => {
            const r = (res && res[0] && res[0].result) || { ok: false, error: "no result" };
            sendResponse(r);
          })
          .catch((err) => {
            sendResponse({ ok: false, error: String((err && err.message) || err) });
          });
        break;
      }
      case "boss-chat-list": {
        // BOSS 消息列表每行的职位加密 ID：主世界 window.chatStore 全量取一遍，
        // 回精简映射数组（联系人身份 + encryptJobId + 最后消息），由 content script
        // 按联系人身份匹配每一行（切筛选后下标不可靠，不能只靠下标）。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        if (!tabId) {
          sendResponse({ ok: false, error: "no tab", list: [] });
          break;
        }
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: "MAIN",
            func: () => {
              try {
                const store = window.chatStore || {};
                const rawInfos = store.friendInfos;
                const infoList = [];
                const infoMap = new Map();
                if (rawInfos) {
                  if (typeof rawInfos.forEach === "function" && typeof rawInfos.get === "function") {
                    rawInfos.forEach((v, k) => {
                      if (v && typeof v === "object") {
                        infoList.push(v);
                        infoMap.set(String(k), v);
                      }
                    });
                  } else if (typeof rawInfos === "object") {
                    Object.keys(rawInfos).forEach((k) => {
                      const v = rawInfos[k];
                      if (v && typeof v === "object") {
                        infoList.push(v);
                        infoMap.set(String(k), v);
                      }
                    });
                  }
                }
                const rawFriends = Array.isArray(store.friends)
                  ? store.friends
                  : store.friends && typeof store.friends === "object"
                    ? Object.values(store.friends)
                    : [];
                const infoForFriend = (f) => {
                  if (!f || typeof f !== "object") return null;
                  const keys = [f.encryptFriendId, f.encryptUserId, f.friendId, f.userId, f.uid, f.id];
                  for (const k of keys) {
                    if (k != null && infoMap.has(String(k))) return infoMap.get(String(k));
                  }
                  if (f.encryptJobId) return f;
                  return null;
                };
                let entries = rawFriends.map((f) => {
                  if (f && typeof f === "object") return Object.assign({}, f, infoForFriend(f) || {});
                  const info = f != null ? infoMap.get(String(f)) : null;
                  return info || {};
                });
                if (!entries.some((e) => e && e.encryptJobId)) entries = infoList.slice();
                for (const info of infoList) {
                  if (
                    info &&
                    info.encryptJobId &&
                    !entries.some((e) => e && e.encryptJobId === info.encryptJobId && e.name === info.name)
                  ) {
                    entries.push(info);
                  }
                }
                const str = (v) => (v == null ? "" : typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
                const lastTextOf = (e) => {
                  for (const k of [
                    "lastText",
                    "lastMsg",
                    "lastMessage",
                    "lastMessageText",
                    "lastMsgText",
                    "lastContent",
                    "content",
                    "text",
                  ]) {
                    const v = e && e[k];
                    if (typeof v === "string" && v.trim()) return v;
                    if (v && typeof v === "object") {
                      const inner = v.text || v.content || v.message;
                      if (typeof inner === "string" && inner.trim()) return inner;
                    }
                  }
                  return "";
                };
                const totalInfos = infoList.length;
                const infosWithJob = infoList.reduce((n, v) => n + (v && v.encryptJobId ? 1 : 0), 0);
                const list = entries
                  .filter((e) => e && typeof e === "object")
                  .map((e) => {
                    const job = e.job && typeof e.job === "object" ? e.job : {};
                    const offline =
                      e.offline === true ||
                      e.isOffline === true ||
                      job.offline === true ||
                      job.isOffline === true
                        ? true
                        : e.offline === false || e.isOffline === false || job.offline === false || job.isOffline === false
                          ? false
                          : undefined;
                    return {
                      encryptJobId: str(e.encryptJobId),
                      name: str(e.name),
                      brandName: str(e.brandName),
                      jobName: str(e.jobName || e.positionName || e.jobTitle),
                      uniqueId: str(e.uniqueId),
                      friendId: str(e.friendId),
                      encryptFriendId: str(e.encryptFriendId),
                      lastText: lastTextOf(e),
                      encryptBossId: str(e.encryptBossId || e.bossId),
                      friendSource: str(e.friendSource != null ? e.friendSource : e.jobSource),
                      jobSource: str(e.jobSource != null ? e.jobSource : e.friendSource),
                      securityId: str(e.securityId),
                      jobLimit: str(e.jobLimit != null ? e.jobLimit : job.jobLimit),
                      jobStatus: str(e.jobStatus != null ? e.jobStatus : job.jobStatus),
                      jobStatusDesc: str(
                        e.jobStatusDesc || job.jobStatusDesc || job.statusDesc || e.statusDesc,
                      ),
                      jobValidStatus: str(e.jobValidStatus != null ? e.jobValidStatus : job.jobValidStatus),
                      offline,
                    };
                  });
                return { ok: true, list, infoTotal: totalInfos, infoJobs: infosWithJob };
              } catch (e) {
                return { ok: false, error: String((e && e.message) || e), list: [], infoTotal: 0, infoJobs: 0 };
              }
            },
          })
          .then((res) => {
            const r = (res && res[0] && res[0].result) || { ok: false, error: "no result", list: [], infoTotal: 0, infoJobs: 0 };
            sendResponse(r);
          })
          .catch((err) => {
            sendResponse({ ok: false, error: String((err && err.message) || err), list: [], infoTotal: 0, infoJobs: 0 });
          });
        break;
      }
      case "zhaopin-session-list": {
        // 智联消息页（i.zhaopin.com/im）：jobNumber 只挂在每个会话项自身的 Vue
        // 实例 $props.session 上，isolated world 读不到；注入主世界按 DOM 顺序
        // 逐个读（下标即列表顺序），返回精简会话数组供 content script 按行取用。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        if (!tabId) {
          sendResponse({ ok: false, error: "no tab", list: [] });
          break;
        }
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: "MAIN",
            func: () => {
              try {
                const norm = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
                const readSession = (node) => {
                  if (!node || typeof node !== "object") return null;
                  const vmKey = Object.keys(node).find((k) => k.indexOf("__vue__") === 0);
                  const vm = vmKey ? node[vmKey] : null;
                  if (!vm) return null;
                  const queue = [[vm, 0]];
                  const seen = new Set();
                  while (queue.length) {
                    const [v, depth] = queue.shift();
                    if (!v || typeof v !== "object" || seen.has(v) || depth > 4) continue;
                    seen.add(v);
                    const p = v.$props;
                    if (p && typeof p === "object") {
                      const cand =
                        p.session && typeof p.session === "object"
                          ? p.session
                          : p.jobNumber || p.sessionid
                            ? p
                            : null;
                      if (cand && (cand.jobNumber || cand.sessionid)) return cand;
                    }
                    const d = v.$data;
                    if (d && typeof d === "object") {
                      const cand =
                        d.session && typeof d.session === "object"
                          ? d.session
                          : d.jobNumber || d.sessionid
                            ? d
                            : null;
                      if (cand && (cand.jobNumber || cand.sessionid)) return cand;
                    }
                    const kids = v.$children || [];
                    for (const c of kids) queue.push([c, depth + 1]);
                  }
                  return null;
                };
                const probeNodes = (item) => {
                  const out = [item];
                  let level = [item];
                  for (let depth = 0; depth < 2; depth++) {
                    const next = [];
                    for (const el of level) {
                      if (!el || !el.children) continue;
                      for (const child of el.children) {
                        next.push(child);
                        if (out.length < 24) out.push(child);
                      }
                    }
                    level = next.slice(0, 12);
                  }
                  return out;
                };
                const findSession = (item) => {
                  for (const node of probeNodes(item)) {
                    const s = readSession(node);
                    if (s) return s;
                  }
                  let p = item.parentElement;
                  for (let i = 0; p && i < 2; i++, p = p.parentElement) {
                    const s = readSession(p);
                    if (s) return s;
                  }
                  return null;
                };
                const items = Array.from(document.querySelectorAll(".im-session-item"));
                const list = items.map((item, index) => {
                  const s = findSession(item) || {};
                  const srcs = [s, s.job, s.position, s.jobInfo, s.positionInfo].filter(
                    (o) => o && typeof o === "object",
                  );
                  const pick = (keys) => {
                    for (const src of srcs) {
                      for (const k of keys) {
                        if (src[k] != null && src[k] !== "") return src[k];
                      }
                    }
                    return "";
                  };
                  const offlineFlag = (() => {
                    for (const src of srcs) {
                      if (src.offline === true || src.isOffline === true) return true;
                      if (src.offline === false || src.isOffline === false) return false;
                    }
                    return undefined;
                  })();
                  return {
                    index,
                    sessionid: norm(s.sessionid != null ? s.sessionid : s.sessionId),
                    jobNumber: norm(s.jobNumber || s.jobNo || s.positionNumber),
                    jobTitle: norm(s.jobTitle || s.positionName || s.jobName),
                    companyName: norm(s.companyName || s.company),
                    staffName: norm(s.staffName || s.name || s.hrName),
                    formatSalary: norm(s.formatSalary || s.salary),
                    jobStatus: norm(pick(["jobStatus", "positionStatus", "jobState"])),
                    jobStatusDesc: norm(
                      pick(["jobStatusDesc", "positionStatusDesc", "jobStateDesc"]),
                    ),
                    offline: offlineFlag,
                  };
                });
                return { ok: true, list };
              } catch (e) {
                return { ok: false, error: String((e && e.message) || e), list: [] };
              }
            },
          })
          .then((res) => {
            const r = (res && res[0] && res[0].result) || { ok: false, error: "no result", list: [] };
            sendResponse(r);
          })
          .catch((err) => {
            sendResponse({ ok: false, error: String((err && err.message) || err), list: [] });
          });
        break;
      }
      case "liepin-contact-jobs": {
        // 猎聘会话项没有职位字段，只能按 oppositeImId 打 job-preview；串行 + 缓存
        // 都在上面 requestLiepinJobPreview 里。失败回 job:null，该行保持原样。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        const oppositeImId = msg && msg.oppositeImId != null ? String(msg.oppositeImId).trim() : "";
        if (!tabId || !oppositeImId) {
          sendResponse({ ok: false, job: null, error: "missing tab or oppositeImId" });
          break;
        }
        const job = await requestLiepinJobPreview(tabId, oppositeImId);
        sendResponse({ ok: true, job: job || null });
        break;
      }
      case "liepin-chat-state": {
        // 猎聘聊天弹窗（.im-ui-basic-chat-modal）由 React 渲染：职位卡片消息挂在
        // 组件 props 的 bizData 里（jobId/jobKind/jobTitle/jobCompany），isolated
        // world 读不到 fiber，注入 MAIN world 沿 fiber.return 找 memoizedProps。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        if (!tabId) {
          sendResponse({ ok: false, error: "no tab" });
          break;
        }
        const expect = typeof msg.expect === "string" ? msg.expect : null;
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: "MAIN",
            args: [expect],
            func: (expect) => {
              try {
                const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
                const modal = document.querySelector(".im-ui-basic-chat-modal");
                const container =
                  (modal && modal.querySelector(".im-ui-chat-container")) ||
                  document.querySelector(".im-ui-chat-container");
                if (!container) return { ok: false, error: "no chat container" };
                const kids = Array.from(container.children).filter((el) => el.nodeType === 1);
                const header = kids.length ? kids[0] : null;
                const headerText = (() => {
                  if (!header) return "";
                  let text = "";
                  for (const node of header.childNodes) {
                    if (node.nodeType === 1 && node.hasAttribute && node.hasAttribute("data-career-chat")) continue;
                    text += node.textContent || "";
                  }
                  return norm(text);
                })();
                const sig = headerText;
                if (expect && expect !== sig) return { ok: false, stale: true };

                const jobs = [];
                const contact = { value: null };
                const seen = new Set();
                const walk = (root, depth) => {
                  if (!root || typeof root !== "object" || seen.has(root) || depth > 6) return;
                  seen.add(root);
                  if (root.nodeType || (root.window && root.window === root)) return;
                  if (Array.isArray(root)) {
                    for (const x of root) walk(x, depth + 1);
                    return;
                  }
                  let biz = root.bizData;
                  if (typeof biz === "string") {
                    try {
                      biz = JSON.parse(biz);
                    } catch {
                      biz = null;
                    }
                  }
                  if (biz && typeof biz === "object" && biz.jobId != null) jobs.push(biz);
                  if (!contact.value && root.contact && typeof root.contact === "object") {
                    contact.value = root.contact;
                  }
                  for (const k of Object.keys(root)) {
                    if (
                      k === "children" ||
                      k === "return" ||
                      k === "child" ||
                      k === "sibling" ||
                      k === "stateNode" ||
                      k === "_owner" ||
                      k === "ref"
                    ) {
                      continue;
                    }
                    const val = root[k];
                    if (val && typeof val === "object") walk(val, depth + 1);
                  }
                };
                const roots = [container, modal].filter(Boolean);
                for (const root of roots) {
                  const fk = Object.keys(root).find(
                    (k) =>
                      k.indexOf("__reactInternalInstance$") === 0 || k.indexOf("__reactFiber$") === 0,
                  );
                  let fiber = fk ? root[fk] : null;
                  for (let i = 0; fiber && i < 20; i++, fiber = fiber.return) {
                    const p = fiber.memoizedProps;
                    if (p && typeof p === "object") walk(p, 0);
                    if (fiber.memoizedState) walk(fiber.memoizedState, 0);
                    if (contact.value && jobs.length) break;
                  }
                  if (contact.value && jobs.length) break;
                }
                if (!jobs.length) return { ok: false, error: "no job card in props" };
                const headerJobText = headerText;
                const job =
                  jobs.find((j) => j.jobTitle && headerJobText.includes(String(j.jobTitle).trim())) ||
                  jobs[jobs.length - 1];
                return {
                  ok: true,
                  jobId: String(job.jobId),
                  jobKind: Number(job.jobKind) || 1,
                  jobTitle: job.jobTitle || "",
                  jobCompany: job.jobCompany || "",
                  contactName: (contact.value && contact.value.name) || "",
                  contactCompany: (contact.value && contact.value.company) || "",
                };
              } catch (e) {
                return { ok: false, error: String((e && e.message) || e) };
              }
            },
          })
          .then((res) => {
            const r = (res && res[0] && res[0].result) || { ok: false, error: "no result" };
            sendResponse(r);
          })
          .catch((err) => {
            sendResponse({ ok: false, error: String((err && err.message) || err) });
          });
        break;
      }
      case "zp-fetch-pages": {
        // 智联翻页采集(MAIN world):SSR 首屏只 20 条,页面自身 load-more 的 XHR
        // 实测会静默挂起(风控),但同一 /c/i/search/positions 接口从页面上下文
        // 直接 POST 稳定可用(带登录 cookie)。注入主世界循环拉 pageIndex 2..N,
        // 精简 {url,title,company,salary,city}[] 回传 content script 直喂采集
        // 累积器 — 绕开 DOM 滚动与页面内部状态,职位 url 用 number 拼规范的
        // /jobdetail/{number}.htm(与 SSR positionList 同格式,去重键统一)。
        const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        if (!tabId) {
          sendResponse({ ok: false, error: "no tab" });
          break;
        }
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: "MAIN",
            func: async () => {
              try {
                const st = (window && window.__INITIAL_STATE__) || {};
                const q = st.queryParams || {};
                const kw = q.kw || "";
                const jl = q.jl || "";
                const at = (st.cookiesData || {}).at || "";
                const rt = (st.cookiesData || {}).rt || "";
                const actionid = (st.statBaseData || {}).actionid || "";
                const resumeNumber = st.resumeNumber || "";
                const pageSize = st.pageSize || 20;
                if (!kw || !at || !rt) return { ok: false, error: "missing kw/at/rt" };
                const base =
                  "https://fe-api.zhaopin.com/c/i/search/positions?at=" +
                  encodeURIComponent(at) + "&rt=" + encodeURIComponent(rt) +
                  "&platform=13&version=0.0.0";
                const metas = [];
                let count = 0;
                const MAX_PAGES = 25; // 安全上限 25*20=500,超 SCAN_MAX 由累积器截断
                for (let p = 2; p <= MAX_PAGES; p++) {
                  // 参数镜像页面自身 load-more 请求(登录态 B 分支):order=0 +
                  // sortType=DEFAULT,anonymous=0,actionid/resumeNumber 来自 SSR state。
                  const body = {
                    S_SOU_FULL_INDEX: kw,
                    S_SOU_WORK_CITY: jl,
                    order: 0,
                    actionid,
                    pageSize,
                    pageIndex: p,
                    cvNumber: resumeNumber,
                    at,
                    rt,
                    eventScenario: "pcSearchedSouSearch",
                    anonymous: 0,
                    resumeNumber,
                    clickFilterBlackCompany: false,
                    platform: 13,
                    version: "0.0.0",
                    sortType: "DEFAULT",
                  };
                  const r = await fetch(base, {
                    method: "POST",
                    credentials: "include",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body),
                  });
                  if (!r.ok) break;
                  const j = await r.json().catch(() => null);
                  if (!j || j.code !== 200 || !j.data || !Array.isArray(j.data.list)) break;
                  if (typeof j.data.count === "number" && j.data.count > 0) count = j.data.count;
                  for (const it of j.data.list) {
                    if (!it || !it.number) continue;
                    metas.push({
                      url: "https://www.zhaopin.com/jobdetail/" + it.number + ".htm",
                      title: it.name || "",
                      company: it.companyName || "",
                      salary: it.salary60 || "",
                      city: it.workCity || "",
                    });
                  }
                  if (j.data.list.length < pageSize) break; // 末页不满 = 到头
                  if (count && p * pageSize >= count) break; // 已覆盖总数
                  await new Promise((res) => setTimeout(res, 350)); // 节流降风控
                }
                return { ok: true, count, metas };
              } catch (e) {
                return { ok: false, error: String((e && e.message) || e) };
              }
            },
          })
          .then((res) => {
            const r = (res && res[0] && res[0].result) || { ok: false, error: "no result" };
            sendResponse(r);
          })
          .catch((err) => {
            sendResponse({ ok: false, error: String((err && err.message) || err) });
          });
        break;
      }
      case "scan-status": {
        // 探索页 2s 轮询驱动状态:哪些平台仍在采集(activeDrives 键,key=`source|url`,
        // 拆词时同 source 多条 → 去回 source 再返回),配合 /api/explore/scan-progress
        // 的计数条数与前端拼"已采集 N 条"进度卡(06)。
        const activeSources = [];
        for (const key of activeDrives.keys()) {
          const source = String(key).split("|")[0];
          if (source && !activeSources.includes(source)) activeSources.push(source);
        }
        sendResponse({ ok: true, scanId: typeof msg.scanId === "string" ? msg.scanId : null, active: activeSources });
        // 应答之后再探活,不阻塞前端:采集端静默死亡(反爬跳验证页 / content script 被
        // 重注入)不会发 scan-done,只能我们主动问。见 ADR-0007 E10。
        probeDeadDrives().catch(() => {});
        break;
      }
      case "scan-batch": {
        // content script 分批上报 → SW 转发 web(单 fly,不阻塞心跳 ack)。
        sendResponse({ ok: true });
        const offers = Array.isArray(msg.offers) ? msg.offers : [];
        if (offers.length) {
          // 缓冲一份给探索页收尾取回渲染结果(不含于落库,仅前端展示镜像)。
          const sid = typeof msg.scanId === "string" && msg.scanId.trim() ? msg.scanId.trim() : "?";
          if (!scanOffers.has(sid)) scanOffers.set(sid, []);
          scanOffers.get(sid).push(...offers);
          relayScanBatch(sid, offers).catch((err) =>
            console.log("[bg] scan-batch relay error:", err && err.message)
          );
        }
        break;
      }
      case "scan-offers": {
        // 探索页收尾后取回本 scanId 采集到的 offer(结果渲染用)。
        const sid = typeof msg.scanId === "string" ? msg.scanId : "";
        sendResponse({ ok: true, offers: sid ? scanOffers.get(sid) || [] : [] });
        break;
      }
      case "scan-done": {
        // 平台采集收尾:先摘掉该 tab 的登记(允许后续再驱动),再按「登记表是否摘空」
        // 判定本次扫描是否真的结束了 —— 结束就收尾(把焦点切回探索页,E9)。
        // key 是 `${source}|${url}`,故按发送者 tab 的 tabId / URL 匹配清理 —— 拆词时
        // 同 source 多条 URL 各自独立登记,不能按 source 一把清。进度由 web 侧轮询
        // whats-new 呈现(E14),无需回传;仅响 ack(先响,收尾不阻塞采集端)。
        sendResponse({ ok: true });
        const doneTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
        const doneUrl = sender && sender.tab && sender.tab.url ? sender.tab.url : null;
        // 登记里记的 scanId 优先(它就是本次驱动的那个),content 回传的 scanId 兜底。
        const endedScanId =
          endDrivesForTab(doneTabId, doneUrl) ||
          (typeof msg.scanId === "string" && msg.scanId.trim() ? msg.scanId.trim() : null);
        // 登记已被整表清过(如探索页被关时)也走一次判定:幂等会挡掉重复,exploreTabId
        // 为 null 时自然什么都不切。没有 scanId 就无从归口,交给 onRemoved 那条路径。
        if (endedScanId) {
          runWrapUp({ drives: driveSnapshots(), scanId: endedScanId, exploreTabId });
        }
        break;
      }
      default:
        // 带上 code：content script 侧要靠它识别「页面注入的是新代码、SW 还是重载前的
        // 旧代码」这种版本错配，并翻成可操作提示（detail-panel-pure.js 的
        // readerErrorText）。英文散文是通用兜底措辞，改动不该让那条提示退化。
        sendResponse({ ok: false, error: "unknown message type", code: "unknown-message-type" });
    }
  })();
  return true; // async sendResponse
});

/** Tell every supported-board tab (zhipin/liepin/zhaopin) to re-fetch evaluated + re-render. */
async function notifyContentScripts() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.id) continue;
    if (tab.url && /^https?:\/\/([^/]*\.)?(zhipin|liepin|zhaopin)\.com\//.test(tab.url)) {
      try {
        await chrome.tabs.sendMessage(tab.id, { type: "evaluated-updated" });
      } catch {
        /* tab closed or content not injected — ignore */
      }
    }
  }
}

// ---- batch evaluation streaming ------------------------------------------

/** EVAL ports attached by the popup; each receives NDJSON-derived progress. */
const evalPorts = new Set();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "eval") return;
  evalPorts.add(port);
  port.onDisconnect.addListener(() => evalPorts.delete(port));

  port.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "batch-evaluate") return;
    runBatch(msg.urls, msg.cliId, msg.model, {
      engines: msg.engines,
      accountId: msg.accountId,
    }).catch((err) => emit({ stage: "error", error: err.message }, port));
  });
});

function emit(ev, port) {
  try {
    port.postMessage(ev);
  } catch {
    /* port closed */
  }
}

function announce(ev) {
  for (const port of evalPorts) emit(ev, port);
}

// ---- 单职位评估：/api/run + /api/events（ADR-0051）---------------------
//
// 「评估本职位」以前也走批量端点（一个 URL 也吃批量编排），任务在 /jobs 里就被
// 记成「批量评估 · 1 项」。改走单任务链路后它与网页粘贴 URL 评估同形（单卡 +
// 报告跳转 + 台账步骤时间线）。事件折叠/选路这些判断全在 single-eval-pure.js，
// 此处只做 fetch 与 chrome 接线。
importScripts("single-eval-pure.js");
const SINGLE = self.__careerOpsSingleEvalPure;
if (!SINGLE) throw new Error("[bg] single-eval-pure.js 未加载:扩展文件不完整");

// 能力探测只是一次本机 GET，4s 足够；超时就当不支持（回落批量路）。
const CAPABILITY_TIMEOUT_MS = 4000;

/** 这台服务端的 /api/run 认不认 jdText？读不到就算不支持。 */
async function probeEvalRoute(base) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CAPABILITY_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/api/version`, { signal: ctrl.signal, cache: "no-store" });
    if (!res.ok) return "batch";
    return SINGLE.pickEvalRoute(await res.json());
  } catch {
    return "batch";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 单职位评估的单任务链路：POST /api/run 拿 runId → 在全 SW 共用的那条 /api/events
 * 通道上按 runId 订阅（总线多路复用，见 subscribeRunEvents）。
 *
 * 对详情页而言这与批量路无差异：收尾靠 evaluated-updated 与 3s 轮询，失败靠
 * `single-eval-error`。popup 也只认它已有的 stage 形状（事件由纯函数折叠而来）。
 */
async function runSingleViaApi({ base, url, cliId, model, accountId, jdText, company, role, appliedDate, tabId }) {
  announce({ stage: "start", total: 1, url });
  const failToTab = (message) => {
    announce({ stage: "error", error: message });
    if (tabId != null) {
      chrome.tabs.sendMessage(tabId, { type: "single-eval-error", url, error: message }).catch(() => {});
    }
  };
  // SW 保活：读流不算活动事件，空闲 30s 就被 Chrome 终止（同 runBatch 里那段教训）。
  const keepalive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
  let state = SINGLE.createRunState(url);
  let unsubscribe = null;
  try {
    // 派发只建 run 拿 runId，正常毫秒级；单给它一个超时，别让「派发卡住」长期占着
    // 同源连接。run 的事件走全 SW 共用的那条通道（不再每次评估各开一条 /api/events）。
    const res = await localFetch(`${base}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "evaluate",
        input: url,
        cliId,
        model: model || undefined,
        accountId: accountId || undefined,
        // 内联 JD/雇主名/职位标题（详情页 DOM 提取）：登录墙站靠它绕开服务端抓取；
        // role 只用于任务卡标题，老服务不认这个字段也无碍。
        jdText: jdText || undefined,
        company: company || undefined,
        role: role || undefined,
        appliedAt: appliedDate || undefined,
      }),
      timeoutMs: 30000,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j || !j.runId) throw new Error((j && j.error) || `评估接口返回 ${res.status}`);
    const runId = j.runId;
    // 先订阅再等：subscribe 会把「POST 返回到订阅之间」已到达的帧回放出来
    // （总线按 runId 缓冲），所以不存在丢首帧的窗口。
    const finished = new Promise((resolve, reject) => {
      unsubscribe = subscribeRunEvents(base, runId, (frame) => {
        // 通道级故障（重连耗尽）：评估本身可能还在后台跑，但要先告诉页面。
        if (frame && frame.error) {
          reject(new Error(frame.error));
          return;
        }
        if (!frame || !frame.ev) return;
        const step = SINGLE.consumeRunEvent(state, frame.ev);
        state = step.state;
        for (const ev of step.events) announce(ev);
        if (state.finished) resolve();
      });
    });
    await finished;
    await loadEvaluated(base);
    await notifyContentScripts();
    // 评估结束：服务必然在线，强制刷新徽章（绕过节流，纠正评估期间的任何陈旧态）。
    await updateBadge(true).catch(() => {});
  } catch (err) {
    if (!state.finished) failToTab(err instanceof Error ? err.message : String(err));
  } finally {
    // 只退订自己这一路 —— 共享通道要保持（其他评估还在用它）。
    if (unsubscribe) unsubscribe();
    clearInterval(keepalive);
  }
}

/** Stream /api/batch-evaluate NDJSON to the popup, then refresh the map. */
async function runBatch(urls, cliId, model, opts) {
  if (!Array.isArray(urls) || urls.length === 0) {
    announce({ stage: "error", error: "没有可评估的职位" });
    return;
  }
  const base = `http://127.0.0.1:${await ensureLivePort()}`;

  const cfg = await resolveEvalConfig(base);
  // 弹窗批量菜单可以直接带多工具列表（engines）；旧调用只带单个 cliId/model 时仍走
  // resolveDispatchEngine 折算，行为不变。显式换工具时不继承配置页的 model。
  const rawEngines = opts && Array.isArray(opts.engines) ? opts.engines : [];
  let body;
  if (rawEngines.length > 0) {
    const engines = rawEngines
      .map((e) => EVAL_MENU.resolveDispatchEngine({
        cfgCliId: "",
        cfgModel: "",
        cliId: e && e.cliId,
        model: e && e.model,
        accountId: e && e.accountId,
      }))
      .filter((e) => e.cliId);
    body = { urls, engines };
  } else {
    const engine = EVAL_MENU.resolveDispatchEngine({
      cfgCliId: cfg.cliId,
      cfgModel: cfg.model,
      cliId,
      model,
      accountId: opts && opts.accountId,
    });
    body = { urls, cliId: engine.cliId, model: engine.model };
    if (engine.accountId) body.accountId = engine.accountId;
  }
  // 内联 JD/雇主名(仅详情页单评估场景;多 URL 批评估不带)。
  if (opts && opts.jdText) body.jdText = opts.jdText;
  if (opts && opts.company) body.company = opts.company;

  announce({ stage: "start", total: urls.length });
  // SW 保活:评估常跑 20-40s+,而 SW 空闲 30s 就会被 Chrome 终止 —— 正在读取的
  // 流式响应不算活动事件,SW 一死此 fetch 连接被切断,服务端 ReadableStream.cancel()
  // 触发 → worker 被 SIGTERM → 评估中断,且 evaluated-updated 永不送达 → 按钮卡
  // "评估中"。每 20s 调一次平台 API 制造真实活动事件,把 SW 保活到流读完。
  const keepalive = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, 20000);
  try {
    // 批量 NDJSON 是另一条长连接（时长由评估本身决定），同样计入在飞数：
    // 它和共享事件通道各占一条，同源池 6 条里这两条是长期住户。
    enterLocal();
    const res = await fetch(`${base}/api/batch-evaluate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) {
      let reason = `评估接口返回 ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error) reason = j.error;
      } catch {
        /* non-json fallback */
      }
      throw new Error(reason);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let doneEv = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        // map web event → popup-progress shape
        if (ev.type === "status") announce({ stage: "status", text: ev.label });
        else if (ev.type === "text") announce({ stage: "text", text: ev.text });
        else if (ev.type === "keepalive") continue;
        else if (ev.type === "item")
          announce({ stage: "item", url: ev.url, ok: !!ev.ok, score: ev.score ?? null });
        else if (ev.type === "done") doneEv = { ok: ev.ok, failed: ev.failed };
        else if (ev.type === "error") announce({ stage: "error", error: ev.msg });
      }
    }
    announce({ stage: "done", ok: doneEv ? doneEv.ok : 0, failed: doneEv ? doneEv.failed : 0 });

    // Freshly evaluated → reload map and refresh badges on every zhipin tab.
    await loadEvaluated(base);
    await notifyContentScripts();
    // 评估结束：服务必然在线，强制刷新徽章（绕过节流，纠正评估期间的任何陈旧态）。
    await updateBadge(true).catch(() => {});
  } finally {
    clearInterval(keepalive);
    exitLocal();
  }
}

