import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { readMapKeys } from "@/lib/map/map-keys.mjs";
import { searchPoi, amapErrorBody, AmapError } from "@/lib/map/amap.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 高德 POI 文本搜索代理（手动改位置 / 搜索地点用）。只读，不写缓存。
export async function GET(req: NextRequest) {
  const sp = new URL(req.url).searchParams;
  const keyword = (sp.get("keyword") || "").trim().slice(0, 80);
  const city = (sp.get("city") || "").trim().slice(0, 30);
  if (!keyword) return Response.json({ error: "keyword required", code: "bad_request" }, { status: 400 });
  const { keys } = readMapKeys(careerOpsRoot());
  try {
    if (!keys.webKey) throw new AmapError("缺少 Web 服务 Key", { code: "map_keys_missing", status: 409 });
    const candidates = await searchPoi({ webKey: keys.webKey, keyword, city });
    return Response.json({ candidates });
  } catch (err) {
    const { status, body } = amapErrorBody(err);
    return Response.json(body, { status });
  }
}
