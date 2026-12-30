// 智联招聘 site 适配 — 选择器 / JD 提取 / positionList 职位 URL / 右栏面板按钮。
//
// 站点无关逻辑（徽章、详情页按钮、消息、observer、diag）在 core.js；
// 本文件只含智联专属事实，末尾把适配对象交给 core 启动。
// DOM 调研事实见 docs/adr/0006-zhaopin-extension-adaptation.md。
//
// 与 BOSS/猎聘的关键差异：
//   • 搜索页 = 左列表 + 右描述面板（两栏，同 BOSS，非猎聘"仅徽章"）→ 提供
//     ensureRightPaneButton / extractListPaneJd / currentActiveUrl，右栏快评可行；
//   • 搜索卡片 DIV.job-card 内【无职位 <a>】（唯一 <a> 指向公司详情）→ 职位 URL
//     无法从卡片 DOM 取得，必须用 window.__INITIAL_STATE__.positionList 的
//     positionUrl 按卡片 index 映射；positionList 只在主世界可见，扩展侧靠
//     html[data-zpstate] 缓存，缓存缺失由 ensureCardUrl / ensureUrlCache 现补
//     （此前只在采集开始时刷新，日常点卡片评估必然「未能识别该职位的链接」）；
//   • 列表 SSR 只渲染首屏 20 条且 positionList 不随懒加载增长（顺序还会错位）→
//     首屏外的职位经 fetchRestPages 由 background MAIN world 直连
//     /c/i/search/positions 翻页拉取（ADR-0008），不依赖 DOM 卡片；
//   • active 卡 = DIV.job-card--active（点击实时重渲染右栏）;__INITIAL_STATE__
//     .selectedJobId 是冻结快照、不随动 —— 读当前职位一律以 .job-card--active +
//     右栏内容为准，不信 selectedJobId；
//   • 描述容器 class 是站点拼写 typo "describtion-card"（非 description），照用；
//   • 城市无独立稳定 class，从 positionList[].workCity 取；勿用 header .city
//     （那是站点城市非职位城市）。

(function () {
  "use strict";

  // 惰性引用 core:前导声明避免 node 测试(无 window)加载即崩;浏览器分支 init
  // 前赋值,ensureRightPaneButton(仅浏览器路径调用)用时必已就位。
  let C = null;

  // 搜索页列表卡片。SPA 渲染，卡片是 DIV.job-card（BEM 块），active 为
  // BEM 修饰符 job-card--active。卡片内无职位 <a>。
  //
  // 「我的收藏」（i.zhaopin.com/position/collect）是另一套骨架：
  // DIV.joblist-box__item，职位锚点是 a.joblist-box__iteminfo（指向
  // jobs.zhaopin.com/CC…J….htm），整卡链接包住信息区。
  // 两种容器互斥（各自页面只出现一种），并列进选择器 —— 在此之前收藏页整页匹配 0，
  // 插件在那里完全不生效。
  const COLLECT_CARD_SELECTOR = "div.joblist-box__item";
  // 「求职进展」（i.zhaopin.com/schedule?status=…）是第三套骨架：
  // DIV.scheduletab 内一屏 10 条 DIV.js-item，左右两块 —— 职位/公司/薪资在
  // .ji-item-info.fl，站点自有状态（成功投递/被HR查看/企业对你有意/不合适）
  // 在 .ji-item-status.fr。四个 tab（投递成功/被查看/有意向/不合适）共用同一
  // 骨架，且切 tab 时卡片节点被原地复用（只换内容，不换 DOM），所以本页的
  // 卡片状态胶囊靠 core 的 3s 快照重绘自愈，不需要额外清理。
  const SCHEDULE_CARD_SELECTOR = "div.scheduletab div.js-item";
  const CARD_SELECTOR = "div.job-card, div.joblist-box__item, " + SCHEDULE_CARD_SELECTOR;
  // 卡片内唯一 <a> 指向公司详情（留作 diag 参考锚点，非职位锚）。
  const LINK_SELECTOR = 'a[href*="companydetail"]';

  // 收藏卡专用层级修正：站点悬停操作列 .joblist-box__item__jobbtn 是 absolute
  // (卡内 top:50px、192x76、白底，实测占 y∈[50,126])，绘制在静态内容之上 ——
  // 插件操作行（core 挂在 iteminfo 末尾，实测行顶卡内 y=122）顶部 4px 被白块
  // 盖住、那一条的点击也被拦截。把收藏卡内的操作行提升为定位元素（z-index:1），
  // 绘制在白块之上；白块本身纯白，视觉无缝。搜索卡 (div.job-card) 不受影响。
  const COLLECT_ROW_STYLE_ID = "career-ext-zp-collect-row-style";
  const COLLECT_ROW_CSS =
    '.joblist-box__item div[data-career-actions="row"]{position:relative;z-index:1;}' +
    // 求职进展卡：操作行接在 .ji-item-info.fl / .ji-item-status.fr 两个浮动块之后，
    // clear 一下才落到它们下方通栏，否则会被浮动块挤到右侧窄条里。
    // 左右 25px 对齐站点正文列（.ji-item-info 的 padding-left 与 .ji-item-status
    // 的 padding-right 都是 25px），底部留 12px 离开卡片分隔线 —— 否则胶囊和按钮
    // 会贴着卡片边框，看起来像是下一张卡的。
    '.scheduletab div.js-item div[data-career-actions="row"]{clear:both;box-sizing:border-box;padding:0 25px 12px;}';

  /** 注入收藏卡操作行层级修正样式（幂等；node 单测无 document 时跳过）。 */
  function ensureCollectRowStyle() {
    if (typeof document === "undefined") return;
    if (document.getElementById(COLLECT_ROW_STYLE_ID)) return;
    const s = document.createElement("style");
    s.id = COLLECT_ROW_STYLE_ID;
    s.textContent = COLLECT_ROW_CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  /** 收藏页卡片？两套骨架的挂载点与 URL 来源完全不同，先分流再各自处理。 */
  function isCollectCard(card) {
    return !!card && typeof card.matches === "function" && card.matches(COLLECT_CARD_SELECTOR);
  }

  /** 求职进展卡片？列表容器 .scheduletab 只出现在 i.zhaopin.com/schedule 页。 */
  function isScheduleCard(card) {
    return !!card && typeof card.closest === "function" && !!card.closest(".scheduletab");
  }

  /**
   * 职位 URL 统一转写成规范形态 `https://www.zhaopin.com/jobdetail/{id}.htm`。
   *
   * 智联的职位 URL 按入口有三种写法：搜索页 positionList 给 www 详情页；收藏页卡片
   * 锚点给 jobs.zhaopin.com/CC…J….htm；tracker 里存的是 www 形态（isDetailPath 的口径）。
   * 不转写的话徽章匹配不上已有报告、评估还会重复建行。两种形态实测都 200 且 SSR
   * 带 describtion-card 正文，所以只是同一职位换了个壳。
   * 认不出 id 返回 null（调用方据此跳过这张卡，不拼一个必然 404 的 URL）。
   */
  function canonicalDetailUrl(raw) {
    const s = typeof raw === "string" ? raw.trim() : "";
    if (!s) return null;
    // 聊天头部「查看详情」给的是 .html 后缀，旧正则只剥 .htm 会把 .html 拼进
    // 职位 id，生成 `.html.htm` 这种永远匹配不上评估地图的 key。
    const m = s.match(/\/jobdetail\/([^/?#.]+)(?:\.html?)?(?:[?#]|$)/i) || s.match(/(CC[0-9A-Za-z]+J[0-9A-Za-z]+)(?:\.html?)?/);
    return m ? "https://www.zhaopin.com/jobdetail/" + m[1] + ".htm" : null;
  }

  /**
   * 从 window.__INITIAL_STATE__.positionList 读取职位列表。
   * 数组对象 key 极多，positionUrl（完整绝对 URL）与 number（=公司号+J+jobId）
   * 是关键；positionCount 恒为 0 不可信。返回数组，读不到返回 []。
   *
   * 智联改版后 __INITIAL_STATE__ 只在主世界可见，isolated world 直接读
   * window.__INITIAL_STATE__ 拿不到(positionList 在扩展侧实测恒空，卡无职位锚
   * 致 url 全 null、扫描 count=0)。故改为：主世界注入脚本把精简后的
   * positionList 写入 <html data-zpstate='...'>，本函数从该 dataset 解析；
   * 缓存缺或为空时触发一次主世界注入刷新，绕开 world 隔离拿到职位 url。
   */
  let _zpCacheTs = 0;
  const ZP_STATE_ATTR = "data-zpstate";
  // 缓存归属：写入时记录当时的列表身份（path+query）。智联是 SPA，切筛选/翻页只换
  // URL 与卡片，旧 positionList 仍在 html 属性上 —— 不校验归属就会把新卡映射到旧
  // 数组的下标，得到别的职位的 URL（张冠李戴比取不到更危险）。
  const ZP_STATE_KEY_ATTR = "data-zpstate-key";
  let zpRefreshPromise = null;
  // 后台通道注入点：浏览器分支 init 后由 C.sendMsg 承担；node 单测用 setTransport 注入。
  let zpTransport = null;

  /** 当前列表身份（缓存归属判定用）。node 无 location 时返回空串（不校验）。 */
  function zpCacheKey() {
    return typeof location === "undefined" ? "" : location.pathname + (location.search || "");
  }

  /** 写入 data-zpstate 与其归属标记（属性写入 best-effort，失败不影响返回）。 */
  function writeZpCache(list) {
    try {
      document.documentElement.setAttribute(ZP_STATE_ATTR, JSON.stringify(list));
      document.documentElement.setAttribute(ZP_STATE_KEY_ATTR, zpCacheKey());
    } catch (e) {
      /* attr write best-effort */
    }
    _zpCacheTs = Date.now();
  }

  /** 从 html[data-zpstate] 读精简 positionList 缓存；无/空/归属不符返回 null。 */
  function _zpFromAttr() {
    const raw = document.documentElement.getAttribute(ZP_STATE_ATTR);
    if (!raw) return null;
    // 旧版本写的缓存没有归属标记：认它（升级当次可用），下次刷新补上。
    const key = document.documentElement.getAttribute(ZP_STATE_KEY_ATTR);
    if (key && key !== zpCacheKey()) return null;
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) && arr.length ? arr : null;
    } catch {
      return null;
    }
  }

  /**
   * 刷新 data-zpstate 缓存（智联职位 url 的唯一数据源）。
   *
   * 后台经 chrome.scripting.executeScript({world:'MAIN'}) 读 window.__INITIAL_STATE__
   * .positionList（页面 CSP 禁内联注入，扩展 programmatic 注入豁免 CSP），精简
   * {url,name,city}[] 回传后写入本属性。
   *
   * 单飞：并发调用共用一个 Promise —— 页面首屏 20 张卡同时缺 url 时只发一次注入，
   * 不会把 background 打进请求风暴。
   */
  function refreshPositionList() {
    if (zpRefreshPromise) return zpRefreshPromise;
    zpRefreshPromise = new Promise((resolve) => {
      const send = zpTransport || (C && typeof C.sendMsg === "function" ? C.sendMsg.bind(C) : null);
      if (!send) {
        resolve([]);
        return;
      }
      send({ type: "zp-get-state" }, (res) => {
        const list = (res && res.ok && Array.isArray(res.list) && res.list) || [];
        writeZpCache(list);
        resolve(list);
      });
    });
    // 结束后清空单飞句柄，下一次缺失才能重新补。
    const clear = () => {
      zpRefreshPromise = null;
    };
    zpRefreshPromise.then(clear, clear);
    return zpRefreshPromise;
  }

  function getPositionList() {
    try {
      const cached = _zpFromAttr();
      if (cached) return cached;
      // 无缓存:直接读 window 快照兜底(大多数情况空,因隔离;至少不崩)。
      const st = window.__INITIAL_STATE__;
      if (st && Array.isArray(st.positionList)) return st.positionList;
    } catch (e) {
      /* state read must never sink the DOM read */
    }
    return [];
  }

  /** 启动采集前确保 url 缓存就绪（异步）：refresh 一次填充 data-zpstate。 */
  function ensureZpState() {
    return refreshPositionList().then(() => {});
  }

  /**
   * 页面级补缓存：当前读不到 positionList 就刷一次。返回是否已有可用列表。
   * core 在「有列表卡但全都取不到 url」时调用，补完重扫卡片（徽章/按钮才拿得到 URL）。
   */
  function ensureUrlCache() {
    if (getPositionList().length) return Promise.resolve(true);
    // 只有搜索/推荐页（div.job-card 骨架）的 URL 来自 positionList；收藏页与求职进展页
    // 没有这份状态，别为它们白发后台注入。
    if (typeof document !== "undefined" && !document.querySelector("div.job-card")) return Promise.resolve(false);
    return refreshPositionList().then((list) => !!(list && list.length));
  }

  /**
   * 卡片 URL 的带保证入口：先读缓存；读不到就补一次再读。
   * 收藏卡/求职进展卡的 URL 来自卡片锚点，与 positionList 无关，补缓存无用，直接返回。
   * 取不到仍返回 null（调用方保留原有提示），绝不拼一个猜出来的 URL。
   */
  async function ensureCardUrl(card) {
    const direct = cardUrl(card);
    if (direct) return direct;
    if (!card) return null;
    if (typeof location !== "undefined" && isDetailPath(location.pathname)) return null;
    if (isCollectCard(card) || isScheduleCard(card)) return null;
    await refreshPositionList();
    return cardUrl(card);
  }

  /**
   * node 单测注入后台通道（浏览器路径不使用）：fn(msg, cb) 与 C.sendMsg 同签名。
   * 生产流程里没有任何调用点，只为让 cardUrl 的「缺缓存→补→重算」可脱离浏览器验证。
   */
  function setZpTransport(fn) {
    zpTransport = typeof fn === "function" ? fn : null;
  }

  /**
   * 翻页采集 relay(ADR-0008):SSR 首屏 20 条之外的剩余页,经 background MAIN world
   * 注入循环 POST /c/i/search/positions 直接拉取(页面自身 load-more XHR 实测挂起,
   * 见 ADR-0008 调研)。回传精简 {url,title,company,salary,city}[],由 core 直喂
   * 采集累积器 — 不依赖 DOM 卡片增长,与首屏卡片按归一 URL 去重。node 环境(单测)
   * 无 C.sendMsg,回空调空数组,不影响纯函数路径。
   */
  function fetchRestPagesViaBackground(cb) {
    if (C && typeof C.sendMsg === "function") {
      C.sendMsg({ type: "zp-fetch-pages" }, (res) => {
        const metas = (res && res.ok && Array.isArray(res.metas) && res.metas) || [];
        if (typeof cb === "function") cb(metas);
      });
      return;
    }
    if (typeof cb === "function") cb([]);
  }

  /** 详情页：/jobdetail/{number}.htm。不带查询条件与列表路径,用正则精确匹配。 */
  function isDetailPath(pathname) {
    return /^\/jobdetail\/[^/?#]+\.htm$/i.test(pathname);
  }

  /**
   * 列表页 job-card / 收藏页 joblist-box__item 即列表卡（详情页不存在这两种容器）。
   * 收藏卡没有 companydetail 锚点，改按「能不能解析出职位 URL」判定。
   */
  function cardIsList(card) {
    if (!card || isDetailPath(location.pathname)) return false;
    if (isScheduleCard(card)) return !!cardUrl(card);
    if (isCollectCard(card)) return !!cardUrl(card);
    return !!card.querySelector(LINK_SELECTOR);
  }

  /**
   * 列表卡片的职位绝对 URL（一律转写成 www 规范形态，见 canonicalDetailUrl）。
   *   • 收藏卡：锚点 a.joblist-box__iteminfo 直给 jobs.zhaopin.com/CC…J….htm；
   *   • 搜索卡：卡片内无职位 <a>，须从 positionList[].positionUrl 按卡片 index 映射
   *     （数组顺序与 DOM 卡片顺序一致），再按标题文本兜底一次。
   */
  function cardUrl(card) {
    // 求职进展卡：职位锚点 a.ji-item-info-jobName 直给 jobs.zhaopin.com/CC…J….htm。
    // 绝不能落到下面的 positionList index 映射 —— 该状态只属于搜索页，在本页为空
    // 或错位，会把卡片映射到别的职位上（已投递记录最忌讳张冠李戴）。
    if (isScheduleCard(card)) {
      const a = card.querySelector("a.ji-item-info-jobName, a[href*='jobs.zhaopin.com']");
      return canonicalDetailUrl(a && a.href);
    }
    if (isCollectCard(card)) {
      const a = card.querySelector(
        'a[href*="/jobdetail/"], a[href*="jobs.zhaopin.com"], a.joblist-box__iteminfo',
      );
      return canonicalDetailUrl(a && a.href);
    }
    const list = getPositionList();
    if (!list.length) return null;
    // 1) index 映射：找该卡在 DOM 中的位置，对应 positionList[index]。
    const cards = Array.prototype.slice.call(document.querySelectorAll(CARD_SELECTOR));
    const idx = cards.indexOf(card);
    if (idx >= 0 && idx < list.length) {
      const p = list[idx];
      // 三种字段名都要认：直读 __INITIAL_STATE__ 是 positionUrl，而经
      // zp-get-state 写进 html[data-zpstate] 的精简壳用的是 url（同
      // zhaopinPositionFor 的口径）—— 只认前两种会让搜索卡的分数/状态全部落空。
      const url = p && (p.positionUrl || p.positionURL || p.url);
      if (url) return canonicalDetailUrl(String(url)) || String(url);
    }
    // 2) 回退：按卡片标题文本匹配 positionList[].name。
    const titleEl = card && card.querySelector('[class*="job-card__title"], h2, a');
    const title = titleEl ? (titleEl.innerText || titleEl.textContent || "").trim() : "";
    if (title) {
      const hit = list.find((p) => p && p.name && p.name === title) || list.find((p) => p && p.name && title.includes(p.name));
      if (hit) {
        const url = hit.positionUrl || hit.positionURL || hit.url;
        if (url) return canonicalDetailUrl(String(url)) || String(url);
      }
    }
    return null;
  }

  /**
   * 返回该列表卡片命中的 positionList 项（index 映射优先，名称匹配兜底），取不到 null。
   * URL / workCity / 标题都从这一项取，保证卡片与状态数据永远对齐。
   */
  function zhaopinPositionFor(card) {
    const list = getPositionList();
    if (!list || !list.length) return null;
    const cards = Array.prototype.slice.call(document.querySelectorAll(CARD_SELECTOR));
    const idx = cards.indexOf(card);
    if (idx >= 0 && idx < list.length) {
      const p = list[idx];
      // data-zpstate 缓存存精简壳字段 url(name/city);直读 __INITIAL_STATE__ 是
      // positionUrl。两种都认,避免缓存字段名与原始状态错位致 url 取不到。
      if (p && (p.positionUrl || p.positionURL || p.url)) return p;
    }
    const titleEl = card && card.querySelector('[class*="job-card__title"], h2, a');
    const title = titleEl ? (titleEl.innerText || titleEl.textContent || "").trim() : "";
    if (title) {
      const hit = list.find((p) => p && p.name && (p.name === title || title.includes(p.name)));
      // 命中后同样认缓存 shell 的 url 字段。
      return hit && (hit.positionUrl || hit.positionURL || hit.url) ? hit : null;
    }
    return null;
  }

  /**
   * 列表卡片全量元字段。url 取 positionList 状态（卡片 DOM 无职位 <a>，同 cardUrl 口径）；
   * city 权威源是 positionList[].workCity（ADR-0007 E4）：优先查传入的 cityMap 快照
   * （{归一/原始 positionUrl → workCity}），查不到回退 positionList 对应项，再回退 title。
   */
  function cardMeta(card, ctx) {
    const text = (sel) => {
      const el = card.querySelector(sel);
      return el ? (el.innerText || el.textContent || "").trim() : "";
    };
    // 求职进展卡：标题/公司/薪资都在卡片 DOM 里，不依赖搜索页的 positionList。
    if (isScheduleCard(card)) {
      return {
        url: cardUrl(card),
        title: text("a.ji-item-info-jobName"),
        company: text("a.ji-item-info-companyName"),
        salary: text(".ji-item-info p"),
        city: undefined,
      };
    }
    // 收藏页卡片不吃 positionList（那是搜索页的状态）：标题/公司都在 iteminfo 里，
    // 城市无稳定 class（扫描时城市过滤走 web 侧 title 匹配，同 BOSS/猎聘口径）。
    if (isCollectCard(card)) {
      return {
        url: cardUrl(card),
        title: text(".joblist-box__iteminfo [class*='title'], [class*='iteminfo'] h3, h3") || text("a.joblist-box__iteminfo"),
        company: text("[class*='company-name'], [class*='company'] .name, h4"),
        salary: text("[class*='salary'], [class*='price']"),
        city: undefined,
      };
    }
    const p = zhaopinPositionFor(card);
    const url = p ? String(p.positionUrl || p.positionURL || p.url) : null;
    const title = text('[class*="job-card__title"], h2');
    let city;
    if (ctx && ctx.cityMap && url) {
      const hit = ctx.cityMap[url];
      if (hit) city = hit;
    }
    if (!city && p && p.workCity) city = String(p.workCity).trim();
    return { url, title, company: text('[class*="company-name"],[class*="company"] .name,h3'), salary: text('[class*="salary"],[class*="price"]'), city: city || undefined };
  }

  /**
   * 由 positionList 快照构建 {positionUrl → workCity} 映射表（ADR-0007 E4）。
   * 采集开始时快照一次，cardMeta 优先查此表，避免工作时反复读 window 状态。
   */
  function buildZhaopinCityMap(positionList) {
    const map = {};
    const list = Array.isArray(positionList) ? positionList : [];
    for (const p of list) {
      if (!p) continue;
      const u = p.positionUrl || p.positionURL || p.url;
      if (u && p.workCity) map[String(u)] = String(p.workCity).trim();
    }
    return map;
  }

  /**
   * 当前选中职位 URL。优先取右栏面板内职位标题 <a href*=...jobdetail...>.htm>
   * （纯 DOM，不受扩展 isolated world 读不到 __INITIAL_STATE__.positionList 影响，
   * 修复"未选中职位"）；取不到再回退 active 卡 + positionList 映射。
   * 归一到 https://www.zhaopin.com/jobdetail/{number}.htm，去跟踪参数。
   */
  function currentActiveUrl() {
    const a = document.querySelector('.job-detail-panel a[href*="jobdetail"]');
    if (a) {
      const m = a.href.match(/\/jobdetail\/([^/?#]+?)(?:\.htm|$)/i);
      if (m) return "https://www.zhaopin.com/jobdetail/" + m[1] + ".htm";
    }
    const active = document.querySelector(`${CARD_SELECTOR}--active`) || document.querySelector(CARD_SELECTOR);
    return active ? cardUrl(active) : null;
  }

  /**
   * 从搜索页右栏面板（.job-detail-panel 含当前选中职位描述全文）提取 JD 文本，
   * 供「快评」用。回退到 active 卡片标题。返回 {title,text}。
   */
  function extractListPaneJd() {
    const panel = document.querySelector(".job-detail-panel");
    let text = panel ? (panel.innerText || "").trim() : "";
    const active = document.querySelector(`${CARD_SELECTOR}--active`) || document.querySelector(CARD_SELECTOR);
    const titleEl = active && active.querySelector('[class*="job-card__title"], h2, a');
    let title = titleEl ? (titleEl.innerText || titleEl.textContent || "").trim() : "";
    // 标题取不到时退化用右栏标题（若存在 <h1>/title）。
    if (!title) {
      const t = document.querySelector(".job-detail-panel h1, .job-detail-panel [class*='title']");
      if (t) title = (t.innerText || "").trim();
    }
    if (!text || text.length < 120) text = [title, text].filter(Boolean).join("\n");
    return { title, text: text.trim().slice(0, 12000) };
  }

  /**
   * 从任意文本中提取「工作地点/工作地址…」标签后的地点/详细地址。
   * 智联详情页的「工作地点」卡片与内联 JD 正文是两块内容，正文提取不到地址，需要单独读。
   * 同页出现多个候选时优先更具体的（街道/楼宇/园区），否则取更长的一条。
   */
  function extractWorkLocationFromText(text) {
    const lines = String(text ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const candidates = [];
    const score = (v) => (/(路|街|大道|巷|号|栋|幢|座|楼|层|室|单元|园区|大厦|广场|中心|基地|产业园)/.test(v) ? 10 : 0) + v.length;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const m = line.match(/(?:工作地点|工作地址|办公地点|办公地址|上班地址|职位地点|职位地址)\s*[:：]?\s*(.*)$/);
      if (!m) continue;
      const rawValue = String(m[1] ?? "").trim();
      let value = rawValue.replace(/^[\s:：·\-—–]+|[\s:：·\-—–]+$/g, "").replace(/\s+/g, " ").trim();
      if (!value && !rawValue && i + 1 < lines.length) {
        value = lines[i + 1].replace(/^[\s:：·\-—–]+|[\s:：·\-—–]+$/g, "").replace(/\s+/g, " ").trim();
      }
      if (!value || value.length < 2 || value.length > 60) continue;
      if (/^(面议|不限|若干|查看地图|地图|展开|收起|公司信息|职位描述)$/.test(value)) continue;
      candidates.push(value);
    }
    if (!candidates.length) return "";
    let best = candidates[0];
    for (const candidate of candidates.slice(1)) {
      if (score(candidate) > score(best)) best = candidate;
    }
    return best;
  }

  /** 从详情页 DOM / 解析后的文档读取「工作地点」区块的地点/地址（无独立稳定 class，按标签文本定位）。 */
  function extractLocationFromRoot(root) {
    if (!root || typeof root.querySelector !== "function") return "";
    const textOf = (el) => (el ? String(el.innerText || el.textContent || "").trim() : "");
    const cardSelectors = [
      '[class*="job-location"]',
      '[class*="work-location"]',
      '[class*="job-address"]',
      '[class*="work-address"]',
      '[class*="address-card"]',
    ];
    for (const sel of cardSelectors) {
      const hit = extractWorkLocationFromText(textOf(root.querySelector(sel)));
      if (hit) return hit;
    }
    const labelRe = /^(工作地点|工作地址|办公地点|办公地址|上班地址|职位地点|职位地址)\s*[:：]?$/;
    let nodes = [];
    try {
      nodes = root.querySelectorAll("h1,h2,h3,h4,h5,dt,dd,div,span,p,section,li");
    } catch {
      nodes = [];
    }
    for (const el of nodes) {
      const t = textOf(el);
      if (!t || t.length > 24 || !labelRe.test(t)) continue;
      const fromParent = extractWorkLocationFromText(textOf(el.parentElement));
      if (fromParent) return fromParent;
      let sib = el.nextElementSibling;
      while (sib) {
        const fromSib = extractWorkLocationFromText("工作地点：" + textOf(sib));
        if (fromSib) return fromSib;
        sib = sib.nextElementSibling;
      }
    }
    const bodyText = textOf(root.body).slice(0, 20000);
    return bodyText ? extractWorkLocationFromText(bodyText) : "";
  }

  function extractDetailLocation() {
    if (typeof document === "undefined") return "";
    return extractLocationFromRoot(document);
  }

  /**
   * 从详情页 DOM 提取 JD 文本（标题+薪资+地点+描述正文）。详情页专属锚点：
   * 标题 h1、薪资 SPAN.summary-planes__salary、正文 DIV.describtion-card
   * （站点拼写 typo，照用）。地点优先读页面「工作地点」区块，读不到再回退
   * positionList 的 workCity（详情页常常没有列表状态，只剩城市或为空）。
   * 返回 {title,text}，text 为空表示提取失败。
   */
  function extractDetailJd() {
    const titleEl = document.querySelector("h1");
    const title = titleEl ? titleEl.innerText.trim() : "";
    const priceEl = document.querySelector("span.summary-planes__salary");
    const price = priceEl ? priceEl.innerText.trim() : "";
    // 描述区：站点 typo class 照用，宽选择器回退。
    let desc = "";
    const descHit = document.querySelector(
      "div.describtion-card.seo-card, [class*='describtion-card'], [class*='job-description']",
    );
    if (descHit) {
      const t = descHit.innerText.trim();
      if (t.length > 80) desc = t;
    }
    if (!desc) {
      const anchors = ["职位描述", "岗位职责", "任职要求", "职位详情", "职责"];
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
    // 地点：优先页面「工作地点」卡片/地址；读不到再用 positionList 的 workCity 兜底。
    let city = extractDetailLocation();
    if (!city) {
      const m = location.pathname.match(/\/jobdetail\/([^/]+)\.htm/i);
      if (m) {
        const p = getPositionList().find((x) => x && x.number === m[1]);
        if (p && p.workCity) city = String(p.workCity).trim();
      }
    }
    const parts = [title];
    if (price) parts.push(price);
    if (city) parts.push("工作地点：" + city);
    if (desc) parts.push(desc);
    const text = parts.join("\n").trim().slice(0, 12000);
    return { title, text };
  }

  /**
   * 尽力提取发帖公司名。详情页公司块 DIV.company-info，文本形如
   * "天原集团 已上市 · 1000-9999人 · …"，公司名在首段。取不到返回空串。
   *
   * 策略：先限在职位详情主区域（.job-detail-panel / .describtion-card）内找，
   * 避免页面上推荐职位/侧边推荐等干扰区域的公司名被首选匹配；找不到再回退全局搜索。
   */
  function extractPosterName() {
    // 职位详情主区域容器（class 随站点改版可能变化，取宽匹配）。
    const detailArea = document.querySelector(
      '.job-detail-panel, .describtion-card, [class*="job-detail"], [class*="description"]'
    );
    if (detailArea) {
      const el = detailArea.querySelector(
        ".company-info, .job-company-info, [class*='company-info']"
      );
      if (el) {
        let t = (el.innerText || el.textContent || "").trim();
        t = t.split(/\s{2,}|[·|/,，,]/)[0] || "";
        t = t.replace(/^\s+|\s+$/g, "").trim();
        if (t) return t.slice(0, 40);
      }
    }
    // 回退：全局找第一个匹配（最后手段）。
    const el = document.querySelector(".company-info, .job-company-info, [class*='company-info']");
    if (!el) return "";
    let t = (el.innerText || el.textContent || "").trim();
    t = t.split(/\s{2,}|[·|/,，,]/)[0] || "";
    t = t.replace(/^\s+|\s+$/g, "").trim();
    return t.slice(0, 40);
  }

  // 列表右栏「评估本职位」+「快评」按钮 — 锚到搜索页右栏 .job-detail-panel。
  // 智联右栏无 BOSS 的 .job-detail-op 操作栏，故按钮以 absolute 定位到面板
  // 顶部右侧，随面板重渲染跟着走（面板每次换选会重建，ensureRightPaneButton
  // 由 core 的 applyAllInjections / observer 反复调用，重插同 id 时跳过）。
  const LIST_EVAL_BTN_ID = "career-ext-list-eval-btn";
  const LIST_QUICK_BTN_ID = "career-ext-list-quick-btn";
  const LIST_EVAL_TOGGLE_ID = "career-ext-list-eval-menu-btn";
  const LIST_EVAL_SPLIT_ID = "career-ext-list-eval-split";

  // 横向布局不写死在 CSS：位置由 positionPaneButtons 依据面板/摘要锚计算，
  // 两按钮同一行靠右排（修 bug2 重叠）并避开面板右侧官方 收藏/分享/举报 与 投递 按钮（修 bug3 遮盖）。
  const BUTTON_CSS =
    "padding:6px 12px;border:none;border-radius:6px;cursor:pointer;" +
    "background:#00c68d;color:#fff;font-size:13px;font-weight:600;" +
    "font-family:system-ui,sans-serif;box-shadow:0 2px 6px rgba(0,0,0,.2);";
  const QUICK_BUTTON_CSS = BUTTON_CSS.replace("background:#00c68d", "background:#7c5cff");
  const PANE_EVAL_BTN_CSS =
    "padding:6px 12px;border:none;border-radius:0;cursor:pointer;" +
    "background:#00c68d;color:#fff;font-size:13px;font-weight:600;" +
    "font-family:system-ui,sans-serif;height:100%;";
  const PANE_EVAL_TOGGLE_CSS =
    "width:26px;padding:0;border:none;border-left:1px solid rgba(0,0,0,.16);border-radius:0;cursor:pointer;" +
    "background:#00b17e;color:#fff;display:inline-flex;align-items:center;justify-content:center;" +
    "font-family:system-ui,sans-serif;height:100%;";
  const PANE_CHEVRON_SVG =
    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

  function ensureRightPaneButton() {
    const cleanup = () => {
      for (const id of [LIST_EVAL_SPLIT_ID, LIST_EVAL_BTN_ID, LIST_EVAL_TOGGLE_ID, LIST_QUICK_BTN_ID]) {
        const el = document.getElementById(id);
        if (el) el.remove();
      }
    };
    if (isDetailPath(location.pathname)) {
      cleanup();
      return;
    }
    const panel = document.querySelector(".job-detail-panel");
    if (!panel) return; // 面板未渲染 — observer 会重试
    // 同排布局：两按钮同一行、右缘对齐，位于摘要段(含 立即投递/收藏/分享/举报)横线之下，避开官方按钮。
    const positionPaneButtons = (split, qbtn) => {
      const pr = panel.getBoundingClientRect();
      let topPx = 8;
      // 横线锚 = 摘要段(含 立即投递/收藏/分享/举报 .job-detail-summary…)的底边框；
      // 按钮放该横线之下(边框下 10px)。摘要段取不到时回退 apply 按钮所在容器。
      let anchor = panel.querySelector(
        '.job-detail-summary, section[class*="job-detail-summary"], section[class*="summary"]',
      );
      if (!anchor) {
        const ap = panel.querySelector('button[class*="apply"], a[class*="apply"], [class*="__apply"]');
        anchor = ap ? ap.closest("section,div") : null;
      }
      if (anchor) topPx = anchor.getBoundingClientRect().bottom - pr.top + 10;
      const pos = getComputedStyle(panel).position;
      if (pos === "static" || pos === "" || pos === "sticky") panel.style.position = "relative";
      split.style.position = "absolute";
      split.style.right = "8px";
      split.style.top = topPx + "px";
      if (qbtn) {
        const w = split.offsetWidth || 120;
        qbtn.style.position = "absolute";
        qbtn.style.right = 8 + w + 6 + "px";
        qbtn.style.top = topPx + "px";
      }
    };

    // 创建/取回按钮：已存在时返回既有元素，不重复创建。listener 绑定与创建
    // 解耦，统一走 bindOnce —— 只有全新实例才绑定，既有实例直接跳过。
    const make = (id, text, q) => {
      const existing = document.getElementById(id);
      if (existing) return existing;
      const b = C.makeButton({ id, text, css: q ? QUICK_BUTTON_CSS : BUTTON_CSS });
      panel.appendChild(b);
      return b;
    };
    // 一次性绑定 click：同一按钮实例只绑一次监听器。防止 observer / applyAllInjections
    // 反复调用 ensureRightPaneButton 时，对已存在于 DOM 的按钮叠加监听器 —— 否则
    // 一次点击触发多个 handler、对同一职位派发多次评估（报告号 226→243 持续
    // 增长即此缺陷）。面板若重建销毁旧按钮，新按钮无 dataset.extBound 标记，
    // 会重新绑定，覆盖重建场景。
    const bindOnce = (btn, tag, handler) => {
      if (btn.dataset.extBound) return;
      btn.dataset.extBound = tag;
      btn.addEventListener("click", handler);
    };

    // 评估本职位 = 分段按钮（主按钮 + ▾ 菜单）：菜单与列表卡 / 详情浮窗共用同一张单选菜单。
    let split = document.getElementById(LIST_EVAL_SPLIT_ID);
    if (!split) {
      // 清理旧版本留下的裸按钮，避免并排出现两个「评估本职位」。
      for (const id of [LIST_EVAL_BTN_ID, LIST_EVAL_TOGGLE_ID]) {
        const stale = document.getElementById(id);
        if (stale) stale.remove();
      }
      split = document.createElement("span");
      split.id = LIST_EVAL_SPLIT_ID;
      split.style.cssText =
        "position:absolute;z-index:50;display:inline-flex;align-items:stretch;" +
        "border-radius:6px;overflow:hidden;box-shadow:0 2px 6px rgba(0,0,0,.2);";
      const b = C.makeButton({ id: LIST_EVAL_BTN_ID, text: "评估本职位", css: PANE_EVAL_BTN_CSS });
      b.dataset.careerAction = "list-eval";
      const tg = C.makeButton({ id: LIST_EVAL_TOGGLE_ID, text: "", css: PANE_EVAL_TOGGLE_CSS });
      tg.type = "button";
      tg.dataset.careerAction = "list-eval-menu";
      tg.title = "选择本次评估用的 AI 工具";
      tg.setAttribute("aria-label", "选择本次评估用的 AI 工具");
      tg.setAttribute("aria-haspopup", "menu");
      tg.innerHTML = PANE_CHEVRON_SVG;
      split.appendChild(b);
      split.appendChild(tg);
      panel.appendChild(split);
    }
    const btn = split.querySelector(`#${LIST_EVAL_BTN_ID}`);
    const toggle = split.querySelector(`#${LIST_EVAL_TOGGLE_ID}`);

    const runPaneEval = async (choice) => {
      const el = document.getElementById(LIST_EVAL_BTN_ID);
      const tg = document.getElementById(LIST_EVAL_TOGGLE_ID);
      if (!el || el.disabled) return;
      // 右栏通常直接给 jobdetail 锚；推荐/搜索页偶发只有卡片时，经缓存补齐再取。
      const active = document.querySelector("div.job-card--active") || document.querySelector(CARD_SELECTOR);
      const url = currentActiveUrl() || (active ? await ensureCardUrl(active) : null);
      if (!url) {
        C.toast("未选中职位，请先在左侧点击一个职位", true);
        return;
      }
      el.disabled = true;
      if (tg) tg.disabled = true;
      el.textContent = "评估中...";
      const { title, text } = extractListPaneJd();
      const extra = {};
      if (text) {
        extra.jdText = [title, text].filter(Boolean).join("\n").trim().slice(0, 12000);
        extra.company = extractPosterName();
      }
      Object.assign(extra, C.choiceFields(choice));
      C.beginEval(url);
      C.sendSingleEvaluate(url, (err) => {
        el.disabled = false;
        if (document.getElementById(LIST_EVAL_TOGGLE_ID)) document.getElementById(LIST_EVAL_TOGGLE_ID).disabled = false;
        el.textContent = "评估本职位";
        C.endEval();
        C.toast(err, true);
      }, extra);
    };
    if (btn) {
      bindOnce(btn, "eval", async () => {
        await runPaneEval(null);
      });
    }
    if (toggle) {
      bindOnce(toggle, "eval-menu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (toggle.disabled) return;
        C.openEvalMenu(toggle, (choice) => runPaneEval(choice));
      });
    }
    const qbtn = make(LIST_QUICK_BTN_ID, "快评", true);
    if (qbtn) {
      bindOnce(qbtn, "quick", async () => {
        if (C.isQuickEvaluating() || qbtn.disabled) return;
        const active = document.querySelector("div.job-card--active") || document.querySelector(CARD_SELECTOR);
        const url = currentActiveUrl() || (active ? await ensureCardUrl(active) : null);
        if (!url) {
          C.toast("未选中职位，请先在左侧点击一个职位", true);
          return;
        }
        const { title, text } = extractListPaneJd();
        if (!text) {
          C.toast("快评：未能提取职位描述文本", true);
          return;
        }
        C.setQuickEvaluating(true);
        qbtn.disabled = true;
        qbtn.textContent = "快评中...";
        C.sendQuickEval({ url, title, text, poster: extractPosterName() }, (err) => {
          C.setQuickEvaluating(false);
          qbtn.disabled = false;
          qbtn.textContent = "快评";
          C.showQuickError(err);
        });
      });
    }
    // 面板每次重建/换选都重排（top/left 计算幂等，重复执行安全）。
    if (split && qbtn) positionPaneButtons(split, qbtn);
  }

  // ---- 每卡操作区（快评 / 评估 + 状态胶囊）--------------------------------
  //
  // 形状、按钮与评估/快评的派发全在 core（三站共用一份），这里只给挂载点与素材。
  // 智联两种骨架的挂法不同：
  //   • 搜索卡 div.job-card：整行接在 .job-card__company-row 之后；
  //   • 收藏卡 div.joblist-box__item：胶囊和按钮同一行挂进左侧信息区
  //     (.joblist-box__iteminfo，即整卡链接 <a>) 末尾 —— core 的行内布局保证
  //     胶囊居左、按钮 margin-left:auto 居右，永远同排对齐。
  //     曾挂在右侧原生操作列 .joblist-box__item__jobbtn：该列是 absolute 定位
  //     (top:50px 固定高 76px、padding-top:21px)，display:block 下 margin-top:auto
  //     不生效，按钮悬在卡中部、与左侧胶囊/内容错位 —— 已废弃该挂点。
  //     按钮点击自带 preventDefault/stopPropagation（core onCardQuick/onCardEval），
  //     落在 <a> 内不会触发整卡跳转。
  function cardActionMounts(card) {
    // 求职进展卡：整卡容器 div.js-item 追加操作行（胶囊居左、按钮居右），
    // 落在 .ji-item-info / .ji-item-status 两个浮动块下方通栏（样式见
    // COLLECT_ROW_CSS 的 clear:both 规则）。
    if (isScheduleCard(card)) return { row: { parent: card, before: null } };
    if (isCollectCard(card)) {
      const info = card.querySelector(".joblist-box__iteminfo, [class*='iteminfo']");
      return info ? { row: { parent: info, before: null } } : null;
    }
    const row = card.querySelector(".job-card__company-row");
    if (row && row.parentElement) return { row: { parent: row.parentElement, before: row.nextSibling } };
    return { row: { parent: card, before: null } };
  }

  /** 卡片上的公司名（搜索卡/收藏卡/求职进展卡的公司块 class 不同，逐候选取第一段）。 */
  function cardCompany(card) {
    const el = card.querySelector(
      '[class*="company-name"], [class*="company"] .name, .joblist-box__item__company, .ji-item-info-companyName, h3, h4',
    );
    const t = el ? (el.innerText || el.textContent || "").trim().split("\n")[0] : "";
    return t.trim().slice(0, 40);
  }

  /**
   * 解析详情页 HTML → { title, text }。选择器与 extractDetailJd 同一套（标题 h1、
   * 薪资 span.summary-planes__salary、正文 div.describtion-card —— 站点拼写 typo
   * 照用），数据源换成 background 代抓回来的 HTML 文本。
   */
  function parseDetailHtml(html) {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    const pick = (sel) => {
      const el = doc.querySelector(sel);
      if (!el) return "";
      return (el.textContent || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    };
    const title = pick("h1");
    const price = pick("span.summary-planes__salary, [class*='salary']");
    const city = extractLocationFromRoot(doc);
    const desc = pick("div.describtion-card, [class*='describtion-card'], [class*='job-description']");
    const parts = [title];
    if (price) parts.push(price);
    if (city) parts.push("工作地点：" + city);
    if (desc.length >= 80) parts.push(desc);
    return { title, text: parts.filter(Boolean).join("\n").trim().slice(0, 12000) };
  }

  /**
   * 站内抓详情页在页面上下文会被 CORS 挡死（收藏页 i.zhaopin.com 抓
   * jobs.zhaopin.com 实测 Failed to fetch），必须由 background 代抓
   * （host_permissions 已覆盖 https://*.zhaopin.com/*），解析仍在本文件。
   */
  async function fetchCardJd(url) {
    const res = await new Promise((resolve) => C.sendMsg({ type: "fetch-detail-html", url }, resolve));
    if (!res || !res.ok) throw new Error((res && res.error) || "详情页抓取失败");
    const jd = parseDetailHtml(res.html);
    if (jd.text.length < 80) throw new Error("详情页没返回职位描述（可能需要验证）");
    return jd;
  }

  // ---- 聊天窗口操作行挂钩（CO-69）----------------------------------------
  //
  // i.zhaopin.com/im：右侧会话头部 .im-chat-header 内，职位块 .im-chat-header__job
  // 之后注入操作行；「查看详情」链接 a.im-chat-header__detail 的 href 就是职位
  // URL，直接按 canonicalDetailUrl 归一，与列表卡/详情页共用同一把 key。
  function zhaopinChatHeader() {
    if (typeof document === "undefined") return null;
    return document.querySelector(".im-chat-header");
  }

  function zhaopinChatCompany(header) {
    if (!header) return "";
    // 头部标题行里第一个 .im-chat-header__meta-text 是公司名（第二个是 HR 职位）。
    const el =
      header.querySelector(".im-chat-header__title-row .im-chat-header__meta-text") ||
      header.querySelector(".im-chat-header__company, [class*=\"company\"]");
    const t = el ? (el.innerText || el.textContent || "").trim().split("\n")[0] : "";
    return t.trim().slice(0, 40);
  }

  function chatMount() {
    const header = zhaopinChatHeader();
    if (!header) return null;
    const job = header.querySelector(".im-chat-header__job");
    if (!job) return null;
    return { parent: header, before: null, style: "" };
  }

  function chatKey() {
    const header = zhaopinChatHeader();
    if (!header) return "";
    const a = header.querySelector("a.im-chat-header__detail");
    const raw = a ? a.href || a.getAttribute("href") || "" : "";
    if (!raw) return "";
    const titleEl = header.querySelector(".im-chat-header__job-title");
    const title = titleEl ? (titleEl.innerText || titleEl.textContent || "").trim() : "";
    return JSON.stringify({ href: raw, company: zhaopinChatCompany(header), title });
  }

  /** 会话 key → 解析结果（纯函数，node 单测直测）。 */
  function chatPositionFromKey(key) {
    let parsed = null;
    try {
      parsed = JSON.parse(key);
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed.href !== "string") return null;
    const url = canonicalDetailUrl(parsed.href);
    if (!url) return null;
    return {
      url,
      company: typeof parsed.company === "string" ? parsed.company.trim() : "",
      title: typeof parsed.title === "string" ? parsed.title.trim() : "",
    };
  }

  function resolveChatJob(key) {
    return chatPositionFromKey(key);
  }

  // ---- 消息列表行挂钩（i.zhaopin.com/im 左侧会话列表）------------------------
  //
  // 每行职位的 jobNumber 只在该会话项自身的 Vue 实例 $props.session 上，isolated
  // world 读不到：background zhaopin-session-list 在主世界按 DOM 顺序读一轮，这里
  // 按行下标取回并用 canonicalDetailUrl 转规范 URL。动作插在
  // .im-session-item__preview-row 内、预览与时间之间（时间保持最右）。
  const ZP_MSG_LIST_SELECTOR = ".im-session-item";
  const ZP_MSG_PREVIEW_ROW_SELECTOR = ".im-session-item__preview-row";
  let zpSessionCache = null; // { at, list }
  let zpSessionPending = null;

  function zpNormText(v) {
    return String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  }

  /** 取文本但跳过扩展注入的动作区（否则胶囊文字会混进行身份，造成 key 漂移）。 */
  function zpMsgTextExcludingAction(el) {
    if (!el) return "";
    let out = "";
    for (const node of el.childNodes) {
      if (node.nodeType === 3) out += node.textContent || "";
      else if (node.nodeType === 1) {
        if (node.hasAttribute && node.hasAttribute("data-career-msg")) continue;
        out += zpMsgTextExcludingAction(node);
      }
    }
    return out;
  }

  /** 行身份文本：跳过预览行（已读/未读、预览与时间会变）与注入动作（胶囊文字）。 */
  function zpMsgTitleText(el) {
    if (!el) return "";
    let out = "";
    for (const node of el.childNodes) {
      if (node.nodeType === 3) out += node.textContent || "";
      else if (node.nodeType === 1) {
        if (node.hasAttribute && node.hasAttribute("data-career-msg")) continue;
        if (node.matches && node.matches(ZP_MSG_PREVIEW_ROW_SELECTOR)) continue;
        out += zpMsgTitleText(node);
      }
    }
    return out;
  }

  /** jobNumber → 规范详情 URL（纯函数，node 单测直测）。 */
  function jobNumberDetailUrl(jobNumber) {
    const id = String(jobNumber == null ? "" : jobNumber).trim();
    if (!id || !/^[0-9A-Za-z]+$/.test(id)) return null;
    return canonicalDetailUrl("https://www.zhaopin.com/jobdetail/" + id + ".htm");
  }

  function zpPreviewRow(row) {
    return row && typeof row.querySelector === "function" ? row.querySelector(ZP_MSG_PREVIEW_ROW_SELECTOR) : null;
  }

  function msgListRowKey(row) {
    if (!row || typeof document === "undefined") return "";
    const all = Array.from(document.querySelectorAll(ZP_MSG_LIST_SELECTOR));
    const index = all.indexOf(row);
    if (index < 0) return "";
    const text = zpNormText(zpMsgTitleText(row)).slice(0, 80);
    return JSON.stringify({ index, text });
  }

  const ZP_TIME_TEXT_RE =
    /^(\d{1,2}:\d{2}|今天|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|\d{1,2}月\d{1,2}日|\d{4}[-/年.]\d{1,2}[-/月.]\d{1,2}日?|\d+\s*(分钟|小时|天)前)$/;

  /** 预览行最右的时间节点：优先按时间文案/class 认出来，找不到就追加在末尾。 */
  function zpTimeEl(row) {
    const line = zpPreviewRow(row);
    if (!line) return null;
    let timeEl = null;
    for (const child of line.children) {
      if (child.hasAttribute && child.hasAttribute("data-career-msg")) continue;
      const text = zpNormText(zpMsgTextExcludingAction(child));
      if (!text) continue;
      const cls = typeof child.className === "string" ? child.className : "";
      if (ZP_TIME_TEXT_RE.test(text) || /(^|[\s_-])time([\s_-]|$)/i.test(cls)) timeEl = child;
    }
    return timeEl;
  }

  function msgListMount(row) {
    const line = zpPreviewRow(row);
    if (!line) return null;
    const timeEl = zpTimeEl(row);
    return { parent: line, before: timeEl && timeEl.parentNode === line ? timeEl : null };
  }

  function prepareMsgListRow(row) {
    const line = zpPreviewRow(row);
    if (!line) return;
    if (line.dataset.careerMsgHost !== "1") {
      if (typeof getComputedStyle === "function" && getComputedStyle(line).display !== "flex") {
        line.style.display = "flex";
        line.style.alignItems = "center";
      }
      if (line.style.minWidth !== "0") line.style.minWidth = "0";
      line.dataset.careerMsgHost = "1";
    }
    const timeEl = zpTimeEl(row);
    let previewEl = line.querySelector('[class*="preview"]');
    if (!previewEl) {
      let bestLen = 0;
      for (const child of line.children) {
        if (child === timeEl) continue;
        if (child.hasAttribute && child.hasAttribute("data-career-msg")) continue;
        const text = zpNormText(zpMsgTextExcludingAction(child));
        if (text.length > bestLen) {
          bestLen = text.length;
          previewEl = child;
        }
      }
    }
    if (previewEl && previewEl.dataset && previewEl.dataset.careerMsgText !== "1") {
      if (previewEl.style.flex !== "1 1 auto") previewEl.style.flex = "1 1 auto";
      if (previewEl.style.minWidth !== "0") previewEl.style.minWidth = "0";
      if (previewEl.style.overflow !== "hidden") previewEl.style.overflow = "hidden";
      if (previewEl.style.textOverflow !== "ellipsis") previewEl.style.textOverflow = "ellipsis";
      if (previewEl.style.whiteSpace !== "nowrap") previewEl.style.whiteSpace = "nowrap";
      previewEl.dataset.careerMsgText = "1";
    }
  }

  function getZpSessionList(force) {
    if (!C || typeof C.sendMsg !== "function") return Promise.resolve([]);
    if (!force && zpSessionCache && Date.now() - zpSessionCache.at < 800) return Promise.resolve(zpSessionCache.list);
    if (!force && zpSessionPending) return zpSessionPending;
    const pending = new Promise((resolve) => {
      C.sendMsg({ type: "zhaopin-session-list" }, (res) => {
        const list = res && res.ok && Array.isArray(res.list) ? res.list : [];
        if (list.length) zpSessionCache = { at: Date.now(), list };
        resolve(list);
      });
    });
    zpSessionPending = pending;
    pending.then(() => {
      if (zpSessionPending === pending) zpSessionPending = null;
    });
    return pending;
  }

  async function resolveMsgListJob(key) {
    let parsed = null;
    try {
      parsed = typeof key === "string" ? JSON.parse(key) : key;
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed.index !== "number" || parsed.index < 0) return null;
    let list = await getZpSessionList(false);
    let entry = list.find((it) => it && it.index === parsed.index) || null;
    if (!entry && !list.length) {
      list = await getZpSessionList(true);
      entry = list.find((it) => it && it.index === parsed.index) || null;
    }
    if (!entry || !entry.jobNumber) return null;
    const url = jobNumberDetailUrl(entry.jobNumber);
    if (!url) return null;
    return { url, company: entry.companyName || "", title: entry.jobTitle || "" };
  }

  /** 智联会话对象上的职位状态：详情页实测 jobStatus/positionStatus 3=在线、4=下线。 */
  function zhaopinOfflineFromSession(entry) {
    if (!entry || typeof entry !== "object") return null;
    const text = [entry.jobStatusDesc, entry.positionStatusDesc, entry.jobStateDesc]
      .filter((v) => v != null && v !== "")
      .join(" ");
    if (text) {
      if (/下线|关闭|暂停|停止招聘|失效|过期/.test(text)) return true;
      if (/在线|招聘中|发布中|正常/.test(text)) return false;
    }
    if (entry.offline === true || entry.isOffline === true) return true;
    if (entry.offline === false || entry.isOffline === false) return false;
    for (const k of ["jobStatus", "positionStatus", "jobState"]) {
      const raw = entry[k];
      if (raw == null || raw === "") continue;
      const n = Number(raw);
      if (n === 4) return true;
      if (n === 3) return false;
      const s = String(raw);
      if (/下线|关闭|暂停|停止招聘|失效|过期/.test(s)) return true;
      if (/在线|招聘中|发布中|正常/.test(s)) return false;
    }
    return null;
  }

  function checkJobOfflineByUrl(url) {
    if (!C || typeof C.sendMsg !== "function" || !url) return Promise.resolve(false);
    return new Promise((resolve) => {
      C.sendMsg({ type: "check-job-offline", url }, (res) => {
        resolve(!!(res && res.ok && res.offline === true));
      });
    });
  }

  async function checkMsgJobOffline(key, res) {
    let parsed = null;
    try {
      parsed = typeof key === "string" ? JSON.parse(key) : key;
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed.index === "number" && parsed.index >= 0) {
      let list = await getZpSessionList(false);
      let entry = list.find((it) => it && it.index === parsed.index) || null;
      if (!entry && !list.length) {
        list = await getZpSessionList(true);
        entry = list.find((it) => it && it.index === parsed.index) || null;
      }
      if (entry) {
        const hint = zhaopinOfflineFromSession(entry);
        if (hint != null) return hint;
      }
    }
    return checkJobOfflineByUrl(res && res.url);
  }

  // ---- 求职反馈页「投递成功」：真实投递日期 --------------------------------
  // 卡片 DIV.scheduletab DIV.js-item；只有「成功投递」tab 的卡片时间才是投递
  // 时间（被HR查看 tab 的 ji-item-status-timer 是查看时间，不能当投递日）。
  // 实测 DOM：状态文字在 .ji-item-status p（"成功投递"），时间在
  // .ji-item-status-timer > span（首个 span 为 YYYY-MM-DD），职位锚点
  // a.ji-item-info-jobName。
  function scheduleCardAppliedDate(card) {
    if (!card || typeof card.querySelector !== "function") return null;
    const statusNode = card.querySelector(".ji-item-status p");
    const status = statusNode ? String(statusNode.textContent || "").replace(/\s+/g, "") : "";
    if (!/成功投递|投递成功/.test(status)) return null;
    const dateNode = card.querySelector(".ji-item-status-timer span");
    const m = /(\d{4}-\d{2}-\d{2})/.exec(String(dateNode ? dateNode.textContent || "" : "").trim());
    return m ? m[1] : null;
  }

  function collectAppliedDates(root) {
    const scope = root || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function") return [];
    const out = [];
    for (const card of scope.querySelectorAll(SCHEDULE_CARD_SELECTOR)) {
      const date = scheduleCardAppliedDate(card);
      if (!date) continue;
      const anchor = card.querySelector("a.ji-item-info-jobName");
      const href = anchor && anchor.getAttribute ? anchor.getAttribute("href") : "";
      const url = canonicalDetailUrl(href);
      if (url) out.push({ url, date });
    }
    return out;
  }

  function msgListBulkMount() {
    if (typeof document === "undefined") return null;
    const list = document.querySelector(".im-session-list__virtual");
    if (list && list.parentNode) return { parent: list.parentNode, before: list };
    const row = document.querySelector(ZP_MSG_LIST_SELECTOR);
    if (row && row.parentNode) return { parent: row.parentNode, before: row };
    return null;
  }

  const ZHAOPIN_SITE = {
    hostMatch: /(^|\.)zhaopin\.com$/i,
    source: "zhaopin",
    cardSelector: CARD_SELECTOR,
    linkSelector: LINK_SELECTOR,
    // 智联板反爬/跟踪参数：页内跳转锚点带 refcode/srccode/preactionid，其中
    // preactionid 每次操作即变 uuid。职位详情 URL (/jobdetail/{n}.htm) 本身无
    // 参数，jl/kw 是搜索查询条件保留。
    extraTrackingParams: [/^refcode$/i, /^srccode$/i, /^preactionid$/i],
    ids: { listEvalBtn: LIST_EVAL_BTN_ID, listQuickBtn: LIST_QUICK_BTN_ID },
    isDetailPath,
    cardIsList,
    cardUrl,
    // url 缓存缺失时补一次再取（core 的卡片按钮 / 徽章都走它，见 refreshPositionList）。
    ensureCardUrl,
    ensureUrlCache,
    cardMeta,
    buildScanCityMap: () => buildZhaopinCityMap(getPositionList()),
    // core 采集启动前 await 此钩子,确保 html[data-zpstate] url 缓存就位
    // (isolation 读不到页面 state → background MAIN world 注入读取)。
    ensureZpState,
    // 翻页采集 relay:首屏 20 条外的剩余页经 background 直连搜索 API 拉取
    // (ADR-0008),core 在采集启动后并行拉起,回传 meta[] 直喂累积器。
    fetchRestPages: fetchRestPagesViaBackground,
    currentActiveUrl,
    // 投递记录页（求职反馈「投递成功」tab）真实投递日期
    cardAppliedDate: scheduleCardAppliedDate,
    collectAppliedDates,
    appliedSyncMount: () => {
      if (typeof document === "undefined") return null;
      const nav = document.querySelector(".scheduletab .st-nav");
      if (!nav) return null;
      return { parent: nav, before: null };
    },
    extractDetailJd,
    extractPosterName,
    extractListPaneJd,
    ensureRightPaneButton,
    // 每卡操作区（快评 / 评估 + 状态胶囊）的挂载点与素材来源。
    cardActionMounts,
    cardCompany,
    fetchCardJd,
    // 聊天窗口操作行（CO-69）：挂载点 / 会话身份 / 职位 URL（头部链接直接归一）。
    chatMount,
    chatKey,
    resolveChatJob,
    // 消息列表行操作区（i.zhaopin.com/im 左侧会话列表）：挂载点 / 行身份 / 职位解析。
    msgListSelector: ZP_MSG_LIST_SELECTOR,
    msgListRowKey,
    msgListMount,
    prepareMsgListRow,
    msgListBulkMount,
    msgFocusColor: "#2b5cf6",
    resolveMsgListJob,
    checkMsgJobOffline,
    // 详情页完整评估带 DOM 提取的 JD 全文+雇主名，绕开服务端 WebFetch
    // (智联拦截 WebFetch/Playwright，与 BOSS/猎聘同口径)。
    evaluateInlineJd: true,
  };

  // 浏览器环境: 交给 core 启动站点注入; 非浏览器(node 单元测试)只导出纯函数,
  // 不引用 window/document/location。
  if (typeof window === "undefined" || !window.__careerExtCore) {
    if (typeof module !== "undefined" && module.exports) {
      module.exports = {
        ZHAOPIN_SITE, isDetailPath, cardIsList, cardUrl, currentActiveUrl,
        collectAppliedDates, scheduleCardAppliedDate, canonicalDetailUrl,
        extractDetailJd, extractPosterName, extractListPaneJd, parseDetailHtml,
        extractWorkLocationFromText, extractDetailLocation, extractLocationFromRoot,
        // url 缓存链路（缺缓存→补→重算），node 单测可直接驱动。
        getPositionList, refreshPositionList, ensureCardUrl, ensureUrlCache, setZpTransport,
        chatPositionFromKey, jobNumberDetailUrl, zhaopinOfflineFromSession,
      };
    }
    return;
  }
  C = window.__careerExtCore;
  ensureCollectRowStyle();
  C.init(ZHAOPIN_SITE);
})();