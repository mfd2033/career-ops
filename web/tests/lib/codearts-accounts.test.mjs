import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  addCodeartsAccount,
  codeartsAccountEnv,
  codeartsAccountHome,
  codeartsActiveAccountEnv,
  getActiveCodeartsAccountId,
  hasCodeartsAccount,
  listCodeartsAccounts,
  removeCodeartsAccount,
  resolveCodeartsAccountId,
  setActiveCodeartsAccount,
} from "../../src/lib/codearts-accounts.mjs";

const SAMPLE_CSV =
  "User Name,Access Key Id,Secret Access Key\naccount-demo,ABCDEFGHIJKLMNOPQRST,abcdefghijklmnopqrstuvwxyz0123456789\n";
const SAMPLE_CSV_2 =
  "User Name,Access Key Id,Secret Access Key\naccount-two,ZYXWVUTSRQPONMLKJIHG,zyxwvutsrqponmlkjihgfedcba9876543210\n";

function withTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "career-ops-codearts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("初始只有 env 账号：凭据状态取自环境变量，active=env", (t) => {
  const root = withTempRoot(t);
  const list = listCodeartsAccounts(root, { env: { CODEARTS_CLI_AK: "ENVAK123456", CODEARTS_CLI_SK: "ENVSK123456" } });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "env");
  assert.equal(list[0].isDefault, true);
  assert.equal(list[0].hasCredentials, true);
  assert.equal(list[0].akTail, "3456");
  assert.equal(getActiveCodeartsAccountId(root), "env");

  const missing = listCodeartsAccounts(root, { env: {} });
  assert.equal(missing[0].hasCredentials, false);
  assert.equal(missing[0].akTail, "");
});

test("上传 CSV 新增账号：默认别名取 User Name、设为当前使用、列表绝不回传 SK", (t) => {
  const root = withTempRoot(t);
  const added = addCodeartsAccount({ csv: SAMPLE_CSV, alias: "" }, root);
  assert.equal(added.id, "ca-1");
  assert.equal(added.alias, "account-demo");
  assert.equal(added.akTail, "QRST");
  assert.equal(getActiveCodeartsAccountId(root), "ca-1");

  const list = listCodeartsAccounts(root, { env: {} });
  assert.equal(list.length, 2);
  assert.equal(list[1].alias, "account-demo");
  assert.equal(list[1].hasCredentials, true);
  assert.equal(list[1].userName, "account-demo");
  const serialized = JSON.stringify(list);
  assert.ok(!serialized.includes("ABCDEFGHIJKLMNOPQRST"), "列表不能回传 AK 全文");
  assert.ok(!serialized.includes("abcdefghijklmnopqrstuvwxyz0123456789"), "列表不能回传 SK");

  // 隔离目录已建好（cli-data / state / config）
  const home = codeartsAccountHome("ca-1", root);
  for (const sub of ["cli-data", "state", "config"]) {
    assert.ok(fs.existsSync(path.join(home, sub)), `${sub} 目录应存在`);
  }
});

test("别名优先用输入值；重复 AK 报 duplicate 并带原别名；坏文件报 invalid-csv 且不改登记表", (t) => {
  const root = withTempRoot(t);
  addCodeartsAccount({ csv: SAMPLE_CSV, alias: "团队号" }, root);
  assert.equal(listCodeartsAccounts(root, { env: {} })[1].alias, "团队号");

  assert.throws(
    () => addCodeartsAccount({ csv: SAMPLE_CSV, alias: "重复" }, root),
    (e) => e.code === "duplicate" && e.alias === "团队号",
  );
  assert.throws(
    () => addCodeartsAccount({ csv: "not,a,credentials,csv\n1,2,3,4\n", alias: "x" }, root),
    (e) => e.code === "invalid-csv",
  );
  assert.equal(listCodeartsAccounts(root, { env: {} }).length, 2, "失败的新增不能留下半截账号");
  assert.equal(getActiveCodeartsAccountId(root), "ca-1");
});

test("派发环境：env 账号 {} / 登记账号注入 AK、SK 与隔离目录 / 非 codearts 引擎 {}", (t) => {
  const root = withTempRoot(t);
  addCodeartsAccount({ csv: SAMPLE_CSV, alias: "团队号" }, root);
  assert.deepEqual(codeartsAccountEnv("codearts", "env", root), {});
  const env = codeartsAccountEnv("codearts", "", root);
  assert.equal(env.CODEARTS_CLI_AK, "ABCDEFGHIJKLMNOPQRST");
  assert.equal(env.CODEARTS_CLI_SK, "abcdefghijklmnopqrstuvwxyz0123456789");
  assert.equal(env.CODEARTS_ACCOUNT_HOME, codeartsAccountHome("ca-1", root));
  assert.equal(env.CODEARTS_ACCOUNT_ID, "ca-1");
  assert.deepEqual(codeartsAccountEnv("codebuddy", "ca-1", root), {});
  assert.equal(resolveCodeartsAccountId("codearts", "", root), "ca-1");
  assert.equal(resolveCodeartsAccountId("codearts", "env", root), "env");
  assert.equal(resolveCodeartsAccountId("codebuddy", "", root), "");
});

test("切换 / 移除账号：移除当前账号回落 env，隔离目录保留；未知 id 拒绝", (t) => {
  const root = withTempRoot(t);
  addCodeartsAccount({ csv: SAMPLE_CSV, alias: "团队号" }, root);
  addCodeartsAccount({ csv: SAMPLE_CSV_2, alias: "备用号" }, root);
  assert.equal(getActiveCodeartsAccountId(root), "ca-2");

  assert.equal(setActiveCodeartsAccount("env", root), true);
  assert.equal(getActiveCodeartsAccountId(root), "env");
  assert.equal(setActiveCodeartsAccount("ca-1", root), true);
  assert.equal(setActiveCodeartsAccount("ca-99", root), false);
  assert.equal(getActiveCodeartsAccountId(root), "ca-1");

  assert.equal(hasCodeartsAccount("ca-1", root), true);
  assert.equal(hasCodeartsAccount("env", root), true);
  assert.equal(hasCodeartsAccount("ca-99", root), false);

  assert.equal(removeCodeartsAccount("ca-1", root), true);
  assert.equal(getActiveCodeartsAccountId(root), "env", "移除当前账号后回落到 env");
  assert.equal(removeCodeartsAccount("ca-1", root), false);
  assert.ok(fs.existsSync(codeartsAccountHome("ca-1", root)), "隔离目录保留");
});

test("模型探测环境：当前使用账号的隔离目录 + 凭据；env 账号为空", (t) => {
  const root = withTempRoot(t);
  assert.deepEqual(codeartsActiveAccountEnv(root), { accountHome: "", credentialEnv: {} });
  addCodeartsAccount({ csv: SAMPLE_CSV, alias: "团队号" }, root);
  const active = codeartsActiveAccountEnv(root);
  assert.equal(active.accountHome, codeartsAccountHome("ca-1", root));
  assert.equal(active.credentialEnv.CODEARTS_CLI_AK, "ABCDEFGHIJKLMNOPQRST");
  assert.equal(active.credentialEnv.CODEARTS_CLI_SK, "abcdefghijklmnopqrstuvwxyz0123456789");
});
