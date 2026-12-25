// 地图「已评估」图层 + 报告页「在地图查看」深链守卫。
//
// 覆盖三处容易静默失效的接线：
// - 报告页只对地图图层内的状态显示入口，并跳转 /map?report={报告号}；
// - 地图页读取 report 参数、按报告号匹配岗位并通过 co-job-done 在评估完成后重拉；
// - i18n 新增文案在 en/zh 两份字典里成对出现。
//
// Run: node --test web/tests/lib/map-evaluated-report-link.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = join(HERE, "..", "..", "src");
const read = (...parts) => readFileSync(join(WEB, ...parts), "utf8").replace(/\r\n/g, "\n");

const REPORT_VIEW = read("components", "report-view.tsx");
const MAP_VIEW = read("components", "map", "map-view.tsx");
const MAP_CSS = read("app", "map", "map.css");
const I18N = read("lib", "i18n", "clusters", "pipeline.ts");

test("报告页：地图入口按地图图层内状态显示，并跳转 /map?report={报告号}", () => {
  assert.match(REPORT_VIEW, /const mapEligible = Boolean\(app\) && \["EVALUATED", "APPLIED", "RESPONDED", "INTERVIEW", "OFFER", "HIRED"\]\.includes\(canonStatus\(rawStatus\)\)/);
  assert.match(REPORT_VIEW, /\{mapEligible && \(\s*<Link\s+href=\{`\/map\?report=\$\{encodeURIComponent\(linkedReport\)\}`\}/);
  assert.match(REPORT_VIEW, /pipeline\.report\.viewOnMap"\)/);
  assert.match(REPORT_VIEW, /<MapPin className="size-3\.5" \/> \{t\("pipeline\.report\.viewOnMap"\)\}/);
});

test("地图页：读取 report 深链参数并定位到目标岗位或缺少地点列表", () => {
  assert.match(MAP_VIEW, /const searchParams = useSearchParams\(\);/);
  assert.match(MAP_VIEW, /searchParams\.get\("report"\)/);
  assert.match(MAP_VIEW, /findJobByReportId\(jobs, deepReportParam\)/);
  assert.match(MAP_VIEW, /map\.setZoomAndCenter\(15, \[variant\.destination\.lng, variant\.destination\.lat\]\)/);
  assert.match(MAP_VIEW, /该岗位缺少可定位地址，已切到「缺少地点」列表/);
  assert.match(MAP_VIEW, /已定位到 \$\{label\} 的工作地点/);
  assert.match(MAP_VIEW, /data-job-id=\{job\.id\}/);
});

test("地图页：浏览器定位坐标先转 GCJ-02 再写入位置，避免与高德底图偏移", () => {
  const code = MAP_VIEW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(code, /wgs84ToGcj02/);
  assert.match(code, /const gcj = wgs84ToGcj02\(pos\.coords\.longitude, pos\.coords\.latitude\)/);
  assert.match(code, /lng: gcj\.lng, lat: gcj\.lat/);
  assert.doesNotMatch(code, /lng: pos\.coords\.longitude, lat: pos\.coords\.latitude/);
});

test("地图页：评估完成事件触发自动重拉，并带已评估图层与图例", () => {
  assert.match(MAP_VIEW, /window\.addEventListener\("co-job-done", onDone\)/);
  assert.match(MAP_VIEW, /detail\?\.kind === "evaluate" \|\| detail\?\.kind === "batch-evaluate"\) void loadOverview\(true\)/);
  assert.match(MAP_VIEW, /dot-evaluated" \/>已评估/);
  assert.match(MAP_VIEW, /style=\{\{ background: "var\(--st-evaluated-dot\)" \}\} \/>已评估/);
  assert.match(MAP_VIEW, /value === "Evaluated" \? "evaluated" : "applied"/);
  assert.match(MAP_CSS, /--st-evaluated-dot:/);
  assert.match(MAP_CSS, /\.mp-marker\[data-kind="evaluated"\]/);
  assert.match(MAP_CSS, /\.mp-cluster\[data-kind="evaluated"\]/);
  assert.match(MAP_CSS, /\.map-page \.st-evaluated \{/);
  assert.match(MAP_CSS, /\.map-page \.u-card\.is-focus \{/);
});

test("i18n：报告页地图入口文案在 en/zh 字典成对出现", () => {
  for (const key of ["pipeline.report.viewOnMap", "pipeline.report.viewOnMapTitle"]) {
    const hits = I18N.split(`"${key}"`).length - 1;
    assert.equal(hits, 2, `${key} 应在 en/zh 两份字典各出现一次`);
  }
});
