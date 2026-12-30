// 评估时可选 AI 工具菜单的纯逻辑（可被 node --test 直接钉住，不碰 DOM）。
//
// 已确认原型的规则：
// - 只列出本机已安装的工具；「当前设置」排在最前，其余按检测顺序。
// - usable === false（装了但 --version 无输出）留在列表里但置灰不可选。
// - 没有其他工具时显示空态，不把当前工具单独列一遍。

/**
 * 这个已安装的工具能不能在本次评估里被选中。
 * @param {{ installed?: boolean; usable?: boolean } | null | undefined} cli
 */
export function isSelectableTool(cli) {
  return !!cli && cli.installed !== false && cli.usable !== false;
}

/**
 * 把 /api/clis 的检测结果拆成「当前设置」与「其他已安装工具」两份。
 * @template {{ id: string; installed?: boolean; usable?: boolean }} T
 * @param {T[] | null | undefined} clis
 * @param {string | null | undefined} currentCliId
 * @returns {{ current: T | null; others: T[] }}
 */
export function splitInstalledTools(clis, currentCliId) {
  const list = Array.isArray(clis) ? clis : [];
  const installed = list.filter((c) => c && c.installed);
  const current = currentCliId ? installed.find((c) => c.id === currentCliId) ?? null : null;
  const others = installed.filter((c) => c.id !== currentCliId);
  return { current, others };
}

/**
 * 批量菜单里某个工具的模型下拉项（第一项恒为「默认」档）：
 * - 当前设置：第一项沿用已保存模型（id 就是已保存模型，没保存时为空串）；
 * - 其他工具：第一项为空串（不传 model → 用该工具默认模型）。
 * 其余项来自 /api/clis 返回的该工具自己的模型目录，已保存模型不重复列一项。
 *
 * @param {{ model?: { default?: string, options?: { id?: string, label?: string }[] } } | null | undefined} cli
 * @param {boolean} isCurrent
 * @param {string | null | undefined} savedModel
 * @returns {{ id: string, labelKind: "keep" | "default" | "option", label?: string, model?: string }[]}
 */
export function modelSelectChoices(cli, isCurrent, savedModel) {
  const saved = typeof savedModel === "string" ? savedModel : "";
  const options = Array.isArray(cli?.model?.options) ? cli.model.options : [];
  const list = options
    .filter((o) => o && typeof o.id === "string" && o.id)
    .map((o) => ({ id: o.id, labelKind: "option", label: o.label || o.id }));
  if (isCurrent) {
    const rest = saved ? list.filter((o) => o.id !== saved) : list;
    return [{ id: saved, labelKind: "keep", model: saved }, ...rest];
  }
  return [{ id: "", labelKind: "default", model: cli?.model?.default || "" }, ...list];
}

/**
 * 该工具在本次批量里最终会用的模型（仅用于分配预览显示，不改变派发语义：
 * 其他工具选「默认」时派发不带 model，由 CLI 自己选默认）。
 *
 * @param {{ model?: { default?: string } } | null | undefined} cli
 * @param {boolean} isCurrent
 * @param {string | null | undefined} savedModel
 * @param {string | undefined} pickedModel
 * @returns {string}
 */
export function effectiveEngineModel(cli, isCurrent, savedModel, pickedModel) {
  const picked = typeof pickedModel === "string" ? pickedModel : "";
  if (isCurrent) return picked || (typeof savedModel === "string" ? savedModel : "");
  return picked || cli?.model?.default || "";
}

/**
 * 把批量菜单的勾选状态折成派发用的有序工具列表：顺序与菜单一致（当前设置
 * 在前，其余按检测顺序），未勾选 / 不可用 / 已安装过滤之外的一律忽略。
 *
 * @param {{ current: object | null, others: object[] }} split - splitInstalledTools 的结果
 * @param {string[] | Set<string>} checkedIds
 * @param {Record<string, string>} models - cliId → 选中的模型（"" 表示默认档）
 * @param {string | null | undefined} savedModel
 * @param {Record<string, string>} [accounts] - cliId → 选中的账号 id（仅 CodeBuddy；"" 表示跟随当前账号）
 * @returns {{ cliId: string, model?: string, accountId?: string }[]}
 */
export function buildBatchEnginePicks(split, checkedIds, models, savedModel, accounts) {
  const checked = checkedIds instanceof Set ? checkedIds : new Set(Array.isArray(checkedIds) ? checkedIds : []);
  const picks = [];
  const rows = [...(split.current ? [split.current] : []), ...(split.others ?? [])];
  for (const cli of rows) {
    if (!cli || !cli.id || !checked.has(cli.id) || !isSelectableTool(cli)) continue;
    const isCurrent = split.current?.id === cli.id;
    const picked = typeof (models ?? {})[cli.id] === "string" ? models[cli.id] : "";
    let model = "";
    if (isCurrent) model = picked || (typeof savedModel === "string" ? savedModel : "");
    else model = picked;
    const acct = typeof (accounts ?? {})[cli.id] === "string" ? accounts[cli.id] : "";
    picks.push({ cliId: cli.id, ...(model ? { model } : {}), ...(acct ? { accountId: acct } : {}) });
  }
  return picks;
}
