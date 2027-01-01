// apply-bulk-pure.js — 投递记录页「全部评估（自动翻页）」纯逻辑层。
// 无 DOM / 无 chrome：状态序列化、空闲提示、进度栏视图与收尾汇总文案，node 单测直测。
(function () {
  "use strict";

  // 翻页靠 sessionStorage 续跑；超过 30 分钟视为上次中断的陈旧状态。
  const APPLY_BULK_TTL_MS = 30 * 60 * 1000;

  function nonNegInt(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  function newCounts() {
    return { eval: 0, skipEvaluated: 0, skipInFlight: 0, fail: 0 };
  }

  function cleanCounts(raw) {
    const c = raw && typeof raw === "object" ? raw : {};
    return {
      eval: nonNegInt(c.eval),
      skipEvaluated: nonNegInt(c.skipEvaluated),
      skipInFlight: nonNegInt(c.skipInFlight),
      fail: nonNegInt(c.fail),
    };
  }

  /** 批量菜单选出的工具列表（{cliId, model?, accountId?}），非法项直接丢弃。 */
  function cleanPicks(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const p of raw) {
      if (!p || typeof p !== "object") continue;
      const cliId = typeof p.cliId === "string" ? p.cliId.trim() : "";
      if (!cliId) continue;
      const pick = { cliId };
      if (typeof p.model === "string" && p.model.trim()) pick.model = p.model.trim();
      if (typeof p.accountId === "string" && p.accountId.trim()) pick.accountId = p.accountId.trim();
      out.push(pick);
    }
    return out;
  }

  /** 解码 sessionStorage 里的运行态；无效 / 未激活 / 过期 / 时间倒挂返回 null。 */
  function parseApplyRun(raw, now) {
    let data = raw;
    if (typeof raw === "string") {
      try {
        data = JSON.parse(raw);
      } catch {
        return null;
      }
    }
    if (!data || typeof data !== "object" || data.active !== true) return null;
    const startedAt = Number(data.startedAt);
    if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
    const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    if (current - startedAt > APPLY_BULK_TTL_MS || startedAt - current > 5 * 60 * 1000) return null;
    const seen = [];
    const seenSet = new Set();
    for (const u of Array.isArray(data.seenUrls) ? data.seenUrls : []) {
      const s = typeof u === "string" ? u : "";
      if (!s || seenSet.has(s)) continue;
      seenSet.add(s);
      seen.push(s);
    }
    return {
      active: true,
      startedAt,
      picks: cleanPicks(data.picks),
      counts: cleanCounts(data.counts),
      seenUrls: seen,
    };
  }

  function serializeApplyRun(run) {
    if (!run || typeof run !== "object") return "";
    return JSON.stringify({
      active: run.active !== false,
      startedAt: Number(run.startedAt) || Date.now(),
      picks: cleanPicks(run.picks),
      counts: cleanCounts(run.counts),
      seenUrls: Array.from(new Set(Array.isArray(run.seenUrls) ? run.seenUrls : [])),
    });
  }

  function skippedCount(counts) {
    const c = cleanCounts(counts);
    return c.skipEvaluated + c.skipInFlight;
  }

  /** 空闲提示文案（列表上方左侧）：共 N 页 · 本页待评估 M 个 / 本页已全部评估。 */
  function applyIdleHint(page, totalPages, pending) {
    const total = Math.max(1, Math.trunc(Number(totalPages)) || 1);
    const p = Math.max(0, Math.trunc(Number(pending)) || 0);
    return "共 " + total + " 页 · " + (p > 0 ? "本页待评估 " + p + " 个" : "本页已全部评估");
  }

  /**
   * 「全部评估」栏视图：
   *   idle    —— 左侧灰字提示 + 右侧「全部评估 ▾」分段按钮；
   *   busy    —— 左侧转圈 + 进度文字 + 停止按钮，隐藏按钮；
   *   done / stopped —— 收尾汇总文字（不转圈、不显示停止与按钮）。
   */
  function applyBulkView(p = {}) {
    const phase = typeof p.phase === "string" ? p.phase : "idle";
    if (phase === "busy") {
      const text = String(p.text == null ? "" : p.text) || "正在评估…";
      return {
        visible: true,
        busy: true,
        showSplit: false,
        showStop: true,
        showSpin: true,
        tone: "busy",
        text,
        title: String(p.title || ""),
      };
    }
    if (phase === "done" || phase === "stopped") {
      return {
        visible: true,
        busy: false,
        showSplit: false,
        showStop: false,
        showSpin: false,
        tone: phase,
        text: String(p.text || ""),
        title: String(p.title || ""),
      };
    }
    return {
      visible: true,
      busy: false,
      showSplit: true,
      showStop: false,
      showSpin: false,
      tone: "idle",
      text: String(p.text || ""),
      title: String(p.title || ""),
    };
  }

  /**
   * 收尾汇总（完成 / 没有可评估 / 停止）。
   * opts.stopped=true → 停止文案；其余按 counts 生成完成汇总。
   */
  function applySummary(counts, opts = {}) {
    const c = cleanCounts(counts);
    const skipped = c.skipEvaluated + c.skipInFlight;
    if (opts.stopped) {
      return {
        text: "已停止：已派发 " + c.eval + " 个",
        title: "已停止：已派发 " + c.eval + " 个；已派发的评估继续在后台运行，不再翻页 / 派发",
        tone: "stopped",
        toast: "",
      };
    }
    if (!c.eval) {
      return {
        text: "没有需要评估的职位",
        title:
          "全部页：已评估 " +
          c.skipEvaluated +
          " · 在途 " +
          c.skipInFlight +
          (c.fail ? " · 失败 " + c.fail : ""),
        tone: "done",
        toast: "没有需要评估的职位（全部已评估或在途）",
      };
    }
    const detail =
      "完成：评估 " +
      c.eval +
      " 个 · 跳过 " +
      skipped +
      " 个（已评估 " +
      c.skipEvaluated +
      " · 在途 " +
      c.skipInFlight +
      (c.fail ? " · 失败 " + c.fail : "") +
      "）";
    return {
      text: "完成：评估 " + c.eval + " · 跳过 " + skipped,
      title: detail,
      tone: "done",
      toast: detail,
    };
  }

  const api = {
    APPLY_BULK_TTL_MS,
    newCounts,
    cleanCounts,
    cleanPicks,
    parseApplyRun,
    serializeApplyRun,
    skippedCount,
    applyIdleHint,
    applyBulkView,
    applySummary,
  };

  if (typeof window !== "undefined") window.__careerOpsApplyBulkPure = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
