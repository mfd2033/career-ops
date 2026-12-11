// 工作器列表「失败筛选 + 批量重试」的结构守卫（ADR-0103）。
//
// 为什么钉在源码上：TSX 不可在 node --test 里导入（web 组件无渲染测试基建，
// pipeline-batch-bar-always-visible.test.mjs 同先例同口径），而本轮要守的是几条
// 声明式事实——批量条的勾选集合必须复用 canRetryJob 的判定、复选框只给可重试的
// 卡、批量派发必须逐张走 retryJob（不另写派发逻辑）。
//
// Run:  node --test web/tests/lib/jobs-filter-wiring.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PAGE = readFileSync(join(WEB, "src", "app", "jobs", "page.tsx"), "utf8");
const BAR = readFileSync(join(WEB, "src", "components", "jobs", "batch-retry-bar.tsx"), "utf8");
const DICT = readFileSync(join(WEB, "src", "lib", "i18n", "clusters", "jobs.ts"), "utf8");

/** 剥掉注释，只留代码——量结构不量散文（注释里的字面量会造成假红）。 */
function stripComments(src) {
  return src.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/^\s*\/\/.*$/gm, "");
}

const PAGE_CODE = stripComments(PAGE);
const BAR_CODE = stripComments(BAR);

test("筛选：四段来自纯函数模块，选中态走 aria-pressed，状态留在页面本地", () => {
  assert.match(PAGE_CODE, /from "@\/lib\/jobs-filter\.mjs"/);
  assert.match(PAGE_CODE, /jobFilterCounts/);
  assert.match(PAGE_CODE, /filterJobsByBucket/);
  assert.match(PAGE_CODE, /aria-pressed=\{bucket === b\}/);
  assert.match(PAGE_CODE, /t\("jobs\.filterAria"\)/);
  // 筛选不进 URL：列表是实时投影，写 URL 会让刷新后的视图与页面内容脱节。
  assert.doesNotMatch(PAGE_CODE, /useSearchParams|router\.replace/);
});

test("批量条：常显挂载，可勾选集合复用 retryableJobIds（不重判 canRetryJob）", () => {
  assert.match(PAGE_CODE, /<BatchRetryBar/);
  // 条体只按 receipt / 勾选态分支，不按「有没有选中」条件渲染（常显）。
  assert.doesNotMatch(BAR_CODE, /selected\.size > 0 &&/);
  assert.match(BAR_CODE, /retryableJobIds\(viewJobs\)/);
  assert.match(BAR_CODE, /visibleSelectedIds\(viewJobs, selected\)/);
  // 「全选」写回的值必须就是可重试集合，否则计数与实际派发会分叉。
  assert.match(PAGE_CODE, /setSelected\(checked \? new Set\(retryableJobIds\(visible\)\) : new Set\(\)\)/);
});

test("行内复选框：只在可重试的卡上渲染，且是 Link 的兄弟节点（勾选不导航）", () => {
  assert.match(PAGE_CODE, /selectable=\{canRetryJob\(j\)\}/);
  assert.match(PAGE_CODE, /\{selectable && \(/);
  // 行内 Link 之后（兄弟层级）才允许出现动作节点；复选框同样不得嵌进 <Link>。
  const liStart = PAGE_CODE.indexOf("<li>");
  const linkStart = PAGE_CODE.indexOf("<Link href={`/jobs/", liStart);
  const boxStart = PAGE_CODE.indexOf("jobs.batchSelectRow", liStart);
  assert.ok(liStart > 0 && boxStart > liStart && boxStart < linkStart, "复选框应渲染在行的 Link 之前，作为兄弟节点");
});

test("批量派发：逐张复用 retryJob，不新增派发路径", () => {
  assert.match(PAGE_CODE, /for \(const job of targets\) retryJob\(job\)/);
  // 批量派发不得自己造批量卡 / 调服务端批量接口（ADR-0103 决策 6）。
  assert.doesNotMatch(PAGE_CODE, /\/api\/batch-evaluate|kind: "batch-evaluate"/);
});

test("派发后：清空选择并给一次性回执（重试卡离开失败段，否则用户以为没生效）", () => {
  assert.match(PAGE_CODE, /setSelected\(new Set\(\)\);\s*setReceipt\(targets\.length\)/);
  assert.match(BAR_CODE, /t\("jobs\.batchRetryReceipt", \{ n: receipt \}\)/);
});

test("二次确认：内嵌弹窗，不用 window.confirm，文案不承诺「全部从头重跑」", () => {
  assert.match(BAR_CODE, /t\("jobs\.batchRetryConfirmTitle", \{ n \}\)/);
  assert.doesNotMatch(BAR_CODE, /window\.confirm/);
  assert.doesNotMatch(BAR_CODE, /jobs\.retryConfirmBody/, "整批重跑是 ADR-0095 之前的旧语义，不能用作批量重试文案");
});

test("i18n：ADR-0103 新增键在 en/zh 两份字典各有一处", () => {
  for (const key of [
    "jobs.filterAria",
    "jobs.filterAll",
    "jobs.filterActive",
    "jobs.filterFailed",
    "jobs.filterDone",
    "jobs.filterEmpty",
    "jobs.filterEmptyBack",
    "jobs.batchSelectRow",
    "jobs.batchSelectAllRetryable",
    "jobs.batchNeedSelection",
    "jobs.batchNoneSelected",
    "jobs.batchSelected",
    "jobs.batchRetryableHint",
    "jobs.batchRetryableSkipped",
    "jobs.batchRetrySelected",
    "jobs.batchRetrySelectedTitle",
    "jobs.batchClearSelection",
    "jobs.batchRetryConfirmTitle",
    "jobs.batchRetryConfirmBody",
    "jobs.batchRetryConfirmAfter",
    "jobs.batchRetryConfirmConfirm",
    "jobs.batchRetryReceipt",
    "jobs.batchRetryReceiptDismiss",
  ]) {
    const hits = DICT.match(new RegExp(`"${key}":`, "g")) ?? [];
    assert.equal(hits.length, 2, `${key} 必须在 en/zh 两份字典各有一处`);
  }
});
