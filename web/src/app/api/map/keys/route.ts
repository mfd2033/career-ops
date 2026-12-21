import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { mapKeysView, saveMapKeys, readMapKeys } from "@/lib/map/map-keys.mjs";
import { testAmapKey, amapErrorBody, AmapError } from "@/lib/map/amap.mjs";
import { logOperation } from "@/lib/op-log-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 配置页「地图服务」卡：GET 只回掩码视图；PUT 保存（非空字段更新，空值保持原值）；
// POST 用 Web 服务 Key 测一次地理编码，返回成功或结构化错误。
export async function GET() {
  return Response.json(mapKeysView(careerOpsRoot()));
}

export async function PUT(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const patch = {
    ...(typeof body.jsKey === "string" ? { jsKey: body.jsKey } : {}),
    ...(typeof body.securityCode === "string" ? { securityCode: body.securityCode } : {}),
    ...(typeof body.webKey === "string" ? { webKey: body.webKey } : {}),
  };
  const view = saveMapKeys(careerOpsRoot(), patch);
  // 操作日志只记「改了哪几个字段」，不记录明文。
  const changed = Object.entries(patch)
    .filter(([, v]) => v.trim())
    .map(([k]) => ({ k: "field", v: k }));
  logOperation({ trigger: "manual", type: "map-keys", meta: changed, status: "done", href: "/config" });
  return Response.json(view);
}

export async function POST() {
  const root = careerOpsRoot();
  const { keys } = readMapKeys(root);
  try {
    if (!keys.webKey) throw new AmapError("缺少 Web 服务 Key", { code: "map_keys_missing", status: 409 });
    const result = await testAmapKey({ webKey: keys.webKey });
    // 高德返回 status=1 但结果为空时也按失败处理，避免前端显示「连接失败：HTTP 200」。
    if (!result.ok) return Response.json({ ok: false, error: "高德未返回可用结果，请检查 Web 服务 Key" }, { status: 502 });
    return Response.json({ ok: true, sample: result.sample });
  } catch (err) {
    const { status, body } = amapErrorBody(err);
    return Response.json({ ok: false, ...body }, { status });
  }
}
