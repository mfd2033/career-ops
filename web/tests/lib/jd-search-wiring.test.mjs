// 职责模糊匹配接线守卫（源码级单测）：关键词提取 → 两条 driver 读 JD 打分 → 结果区展示。
// React 组件与子进程回调在 node:test 里跑不到（与 browser-scan.test.mjs 同口径），
// 这里钉住关键接线与 i18n 键，任何一侧断线先红。
// Run:  node --test tests/lib/jd-search-wiring.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const flat = (rel) => readFileSync(join(here, "../../src", rel), "utf8").replace(/\s+/g, " ");
const rootFile = (rel) => readFileSync(join(here, "../../..", rel), "utf8");

test("bsk 路径：提取关键词生成搜索词，门后批量读 JD 并用同一匹配器打分", () => {
  const src = flat("lib/core/browser-scan.ts");
  assert.match(src, /const keywords = extractDutyKeywords\(filters\.zhQuery \?\? ""\)/);
  assert.match(src, /searchQueryForSource\(keywords, source as unknown as string\)/);
  assert.match(src, /scoreJdMatch\(res\.text, keywords\)/);
  assert.match(src, /"bsk-extract"\), "--mode", "jd-batch"/);
  assert.match(src, /kind: "jdProgress"/);
  assert.match(src, /kind: "jdRejected"/);
  assert.match(src, /jdScore: scored\.score, jdMatched: scored\.matched/);
  const root = rootFile("bsk-extract.mjs");
  assert.match(root, /export async function extractJdBatchWithBsk/);
  assert.match(root, /mode === 'jd-batch'/);
});

test("扩展路径：门后经 fetch-detail-html 取正文、解析并打分，未读取标 jdUnmatched", () => {
  const src = flat("components/explore/explore-provider.tsx");
  assert.match(src, /const keywords = extractDutyKeywords\(query\)/);
  assert.match(src, /searchQueryForSource\(keywords, p as unknown as string\)/);
  assert.match(src, /type: "fetch-detail-html"/);
  assert.match(src, /extractJdTextFromHtml\(res\.html, board\)/);
  assert.match(src, /scoreJdMatch\(jdText, keywords\)/);
  assert.match(src, /jdUnmatched: true/);
  assert.match(src, /jdScore: scored\.score, jdMatched: scored\.matched/);
  assert.match(src, /case "jdProgress":/);
  assert.match(src, /case "jdRejected":/);
  // 排序：命中岗位按匹配度从高到低。
  assert.match(src, /sort\(\(a, b\) => \(b\.jdScore \?\? 0\) - \(a\.jdScore \?\? 0\)\)/);
});

test("表单：多行岗位职责文本框替代单关键词输入，单关键词门已撤", () => {
  const fb = flat("components/explore/filter-builder.tsx");
  assert.match(fb, /<textarea/);
  assert.match(fb, /explore\.filter\.zhQueryHelperEmph/);
  const view = flat("components/explore/explorer-view.tsx");
  assert.ok(!view.includes("hasMultipleKeywords"), "职责文本允许空格/换行，不再套单关键词门");
});

test("进行中/结果区：进度文案、职责匹配列与命中词接线", () => {
  const disc = flat("components/explore/discovering-state.tsx");
  assert.match(disc, /explore\.disc\.jdProgress/);
  assert.match(disc, /explore\.disc\.jdNote/);
  const list = flat("components/explore/results-list.tsx");
  assert.match(list, /explore\.results\.colJdMatch/);
  assert.match(list, /showJdMatch=\{isBsk\}/);
  assert.match(list, /explore\.results\.jdSubtext/);
  assert.match(list, /explore\.results\.filteredReasonJdUnread/);
  const row = flat("components/explore/discovery-card.tsx");
  assert.match(row, /offer\.jdMatched\.map/);
  assert.match(row, /offer\.jdScore/);
});

test("i18n：职责搜索相关键中英双语齐全", () => {
  const src = readFileSync(join(here, "../../src/lib/i18n/clusters/explore.ts"), "utf8");
  const keys = [
    "explore.filter.zhQuery",
    "explore.filter.zhQueryPlaceholder",
    "explore.filter.zhQueryHelperEmph",
    "explore.disc.jdProgress",
    "explore.disc.jdNote",
    "explore.results.colJdMatch",
    "explore.results.jdSubtext",
    "explore.results.jdHits",
    "explore.results.jdUnmatched",
    "explore.results.filteredReasonJdUnread",
    "explore.results.filteredReasonJdNoMatch",
    "explore.results.matchRoleMany",
  ];
  for (const key of keys) {
    const hits = (src.match(new RegExp(`"${key.replace(/\./g, "\\.")}":`, "g")) ?? []).length;
    assert.equal(hits, 2, `${key} must exist in both locales (found ${hits})`);
  }
});
