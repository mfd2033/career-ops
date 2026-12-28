import type { Dict } from "../types";

// Cluster: delivery
// 投递时机（Kaneo CO-44 / ADR-0085）。引擎只回码（best/ok/avoid + send/ok/wait），
// 这里给它配上人类文案；en 是源语言，zh 必须逐一对应（键集合对称）。
export const en: Dict = {
  // ── 常驻条（delivery-time-hint.tsx） ──
  "delivery.title": "Delivery timing",
  "delivery.verdict.send": "Golden window open",
  "delivery.verdict.ok": "Sendable, off-peak",
  "delivery.verdict.wait": "Not a good time to send",
  "delivery.level.best": "golden",
  "delivery.level.ok": "ok",
  "delivery.level.avoid": "avoid",
  "delivery.chip": "{platform} · {level}",
  "delivery.next": "Next golden window: {when}",
  "delivery.nextNone": "No golden window in the next 7 days",
  "delivery.when.today": "today {time}",
  "delivery.when.tomorrow": "tomorrow {time}",
  "delivery.when.other": "{weekday} {time}",
  "delivery.aria": "Delivery timing advice",
  "delivery.clock": "{weekday} {time}",
  // 单平台（报告详情页）额外一行：当前时段几点到几点，回答「还能投多久」。
  "delivery.windowNow": "current window {start}–{end}",
  // 报告来源不在这些平台（ATS/公司官网…）时如实说没有规律，不套用别家口径。
  "delivery.noSource": "This posting's source is not one of BOSS Zhipin / Liepin / Zhaopin / 51job — no delivery-time pattern available",
  // 判定依据 + 数据来源：悬停 title 用，短句写清「为什么现在能投/不能投」。
  "delivery.tooltip": "Judged from the Boss Zhipin / Liepin / Zhaopin / 51job golden-hour matrix (guide dated 2026-10-10). Boss Zhipin is chat-first, so evenings 20:00–22:00 and weekends work too; Liepin and Zhaopin are apply-then-screen, so aim for Tue–Thu 09:30–11:00 and 14:00–16:00 on workdays; 51job is also apply-then-screen, with HR processing resumes mainly 09:00–11:00 and 14:00–16:00, Wednesday the best day. The same conclusion applies to follow-up messages.",

  // ── 矩阵弹窗（delivery-matrix-dialog.tsx） ──
  "delivery.matrix.open": "Open the golden-hour matrix",
  "delivery.matrix.title": "Golden-hour matrix",
  "delivery.matrix.aria": "Golden-hour matrix for BOSS Zhipin, Liepin, Zhaopin and 51job",
  "delivery.matrix.close": "Close",
  "delivery.matrix.colTime": "Time",
  "delivery.matrix.today": "today",
  "delivery.matrix.now": "now",
  "delivery.matrix.dayType.mon": "Mon",
  "delivery.matrix.dayType.midweek": "Tue–Thu",
  "delivery.matrix.dayType.fri": "Fri",
  "delivery.matrix.dayType.weekend": "Sat–Sun",
  "delivery.matrix.platform.boss": "Boss",
  "delivery.matrix.platform.liepin": "Liepin",
  "delivery.matrix.platform.zhaopin": "Zhaopin",
  "delivery.matrix.platform.51job": "51job",

  // ── 平台名（与 source-label.mjs 的域名映射保持同一套展示名） ──
  "delivery.platform.boss": "BOSS Zhipin",
  "delivery.platform.liepin": "Liepin",
  "delivery.platform.zhaopin": "Zhaopin",
  "delivery.platform.51job": "51job",

  // ── 星期（delivery.clock / delivery.when.other 用） ──
  "delivery.weekday.sun": "Sunday",
  "delivery.weekday.mon": "Monday",
  "delivery.weekday.tue": "Tuesday",
  "delivery.weekday.wed": "Wednesday",
  "delivery.weekday.thu": "Thursday",
  "delivery.weekday.fri": "Friday",
  "delivery.weekday.sat": "Saturday",
};

export const zh: Dict = {
  // ── 常驻条（delivery-time-hint.tsx） ──
  "delivery.title": "投递时机",
  "delivery.verdict.send": "黄金时段，现在可投",
  "delivery.verdict.ok": "可以投，非黄金时段",
  "delivery.verdict.wait": "现在不建议投递",
  "delivery.level.best": "黄金",
  "delivery.level.ok": "可以",
  "delivery.level.avoid": "避开",
  "delivery.chip": "{platform} · {level}",
  "delivery.next": "下一段黄金：{when}",
  "delivery.nextNone": "未来 7 天没有黄金窗口",
  "delivery.when.today": "今天 {time}",
  "delivery.when.tomorrow": "明天 {time}",
  "delivery.when.other": "{weekday} {time}",
  "delivery.aria": "投递时机建议",
  "delivery.clock": "{weekday} {time}",
  // 单平台（报告详情页）额外一行：当前时段几点到几点，回答「还能投多久」。
  "delivery.windowNow": "当前窗口 {start}–{end}",
  // 报告来源不在这些平台（ATS/公司官网…）时如实说没有规律，不套用别家口径。
  "delivery.noSource": "该职位来源不在 Boss直聘/猎聘/智联/前程无忧，暂无投递时段规律",
  // 判定依据 + 数据来源
  "delivery.tooltip": "按 BOSS直聘/猎聘/智联/前程无忧 的投递黄金时间矩阵判断（指南 2026-10-10）：BOSS直聘是直聊模式，晚间 20:00–22:00 与周末同样有效；猎聘/智联是投递→筛选模式，只认工作日周二~周四 09:30–11:00、14:00–16:00；前程无忧同为投递→筛选模式，HR 集中在 09:00–11:00、14:00–16:00 处理简历，周三为最佳投递日。跟进消息的发送时机同此结论。",

  // ── 矩阵弹窗（delivery-matrix-dialog.tsx） ──
  "delivery.matrix.open": "查看投递黄金时间矩阵",
  "delivery.matrix.title": "投递黄金时间矩阵",
  "delivery.matrix.aria": "BOSS直聘、猎聘、智联招聘、前程无忧投递黄金时间矩阵",
  "delivery.matrix.close": "关闭",
  "delivery.matrix.colTime": "时段",
  "delivery.matrix.today": "今天",
  "delivery.matrix.now": "现在",
  "delivery.matrix.dayType.mon": "周一",
  "delivery.matrix.dayType.midweek": "周二~周四",
  "delivery.matrix.dayType.fri": "周五",
  "delivery.matrix.dayType.weekend": "周六日",
  "delivery.matrix.platform.boss": "BOSS",
  "delivery.matrix.platform.liepin": "猎聘",
  "delivery.matrix.platform.zhaopin": "智联",
  "delivery.matrix.platform.51job": "前程",

  // ── 平台名（与 source-label.mjs 的域名映射保持同一套展示名） ──
  "delivery.platform.boss": "BOSS直聘",
  "delivery.platform.liepin": "猎聘",
  "delivery.platform.zhaopin": "智联招聘",
  "delivery.platform.51job": "前程无忧",

  // ── 星期 ──
  "delivery.weekday.sun": "周日",
  "delivery.weekday.mon": "周一",
  "delivery.weekday.tue": "周二",
  "delivery.weekday.wed": "周三",
  "delivery.weekday.thu": "周四",
  "delivery.weekday.fri": "周五",
  "delivery.weekday.sat": "周六",
};
