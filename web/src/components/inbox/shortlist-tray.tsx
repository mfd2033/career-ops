"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronDown, Coins, Settings, Sparkles, X } from "lucide-react";
import { CompanyLogo } from "@/components/company-logo";
import { CostHint } from "@/components/cost/cost-hint";
import { useEvalEngineMenu, type EvalEngineChoice, type EvalEnginePick } from "@/components/eval-engine-menu";
import { EngineSplitBox } from "@/components/engine-split-box";
import { useI18n } from "@/lib/i18n/context";
import { cn } from "@/lib/cn";
import { openableUrl } from "@/lib/inbox-url.mjs";

// `url` is the normalized dedup key (identity). `href`, when present, is the RAW
// posting URL the title links to; entries saved before the link existed have no
// href and fall back to the key itself (https-upgraded — close enough to open).
export type ShortItem = { url: string; company: string; role: string; href?: string };

function fmtTokens(t: number): string {
  if (t >= 1_000_000) return `${(t / 1_000_000).toFixed(1)}M`;
  if (t >= 1_000) return `${Math.round(t / 1_000)}k`;
  return `${t}`;
}

// The persistent shortlist tray — bottom-sheet on mobile (thumb-zone), floating card
// on desktop. "Score shortlist" is the ONLY token spend in the whole inbox: cost is
// shown BEFORE the click and gated behind an explicit confirm (never spend by surprise).
export function ShortlistTray({
  items,
  estimate,
  hasCli,
  onRemove,
  onClear,
  onScore,
}: {
  items: ShortItem[];
  estimate: { tokens?: number; usd?: number };
  hasCli: boolean;
  onRemove: (url: string) => void;
  onClear: () => void;
  onScore: (choice: EvalEngineChoice | EvalEnginePick[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [pendingChoice, setPendingChoice] = useState<EvalEngineChoice | EvalEnginePick[]>(null);
  const { t } = useI18n();
  const evalMenu = useEvalEngineMenu("evaluate");
  if (items.length === 0) return null;

  const n = items.length;
  const costText = estimate.tokens
    ? `≈ ${fmtTokens(estimate.tokens)} ${t("inbox.tokens")}${estimate.usd != null ? ` · ≈ $${estimate.usd.toFixed(2)}` : ""}`
    : t("inbox.usesTokens");

  return (
    <div className="fixed inset-x-0 bottom-0 z-30 sm:bottom-4">
      <div className="mx-auto max-w-3xl sm:px-6">
        <div className="border-t border-border bg-surface shadow-lg shadow-black/10 sm:rounded-2xl sm:border">
          {/* expandable saved-items list */}
          {open && (
            <ul className="max-h-64 divide-y divide-border overflow-y-auto px-3 py-1">
              {items.map((it) => {
                const link = openableUrl(it.href ?? it.url);
                return (
                  <li key={it.url} className="flex items-center gap-2.5 py-2">
                    <CompanyLogo name={it.company} size={18} />
                    {link ? (
                      <a
                        href={link}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={t("inbox.openPosting")}
                        className="group min-w-0 flex-1 truncate text-sm transition-colors hover:text-brand"
                      >
                        <span className="font-medium">{it.company}</span> <span className="text-muted">· {it.role}</span>
                      </a>
                    ) : (
                      <span className="min-w-0 flex-1 truncate text-sm">
                        <span className="font-medium">{it.company}</span> <span className="text-muted">· {it.role}</span>
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => onRemove(it.url)}
                      aria-label={`Remove ${it.company}`}
                      className="inline-flex items-center justify-center rounded-md p-1 text-faint transition-colors hover:text-foreground max-sm:min-h-[44px] max-sm:min-w-[44px]"
                    >
                      <X className="size-4" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {/* the persistent bar */}
          <div className="flex items-center gap-3 px-3 py-2.5 sm:px-4">
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 text-sm font-medium max-sm:min-h-[44px]"
            >
              <ChevronDown className={cn("size-4 text-muted transition-transform", open && "rotate-180")} />
              {t("inbox.shortlist")} <span className="tabular-nums text-brand-text">({n})</span>
            </button>

            {open && (
              <button type="button" onClick={onClear} className="text-xs text-faint transition-colors hover:text-foreground max-sm:min-h-[44px]">
                {t("inbox.clear")}
              </button>
            )}

            <div className="ml-auto flex items-center gap-2">
              {!confirming ? (
                <span className="inline-flex items-stretch">
                  <button
                    type="button"
                    onClick={() => {
                      setPendingChoice(null);
                      setConfirming(true);
                    }}
                    className="inline-flex items-center gap-2 rounded-l-full bg-brand px-4 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 max-sm:min-h-[44px]"
                  >
                    <Sparkles className="size-4" />
                    <span>{t("inbox.scoreN", { n })}</span>
                    <span className="hidden text-xs font-normal text-brand-foreground/80 sm:inline">· {costText}</span>
                  </button>
                  <button
                    type="button"
                    onClick={(e) =>
                      evalMenu.toggleAt(
                        e.currentTarget,
                        (choice) => {
                          setPendingChoice(choice);
                          setConfirming(true);
                        },
                        n,
                      )
                    }
                    title={t("jobs.evalMenuToggle")}
                    aria-label={t("jobs.evalMenuToggle")}
                    aria-haspopup="menu"
                    className="inline-flex items-center justify-center rounded-r-full border-l border-black/15 bg-brand px-1.5 text-brand-foreground transition-colors hover:bg-brand-200 max-sm:min-h-[44px]"
                  >
                    <ChevronDown className="size-4" />
                  </button>
                </span>
              ) : (
                <ConfirmScore
                  n={n}
                  costText={costText}
                  hasCli={hasCli}
                  engines={Array.isArray(pendingChoice) ? pendingChoice : []}
                  onCancel={() => {
                    setConfirming(false);
                    setPendingChoice(null);
                  }}
                  onConfirm={() => {
                    const choice = pendingChoice;
                    setConfirming(false);
                    setPendingChoice(null);
                    onScore(choice);
                  }}
                />
              )}
            </div>
          </div>

          {/* cost line — always visible on mobile (where it doesn't fit in the button) */}
          <div className="flex items-center gap-2 border-t border-border/60 px-3 py-1.5 text-[11px] text-muted sm:hidden">
            <CostHint className="text-faint" />
            <span>{costText} — {t("inbox.onlySpends")}</span>
          </div>
        </div>
      </div>
      {evalMenu.node}
    </div>
  );
}

function ConfirmScore({
  n,
  costText,
  hasCli,
  engines,
  onCancel,
  onConfirm,
}: {
  n: number;
  costText: string;
  hasCli: boolean;
  engines: EvalEnginePick[];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  if (!hasCli) {
    return (
      <div className="flex items-center gap-2 text-xs">
        <span className="text-muted">{t("inbox.noAi")}</span>
        <Link href="/config" className="inline-flex items-center gap-1 rounded-full border border-brand/40 bg-brand-soft px-3 py-1.5 font-medium text-brand max-sm:min-h-[44px]">
          <Settings className="size-3.5" /> {t("inbox.setup")}
        </Link>
        <button type="button" onClick={onCancel} className="text-faint hover:text-foreground max-sm:min-h-[44px]">
          {t("inbox.cancel")}
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        <span className="hidden items-center gap-1 text-[11px] text-muted sm:inline-flex">
          <Coins className="size-3.5 text-brand" /> {costText}
        </span>
        <button
          type="button"
          onClick={onConfirm}
          className="inline-flex items-center gap-1.5 rounded-full bg-brand px-4 py-2 text-sm font-medium text-brand-foreground transition-colors hover:bg-brand-200 max-sm:min-h-[44px]"
        >
          {t("inbox.scoreNow", { n })}
        </button>
        <button type="button" onClick={onCancel} className="rounded-full px-2 py-2 text-xs text-faint transition-colors hover:text-foreground max-sm:min-h-[44px]">
          {t("inbox.cancel")}
        </button>
      </div>
      {engines.length > 0 && <EngineSplitBox engines={engines} totalItems={n} />}
    </div>
  );
}
