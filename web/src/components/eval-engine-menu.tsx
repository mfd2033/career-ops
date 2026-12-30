"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { AlertTriangle, Check } from "lucide-react";
import { useI18n } from "@/lib/i18n/context";
import { resolveEngineConfig } from "@/lib/saved-cli";
import { cliDisplayName } from "@/lib/cli-labels.mjs";
import {
  buildBatchEnginePicks,
  effectiveEngineModel,
  evalMenuRows,
  isSelectableTool,
  modelSelectChoices,
  sanitizeToolOrder,
  splitInstalledTools,
} from "@/lib/eval-engine-menu.mjs";
import {
  buildSingleEnginePick,
  mergeEvalMemory,
  memoryPatchFromPick,
  memoryPatchFromPicks,
  resolveRememberedAccount,
  resolveRememberedModel,
  sanitizeEvalMemory,
} from "@/lib/eval-memory.mjs";
import { distributeCounts, engineSlots } from "@/lib/batch-engines.mjs";
import { readClisCache, writeClisCache } from "@/lib/clis-cache.mjs";
import { cn } from "@/lib/cn";

/** 本次评估临时指定的 AI 工具；null = 沿用配置页「当前使用」的默认路径。
 *  accountId 仅 CodeBuddy 用（多账号：选哪个账号的独立 home；缺省 = 配置页当前账号）。 */
export type EvalEnginePick = { cliId: string; model?: string; accountId?: string };
export type EvalEngineChoice = EvalEnginePick | null;
/** 批量菜单勾选的有序工具列表（至少 1 个；每项自带模型）。 */
export type EvalEnginePicks = EvalEnginePick[];
/** single = 单条评估/重试（单选，点即派发）；evaluate/retry = 批量（可多选+逐工具选模型）。 */
export type EvalMenuKind = "single" | "evaluate" | "retry";

type SinglePickHandler = (choice: EvalEngineChoice) => void;
type BatchPickHandler = (choices: EvalEnginePicks) => void;

type CliRow = {
  id: string;
  name?: string;
  installed?: boolean;
  usable?: boolean;
  version?: string;
  model?: { default?: string; options?: { id: string; label?: string }[] };
};

/** 多账号引擎的账号展示信息（/api/codebuddy-accounts、/api/codearts-accounts、/api/qwenwork-accounts 都不含凭据/token）。 */
type EngineAccount = {
  id: string;
  alias: string;
  isDefault?: boolean;
  hasAuth?: boolean;
  hasCredentials?: boolean;
  nickname?: string;
  akTail?: string;
  userName?: string;
  name?: string;
  username?: string;
};
/** CodeBuddy CLI 的账号。 */
type CbAccount = EngineAccount;
/** CodeArts（码道 CLI）的账号：hasCredentials 表示凭据是否已配置。 */
type CaAccount = EngineAccount;
/** 千问办公（QwenWorkCN）的账号：hasAuth 表示该独立 userData 目录是否已登录。 */
type QwAccount = EngineAccount;

type EvalMemory = {
  cliId?: string;
  models: Record<string, string>;
  codebuddyAccountId?: string;
  codeartsAccountId?: string;
  qwenworkAccountId?: string;
};

type LoadState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "ready";
      currentCliId: string | null;
      currentModel: string | null;
      clis: CliRow[];
      cbAccounts: CbAccount[];
      cbActiveAccountId: string;
      caAccounts: CaAccount[];
      caActiveAccountId: string;
      qwAccounts: QwAccount[];
      qwActiveAccountId: string;
      memory: EvalMemory;
      /** 配置页拖拽设置的评估菜单工具顺序（空 = 默认顺序：当前使用置顶）。 */
      toolOrder: string[];
    };

// 同一时刻只允许一个菜单打开（列表里每张卡各持一个 hook 实例）。
let closeActiveMenu: (() => void) | null = null;

/** 没有配置页缓存时（首次使用 / 缓存过期）才真的检测一次，并写回同一份浏览器缓存。 */
async function fetchClisAndCache(): Promise<CliRow[]> {
  const res = await fetch("/api/clis", { cache: "no-store" });
  if (!res.ok) throw new Error(`clis ${res.status}`);
  const data = (await res.json()) as { clis?: CliRow[] };
  const list = Array.isArray(data.clis) ? data.clis : [];
  writeClisCache(list);
  return list;
}

function fmtVersion(version?: string): string {
  if (!version) return "";
  return /^v/i.test(version) ? version : `v${version}`;
}

/**
 * 评估按钮旁 `▾` 的可选工具菜单。
 *
 * 单条（default）：主按钮保持一键直达（走配置页「当前使用」）；菜单只负责可选切换，
 * 点选后把覆盖值交给调用方，仅影响这一次派发。
 * 批量（"evaluate" / "retry"）：菜单可勾选多个工具，勾选后每个工具下方出现自己的模型
 * 下拉（当前设置默认沿用已保存模型，其他工具默认用各自默认模型）；点底部按钮把有序
 * 工具列表交给调用方，任务由派发方/服务端按顺序轮流平均分配。配置页「当前使用」不变。
 *
 * 返回的 `node` 通过 portal 挂到 body，避免卡片 hover 的 transform 影响 fixed 定位。
 */
export function useEvalEngineMenu(kind?: "single"): {
  toggleAt: (el: HTMLElement | null, onPick: SinglePickHandler) => void;
  close: () => void;
  node: React.ReactNode;
};
export function useEvalEngineMenu(kind: "evaluate" | "retry"): {
  toggleAt: (el: HTMLElement | null, onPick: BatchPickHandler, total: number) => void;
  close: () => void;
  node: React.ReactNode;
};
export function useEvalEngineMenu(kind: EvalMenuKind = "single") {
  const { t } = useI18n();
  const batch = kind !== "single";
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // 菜单打开期间的临时选择（只在本次打开有效）：单选工具 id、批量勾选、逐工具模型 / 账号。
  const [singleTool, setSingleTool] = useState("");
  const [checked, setChecked] = useState<string[]>([]);
  const [models, setModels] = useState<Record<string, string>>({});
  const [accounts, setAccounts] = useState<Record<string, string>>({});
  const [total, setTotal] = useState(0);
  const onPickRef = useRef<SinglePickHandler | BatchPickHandler>(() => {});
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
      // AI 工具列表直接用配置页检测后写入的浏览器缓存（career-ops:clis），
      // 不再每次打开菜单都请求 /api/clis；只有没有可用缓存时才重查一次并写回。
      const cached = readClisCache();
      const [engine, clis, accRes, caAccRes, qwAccRes, cfgRes] = await Promise.all([
        resolveEngineConfig(),
        cached ? Promise.resolve(cached.clis as CliRow[]) : fetchClisAndCache(),
        fetch("/api/codebuddy-accounts", { cache: "no-store" }).catch(() => null),
        fetch("/api/codearts-accounts", { cache: "no-store" }).catch(() => null),
        fetch("/api/qwenwork-accounts", { cache: "no-store" }).catch(() => null),
        fetch("/api/config", { cache: "no-store" }).catch(() => null),
      ]);
      let cbAccounts: CbAccount[] = [];
      let cbActiveAccountId = "default";
      if (accRes?.ok) {
        const acc = (await accRes.json()) as { accounts?: CbAccount[]; activeAccountId?: string };
        if (Array.isArray(acc.accounts)) cbAccounts = acc.accounts;
        if (typeof acc.activeAccountId === "string") cbActiveAccountId = acc.activeAccountId;
      }
      let caAccounts: CaAccount[] = [];
      let caActiveAccountId = "env";
      if (caAccRes?.ok) {
        const acc = (await caAccRes.json()) as { accounts?: CaAccount[]; activeAccountId?: string };
        if (Array.isArray(acc.accounts)) caAccounts = acc.accounts;
        if (typeof acc.activeAccountId === "string") caActiveAccountId = acc.activeAccountId;
      }
      let qwAccounts: QwAccount[] = [];
      let qwActiveAccountId = "default";
      if (qwAccRes?.ok) {
        const acc = (await qwAccRes.json()) as { accounts?: QwAccount[]; activeAccountId?: string };
        if (Array.isArray(acc.accounts)) qwAccounts = acc.accounts;
        if (typeof acc.activeAccountId === "string") qwActiveAccountId = acc.activeAccountId;
      }
      let memory: EvalMemory = { models: {} };
      let toolOrder: string[] = [];
      if (cfgRes?.ok) {
        const cfg = (await cfgRes.json().catch(() => null)) as
          | { evalMemory?: unknown; toolOrder?: unknown }
          | null;
        memory = sanitizeEvalMemory(cfg?.evalMemory) as EvalMemory;
        toolOrder = sanitizeToolOrder(cfg?.toolOrder);
      }
      if (req !== reqRef.current) return;
      setLoadState({
        status: "ready",
        currentCliId: engine.cliId || null,
        currentModel: engine.model || null,
        clis,
        cbAccounts,
        cbActiveAccountId,
        caAccounts,
        caActiveAccountId,
        qwAccounts,
        qwActiveAccountId,
        memory,
        toolOrder,
      });
    } catch {
      if (req === reqRef.current) setLoadState({ status: "error" });
    }
  }, []);

  const toggleAt = useCallback(
    (
      el: HTMLElement | null,
      onPick: SinglePickHandler | BatchPickHandler,
      pickTotal?: number,
    ) => {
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
      setSingleTool("");
      setChecked([]);
      setModels({});
      setAccounts({});
      setTotal(batch ? Math.max(0, Math.trunc(pickTotal ?? 0)) : 0);
      void load();
    },
    [anchor, batch, close, load],
  );

  // 弹出层按视口定位：右缘对齐按钮，放不下就向上翻；加载态/分配预览高度变化后重新量。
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
  }, [anchor, loadState, checked, models, total]);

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
    const fn = onPickRef.current as SinglePickHandler;
    close();
    fn(choice);
  };

  /** 记住本次选择（按工具记模型、多账号引擎另记账号）：写服务端共用记忆并同步本地状态。 */
  const remember = (patch: {
    cliId?: string;
    models?: Record<string, string>;
    codebuddyAccountId?: string;
    codeartsAccountId?: string;
    qwenworkAccountId?: string;
  }) => {
    setLoadState((prev) =>
      prev.status === "ready" ? { ...prev, memory: mergeEvalMemory(prev.memory, patch) as EvalMemory } : prev,
    );
    void fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ evalMemory: patch }),
    }).catch(() => {});
  };

  const toggleTool = (id: string) => {
    setChecked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const setToolModel = (id: string, value: string) => {
    setModels((prev) => ({ ...prev, [id]: value }));
  };

  const setToolAccount = (id: string, value: string) => {
    setAccounts((prev) => ({ ...prev, [id]: value }));
  };

  let content: React.ReactNode = null;
  let currentName = "";
  if (loadState.status === "ready") {
    const { current, others } = splitInstalledTools(loadState.clis, loadState.currentCliId);
    // 配置页拖拽设置的顺序：配了就整表按顺序排（当前设置只打标不置顶）；
    // 没配时 menuRows 与旧行为一致（当前设置置顶，其余按检测顺序）。
    const customOrder = sanitizeToolOrder(loadState.toolOrder).length > 0;
    const menuRows = evalMenuRows(loadState.clis, loadState.currentCliId, loadState.toolOrder);
    currentName =
      (loadState.currentCliId ? current?.name || cliDisplayName(loadState.currentCliId) : "") ||
      t("jobs.evalMenuNoCurrent");
    const accountLabel = (a: CbAccount) => {
      const name = a.isDefault ? t("jobs.evalMenuAccountDefault") : a.alias;
      return a.nickname ? `${name} · ${a.nickname}` : name;
    };
    const codeartsAccountLabel = (a: CaAccount) => {
      const name = a.isDefault ? t("jobs.evalMenuAccountEnv") : a.alias;
      return a.userName ? `${name} · ${a.userName}` : name;
    };
    const qwenworkAccountLabel = (a: QwAccount) => {
      const name = a.isDefault ? t("jobs.evalMenuAccountDefault") : a.alias;
      const who = a.name || a.username || "";
      return who ? `${name} · ${who}` : name;
    };
    const accountsFor = (cliId: string): EngineAccount[] =>
      cliId === "codebuddy"
        ? loadState.cbAccounts
        : cliId === "codearts"
          ? loadState.caAccounts
          : cliId === "qwenwork"
            ? loadState.qwAccounts
            : [];
    const accountLabelFor = (cliId: string, a: EngineAccount) =>
      cliId === "codearts" ? codeartsAccountLabel(a) : cliId === "qwenwork" ? qwenworkAccountLabel(a) : accountLabel(a);
    const activeAccountLabelFor = (cliId: string) => {
      if (cliId === "codebuddy") {
        const a = loadState.cbAccounts.find((x) => x.id === loadState.cbActiveAccountId);
        return a ? accountLabel(a) : t("jobs.evalMenuAccountDefault");
      }
      if (cliId === "codearts") {
        const a = loadState.caAccounts.find((x) => x.id === loadState.caActiveAccountId);
        return a ? codeartsAccountLabel(a) : t("jobs.evalMenuAccountEnv");
      }
      if (cliId === "qwenwork") {
        const a = loadState.qwAccounts.find((x) => x.id === loadState.qwActiveAccountId);
        return a ? qwenworkAccountLabel(a) : t("jobs.evalMenuAccountDefault");
      }
      return "";
    };
    // CodeBuddy：有账号就显示（含默认账号）；CodeArts / 千问办公：至少两个账号才值得显示
    // （默认 + 至少一个新增的）。
    const showAccountPicker = (cliId: string) =>
      cliId === "codebuddy"
        ? loadState.cbAccounts.length > 0
        : cliId === "codearts"
          ? loadState.caAccounts.length > 1
          : cliId === "qwenwork"
            ? loadState.qwAccounts.length > 1
            : false;
    const notReadyLabel = (cliId: string, a: EngineAccount) =>
      cliId === "codearts" ? a.hasCredentials === false : a.hasAuth === false;
    const rememberedModelFor = (cli: CliRow, isCurrent: boolean) =>
      resolveRememberedModel(cli, isCurrent, loadState.currentModel, loadState.memory.models[cli.id]);
    const rememberedAccountFor = (cliId: string) =>
      cliId === "codebuddy"
        ? resolveRememberedAccount(loadState.cbAccounts, loadState.memory.codebuddyAccountId)
        : cliId === "codearts"
          ? resolveRememberedAccount(loadState.caAccounts, loadState.memory.codeartsAccountId)
          : cliId === "qwenwork"
            ? resolveRememberedAccount(loadState.qwAccounts, loadState.memory.qwenworkAccountId)
            : "";

    if (batch) {
      if (others.length === 0) {
        // 没有其他已安装工具可比较/组合：与单选菜单同一空态（主按钮仍走当前设置）。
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
        const split = { current, others };
        // 行顺序决定勾选后的派发与轮流分配顺序：配了自定义顺序用 menuRows，否则沿用默认。
        const rows = customOrder
          ? menuRows
          : [...(current ? [{ cli: current, isCurrent: true }] : []), ...others.map((cli) => ({ cli, isCurrent: false }))];
        // 未手动改动过的工具带出记住的模型 / 账号；改过的以本次选择为准。
        const effectiveModels: Record<string, string> = {};
        const effectiveAccounts: Record<string, string> = {};
        for (const { cli, isCurrent } of rows) {
          effectiveModels[cli.id] = models[cli.id] ?? rememberedModelFor(cli, isCurrent);
          effectiveAccounts[cli.id] = accounts[cli.id] ?? rememberedAccountFor(cli.id);
        }
        const picks = buildBatchEnginePicks(
          split,
          checked,
          effectiveModels,
          loadState.currentModel,
          effectiveAccounts,
          loadState.toolOrder,
        );
        const counts = distributeCounts(total, picks);
        const slots = engineSlots(total, picks);
        const pickedInfo = picks.map((p, idx) => {
          const row = rows.find((r) => r.cli.id === p.cliId);
          const cli = row?.cli ?? null;
          const isCurrent = row?.isCurrent === true;
          return {
            pick: p,
            name: cli?.name || cliDisplayName(p.cliId),
            model: effectiveEngineModel(cli, isCurrent, loadState.currentModel, effectiveModels[p.cliId]),
            count: counts[idx] ?? 0,
            slots: slots[idx] ?? [],
          };
        });
        const apply = () => {
          if (picks.length === 0) return;
          remember(memoryPatchFromPicks(picks));
          const fn = onPickRef.current as BatchPickHandler;
          close();
          fn(picks);
        };
        const sepItems = t("jobs.evalMenuDistSepItems");
        const sepLines = t("jobs.evalMenuDistSepLines");

        content = (
          <>
            <div className="mt-2.5 grid gap-1">
              {rows.map(({ cli, isCurrent }) => {
                const selectable = isSelectableTool(cli);
                const selected = selectable && checked.includes(cli.id);
                const choices = modelSelectChoices(cli, isCurrent, loadState.currentModel);
                const selectValue = effectiveModels[cli.id] ?? "";
                const note = isCurrent
                  ? loadState.currentModel
                    ? t("jobs.evalMenuKeepModel", { model: loadState.currentModel })
                    : t("jobs.evalMenuKeepModelAuto")
                  : selectable
                    ? cli.model?.default
                      ? t("jobs.evalMenuBatchDefaultNote", { model: cli.model.default })
                      : t("jobs.evalMenuDefaultModel")
                    : t("jobs.evalMenuUnusableHint");
                return (
                  <div
                    key={cli.id}
                    className={cn(
                      "rounded-xl border transition-colors",
                      selected ? "border-brand/30 bg-brand/[0.07]" : "border-transparent",
                      !selectable && "opacity-55",
                    )}
                  >
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={selected}
                      disabled={!selectable}
                      aria-disabled={!selectable}
                      onClick={selectable ? () => toggleTool(cli.id) : undefined}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                        selectable ? "hover:bg-surface-hover" : "cursor-not-allowed",
                      )}
                    >
                      <span
                        className={cn(
                          "flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                          selected ? "border-brand bg-brand text-brand-foreground" : "border-border bg-surface",
                        )}
                        aria-hidden="true"
                      >
                        {selected && <Check className="size-3" strokeWidth={3} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-baseline gap-1.5 text-[12.5px] font-medium text-foreground">
                          {cli.name || cliDisplayName(cli.id)}
                          {cli.version && (
                            <span className="font-mono text-[10px] font-normal text-faint">{fmtVersion(cli.version)}</span>
                          )}
                        </span>
                        <span className="mt-0.5 block text-[10.5px] text-faint">{note}</span>
                      </span>
                      {isCurrent ? (
                        <span className="shrink-0 rounded-md bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium text-brand-text">
                          {t("jobs.evalMenuBadgeCurrent")}
                        </span>
                      ) : (
                        !selectable && (
                          <span className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[10px] font-medium text-faint">
                            {t("jobs.evalMenuBadgeUnusable")}
                          </span>
                        )
                      )}
                    </button>
                    {selected && (
                      <div className="flex flex-col gap-1.5 pr-2.5 pb-2.5 pl-9">
                        <div className="flex items-center gap-2">
                          <label
                            htmlFor={`eval-engine-model-${cli.id}`}
                            className="shrink-0 text-[10.5px] text-faint"
                          >
                            {t("jobs.evalMenuModelLabel")}
                          </label>
                          {choices.length > 0 ? (
                            <select
                              id={`eval-engine-model-${cli.id}`}
                              value={selectValue}
                              onChange={(e) => setToolModel(cli.id, e.target.value)}
                              className="h-7 min-w-0 flex-1 cursor-pointer rounded-lg border border-border bg-surface px-2 text-[11px] text-foreground outline-none transition-colors hover:border-brand focus-visible:ring-2 focus-visible:ring-brand/40"
                            >
                              {choices.map((o) => (
                                <option key={o.id || "__default"} value={o.id}>
                                  {o.labelKind === "keep"
                                    ? o.model
                                      ? t("jobs.evalMenuKeepModel", { model: o.model })
                                      : t("jobs.evalMenuKeepModelAuto")
                                    : o.labelKind === "default"
                                      ? t("jobs.evalMenuDefaultOpt", { model: o.model || t("jobs.evalMenuAutoModel") })
                                      : o.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className="text-[10.5px] text-faint">{t("jobs.evalMenuNoModels")}</span>
                          )}
                        </div>
                        {showAccountPicker(cli.id) && (
                          <div className="flex items-center gap-2">
                            <label
                              htmlFor={`eval-engine-account-${cli.id}`}
                              className="shrink-0 text-[10.5px] text-faint"
                            >
                              {t("jobs.evalMenuAccountLabel")}
                            </label>
                            <select
                              id={`eval-engine-account-${cli.id}`}
                              value={effectiveAccounts[cli.id] ?? ""}
                              onChange={(e) => setToolAccount(cli.id, e.target.value)}
                              className="h-7 min-w-0 flex-1 cursor-pointer rounded-lg border border-border bg-surface px-2 text-[11px] text-foreground outline-none transition-colors hover:border-brand focus-visible:ring-2 focus-visible:ring-brand/40"
                            >
                              <option value="">
                                {t("jobs.evalMenuAccountFollow", { name: activeAccountLabelFor(cli.id) })}
                              </option>
                              {accountsFor(cli.id).map((a) => (
                                <option key={a.id} value={a.id}>
                                  {accountLabelFor(cli.id, a)}
                                  {notReadyLabel(cli.id, a)
                                    ? ` · ${t(cli.id === "codearts" ? "jobs.evalMenuAccountNotConfigured" : "jobs.evalMenuAccountNotSignedIn")}`
                                    : ""}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="mt-2.5 border-t border-border pt-2.5 text-[10.5px] leading-relaxed text-faint">
              {t("jobs.evalMenuBatchNote")}
            </p>
            <div className="mt-2.5 border-t border-border pt-2.5" aria-live="polite">
              <div className="flex items-center justify-between gap-2 text-[10.5px] text-faint">
                <strong className="font-medium text-muted">{t("jobs.evalMenuDistTitle")}</strong>
                <span>
                  {pickedInfo.length === 0
                    ? t("jobs.evalMenuDistNone")
                    : pickedInfo.length === 1
                      ? t("jobs.evalMenuDistAllOne", { total })
                      : t("jobs.evalMenuDistEven", { total, n: pickedInfo.length })}
                </span>
              </div>
              {pickedInfo.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {pickedInfo.map((p) => (
                    <span
                      key={p.pick.cliId}
                      title={`${p.name}${p.model ? ` · ${p.model}` : ""}`}
                      className="inline-flex max-w-full items-baseline gap-1 rounded-full bg-surface-hover px-2 py-0.5 text-[11px] whitespace-nowrap text-muted"
                    >
                      <b className="font-medium text-foreground">{p.name}</b>
                      {p.model && <span className="max-w-[120px] truncate font-mono text-[10px] text-faint">{p.model}</span>}
                      <span className="font-semibold tabular-nums text-brand-text">{p.count}</span>
                      <span>{t("jobs.evalMenuDistUnit")}</span>
                    </span>
                  ))}
                </div>
              )}
              {pickedInfo.length > 1 && (
                <p className="mt-1.5 text-[11px] text-muted">
                  {t("jobs.evalMenuDistNote", {
                    lines: pickedInfo
                      .filter((p) => p.slots.length > 0)
                      .map((p) => t("jobs.evalMenuDistSlot", { items: p.slots.join(sepItems), name: p.name }))
                      .join(sepLines),
                  })}
                </p>
              )}
              {pickedInfo.length === 0 && (
                <p className="mt-1.5 text-[11px] text-muted">{t("jobs.evalMenuDistEmpty")}</p>
              )}
            </div>
            <div className="mt-3">
              <button
                type="button"
                onClick={apply}
                disabled={pickedInfo.length === 0}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-brand px-3 py-2 text-xs font-semibold text-brand-foreground transition-colors hover:bg-brand-200 focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {pickedInfo.length === 0
                  ? t("jobs.evalMenuApplyNone")
                  : pickedInfo.length === 1
                    ? t(kind === "retry" ? "jobs.evalMenuApplyOneRetry" : "jobs.evalMenuApplyOneEvaluate", {
                        name: pickedInfo[0].name,
                        total,
                      })
                    : t(kind === "retry" ? "jobs.evalMenuApplyManyRetry" : "jobs.evalMenuApplyManyEvaluate", {
                        n: pickedInfo.length,
                        total,
                      })}
              </button>
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <Link href="/config#engine" className="text-[11px] text-brand-text hover:underline">
                {t("jobs.evalMenuManage")}
              </Link>
              <span className="text-[10.5px] text-faint">
                {t(kind === "retry" ? "jobs.evalMenuBatchPickHintRetry" : "jobs.evalMenuBatchPickHint")}
              </span>
            </div>
          </>
        );
      }
    } else {
      const currentRow = loadState.currentCliId ? current ?? ({ id: loadState.currentCliId } as CliRow) : null;
      // 配了自定义顺序就按顺序排；当前工具不在已安装列表里时（占位行）仍放最前，避免它消失。
      const rows: { cli: CliRow; isCurrent: boolean }[] = customOrder
        ? [
            ...(currentRow && !menuRows.some((row) => row.isCurrent) ? [{ cli: currentRow, isCurrent: true }] : []),
            ...menuRows,
          ]
        : [
            ...(currentRow ? [{ cli: currentRow, isCurrent: true }] : []),
            ...others.map((cli) => ({ cli, isCurrent: false })),
          ];
      if (rows.length === 0) {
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
        const canPickRow = (row: { cli: CliRow; isCurrent: boolean }) =>
          row.isCurrent || isSelectableTool(row.cli);
        const rememberedId =
          loadState.memory.cliId && rows.some((row) => row.cli.id === loadState.memory.cliId && canPickRow(row))
            ? loadState.memory.cliId
            : "";
        const firstSelectableId = rows.find(canPickRow)?.cli.id ?? "";
        const activeToolId = singleTool || rememberedId || firstSelectableId;
        const activeRow = rows.find((row) => row.cli.id === activeToolId) ?? null;
        const selectedCli = activeRow?.cli ?? null;
        const selectedIsCurrent = activeRow?.isCurrent === true;
        const selectedModel = selectedCli
          ? (models[selectedCli.id] ?? rememberedModelFor(selectedCli, selectedIsCurrent))
          : "";
        const selectedAccount = selectedCli
          ? (accounts[selectedCli.id] ?? rememberedAccountFor(selectedCli.id))
          : "";
        const singlePick = selectedCli
          ? buildSingleEnginePick({
              currentCliId: loadState.currentCliId,
              currentModel: loadState.currentModel,
              selectedCliId: selectedCli.id,
              pickedModel: selectedModel,
              accountId: selectedAccount,
            })
          : null;
        const displayModel = selectedCli
          ? selectedModel || (!selectedIsCurrent ? selectedCli.model?.default || "" : "")
          : "";
        const selectedName = selectedCli ? selectedCli.name || cliDisplayName(selectedCli.id) : "";
        const applySingle = () => {
          if (!selectedCli || !(selectedIsCurrent || isSelectableTool(selectedCli))) return;
          remember(
            memoryPatchFromPick({ cliId: selectedCli.id, model: selectedModel, accountId: selectedAccount }),
          );
          const fn = onPickRef.current as SinglePickHandler;
          close();
          fn(singlePick);
        };
        content = (
          <>
            <div className="mt-2.5 grid gap-1">
              {rows.map(({ cli, isCurrent }) => {
                const selectable = isCurrent || isSelectableTool(cli);
                const selected = selectable && cli.id === activeToolId;
                const choices = modelSelectChoices(cli, isCurrent, loadState.currentModel);
                const selectValue = models[cli.id] ?? rememberedModelFor(cli, isCurrent);
                const accountValue = accounts[cli.id] ?? rememberedAccountFor(cli.id);
                const note = isCurrent
                  ? loadState.currentModel
                    ? t("jobs.evalMenuKeepModel", { model: loadState.currentModel })
                    : t("jobs.evalMenuKeepModelAuto")
                  : selectable
                    ? t("jobs.evalMenuDefaultModel")
                    : t("jobs.evalMenuUnusableHint");
                return (
                  <div
                    key={cli.id}
                    className={cn(
                      "rounded-xl border transition-colors",
                      selected ? "border-brand/30 bg-brand/[0.07]" : "border-transparent",
                      !selectable && "opacity-55",
                    )}
                  >
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      disabled={!selectable}
                      aria-disabled={!selectable}
                      onClick={selectable ? () => setSingleTool(cli.id) : undefined}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                        selectable ? "hover:bg-surface-hover" : "cursor-not-allowed",
                      )}
                    >
                      <span
                        className={cn(
                          "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                          selected ? "border-brand" : "border-border bg-surface",
                        )}
                        aria-hidden="true"
                      >
                        {selected && <span className="size-2 rounded-full bg-brand" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-baseline gap-1.5 text-[12.5px] font-medium text-foreground">
                          {cli.name || cliDisplayName(cli.id)}
                          {cli.version && (
                            <span className="font-mono text-[10px] font-normal text-faint">{fmtVersion(cli.version)}</span>
                          )}
                        </span>
                        <span className="mt-0.5 block text-[10.5px] text-faint">{note}</span>
                      </span>
                      {isCurrent && (
                        <span className="shrink-0 rounded-md bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium text-brand-text">
                          {t("jobs.evalMenuBadgeCurrent")}
                        </span>
                      )}
                      {loadState.memory.cliId === cli.id && !isCurrent && (
                        <span className="shrink-0 rounded-md bg-surface-hover px-1.5 py-0.5 text-[10px] font-medium text-muted">
                          {t("jobs.evalMenuRemembered")}
                        </span>
                      )}
                      {!selectable && (
                        <span className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[10px] font-medium text-faint">
                          {t("jobs.evalMenuBadgeUnusable")}
                        </span>
                      )}
                    </button>
                    {selected && (
                      <div className="flex flex-col gap-1.5 pr-2.5 pb-2.5 pl-9">
                        <div className="flex items-center gap-2">
                          <label
                            htmlFor={`eval-single-model-${cli.id}`}
                            className="shrink-0 text-[10.5px] text-faint"
                          >
                            {t("jobs.evalMenuModelLabel")}
                          </label>
                          {choices.length > 0 ? (
                            <select
                              id={`eval-single-model-${cli.id}`}
                              value={selectValue}
                              onChange={(e) => setToolModel(cli.id, e.target.value)}
                              className="h-7 min-w-0 flex-1 cursor-pointer rounded-lg border border-border bg-surface px-2 text-[11px] text-foreground outline-none transition-colors hover:border-brand focus-visible:ring-2 focus-visible:ring-brand/40"
                            >
                              {choices.map((o) => (
                                <option key={o.id || "__default"} value={o.id}>
                                  {o.labelKind === "keep"
                                    ? o.model
                                      ? t("jobs.evalMenuKeepModel", { model: o.model })
                                      : t("jobs.evalMenuKeepModelAuto")
                                    : o.labelKind === "default"
                                      ? t("jobs.evalMenuDefaultOpt", { model: o.model || t("jobs.evalMenuAutoModel") })
                                      : o.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className="text-[10.5px] text-faint">{t("jobs.evalMenuNoModels")}</span>
                          )}
                        </div>
                        {showAccountPicker(cli.id) && (
                          <div className="flex items-center gap-2">
                            <label
                              htmlFor={`eval-single-account-${cli.id}`}
                              className="shrink-0 text-[10.5px] text-faint"
                            >
                              {t("jobs.evalMenuAccountLabel")}
                            </label>
                            <select
                              id={`eval-single-account-${cli.id}`}
                              value={accountValue}
                              onChange={(e) => setToolAccount(cli.id, e.target.value)}
                              className="h-7 min-w-0 flex-1 cursor-pointer rounded-lg border border-border bg-surface px-2 text-[11px] text-foreground outline-none transition-colors hover:border-brand focus-visible:ring-2 focus-visible:ring-brand/40"
                            >
                              <option value="">
                                {t("jobs.evalMenuAccountFollow", { name: activeAccountLabelFor(cli.id) })}
                              </option>
                              {accountsFor(cli.id).map((a) => (
                                <option key={a.id} value={a.id}>
                                  {accountLabelFor(cli.id, a)}
                                  {notReadyLabel(cli.id, a)
                                    ? ` · ${t(cli.id === "codearts" ? "jobs.evalMenuAccountNotConfigured" : "jobs.evalMenuAccountNotSignedIn")}`
                                    : ""}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="mt-2.5 border-t border-border pt-2.5 text-[10.5px] leading-relaxed text-faint">
              {t("jobs.evalMenuSingleNote")}
            </p>
            <div className="mt-3">
              <button
                type="button"
                onClick={applySingle}
                disabled={!selectedCli || !(selectedIsCurrent || isSelectableTool(selectedCli))}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-brand px-3 py-2 text-xs font-semibold text-brand-foreground transition-colors hover:bg-brand-200 focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {selectedCli
                  ? displayModel
                    ? t("jobs.evalMenuApplySingleModel", { name: selectedName, model: displayModel })
                    : t("jobs.evalMenuApplySingle", { name: selectedName })
                  : t("jobs.evalMenuApplyNone")}
              </button>
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <Link href="/config#engine" className="text-[11px] text-brand-text hover:underline">
                {t("jobs.evalMenuManage")}
              </Link>
              <span className="text-[10.5px] text-faint">{t("jobs.evalMenuSinglePickHint")}</span>
            </div>
          </>
        );
      }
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

  const title = batch
    ? t(kind === "retry" ? "jobs.evalMenuBatchRetryTitle" : "jobs.evalMenuBatchTitle")
    : t("jobs.evalMenuTitle");
  const ariaLabel = batch
    ? t(kind === "retry" ? "jobs.evalMenuBatchRetryAria" : "jobs.evalMenuBatchAria")
    : t("jobs.evalMenuAria");

  const node = anchor
    ? createPortal(
        <div
          ref={popRef}
          className={cn("fixed z-[70]", batch ? "w-[min(360px,calc(100vw-24px))]" : "w-[min(348px,calc(100vw-24px))]")}
          style={{
            left: pos?.left ?? -9999,
            top: pos?.top ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
        >
          <div
            role="menu"
            aria-label={ariaLabel}
            className={cn(
              "rounded-2xl border border-border bg-surface p-3.5 shadow-[0_18px_44px_rgb(0_0_0/0.2)]",
              batch && "max-h-[min(82vh,640px)] overflow-y-auto",
            )}
          >
            <div>
              <p className="text-[13px] font-semibold text-foreground">{title}</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-faint">
                {loadState.status === "ready" ? (
                  batch ? (
                    <>
                      {t("jobs.evalMenuBatchSub")}
                      <strong className="font-medium text-muted">{t("jobs.evalMenuBatchSubStrong")}</strong>
                    </>
                  ) : (
                    <>
                      {t("jobs.evalMenuSubPrefix")}
                      <strong className="font-medium text-muted">{currentName}</strong>
                    </>
                  )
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
