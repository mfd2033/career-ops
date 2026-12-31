/**
 * 批量检查聊天记录里「不支持 / 失败」行的手动确认标记（未跟进 / 已回复），
 * 以及「对方已回复」里被用户标成系统消息的文案（kind: "system"，reasonKey 存原文）。
 *
 * 语义：这些行自动核对不了，用户点开聊天看过再手动确认；确认结果要跨弹窗、跨刷新
 * 记住，下次检查同一职位（同一失败原因）不再重复报「检查失败」。
 * 「系统消息」标记同时是用户自己的识别词库：所有标成 system 的文案收集起来传给
 * classifyChatCheck，以后任意职位遇到同一句文案直接归「无新情况」，不用改代码。
 * 标记只影响检查结果的显示（「未跟进」「系统消息」都不改任何数据），按 ADR-0010 同款放
 * localStorage，不写 tracker / follow-ups。若之后核对出了明确结果（如对方回复、
 * 未记录的跟进），仍照常提示，不受标记影响。
 */
export const ISSUE_MARKS_KEY = "career-ops:followup-check-issue-marks";

const MARK_KINDS = new Set(["unfollowed", "replied", "system"]);

/** 系统消息文案归一：压空白、去首尾，用于库内精确比对（不做模糊匹配）。 */
export function normalizeSystemText(text) {
  return String(text == null ? "" : text)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 解析已存标记（JSON 字符串或对象）：脏数据 / 非对象一律当空。
 * @returns {{ [num: number]: { kind: "unfollowed" | "replied" | "system", company: string, reasonKey: string } }}
 */
export function parseIssueMarks(raw) {
  const out = {};
  let data;
  try {
    data = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return out;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;
  for (const [key, value] of Object.entries(data)) {
    const num = Number(key);
    if (!Number.isInteger(num) || !value || typeof value !== "object") continue;
    const kind = value.kind;
    if (!MARK_KINDS.has(kind)) continue;
    const mark = {
      kind,
      company: typeof value.company === "string" ? value.company : "",
      reasonKey: typeof value.reasonKey === "string" ? value.reasonKey : "",
    };
    // 「不支持 / 失败」行标成系统消息时：reasonKey 仍是失败原因（同一原因下次不再提示），
    // 最后一条消息原文单独放 systemText 进系统消息库
    if (kind === "system" && typeof value.systemText === "string" && value.systemText.trim()) {
      mark.systemText = value.systemText;
    }
    out[num] = mark;
  }
  return out;
}

/** 读取本机已保存的确认标记；存储缺失 / 损坏 / 不可用时返回空对象。 */
export function readIssueMarks() {
  try {
    return parseIssueMarks(localStorage.getItem(ISSUE_MARKS_KEY));
  } catch {
    return {};
  }
}

/** 覆盖写入确认标记；quota / 隐私模式等失败静默（本次弹窗内仍生效）。 */
export function writeIssueMarks(marks) {
  try {
    localStorage.setItem(ISSUE_MARKS_KEY, JSON.stringify(marks ?? {}));
  } catch {
    /* localStorage full/unavailable — non-fatal */
  }
}

/** 记下一条手动确认，返回新 map（不修改入参）。非法输入原样返回已解析的旧 map。 */
export function withIssueMark(marks, num, kind, company, reasonKey, systemText) {
  const base = parseIssueMarks(marks);
  if (!Number.isInteger(num) || !MARK_KINDS.has(kind)) return base;
  const mark = {
    kind,
    company: String(company ?? ""),
    reasonKey: String(reasonKey ?? ""),
  };
  const text = normalizeSystemText(systemText);
  if (kind === "system" && text) mark.systemText = text;
  return { ...base, [num]: mark };
}

/**
 * 当前这条「不支持 / 失败」是否已被手动确认过：同一行、同一失败原因才算，
 * 平台级故障（扩展连不上等）或原因变了照常重新提示，不拿旧确认掩盖新问题。
 */
export function isIssueMarked(mark, reasonKey) {
  return !!mark && mark.reasonKey === String(reasonKey ?? "");
}

/**
 * 用户自己的系统消息库：把所有标成 system 的文案收成集合，交给 classifyChatCheck。
 * 返回空集合时与内置规则完全一致。
 */
export function learnedSystemTexts(marks) {
  const out = new Set();
  const parsed = parseIssueMarks(marks);
  for (const mark of Object.values(parsed)) {
    if (mark.kind !== "system") continue;
    // 「对方已回复」行标系统消息：原文放在 reasonKey；「不支持 / 失败」行标系统消息：
    // 原文放 systemText，reasonKey 是失败原因 key（不是文案，不进库）
    const text = normalizeSystemText(mark.systemText || mark.reasonKey);
    if (text && !/^followups\./.test(text)) out.add(text);
  }
  return out;
}
