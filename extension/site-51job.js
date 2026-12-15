// 前程无忧（51job）site 适配 — 选择器 / JD 提取。DOM 事实见 ADR-0104。
//
// 站点无关逻辑（徽章、详情页按钮、消息、observer、diag）在 core.js；
// 本文件只含 51job 专属事实，末尾把适配对象交给 core 启动。
//
// 与前三家的核心差异：**列表卡片没有职位锚点**。卡内唯一的 <a> 是公司主页
// （jobs.51job.com/all/co….html），职位字段全挂在卡片上的 [sensorsdata] 埋点 JSON
// （jobId / jobTitle / jobSalary / jobArea）。照搬「a[href] + 详情 URL 判定」在
// 51job 上必然采到 0 条，还会把公司页当成职位。因此：
//   • cardUrl 由 jobId 拼 https://jobs.51job.com/all/<id>.html —— 实测与真实地址
//     /<城市拼音>/<id>.html 指向同一职位（ADR-0104 复测第 3 条）；
//   • linkSelector 只是给 core 的 diag / 去重形状用的占位，指向埋点容器本身。
//
// 详情页在**未登录自动化**下是滑块验证页，登录态正常。扩展跑在用户登录态浏览器里，
// 但列表页在 we.51job.com、详情页在 jobs.51job.com，跨子域 fetch 实测被 CORS 拦
// （Failed to fetch），所以详情页由 background 代抓，解析仍在本文件。

(function () {
  "use strict";

  const CARD_SELECTOR = ".joblist-item";
  // 卡片里职位字段的唯一来源（见文件头）。用属性选择器而不是 class，避免埋点容器
  // class 随前端构建漂移。
  const LINK_SELECTOR = "[sensorsdata]";

  // 详情页路径：/<目录>/<纯数字>.html。/all/<id>.html 与 /<城市拼音>/<id>.html 两种
  // 都算；公司页 /all/co….html 不是纯数字，天然排除。
  function isDetailPath(pathname) {
    return /^\/[A-Za-z0-9_-]+\/\d+\.html$/i.test(pathname);
  }

  /** 卡片上的埋点 JSON 原文（getAttribute 已解码 HTML 实体）。 */
  function sensorsRaw(card) {
    if (!card) return "";
    const holder = card.matches && card.matches(LINK_SELECTOR) ? card : card.querySelector(LINK_SELECTOR);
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

  function cardIsList(card) {
    if (isDetailPath(location.pathname)) return false;
    // 右侧推荐位（[class*="rightbox"] .job-item）与页脚 SEO 区（.seo-tab-panel
    // a.list-item）都挂着 51job 链接，实测会混进 listing；它们当前 class 不含
    // joblist-item，这里再按所属区域排除一次，防站点给推荐卡复用同一 class。
    if (card.closest && card.closest('[class*="rightbox"], .seo-tab-panel')) return false;
    return !!parseSensors51(sensorsRaw(card));
  }

  function cardUrl(card) {
    const s = parseSensors51(sensorsRaw(card));
    return s ? detailUrlOf(s.jobId) : null;
  }

  /** 列表卡片元字段：结构化字段优先取埋点，公司名只能从卡片 DOM 取（埋点里没有）。 */
  function cardMeta(card) {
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

  /** 卡片上的公司名（列表卡 .cname；取不到返回空串，快评就退回不前缀）。 */
  function cardCompany(card) {
    const el = card && card.querySelector(".cname");
    return el ? (el.innerText || el.textContent || "").trim().slice(0, 40) : "";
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

  // ---- 每卡操作区（快评 / 评估 + 状态胶囊）--------------------------------

  /** 操作行挂进卡片左侧内容区（标题/薪资/标签都在这里），接在末尾。 */
  function cardActionMounts(card) {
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
  };

  // 浏览器环境：交给 core 启动；非浏览器（node 单测）只导出纯函数，
  // 不引用 window/document/location。
  if (typeof window === "undefined" || !window.__careerExtCore) {
    if (typeof module !== "undefined" && module.exports) {
      module.exports = {
        JOB51_SITE,
        isDetailPath,
        parseSensors51,
        detailUrlOf,
        cardMeta,
        extractDetailJd,
        extractPosterName,
        findNextPageBtn,
      };
    }
    return;
  }
  C = window.__careerExtCore;
  window.__careerExtCore.init(JOB51_SITE);
})();
