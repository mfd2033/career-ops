import { spawn } from "node:child_process";
import path from "node:path";
import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { resolveCli } from "@/lib/clis";
import { ensureLauncherFile, launcherCommand } from "@/lib/cli-session.mjs";
import { hasCliTui, openTuiArgv } from "@/lib/cli-account-shared.mjs";
import { codebuddyAccountEnv, hasCodebuddyAccount } from "@/lib/codebuddy-accounts.mjs";

export const runtime = "nodejs";

// POST /api/clis/open-tui — 在终端里打开该引擎自身的交互会话。
//
// 只给「登录靠 TUI 斜杠命令、没有 login 子命令」的引擎用（目前是 CodeBuddy：
// 进入后由用户输入 /login、/logout）。与 /api/clis/switch-account 的区别：
// 那条会拼一条官方的非交互登录命令；这条只是把 CLI 本体拉起来，不代输任何命令，
// 因此也不承诺登录会完成，页面只提示「去窗口里操作」。
//
// 契约同前两条：引擎在白名单里、argv 由服务端拼、仅 Windows、202 = spawn 已发生。
export async function POST(req: Request) {
  let body: { cliId?: unknown; accountId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const cliId = typeof body.cliId === "string" ? body.cliId : "";
  const accountId = typeof body.accountId === "string" ? body.accountId : "";
  if (!hasCliTui(cliId)) {
    return NextResponse.json({ error: `Engine has no terminal entry: ${cliId || "(none)"}` }, { status: 400 });
  }
  // CodeBuddy 多账号：可指定在哪个账号的独立 home 里打开终端（空 = 当前账号）。
  if (cliId === "codebuddy" && accountId && !hasCodebuddyAccount(accountId, careerOpsRoot())) {
    return NextResponse.json({ error: `Unknown CodeBuddy account '${accountId}'` }, { status: 400 });
  }
  if (process.platform !== "win32") {
    return NextResponse.json({ error: `Unsupported platform: ${process.platform}` }, { status: 501 });
  }
  const resolved = await resolveCli(cliId);
  if (!resolved) {
    return NextResponse.json({ error: `Engine not installed: ${cliId}` }, { status: 409 });
  }
  const argv = openTuiArgv(cliId, resolved.binPath);
  if (!argv) {
    // 白名单与 argv 构造共用一份清单，落到这里说明清单漂移。
    return NextResponse.json({ error: "Could not build terminal command" }, { status: 500 });
  }
  const launcher = ensureLauncherFile(path.join(careerOpsRoot(), ".career-ops-web"), "open-tui.cmd");
  // binPath 可能是一段无扩展名的 node 脚本（CodeBuddy 即如此），直接交给 cmd 会
  // 报「不是内部或外部命令」；launcherCommand 统一换成「解释器 + 脚本路径」。
  const command = launcherCommand(argv);
  const child = spawn("cmd.exe", ["/c", "start", "career-ops terminal", launcher, command.command, ...command.args], {
    cwd: careerOpsRoot(),
    env: { ...process.env, ...command.env, ...codebuddyAccountEnv(cliId, accountId, careerOpsRoot()) },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return NextResponse.json({ ok: true }, { status: 202 });
}
