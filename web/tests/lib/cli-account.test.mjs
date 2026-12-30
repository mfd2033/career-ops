// AI 引擎「当前账号」的适配器与接线守卫。
//
// 分两层：
//   1. 纯逻辑/服务端函数直接导入（cli-account-shared.mjs / cli-account.mjs），
//      用注入的 exec/readFile 覆盖「状态命令优先、身份文件兜底、都答不上就不装」；
//   2. 路由与配置页是 TS/TSX，node --test 导不进来，按源码断言（与
//      config-model-refresh.test.mjs 同一取舍），只取代码片段，不拿注释当证据。
//
// 钉住的行为：
//   • 只有 claude / qoder-cn / codex 有账号适配器，其他引擎一律 supported:false；
//   • 账号读取绝不回传 token/密钥字段；
//   • 状态命令说未登录时，过期的身份文件不能把它翻回已登录；
//   • 命令与文件都答不上 → loggedIn:null（页面给重试），不冒充未登录；
//   • 切换账号的 argv 走白名单，页面调用两个新端点，正文有 live region。
//
// Run:  node --test web/tests/lib/cli-account.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  hasCliAccount,
  hasCliTui,
  cleanAccountName,
  parseClaudeStatus,
  parseClaudeIdentity,
  parseQoderStatus,
  parseCodexStatus,
  parseCodexAuth,
  switchAccountArgv,
  openTuiArgv,
} from "../../src/lib/cli-account-shared.mjs";
import { readCliAccount } from "../../src/lib/cli-account.mjs";
import { ensureLauncherFile, SESSION_LAUNCHER_CMD } from "../../src/lib/cli-session.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "../..");
const read = (p) => fs.readFileSync(path.join(WEB, p), "utf8").replace(/\r\n/g, "\n");

/** 注入用的假 exec：把 argv 记下来，按调用方给的 stdout 返回。 */
function fakeExec(stdout) {
  const calls = [];
  const exec = async (file, args) => {
    calls.push({ file, args });
    if (stdout instanceof Error) throw stdout;
    return stdout;
  };
  exec.calls = calls;
  return exec;
}

/** 注入用的假文件读取：只认给到的几个文件名后缀。 */
function fakeRead(files) {
  const reads = [];
  const readFile = (file) => {
    reads.push(file);
    const base = path.basename(file);
    return Object.hasOwn(files, base) ? files[base] : null;
  };
  readFile.reads = reads;
  return readFile;
}

// ── 适配器清单 ───────────────────────────────────────────────────────────────

test("only the three verified engines have an account adapter", () => {
  for (const id of ["claude", "qoder-cn", "codex"]) assert.equal(hasCliAccount(id), true, `${id} 应有适配器`);
  for (const id of ["opencode", "gemini", "qwen", "copilot", "grok", "antigravity", "codebuddy", "", null]) {
    assert.equal(hasCliAccount(id), false, `${String(id)} 不应有适配器`);
  }
});

test("switchAccountArgv only builds whitelisted login commands", () => {
  assert.deepEqual(switchAccountArgv("claude", "C:\\cc\\claude.exe"), ["C:\\cc\\claude.exe", "auth", "login"]);
  assert.deepEqual(switchAccountArgv("qoder-cn", "/bin/qoderclicn"), ["/bin/qoderclicn", "login"]);
  assert.deepEqual(switchAccountArgv("codex", "/bin/codex"), ["/bin/codex", "login"]);
  assert.equal(switchAccountArgv("opencode", "/bin/opencode"), null, "无适配器的引擎不能拼命令");
  assert.equal(switchAccountArgv("claude", ""), null, "没有 binPath 不能拼命令");
});

test("account names are cleaned and capped before they reach the UI", () => {
  assert.equal(cleanAccountName("  小Dimoo\n"), "小Dimoo");
  assert.equal(cleanAccountName(""), null);
  assert.equal(cleanAccountName(null), null);
  assert.equal(cleanAccountName("a".repeat(200)).length, 80);
});

test("only codebuddy gets a bare terminal entry, not a login command", () => {
  assert.equal(hasCliTui("codebuddy"), true);
  for (const id of ["claude", "qoder-cn", "codex", "opencode", "", null]) {
    assert.equal(hasCliTui(id), false, `${String(id)} 不应只有终端入口`);
  }
  assert.deepEqual(openTuiArgv("codebuddy", "C:\\cb\\codebuddy"), ["C:\\cb\\codebuddy"], "裸启动，不代输命令");
  assert.equal(openTuiArgv("claude", "/bin/claude"), null, "有登录子命令的引擎不走裸终端");
  assert.equal(openTuiArgv("codebuddy", ""), null, "没有 binPath 不能拼命令");
});

// ── 输出解析 ─────────────────────────────────────────────────────────────────

test("claude auth status maps only the two known auth methods", () => {
  assert.deepEqual(parseClaudeStatus('{"loggedIn":true,"authMethod":"oauth_token"}'), {
    loggedIn: true,
    name: null,
    method: "oauth",
  });
  assert.deepEqual(parseClaudeStatus('{"loggedIn":true,"authMethod":"api_key"}'), {
    loggedIn: true,
    name: null,
    method: "api_key",
  });
  assert.equal(parseClaudeStatus('{"loggedIn":true,"authMethod":"something-new"}').method, null, "未知方式不猜");
  assert.deepEqual(parseClaudeStatus('{"loggedIn":false}'), { loggedIn: false, name: null, method: null });
  assert.equal(parseClaudeStatus("not json"), null);
  assert.equal(parseClaudeStatus('{"authMethod":"oauth_token"}'), null, "缺 loggedIn 不能当成已登录");
});

test("claude identity comes from oauthAccount.emailAddress only", () => {
  assert.deepEqual(parseClaudeIdentity('{"oauthAccount":{"emailAddress":"a@b.com"}}'), { name: "a@b.com" });
  assert.deepEqual(parseClaudeIdentity('{"oauthAccount":{"email":"c@d.com"}}'), { name: "c@d.com" });
  assert.equal(parseClaudeIdentity('{"projects":{}}'), null);
  assert.equal(parseClaudeIdentity("broken"), null);
});

test("qoder status reads username and browser login", () => {
  assert.deepEqual(
    parseQoderStatus('{"logged_in":true,"username":"小Dimoo","login_method":"browser"}'),
    { loggedIn: true, name: "小Dimoo", method: "browser" },
  );
  assert.deepEqual(parseQoderStatus('{"logged_in":false}'), { loggedIn: false, name: null, method: null });
  assert.equal(parseQoderStatus("{}"), null);
});

test("codex status treats 'not logged in' as logged out, never as logged in", () => {
  assert.deepEqual(parseCodexStatus("Not logged in"), { loggedIn: false, name: null, method: null });
  assert.deepEqual(parseCodexStatus("Logged in as dev@example.com"), {
    loggedIn: true,
    name: "dev@example.com",
    method: "chatgpt",
  });
  assert.equal(parseCodexStatus("Authenticated with API key").method, "api_key");
  assert.equal(parseCodexStatus("whatever"), null);
  assert.equal(parseCodexStatus(""), null);
});

test("codex auth.json is judged by credentials, not by file existence", () => {
  assert.deepEqual(parseCodexAuth('{"tokens":{"access_token":"x"}}'), {
    loggedIn: true,
    name: null,
    method: "chatgpt",
  });
  assert.deepEqual(parseCodexAuth('{"OPENAI_API_KEY":"sk-x"}'), { loggedIn: true, name: null, method: "api_key" });
  assert.equal(parseCodexAuth("{}"), null, "空对象不能当成已登录");
  assert.equal(parseCodexAuth(""), null);
});

// ── readCliAccount：优先级与兜底 ─────────────────────────────────────────────

test("an engine without an adapter never spawns anything", async () => {
  const exec = fakeExec("{}");
  const result = await readCliAccount({ cliId: "opencode", binPath: "/bin/opencode", exec, readFile: fakeRead({}) });
  assert.deepEqual(result, { supported: false });
  assert.equal(exec.calls.length, 0, "无适配器的引擎不该起子进程");
});

test("claude: status wins, identity file supplies the missing name", async () => {
  const exec = fakeExec('{"loggedIn":true,"authMethod":"oauth_token","accessToken":"SECRET"}');
  const readFile = fakeRead({ ".claude.json": '{"oauthAccount":{"emailAddress":"a@b.com"},"userID":"u"}' });
  const result = await readCliAccount({ cliId: "claude", binPath: "/bin/claude", exec, readFile, home: "/home/u" });
  assert.deepEqual(result, { supported: true, loggedIn: true, name: "a@b.com", method: "oauth" });
  assert.ok(!JSON.stringify(result).includes("SECRET"), "结果里绝不能出现 token");
  assert.deepEqual(exec.calls[0].args, ["auth", "status", "--json"]);
});

test("claude: a stale oauthAccount cannot flip the command's logged-out answer", async () => {
  const exec = fakeExec('{"loggedIn":false}');
  const readFile = fakeRead({ ".claude.json": '{"oauthAccount":{"emailAddress":"old@b.com"}}' });
  const result = await readCliAccount({ cliId: "claude", binPath: "/bin/claude", exec, readFile, home: "/home/u" });
  assert.deepEqual(result, { supported: true, loggedIn: false, name: null, method: null });
});

test("claude: a failing status command falls back to the identity file", async () => {
  const exec = fakeExec(new Error("spawn failed"));
  const readFile = fakeRead({ ".claude.json": '{"oauthAccount":{"emailAddress":"a@b.com"}}' });
  const result = await readCliAccount({ cliId: "claude", binPath: "/bin/claude", exec, readFile, home: "/home/u" });
  assert.deepEqual(result, { supported: true, loggedIn: true, name: "a@b.com", method: "oauth" });
});

test("qoder: username comes from the status command; failure stays unreadable", async () => {
  const ok = await readCliAccount({
    cliId: "qoder-cn",
    binPath: "/bin/qoderclicn",
    exec: fakeExec('{"logged_in":true,"username":"小Dimoo","login_method":"browser"}'),
    readFile: fakeRead({}),
  });
  assert.deepEqual(ok, { supported: true, loggedIn: true, name: "小Dimoo", method: "browser" });

  const broken = await readCliAccount({
    cliId: "qoder-cn",
    binPath: "/bin/qoderclicn",
    exec: fakeExec(new Error("timeout")),
    readFile: fakeRead({}),
  });
  assert.deepEqual(broken, { supported: true, loggedIn: null, name: null, method: null, code: "probe-failed" });
});

test("codex: auth.json is the fallback, but the command still wins when it answers", async () => {
  const fallback = await readCliAccount({
    cliId: "codex",
    binPath: "/bin/codex",
    exec: fakeExec(new Error("no such subcommand")),
    readFile: fakeRead({ "auth.json": '{"tokens":{"account_id":"acc_1"}}' }),
    home: "/home/u",
  });
  assert.deepEqual(fallback, { supported: true, loggedIn: true, name: null, method: "chatgpt" });

  const commandWins = await readCliAccount({
    cliId: "codex",
    binPath: "/bin/codex",
    exec: fakeExec("Not logged in"),
    readFile: fakeRead({ "auth.json": '{"tokens":{"account_id":"acc_1"}}' }),
    home: "/home/u",
  });
  assert.deepEqual(commandWins, { supported: true, loggedIn: false, name: null, method: null });
});

test("readCliAccount never throws when both sources fail", async () => {
  const result = await readCliAccount({
    cliId: "codex",
    binPath: "/bin/codex",
    exec: fakeExec(new Error("boom")),
    readFile: fakeRead({}),
    home: "/home/u",
  });
  assert.deepEqual(result, { supported: true, loggedIn: null, name: null, method: null, code: "probe-failed" });
});

// ── 启动器：两个入口共用一份写入实现 ─────────────────────────────────────────

test("ensureLauncherFile writes once, skips identical content, rewrites when tampered", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "career-ops-launcher-"));
  try {
    const file = ensureLauncherFile(dir, "switch-account.cmd");
    assert.equal(fs.readFileSync(file, "utf8"), SESSION_LAUNCHER_CMD);
    const mtime = fs.statSync(file).mtimeMs;
    ensureLauncherFile(dir, "switch-account.cmd");
    assert.equal(fs.statSync(file).mtimeMs, mtime, "内容未变不应重写");
    fs.writeFileSync(file, "broken", "utf8");
    ensureLauncherFile(dir, "switch-account.cmd");
    assert.equal(fs.readFileSync(file, "utf8"), SESSION_LAUNCHER_CMD, "内容变了必须覆盖回正确版本");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 接线：两条路由 + 配置页 + 文案 ──────────────────────────────────────────

test("GET /api/clis/account guards unknown engines and not-installed ones", () => {
  const route = read("src/app/api/clis/account/route.ts");
  assert.ok(route.includes("hasCliAccount(cliId)"), "缺少适配器白名单守卫");
  assert.ok(route.includes('status: 400'), "未知引擎必须 400");
  assert.ok(route.includes("resolveCli(cliId)"), "没有复用派发/检测的引擎解析");
  assert.ok(route.includes('status: 409'), "未安装必须 409");
  assert.ok(route.includes("readCliAccount({ cliId, binPath: resolved.binPath })"), "路由没有调用账号读取");
});

test("POST /api/clis/switch-account spawns the whitelisted login in a terminal", () => {
  const route = read("src/app/api/clis/switch-account/route.ts");
  assert.ok(route.includes("switchAccountArgv(cliId, resolved.binPath)"), "登录命令必须走白名单构造");
  assert.ok(route.includes('process.platform !== "win32"'), "非 Windows 平台必须明确拒绝");
  assert.ok(route.includes("ensureLauncherFile("), "启动器写入必须与会话恢复共用实现");
  assert.ok(route.includes('spawn("cmd.exe"'), "必须在可见终端里打开登录流程");
  assert.ok(route.includes("detached: true"), "拉起终端必须 detached，不能拖住请求");
  assert.ok(route.includes("status: 202"), "fire-and-forget 契约应返回 202");
});

test("the config page reads the account only for adapter engines and wires both endpoints", () => {
  const form = read("src/components/config-form.tsx");
  assert.ok(form.includes("hasCliAccount(cliId)"), "页面没有按适配器清单收口");
  assert.ok(form.includes("/api/clis/account?cli="), "没有调用账号读取端点");
  assert.ok(form.includes('"/api/clis/switch-account"'), "没有调用切换账号端点");
  assert.ok(form.includes('role="status"'), "切换后的提示不是 live region");
  assert.ok(form.includes('aria-live="polite"'), "提示缺少 aria-live");
  assert.ok(form.includes("accountTarget.current !== targetCliId"), "快速切换工具时旧响应会覆盖新账号");
  // 账号行只在「有适配器 + 已安装」时出现：未安装引擎去读账号只会得到 409。
  assert.ok(
    form.includes("{accountSupported && selectedCli?.installed && ("),
    "账号行没有按「有适配器且已安装」收口",
  );
});

test("POST /api/clis/open-tui opens a whitelisted interactive terminal", () => {
  const route = read("src/app/api/clis/open-tui/route.ts");
  assert.ok(route.includes("hasCliTui(cliId)"), "缺少终端入口白名单守卫");
  assert.ok(route.includes("openTuiArgv(cliId, resolved.binPath)"), "启动命令必须走白名单构造");
  assert.ok(route.includes('process.platform !== "win32"'), "非 Windows 平台必须明确拒绝");
  assert.ok(route.includes("ensureLauncherFile("), "启动器写入必须与会话恢复共用实现");
  assert.ok(route.includes('spawn("cmd.exe"'), "必须在可见终端里打开交互会话");
  assert.ok(route.includes("detached: true"), "拉起终端必须 detached，不能拖住请求");
  assert.ok(route.includes("status: 202"), "fire-and-forget 契约应返回 202");
});

// 回归（2026-12-17）：binPath 可以是无扩展名的 node 脚本（CodeBuddy 走 npm 全局 bin），
// 直接落进 .cmd 启动器就是「不是内部或外部命令」。三条拉起终端的路由都必须先过
// launcherCommand 换成「解释器 + 脚本路径」，否则同一个坑会换个入口再踩一次。
test("every launcher-spawning route expands the entry before cmd sees it", () => {
  for (const route of [
    "src/app/api/clis/open-tui/route.ts",
    "src/app/api/clis/switch-account/route.ts",
    "src/app/api/open-cli-session/route.ts",
  ]) {
    const source = read(route);
    assert.ok(source.includes("launcherCommand("), `${route} 没有过 launcherCommand，node 脚本入口会在 cmd 里失败`);
    assert.ok(source.includes("...command.args"), `${route} 没有把展开后的参数交给启动器`);
    assert.ok(source.includes("...command.env"), `${route} 丢了 ELECTRON_RUN_AS_NODE，托盘里跑不起来`);
    assert.equal(source.includes("launcher, ...argv}"), false, `${route} 仍在把原始 argv 交给 cmd`);
  }
});

test("the config page shows CodeBuddy's account panel (terminal entry inside it)", () => {
  const form = read("src/components/config-form.tsx");
  assert.ok(form.includes("hasCliTui(cliId)"), "页面没有按终端入口清单收口");
  assert.ok(form.includes("<CodebuddyAccountsPanel />"), "页面没有挂 CodeBuddy 账号面板");
  const panel = read("src/components/codebuddy-accounts.tsx");
  assert.ok(panel.includes('"/api/clis/open-tui"'), "没有调用打开终端端点");
  assert.ok(panel.includes('"/api/codebuddy-accounts"'), "没有调用账号登记表接口");
  assert.ok(panel.includes('role="status"'), "操作后的提示不是 live region");
  assert.ok(panel.includes('role="radiogroup"'), "账号列表不是单选组");
});

test("every account string exists in both languages", () => {
  const dict = read("src/lib/i18n/clusters/config.ts");
  const zhStart = dict.indexOf("export const zh");
  assert.ok(zhStart > 0, "找不到中文词条块");
  const zhBlock = dict.slice(zhStart);
  const keys = [
    "config.accountLabel",
    "config.accountLoading",
    "config.accountLoggedIn",
    "config.accountLoggedOut",
    "config.accountLoggedOutHint",
    "config.accountUnreadable",
    "config.accountUnreadableHint",
    "config.accountNoName",
    "config.accountRefresh",
    "config.accountRetry",
    "config.accountSwitch",
    "config.accountSignIn",
    "config.accountSwitched",
    "config.accountSwitchFailed",
    "config.accountMethodBrowser",
    "config.accountMethodOauth",
    "config.accountMethodApiKey",
    "config.accountMethodChatgpt",
    "config.tuiAccountLabel",
    "config.tuiAccountValue",
    "config.tuiAccountHint",
    "config.tuiOpen",
    "config.tuiOpened",
    "config.tuiOpenFailed",
    "config.cbAccountsTitle",
    "config.cbAccountsLoading",
    "config.cbAccountsUnreadable",
    "config.cbAccountsRetry",
    "config.cbAccountsRefresh",
    "config.cbAccountsSignedIn",
    "config.cbAccountsNotSignedIn",
    "config.cbAccountsDefault",
    "config.cbAccountsInUse",
    "config.cbAccountsOpenTui",
    "config.cbAccountsRemove",
    "config.cbAccountsAddPlaceholder",
    "config.cbAccountsAdd",
    "config.cbAccountsTuiHint",
    "config.cbAccountsOpened",
    "config.cbAccountsOpenFailed",
    "config.cbAccountsSaveFailed",
    "config.cbAccountsRemoved",
  ];
  for (const key of keys) {
    assert.ok(dict.includes(`"${key}"`), `缺 ${key} 英文键`);
    assert.ok(zhBlock.includes(`"${key}"`), `缺 ${key} 中文键`);
  }
});
