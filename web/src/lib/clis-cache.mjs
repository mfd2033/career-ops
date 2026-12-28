// Browser-side runtime-detection cache (ADR-0015).
//
// The config page auto-detects installed CLIs ONCE per browser: the presence of
// this key IS the "already checked" flag — it is written only after a
// successful detection and makes every later page open render from cache
// without hitting /api/clis. The sole refresh path is the manual re-check
// button, which overwrites this entry with fresh results. A missing key,
// corrupt JSON, or wrong shape all read as "never checked" so the next open
// auto-detects again (a failed first check must not permanently disable it).
//
// Deliberately separate from the `career-ops:config` key: that one holds user
// preferences, this one holds a machine fact — clearing config must not lose
// the detection record, and 8 CLIs' full model lists would bloat it.

import { CLI_LABELS } from "./cli-labels.mjs";

const STORAGE_KEY = "career-ops:clis";

/** id → display name for every runtime KNOWN can spawn; its keys double as the
 *  expected engine set a cached detection must cover. */
const KNOWN_IDS = Object.keys(CLI_LABELS);

/** @type {"career-ops:clis"} */
export const CLIS_CACHE_KEY = STORAGE_KEY;

/**
 * The cached detection, or null when there is no usable one.
 *
 * @returns {{ checkedAt: number, clis: Array<Record<string, unknown>> } | null}
 */
export function readClisCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    // Shape, not contents: the clis entries are whatever /api/clis returned
    // last time — validating them field-by-field here would just duplicate the
    // form's own fallbacks (missing optional fields render as absent).
    if (typeof v?.checkedAt !== "number" || !Array.isArray(v?.clis)) return null;
    // 新增引擎（如 Loomy）后，旧版本写下的缓存必然缺这一项：继续当有效缓存用会
    // 让新引擎永远不出现在 AI 工具下拉里（除非手动点「重新检测」）。引擎清单以
    // CLI_LABELS 为唯一事实源，缺任意已知 id 即视为过期、回落为「未检测」。
    const cachedIds = new Set(v.clis.map((c) => (c && typeof c.id === "string" ? c.id : "")));
    if (!KNOWN_IDS.every((id) => cachedIds.has(id))) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * Persist a detection result; checkedAt is taken now, in this browser.
 *
 * @param {Array<Record<string, unknown>>} clis
 */
export function writeClisCache(clis) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ checkedAt: Date.now(), clis }));
  } catch {
    /* quota/private mode — the page still works, it just re-checks next open */
  }
}
