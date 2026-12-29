// tracker-merge-guard.mjs — evaluate 收尾的「确保报告已进追踪器」守卫。
//
// WHY: 模型的 prompt 要求写完 TSV 后跑 `node merge-tracker.mjs`，但引擎（尤其
// qwenwork 纯文本档）执行不确定，可能漏跑；而 run 的 done 判定只看
// `reports/{num}-*.md` 是否落盘（hasCompletedReportForNum），完全不校验 tracker 合并。
// 结果报告在、追踪器里却查不到这一行，用户看到「评估半天没结果」（2026-12-29 #2196）。
// 本模块在 evaluate 收尾段补一道平台侧兜底：报告已落盘后，若追踪器仍无该号行，就补跑
// 一次 merge-tracker（幂等、按号去重、自带文件锁），让报告与追踪器一致，再发 done。
//
// 纯判定 appsIncludeReport 可单测；编排 ensureEvaluateTrackerRow 依赖注入，读写副作用
// 全在调用方（route）提供，保持本文件无 fs / 无 Next 依赖。

/**
 * readApplications() 的解析结果里是否已有第 num 号的行。
 * 容忍前导零（展示号与补零号都按数值比较）。
 * @param {Array<{n?: string|number}>} apps
 * @param {number|string} num
 * @returns {boolean}
 */
export function appsIncludeReport(apps, num) {
  const target = Number(num);
  if (!Number.isFinite(target) || !Array.isArray(apps)) return false;
  return apps.some((a) => a && Number(a.n) === target);
}

/**
 * 收尾兜底：确保第 num 号报告已合并进追踪器。
 *
 * @param {{
 *   num: number,
 *   hasRow: () => boolean,
 *   runMerge: () => Promise<{ ok?: boolean, error?: string } | void>,
 *   note?: (text: string) => void,
 * }} deps
 * @returns {Promise<{ ok: boolean, already?: boolean, merged?: boolean, error?: string }>}
 */
export async function ensureEvaluateTrackerRow({ num, hasRow, runMerge, note = () => {} }) {
  try {
    if (hasRow()) return { ok: true, already: true };
    const res = await runMerge();
    if (hasRow()) {
      note(`\u2139\uFE0F 已由平台补跑 merge-tracker，报告 #${num} 已写入追踪器。`);
      return { ok: true, merged: true };
    }
    const err = res && typeof res === "object" ? res.error : undefined;
    const detail = err ? `：${String(err).slice(0, 200)}` : "";
    note(`\u26A0\uFE0F 报告 #${num} 已生成，但 merge-tracker 未能写入追踪器${detail}`);
    return { ok: false, error: err || "merge did not produce the row" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    note(`\u26A0\uFE0F 追踪器合并校验出错：${msg}`);
    return { ok: false, error: msg };
  }
}