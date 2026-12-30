// qwenwork-runtime.mjs — 千问办公（QwenWorkCN）引擎的运行时桥接。
//
// 与 Loomy 一样，本文件只负责「让内置 qwen-code 子进程真的连得上、跑得动」：
//   1. 读出千问办公本机账号的会话 token——它是 Electron safeStorage 加密的
//      （Chromium OSCrypt：`v10` + AES-256-GCM，AES key 由 Windows DPAPI 保护在
//      `Local State` 的 os_crypt.encrypted_key 里）。解密分两步：Node 调 PowerShell
//      走 DPAPI 取出 AES key，再用 Node 的 crypto 做 AES-GCM。全程只在本机内存里，
//      绝不打印、不落盘明文凭据。
//   2. 用会话 token 向网关 POST /api/desktop-sessions 铸造一把短时 MaaS access key。
//   3. 用这把 key 作为 OpenAI 兼容凭据注入 OPENAI_BASE_URL / OPENAI_API_KEY /
//      OPENAI_MODEL，交给捆绑的 qwen-code（它本身就是 OpenAI 兼容 provider）。
//
// 可行性已在本机实测：mint 返回 201 + access_token；chat/completions 200；内置
// qwen-code `-p ... --approval-mode auto-edit` 能落盘并正常退出。
//
// 只依赖本机安装与账号，跨平台无意义（Windows-only），非 Windows 一律降级为不可用。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { parseChatModesCatalog, qwenworkRuntimeDirs, QWENWORK_DEFAULT_MODEL } from "./qwenwork-local.mjs";

const DEFAULT_GATEWAY = "https://gateway.qwenwork.cn";
const DEFAULT_MAAS_BASE = "https://api9.qwenwork.cn";
const CHAT_MODES_PATH = "/api/desktop/chat-modes";
const MINT_PATH = "/api/desktop-sessions";

/** 千问办公的 Electron userData 目录（Windows）。 */
export function qwenworkUserDataDir() {
  const appData = process.env.APPDATA;
  if (!appData) return null;
  return path.join(appData, "QwenWorkCN");
}

// ---------------------------------------------------------------------------
// safeStorage（Chromium OSCrypt）解密
// ---------------------------------------------------------------------------

let aesKeyCache = { key: null, at: 0, tried: false };
const AES_KEY_TTL_MS = 60_000;

/**
 * 取 OSCrypt 的 AES key：Local State 里的 encrypted_key 是「DPAPI + blob」，
 * 去掉 5 字节 "DPAPI" 前缀后由 Windows DPAPI（CurrentUser）解出 32 字节 AES key。
 * DPAPI 只能经系统 API，Node 侧用 PowerShell 的 ProtectedData 完成这一步。
 *
 * @returns {Buffer | null}
 */
function loadAesKey() {
  if (aesKeyCache.tried && Date.now() - aesKeyCache.at < AES_KEY_TTL_MS) return aesKeyCache.key;
  aesKeyCache = { key: null, at: Date.now(), tried: true };
  const dir = qwenworkUserDataDir();
  if (!dir) return null;
  let encryptedKeyB64;
  try {
    const localState = JSON.parse(fs.readFileSync(path.join(dir, "Local State"), "utf8"));
    encryptedKeyB64 = localState?.os_crypt?.encrypted_key;
  } catch {
    return null;
  }
  if (typeof encryptedKeyB64 !== "string" || !encryptedKeyB64) return null;
  let raw;
  try {
    raw = Buffer.from(encryptedKeyB64, "base64");
  } catch {
    return null;
  }
  // "DPAPI" 前缀（Chromium 标记），之后才是 DPAPI blob。
  const blob = raw.subarray(0, 5).toString("latin1") === "DPAPI" ? raw.subarray(5) : raw;
  const blobB64 = blob.toString("base64");
  const script =
    "Add-Type -AssemblyName System.Security;" +
    `$b=[Convert]::FromBase64String('${blobB64}');` +
    "$k=[System.Security.Cryptography.ProtectedData]::Unprotect(" +
    "$b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);" +
    "[Convert]::ToBase64String($k)";
  try {
    const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: 15_000,
    });
    const key = Buffer.from(out.trim(), "base64");
    if (key.length === 32) {
      aesKeyCache.key = key;
      return key;
    }
  } catch {
    /* PowerShell/DPAPI 不可用——返回 null，调用方降级 */
  }
  return null;
}

/**
 * 解密一个 safeStorage 文件（`v10` + 12B nonce + ciphertext + 16B tag）。
 * @param {string} file
 * @returns {string | null} 明文；任何失败返回 null
 */
export function decryptSafeStorageFile(file) {
  const key = loadAesKey();
  if (!key) return null;
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (buf.subarray(0, 3).toString("latin1") !== "v10") return null; // 非 OSCrypt 格式
  try {
    const nonce = buf.subarray(3, 15);
    const tag = buf.subarray(buf.length - 16);
    const ciphertext = buf.subarray(15, buf.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null; // tag 校验失败 / key 不对
  }
}

/**
 * 读千问办公本机登录态：优先 auth-v2.dat（含 apiOrigin），回退 auth.dat。
 * @returns {{ token: string, apiOrigin: string } | null}
 */
export function readQwenworkAuth() {
  const dir = qwenworkUserDataDir();
  if (!dir) return null;
  for (const file of ["auth-v2.dat", "auth.dat"]) {
    const text = decryptSafeStorageFile(path.join(dir, file));
    if (!text) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const token = typeof parsed?.token === "string" ? parsed.token.trim() : "";
    if (!token) continue;
    const apiOrigin = typeof parsed?.endpoints?.apiOrigin === "string" && parsed.endpoints.apiOrigin.trim()
      ? parsed.endpoints.apiOrigin.trim()
      : DEFAULT_GATEWAY;
    return { token, apiOrigin };
  }
  return null;
}

// ---------------------------------------------------------------------------
// MaaS 铸造（短时 access key）
// ---------------------------------------------------------------------------

let mintCache = null; // { token, at, session }
const MINT_CACHE_TTL_MS = 30 * 60_000; // access key 有效期约 2h，30 分钟内复用

/** 把 base_url 规整成 OpenAI 兼容的 .../v1 基址。 */
function toApiBase(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/**
 * 铸造一把 MaaS access key（POST <gateway>/api/desktop-sessions，Bearer=会话 token）。
 * @param {{ fetchImpl?: typeof fetch, force?: boolean }} [opts]
 * @returns {Promise<{ok: boolean, reason?: string, accessKey?: string, baseUrl?: string,
 *   apiBase?: string, expiresAtMs?: number, status?: number}>}
 */
export async function mintQwenworkSession({ fetchImpl = fetch, force = false } = {}) {
  if (process.platform !== "win32") return { ok: false, reason: "unsupported-platform" };
  const auth = readQwenworkAuth();
  if (!auth) return { ok: false, reason: "noAuth" };
  if (!force && mintCache && mintCache.token === auth.token && Date.now() - mintCache.at < MINT_CACHE_TTL_MS) {
    return { ok: true, ...mintCache.session };
  }
  const url = `${auth.apiOrigin.replace(/\/+$/, "")}${MINT_PATH}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
    });
  } catch {
    return { ok: false, reason: "mintNetworkError" };
  }
  if (!response.ok) return { ok: false, reason: "mintFailed", status: response.status };
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, reason: "mintBadResponse" };
  }
  const accessKey = typeof payload?.access_token === "string" ? payload.access_token.trim() : "";
  if (!accessKey) return { ok: false, reason: "mintNoToken" };
  const baseUrl = typeof payload?.base_url === "string" && payload.base_url.trim()
    ? payload.base_url.trim()
    : DEFAULT_MAAS_BASE;
  const session = {
    accessKey,
    baseUrl,
    apiBase: toApiBase(baseUrl),
    expiresAtMs: typeof payload?.expires_at_ms === "number" ? payload.expires_at_ms : 0,
  };
  mintCache = { token: auth.token, at: Date.now(), session };
  return { ok: true, ...session };
}

// ---------------------------------------------------------------------------
// 模型目录
// ---------------------------------------------------------------------------

let modelsCache = null; // { token, at, catalog }
const MODELS_CACHE_TTL_MS = 60_000;

/** 清空模型目录缓存（配置页「刷新模型列表」用）。 */
export function resetQwenworkModelCache() {
  modelsCache = null;
}

/**
 * 拉千问办公的模型目录（GET <gateway>/api/desktop/chat-modes，Bearer=会话 token）。
 * @param {{ fetchImpl?: typeof fetch, force?: boolean }} [opts]
 * @returns {Promise<{ok: boolean, reason?: string, options: {id: string, label: string}[],
 *   defaultId: string | null, status?: number}>}
 */
export async function loadQwenworkModels({ fetchImpl = fetch, force = false } = {}) {
  const empty = parseChatModesCatalog(null);
  if (process.platform !== "win32") return { ok: false, reason: "unsupported-platform", ...empty };
  const auth = readQwenworkAuth();
  if (!auth) return { ok: false, reason: "noAuth", ...empty };
  if (!force && modelsCache && modelsCache.token === auth.token && Date.now() - modelsCache.at < MODELS_CACHE_TTL_MS) {
    return { ok: true, ...modelsCache.catalog };
  }
  const url = `${auth.apiOrigin.replace(/\/+$/, "")}${CHAT_MODES_PATH}`;
  let response;
  try {
    response = await fetchImpl(url, { headers: { Authorization: `Bearer ${auth.token}`, Accept: "application/json" } });
  } catch {
    return { ok: false, reason: "catalogNetworkError", ...empty };
  }
  if (!response.ok) return { ok: false, reason: "catalogFailed", status: response.status, ...empty };
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, reason: "catalogBadResponse", ...empty };
  }
  const catalog = parseChatModesCatalog(payload);
  modelsCache = { token: auth.token, at: Date.now(), catalog };
  return { ok: true, ...catalog };
}

// ---------------------------------------------------------------------------
// 派发期环境注入（qwen-code 只从环境读 OpenAI 兼容凭据）
// ---------------------------------------------------------------------------
//
// 2026-12-30 回归：凭据曾经写进宿主 process.env，靠 clearQwenworkRuntime 在别的
// 引擎派发前还原。多工具批量会把每个引擎的 resolveCli 先跑完再统一 spawn
// （batch-evaluate），后跑的引擎一 clear，前面 qwenwork 的 OPENAI_* 就没了，
// 子进程起跑即报「No auth type is selected」。现在改为只把凭据缓存在本模块，
// 由 spawn-cli 在真正起子进程时按当前入口注入（与 codearts/codebuddy 的账号
// 环境同一纪律），宿主 process.env 永不改动，也不再受同批其它引擎影响。

/** 最近一次 prepare 得到的凭据；只给 qwenwork 子进程用，不写 process.env。 */
let preparedRuntime = null;

/** 缓存多久后不再注入（access key 约 2h 过期，10 分钟足够覆盖一轮派发）。 */
const PREPARED_TTL_MS = 10 * 60_000;

/** 按缓存的运行时组装子进程环境；无缓存或已过期返回 {}。 */
export function qwenworkSpawnEnv() {
  const runtime = preparedRuntime;
  if (!runtime) return {};
  if (runtime.preparedAt && Date.now() - runtime.preparedAt > PREPARED_TTL_MS) return {};
  if (runtime.expiresAtMs && Date.now() >= runtime.expiresAtMs) return {};
  return {
    OPENAI_API_KEY: runtime.accessKey,
    OPENAI_BASE_URL: runtime.apiBase,
    OPENAI_MODEL: runtime.model,
    QWEN_HOME: runtime.qwenHome,
  };
}

/** 测试注入/清理用：设置或清空缓存的运行时。 */
export function __setQwenworkPreparedForTest(runtime) {
  preparedRuntime = runtime ?? null;
}

/**
 * 这个入口路径是不是千问办公捆绑的 qwen-code（cli.js）。
 * 两类命中：解析出的目录在安装布局发现结果里；或路径本身就是
 * `components/qwencode/<ver>/runtime/qwen-code/cli.js` 布局（用户指定目录时）。
 * @param {string} binPath
 * @param {string} [rootOverride]
 * @returns {boolean}
 */
export function isQwenworkCli(binPath, rootOverride) {
  const raw = String(binPath ?? "").trim();
  if (!raw) return false;
  const resolved = path.resolve(raw);
  if (/[\\/]components[\\/]qwencode[\\/][^\\/]+[\\/]runtime[\\/]qwen-code[\\/]cli\.js$/i.test(resolved)) return true;
  const dir = path.dirname(resolved);
  return qwenworkRuntimeDirs(rootOverride).some((d) => path.resolve(d).toLowerCase() === dir.toLowerCase());
}

/**
 * 为 qwenwork 派发准备运行时：铸造 access key + 取默认模型，结果缓存在模块内，
 * 由 spawn-cli 在实际 spawn qwenwork 入口时注入子进程环境（不改宿主 process.env）。
 *
 * @param {string} root career-ops 根目录（QWEN_HOME 落在 data/qwenwork 下，gitignore）
 * @param {{ fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<{ok: boolean, reason?: string, model?: string, baseUrl?: string}>}
 */
export async function prepareQwenworkRuntime(root, { fetchImpl } = {}) {
  const mint = await mintQwenworkSession({ fetchImpl });
  if (!mint.ok) return mint;
  const models = await loadQwenworkModels({ fetchImpl });
  const model = models.defaultId || QWENWORK_DEFAULT_MODEL;
  const qwenHome = path.join(root, "data", "qwenwork", "qwen-home");
  try {
    fs.mkdirSync(qwenHome, { recursive: true });
  } catch {
    /* 目录建不出来时交给子进程自己报，不在这里吞掉整个派发 */
  }
  preparedRuntime = {
    accessKey: mint.accessKey,
    apiBase: mint.apiBase,
    model,
    qwenHome,
    expiresAtMs: mint.expiresAtMs || 0,
    preparedAt: Date.now(),
  };
  return { ok: true, model, baseUrl: mint.apiBase };
}