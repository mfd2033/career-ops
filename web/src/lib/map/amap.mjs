// 高德 Web 服务代理的纯逻辑：POI 文本搜索、驾车路径规划与 Key 测试。
// 统一由服务端调用；fetch 可注入，node:test 不访问网络。

import { cityMatches } from "./map-core.mjs";

export const AMAP_POI_URL = "https://restapi.amap.com/v3/place/text";
export const AMAP_DRIVING_URL = "https://restapi.amap.com/v3/direction/driving";
export const AMAP_GEOCODE_URL = "https://restapi.amap.com/v3/geocode/geo";

export class AmapError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, infocode?: string, info?: string, quota?: boolean, status?: number }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = "AmapError";
    this.code = meta.code || "amap_error";
    this.infocode = meta.infocode || "";
    this.info = meta.info || message;
    this.quota = Boolean(meta.quota);
    this.status = meta.status || 502;
  }
}

const QUOTA_INFOCODE_RE = /^(10003|10004|10014|10019|10020|10021|10044)$/;
const QUOTA_INFO_RE = /(CUQPS|ACCESS_TOO_FREQUENT|DAILY_QUERY_OVER_LIMIT|USER_ABROAD|INSUFFICIENT_PRIVILEGES|USERKEY_PLAT_NOMATCH)/i;

function toText(value) {
  // 高德空字段经常返回 [] 而不是 ""，统一成空串。
  return typeof value === "string" ? value.trim() : "";
}

async function amapGet(url, params, fetchImpl, timeoutMs = 10_000) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== "") u.searchParams.set(k, String(v));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(u.toString(), { signal: controller.signal, cache: "no-store" });
  } catch (err) {
    throw new AmapError("高德服务网络异常，请检查网络后重试", { code: "amap_network", info: String(err?.message || err) });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new AmapError(`高德服务返回 HTTP ${res.status}`, { code: "amap_http", status: 502, info: `HTTP ${res.status}` });
  }
  let json;
  try {
    json = await res.json();
  } catch {
    throw new AmapError("高德服务返回了无法解析的响应", { code: "amap_bad_json" });
  }
  if (String(json?.status) !== "1") {
    const infocode = toText(json?.infocode);
    const info = toText(json?.info) || "未知错误";
    const quota = QUOTA_INFOCODE_RE.test(infocode) || QUOTA_INFO_RE.test(info);
    throw new AmapError(quota ? "高德服务配额或权限受限" : "高德服务请求失败", {
      code: quota ? "amap_quota" : "amap_error",
      infocode,
      info,
      quota,
    });
  }
  return json;
}

function parseLngLat(location) {
  const s = typeof location === "string" ? location.trim() : "";
  const [lng, lat] = s.split(",").map(Number);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  return { lng, lat };
}

function poiToCandidate(p) {
  const dest = parseLngLat(p?.location);
  if (!dest) return null;
  return {
    poiId: toText(p.id),
    name: toText(p.name),
    address: toText(p.address),
    district: toText(p.adname),
    city: toText(p.cityname),
    province: toText(p.pname),
    lng: dest.lng,
    lat: dest.lat,
  };
}

/**
 * 高德 POI 文本搜索（v3/place/text）。
 * @returns {Promise<Array<{poiId:string,name:string,address:string,district:string,city:string,lng:number,lat:number}>>}
 */
export async function searchPoi({ webKey, keyword, city, fetchImpl = fetch, limit = 5 }) {
  const q = String(keyword ?? "").trim();
  if (!q) return [];
  const cityText = String(city ?? "").trim();
  const json = await amapGet(
    AMAP_POI_URL,
    {
      key: webKey,
      keywords: q,
      city: cityText,
      // 高德默认 citylimit=false，只把 city 当偏好；不传 true 会在本市无结果时跨城返回外地 POI。
      citylimit: cityText ? "true" : "",
      offset: Math.min(10, Math.max(1, limit)),
      page: 1,
      extensions: "base",
      output: "JSON",
    },
    fetchImpl,
  );
  const pois = Array.isArray(json.pois) ? json.pois : [];
  return pois
    .map(poiToCandidate)
    .filter(Boolean)
    // 即使高德忽略 citylimit，也不接受其它城市的结果。
    .filter((poi) => cityMatches(cityText, poi.city))
    .slice(0, limit);
}

/**
 * 驾驶路径规划。origin/destination 为 {lng,lat}。
 * @returns {Promise<{distanceMeters:number,durationSec:number,durationMinutes:number}>}
 */
export async function drivingRoute({ webKey, origin, destination, fetchImpl = fetch }) {
  if (!origin || !destination) throw new AmapError("缺少起点或终点坐标", { code: "bad_request", status: 400 });
  const originStr = `${Number(origin.lng)},${Number(origin.lat)}`;
  const destStr = `${Number(destination.lng)},${Number(destination.lat)}`;
  if (!/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(originStr) || !/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(destStr)) {
    throw new AmapError("起点或终点坐标无效", { code: "bad_request", status: 400 });
  }
  const json = await amapGet(
    AMAP_DRIVING_URL,
    { key: webKey, origin: originStr, destination: destStr, strategy: 0, extensions: "base", output: "JSON" },
    fetchImpl,
  );
  const path = json?.route?.paths?.[0];
  const distance = Number(path?.distance);
  const duration = Number(path?.duration);
  if (!path || !Number.isFinite(distance) || !Number.isFinite(duration)) {
    throw new AmapError("高德未返回可用驾车路线", { code: "amap_no_route", info: "no route path" });
  }
  return {
    distanceMeters: Math.round(distance),
    durationSec: Math.round(duration),
    durationMinutes: Math.max(1, Math.round(duration / 60)),
  };
}

/** 测试连接：用 Web 服务 Key 调一次地理编码（北京）。 */
export async function testAmapKey({ webKey, fetchImpl = fetch }) {
  if (!String(webKey ?? "").trim()) {
    throw new AmapError("缺少 Web 服务 Key", { code: "map_keys_missing", status: 400 });
  }
  const json = await amapGet(AMAP_GEOCODE_URL, { key: webKey, address: "北京市", output: "JSON" }, fetchImpl);
  const geocodes = Array.isArray(json.geocodes) ? json.geocodes : [];
  return { ok: geocodes.length > 0, sample: geocodes[0]?.formatted_address || "" };
}

export function amapErrorBody(err) {
  const e = err instanceof AmapError ? err : new AmapError(err instanceof Error ? err.message : String(err));
  const status = e.code === "map_keys_missing" ? 409 : e.code === "bad_request" ? 400 : e.status || 502;
  return {
    status,
    body: {
      error: e.message,
      code: e.code,
      info: e.info,
      infocode: e.infocode,
      quota: e.quota,
    },
  };
}
