import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSingleEnginePick,
  memoryPatchFromPick,
  memoryPatchFromPicks,
  mergeEvalMemory,
  resolveRememberedAccount,
  sanitizeEvalMemory,
} from "../../src/lib/eval-memory.mjs";

// 千问办公账号在评估菜单记忆里的行为（与 CodeBuddy / CodeArts 同构，独立字段 qwenworkAccountId）。
test("sanitize / merge：qwenworkAccountId 独立保存，可显式清空，不影响其它引擎账号记忆", () => {
  assert.deepEqual(
    sanitizeEvalMemory({ models: {}, qwenworkAccountId: " qw-1 " }),
    { models: {}, qwenworkAccountId: "qw-1" },
  );
  const merged = mergeEvalMemory(
    { cliId: "codearts", models: { codearts: "hw/glm-5.3" }, codeartsAccountId: "ca-1" },
    { cliId: "qwenwork", models: { qwenwork: "pro" }, qwenworkAccountId: "qw-1" },
  );
  assert.equal(merged.codeartsAccountId, "ca-1", "CodeArts 账号记忆不能被千问办公覆盖");
  assert.equal(merged.qwenworkAccountId, "qw-1");
  const kept = mergeEvalMemory(merged, { cliId: "qwenwork", models: { qwenwork: "pro" }, codeartsAccountId: "" });
  assert.equal(kept.qwenworkAccountId, "qw-1", "清空 CodeArts 账号不应影响千问办公账号");
  const cleared = mergeEvalMemory(kept, { models: { qwenwork: "" }, qwenworkAccountId: "" });
  assert.equal(cleared.qwenworkAccountId, undefined);
});

test("buildSingleEnginePick：千问办公的临时账号选择进入本次派发", () => {
  const base = { currentCliId: "qwenwork", currentModel: "flash" };
  assert.deepEqual(
    buildSingleEnginePick({ ...base, selectedCliId: "qwenwork", pickedModel: "flash", accountId: "qw-1" }),
    { cliId: "qwenwork", model: "flash", accountId: "qw-1" },
  );
  assert.equal(
    buildSingleEnginePick({ ...base, selectedCliId: "qwenwork", pickedModel: "flash" }),
    null,
    "工具/模型/账号都没变时沿用配置页当前设置",
  );
});

test("memoryPatchFromPick / Picks：千问办公写入 qwenworkAccountId", () => {
  assert.deepEqual(memoryPatchFromPick({ cliId: "qwenwork", model: "pro", accountId: "qw-1" }), {
    cliId: "qwenwork",
    models: { qwenwork: "pro" },
    qwenworkAccountId: "qw-1",
  });
  assert.deepEqual(memoryPatchFromPick({ cliId: "qwenwork", model: "pro" }), {
    cliId: "qwenwork",
    models: { qwenwork: "pro" },
    qwenworkAccountId: "",
  });
  assert.deepEqual(
    memoryPatchFromPicks([
      { cliId: "codearts", model: "hw/glm-5.3", accountId: "ca-2" },
      { cliId: "qwenwork", model: "pro", accountId: "qw-2" },
    ]),
    {
      models: { codearts: "hw/glm-5.3", qwenwork: "pro" },
      codeartsAccountId: "ca-2",
      qwenworkAccountId: "qw-2",
    },
  );
});

test("resolveRememberedAccount：未登录的千问办公账号不带出", () => {
  const list = [
    { id: "default", isDefault: true, hasAuth: true },
    { id: "qw-1", alias: "工作号", hasAuth: false },
    { id: "qw-2", alias: "备用号", hasAuth: true },
  ];
  assert.equal(resolveRememberedAccount(list, "qw-2"), "qw-2");
  assert.equal(resolveRememberedAccount(list, "qw-1"), "", "未登录账号不应成为记忆选择");
  assert.equal(resolveRememberedAccount(list, "qw-9"), "");
});
