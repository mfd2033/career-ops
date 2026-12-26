// browser-search.mjs — pure helpers for the Explorer's THIRD discovery mode:
// "browser" scans the Chinese boards (BOSS直聘/猎聘/智联招聘) through the user's
// OWN logged-in browser via bsk-extract.mjs (those boards wall headless and
// logged-out browsers). Plain .mjs on purpose: node:test can import it directly,
// and the Next.js app (client-safe types in lib/explore.ts) re-exports the
// constants from here so UI chrome and server routing can never drift.

import { buildTitleFilterExplained } from "./core/title-keywords.mjs";

/** The closed set of Chinese job boards the browser mode can search. */
export const BROWSER_SOURCES = ["zhipin", "liepin", "zhaopin", "51job"];

/**
 * Search-URL templates per platform. `{q}` is replaced with the URI-encoded
 * Chinese query. These are the pages bsk-extract.mjs navigates to in the user's
 * logged-in browser; it then collects every job-detail anchor on the page.
 *
 * Each template is the NATIONAL (no city) search. When a known city is passed
 * to buildSearchUrls, the platform-native city slot is added per source —
 * see BROWSER_CITY_MAP and applyBrowserCity below.
 */
export const SEARCH_TEMPLATES = {
  zhipin: "https://www.zhipin.com/web/geek/job?query={q}",
  liepin: "https://www.liepin.com/zhaopin/?key={q}",
  zhaopin: "https://www.zhaopin.com/jobs?kw={q}",
  // 51job 的「全国」码是 000000，但实测站点会把它换成登录账号的默认城市
  // （2026-12-15：传 000000 实际按郑州 170200 返回）——这是站点行为，不是拼错。
  // 要真按城市采，必须在 URL 里显式给 jobArea，见 BROWSER_CITY_MAP 的 51job 列。
  "51job": "https://we.51job.com/pc/search?jobArea=000000&keyword={q}",
};

/**
 * Logical Chinese city names → the platform-native value each board filters by.
 * Every entry here has been cross-checked against the live portals / public
 * scrapers (BOSS city codes, 猎聘 city-{slug} paths, 智联 `jl=` names). A city
 * NOT in this map is silently treated as "no city filter" (national search) —
 * the browser hunt never crashes over an unknown city.
 *
 *   • zhipin → `&city={code}`  (e.g. 郑州 = 101180100)
 *   • liepin → `&dq={code}`   (dq 数字城市码，e.g. 郑州 = 150020; 替代已失效的 /city-{slug}/ 路径)
 *   • zhaopin → `&jl={code}`  (智联数字城市码，e.g. 郑州 = 719; 中文名 jl 已失效, 返回全国职位)
 *   • 51job  → `&jobArea={code}` (51job 六位地区码，e.g. 郑州 = 170200)
 *
 * 51job 列的值取自站方自带的地区表 `seo_dd_areas.js`（搜索页加载的静态资源，
 * 2026-12-15 抓取），不是逐城猜出来的；郑州 170200 与线上搜索结果的城市一致。
 */
export const BROWSER_CITY_MAP = {
  北京: { zhipin: "101010100", liepin: "010", zhaopin: "530", "51job": "010000" },
  上海: { zhipin: "101020100", liepin: "020", zhaopin: "538", "51job": "020000" },
  广州: { zhipin: "101280100", liepin: "050020", zhaopin: "763", "51job": "030200" },
  深圳: { zhipin: "101280600", liepin: "050090", zhaopin: "765", "51job": "040000" },
  杭州: { zhipin: "101210100", liepin: "070020", zhaopin: "653", "51job": "080200" },
  成都: { zhipin: "101270100", liepin: "280020", zhaopin: "801", "51job": "090200" },
  武汉: { zhipin: "101200100", liepin: "170020", zhaopin: "736", "51job": "180200" },
  南京: { zhipin: "101190100", liepin: "060020", zhaopin: "635", "51job": "070200" },
  苏州: { zhipin: "101190400", liepin: "060080", zhaopin: "639", "51job": "070300" },
  西安: { zhipin: "101110100", liepin: "270020", zhaopin: "854", "51job": "200200" },
  天津: { zhipin: "101030100", liepin: "030", zhaopin: "531", "51job": "050000" },
  重庆: { zhipin: "101040100", liepin: "040", zhaopin: "551", "51job": "060000" },
  郑州: { zhipin: "101180100", liepin: "150020", zhaopin: "719", "51job": "170200" },
  长沙: { zhipin: "101250100", liepin: "180020", zhaopin: "749", "51job": "190200" },
  济南: { zhipin: "101120100", liepin: "250020", zhaopin: "702", "51job": "120200" },
  青岛: { zhipin: "101120200", liepin: "250070", zhaopin: "703", "51job": "120300" },
  合肥: { zhipin: "101220100", liepin: "080020", zhaopin: "664", "51job": "150200" },
  福州: { zhipin: "101230100", liepin: "090020", zhaopin: "681", "51job": "110200" },
  厦门: { zhipin: "101230200", liepin: "090040", zhaopin: "682", "51job": "110300" },
  昆明: { zhipin: "101290100", liepin: "310020", zhaopin: "831", "51job": "250200" },
  贵阳: { zhipin: "101260100", liepin: "120020", zhaopin: "822", "51job": "260200" },
  南宁: { zhipin: "101300100", liepin: "110020", zhaopin: "785", "51job": "140200" },
  海口: { zhipin: "101310100", liepin: "130020", zhaopin: "799", "51job": "100200" },
  南昌: { zhipin: "101240100", liepin: "200020", zhaopin: "691", "51job": "130200" },
  太原: { zhipin: "101100100", liepin: "260020", zhaopin: "576", "51job": "210200" },
  石家庄: { zhipin: "101090100", liepin: "140020", zhaopin: "565", "51job": "160200" },
  呼和浩特: { zhipin: "101080100", liepin: "220020", zhaopin: "587", "51job": "280200" },
  沈阳: { zhipin: "101070100", liepin: "210020", zhaopin: "599", "51job": "230200" },
  大连: { zhipin: "101070200", liepin: "210040", zhaopin: "600", "51job": "230300" },
  长春: { zhipin: "101060100", liepin: "190020", zhaopin: "613", "51job": "240200" },
  哈尔滨: { zhipin: "101050100", liepin: "160020", zhaopin: "622", "51job": "220200" },
  兰州: { zhipin: "101160100", liepin: "100020", zhaopin: "864", "51job": "270200" },
  乌鲁木齐: { zhipin: "101130100", liepin: "300020", zhaopin: "890", "51job": "310200" },
  西宁: { zhipin: "101150100", liepin: "240020", zhaopin: "878", "51job": "320200" },
  银川: { zhipin: "101170100", liepin: "230020", zhaopin: "886", "51job": "290200" },
};

/**
 * The logical Chinese city names (BROWSER_CITY_MAP keys) as a flat array.
 * Consumed by bsk-extract.mjs to build the in-browser card-text matcher for
 * the city-extraction pass (方案1): zhipin/liepin anchors carry no structured
 * city, so the extraction scans the card text for the first known city name.
 * Exported here so the injected page script and the Node-side tests share ONE
 * list — the map keys are the source of truth.
 */
export const CITY_NAMES = Object.keys(BROWSER_CITY_MAP);

/**
 * Inject a platform-native city slot into a search URL. Pure — exported for
 * tests. Returns the URL unchanged when the source has no city mechanism or
 * the native value is empty (national search).
 * @param {string} source
 * @param {string} baseUrl
 * @param {string} nativeValue
 * @returns {string}
 */
export function applyBrowserCity(source, baseUrl, nativeValue) {
  const native = String(nativeValue ?? "").trim();
  if (!native) return baseUrl;
  switch (source) {
    case "51job": {
      // 51job 的模板自带 jobArea=000000（全国占位），有城市时**替换**而不是追加：
      // 同一 URL 出现两个 jobArea 时站点取哪一个没有文档保证，替换只有一种解释。
      const url = new URL(baseUrl);
      url.searchParams.set("jobArea", native);
      return url.toString();
    }
    case "zhipin":
    case "zhaopin":
    case "liepin":
      // BOSS → &city=<code>; 智联 → &jl=<name>; 猎聘 → &dq=<code> (城市码，替代已失效的
      // /city-{slug}/ 路径——slug 不产生城市过滤，dq 参数实测有效)
      return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${source === "zhipin" ? "city" : source === "zhaopin" ? "jl" : "dq"}=${encodeURIComponent(native)}`;
    default:
      return baseUrl;
  }
}

/**
 * Resolve a logical Chinese city name to the platform-native search value, or ""
 * when the city is unknown/empty (national search). Pure — exported for tests.
 * @param {string} source
 * @param {string} cityName
 * @returns {string}
 */
export function browserCityValue(source, cityName) {
  const name = String(cityName ?? "").trim();
  if (!name) return "";
  const entry = BROWSER_CITY_MAP[name];
  return entry ? String(entry[source] ?? "") : "";
}

/**
 * Q2 zero-tolerance post-discovery gate: is this discovered job in the target
 * city? A job that carries an explicit city field (e.g. 智联's positionList
 * `workCity`) is judged on that field FIRST — it is the reliable signal; the
 * title is only a fallback for platforms whose list cards don't expose a city
 * (猎聘/BOSS anchors). When a city is requested it MUST match — a job with no
 * matching city/title signal is dropped, never kept on trust that the search
 * URL's city parameter filtered it. No city requested → everything passes.
 * Pure — exported for tests.
 * @param {{ city?: string, title?: string } | undefined} job
 * @param {string} [cityName] logical Chinese city, e.g. "郑州"; "" = no gate
 * @returns {boolean}
 */
export function matchesBrowserCity(job, cityName) {
  const city = String(cityName ?? "").trim();
  if (!city) return true;
  const jobCity = String(job?.city ?? "").trim();
  if (jobCity) {
    // workCity values are usually exact ("郑州") but can be compound
    // ("郑州 金水区") — accept either containment direction.
    return jobCity === city || jobCity.includes(city) || city.includes(jobCity);
  }
  return String(job?.title ?? "").includes(city);
}

/**
 * Apply the city gate to a LIST of jobs — the list-level sibling of
 * matchesBrowserCity, mirroring applyBrowserSalaryGate so both drivers wire
 * their gates the same way (ADR-0029 决议 1/7). Before this existed only the
 * bsk path ran the city gate, per job inside its collection loop; the extension
 * path ran the salary gate alone, so a city-filtered hunt leaked异地 postings.
 * Keeping the gate at list level is what lets the two drivers' keep/drop be
 * asserted equal instead of merely hoped equal.
 *
 * No city requested (falsy/empty) → returned unchanged (gate off). Pure —
 * exported for tests.
 * @param {Array<{ city?: string, title?: string }>} [jobs]
 * @param {string} [cityName] logical Chinese city, e.g. "郑州"; "" = gate off
 * @returns {Array<*>}
 */
export function applyBrowserCityGate(jobs, cityName) {
  const list = Array.isArray(jobs) ? jobs : [];
  const city = String(cityName ?? "").trim();
  if (!city) return list;
  return list.filter((j) => matchesBrowserCity(j, city));
}

/**
 * The city selector's explicit "search the whole country on purpose" value
 * (ADR-0029 决议 6). It is a real, selectable OPTION rather than the empty
 * string, because empty now means "unset — use my long-term preference" and the
 * two states must stay distinguishable both on screen and in a shared link.
 *
 * Safe as a sentinel: the city box only ever offers BROWSER_CITY_MAP keys plus
 * this one, and a real placename never collides with it. It also degrades
 * correctly downstream — `browserCityValue` does not know it, so the search URL
 * gets no city slot, which is exactly the national search it asks for.
 */
export const ZH_CITY_ANY = "全国";

/**
 * Resolve the city condition a browser hunt actually runs with (ADR-0029 决议 6).
 *
 * Three states, in priority order:
 *   • an explicit known city  → that city (this hunt overrides the preference)
 *   • the 全国 sentinel        → "" (gate off, national search — the deliberate case)
 *   • unset (empty/absent)    → `zhCityPreference`, the long-term preference
 *                               seedExploreFilters resolved once (profile.yml
 *                               location.city, else portals.yml location_filter.allow)
 *
 * The preference is RESOLVED here, never copied into `zhCity`: that field stays
 * "what the user chose for THIS hunt", so changing the config later changes what an
 * unset hunt does, and a link shared before the change keeps meaning "my preference
 * now" instead of freezing one city forever.
 *
 * Anything that is not a city the boards can filter by — an unset preference, an
 * unknown string, a region like 河南 that `location_filter.allow` is free to hold —
 * resolves to "" (gate off). It must never become the city CONDITION: matching on a
 * value no posting carries drops everything, silently and totally, which is the one
 * failure this whole gate set exists to avoid in the other direction.
 *
 * Pure — exported for tests.
 * @param {{ zhCity?: string, zhCityPreference?: string }} [filters]
 * @returns {string} a logical Chinese city name, or "" for a national hunt
 */
export function effectiveBrowserCity(filters) {
  const chosen = String(filters?.zhCity ?? "").trim();
  if (chosen === ZH_CITY_ANY) return "";
  if (browserCityValue("zhipin", chosen)) return chosen;
  const pref = String(filters?.zhCityPreference ?? "").trim();
  return browserCityValue("zhipin", pref) ? pref : "";
}

/**
 * Apply the TITLE gate to a LIST of jobs — the third collection gate, sibling of
 * the city and salary gates, and the one whose absence let a search page's
 * 「相关推荐」 rail (叉车司机, 食品化验员, 行政专员… per the user's own
 * data/pipeline.md) flow straight into the inbox (ADR-0029 决议 1).
 *
 * The predicate is the repo-root title-keywords rule, reached through the web
 * mirror that tests/title-keywords-parity.test.mjs holds in lockstep with it, so
 * a browser hunt is filtered by the SAME portals.yml `title_filter` the CLI
 * scanner reads (ADR-0029 决议 2) — 词表单一来源.
 *
 * Unlike the city and salary gates this one RETAINS the rejects: they are what
 * the seen ledger records as `skipped_title` and what the results panel's
 * 「已过滤」 fold shows (ADR-0029 决议 4). Callers that only want the survivors
 * read `.kept`; a caller that drops the rejects loses the audit trail.
 *
 * Match surface is the RAW board title, not a stripped one: 猎聘 glues city /
 * salary / experience / education onto it, and the title gate deliberately sees
 * exactly what the CLI sees (ADR-0029 决议 3 — 不剥尾, 误杀靠调词表纠正).
 *
 * No title_filter (or an empty one) → everything kept, `.dropped` empty: both
 * arrays empty is buildTitleFilter's documented "no constraint" state, the same
 * reading the CLI scanner gives it. An empty list must never veto a whole hunt.
 *
 * Each reject carries `gateReason` — `{ type: "negative", words }` (the entries it
 * hit; an entry is a veto, so there can be several) or `{ type: "no-positive" }`.
 * It comes from the SAME compiled filter that produced the verdict, never from a
 * second reading of the rule: the rules card names those words to the user, and a
 * panel that confidently names the wrong one would be indistinguishable from the
 * gate being broken.
 *
 * @param {Array<{ title?: string }>} [jobs]
 * @param {{positive?: unknown, negative?: unknown}} [titleFilter]
 * @returns {{ kept: Array<*>, dropped: Array<*> }} rejects are shallow copies with `gateReason`
 */
export function applyBrowserTitleGate(jobs, titleFilter) {
  const list = Array.isArray(jobs) ? jobs : [];
  const gate = buildTitleFilterExplained(titleFilter);
  const kept = [];
  const dropped = [];
  for (const job of list) {
    const title = String(job?.title ?? "");
    if (gate.pass(title)) kept.push(job);
    else dropped.push({ ...job, gateReason: gate.explain(title) });
  }
  return { kept, dropped };
}

// ── 薪资条件（探索页 browser 模式「最低月薪」，工单 01）──────────────────
//
// 口径约定（CONTEXT.md「薪资文本」词条）：内部统一为月薪 K（千元/月）。
//   • K/千    → 月薪直取
//   • 智联「万」→ 月薪 ×10
//   • 猎聘裸「万」（无 /年 标记）→ 年薪 ÷12
//   • 显式「/年」「年薪」→ 年薪 ÷12，与站点无关
//   • 「·N薪」年度系数在比较中忽略（输入与展示同为月薪口径）
//   • 「元/天」等非月薪口径、乱文本、无薪资 → 解析失败（薪资未知）
// 比较语义沿用 scan.mjs salary_filter 的「区间重叠、不误删」取向。

/**
 * Parse a raw card salary string into a monthly-K range, or null when the text
 * carries no monthly-salary value (面议 / 元/天 / garbage). Pure — exported for
 * tests. `source` is the board id ("zhipin"/"liepin"/"zhaopin"/"51job"); DiscoveredOffer's
 * "browser-{source}" form is accepted too. An unknown source treats a bare 万
 * as monthly (智联's usage, and 51job's too — 前程无忧的「2.5-5万」就是月薪).
 * @param {string} [text]
 * @param {string} [source]
 * @returns {{ minK: number, maxK: number } | null}
 */
export function parseSalaryText(text, source) {
  const t = String(text ?? "")
    .replace(/\s+/g, "")
    .replace(/[–—~～]/g, "-");
  if (!t) return null;
  // 非月薪口径（日/时/周薪等）一律解析失败 → 薪资未知，绝不硬折算。
  if (/元?\/(天|日|时|周|小时)/.test(t)) return null;
  // 区间优先（首值单位可省可带：20-35K / 20K-35K / 2万-3万），再退单值（30K / 2.5万）。
  // 具名捕获组：两条正则的组数不同，按名取值避免解构错位；首值单位独立捕获，
  // 混合单位区间（8千-1.2万）各按自身单位折算，不沿用尾值单位。
  // 「元」= 智联的元/月薪形态（7000-8000元），÷1000 折算 K。
  const m =
    t.match(/(?<lo>\d+(?:\.\d+)?)(?<lounit>千|k|K|万|元)?-(?<hi>\d+(?:\.\d+)?)(?<unit>千|k|K|万|元)(?![a-zA-Z])/) ||
    t.match(/(?<lo>\d+(?:\.\d+)?)(?<unit>千|k|K|万|元)(?![a-zA-Z])/);
  if (!m) return null;
  const { lo, hi, lounit, unit } = m.groups;
  // 显式年薪标记优先于站点口径。
  const annual =
    /\/年|年薪/.test(t) ||
    ((unit === "万" || lounit === "万") && String(source ?? "").replace(/^browser-/, "") === "liepin");
  const toK = (v, u) => {
    let base = v;
    if (u === "万") base = v * 10;
    else if (u === "元") base = v / 1000;
    return Math.round((annual ? base / 12 : base) * 10) / 10;
  };
  // 校验放在折算后：混合单位区间的原始值不可比（8千-1.2万 折算前是 8 vs 1.2）。
  const minK = toK(Number(lo), lounit || unit);
  const maxK = toK(Number(hi ?? lo), unit);
  if (!Number.isFinite(minK) || !Number.isFinite(maxK) || minK <= 0 || maxK < minK) return null;
  return { minK, maxK };
}

/**
 * Strip font-obfuscation private-use codepoints from a raw salary string. BOSS
 * renders salary DIGITS as PUA glyphs (anti-scrape font mapping — 实证
 * data/pipeline.md: `\uE032\uE036-\uE034\uE031K`), so the DOM text carries
 * unrenderable/unparseable codepoints where digits should be. After stripping,
 * a salary with no ASCII digits left parses to null downstream → the offer rides
 * the 薪资未知 path instead of showing a garbled badge. Pure — exported for tests.
 * @param {string} [text]
 * @returns {string}
 */
export function cleanSalaryText(text) {
  return String(text ?? "")
    .replace(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu, "")
    .trim();
}

/** The raw salary text carried by a listing job / DiscoveredOffer, from either
 *  field name (bsk listing uses `salary`, the offer contract uses `salaryText`),
 *  PUA-stripped so font-obfuscated cards ride the 薪资未知 path. */
function salaryTextOf(job) {
  return cleanSalaryText(job?.salaryText ?? job?.salary);
}

/** The board id a salary text should be parsed under, accepting both the bare
 *  source ("liepin") and the DiscoveredOffer form ("browser-liepin"). */
function salarySourceOf(job) {
  return String(job?.source ?? "").replace(/^browser-/, "");
}

/**
 * Browser-mode salary gate, sibling of matchesBrowserCity: keep a job when its
 * salary range OVERLAPS the requested floor (range max ≥ floor — the salary_filter
 * "never drop on a technicality" stance; a 15-25K posting can genuinely pay 25).
 * Missing/unparseable salary → KEEP (薪资未知放行, never silently dropped) —
 * pair with isSalaryUnknown to surface the "薪资未知" marker. floor falsy/0 →
 * the gate is off, everything passes. Pure — exported for tests.
 * @param {{ salary?: string, salaryText?: string, source?: string } | undefined} job
 * @param {number} [salaryMinK] monthly floor in K (e.g. 20 = ≥20K/月)
 * @returns {boolean}
 */
export function matchesBrowserSalary(job, salaryMinK) {
  const floor = Number(salaryMinK) || 0;
  if (floor <= 0) return true;
  const parsed = parseSalaryText(salaryTextOf(job), salarySourceOf(job));
  if (!parsed) return true; // 薪资未知 → 放行（与 salary_filter「无数据不误删」一致）
  return parsed.maxK >= floor;
}

/**
 * Does this job's salary text fail to yield a monthly value? Used to tag kept
 * unknowns with the「薪资未知」marker whenever a floor gate is active. Pure —
 * exported for tests.
 * @param {{ salary?: string, salaryText?: string, source?: string } | undefined} job
 * @returns {boolean}
 */
export function isSalaryUnknown(job) {
  return parseSalaryText(salaryTextOf(job), salarySourceOf(job)) === null;
}

/**
 * Apply the salary floor gate to a LIST of jobs/offers — the single shared
 * implementation behind both drivers (工单 03/04): bsk's server gate
 * (browser-scan.ts) and the extension path's page-side gate (explore-provider)
 * consume this so their keep/drop/未知-tag semantics can never drift. Jobs
 * failing matchesBrowserSalary drop; kept jobs whose salary text parses to no
 * monthly value get `salaryUnknown: true`. floor falsy/0 → returned unchanged
 * (gate off). Pure — exported for tests.
 *
 * `defaultSource` is the board the CALLER already knows. Salary口径 is per-board
 * (猎聘's bare 万 is annual, 智联's is monthly — 工单 01), and the parse falls
 * back to the unknown-source reading when a row carries no `source`. bsk's
 * listing rows are exactly that list — `{title,url,city,salary}`, no source
 * (`normalizeListing` drops unknown anchor fields) — so `browser-scan.ts` passes
 * the platform it is currently collecting. Without it every 猎聘 bare 万 parses
 * as 智联's ×10 and the floor silently stops filtering that board. A row that
 * carries its own `source` keeps it; the extension path needs no fallback
 * because its offers are stamped at construction (`scan-pure.js`).
 * @param {Array<{ salary?: string, salaryText?: string, source?: string }>} [jobs]
 * @param {number} [salaryMinK] monthly floor in K
 * @param {string} [defaultSource] board id for rows without one ("liepin"/…)
 * @returns {Array<*>}
 */
export function applyBrowserSalaryGate(jobs, salaryMinK, defaultSource) {
  const floor = Number(salaryMinK) || 0;
  const list = Array.isArray(jobs) ? jobs : [];
  if (floor <= 0) return list;
  const board = String(defaultSource ?? "");
  const withBoard = board
    ? list.map((j) => (j && typeof j === "object" && !j.source ? { ...j, source: board } : j))
    : list;
  return withBoard.filter((j) => matchesBrowserSalary(j, floor)).map((j) => (isSalaryUnknown(j) ? { ...j, salaryUnknown: true } : j));
}

/**
 * Extract the position-keyword-only seed from a portals.yml `search_queries[].query`
 * string (the CLI scan's WebSearch syntax), so the Explorer's browser mode can fill
 * its keyword box with the same intent. The CLI form looks like:
 *   'site:zhipin.com 项目经理 郑州 OR 技术经理 郑州 OR IT项目经理 郑州'
 * Every `site:` token, every bare `OR` separator, AND every token that names a known
 * city (a BROWSER_CITY_MAP key) is dropped — the browser hunt applies its city filter
 * separately via the zhCity box / the search-URL city slot, so the city must not leak
 * into the keyword field. What remains is the position selection across ALL `OR`
 * groups (not just the first), joined with a single space (one keyword per token; the
 * search stage re-expands spaces back to `OR`, see runBrowserDiscovery).
 * Returns "" for anything that yields no phrase.
 * @param {string} searchQuery
 * @returns {string}
 */
export function extractBrowserQuery(searchQuery) {
  const citySet = new Set(CITY_NAMES);
  const tokens = String(searchQuery ?? "")
    .trim()
    .split(/\s+/)
    .filter((t) => t && !/^site:/i.test(t) && !/^OR$/i.test(t) && !citySet.has(t));
  return tokens.join(" ").trim();
}

/**
 * Build one search URL per requested source. Unknown sources are skipped, never
 * crashing — the user's browser does the heavy lifting and a stale template for
 * an unknown id must not sink the whole hunt. A KNOWN Chinese city is appended
 * per-source (native slot); an unknown/empty city keeps the national search.
 * @param {string[]} sources
 * @param {string} query
 * @param {string} [cityName] logical Chinese city, e.g. "郑州"; "" = national
 * @returns {string[]}
 */
export function buildSearchUrls(sources, query, cityName) {
  const q = encodeURIComponent(String(query ?? ""));
  const out = [];
  for (const s of sources) {
    const tpl = SEARCH_TEMPLATES[s];
    if (!tpl) continue;
    const base = tpl.replace("{q}", q);
    out.push(applyBrowserCity(s, base, browserCityValue(s, cityName)));
  }
  return out;
}

/**
 * 职位标题关键词 → 站点搜索串：多个候选词用空白分隔，按 OR 展开（用户在搜索框
 * 里可能自己写了 OR，standalone OR 不重复拼）。空输入返回空串。
 * @param {string} [raw] 职位标题关键词框里的原始文本
 * @returns {string}
 */
export function titleSearchQuery(raw) {
  const seen = new Set();
  const words = [];
  for (const word of String(raw ?? "")
    .trim()
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w && !/^or$/i.test(w))) {
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(word);
  }
  return words.join(" OR ");
}

/**
 * 扩展/bsk 采集的目标展开：返回 {source, url}[]（成对，避免 buildSearchUrls 的
 * source↔url 齐序被拆词破坏）。
 *
 * 猎聘搜索框**不支持** `OR`/空格分隔的多关键词 —— 只认单关键词，整串会被当字面
 * 关键词匹配而漏采。故对猎聘把 OR 分隔的词组逐词拆成多条搜索 URL（每词一次采集）；
 * BOSS/智联搜索框接受空格/OR 分隔的多候选，维持整串一条。
 *
 * @param {string[]} sources
 * @param {string} query 已含 ` OR ` 分隔的查询串（调用方构成）
 * @param {string} [cityName] logical Chinese city, e.g. "郑州"; "" = national
 * @returns {Array<{source: string, url: string}>}
 */
export function expandSearchTargets(sources, query, cityName) {
  const out = [];
  for (const s of sources) {
    const tpl = SEARCH_TEMPLATES[s];
    if (!tpl) continue;
    const append = (word) => {
      const base = tpl.replace("{q}", encodeURIComponent(String(word ?? "").trim()));
      out.push({ source: s, url: applyBrowserCity(s, base, browserCityValue(s, cityName)) });
    };
    if (s === "liepin") {
      // 猎聘单关键词限制：按 OR 拆词逐条。空段丢弃；纯空白查询退化为全国空搜。
      const words = String(query ?? "")
        .split(/ OR | or /i)
        .map((w) => w.trim())
        .filter(Boolean);
      (words.length ? words : [""]).forEach(append);
    } else {
      append(String(query ?? "").trim() || "");
    }
  }
  return out;
}

/** Keep only known browser sources; the empty/absent/ non-array value means "all". */
export function cleanBrowserSources(v) {
  if (!Array.isArray(v)) return [...BROWSER_SOURCES];
  const out = [];
  for (const s of v) {
    if (BROWSER_SOURCES.includes(String(s).toLowerCase()) && !out.includes(String(s).toLowerCase())) {
      out.push(String(s).toLowerCase());
    }
  }
  return out.length ? out : [...BROWSER_SOURCES];
}

/** Parse a comma-separated source list (URL codec restore). Unknown ids drop out.
 *  Empty/absent → [] (the caller applies its default; parse never invents one). */
export function parseBrowserSources(s) {
  if (typeof s !== "string" || !s.trim()) return [];
  const out = [];
  for (const x of s.split(",")) {
    const t = String(x).trim().toLowerCase();
    if (BROWSER_SOURCES.includes(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Browser-mode URL codec (shareable/restorable hunt), mirroring aiToParams's
 * contract: ?mode=browser&zh=<query>&sources=<csv>[&city=<name>][&smin=<K>][&zd=<duties>].
 * The mode token is how a restored URL knows to land in the browser surface; the
 * optional `city` param carries the logical Chinese city name so a city-filtered
 * hunt restores with its filter intact; `smin` carries the 薪资下限 (monthly K);
 * `zd` carries the optional 岗位职责 text for post-gate JD matching.
 * @param {string} zhQuery 职位标题关键词（站点搜索词）
 * @param {string[]} sources
 * @param {string} [cityName] logical Chinese city, e.g. "郑州"; omitted = national
 * @param {number} [salaryMinK] salary floor in monthly K (e.g. 20); 0/omitted = off
 * @param {string} [zhDuty] optional duties / job-description text
 * @returns {string}
 */
export function browserToParams(zhQuery, sources, cityName, salaryMinK, zhDuty) {
  const sp = new URLSearchParams();
  sp.set("mode", "browser");
  if (String(zhQuery ?? "").trim()) sp.set("zh", String(zhQuery).trim());
  const clean = cleanBrowserSources(sources);
  if (clean.length) sp.set("sources", clean.join(","));
  const city = String(cityName ?? "").trim();
  if (city) sp.set("city", city);
  const smin = Number(salaryMinK);
  if (Number.isFinite(smin) && smin > 0) sp.set("smin", String(Math.round(smin * 10) / 10));
  const duty = String(zhDuty ?? "").trim();
  if (duty) sp.set("zd", duty);
  return sp.toString();
}