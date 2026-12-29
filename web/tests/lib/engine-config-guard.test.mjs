// ADR-0073 的接线守卫：引擎配置的写入边界与跨引擎脏模型守卫。
//
// 与 model-ownership.test.mjs 的分工：那一份钉判定规则本身（纯函数），这一份钉
// 「规则确实被调用在唯一那几个位置上」。config-form.tsx / clis.ts / route.ts 都是
// TS/TSX，`node --test` 导不进来，所以按源码断言 —— 与 clis-coverage.test.mjs、
// unknown-employer-policy.test.mjs 同一套刻意取舍。
//
// 断言只取代码片段（slice + 精确串），不拿注释当证据，也不写会随中文注释漂移的正则。
//
// Run:  node --test web/tests/lib/engine-config-guard.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// 换行统一成 \n：这些断言靠多行片段定位，CRLF 检出不能让它们变成假阳。
const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const FORM = read(join(WEB, "src", "components", "config-form.tsx"));
const SAVED = read(join(WEB, "src", "lib", "saved-cli.ts"));
const CLIS = read(join(WEB, "src", "lib", "clis.ts"));
const DICT = read(join(WEB, "src", "lib", "i18n", "clusters", "config.ts"));
const RUN_ROUTE = read(join(WEB, "src", "app", "api", "run", "route.ts"));
const BATCH_EVAL = read(join(WEB, "src", "app", "api", "batch-evaluate", "route.ts"));
const BATCH_CHECKUP = read(join(WEB, "src", "app", "api", "batch-checkup", "route.ts"));
const CONFIG_ROUTE = read(join(WEB, "src", "app", "api", "config", "route.ts"));
const JOB_STORE = read(join(WEB, "src", "components", "jobs", "job-store.tsx"));
const APPLY = read(join(WEB, "src", "components", "apply", "apply-provider.tsx"));
const CV_INGEST = read(join(WEB, "src", "components", "cv", "cv-ingest.tsx"));
const ASSISTANT = read(join(WEB, "src", "components", "assistant-console.tsx"));
const EXPLORE = read(join(WEB, "src", "components", "explore", "explore-provider.tsx"));
const EXPLORER_VIEW = read(join(WEB, "src", "components", "explore", "explorer-view.tsx"));

/** [startIdx, endIdx) 之间的片段；起点找不到就直接失败，绝不静默放行。 */
function slice(src, startNeedle, endNeedle, label) {
  const from = src.indexOf(startNeedle);
  assert.ok(from >= 0, `${label}: 起点 "${startNeedle}" 不见了 —— 源码形状变了，守卫需要跟着重写`);
  const to = src.indexOf(endNeedle, from);
  assert.ok(to >= 0, `${label}: 终点 "${endNeedle}" 不见了`);
  return src.slice(from, to);
}

// ── 决议 2：打开配置页不再改写服务端引擎 ──────────────────────────────────────

test("config page never persists the CLI on load", () => {
  // Given: 那次事故的产地就是「一次页面打开 = 一次 POST cliId」
  // Then: 配置页里连这个写通道都不再引用（注释也不留，防止后来者顺手接回去）
  assert.ok(!FORM.includes("persistCliId"), "config-form.tsx 仍引用 persistCliId —— 打开页面就会改写服务端镜像");
  assert.ok(
    FORM.includes('setCliId((prev) => prev || pickDefaultInstalled(list) || "");'),
    "applyClis 不再走「只高亮不落盘」的显示路径",
  );
  assert.ok(FORM.includes("if (!readSavedCliId()) setEngineUnsaved(true);"), "空配置时没有落下「未保存」标记");
});

test("the unsaved-engine notice is wired and translated in both languages", () => {
  assert.ok(FORM.includes('t("config.engineUnsavedHint")'), "引擎卡上没有「未保存」提示的调用点");
  const zhBlock = slice(DICT, "export const zh", "};", "i18n zh");
  assert.ok(DICT.includes('"config.engineUnsavedHint"'), "缺 config.engineUnsavedHint 英文键");
  assert.ok(zhBlock.includes('"config.engineUnsavedHint"'), "缺 config.engineUnsavedHint 中文键");
});

test("an unsaved browser still gets the engine header, but under the honest label", () => {
  // Given: 回执头带着「重新检测」入口 —— 把它整块遮住就是一个找不到刷新按钮的新浏览器
  // Then: 未保存时头仍在，但标签换成「本机默认（未保存）」，不谎称「当前使用」
  assert.ok(
    FORM.includes("const headerCli = currentCli ?? (engineUnsaved ? selectedCli : null);"),
    "引擎头不再为未保存的浏览器兜住「重新检测」入口",
  );
  assert.ok(
    FORM.includes('t(headerUnsaved ? "config.defaultTool" : "config.currentTool")'),
    "未保存时头部标签又在说「当前使用」",
  );
  const zhBlock = slice(DICT, "export const zh", "};", "i18n zh");
  assert.ok(DICT.includes('"config.defaultTool"'), "缺 config.defaultTool 英文键");
  assert.ok(zhBlock.includes('"config.defaultTool"'), "缺 config.defaultTool 中文键");
});

test('"current tool" readout follows the saved pick only', () => {
  // Given: 未保存时下拉里是本机默认 —— 把它点亮就是「没人改过但引擎变了」的界面表现
  assert.ok(
    FORM.includes("const currentCli = savedCliId ? (clis?.find((c) => c.id === savedCliId) ?? null) : null;"),
    "「当前使用」又回退到未保存的默认值了",
  );
});

// ── 决议 1：mode 的唯一真值源是主配置 ────────────────────────────────────────

test("mode restores from the main store, never from the quick-eval store", () => {
  assert.ok(
    FORM.includes('if (v.mode === "cli" || v.mode === "key") setMode(v.mode as Mode);'),
    "主配置不再恢复 mode（或档位集合变了）",
  );
  assert.ok(!FORM.includes("setMode(q."), "快评存储里的 mode 又回来覆盖主配置了 —— 每次打开都会落在快评上");
});

test("key-mode save writes only tier + UI drafts; the vault owns quick-eval fields (ADR-0083)", () => {
  const keyBranch = slice(FORM, 'if (mode === "key") {', "return; //", "save() key 分支");
  // 快评字段的真相源已迁到服务端密钥库（data/quick-eval.json v2）：
  // 旧的 career-ops:quickeval 镜像与「单密钥整体覆盖」PUT 都不得还魂。
  assert.ok(!keyBranch.includes("QUICK_STORAGE_KEY"), "快评 localStorage 镜像已退役，别再写回去");
  assert.ok(!keyBranch.includes("quick-config"), "save() 不再整体覆盖单密钥——写路径归密钥库卡");
  // 写入通道收归共享的合并写入（writeConfigSnapshot → career-ops:config）：档位仍必须
  // 出现在这份快照里，否则下次打开又回到默认档位。
  assert.ok(keyBranch.includes("writeConfigSnapshot({") && keyBranch.includes("\n        mode,"), "key 分支没把档位写进主配置");
});

test("配置页的整包写入只走 writeConfigSnapshot，不得自己重建对象", () => {
  // Given: career-ops:config 上住着多个模块的字段（scanMaxBySource/scanSource/applyBehavior…）
  // 白名单重建对象会静默抹掉别人的字段（「每站采集上限改了又回落默认」就是这么来的）
  // Then: 整包写入只有 writeConfigSnapshot 一个入口，它 spread 合并而非重建
  assert.ok(
    !/localStorage\.setItem\(\s*STORAGE_KEY/.test(FORM),
    "save() 又绕过 writeConfigSnapshot 直接整包写 career-ops:config —— 别的模块的字段会被抹掉",
  );
});

// ── 决议 3：写 cliId 的两条路径都带模型校正 ──────────────────────────────────

test("both cliId write paths reconcile the model against the engine catalogues", () => {
  assert.ok(FORM.includes("reconcileEnginePick({"), "配置页保存前不再校正模型");
  assert.ok(SAVED.includes("reconcileEnginePick({"), "引擎落盘路径不再校正模型");
  const persist = slice(SAVED, "export function persistCliId(", "function readSavedModelCliId", "persistCliId");
  // 无论是否判定为脏组合，cliId 与 model 必须成对提交：半份 {cliId} 会让服务端
  // 保留上一个引擎的模型（claude + deepseek-v4.1-flash 就是这么来的）。
  assert.ok(persist.includes("pushServerConfig({ cliId, model: picked.model })"), "引擎写入仍会只 POST cliId，留下旧引擎模型");
  // 保存后下拉的在途值必须跟着持久化结果走，否则界面会同时给出两个矛盾的模型
  // （真机验收抓到的：下拉还写着 hy3，「当前使用的模型」已是引擎默认）
  assert.ok(FORM.includes("setModel(nextModel);"), "save() 没把清洗结果写回模型下拉");
  assert.ok(FORM.includes("setModelCliId(picked.modelCliId);"), "save() 没同步 modelCliId 状态");
});

// ── 2026-12 根治：服务端镜像优先，空本地配置不得覆盖已配置的服务端 ─────────────

test("config page reconciles the displayed engine with the server mirror on load", () => {
  // 2026-12-24 事故：服务端被兜底写改成 claude，页面仍显示本地 codebuddy，
  // 扩展按服务端跑了 8 次 claude。页面必须以服务端为准并回写本地镜像。
  assert.ok(FORM.includes("readServerEngineConfig().then((server) => {"), "配置页加载时没有回读服务端引擎");
  assert.ok(FORM.includes("preferServerEngine({"), "配置页没有用共享优先级挑引擎");
  assert.ok(FORM.includes("mirrorServerEngine(chosen)"), "配置页没有把服务端引擎镜像回本地");
  assert.ok(FORM.includes('if (chosen.from !== "server") return;'), "配置页把本地值当成了服务端真值");
});

test("dispatch resolves the engine server-first and never overwrites a configured server", () => {
  const from = SAVED.indexOf("export async function resolveEngineConfig(");
  assert.ok(from >= 0, "resolveEngineConfig 不见了");
  const resolve = SAVED.slice(from);
  assert.ok(resolve.includes("preferServerEngine({ server, local })"), "派发解析不读服务端镜像");
  assert.ok(resolve.includes('if (chosen.from === "server")'), "派发解析没有让服务端优先");
  assert.ok(resolve.includes('if (!server.reachable) {'), "服务端不可达时没有阻断写入");
  assert.ok(
    resolve.includes("// 服务端可达但没有 cliId：fresh 初始化。"),
    "只有服务端未配置时才允许初始化写入",
  );
  assert.ok(SAVED.includes("export function mirrorServerEngine("), "缺少服务端引擎镜像回写");
  assert.ok(!SAVED.includes("if (picked.dropped) patch.model"), "旧的半份 patch 写路径又回来了");
  assert.ok(!SAVED.includes("export async function resolveCliId("), "旧 resolveCliId 兜底写路径还在");
});

test("every client dispatch reads the engine through the shared server-first resolver", () => {
  const files = [
    ["job-store", JOB_STORE],
    ["apply-provider", APPLY],
    ["cv-ingest", CV_INGEST],
    ["assistant-console", ASSISTANT],
    ["explore-provider", EXPLORE],
    ["explorer-view", EXPLORER_VIEW],
  ];
  for (const [label, src] of files) {
    assert.ok(src.includes('from "@/lib/saved-cli"'), `${label} 没走 saved-cli 的共享引擎解析`);
    assert.ok(src.includes("resolveEngineConfig"), `${label} 没有调用 resolveEngineConfig`);
    assert.ok(
      !/localStorage\.getItem\([^)]*career-ops:config[^)]*\)[^\n]*\.cliId/.test(src),
      `${label} 仍在直接读 localStorage 的 cliId 派发`,
    );
  }
  assert.ok(JOB_STORE.includes("const engine = await resolveEngineConfig();"), "job-store 派发引擎解析没换");
  assert.ok(!JOB_STORE.includes("readSavedCliId"), "job-store 仍直接读本地 cliId");
});

test("/api/config reconciles model against cliId on write, whoever the client is", () => {
  assert.ok(CONFIG_ROUTE.includes('import { dropCrossEngineModel } from "@/lib/clis";'), "配置路由没有引跨引擎守卫");
  assert.ok(CONFIG_ROUTE.includes("dropCrossEngineModel(next.cliId, next.model)"), "配置路由写入前没有清洗脏模型");
  assert.ok(CONFIG_ROUTE.includes("else delete next.model;"), "脏模型没有被删除");
});

// ── 决议 4：三条派发路由在拼 argv 前清洗模型 ─────────────────────────────────

test("every dispatch route drops a cross-engine model before building argv", () => {
  assert.ok(RUN_ROUTE.includes("dropCrossEngineModel(cliId,"), "/api/run 少了跨引擎脏模型守卫");
  // 单任务：账本与池快照读的都是清洗后的值，不谎报一个从未生效的模型（ADR-0043）
  assert.ok(RUN_ROUTE.includes("model: knownModel || undefined,"), "run 账本又记起了原始请求值");
  assert.ok(RUN_ROUTE.includes("model: knownModel,"), "runPipeline / 并发池没拿到清洗后的模型");
  // 批量：多工具时按每个工具清洗它自己的模型（不能拿一个 model 变量套给所有 worker）；
  // 原始请求只经 readRequestedEngines 读入，并在 resolve 循环里立刻过守卫，下游只见清洗后的值。
  for (const [label, src] of [["/api/batch-evaluate", BATCH_EVAL], ["/api/batch-checkup", BATCH_CHECKUP]]) {
    assert.ok(src.includes("const requestedEngines = readRequestedEngines(body);"), `${label} 没有走共享的请求解析`);
    assert.ok(
      src.includes('model: dropCrossEngineModel(pick.cliId, pick.model || ""),'),
      `${label} 的逐工具清洗点变了`,
    );
    // 未清洗的 pick.model 只允许出现一次（守卫输入）；下游不得再读它。
    assert.equal(
      (src.match(/\bpick\.model\b/g) ?? []).length,
      1,
      `${label} 里未清洗的原始模型被第三处读了 —— 它只能当守卫的输入`,
    );
    assert.ok(
      src.includes("resolvedEngines.push({") && src.includes("const engine = engineForIndex("),
      `${label} 必须按项取用已清洗的引擎`,
    );
  }
});

test("the guard reads the static catalogue and never spawns a detection sweep", () => {
  const fn = slice(CLIS, "export function dropCrossEngineModel(", "// `name` comes from cli-labels.mjs", "dropCrossEngineModel");
  assert.ok(fn.includes("dropForeignModel(catalog, cliId, model)"), "守卫不再走共享判定函数（两份规则会漂）");
  assert.ok(!fn.includes("detectClis"), "派发守卫动起了真检测 —— 那会为一次判定 spawn 探针");
});

test("the real incident shape: hy3 belongs to codebuddy, not to claude", () => {
  // 静态表就是守卫的证据来源，这两条断言是它「认得」那次事故的最低保证
  const claudeEntry = slice(CLIS, 'const MODELS: Record<string, ModelMeta> = {\n  claude: {', "  codex: {", "MODELS.claude");
  const codebuddyEntry = slice(CLIS, "  codebuddy: {", "\n};", "MODELS.codebuddy");
  assert.ok(!claudeEntry.includes('"hy3"'), "claude 的目录里出现了 hy3 —— 守卫的判定前提塌了");
  assert.ok(codebuddyEntry.includes('{ id: "hy3"'), "codebuddy 的目录里没有 hy3 —— 守卫的判定前提塌了");
});
