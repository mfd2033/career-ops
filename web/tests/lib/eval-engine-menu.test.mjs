// 评估时可选 AI 工具（主按钮旁 ▾ 菜单）的回归锚。
//
// 已确认的交互：主按钮保持一键直达，直接用配置页「当前使用」的 AI 工具派发；
// 只有点 ▾ 才展开可选工具菜单，点选后仅本次派发用该工具，不写配置页的当前使用。
//
// 这里钉三类事实：
//   1. 菜单列表的纯逻辑（只列已安装、当前设置单独取出、不可用工具置灰）；
//   2. 派发覆盖值真的进了 job-store，且没传覆盖值时仍走共享的 server-first 解析；
//   3. 各评估入口都接上了同一套分段按钮与菜单，菜单文案中英成对。
//
// TSX 无法在 node --test 里直接导入（同 clis-coverage.test.mjs / engine-config-guard.test.mjs
// 的取舍），接线部分按源码断言。
//
// Run:  node --test tests/lib/eval-engine-menu.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildBatchEnginePicks,
  evalMenuRows,
  isSelectableTool,
  orderInstalledTools,
  reorderToolIds,
  sanitizeToolOrder,
  sortToolsByOrder,
  splitInstalledTools,
} from "../../src/lib/eval-engine-menu.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(WEB, "src", ...rel.split("/")), "utf8");
const flat = (s) => s.replace(/\s+/g, " ");

const MENU = read("components/eval-engine-menu.tsx");
const JOB_STORE = read("components/jobs/job-store.tsx");
const DICT = read("lib/i18n/clusters/jobs.ts");
const [EN_BLOCK, ZH_BLOCK] = DICT.split("export const zh");

test("只把已安装的工具拆进菜单，当前设置单独取出，其余保持检测顺序", () => {
  const clis = [
    { id: "claude", installed: true, usable: true },
    { id: "codex", installed: false },
    { id: "opencode", installed: true, usable: true },
    { id: "qwenwork", installed: true, usable: false },
  ];
  const { current, others } = splitInstalledTools(clis, "claude");
  assert.equal(current?.id, "claude");
  assert.deepEqual(
    others.map((c) => c.id),
    ["opencode", "qwenwork"],
    "未安装的 codex 不得出现在菜单里，其余按检测顺序",
  );
});

test("当前工具未安装 / 未配置 / 列表为空时也不崩", () => {
  assert.deepEqual(splitInstalledTools(undefined, "claude"), { current: null, others: [] });
  assert.deepEqual(splitInstalledTools([], null), { current: null, others: [] });
  const { current, others } = splitInstalledTools([{ id: "codex", installed: true }], "claude");
  assert.equal(current, null);
  assert.deepEqual(others.map((c) => c.id), ["codex"]);
});

test("usable === false 的已安装工具置灰不可选；未安装的同样不可选", () => {
  assert.equal(isSelectableTool({ installed: true, usable: true }), true);
  assert.equal(isSelectableTool({ installed: true }), true);
  assert.equal(isSelectableTool({ installed: true, usable: false }), false);
  assert.equal(isSelectableTool({ installed: false }), false);
  assert.equal(isSelectableTool(null), false);
});

test("菜单打开时读取当前引擎与本机工具，只渲染已安装项，并给出配置页入口", () => {
  assert.match(MENU, /fetch\("\/api\/clis"/, "菜单必须读取本机工具检测结果");
  assert.match(MENU, /resolveEngineConfig\(\)/, "菜单的「当前使用」必须走共享的 server-first 解析");
  assert.match(MENU, /splitInstalledTools\(loadState\.clis, loadState\.currentCliId\)/, "列表必须来自已安装过滤后的拆分");
  assert.match(MENU, /isSelectableTool\(cli\)/, "不可用工具必须走统一的可用性判定");
  assert.match(MENU, /disabled=\{!selectable\}/, "不可用工具必须置灰");
  assert.match(MENU, /href="\/config#engine"/, "菜单必须给出去配置页管理 AI 工具的入口");
  assert.match(MENU, /createPortal\(/, "菜单 portal 到 body，避免卡片 transform 影响 fixed 定位");
});

test("菜单直接使用配置页缓存的 AI 工具，不每次打开都请求 /api/clis", () => {
  assert.match(MENU, /import \{ readClisCache, writeClisCache \} from "@\/lib\/clis-cache\.mjs"/);
  const from = MENU.indexOf("const load = useCallback(");
  assert.ok(from >= 0, "load 不见了");
  const block = flat(MENU.slice(from, from + 1800));
  assert.match(block, /const cached = readClisCache\(\)/, "打开菜单应先读配置页写下的浏览器缓存");
  assert.match(
    block,
    /cached \? Promise\.resolve\(cached\.clis as CliRow\[\]\) : fetchClisAndCache\(\)/,
    "有缓存时直接用，不再发 /api/clis",
  );
  // 只有缓存缺失/过期时才真的检测，且结果写回同一份缓存，下次打开不再重复请求。
  const fallbackAt = MENU.indexOf("async function fetchClisAndCache");
  assert.ok(fallbackAt >= 0, "缓存未命中时的兜底检测不见了");
  const fallback = flat(MENU.slice(fallbackAt, fallbackAt + 500));
  assert.match(fallback, /fetch\("\/api\/clis"/, "缓存未命中时必须回落到 /api/clis");
  assert.match(fallback, /writeClisCache\(list\)/, "检测结果必须写回配置页同一份缓存");
});

test("job-store：显式覆盖只影响这一次派发，未传覆盖值时仍走共享解析", () => {
  assert.match(
    JOB_STORE,
    /type StartOpts = \{[^}]*cliId\?: string; model\?: string; (?:accountId\?: string; )?engines\?: EvalEnginePick\[\]; (?:engineOffset\?: number )?\};/,
    "StartOpts 必须支持可选的 cliId/model 或批量 engines 覆盖",
  );
  const from = JOB_STORE.indexOf("const startJob = useCallback(");
  assert.ok(from >= 0, "startJob 不见了");
  const block = flat(JOB_STORE.slice(from, from + 2200));
  assert.match(block, /const engines = opts\.engines\?\.length \? opts\.engines/, "批量显式 engines 优先");
  assert.match(block, /opts\.cliId \? \[\s*\{ cliId: opts\.cliId/, "单工具显式覆盖折成单元素引擎列表");
  assert.match(block, /await resolveEngineFallback\(\)/, "没传覆盖值时仍取派发这一刻的当前设置");
  assert.match(block, /dispatchJob\(id, opts, engines, opts\.engineOffset \?\? 0\)/, "解析后的引擎交给共享派发体，并带上调用方的累计顺位");
});

test("每个评估入口都接上了分段按钮与可选工具菜单，并把选择透传给 startJob", () => {
  const singleEntries = [
    ["components/quick-evaluate.tsx", "首页快速评估条"],
    ["components/reevaluate-button.tsx", "报告页重新评估"],
    ["components/explore/discovery-card.tsx", "探索页行内评估"],
    ["components/map/map-view.tsx", "地图页评估与重试"],
  ];
  for (const [rel, label] of singleEntries) {
    const src = flat(read(rel));
    assert.match(src, /useEvalEngineMenu\(\)/, `${label} 没有接入单选工具菜单`);
    assert.match(src, /\.toggleAt\(e\.currentTarget,/, `${label} 的 ▾ 按钮没有打开菜单`);
    assert.match(src, /evalMenu\.node/, `${label} 没有渲染菜单节点`);
  }
  // 批量入口：可多选 + 逐工具选模型，分配预览需要任务总数（toggleAt 第三参）。
  const batchEntries = [
    ["components/pipeline-view.tsx", "管道页批量重新评估", "evalMenu.node"],
    ["components/explore/results-list.tsx", "探索页批量评估", "batchMenu.node"],
    ["components/inbox/shortlist-tray.tsx", "收件箱候选池批量评估", "evalMenu.node"],
  ];
  for (const [rel, label, nodeRef] of batchEntries) {
    const src = flat(read(rel));
    assert.match(src, /useEvalEngineMenu\("evaluate"\)/, `${label} 没有接入批量多选菜单`);
    assert.match(src, /\.toggleAt\(\s*e\.currentTarget,/, `${label} 的 ▾ 按钮没有打开菜单`);
    assert.match(src, new RegExp(nodeRef.replace(".", "\\.")), `${label} 没有渲染菜单节点`);
  }
  // 探索页结果区：单条仍走单选菜单（与行内评估同路），多条才用批量菜单。
  const list = flat(read("components/explore/results-list.tsx"));
  assert.match(list, /const singleMenu = useEvalEngineMenu\(\)/, "单条选择必须保留单选菜单");
  assert.match(list, /const batchMenu = useEvalEngineMenu\("evaluate"\)/, "多条选择用批量菜单");
  // 托盘只是把选择交给上层派发；真正带进 startJob 的覆盖值落在收件箱分诊组件里。
  const tray = flat(read("components/inbox/shortlist-tray.tsx"));
  assert.match(tray, /onScore\(choice\)/, "收件箱托盘必须把选定的工具交给 onScore");
  const inbox = flat(read("components/inbox/inbox-triage.tsx"));
  assert.match(
    inbox,
    /const scoreShortlist = \(choice: EvalEngineChoice \| EvalEnginePick\[\] = null\) => \{/,
    "收件箱候选池评分必须接收单选或多选工具",
  );
  assert.match(inbox, /Array\.isArray\(choice\) \? \{ engines: choice \} : \(choice \?\? \{\}\)/, "收件箱候选池评分必须把工具选择透传给 startJob");
});

test("单选菜单：选工具后可展开模型与 CodeBuddy 账号下拉，底部按钮派发并记住本次选择", () => {
  const src = flat(MENU);
  assert.match(src, /export function useEvalEngineMenu\(kind\?: "single"\)/);
  assert.match(src, /role="menuitemradio"/, "单选工具项必须是单选态");
  assert.match(src, /buildSingleEnginePick\(\{/, "单选派发走 buildSingleEnginePick");
  assert.match(src, /eval-single-model-\$\{cli\.id\}/, "单选菜单必须有逐工具模型下拉");
  assert.match(src, /eval-single-account-\$\{cli\.id\}/, "CodeBuddy 单选菜单必须有账号下拉");
  assert.match(src, /resolveRememberedModel\(/, "未手动改动时带出记住的模型");
  assert.match(src, /resolveRememberedAccount\(/, "CodeBuddy 带出记住的账号");
  assert.match(src, /t\("jobs\.evalMenuRemembered"\)/, "记住的工具行要标出上次选择");
  assert.match(src, /t\("jobs\.evalMenuApplySingleModel"/, "底部按钮显示工具与模型");
  assert.match(src, /JSON\.stringify\(\{ evalMemory: patch \}\)/, "派发时把本次选择写回服务端记忆");
  assert.match(src, /fetch\("\/api\/config", \{ cache: "no-store" \}\)/, "打开菜单时读取共用记忆");
  assert.match(src, /memoryPatchFromPicks\(picks\)/, "批量菜单派发时记住各工具模型与账号");
});

test("工具顺序清洗：去空、去重、保序", () => {
  assert.deepEqual(sanitizeToolOrder(["codearts", " qwenwork ", "codearts", "", 42, null]), [
    "codearts",
    "qwenwork",
  ]);
  assert.deepEqual(sanitizeToolOrder("not-an-array"), []);
  assert.deepEqual(sanitizeToolOrder(undefined), []);
});

test("按自定义顺序排已安装工具，未列出的新装工具按检测顺序排末尾", () => {
  const clis = [
    { id: "claude", installed: true },
    { id: "codex", installed: false },
    { id: "codebuddy", installed: true },
    { id: "codearts", installed: true },
    { id: "qwenwork", installed: true },
  ];
  assert.deepEqual(
    orderInstalledTools(clis, ["codearts", "qwenwork"]).map((c) => c.id),
    ["codearts", "qwenwork", "claude", "codebuddy"],
    "顺序表命中的排前面，未列出的按检测顺序跟在后面，未安装的不出现",
  );
  assert.deepEqual(
    orderInstalledTools(clis, []).map((c) => c.id),
    ["claude", "codebuddy", "codearts", "qwenwork"],
    "没配顺序时保持检测顺序",
  );
  assert.deepEqual(
    sortToolsByOrder([{ id: "a" }, { id: "b" }], ["b"]).map((c) => c.id),
    ["b", "a"],
  );
});

test("菜单行：没配顺序时当前设置置顶；配了顺序后整表按顺序排，当前只打标", () => {
  const clis = [
    { id: "claude", installed: true },
    { id: "codebuddy", installed: true },
    { id: "codearts", installed: true },
  ];
  const legacy = evalMenuRows(clis, "codebuddy", []);
  assert.deepEqual(
    legacy.map((r) => [r.cli.id, r.isCurrent]),
    [
      ["codebuddy", true],
      ["claude", false],
      ["codearts", false],
    ],
  );
  const ordered = evalMenuRows(clis, "codebuddy", ["codearts", "claude", "codebuddy"]);
  assert.deepEqual(
    ordered.map((r) => [r.cli.id, r.isCurrent]),
    [
      ["codearts", false],
      ["claude", false],
      ["codebuddy", true],
    ],
    "当前设置在自定义顺序里不再强制置顶，但 isCurrent 标记保留",
  );
});

test("批量派发：勾选工具按自定义顺序出列（决定轮流分配顺序）", () => {
  const clis = [
    { id: "claude", installed: true, usable: true },
    { id: "codebuddy", installed: true, usable: true },
    { id: "codearts", installed: true, usable: true },
  ];
  const split = splitInstalledTools(clis, "codebuddy");
  const checked = new Set(["codebuddy", "claude", "codearts"]);
  const legacy = buildBatchEnginePicks(split, checked, {}, "", {});
  assert.deepEqual(
    legacy.map((p) => p.cliId),
    ["codebuddy", "claude", "codearts"],
  );
  const ordered = buildBatchEnginePicks(split, checked, {}, "", {}, ["codearts", "claude", "codebuddy"]);
  assert.deepEqual(
    ordered.map((p) => p.cliId),
    ["codearts", "claude", "codebuddy"],
  );
});

test("拖拽排序：移到目标前后；非法输入返回副本不改原数组", () => {
  const ids = ["a", "b", "c", "d"];
  assert.deepEqual(reorderToolIds(ids, "d", "a", false), ["d", "a", "b", "c"]);
  assert.deepEqual(reorderToolIds(ids, "a", "c", true), ["b", "c", "a", "d"]);
  assert.deepEqual(reorderToolIds(ids, "b", "b", false), ["a", "b", "c", "d"]);
  assert.deepEqual(reorderToolIds(ids, "x", "a", false), ["a", "b", "c", "d"]);
  const copy = reorderToolIds(ids, "d", "a", false);
  assert.deepEqual(ids, ["a", "b", "c", "d"], "不得原地修改入参数组");
  assert.notEqual(copy, ids);
});

test("配置页拖拽顺序：服务端落盘、配置页拖拽、菜单读取同一份", () => {
  const route = read("app/api/config/route.ts");
  const appConfig = read("lib/app-config.ts");
  const form = read("components/config-form.tsx");
  const savedCli = read("lib/saved-cli.ts");
  assert.match(route, /"toolOrder"/, "POST /api/config 白名单必须包含 toolOrder");
  assert.match(route, /sanitizeToolOrder\(rec\.toolOrder\)/, "服务端写入必须走统一清洗");
  assert.match(appConfig, /toolOrder\?: string\[\]/, "AppConfig 类型必须带 toolOrder");
  assert.match(appConfig, /sanitizeToolOrder\(raw\.toolOrder\)/, "读配置时也必须清洗");
  assert.match(savedCli, /export async function readSavedToolOrder/, "配置页要有服务端读取入口");
  assert.match(form, /readSavedToolOrder\(\)\.then\(setToolOrder\)/, "配置页挂载时读取已保存顺序");
  assert.match(form, /draggable/, "排序行必须可拖拽");
  assert.match(form, /setToolOrder\(reorderToolIds\(/, "落点后按拖拽结果写草稿");
  assert.match(form, /touch\("toolOrder"\)/, "改动必须进入底部统一保存计数");
  assert.match(form, /toolOrder \}\)\.then\(/, "统一保存必须把 toolOrder 提交服务端");
  assert.match(MENU, /toolOrder = sanitizeToolOrder\(cfg\?\.toolOrder\)/, "菜单打开时读取同一份顺序");
  assert.match(MENU, /evalMenuRows\(loadState\.clis, loadState\.currentCliId, loadState\.toolOrder\)/, "菜单行按自定义顺序生成");
  const keys = [
    "config.toolOrderTitle",
    "config.toolOrderDesc",
    "config.toolOrderReset",
    "config.toolOrderDirty",
    "config.toolOrderFoot",
    "config.toolOrderGripAria",
    "config.toolOrderCurrentBadge",
  ];
  const configDict = read("lib/i18n/clusters/config.ts");
  const [cfgEn, cfgZh] = configDict.split("export const zh");
  for (const key of keys) {
    assert.ok(cfgEn.includes(`"${key}":`), `英文词典缺 ${key}`);
    assert.ok(cfgZh.includes(`"${key}":`), `中文词典缺 ${key}`);
  }
});

test("菜单文案中英成对", () => {
  const keys = [
    "jobs.evalMenuAria",
    "jobs.evalMenuTitle",
    "jobs.evalMenuToggle",
    "jobs.evalMenuLoading",
    "jobs.evalMenuError",
    "jobs.evalMenuRetry",
    "jobs.evalMenuEmptyTitle",
    "jobs.evalMenuEmptyDesc",
    "jobs.evalMenuEmptyFoot",
    "jobs.evalMenuBadgeCurrent",
    "jobs.evalMenuBadgeUnusable",
    "jobs.evalMenuKeepModel",
    "jobs.evalMenuKeepModelAuto",
    "jobs.evalMenuDefaultModel",
    "jobs.evalMenuUnusableHint",
    "jobs.evalMenuManage",
    "jobs.evalMenuGoConfig",
    "jobs.evalMenuNoCurrent",
    "jobs.evalMenuBatchAria",
    "jobs.evalMenuBatchRetryAria",
    "jobs.evalMenuBatchTitle",
    "jobs.evalMenuBatchRetryTitle",
    "jobs.evalMenuBatchSub",
    "jobs.evalMenuModelLabel",
    "jobs.evalMenuDefaultOpt",
    "jobs.evalMenuAutoModel",
    "jobs.evalMenuNoModels",
    "jobs.evalMenuDistNote",
    "jobs.evalMenuDistSlot",
    "jobs.evalMenuDistSepItems",
    "jobs.evalMenuDistSepLines",
    "jobs.evalMenuApplyNone",
    "jobs.evalMenuApplyOneEvaluate",
    "jobs.evalMenuApplyManyEvaluate",
    "jobs.evalMenuApplyOneRetry",
    "jobs.evalMenuApplyManyRetry",
    "jobs.engineDistTitle",
    "jobs.engineDistTotal",
    "jobs.engineDistItems",
  ];
  for (const key of keys) {
    assert.ok(EN_BLOCK.includes(`"${key}":`), `英文词典缺 ${key}`);
    assert.ok(ZH_BLOCK.includes(`"${key}":`), `中文词典缺 ${key}`);
  }
  // 精简说明性文字后，菜单不再渲染大段注释与底部操作提示。
  const removed = [
    "jobs.evalMenuSingleNote",
    "jobs.evalMenuBatchNote",
    "jobs.evalMenuSubPrefix",
    "jobs.evalMenuSubFallback",
    "jobs.evalMenuBatchSubStrong",
    "jobs.evalMenuSinglePickHint",
    "jobs.evalMenuBatchPickHint",
    "jobs.evalMenuBatchPickHintRetry",
    "jobs.evalMenuDistTitle",
    "jobs.evalMenuDistNone",
    "jobs.evalMenuDistAllOne",
    "jobs.evalMenuDistEven",
    "jobs.evalMenuDistUnit",
    "jobs.evalMenuDistEmpty",
    "jobs.evalMenuNote",
    "jobs.evalMenuPickHint",
  ];
  for (const key of removed) {
    assert.ok(!EN_BLOCK.includes(`"${key}":`), `英文词典仍残留 ${key}`);
    assert.ok(!ZH_BLOCK.includes(`"${key}":`), `中文词典仍残留 ${key}`);
    assert.ok(!MENU.includes(key), `菜单仍引用 ${key}`);
  }
});

test("确认弹窗的「工具与模型分配」框（EngineSplitBox）所用文案仍在两份词典里", () => {
  const SPLIT_BOX = read("components/engine-split-box.tsx");
  const keys = [
    "jobs.engineDistTitle",
    "jobs.engineDistTotal",
    "jobs.engineDistItems",
    "jobs.evalMenuDistNote",
    "jobs.evalMenuDistSlot",
    "jobs.evalMenuDistSepItems",
    "jobs.evalMenuDistSepLines",
  ];
  for (const key of keys) {
    assert.ok(SPLIT_BOX.includes(`"${key}"`), `EngineSplitBox 未使用 ${key}（测试与实现不同步）`);
    assert.ok(EN_BLOCK.includes(`"${key}":`), `英文词典缺 ${key}`);
    assert.ok(ZH_BLOCK.includes(`"${key}":`), `中文词典缺 ${key}`);
  }
});
