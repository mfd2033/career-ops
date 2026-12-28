"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  CircleDot,
  Clock,
  FilePen,
  FileText,
  Globe,
  Loader2,
  Pencil,
  Terminal,
  Wrench,
  ChevronDown,
} from "lucide-react";
import { useI18n } from "@/lib/i18n/context";
import { cn } from "@/lib/cn";

/**
 * 工作器详情页的「执行步骤」面板（已确认原型）：工具筛选条 + 单行高密度步骤列表，
 * 仅当文本实际被截断的行可点击展开完整内容；列表区域内部滚动、不显示滚动条。
 * 详细页 live 视图与 ledger-only 视图共用，同一 `JobStep` 口径（ADR-0047）。
 */
type RawStep = { kind: "tool" | "status"; label: string; ts?: number };

type ParsedStep = {
  index: number;
  kind: "tool" | "status";
  tool: string;
  text: string;
  isStatus: boolean;
  ts?: number;
};

const EMPTY_STEPS: RawStep[] = [];
// live 步骤的格式化标签是「Tool: 详情」（job-store 合并 detail 后的形状）；纯工具名
// 单独成行时把整段当工具名，详情留空（不重复显示一遍工具名）。
const TOOL_SPLIT_RE = /^([A-Za-z][A-Za-z0-9_.-]*):\s?([\s\S]*)$/;

function parseStep(step: RawStep, index: number): ParsedStep {
  if (step.kind === "status") {
    return { index, kind: "status", tool: "Status", text: step.label, isStatus: true, ts: step.ts };
  }
  const match = step.label.match(TOOL_SPLIT_RE);
  if (match) {
    return { index, kind: "tool", tool: match[1], text: match[2], isStatus: false, ts: step.ts };
  }
  return { index, kind: "tool", tool: step.label, text: "", isStatus: false, ts: step.ts };
}

function ToolIcon({ tool }: { tool: string }) {
  const className = "size-3.5";
  switch (tool) {
    case "Read":
      return <FileText className={className} />;
    case "WebFetch":
    case "WebSearch":
      return <Globe className={className} />;
    case "Write":
      return <FilePen className={className} />;
    case "Edit":
    case "NotebookEdit":
      return <Pencil className={className} />;
    case "Bash":
      return <Terminal className={className} />;
    case "Status":
      return <CircleDot className={className} />;
    default:
      return <Wrench className={className} />;
  }
}

function formatStepClock(ts?: number): string {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return "";
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function StepTimeline({
  steps,
  empty = null,
}: {
  steps?: RawStep[];
  /** 无步骤时的占位口吻：运行中「思考中…」/ 排队中提示；null 表示无占位。 */
  empty?: "running" | "queued" | null;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("all");
  const [expandable, setExpandable] = useState<Set<number>>(() => new Set());
  const scrollRef = useRef<HTMLDivElement>(null);

  const list = steps ?? EMPTY_STEPS;
  const parsed = useMemo(() => list.map((step, index) => parseStep(step, index)), [list]);
  const { groups, lookup } = useMemo(() => {
    const counts = new Map<string, number>();
    for (const step of parsed) counts.set(step.tool, (counts.get(step.tool) ?? 0) + 1);
    return { groups: [...counts.entries()], lookup: counts };
  }, [parsed]);
  const activeFilter = filter !== "all" && lookup.has(filter) ? filter : "all";
  const filtered = useMemo(
    () => (activeFilter === "all" ? parsed : parsed.filter((step) => step.tool === activeFilter)),
    [parsed, activeFilter],
  );

  // 只有实际被截断的行才可展开：测量每行文本的 scrollWidth，未截断的行收起且不显示
  // chevron。容器宽度变化（侧栏收起、窗口缩放、字体加载）时重测。
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    let alive = true;
    let frame = 0;
    const measure = () => {
      if (!alive) return;
      const next = new Set<number>();
      root.querySelectorAll<HTMLDetailsElement>("details[data-step-index]").forEach((el) => {
        const text = el.querySelector<HTMLElement>("[data-step-text]");
        const index = Number(el.dataset.stepIndex);
        if (!text || !Number.isFinite(index)) return;
        if (text.scrollWidth > text.clientWidth + 1) next.add(index);
        else el.open = false;
      });
      setExpandable((prev) =>
        prev.size === next.size && [...prev].every((index) => next.has(index)) ? prev : next,
      );
    };
    const schedule = () => {
      if (!alive) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    schedule();
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    if (root.parentElement) observer.observe(root.parentElement);
    window.addEventListener("resize", schedule);
    document.fonts?.ready.then(schedule).catch(() => {});
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [filtered]);

  if (list.length === 0) {
    if (!empty) return null;
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-7 text-center text-[13px] text-muted max-md:flex-none">
        {empty === "running" ? (
          <Loader2 className="size-[18px] animate-spin text-brand-text" />
        ) : (
          <Clock className="size-[18px] text-brand-text" />
        )}
        <span>{empty === "running" ? t("jobs.thinking") : t("jobs.queuedHint")}</span>
      </div>
    );
  }

  const filterClass = (active: boolean) =>
    cn(
      "inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border-0 bg-transparent px-2.5 text-xs font-medium transition-colors",
      active ? "bg-brand-soft text-brand-text" : "text-muted hover:bg-surface-hover hover:text-foreground",
    );
  const countClass = (active: boolean) =>
    cn("font-medium tabular-nums", active ? "text-inherit opacity-80" : "text-faint");

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border/65 px-3 py-2 md:px-4 md:py-[9px]">
        <button type="button" aria-pressed={activeFilter === "all"} onClick={() => setFilter("all")} className={filterClass(activeFilter === "all")}>
          {t("jobs.filterAll")} <span className={countClass(activeFilter === "all")}>{parsed.length}</span>
        </button>
        {groups.map(([tool, count]) => {
          const active = activeFilter === tool;
          return (
            <button key={tool} type="button" aria-pressed={active} onClick={() => setFilter(tool)} className={filterClass(active)}>
              {tool} <span className={countClass(active)}>{count}</span>
            </button>
          );
        })}
        <span className="ml-auto hidden text-xs whitespace-nowrap text-faint xl:inline">{t("jobs.stepsExpandHint")}</span>
      </div>
      <div
        ref={scrollRef}
        role="list"
        aria-label={t("jobs.stepsTab")}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pt-1.5 pb-2.5 hide-scrollbar max-md:flex-none max-md:overflow-visible max-md:px-1.5"
      >
        {filtered.map((step) => {
          const isExpandable = expandable.has(step.index);
          return (
            <details
              key={step.index}
              data-step-index={step.index}
              className="group mt-px rounded-[10px] first:mt-0 [&[open]]:my-0.5 [&[open]]:bg-surface/60 [&[open]]:ring-1 [&[open]]:ring-border/80 [&[open]]:ring-inset"
            >
              <summary
                onClick={(e) => {
                  if (!isExpandable) e.preventDefault();
                }}
                title={isExpandable ? t("jobs.stepExpandHint") : step.text || step.tool}
                className={cn(
                  "grid min-h-9 list-none grid-cols-[22px_16px_78px_minmax(0,1fr)_auto_14px] items-center gap-x-2.5 rounded-[10px] px-2 py-[5px] transition-colors [&::-webkit-details-marker]:hidden max-md:grid-cols-[16px_74px_minmax(0,1fr)_14px] max-md:gap-x-2",
                  isExpandable && "cursor-pointer hover:bg-surface-hover/60",
                )}
              >
                <span className="text-right font-mono text-xs tabular-nums text-faint max-md:hidden">
                  {String(step.index + 1).padStart(2, "0")}
                </span>
                <span
                  className={cn(
                    "inline-flex text-faint max-md:justify-center",
                    isExpandable && "group-hover:text-brand-text [[open]_&]:text-brand-text",
                  )}
                >
                  <ToolIcon tool={step.tool} />
                </span>
                <span className="flex h-[22px] w-full min-w-0 items-center justify-center overflow-hidden rounded-md border border-border/85 bg-surface/55 px-1.5">
                  <span className="w-full truncate text-center font-mono text-xs leading-none text-muted">{step.tool}</span>
                </span>
                <span
                  data-step-text
                  className={cn("min-w-0 truncate text-[13px] leading-normal", step.isStatus ? "text-muted" : "text-foreground")}
                >
                  {step.text}
                </span>
                <span className="whitespace-nowrap font-mono text-xs leading-none tabular-nums text-faint max-md:hidden">
                  {formatStepClock(step.ts)}
                </span>
                <ChevronDown
                  className={cn(
                    "size-3.5 shrink-0 text-faint transition-transform [[open]_&]:rotate-180",
                    isExpandable ? "visible" : "invisible",
                  )}
                />
              </summary>
              <div className="whitespace-pre-wrap px-3 pb-2.5 pl-10 font-mono text-xs leading-relaxed text-muted [overflow-wrap:anywhere] max-md:pl-3.5">
                {step.text}
              </div>
            </details>
          );
        })}
      </div>
    </>
  );
}
