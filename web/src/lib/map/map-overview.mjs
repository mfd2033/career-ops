// 地图总览数据装配：新岗位沿用「本周新匹配」口径（最近 30 天，由客户端按 7/14/30 天过滤），
// 已评估岗位取 Evaluated 状态，已申请岗位取追踪表五个进行中状态；地点文本按优先级解析，
// 并合并本地抓取/手动纠错缓存。

import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { parseApplications } from "../tracker-table.mjs";
import { normalizeTextKey } from "../core/normalize-text-key.mjs";
import { buildTitleFilterExplained } from "../core/title-keywords.mjs";
import { collectWhatsNew } from "../whats-new.mjs";
import { rowToOfferOrNull, normalizeUrl } from "../whats-new-filter.mjs";
import {
  IN_PROGRESS_STATUSES,
  extractLocationFromText,
  hasDetailedAddress,
  mapLayerForStatus,
  normalizeLocationText,
  postedDaysAgo,
  splitLocations,
} from "./map-core.mjs";
import { readMapLocations, getManualLocation, poiCacheForClient, excludedJobsForClient } from "./map-locations.mjs";

export const MAP_NEW_WINDOW_DAYS = 30;
const MAP_NEW_LIMIT = 1000;

// 报告地点解析缓存：路径 → { mtimeMs, size, location }。与 career-ops.ts 的报告缓存同思路。
const reportLocCache = new Map();

function readSafe(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return "";
  }
}

/** data/pipeline.md 里未完成行的 URL 集合（与 whats-new 的 pipelineUrls 同口径）。 */
export function pendingPipelineUrls(pipelineText) {
  const urls = new Set();
  for (const line of String(pipelineText ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s*-\s*\[\s\]\s+(https?:\/\/\S+)/i);
    if (!m) continue;
    const key = normalizeUrl(m[1]);
    if (key) urls.add(key);
  }
  return urls;
}

function readTitleFilter(portalsText) {
  try {
    const doc = yaml.load(portalsText || "");
    return doc && typeof doc === "object" ? doc.title_filter : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 组装新岗位列表（DiscoveredOffer 形状 + postedDays）。
 */
export function collectNewOffers({ scanHistoryText, apps, pipelineText, portalsText, now = Date.now(), days = MAP_NEW_WINDOW_DAYS }) {
  const normalizeCompany = (s) => normalizeTextKey(s, " ");
  const evaluated = new Set((apps || []).map((a) => normalizeCompany(a.company)).filter(Boolean));
  const evaluatedUrls = new Set((apps || []).map((a) => normalizeUrl(a.url)).filter(Boolean));
  const pipelineUrls = pendingPipelineUrls(pipelineText);
  const titleFilter = readTitleFilter(portalsText);
  const titleGate = titleFilter ? buildTitleFilterExplained(titleFilter) : null;
  const rows = String(scanHistoryText ?? "").split(/\r?\n/);
  const cutoff = now - days * 86_400_000;
  const toOffer = (columns) =>
    rowToOfferOrNull({ norm: normalizeCompany, evaluated, evaluatedUrls, pipelineUrls, titleGate }, columns);
  const { offers } = collectWhatsNew(rows, { cutoff, toOffer, offerLimit: MAP_NEW_LIMIT });
  return offers.map((o) => ({
    ...o,
    postedDays: postedDaysAgo(o.postedAt, now),
  }));
}

/** scan-history 的 URL → 地点映射（取第一条非空地点）。 */
export function scanHistoryLocations(scanHistoryText) {
  const map = new Map();
  const lines = String(scanHistoryText ?? "").split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split("\t");
    const key = normalizeUrl(c[0] || "");
    const loc = normalizeLocationText(c[6] || "");
    if (key && loc && !map.has(key)) map.set(key, loc);
  }
  return map;
}

/** 报告文件解析：优先报告链接相对 data 解析，再退回 reports/ 前缀匹配。 */
export function resolveReportFile(root, app) {
  const linked = String(app.report ?? "").match(/\]\(([^)]+)\)/)?.[1];
  if (linked) {
    const p = path.resolve(root, "data", linked);
    try {
      if (p.endsWith(".md") && fs.statSync(p).isFile()) return p;
    } catch {
      /* 链接失效走前缀兜底 */
    }
  }
  const target = parseInt(app.n, 10);
  if (!Number.isFinite(target)) return null;
  try {
    const files = fs.readdirSync(path.join(root, "reports"));
    const match = files.find((f) => f.endsWith(".md") && parseInt(f, 10) === target);
    return match ? path.join(root, "reports", match) : null;
  } catch {
    return null;
  }
}

/** 报告按首个 `---` 分隔线切成报告头与正文（没有分隔线时整篇当报告头）。 */
function splitReportSections(text) {
  const match = text.match(/\r?\n-{3,}\s*(?:\r?\n|$)/);
  if (!match || match.index == null) return { header: text, body: "" };
  return { header: text.slice(0, match.index), body: text };
}

function readReportLocation(file) {
  if (!file) return { header: "", body: "" };
  try {
    const st = fs.statSync(file);
    const cached = reportLocCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.loc;
    const text = fs.readFileSync(file, "utf8");
    const sections = splitReportSections(text);
    const loc = {
      header: extractLocationFromText(sections.header),
      body: extractLocationFromText(sections.body),
    };
    reportLocCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, loc });
    return loc;
  } catch {
    return { header: "", body: "" };
  }
}

/** 从报告链接提取报告号（用于 /report/{n} 跳转）。 */
export function reportNumFromApp(app) {
  const m = String(app.report ?? "").match(/reports\/(\d+)/);
  if (m) return m[1];
  const n = parseInt(app.n, 10);
  return Number.isFinite(n) ? String(n) : "";
}

function pickDetailedLocation(candidates) {
  const list = (Array.isArray(candidates) ? candidates : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  return list.find((v) => hasDetailedAddress(v)) || list[0] || "";
}

/**
 * 全体计算函数（fs 薄封装）：读根目录文件 → jobs 列表。
 */
export function buildMapOverview(root, { now = Date.now(), days = MAP_NEW_WINDOW_DAYS } = {}) {
  const scanHistoryText = readSafe(root, "data/scan-history.tsv");
  const appsMd = readSafe(root, "data/applications.md");
  const pipelineText = readSafe(root, "data/pipeline.md");
  const portalsText = readSafe(root, "portals.yml");
  const apps = appsMd ? parseApplications(appsMd, root) : [];
  const store = readMapLocations(root);
  const excluded = store.excluded || {};
  const scanLoc = scanHistoryLocations(scanHistoryText);

  const newOffers = collectNewOffers({ scanHistoryText, apps, pipelineText, portalsText, now, days });
  // 已评估岗位不要求投递，单独归到 evaluated 图层；进行中的投递状态归 applied 图层。
  const trackedRows = apps
    .map((app) => {
      const status = cleanStatus(app.status);
      return { app, status, layer: mapLayerForStatus(status) };
    })
    .filter((row) => row.layer);

  const jobs = [];

  for (const offer of newOffers) {
    const urlKey = normalizeUrl(offer.url);
    const id = `new:${urlKey || offer.url}`;
    // 人工判断原帖没有地点后移出的岗位：不再进地图、未定位计数与自动补抓。
    if (excluded[urlKey || id]) continue;
    const fetched = urlKey ? store.fetched?.[urlKey] : null;
    const manual = urlKey ? getManualLocation(store, offer.url) : null;
    const companyRaw = String(fetched?.company || offer.company || "").trim();
    const company = companyRaw === "?" ? "" : companyRaw;
    const rawLocation = manual?.location || pickDetailedLocation([fetched?.location, offer.location]);
    const locations = manual?.location ? [normalizeLocationText(manual.location)] : splitLocations(rawLocation);
    jobs.push({
      id,
      layer: "new",
      url: offer.url,
      company,
      role: offer.title || "",
      location: locations.join(" / "),
      locations,
      salary: offer.salaryText || "",
      source: sourceLabel(offer.ats || offer.source),
      postedAt: offer.postedAt || "",
      postedDays: offer.postedDays ?? postedDaysAgo(offer.postedAt, now),
      manual: manualToClient(manual),
    });
  }

  for (const { app, status, layer } of trackedRows) {
    const urlKey = normalizeUrl(app.url);
    const id = `applied:${app.n}`;
    if (excluded[urlKey || id]) continue;
    const fetched = urlKey ? store.fetched?.[urlKey] : null;
    const manual = urlKey ? getManualLocation(store, app.url) : null;
    const trackerLoc = normalizeLocationText(app.location || "");
    const reportFile = resolveReportFile(root, app);
    const reportLoc = readReportLocation(reportFile);
    const scan = urlKey ? scanLoc.get(urlKey) || "" : "";
    const rawLocation =
      manual?.location || pickDetailedLocation([trackerLoc, fetched?.location, reportLoc.header, scan, reportLoc.body]);
    const locations = manual?.location ? [normalizeLocationText(manual.location)] : splitLocations(rawLocation);
    const company = String(app.company && app.company !== "?" ? app.company : fetched?.company || "").trim();
    jobs.push({
      id,
      layer,
      n: app.n,
      url: app.url || "",
      company,
      role: app.role || "",
      location: locations.join(" / "),
      locations,
      salary: "",
      status,
      score: app.score || "",
      reportNum: reportNumFromApp(app),
      postedDays: 0,
      source: "",
      manual: manualToClient(manual),
    });
  }

  return { jobs, poi: poiCacheForClient(store, now), excluded: excludedJobsForClient(store), generatedAt: new Date(now).toISOString() };
}

function manualToClient(manual) {
  if (!manual) return null;
  const lng = Number(manual.lng);
  const lat = Number(manual.lat);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  return {
    location: manual.location || "",
    district: manual.district || "",
    poiName: manual.poiName || "",
    address: manual.address || "",
    lng,
    lat,
  };
}

/** 追踪表的投递状态可能带别名/大小写，统一到规范值；未知值原样保留。 */
export function cleanStatus(status) {
  const s = String(status ?? "").trim();
  const lower = s.toLowerCase();
  const hit = [...IN_PROGRESS_STATUSES, "Evaluated", "Rejected", "Discarded", "SKIP", "Expired"].find(
    (x) => x.toLowerCase() === lower,
  );
  return hit || s;
}

function sourceLabel(src) {
  const s = String(src ?? "").trim();
  const map = {
    "browser-zhipin": "BOSS直聘",
    "browser-liepin": "猎聘",
    "browser-zhaopin": "智联招聘",
    "browser-51job": "前程无忧",
    "zh-zhipin": "BOSS直聘",
    "zh-liepin": "猎聘",
    "zh-zhaopin": "智联招聘",
    "zh-51job": "前程无忧",
  };
  return map[s] || s;
}
