// Loomy 多账号在评估菜单里的行为：记忆字段、密钥库解析、按账号隔离的 opencode 配置、
// 以及 web 侧接线守卫（菜单 / API / 派发路由）。
//
// Run: node --test web/tests/lib/loomy-eval-account.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  buildSingleEnginePick,
  memoryPatchFromPick,
  memoryPatchFromPicks,
  mergeEvalMemory,
  resolveRememberedAccount,
  sanitizeEvalMemory,
} from "../../src/lib/eval-memory.mjs";
import {
  emptyVault,
  hasLoomyAccount,
  listLoomyAccounts,
  loomyAccountById,
  resolveLoomyAccountId,
  vaultAdd,
  vaultRemove,
  writeVault,
} from "../../src/lib/quick-vault.mjs";
import {
  clearLoomyRuntime,
  loomyAccountEnv,
  loomyOpencodeConfigPath,
  prepareLoomyRuntime,
} from "../../src/lib/loomy-runtime.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const readSrc = (rel) => readFileSync(join(WEB, "src", rel), "utf8").replace(/\r\n/g, "\n");

const SESSION_A = "a".repeat(32);
const SESSION_B = "b".repeat(32);

function seedTwoLoomyAccounts(root) {
  let { vault } = vaultAdd(emptyVault(), {
    name: "账号A",
    provider: "loomy",
    key: SESSION_A,
    accountId: "u1",
    accountLabel: "138****0000",
  });
  ({ vault } = vaultAdd(vault, {
    name: "账号B",
    provider: "loomy",
    key: SESSION_B,
    accountId: "u2",
    accountLabel: "139****0001",
  }));
  writeVault(root, vault);
  return vault;
}

test("sanitize / merge：loomyAccountId 独立保存，可显式清空，不影响其它引擎账号记忆", () => {
  assert.deepEqual(sanitizeEvalMemory({ models: {}, loomyAccountId: " kmy-1 " }), {
    models: {},
    loomyAccountId: "kmy-1",
  });
  const merged = mergeEvalMemory(
    { cliId: "qwenwork", models: { qwenwork: "pro" }, qwenworkAccountId: "qw-1" },
    { cliId: "loomy", models: { loomy: "loomy/spark-x2.6" }, loomyAccountId: "kmy-2" },
  );
  assert.equal(merged.qwenworkAccountId, "qw-1", "千问办公的账号记忆不能被 Loomy 覆盖");
  assert.equal(merged.loomyAccountId, "kmy-2");
  const kept = mergeEvalMemory(merged, { cliId: "loomy", models: { loomy: "loomy/spark-x2.6" }, qwenworkAccountId: "" });
  assert.equal(kept.loomyAccountId, "kmy-2", "清空千问办公账号不应影响 Loomy 账号");
  const cleared = mergeEvalMemory(kept, { models: { loomy: "" }, loomyAccountId: "" });
  assert.equal(cleared.loomyAccountId, undefined);
});

test("buildSingleEnginePick：Loomy 的临时账号选择进入本次派发", () => {
  const base = { currentCliId: "loomy", currentModel: "loomy/spark-x2.6" };
  assert.deepEqual(
    buildSingleEnginePick({ ...base, selectedCliId: "loomy", pickedModel: "loomy/spark-x2.6", accountId: "kmy-2" }),
    { cliId: "loomy", model: "loomy/spark-x2.6", accountId: "kmy-2" },
  );
  assert.equal(
    buildSingleEnginePick({ ...base, selectedCliId: "loomy", pickedModel: "loomy/spark-x2.6" }),
    null,
    "工具/模型/账号都没变时沿用配置页当前设置",
  );
  assert.equal(
    buildSingleEnginePick({ currentCliId: "claude", currentModel: "opus", selectedCliId: "loomy", accountId: "kmy-2" })
      ?.accountId,
    "kmy-2",
    "切到非当前工具时账号同样透传",
  );
});

test("memoryPatchFromPick / Picks：Loomy 写入 loomyAccountId", () => {
  assert.deepEqual(memoryPatchFromPick({ cliId: "loomy", model: "loomy/spark-x2.6", accountId: "kmy-1" }), {
    cliId: "loomy",
    models: { loomy: "loomy/spark-x2.6" },
    loomyAccountId: "kmy-1",
  });
  assert.deepEqual(memoryPatchFromPick({ cliId: "loomy", model: "loomy/spark-x2.6" }), {
    cliId: "loomy",
    models: { loomy: "loomy/spark-x2.6" },
    loomyAccountId: "",
  });
  assert.deepEqual(
    memoryPatchFromPicks([
      { cliId: "qwenwork", model: "pro", accountId: "qw-2" },
      { cliId: "loomy", model: "loomy/spark-x2.6", accountId: "kmy-2" },
    ]),
    {
      models: { qwenwork: "pro", loomy: "loomy/spark-x2.6" },
      qwenworkAccountId: "qw-2",
      loomyAccountId: "kmy-2",
    },
  );
});

test("resolveRememberedAccount：密钥库里的 Loomy 账号可带出记忆", () => {
  const list = [
    { id: "kmy-1", alias: "账号A", accountLabel: "138****0000" },
    { id: "kmy-2", alias: "账号B", accountLabel: "139****0001" },
  ];
  assert.equal(resolveRememberedAccount(list, "kmy-2"), "kmy-2");
  assert.equal(resolveRememberedAccount(list, "kmy-9"), "", "已删除的账号不应成为记忆选择");
});

test("密钥库：listLoomyAccounts / loomyAccountById / hasLoomyAccount / resolveLoomyAccountId", () => {
  const root = mkdtempSync(join(tmpdir(), "loomy-acc-"));
  try {
    let vault = seedTwoLoomyAccounts(root);
    const ids = listLoomyAccounts(vault).map((k) => k.id);
    assert.equal(ids.length, 2);
    assert.ok(listLoomyAccounts(vault).every((k) => k.provider === "loomy"));
    assert.equal(loomyAccountById(vault, ids[0]).name, "账号A");
    assert.equal(loomyAccountById(vault, "nope"), null);
    assert.equal(loomyAccountById(vault, " "), null);
    assert.equal(hasLoomyAccount(ids[1], root), true);
    assert.equal(hasLoomyAccount("nope", root), false);

    // 缺省 = 使用中的 Loomy 账号（这里使用中即第一把）
    assert.equal(resolveLoomyAccountId("loomy", "", root), ids[0]);
    // 显式指定优先
    assert.equal(resolveLoomyAccountId("loomy", ids[1], root), ids[1]);
    // 其他引擎一律空串
    assert.equal(resolveLoomyAccountId("opencode", ids[1], root), "");

    // 删掉使用中那把后，缺省回落到剩下的 Loomy 账号
    ({ vault } = vaultRemove(vault, ids[0]));
    writeVault(root, vault);
    assert.equal(resolveLoomyAccountId("loomy", "", root), ids[1]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("按账号隔离的 opencode 配置：路径、session 与 loomyAccountEnv", () => {
  const root = mkdtempSync(join(tmpdir(), "loomy-acc-rt-"));
  const prev = process.env.OPENCODE_CONFIG;
  try {
    const vault = seedTwoLoomyAccounts(root);
    const [a, b] = listLoomyAccounts(vault);
    assert.notEqual(loomyOpencodeConfigPath(root, a.id), loomyOpencodeConfigPath(root, b.id));
    assert.match(loomyOpencodeConfigPath(root, a.id), /opencode-.*\.json$/);
    assert.equal(loomyOpencodeConfigPath(root, "../../evil"), join(root, "data", "loomy", "opencode-______evil.json"));

    // 显式账号：配置里写的是那个账号的 session
    const onlyB = prepareLoomyRuntime(root, { accountId: b.id });
    assert.equal(onlyB.ok, true);
    assert.equal(onlyB.configPath, loomyOpencodeConfigPath(root, b.id));
    assert.equal(JSON.parse(readFileSync(onlyB.configPath, "utf8")).provider.loomy.options.apiKey, SESSION_B);
    // 缺省（使用中 a）：写 a 的 session，两份配置互不覆盖
    const dflt = prepareLoomyRuntime(root);
    assert.equal(dflt.ok, true);
    assert.equal(dflt.configPath, loomyOpencodeConfigPath(root, a.id));
    assert.equal(JSON.parse(readFileSync(dflt.configPath, "utf8")).provider.loomy.options.apiKey, SESSION_A);
    assert.equal(JSON.parse(readFileSync(onlyB.configPath, "utf8")).provider.loomy.options.apiKey, SESSION_B);

    // 未知账号：不回落别的账号
    const unknown = prepareLoomyRuntime(root, { accountId: "nope" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reason, "unknownAccount");
    assert.equal(unknown.account, null);

    // 子进程环境注入：按本次账号给 OPENCODE_CONFIG，其他引擎不碰它
    assert.deepEqual(loomyAccountEnv("loomy", b.id, root), { OPENCODE_CONFIG: loomyOpencodeConfigPath(root, b.id) });
    assert.deepEqual(loomyAccountEnv("loomy", "", root), { OPENCODE_CONFIG: loomyOpencodeConfigPath(root, a.id) });
    assert.deepEqual(loomyAccountEnv("loomy", "nope", root), {});
    assert.deepEqual(loomyAccountEnv("opencode", b.id, root), {});
  } finally {
    clearLoomyRuntime();
    if (prev === undefined) delete process.env.OPENCODE_CONFIG;
    else process.env.OPENCODE_CONFIG = prev;
    rmSync(root, { recursive: true, force: true });
  }
});

// TSX/TS 不能直接被 node --test 引入：沿用仓库的源码文本守卫，钉住接线形状。
test("接线：菜单拉 /api/loomy-accounts、Loomy 账号行、按钮统一「确认」", () => {
  const menu = readSrc("components/eval-engine-menu.tsx");
  assert.match(menu, /fetch\("\/api\/loomy-accounts", \{ cache: "no-store" \}\)/);
  assert.match(menu, /cliId === "loomy"[\s\S]{0,200}loadState\.lmAccounts\.length > 1/, "≥2 个 Loomy 账号才显示账号行");
  assert.match(menu, /a\.accountLabel \? `\$\{a\.alias\} · \$\{a\.accountLabel\}` : a\.alias/, "账号文案为 名称 · 打码手机号");
  assert.match(menu, /resolveRememberedAccount\(loadState\.lmAccounts, loadState\.memory\.loomyAccountId\)/);
  assert.match(menu, /t\("jobs\.evalMenuApply"\)/);
  assert.ok(!/evalMenuApplySingle|evalMenuApplyOneEvaluate|evalMenuApplyManyEvaluate/.test(menu), "旧的描述式按钮文案已移除");

  const route = readSrc("app/api/loomy-accounts/route.ts");
  assert.match(route, /listLoomyAccounts/);
  assert.ok(!/\bkey:/.test(route), "返回体不得带出会话密钥字段");

  for (const rel of ["app/api/run/route.ts", "app/api/batch-evaluate/route.ts"]) {
    const src = readSrc(rel);
    assert.match(src, /hasLoomyAccount/, `${rel} 必须校验 Loomy accountId`);
    assert.match(src, /resolveLoomyAccountId/, `${rel} 必须记录实际使用的 Loomy 账号`);
    assert.match(src, /loomyAccountEnv/, `${rel} 必须按账号注入 OPENCODE_CONFIG`);
  }
  assert.match(readSrc("lib/clis.ts"), /prepareLoomyRuntime\(careerOpsRoot\(\), \{ accountId: opts\.accountId \}\)/);
});
