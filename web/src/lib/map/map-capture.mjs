// 批量补抓的纯逻辑：原帖元信息提取 + 可暂停/续跑的任务管理器。
// 不直接碰 bsk / 网络，抓取函数由调用方注入，node:test 可直接测。

import { extractCompanyFromJd, extractLocationFromText, hasDetailedAddress } from "./map-core.mjs";

/**
 * 在「详情页横幅城市」与「正文提取地点」之间取值：详细地址（含街道/楼宇）优先，
 * 两边都只有城市时保留横幅值，再退回正文值。
 */
export function pickCaptureLocation(rawLocation, extractedLocation) {
  const raw = String(rawLocation ?? "").trim();
  const extracted = String(extractedLocation ?? "").trim();
  if (extracted && hasDetailedAddress(extracted)) return extracted;
  if (raw && hasDetailedAddress(raw)) return raw;
  return raw || extracted;
}

/**
 * 从原帖抓取结果里提取公司名与地点。
 * @param {{ text?: string, title?: string, layer?: string, company?: string, role?: string }} input
 */
export function extractPostingMeta({ text, title, layer, company, role } = {}) {
  const rawText = String(text ?? "");
  const existingCompany = String(company ?? "").trim();
  const extractedCompany = extractCompanyFromJd(rawText, title, existingCompany);
  const fromTitle = extractCompanyFromJd("", title, "");
  const resolvedCompany = layer === "new" ? extractedCompany || existingCompany || fromTitle : existingCompany || extractedCompany;
  const location = extractLocationFromText(rawText);
  return { company: resolvedCompany, location };
}

/** 从 JSON-LD 的 JobPosting 结构提取公司与地点（通用站点抓取用）。 */
export function extractFromJobPosting(jsonLd) {
  const items = Array.isArray(jsonLd) ? jsonLd : [jsonLd];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const graph = Array.isArray(item["@graph"]) ? item["@graph"] : [item];
    for (const node of graph) {
      if (!node || typeof node !== "object") continue;
      const type = Array.isArray(node["@type"]) ? node["@type"].join(" ") : String(node["@type"] ?? "");
      if (!/JobPosting/i.test(type)) continue;
      const org = node.hiringOrganization;
      const company = typeof org === "string" ? org : typeof org?.name === "string" ? org.name : "";
      const locs = Array.isArray(node.jobLocation) ? node.jobLocation : node.jobLocation ? [node.jobLocation] : [];
      const places = [];
      for (const loc of locs) {
        const addr = loc?.address;
        const one = typeof addr === "string" ? addr : [addr?.addressLocality, addr?.addressRegion, addr?.addressCountry].filter(Boolean).join(" · ");
        if (one) places.push(one);
      }
      if (node.jobLocationType === "TELECOMMUTE" && places.length === 0) places.push("远程");
      if (company || places.length) return { company: String(company || "").trim(), location: places.join(" / ").trim() };
    }
  }
  return { company: "", location: "" };
}

/** 从通用 HTML 中提取 JSON-LD 文本块（纯字符串解析，便于测试）。 */
export function extractJsonLdBlocks(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(String(html ?? "")))) {
    const raw = m[1].trim();
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {
      /* 非 JSON 的脚本块忽略 */
    }
  }
  return out;
}

/**
 * 把毫秒时长格式化成中文可读文本（秒 / 分秒 / 小时分）。
 * 纯界面展示用，补抓估算与状态栏共用。
 */
export function formatCaptureDuration(ms) {
  const totalSeconds = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds ? `${totalMinutes} 分 ${seconds} 秒` : `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
}

/**
 * 把预计结束时间格式成本地时钟：当天 HH:mm，次日「次日 HH:mm」，更远显示日期。
 * 无效时间返回 null，界面据此不显示。
 */
export function formatCaptureClock(etaIso, nowMs = Date.now()) {
  const eta = new Date(etaIso);
  if (Number.isNaN(eta.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(eta.getHours())}:${pad(eta.getMinutes())}`;
  const now = new Date(nowMs);
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const etaDayStart = new Date(eta.getFullYear(), eta.getMonth(), eta.getDate()).getTime();
  // 按本地日历日取整，避免夏令时 23/25 小时的日长影响判断
  const diffDays = Math.round((etaDayStart - dayStart) / 86_400_000);
  if (diffDays === 0) return hm;
  if (diffDays === 1) return `次日 ${hm}`;
  return `${eta.getMonth() + 1}月${eta.getDate()}日 ${hm}`;
}

/**
 * 把最近一次完成时间格式成本地时钟：今天 HH:mm / 昨天 HH:mm / 12月21日 HH:mm。
 * 无效时间返回 null，界面据此不显示。
 */
export function formatCaptureFinished(iso, nowMs = Date.now()) {
  const finished = new Date(iso);
  if (Number.isNaN(finished.getTime())) return null;
  const now = new Date(nowMs);
  const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((dayStart(finished) - dayStart(now)) / 86_400_000);
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(finished.getHours())}:${pad(finished.getMinutes())}`;
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === -1) return `昨天 ${hm}`;
  return `${finished.getMonth() + 1}月${finished.getDate()}日 ${hm}`;
}

/**
 * 把一轮补抓的起止时间格式化成「12月23日 16:58 – 17:27」，跨日时两端都带日期。
 * 无效时间返回 null，界面据此不显示。
 */
export function formatCapturePeriod(startedIso, finishedIso) {
  const start = new Date(startedIso);
  const finish = new Date(finishedIso);
  if (Number.isNaN(start.getTime()) || Number.isNaN(finish.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const md = (d) => `${d.getMonth() + 1}月${d.getDate()}日`;
  const sameDay =
    start.getFullYear() === finish.getFullYear() &&
    start.getMonth() === finish.getMonth() &&
    start.getDate() === finish.getDate();
  return `${md(start)} ${hm(start)} – ${sameDay ? hm(finish) : `${md(finish)} ${hm(finish)}`}`;
}

/**
 * 任务管理器：同一时间只跑一个抓取任务；暂停在当前任务结束后生效；续跑从断点继续。
 * 记录每条任务实际耗时，用于估算剩余耗时与结束时间（可注入 now 便于测试）。
 * onFinish 在整轮抓取完成、状态切到 done 之前同步调用，用于持久化上一轮结果。
 * @param {{ captureTask: (task: any) => Promise<any>, now?: () => number, onFinish?: (run: any) => void }} deps
 */
export function createCaptureManager({ captureTask, now = () => Date.now(), onFinish = null } = {}) {
  if (typeof captureTask !== "function") throw new Error("captureTask required");
  let tasks = [];
  let index = 0;
  let state = "idle";
  let pauseRequested = false;
  let current = null;
  let succeeded = 0;
  let failed = 0;
  let startedAt = null;
  let finishedAt = null;
  const errors = [];
  const results = [];
  /** 已完成任务的实际耗时（毫秒），不含暂停等待时间 */
  const taskDurations = [];
  let currentStartedAt = null;

  const snapshot = () => {
    const nowMs = now();
    const finishedElapsed = taskDurations.reduce((sum, ms) => sum + ms, 0);
    const runningElapsed = currentStartedAt == null ? 0 : Math.max(0, nowMs - currentStartedAt);
    const elapsedMs = finishedElapsed + runningElapsed;
    const avgTaskMs = taskDurations.length ? Math.round(finishedElapsed / taskDurations.length) : null;
    const remainingCount = Math.max(0, tasks.length - index);
    const remainingMs = avgTaskMs == null ? null : Math.max(0, avgTaskMs * remainingCount - runningElapsed);
    const etaAt = state === "running" && remainingMs != null ? new Date(nowMs + remainingMs).toISOString() : null;
    return {
      state,
      total: tasks.length,
      completed: index,
      succeeded,
      failed,
      current,
      startedAt,
      finishedAt,
      elapsedMs,
      avgTaskMs,
      remainingMs,
      etaAt,
      errors: errors.slice(-10),
    };
  };

  async function loop() {
    while (index < tasks.length) {
      if (pauseRequested) {
        state = "paused";
        return;
      }
      const task = tasks[index];
      current = { url: task.url, company: task.company || "", role: task.role || "", layer: task.layer || "" };
      currentStartedAt = now();
      const entry = {
        url: task.url,
        layer: task.layer || "",
        company: task.company || "",
        role: task.role || "",
        ok: true,
        result: undefined,
        error: "",
        at: new Date(currentStartedAt).toISOString(),
      };
      try {
        entry.result = await captureTask(task);
        succeeded += 1;
      } catch (err) {
        failed += 1;
        const message = err instanceof Error ? err.message : String(err);
        entry.ok = false;
        entry.error = message;
        errors.push({ url: task.url, role: task.role || "", error: message });
      }
      results.push(entry);
      taskDurations.push(Math.max(0, now() - currentStartedAt));
      currentStartedAt = null;
      index += 1;
      current = null;
    }
    finishedAt = new Date(now()).toISOString();
    if (typeof onFinish === "function") {
      try {
        onFinish({
          startedAt,
          finishedAt,
          total: tasks.length,
          succeeded,
          failed,
          results: results.map((r) => ({ ...r })),
        });
      } catch {
        /* 持久化失败不能阻断状态切换；下一次补抓会覆盖 */
      }
    }
    state = "done";
  }

  return {
    /** 开始一批任务；运行中重复调用返回当前状态，不重开。 */
    start(nextTasks) {
      if (state === "running") return snapshot();
      const seen = new Set();
      tasks = [];
      for (const t of Array.isArray(nextTasks) ? nextTasks : []) {
        if (!t || typeof t.url !== "string" || !/^https?:\/\//i.test(t.url) || seen.has(t.url)) continue;
        seen.add(t.url);
        tasks.push(t);
      }
      index = 0;
      succeeded = 0;
      failed = 0;
      errors.length = 0;
      results.length = 0;
      taskDurations.length = 0;
      currentStartedAt = null;
      finishedAt = null;
      pauseRequested = false;
      startedAt = tasks.length ? new Date(now()).toISOString() : null;
      state = tasks.length ? "running" : "done";
      if (tasks.length) void loop();
      return snapshot();
    },
    pause() {
      if (state === "running") pauseRequested = true;
      return snapshot();
    },
    /** 暂停请求发出后、当前任务还没结束时调用 resume，会撤销暂停并继续。 */
    resume() {
      if (state === "paused") {
        pauseRequested = false;
        state = "running";
        void loop();
      } else if (state === "running" && pauseRequested) {
        pauseRequested = false;
      }
      return snapshot();
    },
    status: snapshot,
    /** 直接抓一条（单条补抓）；不进入批量队列。 */
    async one(task) {
      try {
        const result = await captureTask(task);
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
