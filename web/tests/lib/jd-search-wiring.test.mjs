// 职责模糊匹配接线守卫（源码级单测）：标题关键词决定站点搜索范围 → 门后在
// 这批职位里读取 JD 打分 → 结果区展示。React 组件与子进程回调在 node:test 里跑不到
// （与 browser-scan.test.mjs 同口径），这里钉住关键接线与 i18n 键，任何一侧断线先红。
// Run:  node --test tests/lib/jd-search-wiring.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const flat = (rel) => readFileSync(join(here, "../../src", rel), "utf8").replace(/\s+/g, " ");
const rootFile = (rel) => readFileSync(join(here, "../../..", rel), "utf8");

test("bsk 路径：标题关键词做站点搜索，职责关键词只在门后批量读 JD 时打分", () => {
  const src = flat("lib/core/browser-scan.ts");
  assert.match(src, /const titleQuery = titleSearchQuery\(filters\.zhQuery \?\? ""\)/);
  assert.match(src, /expandSearchTargets\(sources, titleQuery, city\)/);
  assert.match(src, /const keywords = extractDutyKeywords\(filters\.zhDuty \?\? ""\)/);
  assert.ok(!src.includes("searchQueryForSource"), "职责词不再改写站点搜索词");
  assert.match(src, /scoreJdMatch\(res\.text, keywords\)/);
  assert.match(src, /"bsk-extract"\), "--mode", "jd-batch"/);
  assert.match(src, /kind: "jdProgress"/);
  assert.match(src, /kind: "jdRejected"/);
  assert.match(src, /jdScore: scored\.score, jdMatched: scored\.matched/);
  const root = rootFile("bsk-extract.mjs");
  assert.match(root, /export async function extractJdBatchWithBsk/);
  assert.match(root, /mode === 'jd-batch'/);
});

test("扩展路径：标题关键词展开搜索目标，门后经 fetch-detail-html 取正文并打分", () => {
  const src = flat("components/explore/explore-provider.tsx");
  assert.match(src, /extractDutyKeywords\(f\.zhDuty \?\? ""\)/);
  assert.match(src, /expandSearchTargets\(platforms as unknown as string\[\], titleSearchQuery\(query\), city\)/);
  assert.match(src, /browserToParams\(query, platforms as unknown as string\[\], f\.zhCity, f\.zhSalaryMin, f\.zhDuty \?\? ""\)/);
  assert.ok(!src.includes("searchQueryForSource"), "职责词不再改写站点搜索词");
  assert.match(src, /type: "fetch-detail-html"/);
  assert.match(src, /extractJdTextFromHtml\(res\.html, board\)/);
  assert.match(src, /scoreJdMatch\(jdText, keywords\)/);
  assert.match(src, /jdUnmatched: true/);
  assert.match(src, /jdScore: scored\.score, jdMatched: scored\.matched/);
  assert.match(src, /case "jdProgress":/);
  assert.match(src, /case "jdRejected":/);
  // 职责框留空时跳过读 JD，且不写 jdStats（结果区不出现职责匹配列）。
  assert.match(src, /jdHits\.push\(\.\.\.kept\)/);
  assert.match(src, /if \(keywords\.length > 0\) setJdStats\(/);
  // 排序：命中岗位按匹配度从高到低。
  assert.match(src, /sort\(\(a, b\) => \(b\.jdScore \?\? 0\) - \(a\.jdScore \?\? 0\)\)/);
});

test("表单与契约：标题单行输入 + 职责多行文本两个字段，URL 带 zd", () => {
  const fb = flat("components/explore/filter-builder.tsx");
  assert.match(fb, /<input[\s\S]*filters\.zhQuery/);
  assert.match(fb, /<textarea[\s\S]*filters\.zhDuty/);
  assert.match(fb, /explore\.filter\.zhQueryHelperEmph/);
  assert.match(fb, /explore\.filter\.zhDutyHelperEmph/);
  const view = flat("components/explore/explorer-view.tsx");
  assert.ok(!view.includes("hasMultipleKeywords"), "单关键词门已撤");
  assert.match(view, /browserJdLooseTitle/);
  assert.match(view, /browserLooseTitle/);
  const contract = flat("lib/explore.ts");
  assert.match(contract, /zhDuty\?: string/);
  assert.match(contract, /sp\.get\("zd"\)/);
  const bs = flat("lib/browser-search.mjs");
  assert.match(bs, /export function titleSearchQuery/);
  assert.ok(!bs.includes("hasMultipleKeywords"), "单关键词门函数已撤");
});

test("进行中/结果区：进度文案、职责匹配列与命中词接线", () => {
  const disc = flat("components/explore/discovering-state.tsx");
  assert.match(disc, /explore\.disc\.jdProgress/);
  assert.match(disc, /explore\.disc\.jdNote/);
  const list = flat("components/explore/results-list.tsx");
  assert.match(list, /explore\.results\.colJdMatch/);
  assert.match(list, /const showJdCol = isBsk && !!jdStats/);
  assert.match(list, /showJdMatch=\{showJdCol\}/);
  assert.match(list, /explore\.results\.jdSubtext/);
  assert.match(list, /explore\.results\.filteredReasonJdUnread/);
  const row = flat("components/explore/discovery-card.tsx");
  assert.match(row, /offer\.jdMatched\.map/);
  assert.match(row, /offer\.jdScore/);
});

test("i18n：标题/职责双字段与职责搜索相关键中英双语齐全", () => {
  const src = readFileSync(join(here, "../../src/lib/i18n/clusters/explore.ts"), "utf8");
  const keys = [
    "explore.filter.zhQuery",
    "explore.filter.zhQueryHint",
    "explore.filter.zhQueryPlaceholder",
    "explore.filter.zhQueryHelperEmph",
    "explore.filter.zhDuty",
    "explore.filter.zhDutyHint",
    "explore.filter.zhDutyPlaceholder",
    "explore.filter.zhDutyHelperEmph",
    "explore.filter.clearDuty",
    "explore.empty.browserJdLooseTitle",
    "explore.empty.browserJdLooseBody",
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
