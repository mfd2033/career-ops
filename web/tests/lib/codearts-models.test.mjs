import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCodeartsModels, parseCodeartsModelsOutput, resetCodeartsModelCache } from "../../src/lib/codearts-models.mjs";

const SAMPLE = `model_id                                   model_name
-----------------------------------------------------
huaweicloud-maas/deepseek-v4.1-flash-1017  DeepSeek-V4.1-Flash-1017
huaweicloud-maas/GLM-5.2                   GLM-5.2
huaweicloud-maas/glm-5.3                   GLM-5.3
`;

test("解析 codearts models 表格：id 保留 provider/model，label 取 model_name", () => {
  assert.deepEqual(parseCodeartsModelsOutput(SAMPLE), [
    { id: "huaweicloud-maas/deepseek-v4.1-flash-1017", label: "DeepSeek-V4.1-Flash-1017" },
    { id: "huaweicloud-maas/GLM-5.2", label: "GLM-5.2" },
    { id: "huaweicloud-maas/glm-5.3", label: "GLM-5.3" },
  ]);
});

test("容错与去重：空输出 / 认证提示 / 重复 id 不造出假模型", () => {
  assert.deepEqual(parseCodeartsModelsOutput(""), []);
  assert.deepEqual(parseCodeartsModelsOutput("认证失败，没有设置环境变量CODEARTS_CLI_AK/CODEARTS_CLI_SK"), []);
  assert.deepEqual(
    parseCodeartsModelsOutput("model_id  model_name\n---\np/a  A\np/a  A again\np/b  B\n"),
    [
      { id: "p/a", label: "A" },
      { id: "p/b", label: "B" },
    ],
  );
});

test("loadCodeartsModels：结果缓存，reset 后重新查询；失败不缓存", async () => {
  resetCodeartsModelCache();
  let calls = 0;
  const exec = async () => {
    calls += 1;
    return SAMPLE;
  };
  const opts = { cwd: "C:\\repo", exec, prepare: () => {}, buildEnv: () => ({}) };
  const first = await loadCodeartsModels("C:\\codearts\\bin\\codearts.exe", opts);
  assert.equal(first.length, 3);
  const second = await loadCodeartsModels("C:\\codearts\\bin\\codearts.exe", opts);
  assert.equal(calls, 1, "60s TTL 内应复用缓存");
  assert.deepEqual(second, first);
  resetCodeartsModelCache();
  await loadCodeartsModels("C:\\codearts\\bin\\codearts.exe", opts);
  assert.equal(calls, 2, "reset 后必须真查询");

  resetCodeartsModelCache();
  let failed = 0;
  const failing = async () => {
    failed += 1;
    throw new Error("not signed in");
  };
  assert.deepEqual(await loadCodeartsModels("C:\\codearts\\bin\\codearts.exe", { exec: failing, prepare: () => {}, buildEnv: () => ({}) }), []);
  assert.deepEqual(await loadCodeartsModels("C:\\codearts\\bin\\codearts.exe", { exec: failing, prepare: () => {}, buildEnv: () => ({}) }), []);
  assert.equal(failed, 2, "失败结果不进缓存，下次仍会重试");
  resetCodeartsModelCache();
});

test("loadCodeartsModels：按当前账号的隔离目录与凭据跑 models 查询", async () => {
  resetCodeartsModelCache();
  const calls = [];
  const exec = async (_file, _args, options) => {
    calls.push(options);
    return SAMPLE;
  };
  const prepared = [];
  const models = await loadCodeartsModels("C:\\codearts\\bin\\codearts.exe", {
    cwd: "C:\\repo",
    accountHome: "H:\\homes\\ca-1",
    credentialEnv: { CODEARTS_CLI_AK: "ACCOUNT_AK", CODEARTS_CLI_SK: "ACCOUNT_SK" },
    exec,
    prepare: (bin, cwd, accountHome) => prepared.push({ bin, cwd, accountHome }),
    buildEnv: (bin, accountHome) => ({ KERNEL_DATA_DIR: accountHome + "\\cli-data" }),
  });
  assert.equal(models.length, 3);
  assert.deepEqual(prepared, [{ bin: "C:\\codearts\\bin\\codearts.exe", cwd: "C:\\repo", accountHome: "H:\\homes\\ca-1" }]);
  assert.equal(calls[0].env.KERNEL_DATA_DIR, "H:\\homes\\ca-1\\cli-data");
  assert.equal(calls[0].env.CODEARTS_CLI_AK, "ACCOUNT_AK");
  assert.equal(calls[0].env.CODEARTS_CLI_SK, "ACCOUNT_SK");
  resetCodeartsModelCache();
});
