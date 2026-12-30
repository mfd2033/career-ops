import { spawn } from "node:child_process";
import fs from "node:fs";
import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { qwenworkExecutablePath } from "@/lib/qwenwork-local.mjs";
import {
  QWENWORK_DEFAULT_ACCOUNT_ID,
  addQwenworkAccount,
  getActiveQwenworkAccountId,
  hasQwenworkAccount,
  listQwenworkAccounts,
  qwenworkAccountUserDataDir,
  removeQwenworkAccount,
  setActiveQwenworkAccount,
} from "@/lib/qwenwork-accounts.mjs";

export const runtime = "nodejs";

// 千问办公多账号：账号登记表只回展示信息（别名 / 昵称 / 用户名 / 是否已登录），
// 绝不回传会话 token。新增账号 = 建一份隔离 userData 目录；登录在该账号自己的
// 千问办公窗口里完成（open 动作拉起 `QwenWorkCN.exe --user-data-dir=<目录>`）。
export async function GET() {
  const root = careerOpsRoot();
  return NextResponse.json({
    accounts: listQwenworkAccounts(root),
    activeAccountId: getActiveQwenworkAccountId(root),
  });
}

export async function POST(req: Request) {
  let body: { action?: unknown; alias?: unknown; id?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const root = careerOpsRoot();
  const action = typeof body.action === "string" ? body.action : "";
  if (action === "add") {
    try {
      const account = addQwenworkAccount(typeof body.alias === "string" ? body.alias : "", root);
      return NextResponse.json({ ok: true, account: { id: account.id, alias: account.alias } });
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  }
  if (action === "setActive") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!setActiveQwenworkAccount(id, root)) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true, activeAccountId: id });
  }
  if (action === "remove") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!/^qw-\d+$/.test(id)) return NextResponse.json({ error: "Invalid account id" }, { status: 400 });
    const ok = removeQwenworkAccount(id, root);
    return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "Account not found" }, { status: 404 });
  }
  if (action === "open") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!id || !hasQwenworkAccount(id, root)) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    if (process.platform !== "win32") {
      return NextResponse.json({ error: `Unsupported platform: ${process.platform}` }, { status: 501 });
    }
    const exe = qwenworkExecutablePath();
    if (!exe) {
      return NextResponse.json({ error: "千问办公未安装，找不到 QwenWorkCN.exe" }, { status: 409 });
    }
    // 只有新增账号带 --user-data-dir；默认账号走正常启动路径（已开着就聚焦已有窗口）。
    const args: string[] = [];
    if (id !== QWENWORK_DEFAULT_ACCOUNT_ID) {
      const dir = qwenworkAccountUserDataDir(id, root);
      fs.mkdirSync(dir, { recursive: true });
      args.push(`--user-data-dir=${dir}`);
    }
    try {
      const child = spawn(exe, args, { detached: true, stdio: "ignore" });
      child.unref();
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
    return NextResponse.json({ ok: true }, { status: 202 });
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
