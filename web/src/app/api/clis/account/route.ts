import { NextResponse } from "next/server";
import { resolveCli } from "@/lib/clis";
import { readCliAccount } from "@/lib/cli-account.mjs";
import { hasCliAccount } from "@/lib/cli-account-shared.mjs";

export const dynamic = "force-dynamic";

// GET /api/clis/account?cli=<id> — 读一个引擎「当前登录的账号」。
//
// 账号是配置页「AI 引擎」卡里的一行状态，只在选中的引擎上取，不进入
// /api/clis 的全量检测（那里每个引擎已经要跑 --version，再叠一条状态命令
// 会让「重新检测」翻倍；而且账号比安装状态变得频繁得多，缓存会撒谎）。
//
// 契约：
//   - 没适配器的引擎 → 400（客户端有 hasCliAccount 先挡，这里是第二道）；
//   - 已装但状态命令与身份文件都答不上 → 200 + loggedIn:null + code:probe-failed，
//     页面显示「无法读取账号」，不冒充「未登录」；
//   - 只回身份字段，绝不回 token/密钥（解析层已收口）。
export async function GET(request: Request) {
  const cliId = new URL(request.url).searchParams.get("cli") ?? "";
  if (!hasCliAccount(cliId)) {
    return NextResponse.json({ error: "unknown-cli" }, { status: 400 });
  }
  const resolved = await resolveCli(cliId);
  if (!resolved) {
    return NextResponse.json({ error: "not-installed" }, { status: 409 });
  }
  return NextResponse.json(await readCliAccount({ cliId, binPath: resolved.binPath }));
}
