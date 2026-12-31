// qwenwork.test.mjs — 千问办公引擎的纯逻辑守卫（发现布局 + 目录解析 + node 脚本判定）。
//
// 不覆盖需要真实账号/DPAPI/网关的部分（那依赖本机安装与登录态，无法在 CI 复现）；
// 这里锁的是「能被确定性验证」的那些决策：安装根 → cli.js 的发现、chat-modes
// 目录如何过滤成下拉项、以及 .js 入口能否被认作 node 脚本（Windows spawn 的前提）。

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseChatModesCatalog, qwenworkRuntimeDirs, qwenworkCliPath } from "../../src/lib/qwenwork-local.mjs";
import { fileURLToPath } from "node:url";
import { isNodeScript, spawnHeadlessCli } from "../../src/lib/spawn-cli.mjs";
import { __setQwenworkPreparedForTest, isQwenworkCli, qwenworkSpawnEnv } from "../../src/lib/qwenwork-runtime.mjs";

// --- parseChatModesCatalog ---------------------------------------------------

const OPENAI = "openai/chat-completions";
const ANTHROPIC = "anthropic/messages";

function mode(key, extra = {}) {
  return { key, format: OPENAI, enable: true, is_default: false, i18n: { display_name: { zh: key } }, ...extra };
}

test("parseChatModesCatalog: 只保留 openai 兼容模型，默认取 is_default", () => {
  const payload = {
    catalog: [
      mode("flash", { is_default: true, i18n: { display_name: { zh: "标准", en: "Standard" } } }),
      mode("pro", { i18n: { display_name: { zh: "高级", en: "Pro" } } }),
      mode("qwen4-max", { format: ANTHROPIC }), // 非 openai，剔除
      mode("off", { enable: false }), // 已被禁用，剔除
      mode("flash"), // 重复 key，忽略
    ],
  };
  const { options, defaultId } = parseChatModesCatalog(payload);
  assert.deepEqual(options.map((o) => o.id), ["flash", "pro"]);
  assert.equal(defaultId, "flash");
  assert.equal(options[0].label, "标准 (flash)");
  assert.equal(options[1].label, "高级 (pro)");
});

test("parseChatModesCatalog: 无 is_default 时回落到首个可用模型", () => {
  const { options, defaultId } = parseChatModesCatalog({ catalog: [mode("a"), mode("b")] });
  assert.equal(defaultId, "a");
  assert.equal(options.length, 2);
});

test("parseChatModesCatalog: 全是非 openai 模型 → 空列表、无默认", () => {
  const { options, defaultId } = parseChatModesCatalog({
    catalog: [mode("qwen4-max", { format: ANTHROPIC }), mode("x", { format: "anthropic/messages" })],
  });
  assert.deepEqual(options, []);
  assert.equal(defaultId, null);
});

test("parseChatModesCatalog: 各类垃圾输入安全降级为空", () => {
  for (const bad of [null, undefined, {}, { catalog: "nope" }, { catalog: [] }]) {
    const result = parseChatModesCatalog(bad);
    assert.deepEqual(result.options, [], `options for ${JSON.stringify(bad)}`);
    assert.equal(result.defaultId, null);
  }
  // 单条缺字段：无 key / 空 key / 无 format / format 非 openai → 全部剔除
  const mixed = parseChatModesCatalog({
    catalog: [
      { format: OPENAI }, // 缺 key
      { key: "", format: OPENAI }, // 空 key
      { key: "noformat" }, // 缺 format
      { key: "wired", format: "some/other" }, // 非 openai
      mode("good"),
    ],
  });
  assert.deepEqual(mixed.options.map((o) => o.id), ["good"]);
  assert.equal(mixed.defaultId, "good");
});

test("parseChatModesCatalog: 展示名与 key 相同则标签不重复括号", () => {
  const { options } = parseChatModesCatalog({ catalog: [mode("flash", { i18n: { display_name: { zh: "flash" } } })] });
  assert.equal(options[0].label, "flash");
});

// --- 安装布局发现 -----------------------------------------------------------

function makeInstall(root, { version = "2.9.4-26122601", qcVersion = "0.29.8-26121003", manifest = true } = {}) {
  const appDir = path.join(root, version);
  const agentSdk = path.join(appDir, "resources", "agent-sdk");
  const cliDir = path.join(agentSdk, "components", "qwencode", qcVersion, "runtime", "qwen-code");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, "cli.js"), "#!/usr/bin/env node\n", "utf8");
  if (manifest) {
    fs.writeFileSync(
      path.join(agentSdk, "engine-runtime-manifest.json"),
      JSON.stringify({ engines: { qwencode: { version: qcVersion } } }),
      "utf8",
    );
  }
  return { cliDir, agentSdk };
}

test("qwenworkRuntimeDirs: 按 manifest 的 qwencode.version 精确定位 cli.js", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qwenwork-manifest-"));
  const { cliDir } = makeInstall(root);
  const dirs = qwenworkRuntimeDirs(root);
  assert.ok(dirs.includes(cliDir), `expected ${cliDir} in ${JSON.stringify(dirs)}`);
  assert.equal(qwenworkCliPath(root), path.join(cliDir, "cli.js"));
  fs.rmSync(root, { recursive: true, force: true });
});

test("qwenworkRuntimeDirs: manifest 缺失时回退扫 components/qwencode/*", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qwenwork-scan-"));
  const { cliDir } = makeInstall(root, { manifest: false });
  const dirs = qwenworkRuntimeDirs(root);
  assert.ok(dirs.includes(cliDir), `expected scan fallback to find ${cliDir}`);
  fs.rmSync(root, { recursive: true, force: true });
});

test("qwenworkRuntimeDirs: 不存在的根目录返回空数组", () => {
  assert.deepEqual(qwenworkRuntimeDirs(path.join(os.tmpdir(), "qwenwork-does-not-exist-xyz")), []);
  assert.equal(qwenworkCliPath(path.join(os.tmpdir(), "qwenwork-does-not-exist-xyz")), null);
});

// --- .js 入口的 node 脚本判定（Windows spawn 前提）---------------------------

test("isNodeScript: 带 node shebang 的 .js/.mjs 被认作 node 脚本，普通文件不认", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwenwork-script-"));
  const js = path.join(dir, "cli.js");
  fs.writeFileSync(js, "#!/usr/bin/env node\nconsole.log(1)\n", "utf8");
  assert.equal(isNodeScript(js), true);

  const mjs = path.join(dir, "x.mjs");
  fs.writeFileSync(mjs, "#!/usr/bin/env node\n", "utf8");
  assert.equal(isNodeScript(mjs), true);

  const noShebang = path.join(dir, "plain.js");
  fs.writeFileSync(noShebang, "console.log(1)\n", "utf8");
  assert.equal(isNodeScript(noShebang), false);

  const cmd = path.join(dir, "run.cmd");
  fs.writeFileSync(cmd, "@echo off\n", "utf8");
  assert.equal(isNodeScript(cmd), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- 派发期环境注入（2026-12-30 多工具批量「No auth type is selected」回归） -----
//
// 凭据曾经写进宿主 process.env，多工具批量先跑完所有 resolveCli 再 spawn，后跑的
// 引擎把 OPENAI_* 清掉，qwenwork 子进程起跑即失败。现在凭据只缓存在模块里，
// spawn-cli 按入口注入子进程；宿主 process.env 不动。

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "lib");

test("isQwenworkCli：识别安装布局里的 qwen-code 入口，其它入口不算", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qwenwork-cli-"));
  const { cliDir } = makeInstall(root);
  const cliJs = path.join(cliDir, "cli.js");
  assert.equal(isQwenworkCli(cliJs, root), true);
  assert.equal(isQwenworkCli(path.join(root, "somewhere", "cli.js"), root), false);
  // 用户指定目录时也认 components/qwencode/<ver>/runtime/qwen-code/cli.js 布局
  const layout = path.join(os.tmpdir(), "x", "components", "qwencode", "0.1", "runtime", "qwen-code", "cli.js");
  assert.equal(isQwenworkCli(layout), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test("spawnHeadlessCli：qwenwork 入口拿到缓存的 OPENAI_*，宿主 process.env 不被改写", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwenwork-spawn-env-"));
  const cliDir = path.join(dir, "components", "qwencode", "0.29.8", "runtime", "qwen-code");
  fs.mkdirSync(cliDir, { recursive: true });
  const cli = path.join(cliDir, "cli.js");
  fs.writeFileSync(
    cli,
    '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({k:process.env.OPENAI_API_KEY||"",b:process.env.OPENAI_BASE_URL||"",m:process.env.OPENAI_MODEL||"",h:process.env.QWEN_HOME||""}));\n',
    "utf8",
  );
  // POSIX 下直接 spawn shebang 脚本需要可执行位（Windows 由 spawnTargetFor 交给 node）。
  if (process.platform !== "win32") fs.chmodSync(cli, 0o755);
  const hostKey = process.env.OPENAI_API_KEY;
  const hostHome = process.env.QWEN_HOME;
  __setQwenworkPreparedForTest({
    accessKey: "test-key",
    apiBase: "https://example.invalid/v1",
    model: "flash",
    qwenHome: dir,
    preparedAt: Date.now(),
  });
  try {
    const out = await new Promise((resolve, reject) => {
      // 调用方显式带了一个旧 key：qwenwork 子进程必须拿到缓存里的新凭据
      const child = spawnHeadlessCli(cli, [], {
        cwd: dir,
        env: { ...process.env, OPENAI_API_KEY: "stale-from-caller" },
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.once("error", reject);
      child.once("close", () => resolve(stdout));
    });
    assert.deepEqual(JSON.parse(out), {
      k: "test-key",
      b: "https://example.invalid/v1",
      m: "flash",
      h: dir,
    });
    assert.equal(process.env.OPENAI_API_KEY, hostKey, "宿主 process.env 不应被写入");
    assert.equal(process.env.QWEN_HOME, hostHome, "宿主 process.env 不应被写入");
  } finally {
    __setQwenworkPreparedForTest(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("qwenworkSpawnEnv：无缓存或缓存过期时返回空对象", () => {
  __setQwenworkPreparedForTest(null);
  assert.deepEqual(qwenworkSpawnEnv(), {});
  __setQwenworkPreparedForTest({
    accessKey: "old",
    apiBase: "https://example.invalid/v1",
    model: "flash",
    qwenHome: "C:/x",
    preparedAt: Date.now() - 60 * 60_000,
  });
  assert.deepEqual(qwenworkSpawnEnv(), {});
  __setQwenworkPreparedForTest(null);
});

test("源码守卫：qwenwork 不再写/清宿主 process.env，凭据由 spawn-cli 按入口注入", () => {
  const clis = fs.readFileSync(path.join(SRC, "clis.ts"), "utf8");
  const runtime = fs.readFileSync(path.join(SRC, "qwenwork-runtime.mjs"), "utf8");
  const spawnCli = fs.readFileSync(path.join(SRC, "spawn-cli.mjs"), "utf8");
  assert.ok(!clis.includes("clearQwenworkRuntime"), "clis.ts 不应再按引擎清 qwenwork 环境");
  assert.ok(!/process\.env\.(OPENAI_|QWEN_HOME)/.test(runtime), "qwenwork-runtime 不应改写宿主 process.env");
  assert.ok(spawnCli.includes("qwenworkSpawnEnv"), "spawn-cli 应在 spawn 时注入 qwenwork 环境");
});

test("qwenworkSpawnEnv：多账号按账号 id 分开缓存，互不覆盖", () => {
  __setQwenworkPreparedForTest(null, "qw-1");
  __setQwenworkPreparedForTest(null, "qw-2");
  __setQwenworkPreparedForTest({
    accessKey: "key-qw-1",
    apiBase: "https://example.invalid/qw1/v1",
    model: "flash",
    qwenHome: "C:/h/qw1",
    preparedAt: Date.now(),
  }, "qw-1");
  __setQwenworkPreparedForTest({
    accessKey: "key-qw-2",
    apiBase: "https://example.invalid/qw2/v1",
    model: "pro",
    qwenHome: "C:/h/qw2",
    preparedAt: Date.now(),
  }, "qw-2");
  try {
    assert.equal(qwenworkSpawnEnv("qw-1").OPENAI_API_KEY, "key-qw-1");
    assert.equal(qwenworkSpawnEnv("qw-2").OPENAI_API_KEY, "key-qw-2");
    assert.equal(qwenworkSpawnEnv("qw-2").OPENAI_MODEL, "pro");
    assert.deepEqual(qwenworkSpawnEnv("qw-9"), {}, "未 prepare 的账号不注入");
    assert.deepEqual(qwenworkSpawnEnv(), {}, "默认账号未被覆盖");
  } finally {
    __setQwenworkPreparedForTest(null, "qw-1");
    __setQwenworkPreparedForTest(null, "qw-2");
  }
});

test("spawnHeadlessCli：按 CAREER_OPS_QWENWORK_ACCOUNT 选择对应账号的凭据", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwenwork-spawn-account-"));
  const cliDir = path.join(dir, "components", "qwencode", "0.29.8", "runtime", "qwen-code");
  fs.mkdirSync(cliDir, { recursive: true });
  const cli = path.join(cliDir, "cli.js");
  fs.writeFileSync(
    cli,
    '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({k:process.env.OPENAI_API_KEY||""}));\n',
    "utf8",
  );
  if (process.platform !== "win32") fs.chmodSync(cli, 0o755);
  __setQwenworkPreparedForTest(null, "qw-1");
  __setQwenworkPreparedForTest(null, "qw-2");
  __setQwenworkPreparedForTest({
    accessKey: "key-qw-1",
    apiBase: "https://example.invalid/qw1/v1",
    model: "flash",
    qwenHome: dir,
    preparedAt: Date.now(),
  }, "qw-1");
  __setQwenworkPreparedForTest({
    accessKey: "key-qw-2",
    apiBase: "https://example.invalid/qw2/v1",
    model: "flash",
    qwenHome: dir,
    preparedAt: Date.now(),
  }, "qw-2");
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawnHeadlessCli(cli, [], {
        cwd: dir,
        env: { ...process.env, CAREER_OPS_QWENWORK_ACCOUNT: "qw-2" },
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.once("error", reject);
      child.once("close", () => resolve(stdout));
    });
    assert.deepEqual(JSON.parse(out), { k: "key-qw-2" });
  } finally {
    __setQwenworkPreparedForTest(null, "qw-1");
    __setQwenworkPreparedForTest(null, "qw-2");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});