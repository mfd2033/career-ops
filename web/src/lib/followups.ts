// Pure types + helpers for the follow-up tracker (shared by the /followups page,
// the home follow-up card, and the log API route). The cadence VERDICT itself is
// the core's — followup-cadence.mjs --json — never recomputed here; these are
// only the display-side contracts and formatters.

// 渠道枚举的唯一事实来源在 followup-channel.mjs（纯逻辑，node --test 可直接
// 门住）；本模块只仍对外暴露 Channel 类型，具体值与下拉框都直引 followup-channel.mjs。
import { CANONICAL_STATES } from "@/lib/format";
import { CHANNELS } from "./followup-channel.mjs";
export type Channel = (typeof CHANNELS)[number];

/** The profile.yml → followup_cadence keys the core followup-cadence.mjs reads. */
export const PROFILE_CADENCE_KEYS = [
  "applied_first_days",
  "applied_subsequent_days",
  "applied_max_followups",
  "responded_initial_days",
  "responded_subsequent_days",
  "interview_thankyou_days",
  "freeze_threshold_days",
] as const;
export type ProfileCadenceKey = (typeof PROFILE_CADENCE_KEYS)[number];

/* CADENCE_DEFAULTS used to live here as a hand-copy of DEFAULT_CADENCE in
   followup-cadence.mjs, kept in sync by a comment. It is gone (#2369): the
   pure defaults now come from the core itself via `followup-cadence.mjs
   --json` -> `cadenceDefaults`, read server-side in /api/followups/cadence.
   Do not reintroduce a local table here, not even as a fallback — a fallback
   copy drifts exactly like the original did (states.ts FALLBACK, #2282). */

/** One logged follow-up (a row of data/follow-ups.md; legacy bullets have num null). */
export type FollowupLogEntry = {
  num: number | null;
  appNum: number;
  date: string;
  company: string;
  role: string;
  channel: string;
  contact: string;
  notes: string;
  /** 行尾 [unread] token（ADR-0079 决策 5，人工标注「对方未读」）；旧记录无该字段。 */
  unread?: boolean;
};

export type SuggestedContact = { email: string; name: string | null };

/** One actionable application as analyzed by followup-cadence.mjs. */
export type CadenceEntry = {
  num: number;
  date: string;
  appliedDate: string;
  /** 最近一次进入 Responded 的日期（status-log；无记录为 null）；responded 节奏以它为起点。 */
  respondedDate?: string | null;
  company: string;
  role: string;
  status: "applied" | "responded" | "interview";
  score: string;
  notes: string;
  reportPath: string | null;
  /** 本行报告头 `**URL:**` 的职位链接（仅 http(s)，服务端按 num 批量装配；ADR-0102）。
   *  取不到 / 旧引擎 JSON 缺字段 → undefined 或 null，UI 按「无规律」处理。 */
  postingUrl?: string | null;
  contacts: SuggestedContact[];
  daysSinceApplication: number;
  daysSinceLastFollowup: number | null;
  followupCount: number;
  followups: FollowupLogEntry[];
  urgency: Urgency;
  nextFollowupDate: string | null;
  /** User-pinned next date (overrides the computed cadence); absent on older engines. */
  nextOverride?: string | null;
  daysUntilNext: number | null;
  /* ── ADR-0079 冻结判定：引擎（followup-cadence.mjs）单点输出，前端只消费不复算。
     freezeSuggested 仅在「applied/interview 且沉默 ≥ freeze_threshold_days」时为 true。
     readState 是历史 [unread] 标记的回显（标注入口已下线），不参与判定。
     旧引擎无这些字段时为 undefined，UI 按「无建议」处理。 */
  silenceDays?: number | null;
  readState?: "read" | "unread" | null;
  freezeSuggested?: boolean;
};

export type CadenceMetadata = {
  analysisDate: string;
  totalTracked: number;
  actionable: number;
  overdue: number;
  urgent: number;
  cold: number;
  waiting: number;
};

export type Urgency = "urgent" | "overdue" | "waiting" | "cold";

/** Sort rank, NOT alphabetical: most pressing first. */
export const URGENCY_RANK: Record<Urgency, number> = { urgent: 0, overdue: 1, waiting: 2, cold: 3 };

export function urgencyRank(u: string): number {
  return URGENCY_RANK[u as Urgency] ?? 9;
}

/** Badge tone per spec: urgent=red, overdue=amber, waiting=blue/info, cold=neutral. */
export function urgencyTone(u: string): "bad" | "warn" | "info" | "muted" {
  if (u === "urgent") return "bad";
  if (u === "overdue") return "warn";
  if (u === "waiting") return "info";
  return "muted";
}

/** Canonical state → its i18n key in the shared pipeline.status.* dictionary;
 *  null for unknown legacy states, which render raw. Case-insensitive on
 *  purpose: the cadence ships lowercase ("applied") while CANONICAL_STATES are
 *  capitalized. Single derivation point so the pill, its popover and the undo
 *  toast never drift apart (ADR-0077). */
export function statusI18nKey(s: string): string | null {
  const hit = (CANONICAL_STATES as readonly string[]).find(
    (c) => c.toLowerCase() === s.toLowerCase(),
  );
  return hit ? `pipeline.status.${hit.toLowerCase()}` : null;
}

/** Status badge tone per spec: interview=green, responded=blue, else neutral. */
export function followupStatusTone(status: string): "good" | "info" | "muted" {
  const s = status.toLowerCase();
  if (s.includes("interview")) return "good";
  if (s.includes("responded")) return "info";
  return "muted";
}

/** 7/14-day escalation for "days since" cells: amber bold ≥7, red bold ≥14. */
export function daysHeatClass(days: number | null): string {
  if (days == null) return "text-faint";
  if (days >= 14) return "font-bold text-red-600 dark:text-red-400";
  if (days >= 7) return "font-bold text-amber-600 dark:text-amber-400";
  return "";
}

/** Today as YYYY-MM-DD in the user's LOCAL timezone — what a human means by
 *  "today". (toISOString() is UTC: east of UTC it shows yesterday in the
 *  morning; west of UTC it flips early evening.) */
export function localISODate(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** True only for a real calendar date in YYYY-MM-DD form (rejects 2026-13-45,
 *  2026-02-31 — regex-valid strings that produce Invalid Date and can crash
 *  date math downstream). */
export function isRealISODate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Oxford-style join: "A", "A and B", "A, B, and C". */
export function oxfordJoin(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}
