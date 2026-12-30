"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Plus, RefreshCw, Trash2, Upload } from "lucide-react";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";
import { MAX_CODEARTS_CSV_CHARS, akTailOf, parseCodeartsCredentialsCsv } from "@/lib/codearts-credentials-csv.mjs";

// CodeArts（码道 CLI）多账号面板（配置页「AI 工具」卡片里，CodeArts 已安装时显示）。
//
// 账号来源两种：
//   • 「本机环境变量」（id "env"）：进程里的 CODEARTS_CLI_AK/SK，不可移除；
//   • 上传华为云 credentials.csv 新增（别名可空，默认取 CSV 的 User Name）。
// 凭据只存服务端 data/codearts-accounts.json（gitignored），接口只回 AK 尾号/是否已配置；
// 前端拿到的 CSV 文本只在内存里用于预览与提交，提交后立即清掉。

type Account = {
  id: string;
  alias: string;
  isDefault?: boolean;
  hasCredentials: boolean;
  akTail?: string;
  userName?: string;
  createdAt?: string;
};

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; accounts: Account[]; activeAccountId: string };

type Notice = { tone: "ok" | "bad"; key: string; params?: Record<string, string> };

type Pending = { fileName: string; csv: string; userName: string; akTail: string };

/** 服务端返回的错误码 → 文案键。 */
function addErrorKey(error: string): string {
  if (error === "duplicate") return "config.caAccountsCsvDuplicate";
  return "config.caAccountsCsvInvalid";
}

export function CodeartsAccountsPanel({ onAccountChanged }: { onAccountChanged?: () => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<State>({ status: "loading" });
  const [busy, setBusy] = useState("");
  const [alias, setAlias] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setState({ status: "loading" });
    try {
      const res = await fetch("/api/codearts-accounts", { cache: "no-store" });
      if (!res.ok) throw new Error(`http ${res.status}`);
      const data = (await res.json()) as { accounts?: Account[]; activeAccountId?: string };
      setState({
        status: "ready",
        accounts: Array.isArray(data.accounts) ? data.accounts : [],
        activeAccountId: typeof data.activeAccountId === "string" ? data.activeAccountId : "env",
      });
    } catch {
      setState({ status: "error" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function post(body: Record<string, unknown>): Promise<{ ok: boolean; data: Record<string, unknown> }> {
    try {
      const res = await fetch("/api/codearts-accounts", {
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
      return { ok: res.ok, data };
    } catch {
      return { ok: false, data: {} };
    }
  }

  function accountName(acc: Account): string {
    return acc.isDefault ? t("config.caAccountsDefault") : acc.alias;
  }

  function accountSub(acc: Account): string {
    const tail = acc.akTail ? `AK …${acc.akTail}` : "";
    return [acc.userName || "", tail].filter(Boolean).join(" · ");
  }

  async function setActive(acc: Account) {
    if (busy) return;
    setBusy(`active:${acc.id}`);
    setNotice(null);
    const res = await post({ action: "setActive", id: acc.id });
    if (res.ok) {
      await load({ silent: true });
      setNotice({ tone: "ok", key: "config.caAccountsSwitched", params: { alias: accountName(acc) } });
      onAccountChanged?.();
    } else {
      setNotice({ tone: "bad", key: "config.caAccountsSaveFailed" });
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
      setNotice({ tone: "ok", key: "config.caAccountsRemoved", params: { alias: accountName(acc) } });
      onAccountChanged?.();
    } else {
      setNotice({ tone: "bad", key: "config.caAccountsSaveFailed" });
    }
    setBusy("");
  }

  async function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setNotice(null);
    if (file.size > MAX_CODEARTS_CSV_CHARS * 4) {
      setPending(null);
      setNotice({ tone: "bad", key: "config.caAccountsFileTooLarge" });
      return;
    }
    let text = "";
    try {
      text = await file.text();
    } catch {
      setPending(null);
      setNotice({ tone: "bad", key: "config.caAccountsFileUnreadable" });
      return;
    }
    if (text.length > MAX_CODEARTS_CSV_CHARS) {
      setPending(null);
      setNotice({ tone: "bad", key: "config.caAccountsFileTooLarge" });
      return;
    }
    const parsed = parseCodeartsCredentialsCsv(text);
    if (!parsed.ok) {
      setPending(null);
      setNotice({ tone: "bad", key: "config.caAccountsCsvInvalid" });
      return;
    }
    setPending({
      fileName: file.name || "credentials.csv",
      csv: text,
      userName: parsed.userName,
      akTail: akTailOf(parsed.ak),
    });
  }

  async function add() {
    if (!pending || busy) return;
    setBusy("add");
    setNotice(null);
    const res = await post({ action: "add", csv: pending.csv, alias: alias.trim() });
    if (res.ok) {
      const added = res.data.account && typeof res.data.account === "object"
        ? (res.data.account as { alias?: string })
        : null;
      const addedAlias = typeof added?.alias === "string" && added.alias ? added.alias : alias.trim() || pending.userName;
      setPending(null);
      setAlias("");
      await load({ silent: true });
      setNotice({ tone: "ok", key: "config.caAccountsAdded", params: { alias: addedAlias } });
      onAccountChanged?.();
    } else {
      const err = typeof res.data.error === "string" ? res.data.error : "";
      const dupAlias = typeof res.data.alias === "string" ? res.data.alias : "";
      setNotice({ tone: "bad", key: addErrorKey(err), params: { alias: dupAlias } });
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
            <Upload className="size-3.5" />
          </span>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[13.5px] font-semibold text-foreground">{t("config.caAccountsTitle")}</span>
            <span className="text-[11.5px] text-faint">· {t("config.caAccountsHint")}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={state.status === "loading" || busyNow}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
        >
          <RefreshCw className={cn("size-3.5", state.status === "loading" && "animate-spin")} />
          {t("config.caAccountsRefresh")}
        </button>
      </div>

      {state.status === "loading" && (
        <p className="mt-2 flex items-center gap-1.5 text-[11.5px] text-faint">
          <Loader2 className="size-3.5 animate-spin" /> {t("config.caAccountsLoading")}
        </p>
      )}

      {state.status === "error" && (
        <p className="mt-2 text-[11.5px] leading-relaxed text-amber-700 dark:text-amber-400">
          {t("config.caAccountsUnreadable")} ·{" "}
          <button type="button" onClick={() => void load()} className="cursor-pointer font-semibold underline">
            {t("config.caAccountsRetry")}
          </button>
        </p>
      )}

      {state.status === "ready" && (
        <>
          <div
            role="radiogroup"
            aria-label={t("config.caAccountsTitle")}
            className="mt-2.5 overflow-hidden rounded-lg border border-border bg-surface"
          >
            {state.accounts.map((acc) => {
              const active = state.activeAccountId === acc.id;
              const name = accountName(acc);
              const sub = accountSub(acc);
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
                            {t("config.caAccountsInUse")}
                          </span>
                        )}
                        <span
                          className={cn(
                            "rounded-full border px-2 py-px text-[10px] font-semibold tracking-wider",
                            acc.hasCredentials
                              ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-400"
                              : "border-border text-faint",
                          )}
                        >
                          {t(acc.hasCredentials ? "config.caAccountsConfigured" : "config.caAccountsNotConfigured")}
                        </span>
                      </span>
                      {sub && <span className="mt-0.5 block text-[11px] text-faint">{sub}</span>}
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!acc.isDefault && (
                      <button
                        type="button"
                        disabled={busyNow}
                        aria-label={`${t("config.caAccountsRemove")} ${name}`}
                        title={t("config.caAccountsRemove")}
                        onClick={() => void remove(acc)}
                        className="grid size-7 cursor-pointer place-items-center rounded-lg border border-transparent text-faint transition-colors hover:border-border hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busy === `remove:${acc.id}` ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="size-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => void pickFile(e)}
            />
            <button
              type="button"
              disabled={busyNow}
              onClick={() => fileRef.current?.click()}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface px-2.5 text-[11.5px] font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Upload className="size-3.5" /> {t("config.caAccountsPickFile")}
            </button>
            <input
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void add();
                }
              }}
              placeholder={t("config.caAccountsAliasPlaceholder")}
              maxLength={40}
              disabled={busyNow}
              className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 text-[12px] text-foreground outline-none transition-colors placeholder:text-faint hover:border-brand focus-visible:ring-2 focus-visible:ring-brand/40 disabled:opacity-60"
            />
            <button
              type="button"
              disabled={busyNow || !pending}
              onClick={() => void add()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-brand/55 bg-brand px-3 py-1 text-[11.5px] font-semibold text-brand-foreground transition-colors hover:bg-brand-200 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy === "add" ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
              {t("config.caAccountsAdd")}
            </button>
          </div>

          {pending && (
            <p className="mt-2 flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted" aria-live="polite">
              <span>{t("config.caAccountsParsed")}</span>
              <span className="rounded-full border border-border bg-surface px-2 py-px font-mono text-[10.5px]">
                {pending.fileName}
              </span>
              {pending.userName && (
                <span className="rounded-full border border-border bg-surface px-2 py-px text-[11px]">
                  User Name：{pending.userName}
                </span>
              )}
              <span className="rounded-full border border-border bg-surface px-2 py-px font-mono text-[10.5px]">
                AK …{pending.akTail}
              </span>
              <span className="rounded-full border border-emerald-500/40 bg-surface px-2 py-px text-[11px] text-emerald-700 dark:text-emerald-400">
                {t("config.caAccountsSkLoaded")}
              </span>
            </p>
          )}

          <p className="mt-2 text-[11px] leading-relaxed text-faint">{t("config.caAccountsFoot")}</p>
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
