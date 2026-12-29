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
