import { spawn } from "node:child_process";
import path from "node:path";
import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { resolveCli } from "@/lib/clis";
import {
  canResumeSession,
  ensureLauncherFile,
  isValidSessionId,
  launcherCommand,
  sessionResumeArgv,
  findOpencodeSessionByTitle,
  opencodeRunTitle,
  usesOpencodeSessions,
} from "@/lib/cli-session.mjs";

/**
 * 恢复窗口的启动器（.career-ops-web/open-session.cmd）落在仓库内固定目录；
 * 写入实现与账号切换入口共用 ensureLauncherFile，内容未变即跳过。
 */
function launcherPath(): string {
  return ensureLauncherFile(path.join(careerOpsRoot(), ".career-ops-web"), "open-session.cmd");
}

export const runtime = "nodejs";

// POST /api/open-cli-session — 在交互终端恢复一次 headless run 的 CLI 会话
// （工作器卡片「查看 CLI 会话」按钮的后端）。
//
// fire-and-forget 契约（照抄 /api/cv-pdf/open）：detached spawn + unref，返回的
// 202 只说明「spawn 已发生」，不承诺窗口已在前台。会话 id 由服务端 init 帧捕获
// 或 opencode 反查落台账而来，前端原样带回——但这不是信任边界：id 必须过
// isValidSessionId 白名单、引擎必须在 SESSION_RESUME_ARGS 清单内，凑不出的组合
// 一律 400（argv 逐元素传 spawn 不经 shell，本无注入面；白名单是终端包装器
// 二次解析那道防线的第二把锁）。
//
// 运行中的 opencode 卡片没有落盘的 sessionId（它要等终态才 `session list`），
// 前端退而带 runId 来：派发时已埋 `--title career-ops-<runId>`，这里现场按标题
// 精确反查。查不到（会话还没建出来 / 老 run 没有标题）回 404，前端据此给「稍后
// 再试」的短暂回执——不当作错误弹窗。
//
// cwd 必须是仓库根（careerOpsRoot）：claude/qoder 的会话按项目目录存档，与
// headless run（/api/run 的 spawn cwd）同一目录才能恢复到同一份会话。
export async function POST(req: Request) {
  let body: { sessionId?: unknown; cliId?: unknown; runId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const cliId = typeof body.cliId === "string" ? body.cliId : "";
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  const runId = typeof body.runId === "string" ? body.runId : "";
  if (!canResumeSession(cliId)) {
    return NextResponse.json({ error: `Engine does not support session resume: ${cliId || "(none)"}` }, { status: 400 });
  }
  // 只有 opencode（含经它运行的 loomy）能按 runId 现场解析（标题埋在派发
  // argv 里）；其他引擎没有 runId 这条路，缺 id 就是缺 id。
  const canResolveByRunId = usesOpencodeSessions(cliId) && isValidSessionId(runId);
  if (!isValidSessionId(sessionId) && !canResolveByRunId) {
    return NextResponse.json({ error: "Invalid session id" }, { status: 400 });
  }
  if (process.platform !== "win32") {
    // 仅声明支持的平台：终端拉起方式（Terminal.app / xterm 变体）因机而异，
    // 不猜。本仓库的实际运行面是 Windows 托盘壳。
    return NextResponse.json({ error: `Unsupported platform: ${process.platform}` }, { status: 501 });
  }
  const resolved = await resolveCli(cliId);
  if (!resolved) {
    return NextResponse.json({ error: `Engine not installed: ${cliId}` }, { status: 409 });
  }
  let targetSessionId = sessionId;
  if (!isValidSessionId(targetSessionId)) {
    const found = await findOpencodeSessionByTitle({
      binPath: resolved.binPath,
      title: opencodeRunTitle(runId),
    });
    if (!found) {
      // 会话尚未创建（运行中头几秒）或老 run 没埋标题：让前端显示「稍后再试」，
      // 而不是当成 400 这类参数错误。
      return NextResponse.json({ error: "Session not created yet", code: "session-not-ready" }, { status: 404 });
    }
    targetSessionId = found;
  }
  const argv = sessionResumeArgv(cliId, resolved.binPath, targetSessionId);
  if (!argv) {
    // resolveCli 与 argv 构造之间不可能分叉（同一清单），落到这里说明清单漂移
    return NextResponse.json({ error: "Could not build resume command" }, { status: 500 });
  }
  // cmd start：新控制台窗口跑交互 TUI（TUI 常驻，直到用户退出）。第一个带引号
  // 参数是窗口标题——标题必须含空格，否则 start 会把它当成程序名（实测踩过）；
  // 参数引用由 Node 的 cmd.exe 规则处理（含空格的 binPath 会被加引号）。
  // 不优先 wt：它的命令行对 `;`/引号有自己的二次解析，嵌套转义得不偿失。
  //
  // 程序和参数交给启动器 .cmd 转一手，而不是直接交给 start：start 用
  // `%COMSPEC% /K` 跑 .cmd，配合启动器里的 `exit`（成功）/`pause`（失败），
  // 才能做到「成功即关窗、失败把报错留在屏幕上」。直接把程序交给 start 时，
  // 失败同样是一闪而过，用户看不到任何原因。
  // 命令段过 launcherCommand：binPath 可能是无扩展名的 node 脚本（npm 全局 bin），
  // 直接落进 .cmd 就是「不是内部或外部命令」。
  const cwd = careerOpsRoot();
  const command = launcherCommand(argv);
  const child = spawn("cmd.exe", ["/c", "start", "career-ops session", launcherPath(), command.command, ...command.args], {
    cwd,
    env: { ...process.env, ...command.env },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return NextResponse.json({ ok: true }, { status: 202 });
}
