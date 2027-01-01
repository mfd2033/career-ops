// 就地评估 — 站点无关核心 content script.
//
// 与原 BOSS 单文件 content.js 的差异：站点相关部分（选择器、JD 提取、右栏
// 面板按钮）移入 site-boss.js / site-liepin.js，通过 site 适配对象注入。
// 本文件只承载站点无关逻辑：归一 URL、徽章/浮窗注入、评估/快评消息、
// MutationObserver、diag。每站入口文件（site-*.js）末尾调用
// window.__careerExtCore.init(site) 启动。
//
// 职责边界：
//   • core 不出现任何站点专属选择器字符串（一律走 site.*）；
//   • site 不复制状态机（evaluated/quickMap/selection/detail flags 全在 core）。

(function () {
  "use strict";

  // ---- site 适配对象（由 site-*.js 注入，init 前即就位） -------------------
  let site = null;
  // scan-pure.js 的纯逻辑层(先于本文件加载,window.__careerScanPure)。node 无此
  // 上下文;scan mode 全部走 SCAN.* 守卫,缺失即静默不提供采集。
  let SCAN = null;
  // detail-panel-pure.js 的纯逻辑层（同样先于本文件加载）：详情页浮窗「显示什么」
  // 的全景判断在那边，core 只做 DOM 胶水。缺失时浮窗静默不提供。
  let PANEL = null;
  // card-status-pure.js 的纯逻辑层（同样先于本文件加载）：列表卡「状态胶囊 + 分数
  // 胶囊 + 临时态」的组合规则在那边。缺失时不画胶囊（按钮照常可用）。
  let CHIPS = null;
  // eval-menu-pure.js 的纯逻辑层（先于本文件加载）：评估工具菜单的拆分/可选判断
  // 与 web 端同口径；缺失时菜单仍能打开，但只显示当前设置。
  let EVAL_MENU = null;
  // apply-bulk-pure.js（仅 51job 入口加载）：投递记录页「全部评估（自动翻页）」纯逻辑。
  let APPLY_BULK = null;

  // The evaluated map lives in the background; this mirrors it locally on refresh.
  let evaluated = {}; // normalizedUrl → { score, reportNum, status, checkupStar }
  let quickMap = {}; // normalizedUrl → { score, grade, reason } (快评持久化徽章)
  let inited = false;

  // 服务端此刻在跑 / 在排队的评估（/api/active-runs），按归一 URL 索引：
  // normalizedUrl → { status: "running"|"queued", runId, position? }。
  // 卡片据此显示临时态胶囊「评估中 / 排队中」，点开跳 web 端工作器任务页。
  let activeRunsByKey = {};
  let activeRunsPollTimer = null;
  const ACTIVE_RUNS_POLL_MS = 3000;
  // 快照时间戳：收尾轮询靠「该 URL 还在池里」续期，只认足够新的快照 —— 否则
  // 页面不再刷新快照（SPA 导航走、卡片消失）时，一条陈旧的 queued 会让轮询永远
  // 续期下去。超过 30s 未刷新即视同「不知道」，退回按次数计上限。
  const ACTIVE_RUNS_STALE_MS = 30000;
  let activeRunsAt = 0;

  // Canonical posting-URL key — mirrors web/src/lib/core/url-key.mjs `normalizeUrl`
  // (the same key that /api/report-status uses) so a badge matches an evaluation.
  // 全局跟踪参数（与站点无关）+ site.extraTrackingParams（站点专属）合并。
  const GLOBAL_TRACKING_PARAMS = [
    /^utm_/i, /^gh_src$/i, /^fbclid$/i, /^gclid$/i,
    /^mc_cid$/i, /^mc_eid$/i, /^igshid$/i, /^_hsenc$/i, /^_hsmi$/i, /^trk$/i, /^trackingid$/i,
  ];
  function normalizeUrl(raw) {
    if (typeof raw !== "string") return "";
    const s = raw.trim();
    if (!s) return "";
    let u;
    try {
      u = new URL(s);
    } catch {
      return "";
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.protocol = "https:";
    u.hostname = u.hostname.toLowerCase();
    u.hash = "";
    const tracking = GLOBAL_TRACKING_PARAMS.concat(site && Array.isArray(site.extraTrackingParams) ? site.extraTrackingParams : []);
    const keep = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (!tracking.some((re) => re.test(k))) keep.push([k, v]);
    }
    keep.sort((x, y) => (x[0] !== y[0] ? (x[0] < y[0] ? -1 : 1) : (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0)));
    u.search = "";
    for (const [k, v] of keep) u.searchParams.append(k, v);
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
    return u.toString();
  }

  // ---- 共享状态 ------------------------------------------------------------
  const selectedKeys = new Set();
  let detailEvaluating = false;
  let quickEvaluating = false;
  let resolvedOnce = false;
  // 评估收尾轮询状态:正在评估的职位 URL(detail 按钮或 BOSS 列表右栏按钮共用),
  // 评估发起时登记、收尾时清除。驱动收尾的是轮询而非消息 —— evaluated-updated
  // 依赖 background SW 存活,SW 空闲 30s 被 Chrome 终止后消息永不送达,按钮就卡
  // "评估中";轮询每 3s 拉一次评估地图(get-evaluated 消息会唤醒 SW),命中即收尾。
  let evalPollUrl = null;
  let evalPollTimer = null;

  // ---- 扩展上下文失效保护 ----------------------------------------------------
  // 扩展重载(chrome://extensions 刷新)后,旧页面里已注入的 content script 上下文
  // 立即失效:任何 chrome.runtime 调用都会抛 "Extension context invalidated"。
  // 统一经 sendMsg 发送;一旦捕获失效,停掉所有定时器/observer 静默退出 —— 页面
  // 刷新后新实例重新注入,不再有 uncaught error 刷屏扩展管理页。
  let invalidated = false;
  let observer = null; // boot 时赋值,teardown 需要 disconnect
  const timers = new Set(); // 受管定时器 id,teardown 统一清理
  function trackTimer(t) {
    if (t != null) timers.add(t);
    return t;
  }
  function teardown() {
    invalidated = true;
    for (const t of timers) clearInterval(t);
    timers.clear();
    if (observer) {
      try {
        observer.disconnect();
      } catch {
        /* ignore */
      }
    }
    purgeInjectedUi();
  }

  // 孤儿清理：扩展重载后本上下文已死，注入的 UI 不再有任何事件通道——留在页面上
  // 只会展示冻结的过期状态（2026-11-10 猎聘页实测：评估任务早已完成，胶囊永远停在
  // 「评估中 / 排队中」，刷新页面才恢复）。统一摘除：每卡操作区/悬浮徽章/勾选框按
  // data 属性与 title 前缀定位，浮窗/阅读弹窗/错误框等固定 UI 一律挂 career-ext-
  // id 前缀（见各段定义处），按前缀一把抓。瞬时 toast 不在清单（自清理，留着把
  // 「请刷新」说完）。本函数是 DOM 胶水且 content script 无法在 node 导入，无可
  // 单测的缝——靠 lint + 现有纯层单测兜回归。
  function purgeInjectedUi() {
    try {
      showToast("职位评估插件已重载，请刷新本页");
    } catch {
      /* ignore */
    }
    try {
      document
        .querySelectorAll(
          '[data-career-actions], [data-career-msg], [data-career-msg-bulk], [data-career-apply-bulk], span[data-career-badge], input[type="checkbox"][title^="选择"], [id^="career-ext-"]',
        )
        .forEach((el) => el.remove());
    } catch {
      /* 上下文已死，尽力而为 */
    }
  }
  function sendMsg(msg, cb) {
    if (invalidated) return;
    try {
      chrome.runtime.sendMessage(msg, cb);
    } catch {
      teardown();
    }
  }

  // ---- DOM 工具 ------------------------------------------------------------

  function showToast(text, isError, tone) {
    // 错误一律改走持久错误框：自动消失的气泡来不及看清/复制错误信息，且停留到
    // 用户手动关闭是明确要求。成功提示保留 2.6s 自动消失的轻量气泡；tone=warn
    // 用中性灰（职位已下线这类「做不了但不算故障」的提示，不用成功绿也不弹红框）。
    if (isError) {
      showErrorBox(text);
      return;
    }
    const t = document.createElement("div");
    t.textContent = text;
    t.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;" +
      "padding:10px 14px;border-radius:8px;color:#fff;font-size:13px;" +
      `background:${tone === "warn" ? "#4b5563" : "#00c68d"};box-shadow:0 4px 12px rgba(0,0,0,.3);` +
      "font-family:system-ui,sans-serif;";
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2600);
  }

  /** 职位已下线/已删除时的统一轻提示（不弹持久错误框）。 */
  function showOfflineToast() {
    showToast("职位已下线，无法评估", false, "warn");
  }

  const ERR_BOX_ID = "career-ext-error-box";
  // 持久错误框（非气泡）：气泡自动消失太快，来不及复制错误信息。此框带「复制」
  // 和「关闭」，停留到用户处理完，可选中文本。title 用于区分出错场景。
  function showErrorBox(text, title = "操作出错") {
    let box = document.getElementById(ERR_BOX_ID);
    if (box) box.remove();
    box = document.createElement("div");
    box.id = ERR_BOX_ID;
    box.style.cssText =
      // 右下角：与用户习惯一致。成功 toast 也在此处，但二者同时出现的概率低，
      // 且错误框 z-index 更高、持续存在，覆盖瞬间可接受。
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:420px;" +
      "background:#d93026;color:#fff;border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.35);" +
      "font-family:system-ui,sans-serif;font-size:12px;padding:10px 12px;line-height:1.5;";
    const label = document.createElement("div");
    label.textContent = `${title}（点击复制）`;
    label.style.cssText = "font-weight:700;margin-bottom:6px;font-size:11px;opacity:.9;";
    const pre = document.createElement("pre");
    pre.textContent = text;
    pre.style.cssText =
      "margin:0;white-space:pre-wrap;word-break:break-all;max-height:180px;overflow:auto;" +
      "user-select:text;background:rgba(0,0,0,.25);border-radius:6px;padding:8px;";
    const btnRow = document.createElement("div");
    btnRow.style.cssText = "margin-top:8px;display:flex;gap:8px;justify-content:flex-end;";
    const copyBtn = document.createElement("button");
    copyBtn.textContent = "复制";
    const closeBtn = document.createElement("button");
    closeBtn.textContent = "关闭";
    for (const b of [copyBtn, closeBtn]) {
      b.style.cssText =
        "border:none;border-radius:6px;padding:5px 12px;font-size:12px;cursor:pointer;" +
        "font-family:system-ui,sans-serif;background:#fff;color:#d93026;font-weight:600;";
    }
    copyBtn.addEventListener("click", () => {
      navigator.clipboard.writeText(text).then(() => {
        copyBtn.textContent = "已复制";
        setTimeout(() => (copyBtn.textContent = "复制"), 900);
      });
    });
    closeBtn.addEventListener("click", () => box.remove());
    btnRow.appendChild(copyBtn);
    btnRow.appendChild(closeBtn);
    box.appendChild(label);
    box.appendChild(pre);
    box.appendChild(btnRow);
    document.body.appendChild(box);
  }

  /** 快评错误沿用独立标题，便于与「评估」等其他操作的错误区分。 */
  function showQuickError(text) {
    showErrorBox(text, "快评出错");
  }

  /** 站点抓详情页发现职位已下线/已删除（site.fetchCardJd 抛 code=job-offline）。 */
  function isJobOfflineError(err) {
    return !!(err && err.code === "job-offline");
  }

  /** 抓 JD 时才发现职位下线：记进离线表并重绘列表行，让该行直接显示「职位已下线」。 */
  function markMsgOfflineByUrl(url) {
    const urlKey = normalizeUrl(url || "");
    if (!urlKey) return;
    msgLiveness.set(urlKey, { at: Date.now(), offline: true });
    if (!invalidated) renderMsgList();
  }

  /** 创建统一风格按钮（site 文件组装右栏面板按钮时复用）。 */
  function makeButton({ id, text, css }) {
    const b = document.createElement("button");
    if (id) b.id = id;
    b.textContent = text;
    b.style.cssText = css;
    return b;
  }

  // ---- 评估工具菜单（▾，与 web 端同交互）-------------------------------------
  //
  // 主按钮保持一键直达（走配置页「当前使用」）；这里只负责可选切换：打开时向
  // background 取当前引擎、已安装工具、CodeBuddy 账号与上次选择记忆（get-eval-tools）。
  // 单选（single）与批量（batch）共用一张浮层：
  //   • single：点选工具后展开该工具的模型下拉与（CodeBuddy）账号下拉，点底部按钮派发；
  //   • batch：可多选工具，逐工具选模型 / 账号，按顺序轮流平均分配（同 web 全部重试）。
  // 上次选择写回服务端 (~/.career-ops-web/config.json)，Web 与扩展共用；只影响菜单默认带出，
  // 不改配置页「当前使用」。浮层用 Shadow DOM 隔离招聘站样式，挂 document.body。
  const EVAL_MENU_HOST_ID = "career-ext-eval-menu-host";
  const CHEVRON_SVG =
    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  let evalMenuHost = null;
  let evalMenuRoot = null;
  let evalMenuAnchor = null;
  let evalMenuOnPick = null;
  let evalMenuState = { status: "idle" };
  let evalMenuReq = 0;
  let evalMenuListeners = false;
  let evalMenuMode = "single"; // "single" | "batch"
  let evalMenuSingleTool = "";
  let evalMenuChecked = [];
  let evalMenuModels = {};
  let evalMenuAccounts = {};

  const EVAL_MENU_CSS = [
    ".wrap{position:fixed;z-index:2147483647;width:min(340px,calc(100vw - 24px))}",
    ".menu{background:#fff;border:1px solid hsl(40 9% 86%);border-radius:14px;padding:12px;",
    "box-shadow:0 18px 44px rgba(0,0,0,.2);color:hsl(30 10% 11%);font-size:12.5px;line-height:1.45;",
    'font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;text-align:left}',
    ".title{font-size:13px;font-weight:600;margin:0}",
    ".sub{margin:2px 0 0;font-size:11px;color:hsl(35 7% 42%)}",
    ".sub strong{font-weight:500;color:hsl(35 9% 34%)}",
    ".list{display:grid;gap:4px;margin-top:10px}",
    ".row{border:1px solid transparent;border-radius:12px}",
    ".row.sel{border-color:hsl(26 73% 51% / .3);background:hsl(26 73% 51% / .07)}",
    ".item{display:flex;align-items:center;gap:10px;width:100%;padding:8px 10px;border-radius:12px;",
    "border:1px solid transparent;background:none;text-align:left;cursor:pointer;font:inherit;color:inherit}",
    ".item:hover{background:#efeeea}",
    ".row.sel .item:hover{background:none}",
    ".item[disabled]{opacity:.55;cursor:not-allowed}",
    ".item[disabled]:hover{background:none}",
    ".radio{width:16px;height:16px;border-radius:50%;border:1.5px solid hsl(40 9% 86%);background:#fff;flex:none;",
    "display:inline-flex;align-items:center;justify-content:center}",
    ".row.sel .radio{border-color:hsl(26 73% 51%)}",
    ".row.sel .radio:after{content:'';width:8px;height:8px;border-radius:50%;background:hsl(26 73% 51%)}",
    ".check{width:16px;height:16px;border-radius:4px;border:1.5px solid hsl(40 9% 86%);background:#fff;flex:none;",
    "display:inline-flex;align-items:center;justify-content:center;color:hsl(24 30% 12%)}",
    ".row.sel .check{border-color:hsl(26 73% 51%);background:hsl(26 73% 51%)}",
    ".check svg{width:11px;height:11px;display:none}",
    ".row.sel .check svg{display:block}",
    ".dot{width:8px;height:8px;border-radius:50%;background:hsl(40 9% 86%);flex:none}",
    ".body{min-width:0;flex:1}",
    ".name{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;font-size:12.5px;font-weight:500}",
    ".ver{font-family:ui-monospace,Consolas,monospace;font-size:10px;font-weight:400;color:hsl(35 7% 42%)}",
    ".desc{display:block;margin-top:2px;font-size:10.5px;color:hsl(35 7% 42%)}",
    ".badge{flex:none;border-radius:6px;padding:2px 6px;font-size:10px;font-weight:500}",
    ".badge.current{background:hsl(26 73% 51% / .12);color:hsl(26 80% 36%)}",
    ".badge.remembered{background:#efeeea;color:hsl(35 9% 34%)}",
    ".badge.unusable{border:1px solid hsl(40 9% 86%);color:hsl(35 7% 42%)}",
    ".extra{display:flex;flex-direction:column;gap:6px;padding:0 10px 10px 36px}",
    ".fl{display:flex;align-items:center;gap:8px}",
    ".fl label{flex:none;width:30px;font-size:10.5px;color:hsl(35 7% 42%)}",
    ".fl select{flex:1;min-width:0;height:28px;border:1px solid hsl(40 9% 86%);border-radius:8px;background:#fff;",
    "font:inherit;font-size:11px;padding:0 8px;color:hsl(30 10% 11%)}",
    ".fl .empty{font-size:10.5px;color:hsl(35 7% 42%)}",
    ".applybtn{margin-top:10px;width:100%;height:34px;border:0;border-radius:8px;background:hsl(26 73% 51%);",
    "color:hsl(24 30% 12%);font:inherit;font-size:12px;font-weight:600;cursor:pointer}",
    ".applybtn[disabled]{opacity:.5;cursor:not-allowed}",
    ".note{margin:10px 0 0;padding-top:10px;border-top:1px solid hsl(40 9% 86%);font-size:10.5px;",
    "line-height:1.6;color:hsl(35 7% 42%)}",
    ".foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}",
    ".link{font-size:11px;color:hsl(26 80% 36%);background:none;border:0;padding:0;cursor:pointer;font-family:inherit}",
    ".link:hover{text-decoration:underline}",
    ".hint{font-size:10.5px;color:hsl(35 7% 42%)}",
    ".skel{display:flex;align-items:center;gap:10px;padding:9px 10px}",
    ".skel i{display:block;height:10px;border-radius:4px;background:#efeeea}",
    ".alert{margin-top:10px;padding:9px 10px;border-radius:12px;border:1px solid rgba(245,158,11,.45);",
    "background:rgba(245,158,11,.1);font-size:11px;color:#92400e}",
  ].join("");

  function evalMenuEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function evalMenuFmtVersion(version) {
    if (!version) return "";
    return /^v/i.test(version) ? version : `v${version}`;
  }

  function ensureEvalMenuHost() {
    if (evalMenuHost && document.body && document.body.contains(evalMenuHost)) return;
    evalMenuHost = document.createElement("div");
    evalMenuHost.id = EVAL_MENU_HOST_ID;
    evalMenuHost.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;";
    const shadow = evalMenuHost.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = EVAL_MENU_CSS;
    shadow.appendChild(style);
    const wrap = document.createElement("div");
    wrap.className = "wrap";
    wrap.style.visibility = "hidden";
    shadow.appendChild(wrap);
    evalMenuRoot = wrap;
    (document.body || document.documentElement).appendChild(evalMenuHost);
  }

  function onEvalMenuDocDown(e) {
    const target = e.target;
    if (evalMenuHost && (target === evalMenuHost || (evalMenuHost.shadowRoot && evalMenuHost.shadowRoot.contains(target)))) return;
    if (evalMenuAnchor && (evalMenuAnchor === target || evalMenuAnchor.contains(target))) return;
    closeEvalMenu();
  }

  function onEvalMenuKey(e) {
    if (e.key !== "Escape") return;
    const anchor = evalMenuAnchor;
    closeEvalMenu();
    if (anchor && typeof anchor.focus === "function") anchor.focus();
  }

  function onEvalMenuScroll(e) {
    const target = e.target;
    if (evalMenuHost && evalMenuHost.shadowRoot && target && evalMenuHost.shadowRoot.contains(target)) return;
    closeEvalMenu();
  }

  function closeEvalMenu() {
    evalMenuReq += 1;
    evalMenuAnchor = null;
    evalMenuOnPick = null;
    evalMenuState = { status: "idle" };
    evalMenuMode = "single";
    evalMenuSingleTool = "";
    evalMenuChecked = [];
    evalMenuModels = {};
    evalMenuAccounts = {};
    if (evalMenuRoot) {
      evalMenuRoot.style.visibility = "hidden";
      evalMenuRoot.textContent = "";
    }
    if (evalMenuListeners) {
      evalMenuListeners = false;
      document.removeEventListener("mousedown", onEvalMenuDocDown, true);
      window.removeEventListener("keydown", onEvalMenuKey, true);
      window.removeEventListener("scroll", onEvalMenuScroll, true);
      window.removeEventListener("resize", closeEvalMenu);
    }
  }

  function positionEvalMenu() {
    if (!evalMenuAnchor || !evalMenuRoot) return;
    if (!evalMenuRoot.firstElementChild) return;
    const rect = evalMenuAnchor.getBoundingClientRect();
    const width = evalMenuRoot.offsetWidth || 340;
    const height = evalMenuRoot.offsetHeight || 0;
    let left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    let top = rect.bottom + 8;
    if (height && top + height > window.innerHeight - 12) top = Math.max(12, rect.top - height - 8);
    evalMenuRoot.style.left = `${left}px`;
    evalMenuRoot.style.top = `${top}px`;
    evalMenuRoot.style.visibility = "visible";
  }

  function openConfigPage() {
    sendMsg({ type: "open-config" }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        showToast((res && res.error) || "配置页打不开：本地 web 服务可能未运行", true);
      }
    });
  }

  /** 记住本次选择：写服务端共用记忆（Web 与扩展共用），失败不影响本次派发。 */
  function rememberEvalChoice(patch) {
    if (!patch) return;
    sendMsg({ type: "remember-eval-memory", memory: patch }, () => {});
  }

  function finishEvalMenuPick(value, patch) {
    const fn = evalMenuOnPick;
    rememberEvalChoice(patch);
    closeEvalMenu();
    if (fn) fn(value);
  }

  function loadEvalTools() {
    if (!evalMenuAnchor) return;
    const req = ++evalMenuReq;
    evalMenuState = { status: "loading" };
    renderEvalMenu();
    positionEvalMenu();
    sendMsg({ type: "get-eval-tools" }, (res) => {
      if (req !== evalMenuReq || !evalMenuAnchor) return;
      evalMenuState = chrome.runtime.lastError || !res || !res.ok ? { status: "error" } : { status: "ready", data: res };
      renderEvalMenu();
      positionEvalMenu();
    });
  }

  function openEvalMenu(anchor, onPick, opts) {
    if (!anchor) return;
    if (evalMenuAnchor === anchor) {
      closeEvalMenu();
      return;
    }
    ensureEvalMenuHost();
    closeEvalMenu();
    evalMenuAnchor = anchor;
    evalMenuOnPick = onPick;
    evalMenuMode = opts && opts.mode === "batch" ? "batch" : "single";
    if (!evalMenuListeners) {
      evalMenuListeners = true;
      document.addEventListener("mousedown", onEvalMenuDocDown, true);
      window.addEventListener("keydown", onEvalMenuKey, true);
      window.addEventListener("scroll", onEvalMenuScroll, true);
      window.addEventListener("resize", closeEvalMenu);
    }
    loadEvalTools();
  }

  function evalMenuMemoryOf(data) {
    return EVAL_MENU && EVAL_MENU.cleanMemory
      ? EVAL_MENU.cleanMemory(data && data.evalMemory)
      : { models: {} };
  }

  /** 取某引擎的账号列表与当前账号：优先 engineAccounts，旧响应回落到 CodeBuddy 旧字段。 */
  function evalMenuEngineAccounts(data, cliId) {
    const byCli = data && data.engineAccounts && typeof data.engineAccounts === "object" ? data.engineAccounts : null;
    const entry = byCli && byCli[cliId] ? byCli[cliId] : null;
    if (entry && Array.isArray(entry.accounts)) {
      return {
        accounts: entry.accounts,
        activeAccountId: entry.activeAccountId || (cliId === "codearts" ? "env" : "default"),
      };
    }
    if (cliId === "codebuddy") {
      return {
        accounts: Array.isArray(data && data.accounts) ? data.accounts : [],
        activeAccountId: (data && data.activeAccountId) || "default",
      };
    }
    return { accounts: [], activeAccountId: cliId === "codearts" ? "env" : "default" };
  }

  function evalMenuAccountLabel(cliId, account) {
    if (cliId === "codearts") {
      const base = account.isDefault ? "本机环境变量" : account.alias || account.id || "";
      return account.userName ? `${base} · ${account.userName}` : base;
    }
    if (cliId === "qwenwork") {
      const base = account.isDefault ? "默认账号" : account.alias || account.id || "";
      const who = account.name || account.username || "";
      return who ? `${base} · ${who}` : base;
    }
    if (cliId === "loomy") {
      // Loomy 账号取密钥库里的名称与打码手机号（接口不回传会话）。
      const base = account.alias || account.id || "";
      return account.accountLabel ? `${base} · ${account.accountLabel}` : base;
    }
    const base = account.isDefault ? "默认账号" : account.alias || account.id || "";
    return account.nickname ? `${base} · ${account.nickname}` : base;
  }

  function evalMenuActiveAccountLabel(cliId, accounts, activeAccountId) {
    const hit = accounts.find((a) => a && a.id === activeAccountId);
    if (hit) return evalMenuAccountLabel(cliId, hit);
    return cliId === "codearts" ? "本机环境变量" : "默认账号";
  }

  /** 账号下拉显示条件：CodeBuddy 有账号就显示；CodeArts / 千问办公 / Loomy 至少两个账号才显示。 */
  function evalMenuShowAccountPicker(cliId, accounts) {
    if (cliId === "codebuddy") return accounts.length > 0;
    if (cliId === "codearts" || cliId === "qwenwork" || cliId === "loomy") return accounts.length > 1;
    return false;
  }

  function evalMenuAccountNotReady(cliId, account) {
    return cliId === "codearts" ? account.hasCredentials === false : account.hasAuth === false;
  }

  function evalMenuRememberedAccountId(cliId, accounts, memory) {
    const key = EVAL_MENU ? EVAL_MENU.accountMemoryKey(cliId) : "";
    const id = key && memory ? memory[key] : "";
    return EVAL_MENU ? EVAL_MENU.resolveRememberedAccount(accounts, id) : "";
  }

  /** 建一行下拉（模型 / 账号）：label + select；options 为 {value,label}。 */
  function evalMenuSelectRow(labelText, options, value, onChange) {
    const line = evalMenuEl("div", "fl");
    line.appendChild(evalMenuEl("label", null, labelText));
    const sel = document.createElement("select");
    options.forEach((opt) => {
      const o = document.createElement("option");
      o.value = opt.value;
      o.textContent = opt.label;
      sel.appendChild(o);
    });
    sel.value = value;
    sel.addEventListener("change", () => onChange(sel.value));
    line.appendChild(sel);
    return line;
  }

  function evalMenuModelRow(cli, isCurrent, curModel, memory) {
    const choices = EVAL_MENU
      ? EVAL_MENU.modelSelectChoices(cli, isCurrent, curModel)
      : [];
    if (!choices.length) {
      const line = evalMenuEl("div", "fl");
      line.appendChild(evalMenuEl("label", null, "模型"));
      line.appendChild(evalMenuEl("span", "empty", "没有可选模型"));
      return line;
    }
    const remembered = EVAL_MENU
      ? EVAL_MENU.resolveRememberedModel(cli, isCurrent, curModel, memory.models && memory.models[cli.id])
      : isCurrent
        ? curModel || ""
        : "";
    const value = Object.prototype.hasOwnProperty.call(evalMenuModels, cli.id) ? evalMenuModels[cli.id] : remembered;
    const options = choices.map((o) => ({
      value: o.id,
      label:
        o.labelKind === "keep"
          ? o.model
            ? `已保存模型：${o.model}`
            : "沿用已保存设置"
          : o.labelKind === "default"
            ? `默认模型（${o.model || "自动"}）`
            : o.label,
    }));
    return evalMenuSelectRow("模型", options, value, (next) => {
      evalMenuModels[cli.id] = next;
      renderEvalMenu();
      positionEvalMenu();
    });
  }

  function evalMenuAccountRow(cli, data, memory) {
    const { accounts, activeAccountId } = evalMenuEngineAccounts(data, cli.id);
    if (!evalMenuShowAccountPicker(cli.id, accounts)) return null;
    const remembered = evalMenuRememberedAccountId(cli.id, accounts, memory);
    const value = Object.prototype.hasOwnProperty.call(evalMenuAccounts, cli.id)
      ? evalMenuAccounts[cli.id]
      : remembered;
    const notReadyText = cli.id === "codearts" ? " · 未配置" : " · 未登录";
    const options = [
      {
        value: "",
        label: `跟随当前账号（${evalMenuActiveAccountLabel(cli.id, accounts, activeAccountId)}）`,
      },
      ...accounts.map((a) => ({
        value: a.id,
        label: `${evalMenuAccountLabel(cli.id, a)}${evalMenuAccountNotReady(cli.id, a) ? notReadyText : ""}`,
      })),
    ];
    return evalMenuSelectRow("账号", options, value, (next) => {
      evalMenuAccounts[cli.id] = next;
      renderEvalMenu();
      positionEvalMenu();
    });
  }

  function evalMenuRowsOf(data) {
    const cur = (data && data.current) || {};
    const split = EVAL_MENU ? EVAL_MENU.splitInstalledTools(data.clis, cur.cliId) : { current: null, others: [] };
    // 行顺序与 web 菜单同口径：配了自定义顺序按配置页顺序排，当前设置只打标不置顶。
    const rows = EVAL_MENU
      ? EVAL_MENU.evalMenuRows(data.clis, cur.cliId, data.toolOrder)
      : [
          ...(cur.cliId ? [{ cli: split.current || { id: cur.cliId }, isCurrent: true }] : []),
          ...(split.others || []).map((cli) => ({ cli, isCurrent: false })),
        ];
    return { cur, split, rows };
  }

  function evalMenuCanPick(row) {
    return row.isCurrent || (EVAL_MENU ? EVAL_MENU.isSelectableTool(row.cli) : true);
  }

  function evalMenuInitialSingleTool(rows, memory) {
    const remembered =
      memory.cliId && rows.some((r) => r.cli.id === memory.cliId && evalMenuCanPick(r)) ? memory.cliId : "";
    if (remembered) return remembered;
    const current = rows.find((r) => r.isCurrent);
    if (current) return current.cli.id;
    const first = rows.find(evalMenuCanPick);
    return first ? first.cli.id : "";
  }

  function evalMenuBadges(row, memory, selectable) {
    const out = [];
    if (row.isCurrent) out.push(evalMenuEl("span", "badge current", "当前设置"));
    if (memory.cliId === row.cli.id && !row.isCurrent) {
      out.push(evalMenuEl("span", "badge remembered", "上次选择"));
    }
    if (!selectable) out.push(evalMenuEl("span", "badge unusable", "不可用"));
    return out;
  }

  function renderEvalSingleMenu(menu, data, memory) {
    const { cur, rows } = evalMenuRowsOf(data);
    if (!evalMenuSingleTool || !rows.some((r) => r.cli.id === evalMenuSingleTool && evalMenuCanPick(r))) {
      evalMenuSingleTool = evalMenuInitialSingleTool(rows, memory);
    }
    const activeTool = evalMenuSingleTool;
    const list = evalMenuEl("div", "list");
    let activeRow = null;
    rows.forEach((row) => {
      const cli = row.cli;
      const isCurrent = row.isCurrent;
      const selectable = evalMenuCanPick(row);
      const selected = selectable && cli.id === activeTool;
      if (selected) activeRow = row;
      const wrap = evalMenuEl("div", "row" + (selected ? " sel" : ""));
      const btn = evalMenuEl("button", "item");
      btn.type = "button";
      btn.setAttribute("role", "menuitemradio");
      btn.setAttribute("aria-checked", selected ? "true" : "false");
      if (!selectable) {
        btn.disabled = true;
        btn.setAttribute("aria-disabled", "true");
      }
      btn.appendChild(evalMenuEl("span", "radio"));
      const body = evalMenuEl("span", "body");
      const name = evalMenuEl("span", "name");
      name.appendChild(document.createTextNode(cli.name || cli.id));
      if (cli.version) name.appendChild(evalMenuEl("span", "ver", evalMenuFmtVersion(cli.version)));
      body.appendChild(name);
      body.appendChild(
        evalMenuEl(
          "span",
          "desc",
          isCurrent
            ? cur.model
              ? `已保存模型：${cur.model}`
              : "沿用已保存设置"
            : selectable
              ? "默认模型"
              : "暂时不可用",
        ),
      );
      btn.appendChild(body);
      evalMenuBadges(row, memory, selectable).forEach((b) => btn.appendChild(b));
      if (selectable) {
        btn.addEventListener("click", () => {
          evalMenuSingleTool = cli.id;
          renderEvalMenu();
          positionEvalMenu();
        });
      }
      wrap.appendChild(btn);
      if (selected) {
        const extra = evalMenuEl("div", "extra");
        extra.appendChild(evalMenuModelRow(cli, isCurrent, cur.model, memory));
        const accRow = evalMenuAccountRow(cli, data, memory);
        if (accRow) extra.appendChild(accRow);
        wrap.appendChild(extra);
      }
      list.appendChild(wrap);
    });
    menu.appendChild(list);

    // 底部说明 + 主按钮：选工具后还可选模型 / 账号，点按钮才派发。
    const activeCli = activeRow ? activeRow.cli : rows[0] && rows[0].cli;
    const activeIsCurrent = !!(activeRow && activeRow.isCurrent);
    let applyBtn = null;
    if (activeCli) {
      const modelValue = Object.prototype.hasOwnProperty.call(evalMenuModels, activeCli.id)
        ? evalMenuModels[activeCli.id]
        : EVAL_MENU.resolveRememberedModel(activeCli, activeIsCurrent, cur.model, memory.models && memory.models[activeCli.id]);
      const activeAccounts = evalMenuEngineAccounts(data, activeCli.id).accounts;
      const accountValue = EVAL_MENU.isMultiAccountCli(activeCli.id)
        ? Object.prototype.hasOwnProperty.call(evalMenuAccounts, activeCli.id)
          ? evalMenuAccounts[activeCli.id]
          : evalMenuRememberedAccountId(activeCli.id, activeAccounts, memory)
        : "";
      const pick = EVAL_MENU.buildSingleEnginePick({
        currentCliId: cur.cliId,
        currentModel: cur.model,
        selectedCliId: activeCli.id,
        pickedModel: modelValue,
        accountId: accountValue,
      });
      const patch = EVAL_MENU.memoryPatchFromPick({
        cliId: activeCli.id,
        model: modelValue,
        accountId: accountValue,
      });
      applyBtn = evalMenuEl("button", "applybtn", "确认");
      applyBtn.type = "button";
      applyBtn.addEventListener("click", () => finishEvalMenuPick(pick, patch));
    }
    if (applyBtn) menu.appendChild(applyBtn);
    const foot = evalMenuEl("div", "foot");
    const manage = evalMenuEl("button", "link", "管理 AI 工具 →");
    manage.type = "button";
    manage.addEventListener("click", () => {
      closeEvalMenu();
      openConfigPage();
    });
    foot.appendChild(manage);
    menu.appendChild(foot);
  }

  function renderEvalBatchMenu(menu, data, memory) {
    const { cur, split, rows } = evalMenuRowsOf(data);
    const checkSvg =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
    const effectiveModels = {};
    const effectiveAccounts = {};
    rows.forEach((row) => {
      const cli = row.cli;
      effectiveModels[cli.id] = Object.prototype.hasOwnProperty.call(evalMenuModels, cli.id)
        ? evalMenuModels[cli.id]
        : EVAL_MENU.resolveRememberedModel(cli, row.isCurrent, cur.model, memory.models && memory.models[cli.id]);
      const cliAccounts = evalMenuEngineAccounts(data, cli.id).accounts;
      effectiveAccounts[cli.id] = EVAL_MENU.isMultiAccountCli(cli.id)
        ? Object.prototype.hasOwnProperty.call(evalMenuAccounts, cli.id)
          ? evalMenuAccounts[cli.id]
          : evalMenuRememberedAccountId(cli.id, cliAccounts, memory)
        : "";
    });
    const picks = EVAL_MENU.buildBatchEnginePicks(
      split,
      evalMenuChecked,
      effectiveModels,
      cur.model,
      effectiveAccounts,
      data.toolOrder,
    );
    const list = evalMenuEl("div", "list");
    rows.forEach((row) => {
      const cli = row.cli;
      const isCurrent = row.isCurrent;
      const selectable = EVAL_MENU.isSelectableTool(cli) || isCurrent;
      const selected = selectable && evalMenuChecked.indexOf(cli.id) >= 0;
      const wrap = evalMenuEl("div", "row" + (selected ? " sel" : ""));
      const btn = evalMenuEl("button", "item");
      btn.type = "button";
      btn.setAttribute("role", "menuitemcheckbox");
      btn.setAttribute("aria-checked", selected ? "true" : "false");
      if (!selectable) {
        btn.disabled = true;
        btn.setAttribute("aria-disabled", "true");
      }
      const check = evalMenuEl("span", "check");
      check.innerHTML = checkSvg;
      btn.appendChild(check);
      const body = evalMenuEl("span", "body");
      const name = evalMenuEl("span", "name");
      name.appendChild(document.createTextNode(cli.name || cli.id));
      if (cli.version) name.appendChild(evalMenuEl("span", "ver", evalMenuFmtVersion(cli.version)));
      body.appendChild(name);
      const note = isCurrent
        ? cur.model
          ? `已保存模型：${cur.model}`
          : "沿用已保存设置"
        : selectable
          ? "默认模型"
          : "暂时不可用";
      body.appendChild(evalMenuEl("span", "desc", note));
      btn.appendChild(body);
      evalMenuBadges(row, memory, selectable).forEach((b) => btn.appendChild(b));
      if (selectable) {
        btn.addEventListener("click", () => {
          evalMenuChecked = selected
            ? evalMenuChecked.filter((x) => x !== cli.id)
            : evalMenuChecked.concat([cli.id]);
          renderEvalMenu();
          positionEvalMenu();
        });
      }
      wrap.appendChild(btn);
      if (selected) {
        const extra = evalMenuEl("div", "extra");
        extra.appendChild(evalMenuModelRow(cli, isCurrent, cur.model, memory));
        const accRow = evalMenuAccountRow(cli, data, memory);
        if (accRow) extra.appendChild(accRow);
        wrap.appendChild(extra);
      }
      list.appendChild(wrap);
    });
    menu.appendChild(list);

    const apply = evalMenuEl("button", "applybtn", "确认");
    apply.type = "button";
    apply.disabled = picks.length === 0;
    apply.addEventListener("click", () => {
      if (!picks.length) return;
      finishEvalMenuPick(picks, EVAL_MENU.memoryPatchFromPicks(picks));
    });
    menu.appendChild(apply);
    const foot = evalMenuEl("div", "foot");
    const manage = evalMenuEl("button", "link", "管理 AI 工具 →");
    manage.type = "button";
    manage.addEventListener("click", () => {
      closeEvalMenu();
      openConfigPage();
    });
    foot.appendChild(manage);
    menu.appendChild(foot);
  }

  function renderEvalMenu() {
    if (!evalMenuRoot) return;
    evalMenuRoot.textContent = "";
    const menu = evalMenuEl("div", "menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute(
      "aria-label",
      evalMenuMode === "batch" ? "选择本次批量评估用的 AI 工具" : "选择本次评估用的 AI 工具",
    );

    const state = evalMenuState;
    let currentName = "未配置";
    if (state.status === "ready") {
      const data = state.data || {};
      const cur = data.current || {};
      const memory = evalMenuMemoryOf(data);
      const split = EVAL_MENU
        ? EVAL_MENU.splitInstalledTools(data.clis, cur.cliId)
        : { current: null, others: [] };
      currentName = (cur.cliId && (split.current && split.current.name ? split.current.name : cur.cliId)) || "未配置";

      const batch = evalMenuMode === "batch";
      const title = evalMenuEl(
        "p",
        "title",
        batch ? "本次批量评估用哪些 AI 工具？" : "本次评估用哪个 AI 工具？",
      );
      menu.appendChild(title);
      if (batch) {
        menu.appendChild(evalMenuEl("p", "sub", "可多选，任务平均分配。"));
      }

      const { rows } = evalMenuRowsOf(data);
      if (!rows.length) {
        const box = evalMenuEl("div", "alert");
        box.style.borderStyle = "dashed";
        box.style.borderColor = "hsl(40 9% 86%)";
        box.style.background = "hsl(40 9% 86% / .12)";
        box.style.color = "hsl(30 10% 11%)";
        box.appendChild(evalMenuEl("p", null, "没有可用的 AI 工具"));
        const desc = evalMenuEl("p", null, "可到配置页安装或启用其他工具。");
        desc.style.marginTop = "4px";
        desc.style.color = "hsl(35 9% 34%)";
        box.appendChild(desc);
        menu.appendChild(box);
        const foot = evalMenuEl("div", "foot");
        const go = evalMenuEl("button", "link", "去配置页 →");
        go.type = "button";
        go.addEventListener("click", () => {
          closeEvalMenu();
          openConfigPage();
        });
        foot.appendChild(go);
        foot.appendChild(evalMenuEl("span", "hint", `当前设置：${currentName}`));
        menu.appendChild(foot);
      } else if (batch) {
        renderEvalBatchMenu(menu, data, memory);
      } else {
        renderEvalSingleMenu(menu, data, memory);
      }
    } else if (state.status === "error") {
      const title = evalMenuEl("p", "title", "本次评估用哪个 AI 工具？");
      menu.appendChild(title);
      menu.appendChild(evalMenuEl("div", "alert", "读取本机 AI 工具失败。"));
      const foot = evalMenuEl("div", "foot");
      const retry = evalMenuEl("button", "link", "重试");
      retry.type = "button";
      retry.style.color = "hsl(35 9% 34%)";
      retry.addEventListener("click", () => loadEvalTools());
      const go = evalMenuEl("button", "link", "去配置页 →");
      go.type = "button";
      go.addEventListener("click", () => {
        closeEvalMenu();
        openConfigPage();
      });
      foot.appendChild(retry);
      foot.appendChild(go);
      menu.appendChild(foot);
    } else {
      const title = evalMenuEl("p", "title", "本次评估用哪个 AI 工具？");
      menu.appendChild(title);
      const list = evalMenuEl("div", "list");
      for (let i = 0; i < 3; i++) {
        const sk = evalMenuEl("div", "skel");
        const dot = evalMenuEl("span", "dot");
        const bar1 = document.createElement("i");
        bar1.style.width = i === 0 ? "55%" : "45%";
        const bar2 = document.createElement("i");
        bar2.style.width = "24%";
        bar2.style.marginLeft = "auto";
        sk.appendChild(dot);
        sk.appendChild(bar1);
        sk.appendChild(bar2);
        list.appendChild(sk);
      }
      menu.appendChild(list);
      menu.appendChild(evalMenuEl("p", "note", "正在读取本机 AI 工具…"));
    }
    evalMenuRoot.appendChild(menu);
  }

  // ---- 评估按钮分段（主按钮 + ▾ 菜单按钮）-----------------------------------
  const CARD_EVAL_SPLIT_CSS =
    "display:inline-flex;align-items:stretch;border-radius:6px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.18);";
  const CARD_EVAL_TOGGLE_CSS =
    "width:22px;padding:0;border:none;border-left:1px solid rgba(0,0,0,.16);border-radius:0;cursor:pointer;" +
    "background:#00b17e;color:#fff;display:inline-flex;align-items:center;justify-content:center;" +
    "font-family:system-ui,sans-serif;";

  /** 建/复用「评估」分段组（主按钮 data-career-action="eval" + ▾ 按钮 "eval-menu"）。 */
  function ensureEvalSplit(ops, action, onMain, onMenu) {
    let evalBtn = ops.querySelector(`button[data-career-action="${action}"]`);
    if (evalBtn) return evalBtn;
    const split = document.createElement("span");
    split.style.cssText = CARD_EVAL_SPLIT_CSS;
    evalBtn = makeButton({ text: "评估", css: CARD_EVAL_BTN_CSS });
    evalBtn.type = "button";
    evalBtn.dataset.careerAction = action;
    evalBtn.title = "完整评估：生成报告与状态";
    evalBtn.addEventListener("click", onMain);
    const toggle = makeButton({ text: "", css: CARD_EVAL_TOGGLE_CSS });
    toggle.type = "button";
    toggle.dataset.careerAction = `${action}-menu`;
    toggle.title = "选择本次评估用的 AI 工具";
    toggle.setAttribute("aria-label", "选择本次评估用的 AI 工具");
    toggle.setAttribute("aria-haspopup", "menu");
    toggle.innerHTML = CHEVRON_SVG;
    toggle.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (toggle.disabled) return;
      openEvalMenu(toggle, (choice) => onMenu(choice));
    });
    split.appendChild(evalBtn);
    split.appendChild(toggle);
    ops.appendChild(split);
    return evalBtn;
  }

  /** 主按钮与 ▾ 同步禁用（评估中两者都不可点）。 */
  function setEvalSplitDisabled(evalBtn, disabled) {
    if (!evalBtn) return;
    evalBtn.disabled = disabled;
    const split = evalBtn.parentElement;
    const toggle = split ? split.querySelector('button[data-career-action$="-menu"]') : null;
    if (toggle) toggle.disabled = disabled;
  }

  // 跳转落点（复用已打开的 web 端 / 新开标签页）由 background 解析（ADR-0055）：
  // 成功时把结果交给 onDone，调用方据此按实际落点写文案；失败仍是同一句 toast。
  // kind 决定落点是评估报告页还是体检报告页（"report" 缺省 / "checkup"），
  // 在弹窗里它是「在 web 端打开」这个次要出口的去处。
  function openReport(num, onDone, kind) {
    sendMsg({ type: "open-report", num, kind }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        showToast(res && res.error ? res.error : "本地报告打不开：本地 web 服务可能未运行", true);
        return;
      }
      if (onDone) onDone(res);
    });
  }

  /**
   * 「评估中 / 排队中」胶囊的落点：web 端工作器里这条任务（/jobs/adopt-{runId}）。
   * 与 openReport 同一套「复用已开的 web 端 / 没有就新开」编排，落在 background。
   */
  function openJob(runId) {
    sendMsg({ type: "open-job", runId }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        showToast(res && res.error ? res.error : "任务页打不开：本地 web 服务可能未运行", true);
      }
    });
  }

  // ---- badge / checkbox injection (list cards) ------------------------------

  // Make the card a positioned context so absolutely-annexed badges/checkboxes
  // pin to IT, not to some far ancestor or a fragile zero-size holder.
  function ensurePositioned(card) {
    const pos = getComputedStyle(card).position;
    if (pos === "static" || pos === "sticky" || pos === "") card.style.position = "relative";
  }

  function scoreColor(scoreStr) {
    const n = parseFloat(scoreStr);
    if (Number.isFinite(n)) {
      if (n >= 4) return "#00c68d";
      if (n >= 3) return "#f5a623";
      return "#d93026";
    }
    return "#8a8f98";
  }

  const CARD_BADGE_SEL = "span[data-career-badge]";

  // ---- 列表卡每卡操作区（快评 / 评估 + 状态胶囊 + 分数胶囊）------------------
  //
  // 这一套原先是 BOSS 个人中心「感兴趣」列表的私有实现（site-boss.js）。猎聘搜索 /
  // 收藏、智联搜索 / 收藏、BOSS /web/geek/jobs 都要同一份，于是提到 core：**形状归
  // core，挂载点归站点**。站点只回答两件事：
  //   • cardActionMounts(card) —— 那一排（或那两处）插到卡片的哪个位置；
  //   • fetchCardJd(url) / cardCompany(card) —— 这张卡的 JD 正文与公司名从哪来。
  // core 负责按钮、胶囊、评估/快评的派发与收尾，站点不复制状态机。
  const CARD_ACTIONS_ATTR = "data-career-actions";
  const CARD_CHIP_ATTR = "data-career-chip";
  const CARD_ROW_CSS =
    "display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-top:8px;";
  const CARD_INFO_CSS = "display:flex;gap:4px;align-items:center;flex-wrap:wrap;";
  const CARD_OPS_CSS = "display:flex;gap:6px;align-items:center;margin-left:auto;";
  const CARD_CHIP_CSS =
    "padding:4px 8px;border-radius:999px;font-size:12px;font-weight:600;line-height:1;color:#fff;" +
    "white-space:nowrap;font-family:system-ui,sans-serif;";
  const CARD_QUICK_BTN_CSS =
    "padding:3px 10px;border:none;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;" +
    "background:#7c5cff;color:#fff;font-family:system-ui,sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.18);";
  const CARD_EVAL_BTN_CSS =
    "padding:3px 8px 3px 10px;border:none;border-radius:0;cursor:pointer;font-size:12px;font-weight:600;" +
    "background:#00c68d;color:#fff;font-family:system-ui,sans-serif;";
  // 聊天操作行里从 career-ops 检查结果带入的两颗按钮：未跟进（中性）与返回（暖色强调）。
  const CARD_UNFOLLOW_BTN_CSS =
    "padding:3px 10px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;line-height:1.5;" +
    "font-family:system-ui,sans-serif;border:1px solid #d5dae1;background:#fff;color:#1f2329;";
  const CARD_UNFOLLOW_DONE_CSS =
    "padding:3px 10px;border-radius:6px;font-size:12px;font-weight:600;line-height:1.5;" +
    "font-family:system-ui,sans-serif;border:1px solid #9fe3cd;background:#e9faf4;color:#047857;cursor:default;";
  const CARD_RETURN_BTN_CSS =
    "padding:3px 10px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;line-height:1.5;" +
    "font-family:system-ui,sans-serif;border:1px solid #f0b27a;background:#fff7ee;color:#b45309;";

  // 完整评估不再全局单飞：服务端全局并发池满员时 FIFO 入队（ADR-0014），第二张
  // 卡的「评估」照常派发，卡片凭 /api/active-runs 出「评估中 / 排队中」胶囊。
  // 这里只挡同一 URL 重复派发，并按 URL 登记在飞任务与按钮 —— 收尾按 URL 逐个
  // 进行，互不覆盖（收尾轮询曾只有单槽 evalPollUrl，这是当年单飞的根本原因）。
  const cardEvalsInFlight = new Set(); // 归一 URL
  const cardEvalBtns = new Map(); // 归一 URL → 该卡的「评估」按钮
  const cardEvalPolls = new Map(); // 归一 URL → 已轮询次数
  const bulkEvalKeys = new Set(); // 批量评估派发的：收尾不自动开报告
  let cardEvalPollTimer = null;

  /** 卡片操作区的挂载：若站点给了 mounts 就插进去，返回 refs；站点不接管返回 null。 */
  function ensureCardMount(card) {
    const cached = card.__careerActions;
    if (cached && card.contains(cached.info) && card.contains(cached.ops)) return cached;
    const mounts = typeof site.cardActionMounts === "function" ? site.cardActionMounts(card) : null;
    if (!mounts) return null;
    // 单一行内挂载：胶囊（info）居左、按钮（ops）margin-left:auto 居右，永远同排。
    const row = document.createElement("div");
    row.setAttribute(CARD_ACTIONS_ATTR, "row");
    row.style.cssText = CARD_ROW_CSS;
    const info = document.createElement("div");
    info.style.cssText = CARD_INFO_CSS;
    const ops = document.createElement("div");
    ops.style.cssText = CARD_OPS_CSS;
    row.appendChild(info);
    row.appendChild(ops);
    if (!mountElement(mounts.row, row)) return null;
    const refs = { info, ops };
    card.__careerActions = refs;
    return refs;
  }
  /** 把一个节点插到 mount 指定的位置（before 已失效就退化成 append，幂等）。 */
  function mountElement(mount, el) {
    if (!mount || !mount.parent) return false;
    if (mount.before && mount.before.parentNode === mount.parent) mount.parent.insertBefore(el, mount.before);
    else mount.parent.appendChild(el);
    return true;
  }

  /**
   * tracker 状态 → 胶囊字典结果。空值 / 认不出的码不出状态胶囊；reportNum（tracker
   * 行号）一并带出，纯层据此决定这颗胶囊能不能点开改状态。
   */
  function statusForChips(full) {
    if (!full || !PANEL) return null;
    const raw = typeof full.status === "string" ? full.status.trim() : "";
    if (!raw) return null;
    const st = PANEL.statusLabel(raw);
    if (!st.known) return null;
    return { raw, text: st.text, color: st.color, reportNum: full.reportNum, title: st.title };
  }

  /** 分数文本归一：tracker 存的是 `"4.3/5"`，裸数字补 `/5`，别把 `4.3` 当满分 4.3。 */
  function scoreText(scoreStr) {
    const s = scoreStr == null ? "" : String(scoreStr).trim();
    if (!s) return "";
    return s.includes("/") ? s : `${s}/5`;
  }

  /**
   * 建一颗胶囊（可点的补手型 + 悬停下划线 + 点击拦截，避免触发整卡跳转）。
   * ctx 由调用方给上下文（列表卡 / 聊天操作行共用）：click 时才取归一键与公司名。
   */
  function buildChip(chip, ctx) {
    // 状态胶囊可改状态：用 button 承载（键盘可达），点击开九态菜单。
    const editable = chip.kind === "status" && chip.editable;
    const el = document.createElement(editable ? "button" : "span");
    el.setAttribute(CARD_CHIP_ATTR, chip.kind);
    el.title = chip.title || "";
    if (editable) {
      el.type = "button";
      el.setAttribute("aria-haspopup", "listbox");
      el.setAttribute("aria-expanded", "false");
      el.style.cssText =
        CARD_CHIP_CSS +
        "border:0;cursor:pointer;display:inline-flex;align-items:center;gap:3px;" +
        `background:${chip.color};`;
      const label = document.createElement("span");
      label.textContent = chip.text;
      const caret = document.createElement("span");
      caret.textContent = "▾";
      caret.style.cssText = "font-size:9px;opacity:.9;transform:translateY(.5px);";
      el.appendChild(label);
      el.appendChild(caret);
      el.addEventListener("mouseenter", () => {
        el.style.filter = "brightness(.94)";
      });
      el.addEventListener("mouseleave", () => {
        el.style.filter = "";
      });
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = ctx && typeof ctx.getKey === "function" ? ctx.getKey() : "";
        if (!key) return;
        const company = ctx && typeof ctx.getCompany === "function" ? ctx.getCompany() : "";
        toggleStatusMenu(el, chip.raw, (raw) => {
          writeCardStatus(key, raw, {
            undoable: true,
            company,
            onSuccess: ctx && typeof ctx.onStatusChanged === "function" ? () => ctx.onStatusChanged(raw) : null,
          });
        });
      });
      return el;
    }
    el.textContent = chip.text;
    el.style.cssText = CARD_CHIP_CSS + `background:${chip.color};`;
    if (!chip.clickable) return el;
    el.style.cursor = "pointer";
    el.addEventListener("mouseenter", () => {
      el.style.textDecoration = "underline";
    });
    el.addEventListener("mouseleave", () => {
      el.style.textDecoration = "";
    });
    el.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (chip.kind === "run" && chip.runId) openJob(chip.runId);
      else if (chip.kind === "score" && chip.reportNum) openReport(chip.reportNum);
    });
    return el;
  }

  /** 胶囊重绘：按指纹短路（懒加载页的 MutationObserver 打得非常密）。 */
  function renderChipsInto(info, chips, ctx) {
    if (!CHIPS) return;
    const fingerprint = CHIPS.chipFingerprint(chips);
    if (info.dataset.careerFp === fingerprint) return;
    // 本卡重绘会把菜单锚定的胶囊换掉（详情页浮窗的状态行也可能被整块重建）：
    // 锚点一旦脱离文档就先收菜单，避免留一颗挂在死节点上的浮层。
    if (statusMenu && !statusMenu.anchorEl.isConnected) closeStatusMenu();
    info.dataset.careerFp = fingerprint;
    info.textContent = "";
    for (const chip of [chips.status, chips.score]) {
      if (chip) info.appendChild(buildChip(chip, ctx));
    }
  }

  function cardChipContext(card) {
    return {
      getKey: () => {
        const url = site.cardUrl(card);
        return url ? normalizeUrl(url) : "";
      },
      getCompany: () => cardCompanyOf(card),
    };
  }

  function renderCardChips(info, state, card) {
    if (!CHIPS) return;
    renderChipsInto(info, CHIPS.cardChips(state), cardChipContext(card));
  }

  // ---- 状态菜单：点状态胶囊 / 浮窗状态行的 ▾ → 九个规范状态 → 乐观更新 + 撤销 ----
  //
  // 菜单挂 body + position:fixed：卡片在懒加载列表里会被站点重渲染，卡片自身的
  // overflow 也不可控，相对定位的菜单会跟着被摘掉或裁切。打开时按锚点（列表卡
  // 胶囊 / 浮窗 ▾）的 getBoundingClientRect 定位：距锚点 8px、左缘对齐，下方放不
  // 下就翻到上方，右边放不下就整体左移。两处共用这份菜单，写入谁由 onPick 决定。
  // id 用 career-ext- 前缀，扩展重载时由 purgeInjectedUi 一并摘除。
  const STATUS_MENU_ID = "career-ext-status-menu";
  const UNDO_TOAST_ID = "career-ext-undo-toast";
  const STATUS_MENU_GAP = 8;
  const STATUS_UNDO_MS = 5000;
  let statusMenu = null; // { el, anchorEl, cleanup }

  /** 菜单项：直接取浮窗字典的键序（已在 detail-panel-pure 里与 states.yml 对齐）。 */
  function statusOptions() {
    if (!PANEL || !PANEL.STATUS_DICT) return [];
    return Object.entries(PANEL.STATUS_DICT).map(([raw, v]) => ({ raw, text: v.zh, color: v.color }));
  }

  function closeStatusMenu() {
    if (!statusMenu) return;
    const { el, anchorEl, cleanup } = statusMenu;
    statusMenu = null;
    cleanup();
    anchorEl.setAttribute("aria-expanded", "false");
    el.remove();
  }

  /**
   * 打开/收起状态菜单。锚点可以是列表卡的胶囊，也可以是详情页浮窗状态行的 ▾ ——
   * 两处共用同一份选项与同一套定位，差别只在「选中之后写谁」，由 onPick 决定。
   */
  function toggleStatusMenu(anchorEl, raw, onPick) {
    if (statusMenu && statusMenu.anchorEl === anchorEl) {
      closeStatusMenu();
      return;
    }
    closeStatusMenu();
    openStatusMenu(anchorEl, raw, onPick);
  }

  function positionStatusMenu(el, anchorEl) {
    const rect = anchorEl.getBoundingClientRect();
    const menuH = el.offsetHeight;
    const menuW = el.offsetWidth;
    let top = rect.bottom + STATUS_MENU_GAP;
    // 视口底部放不下、上方又放得下 → 翻到胶囊上方，保持同一 8px 间距。
    if (top + menuH > window.innerHeight - 8 && rect.top - STATUS_MENU_GAP - menuH >= 8) {
      top = rect.top - STATUS_MENU_GAP - menuH;
    }
    let left = rect.left;
    if (left + menuW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - 8 - menuW);
    el.style.top = `${Math.round(top)}px`;
    el.style.left = `${Math.round(left)}px`;
  }

  function openStatusMenu(anchorEl, raw, onPick) {
    const options = statusOptions();
    if (!options.length) return;
    const current = String(raw || "").toLowerCase();
    const el = document.createElement("div");
    el.id = STATUS_MENU_ID;
    el.setAttribute("role", "listbox");
    el.setAttribute("aria-label", "修改投递状态");
    el.style.cssText =
      "position:fixed;z-index:2147483647;width:168px;padding:6px;background:#fff;" +
      "border:1px solid rgba(0,0,0,.1);border-radius:10px;box-shadow:0 10px 26px rgba(0,0,0,.18);" +
      "font-family:system-ui,sans-serif;";
    for (const opt of options) {
      const selected = opt.raw.toLowerCase() === current;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "option");
      btn.dataset.raw = opt.raw;
      btn.setAttribute("aria-selected", String(selected));
      btn.style.cssText =
        "width:100%;display:flex;align-items:center;gap:8px;border:0;background:none;text-align:left;" +
        "cursor:pointer;padding:7px 8px;border-radius:7px;font-family:inherit;font-size:12.5px;" +
        `color:#1f2329;${selected ? "font-weight:700;background:#eaf1ff;" : ""}`;
      const dot = document.createElement("span");
      dot.style.cssText = `width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:${opt.color};`;
      const label = document.createElement("span");
      label.textContent = opt.text;
      label.style.cssText = "flex:1;";
      const check = document.createElement("span");
      check.textContent = "✓";
      check.style.cssText = `color:#3370ff;font-weight:700;opacity:${selected ? 1 : 0};`;
      btn.appendChild(dot);
      btn.appendChild(label);
      btn.appendChild(check);
      btn.addEventListener("mouseenter", () => {
        if (!selected) btn.style.background = "#eef2f7";
      });
      btn.addEventListener("mouseleave", () => {
        btn.style.background = selected ? "#eaf1ff" : "none";
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeStatusMenu();
        if (selected) return;
        if (typeof onPick === "function") onPick(opt.raw);
      });
      el.appendChild(btn);
    }
    document.body.appendChild(el);
    positionStatusMenu(el, anchorEl);
    anchorEl.setAttribute("aria-expanded", "true");

    // 外点 / Esc / 滚动或缩放（fixed 定位会跟视口脱钩）一律收起。外点用冒泡：
    // 锚点与菜单项都 stopPropagation，自己触发的那一下不会立刻把菜单关掉。
    const onDocClick = (e) => {
      if (el.contains(e.target) || anchorEl.contains(e.target)) return;
      closeStatusMenu();
    };
    const onKeydown = (e) => {
      if (e.key === "Escape") closeStatusMenu();
    };
    const onViewportChange = () => closeStatusMenu();
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeydown, true);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    statusMenu = {
      el,
      anchorEl,
      cleanup: () => {
        document.removeEventListener("click", onDocClick);
        document.removeEventListener("keydown", onKeydown, true);
        window.removeEventListener("scroll", onViewportChange, true);
        window.removeEventListener("resize", onViewportChange);
      },
    };
  }

  /** 深色撤销 toast：5s 自动消失，点「撤销」回到改前的状态。 */
  function showUndoToast(text, onUndo) {
    const old = document.getElementById(UNDO_TOAST_ID);
    if (old) old.remove();
    const t = document.createElement("div");
    t.id = UNDO_TOAST_ID;
    t.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;" +
      "gap:12px;background:#1f2329;color:#f2f4f7;border-radius:9px;padding:10px 12px 10px 14px;" +
      "font-size:12px;box-shadow:0 8px 22px rgba(0,0,0,.3);font-family:system-ui,sans-serif;max-width:440px;";
    const label = document.createElement("span");
    label.textContent = text;
    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.textContent = "撤销";
    undoBtn.style.cssText =
      "border:1px solid rgba(255,255,255,.3);background:rgba(255,255,255,.08);color:#fff;" +
      "border-radius:6px;padding:3px 9px;font-size:11.5px;font-weight:700;cursor:pointer;" +
      "font-family:inherit;white-space:nowrap;";
    const count = document.createElement("span");
    count.textContent = `${STATUS_UNDO_MS / 1000}s`;
    count.style.cssText = "color:#9aa3ad;font-variant-numeric:tabular-nums;";
    t.appendChild(label);
    t.appendChild(undoBtn);
    t.appendChild(count);
    document.body.appendChild(t);
    let left = STATUS_UNDO_MS / 1000;
    const timer = setInterval(() => {
      left -= 1;
      count.textContent = `${Math.max(left, 0)}s`;
      if (left <= 0) {
        clearInterval(timer);
        t.remove();
      }
    }, 1000);
    undoBtn.addEventListener("click", () => {
      clearInterval(timer);
      t.remove();
      onUndo();
    });
  }

  /**
   * 写 tracker 状态：本地 map 乐观更新 → 重绘 → 后台 POST /api/status。
   * 失败整体回退并弹持久错误框（气泡留不住失败原因）。undoable 时成功后给 5s
   * 撤销窗口，撤销就是再写一次旧值。
   */
  function writeCardStatus(key, raw, opts = {}) {
    const entry = evaluated[key];
    if (!entry || entry.reportNum == null) return;
    const n = String(entry.reportNum);
    const prevRaw = typeof entry.status === "string" ? entry.status : "";
    const next = PANEL.statusLabel(raw);
    entry.status = raw;
    applyAllInjections();

    sendMsg({ type: "set-status", n, status: raw }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        // 回退到当前 map 里的那一条（期间可能已被 evaluated-updated 换成新对象）。
        const fresh = evaluated[key] || entry;
        fresh.status = prevRaw;
        applyAllInjections();
        showErrorBox((res && res.error) || "状态更新失败：本地 web 服务可能未运行");
        return;
      }
      if (typeof opts.onSuccess === "function") {
        try {
          opts.onSuccess();
        } catch {
          /* 写回成功后的附属动作失败不影响状态本身 */
        }
      }
      if (!opts.undoable || !prevRaw) return;
      const prev = PANEL.statusLabel(prevRaw);
      const company = opts.company ? `${opts.company} ` : "";
      showUndoToast(`状态已更新：${company}${prev.text} → ${next.text}`, () => {
        writeCardStatus(key, prevRaw);
      });
    });
  }

  function cardCompanyOf(card) {
    return typeof site.cardCompany === "function" ? site.cardCompany(card) : "";
  }

  /** 卡片上的「快评」：抓本卡 JD → 直连 LLM 秒出分，不生成报告、不写 tracker。 */
  async function onCardQuick(card, btn, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (btn.disabled || quickEvaluating) return;
    // 站点把职位 URL 藏在页面状态里（智联 positionList 只在采集时被写入扩展侧缓存）：
    // 缓存缺失就先补一次再取，别让用户点出一个「未能识别链接」的死路。
    let url = site.cardUrl(card);
    if (!url && typeof site.ensureCardUrl === "function") {
      btn.disabled = true; // await 期间挡住连点，避免补缓存期间重复派发
      try {
        url = await site.ensureCardUrl(card);
      } finally {
        btn.disabled = false;
      }
    }
    if (!url) {
      showToast("未能识别该职位的链接", true);
      return;
    }
    btn.disabled = true;
    btn.textContent = "快评中…";
    quickEvaluating = true;
    const reset = () => {
      quickEvaluating = false;
      btn.disabled = false;
      btn.textContent = "快评";
    };
    try {
      const jd = await site.fetchCardJd(url);
      // url 传归一后的键：background 的 quickScores 用它当快评徽章的键，不归一
      // （securityId/ka 留在 URL 里）就只有本页能命中，详情页浮窗认不出来。
      sendQuickEval(
        { url: normalizeUrl(url), title: jd.title, text: jd.text, poster: cardCompanyOf(card) },
        (err) => {
          reset();
          showQuickError(err);
        },
      );
    } catch (err) {
      reset();
      if (isJobOfflineError(err)) {
        showOfflineToast();
        return;
      }
      showQuickError(err && err.message ? err.message : String(err));
    }
  }

  /** 卡片上的「评估」：内联 JD 全文 + 雇主名派发单任务，收尾由轮询兜住。 */
  async function onCardEval(card, btn, ev, choice) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    if (!btn || btn.disabled) return;
    let url = site.cardUrl(card);
    if (!url && typeof site.ensureCardUrl === "function") {
      // 同 onCardQuick：先补一次 URL 缓存，再走闸门（key 由补出来的 url 决定）。
      setEvalSplitDisabled(btn, true);
      try {
        url = await site.ensureCardUrl(card);
      } finally {
        setEvalSplitDisabled(btn, false);
      }
    }
    const key = url ? normalizeUrl(url) : "";
    // 闸门决策在纯层：按钮自身禁用或同 URL 已在飞才挡下（CHIPS 缺失时退回放行
    // —— 与旧的无声行为相比不更糟）；其余放行，交给服务端并发池排队（ADR-0014）。
    const gate = CHIPS && CHIPS.cardEvalGate
      ? CHIPS.cardEvalGate({ btnDisabled: btn.disabled, urlInFlight: !!key && cardEvalsInFlight.has(key) })
      : { allow: true, toast: null };
    if (!gate.allow) {
      if (gate.toast) showToast(gate.toast, true);
      return;
    }
    if (!url) {
      showToast("未能识别该职位的链接", true);
      return;
    }
    await startCardEval(card, url, choice, { btn });
  }

  /**
   * 实际派发一张列表卡的完整评估（单卡点击与 51job 投递记录批量共用）。
   * opts: { btn?, bulk?, shouldAbort? } —— bulk 记入 bulkEvalKeys（收尾不自动开报告）；
   * shouldAbort() 为真时在抓完 JD 后放弃派发（停止批量时不再产生新任务）。
   * @returns {Promise<boolean>} 是否已把评估请求送出
   */
  async function startCardEval(card, url, choice, opts = {}) {
    const key = normalizeUrl(url);
    if (!key) return false;
    const btn =
      opts.btn ||
      (card && typeof card.querySelector === "function"
        ? card.querySelector('button[data-career-action="eval"]')
        : null);
    cardEvalsInFlight.add(key);
    if (btn) {
      cardEvalBtns.set(key, btn);
      setEvalSplitDisabled(btn, true);
      btn.textContent = "评估中…"; // 乐观态（进池前）；进池后由快照接管（排队→排队中…）
    }
    if (opts.bulk) bulkEvalKeys.add(key);
    const fail = (errMsg) => {
      cardEvalPolls.delete(key);
      settleCardEval(key, null);
      showToast(errMsg, true);
    };
    try {
      const jd = await site.fetchCardJd(url);
      if (typeof opts.shouldAbort === "function" && opts.shouldAbort()) {
        // 停止后抓取才回来的：不发评估请求，只把按钮/在飞状态收干净。
        cardEvalsInFlight.delete(key);
        bulkEvalKeys.delete(key);
        if (btn) {
          if (cardEvalBtns.get(key) === btn) cardEvalBtns.delete(key);
          btn.textContent = "评估";
          setEvalSplitDisabled(btn, false);
        }
        return false;
      }
      // 内联 JD 全文 + 雇主名：与服务端抓取同样绕开风控，且省一次网络往返。
      startCardEvalPoll(key); // 收尾轮询按归一 URL 比对
      // 职位标题随 payload 一并带出（fetchCardJd 已解析，快评就在用）：与详情页
      // 路径（onPanelEvalClick）同口径，任务卡/台账标题才拼得出「公司 · 岗位」。
      sendSingleEvaluate(
        url,
        fail,
        {
          jdText: jd.text,
          company: cardCompanyOf(card),
          role: jd.title,
          ...(typeof site.cardAppliedDate === "function" && site.cardAppliedDate(card)
            ? { appliedDate: site.cardAppliedDate(card) }
            : {}),
          ...evalChoiceFields(choice),
        },
      );
      // 任务进池需要一点时间，先问一次让「评估中 / 排队中」胶囊尽快出现（拿不到
      // 也无所谓，3s 轮询会补上）。
      refreshActiveRuns();
      return true;
    } catch (err) {
      if (isJobOfflineError(err)) {
        cardEvalPolls.delete(key);
        settleCardEval(key, null);
        showOfflineToast();
        return false;
      }
      fail(err && err.message ? err.message : String(err));
      return false;
    }
  }

  /**
   * 把「评估」按钮的禁用/文案归到与胶囊同一份快照（CHIPS.evalButtonState）：
   * 快照 running → 禁用+评估中…、queued → 禁用+排队中…、页内在飞 → 乐观评估中…、
   * 其余可点「评估」。刷新后 ensureCardButtons 重建的全新按钮靠这一步恢复在跑态，
   * 排队中的任务也不再永远挂在「评估中…」。
   */
  function applyEvalButtonState(card, evalBtn) {
    if (!evalBtn) return;
    const url = site.cardUrl(card);
    const key = url ? normalizeUrl(url) : "";
    const st = CHIPS && CHIPS.evalButtonState
      ? CHIPS.evalButtonState({
          run: (key && activeRunsByKey[key]) || null,
          inFlight: !!key && cardEvalsInFlight.has(key),
        })
      : null;
    if (!st) return;
    setEvalSplitDisabled(evalBtn, st.disabled);
    evalBtn.textContent = st.text;
  }

  /** 建/复用那一排按钮。站点重渲染摘掉操作区后由 sweep 重新走到这里。 */
  function ensureCardButtons(card, ops) {
    let quickBtn = ops.querySelector('button[data-career-action="quick"]');
    if (!quickBtn) {
      quickBtn = makeButton({ text: "快评", css: CARD_QUICK_BTN_CSS });
      quickBtn.dataset.careerAction = "quick";
      quickBtn.title = "快评：抓取本职位 JD 秒出分数，不生成报告";
      quickBtn.addEventListener("click", (ev) => onCardQuick(card, quickBtn, ev));
      ops.appendChild(quickBtn);
    }
    ensureEvalSplit(
      ops,
      "eval",
      (ev) => onCardEval(card, ops.querySelector('button[data-career-action="eval"]'), ev),
      (choice) => onCardEval(card, ops.querySelector('button[data-career-action="eval"]'), null, choice),
    );
  }

  /**
   * 解锁所有每卡按钮。评估/快评收尾时统一调用（settleButtons / quick-eval-result /
   * quick-eval-error），否则按钮永远停在「评估中…」。仍在飞的完整评估按钮除外
   * —— 它们的收尾由 finalizeCardEval 按 URL 各自负责（并发池排队时可多个在飞）。
   */
  function resetCardButtons() {
    const inFlightBtns = new Set();
    for (const [key, b] of cardEvalBtns) {
      if (cardEvalsInFlight.has(key)) inFlightBtns.add(b);
    }
    document.querySelectorAll('button[data-career-action]').forEach((btn) => {
      // ▾ 菜单按钮不承载「评估中…」文案，由主按钮的禁用态同步（setEvalSplitDisabled）。
      if (btn.dataset.careerAction && btn.dataset.careerAction.endsWith("-menu")) return;
      if (inFlightBtns.has(btn)) return;
      // 聊天操作行的按钮态由 renderChatBar 按当前会话状态推导，不在这里重置。
      if (btn.closest(`[${CHAT_ROW_ATTR}]`)) return;
      // 快照里该卡还有在跑/在排队的任务：按钮态归快照管（评估中…/排队中…），
      // 不能重置回可点的「评估」——否则收尾别的任务时会把在跑按钮一起解锁。
      const card = btn.closest(site.cardSelector);
      const url = card ? site.cardUrl(card) : null;
      const key = url ? normalizeUrl(url) : "";
      if (key && activeRunsByKey[key]) return;
      btn.disabled = false;
      btn.textContent = btn.dataset.careerAction === "quick" ? "快评" : "评估";
      if (btn.dataset.careerAction === "eval") setEvalSplitDisabled(btn, false);
    });
    renderChatBar();
  }

  /**
   * 站点重渲染可能摘掉整排操作区（卡片节点被换掉/子树上被清空）：每批 DOM 变更后
   * 补一遍。只对「操作区已不在卡里」的卡重建，其余走幂等短路。
   */
  function sweepCardActions() {
    if (typeof site.cardActionMounts !== "function") return;
    document.querySelectorAll(site.cardSelector).forEach((card) => {
      if (!site.cardIsList(card)) return;
      const refs = card.__careerActions;
      if (refs && card.contains(refs.ops) && card.contains(refs.info)) return;
      const url = site.cardUrl(card);
      renderCardBadge(card, url ? normalizeUrl(url) : "");
    });
    requestUrlBackfill();
  }

  // ---- 列表卡 URL 缓存补齐 ------------------------------------------------
  //
  // 有的站点把职位 URL 藏在页面状态里（智联 positionList 此前只在「采集」开始时被
  // 写进扩展侧缓存），缓存缺失时整页卡片取不到 URL：按钮照建、点击才报错，徽章
  // 也不出现。这里在「有列表卡但没有一张能取到 URL」时向站点借一次刷新，补完重扫。
  // 冷却与单飞都在站点侧（ensureUrlCache），本函数只管判定时机，不重复发请求。
  const URL_BACKFILL_COOLDOWN_MS = 5000;
  let urlBackfillInFlight = false;
  let urlBackfillAt = 0;
  let urlBackfillFailures = 0;

  function requestUrlBackfill() {
    if (!site || typeof site.ensureUrlCache !== "function") return;
    if (urlBackfillInFlight) return;
    if (Date.now() - urlBackfillAt < URL_BACKFILL_COOLDOWN_MS) return;
    let missing = false;
    document.querySelectorAll(site.cardSelector).forEach((card) => {
      if (missing || !site.cardIsList(card)) return;
      if (!site.cardUrl(card)) missing = true;
    });
    if (!missing) return;
    urlBackfillAt = Date.now();
    urlBackfillInFlight = true;
    site.ensureUrlCache().then(
      (ok) => {
        urlBackfillInFlight = false;
        if (ok) {
          urlBackfillFailures = 0;
          applyAllInjections();
          return;
        }
        // 连补三次仍拿不到（页面状态真没有这些职位）就别再空转，直到下次手动点击
        // —— 点击路径的 ensureCardUrl 不受此限，仍会自己试一次。
        urlBackfillFailures += 1;
        if (urlBackfillFailures >= 3) urlBackfillAt = Number.MAX_SAFE_INTEGER;
      },
      () => {
        urlBackfillInFlight = false;
      },
    );
  }

  /** 把一份 state 画进卡片操作区（挂载 + 胶囊 + 按钮）。挂载点不可用返回 false。 */
  function renderCardActions(card, state) {
    const refs = ensureCardMount(card);
    if (!refs) return false;
    renderCardChips(refs.info, state, card);
    ensureCardButtons(card, refs.ops);
    // 按钮态与胶囊同源：每次重画都按快照归一（幂等），刷新/站点重渲染后自动恢复。
    applyEvalButtonState(card, refs.ops.querySelector('button[data-career-action="eval"]'));
    return true;
  }

  /**
   * 卡片评分/胶囊的唯一渲染入口。站点提供 cardActionMounts 时，core 把状态、分数、
   * 临时态摊平成一份 state，按站点给的挂载点画成行内胶囊 + 按钮 —— 此时不再往右上角
   * 飘悬浮徽章（同一个分数贴两遍最难解释）。
   *
   * 没有挂载钩子的站点退回旧行为：悬浮徽章，完整评估优先、其次快评。
   */
  function renderCardBadge(card, key) {
    if (typeof site.cardActionMounts === "function") {
      const full = key ? evaluated[key] : undefined;
      const quick = !full && key ? quickMap[key] : undefined;
      const run = key ? activeRunsByKey[key] : undefined;
      const state = {
        status: statusForChips(full),
        score: full ? { text: scoreText(full.score), color: scoreColor(full.score), reportNum: full.reportNum } : null,
        quick: quick
          ? { score: quick.score, grade: quick.grade, reason: quick.reason, color: (PANEL && PANEL.QUICK_PURPLE) || "#7c5cff" }
          : null,
        run: run || null,
      };
      if (renderCardActions(card, state)) return;
    }
    const full = key ? evaluated[key] : undefined;
    const quick = !full && key ? quickMap[key] : undefined;
    const entry = full || quick;
    const fingerprint = entry ? `${full ? "full" : "quick"}:${entry.score}:${entry.reportNum || ""}` : "";
    const existing = card.querySelector(CARD_BADGE_SEL);
    if (!fingerprint) {
      if (existing) existing.remove();
      return;
    }
    if (existing && existing.dataset.careerFp === fingerprint) return;
    if (existing) existing.remove();
    const badge = buildCardBadge(entry, !!full);
    badge.dataset.careerFp = fingerprint;
    ensurePositioned(card);
    card.appendChild(badge);
  }

  // ---- 聊天窗口操作行（BOSS / 智联 / 猎聘，CO-69）---------------------------
  //
  // 在聊天窗口头部职位信息下方注入与列表卡同款的操作行：
  //   • 已有完整评估 → 状态胶囊（点开九态菜单写回 + 5s 撤销）+ 分数胶囊（点开报告）；
  //   • 未评估 → 快评 / 评估按钮；
  //   • 评估进行中 → 状态位「评估中/排队中 ↗」，按钮禁用。
  // 会话与职位的对应关系各不相同（BOSS 读页面 chatStore、猎聘读 React props、
  // 智联从头部链接直接读），全部收进站点钩子，core 只做 DOM 与状态机：
  //   • chatMount() → { parent, before, style } | null（操作行挂载点）；
  //   • chatKey() → string（当前会话身份，变化即切换会话）；
  //   • resolveChatJob(key) → { url, keys?, company?, title? } | Promise。
  const CHAT_ROW_ATTR = "data-career-chat";
  const CHAT_RESOLVE_RETRY_MS = 2000;
  const CHAT_RESOLVE_RETRY_MAX_MS = 10000;
  const chatResolved = new Map(); // 会话 key → { url, keys, company, title }
  const chatResolveFailed = new Map(); // 会话 key → { tries, at }
  const chatResolvePending = new Set(); // 正在解析的会话 key
  const chatEvalInFlight = new Set(); // 聊天入口派发的评估（归一 URL）
  const chatEvalKeys = new Set(); // 由聊天入口发起：cardEvalPolls 收尾时按聊天口径处理
  let chatQuickInFlightKey = "";
  let chatRefs = null; // { row, info, ops }
  let chatStateKey = ""; // 当前命中 evaluated 的键（状态胶囊写回用）
  let chatResolution = null; // 当前会话解析结果（按钮回调用）
  let chatResolveRetryTimer = null;
  // 聊天标签页的来源上下文：从 career-ops 打开的才显示「返回」；从检查结果行
  // 进来的还带行号与失败原因，才能显示「未跟进」并回传标记。
  let followupCtx = null; // { fromPanel, canMark, url } | null
  let followupCtxLoaded = false;
  let followupCtxPending = false;
  let followupMarkBusy = false;
  let followupMarked = ""; // "" | "unfollowed" | "replied"
  let followupMarkedKey = ""; // 标记对应的会话 key，切会话不沿用

  function removeChatBar() {
    if (chatRefs && chatRefs.row && chatRefs.row.parentNode) chatRefs.row.remove();
    chatRefs = null;
    chatResolution = null;
    chatStateKey = "";
  }

  /** 向 SW 取本标签页的来源上下文（每个标签页只取一次，SW 变更时再重置）。 */
  function refreshFollowupContext(force) {
    if (invalidated) return;
    if (!force && (followupCtxLoaded || followupCtxPending)) return;
    followupCtxPending = true;
    sendMsg({ type: "followup-chat-context" }, (res) => {
      followupCtxPending = false;
      if (invalidated) return;
      if (res && res.ok) {
        followupCtx = {
          fromPanel: !!res.fromPanel,
          canMark: !!res.canMark,
          url: typeof res.url === "string" ? res.url : "",
          company: typeof res.company === "string" ? res.company : "",
        };
        followupCtxLoaded = true;
        renderChatBar();
      } else {
        followupCtxLoaded = false;
      }
    });
  }

  /** 移除操作行里的快评 / 评估按钮（完整评估后不再显示）。 */
  function removeEvalOps(ops) {
    ops
      .querySelectorAll(
        'button[data-career-action="quick"], button[data-career-action="eval"], button[data-career-action="eval-menu"]',
      )
      .forEach((btn) => {
        const parent = btn.parentElement;
        btn.remove();
        if (parent && parent !== ops && parent.tagName === "SPAN" && !parent.firstChild) parent.remove();
      });
  }

  /** 当前会话是不是从检查结果打开的那一行：职位链接对得上，或公司名对得上。 */
  function chatMatchesFollowup(res) {
    if (!followupCtx || !followupCtx.fromPanel || !followupCtx.canMark || !res) return false;
    if (followupCtx.url && res.keys && res.keys.indexOf(normalizeUrl(followupCtx.url)) >= 0) return true;
    const want = String(followupCtx.company || "").replace(/\s+/g, "").toLowerCase();
    const got = String(res.company || "").replace(/\s+/g, "").toLowerCase();
    return !!(want && got && (want === got || want.includes(got) || got.includes(want)));
  }

  /** 把聊天页的确认标记回传给 career-ops 弹窗；成功后按钮变成已标记态。 */
  function markFollowupIssue(kind) {
    if (followupMarkBusy) return;
    if (kind !== "unfollowed" && kind !== "replied" && kind !== "system") return;
    const key = (() => {
      try {
        return site && typeof site.chatKey === "function" ? site.chatKey() || "" : "";
      } catch {
        return "";
      }
    })();
    followupMarkBusy = true;
    sendMsg({ type: "followup-issue-mark", kind }, (res) => {
      followupMarkBusy = false;
      if (invalidated) return;
      if (!res || res.ok !== true) {
        showErrorBox((res && res.error) || "标记没有送到 career-ops 页面");
        renderChatBar();
        return;
      }
      followupMarked = kind;
      followupMarkedKey = key;
      if (kind === "unfollowed") showToast("已标记未跟进");
      if (kind === "system") showToast("已标记系统消息");
      renderChatBar();
    });
  }

  /**
   * 聊天操作行右侧的「未跟进」「系统消息」「返回」按钮（仅从 career-ops 打开时显示）：
   *   • 未跟进 / 系统消息：只在当前会话就是检查结果那一行时出现（职位 URL 对得上才给标）；
   *   • 返回：有来源标签页就显示，点了切回 career-ops。
   */
  function renderChatFollowupOps(refs, key, canMark, fromPanel) {
    const ops = refs.ops;
    let unfollowBtn = ops.querySelector('button[data-career-action="followup-unfollow"]');
    let systemBtn = ops.querySelector('button[data-career-action="followup-system"]');
    let returnBtn = ops.querySelector('button[data-career-action="followup-return"]');
    if (!fromPanel) {
      if (unfollowBtn) unfollowBtn.remove();
      if (systemBtn) systemBtn.remove();
      if (returnBtn) returnBtn.remove();
      return;
    }
    if (!returnBtn) {
      returnBtn = makeButton({ text: "返回", css: CARD_RETURN_BTN_CSS });
      returnBtn.type = "button";
      returnBtn.dataset.careerAction = "followup-return";
      returnBtn.title = "返回 career-ops 跟进页";
      returnBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        sendMsg({ type: "followup-return-panel" }, (res) => {
          if (invalidated) return;
          if (!res || res.ok !== true) showErrorBox((res && res.error) || "返回 career-ops 失败");
        });
      });
      ops.appendChild(returnBtn);
    }
    if (!canMark) {
      if (unfollowBtn) unfollowBtn.remove();
      if (systemBtn) systemBtn.remove();
      if (ops.lastElementChild !== returnBtn) ops.appendChild(returnBtn);
      return;
    }
    const marked = followupMarkedKey === key ? followupMarked : "";
    // 已回复：状态胶囊已显示「已回复」，不必再留标记按钮（先把旧按钮清掉，别重建）。
    if (marked === "replied") {
      if (unfollowBtn) unfollowBtn.remove();
      if (systemBtn) systemBtn.remove();
      if (ops.lastElementChild !== returnBtn) ops.appendChild(returnBtn);
      return;
    }
    if (!systemBtn) {
      systemBtn = makeButton({ text: "系统消息", css: CARD_UNFOLLOW_BTN_CSS });
      systemBtn.type = "button";
      systemBtn.dataset.careerAction = "followup-system";
      systemBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        markFollowupIssue("system");
      });
      ops.insertBefore(systemBtn, returnBtn);
    }
    const systemDone = marked === "system";
    const systemText = systemDone ? "已标记系统消息 ✓" : "系统消息";
    const systemCss = systemDone ? CARD_UNFOLLOW_DONE_CSS : CARD_UNFOLLOW_BTN_CSS;
    if (systemBtn.textContent !== systemText) systemBtn.textContent = systemText;
    if (systemBtn.dataset.careerCss !== systemCss) {
      systemBtn.dataset.careerCss = systemCss;
      systemBtn.style.cssText = systemCss;
    }
    if (systemBtn.disabled !== (systemDone || followupMarkBusy)) systemBtn.disabled = systemDone || followupMarkBusy;
    const systemTitle = "已核对聊天：最后一条是平台系统消息，不是 HR 回复";
    if (systemBtn.title !== systemTitle) systemBtn.title = systemTitle;
    if (systemBtn.previousElementSibling !== unfollowBtn) ops.insertBefore(systemBtn, returnBtn);
    // 已标系统消息：不用再留「未跟进」按钮（先把旧按钮清掉，别重建）。
    if (systemDone) {
      if (unfollowBtn) unfollowBtn.remove();
      if (ops.lastElementChild !== returnBtn) ops.appendChild(returnBtn);
      return;
    }
    if (!unfollowBtn) {
      unfollowBtn = makeButton({ text: "未跟进", css: CARD_UNFOLLOW_BTN_CSS });
      unfollowBtn.type = "button";
      unfollowBtn.dataset.careerAction = "followup-unfollow";
      unfollowBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        markFollowupIssue("unfollowed");
      });
      ops.insertBefore(unfollowBtn, systemBtn);
    }
    const done = marked === "unfollowed";
    const text = done ? "已标记未跟进 ✓" : "未跟进";
    const css = done ? CARD_UNFOLLOW_DONE_CSS : CARD_UNFOLLOW_BTN_CSS;
    if (unfollowBtn.textContent !== text) unfollowBtn.textContent = text;
    if (unfollowBtn.dataset.careerCss !== css) {
      unfollowBtn.dataset.careerCss = css;
      unfollowBtn.style.cssText = css;
    }
    if (unfollowBtn.disabled !== (done || followupMarkBusy)) unfollowBtn.disabled = done || followupMarkBusy;
    const title = "已核对聊天：对方还没回复，先不改状态";
    if (unfollowBtn.title !== title) unfollowBtn.title = title;
    if (unfollowBtn.nextElementSibling !== systemBtn) ops.insertBefore(unfollowBtn, systemBtn);
    if (ops.lastElementChild !== returnBtn) ops.appendChild(returnBtn);
  }

  /** 把操作行放到站点指定的位置（节点复用，位置/样式幂等）。 */
  function ensureChatRow(mount) {
    if (!mount || !mount.parent) return null;
    if (!chatRefs || !chatRefs.row) {
      const row = document.createElement("div");
      row.setAttribute(CARD_ACTIONS_ATTR, "row");
      row.setAttribute(CHAT_ROW_ATTR, "row");
      const info = document.createElement("div");
      info.style.cssText = CARD_INFO_CSS;
      const ops = document.createElement("div");
      ops.style.cssText = CARD_OPS_CSS;
      row.appendChild(info);
      row.appendChild(ops);
      chatRefs = { row, info, ops };
    }
    const { row } = chatRefs;
    const css = CARD_ROW_CSS + (mount.style || "");
    if (row.dataset.careerChatCss !== css) {
      row.dataset.careerChatCss = css;
      row.style.cssText = css;
    }
    const before = mount.before && mount.before.parentNode === mount.parent ? mount.before : null;
    const atRight = row.parentNode === mount.parent && (before ? row.nextSibling === before : !row.nextElementSibling);
    if (!atRight) {
      if (before) mount.parent.insertBefore(row, before);
      else mount.parent.appendChild(row);
    }
    return chatRefs;
  }

  /** 站点解析结果归一：url 是派发/抓取用地址，keys 是查评估地图的候选键。 */
  function parseChatResolution(pos) {
    if (!pos) return null;
    const rawUrl = typeof pos.url === "string" ? pos.url.trim() : "";
    if (!rawUrl) return null;
    const primaryKey = normalizeUrl(rawUrl);
    if (!primaryKey) return null;
    const keys = [primaryKey];
    const rawKeys = Array.isArray(pos.keys) && pos.keys.length ? pos.keys : [rawUrl];
    for (const raw of rawKeys) {
      const k = normalizeUrl(raw);
      if (k && !keys.includes(k)) keys.push(k);
    }
    return {
      url: rawUrl,
      keys,
      company: typeof pos.company === "string" ? pos.company.trim().slice(0, 40) : "",
      title: typeof pos.title === "string" ? pos.title.trim() : "",
    };
  }

  function scheduleChatResolveRetry(key) {
    if (chatResolveRetryTimer) return;
    const tries = ((chatResolveFailed.get(key) || {}).tries) || 1;
    const delay = Math.min(CHAT_RESOLVE_RETRY_MS * Math.pow(2, Math.max(0, tries - 1)), CHAT_RESOLVE_RETRY_MAX_MS);
    chatResolveRetryTimer = trackTimer(
      setTimeout(() => {
        chatResolveRetryTimer = null;
        if (!invalidated) renderChatBar();
      }, delay),
    );
  }

  /** 解析当前会话对应的职位 URL：成功缓存，失败指数退避重试（站点数据可能晚到）。 */
  function scheduleChatResolve(key) {
    if (!key || chatResolved.has(key) || chatResolvePending.has(key)) return;
    if (typeof site.resolveChatJob !== "function") return;
    const failed = chatResolveFailed.get(key);
    if (failed && Date.now() - failed.at < CHAT_RESOLVE_RETRY_MS) {
      scheduleChatResolveRetry(key);
      return;
    }
    chatResolvePending.add(key);
    Promise.resolve()
      .then(() => site.resolveChatJob(key))
      .then((pos) => {
        chatResolvePending.delete(key);
        const res = parseChatResolution(pos);
        if (!res) {
          const prev = chatResolveFailed.get(key) || { tries: 0 };
          chatResolveFailed.set(key, { tries: prev.tries + 1, at: Date.now() });
          scheduleChatResolveRetry(key);
          return;
        }
        chatResolved.set(key, res);
        chatResolveFailed.delete(key);
        let same = false;
        try {
          same = site.chatKey() === key;
        } catch {
          same = false;
        }
        if (same) renderChatBar();
      })
      .catch(() => {
        chatResolvePending.delete(key);
        const prev = chatResolveFailed.get(key) || { tries: 0 };
        chatResolveFailed.set(key, { tries: prev.tries + 1, at: Date.now() });
        scheduleChatResolveRetry(key);
      });
  }

  /** 按候选键汇总当前会话的评估/快评/任务状态（猎聘同一职位可能有多种 URL 形态）。 */
  function chatStateFor(res) {
    let full = null;
    let fullKey = "";
    for (const k of res.keys) {
      if (evaluated[k]) {
        full = evaluated[k];
        fullKey = k;
        break;
      }
    }
    let quick = null;
    if (!full) {
      for (const k of res.keys) {
        if (quickMap[k]) {
          quick = quickMap[k];
          break;
        }
      }
    }
    let run = null;
    for (const k of res.keys) {
      if (activeRunsByKey[k]) {
        run = activeRunsByKey[k];
        break;
      }
    }
    const inFlight = res.keys.some((k) => chatEvalInFlight.has(k));
    return { full, fullKey, quick, run, inFlight };
  }

  /**
   * 聊天操作行唯一渲染入口：会话切换、评估地图刷新、任务快照更新、站点重渲染
   * 都会走到这里；内部按胶囊指纹 / 按钮状态幂等短路。
   */
  function renderChatBar() {
    if (!site || typeof site.chatMount !== "function" || typeof site.chatKey !== "function") return;
    let key = "";
    try {
      key = site.chatKey() || "";
    } catch {
      key = "";
    }
    if (!key) {
      removeChatBar();
      return;
    }
    let mount = null;
    try {
      mount = site.chatMount();
    } catch {
      mount = null;
    }
    if (!mount) {
      removeChatBar();
      return;
    }
    refreshFollowupContext(false);
    const fromPanel = !!(followupCtx && followupCtx.fromPanel);
    const res = chatResolved.get(key);
    if (!res) {
      if (!fromPanel) {
        removeChatBar();
        scheduleChatResolve(key);
        return;
      }
      // 还没解析到当前会话的职位：不显示胶囊与评估入口，只挂来源按钮（返回），
      // 保证从 career-ops 打开的聊天页总有「返回」可点。
      const refs = ensureChatRow(mount);
      if (!refs) {
        removeChatBar();
        return;
      }
      chatResolution = null;
      chatStateKey = "";
      if (CHIPS && typeof CHIPS.chipFingerprint === "function") {
        const emptyFp = CHIPS.chipFingerprint({ status: null, score: null });
        if (refs.info.dataset.careerFp !== emptyFp) {
          refs.info.dataset.careerFp = emptyFp;
          refs.info.textContent = "";
        }
      } else if (refs.info.firstChild) {
        refs.info.textContent = "";
      }
      removeEvalOps(refs.ops);
      renderChatFollowupOps(refs, key, false, true);
      if (refs.ops.style.display !== "flex") refs.ops.style.display = "flex";
      scheduleChatResolve(key);
      return;
    }
    const refs = ensureChatRow(mount);
    if (!refs) {
      removeChatBar();
      return;
    }
    chatResolution = res;
    const st = chatStateFor(res);
    chatStateKey = st.fullKey;
    // 只有当前会话就是检查结果里的那一行才给标记，避免把别的会话误记成未跟进 / 已回复。
    const canMark = chatMatchesFollowup(res);
    if (!CHIPS || typeof CHIPS.chatBarView !== "function") {
      removeEvalOps(refs.ops);
      renderChatFollowupOps(refs, key, canMark, fromPanel);
      refs.ops.style.display = fromPanel ? "flex" : "none";
      return;
    }
    // 评估刚派发、任务还没进池的窗口用乐观 running 撑起「评估中 ↗」胶囊。
    const effectiveRun = st.run || (st.inFlight ? { status: "running", runId: null } : null);
    const view = CHIPS.chatBarView({
      full: !!st.full,
      status: st.full ? statusForChips(st.full) : null,
      score: st.full
        ? { text: scoreText(st.full.score), color: scoreColor(st.full.score), reportNum: st.full.reportNum }
        : null,
      quick: st.quick
        ? {
            score: st.quick.score,
            grade: st.quick.grade,
            reason: st.quick.reason,
            color: (PANEL && PANEL.QUICK_PURPLE) || "#7c5cff",
          }
        : null,
      run: effectiveRun,
      inFlight: st.inFlight,
      quickInFlight: chatQuickInFlightKey === key,
    });
    const ctx = {
      getKey: () => chatStateKey,
      getCompany: () => (chatResolution && chatResolution.company) || "",
      // 聊天操作行把当前职位改成「已回复」时，若它正是检查结果那一行，顺带回传确认标记。
      onStatusChanged: (raw) => {
        if (raw === "Responded" && canMark) markFollowupIssue("replied");
      },
    };
    renderChipsInto(refs.info, view.chips, ctx);
    if (!view.showOps) removeEvalOps(refs.ops);
    if (view.showOps) {
      if (refs.ops.style.display !== "flex") refs.ops.style.display = "flex";
      let quickBtn = refs.ops.querySelector('button[data-career-action="quick"]');
      if (!quickBtn) {
        quickBtn = makeButton({ text: "快评", css: CARD_QUICK_BTN_CSS });
        quickBtn.dataset.careerAction = "quick";
        quickBtn.title = "快评：抓取本职位 JD 秒出分数，不生成报告";
        quickBtn.addEventListener("click", onChatQuick);
        refs.ops.appendChild(quickBtn);
      }
      ensureEvalSplit(
        refs.ops,
        "eval",
        (ev) => onChatEval(ev, null),
        (choice) => onChatEval(null, choice),
      );
      const evalBtn = refs.ops.querySelector('button[data-career-action="eval"]');
      // 只在值变化时写 DOM：本函数被 MutationObserver 高频调用，重复写 textContent /
      // disabled 会制造新的 mutation，形成「观察 → 重绘 → 观察」的死循环把页面卡死。
      if (quickBtn.disabled !== view.quickBtn.disabled) quickBtn.disabled = view.quickBtn.disabled;
      if (quickBtn.textContent !== view.quickBtn.text) quickBtn.textContent = view.quickBtn.text;
      if (evalBtn) {
        const evalToggle = refs.ops.querySelector('button[data-career-action="eval-menu"]');
        if (evalBtn.disabled !== view.evalBtn.disabled || (evalToggle && evalToggle.disabled !== view.evalBtn.disabled)) {
          setEvalSplitDisabled(evalBtn, view.evalBtn.disabled);
        }
        if (evalBtn.textContent !== view.evalBtn.text) evalBtn.textContent = view.evalBtn.text;
      }
    }
    renderChatFollowupOps(refs, key, canMark, fromPanel);
    if (!view.showOps && !fromPanel) {
      if (refs.ops.style.display !== "none") refs.ops.style.display = "none";
      return;
    }
    if (refs.ops.style.display !== "flex") refs.ops.style.display = "flex";
  }

  /** 聊天操作行的「快评」：与列表卡同一套 JD 抓取 + 快评消息。 */
  async function onChatQuick(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (chatQuickInFlightKey) return;
    const key = site.chatKey();
    const res = chatResolution;
    if (!key || !res || !chatResolved.has(key)) return;
    const primaryKey = normalizeUrl(res.url);
    if (chatEvalInFlight.has(primaryKey) || cardEvalsInFlight.has(primaryKey)) return;
    chatQuickInFlightKey = key;
    renderChatBar();
    const fail = (msg) => {
      chatQuickInFlightKey = "";
      showQuickError(msg);
      renderChatBar();
    };
    try {
      const jd = await site.fetchCardJd(res.url);
      sendQuickEval(
        { url: primaryKey, title: jd.title || res.title, text: jd.text, poster: res.company },
        fail,
      );
    } catch (err) {
      if (isJobOfflineError(err)) {
        chatQuickInFlightKey = "";
        markMsgOfflineByUrl(res.url);
        renderChatBar();
        showOfflineToast();
        return;
      }
      fail(err && err.message ? err.message : String(err));
    }
  }

  /** 聊天操作行的「评估」：内联 JD 直传 + 复用卡片的多 URL 收尾轮询。 */
  async function onChatEval(ev, choice) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    const res = chatResolution;
    if (!res) return;
    const key = normalizeUrl(res.url);
    if (!key) return;
    const evalBtn = chatRefs && chatRefs.ops ? chatRefs.ops.querySelector('button[data-career-action="eval"]') : null;
    const gate =
      CHIPS && CHIPS.cardEvalGate
        ? CHIPS.cardEvalGate({
            btnDisabled: !!(evalBtn && evalBtn.disabled),
            urlInFlight: chatEvalInFlight.has(key) || cardEvalsInFlight.has(key),
          })
        : { allow: true, toast: null };
    if (!gate.allow) {
      if (gate.toast) showToast(gate.toast, true);
      return;
    }
    chatEvalInFlight.add(key);
    chatEvalKeys.add(key);
    renderChatBar();
    const fail = (errMsg) => {
      cardEvalPolls.delete(key);
      settleChatEval(key, null);
      showToast(errMsg, true);
    };
    try {
      const jd = await site.fetchCardJd(res.url);
      startCardEvalPoll(key);
      sendSingleEvaluate(res.url, fail, {
        jdText: jd.text,
        company: res.company,
        role: jd.title || res.title,
        ...evalChoiceFields(choice),
      });
      refreshActiveRuns();
    } catch (err) {
      if (isJobOfflineError(err)) {
        cardEvalPolls.delete(key);
        settleChatEval(key, null);
        markMsgOfflineByUrl(res.url);
        showOfflineToast();
        return;
      }
      fail(err && err.message ? err.message : String(err));
    }
  }

  /** 聊天评估收尾：解锁按钮/胶囊；聊天场景不自动切走报告页，只提示结果。 */
  function settleChatEval(key, toast) {
    chatEvalInFlight.delete(key);
    chatEvalKeys.delete(key);
    if (toast) showToast(toast, true);
    renderChatBar();
  }

  function finalizeChatEval(key) {
    cardEvalPolls.delete(key);
    settleChatEval(key, null);
    refreshActiveRuns();
    const entry = evaluated[key];
    if (entry) {
      showToast(`已评估 ${entry.score || ""}，报告 #${entry.reportNum}`.trim());
      return;
    }
    refreshEvaluated();
  }

  // ---- 消息会话列表行操作区（BOSS / 智联 / 猎聘） --------------------------
  //
  // 列表每行在最后一条消息 / 预览行右侧放紧凑的状态区：
  //   • 已评估 → 状态胶囊（已评估/已申请……点击开九态菜单改状态）+ 分数胶囊（点击
  //     打开报告）；
  //   • 未评估 → 只显示「评估」按钮，评估中/排队中禁用并按快照换文案与底色。
  // 组合规则在 CHIPS.msgRowView / msgRowFingerprint，这里只做 DOM 胶水。
  // 站点只回答四件事：行容器选择器 / 行身份 key / 行内挂载点 / key → 职位解析；
  // 可选 prepareMsgListRow(row) 收缩预览文字省略、msgFocusColor 给焦点描边色。
  const MSG_ACTION_ATTR = "data-career-msg";
  const MSG_ACTION_CLASS = "career-msg-action";
  const MSG_BULK_ATTR = "data-career-msg-bulk";
  const MSG_BULK_CLASS = "career-msg-bulk";
  const MSG_CSS_ID = "career-ext-msg-css";
  const MSG_RESOLVE_RETRY_MS = 2000;
  const MSG_RESOLVE_RETRY_MAX_MS = 15000;
  const MSG_RESOLVE_SLOW_RETRY_MS = 60000;
  const MSG_LIVENESS_TTL_MS = 10 * 60 * 1000;
  const MSG_LIVENESS_CONCURRENCY = 4;
  const msgResolved = new Map(); // 行 key → { url, keys, company, title }
  const msgResolvePending = new Set();
  const msgResolveFailed = new Map(); // 行 key → { tries, at }
  const msgEvalInFlight = new Set(); // 消息列表派发的评估（归一 URL）
  const msgEvalKeys = new Set(); // 由消息列表发起：cardEvalPolls 收尾按列表口径
  const msgLiveness = new Map(); // 归一 URL → { at, offline }
  const msgLivenessPending = new Map(); // 归一 URL → Promise<boolean>
  const msgLivenessQueue = [];
  let msgLivenessActive = 0;
  let msgBulkTask = null; // 聊天页「全部评估」运行态：{ phase, picks, loaded, resolved, checked, total, done, stop, counts, targets }
  let msgBulkEl = null;
  let msgBulkPendingCount = 0;
  let msgBulkSummaryView = null; // { tone, text, title }
  let msgBulkSummaryTimer = null;
  let msgBulkLoadedSeen = new Set(); // 加载阶段出现过的行 key（列表窗口回收后仍能检查到）
  let msgResolveRetryTimer = null;
  const MSG_BULK_LOAD_WAIT_MS = 900; // 每轮滚到底后的等待（懒加载请求回来）
  const MSG_BULK_LOAD_MAX_ROUNDS = 40;
  const MSG_BULK_LOAD_STABLE_ROUNDS = 3;
  // 检查阶段先等各行的职位解析到达终态（猎聘用后台串行 job-preview，会话多时要
  // 十几到几十秒）。有进展就继续等；连续 SETTLE 时间没有新解析且没有在途请求
  // （只剩失败退避的行）就收手；BUDGET 是绝对上限，防后台异常长时间卡住流程。
  const MSG_BULK_RESOLVE_POLL_MS = 200;
  const MSG_BULK_RESOLVE_SETTLE_MS = 1500;
  const MSG_BULK_RESOLVE_BUDGET_MS = 60000;
  const MSG_BULK_SUMMARY_MS = 5200;

  function ensureMsgCss() {
    if (typeof document === "undefined" || document.getElementById(MSG_CSS_ID)) return;
    const focus = (site && site.msgFocusColor) || "#3370ff";
    const style = document.createElement("style");
    style.id = MSG_CSS_ID;
    style.textContent =
      `.${MSG_ACTION_CLASS}{flex:0 0 auto;display:flex;align-items:center;gap:4px;margin-left:6px;}` +
      `.${MSG_ACTION_CLASS}.reserve-right{margin-right:22px;}` +
      // 防站点同名样式：BOSS 自身有 `.status` 圆形图标规则（定宽 20px），旧类名
      // `career-chip status` 被压成圆点、只露出「评」；这里用 career-chip- 前缀隔离，
      // 并显式锁住 width/flex/overflow，站点 button 通用样式也压不扁胶囊。
      `.${MSG_ACTION_CLASS} .career-chip{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:auto;min-width:0;max-width:none;box-sizing:border-box;overflow:visible;text-overflow:clip;appearance:none;-webkit-appearance:none;height:20px;padding:0 8px;border:0;border-radius:999px;background-image:none;color:#fff;font-family:system-ui,sans-serif;font-size:12px;font-weight:600;line-height:1;white-space:nowrap;letter-spacing:0;}` +
      `.${MSG_ACTION_CLASS} .career-chip.is-clickable{cursor:pointer;}` +
      `.${MSG_ACTION_CLASS} .career-chip.is-clickable:hover{filter:brightness(.94);}` +
      `.${MSG_ACTION_CLASS} .career-chip.is-clickable:focus-visible{outline:2px solid ${focus};outline-offset:2px;}` +
      `.${MSG_ACTION_CLASS} .career-btn{display:inline-flex;align-items:center;justify-content:center;height:20px;padding:0 10px;border:0;border-radius:6px;background:#00c68d;color:#fff;font-family:system-ui,sans-serif;font-size:12px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.18);}` +
      `.${MSG_ACTION_CLASS} .career-btn:hover{filter:brightness(.95);}` +
      `.${MSG_ACTION_CLASS} .career-btn:focus-visible{outline:2px solid ${focus};outline-offset:2px;}` +
      `.${MSG_ACTION_CLASS} .career-btn[disabled]{cursor:default;filter:none;}` +
      `.${MSG_ACTION_CLASS} .career-eval-split{display:inline-flex;align-items:stretch;height:20px;border-radius:6px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.18);}` +
      `.${MSG_ACTION_CLASS} .career-eval-split .career-btn{height:20px;border-radius:0;box-shadow:none;padding:0 8px 0 10px;}` +
      `.${MSG_ACTION_CLASS} .career-btn-menu{display:inline-flex;align-items:center;justify-content:center;width:20px;padding:0;border:0;border-left:1px solid rgba(0,0,0,.16);border-radius:0;background:#00b17e;color:#fff;cursor:pointer;font-family:system-ui,sans-serif;}` +
      `.${MSG_ACTION_CLASS} .career-btn-menu:hover{filter:brightness(.95);}` +
      `.${MSG_ACTION_CLASS} .career-btn-menu:focus-visible{outline:2px solid ${focus};outline-offset:2px;}` +
      `.${MSG_ACTION_CLASS} .career-btn-menu[disabled]{cursor:default;filter:none;}` +
      `.${MSG_ACTION_CLASS} .career-offline{display:inline-flex;align-items:center;justify-content:center;height:20px;padding:0 8px;border-radius:999px;background:#f2f3f5;color:#9aa1ab;font-family:system-ui,sans-serif;font-size:12px;line-height:1;white-space:nowrap;}` +
      `.${MSG_BULK_CLASS}{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px;border-bottom:1px solid #f2f3f5;background:#fff;}` +
      `.${MSG_BULK_CLASS}[hidden],.${MSG_BULK_CLASS} [hidden]{display:none;}` +
      `.${MSG_BULK_CLASS} .career-bulk-status{display:flex;align-items:center;gap:8px;min-width:0;font-family:system-ui,sans-serif;font-size:12px;line-height:1;}` +
      `.${MSG_BULK_CLASS} .career-bulk-spin{width:11px;height:11px;flex:0 0 auto;border-radius:50%;border:2px solid #d5ece4;border-top-color:#00c68d;animation:career-bulk-spin .8s linear infinite;}` +
      `@keyframes career-bulk-spin{to{transform:rotate(360deg);}}` +
      `.${MSG_BULK_CLASS} .career-bulk-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#1f2329;}` +
      `.${MSG_BULK_CLASS}.tone-done .career-bulk-text{color:#047857;}` +
      `.${MSG_BULK_CLASS}.tone-stopped .career-bulk-text{color:#b45309;}` +
      `.${MSG_BULK_CLASS} .career-bulk-stop{flex:0 0 auto;height:22px;padding:0 8px;border:1px solid #d9dde3;border-radius:5px;background:#fff;color:#495060;font:500 11.5px/1 system-ui,sans-serif;cursor:pointer;}` +
      `.${MSG_BULK_CLASS} .career-bulk-stop:hover{background:#f6f7f9;}` +
      `.${MSG_BULK_CLASS} .career-bulk-stop:focus-visible{outline:2px solid ${focus};outline-offset:2px;}` +
      `.${MSG_BULK_CLASS} .career-bulk-btn{display:inline-flex;align-items:center;justify-content:center;height:24px;padding:0 12px;border:0;border-radius:6px;background:#00c68d;color:#fff;font-family:system-ui,sans-serif;font-size:12px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.18);}` +
      `.${MSG_BULK_CLASS} .career-bulk-btn:hover{filter:brightness(.95);}` +
      `.${MSG_BULK_CLASS} .career-bulk-btn:focus-visible{outline:2px solid ${focus};outline-offset:2px;}` +
      `.${MSG_BULK_CLASS} .career-bulk-btn[disabled],.${MSG_BULK_CLASS} .career-bulk-arrow[disabled]{opacity:.68;cursor:default;filter:none;}` +
      `.${MSG_BULK_CLASS} .career-bulk-split{display:inline-flex;align-items:stretch;height:24px;border-radius:6px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.18);}` +
      `.${MSG_BULK_CLASS} .career-bulk-split .career-bulk-btn{height:24px;border-radius:0;box-shadow:none;padding:0 10px;}` +
      `.${MSG_BULK_CLASS} .career-bulk-arrow{display:inline-flex;align-items:center;justify-content:center;width:24px;padding:0;border:0;border-left:1px solid rgba(0,0,0,.16);background:#00b17e;color:#fff;cursor:pointer;font-family:system-ui,sans-serif;}` +
      `.${MSG_BULK_CLASS} .career-bulk-arrow:hover{filter:brightness(.95);}` +
      `.${MSG_BULK_CLASS} .career-bulk-arrow:focus-visible{outline:2px solid ${focus};outline-offset:2px;}`;
    (document.head || document.documentElement).appendChild(style);
  }

  function removeMsgAction(row) {
    const action = row && row.__careerMsgAction;
    if (action && action.parentNode) action.parentNode.removeChild(action);
    if (row) {
      row.__careerMsgAction = null;
      row.__careerMsgKey = "";
    }
  }

  function ensureMsgAction(row) {
    let action = row.__careerMsgAction;
    if (action && row.contains(action)) return action;
    action = document.createElement("span");
    action.className = MSG_ACTION_CLASS;
    action.setAttribute(MSG_ACTION_ATTR, "action");
    // 包一层拦截点击冒泡：点按钮/胶囊空白区也不切换会话。
    action.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    row.__careerMsgAction = action;
    return action;
  }

  /** 把动作节点放到站点指定位置（节点复用，位置幂等）。 */
  function placeMsgAction(action, mount) {
    const before = mount.before && mount.before.parentNode === mount.parent ? mount.before : null;
    const placed =
      action.parentNode === mount.parent && (before ? action.nextSibling === before : !action.nextElementSibling);
    if (!placed) {
      if (before) mount.parent.insertBefore(action, before);
      else mount.parent.appendChild(action);
    }
  }

  /** 按当前行 key 汇总评估/任务状态（多候选键：猎聘同一职位有多种 URL 形态）。 */
  function msgStateFor(res) {
    let full = null;
    let fullKey = "";
    for (const k of res.keys) {
      if (evaluated[k]) {
        full = evaluated[k];
        fullKey = k;
        break;
      }
    }
    let run = null;
    for (const k of res.keys) {
      if (activeRunsByKey[k]) {
        run = activeRunsByKey[k];
        break;
      }
    }
    const inFlight = res.keys.some(
      (k) => msgEvalInFlight.has(k) || cardEvalsInFlight.has(k) || chatEvalInFlight.has(k),
    );
    return { full, fullKey, run, inFlight };
  }

  /** 消息行胶囊：状态胶囊（可点开九态菜单改 tracker 状态）与分数胶囊（可点开报告）。 */
  function paintMsgChip(action, kind, chip) {
    const editable = kind === "status" && !!chip.editable;
    const el = document.createElement(editable || chip.clickable ? "button" : "span");
    el.className = `career-chip career-chip-${kind}${editable || chip.clickable ? " is-clickable" : ""}`;
    el.title = chip.title || "";
    el.style.background = chip.color;
    if (editable) {
      el.type = "button";
      el.setAttribute("aria-haspopup", "listbox");
      el.setAttribute("aria-expanded", "false");
      const label = document.createElement("span");
      label.textContent = chip.text;
      const caret = document.createElement("span");
      caret.textContent = "▾";
      caret.style.cssText = "font-size:9px;opacity:.9;transform:translateY(.5px);margin-left:2px;";
      el.appendChild(label);
      el.appendChild(caret);
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const res = msgResolved.get(action.dataset.careerMsgKey || "");
        if (!res) return;
        const st = msgStateFor(res);
        if (!st.fullKey) return;
        toggleStatusMenu(el, chip.raw, (raw) => {
          writeCardStatus(st.fullKey, raw, { undoable: true, company: res.company || "" });
        });
      });
      return el;
    }
    el.textContent = chip.text;
    if (chip.clickable) {
      el.type = "button";
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const res = msgResolved.get(action.dataset.careerMsgKey || "");
        if (!res) return;
        const st = msgStateFor(res);
        const reportNum = st.full && st.full.reportNum;
        if (reportNum != null && reportNum !== "") openReport(reportNum);
      });
    }
    return el;
  }

  function paintMsgAction(action, view, key) {
    // BOSS 会话行的原生三点按钮绝对定位在 .last-msg 右上角：给注入操作区右侧留位，避免盖住 ▾。
    const host = action.parentNode;
    const reserve = !!(host && typeof host.querySelector === "function" && host.querySelector(".user-operation"));
    action.classList.toggle("reserve-right", reserve);
    const fingerprint = CHIPS.msgRowFingerprint(view);
    if (action.dataset.careerMsgKey !== key) action.dataset.careerMsgKey = key;
    if (action.dataset.careerMsgFp === fingerprint && action.firstChild) return;
    // 重建前收掉锚在本行动作区上的状态菜单，避免浮层挂在被替换掉的胶囊上。
    if (statusMenu && action.contains(statusMenu.anchorEl)) closeStatusMenu();
    action.dataset.careerMsgFp = fingerprint;
    action.textContent = "";
    if (view.chips) {
      for (const [kind, chip] of [
        ["status", view.chips.status],
        ["score", view.chips.score],
      ]) {
        if (chip) action.appendChild(paintMsgChip(action, kind, chip));
      }
      if (action.firstChild) return;
    }
    if (view.offline) {
      const offlineEl = document.createElement("span");
      offlineEl.className = "career-offline";
      offlineEl.textContent = view.offline.text;
      offlineEl.title = view.offline.title || "";
      action.appendChild(offlineEl);
      return;
    }
    if (view.btn) {
      const split = document.createElement("span");
      split.className = "career-eval-split";
      const btnEl = document.createElement("button");
      btnEl.type = "button";
      btnEl.className = "career-btn" + (view.btn.running ? " is-running" : "");
      btnEl.textContent = view.btn.text;
      btnEl.disabled = !!view.btn.disabled;
      btnEl.title = view.btn.running ? "评估进行中" : "完整评估：生成报告与状态";
      btnEl.style.background = view.btn.color;
      btnEl.style.opacity = view.btn.disabled ? (view.btn.running ? "0.82" : "0.68") : "1";
      btnEl.addEventListener("click", (ev) => onMsgRowEval(ev, action.dataset.careerMsgKey, btnEl, null));
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "career-btn-menu";
      toggle.title = "选择本次评估用的 AI 工具";
      toggle.setAttribute("aria-label", "选择本次评估用的 AI 工具");
      toggle.setAttribute("aria-haspopup", "menu");
      toggle.disabled = !!view.btn.disabled;
      toggle.innerHTML = CHEVRON_SVG;
      toggle.style.opacity = view.btn.disabled ? "0.68" : "1";
      toggle.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (toggle.disabled) return;
        openEvalMenu(toggle, (choice) => onMsgRowEval(null, action.dataset.careerMsgKey, btnEl, choice));
      });
      split.appendChild(btnEl);
      split.appendChild(toggle);
      action.appendChild(split);
    }
  }

  /** 消息列表行的「评估」点击：过同 URL 单飞闸门后派发。 */
  async function onMsgRowEval(ev, key, btn, choice) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    const res = msgResolved.get(key);
    if (!res) return;
    const primaryKey = normalizeUrl(res.url);
    if (!primaryKey) return;
    const gate =
      CHIPS && CHIPS.cardEvalGate
        ? CHIPS.cardEvalGate({
            btnDisabled: !!(btn && btn.disabled),
            urlInFlight:
              msgEvalInFlight.has(primaryKey) ||
              cardEvalsInFlight.has(primaryKey) ||
              chatEvalInFlight.has(primaryKey),
          })
        : { allow: true, toast: null };
    if (!gate.allow) {
      if (gate.toast) showToast(gate.toast, true);
      return;
    }
    await startMsgRowEval(key, choice);
  }

  /** 实际派发一条消息列表评估：内联 JD 直传 + 复用卡片的多 URL 收尾轮询。 */
  async function startMsgRowEval(key, choice) {
    const res = msgResolved.get(key);
    if (!res) return false;
    const primaryKey = normalizeUrl(res.url);
    if (!primaryKey) return false;
    if (
      msgEvalInFlight.has(primaryKey) ||
      cardEvalsInFlight.has(primaryKey) ||
      chatEvalInFlight.has(primaryKey)
    ) {
      return false;
    }
    msgEvalInFlight.add(primaryKey);
    msgEvalKeys.add(primaryKey);
    renderMsgList();
    const fail = (errMsg) => {
      cardEvalPolls.delete(primaryKey);
      settleMsgEval(primaryKey, null);
      showToast(errMsg, true);
    };
    try {
      const jd = await site.fetchCardJd(res.url);
      startCardEvalPoll(primaryKey);
      sendSingleEvaluate(res.url, fail, {
        jdText: jd.text,
        company: res.company,
        role: jd.title || res.title,
        ...evalChoiceFields(choice),
      });
      refreshActiveRuns();
      return true;
    } catch (err) {
      if (isJobOfflineError(err)) {
        cardEvalPolls.delete(primaryKey);
        markMsgOfflineByUrl(res.url);
        settleMsgEval(primaryKey, null);
        showOfflineToast();
        return false;
      }
      fail(err && err.message ? err.message : String(err));
      return false;
    }
  }

  /** 消息列表评估收尾：解锁按钮；列表场景不自动切走报告页，只提示结果。 */
  function settleMsgEval(key, toast) {
    msgEvalInFlight.delete(key);
    msgEvalKeys.delete(key);
    if (toast) showToast(toast, true);
    renderMsgList();
  }

  function finalizeMsgEval(key) {
    cardEvalPolls.delete(key);
    settleMsgEval(key, null);
    refreshActiveRuns();
    const entry = evaluated[key];
    if (entry) {
      showToast(`已评估 ${entry.score || ""}，报告 #${entry.reportNum}`.trim());
      return;
    }
    refreshEvaluated();
  }

  function msgResolveWait(failed) {
    if (!failed) return 0;
    if (failed.tries >= 3) return MSG_RESOLVE_SLOW_RETRY_MS;
    return Math.min(MSG_RESOLVE_RETRY_MS * Math.pow(2, Math.max(0, failed.tries - 1)), MSG_RESOLVE_RETRY_MAX_MS);
  }

  function scheduleMsgResolveRetry() {
    if (msgResolveRetryTimer) return;
    let delay = null;
    const now = Date.now();
    for (const failed of msgResolveFailed.values()) {
      const remain = msgResolveWait(failed) - (now - failed.at);
      // 已到期条目交给对应行下次 renderMsgList 直接重试。这里若同步 renderMsgList，
      // 另一条未到期行会再次进入本函数并看到这条仍在 failed map 里的到期记录（重试是
      // 异步的，失败前不会移除）→ 无限递归爆栈（RangeError: Maximum call stack size exceeded）。
      if (remain <= 0) continue;
      delay = delay == null ? remain : Math.min(delay, remain);
    }
    if (delay == null) return;
    msgResolveRetryTimer = trackTimer(
      setTimeout(() => {
        msgResolveRetryTimer = null;
        if (!invalidated) renderMsgList();
      }, Math.max(500, delay)),
    );
  }

  /** 解析某行的职位 URL：成功缓存；失败按退避重试（站点数据/预取可能晚到）。 */
  function scheduleMsgResolve(key) {
    if (!key || msgResolved.has(key) || msgResolvePending.has(key)) return;
    if (typeof site.resolveMsgListJob !== "function") return;
    const failed = msgResolveFailed.get(key);
    if (failed && Date.now() - failed.at < msgResolveWait(failed)) {
      scheduleMsgResolveRetry();
      return;
    }
    msgResolvePending.add(key);
    const fail = () => {
      const prev = msgResolveFailed.get(key) || { tries: 0 };
      msgResolveFailed.set(key, { tries: prev.tries + 1, at: Date.now() });
      scheduleMsgResolveRetry();
    };
    Promise.resolve()
      .then(() => site.resolveMsgListJob(key))
      .then((pos) => {
        msgResolvePending.delete(key);
        if (invalidated) return;
        const res = parseChatResolution(pos);
        if (!res) {
          fail();
          return;
        }
        msgResolved.set(key, res);
        msgResolveFailed.delete(key);
        renderMsgList();
      })
      .catch(() => {
        msgResolvePending.delete(key);
        if (invalidated) return;
        fail();
      });
  }

  // ---- 消息列表职位下线判定与「全部评估」------------------------------------

  function msgLivenessKey(res) {
    if (res && Array.isArray(res.keys) && res.keys.length) return res.keys[0];
    return res && res.url ? normalizeUrl(res.url) : "";
  }

  function msgLivenessOffline(res) {
    const key = msgLivenessKey(res);
    if (!key) return false;
    const hit = msgLiveness.get(key);
    if (hit && Date.now() - hit.at < MSG_LIVENESS_TTL_MS) return hit.offline === true;
    return false;
  }

  function pumpMsgLiveness() {
    while (msgLivenessActive < MSG_LIVENESS_CONCURRENCY && msgLivenessQueue.length) {
      const task = msgLivenessQueue.shift();
      msgLivenessActive++;
      Promise.resolve()
        .then(() => site.checkMsgJobOffline(task.rowKey, task.res))
        .then(
          (v) => v === true,
          () => false,
        )
        .then((offline) => {
          msgLiveness.set(task.urlKey, { at: Date.now(), offline });
          msgLivenessPending.delete(task.urlKey);
          task.resolve(offline);
          msgLivenessActive--;
          pumpMsgLiveness();
          if (!invalidated) renderMsgList();
        });
    }
  }

  function ensureMsgLiveness(rowKey, res) {
    const urlKey = msgLivenessKey(res);
    if (!urlKey) return Promise.resolve(false);
    const hit = msgLiveness.get(urlKey);
    if (hit && Date.now() - hit.at < MSG_LIVENESS_TTL_MS) return Promise.resolve(hit.offline === true);
    const pending = msgLivenessPending.get(urlKey);
    if (pending) return pending;
    if (typeof site.checkMsgJobOffline !== "function") {
      msgLiveness.set(urlKey, { at: Date.now(), offline: false });
      return Promise.resolve(false);
    }
    let resolveOuter;
    const promise = new Promise((resolve) => {
      resolveOuter = resolve;
    });
    msgLivenessPending.set(urlKey, promise);
    msgLivenessQueue.push({ urlKey, rowKey, res, resolve: resolveOuter });
    pumpMsgLiveness();
    return promise;
  }

  function ensureMsgBulkEl() {
    if (msgBulkEl && msgBulkEl.parentNode) return msgBulkEl;
    const el = document.createElement("div");
    el.className = MSG_BULK_CLASS;
    el.setAttribute(MSG_BULK_ATTR, "1");
    el.addEventListener("click", (ev) => ev.stopPropagation());
    const status = document.createElement("span");
    status.className = "career-bulk-status";
    status.hidden = true;
    const spin = document.createElement("span");
    spin.className = "career-bulk-spin";
    spin.hidden = true;
    const text = document.createElement("span");
    text.className = "career-bulk-text";
    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "career-bulk-stop";
    stop.hidden = true;
    stop.textContent = "停止";
    stop.title = "停止后不再派发新的评估，已派发的继续在后台运行";
    stop.addEventListener("click", onMsgBulkStop);
    status.appendChild(spin);
    status.appendChild(text);
    status.appendChild(stop);
    const split = document.createElement("span");
    split.className = "career-bulk-split";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "career-bulk-btn";
    btn.dataset.careerAction = "msg-bulk-eval";
    btn.addEventListener("click", onMsgBulkEval);
    const arrow = document.createElement("button");
    arrow.type = "button";
    arrow.className = "career-bulk-arrow";
    arrow.title = "选择本次批量评估用的 AI 工具";
    arrow.setAttribute("aria-label", "选择本次批量评估用的 AI 工具");
    arrow.setAttribute("aria-haspopup", "menu");
    arrow.innerHTML = CHEVRON_SVG;
    arrow.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (arrow.disabled) return;
      openEvalMenu(arrow, (picks) => onMsgBulkEval(null, picks), {
        mode: "batch",
        total: msgBulkPendingCount,
      });
    });
    split.appendChild(btn);
    split.appendChild(arrow);
    el.appendChild(status);
    el.appendChild(split);
    msgBulkEl = el;
    return el;
  }

  function removeMsgBulk() {
    if (msgBulkEl && msgBulkEl.parentNode) msgBulkEl.parentNode.removeChild(msgBulkEl);
    msgBulkEl = null;
  }

  function placeMsgBulk(el, mount) {
    const before = mount.before && mount.before.parentNode === mount.parent ? mount.before : null;
    if (before) {
      if (el.parentNode !== mount.parent || el.nextSibling !== before) {
        mount.parent.insertBefore(el, before);
      }
      return;
    }
    const after = mount.after && mount.after.parentNode === mount.parent ? mount.after : null;
    if (after) {
      if (el.parentNode !== mount.parent || el.previousSibling !== after) {
        mount.parent.insertBefore(el, after.nextSibling);
      }
      return;
    }
    if (el.parentNode !== mount.parent || mount.parent.firstChild !== el) {
      mount.parent.insertBefore(el, mount.parent.firstChild);
    }
  }

  function paintMsgBulk(el, view) {
    const fp = [
      view.visible ? 1 : 0,
      view.disabled ? 1 : 0,
      view.showSplit ? 1 : 0,
      view.showStop ? 1 : 0,
      view.showSpin ? 1 : 0,
      view.tone || "",
      view.text || "",
      view.title || "",
    ].join("|");
    if (el.dataset.careerMsgBulkFp === fp) return;
    el.dataset.careerMsgBulkFp = fp;
    el.hidden = !view.visible;
    el.classList.remove("tone-idle", "tone-done", "tone-stopped");
    if (view.tone) el.classList.add("tone-" + view.tone);
    const status = el.querySelector(".career-bulk-status");
    const spin = el.querySelector(".career-bulk-spin");
    const text = el.querySelector(".career-bulk-text");
    const stop = el.querySelector(".career-bulk-stop");
    const split = el.querySelector(".career-bulk-split");
    const btn = el.querySelector(".career-bulk-btn");
    const arrow = el.querySelector(".career-bulk-arrow");
    if (!btn) return;
    // 运行/汇总时状态区显示文字；空闲时只留分段按钮。
    const showStatus = !!view.showStop || !!view.showSpin || !view.showSplit;
    if (status) status.hidden = !showStatus;
    if (spin) spin.hidden = !view.showSpin;
    if (stop) stop.hidden = !view.showStop;
    if (text) {
      text.textContent = view.text || "";
      text.title = view.title || "";
    }
    if (split) split.hidden = !view.showSplit;
    btn.disabled = !!view.disabled;
    btn.textContent = view.text || "";
    btn.title = view.title || "";
    if (arrow) arrow.disabled = !!view.disabled;
  }

  function renderMsgBulk() {
    if (
      typeof site.msgListBulkMount !== "function" ||
      !CHIPS ||
      typeof CHIPS.msgBulkView !== "function"
    ) {
      removeMsgBulk();
      return;
    }
    let view;
    const task = msgBulkTask;
    if (task) {
      if (task.phase === "loading") {
        view = CHIPS.msgBulkView({ phase: "loading", loaded: task.loaded });
      } else if (task.phase === "resolving") {
        view = CHIPS.msgBulkView({ phase: "resolving", resolved: task.resolved || 0, total: task.total });
      } else if (task.phase === "checking") {
        view = CHIPS.msgBulkView({ phase: "checking", checked: task.checked, total: task.total });
      } else {
        view = CHIPS.msgBulkView({ phase: "evaluating", done: task.done, total: task.total });
      }
    } else if (msgBulkSummaryView) {
      view = CHIPS.msgBulkView({
        phase: "summary",
        tone: msgBulkSummaryView.tone,
        text: msgBulkSummaryView.text,
        title: msgBulkSummaryView.title,
      });
    } else {
      view = CHIPS.msgBulkView({ phase: "idle" });
    }
    if (!view.visible) {
      removeMsgBulk();
      return;
    }
    let mount = null;
    try {
      mount = site.msgListBulkMount();
    } catch {
      mount = null;
    }
    if (!mount || !mount.parent) {
      removeMsgBulk();
      return;
    }
    const el = ensureMsgBulkEl();
    placeMsgBulk(el, mount);
    paintMsgBulk(el, view);
  }

  function msgBulkSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clearMsgBulkSummary() {
    if (msgBulkSummaryTimer) {
      clearTimeout(msgBulkSummaryTimer);
      msgBulkSummaryTimer = null;
    }
    msgBulkSummaryView = null;
  }

  /** 收尾汇总：栏上显示一段文字，几秒后回到空闲态（期间可再次点击主按钮）。 */
  function showMsgBulkSummary(view) {
    if (msgBulkSummaryTimer) clearTimeout(msgBulkSummaryTimer);
    msgBulkSummaryView = { tone: view.tone || "done", text: view.text || "", title: view.title || "" };
    msgBulkSummaryTimer = trackTimer(
      setTimeout(() => {
        msgBulkSummaryTimer = null;
        if (msgBulkSummaryView) {
          msgBulkSummaryView = null;
          if (!invalidated) renderMsgList();
        }
      }, MSG_BULK_SUMMARY_MS),
    );
    if (!invalidated) renderMsgList();
  }

  function onMsgBulkStop(ev) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    if (msgBulkTask) msgBulkTask.stop = true;
  }

  /** 聊天页会话列表的滚动容器：从行元素向上找第一个可滚动祖先（懒加载由它触发）。 */
  function msgBulkScrollBox() {
    if (typeof document === "undefined" || !site || typeof site.msgListSelector !== "string") return null;
    let row = null;
    try {
      row = document.querySelector(site.msgListSelector);
    } catch {
      row = null;
    }
    let p = row ? row.parentElement : null;
    while (p && p !== document.body && p !== document.documentElement) {
      if (p.scrollHeight > p.clientHeight + 10) {
        const oy = typeof getComputedStyle === "function" ? getComputedStyle(p).overflowY : "";
        if (/(auto|scroll)/.test(oy)) return p;
      }
      p = p.parentElement;
    }
    return null;
  }

  function collectMsgRowKeys() {
    const out = [];
    if (!site || typeof site.msgListSelector !== "string" || typeof site.msgListRowKey !== "function") return out;
    let rows;
    try {
      rows = document.querySelectorAll(site.msgListSelector);
    } catch {
      return out;
    }
    const seen = new Set();
    for (const row of rows) {
      let key = "";
      try {
        key = site.msgListRowKey(row) || "";
      } catch {
        key = "";
      }
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  }

  /**
   * 检查前置：等全部行的职位解析抵达终态。猎聘会话行本身不带职位，每行要经后台
   * 串行队列打一次 job-preview，230 条就要 15~25 秒；旧做法每行固定只等 4 秒，
   * 排在后面的行全被误判为「未识别」跳过。现在改为有进展就继续等：全部解析完
   * 立刻结束；连续 SETTLE 时间没有新解析且没有在途请求（只剩失败退避的行）就
   * 收手，交给检查阶段记为未识别；连续 BUDGET 时间无进展是绝对上限。等待期间
   * 持续 renderMsgList，驱动未解析行进入解析队列并刷新「解析职位」进度。
   */
  async function msgBulkWaitResolutions(keys, task) {
    const total = keys.length;
    if (!total) return;
    const countResolved = () => {
      let n = 0;
      for (const key of keys) if (msgResolved.has(key)) n += 1;
      return n;
    };
    const hasPending = () => {
      for (const key of keys) if (msgResolvePending.has(key)) return true;
      return false;
    };
    let resolved = 0;
    let lastChangeAt = Date.now();
    task.phase = "resolving";
    task.resolved = 0;
    if (!invalidated) renderMsgList();
    while (!task.stop) {
      const n = countResolved();
      if (n !== resolved) {
        resolved = n;
        task.resolved = n;
        lastChangeAt = Date.now();
        if (n >= total) break;
        if (!invalidated) renderMsgList();
      } else {
        const quiet = Date.now() - lastChangeAt;
        if (!hasPending() && quiet >= MSG_BULK_RESOLVE_SETTLE_MS) break;
        if (quiet >= MSG_BULK_RESOLVE_BUDGET_MS) break;
      }
      await msgBulkSleep(MSG_BULK_RESOLVE_POLL_MS);
    }
    task.resolved = resolved;
  }

  /**
   * 加载阶段：站点若提供 msgBulkEnumerate（BOSS 会话列表是虚拟滚动，DOM 只渲染
   * 窗口内几十行、滚到底才分页拉下一页，靠滚动拿不全全部会话），直接采用站点
   * 全量会话写入解析缓存并返回待检查 key；返回 null/非数组视为不可用，回退滚动
   * 加载。返回空数组表示全量里确实没有可评估会话，不再回退。
   */
  async function msgBulkLoadAll(task) {
    if (typeof site.msgBulkEnumerate === "function") {
      let entries = null;
      try {
        entries = await site.msgBulkEnumerate((n) => {
          if (typeof n !== "number" || n === task.loaded) return;
          task.loaded = n;
          if (!invalidated) renderMsgList();
        });
      } catch {
        entries = null;
      }
      if (Array.isArray(entries)) {
        const keys = [];
        for (const entry of entries) {
          if (!entry || typeof entry.key !== "string" || !entry.key) continue;
          const res = parseChatResolution(entry);
          if (!res) continue;
          msgResolved.set(entry.key, res);
          msgResolveFailed.delete(entry.key);
          if (!msgBulkLoadedSeen.has(entry.key)) {
            msgBulkLoadedSeen.add(entry.key);
            keys.push(entry.key);
          }
        }
        task.loaded = keys.length;
        if (!invalidated) renderMsgList();
        return keys;
      }
    }
    return msgBulkScrollLoadAll(task);
  }

  /** 加载阶段兜底：滚到容器底部触发懒加载，直到行数连续 3 轮不再增加（最多 40 轮）。 */
  async function msgBulkScrollLoadAll(task) {
    const countRows = () => {
      try {
        return document.querySelectorAll(site.msgListSelector).length;
      } catch {
        return 0;
      }
    };
    const remember = () => {
      for (const key of collectMsgRowKeys()) msgBulkLoadedSeen.add(key);
    };
    task.loaded = countRows();
    remember();
    if (!invalidated) renderMsgList();
    const box = msgBulkScrollBox();
    if (!box) return Array.from(new Set(collectMsgRowKeys().concat(Array.from(msgBulkLoadedSeen))));
    const origTop = box.scrollTop;
    let last = task.loaded;
    let stable = 0;
    for (let i = 0; i < MSG_BULK_LOAD_MAX_ROUNDS && stable < MSG_BULK_LOAD_STABLE_ROUNDS; i++) {
      if (task.stop) break;
      box.scrollTop = box.scrollHeight;
      try {
        box.dispatchEvent(new Event("scroll", { bubbles: true }));
      } catch {
        /* 事件派发失败不影响滚动本身 */
      }
      await msgBulkSleep(MSG_BULK_LOAD_WAIT_MS);
      const n = countRows();
      remember();
      if (n !== task.loaded) {
        task.loaded = n;
        if (!invalidated) renderMsgList();
      }
      if (n === last) stable += 1;
      else {
        stable = 0;
        last = n;
      }
    }
    try {
      box.scrollTop = origTop;
    } catch {
      /* 滚动还原失败无碍 */
    }
    remember();
    task.loaded = countRows();
    return Array.from(new Set(collectMsgRowKeys().concat(Array.from(msgBulkLoadedSeen))));
  }

  /**
   * 检查阶段：逐行解析职位、剔除已评估 / 在途 / 职位已下线，返回待评估目标
   * （按 primaryKey 去重，保持列表顺序）。presetKeys 由加载阶段给出（站点全量
   * 枚举时为全量会话 key）；缺省回退收集当前 DOM 行与滚动期间见过的行。
   */
  async function msgBulkCheck(task, presetKeys) {
    const keys = Array.isArray(presetKeys)
      ? presetKeys
      : Array.from(new Set(collectMsgRowKeys().concat(Array.from(msgBulkLoadedSeen))));
    task.phase = "checking";
    task.total = keys.length;
    task.checked = 0;
    if (!invalidated) renderMsgList();
    // 先把各行的职位解析等齐（见 msgBulkWaitResolutions 说明），再逐行判定；
    // 解析没到的行按未识别计数，不再因固定等待太短被静默跳过。
    await msgBulkWaitResolutions(keys, task);
    task.phase = "checking";
    task.total = keys.length;
    task.checked = 0;
    if (!invalidated) renderMsgList();
    const counts = task.counts;
    const results = new Map();
    let lastPaint = 0;
    const bump = () => {
      task.checked += 1;
      const now = Date.now();
      if (now - lastPaint >= 120) {
        lastPaint = now;
        if (!invalidated) renderMsgList();
      }
    };
    await Promise.all(
      keys.map(async (key) => {
        if (task.stop) {
          bump();
          return;
        }
        const res = msgResolved.get(key);
        if (!res) {
          counts.unresolved += 1;
          bump();
          return;
        }
        const st = msgStateFor(res);
        if (st.full) {
          counts.evaluated += 1;
          bump();
          return;
        }
        if (st.run || st.inFlight) {
          counts.inFlight += 1;
          bump();
          return;
        }
        const primaryKey = msgLivenessKey(res);
        if (!primaryKey) {
          counts.unresolved += 1;
          bump();
          return;
        }
        const offline = await ensureMsgLiveness(key, res).catch(() => false);
        if (task.stop) {
          bump();
          return;
        }
        if (offline) {
          counts.offline += 1;
          bump();
          return;
        }
        results.set(key, { key, res, primaryKey });
        bump();
      }),
    );
    const seen = new Set();
    const targets = [];
    for (const key of keys) {
      const t = results.get(key);
      if (!t || seen.has(t.primaryKey)) continue;
      seen.add(t.primaryKey);
      targets.push(t);
    }
    return targets;
  }

  /** 评估阶段：按目标顺序逐个派发；停止后不派发剩余目标。 */
  async function msgBulkEvaluate(task) {
    const engines = Array.isArray(task.picks) ? task.picks : [];
    const targets = task.targets;
    task.phase = "evaluating";
    task.total = targets.length;
    task.done = 0;
    if (!invalidated) renderMsgList();
    for (let idx = 0; idx < targets.length; idx++) {
      if (task.stop) break;
      // 批量菜单选了多个工具时按目标行顺序轮流分配；未选（主按钮）仍走当前设置。
      const pick = engines.length ? engines[idx % engines.length] : null;
      const ok = await startMsgRowEval(targets[idx].key, pick);
      if (ok) task.counts.eval += 1;
      else task.counts.fail += 1;
      task.done = idx + 1;
      if (!invalidated) renderMsgList();
    }
  }

  function msgBulkSummaryFor(task) {
    const stopped = !!task.stop;
    if (typeof CHIPS.msgBulkSummary !== "function") {
      return {
        tone: stopped ? "stopped" : "done",
        text: stopped ? "已停止" : `完成：评估 ${task.counts.eval}`,
        title: "",
      };
    }
    if (stopped) {
      return CHIPS.msgBulkSummary(task.counts, {
        stopped: true,
        phase: task.phase,
        done: task.done,
        remaining: Math.max(0, task.total - task.done),
      });
    }
    return CHIPS.msgBulkSummary(task.counts);
  }

  /**
   * 「全部评估」：自动滚动加载全部会话 → 逐行检查（剔除已评估 / 在途 / 已下线 /
   * 解析不到）→ 按所选工具逐个派发未评估职位，并给出阶段进度与收尾汇总。
   */
  async function onMsgBulkEval(ev, picks) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    if (msgBulkTask) return;
    clearMsgBulkSummary();
    msgBulkLoadedSeen = new Set();
    const task = {
      phase: "loading",
      picks: Array.isArray(picks) ? picks : [],
      loaded: 0,
      checked: 0,
      total: 0,
      done: 0,
      stop: false,
      counts: { evaluated: 0, offline: 0, inFlight: 0, unresolved: 0, eval: 0, fail: 0 },
      targets: [],
    };
    msgBulkTask = task;
    let summary = null;
    try {
      if (!invalidated) renderMsgList();
      // 先刷新评估地图与任务快照：检查阶段靠它们排除已评估 / 在途，避免旧数据误判。
      await refreshEvaluated();
      await refreshActiveRuns();
      const keys = await msgBulkLoadAll(task);
      if (!task.stop) {
        task.targets = await msgBulkCheck(task, keys);
        if (!task.stop && task.targets.length) await msgBulkEvaluate(task);
      }
      summary = msgBulkSummaryFor(task);
    } catch (err) {
      summary = {
        tone: "stopped",
        text: "批量评估中断",
        title: err && err.message ? String(err.message) : "",
      };
    } finally {
      msgBulkTask = null;
      if (summary) showMsgBulkSummary(summary);
      else if (!invalidated) renderMsgList();
    }
    if (summary && summary.tone === "done" && /^没有/.test(summary.text || "") && !invalidated) {
      showToast(summary.text, true);
    }
  }

  /**
   * 消息列表唯一渲染入口：解析完成、评估地图刷新、任务快照更新、站点重渲染都会
   * 走到这里；内部按指纹短路，解析未返回的行不显示动作、不预留空槽。
   */
  function renderMsgList() {
    if (invalidated || !site) return;
    if (
      typeof site.msgListSelector !== "string" ||
      typeof site.msgListMount !== "function" ||
      typeof site.msgListRowKey !== "function"
    ) {
      return;
    }
    if (!CHIPS || typeof CHIPS.msgRowView !== "function" || typeof CHIPS.msgRowFingerprint !== "function") return;
    let rows;
    try {
      rows = document.querySelectorAll(site.msgListSelector);
    } catch {
      return;
    }
    if (!rows.length) {
      removeMsgBulk();
      return;
    }
    ensureMsgCss();
    let bulkPending = 0;
    rows.forEach((row) => {
      let key = "";
      try {
        key = site.msgListRowKey(row) || "";
      } catch {
        key = "";
      }
      if (!key) {
        removeMsgAction(row);
        return;
      }
      const res = msgResolved.get(key);
      if (!res) {
        removeMsgAction(row);
        scheduleMsgResolve(key);
        return;
      }
      const st = msgStateFor(res);
      if (!st.full) ensureMsgLiveness(key, res).catch(() => false);
      const offline = !st.full && msgLivenessOffline(res);
      // 评估刚派发、任务还没进池的窗口用乐观 running 撑起「评估中…」按钮。
      const effectiveRun = st.run || (st.inFlight ? { status: "running", runId: null } : null);
      const view = CHIPS.msgRowView({
        full: !!st.full,
        status: st.full ? statusForChips(st.full) : null,
        score: st.full
          ? { text: scoreText(st.full.score), color: scoreColor(st.full.score), reportNum: st.full.reportNum }
          : null,
        run: effectiveRun,
        inFlight: st.inFlight,
        offline,
      });
      if (!st.full && !st.run && !st.inFlight && !offline) bulkPending += 1;
      if (!view.chips.status && !view.chips.score && !view.btn && !view.offline) {
        removeMsgAction(row);
        return;
      }
      let mount = null;
      try {
        mount = site.msgListMount(row);
      } catch {
        mount = null;
      }
      if (!mount || !mount.parent) {
        removeMsgAction(row);
        return;
      }
      if (typeof site.prepareMsgListRow === "function") {
        try {
          site.prepareMsgListRow(row);
        } catch {
          /* 样式收敛尽力而为 */
        }
      }
      const action = ensureMsgAction(row);
      placeMsgAction(action, mount);
      if (row.__careerMsgKey !== key) row.__careerMsgKey = key;
      paintMsgAction(action, view, key);
    });
    msgBulkPendingCount = bulkPending;
    renderMsgBulk(bulkPending);
  }

  // ---- 服务端任务快照（评估中 / 排队中）-----------------------------------

  /**
   * 拉一次 /api/active-runs 并重建 URL → 任务 的索引。读不到就清空索引（临时态胶囊
   * 收掉）：宁可让用户看不到「评估中」，也不要让一颗早就跑完的任务一直贴着。
   */
  function refreshActiveRuns() {
    return new Promise((resolve) => {
      sendMsg({ type: "get-active-runs" }, (res) => {
        if (chrome.runtime.lastError || !res) {
          resolve(false);
          return;
        }
        const next = {};
        for (const t of [].concat(res.running || [], res.queued || [])) {
          const key = normalizeUrl(t && t.url ? t.url : "");
          if (!key || next[key]) continue;
          next[key] = { status: t.status, runId: t.runId, position: t.position };
        }
        activeRunsByKey = next;
        activeRunsAt = Date.now();
        applyAllInjections();
        resolve(!!res.ok);
      });
    });
  }

  /**
   * 该 URL 此刻是否「还在服务端任务池里」（评估中 / 排队中）。
   * 收尾轮询据此续期；只认 30s 内的快照，快照不再刷新就当作不知道（退回按次数计）。
   */
  function runInPool(key) {
    if (!key || !activeRunsByKey[key]) return false;
    return Date.now() - activeRunsAt < ACTIVE_RUNS_STALE_MS;
  }

  /** 页上有列表卡或聊天会话才轮询：详情页/其它页面不必为一份用不上的快照每 3s 醒一次 SW。 */
  function startActiveRunsPoll() {
    if (activeRunsPollTimer) return;
    activeRunsPollTimer = trackTimer(
      setInterval(() => {
        if (invalidated) return;
        let hasChat = false;
        try {
          hasChat = typeof site.chatKey === "function" && !!site.chatKey();
        } catch {
          hasChat = false;
        }
        let hasMsgList = false;
        try {
          hasMsgList = typeof site.msgListSelector === "string" && !!document.querySelector(site.msgListSelector);
        } catch {
          hasMsgList = false;
        }
        if (document.querySelector(site.cardSelector) || hasChat || hasMsgList) refreshActiveRuns();
      }, ACTIVE_RUNS_POLL_MS),
    );
  }

  /**
   * 构造悬浮在卡片右上角的评分徽章（仅无挂载钩子的站点走这里）。isFull=true 是完整
   * 评估徽章（点击打开报告），false 是快评分徽章（只有分数与等级，不可点）。
   * 快评用紫色 #7c5cff —— 与「快评」按钮同色，两种徽章一眼区分谁是谁。
   */
  function buildCardBadge(entry, isFull) {
    const badge = document.createElement("span");
    badge.dataset.careerBadge = "1";
    if (!isFull) {
      badge.textContent = `快评 ${entry.score}/5`.trim();
      badge.title = entry.grade
        ? `快评：${entry.grade}${entry.reason ? ` — ${entry.reason}` : ""}`
        : "快评分数";
      badge.style.cssText =
        "position:absolute;top:56px;right:8px;z-index:50;" +
        "font-size:12px;line-height:1;padding:4px 8px;border-radius:999px;" +
        "background:#7c5cff;color:#fff;font-weight:600;" +
        "box-shadow:0 2px 6px rgba(0,0,0,.25);font-family:system-ui,sans-serif;";
      return badge;
    }
    badge.textContent = `已评估 ${entry.score || ""}`.trim();
    badge.title = `点击打开报告 #${entry.reportNum}`;
    badge.style.cssText =
      "position:absolute;top:56px;right:8px;z-index:50;" +
      "cursor:pointer;font-size:12px;line-height:1;padding:4px 8px;border-radius:999px;" +
      `background:${scoreColor(entry.score)};color:#fff;font-weight:600;` +
      "box-shadow:0 2px 6px rgba(0,0,0,.25);font-family:system-ui,sans-serif;";
    badge.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openReport(entry.reportNum);
    });
    return badge;
  }

  function injectCheckbox(card, key) {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.title = "选择此职位以便批量评估";
    cb.style.cssText =
      "position:absolute;top:8px;left:8px;z-index:50;width:16px;height:16px;" +
      "cursor:pointer;margin:0;accent-color:#00c68d;";
    cb.checked = selectedKeys.has(key);
    cb.addEventListener("change", () => {
      if (cb.checked) selectedKeys.add(key);
      else selectedKeys.delete(key);
      syncSelection();
    });
    ensurePositioned(card);
    card.appendChild(cb);
  }

  /** 把菜单选择折成 sendSingleEvaluate 的覆盖字段（只取非空值）。 */
  function evalChoiceFields(choice) {
    const out = {};
    if (choice && choice.cliId) out.cliId = choice.cliId;
    if (choice && choice.model) out.model = choice.model;
    if (choice && choice.accountId) out.accountId = choice.accountId;
    return out;
  }

  // ---- 评估/快评消息（站点无关，site 只提供提取函数） ----------------------

  function sendSingleEvaluate(url, onFail, extra) {
    const msg = { type: "single-evaluate", url };
    if (extra && extra.jdText) msg.jdText = extra.jdText;
    if (extra && extra.company) msg.company = extra.company;
    // 职位标题（详情页 DOM 提取）：服务端任务卡标题「公司 · 岗位」的后半段——
    // 黑名单门禁拦下的评估没有报告可回填，职位名只有派发时带上这一条路。
    if (extra && extra.role) msg.role = extra.role;
    // 真实投递日期（投递记录页卡片上的「申请于 / 成功投递 / 已投递」）：
    // 服务端写新行 Notes 的 Applied 日期，跟进话术直接可用。
    if (extra && extra.appliedDate) msg.appliedDate = extra.appliedDate;
    // 本次派发临时指定的 AI 工具 / 模型 / 账号（菜单 ▾）：只影响这一次，不改配置页。
    if (extra && extra.cliId) msg.cliId = extra.cliId;
    if (extra && extra.model) msg.model = extra.model;
    if (extra && extra.accountId) msg.accountId = extra.accountId;
    sendMsg(msg, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        onFail((res && res.error) || "评估发起失败：本地服务未响应");
      }
    });
  }

  function sendQuickEval({ url, title, text, poster }, onFail) {
    sendMsg({ type: "quick-evaluate", url, title, text, poster }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        onFail((res && res.error) || "快评发起失败：本地服务未响应");
      }
    });
  }

  // ---- 详情页浮窗（ADR-0074）-----------------------------------------------
  // 曾经是右侧四个各自 position:fixed 的独立元素（已评估徽章 / 快评徽章 / 评估按钮 /
  // 快评按钮），靠互相测距堆叠，谁出现谁消失。合并成单个浮窗后：
  //   • 「显示什么」（占位符、分色、按钮文案、收起药丸取哪个分）全在 detail-panel-pure.js；
  //   • 本段只做 DOM 胶水 —— 建一次骨架、把视图态涂上去、接拖拽/收起/动作事件。
  // 动作按钮沿用原 id：评估收尾（settleButtons）与快评消息处理器认的就是这两个 id。
  const DETAIL_PANEL_ID = "career-ext-detail-panel";
  const DETAIL_PANEL_CSS_ID = "career-ext-detail-panel-css";
  const DETAIL_EVAL_BTN_ID = "career-ext-eval-btn";
  const DETAIL_EVAL_TOGGLE_ID = "career-ext-eval-menu-btn";
  const DETAIL_QUICK_BTN_ID = "career-ext-quick-btn";

  // 类名一律带 ce- 前缀，且每条规则锁在 #career-ext-detail-panel 之下 —— 招聘站样式表
  // 里躺着 .row / .panel / .btn 这类名字的概率极高，撞上一个就被反向污染。
  // 不用 color-mix()：manifest 的 minimum_chrome_version 是 110，而它要 111+。
  const PANEL_CSS = [
    `#${DETAIL_PANEL_ID}{position:fixed;top:80px;right:20px;z-index:2147483647;width:230px;`,
    "background:rgba(18,22,28,.92);color:#eef2f7;border:1px solid #1d2430;border-radius:14px;",
    "box-shadow:0 12px 34px rgba(0,0,0,.38);backdrop-filter:blur(6px);font-size:13px;user-select:none;",
    'font-family:system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}',
    `#${DETAIL_PANEL_ID} *,#${DETAIL_PANEL_ID} *::before,#${DETAIL_PANEL_ID} *::after{box-sizing:border-box;margin:0}`,
    // 标题栏 —— 唯一拖拽热区
    `#${DETAIL_PANEL_ID} .ce-bar{display:flex;align-items:center;gap:8px;padding:9px 10px 9px 12px;`,
    "cursor:grab;border-bottom:1px solid rgba(255,255,255,.08)}",
    `#${DETAIL_PANEL_ID}.ce-collapsed .ce-bar{border-bottom:none}`,
    `#${DETAIL_PANEL_ID} .ce-bar:active{cursor:grabbing}`,
    `#${DETAIL_PANEL_ID} .ce-grip{color:#8a929c;letter-spacing:-2px;font-weight:700}`,
    `#${DETAIL_PANEL_ID} .ce-title{font-weight:600;font-size:12px;letter-spacing:.02em;flex:1;color:#eef2f7}`,
    `#${DETAIL_PANEL_ID} .ce-toggle{appearance:none;-webkit-appearance:none;border:0;width:22px;height:22px;`,
    "background:rgba(255,255,255,.08);color:#eef2f7;border-radius:6px;cursor:pointer;font-size:12px;",
    "line-height:1;display:grid;place-items:center;font-family:inherit}",
    `#${DETAIL_PANEL_ID} .ce-toggle:hover{background:rgba(255,255,255,.16)}`,
    `#${DETAIL_PANEL_ID} .ce-toggle:focus-visible{outline:2px solid #4aa3ff;outline-offset:1px}`,
    // 面板级 Web 端入口（ADR-0078）：规格同 .ce-toggle，但 hover/focus 用蓝色词汇
    // （与行内报告链接同源）——🌐 是彩色 emoji 不吃 currentColor，色彩信号由底色承担。
    `#${DETAIL_PANEL_ID} .ce-web{appearance:none;-webkit-appearance:none;border:0;width:22px;height:22px;`,
    "background:rgba(255,255,255,.08);color:#eef2f7;border-radius:6px;cursor:pointer;font-size:12px;",
    "line-height:1;display:grid;place-items:center;font-family:inherit;padding:0}",
    `#${DETAIL_PANEL_ID} .ce-web:hover{background:rgba(74,163,255,.16)}`,
    `#${DETAIL_PANEL_ID} .ce-web:focus-visible{outline:2px solid #4aa3ff;outline-offset:1px}`,
    // 读数行 —— 签名元素：左侧语义色轨 + 等宽数字；最后一列固定宽，链接藏而不删
    `#${DETAIL_PANEL_ID} .ce-body{padding:6px 12px 12px}`,
    `#${DETAIL_PANEL_ID}.ce-collapsed .ce-body{display:none}`,
    `#${DETAIL_PANEL_ID} .ce-row{display:grid;grid-template-columns:4px 62px 1fr 22px;align-items:center;`,
    "gap:9px;padding:7px 0;border-bottom:1px solid rgba(255,255,255,.05)}",
    `#${DETAIL_PANEL_ID} .ce-row:last-child{border-bottom:none}`,
    `#${DETAIL_PANEL_ID} .ce-rail{width:4px;height:22px;border-radius:2px;background:#8a8f98}`,
    `#${DETAIL_PANEL_ID} .ce-k{color:#8a929c;font-size:12px}`,
    `#${DETAIL_PANEL_ID} .ce-v{font-variant-numeric:tabular-nums;font-weight:600;text-align:right;color:#eef2f7;`,
    "overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    `#${DETAIL_PANEL_ID} .ce-v em{font-style:normal;color:#8a929c;font-weight:500}`,
    `#${DETAIL_PANEL_ID} .ce-rpt{color:#8a929c;font-weight:500;font-size:11px;margin-left:6px}`,
    `#${DETAIL_PANEL_ID} .ce-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;`,
    "vertical-align:1px}",
    `#${DETAIL_PANEL_ID} .ce-link{background:none;border:0;color:#4aa3ff;cursor:pointer;font-size:14px;`,
    "padding:2px 4px;border-radius:5px;width:22px;font-family:inherit}",
    `#${DETAIL_PANEL_ID} .ce-link:hover{background:rgba(74,163,255,.16)}`,
    `#${DETAIL_PANEL_ID} .ce-link:focus-visible{outline:2px solid #4aa3ff;outline-offset:1px}`,
    // 状态行的修改入口：↗ 是「打开报告」的链接语义（蓝），▾ 是「改状态」的动作
    // 语义（中性灰、hover 才提亮）—— 同一行里两个入口不抢同一种颜色。
    `#${DETAIL_PANEL_ID} .ce-link-mut{color:#b6bec9;font-size:13px}`,
    `#${DETAIL_PANEL_ID} .ce-link-mut:hover{background:rgba(255,255,255,.14);color:#eef2f7}`,
    `#${DETAIL_PANEL_ID} .ce-link-mut:focus-visible{outline:2px solid #4aa3ff;outline-offset:1px}`,
    // 动作区
    `#${DETAIL_PANEL_ID} .ce-acts{display:flex;gap:8px;margin-top:12px}`,
    `#${DETAIL_PANEL_ID} .ce-btn{flex:1;border:0;border-radius:9px;padding:9px 8px;font:inherit;`,
    "font-weight:600;font-size:12.5px;cursor:pointer;color:#fff;transition:filter .15s ease}",
    `#${DETAIL_PANEL_ID} .ce-btn:hover{filter:brightness(1.08)}`,
    `#${DETAIL_PANEL_ID} .ce-btn:focus-visible{outline:2px solid #fff;outline-offset:-3px}`,
    `#${DETAIL_PANEL_ID} .ce-btn-eval{background:#00c68d}`,
    `#${DETAIL_PANEL_ID} .ce-btn-quick{background:#7c5cff}`,
    `#${DETAIL_PANEL_ID} .ce-btn[disabled]{opacity:.6;cursor:default;filter:none}`,
    // 「评估本职位」分段：主按钮 + ▾ 菜单按钮（类名避开收起按钮的 .ce-toggle）
    `#${DETAIL_PANEL_ID} .ce-split{flex:1.35;display:inline-flex;align-items:stretch;border-radius:9px;overflow:hidden}`,
    `#${DETAIL_PANEL_ID} .ce-split .ce-btn{flex:1;border-radius:0;padding:9px 6px}`,
    `#${DETAIL_PANEL_ID} .ce-eval-toggle{width:24px;padding:0;border:0;border-left:1px solid rgba(0,0,0,.16);`,
    "background:#00b17e;color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;",
    "font-family:inherit;transition:filter .15s ease}",
    `#${DETAIL_PANEL_ID} .ce-eval-toggle:hover{filter:brightness(1.08)}`,
    `#${DETAIL_PANEL_ID} .ce-eval-toggle:focus-visible{outline:2px solid #fff;outline-offset:-3px}`,
    `#${DETAIL_PANEL_ID} .ce-eval-toggle[disabled]{opacity:.6;cursor:default;filter:none}`,
    // 收起态药丸
    `#${DETAIL_PANEL_ID} .ce-pill{display:none;align-items:center;gap:8px;padding:10px 12px}`,
    `#${DETAIL_PANEL_ID}.ce-collapsed .ce-pill{display:flex}`,
    `#${DETAIL_PANEL_ID} .ce-pill .ce-score{font-variant-numeric:tabular-nums;font-weight:700;`,
    "margin-left:auto;color:#eef2f7}",
    `#${DETAIL_PANEL_ID} .ce-expand{background:rgba(255,255,255,.1);border:0;color:#eef2f7;border-radius:6px;`,
    "padding:3px 8px;font-size:11px;cursor:pointer;font-family:inherit}",
    `#${DETAIL_PANEL_ID} .ce-expand:hover{background:rgba(255,255,255,.2)}`,
    "@media (prefers-reduced-motion:reduce){", `#${DETAIL_PANEL_ID} *,#${DETAIL_PANEL_ID} *::before,`,
    `#${DETAIL_PANEL_ID} *::after{transition:none!important;animation:none!important}}`,
  ].join("");

  // 骨架一次建好，之后只改 textContent/style，绝不重建节点 —— 换职位时拖拽位置与
  // 展开/收起态要保持不变。五行读数恒定存在，缺值走占位符，行结构不跳动。
  const PANEL_HTML = [
    '<div class="ce-bar">',
    '<span class="ce-grip" title="拖动">⠿</span>',
    '<span class="ce-title">career-ops</span>',
    '<button class="ce-web" type="button" title="在 Web 端打开这份职位报告" aria-label="在 Web 端打开职位报告">🌐</button>',
    '<button class="ce-toggle" type="button" title="收起" aria-label="收起浮窗">–</button>',
    "</div>",
    '<div class="ce-body">',
    '<div class="ce-row"><span class="ce-rail" data-r="report"></span><span class="ce-k">报告号</span>',
    '<span class="ce-v" data-v="report"></span><span></span></div>',
    '<div class="ce-row"><span class="ce-rail" data-r="eval"></span><span class="ce-k">已评估</span>',
    '<span class="ce-v" data-v="eval"></span>',
    '<button class="ce-link" type="button" data-link="eval" title="打开评估报告">↗</button></div>',
    '<div class="ce-row"><span class="ce-rail" data-r="quick"></span><span class="ce-k">快评</span>',
    '<span class="ce-v" data-v="quick"></span><span></span></div>',
    '<div class="ce-row"><span class="ce-rail" data-r="status"></span><span class="ce-k">状态</span>',
    '<span class="ce-v" data-v="status"></span>',
    '<button class="ce-link ce-link-mut" type="button" data-link="status" title="修改投递状态"',
    ' aria-haspopup="listbox" aria-expanded="false" aria-label="修改投递状态">▾</button></div>',
    '<div class="ce-row"><span class="ce-rail" data-r="checkup"></span><span class="ce-k">体检</span>',
    '<span class="ce-v" data-v="checkup"></span>',
    '<button class="ce-link" type="button" data-link="checkup" title="打开体检报告">↗</button></div>',
    '<div class="ce-acts">',
    `<span class="ce-split"><button class="ce-btn ce-btn-eval" type="button" id="${DETAIL_EVAL_BTN_ID}">评估本职位</button>`,
    `<button class="ce-eval-toggle" type="button" id="${DETAIL_EVAL_TOGGLE_ID}" title="选择本次评估用的 AI 工具" aria-label="选择本次评估用的 AI 工具" aria-haspopup="menu">${CHEVRON_SVG}</button></span>`,
    `<button class="ce-btn ce-btn-quick" type="button" id="${DETAIL_QUICK_BTN_ID}">快评</button>`,
    "</div></div>",
    '<div class="ce-pill">',
    '<span class="ce-dot" data-pill="dot"></span><span class="ce-k" data-pill="status"></span>',
    '<span class="ce-score" data-pill="score"></span>',
    '<button class="ce-expand" type="button" data-pill="expand">展开</button></div>',
  ].join("");

  let panelEl = null;
  let panelRefs = null;
  let panelCollapsed = false; // 收起态在本标签页内延续（位置不持久化，刷新回默认位）
  let panelSig = null; // 上次渲染的视图指纹，用于跳过无变化的重涂
  let panelReportNum = null; // ↗ 的去处，随当前职位更新

  function injectPanelStyles() {
    if (document.getElementById(DETAIL_PANEL_CSS_ID)) return;
    const s = document.createElement("style");
    s.id = DETAIL_PANEL_CSS_ID;
    s.textContent = PANEL_CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function setPanelCollapsed(c) {
    panelCollapsed = c;
    if (!panelEl) return;
    panelEl.classList.toggle("ce-collapsed", c);
    const t = panelRefs.toggle;
    t.textContent = c ? "+" : "–";
    t.title = c ? "展开" : "收起";
    t.setAttribute("aria-label", c ? "展开浮窗" : "收起浮窗");
  }

  function removeDetailPanel() {
    if (!panelEl) return;
    panelEl.remove();
    panelEl = null;
    panelRefs = null;
    panelSig = null;
    // 浮窗没了，压在上面的阅读弹窗也就没了载体（SPA 从详情页切回列表页时）。
    removeReader();
  }

  /** 完整评估：与旧固定按钮同一套流程（inline JD 直传 + 轮询收尾兜底）。 */
  function onPanelEvalClick(ev, choice) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    const btn = panelRefs && panelRefs.btnEval;
    const toggle = panelRefs && panelRefs.btnEvalToggle;
    if (!btn || detailEvaluating || btn.disabled) return;
    detailEvaluating = true;
    btn.disabled = true;
    if (toggle) toggle.disabled = true;
    btn.textContent = "评估中...";
    // 站点声明 evaluateInlineJd 时(猎聘等登录墙站),详情页评估直接带 DOM 提取
    // 的 JD 全文 + 雇主名,绕开服务端二次抓取;BOSS 不声明,行为保持原样。
    const extra = {};
    if (site.evaluateInlineJd) {
      const { title, text } = site.extractDetailJd();
      if (text) {
        extra.jdText = [title, text].filter(Boolean).join("\n").trim().slice(0, 12000);
        extra.company = site.extractPosterName();
        // 职位标题随 payload 一并带出，任务卡/台账标题才拼得出「公司 · 岗位」。
        if (title) extra.role = title;
      }
    }
    // 本次派发临时指定的 AI 工具 / 模型 / 账号（菜单 ▾）：只影响这一次，不改配置页。
    Object.assign(extra, evalChoiceFields(choice));
    sendSingleEvaluate(
      location.href,
      (err) => {
        detailEvaluating = false;
        btn.disabled = false;
        if (panelRefs && panelRefs.btnEvalToggle) panelRefs.btnEvalToggle.disabled = false;
        stopEvalPoll();
        renderDetailPanel();
        showToast(err, true);
      },
      extra
    );
    // 登记轮询收尾:SW 死亡等消息路径失效时,轮询保证按钮能恢复。
    startEvalPoll(location.href);
  }

  /** 快评：秒出分数，只读（不写 tracker/报告/CV）；分数落在快评行而非按钮上。 */
  function onPanelQuickClick() {
    const btn = panelRefs.btnQuick;
    if (quickEvaluating || btn.disabled) return;
    const { title, text } = site.extractDetailJd();
    if (!text) {
      showToast("快评：未能提取职位描述文本", true);
      return;
    }
    quickEvaluating = true;
    btn.disabled = true;
    btn.textContent = "快评中...";
    sendQuickEval({ url: location.href, title, text, poster: site.extractPosterName() }, (err) => {
      quickEvaluating = false;
      btn.disabled = false;
      btn.textContent = "快评";
      showQuickError(err);
    });
  }

  function buildDetailPanel() {
    injectPanelStyles();
    const el = document.createElement("div");
    el.id = DETAIL_PANEL_ID;
    el.innerHTML = PANEL_HTML;
    document.body.appendChild(el);
    panelEl = el;
    const q = (sel) => el.querySelector(sel);
    panelRefs = {
      bar: q(".ce-bar"),
      toggle: q(".ce-toggle"),
      web: q(".ce-web"),
      btnEval: el.querySelector(`#${DETAIL_EVAL_BTN_ID}`),
      btnEvalToggle: el.querySelector(`#${DETAIL_EVAL_TOGGLE_ID}`),
      btnQuick: el.querySelector(`#${DETAIL_QUICK_BTN_ID}`),
      rails: { report: q('[data-r="report"]'), eval: q('[data-r="eval"]'), quick: q('[data-r="quick"]'), status: q('[data-r="status"]'), checkup: q('[data-r="checkup"]') },
      vals: { report: q('[data-v="report"]'), eval: q('[data-v="eval"]'), quick: q('[data-v="quick"]'), status: q('[data-v="status"]'), checkup: q('[data-v="checkup"]') },
      links: { eval: q('[data-link="eval"]'), status: q('[data-link="status"]'), checkup: q('[data-link="checkup"]') },
      pill: { dot: q('[data-pill="dot"]'), status: q('[data-pill="status"]'), score: q('[data-pill="score"]'), expand: q('[data-pill="expand"]') },
    };

    // 拖拽：只有标题栏是热区；切成 left/top 定位才能自由移动，位置不写进 storage。
    let drag = null;
    panelRefs.bar.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".ce-toggle, .ce-web")) return; // 按钮不该顺手把面板拖走
      const r = el.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      el.style.right = "auto";
      el.style.left = `${r.left}px`;
      el.style.top = `${r.top}px`;
      panelRefs.bar.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    panelRefs.bar.addEventListener("pointermove", (e) => {
      if (!drag) return;
      el.style.left = `${e.clientX - drag.dx}px`;
      el.style.top = `${e.clientY - drag.dy}px`;
    });
    const endDrag = () => {
      drag = null;
    };
    panelRefs.bar.addEventListener("pointerup", endDrag);
    panelRefs.bar.addEventListener("pointercancel", endDrag);

    panelRefs.toggle.addEventListener("click", () => setPanelCollapsed(!panelCollapsed));
    // 面板级 Web 端入口（ADR-0078 修订）：行级 ↗ 是页内弹窗阅读，🌐 是切去 web 端
    // 的这份职位报告（/report/{n}，num 来自已评估行，未评估为 null）；无报告号时
    // SW 兜底进 /pipeline 收件箱。目标解析走 open-report 同一条链（复用已开标签页 →
    // 前端路由优先 → 双兜底），这里只管发消息与兜底报错。
    panelRefs.web.addEventListener("click", () => {
      sendMsg({ type: "open-web", num: panelReportNum || null }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          showToast(res && res.error ? res.error : "Web 端打不开：本地 web 服务可能未运行", true);
        }
      });
    });
    panelRefs.pill.expand.addEventListener("click", () => setPanelCollapsed(false));
    panelRefs.btnEval.addEventListener("click", (ev) => onPanelEvalClick(ev, null));
    panelRefs.btnEvalToggle.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (detailEvaluating || panelRefs.btnEvalToggle.disabled) return;
      openEvalMenu(panelRefs.btnEvalToggle, (choice) => onPanelEvalClick(null, choice));
    });
    panelRefs.btnQuick.addEventListener("click", onPanelQuickClick);
    // 详情页读报告的主路径：页内弹窗（ADR-0074），不再把用户丢到另一个标签页。
    for (const name of ["eval", "checkup"]) {
      panelRefs.links[name].addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openReader(name === "checkup" ? "checkup" : "report", panelReportNum);
      });
    }
    // 状态行的 ▾：与列表卡胶囊共用同一份选项与写回链路（POST /api/status），
    // 区别只在写谁 —— 这里按本页 URL 对应的 tracker 行写（即浮窗显示的那一行），
    // 乐观更新、失败回退和 5s 撤销窗口都复用 writeCardStatus。
    panelRefs.links.status.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const key = normalizeUrl(location.href);
      const entry = evaluated[key];
      if (!entry || entry.reportNum == null) return;
      toggleStatusMenu(panelRefs.links.status, entry.status || "", (raw) => {
        writeCardStatus(key, raw, { undoable: true });
      });
    });
    setPanelCollapsed(panelCollapsed);
  }

  /**
   * 一行的视图态 → DOM。缺值走 <em> 占位符（纯层用 PLACEHOLDER_* 表达缺值），
   * ↗ 用 visibility 而非移除，保证列宽不因为哪一行有值而跳。
   */
  function paintRow(name, row) {
    panelRefs.rails[name].style.background = row.color;
    const v = panelRefs.vals[name];
    v.textContent = "";
    if (row.dot) {
      const d = document.createElement("span");
      d.className = "ce-dot";
      d.style.background = row.color;
      v.appendChild(d);
    }
    const isPlaceholder = !row.text || row.text === PANEL.PLACEHOLDER_STATUS || row.text === PANEL.PLACEHOLDER_DASH;
    if (isPlaceholder) {
      const em = document.createElement("em");
      em.textContent = row.text || PANEL.PLACEHOLDER_DASH;
      v.appendChild(em);
    } else {
      v.appendChild(document.createTextNode(row.text));
    }
    v.title = row.title || "";
    const link = panelRefs.links[name];
    if (link) {
      link.style.visibility = row.openable ? "visible" : "hidden";
      // 悬停提示落在真正可点的行尾按钮上（而不是只落在读数上），提示与点击目标对齐；
      // 没给 title 的行（已评估）保留骨架里的静态文案，不拿空串把它抹掉。
      // 状态行的 row.title 是「状态：Applied」这类读数说明，挂到 ▾ 上会把动作提示
      // 顶掉，所以 ▾ 的「修改投递状态」留在骨架里不动。
      if (row.title && name !== "status") link.title = row.title;
    }
  }

  function renderDetailPanel() {
    if (!site || !PANEL) return; // 纯层缺失（异常注入顺序）→ 静默不提供浮窗，同 SCAN 口径
    if (!site.isDetailPath(location.pathname)) {
      removeDetailPanel();
      return;
    }
    const key = normalizeUrl(location.href);
    const view = PANEL.panelView({ entry: evaluated[key] || null, quick: quickMap[key] || null });
    // 同一职位、同一状态不重涂：MutationObserver 在懒加载页上打得很密。
    // panelEl 还要确认仍在 DOM 里：站点 SPA 如果把 body 直接子节点摘掉重装，光判变量
    // 非空会让浮窗永不重建（与 ensureReader 同一个口径）。
    const sig = [
      key,
      view.reportRow.text,
      view.evalRow.text,
      view.evalRow.reportNum,
      view.quickRow.text,
      view.statusRow.text,
      view.checkupRow.text,
      view.evalBtnLabel,
      detailEvaluating,
      view.pill.scoreText,
    ].join("|");
    if (panelEl && document.body.contains(panelEl) && sig === panelSig) return;
    if (!panelEl || !document.body.contains(panelEl)) buildDetailPanel();
    panelSig = sig;
    panelReportNum = view.evalRow.reportNum;
    paintRow("report", view.reportRow);
    paintRow("eval", view.evalRow);
    paintRow("quick", view.quickRow);
    paintRow("status", view.statusRow);
    paintRow("checkup", view.checkupRow);
    if (!detailEvaluating) panelRefs.btnEval.textContent = view.evalBtnLabel;
    panelRefs.pill.dot.style.background = view.pill.dotColor;
    panelRefs.pill.status.textContent = view.pill.statusText;
    panelRefs.pill.score.textContent = view.pill.scoreText;
    panelRefs.pill.score.style.color = view.pill.scoreColor;
  }

  // ---- 页内阅读弹窗（ADR-0074）-----------------------------------------
  //
  // 详情页读报告的主路径：点浮窗行尾 ↗ 就在本页弹出居中 modal，不再把用户丢到另一个
  // 标签页（ADR-0055 的跳转降级为标题栏的「在 web 端打开」次要出口）。
  //   • 评估报告（markdown）→ 纯层 mdToHtml 渲染；正文浅色阅读版式，不跟随 web 端的深色
  //     主题（阅读体验跟这个页面绑定，不跟另一个产品的主题色绑定），右侧目录默认展开。
  //   • 体检报告（自包含 HTML）→ iframe srcdoc + sandbox=""：无脚本、不透明源，第三方
  //     生成的 HTML 只当数据读，绝不进本页 DOM。
  // 正文一律经 background 代取（https 页面 fetch http://localhost 被混合内容规则拦下）。
  // 类名带 cr- 前缀且每条规则锁在 #career-ext-reader 之下 —— 同浮窗的样式隔离纪律。
  const READER_ID = "career-ext-reader";
  const READER_CSS_ID = "career-ext-reader-css";

  const READER_CSS = [
    `#${READER_ID}{position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;`,
    "padding:32px;background:rgba(9,11,15,.62);backdrop-filter:blur(2px);",
    'font-family:system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}',
    `#${READER_ID}.cr-open{display:flex}`,
    `#${READER_ID} *,#${READER_ID} *::before,#${READER_ID} *::after{box-sizing:border-box;margin:0}`,
    `#${READER_ID} .cr-modal{width:min(1120px,80vw);height:min(880px,85vh);display:flex;flex-direction:column;`,
    "background:#fff;border-radius:16px;overflow:hidden;border:1px solid rgba(0,0,0,.18);",
    "box-shadow:0 24px 60px rgba(0,0,0,.45)}",
    // 标题栏 —— 唯一保留深色 chrome 的地方
    `#${READER_ID} .cr-bar{display:flex;align-items:center;gap:10px;padding:11px 14px;flex:0 0 auto;`,
    "background:rgba(18,22,28,.97);color:#eef2f7}",
    `#${READER_ID} .cr-kind{font-size:11px;font-weight:700;letter-spacing:.04em;padding:3px 9px;border-radius:999px;`,
    "background:rgba(255,255,255,.12);color:#eef2f7;flex:0 0 auto}",
    `#${READER_ID} .cr-kind-eval{background:rgba(0,198,141,.2);color:#00c68d}`,
    `#${READER_ID} .cr-kind-check{background:rgba(255,203,82,.2);color:#ffcb52}`,
    `#${READER_ID} .cr-title{font-size:13px;font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
    `#${READER_ID} .cr-rpt{color:#8a929c;font-size:12px;font-variant-numeric:tabular-nums;flex:0 0 auto}`,
    `#${READER_ID} .cr-act{appearance:none;-webkit-appearance:none;border:1px solid rgba(255,255,255,.14);`,
    "background:rgba(255,255,255,.06);color:#eef2f7;border-radius:7px;padding:4px 9px;font-size:11.5px;",
    "cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-family:inherit;flex:0 0 auto}",
    `#${READER_ID} .cr-act:hover{background:rgba(255,255,255,.16)}`,
    `#${READER_ID} .cr-act[hidden]{display:none}`,
    `#${READER_ID} .cr-close{appearance:none;-webkit-appearance:none;border:0;background:rgba(255,255,255,.08);`,
    "color:#eef2f7;width:26px;height:26px;border-radius:7px;cursor:pointer;font-size:16px;line-height:1;",
    "display:grid;place-items:center;font-family:inherit;flex:0 0 auto}",
    `#${READER_ID} .cr-close:hover{background:rgba(255,255,255,.18)}`,
    `#${READER_ID} .cr-act:focus-visible,#${READER_ID} .cr-close:focus-visible,#${READER_ID} .cr-toc-i:focus-visible{`,
    "outline:2px solid #4aa3ff;outline-offset:1px}",
    // 正文区：恒定 flex，iframe / 滚动区才拿得到确定高度
    `#${READER_ID} .cr-body{flex:1 1 auto;display:flex;overflow:hidden;background:#f7f8fa}`,
    `#${READER_ID} .cr-scroll{flex:1 1 auto;overflow:auto;min-width:0}`,
    `#${READER_ID} .cr-body iframe{display:block;width:100%;height:100%;border:0;background:#f7f8fa}`,
    `#${READER_ID} .cr-load,#${READER_ID} .cr-err{flex:1;display:grid;place-items:center;padding:28px;`,
    "color:#6b7280;font-size:13px;text-align:center;line-height:1.6}",
    `#${READER_ID} .cr-err{color:#b42318}`,
    // 右侧目录（默认展开，标题栏一键收起）
    `#${READER_ID} .cr-toc{flex:0 0 220px;overflow:auto;background:#fff;border-left:1px solid #e5e7eb;padding:16px 12px}`,
    `#${READER_ID}.cr-toc-off .cr-toc{display:none}`,
    `#${READER_ID} .cr-toc h4{margin:0 0 10px;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#6b7280}`,
    `#${READER_ID} .cr-toc-i{display:block;font-size:12.5px;color:#374151;padding:5px 8px;border-radius:6px;`,
    "border-left:2px solid transparent;line-height:1.4;cursor:pointer;background:none;border-top:0;border-right:0;",
    "border-bottom:0;width:100%;text-align:left;font-family:inherit}",
    `#${READER_ID} .cr-toc-i:hover{background:#eef2f7}`,
    `#${READER_ID} .cr-toc-i.cr-l3{padding-left:18px;font-size:12px;color:#6b7280}`,
    `#${READER_ID} .cr-toc-i.cr-active{background:#eaf1ff;color:#2b5fd9;border-left-color:#3370ff;font-weight:600}`,
    // 评估报告阅读版式 —— 浅色，与体检报告的卡片语言对齐
    `#${READER_ID} .cr-md{max-width:880px;margin:0 auto;padding:28px 20px 48px;color:#1f2329;line-height:1.65}`,
    `#${READER_ID} .cr-md h1{font-size:23px;margin:0 0 10px;padding-bottom:12px;border-bottom:2px solid #3370ff}`,
    `#${READER_ID} .cr-md h2{font-size:17px;margin:26px 0 10px;border-left:4px solid #3370ff;padding-left:10px;scroll-margin-top:12px}`,
    `#${READER_ID} .cr-md h3{font-size:15px;margin:18px 0 8px;color:#374151;scroll-margin-top:12px}`,
    `#${READER_ID} .cr-md h4{font-size:14px;margin:14px 0 6px;color:#4b525b}`,
    `#${READER_ID} .cr-md p{font-size:14px;margin:8px 0;color:#374151}`,
    `#${READER_ID} .cr-md ul,#${READER_ID} .cr-md ol{margin:8px 0 8px 22px;padding:0}`,
    `#${READER_ID} .cr-md li{font-size:14px;margin:4px 0;color:#374151}`,
    `#${READER_ID} .cr-md hr{border:0;border-top:1px solid #e5e7eb;margin:22px 0}`,
    `#${READER_ID} .cr-md a{color:#3370ff;text-decoration:none;border-bottom:1px solid rgba(51,112,255,.3)}`,
    `#${READER_ID} .cr-md code{background:#eef0f3;border-radius:4px;padding:1px 5px;font-size:12.5px;`,
    "font-family:ui-monospace,Consolas,monospace;color:#b3261e}",
    `#${READER_ID} .cr-md pre{background:#1f2329;color:#e6e9ef;border-radius:10px;padding:14px 16px;overflow:auto;`,
    "font-size:12.5px;line-height:1.55}",
    `#${READER_ID} .cr-md pre code{background:none;color:inherit;padding:0}`,
    `#${READER_ID} .cr-md details{margin:10px 0}`,
    `#${READER_ID} .cr-md summary{cursor:pointer;font-size:12.5px;color:#6b7280;user-select:text}`,
    `#${READER_ID} .cr-md details[open]>summary{margin-bottom:8px}`,
    `#${READER_ID} .cr-md table{width:100%;border-collapse:collapse;margin:12px 0;background:#fff;font-size:13.5px;`,
    "border:1px solid #e5e7eb;border-radius:8px;overflow:hidden}",
    `#${READER_ID} .cr-md th{background:#eef2f7;text-align:left;font-weight:600;color:#374151;width:34%}`,
    `#${READER_ID} .cr-md th,#${READER_ID} .cr-md td{padding:9px 12px;border-bottom:1px solid #eef0f3;vertical-align:top}`,
    `#${READER_ID} .cr-md tr:last-child td{border-bottom:0}`,
    `#${READER_ID} .cr-md blockquote{margin:10px 0;padding:8px 14px;background:#fff8e6;border-left:4px solid #f0a020;`,
    "border-radius:0 8px 8px 0;font-size:14px;color:#5c4a1e}",
    // 报告头部元信息网格
    `#${READER_ID} .cr-kvs{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:6px 18px;`,
    "background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px 18px;margin:0 0 18px}",
    `#${READER_ID} .cr-kv{display:flex;gap:8px;font-size:13px;line-height:1.6}`,
    `#${READER_ID} .cr-kv b{color:#6b7280;font-weight:600;flex:0 0 auto}`,
    `#${READER_ID} .cr-kv span{color:#1f2329;word-break:break-all}`,
    "@media (prefers-reduced-motion:reduce){", `#${READER_ID} *,#${READER_ID} *::before,`,
    `#${READER_ID} *::after{transition:none!important;animation:none!important}}`,
  ].join("");

  // 弹窗只建一次、常驻 DOM（靠 display 开关）：重建会把已取回的正文再 fetch 一遍，
  // 也抹不掉用户的展开/收起轨迹。
  const READER_HTML = [
    '<div class="cr-modal" role="dialog" aria-modal="true">',
    '<div class="cr-bar">',
    '<span class="cr-kind" data-r="kind"></span>',
    '<span class="cr-title" data-r="title"></span>',
    '<span class="cr-rpt" data-r="rpt"></span>',
    '<button class="cr-act" type="button" data-r="toc" hidden>☰ 目录</button>',
    '<button class="cr-act" type="button" data-r="web" title="在本地 web 端打开">↗ 在 web 端打开</button>',
    '<button class="cr-close" type="button" data-r="close" aria-label="关闭报告弹窗">×</button>',
    "</div>",
    '<div class="cr-body" data-r="body"></div>',
    "</div>",
  ].join("");

  let readerEl = null;
  let readerRefs = null;
  let readerOpen = false;
  let readerKind = null; // "report" | "checkup"
  let readerNum = null;
  let readerLastTrigger = null;
  let readerPrevOverflow = ""; // 打开前的 body.style.overflow，关闭时原样归还
  let readerReqSeq = 0; // 只认最后一次请求：连点两个 ↗ 时，旧响应不能盖新正文
  let readerKeyWired = false;

  function ensureReader() {
    if (readerEl && document.body.contains(readerEl)) return;
    if (!document.getElementById(READER_CSS_ID)) {
      const s = document.createElement("style");
      s.id = READER_CSS_ID;
      s.textContent = READER_CSS;
      (document.head || document.documentElement).appendChild(s);
    }
    const el = document.createElement("div");
    el.id = READER_ID;
    el.innerHTML = READER_HTML;
    document.body.appendChild(el);
    readerEl = el;
    const q = (sel) => el.querySelector(sel);
    readerRefs = {
      modal: q(".cr-modal"),
      kind: q('[data-r="kind"]'),
      title: q('[data-r="title"]'),
      rpt: q('[data-r="rpt"]'),
      tocBtn: q('[data-r="toc"]'),
      webBtn: q('[data-r="web"]'),
      closeBtn: q('[data-r="close"]'),
      body: q('[data-r="body"]'),
    };
    readerRefs.closeBtn.addEventListener("click", closeReader);
    readerRefs.tocBtn.addEventListener("click", () => el.classList.toggle("cr-toc-off"));
    // 次要出口：弹窗是主阅读路径，但回 web 端看完整页（那里有导航与操作区）仍保留。
    readerRefs.webBtn.addEventListener("click", () => openReport(readerNum, null, readerKind));
    // 点遮罩本身（不是 modal）也算关 —— 但只有落在遮罩自身体才关，不抢正文里的点击。
    el.addEventListener("click", (e) => {
      if (e.target === el) closeReader();
    });
    if (!readerKeyWired) {
      // 挂在 document 而不是弹窗上：弹窗内只有一个按钮时 Tab 很容易跑到遮罩后面，
      // 那里根本没焦点、弹窗自己的监听器也听不到。
      document.addEventListener("keydown", readerKeydown, true);
      readerKeyWired = true;
    }
  }

  function readerKeydown(e) {
    if (!readerOpen) return;
    if (e.key === "Escape") {
      closeReader();
      return;
    }
    if (e.key !== "Tab") return;
    const f = readerRefs.modal.querySelectorAll(`button:not([hidden]),.cr-toc-i,a`);
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (!readerEl.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
      return;
    }
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
    // 已知局限：sandboxed iframe 内是嵌套浏览上下文，本页的监听器看不到它内部的焦点，
    // Tab 从 iframe 里出来时会落到弹窗外 —— 浏览器标准行为（无脚本沙箱无法反向接管
    // 焦点），不在正式代码里绕。
  }

  function openReader(kind, num) {
    if (!PANEL || !num) return; // 纯层缺失 → 不渲染（宁可不读，也不把未转义的报告灌进页面）
    const nextKind = kind === "checkup" ? "checkup" : "report";
    const nextNum = String(num);
    // 重入守卫：同一份报告重复点开（评估收尾自动弹 + 用户手点 ↗ 会撞上）直接返回 ——
    // 不短路的话下面会把“已是 hidden 的 overflow”当成打开前的原值抢下来，关掉弹窗后
    // 页面再也滚不动，焦点归还也会落到弹窗自己内部的节点上。
    if (readerOpen && readerKind === nextKind && readerNum === nextNum) return;
    // 换读另一份：先按正确顺序归还 overflow / 焦点 / 在途请求，再重新打开。
    if (readerOpen) closeReader();
    ensureReader();
    readerKind = nextKind;
    readerNum = nextNum;
    readerLastTrigger = document.activeElement;
    readerEl.classList.remove("cr-toc-off");
    readerRefs.kind.textContent = readerKind === "checkup" ? "公司体检" : "评估报告";
    readerRefs.kind.className = "cr-kind " + (readerKind === "checkup" ? "cr-kind-check" : "cr-kind-eval");
    readerRefs.title.textContent = "…加载中";
    readerRefs.rpt.textContent = `#${readerNum}`;
    readerRefs.tocBtn.hidden = readerKind !== "report";
    readerRefs.body.innerHTML = '<div class="cr-load">加载中…</div>';
    readerEl.classList.add("cr-open");
    readerOpen = true;
    // 遮罩期间锁背景滚动；归还时写回原来的 inline 值而不是直接清空 —— 站点可能本来就设了。
    readerPrevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    readerRefs.closeBtn.focus();
    const seq = ++readerReqSeq;
    sendMsg({ type: "fetch-report-content", num: readerNum, kind: readerKind }, (res) => {
      if (seq !== readerReqSeq) return; // 已关 / 已在读另一份 —— 这一份到手也没用了
      if (chrome.runtime.lastError || !res || !res.ok) {
        readerRefs.title.textContent = "…加载失败";
        readerRefs.body.innerHTML = "";
        const err = document.createElement("div");
        err.className = "cr-err";
        // 文案口径在纯层：页面没重载扩展时，跑着的还是旧 service worker，它会把这条
        // 消息当成未知类型回一句英文黑话 —— readerErrorText 把它翻成「去重载扩展」。
        err.textContent = PANEL.readerErrorText(res, "本地报告打不开：本地 web 服务可能未运行");
        readerRefs.body.appendChild(err);
        return;
      }
      renderReaderBody(readerKind, res.text || "");
    });
  }

  function renderReaderBody(kind, text) {
    const scroll = document.createElement("div");
    scroll.className = "cr-scroll";
    readerRefs.body.innerHTML = "";

    if (kind === "checkup") {
      // 体检报告是台账里那份自包含 HTML：无脚本、不透明源，只当数据读。
      const t = (/<title>([^<]*)<\/title>/.exec(text) || [])[1] || "公司体检报告";
      readerRefs.title.textContent = t.trim();
      const f = document.createElement("iframe");
      f.setAttribute("sandbox", "");
      f.setAttribute("title", t.trim());
      f.srcdoc = text;
      scroll.appendChild(f);
      readerRefs.body.appendChild(scroll);
      return;
    }

    const h1 = /^#\s+(.*)$/m.exec(text);
    readerRefs.title.textContent = (h1 ? h1[1].replace(/^Evaluation:\s*/, "").trim() : "") || "评估报告";
    const rendered = PANEL.mdToHtml(text);
    const box = document.createElement("div");
    box.className = "cr-md";
    // 安全前提在纯层：mdToHtml 先整体转义再上标记，报告里任何 HTML 都只当文字。
    box.innerHTML = rendered.html;
    scroll.appendChild(box);
    readerRefs.body.appendChild(scroll);

    if (!rendered.toc.length) {
      readerRefs.tocBtn.hidden = true; // 这份报告没 h2/h3，目录开关也就没意义
      return;
    }
    const aside = document.createElement("aside");
    aside.className = "cr-toc";
    const h4 = document.createElement("h4");
    h4.textContent = "目录";
    aside.appendChild(h4);
    for (const t of rendered.toc) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "cr-toc-i" + (t.level === 3 ? " cr-l3" : "");
      b.textContent = t.text; // 纯文本走 textContent，不再走一次 innerHTML
      b.dataset.t = t.id;
      b.addEventListener("click", () => {
        const target = box.querySelector(`#${CSS.escape(t.id)}`);
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      aside.appendChild(b);
    }
    readerRefs.body.appendChild(aside);

    // 滚动时高亮当前节：抽成函数，渲染完先跑一次（否则刚打开时目录无一高亮）。
    const markActiveToc = () => {
      const hs = box.querySelectorAll("h2,h3");
      let act = null;
      for (const h of hs) {
        if (h.getBoundingClientRect().top <= 140) act = h;
        else break;
      }
      for (const b of aside.querySelectorAll(".cr-toc-i")) {
        b.classList.toggle("cr-active", !!act && b.dataset.t === act.id);
      }
    };
    scroll.addEventListener("scroll", markActiveToc, { passive: true });
    markActiveToc();
  }

  function closeReader() {
    if (!readerEl || !readerOpen) return;
    readerEl.classList.remove("cr-open");
    readerOpen = false;
    readerReqSeq++; // 在途响应到此作废
    document.body.style.overflow = readerPrevOverflow || "";
    // 立刻放掉正文（尤其是 iframe）：体检 HTML 的文档上下文不该在关掉后还挂着。
    readerRefs.body.innerHTML = "";
    if (readerLastTrigger && document.body.contains(readerLastTrigger)) readerLastTrigger.focus();
    readerLastTrigger = null;
  }

  /** 离开详情页（SPA 导航到列表）时连同弹窗一起摘掉，不留一个压在列表页上的遮罩。 */
  function removeReader() {
    if (!readerEl) return;
    closeReader();
    readerEl.remove();
    readerEl = null;
    readerRefs = null;
  }

  function refreshQuick() {
    return new Promise((resolve) => {
      sendMsg({ type: "get-quick" }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          resolve(false);
          return;
        }
        quickMap = res.map || {};
        applyAllInjections();
        resolve(true);
      });
    });
  }

  // 统一重置所有评估动作(浮窗内的评估按钮 + BOSS 列表右栏按钮)。幂等:浮窗
  // 不在 DOM 时(如 SPA 导航后)无操作,评估中的按钮恢复可点 —— 文案交给
  // panelView,已评估过的职位恢复后显示「重新评估」而不是硬写回「评估本职位」。
  function settleButtons() {
    detailEvaluating = false;
    if (panelRefs) {
      panelRefs.btnEval.disabled = false;
      if (panelRefs.btnEvalToggle) panelRefs.btnEvalToggle.disabled = false;
      renderDetailPanel();
    }
    const listBtn = site.ids && document.getElementById(site.ids.listEvalBtn);
    if (listBtn) {
      setEvalSplitDisabled(listBtn, false);
      listBtn.disabled = false;
      listBtn.textContent = "评估本职位";
    }
    // 每卡按钮（三家列表页 / 收藏页）也要一并解锁，否则评估完成后那一排按钮
    // 永远停在「评估中…」。
    resetCardButtons();
    // 收尾后任务已出池：立刻问一次，让「评估中」胶囊换成真实状态，而不是等下一轮
    // 3s 轮询（那 3 秒里卡片会同时没有临时态、也还没有新状态）。
    refreshActiveRuns();
  }

  function stopEvalPoll() {
    if (evalPollTimer) {
      clearInterval(evalPollTimer);
      evalPollTimer = null;
    }
    evalPollUrl = null;
  }

  // ---- 卡片评估收尾（按 URL 逐个，支持并发池排队） ---------------------------
  //
  // 详情页/右栏按钮仍走上面的单槽 evalPollUrl（detailEvaluating 一次一个）；卡片
  // 评估允许多个在飞（ADR-0014 排队），收尾按 URL 逐个裁决，互不覆盖。

  function stopCardEvalPollTimer() {
    if (cardEvalPollTimer) {
      clearInterval(cardEvalPollTimer);
      cardEvalPollTimer = null;
    }
  }

  /** 单张卡的按钮收尾：出在飞集合、恢复按钮。toast 可选（轮询到期用）。 */
  function settleCardEval(key, toast) {
    cardEvalsInFlight.delete(key);
    bulkEvalKeys.delete(key);
    const btn = cardEvalBtns.get(key);
    cardEvalBtns.delete(key);
    if (btn) {
      btn.disabled = false;
      btn.textContent = "评估";
    }
    if (toast) showToast(toast, true);
  }

  /** 批量评估派发的卡收尾：只解锁按钮 + 刷快照，不逐张自动弹报告。 */
  function finalizeBulkEval(key) {
    cardEvalPolls.delete(key);
    settleCardEval(key, null);
    refreshActiveRuns();
  }

  /**
   * 一张卡的评估完成：解锁按钮 + 刷临时态 + 开报告（与 finalizeDetail 列表页分支
   * 同一手势：完成后直接看报告，不再多问一次）。
   */
  function finalizeCardEval(key) {
    cardEvalPolls.delete(key);
    settleCardEval(key, null);
    refreshActiveRuns();
    const entry = evaluated[key];
    if (entry) {
      openReport(
        entry.reportNum,
        (res) => {
          const where = res.mode === "created" ? "已在新标签页打开" : "已在本地 web 端打开";
          showToast(`已评估 ${entry.score || ""}，报告 #${entry.reportNum}，${where}`.trim());
        },
        "report"
      );
    }
  }

  /**
   * 卡片评估的收尾轮询（多 URL）。与详情页轮询同教训：evaluated-updated 消息路径
   * 依赖 background SW 存活，SW 被终止后消息永不送达 → 按钮卡「评估中」；此轮询
   * 每 3s 拉一次评估地图，命中即 finalizeCardEval 收尾。240 次（12min）到期裁决
   * 在纯层：必须解锁该卡按钮并告知，不能只停轮询。
   *
   * 2026-11-11：到期计数遇到「该 URL 还在 /api/active-runs 里（评估中/排队中）」时
   * 清零续期。之前按墙上时间硬算 12min，而单槽 FIFO 队列的排队时长只取决于积压 ——
   * 实测一次评估排队 49.4min，同批派发的卡片全部在任务仍合法排队时被误报「超时」。
   */
  function startCardEvalPoll(key) {
    cardEvalPolls.set(key, 0);
    if (cardEvalPollTimer) return;
    cardEvalPollTimer = trackTimer(setInterval(async () => {
      if (!cardEvalPolls.size) {
        stopCardEvalPollTimer();
        return;
      }
      await refreshEvaluated();
      for (const [url, tries] of [...cardEvalPolls]) {
        if (evaluated[url]) {
          if (msgEvalKeys.has(url)) finalizeMsgEval(url);
          else if (chatEvalKeys.has(url)) finalizeChatEval(url);
          else if (bulkEvalKeys.has(url)) finalizeBulkEval(url);
          else finalizeCardEval(url);
          continue;
        }
        const n = tries + 1;
        const verdict = CHIPS && CHIPS.evalPollVerdict ? CHIPS.evalPollVerdict(n, undefined, runInPool(url)) : null;
        if (verdict && verdict.stop) {
          cardEvalPolls.delete(url);
          if (msgEvalKeys.has(url)) settleMsgEval(url, verdict.toast);
          else if (chatEvalKeys.has(url)) settleChatEval(url, verdict.toast);
          else settleCardEval(url, verdict.toast);
        } else {
          cardEvalPolls.set(url, verdict && verdict.reset ? 0 : n);
        }
      }
      if (!cardEvalPolls.size) stopCardEvalPollTimer();
    }, 3000));
  }

  /**
   * 评估中轮询收尾兜底。evaluated-updated 消息路径依赖 background SW 存活,
   * SW 被 Chrome 终止(空闲 30s)后消息永不送达 → 按钮卡"评估中";此轮询每 3s
   * 拉一次评估地图(get-evaluated 消息本身会唤醒 SW),命中即 finalizeDetail 收尾。
   * 与消息路径互补:任意一条先命中都安全 —— settleButtons 幂等,收尾时停轮询,
   * 不会双弹 toast/confirm。240 次(12min)是「失联」上限：任务仍在池里时清零续期
   * （2026-11-11 实测排队可达 49min），只剩「不在池里且没有报告」才累计到 12min。
   */
  function startEvalPoll(url) {
    evalPollUrl = url;
    if (evalPollTimer) return;
    let tries = 0;
    evalPollTimer = trackTimer(setInterval(async () => {
      tries++;
      if (!evalPollUrl) {
        stopEvalPoll();
        return;
      }
      await refreshEvaluated();
      if (evalPollUrl && evaluated[normalizeUrl(evalPollUrl)]) {
        finalizeDetail();
        return;
      }
      // 详情页/右栏没有列表卡，startActiveRunsPoll 的每跳闸门（要求有卡）不成立，
      // 快照不会自己刷新 —— 这里每跳自己拉一次，才知道任务还在不在池里。
      await refreshActiveRuns();
      // 到期裁决在纯层：只停轮询不解锁的话，按钮永远停在「评估中」，之后
      // 所有卡片的「评估」点击永远无反应（2026-11-10 个人中心感兴趣列表实测）。
      // 仍在池里（评估中/排队中）→ 续期，不按墙上时间误报超时（同卡片轮询）。
      const inPool = evalPollUrl ? runInPool(normalizeUrl(evalPollUrl)) : false;
      const verdict = CHIPS && CHIPS.evalPollVerdict ? CHIPS.evalPollVerdict(tries, undefined, inPool) : null;
      if (verdict && verdict.stop) {
        stopEvalPoll();
        if (verdict.settle) settleButtons();
        if (verdict.toast) showToast(verdict.toast, true);
      } else if (verdict && verdict.reset) {
        tries = 0;
      }
    }, 3000));
  }

  // Reset the detail button once the evaluated map comes back fresh.
  function finalizeDetail() {
    // 评估中的职位可能是 detail 页(固定按钮)或 BOSS 列表右栏(被选中职位),用
    // 轮询登记的真实 URL 查命中,而不是 location.href(列表页时不是职位 URL)。
    const key = evalPollUrl ? normalizeUrl(evalPollUrl) : normalizeUrl(location.href);
    const entry = evaluated[key];
    settleButtons();
    stopEvalPoll();
    if (entry) {
      // 评估完成自动打开报告（用户确认过的手势：单职位评估结束后直接看报告，
      // 不再弹 confirm 让用户多点一次；confirm 在后台标签页还可能被浏览器拦截）。
      // 详情页浮窗在场 → 就地开页内阅读弹窗（主路径，ADR-0074）；列表页没有浮窗
      // 载体 → 仍按 ADR-0055 跳转，文案按实际落点写（复用 web 端 / 新开标签页）。
      const onDetailPage = !!(site && site.isDetailPath) && site.isDetailPath(location.pathname);
      setTimeout(() => {
        if (onDetailPage && PANEL) {
          openReader("report", entry.reportNum);
          showToast(`已评估 ${entry.score || ""}，报告 #${entry.reportNum}`.trim());
          return;
        }
        openReport(
          entry.reportNum,
          (res) => {
            const where = res.mode === "created" ? "已在新标签页打开" : "已在本地 web 端打开";
            showToast(`已评估 ${entry.score || ""}，报告 #${entry.reportNum}，${where}`.trim());
          },
          "report"
        );
      }, 400);
    }
  }

  // ---- selection sync (list cards) ------------------------------------------

  function syncSelection() {
    const urls = [];
    document.querySelectorAll(site.cardSelector).forEach((card) => {
      if (!site.cardIsList(card)) return;
      const key = normalizeUrl(site.cardUrl(card) || "");
      if (key && selectedKeys.has(key)) {
        const u = site.cardUrl(card);
        if (u) urls.push(u);
      }
    });
    sendMsg({ type: "selection-update", urls });
  }

  // ---- evaluated map (background-backed) ------------------------------------

  function refreshEvaluated() {
    return new Promise((resolve) => {
      sendMsg({ type: "get-evaluated" }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          // 「读不到」既可能是没起服务，也可能是探测超时（服务在忙 / 扩展连接占满），
          // 别断言成「未运行」把用户指向一个没停的服务。
          resolvedOnce && showToast("本地服务未响应：已评估列表读不到", true);
          resolvedOnce = true;
          resolve(false);
          return;
        }
        evaluated = res.map || {};
        applyAllInjections();
        resolve(true);
      });
    });
  }

  // ---- per-card injection -----------------------------------------------

  function processCard(card) {
    if (card.__careerExt) return;
    card.__careerExt = true;

    if (site.cardIsList(card)) {
      const url = site.cardUrl(card);
      const key = url ? normalizeUrl(url) : "";
      if (!key) return;
      // Batch-evaluation checkboxes are disabled for now (feature dormant);
      // keep only the evaluated badge on list cards. Skeleton (injectCheckbox /
      // selectedKeys / syncSelection) stays for reinstating batch eval later.
      renderCardBadge(card, key);
    }
  }

  function applyAllInjections() {
    document.querySelectorAll(site.cardSelector).forEach((card) => {
      if (!card.__careerExt) processCard(card);
      // 每次地图刷新都重画一遍：新评估/新快评要落徽章，重评估改了分数要更新，
      // 站点（如 BOSS 个人中心）重渲染摘掉操作区/徽章也要补回来。内部按指纹短路。
      if (site.cardIsList(card)) {
        const url = site.cardUrl(card);
        renderCardBadge(card, url ? normalizeUrl(url) : "");
      } else {
        const stale = card.querySelector(CARD_BADGE_SEL);
        if (stale) stale.remove();
      }
    });
    // 详情页浮窗：四行读数 + 两个动作，取代过去的四个独立固定元素。
    renderDetailPanel();
    renderChatBar();
    renderMsgList();
    renderApplyBulk();
    if (typeof site.ensureRightPaneButton === "function") site.ensureRightPaneButton();
    requestUrlBackfill();
  }

  // ---- scan mode（扩展驱动采集，ADR-0007） ----------------------------------

  // 采集循环节奏常量(与 scan-pure.js 的批/上限分离:一个是纯切批,这里的节流/滚动
  // /静止判据是 DOM 实时节奏)。任一终止条件即停 —— 满上限 / 连续 8s 无新卡 /
  // 页面无可见滚动区(ADR-0007 E7)。
  const SCAN_QUIET_MS = 8000; // 连续无新卡片静默 8s = 懒加载到头
  const SCAN_BATCH_INTERVAL_MS = 2000; // 50 条/2s 节流上报(E5,防 web 端连点/风控)
  const SCAN_SCROLL_INTERVAL_MS = 900; // 滚动步进节奏
  const SCAN_SCROLL_HOLD_TICKS = 3; // 用户滚轮后暂停自动滚动 tick 数(让出接管)
  // 无可见滚动区的判定取「页面整页装下」而非「scrollTop 贴底不动」:触底贴住是
  // 懒加载页(智联分页/懒加载)的正常等待态,滚到底却仍有更多卡片时,自动滚动位置
  // 不动但 DOM 在涨,绝不按 scrollTop 判死。只有 maxY<=0(一屏装下,真无滚动区)
  // 才累计 noMoveTicks 收尾;触底后新卡来得慢的情况交给 SCAN_QUIET_MS 兜底。
  const SCAN_MAX_MOVE_TICKS = 3; // 无滚动区(整页装下)连续 tick 数,尽快收尾

  // 活跃扫描状态;null 表示未在采集。扫描本身不锁,用户可自由滚动/翻页 ——
  // MutationObserver 持续捕获新卡,滚轮只在短暂 holdTicks 内让出自动滚动。
  // pendingEnrich 字段:站点补充采集(智联翻页 API)在途标志,抑制终止条件。
  let scan = null;

  /** 站点平台名(web 侧 BROWSER_SOURCES 口径),来自 site.source;缺省 browser。 */
  function currentPlatform() {
    return (site && typeof site.source === "string" && site.source) || "browser";
  }

  /** 采集循环:每个 tick 先查终止条件,再滚一步 / 点下一页 / 让出用户接管。 */
  function scanTick() {
    if (!scan) return;
    // SPA 导航到详情页 → 列表不存在,立即收尾。
    if (site.isDetailPath(location.pathname)) {
      finishScan("navigated");
      return;
    }
    // 终态:满上限(needs 收集循环主动兜底,不依赖 flush 时机)。
    if (scan.acc.reachedMax) {
      finishScan("max");
      return;
    }
    // 分页型平台(猎聘):不走滚动/静止判定,驱动「下一页」逐页采集。
    if (site.isPageMode === true) {
      pagingAwareStep();
      if (scan) scan.scanTicks += 1;
      return;
    }
    // 终态:连续多 tick 无位移(无可见滚动区)。pendingEnrich(智联翻页 API 补采
    // 在途)期间不终止 — 首屏可能一屏装下提前触发 no-scroll,翻页数据还没回来。
    if (!scan.pendingEnrich && scan.noMoveTicks >= SCAN_MAX_MOVE_TICKS) {
      finishScan("no-scroll");
      return;
    }
    // 终态:已滚过且连续 8s 无新卡(懒加载到头)。翻页补采在途同样不终止。
    if (scan.hasScrolled && !scan.pendingEnrich && Date.now() - scan.lastNewAt > SCAN_QUIET_MS) {
      finishScan("quiet");
      return;
    }
    scrollAwareStep();
    if (scan) scan.scanTicks += 1;
  }

  /** 向当前 window 滚动容器步进一段。只有页面整页装下(无可见滚动区)才累计
   *  noMoveTicks;滚到底贴住但仍有更多卡片(懒加载)时正常等待,让 DOM 增长,
   *  no-scroll 终止交给 maxY<=0 兜底,加载慢交给 SCAN_QUIET_MS。 */
  function scrollAwareStep() {
    if (!scan) return;
    // 用户滚轮接管期:让出自动滚动,等hold结束再续(无锁,只是短暂让步)。
    if (scan.holdTicks > 0) {
      scan.holdTicks -= 1;
      return;
    }
    const scroller = document.scrollingElement || document.documentElement;
    if (!scroller) {
      scan.noMoveTicks += 1;
      return;
    }
    const maxY = scroller.scrollHeight - scroller.clientHeight;
    scan.maxY = maxY;
    scan.lastScrollTop = scroller.scrollTop;
    if (maxY <= 0) {
      // 无可见滚动区(整页装下) → 后续 tick 收尾。
      scan.noMoveTicks += 1;
      return;
    }
    const targetY = Math.min(scroller.scrollTop + Math.max(400, (window.innerHeight || 800) * 0.8), maxY);
    scroller.scrollTop = targetY;
    scan.hasScrolled = scan.hasScrolled || scroller.scrollTop > 0;
    // 触底(滚到底但还有懒加载区)不累计 noMoveTicks —— no-scroll 只按 maxY<=0 判。
    scan.noMoveTicks = 0;
  }

  // 分页型平台(猎聘)翻页驱动(ADR-0070)：点击「下一页」不再靠固定最小间隔 + 900ms tick
  // 边界门控(那种精确周期最易触发站点异常行为检测)。改为调度式细抖——每次点击后用独立
  // setTimeout 排下一次，间隔从 scan-pure 的 pickPagingGap 在 [1300,2700]ms 均匀随机取，
  // 点击时刻与 tick 解耦。tick 只保留翻页后全量重扫 + 到末页静默收尾的簿记。任一终态即
  // 停 —— 满上限/跳详情页(doPageClick 主动查 + scanTick 每 tick 兜底查) / 无下一页控件后
  // 连续静默(末页数据已采完，交给 tick 收尾并停链)。
  // pickPagingGap 缺失(旧缓存)时的回退间隔：与 scan-pure 的区间下限同源，不另立魔数；
  // scan-pure 也未加载(异常注入顺序)时用同值兜底。
  const SCAN_PAGING_MIN_GAP_MS = (SCAN && SCAN.SCAN_PAGING_GAP_MIN_MS) || 1300;

  /** 排一次「下一页」点击：清掉在途定时器，用受管 setTimeout 在 delayMs 后触发 doPageClick。
   *  句柄同时挂 scan(收尾精确清)与 trackTimer(实例销毁兜底清)，同 scrollT/batchT 口径。 */
  function scheduleNextPageClick(delayMs) {
    if (!scan) return;
    if (scan.nextPageTimer) clearTimeout(scan.nextPageTimer);
    const delay = Number(delayMs) > 0 ? Number(delayMs) : SCAN_PAGING_MIN_GAP_MS;
    scan.nextPageTimer = trackTimer(setTimeout(doPageClick, delay));
  }

  /** 点一次「下一页」→ 记录点击态 → 无论成功或瞬态失败都重排下一次(到末页真正交由 tick
   *  的静默判定 finishScan)。满上限/跳详情页即刻停排并收尾，杜绝停不下来的孤儿定时器。 */
  function doPageClick() {
    if (!scan) return;
    scan.nextPageTimer = null;
    if (site.isDetailPath(location.pathname)) {
      finishScan("navigated");
      return;
    }
    if (scan.acc.reachedMax) {
      finishScan("max");
      return;
    }
    const nextBtn = site.findNextPageBtn ? site.findNextPageBtn() : null;
    const disabled = !!nextBtn && (nextBtn.disabled || (nextBtn.getAttribute && nextBtn.getAttribute("aria-disabled") === "true"));
    if (nextBtn && !disabled) {
      try {
        nextBtn.click();
        scan.lastPageClickAt = Date.now();
        // 点击后页面原生加载/重渲染，期间「无新卡」正常 —— 拉回静默起点，避免旧页末卡
        // 时间戳被误判为「已静默 8s」提前收尾漏采下一页。新页卡采入后继续刷新 lastNewAt。
        scan.lastNewAt = Date.now();
        scan.pendingRescan = true; // 让下一 tick 主动全扫新页卡片，双保险兜 observer 漏采
        scan.lastClickUrl = location.href;
      } catch {
        /* 点击瞬间元素失效(页面重渲染)，交给下一次重排重试 */
      }
    }
    // 控件缺失/禁用(瞬态或末页)也继续重排；真到末页时 tick 的静默判定会 finishScan 停链。
    scheduleNextPageClick(SCAN.pickPagingGap ? SCAN.pickPagingGap() : SCAN_PAGING_MIN_GAP_MS);
  }

  /** tick 内分页簿记(点击不在此发生，由 scheduleNextPageClick 调度)：翻页后 URL 已切到
   *  新页才主动全量重扫(兜 observer 漏采)；到末页(无下一页控件/禁用)且静默超阈值即收尾。 */
  function pagingAwareStep() {
    if (!scan) return;
    // 用户滚轮接管期语义保留(翻页页无滚动，实际不影响，仅防重复 handler)。
    if (scan.holdTicks > 0) {
      scan.holdTicks -= 1;
      return;
    }
    // 翻页后主动全量重扫当前页卡片(不依赖 MutationObserver 捕获)。猎聘 SPA 翻页复用卡片
    // 节点/列表容器时 childList 只报增删，textContent 替换或同层节点复用会被 observer 漏掉
    // → 漏采整页。URL 去重保证重扫幂等，首次进累积器才计新卡。仅在 URL 已切到新页(与点击
    // 时不同)才消费 pendingRescan —— 翻页未完成(还停旧页)时不浪费全扫，留待下一 tick。
    if (scan.pendingRescan && location.href !== scan.lastClickUrl) {
      scan.pendingRescan = false;
      document.querySelectorAll(site.cardSelector).forEach((c) => scanCollect(c));
    }
    const nextBtn = site.findNextPageBtn ? site.findNextPageBtn() : null;
    const gone = !nextBtn || nextBtn.disabled || (nextBtn.getAttribute && nextBtn.getAttribute("aria-disabled") === "true");
    // 无下一页控件/禁用 = 已到末页：点击链会持续重排空点(无害)，由静默超阈值收尾停链。
    if (gone && Date.now() - scan.lastNewAt > SCAN_QUIET_MS) finishScan("paged");
  }

  /** 尝试把一张卡片收入扫描累积器(URL 已采则忽略,绝不重报)。取不到 url 的卡
   * 直接跳过:智联懒加载新卡(首屏 20 外)的职位 url 既不在 positionList 里,DOM
   * 也无锚点 — 这些职位由 site.fetchRestPages 直连搜索 API 补采(ADR-0008),
   * 卡片路径只负责首屏;曾试过的"刷新缓存重试"每次拉回同样 20 条,纯开销,已撤。
   */
  function scanCollect(card) {
    if (!scan || !SCAN || !card || !site.cardIsList(card)) return;
    let meta;
    try {
      meta = site.cardMeta(card, scan.ctx);
    } catch {
      return; // 某站提取异常不影响采集循环
    }
    if (!meta || !meta.url) return;
    const res = scan.acc.add(meta);
    if (res.added) scan.lastNewAt = Date.now();
  }

  /** 按批(50条)将待上报卡 POST 到 background(经 SW 转发 web,ADR-0007 E5)。 */
  function flushScanBatch() {
    if (!scan || !SCAN) return;
    const { batch } = scan.acc.flush(SCAN.SCAN_BATCH_SIZE);
    if (batch.length) {
      scan.pendingReports += batch.length;
      const offers = batch.map((e) => SCAN.toDiscoveredOffer(e.meta, currentPlatform()));
      sendMsg({ type: "scan-batch", scanId: scan.scanId, offers });
    }
    if (scan.acc.reachedMax) finishScan("max");
  }

  /** 清空定时器 / 监听器,上报剩余批次 + 完成通知,置 scan=null。 */
  function finishScan(reason) {
    if (!scan) return;
    const s = scan;
    if (SCAN) {
      // 收尾时把池中剩余一次性清空(超上半段一并上报),不被批大小截断。
      const { batch } = s.acc.flush(Infinity);
      if (batch.length) {
        s.pendingReports += batch.length;
        const offers = batch.map((e) => SCAN.toDiscoveredOffer(e.meta, currentPlatform()));
        sendMsg({ type: "scan-batch", scanId: s.scanId, offers });
      }
    }
    if (s.timers) {
      clearInterval(s.timers.scrollT);
      clearInterval(s.timers.batchT);
    }
    // 分页型平台的调度点击定时器随扫描实例收尾一并清除(ADR-0070 停点纪律)。
    if (s.nextPageTimer) {
      clearTimeout(s.nextPageTimer);
      s.nextPageTimer = null;
    }
    if (s.wheelFn) window.removeEventListener("wheel", s.wheelFn, { passive: true });
    const count = s.acc.count;
    scan = null;
    sendMsg({ type: "scan-done", scanId: s.scanId, count, reason });
    showToast(`采集结束：${count} 条新职位`, false);
  }

  /** 开始一轮采集(scanId 为空时生成一次会话 id)。智联需先经 ensureZpState 刷新
   *  data-zpstate url 缓存(isolated world 读不到页面 state),其它站无此钩子直接开跑。 */
  async function startScan(rawScanId, maxCount) {
    if (!SCAN || !site) return;
    if (scan) return; // 已在采集,幂等
    if (site.isDetailPath(location.pathname)) return;
    // 智联 isolated world 读不到页面 state → 先经 ensureZpState 刷新
    // html[data-zpstate] url 缓存(background MAIN world 注入读 __INITIAL_STATE__);
    // 其它站无此钩子直接跳过,不影响同步路径。
    if (typeof site.ensureZpState === "function") {
      await site.ensureZpState();
    }
    if (scan) return; // ensureZpState await 期间被用户/其它消息停掉
    scan = {
      scanId: rawScanId && String(rawScanId).trim() ? String(rawScanId).trim() : `ext-scan-${Date.now()}`,
      ctx: typeof site.buildScanCityMap === "function" ? { cityMap: site.buildScanCityMap() } : {},
      // maxCount 覆盖硬编码 SCAN_MAX:分页型平台(猎聘)大关键词 >400 条时不被截末页。
      // 未传(旧版本/手动扫)回落 scan-pure 默认。
      acc: SCAN.createScanAccumulator({ normalizeKey: normalizeUrl, maxCount }),
      lastNewAt: Date.now(),
      pendingRescan: false, // 首屏由下方初始 forEach 采;翻页后才置 true 主动重扫
      lastClickUrl: "",
      hasScrolled: false,
      noMoveTicks: 0,
      holdTicks: 0,
      scanTicks: 0,
      lastPageClickAt: 0, // 分页型平台最近一次点击「下一页」的时间戳(防连点)
      nextPageTimer: null, // 分页型平台调度式细抖的「下一页」点击定时器句柄(ADR-0070)
      pendingReports: 0,
      timers: null,
      wheelFn: null,
    };
    // 初始:已渲染的卡片先采一轮(懒加载的由 MutationObserver 后续喂入)。
    document.querySelectorAll(site.cardSelector).forEach((c) => scanCollect(c));
    // 站点补充采集(智联,ADR-0008):直连搜索 API 拉首屏 20 条外的剩余页,回传
    // meta[] 直喂累积器(按归一 URL 与卡片路径去重)。在途期间抑制 quiet/no-scroll
    // 终止(pendingEnrich);60s 看门狗防 relay 悬挂把扫描卡成永不收尾。
    if (typeof site.fetchRestPages === "function") {
      scan.pendingEnrich = true;
      const enrichWatchdog = trackTimer(
        setTimeout(() => {
          if (scan) scan.pendingEnrich = false;
        }, 60000),
      );
      site.fetchRestPages((metas) => {
        clearTimeout(enrichWatchdog);
        if (!scan) return; // 扫描已被用户/导航收尾,迟到的翻页数据丢弃
        scan.pendingEnrich = false;
        if (!Array.isArray(metas) || !metas.length) return;
        for (const m of metas) {
          const res = scan.acc.add(m);
          if (res.added) scan.lastNewAt = Date.now();
        }
      });
    }
    const scrollT = trackTimer(setInterval(scanTick, SCAN_SCROLL_INTERVAL_MS));
    const batchT = trackTimer(setInterval(() => flushScanBatch(), SCAN_BATCH_INTERVAL_MS));
    const wheelFn = () => {
      if (scan) scan.holdTicks = SCAN_SCROLL_HOLD_TICKS; // 用户接管:短暂让出自动滚动
    };
    window.addEventListener("wheel", wheelFn, { passive: true });
    scan.timers = { scrollT, batchT };
    scan.wheelFn = wheelFn;
    // 分页型平台(猎聘)：点击与 tick 解耦，首点排一个随机间隔做并发错峰(ADR-0070)。
    if (site.isPageMode === true) {
      scheduleNextPageClick(SCAN.pickPagingGap ? SCAN.pickPagingGap() : SCAN_PAGING_MIN_GAP_MS);
    }
    showToast("开始采集职位...", false);
  }

  // ---- message listeners ----------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    // 上下文已失效(扩展重载后):丢弃消息,不再调 sendResponse —— 背景端
    // sendMessage 会拿 lastError 并已 catch,静默即可。
    if (invalidated) return;
    if (msg && msg.type === "followup-context-changed") {
      // 复用的已有聊天标签页：SW 刚记下来源上下文，重取一次让「返回 / 未跟进」出现。
      followupCtxLoaded = false;
      followupMarked = "";
      followupMarkedKey = "";
      refreshFollowupContext(true);
      sendResponse({ ok: true });
      return;
    }
    if (msg && msg.type === "start-scan") {
      // background 驱动的扩展采集入口(ADR-0007 E2/E5)。scan-pure 缺失(旧版本
      // 缓存)时静默拒绝,不进采集循环。
      if (!SCAN || !site) {
        sendResponse({ ok: false, error: "scan module unavailable" });
        return true;
      }
      if (scan) {
        sendResponse({ ok: true, already: true, scanId: scan.scanId });
        return true;
      }
      if (site.isDetailPath(location.pathname)) {
        sendResponse({ ok: false, error: "需在列表页才能采集" });
        return true;
      }
      startScan(msg.scanId, typeof msg.maxCount === "number" && msg.maxCount > 0 ? msg.maxCount : undefined).then(() => {
        sendResponse({ ok: true, scanId: scan ? scan.scanId : null });
      });
      return true;
    }
    if (msg && msg.type === "stop-scan") {
      if (scan) {
        const id = scan.scanId;
        finishScan("stopped");
        sendResponse({ ok: true, scanId: id });
      } else {
        sendResponse({ ok: false, error: "no active scan" });
      }
      return true;
    }
    if (msg && msg.type === "scan-ping") {
      // 存活探测(ADR-0007 E10):背景端借探索页 2s 一次的轮询顺手问"这页还在采吗"。
      // 只答本实例的真实状态 —— 反爬把 tab 整页跳到验证页后,站点会重新注入一个新
      // content script(或干脆没有),它的 scan 是 null,如实答否,后台据此把该驱动
      // 按结束处理(摘登记 + 收尾),而不是让用户停在验证页上。
      sendResponse({ ok: true, active: !!scan, scanId: scan ? scan.scanId : null });
      return true;
    }
    if (msg && msg.type === "collect-applied-dates") {
      // 一键同步投递日期（web 面板驱动）：SW 已把本 tab 带到记录页，这里只读当前
      // DOM 卡片上的真实投递日期（与页面右上角手动按钮同一个采集函数，不写任何东西）。
      // 51job 额外回分页信息（applyPageInfo）供 SW 驱动翻页；智联求职进展页当前
      // 不在「成功投递」tab 时先点回去再采。本分支无状态，翻页续采天然幂等。
      (async () => {
        try {
          if (!site || typeof site.collectAppliedDates !== "function") {
            sendResponse({ ok: false, error: "collect unavailable" });
            return;
          }
          if (typeof site.ensureAppliedTab === "function") {
            try {
              await site.ensureAppliedTab();
            } catch {
              /* 点不动 tab 就按当前 tab 采 */
            }
          }
          const items = site.collectAppliedDates() || [];
          const pageInfo =
            typeof site.applyPageInfo === "function"
              ? (() => {
                  try {
                    return site.applyPageInfo();
                  } catch {
                    return null;
                  }
                })()
              : null;
          sendResponse({ ok: true, items, pageInfo });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
      })();
      return true;
    }
    if (msg && msg.type === "collect-applied-chat") {
      // BOSS 会话页一键同步：当前会话首条消息时间 = 投递日（与切会话自动记录同源）。
      // 没开着会话 / 解析不出职位 URL → item 为 null，SW 按该 tab 无记录处理。
      (async () => {
        try {
          if (
            !site ||
            typeof site.chatAppliedDate !== "function" ||
            typeof site.resolveChatJob !== "function" ||
            typeof site.chatKey !== "function"
          ) {
            sendResponse({ ok: false, error: "chat collect unavailable" });
            return;
          }
          const key = site.chatKey() || "";
          const date = site.chatAppliedDate() || null;
          if (!key || !date) {
            sendResponse({ ok: true, item: null });
            return;
          }
          const job = await Promise.resolve(site.resolveChatJob(key)).catch(() => null);
          sendResponse({ ok: true, item: job && job.url ? { url: job.url, date } : null });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
      })();
      return true;
    }
    if (msg && msg.type === "collect-applied-chat-list") {
      // BOSS 一键同步：自动遍历会话列表（上限可配）逐个点开会话采首条消息时间。
      // 每个会话经 applied-chat-progress 推一次进度，SW 转发回发起面板。
      (async () => {
        try {
          if (!site || typeof site.collectAppliedChats !== "function") {
            sendResponse({ ok: false, error: "boss chat list collect unavailable" });
            return;
          }
          const out = await site.collectAppliedChats(msg.limit, (p) => {
            sendMsg({ type: "applied-chat-progress", progress: p });
          });
          sendResponse({
            ok: true,
            items: Array.isArray(out.items) ? out.items : [],
            scanned: out.scanned || 0,
            total: out.total || 0,
            error: out.error || "",
          });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
      })();
      return true;
    }
    if (msg && msg.type === "evaluated-updated") {
      // 快速路径:消息能到说明 SW 活着;refreshEvaluated 完成后 map 已新,立即
      // 收尾。卡片评估按 URL 逐个收尾(并发池排队时可多个在飞);详情页仍走
      // finalizeDetail。若 SW 已死,消息不会到,按钮收尾交给 3s 轮询兜底。
      refreshEvaluated().then(() => {
        for (const url of [...cardEvalPolls.keys()]) {
          if (!evaluated[url]) continue;
          if (msgEvalKeys.has(url)) finalizeMsgEval(url);
          else if (chatEvalKeys.has(url)) finalizeChatEval(url);
          else finalizeCardEval(url);
        }
        if (detailEvaluating) finalizeDetail();
      });
      sendResponse({ ok: true });
      return;
    }
    if (msg && msg.type === "single-eval-error") {
      // Evaluation failed (background routed it back because the popup auto-closes).
      // 带 URL(本版 background)→ 只收尾那张卡,不打扰仍在飞的其他任务;不带
      // (老 background)→ 维持全量收尾,宁可多恢复不可漏恢复。
      const errKey = msg.url ? normalizeUrl(msg.url) : "";
      if (errKey && msgEvalInFlight.has(errKey)) {
        cardEvalPolls.delete(errKey);
        settleMsgEval(errKey, null);
        refreshActiveRuns();
      } else if (errKey && chatEvalInFlight.has(errKey)) {
        cardEvalPolls.delete(errKey);
        settleChatEval(errKey, null);
        refreshActiveRuns();
      } else if (errKey && cardEvalsInFlight.has(errKey)) {
        cardEvalPolls.delete(errKey);
        settleCardEval(errKey, null);
        refreshActiveRuns();
      } else {
        stopEvalPoll();
        settleButtons();
      }
      showToast((msg.error || "评估失败"), true);
      sendResponse({ ok: true });
      return;
    }
    if (msg && msg.type === "quick-updated") {
      refreshQuick();
      sendResponse({ ok: true });
      return;
    }
    if (msg && msg.type === "quick-eval-result") {
      // 快评完成：把分数写进按钮文本 + reason 放 title；同时刷新 quickMap 使详情页
      // 也能立刻显示快评徽章。不覆盖完整评估。
      quickEvaluating = false;
      chatQuickInFlightKey = "";
      refreshQuick();
      // 浮窗里的快评按钮只负责触发，分数落在「快评」行上（refreshQuick 回来后
      // 由 renderDetailPanel 涂）；这里只把按钮解锁回默认文案。
      const qbtn = document.getElementById(DETAIL_QUICK_BTN_ID);
      if (qbtn) {
        qbtn.disabled = false;
        qbtn.textContent = "快评";
      }
      const lqbtn = site.ids && document.getElementById(site.ids.listQuickBtn);
      if (lqbtn) {
        lqbtn.disabled = false;
        lqbtn.textContent = `快评 ${msg.score}/5`;
        lqbtn.title = msg.reason ? `快评：${msg.grade} — ${msg.reason}` : `快评：${msg.grade}`;
      }
      resetCardButtons();
      showToast(`快评 ${msg.score}/5 · ${msg.grade}`);
      sendResponse({ ok: true });
      return;
    }
    if (msg && msg.type === "quick-eval-error") {
      quickEvaluating = false;
      chatQuickInFlightKey = "";
      const qbtn = document.getElementById(DETAIL_QUICK_BTN_ID);
      if (qbtn) {
        qbtn.disabled = false;
        qbtn.textContent = "快评";
      }
      const lqbtn = site.ids && document.getElementById(site.ids.listQuickBtn);
      if (lqbtn) {
        lqbtn.disabled = false;
        lqbtn.textContent = "快评";
      }
      resetCardButtons();
      showQuickError(msg.error || "快评不可用：本地 web 服务/接口异常");
      sendResponse({ ok: true });
      return;
    }
    // 不属于本脚本的消息一律不应答。同一页面可以有多个监听器（followup-send.js
    // 只认 followup-send），chrome 取「第一个调用 sendResponse 的监听器」作为应答；
    // 在这里回 {ok:false} 会把别的监听器的结果抢掉——发送方拿到的是没有 status /
    // reason 的空壳，只能报「未知原因」。不调用 sendResponse 即让位。
    return;
  });

  // ---- boot ------------------------------------------------------------

  function matchCardParent(node) {
    if (!node || node.nodeType !== 1) return null;
    return node.closest ? node.closest(site.cardSelector) : null;
  }

  function handleAddedNode(node) {
    if (!node || node.nodeType !== 1) return 0;
    let touched = 0;
    const batch = [];
    if (typeof node.matches === "function") {
      if (node.matches(site.cardSelector)) {
        // The added node IS a card.
        batch.push(node);
      } else {
        // Container node (e.g. UL.rec-job-list): process every card inside, but
        // DON'T treat the container itself as a card — that would mark it
        // __careerExt and skip all its real card children.
        if (node.appendChild) batch.push(...node.querySelectorAll(site.cardSelector));
        const parentCard = matchCardParent(node);
        if (parentCard && !batch.includes(parentCard)) batch.push(parentCard);
      }
    }
    for (const c of batch) {
      if (c) {
        if (!c.__careerExt) {
          processCard(c);
          touched++;
        }
        // 采集态:新落到的卡片同样计入扫描(累积器自身去重,幂等)。
        scanCollect(c);
      }
    }
    return touched;
  }

  function init(nextSite) {
    if (inited) return;
    if (!nextSite) {
      // site-*.js 未注入时静默退出（不应发生：manifest 每站 entry 都带 site 文件）。
      return;
    }
    site = nextSite;
    inited = true;
    // scan-pure.js 先行加载;取不到(异常注入顺序)则 scan mode 静默不可用。
    SCAN = (typeof window !== "undefined" && window.__careerScanPure) || null;
    // detail-panel-pure.js 同理：拿不到就不提供浮窗（而不是退回旧的四个固定元素，
    // 两套 UI 同时存在比没有 UI 更难解释）。
    PANEL = (typeof window !== "undefined" && window.__careerOpsDetailPanelPure) || null;
    // card-status-pure.js 同理：拿不到就不画胶囊（按钮照常可用，不至于整排操作区消失）。
    CHIPS = (typeof window !== "undefined" && window.__careerOpsCardStatusPure) || null;
    EVAL_MENU = (typeof window !== "undefined" && window.__careerOpsEvalMenuPure) || null;
    APPLY_BULK = (typeof window !== "undefined" && window.__careerOpsApplyBulkPure) || null;

    // Diag: snapshot + report DOM state to the background (BOSS blocks DevTools
    // by resizing/kicking the page, so the popup reads this instead). Re-sent on
    // a timer so lazily-scrolled cards refresh the numbers for the popup.
    const __diag = (window.__careerExtDiag = {});
    const snap = () => {
      __diag.evaluatedKeys = Object.keys(evaluated).length;
      __diag.cards = document.querySelectorAll(site.cardSelector).length;
      const first = document.querySelector(site.cardSelector);
      __diag.cardHasLink = !!(first && first.querySelector(site.linkSelector));
      __diag.cardHref = first ? (first.querySelector(site.linkSelector) || {}).href || null : null;
      __diag.pathname = location.pathname;
      __diag.badges = document.querySelectorAll("span[data-career-badge]").length;
      __diag.boxes = document.querySelectorAll("input[type=checkbox][title^=选择]").length;
      // 智联/猎聘走行内实现，不画悬浮 badge —— 上面两个计数恒为 0。真正反映「卡片 UI
      // 有没有注入」的是行内胶囊与按钮行的数量。
      // 状态胶囊可编辑后是 <button>，这里按属性计数（两种承载都算）。
      __diag.chips = document.querySelectorAll("[data-career-chip]").length;
      __diag.actionRows = document.querySelectorAll('[data-career-actions="row"]').length;
      // BOSS changed its list markup (pathname=/web/geek/jobs); .job-card-wrapper
      // no longer matches. Snapshot the REAL card container's class chain from the
      // first job_detail anchor so we can fix the site's cardSelector.
      __diag.linkAnchors = document.querySelectorAll(site.linkSelector).length;
      const anchor = document.querySelector(site.linkSelector);
      __diag.anchorClass = anchor ? anchor.className : null;
      __diag.anchorId = anchor ? anchor.id : null;
      // Walk up ~6 ancestors from the first job-name anchor and record the
      // tag.class of each, so we can spot the real card container (old BOSS used
      // .job-card-wrapper; the new /web/geek/jobs list markup differs).
      const chain = [];
      let el = anchor;
      for (let i = 0; i < 6 && el && el.parentElement; i++) {
        el = el.parentElement;
        const cls = el.className ? String(el.className) : "";
        chain.push(`${el.tagName}${cls ? "." + cls.split(/\s+/).join(".").slice(0, 120) : ""}`);
      }
      __diag.ancestorChain = chain;
      // Detail-page diagnosis: does THIS posting exist in the evaluated map, and
      // does the detail panel actually get injected? (badges/boxes above only count
      // list-card spans/checkboxes, not the panel.)
      __diag.detailUrl = site.isDetailPath(location.pathname) ? location.href : null;
      __diag.detailKey = site.isDetailPath(location.pathname) ? normalizeUrl(location.href) : null;
      __diag.detailHit = __diag.detailKey ? Object.prototype.hasOwnProperty.call(evaluated, __diag.detailKey) : null;
      __diag.detailPanelEl = !!document.getElementById(DETAIL_PANEL_ID);
      // List-page right pane (BOSS /web/geek/jobs shows the selected job's detail
      // beside the list). Diagnose where the current selection's URL lives and what
      // container holds the description area so we can anchor the inline eval button.
      __diag.activeCardUrl = (() => {
        if (typeof site.currentActiveUrl !== "function") return null;
        return site.currentActiveUrl();
      })();
      // job_detail anchors that are NOT inside a list card — likely the right pane's
      // own title link. Record each with a short ancestor tag.class chain.
      __diag.rightPanes = (() => {
        const out = [];
        document.querySelectorAll(site.linkSelector).forEach((a) => {
          if (a.closest(site.cardSelector)) return;
          let el = a;
          const chain = [];
          for (let i = 0; i < 5 && el && el.parentElement; i++) {
            el = el.parentElement;
            const cls = el.className ? String(el.className).split(/\s+/).join(".") : "";
            chain.push(`${el.tagName}${cls ? "." + cls.slice(0, 100) : ""}`);
          }
          out.push({ href: a.href, chain });
        });
        return out.slice(0, 5);
      })();
      // The user wants the eval button to sit left of the "微信扫码分享" share
      // element in the right pane. Snapshot any element whose own/descendant text
      // mentions 微信/分享/收藏, with ancestors + viewport rect, to anchor it.
      __diag.shareEls = (() => {
        const out = [];
        const seen = new Set();
        document.querySelectorAll("a,button,span,div").forEach((el) => {
          if (seen.has(el)) return;
          const t = (el.textContent || "").replace(/\s+/g, "").slice(0, 40);
          if (!/(微信|扫码|分享|收藏)/.test(t)) return;
          let a = el;
          const chain = [];
          for (let i = 0; i < 4 && a && a.parentElement; i++) {
            a = a.parentElement;
            const cls = a.className ? String(a.className).split(/\s+/).join(".") : "";
            chain.push(`${a.tagName}${cls ? "." + cls.slice(0, 80) : ""}`);
          }
          const r = el.getBoundingClientRect();
          out.push({
            tag: el.tagName,
            cls: el.className ? String(el.className).split(/\s+/).join(".") : "",
            text: t,
            x: Math.round(r.x),
            y: Math.round(r.y),
            w: Math.round(r.width),
            chain: chain.reverse(),
          });
        });
        return out.slice(0, 6);
      })();
      sendMsg({ type: "diag-report", data: __diag });
    };
    __diag.snap = snap;
    trackTimer(setInterval(snap, 3000)); // keep the popup's debug box live as cards lazy-load

    // Fresh page → drop any selection the previous load left on this tab.
    sendMsg({ type: "selection-update", urls: [] });

    // 浮窗先常驻建起来（不依赖本地 web 服务地图拉回）：服务未起时用户仍看得到
    // 入口，点了会得到「本地 web 服务未运行」的 toast，而不是整块 UI 消失。
    renderDetailPanel();
    renderChatBar();
    renderMsgList();
    renderApplyBulk();
    scheduleAppliedDateSync();
    scheduleBossChatAppliedSync();

    observer = new MutationObserver((records) => {
      let touched = 0;
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          touched += handleAddedNode(node);
        }
      }
      if (touched) syncSelection();
      // The right pane (.job-detail-body) re-renders when the selection changes;
      // re-check it on every mutation batch so the eval button survives the swap.
      if (typeof site.ensureRightPaneButton === "function") site.ensureRightPaneButton();
      // 每卡操作区同样会被站点重渲染摘掉（换页/切换 tab/懒加载重排）：补一遍，
      // 只对「排已不在卡里」的重建，其余走指纹短路。
      sweepCardActions();
      // SPA 换职位 / 离开详情页时浮窗跟着当前 URL 走。视图指纹没变时直接返回，
      // 所以这一行在懒加载页的密集变更里也便宜。
      renderDetailPanel();
      // 聊天窗口：切会话 / 头部重渲染后按当前会话重画操作行（内部按指纹短路）。
      renderChatBar();
      // 消息列表：重排/新消息/筛选切换后补动作区（解析未返回的行不占位）。
      renderMsgList();
      // 51job 投递记录页：列表重渲染后补回「全部评估」栏。
      renderApplyBulk();
      // 投递记录页 / BOSS 会话：DOM 稳定后自动同步真实投递日期（内部防抖+指纹短路）。
      scheduleAppliedDateSync();
      scheduleBossChatAppliedSync();
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // Even if existing + listen for a first sync of the evaluated map.
    refreshEvaluated().then(() => {
      snap();
      // 51job 投递记录页翻页续跑：评估地图就绪后再分类（避免把已评估误判成待评估）。
      maybeResumeApplyBulk();
    });
    // 用户手动点状态标签 / 分页链接时终止本次「全部评估」，不续跑。
    document.addEventListener("click", onApplyBulkNavClick, true);
    // Also sync the quick-score map so a detail page opened directly still shows
    // a previous list-page quick eval's badge.
    refreshQuick().then(() => snap());
    // 服务端此刻在跑/排队的任务（评估中 / 排队中胶囊的来源）。先拉一次让首屏就有
    // 临时态，再起 3s 轮询（页上没有列表卡时每跳空转，不打扰服务端）。
    let initialChatKey = "";
    try {
      initialChatKey = typeof site.chatKey === "function" ? site.chatKey() || "" : "";
    } catch {
      initialChatKey = "";
    }
    let initialHasMsgList = false;
    try {
      initialHasMsgList =
        typeof site.msgListSelector === "string" && !!document.querySelector(site.msgListSelector);
    } catch {
      initialHasMsgList = false;
    }
    if (document.querySelector(site.cardSelector) || initialChatKey || initialHasMsgList) refreshActiveRuns();
    startActiveRunsPoll();
  }

  // ---- 投递日期同步（51job/智联/猎聘 记录页 + BOSS 聊天页） -----------------
  // 记录页：读卡片上的真实投递日 → background → /api/applied-dates → 写 tracker
  // Notes 的 `Applied YYYY-MM-DD`（跟进话术/cadence 已优先读它）。
  // 页面加载后静默同步一次（同一份数据不重复请求），右上角按钮可手动重试。
  // BOSS：没有记录页日期字段，会话首条消息时间即首次沟通日，切到会话后同步。
  let appliedSyncTimer = null;
  let appliedSyncBusy = false;
  let appliedSyncSig = "";
  let appliedSyncUi = null;
  let chatAppliedTimer = null;
  let chatAppliedSig = "";
  const APPLIED_SYNC_ROW_ATTR = "data-career-applied-sync";

  function ensureAppliedSyncUi() {
    if (typeof document === "undefined" || typeof site.appliedSyncMount !== "function") return;
    if (appliedSyncUi && appliedSyncUi.root && document.contains(appliedSyncUi.root)) return;
    appliedSyncUi = null;
    const mount = site.appliedSyncMount();
    if (!mount || !mount.parent) return;
    const inList = mount.parent.tagName === "UL" || mount.parent.tagName === "OL";
    const root = document.createElement(inList ? "li" : "span");
    root.setAttribute(APPLIED_SYNC_ROW_ATTR, "row");
    root.style.cssText = "display:inline-flex;align-items:center;gap:8px;vertical-align:middle;list-style:none;";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "同步投递日期";
    btn.style.cssText =
      "padding:4px 12px;border:none;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;" +
      "line-height:1.5;background:rgb(124,92,255);color:#fff;font-family:system-ui,sans-serif;" +
      "box-shadow:rgba(0,0,0,.18) 0 1px 3px;";
    const result = document.createElement("span");
    result.style.cssText = "font-size:12px;color:#556;font-family:system-ui,sans-serif;";
    btn.addEventListener("click", () => runAppliedDateSync({ manual: true }));
    root.appendChild(btn);
    root.appendChild(result);
    if (mount.before && mount.before.parentNode === mount.parent) mount.parent.insertBefore(root, mount.before);
    else mount.parent.appendChild(root);
    appliedSyncUi = { root, btn, result };
  }

  function setAppliedSyncButtonState(busy) {
    if (!appliedSyncUi || !appliedSyncUi.btn) return;
    appliedSyncUi.btn.disabled = busy;
    appliedSyncUi.btn.textContent = busy ? "同步中…" : "同步投递日期";
    appliedSyncUi.btn.style.opacity = busy ? "0.72" : "1";
    appliedSyncUi.btn.style.cursor = busy ? "default" : "pointer";
  }

  function appliedSyncResultText(res) {
    const parts = [];
    if (res.updated) parts.push(`已更新 ${res.updated} 条`);
    if (res.unmatched) parts.push(`${res.unmatched} 条未匹配跳过`);
    if (res.ambiguous) parts.push(`${res.ambiguous} 条有重复行跳过`);
    if (res.invalid) parts.push(`${res.invalid} 条日期无效跳过`);
    if (!parts.length) return "投递日期已是最新，无需更新";
    return `${parts.join(" · ")}（${new Date().toTimeString().slice(0, 5)} 同步）`;
  }

  function runAppliedDateSync(opts = {}) {
    const manual = opts.manual === true;
    if (appliedSyncBusy) return;
    if (typeof site.collectAppliedDates !== "function") return;
    ensureAppliedSyncUi();
    let items = [];
    try {
      items = site.collectAppliedDates() || [];
    } catch {
      items = [];
    }
    if (!items.length) {
      if (manual) showToast("未找到带投递日期的记录", true);
      return;
    }
    const sig = JSON.stringify(items);
    if (!manual && sig === appliedSyncSig) return;
    appliedSyncBusy = true;
    setAppliedSyncButtonState(true);
    if (appliedSyncUi && appliedSyncUi.result) appliedSyncUi.result.textContent = "";
    sendMsg({ type: "sync-applied-dates", items }, (res) => {
      appliedSyncBusy = false;
      setAppliedSyncButtonState(false);
      if ((typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.lastError) || !res) {
        if (appliedSyncUi && appliedSyncUi.result) {
          appliedSyncUi.result.textContent = "未连接到 career-ops 本地服务";
          appliedSyncUi.result.style.color = "#c0392b";
        }
        if (manual) showToast("投递日期同步失败：本地服务未响应", true);
        return;
      }
      if (!res.ok) {
        if (appliedSyncUi && appliedSyncUi.result) {
          appliedSyncUi.result.textContent = res.error || "同步失败";
          appliedSyncUi.result.style.color = "#c0392b";
        }
        if (manual) showToast(res.error || "投递日期同步失败", true);
        return;
      }
      appliedSyncSig = sig;
      const text = appliedSyncResultText(res);
      if (appliedSyncUi && appliedSyncUi.result) {
        appliedSyncUi.result.textContent = text;
        appliedSyncUi.result.style.color = res.updated ? "#0a7a57" : "#556";
      }
      if (res.updated > 0) showToast(`已更新 ${res.updated} 条投递日期`);
      else if (manual) showToast(text);
    });
  }

  function scheduleAppliedDateSync() {
    if (typeof site.collectAppliedDates !== "function") return;
    ensureAppliedSyncUi();
    if (appliedSyncTimer) clearTimeout(appliedSyncTimer);
    appliedSyncTimer = setTimeout(() => {
      appliedSyncTimer = null;
      runAppliedDateSync({ manual: false });
    }, 1200);
  }

  function scheduleBossChatAppliedSync() {
    if (typeof site.chatAppliedDate !== "function" || typeof site.resolveChatJob !== "function" || typeof site.chatKey !== "function") return;
    if (chatAppliedTimer) clearTimeout(chatAppliedTimer);
    chatAppliedTimer = setTimeout(() => {
      chatAppliedTimer = null;
      if (appliedSyncBusy) {
        scheduleBossChatAppliedSync();
        return;
      }
      let key = "";
      let date = null;
      try {
        key = site.chatKey() || "";
        date = site.chatAppliedDate() || null;
      } catch {
        key = "";
        date = null;
      }
      if (!key || !date) return;
      const sig = key + "|" + date;
      if (sig === chatAppliedSig) return;
      Promise.resolve(site.resolveChatJob(key))
        .then((job) => {
          if (!job || !job.url) return;
          let still = "";
          let stillDate = null;
          try {
            still = site.chatKey() || "";
            stillDate = site.chatAppliedDate() || null;
          } catch {
            still = "";
            stillDate = null;
          }
          // 切会话期间旧消息可能还在 DOM 里：选中的会话或消息日期变了就不写。
          if (still !== key || stillDate !== date) return;
          appliedSyncBusy = true;
          sendMsg({ type: "sync-applied-dates", items: [{ url: job.url, date }] }, (res) => {
            appliedSyncBusy = false;
            if ((typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.lastError) || !res || !res.ok) return;
            chatAppliedSig = sig;
            if (res.updated > 0) showToast(`已记录投递日期 ${date}`);
          });
        })
        .catch(() => {});
    }, 1500);
  }

  // ---- 51job 投递记录页「全部评估（自动翻页）」 ------------------------------
  //
  // my_apply.php 是服务端分页（?page=N 整页跳转）。点「全部评估」后：
  //   1) 不在第 1 页先整页跳到第 1 页；运行态存 sessionStorage，换页后自动续跑；
  //   2) 每页等评估地图/任务快照就绪，逐卡派发（已评估 / 在途跳过，页内去重）；
  //   3) 沿站点自己的「下一页」链接翻到末页，末页收尾显示汇总。
  // 停止 / 用户点状态标签或分页链接 → 清掉运行态，不再翻页派发。
  const APPLY_BULK_STORE_PREFIX = "career-ext-apply-bulk:";
  const APPLY_BULK_CSS_ID = "career-ext-apply-bulk-css";
  const APPLY_BULK_EL_ID = "career-ext-apply-bulk";
  const APPLY_BULK_LOAD_WAIT_MS = 8000;
  let applyBulkEl = null;
  let applyBulkRun = null; // { active, startedAt, picks, counts, seenUrls:Set, stop, finished }
  let applyBulkStatus = { text: "", title: "" };
  let applyBulkSummary = null; // { text, title, tone }
  let applyBulkSummaryTimer = null;
  let applyBulkResumeChecked = false;
  let applyBulkPendingTimer = null;

  function applyBulkSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function applyBulkStoreKey() {
    let path = "";
    try {
      path = location.pathname || "";
    } catch {
      path = "";
    }
    return APPLY_BULK_STORE_PREFIX + ((site && site.source) || "site") + ":" + path;
  }

  function saveApplyRun(run) {
    if (!APPLY_BULK || !run) return;
    try {
      const payload = {
        active: run.active !== false,
        startedAt: run.startedAt,
        picks: run.picks,
        counts: run.counts,
        seenUrls: Array.from(run.seenUrls || []),
      };
      sessionStorage.setItem(applyBulkStoreKey(), APPLY_BULK.serializeApplyRun(payload));
    } catch {
      /* sessionStorage 不可用（隐私模式等）：翻页续跑失效，其余流程照常 */
    }
  }

  function loadStoredApplyRun() {
    if (!APPLY_BULK) return null;
    try {
      const raw = sessionStorage.getItem(applyBulkStoreKey());
      if (!raw) return null;
      return APPLY_BULK.parseApplyRun(raw, Date.now());
    } catch {
      return null;
    }
  }

  function clearStoredApplyRun() {
    try {
      sessionStorage.removeItem(applyBulkStoreKey());
    } catch {
      /* ignore */
    }
  }

  function ensureApplyBulkCss() {
    if (typeof document === "undefined" || document.getElementById(APPLY_BULK_CSS_ID)) return;
    const style = document.createElement("style");
    style.id = APPLY_BULK_CSS_ID;
    style.textContent =
      ".career-apply-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:39px;padding:7px 20px;border-bottom:1px solid #f2f3f5;background:#fff;box-sizing:border-box;}" +
      ".career-apply-bar[hidden],.career-apply-bar [hidden]{display:none!important;}" +
      ".career-apply-status{display:flex;align-items:center;gap:8px;min-width:0;font-family:system-ui,sans-serif;font-size:12px;line-height:1;}" +
      ".career-apply-spin{width:11px;height:11px;flex:0 0 auto;border-radius:50%;border:2px solid #d5ece4;border-top-color:#00c68d;animation:career-apply-spin .8s linear infinite;}" +
      "@keyframes career-apply-spin{to{transform:rotate(360deg);}}" +
      ".career-apply-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#1f2329;}" +
      ".career-apply-bar.tone-idle .career-apply-text{color:#6b7280;}" +
      ".career-apply-bar.tone-done .career-apply-text{color:#047857;}" +
      ".career-apply-bar.tone-stopped .career-apply-text{color:#b45309;}" +
      ".career-apply-stop{flex:0 0 auto;height:22px;padding:0 8px;border:1px solid #d9dde3;border-radius:5px;background:#fff;color:#495060;font:500 11.5px/1 system-ui,sans-serif;cursor:pointer;}" +
      ".career-apply-stop:hover{background:#f6f7f9;}" +
      ".career-apply-split{display:inline-flex;align-items:stretch;height:24px;flex:none;margin-left:auto;border-radius:6px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.18);}" +
      ".career-apply-btn{display:inline-flex;align-items:center;justify-content:center;height:24px;padding:0 10px;border:0;background:#00c68d;color:#fff;font:600 12px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap;}" +
      ".career-apply-arrow{display:inline-flex;align-items:center;justify-content:center;width:24px;padding:0;border:0;border-left:1px solid rgba(0,0,0,.16);background:#00b17e;color:#fff;cursor:pointer;}" +
      ".career-apply-btn:hover,.career-apply-arrow:hover{filter:brightness(.95);}" +
      ".career-apply-btn:focus-visible,.career-apply-arrow:focus-visible,.career-apply-stop:focus-visible{outline:2px solid #3370ff;outline-offset:2px;}" +
      ".career-apply-btn[disabled],.career-apply-arrow[disabled]{opacity:.68;cursor:default;filter:none;}";
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureApplyBulkEl() {
    if (applyBulkEl && applyBulkEl.parentNode) return applyBulkEl;
    const el = document.createElement("div");
    el.id = APPLY_BULK_EL_ID;
    el.className = "career-apply-bar tone-idle";
    el.setAttribute("data-career-apply-bulk", "1");
    el.addEventListener("click", (ev) => ev.stopPropagation());
    const status = document.createElement("div");
    status.className = "career-apply-status";
    const spin = document.createElement("span");
    spin.className = "career-apply-spin";
    spin.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.className = "career-apply-text";
    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "career-apply-stop";
    stop.textContent = "停止";
    stop.hidden = true;
    stop.addEventListener("click", onApplyBulkStop);
    status.appendChild(spin);
    status.appendChild(text);
    status.appendChild(stop);
    const split = document.createElement("span");
    split.className = "career-apply-split";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "career-apply-btn";
    btn.textContent = (CHIPS && CHIPS.MSG_BULK_TEXT) || "全部评估";
    btn.title = "自动翻页评估全部投递记录里的未评估职位（已评估、在途的自动跳过）";
    btn.addEventListener("click", onApplyBulkMain);
    const arrow = document.createElement("button");
    arrow.type = "button";
    arrow.className = "career-apply-arrow";
    arrow.title = "选择本次批量评估用的 AI 工具";
    arrow.setAttribute("aria-label", "选择本次批量评估用的 AI 工具");
    arrow.setAttribute("aria-haspopup", "menu");
    arrow.innerHTML = CHEVRON_SVG;
    arrow.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (applyBulkRun && applyBulkRun.active) return;
      openEvalMenu(arrow, (picks) => startApplyBulk(picks), {
        mode: "batch",
        total: applyBulkPendingCount(),
      });
    });
    split.appendChild(btn);
    split.appendChild(arrow);
    el.appendChild(status);
    el.appendChild(split);
    applyBulkEl = el;
    return el;
  }

  function removeApplyBulk() {
    if (applyBulkEl && applyBulkEl.parentNode) applyBulkEl.parentNode.removeChild(applyBulkEl);
    applyBulkEl = null;
  }

  function placeApplyBulk(el, mount) {
    const before = mount.before && mount.before.parentNode === mount.parent ? mount.before : null;
    if (before) {
      if (el.parentNode !== mount.parent || el.nextSibling !== before) mount.parent.insertBefore(el, before);
      return;
    }
    if (el.parentNode !== mount.parent) mount.parent.insertBefore(el, mount.parent.firstChild);
  }

  function paintApplyBulk(el, view) {
    const fp = [
      view.visible ? 1 : 0,
      view.busy ? 1 : 0,
      view.showSplit ? 1 : 0,
      view.showStop ? 1 : 0,
      view.showSpin ? 1 : 0,
      view.tone,
      view.text,
      view.title,
    ].join("|");
    if (el.dataset.careerApplyBulkFp === fp) return;
    el.dataset.careerApplyBulkFp = fp;
    el.hidden = !view.visible;
    el.className = "career-apply-bar tone-" + view.tone;
    const spin = el.querySelector(".career-apply-spin");
    const txt = el.querySelector(".career-apply-text");
    const stop = el.querySelector(".career-apply-stop");
    const split = el.querySelector(".career-apply-split");
    const btn = el.querySelector(".career-apply-btn");
    const arrow = el.querySelector(".career-apply-arrow");
    if (spin) spin.hidden = !view.showSpin;
    if (stop) stop.hidden = !view.showStop;
    if (split) split.hidden = !view.showSplit;
    if (txt) {
      txt.textContent = view.text;
      txt.title = view.title || "";
    }
    if (btn) {
      btn.disabled = !!view.busy;
      if (view.showSplit) btn.textContent = (CHIPS && CHIPS.MSG_BULK_TEXT) || "全部评估";
    }
    if (arrow) arrow.disabled = !!view.busy;
  }

  function applyPageCards() {
    const out = [];
    if (!site || typeof site.cardIsList !== "function") return out;
    let nodes;
    try {
      nodes = document.querySelectorAll(site.cardSelector);
    } catch {
      return out;
    }
    nodes.forEach((card) => {
      let ok = false;
      try {
        ok = site.cardIsList(card);
      } catch {
        ok = false;
      }
      if (!ok) return;
      const url = typeof site.cardUrl === "function" ? site.cardUrl(card) : null;
      if (!url) return;
      const key = normalizeUrl(url);
      if (!key) return;
      out.push({ card, url, key });
    });
    return out;
  }

  function applyBulkPendingCount() {
    let pending = 0;
    for (const c of applyPageCards()) {
      if (evaluated[c.key]) continue;
      if (activeRunsByKey[c.key] || cardEvalsInFlight.has(c.key)) continue;
      pending += 1;
    }
    return pending;
  }

  function renderApplyBulk() {
    if (!site || typeof site.applyBulkMount !== "function") {
      removeApplyBulk();
      return;
    }
    let mount = null;
    try {
      mount = site.applyBulkMount();
    } catch {
      mount = null;
    }
    if (!mount || !mount.parent) {
      removeApplyBulk();
      return;
    }
    if (!APPLY_BULK) return;
    ensureApplyBulkCss();
    let info = null;
    try {
      info = typeof site.applyPageInfo === "function" ? site.applyPageInfo() : null;
    } catch {
      info = null;
    }
    let view;
    if (applyBulkRun && applyBulkRun.active) {
      view = APPLY_BULK.applyBulkView({ phase: "busy", text: applyBulkStatus.text, title: applyBulkStatus.title });
    } else if (applyBulkSummary) {
      view = APPLY_BULK.applyBulkView({
        phase: applyBulkSummary.tone === "stopped" ? "stopped" : "done",
        text: applyBulkSummary.text,
        title: applyBulkSummary.title,
      });
    } else {
      const page = info ? info.page : 1;
      const totalPages = info ? info.totalPages : 1;
      view = APPLY_BULK.applyBulkView({
        phase: "idle",
        text: APPLY_BULK.applyIdleHint(page, totalPages, applyBulkPendingCount()),
        title: "自动翻页评估全部投递记录里的未评估职位（已评估、在途的自动跳过）",
      });
    }
    const el = ensureApplyBulkEl();
    placeApplyBulk(el, mount);
    paintApplyBulk(el, view);
  }

  function setApplyBusy(text, title) {
    applyBulkStatus = { text: text || "", title: title || "" };
    renderApplyBulk();
  }

  function clearApplySummaryTimer() {
    if (applyBulkSummaryTimer) {
      clearTimeout(applyBulkSummaryTimer);
      applyBulkSummaryTimer = null;
    }
  }

  function clearApplySummary() {
    clearApplySummaryTimer();
    applyBulkSummary = null;
  }

  function showApplySummary(summary, holdMs) {
    if (!summary || !APPLY_BULK) return;
    clearApplySummaryTimer();
    applyBulkSummary = { text: summary.text, title: summary.title || "", tone: summary.tone || "done" };
    renderApplyBulk();
    if (summary.toast) showToast(summary.toast, false);
    if (holdMs > 0) {
      applyBulkSummaryTimer = trackTimer(
        setTimeout(() => {
          applyBulkSummaryTimer = null;
          if (applyBulkSummary && applyBulkSummary.text === summary.text) {
            applyBulkSummary = null;
            renderApplyBulk();
          }
        }, holdMs),
      );
    }
  }

  function waitApplyCards(run) {
    const deadline = Date.now() + APPLY_BULK_LOAD_WAIT_MS;
    const ready = () => {
      if (applyPageCards().length > 0) return true;
      // 无记录的空页：分页条或 .apox 出现即视为页面已就绪，按 0 条处理。
      return !!(document.querySelector(".exrt .apox") || document.querySelector(".dw_page"));
    };
    if (ready()) return Promise.resolve();
    return new Promise((resolve) => {
      const tick = () => {
        if (run && (run.stop || run.finished)) {
          resolve();
          return;
        }
        if (ready() || Date.now() >= deadline) {
          resolve();
          return;
        }
        applyBulkPendingTimer = setTimeout(tick, 250);
      };
      applyBulkPendingTimer = setTimeout(tick, 250);
    });
  }

  async function dispatchApplyBulkCard(run, c, pick) {
    return startCardEval(c.card, c.url, pick, {
      bulk: true,
      shouldAbort: () => !!(run && (run.stop || run.finished)),
    });
  }

  async function runApplyBulkPage(run, info) {
    const page = info.page || 1;
    const totalPages = info.totalPages || 1;
    if (!info.resumed) setApplyBusy("第 " + page + "/" + totalPages + " 页 · 准备评估…", "正在读取已评估记录");
    try {
      await refreshEvaluated();
      await refreshActiveRuns();
    } catch {
      /* 读不到就按当前页内状态判定 */
    }
    if (run.stop || run.finished) return;
    await waitApplyCards(run);
    if (run.stop || run.finished) return;

    const cards = applyPageCards();
    let skipEval = 0;
    let skipInFlight = 0;
    const cands = [];
    for (const c of cards) {
      if (run.seenUrls.has(c.key)) continue;
      run.seenUrls.add(c.key);
      if (evaluated[c.key]) {
        skipEval += 1;
        run.counts.skipEvaluated += 1;
        continue;
      }
      if (activeRunsByKey[c.key] || cardEvalsInFlight.has(c.key)) {
        skipInFlight += 1;
        run.counts.skipInFlight += 1;
        continue;
      }
      cands.push(c);
    }
    if (skipEval || skipInFlight) saveApplyRun(run);

    if (!cands.length) {
      setApplyBusy(
        "第 " + page + "/" + totalPages + " 页 · 没有需要评估的职位",
        "本页 " + cards.length + " 条：已评估 " + skipEval + " · 在途 " + skipInFlight,
      );
      await applyBulkSleep(420);
      if (run.stop || run.finished) return finishApplyStopped(run);
    } else {
      setApplyBusy(
        "第 " + page + "/" + totalPages + " 页 · 评估中 0/" + cands.length,
        "本页待评估 " + cands.length + " 个",
      );
      let dispatched = 0;
      for (const c of cands) {
        if (run.stop || run.finished) return finishApplyStopped(run);
        const pick = run.picks.length ? run.picks[dispatched % run.picks.length] : null;
        setApplyBusy(
          "第 " + page + "/" + totalPages + " 页 · 评估中 " + dispatched + "/" + cands.length,
          "本页待评估 " + cands.length + " 个",
        );
        const ok = await dispatchApplyBulkCard(run, c, pick);
        if (run.stop || run.finished) return finishApplyStopped(run);
        if (ok) run.counts.eval += 1;
        else run.counts.fail += 1;
        dispatched += 1;
        saveApplyRun(run);
        setApplyBusy(
          "第 " + page + "/" + totalPages + " 页 · 评估中 " + dispatched + "/" + cands.length,
          "已派发累计 " + run.counts.eval + " 个",
        );
        await applyBulkSleep(60);
      }
    }
    if (run.stop || run.finished) return finishApplyStopped(run);

    if (info.nextUrl) {
      saveApplyRun(run);
      setApplyBusy("正在翻到第 " + (page + 1) + " 页…", "共 " + totalPages + " 页");
      await applyBulkSleep(300);
      if (run.stop || run.finished) return finishApplyStopped(run);
      location.href = info.nextUrl;
      return;
    }
    finishApplyDone(run);
  }

  function finishApplyDone(run) {
    if (!run || run.finished) return;
    run.finished = true;
    run.active = false;
    if (applyBulkRun === run) applyBulkRun = null;
    clearStoredApplyRun();
    const summary = APPLY_BULK.applySummary(run.counts, {});
    const empty = summary.text === "没有需要评估的职位";
    showApplySummary(summary, empty ? 3200 : 5200);
  }

  function finishApplyStopped(run) {
    if (!run || run.finished) return;
    run.finished = true;
    run.stop = true;
    run.active = false;
    if (applyBulkRun === run) applyBulkRun = null;
    clearStoredApplyRun();
    const summary = APPLY_BULK.applySummary(run.counts, { stopped: true });
    showApplySummary(summary, 3200);
  }

  async function startApplyBulk(rawPicks) {
    if (applyBulkRun && applyBulkRun.active) return;
    if (!APPLY_BULK || typeof site.applyBulkMount !== "function") return;
    let info = null;
    try {
      info = typeof site.applyPageInfo === "function" ? site.applyPageInfo() : null;
    } catch {
      info = null;
    }
    if (!info) {
      showToast("当前页面不支持全部评估", true);
      return;
    }
    clearApplySummary();
    const run = {
      active: true,
      startedAt: Date.now(),
      picks: APPLY_BULK.cleanPicks(rawPicks || []),
      counts: APPLY_BULK.newCounts(),
      seenUrls: new Set(),
      stop: false,
      finished: false,
    };
    applyBulkRun = run;
    if ((info.page || 1) > 1 && info.page1Url) {
      saveApplyRun(run);
      setApplyBusy("正在回到第 1 页…", "从第 1 页开始自动翻页评估");
      await applyBulkSleep(320);
      if (run.stop || run.finished) return finishApplyStopped(run);
      location.href = info.page1Url;
      return;
    }
    await runApplyBulkPage(run, info);
  }

  function onApplyBulkMain(ev) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    startApplyBulk(null);
  }

  function onApplyBulkStop(ev) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    if (!applyBulkRun || !applyBulkRun.active) return;
    const run = applyBulkRun;
    run.stop = true;
    finishApplyStopped(run);
  }

  async function maybeResumeApplyBulk() {
    if (applyBulkResumeChecked) return;
    applyBulkResumeChecked = true;
    if (!APPLY_BULK || typeof site.applyBulkMount !== "function") return;
    const stored = loadStoredApplyRun();
    if (!stored) return;
    let info = null;
    try {
      info = typeof site.applyPageInfo === "function" ? site.applyPageInfo() : null;
    } catch {
      info = null;
    }
    if (!info) {
      clearStoredApplyRun();
      return;
    }
    clearApplySummary();
    const run = {
      active: true,
      startedAt: stored.startedAt,
      picks: stored.picks,
      counts: stored.counts,
      seenUrls: new Set(stored.seenUrls || []),
      stop: false,
      finished: false,
    };
    applyBulkRun = run;
    await runApplyBulkPage(run, Object.assign({}, info, { resumed: true }));
  }

  /** 用户手动点状态标签 / 分页链接：终止本次运行，翻页后不续跑。 */
  function onApplyBulkNavClick(ev) {
    if (!applyBulkRun || !applyBulkRun.active) return;
    const target = ev && ev.target;
    if (!target || typeof target.closest !== "function") return;
    if (applyBulkEl && applyBulkEl.contains(target)) return;
    const a = target.closest("a[href]");
    if (!a) return;
    const href = a.getAttribute("href") || "";
    const inPager = !!(a.closest(".dw_page") || a.closest(".myStates") || /[?&]page=\d+/.test(href));
    if (!inPager) return;
    const run = applyBulkRun;
    run.stop = true;
    run.finished = true;
    run.active = false;
    applyBulkRun = null;
    clearStoredApplyRun();
    clearApplySummary();
    renderApplyBulk();
  }

  function start(siteDef) {
    if (document.body) init(siteDef);
    else document.addEventListener("DOMContentLoaded", () => init(siteDef));
  }

  // 站点文件通过此入口启动，并用 core 工具组装右栏按钮。
  window.__careerExtCore = {
    init: start,
    normalizeUrl,
    toast: showToast,
    showQuickError,
    makeButton,
    openReport,
    // 分数分色（>=4 绿 / >=3 橙 / 其余红）：站点自绘评分徽章时复用同一套阈值，
    // 免得两处各写一份色标，分数一样颜色却不同。
    scoreColor,
    // 站点重渲染后补回卡片上的评分/操作区（幂等，内部按数据指纹短路）。
    refreshCard: (card) => {
      if (!card || !site) return;
      const url = site.cardUrl(card);
      renderCardBadge(card, url ? normalizeUrl(url) : "");
    },
    // 站点重渲染后扫一遍所有卡，补回被摘掉的每卡操作区（幂等）。
    sweepCards: () => sweepCardActions(),
    openEvalMenu,
    choiceFields: evalChoiceFields,
    setEvalSplitDisabled,
    sendSingleEvaluate,
    sendQuickEval,
    // 通用消息通道(带回调):site 文件可用它向 background 发请求并取回(structured
    // clone 回传),如智联 zp-get-state relay。回调签名 cb(res)。content script 侧
    // chrome.runtime 可用,background 的 executeScript 结果经此取回。
    sendMsg,
    // 评估收尾轮询的登记/清除:site 文件(如 BOSS 列表右栏按钮)发起完整评估时
    // 调用 beginEval(url) 登记,成功后轮询自动收尾;发起失败时 endEval() 释放。
    beginEval: (url) => startEvalPoll(url),
    endEval: () => stopEvalPoll(),
    isQuickEvaluating: () => quickEvaluating,
    setQuickEvaluating: (v) => {
      quickEvaluating = v;
    },
  };

})();
