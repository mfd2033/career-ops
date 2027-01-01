import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { isValidLoomySession } from "@/lib/loomy-local.mjs";
import { listLoomyAccounts, readVault, resolveLoomyAccount } from "@/lib/quick-vault.mjs";

export const runtime = "nodejs";

/** 密钥库里的 Loomy 条目（只用到展示与校验 session 的字段）。 */
type LoomyKey = { id: string; name?: string; accountLabel?: string; key?: string };

// Loomy 多账号：只读密钥库（data/quick-eval.json），只回展示信息（名称 / 打码手机号），
// 绝不回传会话密钥。会话无效的条目不进菜单（选了也派发不出去）。
export async function GET() {
  const vault = readVault(careerOpsRoot());
  const usable = (k: LoomyKey | null) => Boolean(k) && isValidLoomySession(k?.key);
  const accounts = (listLoomyAccounts(vault) as LoomyKey[])
    .filter(usable)
    .map((k) => ({
      id: k.id,
      alias: k.name || k.accountLabel || k.id,
      ...(k.accountLabel ? { accountLabel: k.accountLabel } : {}),
    }));
  const active = resolveLoomyAccount(vault) as LoomyKey | null;
  return NextResponse.json({
    accounts,
    activeAccountId: active && usable(active) ? active.id : "",
  });
}
