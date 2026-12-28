// 补抓运行时（服务端单例）：构建待补抓任务、通过 bsk / 通用 fetch 读取原帖、
// 抽取公司与地点并写入 data/map-locations.json 的 fetched 段。

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { buildMapOverview } from "./map-overview.mjs";
import { putFetchedLocation, putLastCaptureRun, readMapLocations, locationKey } from "./map-locations.mjs";
import { prewarmPoiLocations } from "./poi-resolve.mjs";
import { expandVariants, hasDetailedAddress, isJobMissingForMap, isJobUnlocated, normalizeMapLayer } from "./map-core.mjs";
import {
  createCaptureManager,
  extractPostingMeta,
  extractFromJobPosting,
  extractJsonLdBlocks,
  pickCaptureLocation,
} from "./map-capture.mjs";
import { isBskBoardUrl } from "../bsk-daemon.mjs";

const CAPTURE_TIMEOUT_MS = 90_000;
const FETCH_TIMEOUT_MS = 12_000;
// 地点提取版本：升级提取规则后 +1，让旧结果（如被岗位字段污染的文本或只存了「郑州」）再补抓一次。
// 已按当前版本补抓过、地点仍未变细的岗位不再反复进队列，避免每次批量补抓都重试死循环。
export const LOCATION_CAPTURE_VERSION = 5;
const globalScope = globalThis;

/**
 * 待补抓任务：与地图页「缺少地点」口径一致 —— 缺地点/公司名，或公司 POI 全部未命中。
 * 后者仅对旧提取版本结果再补抓一次（详细地址可能落在正文里没读出来）。
 */
export function buildCaptureTasks(root) {
  let overview = { jobs: [], poi: {} };
  try {
    overview = buildMapOverview(root, { days: 30 });
  } catch {
    overview = { jobs: [], poi: {} };
  }
  const jobs = Array.isArray(overview.jobs) ? overview.jobs : [];
  const variants = expandVariants(jobs);
  let store = { fetched: {} };
  try {
    store = readMapLocations(root);
  } catch {
    store = { fetched: {} };
  }
  const tasks = [];
  for (const job of jobs) {
    if (!/^https?:\/\//i.test(job.url || "")) continue;
    // 手动确认过位置的岗位不再自动补抓覆盖。
    if (job.manual) continue;
    const fetched = store.fetched?.[locationKey(job.url)];
    const capturedCurrent = Boolean(fetched && Number(fetched.captureVersion || 0) >= LOCATION_CAPTURE_VERSION);
    const baseMissing = isJobUnlocated(job);
    const mapMissing = baseMissing || isJobMissingForMap(job, variants, overview.poi);
    if (!mapMissing) {
      // 已定位但地点只到城市/区县：BOSS/猎聘等原帖通常带更细的「工作地址」，按版本补抓一次；
      // 已按当前版本抓过仍未变细的不再反复入队。
      const coarseZhBoard = isBskBoardUrl(job.url) && !hasDetailedAddress(job.location);
      if (!coarseZhBoard || capturedCurrent) continue;
    }
    // 已有公司名和城市地点，只是 POI 没命中或地点不够细：仅当从未按当前版本补抓过时才再抓。
    if (!baseMissing && capturedCurrent) continue;
    tasks.push({
      url: job.url,
      layer: job.layer,
      company: job.company || "",
      role: job.role || "",
      location: job.location || "",
    });
  }
  return tasks;
}

function runNodeJson(root, script, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(root, script);
    if (!fs.existsSync(scriptPath)) {
      reject(new Error(`缺少抓取脚本：${script}`));
      return;
    }
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { cwd: root, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const raw = String(stderr || stdout || err.message || "").trim();
          let msg = raw.split(/\r?\n/).filter(Boolean).pop() || err.message;
          try {
            const parsed = JSON.parse(msg);
            if (parsed?.error) msg = parsed.error;
          } catch {
            /* 非 JSON 错误行 */
          }
          reject(new Error(msg.slice(0, 200)));
          return;
        }
        try {
          resolve(JSON.parse(String(stdout || "").trim()));
        } catch {
          reject(new Error("抓取脚本返回了无法解析的输出"));
        }
      },
    );
  });
}

function htmlToText(html) {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

async function fetchPosting(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (compatible; career-ops-map/1.0)", accept: "text/html,application/xhtml+xml" },
    });
    if (!res.ok) throw new Error(`原帖返回 HTTP ${res.status}`);
    const html = await res.text();
    const blocks = extractJsonLdBlocks(html);
    let company = "";
    let location = "";
    for (const b of blocks) {
      const meta = extractFromJobPosting(b);
      if (!company && meta.company) company = meta.company;
      if (!location && meta.location) location = meta.location;
    }
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? htmlToText(titleMatch[1]) : "";
    return { title, text: htmlToText(html), company, location };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 抓取单条原帖并写入缓存。zh 招聘站走浏览器通道（bsk-extract.mjs），
 * 其他站点走通用 HTTP + JSON-LD。抓不到必要信息时抛错并写一条 error 记录。
 */
export async function runCaptureTask(root, task) {
  const url = String(task?.url ?? "").trim();
  if (!/^https?:\/\//i.test(url)) throw new Error("无效的岗位链接");
  let raw;
  let source;
  if (isBskBoardUrl(url)) {
    const parsed = await runNodeJson(root, "bsk-extract.mjs", [url, "--mode", "jd", "--max-chars", "20000"], CAPTURE_TIMEOUT_MS);
    raw = { title: parsed.title || "", text: parsed.text || "", company: "", location: "" };
    source = "bsk";
  } else {
    raw = await fetchPosting(url);
    source = "fetch";
  }
  const meta = extractPostingMeta({
    text: raw.text,
    title: raw.title,
    layer: task.layer,
    company: task.company,
    role: task.role,
  });
  const company = meta.company || raw.company || String(task.company || "");
  // raw.location 可能是详情页横幅城市（如 BOSS 的「郑州」），正文提取的详细地址更具体时优先。
  const location = pickCaptureLocation(raw.location, meta.location);
  const layer = normalizeMapLayer(task.layer);
  const missing = [];
  if (!location) missing.push("地点");
  if (layer === "new" && !company) missing.push("公司名");
  if (missing.length) {
    putFetchedLocation(root, url, { company, location, source, error: `原帖未提取到${missing.join("、")}` });
    throw new Error(`原帖未提取到${missing.join("、")}`);
  }
  const record = putFetchedLocation(root, url, { company, location, source, captureVersion: LOCATION_CAPTURE_VERSION });
  // 补抓拿到公司名和地点后立刻预匹配 POI，地图页只读缓存；高德异常不影响补抓结果。
  await prewarmPoiLocations(root, [{ company, location }], { minGapMs: 0 });
  return { company, location, source, record };
}

/** 把任务管理器的一轮结果规整成落盘形状：只保留界面需要展示的字段。 */
export function normalizeLastCaptureRun(run) {
  const results = (Array.isArray(run?.results) ? run.results : []).map((item) => {
    const ok = Boolean(item?.ok);
    const meta = ok && item?.result && typeof item.result === "object" ? item.result : {};
    return {
      url: String(item?.url || ""),
      layer: normalizeMapLayer(item?.layer),
      company: String(ok ? meta.company || item?.company || "" : item?.company || "").trim(),
      role: String(item?.role || "").trim(),
      ok,
      location: ok ? String(meta.location || "").trim() : "",
      error: ok ? "" : String(item?.error || "补抓失败").trim(),
      source: ok ? String(meta.source || "").trim() : "",
      at: String(item?.at || ""),
    };
  });
  return {
    startedAt: String(run?.startedAt || ""),
    finishedAt: String(run?.finishedAt || ""),
    total: Number(run?.total) || results.length,
    succeeded: Number(run?.succeeded) || 0,
    failed: Number(run?.failed) || 0,
    results,
  };
}

function getManager(root) {
  const key = "__careerOpsMapCaptureManager";
  if (!globalScope[key] || globalScope[key].root !== root) {
    globalScope[key] = {
      root,
      manager: createCaptureManager({
        captureTask: (task) => runCaptureTask(root, task),
        onFinish: (run) => {
          const lastRun = normalizeLastCaptureRun(run);
          // 空队列的 done 不覆盖上一轮真实结果
          if (lastRun.total > 0) putLastCaptureRun(root, lastRun);
        },
      }),
    };
  }
  return globalScope[key].manager;
}

export function captureStatus(root) {
  return getManager(root).status();
}

export function startCapture(root) {
  const manager = getManager(root);
  const tasks = buildCaptureTasks(root);
  return manager.start(tasks);
}

export function pauseCapture(root) {
  return getManager(root).pause();
}

export function resumeCapture(root) {
  return getManager(root).resume();
}

export async function captureOne(root, task) {
  return getManager(root).one(task);
}

/**
 * 评估完成后自动补抓的入队判定：人工移出、手动定点、已有地点缓存都不再补抓。
 * 返回待抓任务；应跳过时返回 null。
 */
export function buildEvaluationCaptureTask(root, { url, layer = "evaluated", company = "", role = "" } = {}) {
  const cleanUrl = String(url ?? "").trim();
  if (!/^https?:\/\//i.test(cleanUrl)) return null;
  let store = { excluded: {}, manual: {}, fetched: {} };
  try {
    store = readMapLocations(root);
  } catch {
    store = { excluded: {}, manual: {}, fetched: {} };
  }
  const key = locationKey(cleanUrl);
  if (store.excluded?.[key]) return null;
  if (store.manual?.[key]?.location) return null;
  if (store.fetched?.[key]?.location) return null;
  return {
    url: cleanUrl,
    layer: normalizeMapLayer(layer),
    company: String(company || "").trim(),
    role: String(role || "").trim(),
    location: "",
  };
}

/** 评估完成后自动补抓单条岗位；跳过条件见 buildEvaluationCaptureTask。 */
export async function captureAfterEvaluation(root, job) {
  const task = buildEvaluationCaptureTask(root, job);
  if (!task) {
    // 已补抓过（或人工修正/移出）的岗位不再补抓；已有公司+地点但 POI 缓存缺失时顺手补齐。
    const store = readMapLocations(root);
    const key = locationKey(job?.url);
    const fetched = key ? store.fetched?.[key] : null;
    if (fetched?.location && !store.manual?.[key]?.location) {
      const company = String(fetched.company || job?.company || "").trim();
      if (company) await prewarmPoiLocations(root, [{ company, location: fetched.location }], { minGapMs: 0 });
    }
    return { ok: false, skipped: true };
  }
  return captureOne(root, task);
}

/**
 * 评估完成后按评估岗位 URL 兜底预匹配 POI：补抓失败或跳过时，报告/追踪表里已经有的
 * 公司+地点也能写入地图缓存，避免进地图页才发现未匹配。
 */
export async function prewarmMapPoisForUrls(root, urls, opts = {}) {
  const wanted = new Set((Array.isArray(urls) ? urls : []).map((url) => locationKey(url)).filter(Boolean));
  if (wanted.size === 0) return { total: 0, found: 0, notFound: 0, cached: 0, failed: 0, stopped: "" };
  let overview = { jobs: [] };
  try {
    overview = buildMapOverview(root, { days: 30 });
  } catch {
    overview = { jobs: [] };
  }
  const pairs = [];
  for (const job of Array.isArray(overview.jobs) ? overview.jobs : []) {
    if (job?.manual || !wanted.has(locationKey(job?.url))) continue;
    const company = String(job.company || "").trim();
    if (!company) continue;
    const locations = Array.isArray(job.locations) && job.locations.length
      ? job.locations
      : job.location ? [job.location] : [];
    for (const location of locations) pairs.push({ company, location });
  }
  return prewarmPoiLocations(root, pairs, opts);
}

/** 逐条自动补抓（串行，避免批量评估后同时拉起多个浏览器抓取）。 */
export async function captureAfterEvaluationMany(root, jobs) {
  const results = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    try {
      results.push(await captureAfterEvaluation(root, job));
    } catch (err) {
      results.push({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

/**
 * 评估完成后的后台自动补抓入口：fire-and-forget，按进程串行排队，
 * 调用方不必等待（报告已带地点时地图可立即显示，补抓只负责补全详细地址）。
 */
export function scheduleEvaluationCapture(root, jobs) {
  const key = "__careerOpsEvaluationCaptureChain";
  const previous = globalScope[key] || Promise.resolve();
  const urls = (Array.isArray(jobs) ? jobs : []).map((job) => job?.url).filter(Boolean);
  const run = async () => {
    await captureAfterEvaluationMany(root, jobs);
    // 补抓只覆盖原帖可读的岗位；报告/追踪表已有地点的岗位在这里补齐 POI。
    if (urls.length > 0) await prewarmMapPoisForUrls(root, urls);
  };
  const next = previous.then(run, run);
  globalScope[key] = next.catch(() => {});
  return globalScope[key];
}
