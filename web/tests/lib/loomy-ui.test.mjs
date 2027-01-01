// Loomy 接线守卫：密钥库多账号 UI、CLI 引擎账号行、路由同步与 i18n 成对。
//
// TSX/TS 无法被 node --test 直接 import，按仓库约定用源码文本锁接线形状
// （同 quick-vault-ui / engine-config-guard）。
//
// Run: node --test web/tests/lib/loomy-ui.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_LABELS, cliDisplayName } from "../../src/lib/cli-labels.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(WEB, "src", rel), "utf8").replace(/\r\n/g, "\n");
const CARD = read("components/key-vault-card.tsx");
const FORM = read("components/config-form.tsx");
const CLIS = read("lib/clis.ts");
const DICT = read("lib/i18n/clusters/config.ts");
const CFG_ROUTE = read("app/api/quick-config/route.ts");
const EVAL_LIB = read("lib/quick-eval.ts");

const [EN, ZH] = DICT.split("export const zh");

const LOOMY_KEYS = [
  "config.loomyAccountLabel",
  "config.loomyBaseHint",
  "config.loomyCollapseAccount",
  "config.loomyEngineFoot",
  "config.loomyEngineNote",
  "config.loomyExpiredHint",
  "config.loomyFieldNameHint",
  "config.loomyGoAdd",
  "config.loomyLocalLoggedIn",
  "config.loomyLocalNone",
  "config.loomyLocalSignedIn",
  "config.loomyManageAccounts",
  "config.loomyManualAdded",
  "config.loomyMissingOpencodeWhy",
  "config.loomyModelDesc",
  "config.loomyModelHint",
  "config.loomyNamePh",
  "config.loomyNeedAccount",
  "config.loomyNeedsOpencode",
  "config.loomyNoAccount",
  "config.loomyNoAccountMeta",
  "config.loomyNoAccountModelHint",
  "config.loomyRefreshAccount",
  "config.loomyRefreshFailed",
  "config.loomyRefreshingAccount",
  "config.loomyReread",
  "config.loomyRereadDone",
  "config.loomyRereadFailed",
  "config.loomyRunsViaOpencode",
  "config.loomySessionHint",
  "config.loomySessionInvalid",
  "config.loomySessionLabel",
  "config.loomySessionPh",
  "config.loomySourceLocal",
  "config.loomySourceManual",
  "config.loomySwitchAccount",
  "config.loomySwitchFailed",
  "config.loomySwitchFoot",
  "config.modelDefaultLoomy",
];

test("Loomy 文案键中英文成对", () => {
  for (const key of LOOMY_KEYS) {
    assert.ok(EN.includes(`"${key}":`), `缺英文键 ${key}`);
    assert.ok(ZH.includes(`"${key}":`), `缺中文键 ${key}`);
  }
});

test("CLI_LABELS 与 KNOWN 都登记了 Loomy", () => {
  assert.equal(CLI_LABELS.loomy, "Loomy");
  assert.equal(cliDisplayName("loomy"), "Loomy");
  assert.match(CLIS, /id:\s*"loomy",\s*name:\s*cliDisplayName\("loomy"\)/);
  assert.match(CLIS, /loomy:\s*\{\s*flag:\s*"--model",\s*default:\s*""/);
});

test("clis.ts：Loomy 模型目录来自账号、派发前生成运行时并注入 opencode 配置", () => {
  assert.ok(CLIS.includes("loadLoomyModelsFromRoot(careerOpsRoot())"), "检测时必须读取 Loomy 账号的模型目录");
  assert.ok(
    CLIS.includes("prepareLoomyRuntime(careerOpsRoot(), { accountId: opts.accountId })"),
    "派发前必须按本次账号生成 Loomy 的 opencode 配置",
  );
  assert.ok(CLIS.includes('if (id !== "loomy") clearLoomyRuntime();'), "非 Loomy 引擎派发前必须还原 OPENCODE_CONFIG");
  assert.ok(CLIS.includes('if (cliId === "loomy") resetLoomyModelCache();'), "单引擎刷新必须重置 Loomy 模型缓存");
  assert.ok(CLIS.includes("resetLoomyModelCache();\n  }"), "全量重检必须重置 Loomy 模型缓存");
  assert.ok(CLIS.includes("customDirs.opencode"), "Loomy 应复用 OpenCode 指定的安装目录");
});

test("密钥库卡：Loomy 提供商、来源徽标、本机状态条与失效文案已接线", () => {
  assert.ok(CARD.includes('id: "loomy"'), "缺少 Loomy 提供商选项");
  assert.ok(CARD.includes("/api/quick-config?refresh=1"), "缺少「重新读取」入口");
  assert.ok(CARD.includes('"config.loomyLocalLoggedIn"'), "缺少本机已登录状态条");
  assert.ok(CARD.includes('"config.loomyLocalNone"'), "缺少本机未登录状态条");
  assert.ok(CARD.includes('"config.loomySourceLocal"'), "缺少本机来源徽标");
  assert.ok(CARD.includes('"config.loomySourceManual"'), "缺少手动来源徽标");
  assert.ok(CARD.includes('"config.loomySessionLabel"'), "表单未切换为 Loomy 会话字段");
  assert.ok(CARD.includes('"config.loomyExpiredHint"'), "缺少 Loomy 登录失效文案");
  assert.ok(CARD.includes('"config.loomySessionInvalid"'), "缺少非法 session 的回执");
  assert.ok(!CARD.includes("apiKey"), "密钥库卡不应接触 apiKey");
});

test("配置页 CLI 档：Loomy 引擎说明、模型降级态与账号行/切换列表已接线", () => {
  assert.ok(FORM.includes('const isLoomy = cliId === "loomy";'), "缺少 Loomy 引擎判定");
  assert.ok(FORM.includes('"config.loomyRunsViaOpencode"'), "缺少「经本机 OpenCode 运行」路径说明");
  assert.ok(FORM.includes('"config.loomyEngineNote"'), "缺少 Loomy 账号复用说明");
  assert.ok(FORM.includes('"config.modelDefaultLoomy"'), "缺少 Loomy 默认模型选项文案");
  assert.ok(FORM.includes('"config.loomyNeedAccount"'), "缺少无账号时的禁用模型下拉");
  assert.ok(FORM.includes('"config.loomyGoAdd"'), "缺少「去添加 Loomy 账号」降级按钮");
  assert.ok(FORM.includes('"config.loomyAccountLabel"'), "缺少 Loomy 账号行");
  assert.ok(FORM.includes('"config.loomySwitchAccount"'), "缺少切换账号入口");
  assert.ok(FORM.includes('"config.loomyNeedsOpencode"'), "缺少未安装分组的 Loomy 说明");
  assert.ok(FORM.includes("async function activateLoomyAccount("), "缺少切换账号处理函数");
  assert.match(FORM, /action:\s*"activate",\s*id/, "切换账号必须走 /api/quick-config activate");
  assert.ok(FORM.includes("setMode(\"key\")"), "「去添加 Loomy 账号」必须切到密钥档");
});

test("服务端：/api/quick-config 自动同步本机账号，快评识别 100002", () => {
  assert.ok(CFG_ROUTE.includes("vaultSyncLoomy("), "GET 未同步本机 Loomy 账号");
  assert.ok(CFG_ROUTE.includes("loomyLocal:"), "响应未附本机 Loomy 登录态");
  assert.ok(CFG_ROUTE.includes("resetLoomyLocalCache()"), "重新读取未清本机账号缓存");
  assert.ok(CFG_ROUTE.includes("loomySessionInvalid: 400"), "非法 session 未映射 400");
  assert.ok(EVAL_LIB.includes("isLoomyAuthPayload"), "快评未识别 Loomy 业务码 100002");
  assert.ok(EVAL_LIB.includes("defaultModelFor"), "快评未按 provider 取默认模型");
});
