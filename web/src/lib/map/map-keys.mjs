// 高德密钥的本地存储与掩码视图（服务端专用）。
// 真实值存 data/map-keys.json（data/* 已 gitignore），环境变量可兜底；
// 页面与接口只回掩码，Web 服务 Key 永远不出服务端。

import fs from "node:fs";
import path from "node:path";

export const MAP_KEYS_REL = path.join("data", "map-keys.json");
export const MAP_KEY_ENV = {
  jsKey: ["AMAP_JS_KEY", "NEXT_PUBLIC_AMAP_JS_KEY"],
  securityCode: ["AMAP_SECURITY_CODE"],
  webKey: ["AMAP_WEB_KEY", "AMAP_WEB_SERVICE_KEY"],
};
const FIELDS = ["jsKey", "securityCode", "webKey"];
const FIELD_LABELS = { jsKey: "JS API Key", securityCode: "安全密钥", webKey: "Web 服务 Key" };

function envValue(env, names) {
  for (const n of names) {
    const v = env?.[n];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function readFileKeys(root) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, MAP_KEYS_REL), "utf8"));
    if (!raw || typeof raw !== "object") return {};
    const out = {};
    for (const f of FIELDS) if (typeof raw[f] === "string" && raw[f].trim()) out[f] = raw[f].trim();
    return out;
  } catch {
    return {};
  }
}

/**
 * 读取生效的三把 Key：文件值优先，缺的字段逐个用环境变量兜底。
 * @param {string} root
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ keys: { jsKey: string, securityCode: string, webKey: string }, sources: Record<string, string> }}
 */
export function readMapKeys(root, env = process.env) {
  const file = readFileKeys(root);
  const keys = {};
  const sources = {};
  for (const f of FIELDS) {
    const fv = file[f] || "";
    const ev = envValue(env, MAP_KEY_ENV[f]);
    if (fv) {
      keys[f] = fv;
      sources[f] = "file";
    } else if (ev) {
      keys[f] = ev;
      sources[f] = "env";
    } else {
      keys[f] = "";
      sources[f] = "missing";
    }
  }
  return { keys, sources };
}

export function maskKey(key) {
  const s = String(key ?? "");
  if (!s) return "";
  if (s.length <= 8) return "••••••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

/** 配置页用的掩码视图，不含任何可用于还原的片段。 */
export function mapKeysView(root, env = process.env) {
  const { keys, sources } = readMapKeys(root, env);
  const missing = FIELDS.filter((f) => !keys[f]);
  const masked = {};
  for (const f of FIELDS) masked[f] = maskKey(keys[f]);
  return {
    configured: missing.length === 0,
    missing,
    missingLabels: missing.map((f) => FIELD_LABELS[f]),
    masked,
    sources,
  };
}

/** 地图页加载 JS API 所需的最小配置；Web 服务 Key 不返回。 */
export function clientMapConfig(root, env = process.env) {
  const { keys } = readMapKeys(root, env);
  const missing = FIELDS.filter((f) => !keys[f]);
  return {
    configured: missing.length === 0,
    jsKey: keys.jsKey,
    securityCode: keys.securityCode,
    missing,
    missingLabels: missing.map((f) => FIELD_LABELS[f]),
  };
}

/**
 * 保存 Key：非空字段更新，空值/未提供保持原值；返回最新掩码视图。
 * @param {string} root
 * @param {{jsKey?: string, securityCode?: string, webKey?: string}} patch
 */
export function saveMapKeys(root, patch, env = process.env) {
  const file = readFileKeys(root);
  for (const f of FIELDS) {
    const v = patch && typeof patch[f] === "string" ? patch[f].trim() : "";
    if (v) file[f] = v;
  }
  const target = path.join(root, MAP_KEYS_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...file }, null, 2), "utf8");
  fs.renameSync(tmp, target);
  return mapKeysView(root, env);
}
