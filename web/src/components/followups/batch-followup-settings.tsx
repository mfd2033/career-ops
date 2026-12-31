"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Loader2, Save } from "lucide-react";
import { BATCH_INTERVAL_OPTIONS, BATCH_FOLLOWUP_DEFAULTS, normalizeBatchConfig } from "@/lib/followup-batch.mjs";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n/context";

// 「批量自动跟进」设置（配置页 → 跟进节奏 卡片下方）：每条间隔与单批上限，
// 存 config/profile.yml → followup_batch。批量预演窗只展示当前值 + 「配置」链接，
// 需要改的配置都收在这里（与 CadenceSettings 同一套卡片样式与保存口径）。

type BatchConfig = { intervalMinSeconds: number; intervalMaxSeconds: number; maxPerBatch: number };

const DEFAULT_CONFIG: BatchConfig = { ...BATCH_FOLLOWUP_DEFAULTS };

export function BatchFollowupSettings() {
  const { t } = useI18n();
  const [config, setConfig] = useState<BatchConfig | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(false);
    fetch("/api/followups/batch-config")
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then((d: { config?: unknown }) => setConfig(normalizeBatchConfig(d?.config)))
      .catch(() => setLoadError(true));
  }, []);
  useEffect(load, [load]);

  const save = async () => {
    if (!config) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/followups/batch-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string; config?: BatchConfig };
      if (!res.ok) {
        setError(typeof j.error === "string" ? j.error : t("followups.batch.saveError"));
      } else {
        if (j.config) setConfig(normalizeBatchConfig(j.config));
        setSaved(true);
        setTimeout(() => setSaved(false), 2000);
      }
    } catch {
      setError(t("followups.batch.saveError"));
    }
    setSaving(false);
  };

  const intervalValue = config ? `${config.intervalMinSeconds}-${config.intervalMaxSeconds}` : "";
  const hasOption = BATCH_INTERVAL_OPTIONS.some(([min, max]) => `${min}-${max}` === intervalValue);

  return (
    <div className="mt-4 rounded-xl border border-border bg-surface p-4">
      <div className="mb-2 text-[11px] font-bold tracking-wide text-faint">{t("followups.batch.settingsTitle")}</div>
      {loadError ? (
        <div className="text-sm text-muted">
          <p className="text-red-500">{t("followups.batch.loadError")}</p>
          <button
            type="button"
            onClick={load}
            className="mt-2 rounded-md border border-border bg-surface px-3 py-1.5 text-xs font-medium transition-colors hover:bg-surface-hover"
          >
            {t("followups.retry")}
          </button>
        </div>
      ) : config === null ? (
        <div className="flex items-center gap-2 text-sm text-muted">
          <Loader2 className="size-4 animate-spin" /> {t("followups.loading")}
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between gap-4 border-t border-border py-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-foreground">{t("followups.batch.fieldInterval")}</div>
              <div className="mt-px text-xs text-faint">{t("followups.batch.fieldIntervalHint")}</div>
            </div>
            <select
              value={hasOption ? intervalValue : `${BATCH_FOLLOWUP_DEFAULTS.intervalMinSeconds}-${BATCH_FOLLOWUP_DEFAULTS.intervalMaxSeconds}`}
              onChange={(e) => {
                const [min, max] = e.target.value.split("-").map(Number);
                setConfig((c) => (c ? { ...c, intervalMinSeconds: min, intervalMaxSeconds: max } : c));
              }}
              aria-label={t("followups.batch.fieldInterval")}
              className="flex-none rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm text-foreground outline-none transition-colors focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40"
            >
              {BATCH_INTERVAL_OPTIONS.map(([min, max], i) => (
                <option key={`${min}-${max}`} value={`${min}-${max}`}>
                  {t("followups.batch.intervalOption", { min, max })}
                  {i === 0 ? t("followups.batch.recommended") : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center justify-between gap-4 border-t border-border py-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-foreground">{t("followups.batch.fieldLimit")}</div>
              <div className="mt-px text-xs text-faint">{t("followups.batch.fieldLimitHint")}</div>
            </div>
            <span className="inline-flex flex-none items-baseline gap-1">
              <input
                type="number"
                min={1}
                max={200}
                step={1}
                value={config.maxPerBatch}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
                  setConfig((c) => (c ? { ...c, maxPerBatch: Number.isFinite(n) ? n : 0 } : c));
                }}
                aria-label={t("followups.batch.fieldLimit")}
                className="no-number-spin w-24 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-right text-sm tabular-nums text-foreground outline-none transition-colors focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40"
              />
              <i className="not-italic text-xs text-muted">{t("followups.batch.unitItems")}</i>
            </span>
          </div>
          {error && <p className="mt-2 text-xs text-red-500">{error}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className={cn(
                "inline-flex items-center gap-2 rounded-[10px] bg-brand px-4 py-2 text-[13px] font-semibold text-brand-foreground transition-colors hover:bg-brand-200",
                "disabled:pointer-events-none disabled:opacity-60",
              )}
            >
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : saved ? <Check className="size-3.5" /> : <Save className="size-3.5" />}
              {saved ? t("followups.saved") : t("config.saveButton")}
            </button>
            <span className="font-mono text-[11px] text-faint">{t("config.persistProfile")}</span>
          </div>
        </>
      )}
    </div>
  );
}
