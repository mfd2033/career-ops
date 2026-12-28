import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { resolvePoiForLocation } from "@/lib/map/poi-resolve.mjs";
import { amapErrorBody } from "@/lib/map/amap.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 自动 POI 匹配接口：解析逻辑在 lib/map/poi-resolve.mjs，与评估/探索预匹配共用。
export async function POST(req: NextRequest) {
  let body: { company?: unknown; role?: unknown; location?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const root = careerOpsRoot();
  const company = typeof body.company === "string" ? body.company.trim().slice(0, 60) : "";
  const location = typeof body.location === "string" ? body.location.trim().slice(0, 60) : "";
  try {
    const result = await resolvePoiForLocation(root, { company, location });
    return Response.json(result);
  } catch (err) {
    const { status, body: errBody } = amapErrorBody(err);
    return Response.json(errBody, { status });
  }
}
