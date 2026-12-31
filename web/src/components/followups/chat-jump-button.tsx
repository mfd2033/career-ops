"use client";

import { useEffect, useState } from "react";
import { Loader2, MessageCircle } from "lucide-react";
import { cn } from "@/lib/cn";
import { extRequest } from "@/lib/ext-bridge";
import { chatJumpForUrl } from "@/lib/followup-chat.mjs";
import type { CadenceEntry } from "@/lib/followups";
import { useI18n } from "@/lib/i18n/context";
import { QrChatDialog } from "@/components/followups/qr-chat-dialog";

// 「聊天跳转」（💬）入口：今日待跟进卡片与跟进页行操作共用。
// 目的：先去平台看一眼 HR 有没有回过消息，避免已经聊过却忘了记录跟进。
// 只把用户带到该职位的聊天窗口——不填字、不发送、不改状态、不写跟进记录。
//   BOSS / 猎聘 / 智联：经扩展打开职位页并点「立即沟通 / 继续沟通」进入聊天窗口；
//   前程无忧：网页端没有聊天，弹二维码用微信扫一扫打开 App 里的职位；
//   扩展不在或自动进入失败：退化为直接打开职位页，提示用户自己点「继续沟通」。
//
// 两处页面共用一套行为，只是形态不同（原型 2026-12-30 确认）：
//   icon  今日卡片操作组：与相邻五个图标按钮同 32px、同 hover 变色；
//   row   跟进页表格行操作：14px 图标，与相邻行内按钮同尺寸。

const EXT_PING_TIMEOUT_MS = 1500;
const CHAT_OPEN_TIMEOUT_MS = 30_000;
const TOAST_MS = 4000;

/** 从检查结果打开聊天时带上去的行上下文：聊天页据此显示「未跟进」并回传确认标记。 */
export type ChatCheckMark = { num: number; company: string; reasonKey: string };

export function ChatJumpButton({
  entry,
  variant = "icon",
  onNotify,
  checkMark,
}: {
  entry: CadenceEntry;
  /** icon = 首页待跟进卡片；row = 跟进页表格行内操作 */
  variant?: "icon" | "row";
  /** 有它时把提示交给调用方显示（弹窗里自身 z-index 在遮罩下面，看不见） */
  onNotify?: (text: string) => void;
  /** 只有从「不支持 / 失败」行点进聊天时传：允许在聊天窗口里直接标记未跟进 / 已回复 */
  checkMark?: ChatCheckMark;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [toast, setToast] = useState<{ text: string; seq: number } | null>(null);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  // 入口只在四家招聘平台出现；没有职位链接或其它来源（ATS / 官网 / 拉勾…）整枚不渲染。
  const site = chatJumpForUrl(entry.postingUrl);
  if (!site) return null;

  const showToast = (text: string) => {
    if (onNotify) {
      onNotify(text);
      return;
    }
    setToast((prev) => ({ text, seq: (prev?.seq ?? 0) + 1 }));
  };

  const open = async () => {
    const url = entry.postingUrl;
    if (!url || busy) return;
    if (site.mode === "qr") {
      setQrOpen(true);
      return;
    }
    setBusy(true);
    try {
      // 先探一下扩展在不在（1.5 秒）：不在就别等 30 秒超时，直接开职位页。
      const ping = await extRequest({ type: "ext-ping" }, EXT_PING_TIMEOUT_MS);
      if (ping.ok !== true) {
        window.open(url, "_blank", "noopener");
        showToast(t("followups.chatFallback"));
        return;
      }
      const followup = checkMark
        ? { num: checkMark.num, company: checkMark.company, reasonKey: checkMark.reasonKey, url }
        : undefined;
      const res = await extRequest({ type: "followup-chat-open", url, followup }, CHAT_OPEN_TIMEOUT_MS);
      if (res.ok === true && res.status === "opened") {
        showToast(t("followups.chatOpened", { site: t(`delivery.platform.${site.id}`) }));
        return;
      }
      // 扩展已经打开了职位页（带回 tabId）就不再开第二个；没开出来才兜底。
      if (typeof res.tabId !== "number") window.open(url, "_blank", "noopener");
      showToast(t("followups.chatFallback"));
    } catch {
      window.open(url, "_blank", "noopener");
      showToast(t("followups.chatFallback"));
    } finally {
      setBusy(false);
    }
  };

  const label = site.mode === "qr" ? t("followups.chatActionQr") : t("followups.chatAction");

  return (
    <>
      <button
        type="button"
        onClick={open}
        disabled={busy}
        title={label}
        aria-label={label}
        className={cn(
          "inline-flex shrink-0 items-center justify-center transition-colors hover:bg-brand-soft hover:text-brand",
          variant === "icon"
            ? "size-8 rounded-lg text-faint max-sm:min-h-[44px] max-sm:min-w-[44px]"
            : "rounded-md p-1 text-faint",
        )}
      >
        {busy ? (
          <Loader2 className={cn("animate-spin", variant === "icon" ? "size-4" : "size-3.5")} />
        ) : (
          <MessageCircle className={variant === "icon" ? "size-4" : "size-3.5"} />
        )}
      </button>
      {qrOpen && <QrChatDialog entry={entry} onClose={() => setQrOpen(false)} />}
      {toast && (
        <div className="fixed inset-x-0 bottom-6 z-40 flex justify-center px-4">
          <div
            role="status"
            className="inline-flex items-center gap-3 rounded-full border border-border bg-surface px-4 py-2 text-sm shadow-lg"
          >
            <span className="text-muted">{toast.text}</span>
          </div>
        </div>
      )}
    </>
  );
}
