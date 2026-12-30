"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Plus, RefreshCw, SquareTerminal, Trash2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";

// CodeBuddy CLI 多账号面板（配置页「AI 工具」卡片里，CodeBuddy 已安装时显示）。
// 账号 = 「home 目录即账号」：default 用真实 USERPROFILE，其余各用 data/codebuddy-homes/<id>/。
// 接口只返回展示信息（昵称 / uid / 是否已登录），前端不碰 token；登录在终端（/login）里做。

type Account = {
  id: string;
  alias: string;
  isDefault?: boolean;
  hasAuth: boolean;
  nickname?: string;
  uid?: string;
};

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; accounts: Account[]; activeAccountId: string };

type Notice = { tone: "ok" | "bad"; key: string; params?: Record<string, string> };

export function CodebuddyAccountsPanel() {
  const { t } = useI18n();
  const [state, setState] = useState<State>({ status: "loading" });
  const [busy, setBusy] = useState("");
  const [alias, setAlias] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);

  const load = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setState({ status: "loading" });
    try {
      const res = await fetch("/api/codebuddy-accounts", { cache: "no-store" });
      if (!res.ok) throw new Error(`http ${res.status}`);
      const data = (await res.json()) as { accounts?: Account[]; activeAccountId?: string };
      setState({
        status: "ready",
        accounts: Array.isArray(data.accounts) ? data.accounts : [],
        activeAccountId: typeof data.activeAccountId === "string" ? data.activeAccountId : "default",
      });
    } catch {
      setState({ status: "error" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function post(body: Record<string, unknown>): Promise<boolean> {
    try {
      const res = await fetch("/api/codebuddy-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function setActive(id: string) {
    setBusy(`active:${id}`);
    setNotice(null);
    const ok = await post({ action: "setActive", id });
    if (ok) await load({ silent: true });
    else setNotice({ tone: "bad", key: "config.cbAccountsSaveFailed" });
    setBusy("");
  }

  async function add() {
    const name = alias.trim();
    if (!name) return;
    setBusy("add");
    setNotice(null);
    const ok = await post({ action: "add", alias: name });
    if (ok) {
      setAlias("");
      await load({ silent: true });
    } else {
      setNotice({ tone: "bad", key: "config.cbAccountsSaveFailed" });
    }
    setBusy("");
  }

  async function remove(id: string) {
    setBusy(`remove:${id}`);
    setNotice(null);
    const ok = await post({ action: "remove", id });
    if (ok) {
      await load({ silent: true });
      setNotice({ tone: "ok", key: "config.cbAccountsRemoved" });
    } else {
      setNotice({ tone: "bad", key: "config.cbAccountsSaveFailed" });
    }
    setBusy("");
  }

  async function openTui(acc: Account) {
    setBusy(`tui:${acc.id}`);
    setNotice(null);
    try {
      const res = await fetch("/api/clis/open-tui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cliId: "codebuddy", accountId: acc.id }),
      });
      if (res.ok) {
        setNotice({
          tone: "ok",
          key: "config.cbAccountsOpened",
          params: { alias: acc.isDefault ? t("config.cbAccountsDefault") : acc.alias },
        });
      } else {
        setNotice({ tone: "bad", key: "config.cbAccountsOpenFailed" });
      }
    } catch {
      setNotice({ tone: "bad", key: "config.cbAccountsOpenFailed" });
    }
    setBusy("");
  }

  const busyNow = busy !== "";

  return (
    <div className="border-t border-border px-5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-[18px] gap-y-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className="grid size-6 shrink-0 place-items-center rounded-full border border-border bg-surface-hover text-muted"
          >
            <SquareTerminal className="size-3.5" />
          </span>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[13.5px] font-semibold text-foreground">{t("config.cbAccountsTitle")}</span>
            <span className="text-[11.5px] text-faint">· {t("config.cbAccountsTuiHint")}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={state.status === "loading" || busyNow}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
        >
          <RefreshCw className={cn("size-3.5", state.status === "loading" && "animate-spin")} />
          {t("config.cbAccountsRefresh")}
        </button>
      </div>

      {state.status === "loading" && (
        <p className="mt-2 flex items-center gap-1.5 text-[11.5px] text-faint">
          <Loader2 className="size-3.5 animate-spin" /> {t("config.cbAccountsLoading")}
        </p>
      )}

      {state.status === "error" && (
        <p className="mt-2 text-[11.5px] leading-relaxed text-amber-700 dark:text-amber-400">
          {t("config.cbAccountsUnreadable")} ·{" "}
          <button type="button" onClick={() => void load()} className="cursor-pointer font-semibold underline">
            {t("config.cbAccountsRetry")}
          </button>
        </p>
      )}

      {state.status === "ready" && (
        <>
          <div
            role="radiogroup"
            aria-label={t("config.cbAccountsTitle")}
            className="mt-2.5 overflow-hidden rounded-lg border border-border bg-surface"
          >
            {state.accounts.map((acc) => {
              const active = state.activeAccountId === acc.id;
              const name = acc.isDefault ? t("config.cbAccountsDefault") : acc.alias;
              return (
                <div
                  key={acc.id}
                  className={cn(
                    "flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 last:border-b-0",
                    active && "bg-brand-soft",
                  )}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={busyNow}
                    onClick={() => void setActive(acc.id)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <span
                      className={cn(
                        "grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]",
                        active ? "border-brand" : "border-border",
                      )}
                    >
                      {active && <span className="size-2 rounded-full bg-brand" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-semibold text-foreground">{name}</span>
                        {acc.nickname && !acc.isDefault && (
                          <span className="text-[11px] text-faint">· {acc.nickname}</span>
                        )}
                        {active && (
                          <span className="rounded-full border-[1.5px] border-brand bg-surface px-2 py-px text-[10px] font-bold tracking-wider text-brand-text">
                            {t("config.cbAccountsInUse")}
                          </span>
                        )}
                        <span
                          className={cn(
                            "rounded-full border px-2 py-px text-[10px] font-semibold tracking-wider",
                            acc.hasAuth
                              ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-400"
                              : "border-border text-faint",
                          )}
                        >
                          {t(acc.hasAuth ? "config.cbAccountsSignedIn" : "config.cbAccountsNotSignedIn")}
                        </span>
                      </span>
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyNow}
                      onClick={() => void openTui(acc)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface px-2.5 py-1 text-[11.5px] font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busy === `tui:${acc.id}` ? (
                        <Loader2 className="size-3 animate-spin" />
                      ) : (
                        <SquareTerminal className="size-3" />
                      )}
                      {t("config.cbAccountsOpenTui")}
                    </button>
                    {!acc.isDefault && (
                      <button
                        type="button"
                        disabled={busyNow}
                        aria-label={t("config.cbAccountsRemove")}
                        title={t("config.cbAccountsRemove")}
                        onClick={() => void remove(acc.id)}
                        className="grid size-7 cursor-pointer place-items-center rounded-lg border border-transparent text-faint transition-colors hover:border-border hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void add();
                }
              }}
              placeholder={t("config.cbAccountsAddPlaceholder")}
              maxLength={40}
              disabled={busyNow}
              className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 text-[12px] text-foreground outline-none transition-colors placeholder:text-faint hover:border-brand focus-visible:ring-2 focus-visible:ring-brand/40 disabled:opacity-60"
            />
            <button
              type="button"
              disabled={busyNow || !alias.trim()}
              onClick={() => void add()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1 text-[11.5px] font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="size-3.5" /> {t("config.cbAccountsAdd")}
            </button>
          </div>
        </>
      )}

      {notice && (
        <p
          role="status"
          aria-live="polite"
          className={cn(
            "mt-2 text-[11.5px] leading-relaxed",
            notice.tone === "bad" ? "text-amber-700 dark:text-amber-400" : "text-faint",
          )}
        >
          {t(notice.key, notice.params)}
        </p>
      )}
    </div>
  );
}
