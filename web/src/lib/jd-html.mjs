// jd-html.mjs — 从扩展 background 代抓回来的职位详情 HTML 里提取 JD 正文。
//
// 扩展路径的职责模糊匹配在页面侧做：页面经 web-bridge 向 background 要
// `fetch-detail-html`（SW fetch / 51job 后台标签页），拿到的 HTML 已剥掉
// script/style；这里用浏览器自带的 DOMParser 按各站正文选择器取职位描述，
// 取不到再退回通用容器/正文（门槛更高，避免把登录墙/导航当 JD）。
// 选择器与 extension/site-*.js 的 parseDetailHtml 同源；读不到正文返回 ""，
// 调用方据此把该岗位标为「未匹配」，绝不当作命中。

const JD_SELECTORS = {
  zhipin: [".job-sec-text", ".job-detail-section .text", "[class*='job-sec'] .text"],
  liepin: ['dd[data-selector="job-intro-content"]', '[data-selector="job-intro-content"]'],
  zhaopin: ["div.describtion-card", "[class*='describtion-card']", "[class*='job-description']"],
  "51job": [".job-detail .bmsg.job_msg", ".job-detail"],
};

const FALLBACK_SELECTORS = [
  "[class*='job-detail']",
  "[class*='jobDetail']",
  "[class*='job-intro']",
  "[class*='jobIntro']",
  "main",
  "article",
];

/** 与 extension parseDetailHtml 同口径的文本清理（压空白、去多余空行）。 */
function cleanNodeText(el) {
  return String(el?.textContent || "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 从详情页 HTML 取职位描述正文；读不到返回空串（调用方按「未匹配」处理）。
 * 需要浏览器环境（DOMParser）；Node 侧无 DOM 时返回 ""。
 * @param {string} html
 * @param {string} source 平台 id（"zhipin"/"liepin"/"zhaopin"/"51job"，也接受 "browser-zhipin"）
 * @returns {string}
 */
export function extractJdTextFromHtml(html, source) {
  const raw = String(html ?? "");
  if (!raw.trim()) return "";
  if (typeof DOMParser === "undefined") return "";
  let doc;
  try {
    doc = new DOMParser().parseFromString(raw, "text/html");
  } catch {
    return "";
  }
  if (!doc || typeof doc.querySelector !== "function") return "";
  const board = String(source ?? "").replace(/^browser-/, "");
  const selectors = Array.isArray(JD_SELECTORS[board]) ? JD_SELECTORS[board] : [];
  for (const sel of selectors) {
    const text = cleanNodeText(doc.querySelector(sel));
    if (text.length >= 10) return text.slice(0, 12000);
  }
  // 站点选择器没命中（改版/未知平台）：通用容器兜底要求更长正文，避免误抓登录墙。
  for (const sel of FALLBACK_SELECTORS) {
    const text = cleanNodeText(doc.querySelector(sel));
    if (text.length >= 80) return text.slice(0, 12000);
  }
  const bodyText = String(doc.body?.textContent || "").replace(/\s+/g, " ").trim();
  return bodyText.length >= 200 ? bodyText.slice(0, 12000) : "";
}
