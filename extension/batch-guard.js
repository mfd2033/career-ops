// batch-guard.js — 批量自动化任务的通用护栏（纯逻辑 + 可注入依赖，无站点、无 DOM 耦合）。
//
// 从 BOSS 投递日期全量采集（site-boss.js）抽出的防风控能力，可复用到其他需要
// 逐条点击/请求的批量业务：
//   - 节奏：随机间隔 + 小歇 + 长冷却（planPacing / createPacer），把有效速率压到
//     平台可接受的区间，并让长冷却跨过风控滑动窗口
//   - 断点续采：业务身份 → 已成功结果 + TTL（normalizeResumeCache / createResumeCache），
//     重跑命中缓存直接复用、不再触达上游；只存成功项，失败/临时态下轮重试
//   - 风控/拦截守卫：每步前判定是否被带到验证页/登录页/离开目标页（createPageGuard），
//     命中即停手、保留已取结果
//   - 心跳停顿：长停顿拆成 ≤heartbeatMs 小段，每段写心跳（喂看门狗）并响应停止/拦截
//     （politeRest）
//   - 拟人点击：scrollIntoView + 指针事件派发 + click（humanClick，网页类业务用）
//
// 站点专属的东西（选择器、身份键、拦截特征、URL 规则）不在这里，由调用方注入。
// 浏览器里挂在 window.__careerBatchGuard；node 单测可直接 require。
(function () {
  "use strict";

  const DEFAULT_HEARTBEAT_MS = 8000;
  const DEFAULT_RESUME_TTL_MS = 7 * 24 * 60 * 60 * 1000;

  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

  /** [lo, hi] 闭区间随机整数；random 可注入（测试用），下界 0、上界 0.999999 夹取。 */
  function randInt(min, max, random) {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    const r = typeof random === "function" ? random() : Math.random();
    const clamped = !Number.isFinite(r) ? 0 : r >= 1 ? 0.999999 : r < 0 ? 0 : r;
    return lo + Math.floor(clamped * (hi - lo + 1));
  }

  /** 补全/夹取节奏配置（字段省略时给默认值；下界 > 上界时按上界=下界处理）。 */
  function normalizePacingConfig(raw) {
    const c = raw && typeof raw === "object" ? raw : {};
    const nonNeg = (v, d) => (Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : d);
    const gapMinMs = nonNeg(c.gapMinMs, 3000);
    const gapMaxMs = Math.max(gapMinMs, nonNeg(c.gapMaxMs, gapMinMs));
    const atLeastOne = (v, d) => {
      const n = nonNeg(v, d);
      return n >= 1 ? n : d;
    };
    const restEveryMin = atLeastOne(c.restEveryMin, 15);
    const restEveryMax = Math.max(restEveryMin, atLeastOne(c.restEveryMax, restEveryMin));
    const restMinMs = nonNeg(c.restMinMs, 25000);
    const restMaxMs = Math.max(restMinMs, nonNeg(c.restMaxMs, restMinMs));
    const cooldownEveryMin = atLeastOne(c.cooldownEveryMin, 100);
    const cooldownEveryMax = Math.max(cooldownEveryMin, atLeastOne(c.cooldownEveryMax, cooldownEveryMin));
    const cooldownMinMs = nonNeg(c.cooldownMinMs, 3 * 60 * 1000);
    const cooldownMaxMs = Math.max(cooldownMinMs, nonNeg(c.cooldownMaxMs, cooldownMinMs));
    return {
      gapMinMs,
      gapMaxMs,
      restEveryMin,
      restEveryMax,
      restMinMs,
      restMaxMs,
      cooldownEveryMin,
      cooldownEveryMax,
      cooldownMinMs,
      cooldownMaxMs,
    };
  }

  /**
   * 下一次任务间停顿 / 小歇 / 长冷却安排（纯函数）。
   * @param {object} config 节奏配置（见 normalizePacingConfig 字段）
   * @param {number} count 已执行次数（缓存命中不计入）
   * @param {{restAt?:number, cooldownAt?:number}} [state] 上次安排
   * @param {() => number} [random] 注入随机源（测试用）
   * @returns {{gapMs:number, kind:"none"|"rest"|"cooldown", restMs:number, restAt:number, cooldownAt:number}}
   */
  function planPacing(config, count, state, random) {
    const c = normalizePacingConfig(config);
    const gapMs = randInt(c.gapMinMs, c.gapMaxMs, random);
    const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    let restAt =
      state && Number.isFinite(state.restAt) ? state.restAt : randInt(c.restEveryMin, c.restEveryMax, random);
    let cooldownAt =
      state && Number.isFinite(state.cooldownAt)
        ? state.cooldownAt
        : randInt(c.cooldownEveryMin, c.cooldownEveryMax, random);
    let kind = "none";
    let restMs = 0;
    if (n >= cooldownAt) {
      kind = "cooldown";
      restMs = randInt(c.cooldownMinMs, c.cooldownMaxMs, random);
      cooldownAt = n + randInt(c.cooldownEveryMin, c.cooldownEveryMax, random);
      // 冷却后重新起算小歇，别紧接着再歇一次
      restAt = n + randInt(c.restEveryMin, c.restEveryMax, random);
    } else if (n >= restAt) {
      kind = "rest";
      restMs = randInt(c.restMinMs, c.restMaxMs, random);
      restAt = n + randInt(c.restEveryMin, c.restEveryMax, random);
    }
    return { gapMs, kind, restMs, restAt, cooldownAt };
  }

  /** 绑定一套节奏配置，返回 { config, plan(count, state, random) }。 */
  function createPacer(config) {
    const cfg = normalizePacingConfig(config);
    return {
      config: cfg,
      plan(count, state, random) {
        return planPacing(cfg, count, state, random);
      },
    };
  }

  /**
   * 规整跨轮续采缓存（纯函数）：只保留校验通过、未过期的条目。
   * 存储形状固定为 { v: version, entries: { [key]: entry } }。
   * @param {unknown} raw 存储里的原始值
   * @param {object} [options] { now, ttlMs(<=0 表示不过期), version=1, isValid(entry), sanitize(entry) }
   * @returns {Object<string, object>}
   */
  function normalizeResumeCache(raw, options) {
    const o = options && typeof options === "object" ? options : {};
    const version = o.version == null ? 1 : o.version;
    const entries = raw && raw.v === version && raw.entries && typeof raw.entries === "object" ? raw.entries : null;
    if (!entries) return {};
    const now = typeof o.now === "number" ? o.now : Date.now();
    const ttlMs = Number.isFinite(Number(o.ttlMs)) ? Number(o.ttlMs) : 0;
    const isValid = typeof o.isValid === "function" ? o.isValid : (hit) => !!hit && typeof hit === "object";
    const sanitize = typeof o.sanitize === "function" ? o.sanitize : (hit) => hit;
    const out = {};
    for (const key of Object.keys(entries)) {
      const hit = entries[key];
      if (!hit || typeof hit !== "object") continue;
      try {
        if (!isValid(hit)) continue;
      } catch {
        continue;
      }
      let norm = null;
      try {
        norm = sanitize(hit, key);
      } catch {
        norm = null;
      }
      if (!norm || typeof norm !== "object") continue;
      const stamp = Number(norm.at) || 0;
      if (!stamp) continue;
      if (ttlMs > 0 && now - stamp > ttlMs) continue;
      out[key] = norm;
    }
    return out;
  }

  /**
   * 跨轮断点续采缓存（chrome.storage.local 或注入的 storage）。
   * @param {object} options
   * @param {string} options.storageKey 存储键
   * @param {number} [options.ttlMs=7d] 条目有效期（<=0 不过期）
   * @param {number} [options.version=1] 存储结构版本（不匹配时视为空）
   * @param {(hit:object)=>boolean} [options.isValid] 条目是否可用（如必须有 url+date）
   * @param {(hit:object, key:string)=>object|null} [options.sanitize] 规整条目（裁剪字段）
   * @param {{get:Function,set:Function}} [options.storage] 默认 chrome.storage.local
   * @returns {{storageKey:string, version:number, ttlMs:number, normalize:Function, read:Function, write:Function}}
   */
  function createResumeCache(options) {
    const o = options && typeof options === "object" ? options : {};
    const storageKey = String(o.storageKey || "");
    const version = o.version == null ? 1 : o.version;
    const ttlMs = Number.isFinite(Number(o.ttlMs)) ? Number(o.ttlMs) : DEFAULT_RESUME_TTL_MS;
    const inferStorage = () => {
      try {
        return typeof chrome !== "undefined" && chrome.storage && chrome.storage.local ? chrome.storage.local : null;
      } catch {
        return null;
      }
    };
    const getStorage = () => o.storage || inferStorage();
    const normalize = (raw, now, ttlOverride) =>
      normalizeResumeCache(raw, {
        now,
        ttlMs: typeof ttlOverride === "number" ? ttlOverride : ttlMs,
        version,
        isValid: o.isValid,
        sanitize: o.sanitize,
      });
    async function read() {
      if (!storageKey) return {};
      try {
        const s = getStorage();
        if (!s) return {};
        const got = await s.get(storageKey);
        return normalize(got && got[storageKey], Date.now());
      } catch {
        return {};
      }
    }
    function write(entries) {
      if (!storageKey) return;
      try {
        const s = getStorage();
        if (!s) return;
        const p = s.set({ [storageKey]: { v: version, entries } });
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {
        /* 写失败只影响下次续采效率，不影响本轮 */
      }
    }
    return { storageKey, version, ttlMs, normalize, read, write };
  }

  /**
   * 风控/拦截页面守卫：目标页判定 + 拦截特征（URL/标题）+ 离开目标页兜底。
   * 每步前调用 reason()；非空字符串 = 应立刻停手（内容作为停止原因）。
   * @param {object} options
   * @param {(pathname:string)=>boolean} options.isTargetPage 是否仍在目标页
   * @param {Array<{test:(ctx:{href:string,title:string,pathname:string})=>boolean, message:string|Function}>} [options.blocks]
   * @param {string|Function} [options.leftTargetMessage] 未命中拦截特征但离开目标页时的原因
   * @returns {{reason:(loc?:Location, doc?:Document)=>string}}
   */
  function createPageGuard(options) {
    const o = options && typeof options === "object" ? options : {};
    const isTargetPage = typeof o.isTargetPage === "function" ? o.isTargetPage : () => true;
    const blocks = Array.isArray(o.blocks) ? o.blocks : [];
    const leftTargetMessage = o.leftTargetMessage;
    function reason(loc, doc) {
      try {
        const l = loc || (typeof location !== "undefined" ? location : null);
        const d = doc || (typeof document !== "undefined" ? document : null);
        if (!l) return "";
        const pathname = String(l.pathname || "");
        if (isTargetPage(pathname)) return "";
        const href = String(l.href || "");
        const title = String((d && d.title) || "");
        for (const b of blocks) {
          if (!b || typeof b.test !== "function") continue;
          let hit = false;
          try {
            hit = !!b.test({ href, title, pathname });
          } catch {
            hit = false;
          }
          if (!hit) continue;
          const msg = b.message;
          if (typeof msg === "function") {
            try {
              return String(msg({ href, title, pathname }) || "");
            } catch {
              return "页面被拦截，已停止";
            }
          }
          return String(msg || "页面被拦截，已停止");
        }
        if (leftTargetMessage) {
          if (typeof leftTargetMessage === "function") {
            try {
              return String(leftTargetMessage({ href, title, pathname }) || "");
            } catch {
              return "";
            }
          }
          return String(leftTargetMessage);
        }
        return "";
      } catch {
        return "";
      }
    }
    return { reason };
  }

  /**
   * 心跳式长停顿：拆成 ≤heartbeatMs 的小段，每段写心跳并检查停止/拦截。
   * @param {number} ms 总时长
   * @param {object} [options]
   * @param {number} [options.heartbeatMs=8000] 单段上限
   * @param {()=>void} [options.onHeartbeat] 每段回调（写状态/刷新 updatedAt）
   * @param {()=>boolean|Promise<boolean>} [options.shouldStop] 返回 true 表示被要求停止
   * @param {()=>boolean} [options.isBlocked] 返回 true 表示命中拦截（风控/验证页）
   * @param {(ms:number)=>Promise<void>} [options.sleep] 注入 sleep（测试用）
   * @returns {Promise<boolean>} true = 正常停完；false = 期间被停止或拦截
   */
  async function politeRest(ms, options) {
    const o = options && typeof options === "object" ? options : {};
    const heartbeatMs =
      Number.isFinite(Number(o.heartbeatMs)) && Number(o.heartbeatMs) > 0
        ? Math.trunc(Number(o.heartbeatMs))
        : DEFAULT_HEARTBEAT_MS;
    const sleep = typeof o.sleep === "function" ? o.sleep : sleepMs;
    const shouldStop = typeof o.shouldStop === "function" ? o.shouldStop : null;
    const isBlocked = typeof o.isBlocked === "function" ? o.isBlocked : null;
    const onHeartbeat = typeof o.onHeartbeat === "function" ? o.onHeartbeat : null;
    const deadline = Date.now() + Math.max(0, Number(ms) || 0);
    while (Date.now() < deadline) {
      if (shouldStop && (await shouldStop())) return false;
      if (isBlocked && isBlocked()) return false;
      if (onHeartbeat) {
        try {
          onHeartbeat();
        } catch {
          /* 心跳失败不影响停顿 */
        }
      }
      await sleep(Math.min(heartbeatMs, Math.max(0, deadline - Date.now())));
    }
    if (shouldStop && (await shouldStop())) return false;
    if (isBlocked && isBlocked()) return false;
    return true;
  }

  /**
   * 拟人点击：先滚到可见 + 派发指针事件再 click。
   * 合成 click 拿不到 isTrusted，但至少避免「零指针事件直接 click」这种廉价特征。
   * @param {Element} el 目标元素
   * @returns {boolean} 是否成功触发 click
   */
  function humanClick(el) {
    if (!el || typeof el.click !== "function") return false;
    try {
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
    } catch {
      /* 滚动失败仍继续点击 */
    }
    try {
      if (typeof MouseEvent === "function" && typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        const init = {
          bubbles: true,
          cancelable: true,
          view: typeof window !== "undefined" ? window : undefined,
          clientX: Math.round(rect.left + rect.width * (0.35 + Math.random() * 0.3)),
          clientY: Math.round(rect.top + rect.height * (0.3 + Math.random() * 0.4)),
        };
        for (const type of ["mouseover", "mousemove", "mousedown", "mouseup"]) {
          el.dispatchEvent(new MouseEvent(type, init));
        }
      }
    } catch {
      /* 指针事件失败时直接 click */
    }
    try {
      el.click();
      return true;
    } catch {
      return false;
    }
  }

  const exported = {
    DEFAULT_HEARTBEAT_MS,
    DEFAULT_RESUME_TTL_MS,
    sleepMs,
    randInt,
    normalizePacingConfig,
    planPacing,
    createPacer,
    normalizeResumeCache,
    createResumeCache,
    createPageGuard,
    politeRest,
    humanClick,
  };
  if (typeof window !== "undefined") window.__careerBatchGuard = exported;
  if (typeof module !== "undefined" && module.exports) module.exports = exported;
})();
