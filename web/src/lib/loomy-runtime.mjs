// loomy-runtime.mjs — Loomy 引擎（经本机 OpenCode 运行）的运行时桥接。
//
// 做法（可行性验证 2026-12-28）：opencode 支持自定义 OpenAI 兼容 provider；
// 服务端按密钥库里使用中的 Loomy 账号生成一份 opencode 配置（provider=loomy，
// baseURL=Loomy 网关，apiKey=session），经 OPENCODE_CONFIG 环境变量交给
// opencode 子进程。既不修改用户的 opencode 全局配置，也不把 session 放进 argv。
//
// 配置文件落在 gitignore 的 data/loomy/opencode.json（与 data/quick-eval.json
// 同级的明文凭据落盘边界，不进 git）。

import fs from "node:fs";
import path from "node:path";
import {
  LOOMY_BASE_URL,
  LOOMY_DEFAULT_MODEL,
  LOOMY_FALLBACK_MODELS,
  fetchLoomyModels,
  isValidLoomySession,
} from "./loomy-local.mjs";
import { readVault, resolveLoomyAccount } from "./quick-vault.mjs";

export const LOOMY_PROVIDER_ID = "loomy";

/** 去掉可能带上的 "loomy/" 前缀，得到 Loomy 网关上的模型 id。 */
export function normalizeLoomyModelId(model) {
  const raw = typeof model === "string" ? model.trim() : "";
  return raw.startsWith(`${LOOMY_PROVIDER_ID}/`) ? raw.slice(LOOMY_PROVIDER_ID.length + 1) : raw;
}

/** 模型选项（给 opencode 配置与引擎下拉共用）：id 不带 provider 前缀。 */
function modelCatalog(extraModel) {
  const list = [];
  const seen = new Set();
  for (const m of LOOMY_FALLBACK_MODELS) {
    if (!m?.id || seen.has(m.id)) continue;
    seen.add(m.id);
    list.push({ id: m.id, name: m.name || m.id });
  }
  const extra = normalizeLoomyModelId(extraModel);
  if (extra && !seen.has(extra)) list.unshift({ id: extra, name: extra });
  return list;
}

/**
 * 生成 opencode 自定义 provider 配置（纯函数，便于单测）。
 * `model` 为默认模型（opencode 未收到 --model 时使用），带不带 loomy/ 前缀都行。
 */
export function buildLoomyOpencodeConfig({ session, baseUrl, model, models } = {}) {
  const defaultModel = normalizeLoomyModelId(model) || LOOMY_DEFAULT_MODEL;
  const catalog = modelCatalog(defaultModel);
  for (const m of Array.isArray(models) ? models : []) {
    const id = normalizeLoomyModelId(m?.id);
    if (id && !catalog.some((x) => x.id === id)) catalog.push({ id, name: m.name || id });
  }
  const modelMap = {};
  for (const m of catalog) modelMap[m.id] = { name: m.name || m.id };
  return {
    $schema: "https://opencode.ai/config.json",
    model: `${LOOMY_PROVIDER_ID}/${defaultModel}`,
    provider: {
      [LOOMY_PROVIDER_ID]: {
        npm: "@ai-sdk/openai-compatible",
        name: "Loomy",
        options: {
          baseURL: (typeof baseUrl === "string" && baseUrl.trim()) || LOOMY_BASE_URL,
          apiKey: String(session || "").trim(),
        },
        models: modelMap,
      },
    },
  };
}

export function loomyOpencodeConfigPath(root) {
  return path.join(root, "data", "loomy", "opencode.json");
}

// 模型目录短缓存：同账号 60s 内不重复打网关（与 opencode-models 的 TTL 同族）。
let modelsCache = null; // { key, at, models }
const MODELS_CACHE_TTL_MS = 60_000;

/** 清空 Loomy 模型缓存（刷新模型列表 / 账号切换时调用）。 */
export function resetLoomyModelCache() {
  modelsCache = null;
}

/** 取账号里的 Loomy session：密钥库条目字段是 `key`，本机账号对象是 `session`。 */
function sessionOf(account) {
  return String(account?.session || account?.key || "").trim();
}

/** 读 Loomy 账号的文本对话模型（带 60s 缓存）；失败原样返回分类。 */
export async function loadLoomyModelsForAccount(account, { force = false, fetchImpl } = {}) {
  const session = sessionOf(account);
  if (!isValidLoomySession(session)) return { ok: false, reason: "noAccount", models: [] };
  const baseUrl = String(account?.baseUrl || "").trim() || LOOMY_BASE_URL;
  const key = `${baseUrl}|${session}`;
  if (!force && modelsCache && modelsCache.key === key && Date.now() - modelsCache.at < MODELS_CACHE_TTL_MS) {
    return { ok: true, models: modelsCache.models };
  }
  const result = await fetchLoomyModels({ session, baseUrl, fetchImpl });
  if (result.ok) modelsCache = { key, at: Date.now(), models: result.models };
  return result;
}

/** 从密钥库解析供 Loomy 引擎使用的账号（使用中优先，否则第一个 Loomy 账号）。 */
export function loomyAccountFromRoot(root) {
  return resolveLoomyAccount(readVault(root));
}

/** 模型目录：读密钥库 → 取账号 → 拉网关模型列表。无账号时 reason=noAccount。 */
export async function loadLoomyModelsFromRoot(root, opts = {}) {
  const account = loomyAccountFromRoot(root);
  if (!account) return { ok: false, reason: "noAccount", models: [], account: null };
  const result = await loadLoomyModelsForAccount(account, opts);
  return { ...result, account };
}

/**
 * 写 opencode 运行时配置（内容未变则跳过写盘）。没有 Loomy 账号时返回 null。
 * 账号里的 model 作为默认模型；缓存里的模型目录（若有）一并并入，保证新模型
 * 也能被 --model loomy/<id> 选中。
 */
export function writeLoomyOpencodeConfig(root, account, models) {
  const session = sessionOf(account);
  if (!isValidLoomySession(session)) return null;
  const cfg = buildLoomyOpencodeConfig({
    session,
    baseUrl: account.baseUrl,
    model: account.model || LOOMY_DEFAULT_MODEL,
    models: models || (modelsCache && modelsCache.key.endsWith(`|${session}`) ? modelsCache.models : undefined),
  });
  const file = loomyOpencodeConfigPath(root);
  const text = JSON.stringify(cfg, null, 2);
  try {
    if (fs.readFileSync(file, "utf8") === text) return file;
  } catch {
    /* 首次生成 */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
  return file;
}

// process.env.OPENCODE_CONFIG 是进程级环境变量：Loomy 派发后如果直接切回普通
// OpenCode 引擎，那份 Loomy 配置会继续被继承。记住进入前的原值，切回时还原。
let savedOpencodeConfig;
let loomyConfigActive = false;

/**
 * 为 Loomy 引擎准备 opencode 运行时：生成配置并把 OPENCODE_CONFIG 指向它。
 * 所有派发路由都在启动子进程前 resolveCli("loomy")，子进程继承 process.env.
 */
export function prepareLoomyRuntime(root) {
  const account = loomyAccountFromRoot(root);
  if (!account) return { ok: false, reason: "noAccount", configPath: null, account: null };
  const configPath = writeLoomyOpencodeConfig(root, account);
  if (configPath) {
    if (!loomyConfigActive) {
      savedOpencodeConfig = process.env.OPENCODE_CONFIG;
      loomyConfigActive = true;
    }
    process.env.OPENCODE_CONFIG = configPath;
  }
  return { ok: Boolean(configPath), configPath, account };
}

/** 还原 Loomy 注入前的 OPENCODE_CONFIG（其他引擎派发前调用）。 */
export function clearLoomyRuntime() {
  if (!loomyConfigActive) return;
  if (savedOpencodeConfig === undefined) delete process.env.OPENCODE_CONFIG;
  else process.env.OPENCODE_CONFIG = savedOpencodeConfig;
  loomyConfigActive = false;
}
