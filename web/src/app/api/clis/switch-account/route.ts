import { spawn } from "node:child_process";
import path from "node:path";
import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { resolveCli } from "@/lib/clis";
import { ensureLauncherFile, launcherCommand } from "@/lib/cli-session.mjs";
import { hasCliAccount, switchAccountArgv } from "@/lib/cli-account-shared.mjs";

export const runtime = "nodejs";

// POST /api/clis/switch-account — 在新终端里打开该引擎自己的登录流程。
//
// 为什么是终端而不是页内表单：这些 CLI 的登录是浏览器 OAuth / 设备码，只有 CLI
// 自己能完成；页面若自己接 OAuth 就得保管凭据，还与 CLI 的 keychain、配置文件
// 形成第二套真相。所以这里只负责「把官方登录命令放进一个可见终端」，凭据始终
// 只躺在 CLI 自己的存储里，本服务和页面都不保存任何账号信息。
//
// 契约（照抄 /api/open-cli-session 的 fire-and-forget）：
//   - CLI 必须在账号适配器白名单里，argv 由服务端拼，客户端无法注入命令；
//   - 只支持 Windows（终端拉起方式是机而异的，本仓库的实际运行面是 Windows 托盘壳）；
//   - 202 只说明「spawn 已发生」，不承诺窗口已在前台；页面据此提示用户完成登录后刷新。
export async function POST(req: Request) {
  let body: { cliId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const cliId = typeof body.cliId === "string" ? body.cliId : "";
  if (!hasCliAccount(cliId)) {
    return NextResponse.json({ error: `Engine has no account adapter: ${cliId || "(none)"}` }, { status: 400 });
  }
  if (process.platform !== "win32") {
    return NextResponse.json({ error: `Unsupported platform: ${process.platform}` }, { status: 501 });
  }
  const resolved = await resolveCli(cliId);
  if (!resolved) {
    return NextResponse.json({ error: `Engine not installed: ${cliId}` }, { status: 409 });
  }
  const argv = switchAccountArgv(cliId, resolved.binPath);
  if (!argv) {
    // resolveCli 与 argv 构造共用同一份白名单，落到这里说明清单漂移。
    return NextResponse.json({ error: "Could not build login command" }, { status: 500 });
  }
  const launcher = ensureLauncherFile(path.join(careerOpsRoot(), ".career-ops-web"), "switch-account.cmd");
  // 与 open-cli-session 相同的拉起方式：cmd start 新窗口 + 启动器转一手
  // （成功关窗、失败留在屏幕上），不和 wt 的二次解析打交道。
  // 命令段同样过 launcherCommand：binPath 可能是无扩展名的 node 脚本。
  const command = launcherCommand(argv);
  const child = spawn("cmd.exe", ["/c", "start", "career-ops login", launcher, command.command, ...command.args], {
    cwd: careerOpsRoot(),
    env: { ...process.env, ...command.env },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return NextResponse.json({ ok: true }, { status: 202 });
}
