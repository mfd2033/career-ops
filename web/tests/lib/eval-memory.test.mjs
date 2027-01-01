// 评估工具菜单「上次选择」记忆的纯逻辑测试。
//
// 记忆住在服务端 config 里，Web 与扩展共用：这里钉清洗、合并、默认带出与单选派发折叠。
//
// Run:  node --test tests/lib/eval-memory.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeEvalMemory,
  mergeEvalMemory,
  resolveRememberedModel,
  resolveRememberedAccount,
  buildSingleEnginePick,
  memoryPatchFromPick,
  memoryPatchFromPicks,
} from "../../src/lib/eval-memory.mjs";

test("清洗：只留合法字符串，脏键、空值、超长模型一律丢弃", () => {
  const out = sanitizeEvalMemory({
    cliId: " codebuddy ",
    models: {
      codebuddy: "hy4.1-pro",
      claude: "claude-sonnet-4.5",
      "": "x",
      opencode: "",
      bad: "模型",
      long: "x".repeat(201),
    },
    codebuddyAccountId: "cb-1",
  });
  assert.deepEqual(out, {
    cliId: "codebuddy",
    models: { codebuddy: "hy4.1-pro", claude: "claude-sonnet-4.5" },
    codebuddyAccountId: "cb-1",
  });
  assert.deepEqual(sanitizeEvalMemory(null), { models: {} });
  assert.deepEqual(sanitizeEvalMemory("bad"), { models: {} });
});

test("合并：新值覆盖同名工具模型 / 账号，空串清除记住的值，其余记录保留", () => {
  const base = { cliId: "claude", models: { claude: "opus", loomy: "loomy/spark-x2.6" }, codebuddyAccountId: "default" };
  const merged = mergeEvalMemory(base, { cliId: "codebuddy", models: { codebuddy: "hy4.1-pro" }, codebuddyAccountId: "cb-1" });
  assert.deepEqual(merged, {
    cliId: "codebuddy",
    models: { claude: "opus", loomy: "loomy/spark-x2.6", codebuddy: "hy4.1-pro" },
    codebuddyAccountId: "cb-1",
  });
  const cleared = mergeEvalMemory(merged, { models: { codebuddy: "" }, codebuddyAccountId: "" });
  assert.deepEqual(cleared, {
    cliId: "codebuddy",
    models: { claude: "opus", loomy: "loomy/spark-x2.6" },
  });
  assert.deepEqual(mergeEvalMemory(cleared, { cliId: "", models: { claude: "" } }), { models: { loomy: "loomy/spark-x2.6" } });
});

test("默认带出：记住的模型必须仍在模型目录里，否则回落默认档", () => {
  const cli = { model: { options: [{ id: "hy4.1-flash" }, { id: "hy4.1-pro" }] } };
  assert.equal(resolveRememberedModel(cli, false, "", "hy4.1-pro"), "hy4.1-pro");
  assert.equal(resolveRememberedModel(cli, false, "", "removed-model"), "");
  assert.equal(resolveRememberedModel(cli, true, "old-saved", "hy4.1-pro"), "hy4.1-pro");
  assert.equal(resolveRememberedModel(cli, true, "old-saved", "removed-model"), "old-saved");
  assert.equal(resolveRememberedModel(cli, true, "old-saved", undefined), "old-saved");
});

test("CodeBuddy 默认账号：记住的账号仍在列表且已登录才带出，否则跟随当前账号", () => {
  const accounts = [
    { id: "default", hasAuth: true },
    { id: "cb-1", hasAuth: true },
    { id: "cb-2", hasAuth: false },
  ];
  assert.equal(resolveRememberedAccount(accounts, "cb-1"), "cb-1");
  assert.equal(resolveRememberedAccount(accounts, "cb-2"), "");
  assert.equal(resolveRememberedAccount(accounts, "gone"), "");
  assert.equal(resolveRememberedAccount(accounts, ""), "");
});

test("单选派发折叠：当前工具且模型账号都没改返回 null；换模型 / 换工具 / 选账号带覆盖值", () => {
  const base = { currentCliId: "claude", currentModel: "claude-sonnet-5" };
  assert.equal(buildSingleEnginePick({ ...base, selectedCliId: "claude", pickedModel: "claude-sonnet-5" }), null);
  assert.equal(buildSingleEnginePick({ ...base, selectedCliId: "claude", pickedModel: "" }), null);
  assert.deepEqual(buildSingleEnginePick({ ...base, selectedCliId: "claude", pickedModel: "opus" }), {
    cliId: "claude",
    model: "opus",
  });
  assert.deepEqual(buildSingleEnginePick({ ...base, selectedCliId: "loomy" }), { cliId: "loomy" });
  assert.deepEqual(buildSingleEnginePick({ ...base, selectedCliId: "codebuddy", pickedModel: "hy4.1-pro", accountId: "cb-1" }), {
    cliId: "codebuddy",
    model: "hy4.1-pro",
    accountId: "cb-1",
  });
  assert.deepEqual(buildSingleEnginePick({ ...base, selectedCliId: "codebuddy", accountId: "cb-1" }), {
    cliId: "codebuddy",
    accountId: "cb-1",
  });
  assert.equal(buildSingleEnginePick({ ...base, selectedCliId: "" }), null);
});

test("记忆补丁：单选记工具/模型/账号，批量逐个记模型并记 CodeBuddy 账号", () => {
  assert.deepEqual(memoryPatchFromPick({ cliId: "codebuddy", model: "hy4.1-pro", accountId: "cb-1" }), {
    cliId: "codebuddy",
    models: { codebuddy: "hy4.1-pro" },
    codebuddyAccountId: "cb-1",
  });
  assert.deepEqual(memoryPatchFromPick({ cliId: "opencode" }), { cliId: "opencode", models: { opencode: "" } });
  assert.deepEqual(memoryPatchFromPick({ cliId: "codebuddy", model: "hy4.1-pro" }), {
    cliId: "codebuddy",
    models: { codebuddy: "hy4.1-pro" },
    codebuddyAccountId: "",
  });
  assert.deepEqual(memoryPatchFromPick(null), { models: {} });
  assert.deepEqual(
    memoryPatchFromPicks([
      { cliId: "claude", model: "opus" },
      { cliId: "codebuddy", model: "hy4.1-pro", accountId: "cb-1" },
      { cliId: "opencode" },
    ]),
    { models: { claude: "opus", codebuddy: "hy4.1-pro", opencode: "" }, codebuddyAccountId: "cb-1" },
  );
});
