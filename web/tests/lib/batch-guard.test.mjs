// batch-guard 通用护栏单测：节奏规划 / 断点续采缓存 / 风控页面守卫 / 心跳停顿 / 拟人点击。
// 该模块与站点无关（无 DOM、无 chrome、无 BOSS 常量），可被任意批量任务复用。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const require = createRequire(import.meta.url);
const BG = require(join(ROOT, "extension", "batch-guard.js"));

test("planPacing: 自定义节奏配置（随机间隔 / 小歇 / 长冷却）完全由配置驱动", () => {
  const cfg = {
    gapMinMs: 100,
    gapMaxMs: 200,
    restEveryMin: 2,
    restEveryMax: 3,
    restMinMs: 300,
    restMaxMs: 400,
    cooldownEveryMin: 5,
    cooldownEveryMax: 5,
    cooldownMinMs: 1000,
    cooldownMaxMs: 1000,
  };
  const low = () => 0;
  const high = () => 0.999999;
  const p0 = BG.planPacing(cfg, 0, {}, low);
  assert.deepEqual(p0, { gapMs: 100, kind: "none", restMs: 0, restAt: 2, cooldownAt: 5 });
  const p1 = BG.planPacing(cfg, 0, {}, high);
  assert.equal(p1.gapMs, 200);
  assert.equal(p1.restAt, 3);
  // 到小歇点：小歇时长与下一次小歇点按配置
  const rest = BG.planPacing(cfg, 2, { restAt: 2, cooldownAt: 5 }, low);
  assert.equal(rest.kind, "rest");
  assert.equal(rest.restMs, 300);
  assert.equal(rest.restAt, 4);
  assert.equal(rest.cooldownAt, 5);
  // 到冷却点：优先长冷却，并重排下一次小歇
  const cool = BG.planPacing(cfg, 5, { restAt: 6, cooldownAt: 5 }, high);
  assert.equal(cool.kind, "cooldown");
  assert.equal(cool.restMs, 1000);
  assert.equal(cool.cooldownAt, 10);
  assert.equal(cool.restAt, 8);
  // 非法 state 值回退到随机初始化
  const recovered = BG.planPacing(cfg, 0, { restAt: NaN, cooldownAt: NaN }, low);
  assert.equal(recovered.restAt, 2);
  assert.equal(recovered.cooldownAt, 5);
});

test("createPacer / randInt: 复用配置、闭区间夹取、默认配置兜底", () => {
  const pacer = BG.createPacer({ gapMinMs: 10, gapMaxMs: 20, restEveryMin: 3, restEveryMax: 3, restMinMs: 1, restMaxMs: 2 });
  assert.equal(pacer.config.gapMinMs, 10);
  assert.equal(pacer.plan(0, {}, () => 0).gapMs, 10);
  assert.equal(pacer.plan(0, {}, () => 0.999999).gapMs, 20);
  assert.equal(pacer.plan(0, {}, () => 0.999999).restAt, 3);

  assert.equal(BG.randInt(5, 7, () => 0), 5);
  assert.equal(BG.randInt(5, 7, () => 0.999999), 7);
  assert.equal(BG.randInt(5, 7, () => -1), 5);
  assert.equal(BG.randInt(5, 7, () => 99), 7);

  const defaults = BG.normalizePacingConfig();
  assert.ok(defaults.gapMinMs > 0);
  assert.ok(defaults.gapMaxMs >= defaults.gapMinMs);
  assert.ok(defaults.cooldownEveryMax >= defaults.cooldownEveryMin);
  // 下界大于上界时夹取为上界=下界
  const clamped = BG.normalizePacingConfig({ gapMinMs: 50, gapMaxMs: 10, restEveryMin: 8, restEveryMax: 2 });
  assert.equal(clamped.gapMaxMs, 50);
  assert.equal(clamped.restEveryMin, 8);
  assert.equal(clamped.restEveryMax, 8);
});

test("normalizeResumeCache: 版本不符/缺键/校验失败/过期均剔除，sanitize 规整字段", () => {
  const now = 10_000_000;
  const raw = {
    v: 1,
    entries: {
      ok: { id: "a", val: 1, at: now - 10 },
      old: { id: "b", val: 2, at: now - 9999 },
      bad: { val: 3, at: now },
      noAt: { id: "d" },
      garbage: "x",
    },
  };
  const opts = {
    now,
    ttlMs: 100,
    version: 1,
    isValid: (hit) => typeof hit.id === "string",
    sanitize: (hit) => ({ id: hit.id.trim(), val: hit.val, at: Number(hit.at) || 0 }),
  };
  const got = BG.normalizeResumeCache(raw, opts);
  assert.deepEqual(Object.keys(got), ["ok"]);
  assert.deepEqual(got.ok, { id: "a", val: 1, at: now - 10 });
  // 版本不符 → 空；非对象 → 空；ttl<=0 不过期
  assert.deepEqual(BG.normalizeResumeCache({ v: 2, entries: raw.entries }, opts), {});
  assert.deepEqual(BG.normalizeResumeCache(null, opts), {});
  assert.equal(Object.keys(BG.normalizeResumeCache(raw, { ...opts, ttlMs: 0 })).includes("old"), true);
  // isValid / sanitize 抛错时跳过该条，不炸整体
  const thrown = BG.normalizeResumeCache(raw, {
    ...opts,
    isValid: () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(thrown, {});
});

test("createResumeCache: 写入→读取往返、TTL/版本失效、存储异常不影响调用方", async () => {
  const store = {};
  const storage = {
    get: async (key) => (key in store ? { [key]: store[key] } : {}),
    set: async (obj) => Object.assign(store, obj),
  };
  const cache = BG.createResumeCache({
    storageKey: "test.cache.v1",
    version: 1,
    ttlMs: 1000,
    isValid: (hit) => typeof hit.id === "string",
    storage,
  });
  assert.deepEqual(await cache.read(), {});
  cache.write({ k1: { id: "x", at: Date.now() }, k2: { missing: true, at: Date.now() } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(Object.keys(await cache.read()), ["k1"]);

  // 条目过期 → 读不出
  store["test.cache.v1"] = { v: 1, entries: { k1: { id: "x", at: Date.now() - 5000 } } };
  assert.deepEqual(await cache.read(), {});
  // 版本不符 → 读不出
  store["test.cache.v1"] = { v: 2, entries: { k1: { id: "x", at: Date.now() } } };
  assert.deepEqual(await cache.read(), {});

  // 存储抛错：read 返回空对象、write 不抛
  const broken = BG.createResumeCache({
    storageKey: "test.cache.v1",
    storage: {
      get: async () => {
        throw new Error("io");
      },
      set: () => {
        throw new Error("io");
      },
    },
  });
  assert.deepEqual(await broken.read(), {});
  assert.doesNotThrow(() => broken.write({ a: { at: 1 } }));
});

test("createPageGuard: 目标页放行、拦截特征命中返回停止原因、离开目标页兜底", () => {
  const guard = BG.createPageGuard({
    isTargetPage: (p) => p.startsWith("/chat"),
    blocks: [
      {
        test: ({ href, title }) => /verify/i.test(href) || /安全验证/.test(title),
        message: "触发安全验证，已停止",
      },
    ],
    leftTargetMessage: ({ href }) => `离开目标页（${href}）`,
  });
  const doc = (title) => ({ title });
  // 目标页内：不管标题如何都放行
  assert.equal(guard.reason({ pathname: "/chat/1", href: "https://x/chat/1" }, doc("安全验证")), "");
  // 离开目标页且命中验证特征
  assert.equal(
    guard.reason({ pathname: "/verify", href: "https://x/verify" }, doc("x")),
    "触发安全验证，已停止",
  );
  // 离开目标页但未命中拦截特征 → 兜底原因
  assert.equal(
    guard.reason({ pathname: "/login", href: "https://x/login" }, doc("登录")),
    "离开目标页（https://x/login）",
  );
  // 拿不到 location（node 默认）→ 空串，不误报
  assert.equal(guard.reason(), "");
  // 无兜底文案时返回空串
  const bare = BG.createPageGuard({ isTargetPage: () => false });
  assert.equal(bare.reason({ pathname: "/x", href: "u" }, doc("t")), "");
});

test("politeRest: 分段心跳（≤heartbeatMs）并在停止/拦截时立刻返回 false", async () => {
  let beats = 0;
  const ok = await BG.politeRest(35, { heartbeatMs: 10, onHeartbeat: () => beats++ });
  assert.equal(ok, true);
  assert.ok(beats >= 2, `长停顿应拆段心跳，实际 ${beats} 次`);

  // 已被要求停止：立刻 false，不心跳
  let beats2 = 0;
  const stopped = await BG.politeRest(10000, {
    heartbeatMs: 10,
    onHeartbeat: () => beats2++,
    shouldStop: async () => true,
  });
  assert.equal(stopped, false);
  assert.equal(beats2, 0);

  // 命中拦截：立刻 false
  const blocked = await BG.politeRest(10000, { heartbeatMs: 10, isBlocked: () => true });
  assert.equal(blocked, false);

  // 0ms：直接走完
  assert.equal(await BG.politeRest(0, {}), true);
});

test("humanClick: 滚动 + 点击触发；无 click 方法/空值返回 false", () => {
  const events = [];
  const el = {
    scrollIntoView: () => events.push("scroll"),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    dispatchEvent: (e) => events.push(e.type),
    click: () => events.push("click"),
  };
  assert.equal(BG.humanClick(el), true);
  assert.equal(events[0], "scroll");
  assert.equal(events[events.length - 1], "click");
  assert.equal(BG.humanClick(null), false);
  assert.equal(BG.humanClick({}), false);
});

test("manifest: 四个招聘站点都在 site-*.js 之前加载 batch-guard.js，且文件存在", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
  assert.equal(existsSync(join(ROOT, "extension", "batch-guard.js")), true);
  const siteBlocks = manifest.content_scripts.filter((b) => (b.js || []).some((f) => /^site-.*\.js$/.test(f)));
  assert.equal(siteBlocks.length, 4);
  for (const block of siteBlocks) {
    const js = block.js || [];
    const guardAt = js.indexOf("batch-guard.js");
    const siteAt = js.findIndex((f) => /^site-.*\.js$/.test(f));
    assert.ok(guardAt > -1, `缺少 batch-guard.js: ${block.matches}`);
    assert.ok(guardAt < siteAt, `batch-guard.js 必须排在站点脚本之前: ${block.matches}`);
  }
});
