// loomy-runtime.mjs 单测：opencode 配置生成/落盘、模型目录缓存与 OPENCODE_CONFIG 注入。
//
// Run: node --test web/tests/lib/loomy-runtime.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  LOOMY_PROVIDER_ID,
  buildLoomyOpencodeConfig,
  clearLoomyRuntime,
  loadLoomyModelsForAccount,
  loadLoomyModelsFromRoot,
  loomyOpencodeConfigPath,
  normalizeLoomyModelId,
  prepareLoomyRuntime,
  resetLoomyModelCache,
  writeLoomyOpencodeConfig,
} from "../../src/lib/loomy-runtime.mjs";
import { LOOMY_BASE_URL, LOOMY_DEFAULT_MODEL } from "../../src/lib/loomy-local.mjs";
import { emptyVault, vaultAdd, writeVault } from "../../src/lib/quick-vault.mjs";

const SESSION = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

function seedVault(root) {
  const { vault } = vaultAdd(emptyVault(), { name: "小马哥", provider: "loomy", key: SESSION, accountId: "u1", accountLabel: "159****0753" });
  writeVault(root, vault);
  return vault;
}

test("normalizeLoomyModelId：去 loomy/ 前缀，空值原样", () => {
  assert.equal(normalizeLoomyModelId("loomy/spark-x2.6"), "spark-x2.6");
  assert.equal(normalizeLoomyModelId("spark-x2.6"), "spark-x2.6");
  assert.equal(normalizeLoomyModelId(""), "");
  assert.equal(normalizeLoomyModelId(null), "");
});

test("buildLoomyOpencodeConfig：自定义 provider 指向 Loomy 网关，含兜底与账号模型目录", () => {
  const cfg = buildLoomyOpencodeConfig({
    session: SESSION,
    baseUrl: "https://gateway.example/v1",
    model: "deepseek-v4.1-flash-1214",
    models: [{ id: "custom-new", name: "Custom New" }],
  });
  assert.equal(cfg.model, `${LOOMY_PROVIDER_ID}/deepseek-v4.1-flash-1214`);
  const p = cfg.provider.loomy;
  assert.equal(p.npm, "@ai-sdk/openai-compatible");
  assert.equal(p.name, "Loomy");
  assert.equal(p.options.baseURL, "https://gateway.example/v1");
  assert.equal(p.options.apiKey, SESSION);
  assert.ok(p.models[LOOMY_DEFAULT_MODEL], "缺少兜底默认模型");
  assert.equal(p.models["deepseek-v4.1-flash-1214"].name, "DeepSeek V4.1 Flash");
  assert.equal(p.models["custom-new"].name, "Custom New");

  const def = buildLoomyOpencodeConfig({ session: SESSION });
  assert.equal(def.model, `loomy/${LOOMY_DEFAULT_MODEL}`);
  assert.equal(def.provider.loomy.options.baseURL, LOOMY_BASE_URL);
});

test("writeLoomyOpencodeConfig：落盘到 data/loomy/opencode.json，无效 session 不写", () => {
  const root = mkdtempSync(join(tmpdir(), "loomy-rt-"));
  try {
    const file = writeLoomyOpencodeConfig(root, { session: SESSION, model: "spark-x2.6", baseUrl: LOOMY_BASE_URL });
    assert.equal(file, loomyOpencodeConfigPath(root));
    assert.ok(existsSync(file));
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(cfg.provider.loomy.options.apiKey, SESSION);
    assert.equal(cfg.model, `loomy/${LOOMY_DEFAULT_MODEL}`);
    assert.equal(writeLoomyOpencodeConfig(root, { session: "short" }), null, "无效 session 不得落盘");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadLoomyModelsForAccount：无有效 session 返回 noAccount；成功结果按账号缓存", async () => {
  resetLoomyModelCache();
  assert.equal((await loadLoomyModelsForAccount({ session: "" })).reason, "noAccount");
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return { data: [{ id: "spark-x2.6", name: "Spark", type: "chat", capabilities: { output_modalities: ["text"] } }] };
      },
    };
  };
  const first = await loadLoomyModelsForAccount({ session: SESSION }, { fetchImpl });
  assert.equal(first.ok, true);
  assert.equal(first.models.length, 1);
  const second = await loadLoomyModelsForAccount({ session: SESSION }, { fetchImpl });
  assert.equal(second.ok, true);
  assert.equal(calls, 1, "60s 缓存内不应重复请求网关");
  await loadLoomyModelsForAccount({ session: SESSION }, { fetchImpl, force: true });
  assert.equal(calls, 2, "force 刷新应重新请求");
  // 不同账号命中不同缓存键
  await loadLoomyModelsForAccount({ session: "b".repeat(32) }, { fetchImpl });
  assert.equal(calls, 3);
  resetLoomyModelCache();
});

test("loadLoomyModelsFromRoot：读密钥库里的 Loomy 账号；空库返回 noAccount", async () => {
  resetLoomyModelCache();
  const emptyRoot = mkdtempSync(join(tmpdir(), "loomy-rt-empty-"));
  const root = mkdtempSync(join(tmpdir(), "loomy-rt-"));
  try {
    const none = await loadLoomyModelsFromRoot(emptyRoot);
    assert.equal(none.ok, false);
    assert.equal(none.reason, "noAccount");

    seedVault(root);
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      async json() {
        return { data: [{ id: "spark-x2.6", name: "Spark", type: "chat", capabilities: { output_modalities: ["text"] } }] };
      },
    });
    const result = await loadLoomyModelsFromRoot(root, { fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.account.key, SESSION);
    assert.equal(result.account.accountLabel, "159****0753");
    assert.deepEqual(result.models, [{ id: "spark-x2.6", name: "Spark" }]);
  } finally {
    resetLoomyModelCache();
    rmSync(emptyRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepareLoomyRuntime / clearLoomyRuntime：注入 OPENCODE_CONFIG 并在其他引擎派发前还原", () => {
  const root = mkdtempSync(join(tmpdir(), "loomy-rt-"));
  const prev = process.env.OPENCODE_CONFIG;
  try {
    resetLoomyModelCache();
    delete process.env.OPENCODE_CONFIG;
    const emptyRoot = mkdtempSync(join(tmpdir(), "loomy-rt-empty-"));
    try {
      const failed = prepareLoomyRuntime(emptyRoot);
      assert.equal(failed.ok, false);
      assert.equal(failed.reason, "noAccount");
      assert.equal(process.env.OPENCODE_CONFIG, undefined);
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }

    seedVault(root);
    const ok = prepareLoomyRuntime(root);
    assert.equal(ok.ok, true);
    assert.equal(process.env.OPENCODE_CONFIG, ok.configPath);
    const cfg = JSON.parse(readFileSync(ok.configPath, "utf8"));
    assert.equal(cfg.provider.loomy.options.apiKey, SESSION);
    clearLoomyRuntime();
    assert.equal(process.env.OPENCODE_CONFIG, undefined, "还原为注入前的未设置状态");

    process.env.OPENCODE_CONFIG = "D:/orig/opencode.json";
    assert.equal(prepareLoomyRuntime(root).ok, true);
    clearLoomyRuntime();
    assert.equal(process.env.OPENCODE_CONFIG, "D:/orig/opencode.json", "还原为用户原本设置的路径");
  } finally {
    resetLoomyModelCache();
    if (prev === undefined) delete process.env.OPENCODE_CONFIG;
    else process.env.OPENCODE_CONFIG = prev;
    rmSync(root, { recursive: true, force: true });
  }
});
