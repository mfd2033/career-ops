// OpenCode（含经它运行的 Loomy）的结构化事件流 argv 与解析。
//
// 为什么单独成文件：opencode 的 `run --format json` 输出的是它自己的 JSONL
// 形状，和 Claude 的 `stream-json` 没有一处同名（顶层只有 type / timestamp /
// sessionID / part）。把它硬塞进 parseClaudeEvent 只会得到一堆 null，任务详情页
// 也就永远只剩 Status 行 —— 2026-12-28 之前 Loomy 一路如此（纯文本 stdout，
// 前端解析不出工具步骤）。这里按 2026-12-28 本机实测的真实事件形状实现：
//
//   step_start  {"type":"step_start","sessionID":"ses_…","part":{"type":"step-start"}}
//   tool_use    {"type":"tool_use","sessionID":"ses_…","part":{"type":"tool","tool":"read",
//                "state":{"status":"completed","input":{"filePath":"…"},"output":"…"}}}
//   step_finish {"type":"step_finish","sessionID":"ses_…","part":{"reason":"tool-calls",
//                "tokens":{"total":…,"input":…,"output":…,"reasoning":…,
//                          "cache":{"write":0,"read":128}},"cost":0}}
//   text        {"type":"text","sessionID":"ses_…","part":{"type":"text","text":"…"}}
//   error       {"type":"error","sessionID":"ses_…","error":{"name":"…",
//                "data":{"message":"…","ref":"err_…"}}}（失败单行，实测无效模型时）
//
// 注意 `args`（纯文本 `opencode run <prompt>`）仍留在 clis.ts：信封解析类调用方
// 依赖它保持无结构，只有 /api/run 这类认得事件的消费方才走这里的 streamArgs。

/** OpenCode 工具 id → 前端可辨识的显示名（对齐 Claude 系命名，图标与合并逻辑共用）。 */
const TOOL_DISPLAY_NAMES = {
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  glob: "Glob",
  grep: "Grep",
  list: "List",
  patch: "Patch",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  todowrite: "TodoWrite",
  todoread: "TodoRead",
  task: "Task",
  skill: "Skill",
  codesearch: "CodeSearch",
};

/**
 * 每类工具取哪一个主参数进步骤摘要（原样透传，不做业务翻译，同 ADR-0042 决议 2）。
 * OpenCode 的入参是 camelCase（filePath / command / pattern …），与 Claude 的
 * snake_case 不同，所以单独一张表；没有主参数的工具（如 todowrite）留空。
 */
const TOOL_DETAIL_KEYS = {
  read: "filePath",
  edit: "filePath",
  write: "filePath",
  bash: "command",
  grep: "pattern",
  glob: "pattern",
  list: "path",
  webfetch: "url",
  websearch: "query",
  task: "description",
  skill: "name",
  codesearch: "query",
};

/**
 * `opencode run --format json` 的 argv：与 parseOpencodeEvent 是一对契约，缺一方
 * 就会把 JSONL 当纯文本灌进步骤流（或把纯文本喂给 JSON 解析器收到满屏 null）。
 *
 * @param {string} prompt
 * @returns {string[]}
 */
export function opencodeStreamArgs(prompt) {
  return ["run", "--format", "json", prompt];
}

/** 非负安全整数 token 计数；脏值按 0 处理，绝不把 NaN/负数带进用量。 */
function tokenCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** 工具 id 转显示名；未知工具首字母大写，且只保留前端能识别的标识符前缀。 */
function displayToolName(tool) {
  const cleaned = String(tool).trim();
  const lower = cleaned.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(TOOL_DISPLAY_NAMES, lower)) return TOOL_DISPLAY_NAMES[lower];
  const token = /^[A-Za-z][A-Za-z0-9_.-]*/.exec(cleaned);
  if (!token) return "Tool";
  return token[0][0].toUpperCase() + token[0].slice(1);
}

/** 摘工具主参数并压成单行展示（最长 120 字符，与 summarizeToolInput 同口径）。 */
function summarizeOpencodeTool(tool, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const key = Object.prototype.hasOwnProperty.call(TOOL_DETAIL_KEYS, tool.toLowerCase())
    ? TOOL_DETAIL_KEYS[tool.toLowerCase()]
    : null;
  if (!key) return null;
  const value = input[key];
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim().replace(/\s+/g, " ");
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

/** step_finish 的 tokens → 仪表盘「全价计费」口径（输入 + 输出 + 推理 + 缓存写，
 * 按 Claude 一致的口径略去打折的缓存读；OpenCode 的 input 本身不含缓存读写，
 * 实测 total = input + output + reasoning + cache.write + cache.read）。 */
function billedTokens(tokens) {
  const input = tokenCount(tokens?.input);
  const output = tokenCount(tokens?.output);
  const reasoning = tokenCount(tokens?.reasoning);
  const cacheWrite = tokenCount(tokens?.cache?.write);
  return input + output + reasoning + cacheWrite;
}

/** 从 error 事件里摘出可读死因（实测 data.message 才是正文，name 只是分类）。 */
function errorDiagnostic(ev) {
  const err = ev.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (typeof err?.data?.message === "string" && err.data.message.trim()) return err.data.message.trim();
  if (typeof err?.message === "string" && err.message.trim()) return err.message.trim();
  if (typeof ev.message === "string" && ev.message.trim()) return ev.message.trim();
  if (typeof err?.name === "string" && err.name.trim()) return err.name.trim();
  return "OpenCode reported an error";
}

/**
 * 把一行 `opencode run --format json` 事件转成仪表盘事件形状。
 *
 * 返回形状与 parseClaudeEvent / parseCodexEvent 一致：text / tool(+detail) /
 * tokens / error，其余（step_start、未知类型）返回 null —— 不往步骤流里塞噪声。
 *
 * @param {string} line
 * @returns {import("./run-cli-support.mjs").ParsedEvent | null}
 */
export function parseOpencodeEvent(line) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return null;
  }
  // JSON.parse("null") 会成功返回 null，必须先挡住再读属性。
  if (!ev || typeof ev !== "object") return null;

  if (ev.type === "text") {
    const text = ev.part?.text;
    if (typeof text !== "string" || text === "") return null;
    // 每条 text 事件是完整消息，不一定带尾换行；补一个换行避免连续消息粘成
    // 一行、也让 pdf 的 <<cv-html>> 行锚信封不会因前文没换行而失配（同 codex）。
    return { text: text.endsWith("\n") ? text : text + "\n" };
  }

  if (ev.type === "tool_use") {
    const part = ev.part;
    if (!part || typeof part !== "object" || typeof part.tool !== "string" || !part.tool.trim()) return null;
    // pending/running 只是同一个调用的中间态；完成后还有一条 completed，提前
    // 发会产生重复步骤行（工具参数也可能尚未到齐）。
    const status = part.state?.status;
    if (status && status !== "completed" && status !== "error") return null;
    const tool = displayToolName(part.tool);
    const detail = summarizeOpencodeTool(part.tool, part.state?.input);
    return detail ? { tool, detail } : { tool };
  }

  if (ev.type === "step_finish") {
    const tokens = billedTokens(ev.part?.tokens);
    return tokens > 0 ? { tokens } : null;
  }

  if (ev.type === "error") {
    return { error: errorDiagnostic(ev) };
  }

  return null;
}
