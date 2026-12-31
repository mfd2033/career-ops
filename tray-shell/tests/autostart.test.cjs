"use strict";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  AUTOSTART_FLAG,
  LOGIN_ITEM_NAME,
  createAutostart,
  isAutostartLaunch,
  loginItemOptions,
} = require("../src/autostart.cjs");

test("开机自启拉起的进程带 --autostart 标记", () => {
  assert.equal(isAutostartLaunch(["CareerDashboardTray.exe", AUTOSTART_FLAG]), true);
  assert.equal(isAutostartLaunch(["CareerDashboardTray.exe"]), false);
  assert.equal(isAutostartLaunch(null), false);
});

test("打包态只带静默标记，开发态补上应用目录", () => {
  const packaged = loginItemOptions({ packaged: true, exePath: "C:\\tray\\CareerDashboardTray.exe", appRoot: "C:\\tray\\resources\\app" });
  assert.deepEqual(packaged, { name: LOGIN_ITEM_NAME, path: "C:\\tray\\CareerDashboardTray.exe", args: [AUTOSTART_FLAG] });

  const dev = loginItemOptions({ packaged: false, exePath: "C:\\electron.exe", appRoot: "C:\\repo\\tray-shell" });
  assert.deepEqual(dev, { name: LOGIN_ITEM_NAME, path: "C:\\electron.exe", args: ["C:\\repo\\tray-shell", AUTOSTART_FLAG] });
});

function fakeApp() {
  const state = { openAtLogin: false };
  const calls = [];
  return {
    state,
    calls,
    getLoginItemSettings: (options) => {
      calls.push({ method: "get", options });
      // 模拟 Windows 带启动参数时的真实返回：openAtLogin 恒为 false，只认 executableWillLaunchAtLogin。
      return { openAtLogin: false, executableWillLaunchAtLogin: state.openAtLogin };
    },
    setLoginItemSettings: (options) => {
      calls.push({ method: "set", options });
      state.openAtLogin = options.openAtLogin === true;
    },
  };
}

test("勾选写入 HKCU 登录项，取消即关闭，读写选项一致", () => {
  const app = fakeApp();
  const autostart = createAutostart({
    app,
    packaged: true,
    exePath: "C:\\tray\\CareerDashboardTray.exe",
    appRoot: "C:\\tray\\resources\\app",
  });

  assert.equal(autostart.isEnabled(), false);
  assert.deepEqual(autostart.setEnabled(true), { ok: true, enabled: true });
  assert.equal(app.state.openAtLogin, true);
  assert.equal(autostart.isEnabled(), true);

  const writeCall = app.calls.find((call) => call.method === "set");
  assert.equal(writeCall.options.name, LOGIN_ITEM_NAME);
  assert.equal(writeCall.options.path, "C:\\tray\\CareerDashboardTray.exe");
  assert.deepEqual(writeCall.options.args, [AUTOSTART_FLAG]);
  assert.equal(writeCall.options.openAtLogin, true);

  assert.deepEqual(autostart.setEnabled(false), { ok: true, enabled: false });
  assert.equal(app.state.openAtLogin, false);
});

test("写启动项失败时返回错误并回读真实状态，不抛异常", () => {
  const app = fakeApp();
  app.setLoginItemSettings = () => {
    throw new Error("拒绝访问");
  };
  const autostart = createAutostart({ app, packaged: true, exePath: "C:\\tray\\CareerDashboardTray.exe", appRoot: "C:\\tray\\resources\\app" });
  const result = autostart.setEnabled(true);
  assert.equal(result.ok, false);
  assert.equal(result.enabled, false);
  assert.match(result.error, /拒绝访问/);
});

test("读启动项异常时按未开启处理", () => {
  const app = fakeApp();
  app.getLoginItemSettings = () => {
    throw new Error("注册表不可读");
  };
  const autostart = createAutostart({ app, packaged: true, exePath: "C:\\tray\\CareerDashboardTray.exe", appRoot: "C:\\tray\\resources\\app" });
  assert.equal(autostart.isEnabled(), false);
});

test("主进程接线：托盘菜单是勾选项，且开机自启时不自动打开浏览器", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "main.cjs"), "utf8");
  const menu = source.slice(source.indexOf("function buildTrayMenu()"), source.indexOf("function setAutostart("));
  assert.match(menu, /label:\s*"开机自启"/);
  assert.match(menu, /type:\s*"checkbox"/);
  assert.match(menu, /checked:\s*autostart \? autostart\.isEnabled\(\)/);
  assert.match(source, /AUTOSTART_LAUNCH\s*\?\s*\(\)\s*=>\s*sink\.line\([^)]*\)\s*:\s*\(\)\s*=>\s*openDashboard\(\)/);
});
