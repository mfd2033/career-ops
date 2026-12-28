import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolvePoiForLocation,
  prewarmPoiLocations,
  schedulePoiPrewarm,
} from "../../src/lib/map/poi-resolve.mjs";
import { readMapLocations, putAutoPoi } from "../../src/lib/map/map-locations.mjs";
import { addressPoiKey, poiKey } from "../../src/lib/map/map-core.mjs";
import { prewarmMapPoisForUrls } from "../../src/lib/map/capture-runtime.mjs";

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "co-poi-resolve-"));
}

function poiResponse(pois) {
  return new Response(JSON.stringify({ status: "1", pois }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function recordingFetch(handler) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return handler(String(url), calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function amapPoi({ id = "B1", name, address = "", district = "", city = "郑州市", location = "113.78,34.81" }) {
  return { id, name, address, adname: district, cityname: city, pname: "河南省", location };
}

test("resolvePoiForLocation：按公司名命中后写入缓存，再次解析不再请求高德", async () => {
  const root = tempRoot();
  try {
    const company = "超聚变";
    const location = "郑州";
    const fetchImpl = recordingFetch(() =>
      poiResponse([amapPoi({ name: "超聚变数字技术有限公司", district: "郑东新区" })]),
    );
    const first = await resolvePoiForLocation(root, { company, location, webKey: "k", fetchImpl });
    assert.equal(first.found, true);
    assert.equal(first.cached, false);
    assert.equal(first.matchedBy, "company");
    assert.equal(fetchImpl.calls.length, 1);
    const cached = readMapLocations(root).poi[poiKey(company, location)];
    assert.equal(cached.poiName, "超聚变数字技术有限公司");
    assert.equal(cached.lng, 113.78);

    const noFetch = async () => {
      throw new Error("不应再请求高德");
    };
    const second = await resolvePoiForLocation(root, { company, location, webKey: "k", fetchImpl: noFetch });
    assert.equal(second.found, true);
    assert.equal(second.cached, true);
    assert.equal(second.poi.name, "超聚变数字技术有限公司");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolvePoiForLocation：详细地址优先，地址搜不到再退回公司名", async () => {
  const root = tempRoot();
  try {
    const company = "某公司";
    const location = "郑州金水区平安保险大厦";
    const fetchImpl = recordingFetch((url) => {
      if (decodeURIComponent(url).includes("平安保险大厦")) {
        return poiResponse([amapPoi({ id: "A1", name: "平安保险大厦", address: "经三路68号", district: "金水区" })]);
      }
      return poiResponse([]);
    });
    const res = await resolvePoiForLocation(root, { company, location, webKey: "k", fetchImpl });
    assert.equal(res.found, true);
    assert.equal(res.matchedBy, "address");
    const store = readMapLocations(root);
    assert.ok(store.poi[addressPoiKey(location)]);
    assert.equal(store.poi[poiKey(company, location)], undefined);
    assert.equal(fetchImpl.calls.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolvePoiForLocation：地址与公司都查不到时写负缓存，TTL 内不再请求", async () => {
  const root = tempRoot();
  try {
    const company = "查无此司科技";
    const location = "郑州";
    const fetchImpl = recordingFetch(() => poiResponse([]));
    const first = await resolvePoiForLocation(root, { company, location, webKey: "k", fetchImpl });
    assert.deepEqual({ found: first.found, reason: first.reason }, { found: false, reason: "not_found" });
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(readMapLocations(root).poi[poiKey(company, location)].notFound, true);

    const second = await resolvePoiForLocation(root, { company, location, webKey: "k", fetchImpl });
    assert.equal(second.found, false);
    assert.equal(second.cached, true);
    assert.equal(fetchImpl.calls.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolvePoiForLocation：缺少 Web 服务 Key 抛错且不写负缓存", async () => {
  const root = tempRoot();
  try {
    const fetchImpl = recordingFetch(() => poiResponse([]));
    await assert.rejects(
      () => resolvePoiForLocation(root, { company: "超聚变", location: "郑州", webKey: "", fetchImpl }),
      (err) => err.name === "AmapError" && err.code === "map_keys_missing" && err.status === 409,
    );
    assert.equal(fetchImpl.calls.length, 0);
    assert.deepEqual(readMapLocations(root).poi, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prewarmPoiLocations：跳过缺字段、去重，并只对未缓存项请求高德", async () => {
  const root = tempRoot();
  try {
    putAutoPoi(root, poiKey("已缓存公司", "郑州"), { poiName: "已缓存公司", city: "郑州市", lng: 113.7, lat: 34.75 });
    const fetchImpl = recordingFetch(() => poiResponse([amapPoi({ name: "新公司科技有限公司" })]));
    const stats = await prewarmPoiLocations(
      root,
      [
        { company: "", location: "郑州" },
        { company: "缺地点公司", location: "" },
        null,
        { company: "新公司科技有限公司", location: "郑州" },
        { company: " 新公司科技有限公司 ", location: "郑州" },
        { company: "已缓存公司", location: "郑州" },
      ],
      { webKey: "k", fetchImpl, minGapMs: 0 },
    );
    assert.equal(stats.total, 2);
    assert.equal(stats.found, 1);
    assert.equal(stats.cached, 1);
    assert.equal(stats.failed, 0);
    // 已缓存项直接命中不发请求，新公司只发一次公司名搜索
    assert.equal(fetchImpl.calls.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prewarmPoiLocations：多条请求串行并保持最小间隔", async () => {
  const root = tempRoot();
  try {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = recordingFetch(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return poiResponse([]);
    });
    const startedAt = Date.now();
    const stats = await prewarmPoiLocations(
      root,
      [
        { company: "甲公司", location: "郑州" },
        { company: "乙公司", location: "郑州" },
      ],
      { webKey: "k", fetchImpl, minGapMs: 20 },
    );
    const elapsed = Date.now() - startedAt;
    assert.equal(stats.notFound, 2);
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(maxInFlight, 1);
    assert.ok(elapsed >= 15, `间隔过短：${elapsed}ms`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prewarmPoiLocations：高德配额或网络异常时停止本轮，不写负缓存、不抛错", async () => {
  const root = tempRoot();
  try {
    const fetchImpl = recordingFetch(
      () =>
        new Response(JSON.stringify({ status: "0", infocode: "10003", info: "DAILY_QUERY_OVER_LIMIT" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const stats = await prewarmPoiLocations(
      root,
      [
        { company: "甲公司", location: "郑州" },
        { company: "乙公司", location: "郑州" },
      ],
      { webKey: "k", fetchImpl, minGapMs: 0 },
    );
    assert.equal(stats.failed, 1);
    assert.equal(stats.stopped, "amap_quota");
    assert.equal(fetchImpl.calls.length, 1);
    assert.deepEqual(readMapLocations(root).poi, {});

    const netStats = await prewarmPoiLocations(
      root,
      [{ company: "丙公司", location: "郑州" }],
      {
        webKey: "k",
        minGapMs: 0,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      },
    );
    assert.equal(netStats.failed, 1);
    assert.equal(netStats.stopped, "amap_network");
    assert.deepEqual(readMapLocations(root).poi, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("schedulePoiPrewarm：异步任务串行排队且永不 reject", async () => {
  const root = tempRoot();
  try {
    let active = 0;
    let maxActive = 0;
    const fetchImpl = recordingFetch(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return poiResponse([]);
    });
    const empty = await schedulePoiPrewarm(root, [{ company: "", location: "" }]);
    assert.equal(empty.total, 0);
    const [a, b] = await Promise.all([
      schedulePoiPrewarm(root, [{ company: "甲公司", location: "郑州" }], { webKey: "k", fetchImpl, minGapMs: 0 }),
      schedulePoiPrewarm(root, [{ company: "乙公司", location: "郑州" }], { webKey: "k", fetchImpl, minGapMs: 0 }),
    ]);
    assert.equal(a.notFound, 1);
    assert.equal(b.notFound, 1);
    assert.equal(maxActive, 1);

    const failed = await schedulePoiPrewarm(
      root,
      [{ company: "丙公司", location: "郑州" }],
      {
        webKey: "k",
        minGapMs: 0,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      },
    );
    assert.equal(failed.failed, 1);
  } finally {
    globalThis.__careerOpsPoiPrewarmChain = Promise.resolve();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prewarmMapPoisForUrls：按岗位 URL 兜底预匹配数据集里的公司+地点", async () => {
  const root = tempRoot();
  try {
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    fs.mkdirSync(path.join(root, "reports"), { recursive: true });
    fs.copyFileSync(
      path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../../../tracker-aliases.json"),
      path.join(root, "tracker-aliases.json"),
    );
    fs.writeFileSync(path.join(root, "data/scan-history.tsv"), "");
    fs.writeFileSync(path.join(root, "portals.yml"), "title_filter:\n  positive: [产品]\n  negative: []\n");
    fs.writeFileSync(path.join(root, "data/pipeline.md"), "");
    fs.writeFileSync(
      path.join(root, "data/applications.md"),
      `# Applications Tracker\n\n| # | Date | Company | Via | Role | Score | Status | Planned | PDF | Report | Notes | URL | Location |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n| 101 | 2026-12-01 | 超聚变 | — | 产品经理 | 4.0/5 | Evaluated | | ✅ | | | https://x.test/apply/101 | 郑州 |\n`,
    );
    const fetchImpl = recordingFetch(() => poiResponse([amapPoi({ name: "超聚变数字技术有限公司" })]));
    const stats = await prewarmMapPoisForUrls(root, ["https://x.test/apply/101", "https://x.test/apply/999"], {
      webKey: "k",
      fetchImpl,
      minGapMs: 0,
    });
    assert.equal(stats.total, 1);
    assert.equal(stats.found, 1);
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(readMapLocations(root).poi[poiKey("超聚变", "郑州")]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
