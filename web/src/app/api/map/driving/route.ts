import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { readMapKeys } from "@/lib/map/map-keys.mjs";
import { drivingRoute, amapErrorBody, AmapError } from "@/lib/map/amap.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Point = { lng: number; lat: number };

function parsePoint(v: unknown): Point | null {
  if (!v || typeof v !== "object") return null;
  const lng = Number((v as Point).lng);
  const lat = Number((v as Point).lat);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return null;
  return { lng, lat };
}

// 驾车路径规划代理。起点只用于本次请求，不写日志、不落任何文件；
// 带起点的结果缓存由浏览器端 localStorage 负责（见 ADR-0105）。
export async function POST(req: NextRequest) {
  let body: { origin?: unknown; destination?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const origin = parsePoint(body.origin);
  const destination = parsePoint(body.destination);
  if (!origin || !destination) return Response.json({ error: "origin and destination required", code: "bad_request" }, { status: 400 });
  const { keys } = readMapKeys(careerOpsRoot());
  try {
    if (!keys.webKey) throw new AmapError("缺少 Web 服务 Key", { code: "map_keys_missing", status: 409 });
    const route = await drivingRoute({ webKey: keys.webKey, origin, destination });
    return Response.json(route);
  } catch (err) {
    const { status, body: errBody } = amapErrorBody(err);
    return Response.json(errBody, { status });
  }
}
