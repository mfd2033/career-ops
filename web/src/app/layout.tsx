import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { inter, instrumentSerif, instrumentSerifItalic } from "@/lib/fonts";
import { AppShell } from "@/components/app-shell";
import { ExtNavBridge } from "@/components/ext-nav-bridge";
import { ExtAutoReload } from "@/components/ext-auto-reload";
import { LangProvider } from "@/lib/i18n/context";
import "./globals.css";

export const metadata: Metadata = {
  title: "career-ops — official web experience",
  description: "The official, local-first web experience for career-ops.",
  // Home-screen / standalone (iOS): let our theme-color flow up to the status bar
  // + Dynamic Island; safe-area insets handle the layout.
  appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: "career-ops" },
};

export const viewport: Viewport = {
  // viewport-fit=cover → env(safe-area-inset-*) become non-zero so the header can
  // sit flush under the notch / Dynamic Island.
  viewportFit: "cover",
  // Default (corrected to the real theme before paint by THEME_SCRIPT, then kept
  // in sync by the theme toggle). Dark flows seamlessly into the black island.
  themeColor: "#0a0a0a",
};

// Before paint: set the theme class AND tint the browser chrome (theme-color) to
// match — so Safari's status bar / URL bar unify with the header instead of a
// jarring light seam. Matches --bg (light #f7f6f3 / dark #0a0a0a).
const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem('career-ops:theme');var d=t==='dark'||(!t&&window.matchMedia('(prefers-color-scheme: dark)').matches);if(d)document.documentElement.classList.add('dark');var m=document.querySelector('meta[name="theme-color"]');if(!m){m=document.createElement('meta');m.setAttribute('name','theme-color');document.head.appendChild(m);}m.setAttribute('content',d?'#0a0a0a':'#f7f6f3');}catch(e){document.documentElement.classList.add('dark');}})();`;

// Before paint: resolve the display language (explicit selection -> default ->
// browser locale -> en) so the first frame and <html lang> are correct with no
// flash. Stored on window for the client LangProvider to pick up synchronously.
const LANG_SCRIPT = `(function(){try{var c=localStorage.getItem('career-ops:lang');var d=localStorage.getItem('career-ops:default-lang');var zh=(navigator.language||'').toLowerCase().indexOf('zh')===0;var l=c||d||(zh?'zh':'en');if(l!=='en'&&l!=='zh'){l=zh?'zh':'en';}window.__CO_LANG__=l;document.documentElement.lang=l;}catch(e){window.__CO_LANG__='en';document.documentElement.lang='en';}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${inter.variable} ${instrumentSerif.variable} ${instrumentSerifItalic.variable}`}
    >
      {/* suppressHydrationWarning：IDE 内置浏览器（CodeArts 预览等）会在 React
          接管前给 <body> 注入自己的类名（如 `ide-dark`），与 SSR 输出的
          className 不一致；这是外部注入，不是应用分支，抑制这一处属性比对，
          避免每条路由都刷一条无意义的 hydration 报错。 */}
      <body className="font-sans antialiased" suppressHydrationWarning>
        <Script id="career-ops-theme" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <Script id="career-ops-lang" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: LANG_SCRIPT }} />
        <LangProvider>
          {/* 扩展点击徽章 → web 端前端路由跳转（不刷新），挂全局见 ADR-0055 修订。 */}
            <ExtNavBridge />
            <ExtAutoReload />
          <AppShell>{children}</AppShell>
        </LangProvider>
      </body>
    </html>
  );
}
