// 招聘平台浏览器扩展接入「评估时可选 AI 工具」的回归锚（二期）。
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
const { isSelectableTool, splitInstalledTools, resolveDispatchEngine } = mod.default ?? mod;

const PURE = readExt("eval-menu-pure.js");
const BG = readExt("background.js");
const CORE = readExt("core.js");
const POPUP_HTML = readExt("popup.html");
const POPUP_JS = readExt("popup.js");
const MANIFEST = JSON.parse(readExt("manifest.json"));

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

test("显式换工具时只用该工具默认模型，绝不继承配置页为当前工具保存的 model", () => {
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
});

test("manifest：四个招聘站点的 content script 都加载 eval-menu-pure.js", () => {
  const entries = (MANIFEST.content_scripts ?? []).filter((e) =>
    (e.js ?? []).includes("eval-menu-pure.js"),
  );
  assert.ok(entries.length >= 4, "四个招聘站点都要加载纯逻辑模块");
});

test("background：单次评估与批量评估都经 resolveDispatchEngine 解析引擎，并提供工具列表与打开配置页消息", () => {
  const bg = flat(BG);
  assert.match(bg, /importScripts\("eval-menu-pure\.js"\)/);
  assert.match(bg, /case "get-eval-tools":/);
  assert.match(bg, /case "open-config":/);
  const resolves = bg.match(/resolveDispatchEngine\(\{/g) ?? [];
  assert.equal(resolves.length, 2, "single-evaluate 与 runBatch 两处派发都要解析");
  assert.match(bg, /runBatch\(msg\.urls, msg\.cliId, msg\.model\)/);
});

test("core.js：列表卡 / 聊天条 / 消息列表 / 详情浮窗都接入分段按钮与 Shadow DOM 菜单", () => {
  const core = flat(CORE);
  assert.match(core, /let EVAL_MENU = null;/);
  assert.match(core, /EVAL_MENU = \(typeof window !== "undefined" && window\.__careerOpsEvalMenuPure\) \|\| null;/);
  assert.match(core, /function openEvalMenu\(anchor, onPick\)/);
  assert.match(core, /function ensureEvalSplit\(ops, action, onMain, onMenu\)/);
  assert.match(core, /attachShadow\(\{ mode: "open" \}\)/);
  assert.match(core, /type: "get-eval-tools"/);
  assert.match(core, /msg\.cliId = extra\.cliId/);
  assert.match(core, /msg\.model = extra\.model/);
  assert.match(core, /DETAIL_EVAL_TOGGLE_ID = "career-ext-eval-menu-btn"/);
  assert.match(core, /career-eval-split/);
  assert.match(core, /toggle\.dataset\.careerAction = `\$\{action\}-menu`/);
  assert.match(core, /onMsgRowEval\(null, action\.dataset\.careerMsgKey, btnEl, choice\)/);
});

test("popup：评估按钮旁 ▾ 打开同一张工具菜单，点选后按所选工具开始批量评估", () => {
  const html = flat(POPUP_HTML);
  assert.match(html, /id="evaluateMenuBtn"/);
  assert.match(html, /id="evalMenu"/);
  assert.match(html, /<script src="eval-menu-pure\.js"><\/script>/);
  const js = flat(POPUP_JS);
  assert.match(js, /function openMenu\(\)/);
  assert.match(js, /function startBatch\(urls, choice\)/);
  assert.match(js, /if \(choice && choice\.cliId\) payload\.cliId = choice\.cliId;/);
  assert.match(js, /evaluateMenuBtn\.addEventListener\("click"/);
  assert.match(js, /msg\("get-eval-tools"\)/);
  assert.match(js, /evaluating = false;/);
});
