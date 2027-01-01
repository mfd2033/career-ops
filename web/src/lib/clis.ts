import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stdoutOf } from "./exec-async.mjs";
import { codexStreamArgs, isFatalClaudeStderr, isFatalCodexStderr, isFatalOpenCodeStderr, parseClaudeEvent, parseCodexEvent, parseQwenworkEvent } from "./run-cli-support.mjs";
import { loadOpencodeModels, resetOpencodeModelCache } from "./opencode-models.mjs";
import { loadQoderModels, resetQoderModelCache } from "./qoder-models.mjs";
import { loadCodebuddyModels, resetCodebuddyModelCache } from "./codebuddy-models.mjs";
import { loadClaudeModels } from "./claude-models.mjs";
import { LOOMY_DEFAULT_MODEL } from "./loomy-local.mjs";
import { clearLoomyRuntime, loadLoomyModelsFromRoot, normalizeLoomyModelId, prepareLoomyRuntime, resetLoomyModelCache } from "./loomy-runtime.mjs";
import { qwenworkRuntimeDirs } from "./qwenwork-local.mjs";
import { loadQwenworkModels, prepareQwenworkRuntime, resetQwenworkModelCache } from "./qwenwork-runtime.mjs";
import { getActiveQwenworkAccountId, qwenworkAccountUserDataDir, resolveQwenworkAccountId } from "./qwenwork-accounts.mjs";
import { loadCodeartsModels, resetCodeartsModelCache } from "./codearts-models.mjs";
import { codeartsCliArgs, parseCodeartsEvent } from "./codearts-invocation.mjs";
import { prepareCodeartsRuntime } from "./codearts-runtime.mjs";
import { codeartsActiveAccountEnv } from "./codearts-accounts.mjs";
import { careerOpsRoot } from "@/lib/career-ops";
import { cliDisplayName } from "./cli-labels.mjs";
import { cliSearchDirs, npmPrefixDirs, workbuddyBundledCliDirs } from "./cli-bin-dirs.mjs";
import { cliDirsSignature, isInsideDir, normalizeCliDir, sanitizeCliDirs } from "./cli-dirs.mjs";
import { readAppConfig } from "./app-config";
import { isNodeScript, spawnEnvFor, spawnTargetFor } from "./spawn-cli.mjs";
import { claudeCliArgs } from "./claude-invocation.mjs";
import { parseQoderEvent, qoderCliArgs } from "./qoder-invocation.mjs";
import { codebuddyCliArgs, parseCodebuddyEvent } from "./codebuddy-invocation.mjs";
import { qwenworkCliArgs } from "./qwenwork-invocation.mjs";
import { opencodeStreamArgs, parseOpencodeEvent } from "./opencode-invocation.mjs";
import { dropForeignModel } from "./model-ownership.mjs";

// Server-only (node imports). The agnostic runtimes career-ops can delegate to
// in headless mode (AGENTS.md). Install URLs from career-ops-docs.
export type ModelOption = {
  id: string; // the exact value passed to the CLI's model flag
  label: string; // human label for the config dropdown
};

export type ModelMeta = {
  /** The CLI's model-selection flag (e.g. "--model" or "-m"). */
  flag: string;
  /** The model id the CLI would use when the user selects nothing. */
  default: string;
  /** Dropdown options for the config page. */
  options: ModelOption[];
};

export type CliSpec = {
  id: string;
  name: string;
  bin: string;
  /** Vendor dirs to look for `bin` in, AFTER PATH and the shared search dirs
   * (clis.ts's `searchDirs()`), and only for THIS engine. Some installers put
   * the binary nowhere the shared list looks — Qoder CN unpacks into
   * `%USERPROFILE%\.qodersec\bin` — and the engine then reports "not
   * installed" with nothing for the user to act on. Supports `~`. */
  binDirs?: string[];
  /** Dirs to try ONLY after everything `binDirs` covers came up empty — for a
   * binary that another product bundles inside its own install tree, at a path
   * that depends on where the user installed THAT product (WorkBuddy ships the
   * CodeBuddy CLI; ADR-0053). Declared as a function because locating it costs a
   * subprocess, and a detection sweep must not pay that for an engine that is
   * already resolvable. May be async (ADR-0098: that subprocess is `reg query`,
   * which must not block the event loop). Must never throw: a failure means
   * "no such dir". */
  fallbackDirs?: () => string[] | Promise<string[]>;
  run: string;
  url: string;
  /** headless invocation args for a single prompt, emitting PLAIN TEXT on stdout.
   * Every caller that reads the output itself (the `<<offer:>>`/`<<cv:>>` envelope
   * routes, the apply planners) uses this, so it must stay unstructured. */
  args: (prompt: string) => string[];
  /** Structured-output CLIs only: args for a run whose stdout the caller parses
   * with `parseEvent` — i.e. /api/run's dashboard stream, the one consumer that
   * understands events. Absent → that caller falls back to `args`.
   *
   * INVARIANT: `parseEvent` only applies to output produced by THIS argv (for
   * claude, by claude-invocation.mjs's `claudeCliArgs`, which spells its own
   * `--output-format stream-json`). Pairing one CLI's parser with a plain-text
   * invocation yields a silent stream of unparseable lines. */
  streamArgs?: (prompt: string) => string[];
  /** Structured-output CLIs whose stream argv depends on the run's KIND: the
   * per-kind permission flags (`evaluate` may write, `pdf` may not) come from
   * the engine's own builder, e.g. qoder-invocation.mjs's `qoderCliArgs`.
   * Paired with `parseEvent` exactly like `streamArgs`; /api/run prefers this
   * over `streamArgs`, and over the plain-text `args`. */
  streamArgsFor?: (ctx: { kind: string; prompt: string }) => string[];
  /** Structured-output CLIs only: parse one stdout line into dashboard events.
   * Absent → the route streams stdout as raw text (the default for every CLI
   * without its own structured output format). */
  parseEvent?: (line: string) => import("./run-cli-support.mjs").ParsedEvent | null;
  /** Structured-output CLIs only: decide whether a stderr line is fatal.
   * Absent → the route falls back to the shared generic error regex. */
  stderrIsFatal?: (line: string) => boolean;
  /** Model selection metadata — what the config page offers for this CLI. */
  model: ModelMeta;
};

/**
 * NO RUNTIME HERE MAY GRANT ITSELF MORE PERMISSION THAN THE AUDITED ONE.
 *
 * The permission model is per-worker AND per-CLI, but only one axis is written
 * down: WRITE_CAPABLE_TOOLS and the per-kind deny lists live in
 * claude-invocation.mjs — i.e. on Claude's path. A new CLI arriving with a
 * blanket auto-approve flag (`--always-approve`, `--yolo`,
 * `--dangerously-skip-permissions`, `--yes`) is not breaking that rule; it is
 * entering where the rule does not exist.
 *
 * Concretely: the `pdf` worker has Bash explicitly denied and must never regain
 * it. Pair Grok with `--always-approve` and that same worker gets Write and
 * Bash auto-approved — so the user's choice of runtime silently changes what a
 * worker may do to their files, while both paths look identical in the UI.
 *
 * If a CLI has no per-tool deny list to pair with, the answer is NOT to
 * auto-approve: it is to withhold the workers that write. Needing such a flag
 * to make a runtime work is a core architecture issue, not a line inside a
 * CLI-support PR.
 *
 * Enforced by tests/lib/clis-permissions.test.mjs, because a rule that only
 * lives in a comment is a rule the next contributor may never read.
 */

/**
 * Model choices offered on the config page per CLI. `id` is the exact value the
 * CLI's model flag receives; `label` is what the user sees. `default` is the
 * value used when the user has not picked one — it matches what the CLI would
 * use on its own, so the "current model" readout is honest before any choice.
 *
 * Sources: official CLI docs/help for each runtime (verified 2026-08); the
 * model IDs are current-generation. A model ID here must be something the CLI
 * ACCEPTS on its flag — for Antigravity that is a display name, not an API
 * slug (google-antigravity/antigravity-cli#83).
 */
const MODELS: Record<string, ModelMeta> = {
  claude: {
    flag: "--model",
    default: "sonnet",
    options: [
      { id: "opus", label: "Opus (claude-opus-5)" },
      { id: "sonnet", label: "Sonnet (claude-sonnet-5)" },
      { id: "haiku", label: "Haiku (claude-haiku-4-5)" },
      { id: "claude-opus-5", label: "claude-opus-5" },
      { id: "claude-sonnet-5", label: "claude-sonnet-5" },
      { id: "claude-sonnet-4-5-20250929", label: "claude-sonnet-4-5-20250929" },
      { id: "claude-opus-4-8", label: "claude-opus-4-8" },
    ],
  },
  codex: {
    flag: "--model",
    default: "gpt-5.4",
    options: [
      { id: "gpt-5.4", label: "gpt-5.4 (default)" },
      { id: "gpt-5.4-mini", label: "gpt-5.4-mini (fast)" },
      { id: "gpt-5.3-codex", label: "gpt-5.3-codex (deep engineering)" },
      { id: "gpt-5.3-codex-spark", label: "gpt-5.3-codex-spark (Pro)" },
    ],
  },
  gemini: {
    flag: "--model",
    default: "auto",
    options: [
      { id: "auto", label: "auto (routed)" },
      { id: "gemini-3.1-pro-preview", label: "gemini-3.1-pro-preview" },
      { id: "gemini-3-flash-preview", label: "gemini-3-flash-preview" },
      { id: "gemini-2.5-pro", label: "gemini-2.5-pro" },
      { id: "gemini-2.5-flash", label: "gemini-2.5-flash" },
    ],
  },
  opencode: {
    flag: "--model",
    default: "anthropic/claude-sonnet-4-5-20250929",
    options: [
      { id: "anthropic/claude-sonnet-4-5-20250929", label: "anthropic/claude-sonnet-4-5" },
      { id: "anthropic/claude-opus-4-5", label: "anthropic/claude-opus-4-5" },
      { id: "openai/gpt-5", label: "openai/gpt-5" },
      { id: "opencode/gpt-5.1-codex", label: "opencode/gpt-5.1-codex" },
      { id: "google/gemini-3-pro", label: "google/gemini-3-pro" },
      { id: "lmstudio/", label: "lmstudio/ (local, custom)" },
    ],
  },
  copilot: {
    flag: "--model",
    default: "auto",
    options: [
      { id: "auto", label: "auto (default routing)" },
      { id: "claude-sonnet-4.5", label: "claude-sonnet-4.5" },
      { id: "claude-opus-4.5", label: "claude-opus-4.5" },
      { id: "claude-haiku-4.5", label: "claude-haiku-4.5" },
      { id: "gpt-5.4", label: "gpt-5.4" },
      { id: "gpt-5.6", label: "gpt-5.6" },
    ],
  },
  qwen: {
    flag: "--model",
    default: "qwen3.5-plus",
    options: [
      { id: "qwen3.5-plus", label: "qwen3.5-plus (default)" },
      { id: "qwen3-coder-plus", label: "qwen3-coder-plus" },
      { id: "qwen3.6-plus", label: "qwen3.6-plus" },
      { id: "qwen3.7-plus", label: "qwen3.7-plus" },
    ],
  },
  antigravity: {
    flag: "--model",
    default: "",
    options: [
      // Display names, not API slugs — the flag accepts what `agy models` prints.
      { id: "Gemini 3.1 Pro (High)", label: "Gemini 3.1 Pro (High)" },
      { id: "Gemini 3.5 Flash", label: "Gemini 3.5 Flash" },
      { id: "Claude Sonnet 4.6", label: "Claude Sonnet 4.6" },
      { id: "Claude Opus 4.6", label: "Claude Opus 4.6" },
    ],
  },
  grok: {
    flag: "--model",
    default: "grok-build",
    options: [
      { id: "grok-build", label: "grok-build (default)" },
      { id: "grok-build-0.1", label: "grok-build-0.1" },
    ],
  },
  // Deliberately EMPTY, not a snapshot of `qoderclicn --list-models`: the CLI
  // owns that catalogue and it moves (ADR-0052 决议 9). This entry exists so the
  // guard can check the shape and so the config page can find the picker's
  // metadata at all; `detectClis` replaces it with the real list read from the
  // CLI (qoder-models.mjs). It stays empty only when that query cannot answer —
  // not signed in, offline, or not installed — and the config page says so
  // instead of offering a copied list that may no longer exist.
  // (The key must be quoted: `qoder-cn` is not an identifier.)
  "qoder-cn": {
    flag: "--model",
    default: "",
    options: [],
  },
  // Static FALLBACK + ADR-0073 guard evidence — NOT the picker's primary source
  // (detectOneCli replaces `options` with the runtime list from
  // codebuddy-models.mjs whenever `codebuddy --help` can answer). Two consumers:
  //   • dropCrossEngineModel (ADR-0073) reads ONLY this static table, so ids
  //     CodeBuddy has issued in the past (hy3, hy3-x, hy4-preview, cmcc:auto)
  //     stay listed even after the CLI stopped printing them — a stale saved
  //     pick must still be recognised as codebuddy-owned and stripped from
  //     another engine's dispatch. engine-config-guard.test.mjs pins hy3.
  //   • the config page, only when the runtime query cannot answer (broken CLI,
  //     spawn failure) — then the fallback list shows, marked (legacy) where it
  //     no longer matches `--help` on v2.161.4.
  // `default` is deliberately EMPTY (same tier as antigravity / qoder-cn): the
  // v2.137.1-era echo "cmcc:auto" is gone from the current CLI, and v2.161.4's
  // product.json routes by default to its "Auto" (`default-model`) entry, which
  // `--help` does not print as an accepted --model value. An empty default
  // renders as "auto" in the UI instead of an unselectable phantom
  // (clis-coverage.test.mjs skips empty defaults on purpose).
  codebuddy: {
    flag: "--model",
    default: "",
    options: [
      // Verified verbatim against `codebuddy --help` on v2.161.4 (2026-11-16);
      // the runtime query keeps this fresh on newer CLIs.
      { id: "hy4std", label: "hy4std" },
      { id: "hy4flash-free", label: "hy4flash-free" },
      { id: "hy4flash", label: "hy4flash" },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash" },
      { id: "glm-5.3", label: "glm-5.3" },
      { id: "glm-5.3-flash", label: "glm-5.3-flash" },
      { id: "glm-5.2", label: "glm-5.2" },
      { id: "space-bunny", label: "space-bunny" },
      { id: "minimax-m3.1-flash", label: "minimax-m3.1-flash" },
      { id: "minimax-m2.7", label: "minimax-m2.7" },
      { id: "kimi-k3.1-pro", label: "kimi-k3.1-pro" },
      { id: "kimi-k3-1", label: "kimi-k3-1" },
      { id: "kimi-k2.8-preview", label: "kimi-k2.8-preview" },
      { id: "deepseek-v4-pro", label: "deepseek-v4-pro" },
      { id: "step-5-preview", label: "step-5-preview" },
      { id: "mimo-v2.6-pro", label: "mimo-v2.6-pro" },
      { id: "custom-local:agnes-3.0-flash", label: "custom-local:agnes-3.0-flash" },
      { id: "custom-local:u2-flash", label: "custom-local:u2-flash" },
      // Legacy ids: gone from --help, kept ONLY as guard evidence for stale
      // saved picks (ADR-0073). Prune when no config / tracker row can carry
      // them anymore.
      { id: "hy3", label: "hy3 (legacy)" },
      { id: "hy3-x", label: "hy3-x (legacy)" },
      { id: "hy4-preview", label: "hy4-preview (legacy)" },
      { id: "cmcc:auto", label: "cmcc:auto (legacy default)" },
    ],
  },
  // Loomy 经本机 OpenCode 运行（自定义 provider 指向 Loomy 网关）。与 qoder-cn 同
  // 一条纪律：目录来自当前使用中的 Loomy 账号（Loomy 网关 /models），静态表留空。
  loomy: {
    flag: "--model",
    default: "",
    options: [],
  },
  // 千问办公（QwenWorkCN）：跑它捆绑的 qwen-code，模型目录来自其账号的 chat-modes。
  // 与 qoder-cn / loomy 同一纪律：CLI 拥有目录，静态表留空（detectClis 用
  // loadQwenworkModels 填真实列表）；读不到（未登录/离线/非 Windows）就是空下拉，
  // 不手抄一份会过期的快照。`default` 同样留空。
  qwenwork: {
    flag: "--model",
    default: "",
    options: [],
  },
  // 华为云码道 CLI（`codearts`）：模型目录来自 `codearts models`（codearts-models.mjs），
  // 与 qoder-cn 同一条纪律——静态表留空，读不到（缺 AK/SK / 离线）时页面给空下拉，
  // 不抄一份会过期的清单。`default` 留空：不传 --model 时由 CLI 自己选默认模型。
  codearts: {
    flag: "--model",
    default: "",
    options: [],
  },
};

/**
 * 派发前的跨引擎脏模型守卫（ADR-0073 决议 4）。
 *
 * `hy3` 被拼进 `claude --model` 而评估必败，是这条守卫存在的全部理由：配置页那一层
 * 洗不干净（旧 localStorage、另一个浏览器、清过站点数据、扩展直接读服务端镜像），
 * 派发点就得自己兜住。
 *
 * 只读静态 `MODELS` 表，不 spawn 探针：`detectClis()` 要为 opencode/qoder 的目录起
 * 子进程，把它挂在派发热路径上换一次守卫不值。动态目录独有的 id 因此走
 * `modelBelongsToOtherCli` 的第三档（两边都不认识 → 保留），绝不误杀。
 *
 * @param {string} cliId - 本次派发的引擎 id
 * @param {string | undefined} model - 请求带来的模型（可为空）
 * @returns {string} 清洗后的模型；被判定为别家目录里的脏组合时返回空串
 */
export function dropCrossEngineModel(cliId: string, model: string | undefined): string {
  if (!model) return "";
  const catalog: { [id: string]: string[] } = {};
  for (const [id, meta] of Object.entries(MODELS)) catalog[id] = meta.options.map((o) => o.id);
  return dropForeignModel(catalog, cliId, model);
}

// `name` comes from cli-labels.mjs (the shared, client-safe source) so the label
// a user sees here and the one a worker card shows can never drift apart — and
// every row spells its own id, so a missing label is caught by a test rather
// than rendering as `undefined` (ADR-0043 决议 7).
export const KNOWN: CliSpec[] = [
  // `streamArgsFor` is the shared contract for "this engine's argv depends on the
  // run's kind" — claudeCliArgs already has that shape, so the route no longer
  // carries a second, claude-only mechanism beside the engine-declared one.
  { id: "claude", name: cliDisplayName("claude"), bin: "claude", run: "claude -p", url: "https://claude.ai/code", args: (p) => ["-p", p], streamArgsFor: claudeCliArgs, model: MODELS.claude, parseEvent: parseClaudeEvent, stderrIsFatal: isFatalClaudeStderr },
  { id: "codex", name: cliDisplayName("codex"), bin: "codex", run: "codex exec", url: "https://github.com/openai/codex", args: (p) => ["exec", p], model: MODELS.codex, streamArgs: codexStreamArgs, parseEvent: parseCodexEvent, stderrIsFatal: isFatalCodexStderr },
  { id: "gemini", name: cliDisplayName("gemini"), bin: "gemini", run: "gemini -p", url: "https://github.com/google-gemini/gemini-cli", args: (p) => ["-p", p], model: MODELS.gemini },
  // opencode 与经它运行的 loomy：`args` 仍是纯文本 argv（信封/apply 等直接读文本
  // 的入口依赖它），/api/run 与批量 worker 走 `streamArgs` + `parseEvent`，把
  // `run --format json` 的 JSONL 事件还原成工具级步骤（原来纯文本输出在任务详情
  // 页只剩 Status 行，看不到任何执行细节）。
  { id: "opencode", name: cliDisplayName("opencode"), bin: "opencode", run: "opencode run", url: "https://opencode.ai", args: (p) => ["run", p], streamArgs: opencodeStreamArgs, parseEvent: parseOpencodeEvent, model: MODELS.opencode, stderrIsFatal: isFatalOpenCodeStderr },
  // Loomy：经本机 OpenCode 子进程运行，派发前由 resolveCli 生成 provider=loomy
  // 的 opencode 配置并经 OPENCODE_CONFIG 注入；仓库里另有一份独立的 Loomy 密钥库账号。
  { id: "loomy", name: cliDisplayName("loomy"), bin: "opencode", run: "opencode run", url: "https://opencode.ai", args: (p) => ["run", p], streamArgs: opencodeStreamArgs, parseEvent: parseOpencodeEvent, model: MODELS.loomy, stderrIsFatal: isFatalOpenCodeStderr },
  { id: "copilot", name: cliDisplayName("copilot"), bin: "copilot", run: "copilot -p", url: "https://docs.github.com/en/copilot/github-copilot-in-the-cli", args: (p) => ["-p", p], model: MODELS.copilot },
  { id: "qwen", name: cliDisplayName("qwen"), bin: "qwen", run: "qwen -p", url: "https://qwen.ai/qwencode", args: (p) => ["-p", p], model: MODELS.qwen },
  { id: "antigravity", name: cliDisplayName("antigravity"), bin: "agy", run: "agy -p", url: "https://antigravity.google", args: (p) => ["-p", p], model: MODELS.antigravity },
  // Grok Build also speaks `--output-format streaming-json`, but that is its own
  // schema, not Claude's `stream-json` — and the run route only parses the
  // latter. Plain `-p` streams text, which is what every other non-Claude entry
  // here does.
  { id: "grok", name: cliDisplayName("grok"), bin: "grok", run: "grok -p", url: "https://docs.x.ai/build/overview", args: (p) => ["-p", p], model: MODELS.grok },
  // Qoder CN. `binDirs` because its installer puts the binary nowhere the
  // shared search dirs look. `args` stays the PLAIN-TEXT invocation the
  // envelope-parsing callers need; `/api/run` takes `streamArgsFor` instead,
  // which is where this engine's per-kind tool policy lives — the second
  // runtime with an audited scope, after Claude (ADR-0052 决议 2-4).
  { id: "qoder-cn", name: cliDisplayName("qoder-cn"), bin: "qoderclicn", binDirs: ["~/.qodersec/bin"], run: "qoderclicn -p", url: "https://qoder.com.cn/", args: (p) => ["-p", p], streamArgsFor: qoderCliArgs, parseEvent: parseQoderEvent, model: MODELS["qoder-cn"] },
  // CodeBuddy Code. Three channels reach it: the npm global install (found via
  // the shared search dirs — PATH plus the resolved npm prefix, see
  // `npmPrefixDirs`), the vendor's own installer (documented Windows target
  // %USERPROFILE%\AppData\Local\codebuddy\bin) declared as `binDirs`, and the
  // copy WorkBuddy bundles inside its install tree, located lazily by
  // `fallbackDirs` (ADR-0053). All of them are extensionless `#!/usr/bin/env
  // node` scripts or npm shims around one — spawn-cli.mjs runs the scripts
  // through the interpreter, so "resolvable" and "spawnable" agree, which is
  // the invariant this list must keep.
  { id: "codebuddy", name: cliDisplayName("codebuddy"), bin: "codebuddy", binDirs: ["~/AppData/Local/codebuddy/bin"], fallbackDirs: workbuddyBundledCliDirs, run: "codebuddy -p", url: "https://www.codebuddy.cn/", args: (p) => ["-p", p], streamArgsFor: codebuddyCliArgs, parseEvent: parseCodebuddyEvent, model: MODELS.codebuddy },
  // 千问办公（QwenWorkCN）：Electron 壳里捆绑的 qwen-code（入口是带 #! 的 cli.js）。
  // `bin: "cli.js"` + `fallbackDirs` 把随升级变化的
  // `<安装根>/<版本>/resources/agent-sdk/components/qwencode/<ver>/runtime/qwen-code`
  // 目录交给探测；spawn 由 spawn-cli.mjs 走 node 解释器（.js + node shebang）。
  // 凭据（OpenAI 兼容 MaaS：base/key/model）由 resolveCli 铸造并注入 process.env，
  // 见 qwenwork-runtime.mjs。`--approval-mode auto-edit` 允许落盘（evaluate/pdf 要写
  // 报告），但 shell 在 headless 下默认被摘掉、仍需审批——故 worker 路径改用
  // `streamArgsFor: qwenworkCliArgs`，逐 kind 下发 qwen-code 的 `--allowed-tools` /
  // `--exclude-tools`（口径与 claude-invocation.mjs 的 toolScopeFor 同源，见
  // qwenwork-invocation.mjs）：persisting kind 拿回 shell，只读 kind 明确排除。
  // 千问办公（QwenWorkCN）的 qwen-code 支持 `-o stream-json`（Claude Code 兼容
  // 的 JSONL：system/init、assistant(tool_use/text)、result），故 worker 路径用
  // streamArgsFor 打开结构化输出、parseEvent 用 parseQwenworkEvent 还原工具步骤，
  // 并从 assistant 消息的 text 块取文本——不开 partial messages 时 qwen-code
  // 不发 stream_event 增量，直接复用 parseClaudeEvent 会把文本丢掉，已落盘的任务
  // 被误判成「produced no output」（2026-12-29，2199 实案）。args 仍保留纯文本
  // argv——信封/apply 等直接读文本的入口依赖它。合并前 qwenwork 只发纯文本，
  // 任务详情页看不到任何工具步骤（2026-12-29 #2196）。
  {
    id: "qwenwork",
    name: cliDisplayName("qwenwork"),
    bin: "cli.js",
    fallbackDirs: () => qwenworkRuntimeDirs(),
    run: "node cli.js -p",
    url: "https://qwenwork.cn",
    args: (p) => ["-p", p, "--approval-mode", "auto-edit"],
    // --chat-recording：让 headless 会话落盘，否则 `--resume <id>` 找不到会话
    // （qwen-code `--help`：不记录时 --continue/--resume 不可用）。派发侧还会由
    // /api/run 追加 `--session-id <uuid>`（canResumeSession 命中）确定会话号。
    streamArgsFor: qwenworkCliArgs,
    parseEvent: parseQwenworkEvent,
    model: MODELS.qwenwork,
  },
  // 华为云码道 CLI（CodeArts Agent CLI，`codearts`）。`binDirs` 指向官方安装脚本的
  // 真 exe 目录（~/.codeartsdoer/installers/bin）；装在别处（如 D:\tools\codearts-cli）
  // 时由配置页的「指定目录」（ADR-0097）指向 <安装根>\bin，因为 exe 旁的
  // codearts.cmd 包装器带多行 prompt 会被 cmd.exe 截断，必须直接 spawn exe。
  // `args` 是纯文本 argv（信封类调用方依赖）；worker 路径走 `streamArgsFor`
  // （codeartsCliArgs：--format json + --auto，只读 kind 换 career-ops-ro 代理）。
  // 事件流与 OpenCode 同形，parseCodeartsEvent 复用 parseOpencodeEvent；
  // KERNEL_*/OPENCODE_* 环境由 spawn-cli.mjs 按 exe 位置自动注入。
  {
    id: "codearts",
    name: cliDisplayName("codearts"),
    bin: "codearts",
    binDirs: ["~/.codeartsdoer/installers/bin"],
    run: "codearts run",
    url: "https://codearts.huaweicloud.com/",
    args: (p) => ["run", p],
    streamArgsFor: codeartsCliArgs,
    parseEvent: parseCodeartsEvent,
    model: MODELS.codearts,
  },
];

function searchDirs(): string[] {
  const home = os.homedir();
  const extra = [
    path.join(home, ".local/bin"),
    path.join(home, ".npm-global/bin"),
    path.join(home, ".bun/bin"),
    path.join(home, ".deno/bin"),
    path.join(home, ".opencode/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
  if (process.platform === "win32") {
    // Windows CLIs frequently install under per-user AppData roots and don't
    // reliably add themselves to PATH (e.g. Antigravity → %LOCALAPPDATA%\agy\bin).
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    extra.push(
      path.join(localAppData, "agy", "bin"), // Antigravity CLI
      path.join(localAppData, "Microsoft", "WindowsApps"), // winget/Store shims
      path.join(appData, "npm"), // npm global prefix on Windows
    );
  }
  // A custom npm global prefix (`NPM_CONFIG_PREFIX` / `prefix=` in ~/.npmrc)
  // is where `npm install -g` REALLY put the binaries, and this process's PATH
  // snapshot may predate the install entirely (the launcher captured it first).
  // Without this the npm channel of an engine is invisible to detection and
  // silently loses to whatever fallback dir resolves — measured on the machine
  // this was built on, where the CodeBuddy npm install lost to WorkBuddy's
  // bundled copy until the prefix was folded into the shared dirs.
  const npmDirs = npmPrefixDirs({ env: process.env, home, readFile: safeReadFile });
  const fromPath = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  return [...new Set([...fromPath, ...extra, ...npmDirs])];
}

// On Windows, executables carry an extension (claude.exe, claude.cmd, ...).
// Mirror the shell's PATHEXT resolution so a native-installer claude.exe is
// found, not just an extensionless npm shim. On POSIX, "" keeps the bare name.
function binCandidates(bin: string): string[] {
  if (process.platform !== "win32") return [bin];
  const pathext = process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD";
  const exts = pathext
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean)
    // Only include extensions that `child_process.spawn()` can execute directly.
    .filter((e) => [".com", ".exe", ".bat", ".cmd"].includes(e.toLowerCase()));

  // On Windows an extensionless file beside the executable is almost always a
  // POSIX shim — npm writes a bash script on the bare `bin` name (`opencode`)
  // next to `opencode.cmd`/`opencode.exe`. child_process.spawn cannot execute
  // that extensionless script and fails with `spawn ... ENOENT`, while
  // fs.accessSync(X_OK) reports it as "executable" because Windows treats X_OK
  // as mere existence. Try the real executable extensions first (mirroring the
  // shell's PATHEXT resolution) and fall back to the bare name only as a last
  // resort for a rare genuinely-executable extensionless shim.
  return [...exts.map((ext) => bin + ext), bin];
}

function isSpawnable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// An npm global install tucks the REAL native binary under
// `{prefix}\node_modules\{pkg}\bin\{bin}.exe` (and, for scoped packages,
// `{prefix}\node_modules\{@scope}\{pkg}\bin\{bin}.exe`). The `{bin}` and
// `{bin}.cmd` at the prefix root are just a POSIX shim and a cmd shim. Only
// the `.exe` can be spawned directly — the shims cannot: the extensionless one
// fails `spawn ... ENOENT`, and the `.cmd` fails `EINVAL` on Node < 22.9, or
// (routed through cmd.exe) mangles a multi-line prompt by truncating it at the
// first newline. So on Windows resolve the real `.exe` first.
//
// A package with no native binary (CodeBuddy Code ships a `#!/usr/bin/env
// node` script through its `bin` map) is resolved to that script itself — but
// only once the content says so (spawn-cli.mjs's `isNodeScript`), which is
// exactly what spawnHeadlessCli knows how to run through the interpreter. The
// prefix-root shims beside it stay a pass-2 fallback, never a win here: that
// keeps "resolvable" and "spawnable" one fact (ADR-0053).
function findNpmGlobalEntry(dir: string, bin: string): string | null {
  const nm = path.join(dir, "node_modules");
  let packages: string[];
  try {
    packages = fs.readdirSync(nm);
  } catch {
    return null; // no node_modules here (most PATH entries) — cheap to skip
  }
  for (const pkg of packages) {
    // npm stages an install into a transient `.pkg-XXXXXX` dir and renames it
    // into place; a stale one left behind holds an OLD copy of the native
    // binary and (sorting first) would shadow the real package. Skip dot-dirs.
    if (pkg.startsWith(".")) continue;
    if (pkg.startsWith("@")) {
      let scoped: string[];
      try {
        scoped = fs.readdirSync(path.join(nm, pkg));
      } catch {
        continue;
      }
      for (const sub of scoped) {
        if (sub.startsWith(".")) continue;
        const exe = path.join(nm, pkg, sub, "bin", bin + ".exe");
        if (isSpawnable(exe)) return exe;
        const script = path.join(nm, pkg, sub, "bin", bin);
        if (isNodeScript(script)) return script;
      }
    } else {
      const exe = path.join(nm, pkg, "bin", bin + ".exe");
      if (isSpawnable(exe)) return exe;
      const script = path.join(nm, pkg, "bin", bin);
      if (isNodeScript(script)) return script;
    }
  }
  return null;
}

// The one safe file reader detection is allowed to use: `.npmrc` may be
// absent or unreadable, and "no prefix configured" is the correct answer for
// all of it — a sweep must never go down because a config file did.
function safeReadFile(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

export function findBin(bin: string, dirs = searchDirs()): string | null {
  if (process.platform === "win32") {
    // Prefer a directly-spawnable native binary, since spawn must pass a
    // multi-line prompt intact. Look for a real installer's `{bin}.exe`/`.com`
    // at each dir root, then npm's real entry under node_modules (the `.exe`,
    // or the package's own node-script). The `.cmd`/`.bat`/extensionless shims
    // below are a detectClis fallback only.
    for (const dir of dirs) {
      for (const candidate of [bin + ".exe", bin + ".com"]) {
        const p = path.join(dir, candidate);
        if (isSpawnable(p)) return p;
      }
      const exe = findNpmGlobalEntry(dir, bin);
      if (exe) return exe;
    }
  }
  for (const dir of dirs) {
    for (const candidate of binCandidates(bin)) {
      const p = path.join(dir, candidate);
      if (isSpawnable(p)) return p;
    }
  }
  return null;
}

export type DetectedCli = {
  id: string;
  name: string;
  run: string;
  url: string;
  installed: boolean;
  path: string | null;
  /** ADR-0028: installed ≠ usable. true = `--version` printed something within
   *  the timeout; false = installed but headless-broken (zero output — e.g. an
   *  unauthenticated opencode) or the probe errored. undefined = not probed
   *  (not installed). */
  usable?: boolean;
  /** What the CLI printed for `--version` — the same probe ADR-0028 already
   *  runs, kept rather than discarded (ADR-0053 决议 10). An engine whose
   *  binary can arrive from more than one place (CodeBuddy: the vendor's
   *  installer, or the copy another product bundles) has to be answerable from
   *  the UI: which binary, and which version of it. */
  version?: string;
  /** ADR-0097：命中的二进制是不是来自用户指定的目录。`custom` = 真的用上了他
   * 填的那一份；`auto` = 填了但那次没命中，走的是自动链路。界面要能说清两者，
   * 否则「我指定了目录」就成了一句没有回执的声明。 */
  pathSource?: "custom" | "auto";
  model: ModelMeta;
};

// ADR-0028: installed ≠ usable. A CLI that exits 0 with ZERO stdout (found on
// this machine: an unauthenticated/broken opencode) can only produce empty
// worker results — the honesty gate then eats the run and the user never
// learns why. `--version` is the cheapest probe with no side effects; a run
// probe is deliberately NOT used (cost + real side effects).
//
// 异步（ADR-0098 决议 3）：每个引擎一次子进程，原先走 `spawnSync`（15s 超时），
// 8 个引擎就是 8 次同步等待。检测现在用 `Promise.all` 并发跑，总时长从「求和」
// 变成「最慢的那一个」。
async function probeCli(binPath: string): Promise<{ usable: boolean; version?: string; failure?: "spawn" | "empty" }> {
  try {
    // Through the shared spawn target, so a resolved node-script entry is
    // probed the same way it will later be run (ADR-0053) — probing the bare
    // path would report `usable: false` for a CLI that spawns fine.
    const target = spawnTargetFor(binPath);
    const stdout = await stdoutOf(target.command, [...target.args, "--version"], {
      timeoutMs: 15_000,
      env: { ...process.env, ...spawnEnvFor(binPath) },
    });
    const firstLine = String(stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    // Still ADR-0028's rule: an exit-0 probe with no output means the tool is
    // installed but headless-broken, not usable.
    // `failure` 只给「指定目录测试」用（ADR-0097 决议 6）：「跑不起来」与「能跑但
    // 不吭声」对用户是两个不同动作（换目录 / 去登录），检测本身仍只读 `usable`。
    return firstLine ? { usable: true, version: firstLine } : { usable: false, failure: "empty" };
  } catch {
    return { usable: false, failure: "spawn" };
  }
}

/** The dirs one engine's binary is looked up in: the user-specified dir first
 * (ADR-0097 — an explicit pick is an override, so it must actually override the
 * auto-discovered one), then the shared search dirs (PATH precedence), then
 * that engine's own vendor dirs (ADR-0052). A custom dir that holds nothing
 * does NOT short-circuit: the auto chain still runs, so deleting that directory
 * cannot make a working engine disappear. */
function dirsFor(spec: CliSpec, shared: string[], customDir?: string | null): string[] {
  const base = customDir ? [customDir, ...shared] : shared;
  return cliSearchDirs(base, spec.binDirs, os.homedir());
}

/**
 * 用户为某个引擎指定的安装目录（ADR-0097）。
 *
 * 只读服务端配置：配置页的 localStorage 副本对 headless 子进程不可见（ADR-0004
 * D3），而派发正是子进程——目录只有住服务端才算数。
 *
 * @returns {Record<string, string>} 引擎 id → 归一化后的绝对路径（已清洗）
 */
export function readCustomCliDirs(): Record<string, string> {
  return sanitizeCliDirs(readAppConfig().cliDirs, os.homedir());
}

/**
 * Resolve one engine's binary: the shared/vendor dirs first, and — only when
 * nothing was found — the engine's lazy `fallbackDirs`, at most once.
 *
 * Both detection and dispatch go through here on purpose. An engine the config
 * page reports as installed must also be resolvable for an actual dispatch, or
 * it is selectable and then fails at spawn (ADR-0052); the reverse — resolvable
 * but reported missing — is the same bug wearing a different hat.
 *
 * 异步（ADR-0098 决议 3）：`fallbackDirs` 可以是 `reg query`（WorkBuddy 那条），
 * 同步等它就把整个 web 服务冻住。
 */
async function findBinFor(spec: CliSpec, customDir?: string | null): Promise<string | null> {
  const found = findBin(spec.bin, dirsFor(spec, searchDirs(), customDir));
  if (found || !spec.fallbackDirs) return found;
  try {
    // Only the fallback dirs are searched here: the primary list already came
    // up empty, and `~` expansion / dedupe still apply (ADR-0053).
    return findBin(spec.bin, cliSearchDirs([], await spec.fallbackDirs(), os.homedir()));
  } catch {
    return null; // a broken locator must not take the whole sweep down
  }
}

// 一个引擎的完整检测：找二进制（含用户指定目录）+ `--version` 探针 + 模型目录。
// 全量 sweep 与「单引擎模型刷新」共用这一条路径 —— 目录读取规则
// （opencode/qoder 的 CLI 查询、claude 的 settings.json）只写这一份，不漂移。
// Loomy 跑在本机 OpenCode 上：OpenCode 指定的安装目录对它同样有效。
function customDirFor(cliId: string, customDirs: Record<string, string>): string | null {
  const own = customDirs[cliId];
  if (own) return own;
  return cliId === "loomy" ? (customDirs.opencode ?? null) : null;
}

async function detectOneCli(c: CliSpec, customDirs: Record<string, string>): Promise<DetectedCli> {
  const customDir = customDirFor(c.id, customDirs);
  const found = await findBinFor(c, customDir);
  const probe = found ? await probeCli(found) : null;
  const usable = probe ? probe.usable : undefined;
  let model = c.model;
  // opencode's model list is user-config-driven (opencode.jsonc providers),
  // so a static list would diverge from what the opencode TUI/desktop shows.
  // Read the real config; fall back to the static defaults only when nothing
  // is found.
  if (c.id === "opencode") {
    // The full list opencode actually exposes — built-in free models plus
    // every configured provider — via the `opencode models` command (config
    // files as fallback). A static list would diverge from what the opencode
    // TUI/desktop shows.
    const dynamic = await loadOpencodeModels(found ?? undefined);
    if (dynamic.length > 0) {
      // The static default is not in the real list, so it would render as an
      // unselectable phantom. Fall back to the first real model.
      model = { ...c.model, options: dynamic, default: dynamic[0].id };
    }
  }
  // Qoder CN's catalogue is read from the CLI the same way (ADR-0052 决议 7).
  // `found` is required, not merely preferred: with no resolved binary there
  // is nothing to ask, and spawning a bare `qoderclicn` would only add a
  // pointless subprocess per TTL. When the query cannot answer — not signed
  // in, offline — the static entry stays empty on purpose: the config page
  // then says it could not list the models, rather than offering a copied
  // list that may no longer exist.
  if (c.id === "qoder-cn" && found) {
    const dynamic = await loadQoderModels(found);
    if (dynamic.length > 0) {
      model = { ...c.model, options: dynamic, default: dynamic[0].id };
    }
  }
  // Claude 的模型目录读自本机实时生效的 `~/.claude/settings.json`（档位映射）：
  // CLI 没有 `--list-models`、代理 `/v1/models` 又是空的，这个 env 映射是唯一
  // 能反映「当前 provider 真会把 --model 落到哪」的来源。解析不到（官方直连、
  // 无代理、文件缺失）时保持静态表不变——与 opencode/qoder 同一「问不到不编造」纪律。
  // default 仍留 "sonnet"：那是 CLI 自身无 --model 时的默认，不随档位映射漂移。
  if (c.id === "claude") {
    const dynamic = loadClaudeModels();
    if (dynamic.length > 0) {
      model = { ...c.model, options: dynamic };
    }
  }
  // CodeBuddy 的目录同样读自 CLI（`--help` 的 "Currently supported:" 列表，
  // codebuddy-models.mjs）——与 qoder-cn 同一条 ADR-0052 决议 9 纪律：目录归 CLI
  // 所有，hy4flash-free / hy4flash（2026-11-16 发布）就是这样进来的，不再依赖
  // 手抄快照。与 qoder-cn 不同的是静态表保留为兜底（--help 不需要登录，离线也能
  // 答，答不上来时页面给静态回退而不是空下拉）；ADR-0073 守卫无论如何只读静态表。
  // default 不被 dynamic[0] 覆盖：--help 的第一个 id（hy4std）不是 CLI 自身的
  // 默认（product.json 路由到 "Auto"），覆盖会让「当前使用的模型」读数说谎。
  if (c.id === "codebuddy" && found) {
    const dynamic = await loadCodebuddyModels(found);
    if (dynamic.length > 0) {
      model = { ...c.model, options: dynamic };
    }
  }
  // Loomy 的模型目录来自当前使用中的 Loomy 账号（Loomy 网关 /models）：
  // 与 qoder-cn 同一条纪律 —— 账号缺失 / 登录失效 / 网关不可达时留空，
  // 配置页据此显示降级态或「读取不到模型」+ 刷新按钮，不编造清单。
  if (c.id === "loomy" && found) {
    const result = await loadLoomyModelsFromRoot(careerOpsRoot());
    if (result.ok && result.models.length > 0) {
      const options: ModelOption[] = result.models.map((m: { id: string; name?: string }) => ({
        id: `loomy/${m.id}`,
        label: m.name || m.id,
      }));
      const accountModel = normalizeLoomyModelId(result.account?.model) || LOOMY_DEFAULT_MODEL;
      const defaultId = `loomy/${accountModel}`;
      if (!options.some((o) => o.id === defaultId)) {
        options.unshift({ id: defaultId, label: accountModel });
      }
      model = { ...c.model, options, default: defaultId };
    }
  }
  // 千问办公的模型目录来自其账号的 chat-modes（OpenAI 兼容那几档）；读不到时保持
  // 静态空表，配置页据此显示「读不到模型」而不是编造一份。default 用目录里的
  // is_default（通常 flash）——那是它自己会用的默认档，读数才诚实。
  if (c.id === "qwenwork" && found) {
    // 多账号：模型目录取自配置页「使用中」账号的 userData 目录。
    const activeId = getActiveQwenworkAccountId(careerOpsRoot());
    const result = await loadQwenworkModels({
      userDataDir: qwenworkAccountUserDataDir(activeId, careerOpsRoot()),
    });
    if (result.options.length > 0) {
      model = { ...c.model, options: result.options, default: result.defaultId || result.options[0].id };
    }
  }
  // 码道 CLI 的模型目录来自 `codearts models` 表（codearts-models.mjs）；读不到
  // （缺 AK/SK / 离线）就保持空表，不编造清单。default 留空（CLI 自己的默认模型）。
  // 多账号：用「当前使用」账号的隔离目录与凭据查目录，切换账号后目录随之变化。
  if (c.id === "codearts" && found) {
    const account = codeartsActiveAccountEnv(careerOpsRoot());
    const dynamic = await loadCodeartsModels(found, {
      cwd: careerOpsRoot(),
      accountHome: account.accountHome || undefined,
      credentialEnv: account.credentialEnv,
    });
    if (dynamic.length > 0) {
      model = { ...c.model, options: dynamic };
    }
  }
  return {
    id: c.id,
    name: c.name,
    run: c.run,
    url: c.url,
    installed: !!found,
    path: found,
    usable,
    version: probe?.version,
    pathSource: customDir && found ? (isInsideDir(customDir, found) ? "custom" : "auto") : undefined,
    model,
  };
}

export async function detectClis(): Promise<DetectedCli[]> {
  const customDirs = readCustomCliDirs();
  // ADR-0098 决议 3：每个引擎的「找二进制 + 跑 --version」彼此无关，并发跑。
  // 顺序仍是 KNOWN 的顺序（map 保序），只是等待重叠。
  return Promise.all(KNOWN.map((c) => detectOneCli(c, customDirs)));
}

/**
 * 单引擎的模型目录刷新（配置页「刷新模型列表」按钮）。
 *
 * 只重查这一个引擎：重置它自己的目录缓存（opencode / qoder-cn 的模块级缓存；
 * claude 每次都重读文件，静态表的引擎重查结果不变），跑一次 `detectOneCli`，
 * 并把结果 splice 回进程内检测缓存 —— 否则另一个标签页之后走的 plain GET
 * 仍会读到旧目录。不重跑其余引擎的 `--version` 探针，这正是它与「重新检测」
 * 的全部区别。
 *
 * @param {string} cliId - KNOWN 里的引擎 id
 * @returns {Promise<DetectedCli | null>} 该引擎的新检测结果；未知引擎为 null
 */
export async function refreshSingleCliModels(cliId: string): Promise<DetectedCli | null> {
  const spec = KNOWN.find((c) => c.id === cliId);
  if (!spec) return null;
  if (cliId === "opencode") resetOpencodeModelCache();
  if (cliId === "qoder-cn") resetQoderModelCache();
  if (cliId === "codebuddy") resetCodebuddyModelCache();
  if (cliId === "loomy") resetLoomyModelCache();
  if (cliId === "qwenwork") resetQwenworkModelCache();
  if (cliId === "codearts") resetCodeartsModelCache();
  const fresh = await detectOneCli(spec, readCustomCliDirs());
  // 在飞的全量 sweep 落地时会把整个缓存覆写一遍，先等它收尾再 splice，
  // 否则刚并回去的新目录会被旧 sweep 的完成值冲掉。
  if (detectionInflight) await detectionInflight;
  if (cachedDetection) {
    cachedDetection = cachedDetection.map((c) => (c.id === cliId ? fresh : c));
  }
  return fresh;
}

// ADR-0015: a real detection is a sweep of PATH + candidate dirs (on Windows
// including npm's global node_modules), plus spawning each engine's `--version`
// and possibly the `opencode models` subprocess. It answers a near-static question
// ("what is installed on this machine"), so the result is cached for the process
// lifetime: the FIRST caller — the config page's one auto-check or
// resolveCliId()'s fallback — pays the scan, every later caller reads memory.
// Only the config page's manual re-check passes refresh: true, which is the
// cache's sole invalidation path (and also re-spawns the opencode model list).
//
// ADR-0098: the sweep is async now (each probe is an async child process) and
// concurrent callers share ONE sweep — two tabs opening the config page must not
// double the subprocess count.
//
// ADR-0097 决议 4：cache invalidation must not depend on the caller remembering to
// refresh. The engine→dir map is written by a DIFFERENT route (`/api/config`) than
// the one that reads detection (`/api/clis`), so a stale cache here would report
// "not installed" for an engine the user just pointed at — or worse, keep
// dispatching with the previous dir — until someone clicked re-check. The
// signature is folded into the cache key instead.
let cachedDetection: DetectedCli[] | null = null;
let cachedDirsSignature: string | null = null;
/** @type {Promise<DetectedCli[]>|null} 在飞的那一次检测（并发合流） */
let detectionInflight: Promise<DetectedCli[]> | null = null;

export async function detectClisCached({ refresh = false }: { refresh?: boolean } = {}): Promise<DetectedCli[]> {
  const signature = cliDirsSignature(readCustomCliDirs());
  if (cachedDetection && !refresh && signature === cachedDirsSignature) return cachedDetection;
  if (detectionInflight) return detectionInflight;
  if (refresh) {
    resetOpencodeModelCache();
    resetQoderModelCache();
    resetCodebuddyModelCache();
    resetQwenworkModelCache();
    resetCodeartsModelCache();
    resetLoomyModelCache();
  }
  const running = detectClis();
  detectionInflight = running;
  try {
    const detected = await running;
    cachedDetection = detected;
    // 读完再取一次：两个读取之间存在写入时，用旧签名会让下一次调用白跑一趟重算——
    // 无害，而把签名取在前的后果相反（信了已经过期的结果），所以取在检测之后。
    cachedDirsSignature = cliDirsSignature(readCustomCliDirs());
    return detected;
  } finally {
    if (detectionInflight === running) detectionInflight = null;
  }
}

/**
 * Resolve one engine's binary for dispatch.
 *
 * 异步（ADR-0098 决议 3）：与检测走同一条 `findBinFor`，而它可能等一个 `reg query`。
 *
 * @param id KNOWN 里的引擎 id
 * @returns 命中时的 spec + 绝对路径，否则 null
 */
export async function resolveCli(
  id: string,
  opts: { accountId?: string } = {},
): Promise<{ spec: CliSpec; binPath: string } | null> {
  const spec = KNOWN.find((c) => c.id === id);
  if (!spec) return null;
  // 非 Loomy 引擎派发前还原被 Loomy 注入的 OPENCODE_CONFIG，避免污染普通 OpenCode。
  if (id !== "loomy") clearLoomyRuntime();
  // 千问办公的 OPENAI_* / QWEN_HOME 不再写宿主 process.env：prepareQwenworkRuntime
  // 只把凭据缓存在模块里，spawn-cli 按入口注入 qwenwork 子进程，别的引擎清不到。
  // Same dir list as detection: a runtime the config page reports as installed
  // must also be resolvable for an actual dispatch, or the engine is selectable
  // and then fails at spawn (ADR-0052) — including the dir the user specified
  // (ADR-0097: detection and dispatch share one resolution path).
  let binPath = await findBinFor(spec, readCustomCliDirs()[id]);
  // Loomy 跑在本机 OpenCode 上：OpenCode 指定的安装目录对它同样有效（见 customDirFor）。
  if (!binPath && id === "loomy") binPath = await findBinFor(spec, customDirFor(id, readCustomCliDirs()));
  if (!binPath) return null;
  if (id === "loomy") {
    // Loomy 需要密钥库里的 Loomy 账号生成 opencode 配置；accountId 缺省 = 使用中账号。
    const runtime = prepareLoomyRuntime(careerOpsRoot(), { accountId: opts.accountId });
    if (!runtime.ok) return null;
  }
  if (id === "qwenwork") {
    // 千问办公：铸造 MaaS access key + 注入 OpenAI 兼容凭据；未登录 / 网关不可达
    // 时不可派发（避免选得到、跑必败）。多账号：按本次账号（缺省 = 配置页当前
    // 使用账号）的独立 userData 目录读取登录态，结果按账号缓存给 spawn-cli。
    const root = careerOpsRoot();
    const accountId = resolveQwenworkAccountId(id, opts.accountId, root);
    const runtime = await prepareQwenworkRuntime(root, {
      accountId,
      userDataDir: qwenworkAccountUserDataDir(accountId, root),
    });
    if (!runtime.ok) return null;
  }
  if (id === "codearts") {
    // 码道 CLI：确保配置里有只读代理（career-ops-ro）、且 folderTrust 信任 worker 的
    // cwd（仓库根）；缺这两样派发会以「文件夹未被信任」/ agent 不存在告终。不抛错，
    // 写盘失败交给 CLI 自己报。环境变量由 spawn-cli.mjs 注入。
    prepareCodeartsRuntime(binPath, careerOpsRoot());
  }
  return { spec, binPath };
}

/**
 * 「指定目录是否可用」的结论码（ADR-0097 决议 6）。分类而不是吐内部错误:
 * 用户能做的动作只有「改目录」或「去登录」，文案必须落到这两个动作上。
 */
export type CliDirCode = "ok" | "unknown-cli" | "not-absolute" | "not-found" | "no-output" | "probe-failed";

export type CliDirCheck = {
  ok: boolean;
  code: CliDirCode;
  /** The engine's binary name, so the page can say WHAT it looked for. */
  bin: string;
  path?: string;
  version?: string;
  usable?: boolean;
};

/**
 * 测试一个用户指定的安装目录能不能跑这个引擎（ADR-0097 决议 5/8）。
 *
 * 只在该目录内按引擎自己的 `bin` 名找，**不回落 PATH**：否则「测试通过」可能
 * 测的是另一个位置的同类二进制，用户改错目录也会得到绿灯。二进制名来自服务端
 * 的 `CliSpec`，调用方无法借这个接口执行别的东西。
 *
 * 只读：不写配置、不改检测缓存。落库只走配置页的统一保存。
 *
 * @param {string} cliId - KNOWN 的引擎 id
 * @param {string} rawDir - 用户填的目录（已/未归一化均可）
 * @returns {CliDirCheck}
 */
export async function verifyCliDir(cliId: string, rawDir: string): Promise<CliDirCheck> {
  const spec = KNOWN.find((c) => c.id === cliId);
  if (!spec) return { ok: false, code: "unknown-cli", bin: "" };
  const dir = normalizeCliDir(rawDir, os.homedir());
  if (!dir) return { ok: false, code: "not-absolute", bin: spec.bin };
  const found = findBin(spec.bin, [dir]);
  if (!found) return { ok: false, code: "not-found", bin: spec.bin };
  // ADR-0028 的规则原样复用：找到了不等于能用。
  const probe = await probeCli(found);
  if (!probe.usable) {
    const code: CliDirCode = probe.failure === "spawn" ? "probe-failed" : "no-output";
    return { ok: false, code, bin: spec.bin, path: found };
  }
  return { ok: true, code: "ok", bin: spec.bin, path: found, version: probe.version, usable: true };
}
