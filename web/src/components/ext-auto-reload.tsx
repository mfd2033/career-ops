"use client";

import { useEffect } from "react";
import { extRequest } from "@/lib/ext-bridge";

const SYNC_KEY = "career-ops:ext-hash";

// 扩展自动同步：面板页加载时比对磁盘扩展指纹与上次同步值，变了就让扩展自己从磁盘重载
// （背景里的 ext-reload，只接受本地面板来源），随后刷新页面让新 content script 重新注入。
// 扩展不存在 / 还是旧版没有 ext-reload 时安静跳过，不影响页面。
export function ExtAutoReload() {
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/ext-hash");
        if (!r.ok) return;
        const j = (await r.json()) as { hash?: string };
        const hash = typeof j?.hash === "string" ? j.hash : "";
        if (!hash) return;
        let synced = "";
        try {
          synced = localStorage.getItem(SYNC_KEY) || "";
        } catch {
          return;
        }
        if (synced === hash) return;
        const ping = await extRequest({ type: "ext-ping" }, 1500).catch(() => null);
        if (cancelled || !ping || ping.ok !== true) return;
        const res = await extRequest({ type: "ext-reload" }, 4000).catch(() => null);
        if (cancelled || !res || res.ok !== true) return;
        try {
          localStorage.setItem(SYNC_KEY, hash);
        } catch {
          /* 存不了就下次再同步 */
        }
        window.setTimeout(() => {
          if (!cancelled) {
            try {
              window.location.reload();
            } catch {
              /* ignore */
            }
          }
        }, 600);
      } catch {
        /* 接口不可用 / 扩展未装：当没这回事 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
