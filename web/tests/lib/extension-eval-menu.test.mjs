// 招聘平台浏览器扩展接入「评估时可选 AI 工具」的回归锚。
//
// 纯逻辑（extension/eval-menu-pure.js）直接单测；扩展脚本接线按源码断言
// （同 card-status-pure / single-eval-pure 的取舍）。
//
// Run:  node --test tests/lib/extension-eval-menu.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const readExt = (name) => readFileSync(join(ROOT, "extension", name), "utf8");
const flat = (s) => s.replace(/\s+/g, " ");

const mod = await import(pathToFileURL(join(ROOT, "extension", "eval-menu-pure.js")).href);
const {
  isSelectableTool,
  splitInstalledTools,
  sanitizeToolOrder,
  sortToolsByOrder,
  orderInstalledTools,
  evalMenuRows,
  cleanMemory,
  resolveDispatchEngine,
  modelSelectChoices,
  effectiveEngineModel,
  resolveRememberedModel,
  resolveRememberedAccount,
  isMultiAccountCli,
  accountMemoryKey,
  buildSingleEnginePick,
  buildBatchEnginePicks,
  distributeCounts,
  engineSlots,
  memoryPatchFromPick,
  memoryPatchFromPicks,
} = mod.default ?? mod;

const PURE = readExt("eval-menu-pure.js");
const BG = readExt("background.js");
const CORE = readExt("core.js");
const ZHAOPIN = readExt("site-zhaopin.js");
const POPUP_HTML = readExt("popup.html");
const POPUP_JS = readExt("popup.js");
const MANIFEST = JSON.parse(readExt("manifest.json"));

const CLI_CURRENT = {
  id: "claude",
  model: { default: "sonnet", options: [{ id: "sonnet", label: "sonnet" }, { id: "opus", label: "Opus" }] },
};
const CLI_OTHER = {
  id: "codex",
  model: { default: "gpt-5", options: [{ id: "gpt-5", label: "gpt-5" }, { id: "o3", label: "o3" }] },
};

test("纯逻辑不依赖 chrome / window / document，可在 service worker 与 node 里加载", () => {
  const code = PURE.replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /\b(chrome|window|document)\b/);
});

test("只列已安装工具，当前设置单独取出；未安装与不可用工具不可点选", () => {
  const clis = [
    { id: "claude", installed: true, usable: true },
    { id: "codex", installed: false },
    { id: "opencode", installed: true, usable: true },
    { id: "qwenwork", installed: true, usable: false },
  ];
  const { current, others } = splitInstalledTools(clis, "claude");
  assert.equal(current?.id, "claude");
  assert.deepEqual(others.map((c) => c.id), ["opencode", "qwenwork"]);
  assert.equal(isSelectableTool({ installed: true, usable: true }), true);
  assert.equal(isSelectableTool({ installed: true, usable: false }), false);
  assert.equal(isSelectableTool({ installed: false }), false);
  assert.equal(isSelectableTool(null), false);
  assert.deepEqual(splitInstalledTools(undefined, "claude"), { current: null, others: [] });
});

test("工具顺序：配置页拖拽顺序决定菜单行与批量派发顺序，当前设置只打标不置顶；未列出的排末尾", () => {
  const clis = [
    { id: "claude", installed: true, usable: true },
    { id: "codebuddy", installed: true, usable: true, model: { default: "m" } },
    { id: "opencode", installed: true, usable: true },
    { id: "qwenwork", installed: true, usable: true, model: { default: "q" } },
    { id: "codex", installed: false },
  ];
  const order = ["codebuddy", "qwenwork", "opencode", "claude"];
  assert.deepEqual(sanitizeToolOrder([" a ", "a", "", 1, "b"]), ["a", "b"]);
  assert.deepEqual(orderInstalledTools(clis, order).map((c) => c.id), ["codebuddy", "qwenwork", "opencode", "claude"]);
  assert.deepEqual(
    sortToolsByOrder(clis.filter((c) => c.installed), ["opencode"]).map((c) => c.id),
    ["opencode", "claude", "codebuddy", "qwenwork"],
    "未列出的工具保持原相对顺序排在末尾",
  );
  // 配了顺序：整表按顺序排，当前工具不再被置顶，但仍带 isCurrent 标记
  assert.deepEqual(
    evalMenuRows(clis, "claude", order).map((r) => [r.cli.id, r.isCurrent]),
    [
      ["codebuddy", false],
      ["qwenwork", false],
      ["opencode", false],
      ["claude", true],
    ],
  );
  // 没配顺序：保持旧行为（当前置顶 + 检测顺序）
  assert.deepEqual(
    evalMenuRows(clis, "claude", []).map((r) => r.cli.id),
    ["claude", "codebuddy", "opencode", "qwenwork"],
  );
  // 当前工具不在已安装列表里：占位保留在最前，不消失
  assert.deepEqual(
    evalMenuRows(clis, "loomy", order).map((r) => [r.cli.id, r.isCurrent]),
    [
      ["loomy", true],
      ["codebuddy", false],
      ["qwenwork", false],
      ["opencode", false],
      ["claude", false],
    ],
  );
  // 批量派发顺序跟随自定义顺序（与勾选先后无关），只看已勾选
  const split = { current: clis[0], others: [clis[1], clis[2], clis[3]] };
  assert.deepEqual(
    buildBatchEnginePicks(split, ["claude", "opencode", "codebuddy"], {}, "", {}, order).map((p) => p.cliId),
    ["codebuddy", "opencode", "claude"],
  );
  assert.deepEqual(
    buildBatchEnginePicks(split, ["claude", "opencode", "codebuddy"], {}, "", {}).map((p) => p.cliId),
    ["claude", "codebuddy", "opencode"],
    "不传顺序时保持旧行为",
  );
});

test("显式换工具时只用该工具选定的模型，绝不继承配置页为当前工具保存的 model；CodeBuddy 透传账号", () => {
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "qwenwork", cfgModel: "qwen-max", cliId: "claude" }),
    { cliId: "claude", model: null },
    "换工具不得带上配置页的旧模型",
  );
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "qwenwork", cfgModel: "qwen-max", cliId: "claude", model: "sonnet" }),
    { cliId: "claude", model: "sonnet" },
  );
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "qwenwork", cfgModel: "qwen-max" }),
    { cliId: "qwenwork", model: "qwen-max" },
    "没选工具就沿用配置页当前设置",
  );
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "qwenwork", cfgModel: "qwen-max", cliId: "qwenwork" }),
    { cliId: "qwenwork", model: "qwen-max" },
    "点回当前设置仍沿用已保存模型",
  );
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "claude", cfgModel: "sonnet", cliId: "codebuddy", model: "hy4.1-pro", accountId: "cb-1" }),
    { cliId: "codebuddy", model: "hy4.1-pro", accountId: "cb-1" },
  );
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "claude", cfgModel: "sonnet", cliId: "codex", accountId: "cb-1" }),
    { cliId: "codex", model: null },
    "accountId 只对多账号引擎有效",
  );
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "claude", cfgModel: "sonnet", cliId: "codearts", accountId: "ca-1" }),
    { cliId: "codearts", model: null, accountId: "ca-1" },
  );
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "claude", cfgModel: "sonnet", cliId: "qwenwork", model: "qwen-max", accountId: "qw-1" }),
    { cliId: "qwenwork", model: "qwen-max", accountId: "qw-1" },
  );
});

test("模型下拉项与上次选择带出：目录里不存在的记住模型回落到默认档", () => {
  assert.deepEqual(modelSelectChoices(CLI_CURRENT, true, "opus"), [
    { id: "opus", labelKind: "keep", model: "opus" },
    { id: "sonnet", labelKind: "option", label: "sonnet" },
  ]);
  assert.deepEqual(modelSelectChoices(CLI_OTHER, false, "sonnet"), [
    { id: "", labelKind: "default", model: "gpt-5" },
    { id: "gpt-5", labelKind: "option", label: "gpt-5" },
    { id: "o3", labelKind: "option", label: "o3" },
  ]);
  assert.equal(effectiveEngineModel(CLI_OTHER, false, "opus", ""), "gpt-5");
  assert.equal(effectiveEngineModel(CLI_CURRENT, true, "opus", ""), "opus");
  assert.equal(resolveRememberedModel(CLI_OTHER, false, "", "o3"), "o3");
  assert.equal(resolveRememberedModel(CLI_OTHER, false, "", "removed"), "");
  assert.equal(resolveRememberedModel(CLI_CURRENT, true, "opus", "sonnet"), "sonnet");
  assert.equal(resolveRememberedModel(CLI_CURRENT, true, "opus", "removed"), "opus");
  assert.equal(resolveRememberedAccount([{ id: "cb-1", hasAuth: true }, { id: "cb-2", hasAuth: false }], "cb-1"), "cb-1");
  assert.equal(resolveRememberedAccount([{ id: "cb-1", hasAuth: true }], "gone"), "");
  assert.equal(resolveRememberedAccount([{ id: "cb-2", hasAuth: false }], "cb-2"), "");
  assert.equal(resolveRememberedAccount([{ id: "ca-2", hasCredentials: false }], "ca-2"), "");
  assert.equal(resolveRememberedAccount([{ id: "ca-1", hasCredentials: true }], "ca-1"), "ca-1");
});

test("单选 / 批量派发组合：当前工具没改模型账号返回 null，换模型换工具带覆盖值；批量按顺序轮流分配", () => {
  assert.equal(
    buildSingleEnginePick({ currentCliId: "claude", currentModel: "opus", selectedCliId: "claude", pickedModel: "opus" }),
    null,
  );
  assert.deepEqual(
    buildSingleEnginePick({ currentCliId: "claude", currentModel: "opus", selectedCliId: "claude", pickedModel: "sonnet" }),
    { cliId: "claude", model: "sonnet" },
  );
  assert.deepEqual(
    buildSingleEnginePick({ currentCliId: "claude", currentModel: "opus", selectedCliId: "codebuddy", pickedModel: "hy4.1-pro", accountId: "cb-1" }),
    { cliId: "codebuddy", model: "hy4.1-pro", accountId: "cb-1" },
  );
  const split = {
    current: { ...CLI_CURRENT, installed: true, usable: true },
    others: [
      { ...CLI_OTHER, installed: true, usable: true },
      { id: "qwenwork", installed: true, usable: false, model: { default: "q" } },
    ],
  };
  assert.deepEqual(buildBatchEnginePicks(split, ["codex", "claude", "qwenwork"], { claude: "sonnet", codex: "o3" }, "opus"), [
    { cliId: "claude", model: "sonnet" },
    { cliId: "codex", model: "o3" },
  ]);
  assert.deepEqual(
    buildSingleEnginePick({ currentCliId: "claude", currentModel: "opus", selectedCliId: "codearts", pickedModel: "", accountId: "ca-1" }),
    { cliId: "codearts", accountId: "ca-1" },
  );
  const multiSplit = {
    current: { id: "qwenwork", installed: true, usable: true, model: { default: "q" } },
    others: [{ id: "codearts", installed: true, usable: true, model: { default: "c" } }],
  };
  assert.deepEqual(
    buildBatchEnginePicks(multiSplit, ["qwenwork", "codearts"], {}, "q", { qwenwork: "qw-2", codearts: "ca-1" }),
    [
      { cliId: "qwenwork", model: "q", accountId: "qw-2" },
      { cliId: "codearts", accountId: "ca-1" },
    ],
  );
  assert.deepEqual(distributeCounts(3, [{ cliId: "a" }, { cliId: "b" }]), [2, 1]);
  assert.deepEqual(engineSlots(3, [{ cliId: "a" }, { cliId: "b" }]), [[1, 3], [2]]);
});

test("记忆补丁与清洗：单选记工具 / 模型 / 账号，批量逐个记模型；空串表示清除", () => {
  assert.deepEqual(memoryPatchFromPick({ cliId: "codebuddy", model: "hy4.1-pro", accountId: "cb-1" }), {
    cliId: "codebuddy",
    models: { codebuddy: "hy4.1-pro" },
    codebuddyAccountId: "cb-1",
  });
  assert.deepEqual(memoryPatchFromPick({ cliId: "loomy" }), {
    cliId: "loomy",
    models: { loomy: "" },
    loomyAccountId: "",
  });
  assert.deepEqual(memoryPatchFromPick({ cliId: "loomy", model: "loomy/Hy4-Flash", accountId: "kmy-1" }), {
    cliId: "loomy",
    models: { loomy: "loomy/Hy4-Flash" },
    loomyAccountId: "kmy-1",
  });
  assert.deepEqual(
    memoryPatchFromPicks([
      { cliId: "loomy", model: "loomy/Hy4-Flash", accountId: "kmy-2" },
      { cliId: "qwenwork", model: "pro", accountId: "qw-1" },
    ]),
    {
      models: { loomy: "loomy/Hy4-Flash", qwenwork: "pro" },
      loomyAccountId: "kmy-2",
      qwenworkAccountId: "qw-1",
    },
  );
  assert.deepEqual(cleanMemory({ models: {}, loomyAccountId: "kmy-1" }), { models: {}, loomyAccountId: "kmy-1" });
  assert.equal(isMultiAccountCli("loomy"), true);
  assert.equal(accountMemoryKey("loomy"), "loomyAccountId");
  assert.deepEqual(
    resolveDispatchEngine({ cfgCliId: "loomy", cfgModel: "loomy/Hy4-Flash", cliId: "loomy", accountId: "kmy-2" }),
    { cliId: "loomy", model: "loomy/Hy4-Flash", accountId: "kmy-2" },
  );
  assert.equal(
    resolveDispatchEngine({ cfgCliId: "claude", cfgModel: "opus", cliId: "loomy", accountId: "kmy-2" }).accountId,
    "kmy-2",
  );
  assert.equal(
    resolveDispatchEngine({ cfgCliId: "loomy", cfgModel: "loomy/Hy4-Flash", accountId: "kmy-2" }).accountId,
    "kmy-2",
    "纯 Loomy 当前工具时账号也要透传",
  );
  assert.deepEqual(memoryPatchFromPicks([{ cliId: "claude", model: "opus" }, { cliId: "codebuddy", model: "hy4.1-pro", accountId: "cb-1" }]), {
    models: { claude: "opus", codebuddy: "hy4.1-pro" },
    codebuddyAccountId: "cb-1",
  });
  assert.deepEqual(cleanMemory({ cliId: " codebuddy ", models: { codebuddy: "hy4.1-pro", bad: "" }, codebuddyAccountId: "cb-1" }), {
    cliId: "codebuddy",
    models: { codebuddy: "hy4.1-pro" },
    codebuddyAccountId: "cb-1",
  });
  assert.deepEqual(memoryPatchFromPick({ cliId: "codearts", model: "", accountId: "ca-1" }), {
    cliId: "codearts",
    models: { codearts: "" },
    codeartsAccountId: "ca-1",
  });
  assert.deepEqual(memoryPatchFromPick({ cliId: "qwenwork", accountId: "" }), {
    cliId: "qwenwork",
    models: { qwenwork: "" },
    qwenworkAccountId: "",
  });
  assert.deepEqual(
    memoryPatchFromPicks([
      { cliId: "qwenwork", accountId: "qw-2" },
      { cliId: "codearts", accountId: "ca-1" },
      { cliId: "codebuddy", accountId: "cb-1" },
    ]),
    {
      models: { qwenwork: "", codearts: "", codebuddy: "" },
      qwenworkAccountId: "qw-2",
      codeartsAccountId: "ca-1",
      codebuddyAccountId: "cb-1",
    },
  );
  assert.deepEqual(
    cleanMemory({
      models: {},
      codebuddyAccountId: "cb-1",
      codeartsAccountId: "ca-1",
      qwenworkAccountId: "qw-1",
    }),
    {
      models: {},
      codebuddyAccountId: "cb-1",
      codeartsAccountId: "ca-1",
      qwenworkAccountId: "qw-1",
    },
  );
  assert.equal(isMultiAccountCli("codearts"), true);
  assert.equal(isMultiAccountCli("qwenwork"), true);
  assert.equal(isMultiAccountCli("loomy"), true);
  assert.equal(isMultiAccountCli("claude"), false);
  assert.equal(accountMemoryKey("qwenwork"), "qwenworkAccountId");
  assert.equal(accountMemoryKey("loomy"), "loomyAccountId");
  assert.equal(accountMemoryKey("claude"), "");
});

test("manifest：四个招聘站点的 content script 都加载 eval-menu-pure.js", () => {
  const entries = (MANIFEST.content_scripts ?? []).filter((e) =>
    (e.js ?? []).includes("eval-menu-pure.js"),
  );
  assert.ok(entries.length >= 4, "四个招聘站点都要加载纯逻辑模块");
});

test("background：工具数据带账号与记忆；单次 / 批量派发透传模型与账号，并提供记忆写入消息", () => {
  const bg = flat(BG);
  assert.match(bg, /importScripts\("eval-menu-pure\.js"\)/);
  assert.match(bg, /case "get-eval-tools":/);
  assert.match(bg, /\/api\/codebuddy-accounts/);
  assert.match(bg, /\/api\/codearts-accounts/);
  assert.match(bg, /\/api\/qwenwork-accounts/);
  assert.match(bg, /\/api\/loomy-accounts/);
  assert.match(bg, /loomy: engineAccountOf\(lmAccRes, lmAccData, ""\)/);
  assert.match(bg, /engineAccounts: \{/);
  assert.match(bg, /evalMemory: EVAL_MENU\.cleanMemory\(cfg && cfg\.evalMemory\)/);
  assert.match(bg, /toolOrder: EVAL_MENU\.sanitizeToolOrder\(cfg && cfg\.toolOrder\)/, "后台要把配置页的工具顺序带给菜单");
  assert.match(bg, /case "remember-eval-memory":/);
  assert.match(bg, /case "open-config":/);
  assert.match(bg, /accountId: msg\.accountId/);
  assert.match(bg, /runSingleViaApi\(\{ base, url, cliId, model, accountId,/);
  assert.match(bg, /accountId: accountId \|\| undefined/);
  assert.match(bg, /runBatch\(msg\.urls, msg\.cliId, msg\.model, \{ engines: msg\.engines, accountId: msg\.accountId,? \}\)/);
  assert.match(bg, /body = \{ urls, engines \}/, "弹窗批量菜单的多工具列表直接送 batch-evaluate");
});

test("core.js：列表卡 / 聊天条 / 消息列表 / 详情浮窗都接入单选菜单，全部评估接入批量菜单，BOSS 三角避让", () => {
  const core = flat(CORE);
  assert.match(core, /let EVAL_MENU = null;/);
  assert.match(core, /EVAL_MENU = \(typeof window !== "undefined" && window\.__careerOpsEvalMenuPure\) \|\| null;/);
  assert.match(core, /function openEvalMenu\(anchor, onPick, opts\)/);
  assert.match(core, /function ensureEvalSplit\(ops, action, onMain, onMenu\)/);
  assert.match(core, /attachShadow\(\{ mode: "open" \}\)/);
  assert.match(core, /type: "get-eval-tools"/);
  assert.match(core, /function evalChoiceFields\(choice\)/);
  assert.match(core, /out\.model = choice\.model/);
  assert.match(core, /out\.accountId = choice\.accountId/);
  assert.match(core, /msg\.accountId = extra\.accountId/);
  assert.match(core, /DETAIL_EVAL_TOGGLE_ID = "career-ext-eval-menu-btn"/);
  assert.match(core, /career-eval-split/);
  assert.match(core, /toggle\.dataset\.careerAction = `\$\{action\}-menu`/);
  assert.match(core, /onMsgRowEval\(null, action\.dataset\.careerMsgKey, btnEl, choice\)/);
  // 菜单行顺序：配置页拖拽顺序（EVAL_MENU.evalMenuRows），批量派发也带上 toolOrder
  assert.match(core, /evalMenuRows\(data\.clis, cur\.cliId, data\.toolOrder\)/);
  assert.match(core, /buildBatchEnginePicks\(\s*split,\s*evalMenuChecked,\s*effectiveModels,\s*cur\.model,\s*effectiveAccounts,\s*data\.toolOrder,\s*\)/);
  // 单选菜单：模型下拉、账号下拉、上次选择记忆与底部派发按钮
  assert.match(core, /function renderEvalSingleMenu\(menu, data, memory\)/);
  assert.match(core, /evalMenuModelRow\(cli, isCurrent, cur\.model, memory\)/);
  assert.match(core, /evalMenuAccountRow\(cli, data, memory\)/);
  assert.match(core, /function evalMenuEngineAccounts\(data, cliId\)/);
  assert.match(core, /data\.engineAccounts/);
  assert.match(core, /本机环境变量/);
  assert.match(core, /function renderEvalBatchMenu\(menu, data, memory\)/);
  assert.match(core, /memoryPatchFromPick/);
  assert.match(core, /remember-eval-memory/);
  // 页内与弹窗菜单：Loomy 账号行，底部按钮文案统一为「确认」
  assert.doesNotMatch(core, /applybtn", "确定"/, "页内菜单底部按钮应为「确认」");

  const popup = readExt("popup.js");
  assert.match(popup, /cliId === "codearts" \|\| cliId === "qwenwork" \|\| cliId === "loomy"/, "弹窗菜单同样支持 Loomy 账号");
  assert.match(popup, /a\.accountLabel \? `\$\{base\} · \$\{a\.accountLabel\}` : base/);
  assert.match(core, /cliId === "codearts" \|\| cliId === "qwenwork" \|\| cliId === "loomy"/, "页内菜单支持 Loomy 账号行");
  assert.match(core, /account\.accountLabel \? `\$\{base\} · \$\{account\.accountLabel\}` : base/, "Loomy 账号文案为 名称 · 打码手机号");
  assert.doesNotMatch(popup, /"确定"\)/, "弹窗菜单底部按钮应为「确认」");
  // 全部评估：主按钮 + ▾ 批量菜单
  assert.match(core, /career-bulk-arrow/);
  assert.match(core, /openEvalMenu\(arrow, \(picks\) => onMsgBulkEval\(null, picks\), \{\s*mode: "batch",\s*total: msgBulkPendingCount,\s*\}\)/);
  assert.match(core, /const pick = engines\.length \? engines\[idx % engines\.length\] : null;/);
  // BOSS 原生三点避让
  assert.match(core, /host\.querySelector\("\.user-operation"\)/);
  assert.match(core, /reserve-right\{margin-right:22px;\}/);
});

test("智联右栏：评估本职位 / 快评按钮已下线，ensureRightPaneButton 只做旧按钮清理", () => {
  const z = flat(ZHAOPIN);
  // 旧按钮 id（含分段容器 / ▾ 菜单）保留用于清理升级前残留在 DOM 的按钮。
  assert.match(z, /LIST_EVAL_BTN_ID = "career-ext-list-eval-btn"/);
  assert.match(z, /LIST_QUICK_BTN_ID = "career-ext-list-quick-btn"/);
  assert.match(z, /LIST_EVAL_TOGGLE_ID = "career-ext-list-eval-menu-btn"/);
  assert.match(z, /LIST_EVAL_SPLIT_ID = "career-ext-list-eval-split"/);
  // 不再注入按钮：无创建按钮 / 无右栏评估派发 / 无分段菜单接线。
  assert.doesNotMatch(z, /C\.makeButton\(/);
  assert.doesNotMatch(z, /runPaneEval/);
  assert.doesNotMatch(z, /PANE_EVAL_BTN_CSS/);
  assert.doesNotMatch(z, /openEvalMenu\(toggle/);
  assert.match(z, /function ensureRightPaneButton\(\) \{ .*?\.remove\(\); .*? \} \}/);
});

test("popup：评估选中职位改为批量菜单（多选工具 + 模型 + 账号）并携带 engines", () => {
  const html = flat(POPUP_HTML);
  assert.match(html, /id="evaluateMenuBtn"/);
  assert.match(html, /id="evalMenu"/);
  assert.match(html, /<script src="eval-menu-pure\.js"><\/script>/);
  const js = flat(POPUP_JS);
  assert.match(js, /function openMenu\(\)/);
  assert.match(js, /function startBatch\(urls, choice\)/);
  assert.match(js, /payload\.engines = choice/);
  assert.match(js, /evalMenuRows\(data\.clis, cur\.cliId, data\.toolOrder\)/);
  assert.match(js, /buildBatchEnginePicks\(split, menuChecked, effectiveModels, cur\.model, effectiveAccounts, data\.toolOrder\)/);
  assert.match(js, /memoryPatchFromPicks\(picks\)/);
  assert.match(js, /data\.engineAccounts/);
  assert.match(js, /isMultiAccountCli/);
  assert.match(js, /msg\("get-eval-tools"\)/);
  assert.match(js, /evaluating = false;/);
});
