import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  addQwenworkAccount,
  getActiveQwenworkAccountId,
  hasQwenworkAccount,
  isQwenworkAuthExpired,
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

// 测试不碰真实 DPAPI/加密：快照文件用明文 JSON 当 auth-v2.dat，readInfo 直接读它，
// 只验证「复制哪些文件 / 去重更新 / 未登录不建账号 / 列表展示」这些业务行为。
function writeFakeLogin(dir, info) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "Local State"), "fake-local-state-key", "utf8");
  fs.writeFileSync(path.join(dir, "auth-v2.dat"), JSON.stringify(info), "utf8");
}

function fakeReadInfo(dir) {
  const file = path.join(dir, "auth-v2.dat");
  if (!fs.existsSync(file)) return { hasAuth: false, name: "", username: "" };
  let info;
  try {
    info = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { hasAuth: false, name: "", username: "" };
  }
  if (!info || typeof info.token !== "string" || !info.token) {
    return { hasAuth: false, name: "", username: "" };
  }
  return {
    hasAuth: true,
    name: typeof info.name === "string" ? info.name : "",
    username: typeof info.username === "string" ? info.username : "",
    ...(info.expired === true ? { expired: true } : {}),
  };
}

test("初始只有默认账号：目录不存在或未登录时 hasAuth=false，active=default", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  const list = listQwenworkAccounts(root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "default");
  assert.equal(list[0].isDefault, true);
  assert.equal(list[0].hasAuth, false);
  assert.equal(getActiveQwenworkAccountId(root), "default");
  assert.deepEqual(readQwenworkAccountInfo(path.join(root, "missing")), { hasAuth: false, name: "", username: "" });
});

test("isQwenworkAuthExpired: 过去时间已过期，未来时间/缺失/垃圾值按未过期", () => {
  assert.equal(isQwenworkAuthExpired("2020-01-01T00:00:00.000Z"), true);
  assert.equal(isQwenworkAuthExpired("2999-01-01T00:00:00.000Z"), false);
  assert.equal(isQwenworkAuthExpired(undefined), false);
  assert.equal(isQwenworkAuthExpired(""), false);
  assert.equal(isQwenworkAuthExpired("not-a-date"), false);
});

test("未登录时保存：返回 no-auth，不建空账号", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  const result = addQwenworkAccount("工作号", root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no-auth");
  assert.equal(listQwenworkAccounts(root, { defaultDir, readInfo: fakeReadInfo }).length, 1);
});

test("保存当前登录为新账号：复制 Local State 与 auth 快照，别名可空，不改当前使用", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  writeFakeLogin(defaultDir, { token: "fake-token", name: "张三", username: "zhangsan" });

  const first = addQwenworkAccount("", root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(first.ok, true);
  assert.equal(first.updated, false);
  assert.equal(first.account.id, "qw-1");
  assert.equal(first.account.alias, "千问办公 1");
  const home = qwenworkAccountHome("qw-1", root);
  assert.ok(fs.existsSync(path.join(home, "Local State")), "快照应带 Local State");
  assert.ok(fs.existsSync(path.join(home, "auth-v2.dat")), "快照应带 auth-v2.dat");
  assert.equal(getActiveQwenworkAccountId(root), "default", "保存账号不应自动改当前使用");

  writeFakeLogin(defaultDir, { token: "fake-token-2", name: "李四", username: "lisi" });
  const second = addQwenworkAccount({ alias: "  工作号  " }, root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(second.ok, true);
  assert.equal(second.account.id, "qw-2");
  assert.equal(second.account.alias, "工作号");

  const list = listQwenworkAccounts(root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((a) => a.id), ["default", "qw-1", "qw-2"]);
  assert.equal(list[2].alias, "工作号");
  assert.equal(list[1].hasAuth, true);
  assert.equal(list[1].name, "张三");
  assert.equal(list[1].username, "zhangsan");
  assert.ok(!Object.keys(list[1]).includes("token"), "账号列表不能含 token 字段");
  assert.ok(!JSON.stringify(list).includes("fake-token"), "账号列表不能含 token 值");
});

test("同一用户名重复保存：覆盖原快照、不重复建档、保留原别名，并清掉源里已不存在的 auth 文件", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  writeFakeLogin(defaultDir, { token: "fake-token", name: "张三", username: "zhangsan" });
  const first = addQwenworkAccount("工作号", root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(first.ok, true);
  const home = qwenworkAccountHome("qw-1", root);
  fs.writeFileSync(path.join(home, "auth.dat"), "stale", "utf8");

  writeFakeLogin(defaultDir, { token: "fake-token-refreshed", name: "张三新", username: "zhangsan" });
  const again = addQwenworkAccount("换个名字", root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(again.ok, true);
  assert.equal(again.updated, true);
  assert.equal(again.account.id, "qw-1");
  assert.equal(again.account.alias, "工作号", "更新登录态不改原别名");

  const list = listQwenworkAccounts(root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(list.length, 2, "不应重复建档");
  assert.equal(list[1].name, "张三新");
  assert.ok(!fs.existsSync(path.join(home, "auth.dat")), "源里没有的旧 auth 文件应清掉");
});

test("旧版遗留的空快照：保存登录态时复用原账号填快照，不重复建档", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  const home = qwenworkAccountHome("qw-1", root);
  fs.mkdirSync(home, { recursive: true });
  const storeFile = path.join(root, "data", "qwenwork-accounts.json");
  fs.mkdirSync(path.dirname(storeFile), { recursive: true });
  fs.writeFileSync(
    storeFile,
    JSON.stringify({ activeAccountId: "default", accounts: [{ id: "qw-1", alias: "旧号" }] }),
    "utf8",
  );
  writeFakeLogin(defaultDir, { token: "fake-token", name: "张三", username: "zhangsan" });

  const result = addQwenworkAccount("新别名", root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(result.ok, true);
  assert.equal(result.updated, true);
  assert.equal(result.account.id, "qw-1");
  assert.equal(result.account.alias, "旧号", "复用已有账号时保留原别名");
  const list = listQwenworkAccounts(root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(list.length, 2);
  assert.equal(list[1].hasAuth, true);
});

test("过期快照：列表项带 expired=true", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  writeFakeLogin(defaultDir, { token: "fake-token", name: "张三", username: "zhangsan", expired: true });
  const saved = addQwenworkAccount("旧号", root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(saved.ok, true);
  const list = listQwenworkAccounts(root, { defaultDir, readInfo: fakeReadInfo });
  assert.equal(list[0].expired, true);
  assert.equal(list[1].expired, true);
});

test("userData 目录 / 派发环境：default 沿用本机目录且无标记，保存账号带快照目录与账号标记", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  writeFakeLogin(defaultDir, { token: "fake-token", name: "张三", username: "zhangsan" });
  assert.equal(addQwenworkAccount("工作号", root, { defaultDir, readInfo: fakeReadInfo }).ok, true);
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

test("切换 / 移除账号：移除当前账号回落到 default，快照目录保留；未知 id 拒绝", (t) => {
  const { root, defaultDir } = withTempRoot(t);
  writeFakeLogin(defaultDir, { token: "fake-token", name: "张三", username: "zhangsan" });
  assert.equal(addQwenworkAccount("工作号", root, { defaultDir, readInfo: fakeReadInfo }).ok, true);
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
  assert.ok(fs.existsSync(qwenworkAccountHome("qw-1", root)), "快照目录保留");
  assert.equal(listQwenworkAccounts(root, { defaultDir, readInfo: fakeReadInfo }).length, 1);
});
