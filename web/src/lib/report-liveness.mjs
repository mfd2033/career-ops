/**
 * report-liveness.mjs — 从评估报告判断职位是否已关闭/失效。
 *
 * 评估链路（/api/run 单条、/api/batch-evaluate 批量，扩展的详情页评估也走这两条）
 * 在报告落盘后调用这里的纯判定：命中就把对应 tracker 行状态自动改为 Expired
 * （职位已失效）。判定只读报告的结构化字段和 Legitimacy 头，不扫正文 —— 正文里
 * 常见「未出现『已下线/已关闭/停止招聘』」这类否定句，全局关键词扫描会误报。
 *
 * 判据（任一命中即 closed）：
 *   1. 报告头 `**Legitimacy:**` 含「已过期 / 已关闭 / 已失效 / 已下线 / 停止招聘」等；
 *   2. `## Machine Summary` 的 `discard_reasons` 含 posting_closed / position_closed /
 *      expired_posting 等关闭代码；
 *   3. 同一 Machine Summary 的 `hard_stops` 列表条目含关闭字样（排除否定句）。
 */

// 中文/英文的关闭表述（匹配前先看同一分句里关键词之前有没有否定词）。
const CLOSED_TEXT_PATTERNS = [
  /职位已关闭/,
  /岗位已关闭/,
  /该职位已关闭/,
  /该岗位已关闭/,
  /已关闭/,
  /职位已失效/,
  /岗位已失效/,
  /已失效/,
  /职位已下线/,
  /岗位已下线/,
  /已下线/,
  /停止招聘/,
  /暂停招聘/,
  /该职位已结束/,
  /职位已结束/,
  /已招满/,
  /已过期/,
  /\b(?:job|position|posting|role|opening|vacancy|listing|requisition)\b[^.;\n]{0,40}\b(?:closed|expired|filled)\b/i,
  /\bno longer (?:available|accepting)\b/i,
];

const NEGATION_RE = /(?:未|无|没有|不含|未见|未出现|未发现|未标注|未显示|不是|并非|不构成|不存在|排除)/;

// discard_reasons 里的关闭代码（小写、空格归一成下划线后比对）。
const CLOSED_REASON_TOKENS = new Set([
  "position_closed",
  "posting_closed",
  "job_closed",
  "position_expired",
  "posting_expired",
  "job_expired",
  "expired_posting",
  "closed",
  "expired",
  "no_longer_available",
]);

/**
 * 一段文本（单条 hard_stop / Legitimacy 值）里是否出现正向的关闭信号。
 * 同一分句里关键词之前的否定词（未/无/没有/未见…）会把命中作废。
 *
 * @param {unknown} text
 * @returns {string} 命中的片段，未命中返回 ""
 */
function closedSignalInText(text) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  for (const clause of normalized.split(/[。；;]/)) {
    for (const pattern of CLOSED_TEXT_PATTERNS) {
      const match = pattern.exec(clause);
      if (!match) continue;
      if (NEGATION_RE.test(clause.slice(0, match.index))) continue;
      return match[0];
    }
  }
  return "";
}

/** `## Machine Summary` 之后的第一个 yaml fence 原文；没有则返回 ""。 */
function machineSummaryYaml(markdown) {
  const heading = /^##\s+Machine Summary\s*$/m.exec(markdown);
  if (!heading) return "";
  const rest = markdown.slice(heading.index + heading[0].length);
  const fence = /```ya?ml[ \t]*\r?\n([\s\S]*?)```/i.exec(rest);
  return fence ? fence[1] : "";
}

/**
 * 读一个顶层键的列表项（`- item` 形式；也支持 `key: [a, b]` 行内写法）。
 *
 * @param {string} block Machine Summary 的 YAML 原文
 * @param {string} key 顶层键名
 * @returns {string[]}
 */
function yamlListItems(block, key) {
  const items = [];
  let active = false;
  for (const line of block.split(/\r?\n/)) {
    const top = /^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line);
    if (top) {
      active = top[1] === key;
      if (active) {
        const inline = top[2].trim();
        if (inline.startsWith("[") && inline.endsWith("]")) {
          return inline
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        }
      }
      continue;
    }
    if (!active) continue;
    const item = /^\s+-\s+(.*)$/.exec(line) || /^-\s+(.*)$/.exec(line);
    if (item) items.push(item[1].trim());
    else if (line.trim() && !/^\s/.test(line)) active = false;
  }
  return items;
}

/**
 * discard_reasons 的单项是否代表职位关闭。
 *
 * @param {string} raw
 * @returns {string}
 */
function closedDiscardReason(raw) {
  const item = String(raw ?? "").trim().replace(/^["']|["']$/g, "").trim();
  const token = item.toLowerCase().replace(/\s+/g, "_");
  if (CLOSED_REASON_TOKENS.has(token)) return token;
  return closedSignalInText(item);
}

/**
 * 判断一份评估报告是否表明职位已关闭/失效。
 *
 * @param {unknown} markdown 报告 Markdown 全文
 * @returns {{ closed: boolean, evidence: string }}
 */
export function detectClosedPosting(markdown) {
  const md = typeof markdown === "string" ? markdown : "";
  if (!md.trim()) return { closed: false, evidence: "" };

  const legitimacy = /^[ \t]*\*\*Legitimacy:\*\*[ \t]*(.+)$/mi.exec(md);
  if (legitimacy) {
    const hit = closedSignalInText(legitimacy[1]);
    if (hit) return { closed: true, evidence: `Legitimacy: ${hit}` };
  }

  const yaml = machineSummaryYaml(md);
  if (!yaml) return { closed: false, evidence: "" };

  for (const item of yamlListItems(yaml, "discard_reasons")) {
    const hit = closedDiscardReason(item);
    if (hit) return { closed: true, evidence: `discard_reasons: ${hit}` };
  }
  for (const item of yamlListItems(yaml, "hard_stops")) {
    const hit = closedSignalInText(item);
    if (hit) return { closed: true, evidence: `hard_stops: ${hit}` };
  }
  return { closed: false, evidence: "" };
}
