import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import {
  addCodeartsAccount,
  getActiveCodeartsAccountId,
  listCodeartsAccounts,
  removeCodeartsAccount,
  setActiveCodeartsAccount,
} from "@/lib/codearts-accounts.mjs";

export const runtime = "nodejs";

// CodeArts（码道 CLI）多账号：账号登记表只回展示信息（别名 / AK 尾号 / 是否已配置），
// 绝不回传 Secret Access Key。新增账号 = 上传华为云 credentials.csv（前端读成文本 → csv 字段）。
export async function GET() {
  const root = careerOpsRoot();
  return NextResponse.json({
    accounts: listCodeartsAccounts(root),
    activeAccountId: getActiveCodeartsAccountId(root),
  });
}

export async function POST(req: Request) {
  let body: { action?: unknown; alias?: unknown; csv?: unknown; id?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const root = careerOpsRoot();
  const action = typeof body.action === "string" ? body.action : "";
  if (action === "add") {
    try {
      const account = addCodeartsAccount(
        { csv: body.csv, alias: typeof body.alias === "string" ? body.alias : "" },
        root,
      );
      return NextResponse.json({ ok: true, account });
    } catch (e) {
      const code = e && typeof e === "object" && "code" in e ? String(e.code) : "";
      if (code === "invalid-csv") {
        return NextResponse.json({ error: "invalid-csv" }, { status: 400 });
      }
      if (code === "duplicate") {
        const alias = e && typeof e === "object" && "alias" in e ? String(e.alias ?? "") : "";
        return NextResponse.json({ error: "duplicate", alias }, { status: 409 });
      }
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  }
  if (action === "setActive") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!setActiveCodeartsAccount(id, root)) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true, activeAccountId: id });
  }
  if (action === "remove") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!/^ca-\d+$/.test(id)) return NextResponse.json({ error: "Invalid account id" }, { status: 400 });
    const ok = removeCodeartsAccount(id, root);
    return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "Account not found" }, { status: 404 });
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
