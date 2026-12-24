// 本地地图位置缓存：手动纠错（manual）、自动 POI 结果（poi）、原帖补抓结果（fetched）、
// 人工移出地图（excluded）。
// 存 data/map-locations.json（data/* 已 gitignore）。所有写入都走同步读-改-写，
// 在单进程事件循环内不会交错；不保存用户位置。

import fs from "node:fs";
import path from "node:path";
import { normalizeUrl } from "../core/url-key.mjs";
import { normalizeMapLayer, poiEntryMatchesKey, POI_MATCH_VERSION } from "./map-core.mjs";

export const MAP_LOCATIONS_REL = path.join("data", "map-locations.json");

/**
 * @returns {{ version: number, manual: Record<string, any>, poi: Record<string, any>, fetched: Record<string, any>, excluded: Record<string, any>, lastCapture: any }}
 */
function emptyStore() {
  return { version: 1, manual: {}, poi: {}, fetched: {}, excluded: {}, lastCapture: null };
}

/**
 * @param {string} root
 * @returns {{ version: number, manual: Record<string, any>, poi: Record<string, any>, fetched: Record<string, any>, excluded: Record<string, any>, lastCapture: any }}
 */
export function readMapLocations(root) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, MAP_LOCATIONS_REL), "utf8"));
    return normalizeStore(raw);
  } catch {
    return emptyStore();
  }
}

function normalizeStore(raw) {
  const base = emptyStore();
  if (!raw || typeof raw !== "object") return base;
  for (const key of ["manual", "poi", "fetched", "excluded"]) {
    if (raw[key] && typeof raw[key] === "object" && !Array.isArray(raw[key])) base[key] = { ...raw[key] };
  }
  if (raw.lastCapture && typeof raw.lastCapture === "object" && !Array.isArray(raw.lastCapture)) {
    base.lastCapture = raw.lastCapture;
  }
  return base;
}

function writeStore(root, store) {
  const target = path.join(root, MAP_LOCATIONS_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...store }, null, 2), "utf8");
  fs.renameSync(tmp, target);
}

/** 同步读-改-写：mutator 收到 store 后原地修改，返回值作为 updateMapLocations 的返回值。 */
export function updateMapLocations(root, mutator) {
  const store = readMapLocations(root);
  const result = mutator(store);
  writeStore(root, store);
  return result;
}

export function locationKey(url) {
  return normalizeUrl(url) || String(url ?? "").trim();
}

/** 手动纠错：按岗位 URL 存，优先于所有自动结果。 */
export function putManualLocation(root, url, entry) {
  const key = locationKey(url);
  if (!key) return null;
  const record = {
    location: String(entry.location ?? "").trim(),
    district: String(entry.district ?? "").trim(),
    poiName: String(entry.poiName ?? "").trim(),
    address: String(entry.address ?? "").trim(),
    lng: Number(entry.lng),
    lat: Number(entry.lat),
    updatedAt: new Date().toISOString(),
  };
  if (!record.location || !Number.isFinite(record.lng) || !Number.isFinite(record.lat)) return null;
  updateMapLocations(root, (store) => {
    store.manual[key] = record;
  });
  return record;
}

export function putAutoPoi(root, key, entry) {
  if (!key) return null;
  const record = {
    poiId: String(entry.poiId ?? ""),
    poiName: String(entry.poiName ?? "").trim(),
    address: String(entry.address ?? "").trim(),
    district: String(entry.district ?? "").trim(),
    city: String(entry.city ?? "").trim(),
    lng: Number(entry.lng),
    lat: Number(entry.lat),
    updatedAt: new Date().toISOString(),
  };
  if (!Number.isFinite(record.lng) || !Number.isFinite(record.lat)) return null;
  updateMapLocations(root, (store) => {
    store.poi[key] = record;
  });
  return record;
}

/** 自动 POI 负缓存有效期：查不到的公司 + 城市在 7 天内不再重复请求高德。 */
export const POI_NOT_FOUND_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 写入负缓存：同一键后续查询直接返回未找到，不消耗高德配额。 */
export function putPoiNotFound(root, key, reason = "not_found") {
  if (!key) return null;
  const record = {
    notFound: true,
    reason: String(reason || "not_found"),
    matchVersion: POI_MATCH_VERSION,
    updatedAt: new Date().toISOString(),
  };
  updateMapLocations(root, (store) => {
    store.poi[key] = record;
  });
  return record;
}

/** 删除单条 POI 缓存（含负缓存）；地址兜底成功后清掉旧的「按公司搜不到」占位。 */
export function deletePoiEntry(root, key) {
  if (!key) return false;
  let removed = false;
  updateMapLocations(root, (store) => {
    if (store.poi && Object.prototype.hasOwnProperty.call(store.poi, key)) {
      delete store.poi[key];
      removed = true;
    }
  });
  return removed;
}

/** 负缓存是否仍在有效期内；匹配规则版本变化、缺 updatedAt 或时间无法解析时视为过期。 */
export function isPoiNotFoundFresh(entry, now = Date.now()) {
  if (!entry || entry.notFound !== true) return false;
  if (Number(entry.matchVersion) !== POI_MATCH_VERSION) return false;
  const at = Date.parse(String(entry.updatedAt || ""));
  return Number.isFinite(at) && now - at < POI_NOT_FOUND_TTL_MS;
}

/**
 * 下发给地图页的服务端 POI 缓存：有效坐标映射为客户端形状，
 * 有效负缓存记 null（前端视为已处理，不再进匹配队列），其余跳过。
 */
export function poiCacheForClient(store, now = Date.now()) {
  const out = {};
  const poi = store?.poi;
  if (!poi || typeof poi !== "object") return out;
  for (const [key, entry] of Object.entries(poi)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.notFound === true) {
      if (isPoiNotFoundFresh(entry, now)) out[key] = null;
      continue;
    }
    const coord = validCoord(entry);
    if (!coord) continue;
    // 错城市、错公司的历史缓存不发给客户端，让它按新规则重新解析。
    if (!poiEntryMatchesKey(key, entry)) continue;
    out[key] = {
      poiId: String(entry.poiId ?? ""),
      name: String(entry.poiName ?? entry.name ?? ""),
      address: String(entry.address ?? ""),
      district: String(entry.district ?? ""),
      city: String(entry.city ?? ""),
      lng: coord.lng,
      lat: coord.lat,
    };
  }
  return out;
}

export function putFetchedLocation(root, url, entry) {
  const key = locationKey(url);
  if (!key) return null;
  const record = {
    company: String(entry.company ?? "").trim(),
    location: String(entry.location ?? "").trim(),
    source: String(entry.source ?? "").trim(),
    error: entry.error ? String(entry.error).slice(0, 200) : undefined,
    captureVersion: Number(entry.captureVersion) || undefined,
    at: new Date().toISOString(),
  };
  updateMapLocations(root, (store) => {
    store.fetched[key] = record;
  });
  return record;
}

export function getFetchedLocation(store, url) {
  const key = locationKey(url);
  return key ? store.fetched?.[key] ?? null : null;
}

export function getManualLocation(store, url) {
  const key = locationKey(url);
  return key ? store.manual?.[key] ?? null : null;
}

/**
 * 人工移出地图的键：优先用归一化 URL，没有 URL 的岗位退回自身 job id。
 * 与 buildMapOverview / 客户端删除时使用的键保持一致。
 */
export function excludedJobKey(entry) {
  const urlKey = locationKey(entry?.url);
  return urlKey || String(entry?.id ?? "").trim();
}

/** 人工移出地图：写入 excluded 段，后续总览与自动补抓都会跳过。 */
export function putExcludedJob(root, entry) {
  const key = excludedJobKey(entry);
  if (!key) return null;
  const record = {
    url: String(entry?.url ?? "").trim(),
    id: String(entry?.id ?? "").trim(),
    company: String(entry?.company ?? "").trim(),
    role: String(entry?.role ?? "").trim(),
    layer: normalizeMapLayer(entry?.layer),
    reportNum: String(entry?.reportNum ?? "").trim(),
    at: new Date().toISOString(),
  };
  updateMapLocations(root, (store) => {
    store.excluded[key] = record;
  });
  return { key, ...record };
}

/** 恢复被移出的岗位；返回是否存在并已删除。 */
export function removeExcludedJob(root, entry) {
  const key = excludedJobKey(entry);
  if (!key) return false;
  let removed = false;
  updateMapLocations(root, (store) => {
    if (store.excluded[key]) {
      delete store.excluded[key];
      removed = true;
    }
  });
  return removed;
}

/** 下发给地图页的已移出列表（包含键，便于前端匹配结果弹窗与恢复）。 */
export function excludedJobsForClient(store) {
  const excluded = store?.excluded;
  if (!excluded || typeof excluded !== "object") return [];
  return Object.entries(excluded)
    .filter(([, record]) => record && typeof record === "object")
    .map(([key, record]) => ({
      key,
      url: String(record.url ?? ""),
      id: String(record.id ?? ""),
      company: String(record.company ?? ""),
      role: String(record.role ?? ""),
      layer: normalizeMapLayer(record.layer),
      reportNum: String(record.reportNum ?? ""),
      at: String(record.at ?? ""),
    }));
}

/** 保存上一轮补抓结果（整轮字段 + 每条任务的成功/失败明细），覆盖旧的一轮。 */
export function putLastCaptureRun(root, run) {
  if (!run || typeof run !== "object" || !Array.isArray(run.results)) return null;
  updateMapLocations(root, (store) => {
    store.lastCapture = run;
  });
  return run;
}

/** 读取上一轮补抓结果；缺失或结构不合法时返回 null。 */
export function readLastCaptureRun(root) {
  const run = readMapLocations(root).lastCapture;
  if (!run || typeof run !== "object" || !Array.isArray(run.results)) return null;
  return run;
}

/**
 * 只拼合法数值的坐标；坏缓存按缺省处理。
 */
export function validCoord(entry) {
  if (!entry) return null;
  const lng = Number(entry.lng);
  const lat = Number(entry.lat);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  return { lng, lat };
}
