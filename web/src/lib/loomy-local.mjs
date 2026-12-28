// loomy-local.mjs — 读取本机 Loomy 桌面端已登录账号（session）与模型目录。
//
// 机制（Loomy 2.x，Windows）：
//   1. ~/.loomy/Local State 的 os_crypt.encrypted_key（base64，去掉 "DPAPI" 前缀）
//      经 Windows DPAPI（CurrentUser）解出 32 字节主密钥；
//   2. 用主密钥以 AES-256-GCM 解密 ~/.loomy/Cache/official-models/session.enc
//      （格式：v10 + nonce(12) + 密文 + tag(16)）；
//   3. 明文是 JSON：{ version, account:{userId, serviceUrl}, checkedAt,
//      value:{ userId, session(32 位十六进制), baseUrl, expiresAt } }；
//   4. 昵称 / 打码手机号取自 ~/.loomy/Cache/auth/profile.json（账号匹配时）。
//   5. 运行中的 Loomy 可能用 --user-data-dir 指定了别的数据目录（例如切换账号
//      或包验证实例），优先读运行中进程的目录，找不到再回落 ~/.loomy。
// 旧版（0.9.x）兜底：%APPDATA%/loomy/auth-session.json（明文 {session, userid, phone}）。
//
// 只读、永不抛：本机没装 Loomy / 未登录 / 非 Windows 一律返回 null。
// session 只用于服务端调用 Loomy 网关，绝不进日志、不回前端明文。
//
// 纯函数（maskPhone / parseLoomySessionInput / pickLoomyChatModels / decryptLoomyV10）
// 全部可被 node --test 直接 import。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

export const LOOMY_BASE_URL = "https://loomyad.xunfei.cn/api/v1";
export const LOOMY_DEFAULT_MODEL = "spark-x2.6";

/** Loomy 文本对话模型兜底清单（接口不可达时页面下拉仍能展示已知项）。 */
export const LOOMY_FALLBACK_MODELS = [
  { id: "spark-x2.6", name: "Spark X2.6" },
  { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash" },
  { id: "Hy4-Flash", name: "Hy4 Flash" },
  { id: "GLM-5.3-Flash", name: "GLM-5.3 Flash" },
  { id: "qwen3.8-flash", name: "Qwen3.8 Flash" },
  { id: "auto", name: "Auto" },
];

const str = (v) => (typeof v === "string" ? v.trim() : "");

/** Loomy session 形态：32 位十六进制字符串。 */
export function isValidLoomySession(session) {
  return /^[0-9a-f]{32}$/i.test(str(session));
}

/** 手机号打码（159****0753）；已含 * 或不像手机号时原样返回。 */
export function maskPhone(phone) {
  const raw = str(phone);
  if (!raw) return "";
  if (raw.includes("*")) return raw;
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 7) return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
  return raw;
}

/**
 * 解析用户手动粘贴的 Loomy 凭据：32 位 session 原文，或 Loomy 的 JSON
 * （旧版 auth-session.json 的 {session, userid, phone}，或新版 session.enc 明文
 * 的 {value:{userId, session, ...}}）。返回 null 表示不是可用的 session。
 *
 * @param {unknown} raw
 * @returns {{ session: string, userId: string, phone: string } | null}
 */
export function parseLoomySessionInput(raw) {
  const text = str(raw);
  if (!text) return null;
  if (isValidLoomySession(text)) return { session: text.toLowerCase(), userId: "", phone: "" };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const value = data.value && typeof data.value === "object" ? data.value : null;
  const holder = value && isValidLoomySession(value.session) ? value : data;
  const session = str(holder.session);
  if (!isValidLoomySession(session)) return null;
  const account = data.account && typeof data.account === "object" ? data.account : {};
  const userId = str(holder.userId) || str(holder.userid) || str(data.userId) || str(data.userid) || str(account.userId);
  const phone = str(holder.phone) || str(data.phone) || str(holder.maskedPhone) || str(data.maskedPhone);
  return { session: session.toLowerCase(), userId, phone };
}

/** AES-256-GCM 解密 Loomy 加密文件（v10 + nonce12 + 密文 + tag16）。失败返回 null。 */
export function decryptLoomyV10(masterKey, blob) {
  try {
    if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) return null;
    if (!blob || blob.length < 3 + 12 + 16 || blob.subarray(0, 3).toString("latin1") !== "v10") return null;
    const nonce = blob.subarray(3, 15);
    const tag = blob.subarray(blob.length - 16);
    const ciphertext = blob.subarray(15, blob.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** 从 session.enc 明文 JSON 里抽账号信息；格式不符返回 null。 */
export function parseLoomyCredential(text, fallbackBaseUrl = LOOMY_BASE_URL) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const value = data && typeof data === "object" ? data.value : null;
  if (!value || typeof value !== "object") return null;
  const session = str(value.session);
  if (!isValidLoomySession(session)) return null;
  const account = data.account && typeof data.account === "object" ? data.account : {};
  return {
    userId: str(value.userId) || str(account.userId),
    session: session.toLowerCase(),
    baseUrl: str(value.baseUrl) || fallbackBaseUrl,
    expiresAt: typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) ? value.expiresAt : 0,
  };
}

/** 从 profile.json 抽身份信息；与账号 userId 不匹配时全部留空。 */
export function parseLoomyProfile(text, userId) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { nickname: "", maskedPhone: "" };
  }
  if (!data || typeof data !== "object") return { nickname: "", maskedPhone: "" };
  const account = data.account && typeof data.account === "object" ? data.account : {};
  if (userId && str(account.userId) && str(account.userId) !== userId) return { nickname: "", maskedPhone: "" };
  const identity = data.identity && typeof data.identity === "object" ? data.identity : {};
  const profile = data.profile && typeof data.profile === "object" ? data.profile : {};
  return {
    nickname: str(profile.nickname),
    maskedPhone: str(identity.maskedPhone),
  };
}

/** Loomy 鉴权失败统一是 HTTP 200 + 业务码 100002（登录已失效）。 */
export function isLoomyAuthPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  const code = payload.code;
  return code === "100002" || code === 100002;
}

/** 从 Loomy 模型目录响应里筛出「文本对话」模型（排除生图 / 视频）。 */
export function pickLoomyChatModels(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
  const seen = new Set();
  const models = [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const id = str(m.id);
    if (!id || seen.has(id)) continue;
    if (m.type && m.type !== "chat") continue;
    const outputs = Array.isArray(m.capabilities?.output_modalities) ? m.capabilities.output_modalities : null;
    if (outputs && !outputs.includes("text")) continue;
    seen.add(id);
    models.push({ id, name: str(m.name) || id });
  }
  return models;
}

/** Windows DPAPI（CurrentUser）解保护；非 Windows 或失败返回 null。 */
function dpapiUnprotect(protectedBytes) {
  if (process.platform !== "win32") return null;
  try {
    const b64 = protectedBytes.toString("base64");
    const script = [
      "Add-Type -AssemblyName System.Security",
      `$b = [Convert]::FromBase64String('${b64}')`,
      "$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
      "[Convert]::ToBase64String($p)",
    ].join("\n");
    const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: 8_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const key = Buffer.from(String(out || "").trim(), "base64");
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

/** 主密钥：从 Local State 的 os_crypt.encrypted_key 解 DPAPI。 */
function readMasterKey(loomyDir, dpapi) {
  const raw = JSON.parse(fs.readFileSync(path.join(loomyDir, "Local State"), "utf8"));
  const b64 = str(raw?.os_crypt?.encrypted_key);
  if (!b64) return null;
  const enc = Buffer.from(b64, "base64");
  // Chromium 前缀 "DPAPI"（5 字节）不属于密文本体。
  const body = enc.subarray(0, 5).toString("latin1") === "DPAPI" ? enc.subarray(5) : enc;
  return dpapi(body);
}

function readLegacyAccount(home) {
  const appData = str(process.env.APPDATA) || path.join(home, "AppData", "Roaming");
  const file = path.join(appData, "loomy", "auth-session.json");
  if (!fs.existsSync(file)) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const session = str(data?.session);
  if (!isValidLoomySession(session)) return null;
  return {
    userId: str(data?.userid) || str(data?.userId),
    session: session.toLowerCase(),
    baseUrl: LOOMY_BASE_URL,
    expiresAt: 0,
    nickname: "",
    maskedPhone: maskPhone(data?.phone),
  };
}

let localCache = null;
/** 运行中 Loomy 数据目录的短缓存（进程命令行查询要起 PowerShell，不能每次 GET 都查）。 */
let runningDirsCache = { at: 0, dirs: [] };
const RUNNING_DIRS_TTL_MS = 10_000;

/** 从命令行里抽 --user-data-dir（带引号或不带引号），按出现顺序去重。 */
export function parseLoomyUserDataDirs(commandLines) {
  const dirs = [];
  const re = /--user-data-dir=(?:"([^"]+)"|'([^']+)'|([^\s"]+))/g;
  for (const line of Array.isArray(commandLines) ? commandLines : []) {
    const text = String(line || "");
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text))) {
      const dir = str(match[1] || match[2] || match[3]);
      if (dir && !dirs.includes(dir)) dirs.push(dir);
    }
  }
  return dirs;
}

/** 查询运行中的 Loomy.exe 进程，返回它们的 --user-data-dir 列表（非 Windows 返回空）。 */
function readRunningLoomyDirs() {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='Loomy.exe'\" | ForEach-Object { $_.CommandLine }",
      ],
      { encoding: "utf8", timeout: 8_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    return parseLoomyUserDataDirs(String(out || "").split(/\r?\n/));
  } catch {
    return [];
  }
}

function runningLoomyDataDirs() {
  const now = Date.now();
  if (now - runningDirsCache.at < RUNNING_DIRS_TTL_MS) return runningDirsCache.dirs;
  const dirs = readRunningLoomyDirs();
  runningDirsCache = { at: now, dirs };
  return dirs;
}

/** 本机 Loomy 数据目录候选：运行中的自定义目录优先，其次默认 ~/.loomy。 */
function candidateLoomyDirs(opts) {
  if (Array.isArray(opts.dataDirs)) return opts.dataDirs.map((d) => String(d)).filter(Boolean);
  const home = opts.home || os.homedir();
  const defaultDir = path.join(home, ".loomy");
  // 显式传入 home 是测试/自定义隔离路径：不探测本机进程，避免串到真实账号。
  if (opts.home || opts.discover === false) return [defaultDir];
  const dirs = [];
  for (const d of [...runningLoomyDataDirs(), defaultDir]) {
    if (d && !dirs.includes(d)) dirs.push(d);
  }
  return dirs;
}

function loomyFiles(dir) {
  return {
    state: path.join(dir, "Local State"),
    credential: path.join(dir, "Cache", "official-models", "session.enc"),
    profile: path.join(dir, "Cache", "auth", "profile.json"),
  };
}

function loomyDirSignature(dir) {
  const files = loomyFiles(dir);
  try {
    return Object.values(files)
      .map((f) => {
        const s = fs.statSync(f);
        return `${f}:${s.mtimeMs}:${s.size}`;
      })
      .join("|");
  } catch {
    return `${dir}:missing`;
  }
}

/** 清空本机账号缓存（测试与手动重读用）。 */
export function resetLoomyLocalCache() {
  localCache = null;
  runningDirsCache = { at: 0, dirs: [] };
}

/**
 * 读取本机 Loomy 已登录账号。返回 { userId, session, baseUrl, expiresAt,
 * nickname, maskedPhone } 或 null。结果按数据目录与文件 mtime/size 缓存，
 * 避免每次 GET 都起一个 PowerShell。
 *
 * @param {{ home?: string, dataDirs?: string[], discover?: boolean, dpapi?: (buf: Buffer) => Buffer | null, useCache?: boolean }} [opts]
 */
export function readLoomyLocalAccount(opts = {}) {
  const home = opts.home || os.homedir();
  const useCache = opts.useCache !== false;
  const dirs = candidateLoomyDirs(opts);
  const sig = dirs.map(loomyDirSignature).join("||");
  if (useCache && localCache && localCache.sig === sig) return localCache.account;
  let account = null;
  for (const dir of dirs) {
    try {
      const files = loomyFiles(dir);
      const has2x = fs.existsSync(files.state) && fs.existsSync(files.credential);
      if (!has2x) continue;
      const dpapi = opts.dpapi || dpapiUnprotect;
      const masterKey = readMasterKey(dir, dpapi);
      if (!masterKey) continue;
      const blob = fs.readFileSync(files.credential);
      const plain = decryptLoomyV10(masterKey, blob);
      const cred = plain ? parseLoomyCredential(plain) : null;
      if (!cred) continue;
      let profile = { nickname: "", maskedPhone: "" };
      try {
        profile = parseLoomyProfile(fs.readFileSync(files.profile, "utf8"), cred.userId);
      } catch {
        /* profile.json 可能尚未生成 */
      }
      account = { ...cred, ...profile };
      break;
    } catch {
      /* 该目录不可读/解密失败：继续试下一个候选目录 */
    }
  }
  if (!account) account = readLegacyAccount(home);
  if (useCache) localCache = { sig, account };
  return account;
}

/**
 * 拉取 Loomy 账号可用的文本对话模型目录（GET /models，请求头 token）。
 * 失败分类与 quick-eval 同族：auth / notFound / http / timeout / network。
 *
 * @param {{ session: string, baseUrl?: string, timeoutMs?: number, fetchImpl?: typeof fetch }} args
 * @returns {Promise<{ ok: boolean, models: {id:string,name:string}[], reason?: string }>}
 */
export async function fetchLoomyModels({ session, baseUrl, timeoutMs = 8000, fetchImpl = fetch }) {
  const base = str(baseUrl).replace(/\/+$/, "") || LOOMY_BASE_URL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${base}/models`, {
      method: "GET",
      headers: { token: session },
      signal: controller.signal,
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (isLoomyAuthPayload(payload)) return { ok: false, models: [], reason: "auth" };
    if (!res.ok) {
      const reason = res.status === 401 || res.status === 403 ? "auth" : res.status === 404 ? "notFound" : "http";
      return { ok: false, models: [], reason };
    }
    return { ok: true, models: pickLoomyChatModels(payload) };
  } catch {
    return { ok: false, models: [], reason: controller.signal.aborted ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}
