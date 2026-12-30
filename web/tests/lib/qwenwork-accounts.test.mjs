import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  addQwenworkAccount,
  getActiveQwenworkAccountId,
  hasQwenworkAccount,
  listQwenworkAccounts,
  qwenworkAccountEnv,
  qwenworkAccountHome,
  qwenworkAccountUserDataDir,
  readQwenworkAccountInfo,
  removeQwenworkAccount,
  resolveQwenworkAccountId,
  setActiveQwenworkAccount,
} from "../../src/lib/qwenwork-accounts.mjs";

function withTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "career-ops-qwenwork-"));
  const defaultDir = path.join(root, "default-profile");
  fs.mkdirSync(defaultDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, defaultDir };
}

test("初始只有默认账号：目录不存在或未登录时 hasAuth=false，active=default", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  const list = listQwenworkAccounts(root, { defaultDir });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "default");
  assert.equal(list[0].isDefault, true);
  assert.equal(list[0].hasAuth, false);
  assert.equal(getActiveQwenworkAccountId(root), "default");
  assert.deepEqual(readQwenworkAccountInfo(path.join(root, "missing")), { hasAuth: false, name: "", username: "" });
});

test("新增账号：别名可空（默认「千问办公 N」），建隔离目录，不改当前使用", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  const first = addQwenworkAccount("", root);
  assert.equal(first.id, "qw-1");
  assert.equal(first.alias, "千问办公 1");
  assert.ok(fs.existsSync(qwenworkAccountHome("qw-1", root)), "隔离 userData 目录应已建好");
  assert.equal(getActiveQwenworkAccountId(root), "default", "新增账号不应自动改当前使用");

  const second = addQwenworkAccount({ alias: "  工作号  " }, root);
  assert.equal(second.id, "qw-2");
  assert.equal(second.alias, "工作号");

  const list = listQwenworkAccounts(root, { defaultDir });
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((a) => a.id), ["default", "qw-1", "qw-2"]);
  assert.equal(list[2].alias, "工作号");
  assert.equal(list[2].hasAuth, false);
  const serialized = JSON.stringify(list);
  assert.ok(!serialized.includes("token"), "账号列表不能含 token 字段");
});

test("userData 目录 / 派发环境：default 沿用本机目录且无标记，登记账号带隔离目录与账号标记", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  addQwenworkAccount("工作号", root);
  assert.equal(qwenworkAccountUserDataDir("default", root, { defaultDir }), defaultDir);
  assert.equal(qwenworkAccountUserDataDir("qw-1", root, { defaultDir }), qwenworkAccountHome("qw-1", root));
  assert.deepEqual(qwenworkAccountEnv("qwenwork", "default", root), {});
  assert.deepEqual(qwenworkAccountEnv("qwenwork", "", root), {});
  assert.deepEqual(qwenworkAccountEnv("qwenwork", "qw-1", root), { CAREER_OPS_QWENWORK_ACCOUNT: "qw-1" });
  assert.deepEqual(qwenworkAccountEnv("codebuddy", "qw-1", root), {});
  assert.equal(resolveQwenworkAccountId("qwenwork", "", root), "default");
  assert.equal(resolveQwenworkAccountId("qwenwork", "qw-1", root), "qw-1");
  assert.equal(resolveQwenworkAccountId("codearts", "qw-1", root), "");
});

test("切换 / 移除账号：移除当前账号回落到 default，隔离目录保留；未知 id 拒绝", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  addQwenworkAccount("工作号", root);
  assert.equal(setActiveQwenworkAccount("qw-1", root), true);
  assert.equal(getActiveQwenworkAccountId(root), "qw-1");
  assert.deepEqual(qwenworkAccountEnv("qwenwork", "", root), { CAREER_OPS_QWENWORK_ACCOUNT: "qw-1" });
  assert.equal(setActiveQwenworkAccount("qw-99", root), false);
  assert.equal(setActiveQwenworkAccount("default", root), true);
  assert.equal(setActiveQwenworkAccount("qw-1", root), true);

  assert.equal(hasQwenworkAccount("qw-1", root), true);
  assert.equal(hasQwenworkAccount("default", root), true);
  assert.equal(hasQwenworkAccount("qw-99", root), false);

  assert.equal(removeQwenworkAccount("qw-1", root), true);
  assert.equal(getActiveQwenworkAccountId(root), "default", "移除当前账号后回落到默认账号");
  assert.equal(removeQwenworkAccount("qw-1", root), false);
  assert.ok(fs.existsSync(qwenworkAccountHome("qw-1", root)), "隔离目录保留");
  assert.equal(listQwenworkAccounts(root, { defaultDir }).length, 1);
});
