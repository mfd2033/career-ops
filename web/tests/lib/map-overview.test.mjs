import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMapOverview } from "../../src/lib/map/map-overview.mjs";
import { buildCaptureTasks, LOCATION_CAPTURE_VERSION } from "../../src/lib/map/capture-runtime.mjs";
import { putFetchedLocation, putManualLocation, putAutoPoi, putPoiNotFound, putExcludedJob } from "../../src/lib/map/map-locations.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const NOW = Date.parse("2026-12-21T10:00:00Z");

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "co-map-overview-"));
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, "tracker-aliases.json"), path.join(root, "tracker-aliases.json"));
  return root;
}

const HEADER = `# Applications Tracker

| # | Date | Company | Via | Role | Score | Status | Planned | PDF | Report | Notes | URL | Location |
|---|------|---------|-----|------|-------|--------|---------|-----|--------|-------|-----|----------|
`;

test("buildMapOverview：新岗位口径与已申请地点优先级", () => {
  const root = makeRoot();
  try {
    fs.writeFileSync(
      path.join(root, "data/scan-history.tsv"),
      [
        "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\tfingerprint\tposted_at\ttrust_score\ttrust_flags\tnormalized_company\tsalary",
        "https://x.test/job/1\t2026-12-19\tbrowser-zhipin\t产品经理\t\tnew\t\t\t\t\t\t\t20-30K",
        "https://x.test/job/2\t2026-12-18\tbrowser-liepin\t项目经理\t\tnew\t郑州-郑东新区\t\t\t\t\t\t",
        "https://x.test/job/3\t2026-12-17\tbrowser-zhipin\t已评估岗位\t\tnew\t郑州\t\t\t\t\t\t",
        "https://x.test/job/4\t2026-12-16\tbrowser-zhipin\t已在管道岗位\t\tnew\t郑州\t\t\t\t\t\t",
        "https://x.test/job/5\t2026-12-15\tbrowser-zhipin\t被标题门驳回\t\tnew\t郑州\t\t\t\t\t\t",
        "https://x.test/job/6\t2026-12-20\tgreenhouse\tAI 产品经理\tAcme\tnew\t北京 / 上海\t\t\t\t\t\t30-40K",
        "https://x.test/job/7\t2026-11-01\tbrowser-zhipin\t太老了\t\tnew\t郑州\t\t\t\t\t\t",
        "https://x.test/apply/101\t2026-12-01\tbrowser-zhipin\t高级产品经理\t\tapplied\t郑州-中原区\t\t\t\t\t\t",
        "https://x.test/apply/106\t2026-12-01\tbrowser-zhipin\t渠道产品经理\t\tapplied\t郑州-二七区\t\t\t\t\t\t",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(root, "portals.yml"), "title_filter:\n  positive: [产品, 项目]\n  negative: [驳回]\n");
    fs.writeFileSync(
      path.join(root, "data/pipeline.md"),
      "- [ ] https://x.test/job/4 | 已在管道岗位 | 公司\n- [x] https://x.test/job/1 | 已完成 | 公司\n",
    );
    fs.writeFileSync(
      path.join(root, "data/applications.md"),
      HEADER +
        "| 101 | 2026-12-01 | 超聚变 | — | 高级产品经理 | 4.2/5 | Interview | | ✅ | [101](../reports/101-chaofujv.md) | | https://x.test/apply/101 | |\n" +
        "| 102 | 2026-12-01 | 汉威科技 | — | 物联网产品经理 | 4.0/5 | Applied | | ✅ | [102](../reports/102-hanwei.md) | | https://x.test/apply/102 | 郑州-高新区 |\n" +
        "| 103 | 2026-12-01 | 致欧科技 | — | 数据产品经理 | 3.8/5 | Responded | | ✅ | [103](../reports/103-zhio.md) | | https://x.test/apply/103 | |\n" +
        "| 104 | 2026-12-01 | 已拒绝公司 | — | 产品经理 | 2.0/5 | Rejected | | ❌ | | | https://x.test/apply/104 | 郑州 |\n" +
        "| 105 | 2026-12-01 | 宇通客车 | — | 智能网联产品经理 | 3.9/5 | Offer | | ✅ | [105](../reports/105-yutong.md) | | https://x.test/apply/105 | |\n" +
        "| 106 | 2026-12-01 | 安图生物 | — | 渠道产品经理 | 3.7/5 | Applied | | ✅ | [106](../reports/106-antu.md) | | https://x.test/apply/106 | |\n",
    );
    fs.writeFileSync(
      path.join(root, "reports/101-chaofujv.md"),
      "# Evaluation\n\n**地点：** 北京\n\n---\n\n## 职位描述\n\n工作地点：上海\n",
    );
    fs.writeFileSync(path.join(root, "reports/102-hanwei.md"), "# Evaluation\n\n工作地点：郑州-中原区\n");
    fs.writeFileSync(path.join(root, "reports/103-zhio.md"), "# Evaluation\n\n办公地点：二七区大学路\n");
    fs.writeFileSync(path.join(root, "reports/105-yutong.md"), "# Evaluation\n\n工作地点：郑州-管城区\n");
    fs.writeFileSync(path.join(root, "reports/106-antu.md"), "# Evaluation\n\n---\n\n## 职位描述\n\n工作地点：上海\n");

    // 抓取缓存与新岗位手动纠错
    putFetchedLocation(root, "https://x.test/job/1", { company: "UU跑腿", location: "郑州-金水区", source: "bsk" });
    putFetchedLocation(root, "https://x.test/apply/103", { location: "郑东新区 · CBD", source: "bsk" });
    putManualLocation(root, "https://x.test/apply/105", { location: "郑州 · 中原区", lng: 113.6, lat: 34.7 });

    const { jobs } = buildMapOverview(root, { now: NOW, days: 30 });
    const newJobs = jobs.filter((j) => j.layer === "new");
    const applied = jobs.filter((j) => j.layer === "applied");

    // 新岗位：排除已评估、已在管道、被标题门驳回、超过 30 天
    assert.deepEqual(newJobs.map((j) => j.url).sort(), [
      "https://x.test/job/1",
      "https://x.test/job/2",
      "https://x.test/job/6",
    ]);
    const n1 = newJobs.find((j) => j.url.endsWith("/job/1"));
    assert.equal(n1.company, "UU跑腿");
    assert.deepEqual(n1.locations, ["郑州 · 金水区"]);
    assert.equal(n1.source, "BOSS直聘");
    assert.equal(n1.postedDays, 2);
    const n2 = newJobs.find((j) => j.url.endsWith("/job/2"));
    assert.deepEqual(n2.locations, ["郑州 · 郑东新区"]);
    const n6 = newJobs.find((j) => j.url.endsWith("/job/6"));
    assert.deepEqual(n6.locations, ["北京", "上海"]);
    assert.equal(n6.company, "Acme");

    // 已申请：仅进行中状态，地点按优先级
    assert.deepEqual(applied.map((j) => j.n).sort(), ["101", "102", "103", "105", "106"]);
    assert.deepEqual(applied.find((j) => j.n === "101").locations, ["北京"]); // 报告头优先于 scan-history 与报告正文
    assert.deepEqual(applied.find((j) => j.n === "102").locations, ["郑州 · 高新区"]); // 追踪表列优先于报告正文
    assert.deepEqual(applied.find((j) => j.n === "103").locations, ["郑东新区 · CBD"]); // 抓取缓存优先于报告正文
    assert.deepEqual(applied.find((j) => j.n === "106").locations, ["郑州 · 二七区"]); // scan-history 优先于报告正文
    const a105 = applied.find((j) => j.n === "105");
    assert.deepEqual(a105.locations, ["郑州 · 中原区"]); // 手动纠错最优先
    assert.equal(a105.manual.lng, 113.6);
    assert.equal(applied.find((j) => j.n === "101").reportNum, "101");
    assert.equal(applied.find((j) => j.n === "101").status, "Interview");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildCaptureTasks：公司 POI 全部未命中的岗位与前端缺少地点口径一致", () => {
  const root = makeRoot();
  try {
    fs.writeFileSync(
      path.join(root, "data/scan-history.tsv"),
      [
        "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\tfingerprint\tposted_at\ttrust_score\ttrust_flags\tnormalized_company\tsalary",
        "https://x.test/apply/101\t2026-12-01\tbrowser-zhaopin\t技术副总监\t\tadded\t郑州\t\t\t\t\t\t",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(root, "portals.yml"), "title_filter:\n  positive: [技术]\n  negative: []\n");
    fs.writeFileSync(path.join(root, "data/pipeline.md"), "");
    fs.writeFileSync(
      path.join(root, "data/applications.md"),
      HEADER +
        "| 101 | 2026-12-01 | 河南晨帆智能科技有限公司 | — | 技术副总监 | 2.5/5 | Applied | | ❌ | | | https://x.test/apply/101 | |\n",
    );
    putPoiNotFound(root, "河南晨帆智能科技有限公司|郑州");

    // 缺地点口径命中（有城市但 POI 未命中）→ 进入补抓队列
    assert.deepEqual(buildCaptureTasks(root).map((t) => t.url), ["https://x.test/apply/101"]);

    // 已按当前提取版本补抓过、地点仍未变细 → 不再反复进队列
    putFetchedLocation(root, "https://x.test/apply/101", {
      company: "河南晨帆智能科技有限公司",
      location: "郑州",
      source: "bsk",
      captureVersion: LOCATION_CAPTURE_VERSION,
    });
    assert.deepEqual(buildCaptureTasks(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildMapOverview 与 buildCaptureTasks：跳过人工移出地图的岗位", () => {
  const root = makeRoot();
  try {
    fs.writeFileSync(
      path.join(root, "data/scan-history.tsv"),
      [
        "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\tfingerprint\tposted_at\ttrust_score\ttrust_flags\tnormalized_company\tsalary",
        "https://x.test/job/1\t2026-12-19\tbrowser-zhipin\t产品经理\t\tnew\t\t\t\t\t\t\t",
        "https://x.test/job/2\t2026-12-18\tbrowser-liepin\t项目经理\t\tnew\t\t\t\t\t\t\t",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(root, "portals.yml"), "title_filter:\n  positive: [产品, 项目]\n  negative: []\n");
    fs.writeFileSync(path.join(root, "data/pipeline.md"), "");
    fs.writeFileSync(
      path.join(root, "data/applications.md"),
      HEADER +
        "| 101 | 2026-12-01 | 某公司 | — | 产品经理 | 3.0/5 | Applied | | ✅ | | | https://x.test/apply/101 | |\n",
    );

    const urlsOf = (list) => list.map((j) => j.url).sort();
    const before = buildMapOverview(root, { now: NOW, days: 30 });
    assert.deepEqual(urlsOf(before.jobs), [
      "https://x.test/apply/101",
      "https://x.test/job/1",
      "https://x.test/job/2",
    ]);
    assert.deepEqual(before.excluded, []);
    assert.deepEqual(urlsOf(buildCaptureTasks(root)), urlsOf(before.jobs));

    putExcludedJob(root, { url: "https://x.test/job/1", id: "new:https://x.test/job/1", layer: "new", company: "", role: "产品经理" });
    putExcludedJob(root, { url: "https://x.test/apply/101", id: "applied:101", layer: "applied", company: "某公司", role: "产品经理" });

    const after = buildMapOverview(root, { now: NOW, days: 30 });
    assert.deepEqual(urlsOf(after.jobs), ["https://x.test/job/2"]);
    assert.deepEqual(after.excluded.map((r) => r.key).sort(), ["https://x.test/apply/101", "https://x.test/job/1"]);
    assert.deepEqual(urlsOf(buildCaptureTasks(root)), ["https://x.test/job/2"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildMapOverview：返回下发给客户端的高德 POI 缓存", () => {
  const root = makeRoot();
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
    const { jobs, poi } = buildMapOverview(root, { now: NOW });
    assert.deepEqual(jobs, []);
    assert.equal(poi["超聚变|郑州"].name, "超聚变数字技术有限公司");
    assert.equal(poi["超聚变|郑州"].lng, 113.8);
    assert.equal(poi["猎聘代招|郑州"], null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildMapOverview：报告正文的详细工作地址优先于城市级扫描地点", () => {
  const root = makeRoot();
  try {
    fs.writeFileSync(
      path.join(root, "data/scan-history.tsv"),
      [
        "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\tfingerprint\tposted_at\ttrust_score\ttrust_flags\tnormalized_company\tsalary",
        "https://x.test/apply/201\t2026-12-01\tbrowser-zhipin\t产品经理\t\tapplied\t郑州\t\t\t\t\t\t",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(root, "portals.yml"), "title_filter:\n  positive: [产品]\n  negative: []\n");
    fs.writeFileSync(path.join(root, "data/pipeline.md"), "");
    fs.writeFileSync(
      path.join(root, "data/applications.md"),
      HEADER +
        "| 201 | 2026-12-01 | Deeyeo德佑 | — | AI应用工程师 | 2.4/5 | Applied | | ✅ | [201](../reports/201-deeyeo.md) | | https://x.test/apply/201 | |\n",
    );
    fs.writeFileSync(
      path.join(root, "reports/201-deeyeo.md"),
      "# Evaluation\n\n- \"郑州本地（config/profile.yml location：郑州）\"\n\n---\n\n**地理位置矛盾检查：** 工作地址「郑州二七区锦绣商务大厦 13 楼」与候选人现居郑州一致。\n",
    );
    const { jobs } = buildMapOverview(root, { now: NOW, days: 30 });
    const job = jobs.find((j) => j.n === "201");
    assert.equal(job.location, "郑州二七区锦绣商务大厦 13 楼");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildCaptureTasks：BOSS 岗位只有城市级地点时按版本补抓一次", () => {
  const root = makeRoot();
  try {
    const url = "https://www.zhipin.com/job_detail/abc123.html";
    fs.writeFileSync(
      path.join(root, "data/scan-history.tsv"),
      [
        "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\tfingerprint\tposted_at\ttrust_score\ttrust_flags\tnormalized_company\tsalary",
        `${url}\t2026-12-18\tbrowser-zhipin\t产品经理\t\tapplied\t郑州\t\t\t\t\t\t`,
      ].join("\n"),
    );
    fs.writeFileSync(path.join(root, "portals.yml"), "title_filter:\n  positive: [产品]\n  negative: []\n");
    fs.writeFileSync(path.join(root, "data/pipeline.md"), "");
    fs.writeFileSync(
      path.join(root, "data/applications.md"),
      HEADER +
        `| 201 | 2026-12-01 | 超聚变 | — | 产品经理 | 4.0/5 | Applied | | ✅ | | | ${url} | |\n`,
    );
    putAutoPoi(root, "超聚变|郑州", {
      poiId: "B1",
      poiName: "超聚变数字技术有限公司",
      address: "龙子湖",
      district: "郑东新区",
      city: "郑州市",
      lng: 113.8,
      lat: 34.82,
    });
    // 公司 POI 命中但地点只有郑州：仍要补抓原帖拿详细地址
    assert.deepEqual(buildCaptureTasks(root).map((t) => t.url), [url]);
    // 当前版本已抓过、地点仍是城市级 → 不再重复入队
    putFetchedLocation(root, url, { company: "超聚变", location: "郑州", source: "bsk", captureVersion: LOCATION_CAPTURE_VERSION });
    assert.deepEqual(buildCaptureTasks(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildMapOverview：Evaluated 岗位进入已评估图层，并支持补抓与移出", () => {
  const root = makeRoot();
  try {
    fs.writeFileSync(path.join(root, "data/scan-history.tsv"), "");
    fs.writeFileSync(path.join(root, "portals.yml"), "title_filter:\n  positive: [产品]\n  negative: []\n");
    fs.writeFileSync(path.join(root, "data/pipeline.md"), "");
    fs.writeFileSync(
      path.join(root, "data/applications.md"),
      HEADER +
        "| 107 | 2026-12-01 | 宇通客车 | — | 智能座舱产品经理 | 4.1/5 | Evaluated | | ✅ | [107](../reports/107-yutong.md) | | https://x.test/apply/107 | |\n" +
        "| 108 | 2026-12-01 | 缺地点公司 | — | AI 产品经理 | 4.0/5 | Evaluated | | ✅ | | | https://x.test/apply/108 | |\n" +
        "| 109 | 2026-12-01 | 已拒绝公司 | — | 产品经理 | 2.0/5 | Rejected | | ❌ | | | https://x.test/apply/109 | 郑州 |\n",
    );
    fs.writeFileSync(path.join(root, "reports/107-yutong.md"), "# Evaluation\n\n---\n\n工作地点：郑州-管城区\n");

    const { jobs } = buildMapOverview(root, { now: NOW, days: 30 });
    const evaluated = jobs.filter((j) => j.layer === "evaluated");
    assert.deepEqual(evaluated.map((j) => j.n).sort(), ["107", "108"]);
    assert.equal(evaluated.find((j) => j.n === "107").status, "Evaluated");
    assert.deepEqual(evaluated.find((j) => j.n === "107").locations, ["郑州 · 管城区"]);
    assert.equal(evaluated.find((j) => j.n === "107").reportNum, "107");
    assert.deepEqual(evaluated.find((j) => j.n === "108").locations, []);
    assert.equal(jobs.some((j) => j.n === "109"), false);

    // 已评估岗位缺地点或 POI 尚未匹配时进入补抓队列
    assert.deepEqual(buildCaptureTasks(root).map((t) => t.url), ["https://x.test/apply/107", "https://x.test/apply/108"]);

    // 短地点岗位预匹配命中 POI 后不再算缺少地点，只剩缺地点岗位待补抓
    putAutoPoi(root, "宇通客车|郑州", { poiId: "A1", poiName: "宇通客车", city: "郑州市", district: "管城区", lng: 113.7, lat: 34.75 });
    assert.deepEqual(buildCaptureTasks(root).map((t) => t.url), ["https://x.test/apply/108"]);

    // 移出记录保留 evaluated 图层，并同时跳过总览与补抓
    putExcludedJob(root, { url: "https://x.test/apply/107", id: "applied:107", layer: "evaluated", company: "宇通客车", role: "智能座舱产品经理" });
    putExcludedJob(root, { url: "https://x.test/apply/108", id: "applied:108", layer: "evaluated", company: "缺地点公司", role: "AI 产品经理" });
    const after = buildMapOverview(root, { now: NOW, days: 30 });
    assert.deepEqual(after.jobs.filter((j) => j.layer === "evaluated"), []);
    assert.ok(after.excluded.every((r) => r.layer === "evaluated"));
    assert.deepEqual(buildCaptureTasks(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildMapOverview：空目录返回空列表", () => {
  const root = makeRoot();
  try {
    const { jobs } = buildMapOverview(root, { now: NOW });
    assert.deepEqual(jobs, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
