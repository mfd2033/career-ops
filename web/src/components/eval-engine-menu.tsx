"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import { useI18n } from "@/lib/i18n/context";
import { resolveEngineConfig } from "@/lib/saved-cli";
import { cliDisplayName } from "@/lib/cli-labels.mjs";
import { isSelectableTool, splitInstalledTools } from "@/lib/eval-engine-menu.mjs";
import { cn } from "@/lib/cn";

/** 本次评估临时指定的 AI 工具；null = 沿用配置页「当前使用」的默认路径。 */
export type EvalEngineChoice = { cliId: string; model?: string } | null;

type CliRow = {
  id: string;
  name?: string;
  installed?: boolean;
  usable?: boolean;
  version?: string;
  model?: { default?: string };
};

type LoadState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; currentCliId: string | null; currentModel: string | null; clis: CliRow[] };

// 同一时刻只允许一个菜单打开（列表里每张卡各持一个 hook 实例）。
let closeActiveMenu: (() => void) | null = null;

function fmtVersion(version?: string): string {
  if (!version) return "";
  return /^v/i.test(version) ? version : `v${version}`;
}

/**
 * 评估按钮旁 `▾` 的可选工具菜单。
 *
 * 主按钮保持一键直达（走配置页「当前使用」）；这里只负责可选切换：打开时按需
 * 读取当前引擎与 /api/clis，点选后把覆盖值交给调用方，仅影响这一次派发。
 * 返回的 `node` 通过 portal 挂到 body，避免卡片 hover 的 transform 影响 fixed 定位。
 */
export function useEvalEngineMenu() {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const onPickRef = useRef<(choice: EvalEngineChoice) => void>(() => {});
  const popRef = useRef<HTMLDivElement | null>(null);
  const reqRef = useRef(0);

  const close = useCallback(() => {
    if (closeActiveMenu === close) closeActiveMenu = null;
    setAnchor(null);
    setPos(null);
  }, []);

  const load = useCallback(async () => {
    const req = ++reqRef.current;
    setLoadState({ status: "loading" });
    try {
      const [engine, res] = await Promise.all([
        resolveEngineConfig(),
        fetch("/api/clis", { cache: "no-store" }),
      ]);
      if (!res.ok) throw new Error(`clis ${res.status}`);
      const data = (await res.json()) as { clis?: CliRow[] };
      if (req !== reqRef.current) return;
      setLoadState({
        status: "ready",
        currentCliId: engine.cliId || null,
        currentModel: engine.model || null,
        clis: Array.isArray(data.clis) ? data.clis : [],
      });
    } catch {
      if (req === reqRef.current) setLoadState({ status: "error" });
    }
  }, []);

  const toggleAt = useCallback(
    (el: HTMLElement | null, onPick: (choice: EvalEngineChoice) => void) => {
      if (!el) return;
      if (anchor === el) {
        close();
        return;
      }
      closeActiveMenu?.();
      closeActiveMenu = close;
      onPickRef.current = onPick;
      setAnchor(el);
      setPos(null);
      void load();
    },
    [anchor, close, load],
  );

  // 弹出层按视口定位：右缘对齐按钮，放不下就向上翻；加载态高度变化后重新量。
  useLayoutEffect(() => {
    if (!anchor) return;
    const pop = popRef.current;
    if (!pop) return;
    const rect = anchor.getBoundingClientRect();
    const width = pop.offsetWidth;
    const height = pop.offsetHeight;
    let left = rect.right - width;
    left = Math.max(12, Math.min(left, window.innerWidth - width - 12));
    let top = rect.bottom + 8;
    if (top + height > window.innerHeight - 12) top = Math.max(12, rect.top - height - 8);
    setPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
  }, [anchor, loadState]);

  useEffect(() => {
    if (!anchor) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target)) return;
      if (anchor.contains(target)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      close();
      anchor.focus?.();
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && popRef.current?.contains(target)) return;
      close();
    };
    const onResize = () => close();
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [anchor, close]);

  const pick = (choice: EvalEngineChoice) => {
    const fn = onPickRef.current;
    close();
    fn(choice);
  };

  let content: React.ReactNode = null;
  let currentName = "";
  if (loadState.status === "ready") {
    const { current, others } = splitInstalledTools(loadState.clis, loadState.currentCliId);
    currentName =
      (loadState.currentCliId ? current?.name || cliDisplayName(loadState.currentCliId) : "") ||
      t("jobs.evalMenuNoCurrent");
    const currentRow = loadState.currentCliId ? current ?? { id: loadState.currentCliId } : null;

    if (others.length === 0) {
      content = (
        <>
          <div className="mt-2.5 rounded-xl border border-dashed border-border bg-surface/40 px-3 py-4 text-center">
            <p className="text-[12.5px] font-medium text-foreground">{t("jobs.evalMenuEmptyTitle")}</p>
            <p className="mt-1 text-[11px] text-muted">{t("jobs.evalMenuEmptyDesc")}</p>
          </div>
          <div className="mt-2 flex items-center justify-between gap-2">
            <Link href="/config#engine" className="text-[11px] text-brand-text hover:underline">
              {t("jobs.evalMenuGoConfig")}
            </Link>
            <span className="text-[10.5px] text-faint">{t("jobs.evalMenuEmptyFoot", { name: currentName })}</span>
          </div>
        </>
      );
    } else {
      content = (
        <>
          <div className="grid gap-1">
            {currentRow && (
              <button
                type="button"
                role="menuitem"
                onClick={() => pick(null)}
                className="flex w-full items-center gap-2.5 rounded-xl border border-brand/30 bg-brand-soft/60 px-2.5 py-2 text-left transition-colors hover:bg-surface-hover"
              >
                <span className="size-2 shrink-0 rounded-full bg-brand" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-baseline gap-1.5 text-[12.5px] font-medium text-foreground">
                    {currentRow.name || cliDisplayName(currentRow.id)}
                    {currentRow.version && (
                      <span className="font-mono text-[10px] font-normal text-faint">{fmtVersion(currentRow.version)}</span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-[10.5px] text-faint">
                    {loadState.currentModel
                      ? t("jobs.evalMenuKeepModel", { model: loadState.currentModel })
                      : t("jobs.evalMenuKeepModelAuto")}
                  </span>
                </span>
                <span className="shrink-0 rounded-md bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium text-brand-text">
                  {t("jobs.evalMenuBadgeCurrent")}
                </span>
              </button>
            )}
            {others.map((cli) => {
              const selectable = isSelectableTool(cli);
              return (
                <button
                  key={cli.id}
                  type="button"
                  role="menuitem"
                  disabled={!selectable}
                  aria-disabled={!selectable}
                  onClick={selectable ? () => pick({ cliId: cli.id }) : undefined}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-xl border border-transparent px-2.5 py-2 text-left transition-colors",
                    selectable ? "hover:bg-surface-hover" : "cursor-not-allowed opacity-55",
                  )}
                >
                  <span className="size-2 shrink-0 rounded-full bg-border" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-1.5 text-[12.5px] font-medium text-foreground">
                      {cli.name || cliDisplayName(cli.id)}
                      {cli.version && (
                        <span className="font-mono text-[10px] font-normal text-faint">{fmtVersion(cli.version)}</span>
                      )}
                    </span>
                    <span className="mt-0.5 block text-[10.5px] text-faint">
                      {selectable ? t("jobs.evalMenuDefaultModel") : t("jobs.evalMenuUnusableHint")}
                    </span>
                  </span>
                  {!selectable && (
                    <span className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[10px] font-medium text-faint">
                      {t("jobs.evalMenuBadgeUnusable")}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <p className="mt-2.5 border-t border-border pt-2.5 text-[10.5px] leading-relaxed text-faint">
            {t("jobs.evalMenuNote")}
          </p>
          <div className="mt-2 flex items-center justify-between gap-2">
            <Link href="/config#engine" className="text-[11px] text-brand-text hover:underline">
              {t("jobs.evalMenuManage")}
            </Link>
            <span className="text-[10.5px] text-faint">{t("jobs.evalMenuPickHint")}</span>
          </div>
        </>
      );
    }
  } else if (loadState.status === "loading") {
    content = (
      <>
        <div className="mt-2.5 grid gap-1">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex animate-pulse items-center gap-2.5 rounded-xl px-2.5 py-2.5">
              <span className="size-2 shrink-0 rounded-full bg-surface-hover" />
              <span className="h-2.5 w-2/5 rounded bg-surface-hover" />
              <span className="ml-auto h-2.5 w-1/4 rounded bg-surface-hover" />
            </div>
          ))}
        </div>
        <p className="mt-2.5 border-t border-border pt-2.5 text-[10.5px] leading-relaxed text-faint">
          {t("jobs.evalMenuLoading")}
        </p>
      </>
    );
  } else {
    content = (
      <>
        <div
          role="alert"
          className="mt-2.5 flex gap-2 rounded-xl border border-amber-500/45 bg-amber-500/10 px-2.5 py-2.5 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{t("jobs.evalMenuError")}</span>
        </div>
        <div className="mt-2 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => void load()}
            className="text-[11px] text-muted hover:text-foreground"
          >
            {t("jobs.evalMenuRetry")}
          </button>
          <Link href="/config#engine" className="text-[11px] text-brand-text hover:underline">
            {t("jobs.evalMenuGoConfig")}
          </Link>
        </div>
      </>
    );
  }

  const node = anchor
    ? createPortal(
        <div
          ref={popRef}
          className="fixed z-[70] w-[min(348px,calc(100vw-24px))]"
          style={{
            left: pos?.left ?? -9999,
            top: pos?.top ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
        >
          <div
            role="menu"
            aria-label={t("jobs.evalMenuAria")}
            className="rounded-2xl border border-border bg-surface p-3.5 shadow-[0_18px_44px_rgb(0_0_0/0.2)]"
          >
            <div>
              <p className="text-[13px] font-semibold text-foreground">{t("jobs.evalMenuTitle")}</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-faint">
                {loadState.status === "ready" ? (
                  <>
                    {t("jobs.evalMenuSubPrefix")}
                    <strong className="font-medium text-muted">{currentName}</strong>
                  </>
                ) : (
                  t("jobs.evalMenuSubFallback")
                )}
              </p>
            </div>
            {content}
          </div>
        </div>,
        document.body,
      )
    : null;

  return { toggleAt, close, node };
}
