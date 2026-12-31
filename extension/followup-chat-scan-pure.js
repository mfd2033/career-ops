// followup-chat-scan-pure.js —— 批量检查聊天记录：把页面抓到的原始会话整理成统一口径（纯函数，可单测）。
//
// BOSS 聊天页左侧列表只渲染首屏几十条会话，而 window.chatStore.friendInfos 里是账号全部会话
// （含 encryptJobId、lastText、lastTS、lastIsSelf）。批量检查如果只看 DOM 行，排在后面的会话
// （早就跟进过、后来没有新消息的）全都读不到，会被当成「无新情况」。
// 这里优先用 chatStore 全量会话：lastIsSelf 是平台给的「最后一条是不是自己发的」，
// 比 DOM 里靠 .message-status 样式猜方向可靠；DOM 行只用来补充 chatStore 里没有的会话。
//
// 挂载方式：background service worker 里 importScripts 后用 self.__careerOpsFollowupChatScanPure，
// node 单测直接 import（module.exports）。

(function () {
  "use strict";

  function normText(v) {
    return v == null ? "" : String(v).replace(/\s+/g, " ").trim();
  }

  /** 毫秒时间戳 → 本地日期 YYYY-MM-DD；无效/空返回空串，不猜。 */
  function isoDateFromTs(ts) {
    if (ts == null || ts === "") return "";
    const ms = Number(ts);
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function dirFromSelf(lastIsSelf) {
    if (lastIsSelf === true) return "me";
    if (lastIsSelf === false) return "other";
    return "";
  }

  /**
   * BOSS 聊天页扫描结果 → 统一会话行数组（extScanBoss 返回 { store, sessions }）。
   *   store    window.chatStore.friendInfos 全量会话（主数据源，只取带职位编号的）
   *   sessions 可见 DOM 列表行（只作兜底：store 没有同职位会话时补进来，或补缺失字段）
   * @returns {{ platform:"boss", jobId, hrId, hrName, company, lastText, lastDate, dir }[]}
   */
  function buildBossSessions(payload) {
    const src = payload && typeof payload === "object" ? payload : {};
    const store = Array.isArray(src.store) ? src.store : [];
    const rows = Array.isArray(src.sessions) ? src.sessions : [];

    const domByJob = new Map();
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const jobId = normText(r.jobId).toLowerCase();
      if (jobId && !domByJob.has(jobId)) domByJob.set(jobId, r);
    }

    const out = [];
    const seen = new Set();
    for (const s of store) {
      if (!s || typeof s !== "object") continue;
      const jobId = normText(s.jobId);
      if (!jobId) continue; // 没有职位编号的会话对不回 tracker，不占扫描结果
      const key = jobId.toLowerCase() + "|" + normText(s.hrId).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const dom = domByJob.get(jobId.toLowerCase()) || null;
      const lastText = normText(s.lastText) || normText(dom && dom.lastText);
      let dir = dirFromSelf(s.lastIsSelf);
      if (!dir && dom) dir = normText(dom.dir) === "me" || normText(dom.dir) === "other" ? normText(dom.dir) : "";
      const lastDate = isoDateFromTs(s.lastTS) || normText(dom && dom.lastDate);
      out.push({
        platform: "boss",
        jobId,
        hrId: normText(s.hrId) || normText(dom && dom.hrId),
        hrName: normText(s.hrName) || normText(dom && dom.hrName),
        company: normText(s.company) || normText(dom && dom.company),
        lastText,
        lastDate,
        dir: lastText ? dir : "",
        rejected: s.rejected === true || (dom && dom.rejected === true),
        offline: s.offline === true || (dom && dom.offline === true),
      });
    }

    // store 里没有的会话才用 DOM 行补（同职位以 store 为准，避免 DOM 靠样式猜错方向）
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const jobId = normText(r.jobId);
      if (jobId && out.some((s) => s.jobId.toLowerCase() === jobId.toLowerCase())) continue;
      const lastText = normText(r.lastText);
      const dir = normText(r.dir);
      out.push({
        platform: "boss",
        jobId,
        hrId: normText(r.hrId),
        hrName: normText(r.hrName),
        company: normText(r.company),
        lastText,
        lastDate: normText(r.lastDate),
        dir: lastText && (dir === "me" || dir === "other") ? dir : "",
      });
    }
    return out;
  }

  const api = { buildBossSessions, isoDateFromTs };

  if (typeof self !== "undefined" && self && !self.__careerOpsFollowupChatScanPure) {
    self.__careerOpsFollowupChatScanPure = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
