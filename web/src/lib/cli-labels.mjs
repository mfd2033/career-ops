// Runtime display names — the ONE source every surface names a CLI runtime from
// (config picker via clis.ts, explore AI-search block, worker cards, /jobs rows,
// worker detail). Before this, clis.ts and explorer-view.tsx each carried their
// own map and had already drifted: Copilot read "GitHub Copilot CLI" in one and
// "Copilot CLI" in the other, and grok was missing from the second entirely.
//
// PURE by design — no `node:` imports — because CLIENT components import it
// (job-store / worker surfaces). clis.ts stays server-only and reads its `name`
// from here rather than hardcoding a second copy.
//
// ADR-0043 运行引擎: the label plus the ONE rendering rule for a worker's engine.

/** id → display name for every runtime KNOWN can spawn. */
export const CLI_LABELS = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  // Loomy 经本机 OpenCode 运行（自定义 OpenAI 兼容 provider 指向 Loomy 网关），
  // 对用户是独立引擎选项，模型目录与账号来自 Loomy 密钥库。
  loomy: "Loomy",
  copilot: "GitHub Copilot CLI",
  qwen: "Qwen CLI",
  antigravity: "Antigravity CLI",
  grok: "Grok Build CLI",
  // The CN build is a separate product from the international Qoder CLI (own
  // binary, own site, own model catalogue), so the id names the build — a
  // run-ledger entry recorded today must not turn ambiguous if the
  // international one is ever added beside it (ADR-0052).
  "qoder-cn": "Qoder (CN)",
  // CodeBuddy Code (Tencent). The id names the CLI, not the IDE that shares
  // its name: `CodeBuddy CN` is a VS Code fork whose own command-line entry
  // (`buddycn`) is a window launcher, not an agent runtime — so it is not an
  // engine and never appears here (ADR-0053).
  codebuddy: "CodeBuddy",
  // 千问办公（QwenWorkCN）：Alibaba 的办公 Agent 桌面端，agent 运行时是它捆绑的
  // qwen-code。与 CodeBuddy 一样，名字命名的是产品而非底层 CLI。
  qwenwork: "千问办公",
  // 华为云码道 CodeArts Agent 的独立终端 CLI（`codearts`）。不是 CodeArts Agent IDE
  // 的 `chat` 子命令（那只往 IDE 窗口发消息，stdout 为空）。
  codearts: "CodeArts",
};

/**
 * Display name for a runtime id. An unknown id falls back to the raw id — never
 * a guess, never blank (the id itself is still the honest fact we hold).
 * @param {unknown} id
 * @returns {string} "" only when nothing was recorded at all
 */
export function cliDisplayName(id) {
  if (typeof id !== "string" || !id) return "";
  return CLI_LABELS[id] || id;
}

/**
 * ADR-0043 运行引擎: the value requested when a worker was dispatched, as one
 * display string — "Claude Code · agnes-2.5-flash", or just the runtime when no
 * model was requested.
 *
 * @param {unknown} cliId  the runtime the dispatch asked for
 * @param {unknown} model  the model the dispatch asked for (may be absent)
 * @returns {string|null} null = nothing was recorded (a pre-feature run); callers
 *   render no placeholder in a list and 「未记录（早于该功能）」 on a detail page.
 */
export function formatRunEngine(cliId, model) {
  const name = cliDisplayName(cliId);
  if (!name) return null;
  const m = typeof model === "string" ? model.trim() : "";
  return m ? `${name} · ${m}` : name;
}

/**
 * 批量任务用到多个工具时的引擎行：各工具的「名 · 模型」按顺序用 " + " 连接。
 * 单工具/旧数据回退 `formatRunEngine(cliId, model)`，没记录时返回 null
 * （读取端仍按「未记录」处理，不占位、不回填）。
 *
 * @param {Array<{ cliId?: unknown, model?: unknown }> | null | undefined} engines
 * @param {unknown} [fallbackCliId]
 * @param {unknown} [fallbackModel]
 * @returns {string|null}
 */
export function formatRunEngines(engines, fallbackCliId, fallbackModel) {
  const list = Array.isArray(engines) ? engines : [];
  const parts = [];
  const seen = new Set();
  for (const e of list) {
    const cliId = e && typeof e.cliId === "string" ? e.cliId : "";
    if (!cliId || seen.has(cliId)) continue;
    seen.add(cliId);
    const text = formatRunEngine(cliId, e.model);
    if (text) parts.push(text);
  }
  if (parts.length > 0) return parts.join(" + ");
  return formatRunEngine(fallbackCliId, fallbackModel);
}
