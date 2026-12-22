import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { readMapKeys } from "@/lib/map/map-keys.mjs";
import { readMapLocations, putAutoPoi, putPoiNotFound, isPoiNotFoundFresh, validCoord } from "@/lib/map/map-locations.mjs";
import { cityFromLocation, poiKey } from "@/lib/map/map-core.mjs";
import { searchPoi, amapErrorBody, AmapError } from "@/lib/map/amap.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 自动 POI 匹配：按公司名 + 地点推断城市搜索，取第一条结果并写入 data/map-locations.json
// 的 poi 缓存（按公司 + 城市键）。同名同城岗位共用一次结果。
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
  // 只用公司名搜索：拿岗位名去猜公司地址会落到毫不相关的 POI。
  const keyword = company;
  if (!keyword || !location) return Response.json({ found: false, reason: "no_keyword" });

  const key = poiKey(keyword, location);
  const store = readMapLocations(root);
  const cached = store.poi?.[key];
  if (cached && validCoord(cached)) {
    return Response.json({
      found: true,
      cached: true,
      poi: {
        poiId: cached.poiId || "",
        name: cached.poiName || "",
        address: cached.address || "",
        district: cached.district || "",
        city: cached.city || "",
        lng: Number(cached.lng),
        lat: Number(cached.lat),
      },
    });
  }
  // 负缓存命中：TTL 内不重复请求高德 POI。
  if (isPoiNotFoundFresh(cached)) {
    return Response.json({ found: false, cached: true, reason: "not_found" });
  }

  const { keys } = readMapKeys(root);
  try {
    if (!keys.webKey) throw new AmapError("缺少 Web 服务 Key", { code: "map_keys_missing", status: 409 });
    const city = cityFromLocation(location);
    const candidates = await searchPoi({ webKey: keys.webKey, keyword, city, limit: 1 });
    const top = candidates[0];
    if (!top) {
      putPoiNotFound(root, key, "not_found");
      return Response.json({ found: false, reason: "not_found" });
    }
    putAutoPoi(root, key, {
      poiId: top.poiId,
      poiName: top.name,
      address: top.address,
      district: top.district,
      city: top.city,
      lng: top.lng,
      lat: top.lat,
    });
    return Response.json({ found: true, cached: false, poi: top });
  } catch (err) {
    const { status, body: errBody } = amapErrorBody(err);
    return Response.json(errBody, { status });
  }
}
