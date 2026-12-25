// 地图滚轮缩放卡顿回归守卫：聚合点位只在跨网格档位、且缩放停稳后重建，
// 不能每次 zoomend 都触发 React 状态更新导致全量拆装标记。
//
// Run: node --test web/tests/lib/map-zoom-marker-resync.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = join(HERE, "..", "..", "src");
const read = (...parts) => readFileSync(join(WEB, ...parts), "utf8").replace(/\r\n/g, "\n");
const MAP_VIEW = read("components", "map", "map-view.tsx");

test("地图页：缩放聚合重建按档位比较并延迟到缩放停稳", () => {
  assert.match(MAP_VIEW, /import\s*\{[\s\S]*?\bclusterGrid\b[\s\S]*?\}\s*from\s*"@\/lib\/map\/map-core\.mjs"/);
  assert.doesNotMatch(MAP_VIEW, /const \[zoomTick, setZoomTick\]/);
  const zoomend = MAP_VIEW.match(/map\.on\("zoomend",[\s\S]*?\n\s{8}\}\);/) || [];
  assert.equal(zoomend.length, 1, "应保留唯一的 zoomend 处理分支");
  const handler = zoomend[0];
  assert.match(handler, /clusterGrid\(/);
  assert.doesNotMatch(handler, /setZoomTick/);
  assert.match(handler, /scheduleMarkerResync\(\)/);
  assert.match(MAP_VIEW, /window\.addEventListener\("wheel",\s*\w+,\s*\{\s*passive:\s*true,\s*capture:\s*true\s*\}\)/);
  assert.match(MAP_VIEW, /\.contains\(/);
  assert.match(MAP_VIEW, /setTimeout\([\s\S]*?syncMarkersRef\.current\(\);[\s\S]*?MARKER_RESYNC_DELAY_MS/);
  assert.match(MAP_VIEW, /clusterPoints\(markerItemsRef\.current, markerZoomRef\.current\)/);
  assert.match(MAP_VIEW, /useEffect\(\(\) => \{[\s\S]*?syncMarkersRef\.current\(\);[\s\S]*?\}, \[amapReady, markerSig, selectedVariantId\]\);/);
});
