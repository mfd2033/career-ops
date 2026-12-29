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
const PILLS = readFileSync(join(WEB, "src", "components", "jobs", "worker-pills.tsx"), "utf8");
const DIALOG = readFileSync(join(WEB, "src", "components", "jobs", "worker-batch-confirm-dialog.tsx"), "utf8");
const ALL_ACTIONS = readFileSync(join(WEB, "src", "components", "jobs", "worker-all-actions.tsx"), "utf8");
const DICT = readFileSync(join(WEB, "src", "lib", "i18n", "clusters", "jobs.ts"), "utf8");

/** 剥掉注释，只留代码——量结构不量散文（注释里的字面量会造成假红）。 */
function stripComments(src) {
  return src.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/^\s*\/\/.*$/gm, "");
}

const PAGE_CODE = stripComments(PAGE);
const BAR_CODE = stripComments(BAR);
const PILLS_CODE = stripComments(PILLS);
const DIALOG_CODE = stripComments(DIALOG);
const ALL_ACTIONS_CODE = stripComments(ALL_ACTIONS);

test("筛选：五段（运行中与排队中拆开）来自纯函数模块，选中态走 aria-pressed，状态留在页面本地", () => {
  assert.match(PAGE_CODE, /from "@\/lib\/jobs-filter\.mjs"/);
  assert.match(PAGE_CODE, /jobFilterCounts/);
  assert.match(PAGE_CODE, /filterJobsByBucket/);
  assert.match(PAGE_CODE, /aria-pressed=\{bucket === b\}/);
  assert.match(PAGE_CODE, /t\("jobs\.filterAria"\)/);
  // ADR-0103 修订 4：筛选段当为 全部 / 运行中 / 排队中 / 失败 / 已完成。
  assert.match(PAGE_CODE, /const FILTER_ORDER: FilterBucket\[\] = \["all", "running", "queued", "failed", "done"\]/);
  assert.match(PAGE_CODE, /running: "jobs\.filterRunning"/);
  assert.match(PAGE_CODE, /queued: "jobs\.filterQueued"/);
  // 筛选不进 URL：列表是实时投影，写 URL 会让刷新后的视图与页面内容脱节。
  assert.doesNotMatch(PAGE_CODE, /useSearchParams|router\.replace/);
});

test("列表合并：/jobs 与侧栏共用 mergeWorkerList（旧失败剔除 + 职位链接去重），合并早于计数与分段过滤", () => {
  // 纯函数内部顺序与口径由 jobs-filter.test.mjs 锁定；这里守两处页面读同一份结果。
  assert.match(PAGE_CODE, /mergeWorkerList\(jobs, ledgerOnlyJobs\)/);
  assert.match(PILLS_CODE, /mergeWorkerList\(jobs, ledgerOnlyJobs\)/);
  const merge = PAGE_CODE.indexOf("mergeWorkerList(");
  const count = PAGE_CODE.indexOf("jobFilterCounts(merged)");
  const buckets = PAGE_CODE.indexOf("filterJobsByBucket(merged, bucket)");
  assert.ok(merge > 0 && count > merge && buckets > merge, "合并必须早于计数与分段过滤");
});

test("批量条：常显挂载，可勾选集合复用 retryableJobIds / stoppableJobIds / actionableJobIds", () => {
  assert.match(PAGE_CODE, /<BatchRetryBar/);
  // 条体只按 receipt / 勾选态分支，不按「有没有选中」条件渲染（常显）。
  assert.doesNotMatch(BAR_CODE, /selected\.size > 0 &&/);
  assert.match(BAR_CODE, /retryableJobIds\(viewJobs\)/);
  assert.match(BAR_CODE, /stoppableJobIds\(viewJobs\)/);
  assert.match(BAR_CODE, /actionableJobIds\(viewJobs\)/);
  assert.match(BAR_CODE, /visibleSelectedIds\(viewJobs, selected\)/);
  // 「全选」写回的值必须就是可操作集合（可停止 + 可重试），否则计数与实际操作会分叉。
  assert.match(PAGE_CODE, /setSelected\(checked \? new Set\(actionableJobIds\(visible\)\) : new Set\(\)\)/);
});

test("行内复选框：可停止或可重试的卡都渲染，且是 Link 的兄弟节点（勾选不导航）", () => {
  assert.match(PAGE_CODE, /selectable=\{canRetryJob\(j\) \|\| canStopJob\(j\)\}/);
  assert.match(PAGE_CODE, /\{selectable && \(/);
  // 行内 Link 之后（兄弟层级）才允许出现动作节点；复选框同样不得嵌进 <Link>。
  const liStart = PAGE_CODE.indexOf("<li>");
  const linkStart = PAGE_CODE.indexOf("<Link href={`/jobs/", liStart);
  const boxStart = PAGE_CODE.indexOf("jobs.batchSelectRow", liStart);
  assert.ok(liStart > 0 && boxStart > liStart && boxStart < linkStart, "复选框应渲染在行的 Link 之前，作为兄弟节点");
});

test("批量派发：逐张复用 retryJob / cancelJob，不新增派发路径", () => {
  assert.match(PAGE_CODE, /for \(const job of targets\) \{\s*retryJob\(job, choice, engineOffset\);\s*engineOffset \+= retryItemCount\(job\);\s*\}/);
  // 批量停止逐张复用既有 cancelJob（队列出队 / 进程树终止 / 批量 abort 都由它兜底）。
  assert.match(PAGE_CODE, /for \(const job of targets\) cancelJob\(job\.id\)/);
  // 批量派发不得自己造批量卡 / 调服务端批量接口（ADR-0103 决策 6）。
  assert.doesNotMatch(PAGE_CODE, /\/api\/batch-evaluate|kind: "batch-evaluate"/);
});

test("批量条：停止所选在前、红色描边，重试所选在后、品牌主按钮", () => {
  const stopIdx = BAR_CODE.indexOf('t("jobs.batchStopSelected"');
  const retryIdx = BAR_CODE.indexOf('t("jobs.batchRetrySelected"');
  assert.ok(stopIdx > 0 && retryIdx > 0 && stopIdx < retryIdx, "停止按钮应在重试按钮左侧");
  assert.match(BAR_CODE, /border-red-500\/35[^"]*text-red-600/);
  assert.match(BAR_CODE, /t\("jobs\.batchStopSelected", \{ n: pickedStop\.length \}\)/);
  assert.match(BAR_CODE, /t\("jobs\.batchRetrySelected", \{ n: pickedRetry\.length \}\)/);
});

test("派发后：清空选择与锚点，并给一次性回执（停止 / 重试分别记 kind）", () => {
  assert.match(PAGE_CODE, /setSelected\(new Set\(\)\);\s*setAnchorId\(null\);\s*setReceipt\(\{ kind: "retry", n: targets\.length \}\)/);
  assert.match(PAGE_CODE, /setSelected\(new Set\(\)\);\s*setAnchorId\(null\);\s*setReceipt\(\{ kind: "stop", n: targets\.length \}\)/);
  assert.match(BAR_CODE, /t\(receipt\.kind === "stop" \? "jobs\.batchStopReceipt" : "jobs\.batchRetryReceipt", \{ n: receipt\.n \}\)/);
});

test("二次确认：共用内嵌弹窗，不用 window.confirm，文案不承诺「全部从头重跑」", () => {
  assert.match(BAR_CODE, /<WorkerBatchConfirmDialog/);
  assert.match(BAR_CODE, /scope: "selected"/);
  assert.match(DIALOG_CODE, /<div className="fixed inset-0 z-50/);
  assert.match(DIALOG_CODE, /t\(all \? "jobs\.batchRetryAllConfirmTitle" : "jobs\.batchRetryConfirmTitle", \{ n \}\)/);
  assert.doesNotMatch(BAR_CODE, /window\.confirm/);
  assert.doesNotMatch(DIALOG_CODE, /window\.confirm/);
  assert.doesNotMatch(DIALOG_CODE, /jobs\.retryConfirmBody/, "整批重跑是 ADR-0095 之前的旧语义，不能用作批量重试文案");
});

test("批量停止：二次确认按运行中 / 排队中分别说明后果，所选与全部共用一套", () => {
  assert.match(DIALOG_CODE, /jobs\.batchStopConfirmTitle/);
  assert.match(DIALOG_CODE, /jobs\.batchStopQueuedConfirmTitle/);
  assert.match(DIALOG_CODE, /jobs\.batchStopAllConfirmTitle/);
  assert.match(DIALOG_CODE, /jobs\.batchStopAllQueuedConfirmTitle/);
  assert.match(DIALOG_CODE, /jobs\.batchStopMixedConfirmBody", \{ running, queued \}/);
  assert.match(DIALOG_CODE, /jobs\.batchStopQueuedConfirmBody/);
  assert.match(DIALOG_CODE, /jobs\.batchStopConfirmConfirm", \{ n \}/);
  assert.match(DIALOG_CODE, /jobs\.batchStopQueuedConfirmConfirm", \{ n \}/);
  assert.match(BAR_CODE, /onStop\(pickedStop\)/);
});

test("页内全部动作：筛选行右侧挂 WorkerAllActionButtons，作用于当前视图并走共用确认弹窗", () => {
  assert.match(PAGE_CODE, /<WorkerAllActionButtons[\s\S]{0,160}jobs=\{visible\}[\s\S]{0,120}variant="page"/);
  assert.match(PAGE_CODE, /<WorkerBatchConfirmDialog[\s\S]{0,160}request=\{allConfirmRequest\}/);
  assert.match(PAGE_CODE, /scope: "all"/);
  // 确认时按当前可见视图重新取目标，复用既有逐张派发 / 停止路径。
  assert.match(PAGE_CODE, /stoppableJobIds\(visible\)/);
  assert.match(PAGE_CODE, /retrySelected\(retryableJobIds\(visible\), choice\)/);
  // 按钮计数与目标集合复用纯函数的唯一判定。
  assert.match(ALL_ACTIONS_CODE, /stoppableJobIds\(jobs\)/);
  assert.match(ALL_ACTIONS_CODE, /retryableJobIds\(jobs\)/);
  assert.match(ALL_ACTIONS_CODE, /jobs\.batchStopAll", \{ n: stoppable\.length \}/);
  assert.match(ALL_ACTIONS_CODE, /jobs\.batchRetryAll", \{ n: retryable\.length \}/);
});

test("侧栏全部动作：托盘按合并后的全列表计数与派发，确认后逐张复用 retryJob / cancelJob", () => {
  assert.match(PILLS_CODE, /pickTrayJobs\(merged, \[\]/);
  assert.match(PILLS_CODE, /<WorkerAllActionButtons[\s\S]{0,160}jobs=\{merged\}[\s\S]{0,120}variant="tray"/);
  assert.match(PILLS_CODE, /<WorkerBatchConfirmDialog/);
  assert.match(PILLS_CODE, /scope: "all"/);
  assert.match(PILLS_CODE, /for \(const job of targets\) \{[\s\S]{0,180}cancelJob\(job\.id\)[\s\S]{0,160}retryJob\(job, choice, engineOffset\)/);
  // 侧栏空间紧：无对应可操作卡时该按钮不渲染，两者都无时整行不渲染。
  assert.match(ALL_ACTIONS_CODE, /if \(variant === "tray"\) \{[\s\S]{0,120}if \(stoppable\.length === 0 && retryable\.length === 0\) return null;/);
  assert.match(ALL_ACTIONS_CODE, /jobs\.trayStopAll", \{ n: stoppable\.length \}/);
  assert.match(ALL_ACTIONS_CODE, /jobs\.trayRetryAll", \{ n: retryable\.length \}/);
});

test("Shift 连选：区间交给纯函数算，Shift 分支只加不减", () => {
  assert.match(PAGE_CODE, /shiftRangeIds\(visible, anchorId, id\)/);
  // 按住 Shift 却没有可用锚点时必须走「只选中」，不能落回 toggle 把卡取消掉。
  assert.match(PAGE_CODE, /if \(shiftKey\) \{\s*next\.add\(id\);\s*return next;/);
  // 复选框按键状态取自原生点击事件：ChangeEvent 没有 shiftKey，写成 e.shiftKey
  // 会永远取到 undefined，用户看到的就是「Shift 只选中了两张」（修订 1 的起因）。
  assert.match(PAGE_CODE, /\(e\.nativeEvent as MouseEvent\)\.shiftKey === true/);
  assert.doesNotMatch(PAGE_CODE, /onChange=\{\(e\) => onToggleSelect\(e\.shiftKey\)\}/);
});

test("Shift 连选：锚点与选择集同生共死（切筛选 / 清空 / 派发都清）", () => {
  assert.match(PAGE_CODE, /const \[anchorId, setAnchorId\] = useState<string \| null>\(null\)/);
  const resets = PAGE_CODE.match(/setAnchorId\(null\)/g) ?? [];
  assert.ok(resets.length >= 3, `切筛选、清除选择、派发后都应清锚点，实际 ${resets.length} 处`);
  // 「全选可操作」是一次视图级操作，不改写锚点。
  const selectAll = PAGE_CODE.slice(PAGE_CODE.indexOf("const selectAllActionable"));
  assert.ok(selectAll.length > 0, "页面应有 selectAllActionable");
  assert.doesNotMatch(selectAll.slice(0, 260), /setAnchorId/);
});

test("托盘头部：运行中与排队中分开报数，不再把排队算作进行中", () => {
  assert.match(PILLS_CODE, /tray\.filter\(\(j\) => j\.status === "running"\)\.length/);
  assert.match(PILLS_CODE, /tray\.filter\(\(j\) => j\.status === "queued"\)\.length/);
  assert.match(PILLS_CODE, /t\("jobs\.running", \{ n: runningCount \}\)/);
  assert.match(PILLS_CODE, /t\("jobs\.queuedCount", \{ n: queuedCount \}\)/);
  // 不再出现旧口径（running + queued 合并成一个计数贴「进行中」）。
  assert.doesNotMatch(PILLS_CODE, /j\.status === "running" \|\| j\.status === "queued"\)\.length/);
});

test("i18n：ADR-0103 修订 4 新增键在 en/zh 两份字典各有一处", () => {  for (const key of [
    "jobs.running",
    "jobs.queuedCount",
    "jobs.filterAria",
    "jobs.filterAll",
    "jobs.filterRunning",
    "jobs.filterQueued",
    "jobs.filterFailed",
    "jobs.filterDone",
    "jobs.filterEmpty",
    "jobs.filterEmptyBack",
    "jobs.batchSelectRow",
    "jobs.batchSelectAllRetryable",
    "jobs.batchSelectAllStoppable",
    "jobs.batchSelectAllActionable",
    "jobs.batchNoneSelected",
    "jobs.batchSelected",
    "jobs.batchBothHint",
    "jobs.batchStoppableHint",
    "jobs.batchRetryableHint",
    "jobs.batchStoppableSkipped",
    "jobs.batchRetryableSkipped",
    "jobs.batchNoActionableHint",
    "jobs.batchStopSelected",
    "jobs.batchStopSelectedTitle",
    "jobs.batchStopNeedSelection",
    "jobs.batchRetryNeedSelection",
    "jobs.batchRetrySelected",
    "jobs.batchRetrySelectedTitle",
    "jobs.batchClearSelection",
    "jobs.batchRetryConfirmTitle",
    "jobs.batchRetryConfirmBody",
    "jobs.batchRetryConfirmAfter",
    "jobs.batchRetryConfirmConfirm",
    "jobs.batchRetryReceipt",
    "jobs.batchRetryReceiptDismiss",
    "jobs.batchStopConfirmTitle",
    "jobs.batchStopMixedConfirmBody",
    "jobs.batchStopQueuedConfirmTitle",
    "jobs.batchStopQueuedConfirmBody",
    "jobs.batchStopConfirmCancel",
    "jobs.batchStopConfirmConfirm",
    "jobs.batchStopQueuedConfirmConfirm",
    "jobs.batchStopReceipt",
    // ADR-0103 修订 6：页内与侧栏的「全部停止 / 全部重试」。
    "jobs.batchStopAll",
    "jobs.batchRetryAll",
    "jobs.batchStopAllTitle",
    "jobs.batchStopAllNone",
    "jobs.batchRetryAllTitle",
    "jobs.batchRetryAllNone",
    "jobs.batchStopAllConfirmTitle",
    "jobs.batchStopAllQueuedConfirmTitle",
    "jobs.batchStopAllConfirmCancel",
    "jobs.batchRetryAllConfirmTitle",
    "jobs.batchRetryAllConfirmConfirm",
    "jobs.trayStopAll",
    "jobs.trayRetryAll",
    "jobs.trayStopAllTitle",
    "jobs.trayRetryAllTitle",
  ]) {
    const hits = DICT.match(new RegExp(`"${key}":`, "g")) ?? [];
    assert.equal(hits.length, 2, `${key} 必须在 en/zh 两份字典各有一处`);
  }
});
