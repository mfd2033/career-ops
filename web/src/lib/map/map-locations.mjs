// 本地地图位置缓存：手动纠错（manual）、自动 POI 结果（poi）、原帖补抓结果（fetched）。
// 存 data/map-locations.json（data/* 已 gitignore）。所有写入都走同步读-改-写，
// 在单进程事件循环内不会交错；不保存用户位置。

import fs from "node:fs";
import path from "node:path";
import { normalizeUrl } from "../core/url-key.mjs";

export const MAP_LOCATIONS_REL = path.join("data", "map-locations.json");

/**
 * @returns {{ version: number, manual: Record<string, any>, poi: Record<string, any>, fetched: Record<string, any> }}
 */
function emptyStore() {
  return { version: 1, manual: {}, poi: {}, fetched: {} };
}

/**
 * @param {string} root
 * @returns {{ version: number, manual: Record<string, any>, poi: Record<string, any>, fetched: Record<string, any> }}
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
  for (const key of ["manual", "poi", "fetched"]) {
    if (raw[key] && typeof raw[key] === "object" && !Array.isArray(raw[key])) base[key] = { ...raw[key] };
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

export function putFetchedLocation(root, url, entry) {
  const key = locationKey(url);
  if (!key) return null;
  const record = {
    company: String(entry.company ?? "").trim(),
    location: String(entry.location ?? "").trim(),
    source: String(entry.source ?? "").trim(),
    error: entry.error ? String(entry.error).slice(0, 200) : undefined,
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
 * 只拼合法数值的坐标；坏缓存按缺省处理。
 */
export function validCoord(entry) {
  if (!entry) return null;
  const lng = Number(entry.lng);
  const lat = Number(entry.lat);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  return { lng, lat };
}
