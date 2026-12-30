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
