// 批量评估 / 重试「可选多个 AI 工具 + 逐工具选模型」的回归锚。
//
// 已确认原型的规则：
//   1. 批量（评估/重试）可勾选多个已安装且可用的工具，按菜单顺序轮流分配
//      （round-robin），多出的 1 项给靠前的工具，各工具相差不超过 1 项；
//   2. 每个工具单独选模型（当前设置默认沿用已保存模型，其他工具默认用工具默认
//      模型；派发时默认档不传 model）；
//   3. 多张卡一起重试时按任务项累计顺位（engineOffset）跨卡连续轮流分配；
//   4. 服务端每个 worker 用自己那一项的「工具 + 清洗后模型」，事件与台账逐项记录。
//
// 纯逻辑直接导入；TSX/路由按源码断言（同 eval-engine-menu.test.mjs）。
//
// Run:  node --test tests/lib/multi-engine-batch.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assignedEngines,
  distributeCounts,
  engineForIndex,
  engineSlots,
  readRequestedEngines,
} from "../../src/lib/batch-engines.mjs";
import {
  buildBatchEnginePicks,
  effectiveEngineModel,
  modelSelectChoices,
} from "../../src/lib/eval-engine-menu.mjs";
import { formatRunEngines } from "../../src/lib/cli-labels.mjs";
import { retryItemCount } from "../../src/lib/job-retry.mjs";
import {
  __resetBatchItemsForTest,
  getBatchItems,
  recordBatchItem,
  registerBatchRun,
} from "../../src/lib/batch-items.mjs";
import { buildBatchLedgerRecord } from "../../src/lib/batch-ledger.mjs";
import { ledgerRunsToCards } from "../../src/lib/ledger-display.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(WEB, "src", ...rel.split("/")), "utf8");
const flat = (s) => s.replace(/\s+/g, " ");

const BATCH_EVAL = read("app/api/batch-evaluate/route.ts");
const BATCH_CHECKUP = read("app/api/batch-checkup/route.ts");
const STORE = read("components/jobs/job-store.tsx");
const MENU = read("components/eval-engine-menu.tsx");
const SPLIT_BOX = read("components/engine-split-box.tsx");
const ITEM_LIST = read("components/jobs/batch-item-list.tsx");
const WORKER_CARD = read("components/jobs/worker-card.tsx");
const JOBS_PAGE = read("app/jobs/page.tsx");
const JOB_DETAIL = read("app/jobs/[id]/page.tsx");
const TRAY = read("components/inbox/shortlist-tray.tsx");
const WORKER_CONFIRM = read("components/jobs/worker-batch-confirm-dialog.tsx");

// ── 纯逻辑：分给谁、分多少 ──────────────────────────────────────────────────

test("readRequestedEngines：engines 数组优先，去重去空保序，缺省回退旧单工具契约", () => {
  const two = [
    { cliId: "claude", model: " sonnet " },
    { cliId: "codex" },
  ];
  assert.deepEqual(readRequestedEngines({ engines: two, cliId: "ignored" }), [
    { cliId: "claude", model: "sonnet" },
    { cliId: "codex" },
  ]);
  assert.deepEqual(
    readRequestedEngines({
      engines: [
        { cliId: "claude", model: "a" },
        { cliId: " claude ", model: "b" },
        { cliId: "" },
        null,
        { cliId: "codex", model: "  " },
      ],
    }),
    [{ cliId: "claude", model: "a" }, { cliId: "codex" }],
    "同 cliId 只留第一项，空项丢弃，空模型不占字段",
  );
  assert.deepEqual(readRequestedEngines({ cliId: " codex ", model: "gpt" }), [
    { cliId: "codex", model: "gpt" },
  ]);
  assert.deepEqual(readRequestedEngines({ cliId: "codex" }), [{ cliId: "codex" }]);
  assert.deepEqual(readRequestedEngines({ engines: [], cliId: "claude" }), [{ cliId: "claude" }]);
  assert.deepEqual(readRequestedEngines({}), []);
  assert.deepEqual(readRequestedEngines(null), []);
});

test("engineForIndex：round-robin 轮转，负/越界偏移安全取模", () => {
  const engines = [{ cliId: "a" }, { cliId: "b" }, { cliId: "c" }];
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((i) => engineForIndex(engines, i)?.cliId),
    ["a", "b", "c", "a", "b"],
  );
  assert.equal(engineForIndex(engines, 0, 1)?.cliId, "b", "第二张卡从下一个工具接着数");
  assert.equal(engineForIndex(engines, 2, 2)?.cliId, "b", "偏移可越过一圈");
  assert.equal(engineForIndex(engines, -1)?.cliId, "c", "负下标安全回绕");
  assert.equal(engineForIndex([], 0), null);
});

test("distributeCounts：按顺位轮流计数，多出的 1 项给靠前的工具，带偏移接着数", () => {
  const two = [{ cliId: "a" }, { cliId: "b" }];
  assert.deepEqual(distributeCounts(5, two), [3, 2]);
  assert.deepEqual(distributeCounts(5, two, 1), [2, 3], "偏移 1 时多出的 1 项轮到 b");
  assert.deepEqual(distributeCounts(4, two), [2, 2]);
  assert.deepEqual(distributeCounts(1, [{ cliId: "a" }, { cliId: "b" }, { cliId: "c" }]), [1, 0, 0]);
  assert.deepEqual(distributeCounts(0, two), [0, 0]);
  assert.deepEqual(distributeCounts(5, []), []);
});

test("engineSlots：每个工具分到的 1 起任务序号", () => {
  const two = [{ cliId: "a" }, { cliId: "b" }];
  assert.deepEqual(engineSlots(5, two), [[1, 3, 5], [2, 4]]);
  assert.deepEqual(engineSlots(4, two), [[1, 3], [2, 4]]);
  assert.deepEqual(engineSlots(0, two), [[], []]);
  assert.deepEqual(engineSlots(3, [{ cliId: "a" }, { cliId: "b" }, { cliId: "c" }]), [[1], [2], [3]]);
});

test("assignedEngines：只保留本轮区间真正用到的工具，并保持菜单顺序", () => {
  const two = [{ cliId: "a" }, { cliId: "b" }];
  assert.deepEqual(assignedEngines(1, two), [two[0]], "只有 1 项时只用到第一个工具");
  assert.deepEqual(assignedEngines(2, two), two);
  assert.deepEqual(assignedEngines(1, two, 1), [two[1]], "偏移 1 时第 1 项归第二个工具");
  assert.deepEqual(assignedEngines(0, two), []);
  const three = [{ cliId: "a" }, { cliId: "b" }, { cliId: "c" }];
  assert.deepEqual(
    assignedEngines(2, three, 1).map((e) => e.cliId),
    ["b", "c"],
  );
});

// ── 纯逻辑：逐工具选模型 ────────────────────────────────────────────────────

const CLI_CURRENT = {
  id: "claude",
  model: { default: "sonnet", options: [{ id: "sonnet" }, { id: "opus", label: "Opus" }] },
};
const CLI_OTHER = {
  id: "codex",
  model: { default: "gpt-5", options: [{ id: "gpt-5" }, { id: "o3", label: "o3" }] },
};

test("modelSelectChoices：当前设置首项沿用已保存模型并去掉重复项，其他工具首项为默认档", () => {
  assert.deepEqual(modelSelectChoices(CLI_CURRENT, true, "sonnet"), [
    { id: "sonnet", labelKind: "keep", model: "sonnet" },
    { id: "opus", labelKind: "option", label: "Opus" },
  ]);
  assert.deepEqual(modelSelectChoices(CLI_CURRENT, true, ""), [
    { id: "", labelKind: "keep", model: "" },
    { id: "sonnet", labelKind: "option", label: "sonnet" },
    { id: "opus", labelKind: "option", label: "Opus" },
  ]);
  assert.deepEqual(modelSelectChoices(CLI_OTHER, false, "sonnet"), [
    { id: "", labelKind: "default", model: "gpt-5" },
    { id: "gpt-5", labelKind: "option", label: "gpt-5" },
    { id: "o3", labelKind: "option", label: "o3" },
  ]);
  assert.deepEqual(modelSelectChoices({ id: "bare" }, false, null), [
    { id: "", labelKind: "default", model: "" },
  ]);
});

test("effectiveEngineModel：当前设置 picked || 已保存，其他工具 picked || 工具默认", () => {
  assert.equal(effectiveEngineModel(CLI_CURRENT, true, "opus", ""), "opus");
  assert.equal(effectiveEngineModel(CLI_CURRENT, true, "opus", "sonnet"), "sonnet");
  assert.equal(effectiveEngineModel(CLI_OTHER, false, "opus", ""), "gpt-5");
  assert.equal(effectiveEngineModel(CLI_OTHER, false, "opus", "o3"), "o3");
  assert.equal(effectiveEngineModel(null, false, null, undefined), "");
});

test("buildBatchEnginePicks：按菜单顺序（当前设置在前）只取已勾选且可用的工具", () => {
  const split = {
    current: { ...CLI_CURRENT, installed: true, usable: true },
    others: [
      { ...CLI_OTHER, installed: true, usable: true },
      { id: "qwenwork", installed: true, usable: false, model: { default: "q" } },
      { id: "opencode", installed: true, usable: true, model: { default: "m1" } },
    ],
  };
  assert.deepEqual(buildBatchEnginePicks(split, ["opencode", "codex", "claude", "qwenwork"], { claude: "", codex: "o3" }, "opus"), [
    { cliId: "claude", model: "opus" },
    { cliId: "codex", model: "o3" },
    { cliId: "opencode" },
  ], "当前设置未选模型沿用已保存，其他工具默认档不带 model，不可用工具忽略");
  assert.deepEqual(buildBatchEnginePicks(split, new Set(["codex"]), {}, "opus"), [{ cliId: "codex" }]);
  assert.deepEqual(buildBatchEnginePicks(split, ["claude"], { claude: "sonnet" }, "opus"), [
    { cliId: "claude", model: "sonnet" },
  ]);
  assert.deepEqual(buildBatchEnginePicks({ current: null, others: [] }, ["claude"], {}, "opus"), []);
  // CodeBuddy 多账号：选了账号才带 accountId；空串 = 跟随当前账号（不带）
  const cb = { current: null, others: [{ id: "codebuddy", installed: true, usable: true, model: { default: "hy4.1-flash" } }] };
  assert.deepEqual(buildBatchEnginePicks(cb, ["codebuddy"], { codebuddy: "" }, "", { codebuddy: "cb-1" }), [
    { cliId: "codebuddy", accountId: "cb-1" },
  ]);
  assert.deepEqual(buildBatchEnginePicks(cb, ["codebuddy"], { codebuddy: "" }, "", { codebuddy: "" }), [{ cliId: "codebuddy" }]);
});

// ── 纯逻辑：展示与计数 ──────────────────────────────────────────────────────

test("formatRunEngines：多工具用 + 连接，按工具去重，空则回退单引擎", () => {
  assert.equal(
    formatRunEngines([{ cliId: "claude", model: "sonnet" }, { cliId: "codex" }]),
    "Claude Code · sonnet + Codex",
  );
  assert.equal(
    formatRunEngines([{ cliId: "claude" }, { cliId: "claude", model: "opus" }]),
    "Claude Code",
    "同一工具只展示一次（取第一项）",
  );
  assert.equal(formatRunEngines([], "codex", "gpt-5"), "Codex · gpt-5");
  assert.equal(formatRunEngines(undefined, "claude", ""), "Claude Code");
  assert.equal(formatRunEngines(null, undefined, undefined), null);
});

test("retryItemCount：批量评估只算本轮失败项子集，单任务为 1，非法为 0", () => {
  const scoped = {
    kind: "batch-evaluate",
    status: "error",
    urls: ["u1", "u2", "u3"],
    items: [
      { key: "u1", ok: true },
      { key: "u2", ok: false },
      { key: "u3", skipped: true },
    ],
  };
  assert.equal(retryItemCount(scoped), 1);
  assert.equal(
    retryItemCount({ kind: "batch-evaluate", urls: ["u1", "u2", "u3"], items: [] }),
    3,
    "旧卡无 items 时退回全量重跑",
  );
  assert.equal(retryItemCount({ kind: "batch-checkup", ns: ["1", "2"], items: [{ key: "1", ok: true }] }), 2);
  assert.equal(retryItemCount({ kind: "evaluate", input: "https://x" }), 1);
  assert.equal(retryItemCount({ kind: "evaluate" }), 0);
  assert.equal(retryItemCount(null), 0);
});

test("逐项登记与台账：透传每项实际分到的 cliId/model，多工具终态带 engines 列表", () => {
  __resetBatchItemsForTest();
  registerBatchRun("b-multi", { kind: "batch-evaluate", total: 2 });
  recordBatchItem("b-multi", { key: "u1", label: "u1", ok: true, cliId: "claude", model: "sonnet" });
  recordBatchItem("b-multi", { key: "u2", label: "u2", ok: false, cliId: "codex", model: "" });
  recordBatchItem("b-multi", { key: "u3", label: "u3", ok: false, cliId: "", model: "x" });
  const items = getBatchItems("b-multi");
  assert.deepEqual(
    items.map((it) => [it.key, it.cliId, it.model]),
    [
      ["u1", "claude", "sonnet"],
      ["u2", "codex", undefined],
      ["u3", undefined, "x"],
    ],
  );

  const multi = buildBatchLedgerRecord({
    batchId: "b-multi",
    kind: "batch-evaluate",
    title: "批量评估",
    input: "u1 +1",
    startedAt: 1,
    total: 2,
    status: "done",
    engines: [
      { cliId: "claude", model: "sonnet" },
      { cliId: "codex" },
      { cliId: "" },
    ],
    items,
  });
  assert.deepEqual(multi.engines, [{ cliId: "claude", model: "sonnet" }, { cliId: "codex" }]);
  assert.equal(multi.cliId, "claude", "主引擎回退到列表首项");
  assert.equal(multi.model, "sonnet");

  const single = buildBatchLedgerRecord({
    batchId: "b-one",
    kind: "batch-evaluate",
    title: "批量评估",
    input: "u1",
    startedAt: 1,
    total: 1,
    status: "done",
    cliId: "claude",
    model: "opus",
    engines: [{ cliId: "claude", model: "opus" }],
  });
  assert.equal("engines" in single, false, "单工具不写 engines 字段");

  const cards = ledgerRunsToCards(
    [],
    [
      { ...multi, id: "b-multi", finishedAt: 2 },
      { ...single, id: "b-one", finishedAt: 2 },
    ],
    undefined,
  );
  assert.deepEqual(cards[0].engines, [{ cliId: "claude", model: "sonnet" }, { cliId: "codex" }]);
  assert.equal(cards[1].engines, undefined);
});

// ── 接线：菜单、派发、展示 ──────────────────────────────────────────────────

test("批量菜单：勾选多工具、逐工具模型下拉、分配预览与确认按钮都接上了纯逻辑", () => {
  const src = flat(MENU);
  assert.match(src, /useEvalEngineMenu\(kind: "evaluate" \| "retry"\)/, "批量菜单要带任务总数参数");
  assert.match(src, /role="menuitemcheckbox"/, "批量工具项必须可多选");
  assert.match(src, /modelSelectChoices\(cli, isCurrent, loadState\.currentModel\)/, "逐工具模型选项来自该工具自己的目录");
  assert.match(src, /selected && \(/, "勾选工具后才显示模型下拉");
  assert.match(
    src,
    /buildBatchEnginePicks\( split, checked, effectiveModels, loadState\.currentModel, effectiveAccounts, loadState\.toolOrder, \)/,
    "批量派发顺序要带上配置页设置的 toolOrder",
  );
  assert.match(src, /distributeCounts\(total, picks\)/);
  assert.match(src, /engineSlots\(total, picks\)/);
  assert.match(src, /evalMenuDistEmpty/, "未勾选时展示空态提示");
  assert.match(src, /onClick=\{apply\}/, "底部按钮确认后把所选工具列表交给调用方");
  assert.match(src, /disabled=\{pickedInfo\.length === 0\}/, "未勾选任何工具时按钮禁用");
  assert.match(src, /evalMenuApplyOneEvaluate|evalMenuApplyManyEvaluate/, "确认按钮文案随勾选数量变化");
});

test("任务卡与列表：批量卡展示用到的「工具 · 模型」组合，逐项明细显示每项分到的工具", () => {
  assert.match(flat(WORKER_CARD), /formatRunEngines\(job\.engines, job\.cliId, job\.model\)/);
  assert.match(flat(JOBS_PAGE), /formatRunEngines\(j\.engines, j\.cliId, j\.model\)/);
  const detail = flat(JOB_DETAIL);
  assert.match(detail, /formatRunEngines\(e\.engines, e\.cliId, e\.model\)/);
  assert.match(detail, /formatRunEngines\(job\.engines, job\.cliId, job\.model\)/);
  const list = flat(ITEM_LIST);
  assert.match(list, /const itemCliId = it\.cliId \|\| cliId;/, "逐项优先用自己记录的工具，旧数据回退批量值");
  assert.match(list, /const itemModel = it\.cliId \? it\.model : model;/);
  assert.match(list, /formatRunEngine\(itemCliId, itemModel\)/);
  assert.match(list, /itemToolName \|\| itemEngine/, "逐项明细渲染工具标签");
});

test("确认弹窗：分配框与收件箱评分确认都展示「工具与模型分配」", () => {
  assert.match(flat(SPLIT_BOX), /distributeCounts\(total, engines\)/);
  assert.match(flat(SPLIT_BOX), /engineSlots\(total, engines\)/);
  assert.match(flat(SPLIT_BOX), /jobs\.engineDistTitle/);
  assert.match(flat(TRAY), /engines=\{Array\.isArray\(pendingChoice\) \? pendingChoice : \[\]\}/);
  assert.match(flat(TRAY), /<EngineSplitBox engines=\{engines\} totalItems=\{n\} \/>/);
  assert.match(flat(WORKER_CONFIRM), /<EngineSplitBox engines=\{engines\} totalItems=\{targets\.reduce\(\(sum, job\) => sum \+ retryItemCount\(job\), 0\)\}/);
});

test("任务卡派发：批量卡记录用到的引擎组合，多工具请求体带 engines + engineOffset", () => {
  const src = flat(STORE);
  assert.match(src, /const first = engineForIndex\(engines, 0, engineOffset\) \?\? engines\[0\];/);
  assert.match(src, /const effective = assignedEngines\(itemCount, engines, engineOffset\);/);
  assert.match(src, /engines: effective\.length > 1 \? effective : undefined/, "只记录本卡实际用到的工具");
  assert.match(src, /engines\.length > 1 \? \{ engines: engines\.map\(/, "多工具才发新字段，旧契约保留");
  assert.match(src, /engineOffset,\s*\}/, "跨卡顺位要带给服务端");
  assert.match(src, /const itemCliId = typeof ev\.cliId === "string" && ev\.cliId \? ev\.cliId : undefined;/, "流事件逐项记录工具");
  assert.match(src, /const itemModel = typeof ev\.model === "string" && ev\.model \? ev\.model : undefined;/);
});

test("并发上限按工具分桶：批量路由不再被旧的单批总数上限卡住，配置文案改为每工具上限", () => {
  for (const [label, src, expected] of [
    [
      "/api/batch-evaluate",
      flat(BATCH_EVAL),
      /const poolLimit = Math\.max\(1, Math\.min\(urls\.length, \[\.\.\.bucketCaps\.values\(\)\]\.reduce\(\(s, n\) => s \+ n, 0\)\)\);/,
    ],
    [
      "/api/batch-checkup",
      flat(BATCH_CHECKUP),
      /const poolLimit = Math\.max\(1, Math\.min\(targets\.length, \[\.\.\.bucketCaps\.values\(\)\]\.reduce\(\(s, n\) => s \+ n, 0\)\)\);/,
    ],
  ]) {
    assert.match(src, expected, `${label} 必须按本轮各桶上限之和放行（codebuddy 按账号桶，每桶 1 个）`);
    assert.match(src, /const perToolCap = Math\.max\(1, Math\.trunc\(readAppConfig\(\)\.concurrencyPool \?\? DEFAULT_POOL_SIZE\)/, `${label} 要读取每工具并发上限`);
    assert.match(src, /poolBucketCap\(k, perToolCap\)/, `${label} 放行上限必须按桶上限（codebuddy 账号桶恒 1）计算`);
    assert.ok(!/MAX_PARALLEL/.test(src), `${label} 还留着旧的单批总数上限 MAX_PARALLEL`);
  }
  const pool = flat(read("lib/core/concurrency-pool.ts"));
  assert.match(pool, /function engineKey\(/, "并发池必须按 AI 工具分桶");
  assert.match(pool, /export function poolBucketKey\(/, "并发池必须暴露分桶键（codebuddy 按账号分桶）");
  assert.match(pool, /export function poolBucketCap\(/, "并发池必须暴露桶上限（codebuddy 账号桶恒 1）");
  assert.match(pool, /const used = busy\.get\(key\) \?\? 0;/, "放行判定必须看该桶已占用的名额");
  assert.match(pool, /if \(used >= poolBucketCap\(key, cap\)\)/, "名额按桶分别与上限比较");
  const config = read("lib/i18n/clusters/config.ts");
  assert.ok(config.includes('"config.concurrencyTitle": "每个 AI 工具并发上限"'), "中文配置项名称要改为每工具上限");
  assert.ok(config.includes('"config.concurrencyTitle": "Per-tool concurrency limit"'), "英文配置项名称要同步");
});

test("服务端批量路由：按每个工具清洗模型，worker 逐项取引擎并写入事件与台账", () => {
  for (const [label, src] of [
    ["/api/batch-evaluate", flat(BATCH_EVAL)],
    ["/api/batch-checkup", flat(BATCH_CHECKUP)],
  ]) {
    assert.match(src, /readRequestedEngines\(body\)/, `${label} 没有解析 engines 数组`);
    assert.match(src, /dropCrossEngineModel\(pick\.cliId, pick\.model \|\| ""\)/, `${label} 没有逐工具清洗模型`);
    assert.match(src, /const engine = engineForIndex\(resolvedEngines,/, `${label} 没有按项取引擎`);
    assert.match(src, /cliId: engine\.cliId,/, `${label} 的事件/台账没有逐项带工具`);
    assert.match(src, /engines: resolvedEngines\.map\(\(e\) => \(\{ cliId: e\.cliId/, `${label} 的终态台账没有记录完整引擎列表`);
  }
  const checkup = flat(BATCH_CHECKUP);
  assert.match(checkup, /const engine = engineForIndex\(resolvedEngines, targetIndex, engineOffset\) \?\? resolvedEngines\[0\];/);
  assert.match(checkup, /checkupOne\(t, engine\)/, "体检 worker 必须用该项自己的引擎");
  assert.match(checkup, /withModelFlag\(workerArgs, spec\.model, engine\.model\)/);
  const evaluate = flat(BATCH_EVAL);
  assert.match(evaluate, /withModelFlag\(\s*invocation\.args, spec\.model, engine\.model,?\s*\)/);
  assert.match(evaluate, /acquire\(\{\s*url,\s*title: dispatchedLabel\(url\),\s*reportNum: num,\s*source: "batch",\s*cliId: engine\.cliId,\s*model: engine\.model \|\| undefined,/);
  const accountIdRe =
    /accountId:\s*resolveCodebuddyAccountId\(engine\.cliId, engine\.accountId, root\) \|\| (?:resolveCodeartsAccountId\(engine\.cliId, engine\.accountId, root\) \|\| )?(?:resolveQwenworkAccountId\(engine\.cliId, engine\.accountId, root\) \|\| )?undefined/;
  assert.match(evaluate, accountIdRe, "入池必须带有效账号（同账号串行分桶）");
  assert.match(checkup, accountIdRe, "体检入池也必须带有效账号");
});
