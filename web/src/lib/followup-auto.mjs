// 「自动跟进」的前端纯口径：三站表、话术压行、占位符枚举、备注模板。
//
// 与 extension/followup-send-pure.js 是同一份事实的两侧实现——内容脚本不能 import
// ES 模块，扩展又不能依赖 web 源码，只能各存一份。漂移由单测守：
// web/tests/lib/auto-followup.test.mjs 直接 require 扩展的纯模块，比对三站表与
// 压行结果，任一侧改了忘了另一侧就会红。
//
// 拆成 .mjs 是为了让 node --test 直接读（与 followup-channel.mjs 同口径）。

/** 能走自动发送的三站；host 后缀匹配，label 进备注与话术预览。 */
export const AUTO_SEND_SITES = [
  { id: "boss", label: "BOSS直聘", host: "zhipin.com" },
  { id: "liepin", label: "猎聘", host: "liepin.com" },
  { id: "zhaopin", label: "智联招聘", host: "zhaopin.com" },
];

/**
 * 暂时排除在「自动跟进」之外的平台：前程无忧没有 web 端聊天入口（聊天只在
 * 手机 App 上），职位页打不开聊天框，自动发送无从谈起。命中时三处入口（跟进页
 * 行内 ⚡、今日待跟进卡片、报告页）一律不渲染；跟进仍走「记录跟进」里的
 * 生成话术 + 打开职位，在手机 App 上手动发。
 */
export const AUTO_SEND_EXCLUDED_SITES = [{ id: "51job", label: "前程无忧", host: "51job.com" }];

function hostMatchesSite(host, site) {
  return host === site.host || host.endsWith(`.${site.host}`);
}

/** URL 的 host（小写）；非 http(s) 或解析失败返回 null，与「打开职位」的可点条件同一口径。 */
function httpHost(url) {
  if (typeof url !== "string" || !url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return parsed.hostname.toLowerCase();
}

/**
 * URL → 三站之一；其余站点（企业官网等）返回 null，调用方回落「复制话术 + 打开职位」。
 */
export function autoSiteForUrl(url) {
  const host = httpHost(url);
  if (!host) return null;
  for (const site of AUTO_SEND_SITES) {
    if (hostMatchesSite(host, site)) return site;
  }
  return null;
}

/** 该 URL 是否属于暂时不进「自动跟进入口」的平台（51job）。 */
export function isAutoFollowupExcluded(url) {
  const host = httpHost(url);
  if (!host) return false;
  return AUTO_SEND_EXCLUDED_SITES.some((site) => hostMatchesSite(host, site));
}

/**
 * 聊天框里回车=发送，所以多行话术压成一行再发。规则必须与扩展侧 joinMessage
 * 逐字一致（单测比对），否则「确认的文本」和「发出的文本」就不是同一句。
 */
export function toSingleLine(text) {
  return String(text == null ? "" : text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\u3000]+/g, " ").trim())
    .filter(Boolean)
    .join(" ");
}

/** 还没替换掉的 `{占位符}`（去重、保序）；UI 用一行提示列出来。 */
export function placeholderTokens(text) {
  const out = [];
  const re = /\{[^{}]+\}/g;
  let m;
  while ((m = re.exec(String(text == null ? "" : text))) !== null) {
    if (!out.includes(m[0])) out.push(m[0]);
  }
  return out;
}
