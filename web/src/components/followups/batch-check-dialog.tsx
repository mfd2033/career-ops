"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ExternalLink, Loader2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ChatJumpButton } from "@/components/followups/chat-jump-button";
import { PlatformTag } from "@/components/followups/platform-tag";
import { ScanActionsProgress, type ScanActionSummary } from "@/components/followups/scan-actions-progress";
import { extRequest, onExtEvent } from "@/lib/ext-bridge";
import { platformKeyFor } from "@/lib/followup-platform.mjs";
import {
  applyCheckProgress,
  buildBackfillNotes,
  buildSameHrDiscardNote,
  buildSameHrDiscardPlan,
  CHAT_OFFLINE_STATUS_NOTE,
  CHAT_REPLIED_STATUS_NOTE,
  classifyChatCheck,
  groupSameHrCheckRows,
  HR_REJECTED_STATUS,
  HR_REJECTED_STATUS_NOTE,
  initCheckProgress,
  isAlreadyRepliedStatus,
  jobIdFromPostingUrl,
  keepStillTracked,
  platformErrorTextKey,
  sameHrKeptNum,
  summarizeCheckProgress,
} from "@/lib/followup-batch.mjs";
import {
  isIssueMarked,
  learnedSystemTexts,
  normalizeSystemText,
  readIssueMarks,
  withIssueMark,
  writeIssueMarks,
} from "@/lib/followup-check-marks.mjs";
import { type CadenceEntry, localISODate } from "@/lib/followups";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";

// 批量检查聊天记录（跟进页批量操作条 → 检查聊天记录）。
// 读：扩展扫回三站消息列表的会话（平台 + 职位编号 + HR 身份 + 最后一条消息的日期/发送方/原文），
// 纯逻辑 classifyChatCheck 判出「未记录的跟进 / 对方已回复 / 无新情况 / 不支持或失败」。
// 写：补录走 POST /api/followups/log（渠道 Platform，备注带「聊天记录补录」前缀），
//     改状态走 POST /api/status（已回复，status-log 留痕）。不发送任何消息。

// 智联 / 猎聘会把全部会话滚出来再逐条核对，猎聘每条要走一次 job-preview（串行），给足 5 分钟
const CHECK_TIMEOUT_MS = 300_000;

export type BatchCheckScope = { mode: "selected" | "all"; rows: CadenceEntry[] };

type CheckRow = {
  entry: CadenceEntry;
  platform: string;
  jobId: string | null;
  lastFollowupDate: string | null;
};

type Session = {
  platform: string;
  jobId: string;
  hrId?: string;
  hrName?: string;
  hrKey?: string;
  lastText?: string;
  lastDate?: string | null;
  lastFrom?: string | null;
  rejected?: boolean;
  offline?: boolean;
};

type UnrecItem = { entry: CadenceEntry; date: string; text: string; contact: string };
type RepliedItem = { entry: CadenceEntry; date: string; text: string; contact: string };
type IssueItem = {
  entry: CadenceEntry;
  platform: string;
  kind: "unsupported" | "failed";
  reasonKey: string;
  /** 显示用的细分原因（可选）：缺省时直接用 reasonKey；手动标记的身份仍按 reasonKey 记 */
  reasonTextKey?: string;
  /** 扩展扫回来的最后一条消息原文（没扫到时为空串） */
  text: string;
};

type ResultTab = "samehr" | "unrecorded" | "replied" | "rejected" | "expired" | "none" | "issues";

type SameHrRow = CadenceEntry & { platform: string; hrKey: string; hrName: string; hasChat: boolean };
type SameHrGroup = { key: string; hrName: string; company: string; platform: string; rows: SameHrRow[] };

function latestFollowupDate(entry: CadenceEntry): string | null {
  const dates = (entry.followups ?? []).map((f) => f.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (!dates.length) return null;
  return dates.sort()[dates.length - 1];
}

export function BatchCheckDialog({
  scope,
  onClose,
  onChanged,
  onToast,
}: {
  scope: BatchCheckScope;
  onClose: () => void;
  onChanged: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<"checking" | "results">("checking");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [platformErrors, setPlatformErrors] = useState<Record<string, string>>({});
  // 扩展按职位详情页判出的下线行：{ [num]: true }（只记确认为已下线的）
  const [offline, setOffline] = useState<Record<number, boolean>>({});
  const [extFailed, setExtFailed] = useState(false);
  // 扩展按招聘者身份归好的每行 hrKey（同 HR 多职位归组用）：{ [num]: { hrKey, hrName } }
  const [hrByNum, setHrByNum] = useState<Record<number, { hrKey: string; hrName: string }>>({});
  const [activeTab, setActiveTab] = useState<ResultTab>("unrecorded");
  // 同一 HR 多职位：用户点选保留的职位 { [hrKey]: 行号 }；没点选的组按默认保留（有聊天会话的那条）
  const [keepByHr, setKeepByHr] = useState<Record<string, number>>({});
  const [selUnrec, setSelUnrec] = useState<Set<number>>(new Set());
  const [selReplied, setSelReplied] = useState<Set<number>>(new Set());
  const [selRejected, setSelRejected] = useState<Set<number>>(new Set());
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  // 已处理完的行（补录 / 改已回复成功）：从列表里移除，但窗口留着继续处理其它结果
  const [handled, setHandled] = useState<Set<number>>(new Set());
  // 「不支持 / 失败」行：聊天看过之后手动标记 —— 未跟进（不动数据，行仍在今日跟进里）
  // 或 已回复（调 /api/status 改 Responded）；标记存进 localStorage，下次检查同一职位
  // （同一失败原因）不再重复提示，弹窗里归入「已手动确认」
  const [issueMarks, setIssueMarks] = useState<
    Record<number, { kind: "unfollowed" | "replied" | "system"; company: string; reasonKey: string; systemText?: string }>
  >({});
  const [issueBusy, setIssueBusy] = useState<number | null>(null);
  const [issueError, setIssueError] = useState<string | null>(null);
  const stoppedRef = useRef(false);

  // 弹窗拿到的 scope 行可能只是页面早先加载的旧快照（状态在另一个标签页 / 扩展 / 职位库
  // 改成了已放弃、已拒绝、跳过，页面还没重取）。打开时、扫完时、弹窗开着期间收到数据
  // 变更通知时都重取当前跟进列表（行号 → 当前状态）；已不在列表里的行不进检查结果，
  // 也不拿它写回状态。状态用来判断这行是不是已经走到已回复 / 面试中。
  const [liveStatus, setLiveStatus] = useState<Map<number, string> | null>(null);
  const loadLiveNums = useCallback(async (): Promise<Map<number, string> | null> => {
    try {
      const res = await fetch("/api/followups?full=1");
      if (!res.ok) return null;
      const data = (await res.json()) as { available?: boolean; entries?: { num?: number; status?: string }[] };
      if (!data?.available || !Array.isArray(data.entries)) return null;
      const statusByNum = new Map<number, string>();
      for (const e of data.entries) {
        if (typeof e.num === "number") statusByNum.set(e.num, String(e.status ?? "").toLowerCase());
      }
      setLiveStatus(statusByNum);
      return statusByNum;
    } catch {
      // 取不到最新列表就按传入名单继续检查，不拦
      return null;
    }
  }, []);

  // 弹窗开着期间，行在别处被改成跳过 / 已放弃等终态：数据变更桥广播 co-data-changed，
  // 这里跟着重取，行立刻从检查结果里消失，不会留着再被「改为已回复」拉回跟进中
  useEffect(() => {
    let timer: number | null = null;
    const onDataChanged = () => {
      if (timer !== null) clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void loadLiveNums();
      }, 300);
    };
    window.addEventListener("co-data-changed", onDataChanged);
    return () => {
      window.removeEventListener("co-data-changed", onDataChanged);
      if (timer !== null) clearTimeout(timer);
    };
  }, [loadLiveNums]);

  const liveNums = useMemo(() => (liveStatus ? new Set(liveStatus.keys()) : null), [liveStatus]);
  const activeRows = useMemo(() => keepStillTracked(scope.rows, liveNums), [scope.rows, liveNums]);
  const checkRows = useMemo<CheckRow[]>(
    () =>
      activeRows.map((entry) => {
        const url = entry.postingUrl ?? "";
        return {
          entry,
          platform: platformKeyFor(url || null),
          jobId: jobIdFromPostingUrl(url),
          lastFollowupDate: latestFollowupDate(entry),
        };
      }),
    [activeRows],
  );
  const checkable = useMemo(() => checkRows.filter((r) => r.platform !== "51job"), [checkRows]);
  const excludedCount = checkRows.length - checkable.length;

  // 发给扩展去扫的行（有职位编号的）；没编号的行不用扫，按「检查失败」直接进结果
  const payload = useMemo(
    () =>
      checkable
        .filter((r) => r.jobId)
        .map((r) => ({
          num: r.entry.num,
          platform: r.platform,
          jobId: r.jobId,
          url: r.entry.postingUrl ?? "",
          company: r.entry.company,
        })),
    [checkable],
  );

  // 检查进度（与批量自动跟进同一套动作清单）：逐站列出每个动作，核对职位状态按已核对行数推进
  const [progress, setProgress] = useState(() => initCheckProgress(payload));
  const prog = summarizeCheckProgress(progress) as ScanActionSummary;

  // 挂载后再读本机保存的手动确认标记（只在浏览器端有 localStorage）
  useEffect(() => {
    setIssueMarks(readIssueMarks());
  }, []);

  useEffect(() => {
    stoppedRef.current = false;
    void loadLiveNums();
    if (!payload.length) {
      setPhase("results");
      return;
    }
    // 扩展扫描期间逐站推 followup-progress（background.js → web-bridge.js → 这里）
    const offProgress = onExtEvent((event, data) => {
      if (event !== "followup-progress" || stoppedRef.current) return;
      if (!data || typeof data !== "object") return;
      setProgress((prev) => applyCheckProgress(prev, data));
    });
    (async () => {
      const res = await extRequest({ type: "followup-chat-check", rows: payload }, CHECK_TIMEOUT_MS);
      if (stoppedRef.current) return;
      if (res.ok === true) {
        setSessions(Array.isArray(res.sessions) ? (res.sessions as Session[]) : []);
        const pe = res.platformErrors;
        setPlatformErrors(pe && typeof pe === "object" ? (pe as Record<string, string>) : {});
        const off = res.offline && typeof res.offline === "object" ? (res.offline as Record<string, unknown>) : {};
        const offMap: Record<number, boolean> = {};
        for (const [k, v] of Object.entries(off)) {
          if (v === true) offMap[Number(k)] = true;
        }
        setOffline(offMap);
        // 每行招聘者身份（同 HR 多职位归组用）：{ [num]: { hrKey, hrName } }，缺失的忽略
        const rawHr = res.hrByNum && typeof res.hrByNum === "object" ? (res.hrByNum as Record<string, unknown>) : {};
        const hrMap: Record<number, { hrKey: string; hrName: string }> = {};
        for (const [k, v] of Object.entries(rawHr)) {
          const num = Number(k);
          const rec = v && typeof v === "object" ? (v as { hrKey?: unknown; hrName?: unknown }) : null;
          const hrKey = rec && typeof rec.hrKey === "string" ? rec.hrKey : "";
          if (!Number.isInteger(num) || !hrKey) continue;
          hrMap[num] = { hrKey, hrName: rec && typeof rec.hrName === "string" ? rec.hrName : "" };
        }
        setHrByNum(hrMap);
      } else {
        // 扩展未装 / 未重载 / 超时：整批按「检查失败」呈现，绝不伪装成「没有沟通」
        setExtFailed(true);
        const platforms = Array.from(new Set(payload.map((p) => p.platform)));
        const pe: Record<string, string> = {};
        for (const p of platforms) pe[p] = typeof res.error === "string" ? res.error : "ext-unavailable";
        setPlatformErrors(pe);
      }
      // 扫描期间状态也可能被改掉，出结果前再对一次最新名单
      void loadLiveNums();
      setPhase("results");
    })();
    return () => {
      stoppedRef.current = true;
      offProgress();
    };
    // 只在打开时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  type Classified = { num: number; kind: string; date?: string; text?: string; contact?: string };
  const offlineNums = useMemo(
    () => new Set(Object.entries(offline).filter(([, v]) => v === true).map(([k]) => Number(k))),
    [offline],
  );
  const classified = useMemo(() => {
    const offlineRows = checkRows.filter((r) => offlineNums.has(r.entry.num));
    const onlineRows = checkRows.filter((r) => !offlineNums.has(r.entry.num));
    const res = classifyChatCheck(
      onlineRows.map((r) => ({
        num: r.entry.num,
        platform: r.platform,
        jobId: r.jobId,
        lastFollowupDate: r.lastFollowupDate,
        // 当前状态以最新跟进列表为准，取不到时才退回快照里的
        status: liveStatus?.get(r.entry.num) ?? r.entry.status ?? "",
      })),
      sessions,
      // 用户手动标记过的系统消息文案库：命中同一句即按系统消息归「无新情况」
      { systemTexts: learnedSystemTexts(issueMarks) },
    ) as Classified[];
    const out = res.slice();
    for (const r of offlineRows) out.push({ num: r.entry.num, kind: "expired" });
    return out;
  }, [checkRows, sessions, liveStatus, issueMarks, offlineNums]);

  const buckets = useMemo(() => {
    const byNum = new Map(checkRows.map((r) => [r.entry.num, r]));
    const unrec: UnrecItem[] = [];
    const replied: RepliedItem[] = [];
    const rejected: RepliedItem[] = [];
    const expired: CadenceEntry[] = [];
    const none: CadenceEntry[] = [];
    const issues: IssueItem[] = [];
    for (const c of classified) {
      if (handled.has(c.num)) continue;
      const row = byNum.get(c.num);
      if (!row) continue;
      const platform = row.platform;
      const platformFailed = Object.prototype.hasOwnProperty.call(platformErrors, platform);
      if (c.kind === "unrecorded") {
        unrec.push({ entry: row.entry, date: c.date ?? "", text: c.text ?? "", contact: c.contact ?? "" });
      } else if (c.kind === "replied") {
        replied.push({ entry: row.entry, date: c.date ?? "", text: c.text ?? "", contact: c.contact ?? "" });
      } else if (c.kind === "rejected") {
        rejected.push({ entry: row.entry, date: c.date ?? "", text: c.text ?? "", contact: c.contact ?? "" });
      } else if (c.kind === "expired") {
        expired.push(row.entry);
      } else if (c.kind === "unsupported") {
        // 51job 行不再只按平台汇总：和检查失败的行一样逐条列出，给聊天入口 + 手动标记
        issues.push({
          entry: row.entry,
          platform,
          kind: platform === "51job" ? "unsupported" : "failed",
          reasonKey: platform === "51job" ? "followups.batch.check.unsupportedReason" : "followups.batch.check.jobIdReason",
          text: c.text ?? "",
        });
      } else if (platformFailed) {
        issues.push({
          entry: row.entry,
          platform,
          kind: "failed",
          reasonKey: "followups.batch.check.extensionReason",
          reasonTextKey: platformErrorTextKey(platformErrors[platform]),
          text: c.text ?? "",
        });
      } else if (c.kind === "unknown") {
        issues.push({
          entry: row.entry,
          platform,
          kind: "failed",
          reasonKey: "followups.batch.check.unknownReason",
          text: c.text ?? "",
        });
      } else {
        none.push(row.entry);
      }
    }
    return { unrec, replied, rejected, expired, none, issues };
  }, [classified, checkRows, platformErrors, handled]);

  // 同一 HR 多职位：扩展按聊天会话 / 职位详情补回每行招聘者身份（hrKey），同一 hrKey 下
  // 还有 ≥2 个仍在跟进的职位时成组（已失效 / 已处理的剔除），让用户选保留哪个、其余标已放弃。
  const sameHrGroups = useMemo<SameHrGroup[]>(() => {
    const sessKeys = new Set<string>();
    for (const s of sessions) {
      const p = String(s.platform || "").toLowerCase();
      const j = String(s.jobId || "").toLowerCase();
      if (p && j) sessKeys.add(`${p}:${j}`);
    }
    const rows = checkRows
      .filter((r) => !offlineNums.has(r.entry.num) && !handled.has(r.entry.num))
      .map((r) => {
        const hr = hrByNum[r.entry.num];
        if (!hr || !hr.hrKey) return null;
        return {
          ...r.entry,
          platform: r.platform,
          hrKey: hr.hrKey,
          hrName: hr.hrName,
          hasChat: sessKeys.has(`${r.platform}:${String(r.jobId || "").toLowerCase()}`),
        } as SameHrRow;
      })
      .filter((r): r is SameHrRow => r !== null);
    return groupSameHrCheckRows(rows) as SameHrGroup[];
  }, [checkRows, sessions, hrByNum, offlineNums, handled]);

  // 确认保留时要放弃的条数（每组保留 1 条，其余全标已放弃；随单选实时变）
  const sameHrDiscardN = useMemo(
    () => buildSameHrDiscardPlan(sameHrGroups, keepByHr).discards.length,
    [sameHrGroups, keepByHr],
  );

  // 结果出来时默认全选（与原型一致：未记录 / 已回复 / 已拒绝 的发现默认都勾上）
  useEffect(() => {
    if (phase !== "results") return;
    setSelUnrec(new Set(buckets.unrec.map((x) => x.entry.num)));
    setSelReplied(new Set(buckets.replied.map((x) => x.entry.num)));
    setSelRejected(new Set(buckets.rejected.map((x) => x.entry.num)));
    setActiveTab(
      sameHrGroups.length
        ? "samehr"
        : buckets.unrec.length
          ? "unrecorded"
          : buckets.rejected.length
            ? "rejected"
            : buckets.replied.length
              ? "replied"
              : buckets.expired.length
                ? "expired"
                : "none",
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // 检查发现已失效的职位：自动把状态改成「职位已失效」（只做一次，失败保留在列表里等下次检查）
  const expiredMarkedRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (phase !== "results" || !buckets.expired.length) return;
    const pending = buckets.expired.filter((e) => !expiredMarkedRef.current.has(e.num));
    if (!pending.length) return;
    void (async () => {
      let changed = false;
      for (const e of pending) {
        expiredMarkedRef.current.add(e.num);
        try {
          const res = await fetch("/api/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ n: String(e.num), status: "Expired", note: CHAT_OFFLINE_STATUS_NOTE }),
          });
          if (res.ok) changed = true;
        } catch {
          /* 失败不拦，留在「职位已失效」页签里 */
        }
      }
      if (changed) onChanged();
    })();
  }, [phase, buckets.expired, onChanged]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !applying) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, applying]);

  const stopCheck = () => {
    stoppedRef.current = true;
    onClose();
    onToast(t("followups.batch.check.stopped"));
  };

  // 处理完一批后：窗口不关；成功的行移出列表、提示条报数；只剩没有待处理项时才自动关闭
  const finishApplied = (kind: "unrec" | "replied" | "rejected", doneNums: number[], failed: boolean) => {
    if (doneNums.length) {
      const nextHandled = new Set(handled);
      for (const n of doneNums) nextHandled.add(n);
      setHandled(nextHandled);
      if (kind === "unrec") {
        setSelUnrec((prev) => {
          const next = new Set(prev);
          for (const n of doneNums) next.delete(n);
          return next;
        });
      } else if (kind === "replied") {
        setSelReplied((prev) => {
          const next = new Set(prev);
          for (const n of doneNums) next.delete(n);
          return next;
        });
      } else {
        setSelRejected((prev) => {
          const next = new Set(prev);
          for (const n of doneNums) next.delete(n);
          return next;
        });
      }
      onToast(
        kind === "unrec"
          ? t("followups.batch.check.backfilledToast", { n: doneNums.length })
          : kind === "rejected"
            ? t("followups.batch.check.rejectedToast", { n: doneNums.length })
            : t("followups.batch.check.respondedToast", { n: doneNums.length }),
      );
      const remainingUnrec = buckets.unrec.filter((x) => !nextHandled.has(x.entry.num)).length;
      const remainingReplied = buckets.replied.filter((x) => !nextHandled.has(x.entry.num)).length;
      const remainingRejected = buckets.rejected.filter((x) => !nextHandled.has(x.entry.num)).length;
      const remainingIssues = buckets.issues.filter(
        (x) => !isIssueMarked(issueMarks[x.entry.num], x.reasonKey),
      ).length;
      const nextTab = (): typeof activeTab | null =>
        remainingUnrec > 0
          ? "unrecorded"
          : remainingRejected > 0
            ? "rejected"
            : remainingReplied > 0
              ? "replied"
              : remainingIssues > 0
                ? "issues"
                : null;
      // 窗口不自动关：处理完这一批仍留在结果里，由用户自己关。
      // 当前页签清空了就切到还有待处理项的页签（另一类结果 → 不支持 / 失败）。
      const remainingSelf =
        kind === "unrec" ? remainingUnrec : kind === "rejected" ? remainingRejected : remainingReplied;
      if (remainingSelf === 0) {
        const next = nextTab();
        if (next) setActiveTab(next);
      }
    }
    if (failed) setApplyError(t("followups.batch.check.applyError"));
  };

  const applyBackfill = async () => {
    const picked = buckets.unrec.filter((x) => selUnrec.has(x.entry.num));
    if (!picked.length || applying) return;
    setApplying(true);
    setApplyError(null);
    // 写回前再对一次最新名单：弹窗开着期间在别处改成跳过 / 已放弃的行不再补录，随名单一起消失
    const live = await loadLiveNums();
    const targets = live ? picked.filter((x) => live.has(x.entry.num)) : picked;
    const doneNums: number[] = [];
    let failed = false;
    for (const item of targets) {
      try {
        const res = await fetch("/api/followups/log", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            appNum: item.entry.num,
            company: item.entry.company,
            role: item.entry.role,
            date: item.date || localISODate(),
            channel: "Platform",
            contact: item.contact,
            notes: buildBackfillNotes(item.text),
          }),
        });
        if (res.ok) doneNums.push(item.entry.num);
        else failed = true;
      } catch {
        failed = true;
      }
    }
    setApplying(false);
    onChanged();
    finishApplied("unrec", doneNums, failed);
  };

  const applyResponded = async () => {
    const picked = buckets.replied.filter((x) => selReplied.has(x.entry.num));
    if (!picked.length || applying) return;
    setApplying(true);
    setApplyError(null);
    // 写回前再对一次最新名单：弹窗开着期间在别处改成跳过 / 已放弃的行不写「已回复」，
    // 否则会把终态又拉回跟进中；改成面试中的也不能被写回已回复
    const live = await loadLiveNums();
    const targets = live
      ? picked.filter((x) => live.has(x.entry.num) && !isAlreadyRepliedStatus(live.get(x.entry.num)))
      : picked;
    const doneNums: number[] = [];
    let failed = false;
    for (const item of targets) {
      try {
        const res = await fetch("/api/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ n: String(item.entry.num), status: "Responded", note: CHAT_REPLIED_STATUS_NOTE }),
        });
        if (res.ok) doneNums.push(item.entry.num);
        else failed = true;
      } catch {
        failed = true;
      }
    }
    setApplying(false);
    onChanged();
    finishApplied("replied", doneNums, failed);
  };

  // HR 已拒绝 / 平台标了不合适：勾选后把状态改为「已拒绝」，以后不再自动跟进。
  const applyRejected = async () => {
    const picked = buckets.rejected.filter((x) => selRejected.has(x.entry.num));
    if (!picked.length || applying) return;
    setApplying(true);
    setApplyError(null);
    const live = await loadLiveNums();
    const targets = live ? picked.filter((x) => live.has(x.entry.num)) : picked;
    const doneNums: number[] = [];
    let failed = false;
    for (const item of targets) {
      try {
        const res = await fetch("/api/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ n: String(item.entry.num), status: HR_REJECTED_STATUS, note: HR_REJECTED_STATUS_NOTE }),
        });
        if (res.ok) doneNums.push(item.entry.num);
        else failed = true;
      } catch {
        failed = true;
      }
    }
    setApplying(false);
    onChanged();
    finishApplied("rejected", doneNums, failed);
  };

  // 同一 HR 多职位：每组保留一条，其余标为「已放弃」（状态日志带保留编号，可回溯）。
  const applySameHrKeep = async () => {
    const plan = buildSameHrDiscardPlan(sameHrGroups, keepByHr);
    if (!plan.discards.length || applying) return;
    setApplying(true);
    setApplyError(null);
    // 写回前再对一次最新名单：弹窗开着期间在别处改了状态的行不再动
    const live = await loadLiveNums();
    const targets = live ? plan.discards.filter((x) => live.has(x.row.num)) : plan.discards;
    const doneNums: number[] = [];
    let failed = false;
    for (const item of targets) {
      try {
        const res = await fetch("/api/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            n: String(item.row.num),
            status: "Discarded",
            note: buildSameHrDiscardNote(item.keepNum),
          }),
        });
        if (res.ok) doneNums.push(item.row.num);
        else failed = true;
      } catch {
        failed = true;
      }
    }
    setApplying(false);
    if (doneNums.length) {
      const nextHandled = new Set(handled);
      for (const n of doneNums) nextHandled.add(n);
      setHandled(nextHandled);
      onChanged();
      onToast(
        t("followups.batch.check.sameHrAppliedToast", {
          n: doneNums.length,
          kept: plan.keepNums.map((n) => `#${n}`).join(", "),
        }),
      );
      // 组里还剩 ≥2 条（有写回失败的）就留在本页签继续处理；全处理完切到下一个待处理页签
      const groupStillOpen = sameHrGroups.some((g) => g.rows.filter((r) => !nextHandled.has(r.num)).length >= 2);
      if (!groupStillOpen) {
        const remainingUnrec = buckets.unrec.filter((x) => !nextHandled.has(x.entry.num)).length;
        const remainingRejected = buckets.rejected.filter((x) => !nextHandled.has(x.entry.num)).length;
        const remainingReplied = buckets.replied.filter((x) => !nextHandled.has(x.entry.num)).length;
        const remainingIssues = buckets.issues.filter(
          (x) => !nextHandled.has(x.entry.num) && !isIssueMarked(issueMarks[x.entry.num], x.reasonKey),
        ).length;
        const next: ResultTab | null =
          remainingUnrec > 0
            ? "unrecorded"
            : remainingRejected > 0
              ? "rejected"
              : remainingReplied > 0
                ? "replied"
                : remainingIssues > 0
                  ? "issues"
                  : null;
        if (next) setActiveTab(next);
      }
    }
    if (failed) setApplyError(t("followups.batch.check.applyError"));
  };

  // 还没手动确认的「不支持 / 失败」行 + 本轮里已确认的汇总（含上次检查确认过的，不关窗，逐条划掉）
  const openIssues = useMemo(
    () => buckets.issues.filter((x) => !isIssueMarked(issueMarks[x.entry.num], x.reasonKey)),
    [buckets.issues, issueMarks],
  );
  const confirmedIssues = useMemo(
    () =>
      buckets.issues
        .filter((x) => isIssueMarked(issueMarks[x.entry.num], x.reasonKey))
        .map((x) => ({ company: x.entry.company, kind: issueMarks[x.entry.num].kind })),
    [buckets.issues, issueMarks],
  );

  // 写一条手动确认标记：本弹窗立即生效并持久化，下次检查不再重复提示
  const saveIssueMark = (
    num: number,
    kind: "unfollowed" | "replied" | "system",
    company: string,
    reasonKey: string,
    systemText?: string,
  ) => {
    setIssueMarks((prev) => {
      const next = withIssueMark(prev, num, kind, company, reasonKey, systemText);
      writeIssueMarks(next);
      return next;
    });
  };

  // 聊天窗口里直接点了「未跟进」或把状态改成「已回复」：扩展经 web-bridge 回传标记，
  // 弹窗立刻划掉该行并落本机标记（与在这里手动点按钮的效果一致）。
  useEffect(() => {
    const off = onExtEvent((event, data) => {
      if (event !== "followup-issue-mark" || !data || typeof data !== "object") return;
      const d = data as { num?: unknown; kind?: unknown; company?: unknown; reasonKey?: unknown };
      const num = Number(d.num);
      const kind =
        d.kind === "replied" ? "replied" : d.kind === "unfollowed" ? "unfollowed" : d.kind === "system" ? "system" : null;
      if (!Number.isInteger(num) || !kind) return;
      const company = typeof d.company === "string" ? d.company : "";
      const reasonKey = typeof d.reasonKey === "string" ? d.reasonKey : "";
      saveIssueMark(num, kind, company, reasonKey);
      onToast(
        kind === "replied"
          ? t("followups.batch.check.respondedToast", { n: 1 })
          : kind === "system"
            ? t("followups.batch.check.markedSystemToast")
            : t("followups.batch.check.markedUnfollowedToast"),
      );
      if (kind === "replied") onChanged();
    });
    return off;
  }, [onToast, onChanged, t]);

  // 「对方已回复」行其实是平台系统消息：不改状态、不算回复，文案收进本机系统消息库，
  // 以后任意职位遇到同一句都直接归「无新情况」
  const markSystem = (item: RepliedItem) => {
    const num = item.entry.num;
    saveIssueMark(num, "system", item.entry.company, normalizeSystemText(item.text));
    setSelReplied((prev) => {
      if (!prev.has(num)) return prev;
      const next = new Set(prev);
      next.delete(num);
      return next;
    });
    onToast(t("followups.batch.check.markedSystemToast"));
  };

  const markIssue = async (item: IssueItem, kind: "unfollowed" | "replied") => {
    const num = item.entry.num;
    if (issueBusy != null) return;
    setIssueError(null);
    if (kind === "unfollowed") {
      // 只确认「还没跟进」：不改任何数据，行仍留在今日跟进里，从结果里划掉并记住
      saveIssueMark(num, kind, item.entry.company, item.reasonKey);
      onToast(t("followups.batch.check.markedUnfollowedToast"));
      return;
    }
    setIssueBusy(num);
    try {
      // 已是跳过 / 已放弃等终态、或已走到已回复 / 面试中的行不再写回已回复
      const live = await loadLiveNums();
      if (live && (!live.has(num) || isAlreadyRepliedStatus(live.get(num)))) return;
      const res = await fetch("/api/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n: String(num), status: "Responded", note: CHAT_REPLIED_STATUS_NOTE }),
      });
      if (!res.ok) throw new Error("status-failed");
      saveIssueMark(num, kind, item.entry.company, item.reasonKey);
      onToast(t("followups.batch.check.respondedToast", { n: 1 }));
      onChanged();
    } catch {
      setIssueError(t("followups.batch.check.applyError"));
    } finally {
      setIssueBusy(null);
    }
  };

  // 「不支持 / 失败」行其实是平台系统消息：划掉并记住；扫到了最后一条原文就收进本机系统消息库，
  // 以后任意职位遇到同一句直接归「无新情况」
  const markIssueSystem = (item: IssueItem) => {
    const text = normalizeSystemText(item.text);
    saveIssueMark(item.entry.num, "system", item.entry.company, item.reasonKey, text || undefined);
    onToast(t("followups.batch.check.markedSystemToast"));
  };

  const platformBadge = (platform: string) => <PlatformTag platform={platform} />;

  // 已是已回复 / 面试中的行不提供「标记已回复」：再写一遍没意义，还会把面试中回退
  const isSettledRow = (entry: CadenceEntry) =>
    isAlreadyRepliedStatus(liveStatus?.get(entry.num) ?? entry.status ?? "");

  const scopeText =
    scope.mode === "all"
      ? t("followups.batch.check.scopeAll", { n: checkable.length })
      : t("followups.batch.check.scopeSelected", { n: scope.rows.length });

  const tabBtn = (key: ResultTab, label: string, count: number) => (
    <button
      key={key}
      type="button"
      onClick={() => setActiveTab(key)}
      className={cn(
        "-mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
        activeTab === key ? "border-brand text-foreground" : "border-transparent text-muted hover:text-foreground",
      )}
    >
      {label} <span className="text-faint tabular-nums">{count}</span>
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !applying) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={phase === "checking" ? t("followups.batch.check.title") : t("followups.batch.check.resultsTitle")}
        className="hide-scrollbar max-h-[calc(100dvh-2rem)] w-full max-w-2xl overflow-y-auto rounded-2xl border border-border bg-surface p-5 shadow-xl"
      >
        {phase === "checking" ? (
          <>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-lg">{t("followups.batch.check.title")}</h2>
                <p className="mt-0.5 text-sm text-muted">
                  {scopeText}
                  {excludedCount > 0 ? `（${t("followups.batch.check.excluded", { n: excludedCount })}）` : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={stopCheck}
                aria-label={t("followups.close")}
                className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
            <ScanActionsProgress summary={prog} />
            <p className="mt-3 rounded-md border-l-2 border-faint bg-surface-hover px-2.5 py-1.5 text-[11px] leading-relaxed text-muted">
              {t("followups.batch.check.hint")}
            </p>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={stopCheck}
                className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground"
              >
                {t("followups.batch.check.stop")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-lg">{t("followups.batch.check.resultsTitle")}</h2>
                <p className="mt-0.5 text-sm text-muted">
                  {scopeText}
                  {excludedCount > 0 ? ` · ${t("followups.batch.check.excluded", { n: excludedCount })}` : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                disabled={applying}
                aria-label={t("followups.close")}
                className="cursor-pointer rounded p-1 text-faint transition hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="mt-3 flex flex-wrap gap-1.5">
              {sameHrGroups.length > 0 && (
                <Badge tone="warn">{t("followups.batch.check.sameHrBadge", { n: sameHrGroups.length })}</Badge>
              )}
              <span
                className={cn(
                  "inline-block rounded-md px-1.5 py-0.5 text-xs font-semibold tabular-nums",
                  buckets.unrec.length ? "bg-brand-soft text-brand-text" : "bg-surface-hover text-muted",
                )}
              >
                {t("followups.batch.check.tab.unrecorded")} {buckets.unrec.length}
              </span>
              <Badge tone={buckets.replied.length ? "info" : "muted"}>
                {t("followups.batch.check.tab.replied")} {buckets.replied.length}
              </Badge>
              <Badge tone={buckets.rejected.length ? "bad" : "muted"}>
                {t("followups.batch.check.tab.rejected")} {buckets.rejected.length}
              </Badge>
              {buckets.expired.length > 0 && (
                <Badge tone="warn">
                  {t("followups.batch.check.tab.expired")} {buckets.expired.length}
                </Badge>
              )}
              <Badge tone="muted">
                {t("followups.batch.check.tab.none")} {buckets.none.length}
              </Badge>
              <Badge tone="muted">
                {t("followups.batch.check.tab.issues")} {openIssues.length}
              </Badge>
            </div>
            {extFailed && <p className="mt-2 text-xs text-red-500">{t("followups.batch.check.extUnavailable")}</p>}

            <div className="mt-3 flex flex-wrap gap-1 border-b border-border">
              {sameHrGroups.length > 0 &&
                tabBtn("samehr", t("followups.batch.check.tab.samehr"), sameHrGroups.length)}
              {tabBtn("unrecorded", t("followups.batch.check.tab.unrecorded"), buckets.unrec.length)}
              {tabBtn("replied", t("followups.batch.check.tab.replied"), buckets.replied.length)}
              {tabBtn("rejected", t("followups.batch.check.tab.rejected"), buckets.rejected.length)}
              {buckets.expired.length > 0 &&
                tabBtn("expired", t("followups.batch.check.tab.expired"), buckets.expired.length)}
              {tabBtn("none", t("followups.batch.check.tab.none"), buckets.none.length)}
              {tabBtn("issues", t("followups.batch.check.tab.issues"), openIssues.length)}
            </div>

            <div className="mt-3">
              {activeTab === "samehr" &&
                (sameHrGroups.length === 0 ? (
                  <Empty>{t("followups.batch.check.sameHrDone")}</Empty>
                ) : (
                  <>
                    <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.check.sameHrHint")}</p>
                    <div className="mt-2 flex flex-col gap-2">
                      {sameHrGroups.map((g) => {
                        const keepNum = sameHrKeptNum(g, keepByHr);
                        return (
                          <div
                            key={g.key}
                            className="rounded-lg border border-border border-l-[3px] border-l-brand bg-surface/70 px-3 py-2.5"
                          >
                            <div className="flex flex-wrap items-center gap-1.5 text-sm">
                              <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand-text">
                                {t("followups.batch.check.sameHrPill")}
                              </span>
                              <b>{g.hrName || "—"}</b>
                              <span className="flex flex-wrap items-center gap-1 text-xs text-faint">
                                · {g.company} {platformBadge(g.platform)} ·{" "}
                                {t("followups.batch.check.sameHrMeta", { n: g.rows.length })}
                              </span>
                            </div>
                            {g.rows.map((r) => {
                              const on = r.num === keepNum;
                              const url = r.postingUrl ?? "";
                              return (
                                <label
                                  key={r.num}
                                  className={cn(
                                    "mt-1.5 flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-sm",
                                    on
                                      ? "border-brand bg-brand-soft"
                                      : "border-border bg-surface hover:bg-surface-hover",
                                  )}
                                >
                                  <input
                                    type="radio"
                                    name={`samehr-keep-${g.key}`}
                                    checked={on}
                                    onChange={() => setKeepByHr((prev) => ({ ...prev, [g.key]: r.num }))}
                                    className="size-3.5 accent-brand"
                                  />
                                  <span className="min-w-0">
                                    {url ? (
                                      <a
                                        href={url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        title={t("followups.batch.check.sameHrOpenJob")}
                                        className="inline-flex items-center gap-0.5 font-semibold text-brand-text underline decoration-dotted underline-offset-2 hover:decoration-solid"
                                      >
                                        {r.role}
                                        <ExternalLink className="size-3" aria-hidden />
                                      </a>
                                    ) : (
                                      <span className="font-semibold">{r.role}</span>
                                    )}{" "}
                                    <span className="whitespace-nowrap text-xs text-faint tabular-nums">
                                      {t("followups.batch.check.sameHrRowMeta", {
                                        num: r.num,
                                        score: r.score || "—",
                                        days: r.daysSinceApplication,
                                      })}
                                    </span>
                                  </span>
                                  <span
                                    className={cn(
                                      "ml-auto whitespace-nowrap text-[11px]",
                                      on ? "font-medium text-brand-text" : "text-faint",
                                    )}
                                  >
                                    {on
                                      ? t("followups.batch.check.sameHrKeepHint")
                                      : t("followups.batch.check.sameHrOtherHint")}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                  </>
                ))}

              {activeTab === "unrecorded" &&
                (buckets.unrec.length === 0 ? (
                  <Empty>
                    {handled.size
                      ? t("followups.batch.check.allHandled")
                      : t("followups.batch.check.unrecordedEmpty")}
                  </Empty>
                ) : (
                  <>
                    <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.check.unrecordedHint")}</p>
                    <div className="mt-2 flex flex-col gap-2">
                      {buckets.unrec.map((x) => (
                        <div key={x.entry.num} className="flex items-start gap-2.5 rounded-lg border border-border bg-surface p-2.5">
                          <input
                            id={`batch-chk-unrec-${x.entry.num}`}
                            type="checkbox"
                            checked={selUnrec.has(x.entry.num)}
                            onChange={(e) => {
                              setSelUnrec((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(x.entry.num);
                                else next.delete(x.entry.num);
                                return next;
                              });
                            }}
                            className="mt-1 size-3.5 shrink-0 cursor-pointer accent-brand"
                          />
                          <label htmlFor={`batch-chk-unrec-${x.entry.num}`} className="min-w-0 flex-1 cursor-pointer">
                            <span className="flex flex-wrap items-center gap-1.5 text-sm">
                              <b>{x.entry.company}</b>
                              <span className="text-faint">
                                {x.entry.role} · #{x.entry.num}
                              </span>
                              {platformBadge(platformKeyFor(x.entry.postingUrl ?? null))}
                              <span className="ml-auto whitespace-nowrap text-[11px] text-faint tabular-nums">
                                {t("followups.batch.check.unrecMeta", { date: x.date, contact: x.contact || "—" })}
                              </span>
                            </span>
                            <span className="mt-1.5 block rounded-lg bg-surface-hover px-2.5 py-1.5 text-xs leading-relaxed text-muted">
                              <span className="mr-1 text-[11px] text-faint">{t("followups.batch.check.excerptMe")}</span>「{x.text}」
                            </span>
                          </label>
                          <ChatJumpButton entry={x.entry} variant="row" onNotify={onToast} />
                        </div>
                      ))}
                    </div>
                  </>
                ))}

              {activeTab === "replied" &&
                (buckets.replied.length === 0 ? (
                  <Empty>
                    {handled.size
                      ? t("followups.batch.check.allHandled")
                      : t("followups.batch.check.repliedEmpty")}
                  </Empty>
                ) : (
                  <>
                    <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.check.repliedHint")}</p>
                    <div className="mt-2 flex flex-col gap-2">
                      {buckets.replied.map((x) => (
                        <div key={x.entry.num} className="flex items-start gap-2.5 rounded-lg border border-border bg-surface p-2.5">
                          <input
                            id={`batch-chk-replied-${x.entry.num}`}
                            type="checkbox"
                            checked={selReplied.has(x.entry.num)}
                            onChange={(e) => {
                              setSelReplied((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(x.entry.num);
                                else next.delete(x.entry.num);
                                return next;
                              });
                            }}
                            className="mt-1 size-3.5 shrink-0 cursor-pointer accent-brand"
                          />
                          <label htmlFor={`batch-chk-replied-${x.entry.num}`} className="min-w-0 flex-1 cursor-pointer">
                            <span className="flex flex-wrap items-center gap-1.5 text-sm">
                              <b>{x.entry.company}</b>
                              <span className="text-faint">
                                {x.entry.role} · #{x.entry.num}
                              </span>
                              {platformBadge(platformKeyFor(x.entry.postingUrl ?? null))}
                              <span className="ml-auto whitespace-nowrap text-[11px] text-faint tabular-nums">
                                {t("followups.batch.check.replyMeta", { date: x.date, contact: x.contact || "—" })}
                              </span>
                            </span>
                            <span className="mt-1.5 block rounded-lg bg-surface-hover px-2.5 py-1.5 text-xs leading-relaxed text-muted">
                              <span className="mr-1 text-[11px] text-faint">{t("followups.batch.check.excerptHr")}</span>「{x.text}」
                            </span>
                          </label>
                          <button
                            type="button"
                            onClick={() => markSystem(x)}
                            className="shrink-0 cursor-pointer rounded-md border border-border bg-surface px-2 py-1 text-xs text-foreground transition-colors hover:bg-surface-hover"
                          >
                            {t("followups.batch.check.markSystem")}
                          </button>
                          <ChatJumpButton entry={x.entry} variant="row" onNotify={onToast} />
                        </div>
                      ))}
                    </div>
                  </>
                ))}

              {activeTab === "rejected" &&
                (buckets.rejected.length === 0 ? (
                  <Empty>
                    {handled.size
                      ? t("followups.batch.check.allHandled")
                      : t("followups.batch.check.rejectedEmpty")}
                  </Empty>
                ) : (
                  <>
                    <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.check.rejectedHint")}</p>
                    <div className="mt-2 flex flex-col gap-2">
                      {buckets.rejected.map((x) => (
                        <div key={x.entry.num} className="flex items-start gap-2.5 rounded-lg border border-border bg-surface p-2.5">
                          <input
                            id={`batch-chk-rejected-${x.entry.num}`}
                            type="checkbox"
                            checked={selRejected.has(x.entry.num)}
                            onChange={(e) => {
                              setSelRejected((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(x.entry.num);
                                else next.delete(x.entry.num);
                                return next;
                              });
                            }}
                            className="mt-1 size-3.5 shrink-0 cursor-pointer accent-brand"
                          />
                          <label htmlFor={`batch-chk-rejected-${x.entry.num}`} className="min-w-0 flex-1 cursor-pointer">
                            <span className="flex flex-wrap items-center gap-1.5 text-sm">
                              <b>{x.entry.company}</b>
                              <span className="text-faint">
                                {x.entry.role} · #{x.entry.num}
                              </span>
                              {platformBadge(platformKeyFor(x.entry.postingUrl ?? null))}
                              <span className="ml-auto whitespace-nowrap text-[11px] text-faint tabular-nums">
                                {t("followups.batch.check.replyMeta", { date: x.date || "—", contact: x.contact || "—" })}
                              </span>
                            </span>
                            <span className="mt-1.5 block rounded-lg bg-surface-hover px-2.5 py-1.5 text-xs leading-relaxed text-muted">
                              <span className="mr-1 text-[11px] text-faint">{t("followups.batch.check.excerptHr")}</span>「{x.text || "—"}」
                            </span>
                          </label>
                          <ChatJumpButton entry={x.entry} variant="row" onNotify={onToast} />
                        </div>
                      ))}
                    </div>
                  </>
                ))}

              {activeTab === "expired" && (
                <div className="flex flex-col gap-2">
                  <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.check.expiredHint")}</p>
                  {buckets.expired.map((e) => (
                    <div key={e.num} className="flex items-start justify-between gap-2 rounded-lg border border-border bg-surface p-2.5 text-sm">
                      <div className="min-w-0 flex-1">
                        <b>{e.company}</b>{" "}
                        <span className="text-faint">
                          {e.role} · #{e.num}
                        </span>{" "}
                        {platformBadge(platformKeyFor(e.postingUrl ?? null))}
                      </div>
                      <ChatJumpButton entry={e} variant="row" onNotify={onToast} />
                    </div>
                  ))}
                </div>
              )}

              {activeTab === "none" && <Empty>{t("followups.batch.check.noneText", { n: buckets.none.length })}</Empty>}

              {activeTab === "issues" && (
                <div className="flex flex-col gap-2">
                  {buckets.issues.length === 0 ? (
                    <Empty>{t("followups.batch.check.issuesEmpty")}</Empty>
                  ) : openIssues.length === 0 ? (
                    <Empty>{t("followups.batch.check.issuesAllHandled", { n: buckets.issues.length })}</Empty>
                  ) : (
                    <>
                      <p className="text-[11px] leading-relaxed text-faint">{t("followups.batch.check.issuesHint")}</p>
                      {openIssues.map((x) => (
                        <div key={x.entry.num} className="flex items-start justify-between gap-2 rounded-lg border border-border bg-surface p-2.5 text-sm">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <b>{x.entry.company}</b>
                              <span className="text-faint">
                                {x.entry.role} · #{x.entry.num}
                              </span>
                              {platformBadge(x.platform)}
                              <Badge tone={x.kind === "unsupported" ? "muted" : "warn"}>
                                {x.kind === "unsupported"
                                  ? t("followups.batch.check.issueTagUnsupported")
                                  : t("followups.batch.check.failedTitle")}
                              </Badge>
                            </div>
                            <div className="mt-0.5 text-[11px] text-faint">{t(x.reasonTextKey ?? x.reasonKey)}</div>
                            {/* 有网页聊天窗口的平台：未跟进 / 已回复挪到聊天窗口里直接点（状态胶囊改「已回复」+ 未跟进按钮），
                                「系统消息」留在这里：聊天看过后有点开对话的是平台通知，直接划掉并把原文收进系统消息库；
                                前程无忧网页端没有聊天，仍在这里手动标。 */}
                            {x.platform === "51job" && (
                              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => markIssue(x, "unfollowed")}
                                  disabled={issueBusy != null}
                                  className="cursor-pointer rounded-md border border-border bg-surface px-2 py-1 text-xs text-foreground transition-colors hover:bg-surface-hover disabled:pointer-events-none disabled:opacity-45"
                                >
                                  {t("followups.batch.check.markUnfollowed")}
                                </button>
                                {!isSettledRow(x.entry) && (
                                  <button
                                    type="button"
                                    onClick={() => void markIssue(x, "replied")}
                                    disabled={issueBusy != null}
                                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-xs text-foreground transition-colors hover:bg-surface-hover disabled:pointer-events-none disabled:opacity-45"
                                  >
                                    {issueBusy === x.entry.num && <Loader2 className="size-3 animate-spin" />}
                                    {t("followups.batch.check.markReplied")}
                                  </button>
                                )}
                              </div>
                            )}
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => markIssueSystem(x)}
                                disabled={issueBusy != null}
                                className="cursor-pointer rounded-md border border-border bg-surface px-2 py-1 text-xs text-foreground transition-colors hover:bg-surface-hover disabled:pointer-events-none disabled:opacity-45"
                              >
                                {t("followups.batch.check.markSystem")}
                              </button>
                            </div>
                          </div>
                          <ChatJumpButton
                            entry={x.entry}
                            variant="row"
                            onNotify={onToast}
                            checkMark={
                              x.platform === "51job"
                                ? undefined
                                : { num: x.entry.num, company: x.entry.company, reasonKey: x.reasonKey }
                            }
                          />
                        </div>
                      ))}
                    </>
                  )}
                  {confirmedIssues.length > 0 && (
                    <p className="text-[11px] text-faint">
                      {t("followups.batch.check.issuesHandledLine", {
                        n: confirmedIssues.length,
                        items: confirmedIssues
                          .map(
                            (m) =>
                              `${m.company} · ${t(
                                m.kind === "replied"
                                  ? "followups.batch.check.markReplied"
                                  : m.kind === "system"
                                    ? "followups.batch.check.markSystem"
                                    : "followups.batch.check.markUnfollowed",
                              )}`,
                          )
                          .join(", "),
                      })}
                    </p>
                  )}
                </div>
              )}
            </div>

            {applyError && <p className="mt-2 text-xs text-red-500">{applyError}</p>}
            {issueError && <p className="mt-2 text-xs text-red-500">{issueError}</p>}

            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              {activeTab === "samehr" && sameHrGroups.length > 0 ? (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={applying}
                    className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground disabled:opacity-40"
                  >
                    {t("followups.batch.check.notNow")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void applySameHrKeep()}
                    disabled={applying || sameHrDiscardN === 0}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t("followups.batch.check.sameHrConfirm", { n: sameHrDiscardN })}
                  </button>
                </>
              ) : activeTab === "unrecorded" ? (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={applying}
                    className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground disabled:opacity-40"
                  >
                    {t("followups.cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void applyBackfill()}
                    disabled={applying || selUnrec.size === 0}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t("followups.batch.check.backfill", { n: selUnrec.size })}
                  </button>
                </>
              ) : activeTab === "rejected" ? (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={applying}
                    className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground disabled:opacity-40"
                  >
                    {t("followups.batch.check.notNow")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void applyRejected()}
                    disabled={applying || selRejected.size === 0}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t("followups.batch.check.toRejected", { n: selRejected.size })}
                  </button>
                </>
              ) : activeTab === "replied" ? (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={applying}
                    className="cursor-pointer rounded-md px-3 py-2 text-sm text-muted transition hover:text-foreground disabled:opacity-40"
                  >
                    {t("followups.batch.check.notNow")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void applyResponded()}
                    disabled={applying || selReplied.size === 0}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-brand px-3 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t("followups.batch.check.toResponded", { n: selReplied.size })}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={onClose}
                  className="cursor-pointer rounded-md border border-border bg-surface px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover"
                >
                  {t("followups.close")}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-sm text-faint">{children}</div>
  );
}
