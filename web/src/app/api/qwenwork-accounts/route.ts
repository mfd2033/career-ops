import { spawn } from "node:child_process";
import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { qwenworkExecutablePath } from "@/lib/qwenwork-local.mjs";
import {
  addQwenworkAccount,
  getActiveQwenworkAccountId,
  hasQwenworkAccount,
  listQwenworkAccounts,
  removeQwenworkAccount,
  setActiveQwenworkAccount,
  warmQwenworkAesKeys,
} from "@/lib/qwenwork-accounts.mjs";

export const runtime = "nodejs";

// 千问办公多账号：账号登记表只回展示信息（别名 / 昵称 / 用户名 / 是否已登录），
// 绝不回传会话 token。千问办公 2.9.4 起不再接受 --user-data-dir 独立窗口，
// 所以多账号改为「登录态快照」：add = 把默认目录的当前登录态复制到该账号快照；
// open = 拉起官方单实例（已开着就聚焦已有窗口），不带 --user-data-dir。
export async function GET() {
  const root = careerOpsRoot();
  // 先异步解好各账号目录的 AES key（ADR-0098：请求路径禁止同步子进程），
  // 下面的同步读账号展示信息就只读文件、不再拉 PowerShell。
  await warmQwenworkAesKeys(root);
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
    await warmQwenworkAesKeys(root);
    const result = addQwenworkAccount(typeof body.alias === "string" ? body.alias : "", root);
    if (!result.ok) {
      if (result.reason === "no-auth") {
        return NextResponse.json({ error: "current-login-missing" }, { status: 409 });
      }
      return NextResponse.json({ error: result.reason || "snapshot-failed" }, { status: 500 });
    }
    const account = result.account;
    if (!account) {
      return NextResponse.json({ error: "snapshot-failed" }, { status: 500 });
    }
    return NextResponse.json({
      ok: true,
      updated: result.updated === true,
      account: { id: account.id, alias: account.alias },
    });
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
    // 千问办公只接受默认 userData 目录，带 --user-data-dir 会启动失败；
    // 这里统一拉起官方单实例，已开着就聚焦已有窗口（账号靠登记表切换）。
    try {
      const child = spawn(exe, [], { detached: true, stdio: "ignore" });
      child.unref();
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
    return NextResponse.json({ ok: true }, { status: 202 });
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
