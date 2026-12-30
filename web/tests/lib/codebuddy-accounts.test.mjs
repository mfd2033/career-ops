// CodeBuddy CLI 多账号：账号登记表 + 每账号独立 home（USERPROFILE 隔离）。
//
// 背景：CLI 的 auth 由 os.homedir() 派生（Windows 读 USERPROFILE），没有 --user-data-dir
// 与切换账号命令。2026-12-29 实测（临时 home + 伪装 auth 文件）：USERPROFILE 指向哪，
// restore-probe 路径与 userId 就来自哪，真实凭据不动。
//
// Run:  node --test tests/lib/codebuddy-accounts.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addCodebuddyAccount,
  codebuddyAccountEnv,
  codebuddyAccountHome,
  codebuddyAuthFile,
  getActiveCodebuddyAccountId,
  hasCodebuddyAccount,
  listCodebuddyAccounts,
  removeCodebuddyAccount,
  resolveCodebuddyAccountId,
  setActiveCodebuddyAccount,
} from "../../src/lib/codebuddy-accounts.mjs";
import { readRequestedEngines } from "../../src/lib/batch-engines.mjs";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-acct-"));
  const defaultHome = path.join(root, "real-home");
  const auth = path.join(defaultHome, ...["AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info"]);
  fs.mkdirSync(path.dirname(auth), { recursive: true });
  fs.writeFileSync(
    auth,
    JSON.stringify({ account: { nickname: "默认甲", uid: "u-default" }, auth: { accessToken: "SECRET-TOKEN-DO-NOT-LEAK" } }),
  );
  return { root, defaultHome };
}

test("默认账号来自真实 home，只暴露展示信息、绝不带 token", () => {
  const { root, defaultHome } = fixture();
  const list = listCodebuddyAccounts(root, { defaultHome });
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], { id: "default", alias: "默认账号", isDefault: true, hasAuth: true, nickname: "默认甲", uid: "u-default" });
  assert.equal(JSON.stringify(list).includes("SECRET-TOKEN"), false);
});

test("新增账号 = 建独立 home（含 auth 目录），未登录时 hasAuth=false", () => {
  const { root, defaultHome } = fixture();
  const a = addCodebuddyAccount("工作号", root);
  assert.equal(a.id, "cb-1");
  assert.equal(fs.existsSync(path.dirname(codebuddyAuthFile(codebuddyAccountHome("cb-1", root)))), true);
  const list = listCodebuddyAccounts(root, { defaultHome });
  assert.equal(list.length, 2);
  assert.equal(list[1].id, "cb-1");
  assert.equal(list[1].alias, "工作号");
  assert.equal(list[1].isDefault, false);
  assert.equal(list[1].hasAuth, false);
  // 第二个账号顺延编号
  assert.equal(addCodebuddyAccount("个人号", root).id, "cb-2");
});

test("别名必填", () => {
  const { root } = fixture();
  assert.throws(() => addCodebuddyAccount("   ", root), /alias required/);
});

test("只有 codebuddy + 已登记的非默认账号才覆盖 USERPROFILE/HOME", () => {
  const { root } = fixture();
  addCodebuddyAccount("工作号", root);
  const home = codebuddyAccountHome("cb-1", root);
  assert.deepEqual(codebuddyAccountEnv("codebuddy", "cb-1", root), { USERPROFILE: home, HOME: home });
  assert.deepEqual(codebuddyAccountEnv("codebuddy", "default", root), {});
  assert.deepEqual(codebuddyAccountEnv("codebuddy", undefined, root), {});
  assert.deepEqual(codebuddyAccountEnv("codebuddy", "cb-999", root), {});
  assert.deepEqual(codebuddyAccountEnv("claude", "cb-1", root), {});
});

test("账号 home 里放了 auth 文件后，列表能读出昵称", () => {
  const { root, defaultHome } = fixture();
  addCodebuddyAccount("工作号", root);
  const auth = codebuddyAuthFile(codebuddyAccountHome("cb-1", root));
  fs.writeFileSync(auth, JSON.stringify({ account: { nickname: "工作号昵称", uid: "u-1" } }));
  const acc = listCodebuddyAccounts(root, { defaultHome }).find((x) => x.id === "cb-1");
  assert.equal(acc.hasAuth, true);
  assert.equal(acc.nickname, "工作号昵称");
  assert.equal(acc.uid, "u-1");
});

test("注销只摘登记（home 目录保留），注销后不再注入 env", () => {
  const { root, defaultHome } = fixture();
  addCodebuddyAccount("工作号", root);
  assert.equal(hasCodebuddyAccount("cb-1", root), true);
  assert.equal(hasCodebuddyAccount("default", root), true);
  assert.equal(hasCodebuddyAccount("cb-404", root), false);
  assert.equal(removeCodebuddyAccount("cb-1", root), true);
  assert.equal(removeCodebuddyAccount("cb-1", root), false);
  assert.equal(hasCodebuddyAccount("cb-1", root), false);
  assert.deepEqual(codebuddyAccountEnv("codebuddy", "cb-1", root), {});
  assert.equal(listCodebuddyAccounts(root, { defaultHome }).length, 1);
  assert.equal(fs.existsSync(codebuddyAccountHome("cb-1", root)), true);
});

test("批量引擎入参透传 accountId（每种引擎一项）", () => {
  assert.deepEqual(
    readRequestedEngines({ engines: [{ cliId: "codebuddy", model: "hy4.1-flash", accountId: "cb-1" }, { cliId: "qwenwork" }] }),
    [{ cliId: "codebuddy", model: "hy4.1-flash", accountId: "cb-1" }, { cliId: "qwenwork" }],
  );
  assert.deepEqual(readRequestedEngines({ cliId: "codebuddy", accountId: "cb-2" }), [{ cliId: "codebuddy", accountId: "cb-2" }]);
});

test("当前账号（activeAccountId）：缺省 accountId 时注入当前账号的 home；切回 default 后不再注入", () => {
  const { root } = fixture();
  addCodebuddyAccount("工作号", root);
  const home = codebuddyAccountHome("cb-1", root);
  assert.equal(getActiveCodebuddyAccountId(root), "default");
  assert.deepEqual(codebuddyAccountEnv("codebuddy", undefined, root), {});
  assert.equal(setActiveCodebuddyAccount("cb-1", root), true);
  assert.equal(getActiveCodebuddyAccountId(root), "cb-1");
  // 缺省 / 空串 → 用当前账号
  assert.deepEqual(codebuddyAccountEnv("codebuddy", undefined, root), { USERPROFILE: home, HOME: home });
  assert.deepEqual(codebuddyAccountEnv("codebuddy", "", root), { USERPROFILE: home, HOME: home });
  // 显式指定 default 时仍是真实 home（不被当前账号覆盖）
  assert.deepEqual(codebuddyAccountEnv("codebuddy", "default", root), {});
  // 无效切换不影响当前值
  assert.equal(setActiveCodebuddyAccount("cb-404", root), false);
  assert.equal(getActiveCodebuddyAccountId(root), "cb-1");
  // 注销当前账号 → 当前账号回到 default
  assert.equal(removeCodebuddyAccount("cb-1", root), true);
  assert.equal(getActiveCodebuddyAccountId(root), "default");
  assert.deepEqual(codebuddyAccountEnv("codebuddy", undefined, root), {});
});

test("resolveCodebuddyAccountId：并发池分桶用的有效账号（缺省 = 当前账号；其它引擎为空）", () => {
  const { root } = fixture();
  addCodebuddyAccount("工作号", root);
  assert.equal(resolveCodebuddyAccountId("codebuddy", undefined, root), "default");
  assert.equal(resolveCodebuddyAccountId("codebuddy", "cb-1", root), "cb-1");
  assert.equal(setActiveCodebuddyAccount("cb-1", root), true);
  assert.equal(resolveCodebuddyAccountId("codebuddy", undefined, root), "cb-1", "缺省跟随当前账号");
  assert.equal(resolveCodebuddyAccountId("codebuddy", "default", root), "default", "显式 default 不被当前账号覆盖");
  assert.equal(resolveCodebuddyAccountId("claude", "cb-1", root), "");
});
