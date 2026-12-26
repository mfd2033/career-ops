"use client";

import { useState } from "react";
import { X, Ban, Clock, MapPin, ChevronDown, SlidersHorizontal, Search, Banknote } from "lucide-react";
import { cn } from "@/lib/cn";
import { ATS_LABEL, ATS_SOURCES, BROWSER_LABEL, BROWSER_SOURCES, ZH_CITY_ANY, cleanChips, type AtsSource, type BrowserSource, type ExploreFilters, type ExploreMode } from "@/lib/explore";
import { CITY_NAMES } from "@/lib/browser-search.mjs";
import { InputClearButton } from "@/components/input-clear-button";
import { useI18n } from "@/lib/i18n/context";

const RECENCY = [
  { label: "24h", days: 1 },
  { label: "3d", days: 3 },
  { label: "7d", days: 7 },
  { label: "14d", days: 14 },
  { label: "30d", days: 30 },
];

const STYLE = `
.co-fb__chip{display:inline-flex;align-items:center;gap:.3rem;border-radius:999px;padding:.2rem .5rem .2rem .6rem;font-size:12.5px;line-height:1.2;border:1px solid transparent}
.co-fb__chip button{display:inline-flex;opacity:.6;transition:opacity .15s}
.co-fb__chip button:hover{opacity:1}
.co-fb__chip.inc{color:hsl(26 78% 42%);background:hsl(26 73% 51% / .11);border-color:hsl(26 73% 51% / .26)}
html.dark .co-fb__chip.inc{color:hsl(26 86% 70%);background:hsl(26 80% 55% / .14);border-color:hsl(26 80% 55% / .28)}
.co-fb__field{display:flex;flex-wrap:wrap;gap:.4rem;align-items:center;min-height:2.6rem;padding:.45rem .55rem;border-radius:.7rem}
.co-fb__field--area{align-items:flex-start}
.co-fb__field input{flex:1;min-width:7rem;background:transparent;border:none;outline:none;font-size:13.5px;color:inherit}
.co-fb__field textarea{flex:1;min-width:7rem;min-height:5.2rem;padding:0;background:transparent;border:none;outline:none;font-size:13.5px;line-height:1.65;color:inherit;resize:vertical}
.co-fb__field input::placeholder,.co-fb__field textarea::placeholder{color:var(--co-faint,hsl(0 0% 60%))}
.co-fb__field select{flex:1;min-width:7rem;background:transparent;border:none;outline:none;font-size:13.5px;color:inherit;color-scheme:light dark}
@media (max-width:639px){.co-fb__chip button{min-width:44px;min-height:44px;justify-content:center}.co-fb__chip{min-height:44px}.co-fb__field{min-height:44px}.co-fb__field input,.co-fb__field select{min-height:32px}}
`;

function KeywordField({
  values,
  tone,
  placeholder,
  onChange,
}: {
  values: string[];
  tone: "inc" | "exc";
  placeholder: string;
  onChange: (v: string[]) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  // Split only on UNAMBIGUOUS item separators (comma / newline / semicolon) — never
  // bare spaces, which are legitimate inside multi-word entries ("AI platform",
  // "New York", "Costa Rica"). A space-only paste stays one chip on purpose (#1147).
  const commit = (text: string) => {
    const parts = text.split(/[,\n;\t\r]+/);
    const next = cleanChips([...values, ...parts]);
    onChange(next);
    setDraft("");
  };
  return (
    <div className={cn("co-fb__field border border-border bg-surface/40 focus-within:border-brand/40 transition-colors")}>
      {values.map((v) => (
        <span key={v} className={cn("co-fb__chip", tone === "inc" ? "inc" : "border-border bg-surface-hover text-muted")}>
          {tone === "exc" && <Ban className="size-3 opacity-70" />}
          {v}
          <button type="button" aria-label={t("explore.filter.remove", { v })} onClick={() => onChange(values.filter((x) => x !== v))}>
            <X className="size-3" />
          </button>
        </span>
      ))}
      <input
        value={draft}
        onChange={(e) => {
          const val = e.target.value;
          if (/[,\n;\t\r]$/.test(val)) commit(val);
          else setDraft(val);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && draft.trim()) {
            e.preventDefault();
            commit(draft);
          } else if (e.key === "Backspace" && !draft && values.length) {
            onChange(values.slice(0, -1));
          }
        }}
        onPaste={(e) => {
          e.preventDefault();
          const text = e.clipboardData.getData("text");
          const merged = draft + text;
          // Only commit to chips when the paste contains item separators.
          // A plain-text paste (e.g. pasting "-EMEA" after typing "Remote")
          // stays in the input field so the user can keep editing.
          if (/[,;\n\t\r]/.test(text)) commit(merged);
          else setDraft(merged);
        }}
        onBlur={() => draft.trim() && commit(draft)}
        placeholder={values.length ? "" : placeholder}
      />
    </div>
  );
}

function Label({ children, hint }: { children: React.ReactNode; hint?: string }) {
  return (
    <div className="mb-1.5 flex items-baseline justify-between">
      <span className="text-[13px] font-medium text-foreground">{children}</span>
      {hint && <span className="text-[11px] text-faint">{hint}</span>}
    </div>
  );
}

export function FilterBuilder({
  filters,
  onChange,
  seededFrom = [],
  mode = "scan",
}: {
  filters: ExploreFilters;
  onChange: (f: ExploreFilters) => void;
  seededFrom?: string[];
  mode?: ExploreMode;
}) {
  const { t } = useI18n();
  const [advanced, setAdvanced] = useState(false);
  const set = (patch: Partial<ExploreFilters>) => onChange({ ...filters, ...patch });
  const toggleAts = (a: AtsSource) => {
    const has = filters.ats.includes(a);
    const next = has ? filters.ats.filter((x) => x !== a) : [...filters.ats, a];
    set({ ats: next.length ? next : filters.ats });
  };
  const toggleBrowserSource = (s: BrowserSource) => {
    const cur = filters.browserSources?.length ? filters.browserSources : [...BROWSER_SOURCES];
    const has = cur.includes(s);
    const next = has ? cur.filter((x) => x !== s) : [...cur, s];
    set({ browserSources: next.length ? next : cur });
  };

  // Browser mode's filter surface is DRASTICALLY simpler than the ATS scan's: a
  // browser hunt just picks a Chinese keyword and which of the three boards to
  // walk. The scan's location/depth/recency controls would be inert here (the
  // listing extractor doesn't filter by them), so they're not shown — an
  // honest surface over live controls.
  if (mode === "browser") {
    return (
      <div className="space-y-4">
        <style>{STYLE}</style>
        <div>
          <Label hint={t("explore.filter.zhQueryHint")}>{t("explore.filter.zhQuery")}</Label>
          {/* relative + pr 留白：容纳内嵌 ×（ADR-0059 决议 1/8） */}
          <div className="co-fb__field relative border border-border bg-surface/40 focus-within:border-brand/40 transition-colors">
            <Search className="size-3.5 shrink-0 text-muted" />
            <input
              value={filters.zhQuery ?? ""}
              onChange={(e) => set({ zhQuery: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              placeholder={t("explore.filter.zhQueryPlaceholder")}
              className="min-w-0 flex-1 bg-transparent pr-6 outline-none"
            />
            <InputClearButton
              show={(filters.zhQuery ?? "").length > 0}
              onClear={() => set({ zhQuery: "" })}
              label={t("explore.filter.clearQuery")}
            />
          </div>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted">
            {t("explore.filter.zhQueryHelperLead")}
            <span className="font-medium text-foreground">{t("explore.filter.zhQueryHelperEmph")}</span>
            {t("explore.filter.zhQueryHelperTail")}
          </p>
        </div>
        <div>
          <Label hint={t("explore.filter.zhDutyHint")}>{t("explore.filter.zhDuty")}</Label>
          <div className="co-fb__field co-fb__field--area relative border border-border bg-surface/40 focus-within:border-brand/40 transition-colors">
            <Search className="size-3.5 shrink-0 text-muted" />
            <textarea
              value={filters.zhDuty ?? ""}
              onChange={(e) => set({ zhDuty: e.target.value })}
              rows={3}
              aria-label={t("explore.filter.zhDuty")}
              placeholder={t("explore.filter.zhDutyPlaceholder")}
              className="min-w-0 flex-1 bg-transparent pr-6 outline-none"
            />
            <InputClearButton
              show={(filters.zhDuty ?? "").length > 0}
              onClear={() => set({ zhDuty: "" })}
              label={t("explore.filter.clearDuty")}
              className="right-2 top-2.5 translate-y-0"
            />
          </div>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted">
            {t("explore.filter.zhDutyHelperLead")}
            <span className="font-medium text-foreground">{t("explore.filter.zhDutyHelperEmph")}</span>
            {t("explore.filter.zhDutyHelperTail")}
          </p>
        </div>
        <div>
          <Label hint={t("explore.filter.zhCityHint")}>{t("explore.filter.zhCity")}</Label>
          <div className="co-fb__field border border-border bg-surface/40 focus-within:border-brand/40 transition-colors">
            <MapPin className="size-3.5 shrink-0 text-muted" />
            {/* 下拉而非自由输入（ADR-0029 决议 6）：两个「没有具体城市」的状态必须可区分——
                「未设置」= 用我的长期偏好，「全国」= 真的不限。自由输入还会引入第三个坏状态：
                一个地图里没有的值会变成城市条件，把一切筛掉（搜索 URL 那边反而退化成全国搜，
                两边说的不是一件事）。所以这里只给已知城市 + 两个哨兵。 */}
            <select
              value={filters.zhCity ?? ""}
              onChange={(e) => set({ zhCity: e.target.value })}
              className="min-w-0 flex-1 bg-transparent outline-none"
            >
              <option value="">
                {filters.zhCityPreference
                  ? t("explore.filter.zhCityPreference", { city: filters.zhCityPreference })
                  : t("explore.filter.zhCityUnset")}
              </option>
              <option value={ZH_CITY_ANY}>{t("explore.filter.zhCityAny")}</option>
              {CITY_NAMES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <Label hint={t("explore.filter.zhSalaryMinHint")}>{t("explore.filter.zhSalaryMin")}</Label>
          <div className="co-fb__field relative border border-border bg-surface/40 focus-within:border-brand/40 transition-colors">
            <Banknote className="size-3.5 shrink-0 text-muted" />
            <input
              type="number"
              min={0}
              step={0.5}
              value={filters.zhSalaryMin ?? ""}
              onChange={(e) => {
                const v = e.target.value.trim();
                const n = v === "" ? undefined : Number(v);
                set({ zhSalaryMin: n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              placeholder={t("explore.filter.zhSalaryMinPlaceholder")}
              // 隐藏原生 spinner（no-number-spin）；pr-6 只留 × 位，与同表单 zhQuery 对齐（修正 ADR-0059 决定 8）
              className="no-number-spin min-w-0 flex-1 bg-transparent pr-6 outline-none"
            />
            <InputClearButton
              show={filters.zhSalaryMin != null}
              onClear={() => set({ zhSalaryMin: undefined })}
              label={t("explore.filter.clearSalaryMin")}
            />
          </div>
        </div>
        <div>
          <Label hint={t("explore.filter.browserSourcesHint")}>{t("explore.filter.browserSources")}</Label>
          <div className="flex flex-wrap gap-1.5">
            {BROWSER_SOURCES.map((s) => {
              const on = filters.browserSources?.length ? filters.browserSources.includes(s) : true;
              return (
                <button
                  key={s}
                  type="button"
                  onClick={() => toggleBrowserSource(s)}
                  aria-pressed={on}
                  className={cn(
                    "rounded-full border px-2.5 py-1 text-xs font-medium transition-colors max-sm:min-h-[44px]",
                    on ? "border-brand/40 bg-brand-soft text-brand" : "border-border text-muted hover:text-foreground",
                  )}
                >
                  {BROWSER_LABEL[s]}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <style>{STYLE}</style>

      <div>
        <Label hint={filters.positive.length === 0 ? t("explore.filter.rolesHint") : undefined}>{t("explore.filter.rolesToFind")}</Label>
        <KeywordField values={filters.positive} tone="inc" placeholder={t("explore.filter.rolesPlaceholder")} onChange={(v) => set({ positive: v })} />
        {seededFrom.length > 0 && filters.positive.length > 0 && (
          <p className="mt-1 text-[11px] text-faint">{t("explore.filter.seededFrom", { sources: seededFrom.join(" + ") })}</p>
        )}
      </div>

      <div>
        <Label>{t("explore.filter.exclude")}</Label>
        <KeywordField values={filters.negative} tone="exc" placeholder={t("explore.filter.excludePlaceholder")} onChange={(v) => set({ negative: v })} />
      </div>

      <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
        <div>
          <Label hint={t("explore.filter.postedHint")}>
            <span className="inline-flex items-center gap-1.5">
              <Clock className="size-3.5 text-muted" /> {t("explore.filter.postedWithin")}
            </span>
          </Label>
          <div className="inline-flex rounded-lg border border-border bg-surface/40 p-0.5">
            {RECENCY.map((r) => (
              <button
                key={r.days}
                type="button"
                onClick={() => set({ sinceDays: r.days })}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors max-sm:min-h-[44px]",
                  filters.sinceDays === r.days ? "bg-brand-soft text-brand" : "text-muted hover:text-foreground",
                )}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <Label hint={filters.ats.length === 0 ? t("explore.filter.sourcesHint") : undefined}>{t("explore.filter.sources")}</Label>
          <div className="flex flex-wrap gap-1.5">
            {ATS_SOURCES.map((a) => {
              const on = filters.ats.includes(a);
              return (
                <button
                  key={a}
                  type="button"
                  onClick={() => toggleAts(a)}
                  className={cn(
                    "rounded-full border px-2.5 py-1 text-xs font-medium transition-colors max-sm:min-h-[44px]",
                    on ? "border-brand/40 bg-brand-soft text-brand" : "border-border text-muted hover:text-foreground",
                  )}
                >
                  {ATS_LABEL[a]}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={() => setAdvanced((v) => !v)}
        className="inline-flex items-center gap-1.5 text-[12px] text-muted hover:text-foreground transition-colors max-sm:min-h-[44px]"
      >
        <SlidersHorizontal className="size-3.5" />
        {t("explore.filter.locationScope")}
        <ChevronDown className={cn("size-3.5 transition-transform", advanced && "rotate-180")} />
      </button>

      {advanced && (
        <div className="space-y-3 rounded-xl border border-border bg-surface/30 p-3">
            <div className="flex items-center gap-1.5 text-[12px] text-muted">
              <MapPin className="size-3.5" /> {t("explore.filter.location")}
            </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <Label hint={t("explore.filter.alwaysIncludeHint")}>{t("explore.filter.alwaysInclude")}</Label>
              <KeywordField values={filters.alwaysAllow} tone="inc" placeholder={t("explore.filter.alwaysIncludePlaceholder")} onChange={(v) => set({ alwaysAllow: v })} />
            </div>
            <div>
              <Label>{t("explore.filter.onlyIn")}</Label>
              <KeywordField values={filters.allow} tone="inc" placeholder={t("explore.filter.onlyInPlaceholder")} onChange={(v) => set({ allow: v })} />
            </div>
            <div>
              <Label>{t("explore.filter.neverIn")}</Label>
              <KeywordField values={filters.block} tone="exc" placeholder={t("explore.filter.neverInPlaceholder")} onChange={(v) => set({ block: v })} />
            </div>
          </div>
          <div>
            <Label hint={t("explore.filter.neverInHardHint")}>{t("explore.filter.neverInHard")}</Label>
            <KeywordField values={filters.blockHard} tone="exc" placeholder={t("explore.filter.neverInHardPlaceholder")} onChange={(v) => set({ blockHard: v })} />
          </div>
          <div>
            <Label hint={t("explore.filter.scanDepthHint", { n: filters.limitPerAts })}>{t("explore.filter.scanDepth")}</Label>
            <input
              type="range"
              min={50}
              max={500}
              step={50}
              value={filters.limitPerAts}
              onChange={(e) => set({ limitPerAts: Number(e.target.value) })}
              className="w-full accent-brand"
            />
          </div>
        </div>
      )}
    </div>
  );
}
