// 地图页纯逻辑：地点解析、多城市拆点、筛选排序、直线预筛、缓存键与格式化。
// 客户端与 node:test 共用；不依赖 Node 内置模块。

import { CITY_NAMES } from "../browser-search.mjs";

/** 投递后仍在进行中的状态（与规格一致，顺序即中文展示顺序）。 */
export const IN_PROGRESS_STATUSES = ["Applied", "Responded", "Interview", "Offer", "Hired"];

/** 地图图层里展示的追踪表状态：已评估 + 进行中的投递状态。 */
export const MAP_SCOPE_STATUSES = ["Evaluated", ...IN_PROGRESS_STATUSES];

/** 地图图层枚举，顺序即界面上的展示顺序。 */
export const MAP_LAYERS = ["new", "evaluated", "applied"];

/** 规整图层值：历史缓存只有 new / applied，未知值统一归到 applied。 */
export function normalizeMapLayer(layer) {
  if (layer === "new") return "new";
  if (layer === "evaluated") return "evaluated";
  return "applied";
}

/** 追踪表状态 → 所属地图图层；不在图层口径内（如已拒绝）返回 ""。 */
export function mapLayerForStatus(status) {
  const raw = String(status ?? "").trim().toLowerCase();
  const hit = MAP_SCOPE_STATUSES.find((s) => s.toLowerCase() === raw);
  if (!hit) return "";
  return hit === "Evaluated" ? "evaluated" : "applied";
}

/** 报告号比较：去掉前导零后按数字比较，非数字按小写字符串比较。 */
export function normalizeReportId(value) {
  const s = String(value ?? "").trim();
  return /^\d+$/.test(s) ? String(Number(s)) : s.toLowerCase();
}

/** 深链定位：按报告号找到地图岗位（reportNum 优先，追踪表 n 兜底）。 */
export function findJobByReportId(jobs, reportId) {
  const target = normalizeReportId(reportId);
  if (!target) return null;
  return (Array.isArray(jobs) ? jobs : []).find(
    (job) => job && (normalizeReportId(job.reportNum) === target || normalizeReportId(job.n) === target),
  ) || null;
}

export const STATUS_LABELS = {
  Evaluated: "已评估",
  Applied: "已申请",
  Responded: "已回复",
  Interview: "面试中",
  Offer: "录用通知",
  Hired: "已入职",
  Rejected: "已拒绝",
  Discarded: "已放弃",
  SKIP: "跳过",
  Expired: "职位已失效",
};

export const ALL_STATUSES = [
  "Evaluated",
  "Applied",
  "Responded",
  "Interview",
  "Offer",
  "Hired",
  "Rejected",
  "Discarded",
  "SKIP",
  "Expired",
];

export const DURATION_FILTERS = [0, 15, 30, 45, 60];
export const WINDOW_DAYS = [7, 14, 30];
export const PREFILTER_MAX_KM = 30;
export const PREFILTER_LIMIT = 50;

// 常见「区县名 → 所属城市」别名，补充 CITY_NAMES 只有城市名的情况。
const DISTRICT_CITY_ALIASES = {
  郑东新区: "郑州", 高新区: "郑州", 金水区: "郑州", 二七区: "郑州", 管城区: "郑州",
  中原区: "郑州", 惠济区: "郑州", 航空港区: "郑州", 经开区: "郑州", 中牟县: "郑州", 中牟: "郑州",
  新郑市: "郑州", 荥阳市: "郑州", 新密市: "郑州", 登封市: "郑州",
  浦东新区: "上海", 徐汇区: "上海", 静安区: "上海", 海淀区: "北京", 朝阳区: "北京",
  南山区: "深圳", 福田区: "深圳", 宝安区: "深圳", 余杭区: "杭州", 滨江区: "杭州",
};

const GENERIC_LOCATION_WORDS = /^(remote|远程|全国|不限|home|office|n\/a|—|-)$/i;

/**
 * 规整一段地点文本：去 markdown 包裹、去引号、把城市与区县之间的 `-` / 空白统一成 ` · `。
 * 不改变多城市分隔符（交给 splitLocations 拆）。
 */
export function normalizeLocationText(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.replace(/^[`"'“”‘’\s]+|[`"'“”‘’\s]+$/g, "");
  s = s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  // 括号里的补充信息只保留主地点（如「郑州-郑东新区（可能出差）」→「郑州 · 郑东新区」）。
  s = s.replace(/[（(][^）)]*[）)]/g, "").trim();
  // 「郑州-郑东新区」「郑州 二七区」→「郑州 · 郑东新区」；不触碰英文连字符词。
  s = s.replace(/([\u4e00-\u9fa5])\s*[-—–]\s*([\u4e00-\u9fa5])/g, "$1 · $2");
  s = s.replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5]{2,6}(?:区|县|市|新区|开发区|高新区))$/, "$1 · $2");
  s = s.replace(/\s*·\s*/g, " · ").replace(/\s{2,}/g, " ").trim();
  return s;
}

/**
 * 拆分多城市地点。按 `/`、`／`、`|`、`、`、`,`、`，`、`;`、`；` 切分并逐个规整、去重。
 * 返回 [] 表示未定位；返回 [原串] 表示单地点。
 */
export function splitLocations(raw) {
  const text = normalizeLocationText(raw);
  if (!text) return [];
  const parts = text
    .split(/\s*[/／|｜、,，;；]\s*/)
    .map((p) => normalizeLocationText(p))
    .filter((p) => p && !GENERIC_LOCATION_WORDS.test(p));
  return Array.from(new Set(parts));
}

/** 从地点文本推断城市名：取文本中最先出现的城市名或区县别名，避免地址里的校名/公司名带偏。 */
export function cityFromLocation(location) {
  const text = String(location ?? "").trim();
  if (!text) return "";
  let bestCity = "";
  let bestIndex = Infinity;
  for (const name of CITY_NAMES) {
    const index = text.indexOf(name);
    if (index < 0) continue;
    if (index < bestIndex || (index === bestIndex && name.length > bestCity.length)) {
      bestCity = name;
      bestIndex = index;
    }
  }
  for (const [district, city] of Object.entries(DISTRICT_CITY_ALIASES)) {
    const index = text.indexOf(district);
    if (index < 0) continue;
    if (index < bestIndex || (index === bestIndex && city.length > bestCity.length)) {
      bestCity = city;
      bestIndex = index;
    }
  }
  if (bestCity) return bestCity;
  const first = text.split(/\s*·\s*|\s+/)[0] ?? "";
  const m = first.match(/^([\u4e00-\u9fa5]{2,8}?)(?:市|区|县|新区)?$/);
  if (m && /(市|区|县|新区)$/.test(first)) {
    // 区县名但没有别名：不硬猜城市，留空让 POI 搜索把地点文本并入关键词。
    return "";
  }
  return m ? m[1] : "";
}

const CITY_SUFFIX_RE = /(?:市|自治州|地区|盟)$/;

/** 统一城市名写法：去空白与「市/自治州/地区/盟」后缀（郑州 / 郑州市 → 郑州）。 */
export function normalizeCityName(city) {
  return String(city ?? "").trim().replace(CITY_SUFFIX_RE, "");
}

/** 请求城市与返回城市是否为同一城市；未指定请求城市时不做限制。 */
export function cityMatches(requested, actual) {
  const want = normalizeCityName(requested);
  if (!want) return true;
  const got = normalizeCityName(actual);
  return Boolean(got) && got === want;
}

// 公司名里反复出现的地域词，做 POI 名称比对前先剔除，避免「南宁市烽昂」被「南宁市」这类公共词带偏。
const COMPANY_REGION_WORDS = [
  "北京", "上海", "天津", "重庆", "深圳", "广州", "杭州", "南京", "武汉", "成都", "郑州", "西安",
  "苏州", "厦门", "青岛", "大连", "合肥", "长沙", "福州", "济南", "宁波", "无锡", "佛山", "东莞",
  "珠海", "昆明", "南昌", "贵阳", "南宁", "太原", "石家庄", "沈阳", "哈尔滨", "长春", "兰州",
  "海口", "银川", "西宁", "乌鲁木齐", "呼和浩特", "拉萨", "常州", "徐州", "烟台", "温州", "嘉兴",
  "绍兴", "南通", "泉州", "盐城", "漯河", "开封", "洛阳", "新乡", "安阳", "许昌", "平顶山",
  "焦作", "信阳", "南阳", "周口", "商丘", "驻马店", "三门峡", "鹤壁", "濮阳", "济源",
  "河南", "河北", "山东", "山西", "陕西", "江苏", "浙江", "安徽", "福建", "江西", "湖北", "湖南",
  "广东", "广西", "海南", "四川", "贵州", "云南", "辽宁", "吉林", "黑龙江", "甘肃", "青海",
  "宁夏", "新疆", "西藏", "内蒙古", "中国",
];
const COMPANY_LEGAL_SUFFIX_RE = /(?:股份有限公司|有限责任公司|有限公司|集团有限公司|集团|公司|分公司|子公司|办事处|代表处|研发中心|研究所|研究院|工作室|事务所|中心)$/;
const COMPANY_INDUSTRY_SUFFIX_RE = /(?:网络信息科技|信息技术|信息科技|网络科技|电子科技|智能科技|数字科技|科技|技术|信息|网络|软件|智能|电子|实业|投资|管理|咨询|服务|人力资源|人才顾问|企服|数据|文化|传媒|商贸|贸易|电子商务|物流|医药|生物|食品|能源|环保|教育|金融|股份)$/;

function normalizeCompanyPoiText(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[\s()（）[\]【】·.,，、\-_/|｜&]/g, "");
}

/** 提取公司名的品牌核心词：去括号附注、地域词、法人后缀与常见行业后缀。 */
export function companyNameCore(company) {
  let s = String(company ?? "").trim();
  if (!s) return "";
  s = s.replace(/[（(][^）)]*[）)]/g, "");
  for (let round = 0; round < 4; round += 1) {
    const prev = s;
    s = s.replace(COMPANY_LEGAL_SUFFIX_RE, "").replace(COMPANY_INDUSTRY_SUFFIX_RE, "");
    for (const region of COMPANY_REGION_WORDS) s = s.split(region).join("");
    s = s.replace(/市/g, "");
    if (s === prev) break;
  }
  return normalizeCompanyPoiText(s);
}

// 公司名里常见的通用经营词，二字片段命中它们不能算同一家公司
// （否则「河南双汇投资发展」会匹配「河南一建投资发展」）。
const GENERIC_COMPANY_BIGRAMS = new Set([
  "投资", "资发", "发展", "知名", "管理", "咨询", "服务", "信息", "技术", "网络", "科技", "软件",
  "智能", "数字", "电子", "实业", "产业", "企业", "事业", "集团", "公司", "有限", "股份", "人力",
  "资源", "商贸", "贸易", "物流", "文化", "传媒", "教育", "金融", "能源", "环保", "生物", "医药",
  "食品", "建设", "工程", "设计", "研究", "开发", "运营", "销售", "市场", "品牌", "中心",
]);

/**
 * 公司名与高德 POI 名称是否像同一家：核心词包含，或共享至少两个非通用二字片段且覆盖六成以上。
 * 用于挡住高德模糊搜索返回的无关结果（如「软语科技」匹配到「苏园·家宴」、
 * 「Deeyeo德佑」匹配到「德佑洗护旗舰店」、「双汇投资发展」匹配到「河南一建投资发展」）。
 */
export function poiMatchesCompany(company, poiName) {
  const core = companyNameCore(company);
  const name = normalizeCompanyPoiText(poiName);
  if (!core || !name) return false;
  if (core.length === 1) return name.includes(core);
  if (name.includes(core)) return true;
  const bigrams = [];
  for (let i = 0; i + 1 < core.length; i += 1) bigrams.push(core.slice(i, i + 2));
  const meaningful = bigrams.filter((b) => !GENERIC_COMPANY_BIGRAMS.has(b));
  if (meaningful.length < 2) return false;
  const matched = meaningful.filter((b) => name.includes(b)).length;
  return matched >= 2 && matched / meaningful.length >= 0.6;
}

/** 从候选 POI 里挑出与公司名匹配的第一条；都不匹配返回 null，避免把无关结果当公司地址。 */
export function pickCompanyPoi(company, candidates) {
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (candidate && poiMatchesCompany(company, candidate.name)) return candidate;
  }
  return null;
}

// POI 匹配规则版本：改动地址/公司匹配规则后 +1，让旧规则写下的负缓存失效并重新查询。
export const POI_MATCH_VERSION = 2;

// 后缀后紧跟路名（如「花园路」里的「园」）时不能当楼宇后缀，否则会把路名切断、取不出真正的地标词。
const ADDRESS_BASE_SUFFIX_RE =
  /^(.{1,24}?)(?:\d+\s*号楼|\d+\s*[a-z]?座|[a-z]\s*座|大厦|广场|中心|科技园|软件园|产业园|工业园|创业园|园区|基地|商务楼|商务|公寓|花园|小区|写字楼|医院|酒店|研究院|研究所|大学|学院|学校|校区|号院|园|公司|集团)(?!路|街|大道|巷|弄)/;
// 地址切出来的纯通用后缀词不能单独当地标（如「大学科技园」切出「大学」会匹配一切带大学的 POI）。
const GENERIC_ADDRESS_TOKENS = new Set([
  "大学", "学院", "研究院", "研究所", "学校", "校区", "医院", "公司", "集团", "中心",
  "大厦", "广场", "园区", "基地", "科技园", "软件园", "产业园", "工业园", "创业园",
  "写字楼", "公寓", "花园", "小区", "商务楼", "商务",
]);
const ADDRESS_GENERIC_PHRASES =
  /(?:有限责任公司|股份有限公司|有限公司|分公司|办事处|集团|公司|网络信息科技|信息技术|信息科技|网络科技|电子科技|智能科技|数字科技|科技|技术|信息|网络|软件|智能|电子|实业|产业|园区|大厦|广场|中心|产业园|科技园|工业园|创业园|基地|商务|医院|酒店|大学|学院|研究院|研究所|俱乐部|健身|篮球|银行|支行|营业厅|分行|河南|郑州|街道|社区|号楼|单元)/g;

function stripAddressPunct(value) {
  return String(value ?? "").toLowerCase().replace(/[\s·()（）[\]【】,，。\-_/|｜]/g, "");
}

/** 去掉地址开头的省/市/区县与街道办前缀，得到可做楼宇/道路比对的剩余部分。 */
function addressRest(location) {
  let s = normalizeLocationText(location).toLowerCase().replace(/^[\s·\-—]+/, "");
  for (let round = 0; round < 4; round += 1) {
    const prev = s;
    s = s.replace(/^(?:河南省|河南|郑州市?|郑州|[\u4e00-\u9fa5]{2,6}?(?:新区|开发区|高新区|区|县|市))[\s·\-—]*/, "");
    if (s === prev) break;
  }
  return s.replace(/^[\u4e00-\u9fa5]{2,12}?(?:街道|镇|乡)办事处/, "").trim();
}

/** 从详细地址里取楼宇/地标核心词，去掉城市、行政区与「路+门牌」前缀。 */
function addressTokens(location) {
  const rest = addressRest(location);
  if (!rest) return [];
  const match = rest.match(ADDRESS_BASE_SUFFIX_RE);
  const base = match ? match[1] : rest.slice(0, 12);
  let parts = base.split("·").map((s) => s.trim()).filter((s) => stripAddressPunct(s).length >= 2);
  if (!parts.length) parts = [base];
  const tokens = [];
  for (let part of parts) {
    const roadMatch = part.match(/^.*?([\u4e00-\u9fa5]{1,10}(?:路|街|大道))/);
    if (roadMatch) {
      const after = part.slice(roadMatch[0].length).replace(/^[\d\s号]+/, "");
      if (stripAddressPunct(after).length >= 2) part = after;
    }
    const token = stripAddressPunct(part).slice(0, 12);
    if (token.length >= 2 && !GENERIC_ADDRESS_TOKENS.has(token)) tokens.push(token);
  }
  return tokens;
}

function longestCommonSubstringLength(a, b) {
  if (!a || !b) return 0;
  let best = 0;
  const dp = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : 0;
      if (dp[j] > best) best = dp[j];
      prev = tmp;
    }
  }
  return best;
}

/**
 * 详细地址与高德 POI 是否对得上：城市一致，且楼宇/门牌不冲突、地标核心词或长公共片段命中。
 * 用于挡住高德文本搜索的首条无关结果（如地址写「12号楼」却返回「18号楼B座」、
 * 「华为…办事处」返回「郑州高华信息技术有限公司」、「云广大厦」返回「河南农商银行」）。
 */
export function poiMatchesAddress(location, poi) {
  const loc = normalizeLocationText(location);
  if (!loc) return true;
  const poiTextRaw = String([poi?.name, poi?.poiName, poi?.address].filter(Boolean).join(" "));
  const poiText = stripAddressPunct(poiTextRaw);
  if (!cityMatches(cityFromLocation(loc), poi?.city)) return false;

  // 楼栋号：地址写了 N 号楼而 POI 写的是别的楼栋号 → 判为错楼
  const locNums = [...loc.matchAll(/(\d+)\s*号楼/g)].map((m) => m[1]);
  const poiNums = [...poiTextRaw.matchAll(/(\d+)\s*号楼/g)].map((m) => m[1]);
  if (locNums.length && poiNums.length && locNums.some((n) => !poiNums.includes(n))) return false;

  // 座号：地址写 A 座而 POI 是 B 座 → 判为错座
  const locTowers = [...loc.matchAll(/(?:^|[^a-z])([a-z])\s*座/gi)].map((m) => m[1].toUpperCase());
  const poiTowerBlob = (poiTextRaw.match(/[A-Za-z]{1,3}\s*座/g) || [])
    .map((s) => s.replace(/\s*座/, "").toUpperCase())
    .join("");
  if (locTowers.length && poiTowerBlob && locTowers.some((t) => !poiTowerBlob.includes(t))) return false;

  // 同一路名下的门牌号不一致 → 判为错地址
  const cleaned = addressRest(loc);
  for (const m of cleaned.matchAll(/([\u4e00-\u9fa5]{1,10}?(?:路|街|大道))(\d+)\s*号/g)) {
    const road = m[1];
    const no = m[2];
    const idx = poiTextRaw.indexOf(road);
    if (idx < 0) continue;
    const tail = poiTextRaw.slice(idx + road.length, idx + road.length + 8);
    const poiNo = tail.match(/^(\d+)\s*号/);
    if (poiNo && poiNo[1] !== no) return false;
  }

  const tokens = addressTokens(loc);
  if (tokens.some((t) => poiText.includes(t))) return true;
  if (longestCommonSubstringLength(
    stripAddressPunct(loc).replace(ADDRESS_GENERIC_PHRASES, ""),
    stripAddressPunct(poiTextRaw).replace(ADDRESS_GENERIC_PHRASES, ""),
  ) >= 5) return true;
  // 地址里提到的路名与 POI 地址一致（且没有门牌冲突）时，也视为命中
  const locRoads = [...cleaned.matchAll(/([\u4e00-\u9fa5]{2,8}?(?:路|街|大道))/g)].map((m) => m[1]);
  return locRoads.some((road) => poiTextRaw.includes(road));
}

/** 地址搜索候选里挑第一条与地址对得上的 POI；都不匹配返回 null。 */
export function pickAddressPoi(location, candidates) {
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (candidate && poiMatchesAddress(location, { ...candidate, poiName: candidate.name ?? candidate.poiName })) return candidate;
  }
  return null;
}

/**
 * 校验 POI 缓存条目是否仍适合它的缓存键：
 * 城市必须与键里的目标城市一致，公司条目还要求 POI 名与公司名相似。
 * 负缓存与非法坐标由调用方处理，这里只判坐标有效后的内容。
 */
export function poiEntryMatchesKey(key, entry) {
  if (!entry || typeof entry !== "object") return false;
  const lng = Number(entry.lng);
  const lat = Number(entry.lat);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return false;
  const rawKey = String(key ?? "");
  if (rawKey.startsWith("addr|")) {
    return poiMatchesAddress(rawKey.slice(5), entry);
  }
  const idx = rawKey.lastIndexOf("|");
  if (idx <= 0) return false;
  const company = rawKey.slice(0, idx);
  const cityRaw = rawKey.slice(idx + 1).trim();
  const wantCity = cityFromLocation(cityRaw) || (/^[\u4e00-\u9fa5]{2,5}$/.test(cityRaw) ? cityRaw : "");
  if (wantCity && !cityMatches(wantCity, entry.city)) return false;
  return poiMatchesCompany(company, String(entry.poiName ?? entry.name ?? ""));
}

const LOCATION_LABEL_PATTERN =
  "(?:\\b(?:work\\s+location|location)\\b|工作地点|办公地点|上班地点|工作城市|职位地点|办公地址|工作地址|上班地址|职位地址|岗位地址|地点|城市)";
const LOCATION_LABEL_RE = new RegExp(
  `${LOCATION_LABEL_PATTERN}\\s*[:：]\\s*([^\\n\\r]{0,120})`,
  "i",
);
// 原帖详情页常见「标签独占一行 / 标签在行尾」（BOSS 工作地址、猎聘 职位地址：、智联 工作地点），
// 地点文本在下一行——只认行尾标签，避免把「工作地点 公司信息 …」这类无关文案误当标签。
const LOCATION_LINE_END_RE = new RegExp(`${LOCATION_LABEL_PATTERN}\\s*[:：]?\\s*$`);
// 「工作地址「郑州…」」这类报告正文写法：标签后不跟冒号，直接用引号包住地点。
const LOCATION_QUOTED_RE = new RegExp(`${LOCATION_LABEL_PATTERN}\\s*[「『“"]([^」』”"]{2,80})[」』”"]`, "i");
// 原帖抓取文本会被压成单行（如 51job 正文里的「工作地址 河南省…」），地点紧跟在标签后的空白之后，
// 只取紧随其后的一个不含空白的片段，交给 cleanLocationValue 做地点校验。
const LOCATION_INLINE_RE = new RegExp(`${LOCATION_LABEL_PATTERN}\\s+([^\\s]{2,60})`);
// 51job 的地图区块常附带「地图完整地址：河南省郑州…」，比「工作地址」里的楼宇名更完整，作为同行的兜底。
const FULL_ADDRESS_INLINE_RE = /(?:地图)?完整地址\s*[:：]\s*([^\s]{2,80})/;
// 报告正文里的地点行常夹带备注、薪资或候选中口径，命中这些词就整段/整片丢弃。
const LOCATION_NOISE_RE =
  /(需确认|待确认|不确定|未确认|未写|未提|未说明|未注明|未提供|详见|见下|标注|估计|保守|区间|月薪|薪资|候选人|现居|工作地|出差|坐班|远程|可接受|优先|是否|意愿|安排|要求|通勤|许可|岗位|职责|面议|一致|矛盾|标记|主体|社保|签约|招聘|显示|落户|户籍|居住证|加班|检索|快照|来源|聚合|办公地(?!址))/;
const LOCATION_SPLIT_RE = /\s*[/／|｜、,，;；]\s*/;
// 地点文本后紧跟的岗位字段（智联等平台把「工作地点：…」与「汇报对象 / 上班时间」压在同一行），
// 截断这些字段，避免把「汇报对象：常务总经理」之类混进地点或挡住下一行的结构化地址。
const LOCATION_FIELD_TAIL_RE =
  /(?:汇报对象|汇报线|汇报给|上班时间|工作时间|作息时间|出勤要求|做六休一|做五休二|大小周|双休|单休|福利待遇|薪资结构|薪酬结构|经验要求|学历要求|年龄要求|招聘人数)\s*[:：]?/;
// 超过 40 字的候选文本必须带街道门牌或楼宇信息，才认定为完整地址。
const ADDRESS_DETAIL_RE = /(?:路|街|大道|巷|弄|胡同|号|栋|幢|座|楼|层|室|单元|园区|大厦|广场|中心|基地|产业园|站|机场|码头)/;

/**
 * 从报告正文 / 原帖文本中提取地点文本。只认显式标签与紧邻的中文城市名，不做无根据猜测。
 * @param {string} text
 * @returns {string} 规整后的地点文本，找不到返回 ""
 */
// 标签权重：原帖结构化「工作地址」优先于正文里泛泛的「目前地点：」等描述。
const LOCATION_LABEL_ADDRESS_RE = /工作地址|办公地址|上班地址|职位地址|岗位地址/;
const LOCATION_LABEL_PLACE_RE = /工作地点|办公地点|上班地点|职位地点|工作城市|work\s+location/i;
const LOCATION_LABEL_WEAK_RE = /地点|城市/;

function locationLabelPriority(matchedText) {
  const s = String(matchedText ?? "");
  if (LOCATION_LABEL_ADDRESS_RE.test(s)) return 4;
  if (LOCATION_LABEL_PLACE_RE.test(s)) return 3;
  if (LOCATION_LABEL_WEAK_RE.test(s)) return 2;
  return 1;
}

export function extractLocationFromText(text) {
  const raw = String(text ?? "");
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  const candidates = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // 报告里引用 config/profile.yml 的 location 字段是候选人画像描述，不是岗位地点。
    if (/config\/profile\.(?:ya?ml)|profile\.yml/i.test(line)) continue;
    const nextLineValue = () => {
      const nextLine = lines.slice(i + 1).find((l) => l.trim());
      return nextLine ? cleanLocationValue(nextLine) : "";
    };
    const inlineMatch = line.match(LOCATION_LABEL_RE);
    const lineEndMatch = line.match(LOCATION_LINE_END_RE);

    if (inlineMatch) {
      // 冒号后有内容但不像地点（如「工作地点：面议」）直接跳过，不能把下一行当作地点。
      const rawValue = String(inlineMatch[1] ?? "").trim();
      let value = rawValue ? cleanLocationValue(rawValue) : "";
      if (!value && !rawValue) value = nextLineValue();
      if (!value) {
        const fullMatch = line.match(FULL_ADDRESS_INLINE_RE);
        if (fullMatch) value = cleanLocationValue(fullMatch[1]);
      }
      if (value) candidates.push({ value, priority: locationLabelPriority(inlineMatch[0]) });
    }

    // 行尾独立标签：标签前可能已被压入同一行的正文/其他字段（如「… 做六休一 工作地点」），
    // 地点在下一行。若行本身只有该标签、已被上面的 inline 分支处理，则跳过避免重复。
    if (lineEndMatch && !(inlineMatch && inlineMatch.index === lineEndMatch.index)) {
      let value = nextLineValue();
      if (!value) {
        const fullMatch = line.match(FULL_ADDRESS_INLINE_RE);
        if (fullMatch) value = cleanLocationValue(fullMatch[1]);
      }
      if (value) candidates.push({ value, priority: locationLabelPriority(lineEndMatch[0]) });
    }

    if (!inlineMatch && !lineEndMatch) {
      const match = line.match(LOCATION_INLINE_RE) || line.match(LOCATION_QUOTED_RE);
      if (!match) continue;
      const rawValue = String(match[1] ?? "").trim();
      let value = cleanLocationValue(rawValue);
      if (!value) {
        const fullMatch = line.match(FULL_ADDRESS_INLINE_RE);
        if (fullMatch) value = cleanLocationValue(fullMatch[1]);
      }
      if (value) candidates.push({ value, priority: locationLabelPriority(match[0]) });
    }
  }
  if (!candidates.length) return "";
  // 同一页可能同时有置顶的「工作地点：郑州」、正文里泛泛的「目前地点：…」和结构化的「工作地址：详细地址」；
  // 先看标签优先级，再看具体程度（门牌/楼宇优先，其次更长），避免只留下城市或被无关描述带偏。
  let best = candidates[0];
  let bestScore = priorityScore(best);
  for (let i = 1; i < candidates.length; i += 1) {
    const score = priorityScore(candidates[i]);
    if (score > bestScore) {
      best = candidates[i];
      bestScore = score;
    }
  }
  return best.value;
}

function priorityScore(candidate) {
  return (Number(candidate.priority) || 0) * 1000 + locationCandidateScore(candidate.value);
}

function locationCandidateScore(value) {
  const text = String(value ?? "");
  return (ADDRESS_DETAIL_RE.test(text) ? 10 : 0) + Math.min(text.length, 80);
}

// 猎聘等页面会把「城市-区县 + 公司名」的地址拼接多段，同一城市后接连出现多个
// 「城市+区县」片段；这种情况只保留开头那段城市与区县，避免整行超长被丢弃或展示成公司名。
// 单个完整地址里城市名再次出现（如 BOSS 的「郑州金水区…郑州市经三路68号」）不是拼接，
// 不能截断——第二个「郑州」后面跟的是「市」而非区县。
function collapseRepeatedCityPrefix(value) {
  const match = value.match(/^([\u4e00-\u9fa5]{2,6}?)[-—–·\s]*([\u4e00-\u9fa5]{2,8}?(?:新区|开发区|高新区|区|县|市))/);
  if (!match || !CITY_NAMES.includes(match[1])) return value;
  const city = match[1];
  const citySegmentRe = new RegExp(
    `${city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!市)[-—–·\\s]*[\\u4e00-\\u9fa5]{0,4}?(?:新区|开发区|高新区|区|县)`,
    "g",
  );
  if ((value.match(citySegmentRe) || []).length < 2) return value;
  return `${city} · ${match[2]}`;
}

function stripLocationNoise(value) {
  let s = String(value ?? "").trim();
  if (!s) return "";
  // 先截掉句号 / 分号 / 竖线之后的内容与岗位字段尾巴，再拆成对括号与包裹的强调符号。
  s = s.split(/[。；;|｜]/)[0].trim();
  s = s.split(LOCATION_FIELD_TAIL_RE)[0].trim();
  s = s.replace(/^\*+|\*+$/g, "").trim();
  s = s.replace(/[（(][^）)]*[）)]/g, "").trim();
  // 剩下的孤立右括号意味着后面跟着备注（如「郑州），JD 无户籍…」），到此为止。
  s = s.split(/[)）]/)[0].trim();
  s = s.replace(/^[（()）\[\]【】《》「」『』`"'“”‘’\s]+|[（()）\[\]【】《》「」『』`"'“”‘’\s]+$/g, "").trim();
  s = s.replace(/^(?:位于|在|：|:|\s)+/, "").trim();
  if (!s) return "";
  s = collapseRepeatedCityPrefix(s);
  if (s.length > 40) {
    // 智联等详情页的完整地址常超过 40 字（如「新郑市…产业园B区12号楼3楼」），
    // 只有单行、无可拆词、且带门牌/楼宇信息的文本才放行，避免把整段备注当地点。
    if (s.length > 80 || /\s/.test(s) || !ADDRESS_DETAIL_RE.test(s)) return "";
  }
  if (/^(电话|邮箱|薪资|面议|不限|详见|见下|jd|职位描述)/i.test(s)) return "";
  return normalizeLocationText(s);
}

function isPlaceLike(normalized) {
  if (!normalized) return false;
  if (CITY_NAMES.some((c) => normalized.startsWith(c))) return true;
  if (Object.keys(DISTRICT_CITY_ALIASES).some((d) => normalized.startsWith(d))) return true;
  return /^[\u4e00-\u9fa5]{2,4}(?:省|市|区|县)/.test(normalized);
}

function validLocation(value) {
  const s = stripLocationNoise(value);
  if (!s) return "";
  if (LOCATION_NOISE_RE.test(s)) return "";
  if (!isPlaceLike(s)) return "";
  // 至少要含中文城市名、区县别名或中文区县后缀，否则视为噪声。
  const hasCity = CITY_NAMES.some((c) => s.includes(c));
  const hasDistrict =
    Object.keys(DISTRICT_CITY_ALIASES).some((d) => s.includes(d)) ||
    /[\u4e00-\u9fa5]{2,6}(?:区|县|市|新区|开发区)/.test(s);
  return hasCity || hasDistrict ? s : "";
}

function cleanLocationValue(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  // 按分隔符逐段校验，只保留像地点的片段（整段夹带备注时也能回收干净的城市）；
  // 同一城市只保留第一段，避免「郑州市，二七区…」被拆成两个同城点位。
  // 以一句描述开头（如「公司主页办公地址为…」）说明整行是备注，不从中猜地点。
  const pieces = raw.split(LOCATION_SPLIT_RE);
  if (!validLocation(pieces[0])) return "";
  const parts = [];
  const seenCity = new Set();
  for (const piece of pieces) {
    const v = validLocation(piece);
    if (!v) continue;
    const city = cityFromLocation(v) || v;
    if (seenCity.has(city)) continue;
    seenCity.add(city);
    parts.push(v);
  }
  return parts.slice(0, 3).join(" / ");
}

const COMPANY_LABEL_RE = /(?:公司名称|公司全称|公司)\s*[:：]\s*([^\n\r]{2,50})/;
// 原帖里常见没有冒号的「公司名称XXX」（BOSS 工商信息块），只在有明确标签词时匹配。
const COMPANY_NAME_NOCOLON_RE = /(?:公司名称|公司全称)\s*([^\n\r]{2,50})/;
const COMPANY_SUFFIX_RE =
  /(?:股份有限公司|有限责任公司|有限公司|集团有限公司|集团|科技|银行|证券|医院|大学|研究院|设计院|事务所|工作室|公司)$/;
const COMPANY_NOISE_RE = /(?:招聘|岗位|职位|薪资|工资|经验|学历|描述|职责|要求|福利|待遇|介绍|规模|性质|行业)/;

/**
 * 从原帖文本 / 标题推测公司名；只做保守匹配，找不到返回 fallback 或 ""。
 */
export function extractCompanyFromJd(text, title, fallback = "") {
  const fallbackName = normalizeCompanyName(fallback);
  if (fallbackName) return fallbackName;
  const raw = String(text ?? "");
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // BOSS 详情页的「公司基本信息」下一行就是当前公司简称（如「郑州泉行智数科技」），最可靠。
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] !== "公司基本信息") continue;
    const name = normalizeCompanyName(lines[i + 1] || "");
    if (name) return name;
  }
  for (const line of lines) {
    const m = line.match(COMPANY_LABEL_RE) || line.match(COMPANY_NAME_NOCOLON_RE);
    if (m) {
      const name = normalizeCompanyName(m[1]);
      if (name) return name;
    }
  }
  for (const line of lines.slice(0, 30)) {
    const candidate = line.replace(/^[【\[（(]+|[】\]）)]+$/g, "").trim();
    if (candidate.length < 3 || candidate.length > 30) continue;
    if (COMPANY_NOISE_RE.test(candidate)) continue;
    if (!/^[\u4e00-\u9fa5A-Za-z0-9（）()·&.\-]+$/.test(candidate)) continue;
    if (COMPANY_SUFFIX_RE.test(candidate)) return candidate;
  }
  const titleText = String(title ?? "").trim();
  const tm = titleText.match(/^(.{2,30}?)(?:招聘|诚聘|校园招聘)(?:[-_｜|\s]|$)/);
  if (tm) {
    const name = normalizeCompanyName(tm[1]);
    if (name) return name;
  }
  return "";
}

function normalizeCompanyName(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.replace(/[【】\[\]（）()]/g, "").replace(/\s+/g, " ").trim();
  s = s.replace(/^(公司名称|公司全称|公司)[:：]\s*/, "");
  if (s.length < 2 || s.length > 40) return "";
  if (COMPANY_NOISE_RE.test(s) && !COMPANY_SUFFIX_RE.test(s)) return "";
  return s;
}

/** 公司 + 城市 → 自动 POI 缓存键。 */
export function poiKey(company, location) {
  const city = cityFromLocation(location) || String(location ?? "").trim();
  return `${String(company ?? "").trim().toLowerCase()}|${city.toLowerCase()}`;
}

/**
 * 地点文本是否细到区县以下（街道、楼宇、园区或具体地标），足以单独拿去做 POI 搜索。
 * 只有城市或「城市 · 区县」时返回 false —— 拿区县名搜高德只会落到区中心，不能当公司位置。
 */
export function hasDetailedAddress(location) {
  const text = normalizeLocationText(location);
  if (!text) return false;
  if (ADDRESS_DETAIL_RE.test(text)) return true;
  const city = cityFromLocation(text);
  let rest = city && text.startsWith(city) ? text.slice(city.length) : text;
  rest = rest.replace(/^[\s·\-—–]+/, "");
  rest = rest.replace(/^[\u4e00-\u9fa5]{2,8}?(?:新区|开发区|高新区|区|县|市)/, "");
  rest = rest.replace(/^[\s·\-—–]+/, "");
  return rest.length >= 2 && /[\u4e00-\u9fa5A-Za-z0-9]/.test(rest);
}

/** 详细地址的独立 POI 缓存键：同公司不同办公地各存各的，不会互相覆盖。 */
export function addressPoiKey(location) {
  const text = normalizeLocationText(location);
  return text ? `addr|${text.toLowerCase()}` : "";
}

/**
 * 岗位 POI 查询键，按优先级排列：地点细到街道/楼宇时详细地址键在前（地址比公司名
 * 模糊匹配可靠，避免「天娱数科」搜到巩义的「杜甫天娱百货店」），查不到再退回公司键。
 */
export function poiLookupKeys(company, location) {
  const keys = [];
  if (hasDetailedAddress(location)) {
    const addrKey = addressPoiKey(location);
    if (addrKey) keys.push(addrKey);
  }
  if (String(company ?? "").trim() && String(location ?? "").trim()) {
    const companyKey = poiKey(company, location);
    if (!keys.includes(companyKey)) keys.push(companyKey);
  }
  return keys;
}

/**
 * 岗位 POI 缓存状态：按查询键优先级逐级判断。
 * 任一高优先级键命中坐标即 found；高优先级键未查过就仍需 pending（即使公司旧缓存已命中，
 * 也要先查过详细地址）；所有键都已有结果且均未命中才是 not_found。
 */
export function poiLookupStatus(company, location, poiCache) {
  const keys = poiLookupKeys(company, location);
  if (!keys.length) return "none";
  const cache = poiCache && typeof poiCache === "object" ? poiCache : {};
  const hasKey = (k) => Object.prototype.hasOwnProperty.call(cache, k);
  for (const key of keys) {
    if (!hasKey(key)) return "pending";
    if (cache[key]) return "found";
  }
  return "not_found";
}

/**
 * 下一个真正要查的 POI 键：待查时返回第一个还没查过的键，已命中或全部查完返回 ""。
 * 不能直接取 poiLookupKeys 的首项：详细地址键查过但没命中（负缓存 null）后，
 * 还需退回公司键继续查，否则队列一直盯着已缓存的地址键，进度永远差最后几条。
 */
export function nextPoiLookupKey(company, location, poiCache) {
  // 没有公司名时 resolve 会直接返回 no_keyword，不进入匹配队列。
  if (!String(company ?? "").trim()) return "";
  if (poiLookupStatus(company, location, poiCache) !== "pending") return "";
  const cache = poiCache && typeof poiCache === "object" ? poiCache : {};
  return poiLookupKeys(company, location).find((key) => !Object.prototype.hasOwnProperty.call(cache, key)) || "";
}

// GCJ-02 偏移公式使用的克拉索夫斯基椭球参数。
const GCJ_SEMI_MAJOR_AXIS = 6378245.0;
const GCJ_ECCENTRICITY_SQUARED = 0.00669342162296594323;

function outOfChinaBounds(lng, lat) {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLatOffset(x, y) {
  let offset = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  offset += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  offset += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  offset += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return offset;
}

function transformLngOffset(x, y) {
  let offset = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  offset += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  offset += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  offset += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return offset;
}

/**
 * WGS-84 → GCJ-02：浏览器 Geolocation 返回 WGS-84，高德底图 / POI / 驾车规划使用 GCJ-02，
 * 直接混用会偏移数百米。中国境外高德不偏移，原样返回；坐标非法返回 null。
 */
export function wgs84ToGcj02(lng, lat) {
  if (lng === null || lng === undefined || lng === "" || lat === null || lat === undefined || lat === "") return null;
  const x = Number(lng);
  const y = Number(lat);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) return null;
  if (outOfChinaBounds(x, y)) return { lng: x, lat: y };
  const deltaLat = transformLatOffset(x - 105, y - 35);
  const deltaLng = transformLngOffset(x - 105, y - 35);
  const radLat = (y * Math.PI) / 180;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_ECCENTRICITY_SQUARED * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  const dLat = (deltaLat * 180) / (((GCJ_SEMI_MAJOR_AXIS * (1 - GCJ_ECCENTRICITY_SQUARED)) / (magic * sqrtMagic)) * Math.PI);
  const dLng = (deltaLng * 180) / ((GCJ_SEMI_MAJOR_AXIS / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return { lng: x + dLng, lat: y + dLat };
}

/** 两点直线距离（km）。入参 {lng, lat}；非法返回 null。 */
export function haversineKm(a, b) {
  if (!a || !b) return null;
  const lng1 = Number(a.lng), lat1 = Number(a.lat), lng2 = Number(b.lng), lat2 = Number(b.lat);
  if (![lng1, lat1, lng2, lat2].every(Number.isFinite)) return null;
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)) * 10) / 10;
}

/** 起点按约 100 米网格取键（写在浏览器端缓存，不落服务端）。 */
export function originGridKey(origin) {
  if (!origin || !Number.isFinite(Number(origin.lng)) || !Number.isFinite(Number(origin.lat))) return "";
  return `${Number(origin.lng).toFixed(3)},${Number(origin.lat).toFixed(3)}`;
}

/** 驾车缓存键：100 米网格起点 + POI 终点（保留 5 位小数）。 */
export function routeCacheKey(origin, destination) {
  const grid = originGridKey(origin);
  if (!grid || !destination) return "";
  const lng = Number(destination.lng), lat = Number(destination.lat);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return "";
  return `${grid}>${lng.toFixed(5)},${lat.toFixed(5)}`;
}

/** 直线预筛：30 km 内、最多 50 条，按直线距离升序返回。 */
export function prefilterNearby(points, origin, opts = {}) {
  const maxKm = opts.maxKm ?? PREFILTER_MAX_KM;
  const limit = opts.limit ?? PREFILTER_LIMIT;
  if (!origin) return [];
  const candidates = [];
  for (const p of Array.isArray(points) ? points : []) {
    if (!p || !p.destination) continue;
    const km = haversineKm(origin, p.destination);
    if (km == null || km > maxKm) continue;
    candidates.push({ ...p, straightKm: km });
  }
  candidates.sort((a, b) => a.straightKm - b.straightKm);
  return candidates.slice(0, limit);
}

export function formatDrivingMinutes(minutes) {
  if (minutes == null || !Number.isFinite(Number(minutes))) return "";
  const m = Math.max(1, Math.round(Number(minutes)));
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} 小时 ${rest} 分` : `${h} 小时`;
}

export function formatKm(km) {
  if (km == null || !Number.isFinite(Number(km))) return "";
  const n = Number(km);
  if (n >= 100) return `${Math.round(n)} km`;
  return `${n.toFixed(1)} km`;
}

/** 把接口返回的 jobs 展开成地点变体（每个地点一条）。手动纠错存在时优先手动结果。 */
export function expandVariants(jobs) {
  const out = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const base = { ...job };
    const manual = base.manual && Number.isFinite(Number(base.manual.lng)) && Number.isFinite(Number(base.manual.lat))
      ? base.manual
      : null;
    if (manual) {
      out.push({
        ...base,
        id: `${base.id}#manual`,
        jobId: base.id,
        location: normalizeLocationText(manual.location || base.location || ""),
        destination: { lng: Number(manual.lng), lat: Number(manual.lat) },
        poiName: manual.poiName || "",
        poiAddress: manual.address || "",
        poiDistrict: manual.district || "",
        manual: true,
        needsLocationText: false,
      });
      continue;
    }
    const locs = Array.isArray(base.locations) && base.locations.length
      ? base.locations
      : splitLocations(base.location || "");
    // 按「岗位 + 城市」去重：同城的多个写法（如「郑州」「郑州-郑东新区」）只留一个点。
    const seenCity = new Set();
    for (const loc of locs) {
      const city = cityFromLocation(loc) || loc;
      if (seenCity.has(city)) continue;
      seenCity.add(city);
      out.push({
        ...base,
        id: `${base.id}#${loc}`,
        jobId: base.id,
        location: loc,
        destination: null,
        manual: false,
        needsLocationText: false,
      });
    }
  }
  return out;
}

/**
 * 判断岗位是否缺少可上图所需的信息：
 * 缺地点，或缺公司名（高德 POI 匹配必须按公司名搜索，不能拿岗位名去猜）。
 * 已手动确认位置（含补地点）的岗位直接可上图。
 */
export function isJobUnlocated(job) {
  if (!job) return true;
  // 手动确认过位置（含补地点）的岗位直接可上图，不再算未定位。
  if (job.manual && Number.isFinite(Number(job.manual.lng)) && Number.isFinite(Number(job.manual.lat))) return false;
  const hasLoc = splitLocations(job.location || "").length > 0 || Boolean(job.locations && job.locations.length);
  if (!hasLoc) return true;
  if (!String(job.company ?? "").trim() || String(job.company).trim() === "?") return true;
  return false;
}

/**
 * 「缺少地点」的完整口径（与地图页列表一致）：缺地点/公司名，或该岗位没有任何城市变体
 * 命中公司 POI。未匹配（pending，地图页不再现场查询）与全部未命中也归入缺少地点。
 * 用于自动补抓任务，避免前端列为缺少地点却永远不进队列。
 */
export function isJobMissingForMap(job, variants, poiCache) {
  if (isJobUnlocated(job)) return true;
  const own = (Array.isArray(variants) ? variants : []).filter((v) => v && v.jobId === job.id && !v.manual);
  if (!own.length || !String(job.company ?? "").trim()) return false;
  // 有任一城市变体命中坐标（含详细地址兜底）就不算缺少地点；待匹配或未命中都归缺少地点。
  return own.every((v) => poiLookupStatus(job.company, v.location, poiCache) !== "found");
}

/**
 * 需要丢弃的过期 POI 负缓存键：仅当岗位地点真的变了（补抓/人工改地点后）才清，
 * 旧地点查不到的负缓存不能继续挡住新地点。
 * 首次加载 prevJobs 为空时不能清：否则已有详细地址的「查不到」结果会被反复丢弃，
 * 每次刷新都重新进入匹配队列。详细地址本来就优先于公司键查询，公司负缓存不挡地址兜底。
 */
export function poiKeysToReset(prevJobs, nextJobs, poiCache) {
  const prevById = new Map((Array.isArray(prevJobs) ? prevJobs : []).map((j) => [j && j.id, j]));
  const out = new Set();
  for (const job of Array.isArray(nextJobs) ? nextJobs : []) {
    if (!job || !job.company) continue;
    const prev = prevById.get(job.id);
    if (prev && prev.location !== job.location) {
      out.add(poiKey(job.company, prev.location));
      out.add(poiKey(job.company, job.location));
    }
  }
  return [...out];
}

/** 对变体按当前筛选条件过滤：图层 + 新岗位时间窗 + 关键字 + 驾车时长。 */
export function filterVariants(variants, filters) {
  const layers = filters.layers ?? { new: true, evaluated: true, applied: true };
  const days = Number(filters.windowDays) || 7;
  const durationMax = Number(filters.duration) || 0;
  const q = String(filters.query ?? "").trim().toLowerCase();
  return (Array.isArray(variants) ? variants : []).filter((v) => {
    if (v.layer === "new") {
      if (!layers.new) return false;
      if (v.postedDays != null && Number(v.postedDays) > days) return false;
    } else if (v.layer === "evaluated") {
      if (!layers.evaluated) return false;
    } else if (!layers.applied) return false;
    if (q) {
      const hay = [v.company, v.role, v.location, v.source, v.status].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (durationMax > 0) {
      if (v.drivingMinutes == null || v.drivingMinutes > durationMax) return false;
    }
    return true;
  });
}

/**
 * 列表行：同一岗位只出现一次，取当前可用的最佳变体（已算驾车取时长最短，否则直线最近）。
 * 缺少地点的岗位不在这里（走「缺少地点」列表）。
 */
export function buildListRows(variants) {
  const byJob = new Map();
  for (const v of variants) {
    if (!v || !v.destination) continue;
    if (!byJob.has(v.jobId)) byJob.set(v.jobId, []);
    byJob.get(v.jobId).push(v);
  }
  const rows = [];
  for (const [jobId, list] of byJob) {
    const sorted = [...list].sort(compareVariant);
    rows.push({ jobId, representative: sorted[0], variants: list });
  }
  rows.sort((a, b) => compareVariant(a.representative, b.representative));
  return rows;
}

function compareVariant(a, b) {
  const ad = a.drivingMinutes, bd = b.drivingMinutes;
  if (ad != null && bd != null) return ad - bd || (a.drivingKm ?? 0) - (b.drivingKm ?? 0);
  if (ad != null) return -1;
  if (bd != null) return 1;
  const as = a.straightKm, bs = b.straightKm;
  if (as != null && bs != null) return as - bs;
  if (as != null) return -1;
  if (bs != null) return 1;
  return 0;
}

/** 图层计数：只按图层 + 时间窗 + 关键字计，不受驾车时长筛选影响。 */
export function countByLayer(jobs, filters) {
  const layers = filters.layers ?? { new: true, evaluated: true, applied: true };
  const days = Number(filters.windowDays) || 7;
  const q = String(filters.query ?? "").trim().toLowerCase();
  const counts = { new: 0, evaluated: 0, applied: 0 };
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (job.layer === "new") {
      if (!layers.new) continue;
      if (job.postedDays != null && Number(job.postedDays) > days) continue;
    } else if (job.layer === "evaluated") {
      if (!layers.evaluated) continue;
    } else if (!layers.applied) continue;
    if (q) {
      const hay = [job.company, job.role, job.location, (job.locations || []).join(" "), job.source].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(q)) continue;
    }
    counts[job.layer] += 1;
  }
  return counts;
}

/**
 * 低缩放级别的简单网格聚合：同一网格内的点位合并成一个聚合点，放大后自动散开。
 * 入参点位形如 { id, layer, destination:{lng,lat}, ... }；返回 single / cluster 混合数组。
 */
/** 聚合网格边长（度）。缩放只在跨档时改变网格，同一档内不需要重建点位。 */
export function clusterGrid(zoom) {
  const z = Number(zoom) || 0;
  return z >= 15 ? 0 : z >= 13 ? 0.02 : z >= 12 ? 0.06 : z >= 11 ? 0.15 : z >= 10 ? 0.4 : 1.2;
}

export function clusterPoints(items, zoom) {
  const grid = clusterGrid(zoom);
  const list = (Array.isArray(items) ? items : []).filter((p) => p && p.destination);
  if (!grid) {
    return list.map((p) => ({
      type: "single",
      item: p,
      lng: Number(p.destination.lng),
      lat: Number(p.destination.lat),
    }));
  }
  const groups = new Map();
  for (const p of list) {
    const lng = Number(p.destination.lng);
    const lat = Number(p.destination.lat);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
    const key = `${Math.round(lng / grid)}:${Math.round(lat / grid)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const out = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      const p = group[0];
      out.push({ type: "single", item: p, lng: Number(p.destination.lng), lat: Number(p.destination.lat) });
      continue;
    }
    const lng = group.reduce((s, p) => s + Number(p.destination.lng), 0) / group.length;
    const lat = group.reduce((s, p) => s + Number(p.destination.lat), 0) / group.length;
    const layers = new Set(group.map((p) => p.layer));
    out.push({
      type: "cluster",
      count: group.length,
      items: group,
      lng,
      lat,
      layer: layers.size === 1 ? [...layers][0] : "mixed",
    });
  }
  return out;
}

/** 日期差（天）：YYYY-MM-DD 相对 now 的天数，向下取整，负数归零。 */
export function postedDaysAgo(postedAt, now = Date.now()) {
  if (!postedAt) return 0;
  const t = Date.parse(postedAt);
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((now - t) / 86_400_000));
}
