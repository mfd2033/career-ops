// quick-config — 快评密钥库的读写（仅服务端，ADR-0083）。
//
// 隔离原则不变：快评配置与 CLI 评估配置（career-ops:config / /api/clis）完全分离。
//
// 密钥安全（决议 3 延伸）：明文密钥只写进 gitignore 的 data/quick-eval.json，
// GET 只回库视图（打码串，不可还原），任何响应不含 apiKey。
// 写路径唯一：带 action 的 PUT（add/update/remove/activate）；旧的「单密钥
// 整体覆盖」兼容分支已随密钥库 UI 接线收口删除（ADR-0083 工单 03）。
import { NextRequest, NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import {
  readVault,
  writeVault,
  vaultView,
  vaultSyncLoomy,
  applyVaultAction,
  VaultError,
} from "@/lib/quick-vault.mjs";
import { readLoomyLocalAccount, resetLoomyLocalCache } from "@/lib/loomy-local.mjs";
import { resetLoomyModelCache } from "@/lib/loomy-runtime.mjs";
import { logOperation } from "@/lib/op-log-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// action → HTTP 状态映射：库语义错误不能都糊成 400。
const ERROR_STATUS: Record<string, number> = {
  keyNotFound: 404,
  keyRequired: 400,
  idRequired: 400,
  unknownAction: 400,
  loomySessionInvalid: 400,
};

/** 本机 Loomy 登录态摘要（只给昵称与打码手机号，绝不含 session）。 */
function localLoomyStatus() {
  const account = readLoomyLocalAccount();
  return {
    loggedIn: Boolean(account),
    name: account?.nickname || "",
    maskedPhone: account?.maskedPhone || "",
  };
}

/**
 * 读库并自动并入本机 Loomy 已登录账号（按 userId / session 去重；库里没有使用中
 * 密钥时第一条自动启用）。返回值只有打码视图，明文只落在 data/quick-eval.json。
 */
function readSyncedVault(root: string): { vault: ReturnType<typeof readVault>; changed: boolean } {
  const account = readLoomyLocalAccount();
  const vault = readVault(root);
  if (!account) return { vault, changed: false };
  const synced = vaultSyncLoomy(vault, account);
  if (!synced.changed) return { vault, changed: false };
  writeVault(root, synced.vault);
  return { vault: synced.vault, changed: true };
}

export async function GET(req?: Request) {
  const root = careerOpsRoot();
  // 「重新读取」：丢弃本机账号缓存重读一次（DPAPI 解密失败后也能手动重试）。
  if (req && new URL(req.url).searchParams.get("refresh") === "1") resetLoomyLocalCache();
  const { vault, changed } = readSyncedVault(root);
  if (changed) {
    // 自动导入本机账号也是一次库变更：记台账，只记动作，不含账号信息。
    logOperation({
      trigger: "auto",
      type: "quick-key",
      meta: [{ k: "action", v: "loomy-sync" }],
      status: "done",
    });
  }
  return NextResponse.json({ ...vaultView(vault), loomyLocal: localLoomyStatus() });
}

export async function PUT(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const root = careerOpsRoot();
  const vault = readVault(root);
  try {
    // 写路径唯一：action 协议。无 action 的旧单密钥 PUT 已收口，不再受理。
    const result = applyVaultAction(vault, body);
    writeVault(root, result.vault);
    // 账号或 session 变化后，Loomy 引擎的模型目录缓存随之作废。
    resetLoomyModelCache();
    // 操作日志：只记动作（add/update/remove/activate），密钥名与明文都不进日志
    // （data/quick-eval.json 里存的是明文 key）。
    const action = typeof body.action === "string" ? body.action : "";
    logOperation({
      trigger: "manual",
      type: "quick-key",
      meta: action ? [{ k: "action", v: action }] : [],
      status: "done",
    });
    // 写盘后只回库视图：不回显任何密钥（连刚写入的那把也只回打码串）。
    return NextResponse.json({ ok: true, ...vaultView(result.vault), loomyLocal: localLoomyStatus() });
  } catch (e) {
    if (e instanceof VaultError) {
      return NextResponse.json({ error: e.code }, { status: ERROR_STATUS[e.code] || 400 });
    }
    throw e;
  }
}
