"use client";

import { useCallback, useEffect, useState } from "react";
import { AppWindow, Loader2, RefreshCw, Save, Trash2, Users } from "lucide-react";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";

// 千问办公（QwenWorkCN）多账号面板（配置页「AI 工具」卡片里，千问办公已安装时显示）。
//
// 千问办公 2.9.4 起只允许默认 userData 目录（%APPDATA%\QwenWorkCN），不再支持
// --user-data-dir 多开；所以「账号」= 登录态快照：
//   · 默认账号（id "default"）：直接读本机默认目录，跟随千问办公当前登录，不可移除；
//   · 保存的账号（id "qw-N"）：把默认目录当前登录态复制到 data/qwenwork-homes/<id>/，
//     同一用户名重复保存会覆盖原快照。
// 列表里切换「使用中」账号即可决定之后评估用哪个账号（不需要同时运行多个窗口）。
// 页面只读取展示信息（昵称 / 用户名 / 是否已登录 / 是否过期），接口不返回任何 token。
type Account = {
  id: string;
  alias: string;
  isDefault?: boolean;
  hasAuth: boolean;
  expired?: boolean;
  name?: string;
  username?: string;
  createdAt?: string;
};

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; accounts: Account[]; activeAccountId: string };

type Notice = { tone: "ok" | "bad"; key: string; params?: Record<string, string> };

export function QwenworkAccountsPanel({ onAccountChanged }: { onAccountChanged?: () => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<State>({ status: "loading" });
  const [busy, setBusy] = useState("");
  const [alias, setAlias] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);

  const load = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setState({ status: "loading" });
    try {
      const res = await fetch("/api/qwenwork-accounts", { cache: "no-store" });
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

  async function post(
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
    try {
      const res = await fetch("/api/qwenwork-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      let data: Record<string, unknown> = {};
      try {
        data = (await res.json()) as Record<string, unknown>;
      } catch {
        data = {};
      }
      return { ok: res.ok, status: res.status, data };
    } catch {
      return { ok: false, status: 0, data: {} };
    }
  }

  function accountName(acc: Account): string {
    return acc.isDefault ? t("config.qwAccountsDefault") : acc.alias;
  }

  function accountSub(acc: Account): string {
    const name = acc.name || "";
    const username = acc.username && acc.username !== name ? acc.username : "";
    return [name, username].filter(Boolean).join(" · ");
  }

  async function setActive(acc: Account) {
    if (busy) return;
    setBusy(`active:${acc.id}`);
    setNotice(null);
    const res = await post({ action: "setActive", id: acc.id });
    if (res.ok) {
      await load({ silent: true });
      setNotice({ tone: "ok", key: "config.qwAccountsSwitched", params: { alias: accountName(acc) } });
      onAccountChanged?.();
    } else {
      setNotice({ tone: "bad", key: "config.qwAccountsSaveFailed" });
    }
    setBusy("");
  }

  async function remove(acc: Account) {
    if (busy || acc.isDefault) return;
    setBusy(`remove:${acc.id}`);
    setNotice(null);
    const res = await post({ action: "remove", id: acc.id });
    if (res.ok) {
      await load({ silent: true });
      setNotice({ tone: "ok", key: "config.qwAccountsRemoved", params: { alias: accountName(acc) } });
      onAccountChanged?.();
    } else {
      setNotice({ tone: "bad", key: "config.qwAccountsSaveFailed" });
    }
    setBusy("");
  }

  // 千问办公只接受默认 userData 目录，这里只负责拉起/聚焦官方单实例窗口；
  // 登录目标账号后，用下方「保存当前登录为账号」把登录态存成快照。
  async function openApp() {
    if (busy) return;
    setBusy("open");
    setNotice(null);
    const activeId = state.status === "ready" ? state.activeAccountId : "default";
    const res = await post({ action: "open", id: activeId });
    if (res.ok) {
      setNotice({ tone: "ok", key: "config.qwAccountsOpened" });
    } else {
      setNotice({ tone: "bad", key: "config.qwAccountsOpenFailed" });
    }
    setBusy("");
  }

  async function saveCurrentLogin() {
    if (busy) return;
    setBusy("add");
    setNotice(null);
    const res = await post({ action: "add", alias: alias.trim() });
    if (res.ok) {
      const updated = res.data.updated === true;
      const saved =
        res.data.account && typeof res.data.account === "object"
          ? (res.data.account as { alias?: string })
          : null;
      const savedAlias = typeof saved?.alias === "string" && saved.alias ? saved.alias : alias.trim();
      setAlias("");
      await load({ silent: true });
      setNotice({
        tone: "ok",
        key: updated ? "config.qwAccountsUpdated" : "config.qwAccountsAdded",
        params: { alias: savedAlias || t("config.qwAccountsDefault") },
      });
    } else if (res.data.error === "current-login-missing") {
      setNotice({ tone: "bad", key: "config.qwAccountsNoLogin" });
    } else {
      setNotice({ tone: "bad", key: "config.qwAccountsSaveFailed" });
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
            <Users className="size-3.5" />
          </span>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[13.5px] font-semibold text-foreground">{t("config.qwAccountsTitle")}</span>
            <span className="text-[11.5px] text-faint">· {t("config.qwAccountsHint")}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void openApp()}
            disabled={busyNow}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
          >
            {busy === "open" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <AppWindow className="size-3.5" />
            )}
            {t("config.qwAccountsOpenApp")}
          </button>
          <button
            type="button"
            onClick={() => void load()}
            disabled={state.status === "loading" || busyNow}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
          >
            <RefreshCw className={cn("size-3.5", state.status === "loading" && "animate-spin")} />
            {t("config.qwAccountsRefresh")}
          </button>
        </div>
      </div>

      {state.status === "loading" && (
        <p className="mt-2 flex items-center gap-1.5 text-[11.5px] text-faint">
          <Loader2 className="size-3.5 animate-spin" /> {t("config.qwAccountsLoading")}
        </p>
      )}

      {state.status === "error" && (
        <p className="mt-2 text-[11.5px] leading-relaxed text-amber-700 dark:text-amber-400">
          {t("config.qwAccountsUnreadable")} ·{" "}
          <button type="button" onClick={() => void load()} className="cursor-pointer font-semibold underline">
            {t("config.qwAccountsRetry")}
          </button>
        </p>
      )}

      {state.status === "ready" && (
        <>
          <div
            role="radiogroup"
            aria-label={t("config.qwAccountsTitle")}
            className="mt-2.5 overflow-hidden rounded-lg border border-border bg-surface"
          >
            {state.accounts.map((acc) => {
              const active = state.activeAccountId === acc.id;
              const name = accountName(acc);
              const sub = accountSub(acc);
              const expired = acc.hasAuth && acc.expired === true;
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
                    onClick={() => void setActive(acc)}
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
                        {active && (
                          <span className="rounded-full border-[1.5px] border-brand bg-surface px-2 py-px text-[10px] font-bold tracking-wider text-brand-text">
                            {t("config.qwAccountsInUse")}
                          </span>
                        )}
                        <span
                          className={cn(
                            "rounded-full border px-2 py-px text-[10px] font-semibold tracking-wider",
                            acc.hasAuth && !expired
                              ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-400"
                              : expired
                                ? "border-amber-500/45 text-amber-700 dark:text-amber-400"
                                : "border-border text-faint",
                          )}
                        >
                          {t(
                            !acc.hasAuth
                              ? "config.qwAccountsNotSignedIn"
                              : expired
                                ? "config.qwAccountsExpired"
                                : "config.qwAccountsSignedIn",
                          )}
                        </span>
                      </span>
                      {sub && <span className="mt-0.5 block text-[11px] text-faint">{sub}</span>}
                    </span>
                  </button>
                  {!acc.isDefault && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busyNow}
                        aria-label={`${t("config.qwAccountsRemove")} ${name}`}
                        title={t("config.qwAccountsRemove")}
                        onClick={() => void remove(acc)}
                        className="grid size-7 cursor-pointer place-items-center rounded-lg border border-transparent text-faint transition-colors hover:border-border hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busy === `remove:${acc.id}` ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="size-3.5" />
                        )}
                      </button>
                    </div>
                  )}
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
                  void saveCurrentLogin();
                }
              }}
              placeholder={t("config.qwAccountsAddPlaceholder")}
              maxLength={40}
              disabled={busyNow}
              className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 text-[12px] text-foreground outline-none transition-colors placeholder:text-faint hover:border-brand focus-visible:ring-2 focus-visible:ring-brand/40 disabled:opacity-60"
            />
            <button
              type="button"
              disabled={busyNow}
              onClick={() => void saveCurrentLogin()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-brand/55 bg-brand px-3 py-1 text-[11.5px] font-semibold text-brand-foreground transition-colors hover:bg-brand-200 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy === "add" ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
              {t("config.qwAccountsAdd")}
            </button>
          </div>

          <p className="mt-2 text-[11px] leading-relaxed text-faint">{t("config.qwAccountsFoot")}</p>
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
