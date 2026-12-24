import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mapKeysView, clientMapConfig, readMapKeys, saveMapKeys, maskKey } from "../../src/lib/map/map-keys.mjs";
import {
  readMapLocations,
  putManualLocation,
  putAutoPoi,
  putPoiNotFound,
  deletePoiEntry,
  isPoiNotFoundFresh,
  poiCacheForClient,
  POI_NOT_FOUND_TTL_MS,
  putFetchedLocation,
  getFetchedLocation,
  getManualLocation,
  updateMapLocations,
  putLastCaptureRun,
  readLastCaptureRun,
  putExcludedJob,
  removeExcludedJob,
  excludedJobsForClient,
} from "../../src/lib/map/map-locations.mjs";
import { AmapError, searchPoi, drivingRoute, testAmapKey, amapErrorBody } from "../../src/lib/map/amap.mjs";

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "co-map-test-"));
}

test("map keys：文件保存、掩码视图、环境变量兜底", () => {
  const root = tempRoot();
  try {
    assert.equal(mapKeysView(root, {}).configured, false);
    assert.deepEqual(mapKeysView(root, {}).missing, ["jsKey", "securityCode", "webKey"]);
    const view = saveMapKeys(root, { jsKey: "abc123456789", securityCode: "sec12345678", webKey: "web123456789" }, {});
    assert.equal(view.configured, true);
    assert.equal(view.masked.webKey, "web1••••6789");
    assert.equal(maskKey("short"), "••••••••");
    const cfg = clientMapConfig(root, {});
    assert.equal(cfg.jsKey, "abc123456789");
    assert.equal(cfg.securityCode, "sec12345678");
    assert.equal("webKey" in cfg, false);
    // 空值不清空旧值
    saveMapKeys(root, { jsKey: "", webKey: "newweb123456" }, {});
    assert.equal(readMapKeys(root, {}).keys.jsKey, "abc123456789");
    assert.equal(readMapKeys(root, {}).keys.webKey, "newweb123456");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  // 环境变量兜底（不读文件）
  const empty = tempRoot();
  try {
    const view = mapKeysView(empty, { AMAP_JS_KEY: "envjs12345", AMAP_SECURITY_CODE: "envsec1234", AMAP_WEB_KEY: "envweb1234" });
    assert.equal(view.configured, true);
    assert.equal(view.sources.jsKey, "env");
    assert.equal(view.masked.jsKey, "envj••••2345");
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test("map locations：手动纠错、自动 POI、抓取缓存互不覆盖", () => {
  const root = tempRoot();
  try {
    const url = "https://example.com/job/1?utm_source=x";
    assert.equal(putManualLocation(root, url, { location: "金水区 · 花园路", lng: 113.7, lat: 34.8, district: "金水区" }).location, "金水区 · 花园路");
    assert.equal(putManualLocation(root, url, { location: "", lng: 1, lat: 2 }), null);
    putAutoPoi(root, "超聚变|郑州", { poiName: "超聚变", address: "龙子湖", lng: 113.8, lat: 34.82 });
    putFetchedLocation(root, url, { company: "超聚变", location: "郑州", source: "bsk" });
    const store = readMapLocations(root);
    assert.ok(getManualLocation(store, url));
    assert.equal(getFetchedLocation(store, url).location, "郑州");
    assert.equal(store.poi["超聚变|郑州"].poiName, "超聚变");
    assert.equal(deletePoiEntry(root, "不存在|郑州"), false);
    assert.equal(deletePoiEntry(root, "超聚变|郑州"), true);
    assert.equal(readMapLocations(root).poi["超聚变|郑州"], undefined);
    updateMapLocations(root, (s) => {
      s.fetched["x"] = { company: "a", location: "郑州", at: "t" };
    });
    assert.equal(readMapLocations(root).fetched.x.company, "a");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("上一轮补抓结果：与位置缓存互不覆盖，可整轮覆盖", () => {
  const root = tempRoot();
  try {
    assert.equal(readLastCaptureRun(root), null);
    putFetchedLocation(root, "https://x.test/1", { company: "A", location: "郑州", source: "bsk" });
    const run = {
      startedAt: "2026-12-23T08:58:35.876Z",
      finishedAt: "2026-12-23T09:27:59.922Z",
      total: 2,
      succeeded: 1,
      failed: 1,
      results: [
        { url: "https://x.test/1", layer: "applied", company: "A", role: "r1", ok: true, location: "郑州", error: "", source: "bsk", at: "t1" },
        { url: "https://x.test/2", layer: "applied", company: "B", role: "r2", ok: false, location: "", error: "原帖未提取到地点", source: "", at: "t2" },
      ],
    };
    putLastCaptureRun(root, run);
    assert.deepEqual(readLastCaptureRun(root), run);
    // 写入其它缓存段不丢掉 lastCapture
    putManualLocation(root, "https://x.test/2", { location: "郑州 · 金水区", lng: 113.7, lat: 34.8 });
    putFetchedLocation(root, "https://x.test/2", { company: "B", location: "郑州", source: "bsk" });
    assert.equal(readLastCaptureRun(root).total, 2);
    assert.equal(readLastCaptureRun(root).results[1].ok, false);
    // 新一轮覆盖旧的
    const nextRun = { ...run, total: 1, succeeded: 0, failed: 1, results: run.results.slice(1) };
    putLastCaptureRun(root, nextRun);
    assert.deepEqual(readLastCaptureRun(root), nextRun);
    // 非法输入不写入
    assert.equal(putLastCaptureRun(root, null), null);
    assert.equal(putLastCaptureRun(root, { total: 3 }), null);
    assert.deepEqual(readLastCaptureRun(root), nextRun);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("移出地图：按归一化 URL 记录，与位置缓存互不覆盖，可恢复", () => {
  const root = tempRoot();
  try {
    const url = "https://x.test/job/1?utm_source=feed";
    const rec = putExcludedJob(root, { url, id: "new:https://x.test/job/1", layer: "new", company: "A", role: "前端" });
    assert.equal(rec.key, "https://x.test/job/1");
    assert.equal(rec.company, "A");
    assert.equal(rec.layer, "new");
    putFetchedLocation(root, url, { company: "A", location: "郑州", source: "bsk" });
    putManualLocation(root, url, { location: "郑州 · 金水区", lng: 113.7, lat: 34.8 });
    const store = readMapLocations(root);
    assert.ok(store.excluded["https://x.test/job/1"]);
    assert.ok(store.fetched["https://x.test/job/1"]);
    assert.ok(store.manual["https://x.test/job/1"]);
    assert.deepEqual(
      excludedJobsForClient(store).map((r) => ({ key: r.key, company: r.company, role: r.role })),
      [{ key: "https://x.test/job/1", company: "A", role: "前端" }],
    );
    // 无 URL 的岗位退回 job id
    const byId = putExcludedJob(root, { url: "", id: "applied:42", layer: "evaluated", reportNum: "128", company: "B", role: "后端" });
    assert.equal(byId.key, "applied:42");
    assert.equal(byId.layer, "evaluated");
    const excludedClient = excludedJobsForClient(readMapLocations(root));
    assert.equal(excludedClient.length, 2);
    assert.equal(excludedClient.find((r) => r.key === "applied:42").reportNum, "128");
    assert.equal(excludedClient.find((r) => r.key === "applied:42").layer, "evaluated");
    // 恢复只删指定项
    assert.equal(removeExcludedJob(root, { url, id: "new:https://x.test/job/1" }), true);
    assert.equal(removeExcludedJob(root, { url, id: "new:https://x.test/job/1" }), false);
    assert.deepEqual(excludedJobsForClient(readMapLocations(root)).map((r) => r.key), ["applied:42"]);
    // 缺 URL 与 id 时拒绝
    assert.equal(putExcludedJob(root, { url: "", id: "" }), null);
    // 读旧版没有 excluded 段的文件不报错
    updateMapLocations(root, (s) => {
      delete s.excluded;
    });
    assert.deepEqual(readMapLocations(root).excluded, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("poi 负缓存：写入、TTL 过期与下发给客户端的缓存视图", () => {
  const root = tempRoot();
  try {
    putAutoPoi(root, "超聚变|郑州", {
      poiId: "B1",
      poiName: "超聚变数字技术有限公司",
      address: "龙子湖",
      district: "郑东新区",
      city: "郑州市",
      lng: 113.8,
      lat: 34.82,
    });
    putPoiNotFound(root, "猎聘代招|郑州");
    putPoiNotFound(root, "过期公司|郑州");
    const now = Date.parse("2026-12-22T10:00:00Z");
    updateMapLocations(root, (s) => {
      s.poi["过期公司|郑州"].updatedAt = new Date(now - POI_NOT_FOUND_TTL_MS - 1).toISOString();
    });
    const store = readMapLocations(root);
    assert.equal(isPoiNotFoundFresh(store.poi["猎聘代招|郑州"], now), true);
    assert.equal(isPoiNotFoundFresh(store.poi["过期公司|郑州"], now), false);
    assert.equal(isPoiNotFoundFresh(store.poi["超聚变|郑州"], now), false);
    // 旧匹配规则版本写下的负缓存视为过期，规则升级后会重新查询
    assert.equal(
      isPoiNotFoundFresh({ notFound: true, reason: "not_found", updatedAt: new Date(now).toISOString(), matchVersion: 1 }, now),
      false,
    );

    const view = poiCacheForClient(store, now);
    assert.deepEqual(view["超聚变|郑州"], {
      poiId: "B1",
      name: "超聚变数字技术有限公司",
      address: "龙子湖",
      district: "郑东新区",
      city: "郑州市",
      lng: 113.8,
      lat: 34.82,
    });
    // 有效负缓存下发 null，让前端视为已处理、不再进匹配队列；过期的不下发以便重试
    assert.equal(view["猎聘代招|郑州"], null);
    assert.equal("过期公司|郑州" in view, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("amap：POI 搜索与驾车解析", async () => {
  const responses = {
    poi: {
      status: "1",
      pois: [
        { id: "B1", name: "超聚变数字技术有限公司", address: [], adname: "郑东新区", cityname: "郑州市", pname: "河南省", location: "113.78,34.81" },
        { id: "B2", name: "无效", location: "" },
      ],
    },
    drive: { status: "1", route: { paths: [{ distance: "8600", duration: "1080" }] } },
    geo: { status: "1", geocodes: [{ formatted_address: "北京市" }] },
  };
  const fakeFetch = async (url) => {
    const body = url.includes("/place/text") ? responses.poi : url.includes("/direction/driving") ? responses.drive : responses.geo;
    return { ok: true, status: 200, json: async () => body };
  };
  const pois = await searchPoi({ webKey: "k", keyword: "超聚变", city: "郑州", fetchImpl: fakeFetch });
  assert.deepEqual(pois.map((p) => p.poiId), ["B1"]);
  assert.equal(pois[0].address, "");
  assert.deepEqual(pois[0].lng, 113.78);
  const route = await drivingRoute({ webKey: "k", origin: { lng: 113.7, lat: 34.75 }, destination: { lng: 113.78, lat: 34.81 }, fetchImpl: fakeFetch });
  assert.deepEqual(route, { distanceMeters: 8600, durationSec: 1080, durationMinutes: 18 });
  const testRes = await testAmapKey({ webKey: "k", fetchImpl: fakeFetch });
  assert.equal(testRes.ok, true);
});

test("poi 缓存下发：过滤错城市与错公司的历史坏条目", () => {
  const root = tempRoot();
  try {
    putAutoPoi(root, "超聚变|郑州", { poiName: "超聚变数字技术有限公司", city: "郑州市", lng: 113.8, lat: 34.82 });
    putAutoPoi(root, "南宁市烽昂科技有限公司|郑州", {
      poiName: "南宁市磊志电子科技有限公司",
      city: "南宁市",
      lng: 108.334466,
      lat: 22.868988,
    });
    putAutoPoi(root, "软语科技|郑州", { poiName: "苏园·家宴(众意路店)", city: "郑州市", lng: 113.7, lat: 34.77 });
    putAutoPoi(root, "addr|郑州管城回族区月太软件园6楼", { poiName: "月太软件园", city: "郑州市", lng: 113.7, lat: 34.75 });
    putAutoPoi(root, "addr|郑州管城回族区另一栋楼", { poiName: "另一栋楼", city: "南宁市", lng: 108.3, lat: 22.8 });
    const view = poiCacheForClient(readMapLocations(root));
    assert.ok(view["超聚变|郑州"]);
    assert.ok(view["addr|郑州管城回族区月太软件园6楼"]);
    assert.equal("南宁市烽昂科技有限公司|郑州" in view, false);
    assert.equal("软语科技|郑州" in view, false);
    assert.equal("addr|郑州管城回族区另一栋楼" in view, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("amap：POI 搜索带 citylimit 并过滤跨城结果", async () => {
  let seenUrl = "";
  const fakeFetch = async (url) => {
    seenUrl = url;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: "1",
        pois: [
          { id: "N1", name: "南宁市磊志电子科技有限公司", address: "邕武路二塘西里112号", adname: "西乡塘区", cityname: "南宁市", pname: "广西壮族自治区", location: "108.334466,22.868988" },
          { id: "Z1", name: "郑州昂灿网络科技有限公司", address: "郑汴路88号", adname: "管城回族区", cityname: "郑州市", pname: "河南省", location: "113.7,34.77" },
        ],
      }),
    };
  };
  const pois = await searchPoi({ webKey: "k", keyword: "南宁市烽昂科技有限公司", city: "郑州", fetchImpl: fakeFetch });
  assert.match(seenUrl, /[?&]citylimit=true(&|$)/);
  assert.match(seenUrl, /[?&]city=(%E9%83%91%E5%B7%9E|郑州)(&|$)/);
  assert.deepEqual(pois.map((p) => p.poiId), ["Z1"]);
});

test("amap：配额错误、网络异常与错误映射", async () => {
  const quotaFetch = async () => ({ ok: true, status: 200, json: async () => ({ status: "0", info: "CUQPS_HAS_EXCEEDED_THE_LIMIT", infocode: "10021" }) });
  await assert.rejects(
    () => searchPoi({ webKey: "k", keyword: "x", fetchImpl: quotaFetch }),
    (err) => err instanceof AmapError && err.code === "amap_quota" && err.quota === true && err.infocode === "10021",
  );
  const netFetch = async () => { throw new Error("offline"); };
  await assert.rejects(
    () => drivingRoute({ webKey: "k", origin: { lng: 1, lat: 2 }, destination: { lng: 3, lat: 4 }, fetchImpl: netFetch }),
    (err) => err instanceof AmapError && err.code === "amap_network",
  );
  await assert.rejects(() => drivingRoute({ webKey: "k", origin: null, destination: { lng: 1, lat: 2 } }), (err) => err.code === "bad_request");
  const noPath = async () => ({ ok: true, status: 200, json: async () => ({ status: "1", route: { paths: [] } }) });
  await assert.rejects(
    () => drivingRoute({ webKey: "k", origin: { lng: 1, lat: 2 }, destination: { lng: 3, lat: 4 }, fetchImpl: noPath }),
    (err) => err.code === "amap_no_route",
  );
  const mapped = amapErrorBody(new AmapError("quota", { code: "amap_quota", quota: true, infocode: "10021" }));
  assert.equal(mapped.status, 502);
  assert.equal(mapped.body.quota, true);
});
