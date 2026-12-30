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

// CodeArts 账号在评估菜单记忆里的行为（与 CodeBuddy 同构，但用独立的 codeartsAccountId 字段）。

test("sanitize / merge：codeartsAccountId 独立保存，可显式清空，重复合并保留", () => {
  assert.deepEqual(
    sanitizeEvalMemory({ models: {}, codeartsAccountId: " ca-1 " }),
    { models: {}, codeartsAccountId: "ca-1" },
  );
  const merged = mergeEvalMemory(
    { cliId: "codebuddy", models: { codebuddy: "hy4.1-pro" }, codebuddyAccountId: "cb-1" },
    { cliId: "codearts", models: { codearts: "hw/glm-5.3" }, codeartsAccountId: "ca-1" },
  );
  assert.equal(merged.codebuddyAccountId, "cb-1", "CodeBuddy 的账号记忆不能被 CodeArts 覆盖");
  assert.equal(merged.codeartsAccountId, "ca-1");
  const kept = mergeEvalMemory(merged, { cliId: "codearts", models: { codearts: "hw/glm-5.3" }, codebuddyAccountId: "" });
  assert.equal(kept.codeartsAccountId, "ca-1", "清空 CodeBuddy 账号不应影响 CodeArts 账号");
  const cleared = mergeEvalMemory(kept, { models: { codearts: "" }, codeartsAccountId: "" });
  assert.equal(cleared.codeartsAccountId, undefined);
});

test("buildSingleEnginePick：CodeArts 的临时账号选择会进入本次派发", () => {
  const base = { currentCliId: "codearts", currentModel: "hw/glm-5.3" };
  assert.deepEqual(
    buildSingleEnginePick({ ...base, selectedCliId: "codearts", pickedModel: "hw/glm-5.3", accountId: "ca-1" }),
    { cliId: "codearts", model: "hw/glm-5.3", accountId: "ca-1" },
  );
  assert.equal(
    buildSingleEnginePick({ ...base, selectedCliId: "codearts", pickedModel: "hw/glm-5.3" }),
    null,
    "工具/模型/账号都没变时沿用配置页当前设置",
  );
});

test("memoryPatchFromPick / Picks：CodeArts 记 codeartsAccountId，不碰 codebuddyAccountId", () => {
  assert.deepEqual(memoryPatchFromPick({ cliId: "codearts", model: "hw/glm-5.3", accountId: "ca-1" }), {
    cliId: "codearts",
    models: { codearts: "hw/glm-5.3" },
    codeartsAccountId: "ca-1",
  });
  assert.deepEqual(memoryPatchFromPick({ cliId: "codearts", model: "hw/glm-5.3" }), {
    cliId: "codearts",
    models: { codearts: "hw/glm-5.3" },
    codeartsAccountId: "",
  });
  assert.deepEqual(
    memoryPatchFromPicks([
      { cliId: "codebuddy", model: "hy4.1-pro", accountId: "cb-1" },
      { cliId: "codearts", model: "hw/glm-5.3", accountId: "ca-2" },
    ]),
    {
      models: { codebuddy: "hy4.1-pro", codearts: "hw/glm-5.3" },
      codebuddyAccountId: "cb-1",
      codeartsAccountId: "ca-2",
    },
  );
});

test("resolveRememberedAccount：未配置凭据的 CodeArts 账号不带出", () => {
  const list = [
    { id: "env", isDefault: true, hasCredentials: false },
    { id: "ca-1", alias: "团队号", hasCredentials: true },
  ];
  assert.equal(resolveRememberedAccount(list, "ca-1"), "ca-1");
  assert.equal(resolveRememberedAccount(list, "env"), "", "未配置凭据的 env 账号不应成为记忆选择");
  assert.equal(resolveRememberedAccount(list, "ca-9"), "");
});
