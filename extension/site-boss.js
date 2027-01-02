// BOSS直聘 site 适配 — 选择器 / JD 提取 / 列表右栏面板按钮。
//
// 站点无关逻辑（徽章、详情页按钮、消息、observer、diag）在 core.js；
// 本文件只含 BOSS 专属事实，末尾把适配对象交给 core 启动。
// 原 content.js 中的 CARD_SELECTOR/LINK_SELECTOR、extractDetailJd、
// extractPosterName、extractListPaneJd、ensureRightPaneButton 逻辑整体迁移至此。

(function () {
  "use strict";

  // 惰性引用 core：前导声明避免 node 测试（无 window）加载即崩；浏览器分支 init
  // 前赋值，用时必已就位。
  let C = null;

  // BOSS /web/geek/jobs list card container. The job-name anchor sits in
  // DIV.job-title > DIV.job-info > LI.job-card-box (older .job-card-wrapper is
  // gone after BOSS' list revamp). One LI per posting.
  //
  // 个人中心「感兴趣」列表（/web/geek/recommend，tab 切到「感兴趣」）是另一套骨架：
  // UL.user-jobs-ul > LI.item-boss，卡片同样带 /job_detail/ 锚点（实证 2026-11-10）。
  // 两种容器并列进选择器 —— 互斥（各自页面只出现一种），任一命中即可。
  const CARD_SELECTOR = "li.job-card-box, li.item-boss";
  const LINK_SELECTOR = 'a[href*="/job_detail/"]';

  function isDetailPath(pathname) {
    return pathname.includes("/job_detail/");
  }

  function cardIsList(card) {
    return !isDetailPath(location.pathname) && !!card.querySelector(LINK_SELECTOR);
  }

  /** Absolute posting URL for a list card (from its detail anchor). */
  function cardUrl(card) {
    const a = card.querySelector(LINK_SELECTOR);
    if (!a) return null;
    const href = a.href || a.getAttribute("href");
    return href && /^https?:\/\//i.test(href) ? href : null;
  }

  /**
   * 列表卡片的全量元字段（URL 复用 cardUrl）。BOSS v 改版多，选择器取宽、尽力而为：
   * 抓不到即空串，绝不因某字段缺失抛错。city 不在此定点（BOSS 卡片无稳定城市 class，
   * 城市过滤交由 web 侧 matchesBrowserCity 以 title 兜底，ADR-0007 E4）。
   */
  /** 卡片文本级薪资兜底提取（纯函数）。BOSS 薪资数字多为 PUA 字形混淆（清洗后无
   *  ASCII 数字 → 归「薪资未知」）；未混淆卡片经此兜底在 class 选择器落空时仍可
   *  带出薪资。规则与 bsk-extract.mjs 的 extractSalaryFromText / site-liepin 的
   *  extractSalaryFromCardText 同款，三处同改。 */
  function extractSalaryFromCardText(text) {
    const t = String(text ?? "");
    if (!t) return "";
    const m = t.match(
      /\d+(?:\.\d+)?\s*[-–~]\s*\d+(?:\.\d+)?\s*(?:千|[kK]|万)(?:\s*·\s*\d+\s*薪)?|\d+(?:\.\d+)?\s*(?:千|[kK]|万)(?:\s*·\s*\d+\s*薪)?/,
    );
    return m ? m[0].trim() : "";
  }

  function cardMeta(card) {
    const text = (sel) => {
      const el = card.querySelector(sel);
      return el ? (el.innerText || el.textContent || "").trim() : "";
    };
    const salary = text('[class*="salary"],[class*="job-price"],[class*="price"],.job-area') || extractSalaryFromCardText(card.innerText || "");
    const company = text('[class*="company-name"],[class*="company"] .name,.company-info .name,.company-info .text b,.company-info b,[class*="brand"]');
    return {
      url: cardUrl(card),
      // .job-name-text 是个人中心列表卡片的标题节点：那里锚点的 innerText 还裹着
      // 「[城市·区域]」，直接取会把城市拼进标题。先取标题节点，落空再回退锚点。
      title: text(".job-name-text") || text(LINK_SELECTOR),
      company,
      salary,
      city: undefined, // BOSS 无卡片城市 class —— 城市过滤走 web 侧 title 匹配
    };
  }

  function currentActiveUrl() {
    const ac = document.querySelector(`${CARD_SELECTOR}.active`) || document.querySelector(".job-card-wrap.active");
    const a = ac && ac.querySelector(LINK_SELECTOR);
    return a && a.href ? a.href : null;
  }

  // BOSS 详情横幅把工作城市放在独立节点（校招页同样）；inline 评估只传文本，
  // 不补这一行的话报告与地图都拿不到地点（#1998/#2029 教训）。
  const DETAIL_LOCATION_SELECTORS = [
    ".job-banner .text-city",
    ".job-primary .text-city",
    ".job-banner .job-area",
    ".job-primary .job-area",
    ".text-city",
    ".job-area",
  ];

  /** 从 document / 解析后的文档里读取详情页地点（取首个非空节点）。 */
  function pickLocationText(root) {
    if (!root || typeof root.querySelector !== "function") return "";
    for (const sel of DETAIL_LOCATION_SELECTORS) {
      const el = root.querySelector(sel);
      const t = el ? String(el.innerText || el.textContent || "").trim() : "";
      if (t) return t.replace(/\s+/g, " ").slice(0, 80);
    }
    return "";
  }

  /**
   * 从详情页 DOM 提取 JD 文本（标题+薪资+地点+描述正文），供快评直连 LLM，免服务端
   * 二次抓取。描述区选择器尽量宽松：优先含「职位描述/职位直聘描述/岗位职责」标题
   * 的文本容器，其次常见 .job-sec-text/.job-detail-txt/.text；都找不到则回退标题+
   * body 紧凑文本。返回 {title,text}，text 为空表示提取失败（按钮置灰）。
   */
  function extractDetailJd() {
    const titleEl = document.querySelector("h1") || document.querySelector('[class*="job-name"],[class*="job_title"],[class*="name"]');
    const title = titleEl ? titleEl.innerText.trim() : "";
    const priceEl = document.querySelector('[class*="job-price"],[class*="salary"]');
    const price = priceEl ? priceEl.innerText.trim() : "";
    const location = pickLocationText(document);
    // 优先找描述区：遍历元素，取第一个「文本短前缀命中职位描述类词 且 内容足够长」的容器。
    let desc = "";
    const descHit = document.querySelector('.job-sec-text, .job-detail-txt, [class*="job-sec"] .text, [class*="job-detail-text"], .text, .desc');
    if (descHit) {
      const t = descHit.innerText.trim();
      if (t.length > 80) desc = t;
    }
    if (!desc) {
      const anchors = ["职位描述", "职位直聘描述", "岗位职责", "职位详情", "职责"];
      for (const el of document.querySelectorAll("div,section,dl,dd")) {
        const txt = (el.innerText || "").trim();
        if (!txt || txt.length < 120) continue;
        const head = txt.replace(/\s+/g, "").slice(0, 12);
        if (anchors.some((a) => head.includes(a)) || head.startsWith("职位")) {
          desc = txt;
          break;
        }
      }
    }
    // 组合：标题 + 薪资 + 地点 + 描述正文。
    const parts = [title];
    if (price) parts.push(price);
    if (location) parts.push("工作地点：" + location);
    if (desc) parts.push(desc);
    const text = parts.join("\n").trim().slice(0, 12000);
    return { title, text };
  }

  /**
   * 尽力提取发帖公司名（详情页职位下方的公司块）。代招页发帖方恒在但 DOM 结构随
   * BOSS 改版变动，故选择器取宽、取不到返回空串（快评跟随策略时退回不前缀）。
   *
   * 策略：先限在职位详情主区域（.job-detail / .job-detail-banner）内找，避免页面
   * 上推荐职位/看了又看等干扰区域的公司名被首选匹配；找不到再回退全局搜索。
   */
  function extractPosterName() {
    // 职位详情主区域容器（class 随 BOSS 改版可能变化，取宽匹配）。
    const detailArea = document.querySelector(
      '.job-detail, .job-detail-banner, [class*="job-detail"], [class*="job-banner"]'
    );
    if (detailArea) {
      const el = detailArea.querySelector(
        '[class*="company-name"], [class*="company"] .name, .name-box .name, .job-co-name'
      );
      if (el) {
        const t = (el.innerText || el.textContent || "").trim();
        if (t) return t.slice(0, 40);
      }
    }
    // 回退：全局找第一个匹配（最后手段）。
    const sel = [
      '[class*="company-name"]',
      '[class*="poster-name"]',
      '.job-co-name',
      '.name-box .name',
      '.company-info .name',
      '[class*="company_info"] .name',
      '[class*="job"] [class*="company"] .name a',
    ].join(",");
    const el = document.querySelector(sel);
    if (!el) return "";
    const t = (el.innerText || el.textContent || "").trim();
    return t.slice(0, 40);
  }

  /**
   * 从列表页右栏(被选中职位的描述面板)提取 JD 文本，供「快评」用。回退到 active
   * 卡片的标题。返回 {title,text}；text 为空表示提取失败。
   */
  function extractListPaneJd() {
    const pane = document.querySelector('.job-detail-body, [class*="job-detail-body"], .job-detail-info, [class*="job-sec"]');
    let text = pane ? pane.innerText.trim() : "";
    const ac = document.querySelector(`${CARD_SELECTOR}.active`) || document.querySelector(".job-card-wrap.active");
    const titleEl = ac && (ac.querySelector('[class*="job-name"], [class*="name"]'));
    const title = titleEl ? titleEl.innerText.trim() : "";
    // 若描述区太短(没抓到正文)，拼上标题凑足可打分文本。
    if (!text || text.length < 120) text = [title, text].filter(Boolean).join("\n");
    return { title, text: text.trim().slice(0, 12000) };
  }

  // 列表右栏的「评估本职位」「快评」按钮已下线（用户决策 2026-11-10）：每卡
  // 操作区与详情页的评估入口保留。ids 仍导出（core.js 的完成回调会按 id 探测
  // DOM，元素不存在即安全跳过）；ensureRightPaneButton 保留但只做旧按钮清理。
  const LIST_EVAL_BTN_ID = "career-ext-list-eval-btn";
  const LIST_QUICK_BTN_ID = "career-ext-list-quick-btn";

  // 右栏按钮不再注入（用户决策 2026-11-10，见上方 ids 注释）。函数保留并继续
  // 导出：core.js 的 observer / applyAllInjections 以 typeof 守卫调用它，这里
  // 只负责清掉升级前已注入 DOM 的旧按钮，避免老版本残留。
  function ensureRightPaneButton() {
    for (const id of [LIST_EVAL_BTN_ID, LIST_QUICK_BTN_ID]) {
      const stale = document.getElementById(id);
      if (stale) stale.remove();
    }
  }

  // ---- 每卡操作区（快评 / 评估 + 状态胶囊）的挂载点 -----------------------
  //
  // 按钮、胶囊、评估/快评的派发与收尾全在 core（三站共用一份），本站只回答
  // 「插到哪」和「JD / 公司名从哪来」。两种卡片骨架：
  //   • /web/geek/jobs 列表卡 li.job-card-box —— 操作行接在 .job-card-footer 之后；
  //   • 个人中心「感兴趣」li.item-boss —— 没有 footer，追加在 .job-info 末尾
  //     （个人中心也没有 /web/geek/jobs 那个右栏详情面板，右栏那套按钮在那儿
  //      无处安放，所以历来是每卡一排）。
  // 两种都是整行（胶囊在左、按钮在右），只给 mounts.row。
  //
  // 快评与完整评估都需要 JD 正文，而列表卡没有：由卡片锚点**站内 fetch**详情页
  // HTML 再解析（实证 2026-11-10：带 cookie 的站内 fetch 返回完整 SSR HTML，
  // .job-sec-text 可读，不触发验证页）。这条路必须走 —— 服务端抓 BOSS 会被风控
  // 拦成空页，不带 JD 的评估会让 agent 落到 browser-extract 卡死。
  function cardActionMounts(card) {
    const footer = card.querySelector(".job-card-footer");
    if (footer && footer.parentElement) {
      return { row: { parent: footer.parentElement, before: footer.nextSibling } };
    }
    const host = card.querySelector(".job-info") || card.querySelector(".item-content") || card;
    return { row: { parent: host, before: null } };
  }

  /** 卡片上的公司名（个人中心卡片里是 b > a[href*="/gongsi/"]）。 */
  function cardCompany(card) {
    const el =
      card.querySelector('a[href*="/gongsi/"]') ||
      card.querySelector('.company-info .text b, .company-info b, [class*="company-name"]');
    const t = el ? (el.innerText || el.textContent || "").trim() : "";
    return (t.split("\n")[0] || "").trim().slice(0, 40);
  }

  /**
   * 解析详情页 HTML / 文档 → { title, text, hasDesc }。desc 取职位描述区（.job-sec-text
   * 为主）。**判定依据是「desc 元素在不在、有没有内容」，不是字数** —— BOSS 上存在
   * 只有一两句话的岗位（实证：某岗位正文 33 字「全栈开发工程师。我们自己要做一个投标
   * 自动化软件，有能力的直接联系。」），按字数判会被误当成没抓到而弹「详情页没返回
   * 职位描述（可能需要验证）」。真没描述（风控页/已下线页）时 desc 为空串，
   * hasDesc=false，由 fetchCardJd 按空判失败 —— 这里不抛错，便于区分「HTML 能读但没
   * 描述」与「网络就失败」两种成因，报错文案不同。
   */
  function readJdFromDoc(doc) {
    const pick = (sel) => {
      const el = doc.querySelector(sel);
      if (!el) return "";
      return (el.textContent || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    };
    const title = pick("h1, .job-banner .name h1, [class*='job-name']");
    const price = pick(".job-banner .salary, [class*='job-salary'], [class*='salary']");
    const location = pickLocationText(doc);
    const desc = pick(".job-sec-text, .job-detail-section .text, [class*='job-sec'] .text");
    const hasDesc = desc.length > 0;
    const parts = [title];
    if (price) parts.push(price);
    if (location) parts.push("工作地点：" + location);
    if (hasDesc) parts.push(desc);
    return {
      title,
      text: parts.filter(Boolean).join("\n").trim().slice(0, 12000),
      hasDesc,
    };
  }

  function parseDetailHtml(html) {
    return readJdFromDoc(new DOMParser().parseFromString(String(html || ""), "text/html"));
  }

  // BOSS 风控拦截页：连续站内 fetch 详情页约 5 次后，服务端 302 到
  // /web/passport/zp/security.html（标题「请稍候 - BOSS直聘」，正文只是加载骨架）。
  // 站内 fetch 不执行该页的挑战脚本，所以永远解析不出 JD —— 必须改走真实导航。
  const SECURITY_CHALLENGE_PATH = "/web/passport/zp/security.html";

  function isSecurityChallenge(res, html) {
    const finalUrl = (res && res.url) || "";
    if (String(finalUrl).indexOf(SECURITY_CHALLENGE_PATH) >= 0) return true;
    // 页面标题在最前面；只嗅前 2KB，避免对整页 HTML 跑正则。
    return /<title>\s*请稍候/.test(String(html || "").slice(0, 2000));
  }

  /**
   * 用隐藏 iframe 打开详情页：真实导航会执行风控页的挑战脚本并自动跳回详情页，
   * 随后从 iframe 文档里读 JD。轮询到描述出现即成功；超时/仍无描述则拒绝。
   */
  function loadJdViaIframe(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("aria-hidden", "true");
      frame.tabIndex = -1;
      frame.style.cssText =
        "position:fixed;left:-9999px;top:0;width:2px;height:2px;border:0;opacity:0;pointer-events:none;";
      let pollId = null;
      let timerId = null;
      const cleanup = () => {
        if (pollId) clearInterval(pollId);
        if (timerId) clearTimeout(timerId);
        frame.remove();
      };
      const succeed = (jd) => {
        cleanup();
        resolve(jd);
      };
      const giveUp = () => {
        cleanup();
        reject(new Error("详情页没返回职位描述（可能需要验证）"));
      };
      const tick = () => {
        let doc = null;
        try {
          doc = frame.contentDocument;
        } catch (err) {
          doc = null; // 跨域兜底：读不到文档就继续等/超时
        }
        if (!doc || typeof doc.querySelector !== "function") return;
        const jd = readJdFromDoc(doc);
        // 与 fetchCardJd 同一条判据：拿到描述区就算成功，短正文也是真职位。
        if (jd.hasDesc || jd.text.length >= 80) succeed(jd);
      };
      pollId = setInterval(tick, 400);
      timerId = setTimeout(giveUp, timeoutMs || 15000);
      frame.src = url;
      (document.body || document.documentElement).appendChild(frame);
    });
  }

  // 职位已删除/下线后 BOSS 详情页返回 404（「您访问的页面不存在-BOSS直聘」）。
  // 旧版把它当网络错误抛「详情页抓取失败：HTTP 404」，聊天页/列表卡评估时只弹红框。
  const JOB_MISSING_RE = /您访问的页面不存在|页面不存在-BOSS直聘/;

  function isJobMissingHtml(html) {
    return JOB_MISSING_RE.test(String(html || "").slice(0, 4000));
  }

  function jobOfflineError(status) {
    const err = new Error(
      status ? `职位已下线或已删除（详情页 HTTP ${status}）` : "职位已下线或已删除",
    );
    err.code = "job-offline";
    return err;
  }

  /** 站内抓详情页并解析出 JD；失败一律抛带原因的 Error（调用方 toast）。
   * 职位已删除/下线时 BOSS 返回 404（或 200 的「您访问的页面不存在」页）：抛
   * code=job-offline，交给 core 按「职位已下线」处理，不再当网络故障弹红框。 */
  async function fetchCardJd(url) {
    let res;
    try {
      res = await fetch(url, { credentials: "include" });
    } catch (err) {
      throw new Error(`详情页抓取失败：${err && err.message ? err.message : err}`);
    }
    if (res.status === 404 || res.status === 410) throw jobOfflineError(res.status);
    if (!res.ok) throw new Error(`详情页抓取失败：HTTP ${res.status}`);
    const html = await res.text();
    if (isJobMissingHtml(html)) throw jobOfflineError(0);
    if (!isSecurityChallenge(res, html)) {
      const jd = parseDetailHtml(html);
      // 描述区存在即成功：BOSS 有正文只有几十个字的岗位，按字数判会把它们当失败。
      if (jd.hasDesc || jd.text.length >= 80) return jd;
      throw new Error("详情页没返回职位描述（可能需要验证）");
    }
    // 风控拦截页：站内 fetch 解不了挑战，改走隐藏 iframe 的真实导航。
    return loadJdViaIframe(url);
  }

  // ---- 聊天窗口操作行挂钩（CO-69）----------------------------------------
  //
  // /web/geek/chat 的选中会话是左侧 .friend-content.selected，右侧头部职位行是
  // .chat-position-content .position-main > .position-content。聊天页 URL 不是
  // 职位页，encryptJobId 藏在页面主世界 window.chatStore.friendInfos 里，由
  // background 注入 MAIN world 读取（boss-chat-state）；这里只负责会话身份与 URL。
  const CHAT_PATH_RE = /^\/web\/geek\/chat(?:\/|$)/;

  function isChatPath(pathname) {
    return CHAT_PATH_RE.test(String(pathname || ""));
  }

  /** encryptJobId → 规范职位 URL（与列表卡共用同一把归一 key）。 */
  function bossChatUrl(encryptJobId) {
    const id = String(encryptJobId == null ? "" : encryptJobId).trim();
    if (!id || !/^[A-Za-z0-9_=+-]+$/.test(id)) return "";
    return `https://www.zhipin.com/job_detail/${id}.html`;
  }

  /** 聊天操作行挂载点：头部职位行下方（.position-main 末尾）。 */
  function chatMount() {
    if (typeof location === "undefined" || !isChatPath(location.pathname)) return null;
    const main = document.querySelector(".chat-position-content .position-main");
    const jobRow = main && main.querySelector(".position-content");
    if (!main || !jobRow) return null;
    return { parent: main, before: null, style: "" };
  }

  /** 当前会话身份：联系人 + 公司 + 列表索引（重名时后台按索引兜底）。 */
  function chatKey() {
    if (typeof location === "undefined" || !isChatPath(location.pathname)) return "";
    const selected = document.querySelector(".friend-content.selected");
    if (!selected) return "";
    const nameEl = selected.querySelector(".name-text");
    const name = nameEl ? (nameEl.textContent || "").trim() : "";
    let company = "";
    selected.querySelectorAll(".name-box > span").forEach((span) => {
      if (company || (span.classList && span.classList.contains("name-text"))) return;
      const t = (span.textContent || "").trim();
      if (t) company = t;
    });
    if (!name && !company) return "";
    const all = Array.prototype.slice.call(document.querySelectorAll(".friend-content"));
    return JSON.stringify({ name, company, index: all.indexOf(selected) });
  }

  // resolveChatJob：向 SW 问「当前选中会话对应的职位」。SW 未应答时回调可能永远不回来
  // （扩展重载后旧页脚本孤立 / 通道断开），所以加超时兜底：宁可放弃这一条也不让调用方
  // 永久挂起（全量遍历曾因此卡死在某个会话上）。
  const CHAT_JOB_REPLY_TIMEOUT_MS = 5000;
  function resolveChatJob(key) {
    return new Promise((resolve) => {
      if (!C || typeof C.sendMsg !== "function") {
        resolve(null);
        return;
      }
      let expect = null;
      try {
        expect = JSON.parse(key);
      } catch {
        expect = null;
      }
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(null), CHAT_JOB_REPLY_TIMEOUT_MS);
      try {
        C.sendMsg({ type: "boss-chat-state", expect }, (res) => {
          if (!res || !res.ok) {
            finish(null);
            return;
          }
          const url = bossChatUrl(res.encryptJobId);
          if (!url) {
            finish(null);
            return;
          }
          finish({ url, company: res.company || "", title: res.title || "" });
        });
      } catch {
        finish(null);
      }
    });
  }

  // ---- 消息列表行挂钩（BOSS 聊天页左侧会话列表）----------------------------
  //
  // 每行职位的 encryptJobId 藏在页面主世界 window.chatStore 里，由 background
  // boss-chat-list 一次取回全量精简映射；切「未读 / 新招呼」等筛选后 DOM 下标与
  // 全量 friends 不对应，所以这里按联系人身份（name + company + lastText）匹配，
  // 下标只放进缓存 key，不参与最终匹配。动作挂在 .gray.last-msg 内、最后一条
  // 消息右侧（.user-operation 图标区之前），预览文字收缩省略。
  const MSG_LIST_SELECTOR = ".friend-content";
  let bossListCache = null; // { at, list }
  let bossListPending = null;
  let bossListMeta = { total: 0, jobs: 0 }; // 最近一次 boss-chat-list：friendInfos 总数 / 带职位数

  function normText(v) {
    return String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  }

  function bossMsgRowParts(row) {
    if (!row || typeof row.querySelector !== "function") return null;
    const nameEl = row.querySelector(".name-text");
    const name = normText(nameEl ? nameEl.textContent : "");
    let company = "";
    const nameBox = row.querySelector(".name-box");
    if (nameBox) {
      for (const span of nameBox.children) {
        if (span.classList && span.classList.contains("name-text")) continue;
        if (span.tagName === "I") break; // vline 之后是职位/角色，不是公司
        const t = normText(span.textContent);
        if (t) {
          company = t;
          break;
        }
      }
    }
    const lastEl = row.querySelector(".last-msg .last-msg-text, .last-msg-text");
    const lastText = normText(lastEl ? lastEl.textContent : "");
    let index = -1;
    if (typeof document !== "undefined") index = Array.from(document.querySelectorAll(MSG_LIST_SELECTOR)).indexOf(row);
    if (!name && !company) return null;
    return { name, company, lastText, index };
  }

  /** 行身份 key：联系人 + 公司 + 最后消息 + 当前下标（下标只用于区分同身份行）。 */
  function msgListRowKey(row) {
    const parts = bossMsgRowParts(row);
    return parts ? JSON.stringify(parts) : "";
  }

  function msgListMount(row) {
    if (!row || typeof row.querySelector !== "function") return null;
    const host = row.querySelector(".gray.last-msg") || row.querySelector(".last-msg");
    if (!host) return null;
    const op = host.querySelector(".user-operation");
    return { parent: host, before: op && op.parentNode === host ? op : null };
  }

  function setStyleProp(el, prop, value) {
    if (el.style[prop] !== value) el.style[prop] = value;
  }

  /** 行内宿主收敛：.last-msg 保持单行 flex，预览文字可收缩省略，动作不换行。 */
  function prepareMsgListRow(row) {
    if (!row || typeof row.querySelector !== "function") return;
    const host = row.querySelector(".gray.last-msg") || row.querySelector(".last-msg");
    if (host && host.dataset.careerMsgHost !== "1") {
      if (typeof getComputedStyle === "function" && getComputedStyle(host).display !== "flex") {
        setStyleProp(host, "display", "flex");
      }
      setStyleProp(host, "alignItems", "center");
      setStyleProp(host, "minWidth", "0");
      host.dataset.careerMsgHost = "1";
    }
    const textEl = row.querySelector(".last-msg-text");
    if (textEl && textEl.dataset.careerMsgText !== "1") {
      setStyleProp(textEl, "flex", "1 1 auto");
      setStyleProp(textEl, "minWidth", "0");
      setStyleProp(textEl, "overflow", "hidden");
      setStyleProp(textEl, "textOverflow", "ellipsis");
      setStyleProp(textEl, "whiteSpace", "nowrap");
      textEl.dataset.careerMsgText = "1";
    }
  }

  /** 按联系人身份从全量映射里挑出对应条目（纯函数，node 单测直测）。 */
  function matchBossListEntry(list, parts) {
    const entries = (Array.isArray(list) ? list : []).filter((e) => e && e.encryptJobId);
    if (!entries.length || !parts) return null;
    // 全量枚举构造的 key 带 uniqueId：先按会话唯一号精确命中，同名同公司同消息的
    // 两段会话不能只靠身份字段区分。
    const uid = normText(parts.uniqueId);
    if (uid) {
      const exact = entries.find((e) => normText(e.uniqueId) === uid);
      if (exact) return exact;
    }
    const name = normText(parts.name);
    const company = normText(parts.company);
    const lastText = normText(parts.lastText);
    const lastHit = (e) => {
      const t = normText(e && e.lastText);
      return !!(t && lastText && (t === lastText || t.includes(lastText) || lastText.includes(t)));
    };
    const byNameCompany = entries.filter(
      (e) => (!name || normText(e.name) === name) && (!company || normText(e.brandName) === company),
    );
    if (byNameCompany.length) {
      if (lastText) {
        const hit = byNameCompany.find(lastHit);
        if (hit) return hit;
      }
      return byNameCompany[0];
    }
    if (name) {
      const byName = entries.filter((e) => normText(e.name) === name);
      if (byName.length) {
        if (lastText) {
          const hit = byName.find(lastHit);
          if (hit) return hit;
        }
        return byName[0];
      }
    }
    if (company) {
      const byCompany = entries.filter((e) => normText(e.brandName) === company);
      if (byCompany.length) return byCompany[0];
    }
    return null;
  }

  // SW 未应答（页面冻结 / 脚本孤立 / 通道断开）时回调可能永不触发：getBossChatList
  // 是 loadAllBossConversations 与 resolveMsgListJob 的入口，不设超时会让全量遍历
  // 永久挂在第一条请求上（实测卡在 0/40 且后续每轮复用同一个卡死的 pending）。
  const BOSS_LIST_REPLY_TIMEOUT_MS = 8000;
  function getBossChatList(force) {
    if (!C || typeof C.sendMsg !== "function") return Promise.resolve([]);
    if (!force && bossListCache && Date.now() - bossListCache.at < 1500) return Promise.resolve(bossListCache.list);
    if (!force && bossListPending) return bossListPending;
    const pending = new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (list) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(list);
      };
      timer = setTimeout(() => finish([]), BOSS_LIST_REPLY_TIMEOUT_MS);
      C.sendMsg({ type: "boss-chat-list" }, (res) => {
        const list = res && res.ok && Array.isArray(res.list) ? res.list : [];
        if (list.length) bossListCache = { at: Date.now(), list };
        if (res && res.ok) {
          bossListMeta = {
            total: Number(res.infoTotal) || 0,
            jobs: Number(res.infoJobs) || 0,
          };
        }
        finish(list);
      });
    });
    bossListPending = pending;
    pending.then(() => {
      if (bossListPending === pending) bossListPending = null;
    });
    return pending;
  }

  /**
   * 全量会话 → 「全部评估」目标（纯函数，node 单测直测）：只保留带 encryptJobId
   * 的会话。key 带会话唯一号（uniqueId）而不是 DOM 下标，同名同公司同消息的两
   * 段会话也能区分；返回项同时带 url 供 core 直接写解析缓存。
   */
  function bossBulkEntries(list) {
    const out = [];
    const seen = new Set();
    for (const e of Array.isArray(list) ? list : []) {
      if (!e || !e.encryptJobId) continue;
      const url = bossChatUrl(e.encryptJobId);
      if (!url) continue;
      const name = normText(e.name);
      const company = normText(e.brandName);
      const lastText = normText(e.lastText);
      const uniqueId = normText(e.uniqueId) || normText(e.encryptJobId);
      const key = JSON.stringify({ name, company, lastText, index: -1, uniqueId });
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, url, company: String(e.brandName || ""), title: String(e.jobName || "") });
    }
    return out;
  }

  const BOSS_LOAD_ALL_MAX_MS = 45000;
  const BOSS_LOAD_ALL_IDLE_MS = 2500;
  const BOSS_LOAD_ALL_STEP_MS = 350;
  let bossLoadAllPromise = null;

  /**
   * 滚动会话列表把 BOSS 分页会话全部拉完：虚拟列表每次滚到底才请求下一页，
   * 分页到达前 chatStore.friendInfos 里只有已加载会话带 encryptJobId（实测
   * 445 条会话首屏只有 112 条带职位）。用 boss-chat-list 的 infoTotal /
   * infoJobs 判断是否加载完整，结束后还原滚动位置；并发调用共用同一轮加载。
   */
  function loadAllBossConversations(onProgress) {
    if (bossLoadAllPromise) return bossLoadAllPromise;
    bossLoadAllPromise = (async () => {
      const box = document.querySelector(".user-list-content");
      if (!box) return;
      const origTop = box.scrollTop;
      const startedAt = Date.now();
      let lastJobs = -1;
      let lastProgressAt = Date.now();
      try {
        while (Date.now() - startedAt < BOSS_LOAD_ALL_MAX_MS) {
          await getBossChatList(true);
          const total = bossListMeta.total;
          const jobs = bossListMeta.jobs;
          if (jobs !== lastJobs) {
            lastJobs = jobs;
            lastProgressAt = Date.now();
            if (typeof onProgress === "function" && jobs > 0) onProgress(jobs);
          }
          if (total > 0 && jobs >= total) break;
          if (Date.now() - lastProgressAt > BOSS_LOAD_ALL_IDLE_MS) break;
          box.scrollTop = box.scrollHeight;
          try {
            box.dispatchEvent(new Event("scroll", { bubbles: true }));
          } catch {
            /* 事件派发失败不影响滚动本身 */
          }
          await new Promise((r) => setTimeout(r, BOSS_LOAD_ALL_STEP_MS));
        }
      } finally {
        try {
          box.scrollTop = origTop;
          box.dispatchEvent(new Event("scroll", { bubbles: true }));
        } catch {
          /* 还原失败无碍 */
        }
      }
    })().finally(() => {
      bossLoadAllPromise = null;
    });
    return bossLoadAllPromise;
  }

  /**
   * 「全部评估」加载阶段的全量会话枚举（供 core msgBulkLoadAll 优先调用）：
   * BOSS 聊天会话列表是虚拟滚动，DOM 只渲染窗口内约 40 行、滚动到底才分页拉下
   * 一页，靠滚 DOM 收集不全；先把列表滚到底把全部分页拉完（见
   * loadAllBossConversations），再读 chatStore.friendInfos 全量会话（带
   * encryptJobId），由后台 boss-chat-list 一次取回。取不到全量（列表空/请求
   * 失败）返回 null，让 core 回退 DOM 滚动加载。
   */
  async function msgBulkEnumerate(onProgress) {
    await loadAllBossConversations(onProgress);
    const list = await getBossChatList(true);
    if (!Array.isArray(list) || !list.length) return null;
    return bossBulkEntries(list);
  }

  async function resolveMsgListJob(key) {
    let parts = null;
    try {
      parts = typeof key === "string" ? JSON.parse(key) : key;
    } catch {
      parts = null;
    }
    if (!parts || typeof parts !== "object") return null;
    let list = await getBossChatList(false);
    let hit = matchBossListEntry(list, parts);
    if (!hit) {
      // 列表可能刚刷新（新会话 / 切筛选）：强制重取一次再匹配。
      list = await getBossChatList(true);
      hit = matchBossListEntry(list, parts);
    }
    if (!hit) return null;
    const url = bossChatUrl(hit.encryptJobId);
    if (!url) return null;
    return { url, company: hit.brandName || "", title: hit.jobName || "" };
  }

  /** 从 BOSS 会话/职位数据里识别「职位已下线」：jobLimit=1 / jobValidStatus=2 / 文案。 */
  function bossJobOfflineHint(entry) {
    if (!entry || typeof entry !== "object") return null;
    const sources = [entry, entry.job, entry.data].filter((o) => o && typeof o === "object");
    const read = (keys) => {
      for (const src of sources) {
        for (const k of keys) {
          if (src[k] != null && src[k] !== "") return src[k];
        }
      }
      return undefined;
    };
    const limit = read(["jobLimit"]);
    if (limit != null) {
      if (Number(limit) === 1 || String(limit) === "1") return true;
      if (Number(limit) === 0 || String(limit) === "0") return false;
    }
    const valid = read(["jobValidStatus", "validStatus"]);
    if (valid != null) {
      if (Number(valid) === 2 || String(valid) === "2") return true;
      if (Number(valid) === 1 || String(valid) === "1") return false;
    }
    const offline = read(["offline", "isOffline", "jobOffline", "closed", "isClosed", "jobClosed"]);
    if (offline === true || offline === "true" || offline === 1) return true;
    if (offline === false || offline === "false" || offline === 0) return false;
    const desc = read(["jobStatusDesc", "jobStateDesc", "jobStatusName", "statusDesc"]);
    if (desc != null) {
      const t = String(desc);
      if (/下线|关闭|暂停|停止招聘|失效|过期|不存在/.test(t)) return true;
      if (/在线|招聘中|发布中|正常/.test(t)) return false;
    }
    const status = read(["jobStatus", "jobState"]);
    if (typeof status === "string") {
      if (/下线|关闭|暂停|停止招聘|失效|过期|不存在/.test(status)) return true;
      if (/在线|招聘中|发布中|正常/.test(status)) return false;
    }
    return null;
  }

  /** 调 BOSS 会话职位数据接口，取 jobLimit 等状态字段；失败返回 null 交给详情页兜底。 */
  async function fetchBossJobData(hit) {
    if (!hit || typeof hit !== "object" || typeof fetch !== "function") return null;
    const bossId = normText(hit.encryptBossId || hit.bossId || hit.encryptUserId);
    const bossSource = normText(hit.friendSource != null ? hit.friendSource : hit.jobSource);
    const securityId = normText(hit.securityId);
    if (!bossId || !bossSource || !securityId) return null;
    try {
      const body = new URLSearchParams({ bossId, bossSource, securityId }).toString();
      const r = await fetch("/wapi/zpchat/geek/getBossData", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest",
        },
        body,
      });
      if (!r || !r.ok) return null;
      const j = await r.json().catch(() => null);
      if (!j || j.code !== 0 || !j.zpData) return null;
      return Object.assign({}, j.zpData.data || {}, j.zpData.job || {});
    } catch {
      return null;
    }
  }

  /** BOSS 进入会话接口：jobLimit=1 即对方职位已下线（页面自己的提示口径）。 */
  async function fetchBossEnterInfo(securityId, jobSource) {
    if (!securityId || typeof fetch !== "function") return null;
    try {
      const body = new URLSearchParams({
        jobSource: normText(jobSource),
        k810: "0",
        securityId: normText(securityId),
      }).toString();
      const r = await fetch("/wapi/zpchat/session/geekEnter", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest",
        },
        body,
      });
      if (!r || !r.ok) return null;
      const j = await r.json().catch(() => null);
      if (!j || j.code !== 0 || !j.zpData) return null;
      return j.zpData;
    } catch {
      return null;
    }
  }

  function checkJobOfflineByUrl(url) {
    if (!C || typeof C.sendMsg !== "function" || !url) return Promise.resolve(false);
    return new Promise((resolve) => {
      C.sendMsg({ type: "check-job-offline", url }, (res) => {
        resolve(!!(res && res.ok && res.offline === true));
      });
    });
  }

  /** 站内抓详情页 HTML 兜底判下线：能读到 job-sec-text 即在线，命中「职位已关闭」即下线。 */
  async function checkBossJobOfflineByPage(url) {
    if (typeof fetch !== "function" || !url) return null;
    try {
      const r = await fetch(url, { credentials: "include" });
      if (!r) return null;
      // 岗位被删除后 BOSS 详情页返回 404（「您访问的页面不存在」）。
      if (r.status === 404 || r.status === 410) return true;
      if (!r.ok) return null;
      const html = await r.text();
      if (!html) return null;
      const slim = html
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
      if (/职位已关闭|该职位已关闭|职位已下线|该职位已下线|停止招聘|职位不存在|职位已不存在/.test(slim)) return true;
      if (/您访问的页面不存在|页面不存在-BOSS直聘/.test(slim)) return true;
      if (/job-sec-text|job-detail/.test(html)) return false;
      return null;
    } catch {
      return null;
    }
  }

  async function checkMsgJobOffline(key, res) {
    let parts = null;
    try {
      parts = typeof key === "string" ? JSON.parse(key) : key;
    } catch {
      parts = null;
    }
    // 会话接口说「在线」不代表详情页还在（实测删岗后接口仍可能回在线），只把
    // 接口的「下线」当真；页面判定（404/关闭文案）优先于接口的「在线」。
    let apiOnline = false;
    if (parts && typeof parts === "object") {
      let list = await getBossChatList(false);
      let hit = matchBossListEntry(list, parts);
      if (!hit) {
        list = await getBossChatList(true);
        hit = matchBossListEntry(list, parts);
      }
      if (hit) {
        const hint = bossJobOfflineHint(hit);
        if (hint === true) return true;
        if (hint === false) apiOnline = true;
        const data = await fetchBossJobData(hit);
        if (data) {
          const apiHint = bossJobOfflineHint(data);
          if (apiHint === true) return true;
          if (apiHint === false) apiOnline = true;
          const jobSource = data.jobSource != null ? data.jobSource : hit.jobSource != null ? hit.jobSource : hit.friendSource;
          const enter = await fetchBossEnterInfo(hit.securityId, jobSource);
          const enterHint = bossJobOfflineHint(enter);
          if (enterHint === true) return true;
          if (enterHint === false) apiOnline = true;
        }
      }
    }
    const pageHint = await checkBossJobOfflineByPage(res && res.url);
    if (pageHint != null) return pageHint;
    if (apiOnline) return false;
    return checkJobOfflineByUrl(res && res.url);
  }

  function msgListBulkMount() {
    if (typeof document === "undefined") return null;
    const tabs = document.querySelector(".chat-user .label-list") || document.querySelector(".label-list");
    if (tabs && tabs.parentNode) {
      const content = tabs.parentNode.querySelector(".chat-content");
      if (content && content.parentNode === tabs.parentNode) return { parent: tabs.parentNode, before: content };
      return { parent: tabs.parentNode, after: tabs };
    }
    const list = document.querySelector(".user-list");
    if (list && list.parentNode) return { parent: list.parentNode, before: list };
    return null;
  }

  // ---- 聊天页：会话首条消息时间 → 首次沟通日（= 投递日） -------------------
  // 实测 DOM：.chat-record .im-list .message-item 每条消息带 .item-time .time，
  // 文本如 "12-07 12:54"（无年份）/ "昨天 12:54" / "2026-12-07 12:54"；首条
  // 消息的时间即首次沟通日。解析交给 applied-date-pure.js。
  function chatAppliedDate(root) {
    const scope = root || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function") return null;
    const pure = typeof window !== "undefined" && window.__careerAppliedDatePure;
    if (!pure || typeof pure.earliestBossDate !== "function") return null;
    const nodes = scope.querySelectorAll(".chat-record .im-list .message-item .item-time .time");
    if (!nodes || !nodes.length) return null;
    const texts = [];
    for (const node of nodes) texts.push(String(node.textContent || "").trim());
    return pure.earliestBossDate(texts, new Date());
  }

  // ---- 一键同步：自动遍历会话列表采首条消息时间（上限可配，默认 20；0 = 全部）----
  // 逐个点开左侧会话行（与人工点击同源，会话间停顿放慢节奏），等该行选中且聊天
  // 记录渲染后读首条消息时间（chatAppliedDate）+ 会话身份（chatKey）→ 职位 URL。
  // 没消息的会话（刚打招呼还没聊）解析不出日期，跳过不猜。
  //
  // v2 storage 收割：每采完一个会话就把累计快照写入 chrome.storage.local（按 runId
  // 隔离），SW 轮询收割；不再依赖 sendResponse 长挂应答链（MV3 长任务会把应答链
  // 弄断）。同时 SW 中途死亡也不丢已采数据。
  // 风控复盘（2027-01-02 多轮全量实测）：
  //   1) 连续快速点开会话会触发 BOSS 安全验证 —— 每轮都在点开 ~375–389 个会话、
  //      约 20 分钟（≈19 次/分钟）时被跳到 /web/passport/zp/verify.html。点开会话
  //      本身会打 BOSS 的会话接口，高频 + 高累计量是最可疑的信号。
  //   2) 被风控/中断后重跑没有游标：又从头点开已采过的会话，既浪费又把风控分数
  //      继续堆高，所以越跑越容易撞验证页。
  //   3) 原先 1.5~4s 的间隔太密；且 262/287 处的停摆是后台标签页定时器节流
  //      （SW 侧长跑时把 BOSS 页切在前台规避），两者要分开看。
  // 对策：① 跨轮断点续采缓存（已成功的会话下次直接跳过不点开）② 压到平均
  // ≈6 次/分钟：会话间 3.0~7.0s 随机、每 15~25 个会话小歇 25~50s、每 100~130 个
  // 会话长冷却 3~6 分钟把风控滑动窗口晾过去 ③ 点击前做拟人指针动作。
  const BOSS_CHAT_GAP_MIN_MS = 3000; // 会话之间最小停顿
  const BOSS_CHAT_GAP_JITTER_MS = 4000; // 额外随机抖动上限（3.0~7.0s）
  const BOSS_CHAT_REST_EVERY_MIN = 15; // 每多少个会话小歇一次（下限）
  const BOSS_CHAT_REST_EVERY_MAX = 25; // 上限
  const BOSS_CHAT_REST_MIN_MS = 25000; // 小歇时长下限
  const BOSS_CHAT_REST_MAX_MS = 50000; // 上限
  const BOSS_CHAT_COOLDOWN_EVERY_MIN = 100; // 每多少个会话长冷却一次（下限）
  const BOSS_CHAT_COOLDOWN_EVERY_MAX = 130; // 上限
  const BOSS_CHAT_COOLDOWN_MIN_MS = 3 * 60 * 1000; // 长冷却下限
  const BOSS_CHAT_COOLDOWN_MAX_MS = 6 * 60 * 1000; // 长冷却上限
  // 跨轮续采缓存：行身份 → 已采成功的职位 URL + 日期。只存成功项（无消息时间/
  // 无职位 URL 的会话下轮重采，避免把临时渲染失败固化成永久跳过）。行身份带
  // lastText，会话有新消息时身份变化会重新点开；条目 7 天后过期重采复核。
  const BOSS_CHAT_CACHE_KEY = "careerOps.appliedDateBoss.chatCache.v1";
  const BOSS_CHAT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const BOSS_APPLIED_STATE_KEY = "careerOps.appliedDateBoss.v2";
  const BOSS_APPLIED_STOP_KEY = "careerOps.appliedDateBoss.v2.stop";
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function bossChatRandInt(min, max, random) {
    const r = typeof random === "function" ? random() : Math.random();
    const clamped = r >= 1 ? 0.999999 : r < 0 ? 0 : r;
    return min + Math.floor(clamped * (max - min + 1));
  }

  /**
   * 下一次会话间停顿/歇息安排（纯函数，node 单测直测）。
   * @param {number} clicked 已点开的会话数（缓存跳过的会话不计入，避免把缓存放慢）
   * @param {{restAt?:number, cooldownAt?:number}} state 上次安排
   * @param {() => number} [random] 注入随机源（测试用）
   * @returns {{gapMs:number, kind:"none"|"rest"|"cooldown", restMs:number, restAt:number, cooldownAt:number}}
   */
  function planBossChatPacing(clicked, state, random) {
    const gapMs = BOSS_CHAT_GAP_MIN_MS + bossChatRandInt(0, BOSS_CHAT_GAP_JITTER_MS, random);
    const count = Number.isFinite(clicked) && clicked > 0 ? Math.floor(clicked) : 0;
    let restAt =
      state && Number.isFinite(state.restAt)
        ? state.restAt
        : bossChatRandInt(BOSS_CHAT_REST_EVERY_MIN, BOSS_CHAT_REST_EVERY_MAX, random);
    let cooldownAt =
      state && Number.isFinite(state.cooldownAt)
        ? state.cooldownAt
        : bossChatRandInt(BOSS_CHAT_COOLDOWN_EVERY_MIN, BOSS_CHAT_COOLDOWN_EVERY_MAX, random);
    let kind = "none";
    let restMs = 0;
    if (count >= cooldownAt) {
      kind = "cooldown";
      restMs = bossChatRandInt(BOSS_CHAT_COOLDOWN_MIN_MS, BOSS_CHAT_COOLDOWN_MAX_MS, random);
      cooldownAt = count + bossChatRandInt(BOSS_CHAT_COOLDOWN_EVERY_MIN, BOSS_CHAT_COOLDOWN_EVERY_MAX, random);
      // 冷却后重新起算小歇，别紧接着再歇一次
      restAt = count + bossChatRandInt(BOSS_CHAT_REST_EVERY_MIN, BOSS_CHAT_REST_EVERY_MAX, random);
    } else if (count >= restAt) {
      kind = "rest";
      restMs = bossChatRandInt(BOSS_CHAT_REST_MIN_MS, BOSS_CHAT_REST_MAX_MS, random);
      restAt = count + bossChatRandInt(BOSS_CHAT_REST_EVERY_MIN, BOSS_CHAT_REST_EVERY_MAX, random);
    }
    return { gapMs, kind, restMs, restAt, cooldownAt };
  }

  /** 规整跨轮续采缓存：只保留带 url+date 且未过期的条目（纯函数）。 */
  function normalizeBossChatCache(raw, now, ttlMs) {
    const entries = raw && raw.v === 1 && raw.entries && typeof raw.entries === "object" ? raw.entries : null;
    if (!entries) return {};
    const at = typeof now === "number" ? now : Date.now();
    const ttl = typeof ttlMs === "number" ? ttlMs : BOSS_CHAT_CACHE_TTL_MS;
    const out = {};
    for (const key of Object.keys(entries)) {
      const hit = entries[key];
      if (!hit || typeof hit !== "object") continue;
      const url = typeof hit.url === "string" ? hit.url.trim() : "";
      const date = typeof hit.date === "string" ? hit.date.trim() : "";
      const stamp = Number(hit.at) || 0;
      if (!url || !date || !stamp) continue;
      if (at - stamp > ttl) continue;
      out[key] = { url, date, name: typeof hit.name === "string" ? hit.name : "", at: stamp };
    }
    return out;
  }

  /** 会话页是否已被风控带走：返回非空字符串表示应立刻停止采集。 */
  function bossChatBlockedReason() {
    try {
      if (typeof location === "undefined") return "";
      if (!isChatPath(location.pathname)) {
        const href = String(location.href || "");
        const title = String(document.title || "");
        if (/passport|\/verify|captcha|security/i.test(href) || /安全验证|验证码|滑动|安全检测/.test(title)) {
          return "触发 BOSS 安全验证，已停止（完成验证后再点一次同步会从断点继续；已采部分照常写回）";
        }
        return `页面已离开会话页（${title || href.slice(0, 100)}），已停止`;
      }
    } catch {
      /* 拿不到 location 时不做判断 */
    }
    return "";
  }

  function bossAppliedWriteState(runId, state) {
    if (!runId) return;
    try {
      if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
      chrome.storage.local
        .set({ [BOSS_APPLIED_STATE_KEY]: { v: 2, runId, updatedAt: Date.now(), ...state } })
        .catch(() => {});
    } catch {
      /* 存储写入失败不阻断采集；SW 端按超时收尾 */
    }
  }

  async function bossAppliedStopRequested(runId) {
    if (!runId) return false;
    try {
      if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return false;
      const got = await chrome.storage.local.get(BOSS_APPLIED_STOP_KEY);
      return !!(got && got[BOSS_APPLIED_STOP_KEY] === runId);
    } catch {
      return false;
    }
  }

  async function bossChatCacheRead() {
    try {
      if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return {};
      const got = await chrome.storage.local.get(BOSS_CHAT_CACHE_KEY);
      return normalizeBossChatCache(got && got[BOSS_CHAT_CACHE_KEY], Date.now());
    } catch {
      return {};
    }
  }

  function bossChatCacheWrite(entries) {
    try {
      if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
      chrome.storage.local.set({ [BOSS_CHAT_CACHE_KEY]: { v: 1, entries } }).catch(() => {});
    } catch {
      /* 缓存写失败只影响下次续采效率，不影响本轮采集 */
    }
  }

  function collectAppliedChats(limit, report, runId) {
    const rawLimit = limit === 0 || limit === "0" ? 0 : Number(limit);
    const unlimited = rawLimit === 0; // 0 = 不设上限，点开全部会话
    const cap = unlimited ? Infinity : Math.max(1, Math.min(Math.trunc(rawLimit) || 20, 50));
    // 刷新/新开页后 SPA 渲染有延迟：等会话列表真正出现再取行（最多 10s）
    const waitRows = async () => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const rows =
          typeof document !== "undefined" && isChatPath(location.pathname)
            ? Array.prototype.slice.call(document.querySelectorAll(MSG_LIST_SELECTOR))
            : [];
        if (rows.length) return rows;
        await sleepMs(500);
      }
      return [];
    };
    const items = [];
    const itemKeys = new Set(); // url|date 去重（缓存复用 + 新采同一职位只留一条）
    let scanned = 0; // 本轮实际点开的会话数
    let cached = 0; // 复用跨轮缓存、未点开的会话数（仅 0=全部 模式）
    let total = 0;
    let noDate = 0; // 点开后 12s 内解析不出首条消息时间（无消息会话/渲染未就绪）
    let noUrl = 0; // 有日期但解析不出职位 URL（chatStore 无匹配职位）
    let aborted = false;
    let riskStop = ""; // 非空 = 被风控/离开会话页，按该原因中止并收尾（已采条目保留）
    let stage = ""; // 当前阶段（load-all 加载全量会话 / scan 逐屏扫描），进度展示与卡死定位用
    let resting = false; // 正在拟人歇息/冷却（进度提示用；期间仍写心跳避免看门狗误杀）
    let chatCache = null; // 仅 0=全部 模式启用跨轮续采缓存（行身份 → {url,date,name,at}）
    const names = []; // 本轮点开的会话名（诊断用）
    const pushItem = (url, date, name) => {
      const itemKey = `${url}|${date}`;
      if (itemKeys.has(itemKey)) return false;
      itemKeys.add(itemKey);
      items.push({ url, date, name: name || "" });
      return true;
    };
    const rememberChat = (rowKey, url, date, name) => {
      if (!chatCache || !rowKey || !url || !date) return;
      chatCache[rowKey] = { url, date, name: name || "", at: Date.now() };
      bossChatCacheWrite(chatCache);
    };
    const blockedNow = () => {
      if (riskStop) return true;
      const reason = bossChatBlockedReason();
      if (reason) riskStop = reason;
      return !!riskStop;
    };
    const persist = (extra) => {
      bossAppliedWriteState(runId, {
        items: items.map((it) => ({ url: it.url, date: it.date, name: it.name || "" })),
        scanned,
        cached,
        total,
        noDate,
        noUrl,
        stage,
        resting,
        names: names.slice(0, 600),
        done: false,
        error: "",
        aborted,
        ...(extra || {}),
      });
    };
    // 拟人歇息：把长停顿切成 ≤8s 小段，每段写一次状态心跳（updatedAt 刷新，SW 看门狗
    // 不会误判卡死），同时及时响应停止指令与风控跳转。
    const politeRest = async (ms) => {
      resting = true;
      const deadline = Date.now() + ms;
      let ok = true;
      try {
        while (Date.now() < deadline) {
          if (await bossAppliedStopRequested(runId)) {
            aborted = true;
            ok = false;
            break;
          }
          if (blockedNow()) {
            ok = false;
            break;
          }
          persist();
          await sleepMs(Math.min(8000, Math.max(0, deadline - Date.now())));
        }
      } finally {
        resting = false;
        persist();
      }
      return ok && !aborted && !riskStop;
    };
    // 节奏：会话间 3.0~7.0s 随机 → 到点小歇 25~50s / 长冷却 3~6min（见 planBossChatPacing）。
    // 返回 false 表示期间被停止或被风控，调用方应退出遍历。
    let paceState = { restAt: NaN, cooldownAt: NaN };
    const paceAfterChat = async () => {
      const plan = planBossChatPacing(scanned, paceState);
      paceState = { restAt: plan.restAt, cooldownAt: plan.cooldownAt };
      await sleepMs(plan.gapMs);
      if (!plan.restMs) return !aborted && !riskStop;
      return politeRest(plan.restMs);
    };
    const waitSelected = async (name) => {
      // 按会话名等选中：列表可能虚拟重渲染，行元素引用会失效，身份字段才是稳定锚
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const sel = document.querySelector(".friend-content.selected");
        const selName = normText(sel && sel.querySelector(".name-text") ? sel.querySelector(".name-text").textContent : "");
        if (sel && selName && selName === name) return true;
        await sleepMs(300);
      }
      return false;
    };
    const waitChatDate = async () => {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const date = chatAppliedDate();
        if (date) return date;
        await sleepMs(300);
      }
      return null;
    };
    // 拟人点击：先滚到可见 + 派发指针事件再 click（合成 click 拿不到 isTrusted，
    // 但至少不要是「零指针事件直接 click」这种最廉价的特征）。
    const humanClickRow = (row) => {
      try {
        if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
      } catch {
        /* 滚动失败仍继续点击 */
      }
      try {
        if (typeof MouseEvent === "function" && typeof row.getBoundingClientRect === "function") {
          const rect = row.getBoundingClientRect();
          const init = {
            bubbles: true,
            cancelable: true,
            view: typeof window !== "undefined" ? window : undefined,
            clientX: Math.round(rect.left + rect.width * (0.35 + Math.random() * 0.3)),
            clientY: Math.round(rect.top + rect.height * (0.3 + Math.random() * 0.4)),
          };
          for (const type of ["mouseover", "mousemove", "mousedown", "mouseup"]) {
            row.dispatchEvent(new MouseEvent(type, init));
          }
        }
      } catch {
        /* 指针事件失败时直接 click */
      }
      row.click();
    };
    const processRow = async (row, rowKey) => {
      const nameEl = row.querySelector(".name-text");
      const name = normText(nameEl ? nameEl.textContent : "");
      scanned++;
      if (name) names.push(name);
      try {
        humanClickRow(row);
      } catch {
        persist();
        return;
      }
      const selected = await waitSelected(name);
      if (name && !selected) {
        // 点开后列表没切到这个会话（行元素失效 / 虚拟列表重渲染）：此时聊天区仍是
        // 上一个会话的内容，读出来的日期会张冠李戴，直接跳过不猜。
        noDate++;
        persist();
        return;
      }
      const date = await waitChatDate();
      if (date && name) {
        const selNameEl = document.querySelector(".friend-content.selected .name-text");
        if (normText(selNameEl ? selNameEl.textContent : "") !== name) {
          // 取日期期间选中项又变了（同名会话防误判）：本轮读到的日期不属于这个会话
          noDate++;
          persist();
          return;
        }
      }
      if (date) {
        const selKey = chatKey();
        const job = selKey ? await Promise.resolve(resolveChatJob(selKey)).catch(() => null) : null;
        if (job && job.url) {
          pushItem(job.url, date, name);
          rememberChat(rowKey, job.url, date, name);
        } else noUrl++;
      } else {
        noDate++;
      }
      persist();
      if (typeof report === "function") {
        try {
          report({ scanned, cached, cap: unlimited ? 0 : cap, total, name, found: items.length, noDate, noUrl, unlimited });
        } catch {
          /* 进度回调失败不影响采集 */
        }
      }
    };
    const rowVisitKey = (row) => {
      const parts = bossMsgRowParts ? bossMsgRowParts(row) : null;
      if (!parts) return "";
      return `${parts.name}\u0001${parts.company}\u0001${parts.lastText}`;
    };
    // 访问一个尚未处理过的会话行：命中跨轮缓存就直接并入结果（不点开 → 不再
    // 触发会话加载请求，也不会把风控分数越堆越高）；未命中才点开采集。
    // 返回 true 表示可继续遍历，false = 已停止/被风控。
    const visitRow = async (row, freshKey, visited) => {
      if (visited) visited.add(freshKey);
      const hit = chatCache && freshKey ? chatCache[freshKey] : null;
      if (hit) {
        cached++;
        pushItem(hit.url, hit.date, hit.name);
        persist();
        return !aborted && !riskStop;
      }
      await processRow(row, freshKey);
      return paceAfterChat();
    };
    // 不设上限：BOSS 左侧会话列表是虚拟滚动（DOM 只渲染窗口内约 40 行），必须边滚
    // 边扫才能点开全部会话。先复用全量加载把分页会话拉完（拿到总数），再从顶部按
    // 屏向下滚，每屏把当前渲染且未访问过的行逐个处理；按身份去重防虚拟列表重渲染。
    const traverseAllRows = async () => {
      const box = typeof document !== "undefined" ? document.querySelector(".user-list-content") : null;
      if (!box) {
        // 找不到滚动容器：退化为当前已渲染行全量处理
        for (const row of await waitRows()) {
          if (await bossAppliedStopRequested(runId)) {
            aborted = true;
            break;
          }
          if (blockedNow()) break;
          if (!(await visitRow(row, rowVisitKey(row), null))) break;
        }
        return;
      }
      stage = "load-all";
      persist();
      try {
        await loadAllBossConversations();
      } catch {
        /* 全量加载失败仍按已渲染列表逐屏扫 */
      }
      if (bossListMeta && bossListMeta.total > 0) total = bossListMeta.total;
      stage = "scan";
      persist();
      const visited = new Set();
      const scrollToTop = () => {
        try {
          box.scrollTop = 0;
          box.dispatchEvent(new Event("scroll", { bubbles: true }));
        } catch {
          /* 滚动失败不致命 */
        }
      };
      scrollToTop();
      await sleepMs(600);
      let stagnant = 0;
      for (let round = 0; round < 4000; round++) {
        if (await bossAppliedStopRequested(runId)) {
          aborted = true;
          break;
        }
        if (blockedNow()) break;
        let progressed = false;
        for (let inner = 0; inner < 300; inner++) {
          if (await bossAppliedStopRequested(runId)) {
            aborted = true;
            break;
          }
          if (blockedNow()) break;
          const current = Array.prototype.slice.call(document.querySelectorAll(MSG_LIST_SELECTOR));
          let fresh = null;
          let freshKey = "";
          for (const r of current) {
            const k = rowVisitKey(r);
            if (!k || visited.has(k)) continue;
            fresh = r;
            freshKey = k;
            break;
          }
          if (!fresh) break;
          progressed = true;
          if (!(await visitRow(fresh, freshKey, visited))) break;
        }
        if (aborted || riskStop) break;
        const beforeTop = box.scrollTop;
        const nearBottom = beforeTop + box.clientHeight >= box.scrollHeight - 4;
        if (nearBottom) {
          // 到底后再等一轮，虚拟列表/分页可能延迟补行
          await sleepMs(800);
          const current = Array.prototype.slice.call(document.querySelectorAll(MSG_LIST_SELECTOR));
          const hasFresh = current.some((r) => {
            const k = rowVisitKey(r);
            return k && !visited.has(k);
          });
          if (hasFresh) {
            stagnant = 0;
            continue;
          }
          stagnant++;
          if (stagnant >= 3) break;
        } else {
          box.scrollTop = Math.min(box.scrollHeight, beforeTop + Math.max(240, Math.floor(box.clientHeight * 0.85)));
          try {
            box.dispatchEvent(new Event("scroll", { bubbles: true }));
          } catch {
            /* 滚动失败不致命 */
          }
          await sleepMs(700);
          stagnant = progressed ? 0 : stagnant + 1;
          if (stagnant >= 12) break;
        }
      }
      scrollToTop();
    };
    const run = async () => {
      if (unlimited) chatCache = await bossChatCacheRead();
      const rows = await waitRows();
      total = rows.length;
      persist();
      if (unlimited) {
        await traverseAllRows();
      } else {
        for (const row of rows) {
          if (scanned >= cap) break; // 上限按「点开了几个会话」计，不是按采到几条
          if (await bossAppliedStopRequested(runId)) {
            aborted = true;
            break;
          }
          if (blockedNow()) break;
          await processRow(row);
          if (!(await paceAfterChat())) break;
        }
      }
      const result = { items, scanned, cached, total, noDate, noUrl, names, error: riskStop, aborted };
      persist({ done: true, error: riskStop, aborted });
      return result;
    };
    return run().catch((err) => {
      const error = (err && err.message) || String(err);
      persist({ done: true, error, aborted });
      return { items, scanned, cached, total, noDate, noUrl, names, error, aborted };
    });
  }

  const BOSS_SITE = {
    hostMatch: /(^|\.)zhipin\.com$/i,
    // scan mode 上报的 source 根:web 侧按 browser-{source} 归属平台(BROWSER_SOURCES)。
    source: "zhipin",
    cardSelector: CARD_SELECTOR,
    linkSelector: LINK_SELECTOR,
    // BOSS直聘 board-specific: securityId is the anti-bot session token and ka is
    // a click-source param — both vary per-request, never identify the posting.
    extraTrackingParams: [/^securityId$/i, /^ka$/i],
    ids: { listEvalBtn: LIST_EVAL_BTN_ID, listQuickBtn: LIST_QUICK_BTN_ID },
    isDetailPath,
    cardIsList,
    cardUrl,
    cardMeta,
    currentActiveUrl,
    extractDetailJd,
    extractPosterName,
    extractListPaneJd,
    ensureRightPaneButton,
    // 每卡操作区（快评 / 评估 + 胶囊）的挂载点与素材来源；形状与状态机在 core。
    cardActionMounts,
    cardCompany,
    fetchCardJd,
    // 聊天窗口操作行（CO-69）：挂载点 / 会话身份 / 职位 URL 解析（读主世界 chatStore）。
    chatMount,
    chatKey,
    resolveChatJob,
    // 消息列表行操作区（BOSS 聊天页左侧会话列表）：挂载点 / 行身份 / 职位解析。
    msgListSelector: MSG_LIST_SELECTOR,
    msgListRowKey,
    msgListMount,
    prepareMsgListRow,
    msgListBulkMount,
    // 「全部评估」加载阶段的全量会话枚举（虚拟列表滚不全，改用 chatStore 全量）。
    msgBulkEnumerate,
    msgFocusColor: "#3370ff",
    resolveMsgListJob,
    checkMsgJobOffline,
    // BOSS 没有投递记录页日期字段：会话首条消息时间即首次沟通日（投递日）。
    chatAppliedDate,
    // 一键同步：自动遍历会话列表逐个点开会话采首条消息时间（上限可配）。
    collectAppliedChats,
    // 声明详情页评估内联 DOM 提取的 JD 全文 + 雇主名,绕开服务端 WebFetch
    // (BOSS 被风控拦截返回空,会导致 agent 落 browser-extract 卡死)。
    evaluateInlineJd: true,
  };

  // 浏览器环境: 交给 core 启动站点注入; 非浏览器(node 单元测试)只导出纯函数/可桩
  // 驱动的函数,不引用 window/document/location。
  if (typeof window === "undefined" || !window.__careerExtCore) {
    if (typeof module !== "undefined" && module.exports) {
      module.exports = {
        readJdFromDoc, parseDetailHtml, isSecurityChallenge, loadJdViaIframe, fetchCardJd,
        BOSS_SITE, isChatPath, bossChatUrl, matchBossListEntry, bossBulkEntries, bossJobOfflineHint, chatAppliedDate,
        planBossChatPacing, normalizeBossChatCache, BOSS_CHAT_CACHE_TTL_MS,
      };
    }
    return;
  }
  C = window.__careerExtCore;
  C.init(BOSS_SITE);
})();
