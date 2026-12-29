// cli-session-shared.mjs — 会话恢复的纯逻辑部分（零 node 依赖）。
//
// 单独成文件的原因：client 组件（cli-session-button.tsx）要与后端 API 共用
// 「哪些引擎支持恢复 + 恢复 argv 怎么拼」这份事实，而 cli-session.mjs 顶层
// import 了 node:child_process（opencode 反查的子进程）——直接 import 会把
// node 内置模块拖进浏览器 chunk，next build 报
// "the chunking context does not support external modules"。
// 后端专属的部分（execFile 反查）留在 cli-session.mjs 并 re-export 这里。

/**
 * 各引擎「在交互终端恢复指定会话」的 argv（binPath 之后的部分）。
 * 来源：本机实测 `--help` + headless 闭环 ——
 *   - claude:     `-r, --resume [value]`（TUI）；headless -p 默认不持久化会话，
 *                 派发必须带 `--session-id <uuid>` 会话才落盘（/api/run 负责）。
 *   - qoder-cn:   `-r, --resume [id]`（TUI，与 claude 同形）；同样需要派发时
 *                 `--session-id`（同一次实测闭环验证）。
 *   - opencode:   `--session <id>`（顶层 TUI 直接继续该会话）。
 *                 **不要用 `run -i -s <id>`**：`run` 子命令没有 message 时初始化完即
 *                 退出（2026-11-09 实测 exit 0，约 1.5s，窗口一闪而过）；`-i` 是
 *                 「在 run 里开分屏」而不是「打开 TUI」。顶层 `-s/--session` 才是
 *                 与 claude `--resume` 同义的入口，实测窗口驻留。
 *   - codebuddy:  `-r, --resume [sessionId]`（与 claude 同形）。
 *                 2026-11-16 实测闭环（v2.184.0）：`-p --session-id <uuid>` 派发 →
 *                 `--resume <同一uuid> -p` 续聊成功延续记忆；阴性对照（不存在的
 *                 uuid）报 "No conversation found with session ID"，不会静默新开。
 * 恢复 cwd 必须与 headless run 相同（仓库根）：claude/qoder 的会话按项目目录存。
 */
export const SESSION_RESUME_ARGS = Object.freeze({
  claude: (sessionId) => ["--resume", sessionId],
  "qoder-cn": (sessionId) => ["-r", sessionId],
  opencode: (sessionId) => ["--session", sessionId],
  // loomy 经本机 opencode 运行（OPENCODE_CONFIG 指向 Loomy provider），会话
  // 同样存 opencode 会话库，恢复入口与 opencode 一致。
  loomy: (sessionId) => ["--session", sessionId],
  codebuddy: (sessionId) => ["--resume", sessionId],
  // 千问办公捆绑的 qwen-code：`-r, --resume <id>` 按 ID 恢复（与 claude 同形）。
  // 2026-12-29 实测 `--help`：存在 `-r/--resume <id>`、`--session-id <id>`、
  // `--chat-recording`；派发侧同样靠 `--session-id` 落盘，恢复入口即 `--resume`。
  qwenwork: (sessionId) => ["--resume", sessionId],
});

/** 该引擎是否支持恢复会话（前端按钮自守卫与后端 API 校验共用）。 */
export function canResumeSession(cliId) {
  return typeof cliId === "string" && Object.hasOwn(SESSION_RESUME_ARGS, cliId);
}

/**
 * 该引擎是否走 opencode 的会话机制：派发时埋 `--title career-ops-<runId>`，
 * 会话 id 优先从 `--format json` 事件的顶层 `sessionID` 即时捕获（运行中即可得），
 * 终态后/运行中兜底凭标题 `session list` 反查；不走 claude 系的 `--session-id`。
 * loomy 经 opencode 运行，同样适用。
 */
export function usesOpencodeSessions(cliId) {
  return cliId === "opencode" || cliId === "loomy";
}

/**
 * 会话 id 的白名单校验：uuid（claude/qoder）与 `ses_<base62>`（opencode）都落在
 * `[A-Za-z0-9_-]` 内。它作为独立 argv 元素传给 spawn（不经 shell），本就无注入面；
 * 校验是第二道防线——wt/cmd 这类终端包装器对 `;`、空格等元字符有自己的二次解析。
 * @param {string} id
 * @returns {boolean}
 */
export function isValidSessionId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(id);
}

/**
 * 构造恢复 argv；引擎不支持或 id 非法时返回 null（调用方据此拒绝，不拼命令）。
 * @param {string} cliId
 * @param {string} binPath - resolveCli 解析出的引擎二进制绝对路径
 * @param {string} sessionId
 * @returns {string[] | null}
 */
export function sessionResumeArgv(cliId, binPath, sessionId) {
  if (!canResumeSession(cliId) || !isValidSessionId(sessionId) || typeof binPath !== "string" || !binPath) {
    return null;
  }
  return [binPath, ...SESSION_RESUME_ARGS[cliId](sessionId)];
}

/**
 * 「查看 CLI 会话」按钮的自守卫：什么时候给出这个入口。
 *
 * 纯逻辑放这里而不是组件里，好让 node --test 直接覆盖（组件里只剩委托）。
 *
 * - 排队中永不给：进程都没起，没有会话可恢复。
 * - 有 sessionId（claude/qoder-cn 的 init 帧、opencode/loomy 结构化事件的
 *   sessionID 或终态反查结果）→ 给。
 * - 运行中的 opencode/loomy 卡还没拿到 sessionId（首个事件尚未到达的瞬间），
 *   但派发时已埋 `--title career-ops-<runId>`，服务端可凭 runId 现场解析，
 *   所以只要有 runId 也给。其余引擎运行中缺 id 一律不给：那是 init 帧还没到，
 *   给了也点不开。
 *
 * @param {{status?: string, cliId?: string, sessionId?: string, runId?: string}} job
 * @returns {boolean}
 */
export function canViewSession(job) {
  const status = job?.status;
  if (status !== "running" && status !== "done" && status !== "error") return false;
  if (!canResumeSession(job.cliId)) return false;
  if (typeof job.sessionId === "string" && job.sessionId) return true;
  return status === "running" && usesOpencodeSessions(job.cliId) && isValidSessionId(job.runId);
}

/**
 * 从结构化事件行提取会话 id：claude 系（claude/qoder-cn/codebuddy）看
 * `system/init` 帧的 `session_id`；opencode（含 loomy）每条事件顶层都带
 * `sessionID`（首帧 step_start 即可拿到，运行中就能广播）。
 * 非 JSON、缺字段、格式不合法一律 null——调用方拿 null 就当「无会话」，
 * 不重试、不猜。
 * @param {string} line - 子进程 stdout 的一行
 * @returns {string | null}
 */
export function extractClaudeSessionId(line) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return null;
  }
  if (!ev || typeof ev !== "object") return null;
  if (ev.type === "system" && ev.subtype === "init") {
    return isValidSessionId(ev.session_id) ? ev.session_id : null;
  }
  return isValidSessionId(ev.sessionID) ? ev.sessionID : null;
}

/** opencode 派发时埋的会话标题前缀；反查凭完整标题精确匹配。 */
export const OPENCODE_TITLE_PREFIX = "career-ops-";

/** opencode 本次 run 的会话标题（派发 argv 与终态反查共用一个构造，杜绝漂移）。 */
export function opencodeRunTitle(runId) {
  return `${OPENCODE_TITLE_PREFIX}${runId}`;
}
