"use client";

import { useEffect, useMemo } from "react";
import { X } from "lucide-react";
import qrcode from "qrcode-generator";
import { chatQrContentForUrl } from "@/lib/followup-chat.mjs";
import type { CadenceEntry } from "@/lib/followups";
import { useI18n } from "@/lib/i18n/context";

// 前程无忧聊天只在手机 App 上：💬 入口在这里弹二维码，微信扫一扫打开该职位再聊。
// 二维码内容用 51job 官方「来 App 与 HR 沟通」同款深链（app.51job.com + qiancheng://），
// 不能直接编码职位网页链接——微信/51job App 的扫一扫都不认普通链接，会报「二维码错误」。
// 二维码在浏览器本地生成（qrcode-generator），不把职位链接发给任何第三方。
export function QrChatDialog({ entry, onClose }: { entry: CadenceEntry; onClose: () => void }) {
  const { t } = useI18n();
  const url = entry.postingUrl ?? "";
  const qrContent = useMemo(() => (url ? chatQrContentForUrl(url) : ""), [url]);
  const qrSrc = useMemo(() => {
    if (!qrContent) return "";
    try {
      const qr = qrcode(0, "M");
      qr.addData(qrContent);
      qr.make();
      // SVG 走 data URL：矢量缩放到 196px 仍然边缘锐利，模块宽度均匀，比 GIF 放大利于扫码。
      const svg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    } catch {
      return "";
    }
  }, [qrContent]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("followups.chatQrTitle")}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-[420px] max-w-full rounded-2xl border border-border bg-surface p-5 shadow-xl">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="font-display text-lg">{t("followups.chatQrTitle")}</h2>
            <p className="mt-0.5 text-xs text-faint">
              {t("followups.dialogSubtitle", { company: entry.company, role: entry.role, num: entry.num })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("followups.chatQrClose")}
            className="rounded p-1 text-faint transition hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        {/* 白底固定：深色主题下二维码也要保持白底黑块才能扫得出来 */}
        <div className="mx-auto mt-4 grid size-[232px] place-items-center rounded-xl border border-border bg-white p-4">
          {qrSrc ? (
            <img
              src={qrSrc}
              alt={t("followups.chatQrAlt")}
              width={196}
              height={196}
              className="block size-[196px]"
            />
          ) : (
            <span className="text-xs text-faint">{t("followups.chatQrUnavailable")}</span>
          )}
        </div>

        <p className="mt-3 text-center text-sm leading-relaxed text-muted">{t("followups.chatQrHint")}</p>
        {url && <p className="mt-1.5 break-all text-center font-mono text-[11px] text-faint">{url}</p>}

        <div className="mt-4 flex justify-center">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border px-5 py-1.5 text-sm text-muted transition-colors hover:text-foreground"
          >
            {t("followups.chatQrClose")}
          </button>
        </div>
      </div>
    </div>
  );
}
