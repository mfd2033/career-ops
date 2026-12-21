import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { putManualLocation } from "@/lib/map/map-locations.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 手动改位置 / 补地点：写 data/map-locations.json 的 manual 段（按岗位 URL 键）。
// 不改 data/applications.md，也不动追踪表。
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!/^https?:\/\//i.test(url)) return Response.json({ error: "valid job url required" }, { status: 400 });
  const location = typeof body.location === "string" ? body.location.trim().slice(0, 80) : "";
  const lng = Number(body.lng);
  const lat = Number(body.lat);
  if (!location || !Number.isFinite(lng) || !Number.isFinite(lat)) {
    return Response.json({ error: "location, lng and lat required" }, { status: 400 });
  }
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) {
    return Response.json({ error: "invalid coordinates" }, { status: 400 });
  }
  const record = putManualLocation(careerOpsRoot(), url, {
    location,
    district: typeof body.district === "string" ? body.district.slice(0, 30) : "",
    poiName: typeof body.poiName === "string" ? body.poiName.slice(0, 100) : "",
    address: typeof body.address === "string" ? body.address.slice(0, 160) : "",
    lng,
    lat,
  });
  if (!record) return Response.json({ error: "could not save location" }, { status: 400 });
  return Response.json({ ok: true, manual: record });
}
