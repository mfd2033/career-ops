"use strict";

// 开机自启：把托盘壳写进当前用户的登录启动项（HKCU\…\Run），不需要管理员权限。
//
// 关键约定：
//   - 开机拉起时带 --autostart，只起服务并常驻托盘，不自动打开浏览器；
//   - 勾选状态每次现读系统启动项，不在本地存一份假开关；
//   - 开发态（electron.exe 直接跑 tray-shell）要把应用目录一起写进启动参数，
//     打包后 execPath 就是 CareerDashboardTray.exe，只带静默启动标记。

const LOGIN_ITEM_NAME = "CareerDashboardTray";
const AUTOSTART_FLAG = "--autostart";

/** 开机自启拉起的那一次进程（静默启动）。 */
function isAutostartLaunch(argv = process.argv) {
  return Array.isArray(argv) && argv.includes(AUTOSTART_FLAG);
}

/** 传给 Electron loginItem API 的选项（path/args/name 读写必须一致，否则读不回来）。 */
function loginItemOptions({ packaged, exePath, appRoot }) {
  if (packaged) {
    return { name: LOGIN_ITEM_NAME, path: exePath, args: [AUTOSTART_FLAG] };
  }
  return { name: LOGIN_ITEM_NAME, path: exePath, args: [appRoot, AUTOSTART_FLAG] };
}

/**
 * @param {{app: {getLoginItemSettings: Function, setLoginItemSettings: Function},
 *          packaged: boolean, exePath: string, appRoot: string}} opts
 */
function createAutostart({ app, packaged, exePath, appRoot }) {
  const options = loginItemOptions({ packaged, exePath, appRoot });

  function isEnabled() {
    try {
      const settings = app.getLoginItemSettings(options);
      // Windows 上带启动参数时 openAtLogin 会回 false（Electron 实测：注册表值明明在，
      // launchItems 里 args 还被剥成空数组）；executableWillLaunchAtLogin 才反映真实状态。
      return settings.openAtLogin === true || settings.executableWillLaunchAtLogin === true;
    } catch {
      return false;
    }
  }

  function setEnabled(enabled) {
    const value = enabled === true;
    try {
      app.setLoginItemSettings({ ...options, openAtLogin: value });
      return { ok: true, enabled: isEnabled() };
    } catch (error) {
      return { ok: false, enabled: isEnabled(), error: error && error.message ? error.message : String(error) };
    }
  }

  return { isEnabled, setEnabled, options };
}

module.exports = {
  AUTOSTART_FLAG,
  LOGIN_ITEM_NAME,
  createAutostart,
  isAutostartLaunch,
  loginItemOptions,
};
