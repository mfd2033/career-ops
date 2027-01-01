// 前程无忧（51job）site 适配 — 选择器 / JD 提取。DOM 事实见 ADR-0104。
//
// 站点无关逻辑（徽章、详情页按钮、消息、observer、diag）在 core.js；
// 本文件只含 51job 专属事实，末尾把适配对象交给 core 启动。
//
// 与前三家的核心差异：**搜索页列表卡片没有职位锚点**。卡内唯一的 <a> 是公司主页
// （jobs.51job.com/all/co….html），职位字段全挂在卡片上的 [sensorsdata] 埋点 JSON
// （jobId / jobTitle / jobSalary / jobArea）。照搬「a[href] + 详情 URL 判定」在
// 搜索页必然采到 0 条，还会把公司页当成职位。因此：
//   • cardUrl 由 jobId 拼 https://jobs.51job.com/all/<id>.html —— 实测与真实地址
//     /<城市拼音>/<id>.html 指向同一职位（ADR-0104 复测第 3 条）；
//   • linkSelector 只是给 core 的 diag / 去重形状用的占位，指向埋点容器本身。
//
// 投递记录页（i.51job.com/userset/my_apply.php）是另一套骨架 `.exrt .e`：没有埋点，
// 但卡片里有真实职位锚点 a.zhn.gt，字段在 .xz/.gs/.dq。两套骨架都进 cardSelector，
// 由 cardIsList 分流解析。
//
// 详情页在**未登录自动化**下是滑块验证页，登录态正常。扩展跑在用户登录态浏览器里，
// 但列表页在 we.51job.com、详情页在 jobs.51job.com，跨子域 fetch 实测被 CORS 拦
// （Failed to fetch），所以详情页由 background 代抓，解析仍在本文件。

(function () {
  "use strict";

  // 两套列表骨架：
  //   • 搜索页 .joblist-item —— 职位字段挂在 [sensorsdata] 埋点 JSON；
  //   • 投递记录页（i.51job.com/userset/my_apply.php）.exrt .e —— 无埋点，但卡片里
  //     有真实职位锚点 a.zhn.gt（jobs.51job.com/all/<id>.html），薪资/公司/城市在
  //     .xz / .gs / .dq。只认搜索页骨架时投递记录页整页匹配 0 张卡，按钮不注入。
  const CARD_SELECTOR = ".joblist-item, .exrt .e";
  const SENSORS_SELECTOR = "[sensorsdata]";
  // 给 core diag / 去重形状用的锚点选择器（两套骨架各自的职位字段来源）。
  const LINK_SELECTOR = "[sensorsdata], a.zhn.gt";
  const APPLY_CARD_SELECTOR = ".exrt .e";
  const APPLY_ROW_STYLE_ID = "career-ext-51job-apply-row-style";
  const APPLY_ROW_CSS =
    ".exrt .e{height:auto!important;overflow:hidden;}" +
    '.exrt .e div[data-career-actions="row"]{clear:both;}';

  // 详情页路径：/<目录>/<纯数字>.html。/all/<id>.html 与 /<城市拼音>/<id>.html 两种
  // 都算；公司页 /all/co….html 不是纯数字，天然排除。
  function isDetailPath(pathname) {
    return /^\/[A-Za-z0-9_-]+\/\d+\.html$/i.test(pathname);
  }

  /** 卡片上的埋点 JSON 原文（getAttribute 已解码 HTML 实体）。 */
  function sensorsRaw(card) {
    if (!card) return "";
    const holder = card.matches && card.matches(SENSORS_SELECTOR) ? card : card.querySelector(SENSORS_SELECTOR);
    return holder ? holder.getAttribute("sensorsdata") || "" : "";
  }

  /**
   * 埋点 JSON → 职位字段。纯函数，node 单测直测。
   *
   * 只认「纯数字 jobId + 非空标题」的条目：缺任一就当解析失败，绝不产出半条职位
   * （卡片缺埋点时宁可不采，也不要造一个 url 为空的条目污染去重键）。
   */
  function parseSensors51(raw) {
    let data;
    try {
      data = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return null;
    }
    const jobId = String((data && data.jobId) || "").trim();
    const title = String((data && data.jobTitle) || "").replace(/\s+/g, " ").trim();
    if (!/^\d+$/.test(jobId) || !title) return null;
    return {
      jobId,
      title,
      salary: String((data && data.jobSalary) || "").trim(),
      city: String((data && data.jobArea) || "").trim(),
    };
  }

  /** jobId → 详情页兜底地址；非纯数字返回空串（调用方据此判无链接）。 */
  function detailUrlOf(jobId) {
    const id = String(jobId || "").trim();
    return /^\d+$/.test(id) ? "https://jobs.51job.com/all/" + id + ".html" : "";
  }

  /** 投递记录页卡片？容器 .exrt 只在该页出现，与搜索页 .joblist-item 互斥。 */
  function isApplyCard(card) {
    return !!(card && typeof card.matches === "function" && card.matches(APPLY_CARD_SELECTOR));
  }

  /** 从职位链接 href 抽纯数字 jobId；公司页（co…）与非详情路径返回空串。 */
  function detailJobIdFromHref(href) {
    const raw = String(href || "").trim();
    if (!raw) return "";
    let pathname;
    try {
      pathname = new URL(raw, "https://jobs.51job.com").pathname;
    } catch {
      return "";
    }
    if (!isDetailPath(pathname)) return "";
    const m = pathname.match(/\/(\d+)\.html$/i);
    return m ? m[1] : "";
  }

  /** 投递记录卡里的职位锚点：优先 a.zhn.gt，兜底扫任意指向详情路径的链接。 */
  function applyJobAnchor(card) {
    if (!card || typeof card.querySelector !== "function") return null;
    const preferred = card.querySelector("a.zhn.gt");
    if (preferred) return preferred;
    if (typeof card.querySelectorAll !== "function") return null;
    for (const a of card.querySelectorAll("a[href]")) {
      if (detailJobIdFromHref(a.getAttribute && a.getAttribute("href"))) return a;
    }
    return null;
  }

  /** 节点文本：优先 innerText/textContent，空时退回 title 属性；空白归一成单空格。 */
  function nodeText(el) {
    if (!el) return "";
    let raw = el.innerText != null ? el.innerText : el.textContent != null ? el.textContent : "";
    if (!raw && typeof el.getAttribute === "function") raw = el.getAttribute("title") || "";
    return String(raw).replace(/\s+/g, " ").trim();
  }

  /** 投递记录卡 → 职位字段；缺纯数字 jobId 或非空标题即判失败（不产出半条）。 */
  function parseApplyCard(card) {
    const anchor = applyJobAnchor(card);
    if (!anchor) return null;
    const jobId = detailJobIdFromHref(anchor.getAttribute && anchor.getAttribute("href"));
    const title = nodeText(anchor);
    if (!jobId || !title) return null;
    // 真实投递日期：卡片右列「申请于」后的日期（.li.l2 .rq span），实测 YYYY-MM-DD。
    const dateText = nodeText(card.querySelector(".li.l2 .rq span") || card.querySelector(".rq span"));
    const dateMatch = /(\d{4}-\d{2}-\d{2})/.exec(dateText);
    return {
      jobId,
      title,
      company: nodeText(card.querySelector(".gs")).slice(0, 40),
      salary: nodeText(card.querySelector(".xz")),
      city: nodeText(card.querySelector(".dq")),
      appliedDate: dateMatch ? dateMatch[1] : "",
    };
  }

  /**
   * 投递记录页当前 DOM 里所有带日期的卡片 → [{url, date}]。
   * 只读投递记录页的 .exrt .e 卡片（搜索页 .joblist-item 没有申请日期）。
   */
  function collectAppliedDates(root) {
    const scope = root || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function") return [];
    const out = [];
    for (const card of scope.querySelectorAll(APPLY_CARD_SELECTOR)) {
      const parsed = parseApplyCard(card);
      if (!parsed || !parsed.appliedDate) continue;
      const url = detailUrlOf(parsed.jobId);
      if (url) out.push({ url, date: parsed.appliedDate });
    }
    return out;
  }

  /** 投递记录卡操作行样式：.e 原为定高 60px 的双浮动列，行挂末尾需放开高度并清浮动。 */
  function ensureApplyRowStyle() {
    if (typeof document === "undefined") return;
    if (document.getElementById(APPLY_ROW_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = APPLY_ROW_STYLE_ID;
    style.textContent = APPLY_ROW_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function cardIsList(card) {
    if (isDetailPath(location.pathname)) return false;
    // 右侧推荐位（[class*="rightbox"] .job-item）与页脚 SEO 区（.seo-tab-panel
    // a.list-item）都挂着 51job 链接，实测会混进 listing；它们当前 class 不含
    // joblist-item，这里再按所属区域排除一次，防站点给推荐卡复用同一 class。
    if (card.closest && card.closest('[class*="rightbox"], .seo-tab-panel')) return false;
    if (isApplyCard(card)) return !!parseApplyCard(card);
    return !!parseSensors51(sensorsRaw(card));
  }

  function cardUrl(card) {
    if (isApplyCard(card)) {
      const a = parseApplyCard(card);
      return a ? detailUrlOf(a.jobId) : null;
    }
    const s = parseSensors51(sensorsRaw(card));
    return s ? detailUrlOf(s.jobId) : null;
  }

  /** 列表卡片元字段：结构化字段优先取埋点，公司名只能从卡片 DOM 取（埋点里没有）。 */
  function cardMeta(card) {
    if (isApplyCard(card)) {
      const a = parseApplyCard(card);
      if (a) {
        return {
          url: detailUrlOf(a.jobId),
          title: a.title,
          company: a.company,
          salary: a.salary,
          city: a.city,
        };
      }
    }
    const s = parseSensors51(sensorsRaw(card));
    const text = (sel) => {
      const el = card.querySelector(sel);
      return el ? (el.innerText || el.textContent || "").trim() : "";
    };
    return {
      url: s ? detailUrlOf(s.jobId) : null,
      title: s ? s.title : text(".jname"),
      company: text(".cname"),
      salary: s ? s.salary : text(".sal"),
      city: s ? s.city : text(".area"),
    };
  }

  /**
   * 详情页 JD 提取。实测结构（登录态，2026-12-15）：
   *   标题 .tHeader .jTitle h1 / 薪资 .tHeader .jTitle strong /
   *   正文 .job-detail .bmsg.job_msg（.job-detail 是兜底：别的版式会把正文挂在
   *   h2「职位描述」之后的其他容器里）。
   */
  function extractDetailJd() {
    const text = (sel) => {
      const el = document.querySelector(sel);
      return el ? (el.innerText || el.textContent || "").trim() : "";
    };
    const title = text(".tHeader .jTitle h1") || text("h1");
    const price = text(".tHeader .jTitle strong");
    let desc = text(".job-detail .bmsg.job_msg");
    if (desc.length < 80) desc = text(".job-detail");
    const parts = [title];
    if (price) parts.push(price);
    if (desc) parts.push(desc);
    return { title, text: parts.filter(Boolean).join("\n").trim().slice(0, 12000) };
  }

  /** 详情页公司名：公司信息块 .com_msg .com_name（文本或 title 属性）。 */
  function extractPosterName() {
    const el = document.querySelector(".com_msg .com_name p, .com_msg .com_name");
    if (!el) return "";
    const name = (el.getAttribute("title") || el.innerText || el.textContent || "").trim();
    return name.replace(/\s+/g, " ").slice(0, 40);
  }

  /** 卡片上的公司名（搜索页 .cname / 投递记录页 .gs；取不到返回空串，快评就退回不前缀）。 */
  function cardCompany(card) {
    const sel = isApplyCard(card) ? ".gs" : ".cname";
    const el = card && card.querySelector(sel);
    return el ? nodeText(el).slice(0, 40) : "";
  }

  // ---- 分页（51job 搜索页是分页型，不是懒加载滚动）------------------------
  //
  // Element UI 分页：.el-pagination > button.btn-next，末页时按钮带 disabled。
  // 兼容选择器留几条：站点换过皮肤，但 btn-next 这个 class 一直没变。
  const PAGE_NEXT_SELECTORS = [
    ".el-pagination .btn-next:not([disabled])",
    ".el-pagination button.btn-next:not([disabled])",
    ".btn-next:not([disabled]):not(.is-disabled)",
  ];

  /** 找「下一页」控件（可见、未禁用）。找不到返回 null = 已到末页。 */
  function findNextPageBtn() {
    for (const sel of PAGE_NEXT_SELECTORS) {
      const el = document.querySelector(sel);
      if (!el) continue;
      if (el.offsetParent !== null || el.getClientRects().length > 0) return el;
    }
    return null;
  }

  // ---- 投递记录页「全部评估（自动翻页）」挂载与分页信息 --------------------

  /** 投递记录页的列表容器：.exmsg（状态标签下方、.apox 上方）属该页独有。 */
  function applyBulkMount() {
    if (typeof document === "undefined" || typeof location === "undefined") return null;
    if (!/my_apply\.php/i.test(location.pathname || "")) return null;
    const exmsg = document.querySelector(".exmsg");
    if (!exmsg) return null;
    const apox = exmsg.querySelector(".apox");
    return { parent: exmsg, before: apox && apox.parentNode === exmsg ? apox : null };
  }

  /**
   * 投递记录页分页信息（服务端分页，?page=N 整页跳转）：
   *   page 当前页 / totalPages 总页数 / nextUrl 下一页链接（末页为空串）/ page1Url 首页地址。
   * 当前页优先取 URL 的 page 参数，缺省再看分页条当前项；首页地址 = 当前 URL 去掉 page 参数
   * （保留当前 tagType 筛选），这样从第 2 页点「全部评估」先回到当前筛选的第 1 页。
   */
  function applyPageInfo() {
    if (typeof document === "undefined" || typeof location === "undefined") return null;
    const exmsg = document.querySelector(".exmsg");
    if (!exmsg) return null;
    const href = typeof location.href === "string" ? location.href : "";
    let u = null;
    try {
      u = new URL(href, "https://i.51job.com");
    } catch {
      u = null;
    }
    const path = (u && u.pathname) || location.pathname || "";
    if (!/\/userset\/my_apply\.php$/i.test(path)) return null;

    let page = 1;
    if (u) {
      const q = Number(u.searchParams.get("page"));
      if (Number.isFinite(q) && q >= 1) page = Math.trunc(q);
    }
    if (page === 1) {
      const on = document.querySelector(".dw_page .p_in li.on");
      const m = on ? /^(\d+)$/.exec((on.textContent || "").replace(/\s+/g, "")) : null;
      if (m) page = Number(m[1]) || 1;
    }

    const dw = document.querySelector(".dw_page");
    let totalPages = 1;
    const dwText = dw ? (dw.textContent || "").replace(/\s+/g, "") : "";
    const tm = /共(\d+)页/.exec(dwText);
    if (tm) {
      totalPages = Math.max(1, Number(tm[1]) || 1);
    } else if (dw) {
      for (const a of dw.querySelectorAll("a[href]")) {
        const hm = /[?&]page=(\d+)/.exec(a.getAttribute("href") || "");
        if (hm) totalPages = Math.max(totalPages, Number(hm[1]) || 1);
      }
      for (const li of dw.querySelectorAll(".p_in li")) {
        const nm = /^(\d+)$/.exec((li.textContent || "").replace(/\s+/g, ""));
        if (nm) totalPages = Math.max(totalPages, Number(nm[1]) || 1);
      }
    }

    let nextUrl = "";
    if (dw) {
      for (const a of dw.querySelectorAll("a[href]")) {
        if (!/下一页/.test((a.textContent || "").replace(/\s+/g, ""))) continue;
        try {
          const nu = new URL(a.getAttribute("href") || "", href || "https://i.51job.com/");
          if (/^https?:$/.test(nu.protocol)) nextUrl = nu.href;
        } catch {
          nextUrl = "";
        }
        break;
      }
    }

    let page1Url = "";
    if (u) {
      u.searchParams.delete("page");
      page1Url = u.href;
    }
    return { page, totalPages, nextUrl, page1Url };
  }

  // ---- 每卡操作区（快评 / 评估 + 状态胶囊）--------------------------------

  /**
   * 操作行挂载点：
   *   • 投递记录卡：挂在 .e 末尾（.li.l1/.li.l2 两个浮动列之后），靠 APPLY_ROW_CSS
   *     清浮动并放开 .e 定高，行落在卡片底部而不是压住下一张卡；
   *   • 搜索卡：挂进左侧内容区 .joblist-item-left 末尾。
   */
  function cardActionMounts(card) {
    if (isApplyCard(card)) {
      ensureApplyRowStyle();
      return { row: { parent: card, before: null } };
    }
    const host = card.querySelector(".joblist-item-left") || card;
    return host ? { row: { parent: host, before: null } } : null;
  }

  /**
   * 解析详情页 HTML → { title, text }。选择器与 extractDetailJd 同一套，数据源换成
   * background 代抓回来的 HTML。正文不足 80 字视为没抓到（登录墙/滑块页）。
   */
  function parseDetailHtml(html) {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    const pick = (sel) => {
      const el = doc.querySelector(sel);
      if (!el) return "";
      return (el.textContent || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    };
    const title = pick(".tHeader .jTitle h1") || pick("h1");
    const price = pick(".tHeader .jTitle strong");
    let desc = pick(".job-detail .bmsg.job_msg");
    if (desc.length < 80) desc = pick(".job-detail");
    const parts = [title];
    if (price) parts.push(price);
    if (desc.length >= 80) parts.push(desc);
    return { title, text: parts.filter(Boolean).join("\n").trim().slice(0, 12000) };
  }

  // 后台通道：浏览器分支 init 前由 core 赋值；node 单测下为 null，不触碰消息通道。
  let C = null;

  /** 站内抓详情页会被 CORS 挡死（列表页 we. 抓详情页 jobs. 实测 Failed to fetch），
   *  必须由 background 代抓（host_permissions 覆盖 https://*.51job.com/*）。 */
  async function fetchCardJd(url) {
    if (!C || typeof C.sendMsg !== "function") throw new Error("详情页抓取通道不可用");
    const res = await new Promise((resolve) => C.sendMsg({ type: "fetch-detail-html", url }, resolve));
    if (!res || !res.ok) throw new Error((res && res.error) || "详情页抓取失败");
    const jd = parseDetailHtml(res.html);
    if (jd.text.length < 80) {
      // 抓到了 HTML 但正文不足：多半是登录墙/验证页。把返回页标题带出来，
      // 否则只剩一句「没返回职位描述」，分不清是解析失配还是被抓到验证页。
      const m = String(res.html || "").match(/<title[^>]*>([^<]{0,80})/i);
      const title = m ? m[1].trim() : "";
      throw new Error(`详情页没返回职位描述（可能需要登录或滑块验证）${title ? `\n返回页面标题：${title}` : ""}`);
    }
    return jd;
  }

  const JOB51_SITE = {
    hostMatch: /(^|\.)51job\.com$/i,
    source: "51job",
    cardSelector: CARD_SELECTOR,
    linkSelector: LINK_SELECTOR,
    // 51job 详情链接的真实形态带 ?s=&t=&req=（搜索来源/埋点/请求号），每次请求都变。
    // 这三个参数只在本站剥，不塞进 core 的 GLOBAL_TRACKING_PARAMS——`s`、`t` 太通用，
    // 放进全局去重表会改到前三站的链接口径（ADR-0104 D3）。
    extraTrackingParams: [/^s$/i, /^t$/i, /^req$/i],
    // 分页型平台：core 见 isPageMode 即点「下一页」而不是滚动步进。
    isPageMode: true,
    findNextPageBtn,
    // 详情页完整评估带 DOM 提取的 JD 全文 + 雇主名，绕开服务端抓取（未登录自动化
    // 打开详情页是滑块验证页，抓不到正文）。
    evaluateInlineJd: true,
    isDetailPath,
    cardIsList,
    cardUrl,
    cardMeta,
    extractDetailJd,
    extractPosterName,
    cardActionMounts,
    cardCompany,
    fetchCardJd,
    // 投递记录页：真实投递日期（「申请于」）供评估请求携带 / 页面同步。
    cardAppliedDate: (card) => {
      const parsed = isApplyCard(card) ? parseApplyCard(card) : null;
      return parsed && parsed.appliedDate ? parsed.appliedDate : null;
    },
    collectAppliedDates,
    appliedSyncMount: () => {
      if (typeof document === "undefined") return null;
      const parent = document.querySelector(".exrt .mt_r");
      if (!parent) return null;
      return { parent, before: parent.firstElementChild || null };
    },
    // 投递记录页「全部评估」栏挂载点与分页信息（自动翻页用）。
    applyBulkMount,
    applyPageInfo,
  };

  // 浏览器环境：交给 core 启动；非浏览器（node 单测）只导出纯函数，
  // 不引用 window/document/location。
  if (typeof window === "undefined" || !window.__careerExtCore) {
    if (typeof module !== "undefined" && module.exports) {
      module.exports = {
        JOB51_SITE,
        isDetailPath,
        parseSensors51,
        parseApplyCard,
        collectAppliedDates,
        detailUrlOf,
        cardMeta,
        extractDetailJd,
        extractPosterName,
        findNextPageBtn,
        applyBulkMount,
        applyPageInfo,
      };
    }
    return;
  }
  C = window.__careerExtCore;
  window.__careerExtCore.init(JOB51_SITE);
})();
