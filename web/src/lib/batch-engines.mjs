// 批量评估 / 重试的多 AI 工具分配纯逻辑（可被 node --test 直接钉住，不碰 DOM）。
//
// 已确认原型：批量操作可勾选多个 AI 工具，每个工具自带模型；任务按菜单顺序
// 轮流分配（round-robin），多出的 1 项给靠前的工具，各工具相差不超过 1 项。
//
// engineOffset 用于「一次重试多张工作器卡」：勾选 2 个工具重试 3 张卡时，第 2
// 张卡的分配顺位接着第 1 张卡继续数，整批任务才是真正平均分给各工具，而不是
// 每张卡都从第一个工具重新开始。

/**
 * 从请求体里读出本次要用的工具列表：优先 `engines: [{cliId, model?}]`（多选），
 * 否则退回旧的单个 `{cliId, model}`。去重（同 cliId 只留第一项）、去空、保序。
 *
 * @param {unknown} body
 * @returns {{ cliId: string, model?: string, accountId?: string }[]}
 */
export function readRequestedEngines(body) {
  const src = body && typeof body === "object" ? body : {};
  const raw = Array.isArray(src.engines) ? src.engines : [];
  const picks = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const cliId = typeof item.cliId === "string" ? item.cliId.trim() : "";
    if (!cliId || seen.has(cliId)) continue;
    seen.add(cliId);
    const model = typeof item.model === "string" ? item.model.trim() : "";
    const accountId = typeof item.accountId === "string" ? item.accountId.trim() : "";
    picks.push({ cliId, ...(model ? { model } : {}), ...(accountId ? { accountId } : {}) });
  }
  if (picks.length > 0) return picks;
  const cliId = typeof src.cliId === "string" ? src.cliId.trim() : "";
  if (!cliId) return [];
  const model = typeof src.model === "string" ? src.model.trim() : "";
  const accountId = typeof src.accountId === "string" ? src.accountId.trim() : "";
  return [{ cliId, ...(model ? { model } : {}), ...(accountId ? { accountId } : {}) }];
}

/**
 * 第 index 项任务（从 0 起）交给哪个工具。
 * @template {{ cliId: string, model?: string }} T
 * @param {T[]} engines
 * @param {number} index
 * @param {number} [offset]
 * @returns {T | null}
 */
export function engineForIndex(engines, index, offset = 0) {
  if (!Array.isArray(engines) || engines.length === 0) return null;
  const n = engines.length;
  const i = (((Math.trunc(index) + Math.trunc(offset)) % n) + n) % n;
  return engines[i];
}

/**
 * 本轮 total 项按 round-robin 分给各工具后，每个工具分到的项数（与 engines 同序）。
 * @template {{ cliId: string }} T
 * @param {number} total
 * @param {T[]} engines
 * @param {number} [offset]
 * @returns {number[]}
 */
export function distributeCounts(total, engines, offset = 0) {
  const list = Array.isArray(engines) ? engines : [];
  if (list.length === 0) return [];
  const counts = list.map(() => 0);
  const n = list.length;
  const m = Math.max(0, Math.trunc(total) || 0);
  const base = Math.trunc(offset) || 0;
  for (let i = 0; i < m; i++) {
    counts[(((base + i) % n) + n) % n] += 1;
  }
  return counts;
}

/**
 * 每个工具分到的任务序号（从 1 起，按 total 顺序），用于「第 1、3、5 项交给 A」。
 * @template {{ cliId: string }} T
 * @param {number} total
 * @param {T[]} engines
 * @returns {number[][]}
 */
export function engineSlots(total, engines) {
  const list = Array.isArray(engines) ? engines : [];
  const slots = list.map(() => []);
  if (list.length === 0) return slots;
  const m = Math.max(0, Math.trunc(total) || 0);
  for (let i = 0; i < m; i++) slots[i % list.length].push(i + 1);
  return slots;
}

/**
 * 本轮 [offset, offset + total) 区间实际会用到哪些工具（按 engines 原顺序）。
 * 用于批量卡引擎行：整批勾了 2 个工具，但这一张卡只有 1 项时只显示真正用到的那个。
 * @template {{ cliId: string }} T
 * @param {number} total
 * @param {T[]} engines
 * @param {number} [offset]
 * @returns {T[]}
 */
export function assignedEngines(total, engines, offset = 0) {
  const list = Array.isArray(engines) ? engines : [];
  const m = Math.trunc(total) || 0;
  if (m <= 0) return [];
  const used = new Set();
  for (let i = 0; i < m; i++) {
    const picked = engineForIndex(list, i, offset);
    if (picked) used.add(picked);
  }
  return list.filter((e) => used.has(e));
}
