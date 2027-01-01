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
import { stdoutOf } from "./exec-async.mjs";

const DEFAULT_GATEWAY = "https://gateway.qwenwork.cn";
const DEFAULT_MAAS_BASE = "https://api9.qwenwork.cn";
const CHAT_MODES_PATH = "/api/desktop/chat-modes";
const MINT_PATH = "/api/desktop-sessions";

/**
 * 千问办公的 Electron userData 目录（Windows）。
 * 传入 override 时直接用它（多账号：每个账号一个独立 userData 目录）。
 */
export function qwenworkUserDataDir(override) {
  if (typeof override === "string" && override.trim()) return override;
  const appData = process.env.APPDATA;
  if (!appData) return null;
  return path.join(appData, "QwenWorkCN");
}

// ---------------------------------------------------------------------------
// safeStorage（Chromium OSCrypt）解密
// ---------------------------------------------------------------------------

// 多账号：每个隔离目录都有自己的 Local State 与 AES key，缓存按目录分开。
// 缓存键是 Local State 里的 encrypted_key 原文（签名缓存，对齐 ADR-0098 决议 4）：
// 换了 QwenWork 登录或重装导致密钥变了，签名跟着变，立刻重解；没变就一直是内存命中，
// 不用每次冷启动都去拉一个 ~0.4s 的 PowerShell/DPAPI 子进程（那是菜单「正在读取本机
// AI 工具…」久等的主因）。DPAPI 解失败只短暂记住，避免每次请求都重试拉起。
const aesKeyCache = new Map(); // dir -> { sig, key, at }
const AES_KEY_FAIL_RETRY_MS = 15_000;

/** 读 Local State 里的 encrypted_key 原文；读不到返回 null。 */
function readEncryptedKey(dir) {
  try {
    const localState = JSON.parse(fs.readFileSync(path.join(dir, "Local State"), "utf8"));
    const encryptedKeyB64 = localState?.os_crypt?.encrypted_key;
    return typeof encryptedKeyB64 === "string" && encryptedKeyB64 ? encryptedKeyB64 : null;
  } catch {
    return null;
  }
}

/**
 * 查签名缓存。返回 undefined = 未命中需要解一次；Buffer/null = 命中（null 表示
 * 上一次解失败且还在短暂重试窗口内）。
 */
function cachedAesKey(dir, sig) {
  const cached = aesKeyCache.get(dir);
  if (!cached || cached.sig !== sig) return undefined;
  if (cached.key) return cached.key;
  return Date.now() - cached.at < AES_KEY_FAIL_RETRY_MS ? null : undefined;
}

function saveAesKey(dir, sig, key) {
  aesKeyCache.set(dir, { sig, key, at: Date.now() });
}

/** DPAPI 解 encrypted_key 的 PowerShell 参数（前缀 "DPAPI" 是 Chromium 标记，之后才是 blob）。 */
function dpapiArgs(encryptedKeyB64) {
  const raw = Buffer.from(encryptedKeyB64, "base64");
  const blob = raw.subarray(0, 5).toString("latin1") === "DPAPI" ? raw.subarray(5) : raw;
  const blobB64 = blob.toString("base64");
  const script =
    "Add-Type -AssemblyName System.Security;" +
    `$b=[Convert]::FromBase64String('${blobB64}');` +
    "$k=[System.Security.Cryptography.ProtectedData]::Unprotect(" +
    "$b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);" +
    "[Convert]::ToBase64String($k)";
  return ["-NoProfile", "-NonInteractive", "-Command", script];
}

function keyFromBase64(out) {
  const key = Buffer.from(String(out).trim(), "base64");
  return key.length === 32 ? key : null;
}

/**
 * 取 OSCrypt 的 AES key：Local State 里的 encrypted_key 是「DPAPI + blob」，
 * 由 Windows DPAPI（CurrentUser）解出 32 字节 AES key。DPAPI 只能经系统 API，
 * Node 侧用 PowerShell 的 ProtectedData 完成这一步。
 *
 * 这是同步版本，只留给非请求路径（评估派发时的凭据准备 / 测试）。请求路径请先
 * 走 `warmAesKey`（异步），把签名缓存填好后再调同步解密，就不会同步 spawn。
 *
 * @param {string | null} [userDataDir]
 * @returns {Buffer | null}
 */
function loadAesKey(userDataDir) {
  const dir = qwenworkUserDataDir(userDataDir);
  if (!dir) return null;
  const sig = readEncryptedKey(dir);
  if (!sig) return null;
  const cached = cachedAesKey(dir, sig);
  if (cached !== undefined) return cached;
  let key = null;
  try {
    key = keyFromBase64(execFileSync("powershell", dpapiArgs(sig), { encoding: "utf8", timeout: 15_000 }));
  } catch {
    /* PowerShell/DPAPI 不可用——返回 null，调用方降级 */
  }
  saveAesKey(dir, sig, key);
  return key;
}

/**
 * 异步版取 AES key：请求路径用（ADR-0098 决议 3 禁止同步子进程）。命中签名缓存时
 * 零子进程；需要解的时候走 `stdoutOf`，不阻塞事件循环。
 *
 * @param {string | null} [userDataDir]
 * @returns {Promise<Buffer | null>}
 */
export async function warmAesKey(userDataDir) {
  const dir = qwenworkUserDataDir(userDataDir);
  if (!dir) return null;
  const sig = readEncryptedKey(dir);
  if (!sig) return null;
  const cached = cachedAesKey(dir, sig);
  if (cached !== undefined) return cached;
  let key = null;
  try {
    key = keyFromBase64(await stdoutOf("powershell", dpapiArgs(sig), { timeoutMs: 15_000 }));
  } catch {
    /* PowerShell/DPAPI 不可用——返回 null，调用方降级 */
  }
  saveAesKey(dir, sig, key);
  return key;
}

/**
 * 解密一个 safeStorage 文件（`v10` + 12B nonce + ciphertext + 16B tag）。
 * @param {string} file
 * @param {string} [userDataDir] 多账号：该账号的 userData 目录（缺省用本机默认目录）
 * @returns {string | null} 明文；任何失败返回 null
 */
export function decryptSafeStorageFile(file, userDataDir) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (buf.subarray(0, 3).toString("latin1") !== "v10") return null; // 非 OSCrypt 格式
  // 先确认文件在且是 OSCrypt 格式再取 key：没有 auth 文件的账号快照目录不该
  // 为了一个读不到的凭据去拉 PowerShell/DPAPI（多账号列表里每个目录都会走一遍）。
  const key = loadAesKey(userDataDir);
  if (!key) return null;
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
 * 读千问办公登录态：优先 auth-v2.dat（含 apiOrigin），回退 auth.dat。
 * @param {string} [userDataDir] 多账号：指定该账号的 userData 目录
 * @returns {{ token: string, apiOrigin: string } | null}
 */
export function readQwenworkAuth(userDataDir) {
  const dir = qwenworkUserDataDir(userDataDir);
  if (!dir) return null;
  for (const file of ["auth-v2.dat", "auth.dat"]) {
    const text = decryptSafeStorageFile(path.join(dir, file), dir);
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

// 多账号：缓存按会话 token 分开，不同账号交替派发不会互相顶掉缓存。
const mintCache = new Map(); // token -> { at, session }
const MINT_CACHE_TTL_MS = 30 * 60_000; // access key 有效期约 2h，30 分钟内复用

/** 把 base_url 规整成 OpenAI 兼容的 .../v1 基址。 */
function toApiBase(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/**
 * 铸造一把 MaaS access key（POST <gateway>/api/desktop-sessions，Bearer=会话 token）。
 * @param {{ fetchImpl?: typeof fetch, force?: boolean, userDataDir?: string }} [opts]
 * @returns {Promise<{ok: boolean, reason?: string, accessKey?: string, baseUrl?: string,
 *   apiBase?: string, expiresAtMs?: number, status?: number}>}
 */
export async function mintQwenworkSession({ fetchImpl = fetch, force = false, userDataDir } = {}) {
  if (process.platform !== "win32") return { ok: false, reason: "unsupported-platform" };
  const auth = readQwenworkAuth(userDataDir);
  if (!auth) return { ok: false, reason: "noAuth" };
  const cachedMint = mintCache.get(auth.token);
  if (!force && cachedMint && Date.now() - cachedMint.at < MINT_CACHE_TTL_MS) {
    return { ok: true, ...cachedMint.session };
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
  mintCache.set(auth.token, { at: Date.now(), session });
  return { ok: true, ...session };
}

// ---------------------------------------------------------------------------
// 模型目录
// ---------------------------------------------------------------------------

// 多账号：模型目录缓存同样按 token 分开。
const modelsCache = new Map(); // token -> { at, catalog }
const MODELS_CACHE_TTL_MS = 60_000;

/** 清空模型目录缓存（配置页「刷新模型列表」用）。 */
export function resetQwenworkModelCache() {
  modelsCache.clear();
}

/**
 * 拉千问办公的模型目录（GET <gateway>/api/desktop/chat-modes，Bearer=会话 token）。
 * @param {{ fetchImpl?: typeof fetch, force?: boolean, userDataDir?: string }} [opts]
 * @returns {Promise<{ok: boolean, reason?: string, options: {id: string, label: string}[],
 *   defaultId: string | null, status?: number}>}
 */
export async function loadQwenworkModels({ fetchImpl = fetch, force = false, userDataDir } = {}) {
  const empty = parseChatModesCatalog(null);
  if (process.platform !== "win32") return { ok: false, reason: "unsupported-platform", ...empty };
  const auth = readQwenworkAuth(userDataDir);
  if (!auth) return { ok: false, reason: "noAuth", ...empty };
  const cachedModels = modelsCache.get(auth.token);
  if (!force && cachedModels && Date.now() - cachedModels.at < MODELS_CACHE_TTL_MS) {
    return { ok: true, ...cachedModels.catalog };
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
  modelsCache.set(auth.token, { at: Date.now(), catalog });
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

// 多账号：按账号 id 各存一份 prepare 结果。同批多个账号（或同账号并发）各自
// 拿到自己那份凭据，不会后 prepare 的账号顶掉前一个。
const preparedRuntimes = new Map(); // accountId -> runtime
const DEFAULT_RUNTIME_KEY = "default";

/** 缓存多久后不再注入（access key 约 2h 过期，10 分钟足够覆盖一轮派发）。 */
const PREPARED_TTL_MS = 10 * 60_000;

/**
 * 按缓存的运行时组装子进程环境；无缓存或已过期返回 {}。
 * @param {string} [accountId] 多账号：哪个账号的运行时（缺省 = 默认账号）
 */
export function qwenworkSpawnEnv(accountId) {
  const key = typeof accountId === "string" && accountId.trim() ? accountId.trim() : DEFAULT_RUNTIME_KEY;
  const runtime = preparedRuntimes.get(key);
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

/** 测试注入/清理用：设置或清空某个账号缓存的运行时（缺省 = 默认账号）。 */
export function __setQwenworkPreparedForTest(runtime, accountId) {
  const key = typeof accountId === "string" && accountId.trim() ? accountId.trim() : DEFAULT_RUNTIME_KEY;
  if (runtime) preparedRuntimes.set(key, runtime);
  else preparedRuntimes.delete(key);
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
 * @param {{ fetchImpl?: typeof fetch, accountId?: string, userDataDir?: string }} [opts]
 * @returns {Promise<{ok: boolean, reason?: string, model?: string, baseUrl?: string}>}
 */
export async function prepareQwenworkRuntime(root, { fetchImpl, accountId, userDataDir } = {}) {
  const key = typeof accountId === "string" && accountId.trim() ? accountId.trim() : DEFAULT_RUNTIME_KEY;
  const dir = qwenworkUserDataDir(userDataDir);
  const mint = await mintQwenworkSession({ fetchImpl, userDataDir: dir });
  if (!mint.ok) return mint;
  const models = await loadQwenworkModels({ fetchImpl, userDataDir: dir });
  const model = models.defaultId || QWENWORK_DEFAULT_MODEL;
  // 默认账号沿用改造前的 QWEN_HOME；新增账号各用一份独立目录。
  const qwenHome =
    key === DEFAULT_RUNTIME_KEY
      ? path.join(root, "data", "qwenwork", "qwen-home")
      : path.join(root, "data", "qwenwork", "qwen-homes", key);
  try {
    fs.mkdirSync(qwenHome, { recursive: true });
  } catch {
    /* 目录建不出来时交给子进程自己报，不在这里吞掉整个派发 */
  }
  preparedRuntimes.set(key, {
    accessKey: mint.accessKey,
    apiBase: mint.apiBase,
    model,
    qwenHome,
    expiresAtMs: mint.expiresAtMs || 0,
    preparedAt: Date.now(),
  });
  return { ok: true, model, baseUrl: mint.apiBase };
}