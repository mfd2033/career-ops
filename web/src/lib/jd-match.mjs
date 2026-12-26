// jd-match.mjs — 岗位职责文本 → 关键词提取、职位描述（JD）模糊匹配打分、
// 按平台生成搜索词。纯 .mjs：node:test 直接导入；Web 客户端/服务端（bsk 路径）
// 与扩展路径共用同一份实现，避免两条 driver 的匹配口径漂移。

const LATIN_STOP = new Set([
  "a", "an", "and", "or", "the", "of", "to", "in", "on", "at", "for", "with", "by",
  "is", "are", "be", "as", "from", "this", "that", "it", "we", "you", "our", "your",
  "will", "can", "etc", "job", "role", "team", "work", "working", "experience",
]);

// 职责句常见的引导动词：只在开头剥离，且剥离后仍须剩 >=2 字（避免把「支持」类短词剥空）。
const DUTY_LEAD_VERBS = /^(?:负责|熟悉|掌握|精通|具备|具有|能够|善于|参与|推动|推进|协调|把控|完成|进行|开展|支持|协助|配合|根据|按照|通过|对于|关于|了解|理解|使用|运用|独立|主导|承担|统筹|跟进|维护|确保|保证|对接|优先|相关|以上|等)+/u;
// 职责句常见的泛化尾词（团队/方法/能力…）：剥掉后仍须剩 >=2 字。
const DUTY_TAIL_NOUNS = /(?:等相关|相关|方面|工作|经验|能力|优先|人员|团队|方法)$/u;
// 中文短语内部的分隔连接词：拆成各自独立的关键词。
const CONNECTORS = /(?:以及|或者|并且|同时|的|与|和|及|或|并)/u;

function toHalfWidth(text) {
  return String(text ?? "")
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .replace(/[\u200B-\u200D\uFEFF]/g, "");
}

/**
 * 从岗位职责/职位介绍文本提取用于模糊匹配的关键词。
 *
 * 不依赖分词库：按标点/非汉字切段 → 按连接词拆短语 → 剥引导动词与泛化尾词，
 * 保留 2 字以上的中文短语与英文/技术词（PMP、SQL、C++…），按「技术词 > 长短语
 * > 短词」优先选取（默认最多 12 个）后按原文出现顺序返回。
 * 文本非空但提取不出任何词时，退回整段截断文本作为唯一关键词（至少能字面匹配）。
 * 纯函数 — 导出供测试与调用方共用。
 * @param {string} [text]
 * @param {{ max?: number }} [opts]
 * @returns {string[]}
 */
export function extractDutyKeywords(text, opts = {}) {
  const raw = toHalfWidth(text).trim();
  if (!raw) return [];
  const limit = Number.isFinite(Number(opts?.max)) && Number(opts.max) > 0 ? Math.floor(Number(opts.max)) : 12;
  const candidates = [];

  const latinRe = /[A-Za-z][A-Za-z0-9+#._/-]*[A-Za-z0-9+#]|[A-Za-z]{2,}/g;
  let match;
  while ((match = latinRe.exec(raw))) {
    const term = match[0].replace(/[._/-]+$/, "");
    if (term.length < 2 || LATIN_STOP.has(term.toLowerCase())) continue;
    candidates.push({ term, at: match.index });
  }

  const zhRe = /[\u4e00-\u9fff]+/g;
  while ((match = zhRe.exec(raw))) {
    const run = match[0];
    const startAt = match.index;
    let offset = 0;
    for (const part of run.split(CONNECTORS)) {
      const idx = run.indexOf(part, offset);
      if (idx >= 0) offset = idx + part.length;
      let piece = part;
      let prev = "";
      while (piece && piece !== prev) {
        prev = piece;
        piece = piece.replace(DUTY_LEAD_VERBS, "").replace(DUTY_TAIL_NOUNS, "");
      }
      if (piece.length < 2) continue;
      candidates.push({ term: piece, at: startAt + Math.max(0, idx) });
    }
  }

  if (candidates.length === 0) return [raw.replace(/\s+/g, " ").slice(0, 40)];

  candidates.sort((a, b) => a.at - b.at);
  const seen = new Set();
  const unique = [];
  for (const c of candidates) {
    const key = c.term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(c);
  }
  // 技术词（英文/缩写）与长短语信息量更大，超出上限时优先保留，其余按出现顺序补齐。
  const weightOf = (c) => (/[A-Za-z]/.test(c.term) ? 3 : c.term.length >= 3 ? 2 : 1);
  const ranked = [...unique].sort((a, b) => weightOf(b) - weightOf(a) || a.at - b.at);
  return ranked
    .slice(0, limit)
    .sort((a, b) => a.at - b.at)
    .map((c) => c.term);
}

/** 匹配口径归一片段：全角转半角、小写、去空白（JD 换行/空格不该把中文词拆散）。 */
export function normalizeMatchText(text) {
  return toHalfWidth(text).toLowerCase().replace(/\s+/g, "");
}

/**
 * 用一个关键词表给一段职位描述（JD 正文）做模糊匹配打分。
 * 命中判定：关键词（去空白小写后）作为子串出现在 JD 正文里。
 * 分数 = round(命中数 / 关键词总数 * 100)；无关键词或空 JD → 0 分。
 * 纯函数 — 导出供测试。
 * @param {string} [jdText]
 * @param {string[]} [keywords]
 * @returns {{ matched: string[], matchedCount: number, total: number, score: number }}
 */
export function scoreJdMatch(jdText, keywords) {
  const seen = new Set();
  const list = [];
  for (const k of Array.isArray(keywords) ? keywords : []) {
    const term = String(k ?? "").trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(term);
  }
  if (list.length === 0) return { matched: [], matchedCount: 0, total: 0, score: 0 };
  const hay = normalizeMatchText(jdText);
  if (!hay) return { matched: [], matchedCount: 0, total: list.length, score: 0 };
  const matched = [];
  for (const term of list) {
    const needle = normalizeMatchText(term);
    if (needle && hay.includes(needle)) matched.push(term);
  }
  return {
    matched,
    matchedCount: matched.length,
    total: list.length,
    score: Math.round((matched.length / list.length) * 100),
  };
}

/**
 * 为某个平台生成搜索框用的查询词：职责文本本身不适合直接粘进搜索框，取提取
 * 出的关键词——猎聘只认单关键词（取首个），其余平台最多取 4 个用 ` OR ` 连接。
 * 纯函数 — 导出供测试与两条 driver 共用。
 * @param {string[]} [keywords]
 * @param {string} source
 * @param {number} [maxTerms]
 * @returns {string}
 */
export function searchQueryForSource(keywords, source, maxTerms = 4) {
  const list = (Array.isArray(keywords) ? keywords : []).map((k) => String(k ?? "").trim()).filter(Boolean);
  if (list.length === 0) return "";
  if (String(source) === "liepin") return list[0];
  const n = Number.isFinite(Number(maxTerms)) && Number(maxTerms) > 0 ? Math.floor(Number(maxTerms)) : 4;
  return list.slice(0, n).join(" OR ");
}
