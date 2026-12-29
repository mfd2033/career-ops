// cli-session.mjs 的单元测试（node --test）。
// 锁定：恢复 argv 形状、session id 白名单、init 帧提取、opencode 反查。
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SESSION_RESUME_ARGS,
  canViewSession,
  canResumeSession,
  usesOpencodeSessions,
  isValidSessionId,
  sessionResumeArgv,
  extractClaudeSessionId,
  opencodeRunTitle,
  OPENCODE_TITLE_PREFIX,
  findOpencodeSessionByTitle,
  SESSION_LAUNCHER_CMD,
  launcherCommand,
} from "../../src/lib/cli-session.mjs";

describe("canResumeSession", () => {
  it("支持清单内的引擎", () => {
    for (const id of Object.keys(SESSION_RESUME_ARGS)) assert.equal(canResumeSession(id), true);
    assert.equal(canResumeSession("loomy"), true, "loomy 经 opencode 运行，应支持会话恢复");
  });
  it("清单外 / 缺失返回 false", () => {
    assert.equal(canResumeSession("codex"), false);
    assert.equal(canResumeSession("gemini"), false);
    assert.equal(canResumeSession(undefined), false);
    assert.equal(canResumeSession(""), false);
    // Object.hasOwn 防原型链：constructor 这类键不算支持
    assert.equal(canResumeSession("constructor"), false);
  });
});

describe("canViewSession（按钮自守卫）", () => {
  const UUID = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
  const RUN_ID = "5b0f1e2a-9c3d-4e5f-8a1b-2c3d4e5f6a7b";

  it("终态 + 有 sessionId → 显示（原有行为不变）", () => {
    for (const status of ["done", "error"]) {
      assert.equal(canViewSession({ status, cliId: "claude", sessionId: UUID }), true);
      assert.equal(canViewSession({ status, cliId: "opencode", sessionId: "ses_e405af519ffeZanSoMNrAmtzc4" }), true);
    }
  });
  it("qwenwork：终态 + 有 sessionId → 显示（2026-12-29 接入会话恢复）", () => {
    assert.equal(canViewSession({ status: "done", cliId: "qwenwork", sessionId: UUID }), true);
    assert.equal(canViewSession({ status: "error", cliId: "qwenwork", sessionId: UUID }), true);
  });
  it("运行中 + 已有 sessionId（claude/qoder-cn 的 init 帧）→ 显示", () => {
    assert.equal(canViewSession({ status: "running", cliId: "claude", sessionId: UUID }), true);
    assert.equal(canViewSession({ status: "running", cliId: "qoder-cn", sessionId: UUID }), true);
    // codebuddy：stream-json 与 claude 同形，init 帧同样带 session_id（2026-11-16
    // 实测闭环收录，见 cli-session-shared.mjs 的注释）。
    assert.equal(canViewSession({ status: "running", cliId: "codebuddy", sessionId: UUID }), true);
    assert.equal(canViewSession({ status: "done", cliId: "codebuddy", sessionId: UUID }), true);
  });
  it("运行中 opencode 无 sessionId 但有合法 runId → 显示（服务端按标题反查）", () => {
    assert.equal(canViewSession({ status: "running", cliId: "opencode", runId: RUN_ID }), true);
    // loomy 经 opencode 运行，同样走 --title / runId 反查
    assert.equal(canViewSession({ status: "running", cliId: "loomy", runId: RUN_ID }), true);
  });
  it("终态 loomy 反查到 sessionId 后显示", () => {
    assert.equal(canViewSession({ status: "done", cliId: "loomy", sessionId: "ses_e405af519ffeZanSoMNrAmtzc4" }), true);
    assert.equal(canViewSession({ status: "done", cliId: "loomy", runId: RUN_ID }), false);
  });
  it("usesOpencodeSessions：只有 opencode 与 loomy 为真", () => {
    assert.equal(usesOpencodeSessions("opencode"), true);
    assert.equal(usesOpencodeSessions("loomy"), true);
    assert.equal(usesOpencodeSessions("claude"), false);
    assert.equal(usesOpencodeSessions(undefined), false);
  });
  it("运行中 opencode 缺 runId / runId 非法 → 不显示", () => {
    assert.equal(canViewSession({ status: "running", cliId: "opencode" }), false);
    assert.equal(canViewSession({ status: "running", cliId: "opencode", runId: "short" }), false);
    assert.equal(canViewSession({ status: "running", cliId: "opencode", runId: "abc;rm -rf" }), false);
  });
  it("运行中但其他引擎缺 sessionId → 不显示（init 帧还没到，给了也点不开）", () => {
    assert.equal(canViewSession({ status: "running", cliId: "claude", runId: RUN_ID }), false);
    assert.equal(canViewSession({ status: "running", cliId: "qoder-cn", runId: RUN_ID }), false);
  });
  it("排队中永不给：进程都没起", () => {
    assert.equal(canViewSession({ status: "queued", cliId: "claude", sessionId: UUID }), false);
    assert.equal(canViewSession({ status: "queued", cliId: "opencode", runId: RUN_ID }), false);
  });
  it("引擎不支持 / 状态缺失 → 不显示", () => {
    assert.equal(canViewSession({ status: "done", cliId: "codex", sessionId: UUID }), false);
    assert.equal(canViewSession({ status: undefined, cliId: "claude", sessionId: UUID }), false);
    assert.equal(canViewSession({}), false);
    assert.equal(canViewSession(undefined), false);
  });
});

describe("SESSION_LAUNCHER_CMD（失败留窗的启动器）", () => {
  const lines = SESSION_LAUNCHER_CMD.split("\r\n");

  it("CRLF 行尾、以 @echo off 开头", () => {
    assert.ok(SESSION_LAUNCHER_CMD.includes("\r\n"), "cmd 脚本必须用 CRLF");
    assert.equal(lines[0], "@echo off");
  });
  it("整串参数原样传给 CLI", () => {
    assert.ok(lines.includes("call %*"));
  });
  it("成功关窗（errorlevel < 1 时 exit），失败留窗（echo + pause）", () => {
    const exitAt = lines.indexOf("if not errorlevel 1 exit");
    const pauseAt = lines.indexOf("pause");
    assert.ok(exitAt > 0, "缺少成功分支的 exit");
    assert.ok(pauseAt > exitAt, "pause 必须在 exit 分支之后，否则成功也会被留住");
    assert.ok(lines.some((l) => l.includes("session resume failed")), "失败时要打印原因");
  });
  it("纯 ASCII：控制台代码页不保证是 UTF-8", () => {
    assert.equal(/[^\x00-\x7F]/.test(SESSION_LAUNCHER_CMD), false);
  });
});

describe("launcherCommand（.cmd 启动器里的命令段）", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "career-ops-launcher-cmd-"));

  // 回归（2026-12-17 实测）：resolveCli() 给的入口可以是无扩展名的 node 脚本
  // （CodeBuddy 的 npm 全局 bin 就这形态），直接落到启动器里就是
  // 「不是内部或外部命令」——cmd 的 call/start 只认 .exe/.com/.bat/.cmd。
  it("node 脚本入口换成解释器 + 脚本路径，并带上 ELECTRON_RUN_AS_NODE", () => {
    const tmp = dir();
    try {
      const script = path.join(tmp, "codebuddy");
      fs.writeFileSync(script, "#!/usr/bin/env node\n");
      const command = launcherCommand([script, "--version"]);
      if (process.platform === "win32") {
        assert.equal(command.command, process.execPath, "node 脚本必须交给解释器执行");
        assert.deepEqual(command.args, [script, "--version"], "CLI 参数要原样跟在脚本之后");
        assert.equal(command.env.ELECTRON_RUN_AS_NODE, "1", "托盘里 execPath 是 Electron 本体");
      } else {
        assert.equal(command.command, script, "POSIX 直接跑 shebang 脚本");
        assert.deepEqual(command.args, ["--version"]);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("原生可执行文件原样透传，参数顺序不变", () => {
    const exe = path.join("C:\\cc", "claude.exe");
    const command = launcherCommand([exe, "auth", "login"]);
    assert.equal(command.command, exe);
    assert.deepEqual(command.args, ["auth", "login"]);
    assert.deepEqual(command.env, {});
  });
});

describe("isValidSessionId", () => {
  it("uuid 与 ses_ 前缀均通过", () => {
    assert.equal(isValidSessionId("a1b2c3d4-e5f6-7890-abcd-ef1234567890"), true);
    assert.equal(isValidSessionId("ses_e405af519ffeZanSoMNrAmtzc4"), true);
  });
  it("元字符 / 过短 / 过长 / 非字符串一律拒绝", () => {
    assert.equal(isValidSessionId("abc;rm -rf"), false); // 分号：终端包装器元字符
    assert.equal(isValidSessionId("short"), false); // < 8
    assert.equal(isValidSessionId("a".repeat(129)), false);
    assert.equal(isValidSessionId(undefined), false);
    assert.equal(isValidSessionId(123), false);
    assert.equal(isValidSessionId("空格 不行"), false);
  });
});

describe("sessionResumeArgv", () => {
  const BIN = "D:\\node_global\\claude.exe";
  it("claude → --resume", () => {
    assert.deepEqual(sessionResumeArgv("claude", BIN, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"), [
      BIN,
      "--resume",
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    ]);
  });
  it("qoder-cn → -r", () => {
    assert.deepEqual(sessionResumeArgv("qoder-cn", BIN, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"), [
      BIN,
      "-r",
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    ]);
  });
  // 回归：`run -i -s <id>` 不带 message 时初始化完即退出（窗口一闪而过），
  // 顶层 `--session` 才是驻留 TUI 的恢复入口。
  it("opencode → --session（顶层 TUI 继续该会话）", () => {
    assert.deepEqual(sessionResumeArgv("opencode", BIN, "ses_e405af519ffeZanSoMNrAmtzc4"), [
      BIN,
      "--session",
      "ses_e405af519ffeZanSoMNrAmtzc4",
    ]);
  });
  it("loomy → --session（经 opencode 的同一恢复入口）", () => {
    assert.deepEqual(sessionResumeArgv("loomy", BIN, "ses_e405af519ffeZanSoMNrAmtzc4"), [
      BIN,
      "--session",
      "ses_e405af519ffeZanSoMNrAmtzc4",
    ]);
  });
  // 2026-11-16 实测闭环（v2.184.0）：--session-id 派发 + --resume 续聊记忆延续；
  // 阴性对照报 "No conversation found"，不静默新开。
  it("codebuddy → --resume", () => {
    assert.deepEqual(sessionResumeArgv("codebuddy", BIN, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"), [
      BIN,
      "--resume",
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    ]);
  });
  // 2026-12-29：qwen-code（千问办公）`-r/--resume <id>` 按 ID 恢复，与 claude 同形。
  it("qwenwork → --resume", () => {
    assert.deepEqual(sessionResumeArgv("qwenwork", BIN, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"), [
      BIN,
      "--resume",
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    ]);
  });
  it("不支持的引擎 / 非法 id / 空 binPath 一律 null", () => {
    assert.equal(sessionResumeArgv("codex", BIN, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"), null);
    assert.equal(sessionResumeArgv("claude", BIN, "short"), null);
    assert.equal(sessionResumeArgv("claude", "", "a1b2c3d4-e5f6-7890-abcd-ef1234567890"), null);
    assert.equal(sessionResumeArgv("claude", undefined, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"), null);
  });
});

describe("extractClaudeSessionId", () => {
  const initFrame = JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    tools: ["Bash"],
  });
  it("init 帧提取 session_id", () => {
    assert.equal(extractClaudeSessionId(initFrame), "a1b2c3d4-e5f6-7890-abcd-ef1234567890");
  });
  it("assistant / result / stream_event 帧返回 null", () => {
    assert.equal(extractClaudeSessionId(JSON.stringify({ type: "assistant", session_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890" })), null);
    assert.equal(extractClaudeSessionId(JSON.stringify({ type: "result", subtype: "success" })), null);
  });
  it("init 帧缺 session_id / 格式非法返回 null", () => {
    assert.equal(extractClaudeSessionId(JSON.stringify({ type: "system", subtype: "init" })), null);
    assert.equal(extractClaudeSessionId(JSON.stringify({ type: "system", subtype: "init", session_id: "xx" })), null);
    assert.equal(extractClaudeSessionId(JSON.stringify({ type: "system", subtype: "init", session_id: 42 })), null);
  });
  it("坏 JSON / 空行 / 标量返回 null", () => {
    assert.equal(extractClaudeSessionId("not json"), null);
    assert.equal(extractClaudeSessionId(""), null);
    assert.equal(extractClaudeSessionId("null"), null);
    assert.equal(extractClaudeSessionId("42"), null);
  });
  it("opencode 结构化事件顶层 sessionID 可提取（首帧即可广播）", () => {
    const sid = "ses_e405af519ffeZanSoMNrAmtzc4";
    const events = [
      { type: "step_start", sessionID: sid, part: { type: "step-start" } },
      { type: "tool_use", sessionID: sid, part: { type: "tool", tool: "read" } },
      { type: "text", sessionID: sid, part: { type: "text", text: "done" } },
      { type: "error", sessionID: sid, error: { name: "UnknownError", data: { message: "boom" } } },
    ];
    for (const ev of events) assert.equal(extractClaudeSessionId(JSON.stringify(ev)), sid);
  });
  it("opencode 缺失 / 非法 sessionID 返回 null", () => {
    assert.equal(extractClaudeSessionId(JSON.stringify({ type: "text", sessionID: "short" })), null);
    assert.equal(extractClaudeSessionId(JSON.stringify({ type: "text", sessionID: 42 })), null);
    assert.equal(extractClaudeSessionId(JSON.stringify({ type: "text", part: { text: "hi" } })), null);
  });
});

describe("opencodeRunTitle", () => {
  it("前缀 + runId，两端共用一个构造", () => {
    assert.equal(opencodeRunTitle("abc-123"), `${OPENCODE_TITLE_PREFIX}abc-123`);
    assert.match(opencodeRunTitle("abc-123"), /^career-ops-abc-123$/);
  });
});

describe("findOpencodeSessionByTitle", () => {
  const BIN = "D:\\node_global\\opencode.exe";
  const sessions = [
    { id: "ses_aaaaaaaaaaaaaaaaaaaaaaaa", title: "别的会话", created: 1 },
    { id: "ses_bbbbbbbbbbbbbbbbbbbbbbbb", title: "career-ops-run-1", created: 2 },
  ];
  it("title 精确命中返回会话 id", async () => {
    const execFileFn = async () => ({ stdout: JSON.stringify(sessions) });
    assert.equal(await findOpencodeSessionByTitle({ binPath: BIN, title: "career-ops-run-1", execFileFn }), "ses_bbbbbbbbbbbbbbbbbbbbbbbb");
  });
  it("找不到 / id 非法返回 null", async () => {
    const execFileFn = async () => ({ stdout: JSON.stringify(sessions) });
    assert.equal(await findOpencodeSessionByTitle({ binPath: BIN, title: "career-ops-run-9", execFileFn }), null);
    const bad = [{ id: "bad;id", title: "career-ops-run-1" }];
    assert.equal(await findOpencodeSessionByTitle({ binPath: BIN, title: "career-ops-run-1", execFileFn: async () => ({ stdout: JSON.stringify(bad) }) }), null);
  });
  it("非 JSON / 非数组 / 子进程失败返回 null，不抛", async () => {
    assert.equal(await findOpencodeSessionByTitle({ binPath: BIN, title: "x", execFileFn: async () => ({ stdout: "boom" }) }), null);
    assert.equal(await findOpencodeSessionByTitle({ binPath: BIN, title: "x", execFileFn: async () => ({ stdout: '{"a":1}' }) }), null);
    assert.equal(await findOpencodeSessionByTitle({ binPath: BIN, title: "x", execFileFn: async () => { throw new Error("spawn fail"); } }), null);
  });
  it("空参守卫", async () => {
    assert.equal(await findOpencodeSessionByTitle({ binPath: "", title: "x" }), null);
    assert.equal(await findOpencodeSessionByTitle({ binPath: BIN, title: "" }), null);
  });
});

describe("loomy 会话接线守卫", () => {
  it("派发与终端恢复路由用 usesOpencodeSessions 覆盖 loomy，不再只认 opencode 字面量", () => {
    const runRoute = fs.readFileSync(new URL("../../src/app/api/run/route.ts", import.meta.url), "utf8");
    const openRoute = fs.readFileSync(new URL("../../src/app/api/open-cli-session/route.ts", import.meta.url), "utf8");
    assert.ok(
      (runRoute.match(/if \(usesOpencodeSessions\(cliId\)\)/g) || []).length >= 2,
      "run 路由的 --title 注入与终态会话反查都必须覆盖 loomy",
    );
    assert.equal(runRoute.includes('cliId === "opencode"'), false, "run 路由仍有只认 opencode 的分支");
    assert.ok(openRoute.includes("usesOpencodeSessions(cliId)"), "open-cli-session 未覆盖 loomy 的 runId 解析");
    assert.equal(openRoute.includes('cliId === "opencode"'), false, "open-cli-session 仍有只认 opencode 的分支");
  });
});
