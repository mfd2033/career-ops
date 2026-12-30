import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CODEARTS_READONLY_AGENT,
  codeartsInstallLayout,
  codeartsSpawnEnv,
  ensureTrustedFolders,
  mergeReadonlyAgent,
  prepareCodeartsRuntime,
} from "../../src/lib/codearts-runtime.mjs";

test("mergeReadonlyAgent：缺代理时补上只读定义，已有配置原样保留", () => {
  const merged = mergeReadonlyAgent({ logLevel: "INFO", agent: { custom: { mode: "primary" } } });
  assert.equal(merged.changed, true);
  assert.equal(merged.config.logLevel, "INFO");
  assert.ok(merged.config.agent.custom, "用户已有 agent 不能被覆盖");
  const ro = merged.config.agent[CODEARTS_READONLY_AGENT];
  assert.ok(ro, "必须写入 career-ops-ro");
  assert.equal(ro.tools.bash, false);
  assert.equal(ro.tools.write, false);
  assert.equal(ro.tools.edit, false);
  assert.equal(ro.tools.task, false);
  assert.equal(ro.tools.todowrite, false);

  const again = mergeReadonlyAgent(merged.config);
  assert.equal(again.changed, false, "幂等：已有代理不再改写");
});

test("mergeReadonlyAgent：不覆盖用户自定义的同名代理", () => {
  const mine = { mode: "primary", tools: { bash: true } };
  const res = mergeReadonlyAgent({ agent: { [CODEARTS_READONLY_AGENT]: mine } });
  assert.equal(res.changed, false);
  assert.deepEqual(res.config.agent[CODEARTS_READONLY_AGENT], mine);
});

test("ensureTrustedFolders：把 worker 的 cwd 加入 trustedFolders，保留其他设置", () => {
  const input = { security: { folderTrust: { enabled: true }, trustedFolders: ["D:\\other"] }, theme: "dark" };
  const res = ensureTrustedFolders(input, ["D:\\repo"]);
  assert.equal(res.changed, true);
  assert.equal(res.settings.theme, "dark");
  assert.deepEqual(res.settings.security.trustedFolders, ["D:\\other", "D:\\repo"]);
  assert.equal(res.settings.security.folderTrust.enabled, true);

  const again = ensureTrustedFolders(res.settings, ["D:\\repo"]);
  assert.equal(again.changed, false, "已信任的目录不应反复写盘");
});

test("ensureTrustedFolders：用户显式关闭受限模式（enabled=false）时不改动", () => {
  const input = { security: { folderTrust: { enabled: false } } };
  const res = ensureTrustedFolders(input, ["D:\\repo"]);
  assert.equal(res.changed, false);
  assert.equal(res.settings.security.folderTrust.enabled, false);
});

test("多账号隔离目录：layout 与 spawn 环境都指向 accountHome，不再用安装目录默认布局", () => {
  const home = "D:\\homes\\ca-1";
  const layout = codeartsInstallLayout("D:\\tools\\codearts-cli\\bin\\codearts.exe", home);
  assert.equal(layout.dataDir, path.join(home, "cli-data"));
  assert.equal(layout.stateDir, path.join(home, "state"));
  assert.equal(layout.configDir, path.join(home, "config"));
  assert.equal(layout.configFile, path.join(home, "config", "codearts_cli.json"));

  const env = codeartsSpawnEnv("D:\\tools\\codearts-cli\\bin\\codearts.exe", home);
  assert.equal(env.KERNEL_DATA_DIR, path.join(home, "cli-data"));
  assert.equal(env.KERNEL_STATE_DIR, path.join(home, "state"));
  assert.equal(env.KERNEL_CONFIG_DIR, path.join(home, "config"));
  assert.equal(env.OPENCODE_CONFIG, path.join(home, "config", "codearts_cli.json"));
});

test("prepareCodeartsRuntime：账号隔离目录里同样补齐只读代理与目录信任", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "career-ops-codearts-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "career-ops-codearts-cwd-"));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const res = prepareCodeartsRuntime("D:\\tools\\codearts-cli\\bin\\codearts.exe", cwd, home);
  assert.equal(res.layout.dataDir, path.join(home, "cli-data"));

  const config = JSON.parse(fs.readFileSync(path.join(home, "config", "codearts_cli.json"), "utf8"));
  assert.ok(config.agent[CODEARTS_READONLY_AGENT], "账号目录的 CLI 配置应写入只读代理");
  const settings = JSON.parse(fs.readFileSync(path.join(home, "cli-data", "settings.json"), "utf8"));
  assert.ok(settings.security.trustedFolders.includes(cwd), "账号目录的 settings.json 应信任 worker 的 cwd");
});

test("spawnEnvFor：带 CODEARTS_ACCOUNT_HOME 时按账号隔离目录生成环境", async () => {
  const { spawnEnvFor } = await import("../../src/lib/spawn-cli.mjs");
  const env = spawnEnvFor("C:\\tools\\codearts-cli\\bin\\codearts.exe", { CODEARTS_ACCOUNT_HOME: "H:\\homes\\ca-2" });
  assert.equal(env.KERNEL_DATA_DIR, path.join("H:\\homes\\ca-2", "cli-data"));
  assert.equal(env.KERNEL_STATE_DIR, path.join("H:\\homes\\ca-2", "state"));
  assert.equal(env.KERNEL_CONFIG_DIR, path.join("H:\\homes\\ca-2", "config"));
  assert.equal(env.OPENCODE_CONFIG, path.join("H:\\homes\\ca-2", "config", "codearts_cli.json"));
});
