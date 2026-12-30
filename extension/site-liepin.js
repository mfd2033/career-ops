// 猎聘 site 适配 — 选择器 / JD 提取。
//
// 站点无关逻辑（徽章、详情页按钮、消息、observer、diag）在 core.js；
// 本文件只含猎聘专属事实，末尾把适配对象交给 core 启动。
// DOM 调研事实见 docs/adr/0005-liepin-extension-adaptation.md。
//
// 与 BOSS 的差异：
//   • 搜索页无右侧详情面板 → 不提供 ensureRightPaneButton / extractListPaneJd /
//     currentActiveUrl（core 以 typeof 守卫，缺失即跳过）；
//   • 搜索页卡片无职位描述全文 → 列表无快评入口，只有已评估徽章；
//   • 详情页无 <h1> → 标题取 .name-box > span.name；
//   • 推荐位详情变体 /a/{id}.shtml 与 /job/{id}.shtml 都算详情页。

(function () {
  "use strict";

  // 惰性引用 core：node 测试（无 window）加载即崩的前导声明；浏览器分支 init 前赋值。
  let C = null;

  // 猎聘搜索页卡片容器：外层带每次加载随机变化的哈希 class，不能依赖前缀以外
  // 的部分；职位链接稳定锚点是 a[data-nick="job-detail-job-info"]。
  //
  // 容器 class 名随前端构建漂移过一次（实证 2026-10：由 kebab-case
  // `job-card-pc-container` 改成 camelCase `jobCardPcContainer`），旧串整页匹配 0，
  // 而采集循环以 `document.querySelectorAll(cardSelector)` 为唯一切片入口（首扫 +
  // 翻页重扫 + MutationObserver），落空即「猎聘恒为 0」——链接锚点 data-nick 仍命中
  // 42 条，证明只有容器名漂了。两个历史形态并列保留，任一命中即可，降低再次漂移的面。
  const CARD_SELECTOR = "[class*='jobCardPcContainer'], [class*='job-card-pc-container']";
  const LINK_SELECTOR = 'a[data-nick="job-detail-job-info"]';

  // 详情页：/job/{id}.shtml 与推荐位变体 /a/{id}.shtml。数字 + .shtml 结尾，
  // 防误判 /zhaopin/ 等列表路径。
  function isDetailPath(pathname) {
    return /^\/(job|a)\/\d+\.shtml$/i.test(pathname);
  }

  function cardIsList(card) {
    return !isDetailPath(location.pathname) && !!card.querySelector(LINK_SELECTOR);
  }

  // 猎聘搜索页是「分页型」平台（非懒加载滚动，ADR-0001）：职位量靠翻页控件逐页
  // 加载。扫描采集经 DOM 翻页驱动 —— 点击「下一页」按钮引页面原生加载，新卡片由
  // core 的 MutationObserver 捕获进累积器（猎聘卡片有真实锚点，无需智联式 API 直连）。
  // 下一页按钮选择器：
  //   1) antd 分页（现猎聘前端，实测 2026-09-11）：`ul.ant-pagination > li.ant-pagination-next
  //      > button.ant-pagination-item-link`，末页时 li 打 `ant-pagination-disabled` class、
  //      按钮打 `ant-pagination-item-link-disabled`，都排除；
  //   2) 旧版猎聘骨架（zh-collect.mjs findNextPage 沿用）`a.pager-next` 等作兼容兜底。
  // 优先命中可见且未禁用的 next 控件。
  const PAGE_NEXT_SELECTORS = [
    'li.ant-pagination-next:not(.ant-pagination-disabled) button.ant-pagination-item-link',
    'li.ant-pagination-next:not(.ant-pagination-disabled) a',
    'a.ant-pagination-item-link:not(.ant-pagination-item-link-disabled)',
    'a.pager-next:not([class*="disabled"]):not([aria-disabled="true"])',
    'li.pager-next:not([class*="disabled"]) a',
    '.pager a.next:not([class*="disabled"]):not([aria-disabled="true"])',
    'li.next a:not([class*="disabled"]):not([aria-disabled="true"])',
    'a[class*="pager-next"]:not([class*="disabled"]):not([aria-disabled="true"])',
    'button[class*="next"]:not([disabled])',
  ];

  /** 找猎聘分页「下一页」控件（可见、未禁用）。找不到返回 null = 已到末页。 */
  function findNextPageBtn() {
    for (const sel of PAGE_NEXT_SELECTORS) {
      const el = document.querySelector(sel);
      if (!el) continue;
      // 可见性：命中但被隐藏/移出视口的控件不采（offsetParent 为 null 即不可见）。
      if (el.offsetParent !== null || el.getClientRects().length > 0) return el;
    }
    return null;
  }

  /** 列表卡片的职位绝对 URL（取自详情锚点）。 */
  function cardUrl(card) {
    const a = card.querySelector(LINK_SELECTOR);
    if (!a) return null;
    const href = a.href || a.getAttribute("href");
    return href && /^https?:\/\//i.test(href) ? href : null;
  }

  /**
   * 卡片文本级薪资提取（纯函数,node 单测直测）。猎聘卡片容器哈希 class 多变,
   * `[class*="salary"]` 在改版后会落空（实证 2026-09: cardMeta.salary 抓到空串,
   * 门控只能按「薪资未知」放行）——兜底从卡片全文按 bsk 路径同款 ASCII 薪资
   * 形态正则提取（与 bsk-extract.mjs 的 extractSalaryFromText 同规则,两处同改）。
   * 经验年限「5-10年」/「13薪」单独出现不构成命中。
   */
  function extractSalaryFromCardText(text) {
    const t = String(text ?? "");
    if (!t) return "";
    const m = t.match(
      /\d+(?:\.\d+)?\s*[-–~]\s*\d+(?:\.\d+)?\s*(?:千|[kK]|万)(?:\s*·\s*\d+\s*薪)?|\d+(?:\.\d+)?\s*(?:千|[kK]|万)(?:\s*·\s*\d+\s*薪)?/,
    );
    return m ? m[0].trim() : "";
  }

  /**
   * 列表卡片全量元字段（URL 复用 cardUrl）。猎聘卡片容器哈希 class 多变，内容选择器
   * 取宽、尽力而为，抓不到即空串。salary 选择器落空时回退卡片文本级提取。
   * city 不在此定点（无稳定卡片城市 class，城市过滤走 web 侧 matchesBrowserCity
   * 以 title 兜底，ADR-0007 E4）。
   */
  function cardMeta(card) {
    const text = (sel) => {
      const el = card.querySelector(sel);
      return el ? (el.innerText || el.textContent || "").trim() : "";
    };
    const salary = text('[class*="salary"],[class*="item-salary"],[class*="price"]') || extractSalaryFromCardText(card.innerText || "");
    return {
      url: cardUrl(card),
      title: text(LINK_SELECTOR),
      company: text('[class*="company"].job-company, .item-company, [class*="company-name"], [class*="company"] .name'),
      salary,
      city: undefined, // 猎聘无卡片城市 class —— 城市过滤走 web 侧 title 匹配
    };
  }

  /**
   * 从任意文本中提取「工作地点/工作地址/职位地址…」标签后的地点/详细地址。
   * 猎聘详情页把地址放在独立区块（正文提取不到），inline 评估必须显式补进 JD 文本，
   * 否则报告与地图都拿不到地点（与智联同口径）。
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
      const m = line.match(/(?:工作地点|工作地址|办公地点|办公地址|上班地址|职位地点|职位地址|岗位地址)\s*[:：]?\s*(.*)$/);
      if (!m) continue;
      const rawValue = String(m[1] ?? "").trim();
      let value = rawValue.replace(/^[\s:：·\-—–]+|[\s:：·\-—–]+$/g, "").replace(/\s+/g, " ").trim();
      if (!value && !rawValue && i + 1 < lines.length) {
        value = lines[i + 1].replace(/^[\s:：·\-—–]+|[\s:：·\-—–]+$/g, "").replace(/\s+/g, " ").trim();
      }
      if (!value || value.length < 2 || value.length > 80) continue;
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

  /** 从详情页 DOM / 解析后的文档读取工作地点（结构化区块优先，再退回详情区/整页文本）。 */
  function extractLocationFromRoot(root) {
    if (!root || typeof root.querySelector !== "function") return "";
    const textOf = (el) => (el ? String(el.innerText || el.textContent || "").trim() : "");
    const cardSelectors = [
      '[class*="job-address"]',
      '[class*="work-address"]',
      '[class*="job-location"]',
      '[class*="work-location"]',
      '[class*="address-card"]',
    ];
    for (const sel of cardSelectors) {
      const hit = extractWorkLocationFromText(textOf(root.querySelector(sel)));
      if (hit) return hit;
    }
    const detail = root.querySelector(
      '.job-apply-container, .job-intro-container, [class*="job-detail"], [class*="job-intro"]',
    );
    const fromDetail = detail ? extractWorkLocationFromText(textOf(detail)) : "";
    if (fromDetail) return fromDetail;
    const bodyText = textOf(root.body).slice(0, 20000);
    return bodyText ? extractWorkLocationFromText(bodyText) : "";
  }

  /**
   * 从详情页 DOM 提取 JD 文本。猎聘无 <h1>，标题在
   * .job-apply-container .name-box > span.name；薪资 span.salary；职位描述
   * section.job-intro-container dl.paragraph dd[data-selector="job-intro-content"]
   * （含岗位职责+任职要求全文）。返回 {title,text}，text 为空表示提取失败。
   */
  function extractDetailJd() {
    const titleEl = document.querySelector(
      '.job-apply-container .name-box span.name, .name-box span.name, [class*="name-box"] [class*="name"]',
    );
    const title = titleEl ? titleEl.innerText.trim() : "";
    const priceEl = document.querySelector("span.salary, [class*='salary']");
    const price = priceEl ? priceEl.innerText.trim() : "";
    const location = extractLocationFromRoot(typeof document === "undefined" ? null : document);
    // 描述区：data-selector 稳定锚点优先，其次宽选择器回退。
    let desc = "";
    const descHit = document.querySelector(
      'dd[data-selector="job-intro-content"], [data-selector="job-intro-content"], section.job-intro-container dl.paragraph dd',
    );
    if (descHit) {
      const t = descHit.innerText.trim();
      if (t.length > 80) desc = t;
    }
    if (!desc) {
      const anchors = ["职位描述", "岗位职责", "任职要求", "职位详情"];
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
    const parts = [title];
    if (price) parts.push(price);
    if (location) parts.push("工作地点：" + location);
    if (desc) parts.push(desc);
    const text = parts.join("\n").trim().slice(0, 12000);
    return { title, text };
  }

  // CTA 按钮文案黑名单——「继续聊」类元素曾被当作雇主名写入报告 1106（聊天按钮
  // 在文档序上先于真公司链接，被回退选择器列表首选命中）。命中即弃用该候选。
  const CTA_TEXTS = ["继续聊", "立即沟通", "打招呼", "投递", "立即应聘", "收藏", "分享", "关注", "举报"];

  /**
   * 纯函数候选挑选（node 单测直测）：按文档序接收 [{text, href}]，返回首个
   * 「像公司名」的候选。规则：跳过 javascript: href（聊天/操作按钮形态）；
   * 文本取首个非空行（公司块常带换行的行业/规模尾巴）、去「· 」前缀；
   * 空文本或命中 CTA 黑名单即弃。无合格候选返回 ""。
   */
  function pickPosterName(candidates) {
    for (const c of candidates || []) {
      const href = String((c && c.href) || "").trim();
      if (/^javascript:/i.test(href)) continue;
      let t = String((c && c.text) || "")
        .split("\n")
        .map((s) => s.trim())
        .find(Boolean) || "";
      t = t.replace(/^[·\s.]+\s*/, "").trim();
      if (!t) continue;
      if (CTA_TEXTS.some((cta) => t === cta || t.startsWith(cta))) continue;
      return t.slice(0, 40);
    }
    return "";
  }

  /**
   * 尽力提取发帖公司名。详情页公司块在 .recruiter-container a[href*="/company/"]，
   * 文本常带"· "前缀。取不到返回空串（快评跟随策略时退回不前缀）。
   *
   * 策略：先限在职位详情主区域内找，避免页面上推荐职位/侧边推荐等干扰区域的公司名
   * 被首选匹配；找不到再回退全局搜索。
   *
   * 回退链两处历史缺陷（实证 2026-10-07，报告 1106 公司名曾被提成「继续聊」）：
   *   • querySelector(选择器列表) 返回**文档序**首个命中而非选择器优先级——
   *     招聘者区块的 a.btn-chat（href="javascript:;"，文本「继续聊」）排在
   *     公司链接之前就会被选中；改 querySelectorAll + pickPosterName 逐候选校验；
   *   • `[class*="recruiter-container"] a` 会匹配招聘者块内任意 <a>（几乎必然是
   *     聊天按钮），从回退链移除——招聘块内真公司名仍被 `.recruiter-container
   *     a[href*="/company/"]` 覆盖。
   */
  function extractPosterName() {
    const collect = (root, sel) =>
      Array.from(root.querySelectorAll(sel)).map((el) => ({
        text: el.innerText || el.textContent || "",
        href: (el.getAttribute && el.getAttribute("href")) || "",
      }));
    // 职位详情主区域容器（class 随站点改版可能变化，取宽匹配）。
    const detailArea = document.querySelector(
      '.job-apply-container, [class*="job-apply"], [class*="job-detail"]'
    );
    if (detailArea) {
      const name = pickPosterName(
        collect(detailArea, '.recruiter-container a[href*="/company/"], a[href*="/company/"], [class*="company-name"]')
      );
      if (name) return name;
    }
    // 回退：全局逐候选校验（最后手段，仍拒绝按钮类元素）。
    return pickPosterName(
      collect(document, [
        '.recruiter-container a[href*="/company/"]',
        'a[href*="/company/"]',
        '[class*="company-name"]',
        '.company-info .name',
      ].join(","))
    );
  }

  // ---- 每卡操作区（快评 / 评估 + 状态胶囊）--------------------------------
  //
  // 形状、按钮与评估/快评的派发全在 core（三站共用一份），这里只给挂载点与素材：
  //   • 搜索页与「我的收藏」（c.liepin.com/job/record/favorite）的卡片容器同属
  //     jobCardPcContainer 一族，内容区都在 .jobDetailBox 里，操作行接在它末尾；
  //   • 列表卡没有现成 JD，需要按卡片锚点站内 fetch 详情页再解析（实证 2026-11-10：
  //     c.liepin.com 抓 www.liepin.com 详情页 200 / 171KB / 正文 403 字，不被 CORS 挡）。
  /** 卡片操作行挂载点。找不到内容区就不接管（core 退回悬浮徽章）。 */
  function cardActionMounts(card) {
    const host = card.querySelector(".jobDetailBox") || card.querySelector('[class*="jobDetailBox"]');
    return host ? { row: { parent: host, before: null } } : null;
  }

  /** 卡片上的公司名（收藏卡与搜索卡的公司块 class 都在漂，逐候选校验）。 */
  function cardCompany(card) {
    return pickPosterName(
      Array.from(
        card.querySelectorAll('[class*="company-name"], .item-company, [class*="company"] .name, a[href*="/company/"]'),
      ).map((el) => ({ text: el.innerText || el.textContent || "", href: (el.getAttribute && el.getAttribute("href")) || "" })),
    );
  }

  /**
   * 解析详情页 HTML → { title, text }。选择器与 extractDetailJd 同一套（标题在
   * .name-box span.name、正文在 dd[data-selector=job-intro-content]），只是数据源换成
   * 站内 fetch 回来的 HTML 文本。不足 80 字视为没抓到（登录墙/骨架页）。
   */
  function parseDetailHtml(html) {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    const pick = (sel) => {
      const el = doc.querySelector(sel);
      if (!el) return "";
      return (el.textContent || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    };
    const title = pick(".name-box span.name, [class*='name-box'] .name");
    const price = pick("span.salary, [class*='salary']");
    const location = extractLocationFromRoot(doc);
    const desc = pick('dd[data-selector="job-intro-content"], [data-selector="job-intro-content"]');
    const parts = [title];
    if (price) parts.push(price);
    if (location) parts.push("工作地点：" + location);
    if (desc.length >= 80) parts.push(desc);
    return { title, text: parts.filter(Boolean).join("\n").trim().slice(0, 12000) };
  }

  /** 站内抓详情页并解析出 JD；失败一律抛带原因的 Error（core 侧 toast）。 */
  async function fetchCardJd(url) {
    let res;
    try {
      res = await fetch(url, { credentials: "include" });
    } catch (err) {
      throw new Error(`详情页抓取失败：${err && err.message ? err.message : err}`);
    }
    if (!res.ok) throw new Error(`详情页抓取失败：HTTP ${res.status}`);
    const jd = parseDetailHtml(await res.text());
    if (jd.text.length < 80) throw new Error("详情页没返回职位描述（可能需要登录）");
    return jd;
  }

  // ---- 聊天窗口操作行挂钩（CO-69）----------------------------------------
  //
  // 任意页面右下角「我的沟通」弹窗 .im-ui-basic-chat-modal：内容在 React 渲染的
  // .im-ui-chat-container 里，第 1 个子 div 是头部（内含联系人行 + 职位信息块），
  // 其后是消息区、输入区；操作行插在头部职位信息块之后。职位 ID 在 React props
  // 的职位卡片消息 bizData 里（由 background 主世界读取），URL 规则：jobKind=1 →
  // /a/{id}.shtml；jobKind=2 → /job/19{id}.shtml；同职位有多种 URL 形态，候选键
  // 一并交 core 查评估地图。
  function liepinChatContainer() {
    if (typeof document === "undefined") return null;
    const modal = document.querySelector(".im-ui-basic-chat-modal");
    if (!modal) return null;
    return modal.querySelector(".im-ui-chat-container") || null;
  }

  function liepinChatHeader() {
    const container = liepinChatContainer();
    if (!container) return null;
    const kids = Array.prototype.filter.call(container.children, (el) => el.nodeType === 1);
    return kids.length ? kids[0] : null;
  }

  function isChatRowNode(el) {
    return !!(el && el.nodeType === 1 && typeof el.hasAttribute === "function" && el.hasAttribute("data-career-chat"));
  }

  function liepinChatHeaderSig() {
    const header = liepinChatHeader();
    if (!header) return "";
    // 操作行就挂在 header 里：签名必须跳过它，否则插入行会改变会话 key，
    // 触发「换 key → 拆行 → key 复原 → 再插入」的死循环。
    let text = "";
    for (const node of header.childNodes) {
      if (isChatRowNode(node)) continue;
      text += node.textContent || "";
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function chatMount() {
    const header = liepinChatHeader();
    if (!header) return null;
    const sections = Array.prototype.filter.call(
      header.children,
      (el) => el.nodeType === 1 && !isChatRowNode(el),
    );
    // 头部至少要有联系人行 + 职位信息块两段，否则 React 还没渲染完。
    if (sections.length < 2) return null;
    const jobBlock = sections[sections.length - 1];
    // 跳过上一次注入的操作行，避免把 before 指向行自身。
    let before = jobBlock.nextSibling;
    while (isChatRowNode(before)) before = before.nextSibling;
    return {
      parent: header,
      before,
      style: "margin-top:0;padding:0 16px 11px;box-sizing:border-box;",
    };
  }

  function chatKey() {
    return liepinChatHeaderSig();
  }

  /** 职位 ID + jobKind → 规范详情 URL（纯函数，node 单测直测）。 */
  function liepinChatUrl(jobId, jobKind) {
    const id = String(jobId == null ? "" : jobId).trim();
    if (!/^\d+$/.test(id)) return "";
    if (Number(jobKind) === 1) return `https://www.liepin.com/a/${id}.shtml`;
    return `https://www.liepin.com/job/19${id}.shtml`;
  }

  /** 同一职位的候选 URL 形态（查评估地图 / 任务快照时逐个试，派发仍用规范 URL）。 */
  function liepinChatCandidates(jobId, jobKind) {
    const id = String(jobId == null ? "" : jobId).trim();
    if (!/^\d+$/.test(id)) return [];
    const out = [];
    const push = (u) => {
      if (u && !out.includes(u)) out.push(u);
    };
    push(liepinChatUrl(id, jobKind));
    push(`https://www.liepin.com/a/${id}.shtml`);
    push(`https://www.liepin.com/job/19${id}.shtml`);
    push(`https://www.liepin.com/job/${id}.shtml`);
    return out;
  }

  function resolveChatJob(key) {
    return new Promise((resolve) => {
      if (!C || typeof C.sendMsg !== "function") {
        resolve(null);
        return;
      }
      C.sendMsg({ type: "liepin-chat-state", expect: key }, (res) => {
        if (!res || !res.ok || res.jobId == null) {
          resolve(null);
          return;
        }
        const url = liepinChatUrl(res.jobId, res.jobKind);
        if (!url) {
          resolve(null);
          return;
        }
        resolve({
          url,
          keys: liepinChatCandidates(res.jobId, res.jobKind),
          company: res.jobCompany || res.contactCompany || "",
          title: res.jobTitle || "",
        });
      });
    });
  }

  // ---- 消息列表行挂钩（「我的沟通」抽屉会话列表）-----------------------------
  //
  // 猎聘会话项本身没有职位字段：每行只能从 data-tlg-ext 的 to_imid 经 background
  // liepin-contact-jobs 串行预取 job-preview（请求头/串行队列/按 oppositeImId
  // 缓存都在 background）。数据返回前该行不显示动作、不预留空槽；预取失败保持
  // 原样、不显示无效按钮。抽屉与聊天弹窗并存时互不干扰：动作只挂进带消息容器
  // 的会话项，找不到 .im-ui-contact-item-message 的行直接跳过。
  const LP_MSG_LIST_SELECTOR = ".im-ui-contact-list-item";
  const LP_MSG_BODY_SELECTOR = ".im-ui-contact-item-message";
  const LP_MSG_RESOLVED_TTL_MS = 30 * 60 * 1000;
  const lpMsgJobCache = new Map(); // toImId → { at, res }

  function lpNormText(v) {
    return String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  }

  /** 取文本但跳过扩展注入的动作区（否则胶囊文字会混进行身份，造成 key 漂移）。 */
  function lpMsgTextExcludingAction(el) {
    if (!el) return "";
    let out = "";
    for (const node of el.childNodes) {
      if (node.nodeType === 3) out += node.textContent || "";
      else if (node.nodeType === 1) {
        if (node.hasAttribute && node.hasAttribute("data-career-msg")) continue;
        out += lpMsgTextExcludingAction(node);
      }
    }
    return out;
  }

  /** 从 data-tlg-ext JSON 里递归找 to_imid（纯函数，node 单测直测）。 */
  function findToImId(value, depth) {
    if (!value || typeof value !== "object" || depth > 4) return "";
    for (const key of Object.keys(value)) {
      if (/^(to_?imid|toImId|oppositeImId)$/i.test(key)) {
        const v = value[key];
        if (v != null && String(v).trim()) return String(v).trim();
      }
    }
    for (const key of Object.keys(value)) {
      const v = value[key];
      if (v && typeof v === "object") {
        const hit = findToImId(v, depth + 1);
        if (hit) return hit;
      }
    }
    return "";
  }

  function parseTlgExtId(raw) {
    const s = typeof raw === "string" ? raw.trim() : "";
    if (!s) return "";
    const parse = (text) => {
      try {
        return findToImId(JSON.parse(text), 0);
      } catch {
        return "";
      }
    };
    const direct = parse(s);
    if (direct) return direct;
    // 真实页面的 data-tlg-ext 是 URL 编码后的 JSON（encodeURIComponent），
    // 例如 %7B%22to_imid%22%3A%22...%22%7D；直接 JSON.parse 会整页落空。
    if (!/%[0-9a-fA-F]{2}/.test(s)) return "";
    try {
      return parse(decodeURIComponent(s));
    } catch {
      return "";
    }
  }

  function lpRowToImId(row) {
    if (!row) return "";
    const read = (el) => parseTlgExtId(el && el.getAttribute ? el.getAttribute("data-tlg-ext") : "");
    let id = read(row);
    if (!id) id = read(row.querySelector("[data-tlg-ext]"));
    return id;
  }

  function lpMsgBody(row) {
    return row && typeof row.querySelector === "function" ? row.querySelector(LP_MSG_BODY_SELECTOR) : null;
  }

  /** 行身份 key：有 to_imid 就用它（同联系人跨重排稳定），否则退到下标 + 文本。 */
  function msgListRowKey(row) {
    if (!row) return "";
    const toImId = lpRowToImId(row);
    if (toImId) return JSON.stringify({ toImId });
    if (typeof document === "undefined") return "";
    const all = Array.from(document.querySelectorAll(LP_MSG_LIST_SELECTOR));
    const index = all.indexOf(row);
    if (index < 0) return "";
    const text = lpNormText(lpMsgTextExcludingAction(row)).slice(0, 80);
    return JSON.stringify({ index, text });
  }

  function msgListMount(row) {
    const body = lpMsgBody(row);
    if (!body) return null;
    return { parent: body, before: null };
  }

  function prepareMsgListRow(row) {
    const body = lpMsgBody(row);
    if (!body) return;
    if (body.dataset.careerMsgHost !== "1") {
      if (typeof getComputedStyle === "function" && getComputedStyle(body).display !== "flex") {
        body.style.display = "flex";
        body.style.alignItems = "center";
      }
      if (body.style.minWidth !== "0") body.style.minWidth = "0";
      body.dataset.careerMsgHost = "1";
    }
    let textEl = null;
    for (const child of body.children) {
      if (child.hasAttribute && child.hasAttribute("data-career-msg")) continue;
      if (lpNormText(lpMsgTextExcludingAction(child))) {
        textEl = child;
        break;
      }
    }
    if (textEl && textEl.dataset && textEl.dataset.careerMsgText !== "1") {
      if (textEl.style.flex !== "1 1 auto") textEl.style.flex = "1 1 auto";
      if (textEl.style.minWidth !== "0") textEl.style.minWidth = "0";
      if (textEl.style.overflow !== "hidden") textEl.style.overflow = "hidden";
      if (textEl.style.textOverflow !== "ellipsis") textEl.style.textOverflow = "ellipsis";
      if (textEl.style.whiteSpace !== "nowrap") textEl.style.whiteSpace = "nowrap";
      textEl.dataset.careerMsgText = "1";
    }
  }

  function resolveMsgListJob(key) {
    let parsed = null;
    try {
      parsed = typeof key === "string" ? JSON.parse(key) : key;
    } catch {
      parsed = null;
    }
    const toImId = parsed && parsed.toImId ? String(parsed.toImId).trim() : "";
    if (!toImId) return null;
    const cached = lpMsgJobCache.get(toImId);
    if (cached && Date.now() - cached.at < LP_MSG_RESOLVED_TTL_MS) return cached.res;
    if (!C || typeof C.sendMsg !== "function") return null;
    return new Promise((resolve) => {
      C.sendMsg({ type: "liepin-contact-jobs", oppositeImId: toImId }, (res) => {
        const job = res && res.ok ? res.job : null;
        let out = null;
        if (job && job.jobId != null) {
          const url = liepinChatUrl(job.jobId, job.jobKind);
          if (url) {
            out = {
              url,
              keys: liepinChatCandidates(job.jobId, job.jobKind),
              company: job.jobCompany || "",
              title: job.jobTitle || "",
            };
          }
        }
        if (out) lpMsgJobCache.set(toImId, { at: Date.now(), res: out });
        resolve(out);
      });
    });
  }

  /** 猎聘 job-preview 若带职位状态：优先识别；识别不到返回 null 走详情页兜底。 */
  function liepinOfflineFromJob(job) {
    if (!job || typeof job !== "object") return null;
    const text = [job.jobStatusDesc, job.positionStatusDesc, job.jobStateDesc]
      .filter((v) => v != null && v !== "")
      .join(" ");
    if (text) {
      if (/下线|关闭|暂停|停止招聘|失效|过期/.test(text)) return true;
      if (/在线|招聘中|发布中|正常/.test(text)) return false;
    }
    if (job.offline === true || job.isOffline === true || job.jobOffline === true) return true;
    if (job.offline === false || job.isOffline === false || job.jobOffline === false) return false;
    if (job.jobLimit != null && job.jobLimit !== "") {
      if (Number(job.jobLimit) === 1) return true;
      if (Number(job.jobLimit) === 0) return false;
    }
    for (const k of ["jobStatus", "positionStatus", "jobState"]) {
      const raw = job[k];
      if (raw == null || raw === "") continue;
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
    const toImId = parsed && parsed.toImId ? String(parsed.toImId).trim() : "";
    if (toImId && C && typeof C.sendMsg === "function") {
      const job = await new Promise((resolve) => {
        C.sendMsg({ type: "liepin-contact-jobs", oppositeImId: toImId }, (r) => {
          resolve(r && r.ok ? r.job : null);
        });
      });
      const hint = liepinOfflineFromJob(job);
      if (hint != null) return hint;
    }
    return checkJobOfflineByUrl(res && res.url);
  }

  // ---- 我的投递（c.liepin.com/job/record/apply）：真实投递日期 --------------
  // 卡片 li 内含 jobCardPcContainer；右栏 status-box 里有当前状态标题
  // （[class*="title--"]）和时间（[class*="date--"]，如 2026-12-29 14:12）。
  // 只有状态正好是「已投递」时这个时间才是投递时间；「已查看 / 反馈超时」
  // 等状态显示的是当前状态时刻，绝不能拿来当投递日。
  function appliedRecordFromCard(card) {
    if (!card) return null;
    const container = typeof card.matches === "function" && card.matches('[class*="jobCardPcContainer"]')
      ? card
      : (typeof card.querySelector === "function" ? card.querySelector('[class*="jobCardPcContainer"]') : null);
    if (!container) return null;
    const statusBox = (typeof card.querySelector === "function" ? card.querySelector('[class*="status-box"]') : null) || card;
    const statusEl = statusBox.querySelector ? statusBox.querySelector('[class*="title--"]') : null;
    const status = statusEl ? String(statusEl.textContent || "").replace(/\s+/g, "") : "";
    if (status !== "已投递") return null;
    const dateEl = statusBox.querySelector ? statusBox.querySelector('[class*="date--"]') : null;
    const m = /(\d{4}-\d{2}-\d{2})/.exec(String(dateEl ? dateEl.textContent || "" : "").trim());
    if (!m) return null;
    const anchor = card.querySelector ? card.querySelector('a[href*="liepin.com/job/"], a[href*="liepin.com/a/"]') : null;
    const href = anchor && anchor.getAttribute ? anchor.getAttribute("href") : "";
    if (!href) return null;
    let url;
    try {
      const u = new URL(href, "https://www.liepin.com");
      u.search = "";
      u.hash = "";
      url = u.toString();
    } catch {
      return null;
    }
    return { url, date: m[1] };
  }

  function collectAppliedDates(root) {
    const scope = root || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function") return [];
    const out = [];
    for (const card of scope.querySelectorAll('li[class*="item--"]')) {
      const rec = appliedRecordFromCard(card);
      if (rec) out.push(rec);
    }
    return out;
  }

  function msgListBulkMount() {
    if (typeof document === "undefined") return null;
    const row = document.querySelector(LP_MSG_LIST_SELECTOR);
    if (!row || !row.parentNode) return null;
    const list = row.parentNode;
    if (list.parentNode) return { parent: list.parentNode, before: list };
    return { parent: list, before: row };
  }

  const LIEPIN_SITE = {
    hostMatch: /(^|\.)liepin\.com$/i,
    source: "liepin",
    cardSelector: CARD_SELECTOR,
    linkSelector: LINK_SELECTOR,
    // 猎聘反爬/跟踪参数：每次请求变化，去重键 strip 后仅留 job/{id}.shtml。
    // skId/fkId/ckId 等价 BOSS 的 securityId。
    extraTrackingParams: [
      /^pgRef$/i, /^d_sfrom$/i, /^d_ckId$/i, /^d_curPage$/i, /^d_pageSize$/i,
      /^d_headId$/i, /^d_posi$/i, /^skId$/i, /^fkId$/i, /^ckId$/i,
      /^sfrom$/i, /^curPage$/i, /^pageSize$/i, /^index$/i,
    ],
    // 猎聘搜索页是分页型平台：扫全量靠点「下一页」而非滚动。core scan mode 见
    // isPageMode=true 即走 DOM 翻页驱动（findNextPageBtn → click → MutationObserver
    // 采新卡），不再滚动步进；无下一页控件 = 末页，配合静默阈值收尾。
    isPageMode: true,
    findNextPageBtn,
    // 我的投递页（已投递状态卡）真实投递日期
    cardAppliedDate: (card) => {
      const rec = appliedRecordFromCard(card);
      return rec ? rec.date : null;
    },
    collectAppliedDates,
    appliedSyncMount: () => {
      if (typeof document === "undefined") return null;
      for (const card of document.querySelectorAll('li[class*="item--"]')) {
        if (!card.querySelector('[class*="jobCardPcContainer"]')) continue;
        const parent = card.parentElement;
        if (parent) return { parent, before: card };
      }
      return null;
    },
    // 猎聘无列表右栏面板，不提供 ids/ensureRightPaneButton/extractListPaneJd/
    // currentActiveUrl —— core 以 typeof 守卫，缺失即跳过。
    // evaluateInlineJd: 详情页完整评估带 DOM 提取的 JD 全文+雇主名,绕开服务端
    // 抓取(猎聘搜索页需登录、详情页游客可读但裸抓不可靠)。
    evaluateInlineJd: true,
    isDetailPath,
    cardIsList,
    cardUrl,
    cardMeta,
    extractDetailJd,
    extractPosterName,
    // 每卡操作区（快评 / 评估 + 状态胶囊）的挂载点与素材来源。
    cardActionMounts,
    cardCompany,
    fetchCardJd,
    // 聊天窗口操作行（CO-69）：弹窗挂载点 / 会话签名 / 职位 URL（主世界读 React props）。
    chatMount,
    chatKey,
    resolveChatJob,
    // 消息列表行操作区（「我的沟通」抽屉）：挂载点 / 行身份 / 按 to_imid 预取职位。
    msgListSelector: LP_MSG_LIST_SELECTOR,
    msgListRowKey,
    msgListMount,
    prepareMsgListRow,
    msgListBulkMount,
    msgFocusColor: "#ff6a00",
    resolveMsgListJob,
    checkMsgJobOffline,
  };

  // 浏览器环境: 交给 core 启动站点注入; 非浏览器(node 单元测试)只导出纯函数,
  // 不引用 window/document/location。
  if (typeof window === "undefined" || !window.__careerExtCore) {
    if (typeof module !== "undefined" && module.exports) {
      module.exports = {
        LIEPIN_SITE, isDetailPath, cardIsList, cardUrl, cardMeta, extractDetailJd, extractPosterName, parseDetailHtml,
        collectAppliedDates, appliedRecordFromCard,
        extractWorkLocationFromText, extractLocationFromRoot,
        findNextPageBtn, extractSalaryFromCardText, pickPosterName, liepinChatUrl, liepinChatCandidates,
        findToImId, parseTlgExtId, msgListRowKey, liepinOfflineFromJob,
      };
    }
    return;
  }
  C = window.__careerExtCore;
  C.init(LIEPIN_SITE);
})();
