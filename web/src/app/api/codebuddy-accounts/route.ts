import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import {
  addCodebuddyAccount,
  getActiveCodebuddyAccountId,
  listCodebuddyAccounts,
  removeCodebuddyAccount,
  setActiveCodebuddyAccount,
} from "@/lib/codebuddy-accounts.mjs";

export const runtime = "nodejs";

// CodeBuddy CLI 多账号：账号登记表（只给展示信息——昵称/uid/是否有 auth，绝不返回 token）。
export async function GET() {
  const root = careerOpsRoot();
  return NextResponse.json({
    accounts: listCodebuddyAccounts(root),
    activeAccountId: getActiveCodebuddyAccountId(root),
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
      const a = addCodebuddyAccount(typeof body.alias === "string" ? body.alias : "", root);
      return NextResponse.json({ ok: true, account: { id: a.id, alias: a.alias } });
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  }
  if (action === "setActive") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!setActiveCodebuddyAccount(id, root)) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true, activeAccountId: id });
  }
  if (action === "remove") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!/^cb-\d+$/.test(id)) return NextResponse.json({ error: "Invalid account id" }, { status: 400 });
    const ok = removeCodebuddyAccount(id, root);
    return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "Account not found" }, { status: 404 });
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
