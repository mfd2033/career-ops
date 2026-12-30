import { stdoutOf } from "./exec-async.mjs";
import { sanitizeWorkerEnv } from "./spawn-cli.mjs";
import { codeartsSpawnEnv, prepareCodeartsRuntime } from "./codearts-runtime.mjs";

// 码道 CLI 的模型目录，取自 CLI 自己的 `codearts models`（2026-12-30，v26.12.8.5 实测）：
//
//   model_id                                   model_name
//   -----------------------------------------------------
//   huaweicloud-maas/deepseek-v4.1-flash-1017  DeepSeek-V4.1-Flash-1017
//   huaweicloud-maas/GLM-5.2                   GLM-5.2
//
// 与 qoder-cn 同一条纪律：目录归 CLI 所有（随账号权益变化），静态表留空；读不到
// （未登录 / 缺 AK/SK / 离线）就返回空列表，不编造一份会过期的快照。
// id 原样保留 provider/model —— `--model` 要求的就是这个形状。

/**
 * 解析 `codearts models` 的表格输出。
 *
 * @param {unknown} output
 * @returns {{id: string, label: string}[]}
 */
export function parseCodeartsModelsOutput(output) {
  const lines = String(output ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd());
  const models = [];
  const seen = new Set();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^model_id\b/i.test(line) || /^-{3,}/.test(line)) continue;
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const id = m[1];
    const name = m[2].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: name || id });
  }
  return models;
}

let commandCache = null;
let commandCacheAt = 0;
const COMMAND_CACHE_TTL_MS = 60_000;

/** 手动重检 / 单引擎刷新时丢弃缓存。 */
export function resetCodeartsModelCache() {
  commandCache = null;
  commandCacheAt = 0;
}

/**
 * 当前账号在码道 CLI 里可用的模型。失败不缓存（登录/网络状态随时会变）。
 *
 * @param {string} binPath - 解析出的 codearts.exe
 * @param {{
 *   cwd?: string,
 *   accountHome?: string,
 *   credentialEnv?: Record<string, string>,
 *   exec?: (file: string, args: string[], options: object) => Promise<string>,
 *   prepare?: (binPath: string, cwd?: string, accountHome?: string) => unknown,
 *   buildEnv?: (binPath: string, accountHome?: string) => Record<string, string>,
 * }} [options]
 * @returns {Promise<{id: string, label: string}[]>}
 */
export async function loadCodeartsModels(binPath, options = {}) {
  const {
    cwd,
    accountHome,
    credentialEnv,
    exec = stdoutOf,
    prepare = prepareCodeartsRuntime,
    buildEnv = codeartsSpawnEnv,
  } = options;
  if (commandCache && Date.now() - commandCacheAt < COMMAND_CACHE_TTL_MS) {
    return commandCache;
  }
  try {
    // 首次查询时 CLI 配置里可能还没有只读代理/目录信任：顺手补齐（幂等）。
    if (typeof binPath === "string" && binPath && cwd) prepare(binPath, cwd, accountHome || undefined);
    const env = {
      ...sanitizeWorkerEnv(process.env),
      ...buildEnv(binPath, accountHome || undefined),
      ...(credentialEnv ?? {}),
    };
    const out = await exec(binPath || "codearts", ["models"], {
      timeoutMs: 20_000,
      env,
      ...(cwd ? { cwd } : {}),
    });
    const models = parseCodeartsModelsOutput(out);
    if (models.length > 0) {
      commandCache = models;
      commandCacheAt = Date.now();
      return models;
    }
  } catch {
    // 缺 AK/SK / 离线 / spawn 失败 → 对目录不作任何主张
  }
  return [];
}
