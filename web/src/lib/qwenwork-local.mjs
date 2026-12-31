// qwenwork-local.mjs — 千问办公（QwenWorkCN）引擎的「本地布局发现 + 目录解析」纯模块。
//
// 千问办公是一个 Electron 壳，真正的 agent 运行时是它捆绑的 qwen-code
// （gemini-cli 体系），落点形如：
//   <安装根>\<版本>\resources\agent-sdk\components\qwencode\<qc 版本>\runtime\qwen-code\cli.js
// 版本目录会随升级变化，所以不能写死路径，必须按布局发现。这里只做「文件在哪」，
// 不碰账号/密钥（那是 qwenwork-runtime.mjs 的事）。放在单独文件是为了能脱离
// Electron/网络被单测直接 import（只依赖 node:fs/path/os）。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/** qwen-code 的默认模型 key（千问办公目录里 is_default 的那一项通常就是它）。 */
export const QWENWORK_DEFAULT_MODEL = "flash";

/**
 * 候选安装根目录（Windows，按优先级）。
 *
 * 用户在任务里给的本机路径是 F:\QwenWorkCN，但安装器允许自选盘符/目录，所以除它之外
 * 再兜几个常见落点；也允许 QWENWORK_HOME 环境变量直接指定（便于自定义安装）。
 *
 * @returns {string[]}
 */
export function qwenworkInstallRoots() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const programFiles = process.env.ProgramFiles || process.env.PROGRAMFILES || "C:\\Program Files";
  const roots = [];
  const envRoot = typeof process.env.QWENWORK_HOME === "string" ? process.env.QWENWORK_HOME.trim() : "";
  if (envRoot) roots.push(envRoot);
  roots.push(
    "F:\\QwenWorkCN",
    path.join(localAppData, "Programs", "QwenWorkCN"),
    path.join(localAppData, "QwenWorkCN"),
    path.join(programFiles, "QwenWorkCN"),
  );
  return [...new Set(roots.filter(Boolean))];
}

/**
 * 从一个 engine-runtime-manifest.json 推出 qwen-code 运行时目录。
 * manifest 里 engines.qwencode.version 就是 components/qwencode 下的子目录名，
 * 比遍历目录更精确（多个版本共存时不会选到旧的）。目录里必须真的有 cli.js。
 *
 * @param {string} manifestPath
 * @returns {string | null}
 */
function resolveCliDirFromManifest(manifestPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return null;
  }
  const version = parsed?.engines?.qwencode?.version;
  if (typeof version !== "string" || !version) return null;
  const dir = path.join(path.dirname(manifestPath), "components", "qwencode", version, "runtime", "qwen-code");
  return fs.existsSync(path.join(dir, "cli.js")) ? dir : null;
}

/**
 * manifest 缺失/损坏时的兜底：扫 components/qwencode/*\/runtime/qwen-code，
 * 只保留真正含 cli.js 的目录。
 *
 * @param {string} agentSdkDir
 * @returns {string[]}
 */
function scanQwencodeDirs(agentSdkDir) {
  const base = path.join(agentSdkDir, "components", "qwencode");
  let versions;
  try {
    versions = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  return versions
    .map((v) => path.join(base, v, "runtime", "qwen-code"))
    .filter((d) => fs.existsSync(path.join(d, "cli.js")));
}

/**
 * 找到所有含 qwen-code cli.js 的运行时目录（去重）。
 *
 * `rootOverride` 优先：给了就只看那一个根（测试用 fixture、或某天接入 ADR-0097
 * 「指定目录」时直接复用）；CllSpec 的 fallbackDirs 会传空、走默认候选根。
 *
 * @param {string} [rootOverride]
 * @returns {string[]}
 */
export function qwenworkRuntimeDirs(rootOverride) {
  const roots = rootOverride ? [rootOverride] : qwenworkInstallRoots();
  const out = [];
  for (const root of roots) {
    let versionDirs;
    try {
      versionDirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue; // 该根不存在——正常，继续下一个
    }
    for (const version of versionDirs) {
      const agentSdkDir = path.join(root, version, "resources", "agent-sdk");
      if (!fs.existsSync(agentSdkDir)) continue;
      const fromManifest = resolveCliDirFromManifest(path.join(agentSdkDir, "engine-runtime-manifest.json"));
      if (fromManifest) out.push(fromManifest);
      else out.push(...scanQwencodeDirs(agentSdkDir));
    }
  }
  return [...new Set(out)];
}

/**
 * 第一个可用的 cli.js 绝对路径（找不到返回 null）。
 * @param {string} [rootOverride]
 * @returns {string | null}
 */
export function qwenworkCliPath(rootOverride) {
  const dirs = qwenworkRuntimeDirs(rootOverride);
  return dirs.length > 0 ? path.join(dirs[0], "cli.js") : null;
}

/**
 * 找到千问办公桌面端可执行文件（<安装根>\<版本>\QwenWorkCN.exe）。
 * 「打开千问办公」用：千问办公 2.9.4 起不接受 --user-data-dir，只能按默认配置
 * 拉起官方单实例（已开着会聚焦已有窗口）。
 * 多个版本共存时按目录名倒序取最新，找不到返回 null。
 *
 * @param {string} [rootOverride]
 * @returns {string | null}
 */
export function qwenworkExecutablePath(rootOverride) {
  const roots = rootOverride ? [rootOverride] : qwenworkInstallRoots();
  for (const root of roots) {
    let versionDirs;
    try {
      versionDirs = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
    } catch {
      continue;
    }
    for (const version of versionDirs) {
      const exe = path.join(root, version, "QwenWorkCN.exe");
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

/**
 * 把千问办公 `/api/desktop/chat-modes` 的目录响应解析成下拉选项。
 *
 * 只保留 `format === "openai/chat-completions"` 的模型：qwen-work 的网关对每档模型
 * 声明了协议，anthropic/messages 那类（如 qwen4-max）需要另一套 ANTHROPIC_* 注入，
 * 这里先用 OpenAI 兼容路径保证「选了就能真跑」——剩余协议留待后续按需扩展。
 *
 * 纯函数，便于单测：输入可能是 null / 缺字段 / 垃圾数据，一律安全降级为空列表。
 *
 * @param {any} payload
 * @returns {{ options: {id: string, label: string}[], defaultId: string | null }}
 */
export function parseChatModesCatalog(payload) {
  const items = Array.isArray(payload?.catalog) ? payload.catalog : [];
  const options = [];
  const seen = new Set();
  let defaultId = null;
  for (const item of items) {
    if (!item || typeof item.key !== "string" || !item.key) continue;
    if (item.format !== "openai/chat-completions") continue;
    if (item.enable === false) continue;
    const id = item.key;
    if (seen.has(id)) continue;
    seen.add(id);
    const zh = item.i18n?.display_name?.zh;
    const en = item.i18n?.display_name?.en;
    const display = (typeof zh === "string" && zh) || (typeof en === "string" && en) || "";
    const label = display && display !== id ? `${display} (${id})` : id;
    options.push({ id, label });
    if (item.is_default === true && !defaultId) defaultId = id;
  }
  return { options, defaultId: defaultId || options[0]?.id || null };
}