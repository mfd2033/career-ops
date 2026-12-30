// 评估时可选 AI 工具菜单的纯逻辑（可被 node --test 直接钉住，不碰 DOM）。
//
// 已确认原型的规则：
// - 只列出本机已安装的工具；配了自定义顺序（配置页拖拽）就按那个顺序，
//   没配时保持旧行为：「当前设置」最前，其余按检测顺序。
// - usable === false（装了但 --version 无输出）留在列表里但置灰不可选。
// - 没有其他工具时显示空态，不把当前工具单独列一遍。

/**
 * 清洗用户配置的工具顺序：只留非空字符串，去重并保序。
 * 服务端落盘、配置页草稿、菜单读取都走这一份，避免各处口径漂移。
 * @param {unknown} value
 * @returns {string[]}
 */
export function sanitizeToolOrder(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 按用户顺序重排给定工具列表：顺序表里有的按表排；没列出的（例如后来新装的工具）
 * 保持原来的相对顺序排在末尾。空顺序表 = 原样返回。
 * @template {{ id: string }} T
 * @param {T[]} list
 * @param {string[] | null | undefined} toolOrder
 * @returns {T[]}
 */
export function sortToolsByOrder(list, toolOrder) {
  const items = Array.isArray(list) ? list.filter(Boolean) : [];
  const order = sanitizeToolOrder(toolOrder);
  if (order.length === 0) return items;
  const rank = new Map(order.map((id, index) => [id, index]));
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const ra = rank.has(a.item.id) ? rank.get(a.item.id) : Infinity;
      const rb = rank.has(b.item.id) ? rank.get(b.item.id) : Infinity;
      if (ra !== rb) return ra - rb;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

/**
 * 已安装工具按用户顺序排列（未安装的永远不进评估菜单）。
 * @template {{ id: string; installed?: boolean }} T
 * @param {T[] | null | undefined} clis
 * @param {string[] | null | undefined} toolOrder
 * @returns {T[]}
 */
export function orderInstalledTools(clis, toolOrder) {
  const installed = (Array.isArray(clis) ? clis : []).filter((c) => c && c.installed);
  return sortToolsByOrder(installed, toolOrder);
}

/**
 * 评估 / 重试菜单的完整行列表（含 isCurrent 标记）：
 * - 配了自定义顺序：整表按顺序排，当前设置只打「当前」标、不再强制置顶；
 * - 没配顺序：当前设置置顶，其余按检测顺序（与旧行为一致）。
 * @template {{ id: string; installed?: boolean }} T
 * @param {T[] | null | undefined} clis
 * @param {string | null | undefined} currentCliId
 * @param {string[] | null | undefined} toolOrder
 * @returns {{ cli: T; isCurrent: boolean }[]}
 */
export function evalMenuRows(clis, currentCliId, toolOrder) {
  const order = sanitizeToolOrder(toolOrder);
  if (order.length === 0) {
    const { current, others } = splitInstalledTools(clis, currentCliId);
    return [
      ...(current ? [{ cli: current, isCurrent: true }] : []),
      ...others.map((cli) => ({ cli, isCurrent: false })),
    ];
  }
  return orderInstalledTools(clis, order).map((cli) => ({
    cli,
    isCurrent: !!currentCliId && cli.id === currentCliId,
  }));
}

/**
 * 拖拽排序：把 dragId 挪到 targetId 的前面（after=false）或后面（after=true）。
 * 入参是配置页当前展示的完整 id 顺序；返回新数组，不改原数组。非法输入原样返回副本。
 * @param {string[]} ids
 * @param {string} dragId
 * @param {string} targetId
 * @param {boolean} after
 * @returns {string[]}
 */
export function reorderToolIds(ids, dragId, targetId, after) {
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === "string" && id) : [];
  if (!dragId || !targetId || dragId === targetId) return [...list];
  if (!list.includes(dragId) || !list.includes(targetId)) return [...list];
  const moved = dragId;
  const rest = list.filter((id) => id !== moved);
  const at = rest.indexOf(targetId) + (after ? 1 : 0);
  rest.splice(at, 0, moved);
  return rest;
}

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
 * 把批量菜单的勾选状态折成派发用的有序工具列表：顺序与菜单一致（配了自定义顺序
 * 按自定义顺序，否则当前设置在前、其余按检测顺序），未勾选 / 不可用 / 已安装过滤
 * 之外的一律忽略。
 *
 * @param {{ current: object | null, others: object[] }} split - splitInstalledTools 的结果
 * @param {string[] | Set<string>} checkedIds
 * @param {Record<string, string>} models - cliId → 选中的模型（"" 表示默认档）
 * @param {string | null | undefined} savedModel
 * @param {Record<string, string>} [accounts] - cliId → 选中的账号 id（仅 CodeBuddy；"" 表示跟随当前账号）
 * @param {string[]} [toolOrder] - 配置页设置的工具顺序（空 = 默认顺序）
 * @returns {{ cliId: string, model?: string, accountId?: string }[]}
 */
export function buildBatchEnginePicks(split, checkedIds, models, savedModel, accounts, toolOrder) {
  const checked = checkedIds instanceof Set ? checkedIds : new Set(Array.isArray(checkedIds) ? checkedIds : []);
  const picks = [];
  const rows = sortToolsByOrder(
    [...(split.current ? [split.current] : []), ...(split.others ?? [])],
    toolOrder,
  );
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
