import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 码道 CLI（CodeArts Agent CLI，`codearts`）的运行时布局与派发前准备。
//
// 与 qwenwork / loomy 不同，这里不改 process.env：环境只在 spawn 该引擎时由
// spawn-cli.mjs 合并进去（codeartsSpawnEnv），避免混合批量里把
// OPENCODE_CONFIG / KERNEL_* 泄漏给 opencode / loomy 的 worker。
//
// 安装布局有两种：
//   • 官方安装脚本：~/.codeartsdoer/installers/bin/codearts.exe，数据/配置在 ~/.codeartsdoer；
//   • 本机自定义目录（D:\tools\codearts-cli）：<root>/bin/codearts.exe，
//     数据、配置都在 <root>/{data,config} 下（2026-12-30 装在 D 盘的布局）。
// 两种都由 codeartsInstallLayout 按「<root>/data/cli-data 或 <root>/config 是否存在」判定。

/** 只读 worker 用的自定义代理名（写进 CLI 配置的 agent 段）。 */
export const CODEARTS_READONLY_AGENT = "career-ops-ro";

// 实测（26.12.8.5，2026-12-30）：配置里定义该 agent 后 `codearts run --agent career-ops-ro`
// 只见 read/list/glob/grep/webfetch，要求它写文件时回答 NO_TOOLS、文件未创建。
const READONLY_AGENT_DEF = Object.freeze({
  mode: "primary",
  description: "career-ops read-only worker: read/list/glob/grep/webfetch only",
  tools: Object.freeze({ bash: false, write: false, edit: false, todowrite: false, task: false }),
});

/**
 * 定位码道 CLI 的数据/配置目录。
 *
 * @param {string} binPath - resolveCli 解析出的 codearts.exe 绝对路径
 * @param {string} [accountHome] - 多账号隔离目录（data/codearts-homes/<id>）；给了就用它，
 *   忽略安装目录的默认布局（每个账号独立的 cli-data + state + config）
 */
export function codeartsInstallLayout(binPath, accountHome) {
  if (typeof accountHome === "string" && accountHome.trim()) {
    const home = accountHome.trim();
    return {
      root: home,
      dataDir: path.join(home, "cli-data"),
      stateDir: path.join(home, "state"),
      configDir: path.join(home, "config"),
      configFile: path.join(home, "config", "codearts_cli.json"),
    };
  }
  const exeDir = path.dirname(String(binPath || ""));
  // <root>/bin/codearts.exe → root；<root>/codearts.cmd → root
  const root = path.basename(exeDir).toLowerCase() === "bin" ? path.dirname(exeDir) : exeDir;
  const localData = root && root !== "." && fs.existsSync(path.join(root, "data", "cli-data"));
  const localConfig = root && root !== "." && fs.existsSync(path.join(root, "config"));
  if (localData || localConfig) {
    return {
      root,
      dataDir: path.join(root, "data", "cli-data"),
      stateDir: path.join(root, "data", "state"),
      configDir: path.join(root, "config"),
      configFile: path.join(root, "config", "codearts_cli.json"),
    };
  }
  const homeRoot = path.join(os.homedir(), ".codeartsdoer");
  return {
    root: homeRoot,
    dataDir: path.join(homeRoot, "cli-data"),
    stateDir: path.join(homeRoot, "state"),
    configDir: homeRoot,
    configFile: path.join(homeRoot, "codearts_cli.json"),
  };
}

/**
 * 该引擎子进程需要的环境变量（对齐官方 codearts.cmd 包装器设置的那一组）。
 *
 * @param {string} binPath
 * @param {string} [accountHome] - 多账号隔离目录；给了则数据/配置都指向它
 * @returns {Record<string, string>}
 */
export function codeartsSpawnEnv(binPath, accountHome) {
  const layout = codeartsInstallLayout(binPath, accountHome);
  return {
    SCENARIO: "codeartsdoer",
    PLUGIN_ENV: "hc",
    package_tag: "undefined",
    CODEAGENT_USE_MESSAGE_FEEDBACK: "false",
    OMO_SEND_ANONYMOUS_TELEMETRY: "0",
    KERNEL_DATA_DIR: layout.dataDir,
    KERNEL_STATE_DIR: layout.stateDir,
    KERNEL_CONFIG_DIR: layout.configDir,
    OPENCODE_CHANNEL: "latest",
    OPENCODE_CONFIG: layout.configFile,
    OPENCODE_CONFIG_FILE: "codearts_cli.json,codearts_cli.jsonc",
    OPENCODE_MODE: "tui",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_ALWAYS_NOTIFY_UPDATE: "false",
    CODEARTS_DISABLE_AUTO_UPDATE: "true",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
  };
}

/**
 * 纯函数：确保配置里有只读代理定义（已有则原样保留，不覆盖用户自定义）。
 *
 * @param {unknown} config
 * @returns {{ config: Record<string, any>, changed: boolean }}
 */
export function mergeReadonlyAgent(config) {
  const base = config && typeof config === "object" && !Array.isArray(config) ? config : {};
  const agents = base.agent && typeof base.agent === "object" && !Array.isArray(base.agent) ? base.agent : null;
  if (agents && agents[CODEARTS_READONLY_AGENT]) return { config: base, changed: false };
  return {
    config: {
      ...base,
      agent: { ...(agents ?? {}), [CODEARTS_READONLY_AGENT]: { ...READONLY_AGENT_DEF, tools: { ...READONLY_AGENT_DEF.tools } } },
    },
    changed: true,
  };
}

function normFolder(value) {
  const resolved = path.resolve(String(value));
  const trimmed = resolved.replace(/[\\/]+$/, "") || resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * 纯函数：把 worker 的 cwd 加进 folderTrust 的 trustedFolders。
 * 用户显式把 folderTrust.enabled 设为 false（不受限模式）时不动它。
 *
 * @param {unknown} settings - <dataDir>/settings.json 的内容
 * @param {string[]} folders
 * @returns {{ settings: Record<string, any>, changed: boolean }}
 */
export function ensureTrustedFolders(settings, folders) {
  const next = settings && typeof settings === "object" && !Array.isArray(settings) ? { ...settings } : {};
  const security =
    next.security && typeof next.security === "object" && !Array.isArray(next.security) ? { ...next.security } : {};
  const trust =
    security.folderTrust && typeof security.folderTrust === "object" && !Array.isArray(security.folderTrust)
      ? { ...security.folderTrust }
      : {};
  if (trust.enabled === false) return { settings: next, changed: false };

  const existing = Array.isArray(security.trustedFolders)
    ? security.trustedFolders.filter((v) => typeof v === "string" && v)
    : [];
  const seen = new Set(existing.map(normFolder));
  const added = [...existing];
  let changed = trust.enabled !== true;
  for (const folder of folders) {
    if (typeof folder !== "string" || !folder) continue;
    const key = normFolder(folder);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(folder);
    changed = true;
  }
  if (!changed && added.length === existing.length) return { settings: next, changed: false };
  return {
    settings: {
      ...next,
      security: { ...security, folderTrust: { ...trust, enabled: trust.enabled !== false }, trustedFolders: added },
    },
    changed: true,
  };
}

/**
 * 派发前准备：确保 CLI 配置里有只读代理、且信任无头 worker 的 cwd（仓库根）。
 * 写盘只在内容确实变化时发生；任何一步失败都不抛出（让 CLI 自己报出真实错误）。
 *
 * @param {string} binPath
 * @param {string} [cwd]
 * @param {string} [accountHome] - 多账号隔离目录（缺省 = 安装目录默认布局）
 */
export function prepareCodeartsRuntime(binPath, cwd, accountHome) {
  const layout = codeartsInstallLayout(binPath, accountHome);
  try {
    fs.mkdirSync(layout.dataDir, { recursive: true });
  } catch {
    /* 目录建不出来时交给 CLI 报错 */
  }
  try {
    fs.mkdirSync(path.dirname(layout.configFile), { recursive: true });
    let config = {};
    if (fs.existsSync(layout.configFile)) {
      config = JSON.parse(fs.readFileSync(layout.configFile, "utf8"));
    }
    const merged = mergeReadonlyAgent(config);
    if (merged.changed) fs.writeFileSync(layout.configFile, JSON.stringify(merged.config, null, 2), "utf8");
  } catch {
    // CLI 配置文件损坏时不覆盖它
  }
  try {
    const settingsFile = path.join(layout.dataDir, "settings.json");
    let settings = {};
    if (fs.existsSync(settingsFile)) {
      settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    }
    const folders = [];
    if (typeof cwd === "string" && cwd) {
      folders.push(cwd);
      try {
        const real = fs.realpathSync(cwd);
        if (normFolder(real) !== normFolder(cwd)) folders.push(real);
      } catch {
        /* realpath 拿不到就只信传入的 cwd */
      }
    }
    const result = ensureTrustedFolders(settings, folders);
    if (result.changed) fs.writeFileSync(settingsFile, JSON.stringify(result.settings, null, 2), "utf8");
  } catch {
    // settings.json 损坏时不覆盖它
  }
  return { ok: true, layout, env: codeartsSpawnEnv(binPath, accountHome) };
}
