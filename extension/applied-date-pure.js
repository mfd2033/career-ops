// applied-date-pure.js — 纯逻辑层（无 DOM / 无 chrome），node 单测可直接 require。
// 招聘站投递记录页的日期归一 + BOSS 会话首条消息的时间文本 → YYYY-MM-DD。
(function () {
  "use strict";

  const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

  /** 是否为真实存在的日历日 YYYY-MM-DD。 */
  function isISODate(value) {
    const m = ISO_RE.exec(String(value == null ? "" : value).trim());
    if (!m) return false;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1) return false;
    const dt = new Date(0);
    dt.setUTCFullYear(y, mo - 1, d);
    dt.setUTCHours(0, 0, 0, 0);
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function fmt(dateObj) {
    return `${dateObj.getFullYear()}-${pad2(dateObj.getMonth() + 1)}-${pad2(dateObj.getDate())}`;
  }

  /** 文本里第一个 YYYY-MM-DD（真实日历日），否则 null。 */
  function extractISODate(raw) {
    const s = String(raw == null ? "" : raw);
    const m = /(\d{4}-\d{2}-\d{2})/.exec(s);
    return m && isISODate(m[1]) ? m[1] : null;
  }

  /**
   * BOSS 聊天记录里消息时间的字符串 → 投递日（首次沟通日）。
   *
   * BOSS 的时间文本按新旧程度变体很多：
   *   "2026-12-07 12:54" / "2026-12-07"
   *   "12-07 12:54" / "12-07"   （无年份：先按当年，若落在未来则回退上一年）
   *   "今天 12:54" / "昨天 12:54" / "前天 12:54"
   *   "星期一 12:54" / "周一"     （最近一次该星期几，不含未来）
   *   "12:54" / "刚刚"            （今天）
   *   "12月7日 12:54"
   *
   * @param {string} raw
   * @param {Date} [now]
   * @returns {string|null} YYYY-MM-DD
   */
  function parseBossTime(raw, now) {
    const text = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
    if (!text) return null;
    const today = now instanceof Date ? now : new Date();
    const y = today.getFullYear();

    const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
    if (iso) {
      const cand = `${iso[1]}-${iso[2]}-${iso[3]}`;
      return isISODate(cand) ? cand : null;
    }

    const monthDay = /^(\d{1,2})-(\d{1,2})(?:\s|$)/.exec(text);
    if (monthDay) {
      const mo = Number(monthDay[1]), d = Number(monthDay[2]);
      let cand = `${y}-${pad2(mo)}-${pad2(d)}`;
      if (!isISODate(cand)) return null;
      // 无年份：12-30 在 1 月看属于上一年；用 UTC 安全比较日期字符串
      const todayIso = fmt(today);
      if (cand > todayIso) cand = `${y - 1}-${pad2(mo)}-${pad2(d)}`;
      return isISODate(cand) ? cand : null;
    }

    const cnMonthDay = /^(\d{1,2})月(\d{1,2})日/.exec(text);
    if (cnMonthDay) {
      const mo = Number(cnMonthDay[1]), d = Number(cnMonthDay[2]);
      let cand = `${y}-${pad2(mo)}-${pad2(d)}`;
      if (!isISODate(cand)) return null;
      if (cand > fmt(today)) cand = `${y - 1}-${pad2(mo)}-${pad2(d)}`;
      return isISODate(cand) ? cand : null;
    }

    // 相对日
    const dayMs = 24 * 3600 * 1000;
    if (/^前天/.test(text)) return fmt(new Date(today.getTime() - 2 * dayMs));
    if (/^昨天/.test(text)) return fmt(new Date(today.getTime() - dayMs));
    if (/^(今天|刚刚|\d{1,2}:\d{2})/.test(text)) return fmt(today);

    // 星期几：最近一次（含今天）
    const wd = /^(?:星期|周)([一二三四五六日天])/.exec(text);
    if (wd) {
      const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
      const target = map[wd[1]];
      const cur = today.getDay();
      const diff = (cur - target + 7) % 7;
      return fmt(new Date(today.getTime() - diff * dayMs));
    }

    return null;
  }

  /**
   * 从 BOSS 会话消息时间文本序列里取首次沟通日（最小日期）。
   * 聊天记录按时间升序渲染，取首个可解析的即可；这里取最小日期以抗乱序。
   *
   * @param {string[]} texts
   * @param {Date} [now]
   * @returns {string|null}
   */
  function earliestBossDate(texts, now) {
    let best = null;
    for (const text of texts || []) {
      const date = parseBossTime(text, now);
      if (date && (!best || date < best)) best = date;
    }
    return best;
  }

  const exported = { isISODate, extractISODate, parseBossTime, earliestBossDate };
  if (typeof window !== "undefined") window.__careerAppliedDatePure = exported;
  if (typeof module !== "undefined" && module.exports) module.exports = exported;
})();
