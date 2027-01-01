// 跟进页「批量检查聊天记录」与「批量自动跟进」的纯口径（node --test 直接测）。
//
// 这里只做不依赖网络 / 页面 DOM 的决策：
//   • 批量自动跟进的配置默认值与校验（发送间隔、单批上限，存 config/profile.yml → followup_batch）；
//   • 同一 HR 归组与「留哪条、其余标已放弃」的派生（预演窗与进度窗共用同一份结果）；
//   • 聊天记录核对结果的分类（未记录的跟进 / 对方已回复 / 无新情况 / 认不出）；
//   • 从职位链接取平台职位编号（扩展按编号把会话对回 tracker 行）。
// 真正的读消息列表、发消息在扩展侧；写记录 / 改状态走既有 API。

/** 批量自动跟进的默认配置；与 config/profile.yml → followup_batch 同键。 */
export const BATCH_FOLLOWUP_DEFAULTS = Object.freeze({
  intervalMinSeconds: 30,
  intervalMaxSeconds: 60,
  maxPerBatch: 20,
});

/** 配置页下拉框的顺序与范围（秒）；区间 [min, max] 随机等待。 */
export const BATCH_INTERVAL_OPTIONS = Object.freeze([
  [30, 60],
  [60, 90],
  [90, 180],
]);

const BATCH_LIMITS = { minInterval: 5, maxInterval: 600, minBatch: 1, maxBatch: 200 };

/** 任意来源（profile.yml / API body）→ 合法配置；不合法字段回落到默认值。 */
export function normalizeBatchConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const int = (v, fallback) => {
    const n = Number(v);
    return Number.isInteger(n) ? n : fallback;
  };
  let min = int(src.intervalMinSeconds, BATCH_FOLLOWUP_DEFAULTS.intervalMinSeconds);
  let max = int(src.intervalMaxSeconds, BATCH_FOLLOWUP_DEFAULTS.intervalMaxSeconds);
  const limit = int(src.maxPerBatch, BATCH_FOLLOWUP_DEFAULTS.maxPerBatch);
  if (min < BATCH_LIMITS.minInterval || min > BATCH_LIMITS.maxInterval) min = BATCH_FOLLOWUP_DEFAULTS.intervalMinSeconds;
  if (max < BATCH_LIMITS.minInterval || max > BATCH_LIMITS.maxInterval) max = BATCH_FOLLOWUP_DEFAULTS.intervalMaxSeconds;
  if (max < min) [min, max] = [BATCH_FOLLOWUP_DEFAULTS.intervalMinSeconds, BATCH_FOLLOWUP_DEFAULTS.intervalMaxSeconds];
  const maxPerBatch =
    limit >= BATCH_LIMITS.minBatch && limit <= BATCH_LIMITS.maxBatch ? limit : BATCH_FOLLOWUP_DEFAULTS.maxPerBatch;
  return { intervalMinSeconds: min, intervalMaxSeconds: max, maxPerBatch };
}

/** POST 用严格校验：任何一项不合法都整批拒绝，不静默回默认。 */
export function validateBatchConfig(input) {
  const src = input && typeof input === "object" ? input : {};
  const keys = ["intervalMinSeconds", "intervalMaxSeconds", "maxPerBatch"];
  for (const key of keys) {
    const n = Number(src[key]);
    if (!Number.isInteger(n)) return { ok: false, error: `${key} must be an integer` };
  }
  const { intervalMinSeconds: min, intervalMaxSeconds: max, maxPerBatch } = src;
  if (min < BATCH_LIMITS.minInterval || max > BATCH_LIMITS.maxInterval) {
    return { ok: false, error: `interval must be between ${BATCH_LIMITS.minInterval} and ${BATCH_LIMITS.maxInterval} seconds` };
  }
  if (max < min) return { ok: false, error: "intervalMaxSeconds must be >= intervalMinSeconds" };
  if (maxPerBatch < BATCH_LIMITS.minBatch || maxPerBatch > BATCH_LIMITS.maxBatch) {
    return { ok: false, error: `maxPerBatch must be between ${BATCH_LIMITS.minBatch} and ${BATCH_LIMITS.maxBatch}` };
  }
  return { ok: true, config: { intervalMinSeconds: min, intervalMaxSeconds: max, maxPerBatch } };
}

/**
 * 从职位链接里取平台职位编号（与扩展返回的会话 jobId 对账）：
 *   BOSS:   /job_detail/<encryptJobId>.html
 *   猎聘:   /job/<数字>.shtml 或 /a/<数字>.shtml（猎头职位，编号空间不同）
 *   智联:   jobs.zhaopin.com/<jobNumber>.htm 或 /job/<jobNumber>.htm
 * 其余平台 / 非法链接返回 null（调用方按「不支持」处理）。
 */
export function jobIdFromPostingUrl(url) {
  if (typeof url !== "string" || !url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;
  if (host === "zhipin.com" || host.endsWith(".zhipin.com")) {
    const m = path.match(/\/job_detail\/([A-Za-z0-9_-]+)\.html?/);
    return m ? m[1] : null;
  }
  if (host === "liepin.com" || host.endsWith(".liepin.com")) {
    const m = path.match(/\/(?:job|a)\/(\d+)\.shtml?/);
    return m ? m[1] : null;
  }
  if (host === "zhaopin.com" || host.endsWith(".zhaopin.com")) {
    const m = path.match(/\/([A-Za-z0-9]+)\.htm?l?/);
    if (!m) return null;
    return m[1];
  }
  return null;
}

/**
 * 选中行按 HR 身份归组。
 * 行需带 hrKey（扩展探测得到的招聘者身份：优先平台编号，退而求其次「name:公司:姓名」）；
 * 没有 hrKey 的行进 noHr，不按名字猜同一人。
 */
export function groupByHr(rows) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  const byHr = new Map();
  const singles = [];
  const noHr = [];
  for (const row of list) {
    const key = typeof row.hrKey === "string" ? row.hrKey.trim() : "";
    if (!key) {
      noHr.push(row);
      continue;
    }
    if (!byHr.has(key)) byHr.set(key, []);
    byHr.get(key).push(row);
  }
  const groups = [];
  for (const [key, groupRows] of byHr) {
    if (groupRows.length === 1) {
      singles.push(groupRows[0]);
      continue;
    }
    const first = groupRows[0];
    groups.push({
      key,
      hrName: first.hrName || "",
      company: first.company || "",
      platform: first.platform || "",
      rows: groupRows,
    });
  }
  return { groups, singles, noHr };
}

/** 「同 HR 多职位」独立检查覆盖的四个平台（顺序即进度卡片 / 结果平台标签顺序）。 */
export const SAME_HR_PLATFORM_ORDER = Object.freeze(["boss", "zhaopin", "liepin", "51job"]);

/**
 * 各平台职位页上「已经沟通过」的按钮文案（网页端信号，四站各自不同）：
 *   BOSS直聘 / 智联招聘：「继续沟通」；猎聘：「继续聊」；前程无忧：「已投递」。
 * 按钮文案非空但不是上面这个信号（如「立即沟通」「立即投递」）→ 未沟通；读不到按钮 → 未判定。
 */
const SAME_HR_TALKED_RE = Object.freeze({
  boss: /继续沟通/,
  zhaopin: /继续沟通/,
  liepin: /继续聊/,
  "51job": /已投递/,
});

/**
 * 职位页按钮文案 → 沟通状态。
 * @param platform 平台 key（boss / zhaopin / liepin / 51job）
 * @param cta 职位页按钮文案（读不到为空串）
 * @param isFriend BOSS 的 data-isfriend（true 也判为已沟通）
 * @returns {"yes" | "no" | "na"}
 */
export function sameHrTalkSignal(platform, cta, isFriend) {
  const p = String(platform == null ? "" : platform).toLowerCase();
  const text = String(cta == null ? "" : cta)
    .replace(/\s+/g, " ")
    .trim();
  if (isFriend === true) return "yes";
  const re = SAME_HR_TALKED_RE[p];
  if (re && re.test(text)) return "yes";
  if (!text) return "na";
  return "no";
}

/** 公司名归一键：统一全角/半角与空白（页面公司名与 tracker 公司名对齐用）。 */
export function sameHrCompanyKey(name) {
  return String(name == null ? "" : name)
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .trim();
}

const sameHrText = (v) =>
  String(v == null ? "" : v)
    .replace(/\s+/g, " ")
    .trim();

/**
 * 把扩展读回的职位详情（每行招聘者 / 公司 / 沟通按钮文案）按「同平台 + 同公司 + 同招聘者姓名」归组。
 * 只把读到招聘者姓名的行进组；读不到招聘者（或页面打不开 / 已下线）的行归入 unknown，绝不按名字猜。
 *
 * @param {any[]} rows 追踪行（已带 platform；已处理 / 已失效的行由调用方先排除）
 * @param {Object<string, { ok?: boolean, hrName?: string, hrTitle?: string, company?: string, cta?: string, isFriend?: boolean, reason?: string }>} results 扩展返回的逐行结果（按行号索引）
 * @returns {{
 *   entries: any[],
 *   groups: { key: string, hrKey: string, hrName: string, hrTitle: string, company: string, platform: string, rows: any[] }[],
 *   unknown: { row: any, reason: string }[],
 *   unique: any[],
 * }}
 */
export function buildSameHrGroups(rows, results) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  const byNum = results && typeof results === "object" ? results : {};
  const entries = [];
  const unknown = [];
  for (const row of list) {
    const platform = String(row.platform == null ? "" : row.platform).toLowerCase();
    const raw = byNum[row.num];
    const rec = raw && typeof raw === "object" ? raw : null;
    const hrName = rec ? sameHrText(rec.hrName) : "";
    if (!rec || rec.ok === false || !hrName) {
      const reason =
        rec && typeof rec.reason === "string" && rec.reason ? rec.reason : !rec ? "fetch-failed" : "no-recruiter";
      unknown.push({ row, reason });
      continue;
    }
    const company = sameHrText(rec.company) || sameHrText(row.company);
    const hrTitle = sameHrText(rec.hrTitle);
    const signal = sameHrText(rec.cta);
    const talk = sameHrTalkSignal(platform, signal, rec.isFriend);
    const hrKey = `${platform}|${sameHrCompanyKey(company)}|${hrName}`;
    entries.push({ ...row, platform, hrKey, hrName, hrTitle, company, talk, signal });
  }
  const buckets = new Map();
  for (const e of entries) {
    if (!buckets.has(e.hrKey)) buckets.set(e.hrKey, []);
    buckets.get(e.hrKey).push(e);
  }
  const groups = [];
  const unique = [];
  for (const [key, groupRows] of buckets) {
    if (groupRows.length < 2) {
      unique.push(groupRows[0]);
      continue;
    }
    const first = groupRows[0];
    groups.push({
      key,
      hrKey: key,
      hrName: first.hrName,
      hrTitle: first.hrTitle,
      company: first.company,
      platform: first.platform,
      rows: groupRows,
    });
  }
  return { entries, groups, unknown, unique };
}

/**
 * 「无法判定」原因码 → i18n 键。原因码来自扩展 followup-same-hr-check 每行的 reason
 * （no-recruiter / job-offline / fetch-failed / no-url / login-required / ext-unavailable）。
 */
export function sameHrReasonKey(reason) {
  const c = String(reason == null ? "" : reason).trim().toLowerCase();
  if (c === "no-recruiter") return "followups.batch.sameHr.reason.noRecruiter";
  if (c === "job-offline") return "followups.batch.sameHr.reason.jobOffline";
  if (c === "blocked") return "followups.batch.sameHr.reason.blocked";
  if (c === "no-url") return "followups.batch.sameHr.reason.noUrl";
  if (c === "login-required") return "followups.batch.sameHr.reason.loginRequired";
  if (c === "ext-unavailable") return "followups.batch.sameHr.reason.extUnavailable";
  if (c === "fetch-failed" || c.startsWith("http-")) return "followups.batch.sameHr.reason.fetchFailed";
  return "followups.batch.sameHr.reason.other";
}

/**
 * 同一 HR 分组里当前实际保留的职位：用户点选过且该职位还在组里就用它；
 * 否则默认保留职位页显示已沟通（继续沟通 / 继续聊 / 已投递）的那条，没有就取组内第一条。
 *
 * @param group {{ key: string, rows: { num: number, talk?: string }[] }}
 * @param keepByHr {Record<string, number>}
 * @returns {number|null}
 */
export function sameHrKeptNum(group, keepByHr) {
  const rows = group && Array.isArray(group.rows) ? group.rows.filter((r) => r && typeof r === "object") : [];
  if (!rows.length) return null;
  const picked = keepByHr && typeof keepByHr === "object" ? keepByHr[group.key] : undefined;
  if (rows.some((r) => r.num === picked)) return picked;
  const talked = rows.find((r) => r.talk === "yes");
  return (talked || rows[0]).num;
}

/**
 * 同一 HR 分组确认时的写回计划：每组保留 1 条，其余全部标已放弃（写回时备注带保留行号）。
 *
 * @template T
 * @param groups {{ key: string, rows: T[] }[]}
 * @param keepByHr {Record<string, number>}
 * @returns {{ keepNums: number[], discards: { row: T, keepNum: number }[] }}
 */
export function buildSameHrDiscardPlan(groups, keepByHr) {
  const keepNums = [];
  const discards = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    const rows = group && Array.isArray(group.rows) ? group.rows.filter((r) => r && typeof r === "object") : [];
    if (rows.length < 2) continue;
    const keepNum = sameHrKeptNum(group, keepByHr);
    if (keepNum == null) continue;
    keepNums.push(keepNum);
    for (const row of rows) {
      if (row.num !== keepNum) discards.push({ row, keepNum });
    }
  }
  return { keepNums, discards };
}

/**
 * 批量自动跟进的预演派生（纯函数，UI 改单选 / 取消「其余标已放弃」都重算它）。
 *
 * @param rows 选中且可自动发送的 tracker 行（需含 num / company / hrKey?）
 * @param opts.keepByHr        { [hrKey]: 保留的行号 }；缺省保留该组第一行
 * @param opts.discardRestByHr { [hrKey]: boolean }；缺省 true（其余标已放弃）
 * @param opts.manualMissing   { [num]: string[] } 话术里还没替换掉的手填占位符
 * @returns {{ sendable: object[], discarded: {row:object, keepNum:number}[], skipped: {row:object, reason:string, tokens?:string[], keptNum?:number}[] }}
 *   单批上限不在这里截断：全部可发送行都进 sendable，由 splitIntoBatches 按顺序分批后逐批自动执行。
 */
export function buildBatchPlan(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  const keepByHr = opts.keepByHr && typeof opts.keepByHr === "object" ? opts.keepByHr : {};
  const discardRestByHr = opts.discardRestByHr && typeof opts.discardRestByHr === "object" ? opts.discardRestByHr : {};
  const manualMissing = opts.manualMissing && typeof opts.manualMissing === "object" ? opts.manualMissing : {};
  // 预检拦下的行（HR 已拒绝/不合适、职位已失效）：{ [num]: "hr-rejected" | "job-offline" }
  // 不再进入发送队列；调用方按原因把状态改成已拒绝 / 职位已失效。
  const blocked = opts.blocked && typeof opts.blocked === "object" ? opts.blocked : {};

  const sendable = [];
  const discarded = [];
  const skipped = [];
  const companySeen = new Set();

  const trySend = (row, { noHr = false } = {}) => {
    const blockedReason = blocked[row.num];
    if (blockedReason) {
      skipped.push({ row, reason: blockedReason });
      return;
    }
    const tokens = Array.isArray(manualMissing[row.num]) ? manualMissing[row.num] : [];
    if (tokens.length) {
      skipped.push({ row, reason: "manual-placeholder", tokens });
      return;
    }
    const company = String(row.company || "").trim();
    if (noHr && company && companySeen.has(company)) {
      skipped.push({ row, reason: "same-company-unknown-hr" });
      return;
    }
    sendable.push(row);
    if (company) companySeen.add(company);
  };

  const { groups, singles, noHr } = groupByHr(list);
  for (const group of groups) {
    const keepNum = Object.prototype.hasOwnProperty.call(keepByHr, group.key) ? keepByHr[group.key] : group.rows[0].num;
    const keepRow = group.rows.find((r) => r.num === keepNum) || group.rows[0];
    const discardRest = discardRestByHr[group.key] !== false;
    for (const row of group.rows) {
      if (row === keepRow) {
        trySend(row);
      } else if (discardRest) {
        discarded.push({ row, keepNum: keepRow.num });
      } else {
        skipped.push({ row, reason: "hr-kept-other" });
      }
    }
  }
  for (const row of singles) trySend(row);
  for (const row of noHr) trySend(row, { noHr: true });

  return { sendable, discarded, skipped };
}

/**
 * 把全部可发送行按顺序切成若干批（每批最多 maxPerBatch 条）。
 * 批量自动跟进一批发完自动接下一批；空名单返回空数组，非法上限回落默认 20。
 */
export function splitIntoBatches(rows, maxPerBatch) {
  const list = Array.isArray(rows) ? rows : [];
  const limit =
    Number.isInteger(maxPerBatch) && maxPerBatch > 0 ? maxPerBatch : BATCH_FOLLOWUP_DEFAULTS.maxPerBatch;
  const batches = [];
  for (let i = 0; i < list.length; i += limit) batches.push(list.slice(i, i + limit));
  return batches;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 平台/系统卡片类预览（不是对方发来的一句话），分不清谁发的就归「认不出」交给用户核对：
 *   • 「不支持此消息查看，请登录"猎聘APP"查看消息内容！」这类要 App 才看得到的提示；
 *   • 「对方已同意，您的附件简历已发送给对方」「已发送附件简历」「[优先沟通]」等系统通知/卡片；
 *   • 「你撤回了一条消息」这类撤回提示（谁撤的都不能算跟进或回复）；
 *   • 附件文件名（xxx.pdf）；
 *   • BOSS / 猎聘 / 智联三站的简历通知、联系方式交换、投递流水与催促提示：
 *     「对方已查看你的简历」「您的附件简历已发送给对方」「您已向对方发送了附件简历」
 *     「已交换电话」「对方请求交换微信」「你投递了 研发部经理」
 *     「你更换了与招聘者沟通的职位」「HR还未回复，再主动沟通一下吧~」等，
 *     预览里没有回执标记，会被当成对方发来的。
 * 这些绝不能被当成「对方已回复」。与 extension/background.js 的 SCAN_SYSTEM_CARD_RE 同口径，
 * 扩展侧漏网的（例如新增提示语）这里再兜一层。
 */
export const SYSTEM_NOTICE_RE =
  /不支持此消息查看|查看消息内容|请登录[^，。]{0,20}(?:APP|App|app)|(?:前往|打开|下载)[^，。]{0,10}(?:APP|App|app)[^，。]{0,10}查看|对方已(?:同意|查看|查阅|收到|接收|下载|打开|拒绝|转发|请求|索要|交换|标记|将(?:您|你))|对方(?:请求|索要)(?:交换|查看|简历|您的|你的|电话|微信|附件)|(?:附件)?简历已(?:被)?(?:对方)?(?:发送|送达|查看|查阅|接收|下载|投递)|已发送附件简历|已向对方(?:发送|投递)|(?:已|成功)(?:交换|互换)(?:了)?(?:电话|手机号?|微信|联系方式)|优先沟通|系统消息|撤回了一条消息|\.pdf\b|\.docx?\b|更换了与招聘者沟通的职位|(?:HR|hr|招聘者|对方)还未?回复[，,\s]*再主动沟通|再主动沟通一下吧|已成功投递|投递成功/i;

// 以「你/您」开头的平台自动记录，不是 HR 打的字：
//   • 投递流水「你投递了 XX」「您已成功投递该职位」；HR 真会问「你投递了哪个岗位？」，
//     带问号或疑问词（哪/什么/怎么/如何/吗/呢）的当人话，留给人回；
//   • 发送/交换记录「您已向对方发送了附件简历」「你已成功交换微信」。
const PLATFORM_APPLIED_RE = /^(?:你|您)(?:已|成功|已成功)?投递(?:了|成功|该|此|本|完|的?职位)/;
const PLATFORM_SENT_RE = /^(?:你|您)(?:已|成功|已成功)?(?:向对方|和对方)?(?:发送|交换|互换)[^。？！?!]{0,16}(?:简历|电话|手机|微信|联系方式)/;
const QUESTION_RE = /[?？]|哪|什么|怎么|如何|吗|呢/;

export function isSystemNoticeText(text) {
  const s = String(text == null ? "" : text).trim();
  if (!s) return false;
  if (SYSTEM_NOTICE_RE.test(s)) return true;
  if (PLATFORM_SENT_RE.test(s)) return !QUESTION_RE.test(s);
  return PLATFORM_APPLIED_RE.test(s) && !QUESTION_RE.test(s);
}

// 看不到内容、分不清谁发的系统提示（猎聘「请登录 App 查看」、附件文件名、撤回提示）
// 只能留给用户核对；其余能看明白内容的系统消息（投递流水、简历已发送、对方已查看、
// 交换联系方式等）直接按「无新情况」处理，不丢进「不支持/失败」清单。
export const SYSTEM_OPAQUE_RE =
  /不支持此消息查看|查看消息内容|请登录[^，。]{0,20}(?:APP|App|app)|(?:前往|打开|下载)[^，。]{0,10}(?:APP|App|app)[^，。]{0,10}查看|撤回了一条消息|\.pdf\b|\.docx?\b/i;

export function isOpaqueSystemNotice(text) {
  const s = String(text == null ? "" : text).trim();
  if (!s || !isSystemNoticeText(s)) return false;
  return SYSTEM_OPAQUE_RE.test(s);
}

// HR 明确表示不合适 / 已招满 / 岗位关闭的话术。命中即视为「已拒绝」：自动跟进不再触达，
// 批量检查单列为「已拒绝」让用户改状态。与 extension/background.js 的 SCAN_REJECTION_RE
// 同口径（单测比对）。
export const HR_REJECTION_RE =
  /不合适|不太合适|不适合|不符合|不太符合|不匹配|不太匹配|不吻合|未通过|没通过|没有通过|不通过|不满足|暂不考虑|不予考虑|不考虑|暂不安排|暂不合适|暂不需要|不需要了|已经招满|已招满|招满了|名额已满|招到人|找到合适|已有人选|有人选了|不太感兴趣|职位已关闭|岗位已关闭|职位已下线|岗位已下线|已停止招聘|停止招聘|暂停招聘|不再招聘/;

export function isHrRejectionText(text) {
  const s = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  return !!s && HR_REJECTION_RE.test(s);
}

/** 聊天里 HR 已拒绝 / 平台标记不合适时，自动跟进预检拦下并把状态改为 Rejected。 */
export const HR_REJECTED_STATUS = "Rejected";
export const HR_REJECTED_STATUS_NOTE = "聊天记录显示 HR 已拒绝/不合适";
/** 批量检查聊天记录时按详情页判为职位已失效的状态备注。 */
export const CHAT_OFFLINE_STATUS_NOTE = "聊天记录检查：职位已失效";

/**
 * 已经走到「已回复 / 面试中」的行：对方再发消息是意料之中，不用再把状态改成已回复；
 * 对面试中的行写回「已回复」还会把状态回退。
 */
const SETTLED_REPLY_STATUSES = new Set(["responded", "interview"]);

export function isAlreadyRepliedStatus(status) {
  return SETTLED_REPLY_STATUSES.has(String(status == null ? "" : status).trim().toLowerCase());
}

/**
 * 把扩展扫回的会话列表（按平台 + 职位编号）对回待跟进行，得出每行结论：
 *   unrecorded — 最后一条是我方发的，且日期晚于已记录的最后跟进日（或从未记录）
 *   replied    — 最后一条是对方（HR）发的，且该行当前状态还不是已回复 / 面试中
 *   rejected   — 平台标了已拒绝/不合适，或 HR 最后一句明确表示不合适/已招满/岗位关闭
 *   none       — 没有该职位的会话，或最后一条我方消息不晚于已记录日期，
 *                或对方回了消息但该行已经是已回复 / 面试中（不用再改状态），
 *                或最后一条是能看明白内容的平台系统消息（投递流水、简历通知、交换联系方式等，不是 HR 回复）
 *   unknown    — 对不上编号 / 会话缺时间 / 看不到内容或分不清谁发的（不猜）
 *   unsupported— 平台不支持（前程无忧）或缺职位编号
 *
 * @param rows [{ num, platform, jobId, lastFollowupDate, status? }]  status 取当前跟进列表里的状态
 * @param sessions [{ platform, jobId, hrId?, hrName?, lastText?, lastDate?, lastFrom?, rejected? }]
 * @param options { systemTexts?: Iterable<string> }  用户手动标记积累的系统消息文案库（整句精确匹配）
 */
export function classifyChatCheck(rows, sessions, options) {
  const list = Array.isArray(rows) ? rows : [];
  const pool = Array.isArray(sessions) ? sessions : [];
  // 用户系统消息库：检查时优先于内置规则，命中即按系统消息归「无新情况」
  const learned = new Set();
  const learnedSrc = options && options.systemTexts;
  if (learnedSrc && typeof learnedSrc[Symbol.iterator] === "function") {
    for (const raw of learnedSrc) {
      const key = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
      if (key) learned.add(key);
    }
  }
  const byKey = new Map();
  for (const s of pool) {
    if (!s || typeof s !== "object") continue;
    const platform = String(s.platform || "").toLowerCase();
    const jobId = String(s.jobId || "").toLowerCase();
    if (!platform || !jobId) continue;
    const key = `${platform}:${jobId}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(s);
  }

  return list.map((row) => {
    const platform = String(row.platform || "").toLowerCase();
    const jobId = String(row.jobId || "").toLowerCase();
    if (!platform || !jobId || platform === "51job") {
      return { num: row.num, kind: "unsupported" };
    }
    const hits = byKey.get(`${platform}:${jobId}`) || [];
    if (!hits.length) return { num: row.num, kind: "none" };
    // 同一职位理论上只有一条会话；若有多条，取最后日期最新的一条来判。
    const session = hits
      .slice()
      .sort((a, b) => String(b.lastDate || "").localeCompare(String(a.lastDate || "")))[0];
    const date = ISO_DATE.test(String(session.lastDate || "")) ? session.lastDate : null;
    const from = session.lastFrom === "me" || session.lastFrom === "hr" ? session.lastFrom : null;
    const base = {
      num: row.num,
      date,
      text: typeof session.lastText === "string" ? session.lastText : "",
      contact: typeof session.hrName === "string" ? session.hrName : "",
      hrId: session.hrId || "",
      hrKey: session.hrKey || "",
    };
    const normalizedText = String(base.text || "").replace(/\s+/g, " ").trim();
    if (normalizedText && learned.has(normalizedText)) return { ...base, kind: "none" };
    // 平台/扩展已明确标出「已拒绝 / 不合适」（智联会话状态字段、会话列表标签）：
    // 不管最后一条是谁发的、哪天发的，都直接归「已拒绝」。
    if (session.rejected === true) return { ...base, kind: "rejected" };
    // 平台系统提示/附件卡片/撤回提示（如「不支持此消息查看…」「你撤回了一条消息」）不分方向，
    // 也不是一句人发的跟进或回复：扩展对系统通知本来就不标发送方，所以必须在「缺发送方 /
    // 缺日期」之前判，否则能看明白的系统消息（投递流水、简历已查看等）会被误报成检查失败。
    // 看不到内容的（App 查看提示、附件、撤回）仍归 unknown 交给用户核对。
    if (isSystemNoticeText(base.text)) {
      return { ...base, kind: isOpaqueSystemNotice(base.text) ? "unknown" : "none" };
    }
    if (!date || !from) return { ...base, kind: "unknown" };
    if (from === "hr") {
      // HR 明确说不合适 / 已招满 / 岗位关闭：这是拒绝，不是普通「已回复」；
      // 即使当前状态已是已回复/面试中也要单列出来，让用户改成已拒绝并停止跟进。
      if (isHrRejectionText(base.text)) return { ...base, kind: "rejected" };
      // 已回复 / 面试中：不用再改状态，归入「无新情况」，免得重复报或把面试中回退成已回复
      if (isAlreadyRepliedStatus(row.status)) return { ...base, kind: "none" };
      return { ...base, kind: "replied" };
    }
    const lastFollowup = ISO_DATE.test(String(row.lastFollowupDate || "")) ? row.lastFollowupDate : null;
    if (lastFollowup && date <= lastFollowup) return { ...base, kind: "none" };
    return { ...base, kind: "unrecorded" };
  });
}

/**
 * 检查名单以「当前还在跟进列表里」的行为准：弹窗拿到的 scope 行可能是页面早先加载的
 * 快照，状态在别处（另一个标签页 / 扩展 / 职位库）改成已放弃、已拒绝后仍留在快照里。
 * 这些行已不再跟进，不能又被当成「对方已回复」报一遍。
 * liveNums 为最新跟进列表的行号集合；没取到（null）时不过滤，按传入名单继续。
 *
 * @param rows     [{ num }]
 * @param liveNums Set<number> | null
 */
export function keepStillTracked(rows, liveNums) {
  const list = Array.isArray(rows) ? rows : [];
  if (!(liveNums instanceof Set)) return list;
  return list.filter((r) => r && liveNums.has(r.num));
}

/** 还没发出任何一条时的单条发送耗时估计（秒）；发过之后改用实测平均值。 */
export const DEFAULT_SEND_SECONDS = 10;

/**
 * 批量自动跟进剩余耗时估计（秒）：
 * 剩余条目（发送中 + 排队中）各按平均发送耗时估算，相邻两条之间插入
 * 按配置区间均值 (min + max) / 2 估算的等待；最后一条后面没有等待。
 */
export function estimateBatchRemainingSeconds({
  remaining,
  sendAvgSeconds,
  intervalMinSeconds,
  intervalMaxSeconds,
} = {}) {
  const count = Math.floor(Number(remaining));
  if (!Number.isFinite(count) || count <= 0) return 0;
  const send = Number(sendAvgSeconds);
  const avgSend = Number.isFinite(send) && send > 0 ? send : DEFAULT_SEND_SECONDS;
  const minRaw = Number(intervalMinSeconds);
  const maxRaw = Number(intervalMaxSeconds);
  const min = Number.isFinite(minRaw) && minRaw > 0 ? minRaw : 0;
  const max = Number.isFinite(maxRaw) && maxRaw > min ? maxRaw : min;
  const avgWait = (min + max) / 2;
  return Math.max(1, Math.ceil(count * avgSend + (count - 1) * avgWait));
}

/** 预计结束时刻的本地时钟文本 HH:MM（24 小时制）。 */
export function formatEtaClock(epochMs) {
  const d = new Date(epochMs);
  const pad = (v) => String(v).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 聊天记录补录时写给 data/follow-ups.md 的备注（带来源前缀，便于识别与事后撤回）。 */
export function buildBackfillNotes(text) {
  const cleaned = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  return cleaned ? `聊天记录补录：${cleaned}` : "聊天记录补录（核对聊天记录发现）";
}

/** 同一 HR 重复时，被放弃那行的状态变更备注。 */
export function buildSameHrDiscardNote(keepNum) {
  return `同一HR保留 #${keepNum}，其余标已放弃`;
}

/** 聊天记录检测到对方回复时，改为已回复的状态变更备注。 */
export const CHAT_REPLIED_STATUS_NOTE = "聊天记录检测到对方回复";

/**
 * 扩展扫描失败原因码 → 检查结果里那行提示的 i18n 键。
 * 原因码来自 extension/background.js 写进 platformErrors 的值：no-sessions 是消息页上读不到会话列表
 * （页面还没渲染完或登录已失效），drawer-unavailable 是猎聘「我的沟通」抽屉打不开；其它错误回落通用句。
 * 只影响提示文字；手动确认标记的「同一失败原因」身份仍用通用的 extensionReason，旧确认不失效。
 */
export function platformErrorTextKey(code) {
  const c = String(code == null ? "" : code).trim().toLowerCase();
  if (c === "no-sessions") return "followups.batch.check.extensionNoSessions";
  if (c === "drawer-unavailable") return "followups.batch.check.extensionDrawerUnavailable";
  return "followups.batch.check.extensionReason";
}

/**
 * 批量自动跟进时职位页被站点弹回别处（岗位已下线/停招，扩展报 job-unavailable）：
 * 自动把该行状态改为 Expired（界面显示「职位已失效」），备注写明来源便于事后核对。
 */
export const JOB_UNAVAILABLE_STATUS = "Expired";
export const JOB_UNAVAILABLE_STATUS_NOTE = "批量自动跟进：岗位已下线";

/** 「查同 HR 多职位」读到职位页已下线 / 不存在时，自动把该行改「职位已失效」的备注。 */
export const SAME_HR_OFFLINE_STATUS_NOTE = "查同 HR 多职位：职位已下线";

// ---- 批量检查聊天记录 / 批量自动跟进：三站扫描的逐动作进度 ----
// 扩展扫每一站时逐动作推进度事件：{ platform, step, count?, sessionsDone?, sessionsTotal?, detail?, failedStep?, reason? }
//   step：opening（打开页面，detail=reuse 复用已开标签页 / new 新建标签页）
//       → waiting（等列表出现）→ expanding（滚动加载全部会话，count=已加载条数）
//       → reading（读取列表，count=条数）→ drawer（猎聘展开「我的沟通」）
//       → matching（猎聘逐条核对职位，sessionsDone / sessionsTotal）
//       → verifying（逐行核对职位状态，done=已核对行数，仅检查聊天记录）
//       → done / failed（失败事件带 failedStep 指明哪一步失败）。
// 界面按站列出每个动作（打勾 / 转圈并带自己的进度 / 待开始 / 标红失败），
// 总进度 = 已完成的动作数（逐条核对按会话比例、逐行核对按行数比例计入）/ 动作总数。
export const SCAN_PROGRESS_ORDER = Object.freeze(["boss", "zhaopin", "liepin"]);

/** 各站在「识别招聘者身份（探测）」阶段依次执行的步骤码；顺序即界面上的动作顺序。 */
export const SCAN_ACTIONS_PROBE = Object.freeze({
  boss: Object.freeze(["opening", "waiting", "reading"]),
  zhaopin: Object.freeze(["opening", "waiting", "expanding", "reading"]),
  liepin: Object.freeze(["opening", "drawer", "waiting", "expanding", "reading", "matching"]),
});

/** 「检查聊天记录」在探测动作之后，每站多一步逐行核对职位状态（是否已失效）。 */
export const SCAN_ACTIONS_CHECK = Object.freeze({
  boss: Object.freeze(["opening", "waiting", "reading", "verifying"]),
  zhaopin: Object.freeze(["opening", "waiting", "expanding", "reading", "verifying"]),
  liepin: Object.freeze(["opening", "drawer", "waiting", "expanding", "reading", "matching", "verifying"]),
});

/** 「查同 HR 多职位」四站统一的动作清单：打开职位详情页 → 读取招聘者与沟通状态 → 归组并输出。 */
const SAME_HR_PLATFORM_STEPS = Object.freeze(["opening", "reading", "grouping"]);
export const SAME_HR_ACTIONS = Object.freeze({
  boss: SAME_HR_PLATFORM_STEPS,
  zhaopin: SAME_HR_PLATFORM_STEPS,
  liepin: SAME_HR_PLATFORM_STEPS,
  "51job": SAME_HR_PLATFORM_STEPS,
});

// 旧导出名保留（弹窗/单测引用）：探测动作表就是自动跟进用的那张
export const AUTO_PROBE_ACTIONS = SCAN_ACTIONS_PROBE;
export const AUTO_PROBE_ORDER = SCAN_PROGRESS_ORDER;
export const CHECK_PROGRESS_PLATFORMS = SCAN_PROGRESS_ORDER;

function buildActionProgress(actionTable, platforms, opts) {
  const requested = new Set((Array.isArray(platforms) ? platforms : []).map((p) => String(p || "").toLowerCase()));
  const baseOrder = Array.isArray(opts && opts.order) ? opts.order : SCAN_PROGRESS_ORDER;
  const order = baseOrder.filter((p) => requested.has(p));
  const steps = {};
  for (const platform of order) steps[platform] = actionTable[platform].slice();
  const prepTotalRaw = Number(opts && opts.prepTotal);
  const prepTotal = Number.isFinite(prepTotalRaw) && prepTotalRaw > 0 ? Math.floor(prepTotalRaw) : 0;
  const prepIncluded = !(opts && opts.prep === false);
  const rowTotals = {};
  for (const [platform, n] of Object.entries((opts && opts.rowTotals) || {})) {
    const num = Number(n);
    if (Number.isFinite(num) && num > 0) rowTotals[platform] = Math.floor(num);
  }
  const actionTotal = (prepIncluded ? 1 : 0) + order.reduce((sum, p) => sum + steps[p].length, 0);
  return {
    order,
    steps,
    prep: { total: prepTotal, done: 0, included: prepIncluded },
    byPlatform: {},
    actionTotal,
    rowTotals,
    last: null,
  };
}

/**
 * 批量自动跟进「识别同一 HR」的进度初始化。
 * @param platforms 选中的行里需要探测的站（boss / zhaopin / liepin，顺序无所谓）
 * @param opts.prepTotal 准备话术的行数（重试识别时传 0，表示不再经历准备话术）
 */
export function initAutoProbeProgress(platforms, opts) {
  return buildActionProgress(SCAN_ACTIONS_PROBE, platforms, { prepTotal: opts && opts.prepTotal });
}

/**
 * 批量检查聊天记录的进度初始化：参与扫描的是有职位编号、发给扩展的那些行（payload）。
 * @param payload [{ num, platform }] 发给扩展扫描的行
 */
export function initCheckProgress(payload) {
  const rows = Array.isArray(payload) ? payload.filter(Boolean) : [];
  const platforms = [];
  const rowTotals = {};
  for (const r of rows) {
    const platform = String(r.platform || "").toLowerCase();
    if (!SCAN_PROGRESS_ORDER.includes(platform)) continue;
    if (!platforms.includes(platform)) platforms.push(platform);
    rowTotals[platform] = (rowTotals[platform] || 0) + 1;
  }
  return buildActionProgress(SCAN_ACTIONS_CHECK, platforms, { prep: false, rowTotals });
}

/**
 * 「查同 HR 多职位」的进度初始化：四站各 3 步（打开职位详情页 → 读取招聘者与沟通状态 → 归组并输出）。
 * 行数按发给扩展的 payload 统计（platform + num）。
 */
export function initSameHrProgress(payload) {
  const rows = Array.isArray(payload) ? payload.filter(Boolean) : [];
  const platforms = [];
  const rowTotals = {};
  for (const r of rows) {
    const platform = String(r.platform || "").toLowerCase();
    if (!SAME_HR_PLATFORM_ORDER.includes(platform)) continue;
    if (!platforms.includes(platform)) platforms.push(platform);
    rowTotals[platform] = (rowTotals[platform] || 0) + 1;
  }
  return buildActionProgress(SAME_HR_ACTIONS, platforms, {
    prep: false,
    rowTotals,
    order: SAME_HR_PLATFORM_ORDER,
  });
}

/** 准备话术进展：已取到话术的行数。 */
export function setAutoProbePrep(state, done) {
  if (!state) return state;
  const total = Number(state.prep && state.prep.total) || 0;
  if (total <= 0) return state;
  const doneRaw = Math.floor(Number(done));
  const clamped = Number.isFinite(doneRaw) ? Math.max(0, Math.min(total, doneRaw)) : 0;
  if (clamped === state.prep.done) return state;
  return { ...state, prep: { ...state.prep, done: clamped } };
}

/**
 * 并入一条扩展进度事件：{ platform, step, count?, sessionsDone?, sessionsTotal?, detail?, failedStep?, reason? }。
 * 同一站最近一次事件决定它当前在哪一步；每一步最后一次带的附加信息（会话数 / 已加载条数 / 复用或新建标签页）
 * 留在 stepExtras 里，界面给已完成的那一行显示「42 条会话」「已加载 40 条」这类结果。脏事件原样返回旧状态。
 */
export function applyAutoProbeProgress(state, evt) {
  if (!state || !evt || typeof evt !== "object") return state;
  const platform = String(evt.platform || "").toLowerCase();
  if (!platform || !state.steps || !Array.isArray(state.steps[platform])) return state;
  const step = String(evt.step || "");
  if (!step) return state;
  const extra = {};
  const count = Number(evt.count);
  if (Number.isFinite(count) && count >= 0) extra.count = Math.floor(count);
  const sessionsDone = Number(evt.sessionsDone);
  const sessionsTotal = Number(evt.sessionsTotal);
  if (Number.isFinite(sessionsDone) && sessionsDone >= 0) extra.sessionsDone = Math.floor(sessionsDone);
  if (Number.isFinite(sessionsTotal) && sessionsTotal >= 0) extra.sessionsTotal = Math.floor(sessionsTotal);
  // verifying（逐行核对职位状态）用 done = 该站已核对行数；「查同 HR 多职位」的 reading 也带 done + rowTotal
  const doneRaw = Number(evt.done);
  if (Number.isFinite(doneRaw) && doneRaw >= 0) extra.done = Math.floor(doneRaw);
  const rowTotalRaw = Number(evt.rowTotal);
  if (Number.isFinite(rowTotalRaw) && rowTotalRaw > 0) extra.rowTotal = Math.floor(rowTotalRaw);
  if (typeof evt.rowLabel === "string" && evt.rowLabel) extra.rowLabel = evt.rowLabel;
  if (typeof evt.detail === "string" && evt.detail) extra.detail = evt.detail;
  if (typeof evt.failedStep === "string" && evt.failedStep) extra.failedStep = evt.failedStep;
  if (typeof evt.reason === "string" && evt.reason) extra.reason = evt.reason;
  if (evt.failed === true) extra.failed = true;
  const prev = state.byPlatform[platform] || {};
  const stepExtras = { ...(prev.stepExtras || {}) };
  stepExtras[step] = { ...(stepExtras[step] || {}), ...extra };
  const rec = { platform, step, extra, stepExtras };
  return { ...state, byPlatform: { ...state.byPlatform, [platform]: rec }, last: rec };
}

/** 检查聊天记录并入进度事件（与批量自动跟进识别走同一条通道、同一套事件）。 */
export function applyCheckProgress(state, evt) {
  return applyAutoProbeProgress(state, evt);
}

/**
 * 聚合给界面：percent / completed / total、准备话术进度、逐站动作清单（每步 done|active|wait|fail|skip）、当前进行中的站。
 * - 某站收到 failed 事件：failedStep 指定的那一步标 fail，其余标 skip，该站剩余动作不再等待；
 * - 猎聘逐条核对按 sessionsDone / sessionsTotal、逐行核对职位状态按 done / 该站行数 折算进度计入总进度，
 *   进度条随会话 / 行数逐格推进；批量检查与批量自动跟进两个弹窗共用这一份聚合。
 */
export function summarizeAutoProbeProgress(state) {
  const order = state && Array.isArray(state.order) ? state.order : [];
  const stepsByPlatform = state && state.steps && typeof state.steps === "object" ? state.steps : {};
  const byPlatform = state && state.byPlatform && typeof state.byPlatform === "object" ? state.byPlatform : {};
  const prepTotal = Number(state && state.prep && state.prep.total) || 0;
  const prepDone = Math.max(0, Math.min(prepTotal, Number(state && state.prep && state.prep.done) || 0));
  // 检查聊天记录没有「准备话术」动作（initCheckProgress 里 included=false）
  const prepIncluded = !(state && state.prep && state.prep.included === false);
  const prepStatus = !prepIncluded ? "done" : prepTotal > 0 ? (prepDone >= prepTotal ? "done" : "active") : "done";
  let units = prepIncluded ? (prepTotal > 0 ? prepDone / prepTotal : 1) : 0;
  let completed = prepIncluded ? (prepTotal > 0 ? (prepStatus === "done" ? 1 : 0) : 1) : 0;
  const rowTotals = state && state.rowTotals && typeof state.rowTotals === "object" ? state.rowTotals : {};
  // 逐行核对职位状态的附加进度：给动作小字补上该站参与核对的总行数（显示「已核对 / 总行数」）
  const withRowTotal = (code, codeExtra, platform) => {
    if (code !== "verifying") return codeExtra || {};
    const rowTotal = Number(rowTotals[platform]);
    if (!Number.isFinite(rowTotal) || rowTotal <= 0) return codeExtra || {};
    return { ...(codeExtra || {}), rowTotal };
  };
  const platforms = [];
  let current = null;
  for (const platform of order) {
    const steps = Array.isArray(stepsByPlatform[platform]) ? stepsByPlatform[platform] : [];
    const rec = byPlatform[platform] || null;
    const stepExtras = (rec && rec.stepExtras) || {};
    const out = { platform, status: "wait", step: "", extra: {}, steps: [] };
    if (!rec) {
      out.steps = steps.map((code) => ({ code, status: "wait", extra: {} }));
      platforms.push(out);
      continue;
    }
    if (rec.step === "done") {
      out.status = "done";
      out.steps = steps.map((code) => ({ code, status: "done", extra: withRowTotal(code, stepExtras[code], platform) }));
      units += steps.length;
      completed += steps.length;
    } else if (rec.step === "failed") {
      const failedStep = rec.extra && typeof rec.extra.failedStep === "string" ? rec.extra.failedStep : "";
      const failedIndex = steps.indexOf(failedStep);
      out.status = "failed";
      out.step = failedIndex >= 0 ? failedStep : "";
      out.extra = withRowTotal(failedStep, rec.extra, platform);
      out.steps = steps.map((code, index) => ({
        code,
        status: failedIndex < 0 ? "done" : index < failedIndex ? "done" : index === failedIndex ? "fail" : "skip",
        extra: index === failedIndex ? out.extra : withRowTotal(code, stepExtras[code], platform),
      }));
      // 失败的站已结束：整站动作都算「已了结」，总进度才不会被卡在半路
      units += steps.length;
      completed += steps.length;
    } else {
      const index = steps.indexOf(rec.step);
      const extra = rec.extra || {};
      const failedNow = extra.failed === true;
      if (index < 0) {
        // 未知步骤码（旧扩展或兼容其它步骤）：整站算进行中，不虚增完成数
        out.status = failedNow ? "failed" : "active";
        out.step = rec.step;
        out.extra = extra;
        out.steps = steps.map((code) => ({ code, status: "wait", extra: stepExtras[code] || {} }));
      } else {
        let fraction = 0;
        if (!failedNow && rec.step === "matching") {
          const doneN = Number(extra.sessionsDone);
          const totalN = Number(extra.sessionsTotal);
          if (Number.isFinite(doneN) && Number.isFinite(totalN) && totalN > 0) {
            fraction = Math.max(0, Math.min(1, doneN / totalN));
          }
        }
        if (!failedNow && rec.step === "verifying") {
          // 逐行核对职位状态：按已核对行数 / 该站参与核对的（带职位编号的）行数折算
          const doneN = Number(extra.done);
          const totalN = Number(rowTotals[platform]);
          if (Number.isFinite(doneN) && Number.isFinite(totalN) && totalN > 0) {
            fraction = Math.max(0, Math.min(1, doneN / totalN));
          }
        }
        if (!failedNow && rec.step === "reading" && typeof extra.rowTotal === "number") {
          // 「查同 HR 多职位」逐条读职位详情页：按已读行数 / 该站总行数折算
          const doneN = Number(extra.done);
          const totalN = Number(extra.rowTotal);
          if (Number.isFinite(doneN) && Number.isFinite(totalN) && totalN > 0) {
            fraction = Math.max(0, Math.min(1, doneN / totalN));
          }
        }
        out.status = failedNow ? "failed" : "active";
        out.step = rec.step;
        out.extra = withRowTotal(rec.step, extra, platform);
        out.steps = steps.map((code, i) => ({
          code,
          status: i < index ? "done" : i === index ? (failedNow ? "fail" : "active") : "wait",
          extra: i === index ? out.extra : withRowTotal(code, stepExtras[code], platform),
        }));
        units += index + fraction;
        completed += index;
      }
    }
    if (out.status === "active" && !current) current = out;
    platforms.push(out);
  }
  const total = Number(state && state.actionTotal) || 0;
  const percent = total > 0 ? Math.max(0, Math.min(100, Math.round((Math.min(units, total) / total) * 100))) : 0;
  return {
    total,
    completed: Math.min(completed, total),
    percent,
    prep: { total: prepTotal, done: prepDone, status: prepStatus },
    platforms,
    current,
    last: (state && state.last) || null,
  };
}

/** 批量检查聊天记录的进度聚合（与 summarizeAutoProbeProgress 同一套结构，不含准备话术动作）。 */
export function summarizeCheckProgress(state) {
  return summarizeAutoProbeProgress(state);
}

/** 「查同 HR 多职位」并入进度事件（结构同聊天检查，四站统一打开 → 读取 → 归组）。 */
export function applySameHrProgress(state, evt) {
  return applyAutoProbeProgress(state, evt);
}

/** 「查同 HR 多职位」的进度聚合（与 summarizeAutoProbeProgress 同一套结构）。 */
export function summarizeSameHrProgress(state) {
  return summarizeAutoProbeProgress(state);
}
