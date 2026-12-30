// 「聊天跳转」前端纯口径：职位 URL → 平台 id + 入口形态（打开聊天 / 扫码）。
//
// 四家平台里三家能直接在浏览器里打开该职位的聊天窗口（扩展点「立即沟通 / 继续沟通」），
// 前程无忧聊天只在手机 App 上，web 侧只能给二维码。域名识别复用 source-label.mjs
// 的 sourcePlatform（同一份平台表，不手写第二份 host 列表）。

import { sourcePlatform } from "./source-label.mjs";

/** 平台 id → 入口形态。open = 交给扩展打开该职位聊天窗口；qr = 弹二维码。 */
export const CHAT_ENTRY_MODES = {
  boss: "open",
  liepin: "open",
  zhaopin: "open",
  "51job": "qr",
};

/** 有聊天入口的四家平台 id（与 CHAT_ENTRY_MODES 同键，测试按这份表遍历）。 */
export const CHAT_SITES = Object.keys(CHAT_ENTRY_MODES);

/** 只认 http(s) 绝对地址：sourcePlatform 只解析 hostname，不校验协议。 */
function isHttpUrl(url) {
  if (typeof url !== "string" || !url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * 解析一行的聊天跳转入口。
 *
 * @param {string | null | undefined} url 职位链接（tracker 报告头里的 postingUrl）
 * @returns {{ id: string, mode: "open" | "qr" } | null}
 *   四家招聘平台之一；没有链接、非法地址或其它来源（ATS / 官网 / 拉勾…）返回 null
 */
export function chatJumpForUrl(url) {
  if (!isHttpUrl(url)) return null;
  const platform = sourcePlatform(url);
  if (!platform || !CHAT_ENTRY_MODES[platform]) return null;
  return { id: platform, mode: CHAT_ENTRY_MODES[platform] };
}

/** 从前程无忧职位链接里取职位编号：路径 `/all/<id>.html` 或查询参数 `jobId=<id>`。 */
function fiftyOneJobId(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const fromQuery = parsed.searchParams.get("jobId") || parsed.searchParams.get("jobid");
  if (fromQuery && /^\d+$/.test(fromQuery)) return fromQuery;
  const fromPath = parsed.pathname.match(/\/(\d{5,})\.html?$/i);
  return fromPath ? fromPath[1] : null;
}

/**
 * 前程无忧扫码聊天的官方深链（就是 51job 自己「来 App 与 HR 沟通」二维码的内容）。
 * 见 we.51job.com 职位页 HrCommunicate：不允许微信聊时二维码编码 `hrInfo.jobScheme`，
 * 由 cupid.51job.com/open/noauth/hr/card 返回：
 *   https://app.51job.com/?c=pc_myjobhr_app&deeplink=qiancheng%3A%2F%2Fhome%2Fshow_job_info%3Fjobid%3D<jobId>
 * 用微信扫一扫打开后会拉起 51job App 到该职位；普通职位网页链接不被认可（扫了报「二维码错误」），
 * 51job App 自带的扫一扫也只认自家深链。
 *
 * @param {string} url 职位链接
 * @returns {string} 二维码内容；取不到职位编号时退回职位链接本身
 */
export function chatQrContentForUrl(url) {
  const jump = chatJumpForUrl(url);
  if (!jump || jump.mode !== "qr") return "";
  const jobId = fiftyOneJobId(url);
  if (!jobId) return url;
  const deeplink = `qiancheng://home/show_job_info?jobid=${jobId}`;
  return `https://app.51job.com/?c=pc_myjobhr_app&deeplink=${encodeURIComponent(deeplink)}`;
}
