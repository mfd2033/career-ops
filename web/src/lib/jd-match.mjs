// jd-match.mjs — 岗位职责文本 → 关键词提取、职位描述（JD）模糊匹配打分。
// 纯 .mjs：node:test 直接导入；Web 客户端/服务端（bsk 路径）与扩展路径共用
// 同一份实现，避免两条 driver 的匹配口径漂移。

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

// 中文没有空格，纯算法切词（按标点/连接词/引导动词硬切）会把「需求评审」「端到端管理」
// 这类固定搭配切成半截长句，而真实 JD 几乎不会逐字照抄整句。这里用一份常见职责词表
// 做最长匹配：职责文本里认得出的词直接作为关键词，认不出的文本再退回通用切分。
const DUTY_LEXICON = [
  "端到端", "项目管理", "项目经理", "软件项目", "项目计划", "项目进度", "项目立项", "项目交付",
  "项目文档", "项目管理文档", "项目复盘", "项目总结", "项目目标", "项目范围", "项目成本", "项目质量",
  "交付管理", "交付物", "交付", "风险管理", "风险控制", "风险", "成本控制", "成本管理", "成本", "预算管理", "预算",
  "进度管理", "进度跟踪", "进度", "范围管理", "质量管理", "质量门禁", "质量", "门禁",
  "知识库", "最佳实践", "流程标准化", "流程优化", "流程规范", "流程", "标准化", "制度", "规范", "文档",
  "汇报", "沟通协调", "沟通", "协调", "跨部门协作", "跨部门", "跨团队", "团队协作", "协作",
  "团队管理", "团队建设", "团队氛围", "团队", "资源协调", "资源冲突", "资源分配", "资源", "外部依赖", "依赖",
  "供应商", "外部供应商", "应对预案", "应急预案", "预案", "需求变更", "需求蔓延", "需求评审", "需求分析",
  "需求调研", "需求落地", "需求管理", "需求", "工作量评估", "工作量", "任务拆解", "任务分配", "任务",
  "排期规划", "排期", "里程碑", "每日站会", "站会", "晨会", "迭代规划", "迭代", "评审", "复盘会议",
  "复盘", "上线复盘", "上线", "发布", "验收", "测试验收", "质量验收", "敏捷开发", "敏捷", "瀑布", "看板",
  "制度流程", "绩效", "考核", "目标", "OKR", "KPI", "计划", "统筹", "推进", "落地", "执行", "监控",
  "跟踪", "跟进", "闭环", "会议", "周会", "月报", "周报", "报告", "汇报材料",
  "研发效能", "研发流程", "研发跟进", "研发", "开发", "前端", "后端", "前后端", "代码评审", "代码辅导",
  "代码规范", "代码", "单元测试", "自动化测试", "测试", "运维", "部署", "联调", "调试", "架构设计", "架构",
  "技术方案", "技术评审", "技术分享", "技术能力", "技术瓶颈", "技术文档", "技术", "性能优化", "优化", "重构",
  "数据库", "接口", "设计文档", "需求文档", "产品设计", "产品", "产品经理", "业务方", "业务", "运营",
  "数据分析", "数据处理", "数据统计", "数据", "报表", "系统", "平台", "模块", "功能", "版本", "交付实施",
  "实施", "售前", "售后", "客户", "用户", "市场", "营销", "推广", "渠道", "销售", "商务", "合同", "招投标",
  "财务", "税务", "会计", "核算", "报销", "招聘", "培训", "员工", "薪酬", "考勤", "行政", "采购", "仓储",
  "物流", "供应链", "生产", "制造", "排产", "质检", "安全", "合规", "法务", "支持", "服务", "辅导",
  "分享", "沉淀", "培训体系", "部门", "跨部门沟通", "厂商", "分包", "外协", "验收标准",
].sort((a, b) => b.length - a.length);

// JD 里高频出现的通用词：几乎任何岗位都有，权重压低，避免把无关职位的分数抬起来。
const GENERIC_TERMS = new Set([
  "管理", "开发", "测试", "团队", "项目", "产品", "评审", "计划", "流程", "质量", "沟通", "协调", "文档",
  "交付", "进度", "风险", "研发", "复盘", "验收", "上线", "规划", "迭代", "会议", "优化", "业务", "系统",
  "数据", "客户", "销售", "实施", "财务", "部门", "汇报", "跟进", "支持", "服务", "设计", "运营", "市场",
  "培训", "分享", "标准", "制度", "执行", "资源", "需求", "任务", "发布", "版本", "平台", "功能",
  "代码", "技术", "方案", "厂商", "合同", "报表", "预算", "成本", "目标", "推进", "落地", "沉淀",
  "规范", "优化", "梳理", "输出", "参与", "配合", "协助", "保障", "提升", "驱动", "负责", "搭建",
  "维护", "管理", "编写", "整理", "收集", "反馈", "处理", "解决", "分析", "研究", "学习", "指导",
]);

function toHalfWidth(text) {
  return String(text ?? "")
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .replace(/[\u200B-\u200D\uFEFF]/g, "");
}

/** 按通用规则（连接词 + 引导动词/尾词）切中文短语，词表兜底时使用。 */
function extractGenericCandidates(raw) {
  const out = [];
  const zhRe = /[\u4e00-\u9fff]+/g;
  let match;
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
      out.push({ term: piece, at: startAt + Math.max(0, idx) });
    }
  }
  return out;
}

/** 用职责词表对中文串做最长匹配，跳过认不出的字。 */
function extractLexiconCandidates(raw) {
  const out = [];
  const zhRe = /[\u4e00-\u9fff]+/g;
  let match;
  while ((match = zhRe.exec(raw))) {
    const run = match[0];
    let i = 0;
    while (i < run.length) {
      const rest = run.slice(i);
      const hit = DUTY_LEXICON.find((word) => rest.startsWith(word));
      if (hit) {
        out.push({ term: hit, at: match.index + i });
        i += hit.length;
      } else {
        i += 1;
      }
    }
  }
  return out;
}

function extractLatinCandidates(raw) {
  const out = [];
  const latinRe = /[A-Za-z][A-Za-z0-9+#._/-]*[A-Za-z0-9+#]|[A-Za-z]{2,}/g;
  let match;
  while ((match = latinRe.exec(raw))) {
    const term = match[0].replace(/[._/-]+$/, "");
    if (term.length < 2 || LATIN_STOP.has(term.toLowerCase())) continue;
    out.push({ term, at: match.index });
  }
  return out;
}

function termWeight(term) {
  if (/[A-Za-z]/.test(term)) return 3;
  if (GENERIC_TERMS.has(term)) return 0.35;
  if (term.length >= 4) return 2;
  if (term.length === 3) return 1.5;
  return 0.8;
}

/**
 * 从岗位职责/职位介绍文本提取用于模糊匹配的关键词。
 *
 * 中文按职责词表做最长匹配（表里认不出的词不保留），英文/技术词按正则提取；
 * 词表命中不足 3 个时退回通用切分（按连接词/引导动硬切）——保证任意职责文本
 * 都提得出关键词。按「技术词 > 长词 > 短词」优先选取（默认最多 40 个）后按原文
 * 出现顺序返回；文本非空但提不出任何词时，退回整段截断文本作为唯一关键词。
 * 纯函数 — 导出供测试与调用方共用。
 * @param {string} [text]
 * @param {{ max?: number }} [opts]
 * @returns {string[]}
 */
export function extractDutyKeywords(text, opts = {}) {
  const raw = toHalfWidth(text).trim();
  if (!raw) return [];
  const limit = Number.isFinite(Number(opts?.max)) && Number(opts.max) > 0 ? Math.floor(Number(opts.max)) : 40;
  const latin = extractLatinCandidates(raw);
  const lex = extractLexiconCandidates(raw);
  const zh = lex.length >= 3 ? lex : extractGenericCandidates(raw);
  const candidates = [...latin, ...zh];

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
  // 技术词与长词信息量更大，超出上限时优先保留，其余按出现顺序补齐。
  const ranked = [...unique].sort((a, b) => termWeight(b.term) - termWeight(a.term) || a.at - b.at);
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
 * 单个关键词的命中质量（0 / 0.25 / 0.5 / 1）。
 * 精确子串命中记 1；3 字以上中文词允许按二字切片部分命中（贴合「模糊搜索」：
 * JD 里「项目进度管理」也能命中「项目进度」），但阈值从严，避免泛化词把无关
 * 职位抬分。
 */
function matchQuality(term, hay) {
  const needle = normalizeMatchText(term);
  if (!needle) return 0;
  if (hay.includes(needle)) return 1;
  if (/[A-Za-z]/.test(needle) || needle.length <= 2) return 0;
  const grams = [];
  for (let i = 0; i < needle.length - 1; i++) grams.push(needle.slice(i, i + 2));
  let hits = 0;
  for (const g of grams) if (hay.includes(g)) hits++;
  const ratio = hits / grams.length;
  if (needle.length === 3) return ratio >= 1 ? 0.5 : 0;
  if (needle.length === 4) return ratio >= 0.75 ? 0.5 : ratio >= 0.5 ? 0.25 : 0;
  return ratio >= 0.6 ? 0.5 : 0;
}

/**
 * 用一个关键词表给一段职位描述（JD 正文）做模糊匹配打分。
 * 命中判定：精确子串 → 满权；3 字以上中文词按二字切片 ≥ 阈值 → 记部分命中。
 * 分数 = round(100 × Σ(命中质量 × 词权重) / Σ词权重)；无关键词或空 JD → 0 分。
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
  let totalWeight = 0;
  let gotWeight = 0;
  for (const term of list) {
    const weight = termWeight(term);
    totalWeight += weight;
    const quality = matchQuality(term, hay);
    if (quality > 0) {
      gotWeight += weight * quality;
      matched.push(term);
    }
  }
  const score = totalWeight > 0 ? Math.round((gotWeight / totalWeight) * 100) : 0;
  return {
    matched,
    matchedCount: matched.length,
    total: list.length,
    score,
  };
}
