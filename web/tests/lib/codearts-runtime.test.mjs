import assert from "node:assert/strict";
import { test } from "node:test";
import { CODEARTS_READONLY_AGENT, ensureTrustedFolders, mergeReadonlyAgent } from "../../src/lib/codearts-runtime.mjs";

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
