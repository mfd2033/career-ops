// 服务端 POI 解析与预匹配：把「公司名 + 地点文本」解析成高德 POI 并写入
// data/map-locations.json。评估补抓、探索写入台账/入管时调用；地图页只读缓存，
// 不再在浏览器里逐条请求 /api/map/poi/resolve。
// fetch 可注入，node:test 不访问网络。

import { readMapLocations, putAutoPoi, putPoiNotFound, deletePoiEntry, isPoiNotFoundFresh, validCoord } from "./map-locations.mjs";
import {
  cityFromLocation,
  poiKey,
  hasDetailedAddress,
  addressPoiKey,
  normalizeLocationText,
  poiEntryMatchesKey,
  pickCompanyPoi,
  pickAddressPoi,
} from "./map-core.mjs";
import { searchPoi, AmapError } from "./amap.mjs";
import { readMapKeys } from "./map-keys.mjs";

// 高德个人开发者 Web 服务 QPS 较低：批量预匹配按最小间隔串行请求，避免并发触发限流。
export const POI_PREWARM_MIN_GAP_MS = 400;

function poiPayload(cached) {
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

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 解析单个「公司 + 地点」的 POI，命中/未命中都写入本地缓存。
 * 地点细到街道/楼宇时优先按详细地址搜索（地址比公司名模糊匹配可靠），
 * 地址搜不到再退回按公司名 + 城市搜索；只有城市/区县时直接按公司名搜索。
 * 地址结果按地址独立缓存，避免同公司不同办公地共用同一个 POI。
 * 缺少 Web 服务 Key、配额或网络异常时抛出 AmapError，不写入负缓存。
 *
 * @param {string} root
 * @param {{company?: string, location?: string, fetchImpl?: typeof fetch, webKey?: string, beforeRequest?: () => Promise<void>}} [options]
 * @returns {Promise<{found:boolean,cached?:boolean,matchedBy?:string,poi?:object,reason?:string}>}
 */
export async function resolvePoiForLocation(root, { company, location, fetchImpl = fetch, webKey, beforeRequest } = {}) {
  const keyword = String(company ?? "").trim().slice(0, 60);
  const loc = String(location ?? "").trim().slice(0, 60);
  // 只用公司名搜索：拿岗位名去猜公司地址会落到毫不相关的 POI。
  if (!keyword || !loc) return { found: false, reason: "no_keyword" };

  const key = poiKey(keyword, loc);
  const addrKey = hasDetailedAddress(loc) ? addressPoiKey(loc) : "";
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
  // 已缓存的详细地址结果最可靠，直接命中；旧的公司缓存命中也让位给地址。
  if (addrKey && cachedAddr && validCoord(cachedAddr)) {
    if (cached?.notFound === true) deletePoiEntry(root, key);
    return { found: true, cached: true, matchedBy: "address", poi: poiPayload(cachedAddr) };
  }
  if (!addrKey && cached && validCoord(cached)) {
    return { found: true, cached: true, matchedBy: "company", poi: poiPayload(cached) };
  }
  // 只有城市/区县时沿用原按公司负缓存逻辑；详细地址的负缓存留到地址阶段后处理。
  if (!addrKey && isPoiNotFoundFresh(cached)) {
    return { found: false, cached: true, reason: "not_found" };
  }

  const effectiveWebKey = webKey !== undefined ? String(webKey) : readMapKeys(root).keys.webKey;
  if (!effectiveWebKey) throw new AmapError("缺少 Web 服务 Key", { code: "map_keys_missing", status: 409 });
  const requestPoi = async (keywordText, cityName) => {
    if (beforeRequest) await beforeRequest();
    return searchPoi({ webKey: effectiveWebKey, keyword: keywordText, city: cityName, fetchImpl, limit: 5 });
  };
  const city = cityFromLocation(loc);
  if (addrKey && !isPoiNotFoundFresh(cachedAddr)) {
    // 地址负缓存无效/过期时先按详细地址搜索；高德可能返回若干候选，取第一条与地址对得上的。
    const candidates = await requestPoi(normalizeLocationText(loc), city);
    const top = pickAddressPoi(loc, candidates);
    if (top) {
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
      return { found: true, cached: false, matchedBy: "address", poi: top };
    }
    putPoiNotFound(root, addrKey, "not_found");
  }
  // 地址查不到（或负缓存仍有效）时退回按公司名匹配。
  if (cached && validCoord(cached)) {
    return { found: true, cached: true, matchedBy: "company", poi: poiPayload(cached) };
  }
  if (isPoiNotFoundFresh(cached)) {
    return { found: false, cached: true, reason: "not_found" };
  }
  const candidates = await requestPoi(keyword, city);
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
    return { found: true, cached: false, matchedBy: "company", poi: top };
  }
  putPoiNotFound(root, key, "not_found");
  return { found: false, reason: "not_found" };
}

function pairKey(company, location) {
  return `${String(company ?? "").trim().toLowerCase()}\n${String(location ?? "").trim().toLowerCase()}`;
}

/**
 * 串行预匹配一批「公司 + 地点」的 POI。缺公司或地点、已有有效缓存（含未过期负缓存）的项自动跳过；
 * 高德配额/Key/网络异常时停止本轮，已成功的结果保留，不写负缓存。永不抛出。
 */
export async function prewarmPoiLocations(root, items, {
  fetchImpl = fetch,
  webKey,
  minGapMs = POI_PREWARM_MIN_GAP_MS,
  now = () => Date.now(),
} = {}) {
  const seenPairs = new Set();
  const pairs = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    const company = String(item.company ?? "").trim();
    const location = String(item.location ?? "").trim();
    if (!company || !location) continue;
    const pk = pairKey(company, location);
    if (seenPairs.has(pk)) continue;
    seenPairs.add(pk);
    pairs.push({ company, location });
  }
  const stats = { total: pairs.length, found: 0, notFound: 0, cached: 0, failed: 0, stopped: "" };
  let lastRequestAt = 0;
  const paceRequest = async () => {
    if (lastRequestAt > 0 && minGapMs > 0) {
      const wait = minGapMs - (now() - lastRequestAt);
      if (wait > 0) await sleepMs(wait);
    }
    lastRequestAt = now();
  };
  for (const pair of pairs) {
    try {
      const result = await resolvePoiForLocation(root, { ...pair, fetchImpl, webKey, beforeRequest: paceRequest });
      if (result.cached) stats.cached += 1;
      else if (result.found) stats.found += 1;
      else stats.notFound += 1;
    } catch (err) {
      stats.failed += 1;
      stats.stopped = err instanceof AmapError ? err.code || "amap_error" : "error";
      // 配额、Key 或网络问题继续重试只会放大限流，留待后续流程再补。
      break;
    }
  }
  return stats;
}

/**
 * 后台预匹配入口：同一进程内串行排队，不阻塞当前请求（fire-and-forget 时调用方不 await）。
 * 返回的 Promise 供测试或需要等待结果的调用方使用，永不 reject。
 */
export function schedulePoiPrewarm(root, items, opts = {}) {
  const globalScope = globalThis;
  const key = "__careerOpsPoiPrewarmChain";
  const snapshot = (Array.isArray(items) ? items : [])
    .map((item) => ({
      company: String(item?.company ?? "").trim(),
      location: String(item?.location ?? "").trim(),
    }))
    .filter((item) => item.company && item.location);
  if (snapshot.length === 0) return Promise.resolve({ total: 0, found: 0, notFound: 0, cached: 0, failed: 0, stopped: "" });
  const run = () => prewarmPoiLocations(root, snapshot, opts);
  const previous = globalScope[key] || Promise.resolve();
  const next = previous.then(run, run);
  globalScope[key] = next.catch(() => {});
  return next.catch(() => ({ total: snapshot.length, found: 0, notFound: 0, cached: 0, failed: snapshot.length, stopped: "error" }));
}
