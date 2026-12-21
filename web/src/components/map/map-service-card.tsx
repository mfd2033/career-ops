"use client";

// map-service-card.tsx — 配置页「地图服务」密钥卡（ADR-0105）。
// 三把 Key 分开存：JS API Key、安全密钥只用于浏览器加载底图；Web 服务 Key 只在服务端用，
// 接口永远不把明文回给浏览器。已配置的字段留空保存 = 保持原值。

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { fieldCls } from "@/components/ui/field-styles";

type KeysView = {
  configured: boolean;
  missing: string[];
  missingLabels: string[];
  masked: { jsKey: string; securityCode: string; webKey: string };
  sources: { jsKey: string; securityCode: string; webKey: string };
};

const FIELDS = [
  { key: "jsKey", label: "JS API Key", desc: "Web 端（JS API）Key，用于加载高德底图", placeholder: "例如 a1b2c3…" },
  { key: "securityCode", label: "安全密钥", desc: "与 JS API Key 配套的安全密钥（securityJsCode）", placeholder: "例如 8f7e6d…" },
  { key: "webKey", label: "Web 服务 Key", desc: "仅服务端使用，用于 POI 搜索与驾车路径规划", placeholder: "例如 Web 服务 Key" },
] as const;

type FieldKey = (typeof FIELDS)[number]["key"];

export function MapServiceCard() {
  const [view, setView] = useState<KeysView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState<Record<FieldKey, string>>({ jsKey: "", securityCode: "", webKey: "" });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const say = useCallback((text: string, ok = true) => {
    setNote({ ok, text });
    if (noteTimer.current) clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), 4200);
  }, []);
  useEffect(() => () => { if (noteTimer.current) clearTimeout(noteTimer.current); }, []);

  useEffect(() => {
    fetch("/api/map/keys", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((v: KeysView) => setView(v))
      .catch(() => setLoadFailed(true));
  }, []);

  async function save() {
    if (saving) return;
    const patch: Record<string, string> = {};
    for (const f of FIELDS) if (draft[f.key].trim()) patch[f.key] = draft[f.key].trim();
    if (Object.keys(patch).length === 0) {
      say("没有填写新的 Key；已配置的字段留空会保持原值", false);
      return;
    }
    setSaving(true);
    try {
      const r = await fetch("/api/map/keys", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!r.ok) throw new Error(String(r.status));
      const v = (await r.json()) as KeysView;
      setView(v);
      setDraft({ jsKey: "", securityCode: "", webKey: "" });
      say(v.configured ? "已保存，地图服务三把 Key 已配齐" : `已保存；还缺 ${v.missingLabels.join("、")}`);
    } catch {
      say("保存失败，请检查本机文件权限后重试", false);
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    if (testing) return;
    setTesting(true);
    try {
      const r = await fetch("/api/map/keys", { method: "POST" });
      const v = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; infocode?: string } | null;
      if (r.ok && v?.ok) say("连接成功：Web 服务 Key 可用");
      else say(`连接失败：${v?.error || `HTTP ${r.status}`}${v?.infocode ? `（${v.infocode}）` : ""}`, false);
    } catch {
      say("连接测试失败，请检查网络后重试", false);
    } finally {
      setTesting(false);
    }
  }

  if (loadFailed) {
    return (
      <div className="mt-4 rounded-xl border border-border bg-surface/50 p-4 text-sm text-muted">
        地图服务配置读取失败，刷新配置页后重试。
      </div>
    );
  }
  if (!view) {
    return (
      <div className="mt-4 flex items-center gap-2 rounded-xl border border-border bg-surface/50 p-4 text-sm text-muted">
        <Loader2 className="size-4 animate-spin" /> 正在读取地图服务配置…
      </div>
    );
  }

  return (
    <section className="mt-4 overflow-hidden rounded-xl border border-border bg-surface" aria-label="地图服务">
      <header className="flex flex-wrap items-center justify-between gap-2 px-[18px] pb-3 pt-3.5">
        <div>
          <h3 className="font-display text-[17px] font-medium leading-tight text-landing">地图服务</h3>
          <p className="mt-1 text-xs leading-relaxed text-faint">
            地图页的底图、公司 POI 匹配与驾车时长都依赖高德；配置保存在本机，不会进入 git。
          </p>
        </div>
        <span
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold",
            view.configured ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
          )}
        >
          {view.configured ? (
            <>
              <Check className="size-3.5" /> 已配置
            </>
          ) : (
            `还缺 ${view.missingLabels.join("、")}`
          )}
        </span>
      </header>

      <div className="grid gap-3 border-t border-border px-[18px] py-4 sm:grid-cols-3">
        {FIELDS.map((f) => {
          const masked = view.masked[f.key];
          const src = view.sources[f.key];
          return (
            <label key={f.key} className="block">
              <span className="flex items-baseline justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">{f.label}</span>
                <span className={cn("text-[11px]", masked ? "text-emerald-700 dark:text-emerald-400" : "text-faint")}>
                  {masked ? `已配置（${src === "env" ? "环境变量" : "本机"}）· ${masked}` : "未配置"}
                </span>
              </span>
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={draft[f.key]}
                onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                placeholder={masked ? "留空保持当前值" : f.placeholder}
                aria-label={f.label}
                className={cn(
                  "mt-1.5 w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-faint",
                  fieldCls,
                )}
              />
              <span className="mt-1 block text-[11px] leading-relaxed text-faint">{f.desc}</span>
            </label>
          );
        })}
      </div>

      <footer className="flex flex-wrap items-center gap-2 border-t border-border px-[18px] py-3">
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-semibold text-brand-foreground transition-colors hover:bg-brand-200 disabled:opacity-55"
        >
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          保存地图服务 Key
        </button>
        <button
          type="button"
          onClick={() => void test()}
          disabled={testing || !view.masked.webKey}
          title={!view.masked.webKey ? "先填写并保存 Web 服务 Key" : undefined}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover disabled:opacity-55"
        >
          {testing && <Loader2 className="size-3.5 animate-spin" />}
          测试连接
        </button>
        <span className="ml-auto text-[11px] text-faint">
          支持环境变量 {`AMAP_JS_KEY / AMAP_SECURITY_CODE / AMAP_WEB_KEY`} 兜底
        </span>
        {note && (
          <span
            role="status"
            className={cn(
              "w-full text-xs font-medium",
              note.ok ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400",
            )}
          >
            {note.text}
          </span>
        )}
      </footer>
    </section>
  );
}
