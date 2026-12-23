import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { readMapKeys } from "@/lib/map/map-keys.mjs";
import { readMapLocations, putAutoPoi, putPoiNotFound, deletePoiEntry, isPoiNotFoundFresh, validCoord } from "@/lib/map/map-locations.mjs";
import {
  cityFromLocation,
  poiKey,
  hasDetailedAddress,
  addressPoiKey,
  normalizeLocationText,
  poiEntryMatchesKey,
  pickCompanyPoi,
} from "@/lib/map/map-core.mjs";
import { searchPoi, amapErrorBody, AmapError } from "@/lib/map/amap.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function poiPayload(cached: { poiId?: unknown; poiName?: unknown; address?: unknown; district?: unknown; city?: unknown; lng?: unknown; lat?: unknown }) {
  return {
    poiId: cached.poiId || "",
    name: cached.poiName || "",
    address: cached.address || "",
    district: cached.district || "",
    city: cached.city || "",
    lng: Number(cached.lng),
    lat: Number(cached.lat),
  };
}

// 自动 POI 匹配：先按公司名 + 地点推断城市搜索；搜不到且地点细到街道/楼宇时，
// 改用详细地址搜索并按地址独立缓存，避免同公司不同办公地共用同一个 POI。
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
  const addrKey = hasDetailedAddress(location) ? addressPoiKey(location) : "";
  const store = readMapLocations(root);
  let cached = store.poi?.[key];
  // 历史缓存可能来自旧逻辑（跨城或公司名不匹配）：发现即清掉，按新规则重查。
  if (cached && validCoord(cached) && !poiEntryMatchesKey(key, cached)) {
    deletePoiEntry(root, key);
    cached = undefined;
  }
  let cachedAddr = addrKey ? store.poi?.[addrKey] : undefined;
  if (cachedAddr && validCoord(cachedAddr) && !poiEntryMatchesKey(addrKey, cachedAddr)) {
    deletePoiEntry(root, addrKey);
    cachedAddr = undefined;
  }
  if (cached && validCoord(cached)) {
    return Response.json({ found: true, cached: true, matchedBy: "company", poi: poiPayload(cached) });
  }
  if (cachedAddr && validCoord(cachedAddr)) {
    if (cached?.notFound === true) deletePoiEntry(root, key);
    return Response.json({ found: true, cached: true, matchedBy: "address", poi: poiPayload(cachedAddr) });
  }
  // 详细地址的负缓存仍有效：不重复请求高德。只有城市/区县时沿用原按公司负缓存逻辑。
  if (isPoiNotFoundFresh(cachedAddr)) {
    return Response.json({ found: false, cached: true, reason: "not_found" });
  }
  if (!addrKey && isPoiNotFoundFresh(cached)) {
    return Response.json({ found: false, cached: true, reason: "not_found" });
  }

  const { keys } = readMapKeys(root);
  try {
    if (!keys.webKey) throw new AmapError("缺少 Web 服务 Key", { code: "map_keys_missing", status: 409 });
    const city = cityFromLocation(location);
    // 旧的按公司负缓存仍有效且存在地址兜底时，跳过重复的公司请求，直接试地址。
    if (!isPoiNotFoundFresh(cached)) {
      const candidates = await searchPoi({ webKey: keys.webKey, keyword, city, limit: 5 });
      const top = pickCompanyPoi(keyword, candidates);
      if (top) {
        putAutoPoi(root, key, {
          poiId: top.poiId,
          poiName: top.name,
          address: top.address,
          district: top.district,
          city: top.city,
          lng: top.lng,
          lat: top.lat,
        });
        return Response.json({ found: true, cached: false, matchedBy: "company", poi: top });
      }
    }
    if (addrKey) {
      const top = (await searchPoi({ webKey: keys.webKey, keyword: normalizeLocationText(location), city, limit: 1 }))[0];
      if (top && poiEntryMatchesKey(addrKey, { ...top, poiName: top.name })) {
        // 清掉之前按公司名写下的「搜不到」占位，避免总览和客户端继续判未定位。
        if (cached?.notFound === true) deletePoiEntry(root, key);
        putAutoPoi(root, addrKey, {
          poiId: top.poiId,
          poiName: top.name,
          address: top.address,
          district: top.district,
          city: top.city,
          lng: top.lng,
          lat: top.lat,
        });
        return Response.json({ found: true, cached: false, matchedBy: "address", poi: top });
      }
    }
    if (!isPoiNotFoundFresh(cached)) putPoiNotFound(root, key, "not_found");
    if (addrKey) putPoiNotFound(root, addrKey, "not_found");
    return Response.json({ found: false, reason: "not_found" });
  } catch (err) {
    const { status, body: errBody } = amapErrorBody(err);
    return Response.json(errBody, { status });
  }
}
