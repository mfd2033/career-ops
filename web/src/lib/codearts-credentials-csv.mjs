// codearts-credentials-csv.mjs — 解析华为云「我的凭证 → 访问密钥」下载的 credentials.csv。
//
// 纯字符串模块（不碰 node:fs），服务端（codearts-accounts.mjs，保存前再次解析做信任
// 边界）与浏览器（配置页上传前预览）共用同一份解析，预览与保存的口径不会漂。
//
// 表头：User Name, Access Key Id, Secret Access Key（列顺序无关，大小写/空格/_/- 容错）。

/** CSV 上限：华为云下载的 credentials.csv 只有几百字节，超限只可能是传错文件。 */
export const MAX_CODEARTS_CSV_CHARS = 64 * 1024;

/** 极简 RFC 4180 CSV 解析：支持引号字段、双引号转义、CRLF/LF。 */
function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  rows.push(row);
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

function normalizeHeader(value) {
  return String(value ?? "")
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, "");
}

/**
 * @param {unknown} text
 * @returns {{ ok: true, userName: string, ak: string, sk: string } | { ok: false, reason: "invalid-csv" }}
 */
export function parseCodeartsCredentialsCsv(text) {
  if (typeof text !== "string" || !text.trim() || text.length > MAX_CODEARTS_CSV_CHARS) {
    return { ok: false, reason: "invalid-csv" };
  }
  const rows = parseCsvRows(text.replace(/^\uFEFF/, ""));
  if (rows.length < 2) return { ok: false, reason: "invalid-csv" };
  let headerIdx = -1;
  let akIdx = -1;
  let skIdx = -1;
  let userIdx = -1;
  for (let i = 0; i < rows.length && i < 5; i += 1) {
    const cols = rows[i].map(normalizeHeader);
    const ak = cols.indexOf("accesskeyid");
    const sk = cols.indexOf("secretaccesskey");
    if (ak >= 0 && sk >= 0) {
      headerIdx = i;
      akIdx = ak;
      skIdx = sk;
      userIdx = cols.findIndex((c) => c === "username" || c === "iamusername" || c === "用户名");
      break;
    }
  }
  if (headerIdx < 0) return { ok: false, reason: "invalid-csv" };
  const data = rows[headerIdx + 1];
  if (!data) return { ok: false, reason: "invalid-csv" };
  const ak = String(data[akIdx] ?? "").trim();
  const sk = String(data[skIdx] ?? "").trim();
  const userName = userIdx >= 0 ? String(data[userIdx] ?? "").trim() : "";
  if (!ak || !sk || ak.length > 256 || sk.length > 256 || /\s/.test(ak) || /\s/.test(sk)) {
    return { ok: false, reason: "invalid-csv" };
  }
  return { ok: true, userName: userName.slice(0, 80), ak, sk };
}

/** 只取 AK 末 4 位用于界面回显（绝不回显 SK）。 */
export function akTailOf(ak) {
  const s = typeof ak === "string" ? ak.trim() : "";
  return s.length > 4 ? s.slice(-4) : s;
}
