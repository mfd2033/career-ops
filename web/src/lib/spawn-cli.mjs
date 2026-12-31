import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { platform } from "node:os";
import { codeartsSpawnEnv, prepareCodeartsRuntime } from "./codearts-runtime.mjs";
import { isQwenworkCli, qwenworkSpawnEnv } from "./qwenwork-runtime.mjs";

// Plain .mjs (same pattern as tracker-table.mjs/clean-chips.mjs) so
// tests/lib/spawn-cli.test.mjs can import it directly under Node. Import it with the
// .mjs extension included (e.g. "@/lib/spawn-cli.mjs") — unlike .ts files,
// which TypeScript resolves without an extension, ESM specifiers for plain
// JS modules must be fully specified.

/**
 * Is this path a `#!…node…` script rather than a native executable?
 *
 * Windows `spawn()` maps to CreateProcess, which needs an executable extension:
 * handing it an extensionless `#!/usr/bin/env node` script fails with ENOENT.
 * Both of CodeBuddy Code's channels ship exactly that (npm's `bin` map and
 * WorkBuddy's bundle — ADR-0053), so the spawn path, not each caller, has to
 * know how to start one. Exported for the lookup side of the same contract:
 * clis.ts's findBin asks this question BEFORE accepting an npm package's
 * extensionless entry, so "resolvable" and "spawnable" stay one fact.
 *
 * 千问办公的 qwen-code 入口是带 `#!` 的 `cli.js`（有扩展名），Windows 同样无法直接
 * spawn；因此这里把 `.js`/`.mjs`/`.cjs` 与「无扩展名 node 脚本」一视同仁——都要求
 * 首行是 node shebang 才认作 node 脚本，其它扩展名（`.exe`/`.cmd`/`.bat`/`.sh`）一律
 * 维持原判为「非 node 脚本」。
 *
 * @param {string} p
 * @returns {boolean}
 */
const NODE_SCRIPT_EXTS = new Set([".js", ".mjs", ".cjs"]);

export function isNodeScript(p) {
  const ext = path.extname(p).toLowerCase();
  if (ext && !NODE_SCRIPT_EXTS.has(ext)) return false;
  try {
    const fd = fs.openSync(p, "r");
    try {
      const buf = Buffer.alloc(128);
      const n = fs.readSync(fd, buf, 0, 128, 0);
      const firstLine = buf.subarray(0, n).toString("utf8").split("\n")[0];
      return firstLine.startsWith("#!") && /\bnode\b/.test(firstLine);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false; // unreadable/absent — spawn will report it far better than we can
  }
}

/**
 * How to actually RUN a resolved CLI entry: the command plus an argv prefix.
 *
 * `findBin` answers "what is on disk"; this answers "how do I start it". The
 * two differ on Windows precisely for the script entries above: `spawn()` maps
 * to CreateProcess, which needs an executable extension, so handing it a bare
 * node script fails with `ENOENT` (measured: CodeBuddy's bundled
 * `…\cli\bin\codebuddy --version` → ENOENT, while `node <that file> --version`
 * → `2.137.1`).
 *
 * It lives here rather than at the nine spawn sites because this module already
 * owns "run a headless CLI" — so the fix reaches every caller at once and no
 * route has to remember it. Anything that is NOT a node script is returned
 * untouched: a `.cmd`/`.bat` shim or a bash shim must not be handed to node,
 * which would fail in a different, quieter way.
 *
 * @param {string} binPath
 * @returns {{command: string, args: string[], env: Record<string, string>}}
 */
export function spawnTargetFor(binPath) {
  if (platform() !== "win32" || !isNodeScript(binPath)) {
    return { command: binPath, args: [], env: {} };
  }
  return {
    command: process.execPath,
    args: [binPath],
    // Ignored by a real `node`; required when the dashboard itself runs under
    // an Electron binary, where the same executable is node only under this
    // variable (that is how the vendor's own `buddycn.cmd` shim does it).
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}

/**
 * 剥离宿主导入的 agent-harness 环境变量，避免污染 worker 进程。
 *
 * 为什么在 spawn 处统一做：托盘/服务可能从别的 agent CLI 的 shell 里启动，从而继承
 * 一整块外部变量。2026-12-30 实测服务继承了 QwenWork harness 的
 * OPENCODE_DISABLE_PROJECT_CONFIG=true（仓库 opencode.json 的权限配置失效，
 * external_directory 请求被无界面模式自动拒绝）、OPENCODE_DB / XDG_DATA_HOME
 * （opencode 的会话和快照写进别人的数据库）。清理放在唯一 spawn 口，任何调用方
 * 都绕不过，也不会有人忘记。
 *
 * 保留 `OPENCODE_CONFIG`：Loomy 引擎的运行时配置由 career-ops 自己注入到该变量
 * （loomy-runtime.mjs），外部 harness 不会设置它。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function sanitizeWorkerEnv(env = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    const upper = key.toUpperCase();
    if (upper === "OPENCODE" || /^OPENCODE_(?!CONFIG$)/.test(upper)) continue;
    if (/^QWENWORK_/.test(upper)) continue;
    if (/^XDG_(DATA|CONFIG|CACHE|STATE)_HOME$/.test(upper)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * 启动这个入口时必须随环境带出的额外变量（不含调用方的 process.env）。
 *
 * 码道 CLI 正常经 codearts.cmd 包装器启动（包装器负责注入 KERNEL_ 与 OPENCODE_
 * 前缀的环境变量及数据目录）；career-ops 直接 spawn 真 exe，所以在这里补同一组
 * 环境变量，否则它会落到默认 %USERPROFILE%\.codeartsdoer 并报「文件夹未被信任」。
 * 探测（--version）与派发共用这一份，否则会出现「模型列出来了但 usable=false」的
 * 自相矛盾。
 *
 * @param {string} binPath
 * @param {Record<string, string | undefined>} [baseEnv] - 调用方合并好的环境；
 *   codearts 多账号时会带 CODEARTS_ACCOUNT_HOME（隔离数据/配置目录）
 * @returns {Record<string, string>}
 */
export function spawnEnvFor(binPath, baseEnv = {}) {
  const target = spawnTargetFor(binPath);
  const accountHome = typeof baseEnv?.CODEARTS_ACCOUNT_HOME === "string" ? baseEnv.CODEARTS_ACCOUNT_HOME : "";
  const codeartsEnv = isCodeartsBinary(binPath) ? codeartsSpawnEnv(binPath, accountHome) : {};
  return { ...target.env, ...codeartsEnv };
}

/**
 * Spawn a headless agent CLI with stdin closed.
 *
 * CLIs such as `codex exec` read additional prompt text from stdin when a pipe
 * is left open. A web request never supplies that extra input, so leaving the
 * default pipe open makes Codex wait forever without producing stdout. This is
 * the ONLY spawn path for CLI-invoking routes — every call site should use it
 * instead of `node:child_process`'s `spawn` directly, so the fix can't drift.
 *
 * It also replaces the `stdio: ["ignore", ...]` the apply planners used to spell
 * for the same reason — one mechanism means one place for this to be right.
 * The options type omits `stdio` on purpose: stdout/stderr must stay pipes for
 * every caller's stream handlers, and TypeScript keeps `child.stdout` non-null
 * only under that contract. `stdin` is still optional-chained so an untyped
 * caller passing `stdio` anyway degrades safely (null stdin) instead of throwing.
 *
 * The binPath must be a resolved entry (clis.ts's findBin()). A node-script
 * entry is run through the interpreter — see `spawnTargetFor`. A `.cmd`/`.bat`
 * shim must never reach here: routing those through `cmd.exe` truncates a
 * multi-line prompt at its first newline.
 *
 * @param {string} binPath
 * @param {string[]} args
 * @param {import("node:child_process").SpawnOptionsWithoutStdio} options
 */
export function spawnHeadlessCli(binPath, args, options) {
  const target = spawnTargetFor(binPath);
  const baseEnv = sanitizeWorkerEnv(options?.env ?? process.env);
  if (isCodeartsBinary(binPath)) {
    // 多账号隔离目录：确保该账号的 CLI 配置里有只读代理、且信任 worker 的 cwd。
    const accountHome =
      typeof baseEnv.CODEARTS_ACCOUNT_HOME === "string" ? baseEnv.CODEARTS_ACCOUNT_HOME : "";
    prepareCodeartsRuntime(binPath, options?.cwd, accountHome || undefined);
  }
  // 千问办公：凭据由 prepareQwenworkRuntime 按账号缓存在模块里，这里按当前入口
  // 与账号标记注入子进程环境。不写宿主 process.env，同批其它引擎的 resolveCli
  // 清不到它；多账号时调用方经 qwenworkAccountEnv 传入 CAREER_OPS_QWENWORK_ACCOUNT。
  const qwenworkAccount =
    typeof baseEnv.CAREER_OPS_QWENWORK_ACCOUNT === "string" ? baseEnv.CAREER_OPS_QWENWORK_ACCOUNT : "";
  const qwenworkEnv = isQwenworkCli(binPath) ? qwenworkSpawnEnv(qwenworkAccount) : {};
  // detached: true 让 CLI 成为独立进程组/session leader (POSIX)。
  // 终止时按进程组发信号才能连带杀掉 CLI 运行中派生的子进程。
  const child = spawn(target.command, [...target.args, ...args], {
    ...options,
    env: { ...baseEnv, ...spawnEnvFor(binPath, baseEnv), ...qwenworkEnv },
    detached: true,
  });
  child.stdin?.end();
  return child;
}

/** 这个入口是不是码道 CLI（真 exe 或它的 .cmd 包装器）。 */
function isCodeartsBinary(binPath) {
  // 码道 CLI 是 Windows 程序，路径可能带反斜杠；POSIX 的 path.basename 只认
  // 正斜杠，不先归一就会把整条 Windows 路径当成文件名，漏掉 KERNEL_* 环境注入。
  const base = path.basename(String(binPath ?? "").replace(/\\/g, "/")).toLowerCase();
  return base === "codearts.exe" || base === "codearts.cmd" || base === "codearts";
}

/**
 * 跨平台终止 CLI 进程树。
 *
 * 背景：Windows 上 child.kill("SIGTERM") 只终止直接子进程，CLI 在运行中
 * 派生的搜索/工具子进程不会随之退出，残留成孤儿进程持续占用 CPU ——
 * 页面刷新中断评估后曾观察到 13 个 Git find.exe 空转全盘扫描。终止必须
 * 按进程树进行：
 *   - Windows: taskkill /T /F 按 PID 递归终止整棵进程树。
 *   - POSIX: detached spawn 使 CLI 成为进程组 leader，负 PID 信号作用于
 *     整个进程组。
 * fire-and-forget（best-effort），失败静默忽略，与旧 kill 行为一致。
 */
export function terminateCli(child) {
  if (!child || typeof child.pid !== "number") return;
  try {
    if (platform() === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      return;
    }
    process.kill(-child.pid, "SIGTERM");
  } catch {
    /* 进程可能已自行退出，忽略 */
  }
}
