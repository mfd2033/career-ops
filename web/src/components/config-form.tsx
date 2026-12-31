"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Save,
  Info,
  Loader2,
  ExternalLink,
  FolderOpen,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  Sparkles,
  GripVertical,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { CadenceSettings } from "@/components/followups/cadence-settings";
import { BatchFollowupSettings } from "@/components/followups/batch-followup-settings";
import { JdRulesSettings } from "@/components/jd-rules-settings";
import { MarketModeSettings } from "@/components/market-mode-settings";
import { KeyVaultCard } from "@/components/key-vault-card";
import { MapServiceCard } from "@/components/map/map-service-card";
import { SkillsPanel } from "@/components/skills-panel";
import { AboutPanel } from "@/components/about-panel";
import { JobTargetSettings } from "@/components/job-target-settings";
import { SalaryTargetSettings } from "@/components/salary-target-settings";
import { persistModel, pushServerConfig, readSavedCliId, readSavedModel, readServerEngineConfig, mirrorServerEngine, readSavedUnknownEmployer, persistUnknownEmployer, readServerUnknownEmployer, mirrorUnknownEmployer, pickDefaultInstalled, readSavedCliDirs, readSavedToolOrder, type UnknownEmployerPolicy } from "@/lib/saved-cli";
import { reorderToolIds, sortToolsByOrder } from "@/lib/eval-engine-menu.mjs";
import { preferServerEngine } from "@/lib/model-ownership.mjs";
import { readSavedConcurrencyPool, persistConcurrencyPool, CONCURRENCY_POOL_DEFAULT } from "@/lib/saved-cli";
import { resolveModelPicker } from "@/lib/model-picker.mjs";
import { reconcileEnginePick } from "@/lib/model-ownership.mjs";
import {
  readApplyBehavior,
  persistApplyBehavior,
  APPLY_BEHAVIOR_DEFAULT,
  type ApplyBehavior,
} from "@/lib/apply-behavior";
import {
  readScanSources,
  persistScanSources,
  cleanScanSources,
  SCAN_SOURCES,
  SCAN_SOURCE_DEFAULT,
  type ScanSource,
} from "@/lib/scan-mode";
import { readScanMax, persistScanMax, SCAN_MAX_DEFAULT } from "@/lib/scan-max.mjs";
import { writeConfigSnapshot } from "@/lib/config-store.mjs";
import { readClisCache, writeClisCache } from "@/lib/clis-cache.mjs";
import { hasCliAccount, hasCliTui } from "@/lib/cli-account-shared.mjs";
import { CodebuddyAccountsPanel } from "@/components/codebuddy-accounts";
import { CodeartsAccountsPanel } from "@/components/codearts-accounts";
import { QwenworkAccountsPanel } from "@/components/qwenwork-accounts";
import { useI18n } from "@/lib/i18n/context";

type ModelOption = { id: string; label: string };
type ModelMeta = { flag: string; default: string; options: ModelOption[] };

/** 浏览器扫描四站采集上限的站点 key（与 scan-max.mjs 白名单一致）。 */
type BrowserSourceId = "zhipin" | "liepin" | "zhaopin" | "51job";

type Cli = {
  id: string;
  name: string;
  run: string;
  url: string;
  installed: boolean;
  path: string | null;
  /** ADR-0028: installed ≠ usable（headless `--version` 探针），见 clis.ts。 */
  usable?: boolean;
  /** ADR-0053 决议 10：探测到的二进制自报的版本。 */
  version?: string;
  /** ADR-0097：命中路径是否来自用户指定的目录（custom = 真用上了他填的那份）。 */
  pathSource?: "custom" | "auto";
  model: ModelMeta;
};

type Mode = "cli" | "key" | "manual";

/** 引擎账号行的页面态（服务端只回身份，不回凭据）。 */
type CliAccountState = {
  cliId: string;
  status: "loading" | "ready" | "failed" | "unsupported";
  loggedIn?: boolean;
  name?: string | null;
  method?: string | null;
  code?: string;
};

/** /api/quick-config 库视图里 Loomy 引擎需要的字段（只有打码串，无明文凭据）。 */
type LoomyVaultKey = {
  id: string;
  name: string;
  provider: string;
  model: string;
  baseUrl: string;
  masked: string;
  accountLabel?: string;
  source?: string;
};
type LoomyVaultView = {
  configured: boolean;
  activeId: string | null;
  keys: LoomyVaultKey[];
  loomyLocal?: { loggedIn: boolean; name?: string; maskedPhone?: string };
};

/** `POST /api/clis/verify` 的回执（ADR-0097）：只存在于本页，不落库。 */
type DirCheck = {
  status: "testing" | "done";
  ok?: boolean;
  code?: string;
  bin?: string;
  path?: string;
  version?: string;
};

// 密钥束的 provider 预设已随密钥库卡迁入 key-vault-card.tsx（ADR-0083）：
// provider 不再是页面级全局单选，而是一把密钥自己的属性。

// 每个 AI 工具并发上限的可选项（原型：纯数值选择 → <select> 下拉，1–8）。
const CONCURRENCY_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8];

const STORAGE_KEY = "career-ops:config";
// ADR-0083：快评字段（密钥束）的真相源在服务端密钥库 data/quick-eval.json，
// 旧的快评 localStorage 镜像已退役——密钥库卡直接读写 /api/quick-config。

// 页内目录导航的六个区段：id 用于 IntersectionObserver 锚点与高亮。分组顺序即保存档位
// 顺序（统一保存 → 卡片内保存 → 只读），档位仅靠顺序表达——与已验收原型一致，侧栏不加标记。
const SECTIONS = [
  { id: "engine", labelKey: "config.navEngine" },
  { id: "scan", labelKey: "config.navScan" },
  { id: "ui", labelKey: "config.navUi" },
  { id: "target", labelKey: "config.navTarget" },
  { id: "followup", labelKey: "config.navFollowup" },
  { id: "skills", labelKey: "config.navSkills" },
  { id: "about", labelKey: "config.navAbout" },
] as const;

// 只有这三区（●）的草稿改动会进入底部悬浮保存条的 pending 计数；▣ 卡片内保存项各自落库，
// — 只读区无改动。默认显示语言虽排在界面区，但 setDefaultLang 即时生效、不经 save()，故不计入。
const UNIFIED_IDS = ["engine", "scan", "ui"];

export function ConfigForm() {
  const { t, lang, setLang, defaultLang, setDefaultLang } = useI18n();
  const [mode, setMode] = useState<Mode>("cli");
  const [clis, setClis] = useState<Cli[] | null>(null);
  const [cliId, setCliId] = useState<string>("");
  // The model currently being edited in the dropdown (may be unsaved).
  const [model, setModel] = useState<string>("");
  // The model that is actually persisted and in effect — the "current model"
  // readout reads THIS, not the in-flight dropdown value, so it stays on the
  // last-saved model until the user clicks Save.
  const [savedModel, setSavedModel] = useState<string>("");
  // The CLI the current model pick was saved under. Distinct from cliId so the
  // saved model is only dropped when the user explicitly switches CLI — never
  // when the freshly-fetched options just don't list it. "" (legacy configs)
  // means "unknown → belongs to the current CLI".
  const [modelCliId, setModelCliId] = useState<string>("");
  const [logos, setLogos] = useState(true);
  const [applyBehavior, setApplyBehavior] = useState<ApplyBehavior>(APPLY_BEHAVIOR_DEFAULT);
  const [scanSource, setScanSource] = useState<ScanSource[]>([...SCAN_SOURCE_DEFAULT]);
  const [scanMax, setScanMax] = useState<Record<BrowserSourceId, number>>({ ...SCAN_MAX_DEFAULT });
  const [unknownEmployer, setUnknownEmployer] = useState<UnknownEmployerPolicy>("placeholder");
  // 服务端没收到策略写入时为 true：必须显示出来——丢写是静默的，而评估读的正是服务端。
  const [policySyncFailed, setPolicySyncFailed] = useState(false);
  const [concurrencyPool, setConcurrencyPool] = useState(CONCURRENCY_POOL_DEFAULT);
  const [saved, setSaved] = useState(false);
  const [mirrorFailed, setMirrorFailed] = useState(false);
  // 未安装工具的安装链接默认收起：默认视觉只留下拉，需要时再展开 6 个外链。
  const [showInstallLinks, setShowInstallLinks] = useState(false);
  // 「当前使用」回执读取的是已保存的工具，与 savedModel 同一原则 —— 保存前不跳。
  const [savedCliId, setSavedCliId] = useState("");
  // ADR-0073 决议 2：本浏览器从没存过 cliId 时，下拉里显示的是「本机默认」而不是
  // 「生效配置」—— 不写服务端，也就没人打开页面都会把引擎改掉。这个标记把差异如实
  // 告诉用户：要生效得点保存。
  const [engineUnsaved, setEngineUnsaved] = useState(false);
  // ADR-0015：检测结果的时间戳（null = 本浏览器还没成功检测过）与手动重检进行态。
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [rechecking, setRechecking] = useState(false);
  // ADR-0097：未检测到的引擎 → 用户指定的安装目录（草稿）。服务端持真值，这里只是
  // 一份回显＋待保存的草稿；落库走底部的统一保存。
  const [cliDirs, setCliDirs] = useState<Record<string, string>>({});
  // 评估 / 重试菜单里的工具顺序（草稿）：服务端持真值，这里回显 + 拖拽后待统一保存。
  const [toolOrder, setToolOrder] = useState<string[]>([]);
  // 拖拽排序的页面态：正在拖的工具有 id，落点行 + 前后半区决定插入线画在哪。
  const [draggingToolId, setDraggingToolId] = useState<string | null>(null);
  const [dropMark, setDropMark] = useState<{ id: string; after: boolean } | null>(null);
  // 目录测试的回执，按引擎 id 记：一个引擎测完不改动别的引擎的那一行。
  const [dirChecks, setDirChecks] = useState<Record<string, DirCheck>>({});
  // ADR-0097 决议 9：系统目录对话框的进行态与失败回执。成功和取消都不留痕——
  // 成功立刻变成目录值 + 一次测试结论，取消是用户的意图，不该被复述成提示。
  const [picking, setPicking] = useState<Record<string, boolean>>({});
  const [pickNotices, setPickNotices] = useState<Record<string, string>>({});

  // 保存条的待保存计数：只登记「统一保存」三区里、经 save() 落库的草稿字段改动。
  // 用 Set 而非自增计数，保证「保存 N 项」反映的是改动字段数（同一字段反复改只算一项）。
  // 卡片内保存（求职意向/JD 规则/跟进节奏）在各自子组件里即时落库，天然不进这里。
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const touch = useCallback((key: string) => {
    setDirty((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  }, []);

  // 页内目录：当前高亮区 + 是否有「统一保存」区进入视口（决定悬浮保存条显隐）。
  const [activeId, setActiveId] = useState<string>("engine");
  const [unifiedVisible, setUnifiedVisible] = useState(false);
  const visibleUnified = useRef<Set<string>>(new Set());

  // 目录切换动效：点击目录后目标区段做一次轻入场（fade + 上移），滚轮路过不重放。
  // 同区连点也重放（先摘类、下一帧再挂，动画从头播）。定时器只负责摘类。
  const [flashId, setFlashId] = useState<string | null>(null);
  const flashTimer = useRef<number | null>(null);

  // 目录滑动高亮（宽屏左侧目录栏，与桌面侧栏同一套动效）：活动项底色不再是各链接
  // 上的静态 bg-brand-soft，而是一个共享绝对定位块，随 activeId 平滑滑动。位置实测
  // offsetTop/offsetHeight；目录栏在 <1101px 是 display:none（尺寸为 0），只在宽屏
  // 量程内更新，断点跨越时由 matchMedia 变化重测。
  const tocRefs = useRef<(HTMLAnchorElement | null)[]>([]);
  const [tocIndicator, setTocIndicator] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const measure = () => {
      const idx = SECTIONS.findIndex((s) => s.id === activeId);
      const el = tocRefs.current[idx];
      if (el && el.offsetHeight > 0) setTocIndicator({ top: el.offsetTop, height: el.offsetHeight });
    };
    measure();
    const mq = window.matchMedia("(min-width: 1101px)");
    mq.addEventListener("change", measure);
    return () => mq.removeEventListener("change", measure);
  }, [activeId]);

  // 目录跳转：平滑滚动替代默认锚点的瞬时跳转（scroll-mt 由 Section 自带的
  // scroll-mt-24 兜住窄屏芯片栏）；哈希只同步不跳转。尊重系统的减少动态偏好。
  // 高亮即时点亮（不等 IntersectionObserver 追上滚动），滑动高亮块随点击起滑。
  // 程序滚动期间给 scroll-spy 上锁：平滑滚动途中各区段会依次穿过观察带，若不锁，
  // 高亮会被逐区抢回、再逐区滑到目标（与“点击直达”打架）。解锁有两路：
  //   1) 滚动停稳 160ms（onScroll 里重置兜底定时器）——覆盖平滑滚动与用户中途接管；
  //   2) 1.2s 绝对兜底——目标就在当前位置等不触发滚动事件时也能解锁。
  const spyLocked = useRef(false);
  const spyUnlockTimer = useRef<number | null>(null);
  const armSpyUnlock = (delay: number) => {
    if (spyUnlockTimer.current !== null) window.clearTimeout(spyUnlockTimer.current);
    spyUnlockTimer.current = window.setTimeout(() => {
      spyLocked.current = false;
      spyUnlockTimer.current = null;
    }, delay);
  };
  const goToSection = useCallback((id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    history.replaceState(null, "", `#${id}`);
    spyLocked.current = true;
    armSpyUnlock(1200);
    setActiveId(id);
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    setFlashId(null);
    requestAnimationFrame(() => {
      setFlashId(id);
      flashTimer.current = window.setTimeout(() => setFlashId(null), 600);
    });
  }, []);

  // Load saved prefs
  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const v = JSON.parse(raw);
        // ADR-0073 决议 1：`mode` 的唯一真值源就是主配置。快评（key）早已接线可用，
        // 所以它也要能被恢复；manual 面板仍是 disabled，旧值回落 cli。
        if (v.mode === "cli" || v.mode === "key") setMode(v.mode as Mode);
        if (v.cliId) setCliId(v.cliId);
        if (v.model) setModel(v.model);
        // "Current model" reflects the last-saved (persisted) pick, not the
        // in-flight dropdown value.
        setSavedModel(v.model ?? "");
        // 「当前使用」回执同样是「最后一次保存的值」，不是下拉里的在途选择。
        setSavedCliId(v.cliId ?? "");
        // Legacy configs predate modelCliId — infer that the saved model
        // belongs to the CLI saved alongside it, so it is never dropped.
        if (v.modelCliId) setModelCliId(v.modelCliId);
        else if (v.model && v.cliId) setModelCliId(v.cliId);
        if (typeof v.logos === "boolean") setLogos(v.logos);
      }
      // ADR-0083：旧的快评 localStorage 镜像（provider/model/baseUrl）不再读回——
      // 快评字段的唯一真相源是服务端密钥库，密钥库卡自己 fetch。
      // 档位恢复仍只走主配置（ADR-0073 决议 1），那个「每次打开都落在快评」
      // 的界面缺陷不能借重构还魂。
    } catch {
      /* ignore */
    }
    setApplyBehavior(readApplyBehavior());
    setScanSource(readScanSources());
    setScanMax(readScanMax() as Record<BrowserSourceId, number>);
    setUnknownEmployer(readSavedUnknownEmployer());
    // 引擎（cliId/model）同样以服务端镜像为准：扩展与 headless 评估只读 /api/config，
    // 配置页却一直只画 localStorage —— 服务端被兜底写入改成 claude 后页面还显示
    // codebuddy，评估按 claude 跑了 8 次。服务端有值时覆盖草稿与「当前使用」，
    // 并回写本地镜像，让页面显示的引擎就是评估会用的引擎。
    readServerEngineConfig().then((server) => {
      if (!server.reachable) return;
      const chosen = preferServerEngine({
        server: { cliId: server.cliId, model: server.model },
        local: { cliId: readSavedCliId() || "", model: readSavedModel() || "" },
      });
      if (chosen.from !== "server") return;
      setCliId(chosen.cliId);
      setSavedCliId(chosen.cliId);
      setModel(chosen.model);
      setSavedModel(chosen.model);
      setModelCliId(chosen.model ? chosen.cliId : "");
      setEngineUnsaved(false);
      mirrorServerEngine(chosen);
    });
    // 未知雇主策略同样「服务端持真值」：完整评估读的是 /api/config（worker 是 headless
    // CLI，读不到 localStorage —— ADR-0004 D3），本地镜像只负责首屏绘制与报告页回退显示。
    // 两侧不一致时必须显示服务端那一档，否则配置页会显示一个评估根本不会用的策略
    // （报告 #836 就是这么来的：本地 agency、服务端 placeholder，评估按 placeholder 写了 `?`）。
    readServerUnknownEmployer().then((server) => {
      if (!server) return; // 服务端没值/不可达：保留本地镜像，不清空
      setUnknownEmployer(server);
      mirrorUnknownEmployer(server); // 让报告页回退显示与评估口径一致
    });
    // 每个 AI 工具并发上限是服务端持真值，异步读回回显。
    readSavedConcurrencyPool().then(setConcurrencyPool);
    // 指定安装目录同理（服务端持真值）：早于此读到结果不影响已有输入。
    readSavedCliDirs().then(setCliDirs);
    // 评估菜单工具顺序同理：服务端持真值，菜单与配置页读同一份。
    readSavedToolOrder().then(setToolOrder);
  }, []);

  // 缓存渲染与真查渲染共用同一条落地路径（ADR-0015）：下拉选中/自动保存逻辑
  // 幂等，两条路径的下拉行为必须完全一致。
  function applyClis(list: Cli[]) {
    setClis(list);
    // ADR-0073 决议 2：打开页面不再写服务端。以前这里会把「本机装的第一个可用 CLI」
    // 当默认值直接 POST 给 /api/config（`KNOWN` 顺序里 claude 排第一），于是一次页面
    // 打开就把引擎改成了没人配置过的 claude —— 2026-10-08 那次评估失败的上游就是这个。
    // 现在只高亮不落盘，靠下面的「未保存」提示要求用户显式点保存。
    setCliId((prev) => prev || pickDefaultInstalled(list) || "");
    if (!readSavedCliId()) setEngineUnsaved(true);
  }

  // ADR-0015: the runtime list is detected ONCE per browser. A usable
  // localStorage cache renders directly — no request, so reopening the page is
  // instant and never auto-rechecks. Only the first open (no cache yet — and a
  // failed check never writes one) hits /api/clis. The sole refresh path is
  // recheck().
  useEffect(() => {
    const cached = readClisCache();
    if (cached) {
      applyClis(cached.clis as Cli[]);
      setCheckedAt(cached.checkedAt);
      return;
    }
    fetch("/api/clis")
      .then((r) => r.json())
      .then((d) => {
        const list: Cli[] = d.clis ?? [];
        applyClis(list);
        writeClisCache(list);
        setCheckedAt(Date.now());
      })
      .catch(() => setClis([])); // 失败不落「已检查」标记：下次打开仍自动检测。
  }, []);

  // 手动重检：检测缓存的唯一失效途径（ADR-0015）。服务端 ?refresh=1 真查并
  // 回填进程内缓存（含 opencode 模型列表），成功后回写浏览器侧缓存；失败时
  // 保留旧结果，不打断用户。
  function recheck() {
    if (rechecking) return;
    setRechecking(true);
    fetch("/api/clis?refresh=1")
      .then((r) => r.json())
      .then((d) => {
        const list: Cli[] = d.clis ?? [];
        applyClis(list);
        writeClisCache(list);
        setCheckedAt(Date.now());
      })
      .catch(() => {
        /* 保留旧缓存与旧下拉 */
      })
      .finally(() => setRechecking(false));
  }

  // 单工具的模型目录刷新（区别于上面 recheck 的全量重扫）：只重查当前选中
  // 引擎的模型目录，不动其他引擎的探针，也不改「上次检测」时间戳。
  const [modelRefreshingFor, setModelRefreshingFor] = useState<string | null>(null);
  const [modelRefreshNotice, setModelRefreshNotice] = useState<{ cliId: string; ok: boolean; count?: number } | null>(null);
  // 成功回执数秒后淡出；失败回执保留，直到下一次刷新或离开。
  useEffect(() => {
    if (!modelRefreshNotice?.ok) return;
    const timer = window.setTimeout(() => setModelRefreshNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [modelRefreshNotice]);

  async function refreshModelsFor(id: string) {
    if (modelRefreshingFor) return;
    setModelRefreshingFor(id);
    setModelRefreshNotice(null);
    try {
      const res = await fetch(`/api/clis?refresh=1&cli=${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      const fresh: Cli | undefined = (data.clis ?? []).find((c: Cli) => c.id === id);
      if (!fresh) throw new Error("missing entry");
      // 单引擎结果就地并回：页面状态与浏览器缓存拿到同一份新目录，其余引擎不动。
      // 已保存/在途的模型若仍在目录里保持选中；不在则由 picker 的既有守卫如实回落。
      setClis((prev) => {
        if (!prev) return prev;
        const next = prev.map((c) => (c.id === id ? fresh : c));
        writeClisCache(next);
        return next;
      });
      setModelRefreshNotice({ cliId: id, ok: true, count: fresh.model?.options.length ?? 0 });
    } catch {
      // 失败不碰 setClis：旧列表原样保留，回执给出可行动的原因。
      setModelRefreshNotice({ cliId: id, ok: false });
    } finally {
      setModelRefreshingFor(null);
    }
  }

  // ── AI 引擎「当前账号」（适配器驱动） ─────────────────────────────────────
  // 只有带账号适配器的引擎才显示这一行（hasCliAccount 与后端同一份清单）。
  // 账号从 CLI 自己的状态命令读，页面与服务的都不保存凭据；切换账号只是
  // 「在终端里打开该 CLI 的官方登录」，完成后用户回来点刷新。
  const [account, setAccount] = useState<CliAccountState | null>(null);
  const [accountNotice, setAccountNotice] = useState<"switched" | "switch-failed" | null>(null);
  // 「只能打开终端」的引擎（CodeBuddy）：账号在 TUI 里换，页面只记一个提示态。
  // Loomy 引擎账号行：账号来自「粘贴密钥」档的 Loomy 多账号（同一份密钥库）。
  const [loomyVault, setLoomyVault] = useState<LoomyVaultView | null>(null);
  const [loomyVaultFailed, setLoomyVaultFailed] = useState(false);
  const [loomySwitcherOpen, setLoomySwitcherOpen] = useState(false);
  const [loomyAccountBusy, setLoomyAccountBusy] = useState(false);
  const [loomyAccountNotice, setLoomyAccountNotice] = useState<"switch-failed" | "refresh-failed" | null>(null);
  // 读取是异步的：记住最后一次请求针对哪个引擎，快速切换工具时晚到的旧响应
  // 不能覆盖新工具的账号。
  const accountTarget = useRef<string>("");

  const loadAccount = useCallback(async (targetCliId: string) => {
    accountTarget.current = targetCliId;
    setAccount({ cliId: targetCliId, status: "loading" });
    try {
      const res = await fetch(`/api/clis/account?cli=${encodeURIComponent(targetCliId)}`);
      const data = (await res.json()) as {
        supported?: boolean;
        loggedIn?: boolean | null;
        name?: string | null;
        method?: string | null;
        code?: string;
      };
      if (accountTarget.current !== targetCliId) return;
      if (!res.ok || data.supported === false) {
        setAccount({ cliId: targetCliId, status: "unsupported" });
        return;
      }
      setAccount({
        cliId: targetCliId,
        // loggedIn:null = 状态命令与身份文件都答不上来（probe-failed），
        // 与「未登录」分开，页面给的是重试而不是登录。
        status: data.loggedIn === null ? "failed" : "ready",
        loggedIn: data.loggedIn === true,
        name: data.name ?? null,
        method: data.method ?? null,
        code: data.code,
      });
    } catch {
      if (accountTarget.current !== targetCliId) return;
      setAccount({ cliId: targetCliId, status: "failed" });
    }
  }, []);

  // 「当前选中的引擎已安装」用布尔值进依赖：检测列表每次刷新都是新数组，
  // 直接依赖 clis 会让每一次模型刷新/重新检测都额外起一次账号状态子进程。
  const accountEngineInstalled = !!clis?.some((c) => c.id === cliId && c.installed);

  useEffect(() => {
    if (mode !== "cli" || !cliId || !hasCliAccount(cliId) || !accountEngineInstalled) {
      accountTarget.current = "";
      setAccount(null);
      setAccountNotice(null);
      return;
    }
    setAccountNotice(null);
    void loadAccount(cliId);
  }, [cliId, mode, accountEngineInstalled, loadAccount]);

  function refreshCliAccount() {
    if (!cliId) return;
    setAccountNotice(null);
    void loadAccount(cliId);
  }

  async function switchCliAccount() {
    setAccountNotice(null);
    try {
      const res = await fetch("/api/clis/switch-account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cliId }),
      });
      setAccountNotice(res.ok ? "switched" : "switch-failed");
    } catch {
      setAccountNotice("switch-failed");
    }
  }

  const loadLoomyVault = useCallback(async (refresh = false): Promise<LoomyVaultView | null> => {
    try {
      const res = await fetch(`/api/quick-config${refresh ? "?refresh=1" : ""}`);
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as LoomyVaultView;
      setLoomyVault(data);
      setLoomyVaultFailed(false);
      return data;
    } catch {
      setLoomyVaultFailed(true);
      return null;
    }
  }, []);

  // 只在选中 Loomy 引擎时读取密钥库里的 Loomy 账号（切走或离开 CLI 档时收起列表）。
  // /api/quick-config 的 GET 会把本机账号并入密钥库；若它刚把账号带进来而
  // /api/clis 的检测早于这次同步（模型目录为空），顺带刷新一次 Loomy 模型目录。
  useEffect(() => {
    setLoomySwitcherOpen(false);
    setLoomyAccountNotice(null);
    if (mode !== "cli" || cliId !== "loomy") return;
    let cancelled = false;
    void loadLoomyVault(false).then((vault) => {
      if (cancelled || !vault) return;
      const accounts = vault.keys.filter((k) => k.provider === "loomy");
      const current = (clis ?? []).find((c) => c.id === "loomy");
      if (accounts.length > 0 && current && (current.model?.options.length ?? 0) === 0) {
        void refreshModelsFor("loomy");
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, cliId, loadLoomyVault]);

  async function refreshLoomyAccounts() {
    if (loomyAccountBusy) return;
    setLoomyAccountBusy(true);
    setLoomyAccountNotice(null);
    const vault = await loadLoomyVault(true);
    setLoomyAccountBusy(false);
    if (!vault) {
      setLoomyAccountNotice("refresh-failed");
      return;
    }
    // 重新读取本机账号后，模型目录可能属于另一个账号：一并刷新。
    void refreshModelsFor("loomy");
  }

  async function activateLoomyAccount(id: string) {
    if (!loomyVault || id === loomyVault.activeId || loomyAccountBusy) return;
    setLoomyAccountBusy(true);
    setLoomyAccountNotice(null);
    try {
      const res = await fetch("/api/quick-config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "activate", id }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as LoomyVaultView;
      setLoomyVault(data);
      setLoomySwitcherOpen(false);
      // 切换账号后模型目录随之变化：重新读取当前账号的模型列表。
      void refreshModelsFor("loomy");
    } catch {
      setLoomyAccountNotice("switch-failed");
    } finally {
      setLoomyAccountBusy(false);
    }
  }

  // ADR-0097：测试一个指定目录。只问服务端「这个目录里有没有这个引擎、它跑不跑得起来」，
  // 不落库——落库是底部统一保存的事（一次回车就永久改掉派发路径比多按一次保存危险）。
  async function testCliDir(cliId: string, dirOverride?: string) {
    // dirOverride 给「刚在对话框里选完」用：setCliDirs 是异步的，那一刻 state 里还是旧值。
    const dir = (dirOverride ?? cliDirs[cliId] ?? "").trim();
    if (!dir) return;
    setDirChecks((prev) => ({ ...prev, [cliId]: { status: "testing" } }));
    try {
      const res = await fetch("/api/clis/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cliId, dir }),
      });
      const data = (await res.json()) as Omit<DirCheck, "status">;
      setDirChecks((prev) => ({ ...prev, [cliId]: { ...data, status: "done" } }));
    } catch {
      // 请求本身失败：不能静默——那会让「没反应」看起来像「没测」。
      setDirChecks((prev) => ({ ...prev, [cliId]: { status: "done", ok: false, code: "probe-failed" } }));
    }
  }

  /** 输入一改，上一条回执就作废——留着「✓ 可用」而输入框里已是另一个目录，等于骗人。 */
  function clearDirCheck(cliId: string) {
    setDirChecks((prev) => {
      if (!prev[cliId]) return prev;
      const next = { ...prev };
      delete next[cliId];
      return next;
    });
  }

  /** 对话框回执与目录输入一样会过期：用户手改了目录，上一条「打不开」就不该再挂着。 */
  function clearPickNotice(cliId: string) {
    setPickNotices((prev) => {
      if (!prev[cliId]) return prev;
      const next = { ...prev };
      delete next[cliId];
      return next;
    });
  }

  /** 打开系统目录对话框（ADR-0097 决议 9）：选中的绝对路径写进草稿，然后立刻验一次。 */
  async function pickCliDir(cliId: string) {
    setPicking((prev) => ({ ...prev, [cliId]: true }));
    clearPickNotice(cliId);
    try {
      const res = await fetch("/api/clis/pick-dir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // 起始目录 = 输入框里的当前值：用户在对话框里接着上次的位置点，而不是每次从「此电脑」开始。
        body: JSON.stringify({ start: (cliDirs[cliId] ?? "").trim() }),
      });
      const data = (await res.json()) as { status?: string; dir?: string; reason?: string };
      const picked = data.status === "picked" && typeof data.dir === "string" ? data.dir : "";
      if (picked) {
        setCliDirs((prev) => ({ ...prev, [cliId]: picked }));
        touch("cliDirs");
        clearDirCheck(cliId);
        // 选完就验：用户挑的是「这个文件夹」，真正关心的是「它到底行不行」。
        void testCliDir(cliId, picked);
      } else if (data.status !== "cancelled") {
        setPickNotices((prev) => ({ ...prev, [cliId]: pickNoticeText(data) }));
      }
    } catch {
      setPickNotices((prev) => ({ ...prev, [cliId]: t("config.cliDirPickFailed") }));
    } finally {
      setPicking((prev) => ({ ...prev, [cliId]: false }));
    }
  }

  /** 对话框没给出目录时说清为什么，落在用户能做的动作上（ADR-0097 决议 6 同一纪律）。 */
  function pickNoticeText(result: { status?: string; reason?: string }): string {
    if (result.status === "busy") return t("config.cliDirPickBusy");
    if (result.status === "unsupported") return t("config.cliDirPickUnsupported");
    return result.reason === "timeout" ? t("config.cliDirPickTimeout") : t("config.cliDirPickFailed");
  }

  /** 测试回执按结论码给文案（ADR-0097 决议 6：用户能做的只有改目录或去登录）。 */
  function dirCheckText(check: DirCheck): string {
    const bin = check.bin ?? "";
    switch (check.code) {
      case "not-absolute":
        return t("config.cliDirNotAbsolute");
      case "not-found":
        return t("config.cliDirNotFound", { bin });
      case "no-output":
        return t("config.cliDirNoOutput", { bin });
      case "unknown-cli":
        return t("config.cliDirUnknownCli");
      default:
        return t("config.cliDirProbeFailed", { bin });
    }
  }

  function save() {
    // 未知雇主策略独立于评估引擎，任何模式保存都生效（快评跟随走 /api/config）。
    void persistUnknownEmployer(unknownEmployer).then((ok) => setPolicySyncFailed(!ok));
    // 浏览器扫描每站采集上限同样独立于评估引擎，任何模式保存都生效。
    persistScanMax(scanMax);
    // 每工具并发上限也是服务端配置，任何模式保存都生效（引擎每次 dispatch 时读取）。
    void persistConcurrencyPool(concurrencyPool);
    // 用户点了保存 → 草稿成为已保存态，清空待计数。
    setDirty(new Set());
    // 快评（key 模式，ADR-0083）：密钥束由密钥库卡即时读写服务端，save() 在这里
    // 只落界面/扫描草稿与档位本身——「单密钥整体覆盖」那条 PUT 路径已随旧面板退役。
    if (mode === "key") {
      // 快评模式下界面/扫描草稿（Logo/申请行为/扫描方式）与引擎无关，也要落库——
      // 合并写入保留已存的 CLI 引擎字段（cliId/model）与别的模块的字段（scanMaxBySource…），
      // 避免保存条谎报「已保存 N 项」却丢写。
      writeConfigSnapshot({
        // 档位本身是唯一真值源在主配置里的那个字段（ADR-0073 决议 1）：不写它，
        // 下次打开又回到默认档位，快评选择就成了存不住的草稿。
        mode,
        logos,
        applyBehavior,
        scanSource: cleanScanSources(scanSource),
        unknownEmployer,
      });
      persistApplyBehavior(applyBehavior);
      persistScanSources(scanSource);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      return; // 快评密钥走服务端密钥库，不写入 career-ops:config。
    }
    // The API key is deliberately NOT persisted: nothing reads it yet (the
    // key/manual panel is unwired) and a secret must never sit in clear-text
    // localStorage. Keys belong in the user's own CLI/provider config.
    // model/modelCliId come from the picker: after a CLI switch the picker has
    // already dropped a stale model, so a Save can never resurrect it.
    //
    // picker 那一层只能丢「明确记着属于别家引擎」的模型（modelCliId 与当前 cliId 不同）；
    // 旧配置里 modelCliId 是空的，它会被无条件保留 —— `claude + hy3` 就是这么存下来的。
    // 所以保存前再过一道目录证据（ADR-0073 决议 3）：模型躺在别家目录里就洗掉。
    const picked = reconcileEnginePick({
      cliId,
      model: picker?.model ?? model,
      modelCliId,
      clis: clis ?? [],
    });
    const nextModel = picked.model;
    // 整包写入只覆盖本页负责的字段；scanMaxBySource 等别的模块的字段必须原样保留
    // （白名单重建对象会把它们删掉——「每站采集上限改了又回落默认」就是这个形状）。
    writeConfigSnapshot({
      mode,
      cliId,
      model: nextModel,
      modelCliId: nextModel ? picked.modelCliId : "",
      logos,
      applyBehavior,
      scanSource: cleanScanSources(scanSource),
      unknownEmployer,
    });
    // 申请行为 / 扫描方式各自独立读回（persistApplyBehavior/persistScanSources 保持
    // 与整包 STORAGE_KEY 写入同值，兼容只读单字段的消费方）。
    persistApplyBehavior(applyBehavior);
    persistScanSources(scanSource);
    // The persisted value is now the "current model" — only after Save.
    setSavedModel(nextModel);
    // 下拉的在途值必须跟着持久化结果走：守卫洗掉脏模型后若不同步，界面会同时给出
    // 两个互相矛盾的事实（「模型下拉 hy3」+「当前使用的模型 sonnet」，真机验收抓到）。
    setModel(nextModel);
    setModelCliId(picked.modelCliId);
    // 同理：保存后下拉选中的工具才成为「当前使用」，「未保存」提示也到此为止。
    setSavedCliId(cliId);
    setEngineUnsaved(false);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
    // ADR-0028 决议 3：服务端镜像写入结果必须可见——静默丢写正是
    // 「以为存了 claude、实际派发了 opencode」的根因（#836 同教训）。
    // 被守卫洗掉的模型 POST 空串，路由对空串就是删除该键（不留脏值）。
    // ADR-0097：指定安装目录随同一次保存落库（服务端持真值，派发读它）。
    // 空串等于「取消指定」，所以只提交有值的项（路由侧整表覆盖）。
    const dirsPayload: Record<string, string> = {};
    for (const [engineId, dir] of Object.entries(cliDirs)) {
      const trimmed = dir.trim();
      if (trimmed) dirsPayload[engineId] = trimmed;
    }
    pushServerConfig({ cliId, model: nextModel, cliDirs: dirsPayload, toolOrder }).then((ok) => {
      setMirrorFailed(!ok);
      // 目录一变检测结论就变（未安装 → 可用）：保存成功后立刻重查，让「未安装」分组
      // 与工具回执跟上用户刚做的动作；写入失败则保留旧结果，不假装成功。
      if (ok && Object.keys(dirsPayload).length > 0) recheck();
    });
  }

  const installed = clis?.filter((c) => c.installed) ?? [];
  // 未安装的工具只作为「还能用什么」的知情信息出现在禁用分组里，不进可选集合。
  const missing = clis?.filter((c) => !c.installed) ?? [];
  // 评估菜单工具顺序的展示列表：没配自定义顺序时按菜单默认顺序展示（当前使用在前，
  // 其余按检测顺序），拖动后把完整展示顺序存成自定义顺序；后来新装的工具排末尾。
  const orderedInstalled =
    toolOrder.length > 0
      ? sortToolsByOrder(installed, toolOrder)
      : (() => {
          const cur = installed.find((c) => c.id === savedCliId);
          return cur ? [cur, ...installed.filter((c) => c.id !== cur.id)] : installed;
        })();
  const dropToolOn = (targetId: string, after: boolean) => {
    const dragId = draggingToolId;
    if (!dragId || dragId === targetId) return;
    setToolOrder(reorderToolIds(orderedInstalled.map((c) => c.id), dragId, targetId, after));
    touch("toolOrder");
  };
  const selectedCli = clis?.find((c) => c.id === cliId) ?? null;
  // The tool the app is actually running on: the last-saved pick, and NOTHING
  // else while nothing was saved (ADR-0073 决议 2) —— 未落盘的本机默认不是「当前使用」，
  // 把它点亮就是那次「没人改过配置但引擎变了」的界面表现。
  const currentCli = savedCliId ? (clis?.find((c) => c.id === savedCliId) ?? null) : null;
  // 回执头两种情况下都要出现：已保存的生效引擎，以及「还没保存、先把本机默认摊开
  // 给用户看」那一次（ADR-0073 决议 2）—— 否则新浏览器里连「重新检测」都找不到。
  // 但标题必须是「本机默认（未保存）」，不能谎称「当前使用」。
  const headerCli = currentCli ?? (engineUnsaved ? selectedCli : null);
  const headerUnsaved = !currentCli && !!headerCli;
  // The model the CLI runs with: the last-saved pick (always preserved — even
  // when the dynamic option list doesn't list it, it's injected back into the
  // dropdown so it renders as the selected value), else the CLI's own default.
  const picker = selectedCli
    ? resolveModelPicker({ model, modelCliId, cliId, options: selectedCli.model.options })
    : null;
  // The "current model" readout follows the PERSISTED pick — it must not jump
  // to whatever the user is previewing in the dropdown before clicking Save.
  const currentModel = savedModel || selectedCli?.model.default || "";
  // 账号行的派生状态：只认「当前选中引擎」那一份。cliId 对不上时当作还没读到，
  // 避免切换工具的一瞬间把上一个工具的账号挂在下面。
  const accountSupported = hasCliAccount(cliId);
  const accountOfCli = account && account.cliId === cliId ? account : null;
  const accountBusy = !accountOfCli || accountOfCli.status === "loading";
  const accountMethodLabel = (() => {
    switch (accountOfCli?.method) {
      case "browser":
        return t("config.accountMethodBrowser");
      case "oauth":
        return t("config.accountMethodOauth");
      case "api_key":
        return t("config.accountMethodApiKey");
      case "chatgpt":
        return t("config.accountMethodChatgpt");
      default:
        return null;
    }
  })();
  // 名字缺省时把「工具没返回账号名」补进说明，不留一段空白让人以为坏了。
  const accountMeta = accountOfCli?.loggedIn
    ? [accountMethodLabel, accountOfCli.name ? null : t("config.accountNoName")].filter(Boolean).join(" · ")
    : "";
  const accountMonogram = (accountOfCli?.name?.trim()?.[0] ?? selectedCli?.name?.[0] ?? "?").toUpperCase();
  // Loomy 引擎账号行：展示/切换的是密钥库里的 Loomy 多账号（使用中优先，否则第一个）。
  const isLoomy = cliId === "loomy";
  const loomyAccounts = loomyVault ? loomyVault.keys.filter((k) => k.provider === "loomy") : [];
  const loomyActive = loomyVault
    ? loomyVault.keys.find((k) => k.id === loomyVault.activeId && k.provider === "loomy") || loomyAccounts[0] || null
    : null;
  const loomyVaultLoading = isLoomy && loomyVault === null && !loomyVaultFailed;
  const loomyModelBlocked = isLoomy && (loomyVaultLoading || loomyVaultFailed || loomyAccounts.length === 0);
  // 未安装分组里有 OpenCode 时，Loomy 与它共用同一二进制，只留 OpenCode 一行可操作。
  const missingRows = missing.filter((c) => c.id !== "loomy" || !missing.some((m) => m.id === "opencode"));
  // 检测时间戳的本地化显示（引擎头部与空态重检行共用）。
  const fmtChecked = (ms: number) =>
    new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en-US", { dateStyle: "short", timeStyle: "short" }).format(ms);

  // The model picker follows the selected CLI — but only when the user actually
  // switched CLI: the saved model stays untouched on page load even if the
  // freshly-fetched options don't list it (it must always display the saved
  // config). Dropping happens inside resolveModelPicker; here we just reconcile
  // state so a later Save doesn't persist a model the new CLI doesn't know.
  useEffect(() => {
    if (!picker || picker.model === model) return;
    setModel(picker.model);
    if (picker.model === "" && modelCliId) setModelCliId("");
  }, [picker, model, modelCliId]);

  // 页内目录导航：高亮当前区 + 追踪「统一保存」区是否进入视口（供悬浮保存条显隐）。
  // 两个观察器分工：navIo 决定侧栏/芯片哪个条目 active；uniIo 决定保存条是否因区可见而显示。
  // rootMargin 复刻原型（active 取视口上中段、unified 取上下留白）。
  useEffect(() => {
    const byId = (id: string) => document.getElementById(id);
    const navIo = new IntersectionObserver(
      (entries) => {
        if (spyLocked.current) return; // 程序滚动期间不抢高亮（见 goToSection 的锁说明）
        for (const e of entries) if (e.isIntersecting) setActiveId(e.target.id);
      },
      { rootMargin: "-25% 0px -65% 0px", threshold: 0 },
    );
    const uniIo = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) visibleUnified.current.add(e.target.id);
          else visibleUnified.current.delete(e.target.id);
        }
        setUnifiedVisible(UNIFIED_IDS.some((id) => visibleUnified.current.has(id)));
      },
      { rootMargin: "-12% 0px -12% 0px", threshold: 0 },
    );
    for (const s of SECTIONS) {
      const el = byId(s.id);
      if (el) {
        navIo.observe(el);
        if (UNIFIED_IDS.includes(s.id)) uniIo.observe(el);
      }
    }
    // 页底兜底：最后一个区（关于）内容短、下方留白有限，滚到底时其顶部往往进不了
    // navIo 的观察带（视口上中段），高亮会卡在倒数第二个区。滚到页底时强制点亮最后一个区；
    // 离开页底向上滚时，navIo 会随各区重新进入观察带而纠正高亮。
    const lastId = SECTIONS[SECTIONS.length - 1].id;
    const onScroll = () => {
      // 锁定期间每次滚动都把解锁兜底定时器顺延到 160ms：滚动停稳即解锁恢复 spy；
      // 页底兜底同样不抢（goToSection 已把高亮直达目标）。
      if (spyLocked.current) {
        armSpyUnlock(160);
        return;
      }
      const el = document.scrollingElement || document.documentElement;
      if (el.scrollTop + window.innerHeight >= el.scrollHeight - 4) setActiveId(lastId);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      navIo.disconnect();
      uniIo.disconnect();
      window.removeEventListener("scroll", onScroll);
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
      if (spyUnlockTimer.current !== null) window.clearTimeout(spyUnlockTimer.current);
    };
  }, []);

  const pending = dirty.size;
  const showSaveBar = unifiedVisible || pending > 0 || saved;

  return (
    <div className="mx-auto grid max-w-[1320px] gap-10 px-7 pt-9 pb-[140px] max-[1100px]:block max-[1100px]:px-4 min-[1101px]:grid-cols-[150px_minmax(0,1fr)] min-[1101px]:items-start">
      {/* 页面标题：设置页无大标题区（版式刻意直接进分区），补一个 sr-only h1
          保住文档大纲——其余 11 页均有唯一 h1（UI 审计 FAIL #9）。 */}
      <h1 className="sr-only">{t("config.title")}</h1>
      {/* 窄屏：折叠为顶部横向滚动芯片导航 */}
      <nav className="sticky top-0 z-20 -mx-4 mb-4 flex gap-2 overflow-x-auto border-b border-border bg-background/85 px-4 py-2 backdrop-blur max-[1100px]:flex min-[1101px]:hidden">
        {SECTIONS.map((s) => (
          <a
            key={s.id}
            href={`#${s.id}`}
            onClick={(e) => {
              e.preventDefault();
              goToSection(s.id);
            }}
            className={cn(
              "flex-none rounded-full border px-3 py-1.5 text-xs whitespace-nowrap transition-colors",
              activeId === s.id
                ? "border-brand bg-brand-soft font-semibold text-foreground"
                : "border-border bg-surface text-muted",
            )}
          >
            {t(s.labelKey)}
          </a>
        ))}
      </nav>

      {/* 宽屏：左侧 220px sticky 目录栏（档位只靠分组顺序表达，不加标记） */}
      <aside className="sticky top-9 hidden self-start max-[1100px]:hidden min-[1101px]:block">
        <nav className="relative flex flex-col gap-0.5">
          {/* 滑动高亮块：画在链接下层（DOM 在前），随 activeId 平滑滑动 */}
          {tocIndicator && (
            <div
              aria-hidden
              className="absolute left-0 right-0 rounded-[10px] bg-brand-soft transition-[transform,height] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]"
              style={{ transform: `translateY(${tocIndicator.top}px)`, height: tocIndicator.height }}
            />
          )}
          {SECTIONS.map((s, i) => (
            <a
              key={s.id}
              ref={(el) => { tocRefs.current[i] = el; }}
              href={`#${s.id}`}
              onClick={(e) => {
                e.preventDefault();
                goToSection(s.id);
              }}
              className={cn(
                "relative flex items-center gap-2 rounded-[10px] border-l-[3px] px-2.5 py-2 text-[13.5px] transition-colors",
                activeId === s.id
                  ? "border-brand font-semibold text-foreground"
                  : "border-transparent text-muted hover:bg-surface-hover hover:text-foreground",
              )}
            >
              {t(s.labelKey)}
            </a>
          ))}
        </nav>
      </aside>

      <div className="min-w-0">
        {/* ① AI 引擎（● 统一保存） */}
        <Section id="engine" title={t("config.navEngine")} desc={t("config.secEngineDesc")} enter={flashId === "engine"}>
          <div className="mb-4 grid gap-2.5 sm:grid-cols-3">
            <RadioChoice
              selected={mode === "cli"}
              onSelect={() => {
                setMode("cli");
                touch("mode");
              }}
              title={t("config.modeCli")}
              desc={t("config.recommended")}
            />
            <RadioChoice
              selected={mode === "key"}
              onSelect={() => {
                setMode("key");
                touch("mode");
              }}
              title={t("config.modeKey")}
              desc={t("config.modeKeyHint")}
            />
            <RadioChoice
              selected={mode === "manual"}
              onSelect={() => {
                setMode("manual");
                touch("mode");
              }}
              title={t("config.modeManual")}
              desc={t("config.comingSoon")}
              disabled
            />
          </div>

          {mode === "cli" && (
            <div>
              {clis === null ? (
                <div className="flex items-center gap-2 text-sm text-muted">
                  <Loader2 className="size-4 animate-spin" /> {t("config.checking")}
                </div>
              ) : installed.length === 0 ? (
                <>
                  <div className="rounded-xl border border-dashed border-border bg-surface/30 p-4 text-sm text-muted">
                    {t("config.noCli1")} <span className="text-foreground">OpenCode</span> {t("config.noCli2")}
                  </div>
                  {/* 空态（一个都没装）恰恰最需要手动重检入口：刚装好工具时从这里刷新。 */}
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-faint">
                    {checkedAt !== null && <span>{t("config.lastChecked", { time: fmtChecked(checkedAt) })}</span>}
                    <button
                      type="button"
                      onClick={recheck}
                      disabled={rechecking}
                      className="flex items-center gap-1 transition-colors hover:text-foreground disabled:opacity-50 max-sm:min-h-[44px]"
                    >
                      {rechecking && <Loader2 className="size-3.5 animate-spin" />}
                      {rechecking ? t("config.rechecking") : t("config.recheck")}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {/* CLI 引擎卡（复刻原型 engine-card）：顶部渐变回执头（工具名 +
                      版本 + 上次检测 + 重新检测），下方 AI 工具 / 模型 双列选择器。
                      未保存时同一张头把标签改成「本机默认（未保存）」（ADR-0073 决议 2）。 */}
                  <div className="overflow-hidden rounded-xl border border-border bg-surface">
                    {headerCli && (
                      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border bg-gradient-to-b from-brand-soft to-transparent px-5 py-3.5">
                        <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
                          <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-brand">
                            {t(headerUnsaved ? "config.defaultTool" : "config.currentTool")}
                          </span>
                          <span className="font-display text-[25px] leading-none text-landing">{headerCli.name}</span>
                          {headerCli.version && (
                            <span className="rounded-full border border-border bg-surface px-2.5 py-0.5 font-mono text-[11px] text-muted">
                              {headerCli.id === "loomy" ? `opencode v${headerCli.version}` : `v${headerCli.version}`}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-xs text-faint">
                          {checkedAt !== null && <span>{t("config.lastChecked", { time: fmtChecked(checkedAt) })}</span>}
                          <button
                            type="button"
                            onClick={recheck}
                            disabled={rechecking}
                            className="rounded-lg border border-border bg-surface px-3 py-1 text-xs text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
                          >
                            {rechecking && <Loader2 className="mr-1 inline size-3 animate-spin" />}
                            {rechecking ? t("config.rechecking") : t("config.recheck")}
                          </button>
                        </div>
                      </div>
                    )}
                    <div className="grid gap-[22px] p-5 [grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr))]">
                      {/* 左列：AI 工具（含探测来源、usable 警告、未安装工具的展开安装链接） */}
                      <div>
                        <SelectField
                          label={t("config.aiTool")}
                          desc={t("config.aiToolDesc")}
                          size="md"
                          value={cliId}
                          onChange={(v) => {
                            setCliId(v);
                            touch("cliId");
                          }}
                        >
                          <optgroup label={t("config.aiToolGroupInstalled")}>
                            {installed.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                                {c.usable === false ? ` — ${t("config.cliUnusable")}` : ""}
                              </option>
                            ))}
                          </optgroup>
                          {missing.length > 0 && (
                            // 未安装的工具整组禁用：保留「还能用什么」的知情权，但不可选中。
                            <optgroup label={t("config.aiToolGroupMissing")} disabled>
                              {missing.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name}
                                  {c.id === "loomy" ? ` — ${t("config.loomyNeedsOpencode")}` : ""}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </SelectField>
                        {/* ADR-0053 决议 10：探测来源可见。同一个引擎的二进制可能来自
                            不止一处（CodeBuddy：厂商安装器，或另一个产品捆绑的副本），
                            而它们会各自升级——路径 + `--version` 让「这次用的是哪一个」
                            在界面上可回答，而不是只能靠进程表反推。 */}
                        {headerCli?.path && (
                          <p className="mt-1.5 truncate font-mono text-[11px] text-faint" title={headerCli.path}>
                            {headerCli.path}
                            {headerCli.version ? ` · ${headerCli.version}` : ""}
                            {/* ADR-0097：指定目录生效时要说清「用的就是你那份」——
                                否则填了目录却命中 PATH 里另一个时，界面两句都不说。 */}
                            {headerCli.pathSource === "custom" ? ` · ${t("config.cliDirFromCustom")}` : ""}
                            {headerCli.id === "loomy" && (
                              <span className="ml-1 rounded border border-border bg-surface px-1.5 py-px font-sans text-[10.5px] text-muted">
                                {t("config.loomyRunsViaOpencode")}
                              </span>
                            )}
                          </p>
                        )}
                        {headerCli?.id === "loomy" && (
                          <div className="mt-3 flex items-start gap-2 rounded-lg border border-brand/30 bg-brand-soft/40 px-3 py-2 text-xs leading-relaxed text-muted">
                            <Sparkles className="mt-0.5 size-4 shrink-0 text-brand" />
                            <span>{t("config.loomyEngineNote")}</span>
                          </div>
                        )}
                        {/* ADR-0028：installed ≠ usable——headless 无输出的工具派发必败，就地警告。 */}
                        {selectedCli?.usable === false && (
                          <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">
                            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                            <span>{t("config.cliUnusableWarn", { name: headerCli?.name ?? selectedCli.name })}</span>
                          </div>
                        )}
                        {/* ADR-0073 决议 2：这个浏览器从没保存过引擎，下拉里只是本机默认。
                            不写提示就是上次那个隐式行为能潜伏至今的原因：用户以为看到的就是生效的。 */}
                        {engineUnsaved && (
                          <div className="mt-3 flex items-start gap-2 rounded-lg border border-border bg-surface/50 px-3 py-2 text-xs leading-relaxed text-muted">
                            <Info className="mt-0.5 size-4 shrink-0 text-brand" />
                            <span>{t("config.engineUnsavedHint")}</span>
                          </div>
                        )}
                        {missing.length > 0 && (
                          <div className="mt-2">
                            <button
                              type="button"
                              onClick={() => setShowInstallLinks((v) => !v)}
                              aria-expanded={showInstallLinks}
                              className="flex cursor-pointer items-center gap-1.5 text-xs text-faint transition-colors hover:text-foreground max-sm:min-h-[44px]"
                            >
                              <ChevronRight
                                className={cn("size-3.5 transition-transform", showInstallLinks && "rotate-90")}
                              />
                              {t("config.aiToolMissingCount", { count: missing.length })}
                              {" · "}
                              {showInstallLinks ? t("config.aiToolHideInstall") : t("config.aiToolShowInstall")}
                            </button>
                            {showInstallLinks && (
                              <>
                                {/* ADR-0097：未检测到的引擎逐行给出「指定安装目录 + 测试」。
                                    装了但不在 PATH/常见目录（便携版、非默认盘、scoop）的用户
                                    以前只有「重装」一条路；现在填目录就能就地验。 */}
                                <ul className="mt-2 grid gap-2">
                                  {missingRows.map((c) => {
                                    const check = dirChecks[c.id];
                                    const busy = check?.status === "testing";
                                    const choosing = picking[c.id] === true;
                                    const notice = pickNotices[c.id];
                                    const draft = cliDirs[c.id] ?? "";
                                    return (
                                      <li key={c.id} className="rounded-lg border border-border/60 bg-surface/30 p-2.5">
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="min-w-0">
                                            <span className="block truncate text-xs font-medium text-muted">{c.name}</span>
                                            {c.id === "opencode" && (
                                              <span className="mt-0.5 block text-[11px] leading-relaxed text-faint">
                                                {t("config.loomyMissingOpencodeWhy")}
                                              </span>
                                            )}
                                          </span>
                                          <a
                                            href={c.url}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="flex shrink-0 items-center gap-1 text-xs text-brand-text hover:underline max-sm:min-h-[44px]"
                                          >
                                            {t("config.aiToolInstallLink")}
                                            <ExternalLink className="size-3 shrink-0" />
                                          </a>
                                        </div>
                                        <div className="mt-2 flex items-center gap-1.5">
                                          <input
                                            type="text"
                                            value={draft}
                                            onChange={(e) => {
                                              setCliDirs((prev) => ({ ...prev, [c.id]: e.target.value }));
                                              clearDirCheck(c.id);
                                              clearPickNotice(c.id);
                                              touch("cliDirs");
                                            }}
                                            placeholder={t("config.cliDirPlaceholder")}
                                            aria-label={`${c.name} · ${t("config.cliDirTitle")}`}
                                            spellCheck={false}
                                            className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 font-mono text-xs text-foreground outline-none transition-colors placeholder:text-faint focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40 max-sm:min-h-[44px]"
                                          />
                                          {/* ADR-0097 决议 9：点这里弹系统文件夹对话框。做成图标按钮是为了
                                              在手机窄屏上给路径输入框留出可读宽度；语义由 aria-label 补全。 */}
                                          <button
                                            type="button"
                                            onClick={() => void pickCliDir(c.id)}
                                            disabled={choosing}
                                            aria-label={`${t("config.cliDirBrowse")} · ${c.name}`}
                                            title={t("config.cliDirBrowse")}
                                            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px] max-sm:min-w-[44px]"
                                          >
                                            {choosing ? (
                                              <Loader2 className="size-3.5 animate-spin" />
                                            ) : (
                                              <FolderOpen className="size-3.5" />
                                            )}
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => void testCliDir(c.id)}
                                            disabled={busy || !draft.trim()}
                                            aria-label={`${t("config.cliDirTest")} · ${c.name}`}
                                            className="inline-flex min-w-[84px] shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                                          >
                                            {busy ? t("config.cliDirTesting") : t("config.cliDirTest")}
                                          </button>
                                        </div>
                                        {/* 常驻 live region：只在有结果时成形，空状态下 sr-only——
                                            否则读屏用户在按钮变「测试中…」后收不到任何结论。
                                            目录对话框的回执（不支持/正在选择/超时）也落在这里：
                                            一个引擎一行只该有一个会说话的结论。 */}
                                        <p
                                          role="status"
                                          aria-live="polite"
                                          className={cn(
                                            "break-all font-mono text-xs leading-relaxed",
                                            check?.status === "done"
                                              ? check.ok
                                                ? "mt-1.5 text-emerald-700 dark:text-emerald-400"
                                                : "mt-1.5 text-amber-700 dark:text-amber-400"
                                              : notice
                                                ? "mt-1.5 font-sans text-amber-700 dark:text-amber-400"
                                                : "sr-only",
                                          )}
                                        >
                                          {check?.status === "done"
                                            ? check.ok
                                              ? t("config.cliDirOk", { path: check.path ?? "", version: check.version ?? "" })
                                              : dirCheckText(check)
                                            : (notice ?? "")}
                                        </p>
                                      </li>
                                    );
                                  })}
                                </ul>
                                <p className="mt-2 text-xs leading-relaxed text-faint">{t("config.cliDirSaveHint")}</p>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                      {/* 右列：模型（沿用 CLI 自带模型目录；无目录时如实说明而非留空） */}
                      <div>
                        {loomyVaultLoading && (
                          <div className="flex items-center gap-2 text-sm text-muted">
                            <Loader2 className="size-4 animate-spin" /> {t("config.accountLoading")}
                          </div>
                        )}
                        {isLoomy && loomyVaultFailed && (
                          <>
                            <p className="rounded-xl border border-border bg-surface/50 p-4 text-[11px] leading-relaxed text-faint">
                              {t("config.vaultLoadFailed")}
                            </p>
                            <button
                              type="button"
                              onClick={() => void refreshLoomyAccounts()}
                              disabled={loomyAccountBusy}
                              className="mt-2 cursor-pointer rounded-lg border border-border bg-surface px-2.5 py-1 text-[11px] text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                            >
                              {t("config.accountRetry")}
                            </button>
                          </>
                        )}
                        {isLoomy && !loomyVaultLoading && !loomyVaultFailed && loomyAccounts.length === 0 && (
                          <>
                            <span className="mb-1 block text-xs font-semibold uppercase tracking-[0.18em] text-muted">
                              {t("config.model")}
                            </span>
                            <p className="mb-2 text-xs leading-relaxed text-faint">{t("config.loomyModelDesc")}</p>
                            <select
                              disabled
                              aria-label={t("config.model")}
                              className="w-full appearance-none rounded-xl border border-border bg-surface/60 px-4 py-3 text-sm text-faint"
                            >
                              <option value="">{t("config.loomyNeedAccount")}</option>
                            </select>
                            <p className="mt-2 text-[11px] leading-relaxed text-faint">{t("config.loomyNoAccountModelHint")}</p>
                          </>
                        )}
                        {!loomyModelBlocked && selectedCli && selectedCli.model?.options.length > 0 && (
                          <>
                            <SelectField
                              label={t("config.model")}
                              desc={isLoomy ? t("config.loomyModelDesc") : t("config.modelDesc")}
                              size="md"
                              value={picker?.model ?? model}
                              onChange={(v) => {
                                setModel(v);
                                setModelCliId(cliId);
                                touch("model");
                              }}
                            >
                              <option value="">
                                {isLoomy
                                  ? t("config.modelDefaultLoomy")
                                  : t("config.modelDefault", { model: selectedCli.model.default || t("config.modelAuto") })}
                              </option>
                              {(picker?.options ?? selectedCli.model.options).map((o) => (
                                <option key={o.id} value={o.id}>
                                  {o.label}
                                </option>
                              ))}
                            </SelectField>
                            {/* 单工具的模型目录刷新：与「作为参数传入」提示同行，
                                视觉是头部「重新检测」的降级档，不新增控件体系。 */}
                            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                              {selectedCli.model.flag && (
                                <p className="inline-flex items-center gap-1 text-[11px] text-faint">
                                  <Sparkles className="size-3" />
                                  <span className="font-mono">
                                    {isLoomy
                                      ? `${selectedCli.model.flag} ${picker?.model || selectedCli.model.default || ""}`.trim()
                                      : `${t("config.modelFlag")} ${selectedCli.model.flag}`}
                                  </span>
                                </p>
                              )}
                              {selectedCli.installed && (
                                <button
                                  type="button"
                                  onClick={() => void refreshModelsFor(cliId)}
                                  disabled={modelRefreshingFor !== null || rechecking}
                                  aria-label={`${t("config.modelRefresh")} · ${selectedCli.name}`}
                                  className="ml-auto flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-[11px] text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                                >
                                  <RefreshCw className={cn("size-3", modelRefreshingFor === cliId && "animate-spin")} />
                                  {modelRefreshingFor === cliId ? t("config.modelRefreshing") : t("config.modelRefresh")}
                                </button>
                              )}
                            </div>
                            {/* 常驻 live region：只在有结果时成形，空状态下 sr-only ——
                                读屏用户在按钮变「正在刷新…」后要能收到结论。 */}
                            <p
                              role="status"
                              aria-live="polite"
                              className={cn(
                                "text-[11px] leading-relaxed",
                                modelRefreshNotice?.cliId === cliId
                                  ? modelRefreshNotice.ok
                                    ? "mt-1.5 text-emerald-700 dark:text-emerald-400"
                                    : "mt-1.5 text-amber-700 dark:text-amber-400"
                                  : "sr-only",
                              )}
                            >
                              {modelRefreshNotice?.cliId === cliId
                                ? modelRefreshNotice.ok
                                  ? t("config.modelRefreshed", { name: selectedCli.name, count: modelRefreshNotice.count ?? 0 })
                                  : t("config.modelRefreshFailed")
                                : ""}
                            </p>
                            {currentModel && (
                              <div className="mt-3 flex items-center gap-2 rounded-lg border border-brand/30 bg-brand-soft/40 px-3 py-2 text-sm">
                                <Sparkles className="size-4 shrink-0 text-brand" />
                                <span className="text-muted">{t("config.currentModel")}</span>
                                <span className="min-w-0 truncate font-mono text-foreground">{currentModel}</span>
                              </div>
                            )}
                          </>
                        )}
                        {/* ADR-0052: a runtime whose catalogue is read from the CLI can
                            legitimately have none to show (not signed in / offline). Say
                            so instead of rendering nothing at all — a missing picker
                            with no explanation reads as a broken page. */}
                        {!loomyModelBlocked && selectedCli && selectedCli.model?.options.length === 0 && (
                          <>
                            <p className="rounded-xl border border-border bg-surface/50 p-4 text-[11px] leading-relaxed text-faint">
                              {t("config.modelUnavailable")}
                            </p>
                            {/* 「问不到不编造」正是刷新按钮最该出现的场景：刚登录/刚联网，
                                在这里刷一次就能就地长出下拉，不必全量重检。 */}
                            {selectedCli.installed && (
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => void refreshModelsFor(cliId)}
                                  disabled={modelRefreshingFor !== null || rechecking}
                                  aria-label={`${t("config.modelRefresh")} · ${selectedCli.name}`}
                                  className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-[11px] text-muted transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                                >
                                  <RefreshCw className={cn("size-3", modelRefreshingFor === cliId && "animate-spin")} />
                                  {modelRefreshingFor === cliId ? t("config.modelRefreshing") : t("config.modelRefresh")}
                                </button>
                              </div>
                            )}
                            <p
                              role="status"
                              aria-live="polite"
                              className={cn(
                                "text-[11px] leading-relaxed",
                                modelRefreshNotice?.cliId === cliId
                                  ? modelRefreshNotice.ok
                                    ? "mt-1.5 text-emerald-700 dark:text-emerald-400"
                                    : "mt-1.5 text-amber-700 dark:text-amber-400"
                                  : "sr-only",
                              )}
                            >
                              {modelRefreshNotice?.cliId === cliId
                                ? modelRefreshNotice.ok
                                  ? t("config.modelRefreshed", { name: selectedCli.name, count: modelRefreshNotice.count ?? 0 })
                                  : t("config.modelRefreshFailed")
                                : ""}
                            </p>
                          </>
                        )}
                      </div>
                    </div>
                    {/* Loomy 账号行：账号与密钥沿用「粘贴密钥」档里的 Loomy 多账号；
                        点行切换即调 /api/quick-config activate，三处入口共用使用中账号。 */}
                    {isLoomy && selectedCli?.installed && (
                      <div className="border-t border-border px-5 py-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-x-[18px] gap-y-2.5">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              aria-hidden
                              className="grid size-6 shrink-0 place-items-center rounded-full border border-border bg-surface-hover text-[11px] font-bold text-muted"
                            >
                              {loomyActive ? (loomyActive.name.trim()[0] || "L").toUpperCase() : "!"}
                            </span>
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="text-[11px] text-faint">{t("config.loomyAccountLabel")}</span>
                              <span
                                aria-hidden
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  loomyActive ? "bg-emerald-500" : "bg-amber-500",
                                )}
                              />
                              <span className="text-[13.5px] font-semibold text-foreground">
                                {loomyActive ? loomyActive.name : t("config.loomyNoAccount")}
                              </span>
                              <span className="text-[11.5px] text-faint">
                                ·{" "}
                                {loomyActive
                                  ? [
                                      loomyActive.accountLabel || loomyActive.masked,
                                      loomyActive.source === "local"
                                        ? t("config.loomyLocalSignedIn")
                                        : t("config.loomyManualAdded"),
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")
                                  : t("config.loomyNoAccountMeta")}
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {loomyActive ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void refreshLoomyAccounts()}
                                  disabled={loomyAccountBusy || rechecking}
                                  className="cursor-pointer rounded-lg border border-transparent px-2 py-1 text-xs text-faint transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                                >
                                  {loomyAccountBusy ? t("config.loomyRefreshingAccount") : t("config.loomyRefreshAccount")}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setLoomySwitcherOpen((v) => !v)}
                                  className="cursor-pointer rounded-lg border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted transition-colors hover:bg-surface-hover hover:text-foreground max-sm:min-h-[44px]"
                                >
                                  {loomySwitcherOpen ? t("config.loomyCollapseAccount") : t("config.loomySwitchAccount")}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  setMode("key");
                                  touch("mode");
                                }}
                                className="cursor-pointer rounded-lg border border-brand/55 bg-brand px-3 py-1 text-xs font-semibold text-brand-foreground transition-colors hover:bg-brand-200 max-sm:min-h-[44px]"
                              >
                                {t("config.loomyGoAdd")}
                              </button>
                            )}
                          </div>
                        </div>
                        {loomySwitcherOpen && loomyAccounts.length > 0 && (
                          <div
                            role="radiogroup"
                            aria-label={t("config.loomySwitchAccount")}
                            className="mt-2.5 overflow-hidden rounded-lg border border-border bg-surface"
                          >
                            {loomyAccounts.map((acc) => {
                              const active = loomyActive?.id === acc.id;
                              return (
                                <button
                                  key={acc.id}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  disabled={loomyAccountBusy}
                                  onClick={() => void activateLoomyAccount(acc.id)}
                                  className={cn(
                                    "flex w-full items-start gap-2.5 border-b border-border px-3 py-2.5 text-left transition-colors last:border-b-0 disabled:opacity-60",
                                    active ? "bg-brand-soft" : "hover:bg-brand/[0.04]",
                                  )}
                                >
                                  <span
                                    className={cn(
                                      "mt-[3px] grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]",
                                      active ? "border-brand" : "border-border",
                                    )}
                                  >
                                    {active && <span className="size-2 rounded-full bg-brand" />}
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="flex flex-wrap items-center gap-2">
                                      <span className="text-sm font-semibold text-foreground">{acc.name}</span>
                                      {active && (
                                        <span className="rounded-full border-[1.5px] border-brand bg-surface px-2 py-px text-[10px] font-bold tracking-wider text-brand-text">
                                          {t("config.vaultInUse")}
                                        </span>
                                      )}
                                      {acc.source && (
                                        <span className="rounded-full border border-border bg-surface px-2 py-px text-[10px] font-semibold tracking-wider text-muted">
                                          {t(acc.source === "local" ? "config.loomySourceLocal" : "config.loomySourceManual")}
                                        </span>
                                      )}
                                    </span>
                                    <span className="mt-0.5 block font-mono text-xs text-muted">
                                      {acc.accountLabel || acc.masked}
                                      {acc.model && <span className="font-sans"> · {acc.model}</span>}
                                    </span>
                                  </span>
                                </button>
                              );
                            })}
                            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11px] text-faint">
                              <span>{t("config.loomySwitchFoot")}</span>
                              <button
                                type="button"
                                onClick={() => {
                                  setLoomySwitcherOpen(false);
                                  setMode("key");
                                  touch("mode");
                                }}
                                className="font-semibold text-brand-text hover:underline"
                              >
                                {t("config.loomyManageAccounts")}
                              </button>
                            </div>
                          </div>
                        )}
                        {loomyAccountNotice && (
                          <p
                            role="status"
                            aria-live="polite"
                            className="mt-2 text-[11.5px] leading-relaxed text-amber-700 dark:text-amber-400"
                          >
                            {t(loomyAccountNotice === "switch-failed" ? "config.loomySwitchFailed" : "config.loomyRefreshFailed")}
                          </p>
                        )}
                      </div>
                    )}
                    {/* AI 引擎「当前账号」行（适配器驱动）：只有带账号适配器的引擎才
                        显示。账号是 CLI 自己的登录状态，页面只读身份、不存凭据；
                        切换账号在终端里走该 CLI 的官方 login，完成后回到这里刷新。 */}
                    {accountSupported && selectedCli?.installed && (
                      <div className="flex flex-wrap items-center justify-between gap-x-[18px] gap-y-2.5 border-t border-border px-5 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden
                            className="grid size-6 shrink-0 place-items-center rounded-full border border-border bg-surface-hover text-[11px] font-bold text-muted"
                          >
                            {accountMonogram}
                          </span>
                          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="text-[11px] text-faint">{t("config.accountLabel")}</span>
                            <span
                              aria-hidden
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                accountBusy
                                  ? "bg-faint/60"
                                  : accountOfCli?.status === "failed"
                                    ? "bg-amber-500"
                                    : accountOfCli?.loggedIn
                                      ? "bg-emerald-500"
                                      : "bg-faint",
                              )}
                            />
                            <span className="text-[13.5px] font-semibold text-foreground">
                              {accountBusy
                                ? t("config.accountLoading")
                                : accountOfCli?.status === "failed"
                                  ? t("config.accountUnreadable")
                                  : accountOfCli?.loggedIn
                                    ? (accountOfCli.name ?? t("config.accountLoggedIn"))
                                    : t("config.accountLoggedOut")}
                            </span>
                            {!accountBusy && accountOfCli?.status === "ready" && accountOfCli.loggedIn && accountMeta && (
                              <span className="text-[11.5px] text-faint">· {accountMeta}</span>
                            )}
                            {!accountBusy && accountOfCli?.status === "ready" && !accountOfCli.loggedIn && (
                              <span className="text-[11.5px] text-faint">· {t("config.accountLoggedOutHint")}</span>
                            )}
                            {!accountBusy && accountOfCli?.status === "failed" && (
                              <span className="text-[11.5px] text-faint">· {t("config.accountUnreadableHint")}</span>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            onClick={refreshCliAccount}
                            disabled={accountBusy || rechecking}
                            className="cursor-pointer rounded-lg border border-transparent px-2 py-1 text-xs text-faint transition-colors hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]"
                          >
                            {accountOfCli?.status === "failed" ? t("config.accountRetry") : t("config.accountRefresh")}
                          </button>
                          <button
                            type="button"
                            onClick={() => void switchCliAccount()}
                            className={cn(
                              "cursor-pointer rounded-lg border px-3 py-1 text-xs font-semibold transition-colors max-sm:min-h-[44px]",
                              accountOfCli?.status === "ready" && !accountOfCli.loggedIn
                                ? "border-brand/55 bg-brand text-brand-foreground hover:bg-brand-200"
                                : "border-border bg-surface text-muted hover:bg-surface-hover hover:text-foreground",
                            )}
                          >
                            {accountOfCli?.status === "ready" && !accountOfCli.loggedIn
                              ? t("config.accountSignIn")
                              : t("config.accountSwitch")}
                          </button>
                        </div>
                        {accountNotice && (
                          <p
                            role="status"
                            aria-live="polite"
                            className="basis-full text-[11.5px] leading-relaxed text-amber-700 dark:text-amber-400"
                          >
                            {t(accountNotice === "switched" ? "config.accountSwitched" : "config.accountSwitchFailed")}
                          </p>
                        )}
                      </div>
                    )}
                    {/* CodeBuddy：TUI 斜杠命令登录 + 多账号（每账号一个独立 home）。
                        账号切换/新增/终端登录都在这个面板里；身份只读不存凭据。 */}
                    {hasCliTui(cliId) && selectedCli?.installed && <CodebuddyAccountsPanel />}
                    {/* CodeArts（码道 CLI）：上传华为云 credentials.csv 的多账号面板；
                        切换账号后模型目录可能随账号变化，回调里顺带刷新该引擎模型列表。 */}
                    {cliId === "codearts" && selectedCli?.installed && (
                      <CodeartsAccountsPanel onAccountChanged={() => void refreshModelsFor("codearts")} />
                    )}
                    {/* 千问办公（QwenWorkCN）：登录态快照式多账号面板（千问办公只允许默认
                        userData 目录，不能多开独立窗口）；切换账号后模型目录可能随账号变化，
                        回调里顺带刷新该引擎模型列表。 */}
                    {cliId === "qwenwork" && selectedCli?.installed && (
                      <QwenworkAccountsPanel onAccountChanged={() => void refreshModelsFor("qwenwork")} />
                    )}
                  </div>
                  <p className="mt-2 text-[11px] leading-relaxed text-faint">
                    {isLoomy ? (
                      t("config.loomyEngineFoot")
                    ) : (
                      <>
                        {t("config.cliWorksWith")} {t("config.bestOn1")}{" "}
                        <span className="text-muted">Claude Code</span> {t("config.bestOn2")}
                      </>
                    )}
                  </p>
                  {/* 评估 / 重试时「选择 AI 工具」菜单的显示顺序：拖拽整行调整，
                      随统一保存落服务端（菜单每次打开读同一份）。只有一个已安装工具时不显示。 */}
                  {installed.length > 1 && (
                    <div className="mt-4 rounded-xl border border-border bg-surface">
                      <div className="flex items-start justify-between gap-3 px-[18px] pt-3.5 pb-2.5">
                        <div>
                          <p className="text-[13px] font-semibold text-foreground">{t("config.toolOrderTitle")}</p>
                          <p className="mt-0.5 text-[11.5px] leading-relaxed text-faint">{t("config.toolOrderDesc")}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setToolOrder([]);
                            touch("toolOrder");
                          }}
                          disabled={toolOrder.length === 0}
                          className="shrink-0 cursor-pointer text-[11.5px] text-brand-text hover:underline disabled:cursor-default disabled:text-faint disabled:no-underline disabled:opacity-55 max-sm:min-h-[44px]"
                        >
                          {t("config.toolOrderReset")}
                        </button>
                      </div>
                      <div className="grid gap-0.5 px-2 pb-2.5" aria-label={t("config.toolOrderTitle")}>
                        {orderedInstalled.map((c, idx) => {
                          const showMark = dropMark?.id === c.id && draggingToolId !== c.id;
                          return (
                            <div
                              key={c.id}
                              draggable
                              aria-label={t("config.toolOrderGripAria", { name: c.name })}
                              onDragStart={(e) => {
                                setDraggingToolId(c.id);
                                e.dataTransfer.effectAllowed = "move";
                                e.dataTransfer.setData("text/plain", c.id);
                              }}
                              onDragEnd={() => {
                                setDraggingToolId(null);
                                setDropMark(null);
                              }}
                              onDragOver={(e) => {
                                if (!draggingToolId || draggingToolId === c.id) return;
                                e.preventDefault();
                                e.dataTransfer.dropEffect = "move";
                                const r = e.currentTarget.getBoundingClientRect();
                                const after = e.clientY > r.top + r.height / 2;
                                setDropMark((prev) =>
                                  prev && prev.id === c.id && prev.after === after ? prev : { id: c.id, after },
                                );
                              }}
                              onDrop={(e) => {
                                if (!draggingToolId || draggingToolId === c.id) return;
                                e.preventDefault();
                                const r = e.currentTarget.getBoundingClientRect();
                                dropToolOn(c.id, e.clientY > r.top + r.height / 2);
                              }}
                              className={cn(
                                "relative flex cursor-grab items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 transition-colors select-none active:cursor-grabbing",
                                draggingToolId === c.id ? "bg-surface-hover opacity-40" : "hover:bg-surface-hover",
                              )}
                            >
                              {showMark && (
                                <span
                                  aria-hidden
                                  className={cn(
                                    "pointer-events-none absolute inset-x-2 h-0.5 rounded bg-brand",
                                    dropMark?.after ? "-bottom-px" : "-top-px",
                                  )}
                                />
                              )}
                              <GripVertical className="size-3.5 shrink-0 text-faint" aria-hidden />
                              <span className="w-4 shrink-0 text-right font-mono text-[11px] text-faint tabular-nums">
                                {idx + 1}
                              </span>
                              <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-1.5 text-[12.5px] font-medium text-foreground">
                                {c.name}
                                {c.version && (
                                  <span className="font-mono text-[10px] font-normal text-faint">{`v${c.version}`}</span>
                                )}
                                {c.id === savedCliId && (
                                  <span className="shrink-0 rounded-md bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium text-brand-text">
                                    {t("config.toolOrderCurrentBadge")}
                                  </span>
                                )}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                      <div className="flex items-center justify-between gap-2.5 border-t border-border px-[18px] py-2.5 text-[10.5px] text-faint">
                        {dirty.has("toolOrder") ? (
                          <span className="inline-flex items-center gap-1.5 font-medium text-brand-text">
                            <span className="size-1.5 rounded-full bg-brand" aria-hidden />
                            {t("config.toolOrderDirty")}
                          </span>
                        ) : (
                          <span />
                        )}
                        <span>{t("config.toolOrderFoot")}</span>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {mode === "key" && (
            <div className="space-y-4">
              <div className="rounded-xl border border-border bg-surface/50 p-4">
                <p className="text-xs leading-relaxed text-faint">{t("config.quickEvalDesc")}</p>
                {/* ADR-0083 决议 1：密钥束心智一句话说明——选一把 = 整套属性一起切。 */}
                <p className="mt-1.5 text-xs leading-relaxed text-faint">{t("config.vaultBundleHint")}</p>
              </div>
              {/* provider 顶部大卡行已删：provider 是一把密钥自己的属性，在添加/编辑表单里选。 */}
              <KeyVaultCard />
            </div>
          )}

          {mode === "manual" && (
            <div className="rounded-xl border border-dashed border-border bg-surface/30 p-4 text-sm text-muted">
              {t("config.manualDesc")}
            </div>
          )}

          {/* 每个 AI 工具并发上限：每个 AI 工具同时运行的评估 CLI 子进程数量上限，
              多选 N 个工具时总并发为 N × 该值（单卡/批量/浏览器扩展共用同一个服务端并发池）。
              原型规则「纯数值选择 → <select> 下拉」，与 AI 工具/模型共用同一 SelectField。 */}
          <div className="mt-4">
            <SelectField
              layout="row"
              label={t("config.concurrencyTitle")}
              desc={t("config.concurrencyDesc")}
              value={String(concurrencyPool)}
              onChange={(v) => {
                const n = parseInt(v, 10);
                setConcurrencyPool(Number.isFinite(n) && n >= 1 ? n : CONCURRENCY_POOL_DEFAULT);
                touch("concurrencyPool");
              }}
            >
              {[
                ...(CONCURRENCY_OPTIONS.includes(concurrencyPool)
                  ? CONCURRENCY_OPTIONS
                  : [...CONCURRENCY_OPTIONS, concurrencyPool].sort((a, b) => a - b)),
              ].map((n) => (
                <option key={n} value={String(n)}>
                  {n}
                </option>
              ))}
            </SelectField>
            <p className="mt-2 text-xs text-faint">{t("config.concurrencyNote")}</p>
          </div>

          {/* 地图服务（ADR-0105）：三把高德 Key 独立保存，不参与底部统一保存条。 */}
          <MapServiceCard />
        </Section>

        {/* ② 扫描采集（● 统一保存） */}
        <Section id="scan" title={t("config.navScan")} desc={t("config.secScanDesc")} enter={flashId === "scan"}>
          <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr))]">
            <div className="rounded-xl border border-border bg-surface p-4">
              <span className="block text-[13px] font-semibold text-foreground">{t("config.scanSourceTitle")}</span>
              <p className="mb-3 mt-0.5 text-xs leading-relaxed text-faint">{t("config.scanSourceDesc")}</p>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {SCAN_SOURCES.map((s) => {
                  const on = scanSource.includes(s);
                  return (
                    <button
                      key={s}
                      type="button"
                      onClick={() => {
                        // 至少保留一个启用引擎，避免扫描 tab 无子 tab 可用。
                        const next = on ? scanSource.filter((x) => x !== s) : [...scanSource, s];
                        setScanSource(cleanScanSources(next));
                        touch("scanSource");
                      }}
                      aria-pressed={on}
                      className={cn(
                        "rounded-xl border px-3.5 py-3 text-left transition-colors",
                        on ? "border-brand/50 bg-brand-soft" : "border-border bg-surface/50 hover:bg-surface-hover",
                      )}
                    >
                      <span className="block text-sm font-medium text-foreground">
                        {s === "ats" ? t("config.scanSourceAts") : t("config.scanSourceBsk")}
                      </span>
                      <span className="mt-1 block text-xs text-faint">
                        {s === "ats" ? t("config.scanSourceAtsDesc") : t("config.scanSourceBskDesc")}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-surface p-4">
              <span className="block text-[13px] font-semibold text-foreground">{t("config.scanMaxTitle")}</span>
              <p className="mb-2 mt-0.5 text-xs leading-relaxed text-faint">{t("config.scanMaxDesc")}</p>
              <div className="flex flex-col">
                {/* 展示顺序对齐原型：猎聘(1200) 置顶（其默认值是该区要点）→ BOSS直聘 → 智联招聘 → 前程无忧。
                    数据 key 与 scan-max.mjs 白名单不变，仅固定渲染顺序，不再跟随 Object.keys 的插入序。 */}
                {(["liepin", "zhipin", "zhaopin", "51job"] as BrowserSourceId[]).map((src, i) => {
                  const label =
                    src === "zhipin" ? "BOSS直聘" : src === "liepin" ? "猎聘" : src === "zhaopin" ? "智联招聘" : "前程无忧";
                  return (
                    <div
                      key={src}
                      className={cn(
                        "flex items-center justify-between gap-4 py-2.5",
                        i > 0 && "border-t border-border",
                      )}
                    >
                      <span className="min-w-0 text-sm text-foreground">{label}</span>
                      <input
                        type="number"
                        min={1}
                        step={100}
                        value={scanMax[src]}
                        aria-label={`${label} · ${t("config.scanMaxTitle")}`}
                        onChange={(e) => {
                          const n = parseInt(e.target.value, 10);
                          const next = { ...scanMax };
                          next[src] = Number.isFinite(n) && n > 0 ? n : SCAN_MAX_DEFAULT[src];
                          setScanMax(next);
                          touch("scanMax");
                        }}
                        className="no-number-spin w-24 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-right text-sm tabular-nums text-foreground outline-none transition-colors focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40"
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </Section>

        {/* ③ 界面与交互（● 统一保存）——含从旧「申请与跟进」区迁入的未知雇主、申请按钮行为 */}
        <Section id="ui" title={t("config.navUi")} desc={t("config.secUiDesc")} enter={flashId === "ui"}>
          <div className="mb-4 flex items-center justify-between gap-4 rounded-xl border border-border bg-surface px-4 py-3">
            <span className="min-w-0">
              <span className="block text-sm font-medium text-foreground">{t("config.companyLogos")}</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-faint">{t("config.logosDesc")}</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={logos}
              aria-label={t("config.companyLogos")}
              onClick={() => {
                setLogos((v) => !v);
                touch("logos");
              }}
              className={cn(
                "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors",
                logos ? "border-brand bg-brand" : "border-border bg-surface-hover",
              )}
            >
              <span
                className={cn(
                  "absolute size-5 rounded-full bg-white shadow transition-transform",
                  logos ? "translate-x-[1.375rem]" : "translate-x-0.5",
                )}
              />
            </button>
          </div>

          <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))]">
            <div className="rounded-xl border border-border bg-surface p-4">
              <h3 className="font-display text-[17px] font-medium leading-tight text-landing">{t("config.defaultLangTitle")}</h3>
              <p className="mb-3 mt-1 text-xs leading-relaxed text-faint">{t("config.defaultLangDesc")}</p>
              <div className="grid gap-2.5">
                <RadioChoice
                  selected={defaultLang === "en"}
                  onSelect={() => setDefaultLang("en")}
                  title={t("config.langEnglish")}
                />
                <RadioChoice
                  selected={defaultLang === "zh"}
                  onSelect={() => setDefaultLang("zh")}
                  title={t("config.langChinese")}
                />
              </div>
              <p className="mt-3 text-[11px] text-faint">{t("config.immediateNote")}</p>
              <p className="mt-3 flex flex-wrap items-center gap-1 text-xs text-faint">
                {t("config.currentLang", {
                  lang: lang === "en" ? t("config.langEnglish") : t("config.langChinese"),
                })}
                {lang !== defaultLang && (
                  <button type="button" onClick={() => setLang(defaultLang)} className="text-brand hover:underline">
                    {t("config.switchNow")}
                  </button>
                )}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-surface p-4">
              <h3 className="font-display text-[17px] font-medium leading-tight text-landing">{t("config.unknownEmployerTitle")}</h3>
              <p className="mb-3 mt-1 text-xs leading-relaxed text-faint">{t("config.unknownEmployerDesc")}</p>
              {/* 未知雇主策略：并入「界面与交互」区的统一保存档位——选中只改草稿并计入
                  pending，点「保存设置」时由 save() 落库（本地镜像 + 服务端 /api/config 同步，
                  与 logos/applyBehavior 同路）。 */}
              <div className="grid gap-2.5">
                <RadioChoice
                  selected={unknownEmployer === "placeholder"}
                  onSelect={() => {
                    setUnknownEmployer("placeholder");
                    touch("unknownEmployer");
                  }}
                  title={t("config.unknownEmployerPlaceholder")}
                  desc={t("config.unknownEmployerPlaceholderDesc")}
                />
                <RadioChoice
                  selected={unknownEmployer === "agency"}
                  onSelect={() => {
                    setUnknownEmployer("agency");
                    touch("unknownEmployer");
                  }}
                  title={t("config.unknownEmployerAgency")}
                  desc={t("config.unknownEmployerAgencyDesc")}
                />
              </div>
              {policySyncFailed && (
                <p className="mt-2 text-xs text-amber-600 dark:text-amber-400" role="alert">
                  {t("config.unknownEmployerSyncFailed")}
                </p>
              )}
            </div>

            <div className="rounded-xl border border-border bg-surface p-4">
              <h3 className="font-display text-[17px] font-medium leading-tight text-landing">{t("config.applyBehaviorTitle")}</h3>
              <p className="mb-3 mt-1 text-xs leading-relaxed text-faint">{t("config.applyBehaviorDesc")}</p>
              <div className="grid gap-2.5">
                <RadioChoice
                  selected={applyBehavior === "link"}
                  onSelect={() => {
                    setApplyBehavior("link");
                    touch("applyBehavior");
                  }}
                  title={t("config.applyBehaviorLink")}
                  desc={t("config.applyBehaviorLinkDesc")}
                />
                <RadioChoice
                  selected={applyBehavior === "form"}
                  onSelect={() => {
                    setApplyBehavior("form");
                    touch("applyBehavior");
                  }}
                  title={t("config.applyBehaviorForm")}
                  desc={t("config.applyBehaviorFormDesc")}
                />
              </div>
            </div>
          </div>
        </Section>

        {/* ④ 定向规则（▣ 卡片内保存）：求职意向 + 薪资目标 + JD 评估规则 + 评估模式 */}
        <Section id="target" title={t("config.navTarget")} desc={t("config.secTargetDesc")} enter={flashId === "target"}>
          {/* 四张卡固定两两并排：求职意向｜薪资目标，JD 评估规则｜评估模式。
              JD 评估规则与评估模式都直接决定评估怎么跑，并排便于对照着改。
              列数必须跟着内容区的实际宽度走，不能用视口断点——1100px 以下侧栏隐藏、
              以上侧栏占 240px，同一个视口断点对应两种完全不同的内容宽。
              容器查询：<672px 一列（全宽竖排）；≥672px 两列（2×2，不留孤行）。 */}
          <div className="@container">
            {/* grid-cols-1 必须显式声明：缺省的隐式 auto 轨道最小尺寸是子项的
                min-content，四张设置卡里固定宽控件（原型行的 w-32/w-28 等）会把
                整列撑到 ~540px，在 390 视口直接溢出被裁（UI 审计 FAIL #6）。
                grid-cols-1 = minmax(0,1fr)，轨道可收缩，卡随容器宽走。 */}
            <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
              <JobTargetSettings />
              <SalaryTargetSettings />
              <JdRulesSettings />
              <MarketModeSettings />
            </div>
          </div>
        </Section>

        {/* ⑤ 跟进节奏（▣ 卡片内保存）：6 天数字段两组并排 */}
        <Section id="followup" title={t("config.navFollowup")} desc={t("config.secFollowupDesc")} enter={flashId === "followup"}>
          <CadenceSettings />
          <BatchFollowupSettings />
        </Section>

        {/* ⑥ Agent 技能（— 只读）：知情展示，不拦截任何功能 */}
        <Section id="skills" title={t("config.navSkills")} desc={t("config.skillsDesc")} enter={flashId === "skills"}>
          <SkillsPanel />
        </Section>

        {/* ⑦ 关于（— 只读）：版本信息 + 报告问题入口，从旧的左下角悬浮胶囊迁入 */}
        <Section id="about" title={t("config.navAbout")} desc={t("config.secAboutDesc")} enter={flashId === "about"}>
          <AboutPanel />
        </Section>
      </div>

      {/* 底部悬浮保存条：仅收「● 统一保存」三区。仅当视口内有统一保存区、或有待保存改动、
          或刚保存成功时显示；待保存数写进按钮文案；点保存后短暂「已保存」再归零。 */}
      <div
        className={cn(
          "fixed bottom-6 left-1/2 z-30 -translate-x-1/2 transition-[transform,width] duration-200 max-[640px]:w-[calc(100%-28px)]",
          showSaveBar ? "opacity-100" : "invisible translate-y-4 opacity-0",
        )}
      >
        <div className="flex items-center gap-2 rounded-xl bg-[#241b12] px-2 py-2 shadow-[0_14px_40px_rgb(30_20_5/0.30),0_2px_8px_rgb(30_20_5/0.20)] max-[640px]:w-full max-[640px]:justify-center">
          <button
            type="button"
            onClick={save}
            className="inline-flex items-center gap-2 rounded-[10px] bg-brand px-[18px] py-2.5 text-[13.5px] font-semibold text-brand-foreground transition-colors hover:bg-brand-200"
          >
            {saved ? <Check className="size-4" /> : <Save className="size-4" />}
            {saved
              ? t("config.saved")
              : pending > 0
                ? t("config.saveBarCount", { count: pending })
                : t("config.saveConfig")}
          </button>
          {mirrorFailed && (
            // ADR-0028 决议 3：服务端镜像丢写必须可见（#836 同教训）。
            <span className="pr-2 text-xs font-medium text-amber-300">{t("config.mirrorFailed")}</span>
          )}
        </div>
      </div>
    </div>
  );
}

/** 区段容器：id 供目录导航锚点 + IntersectionObserver 观察；serif 标题 + 简介。
 *  scroll-mt 让锚点跳转避开顶部（窄屏芯片栏 sticky）。`enter` 由目录点击触发：
 *  挂一次 section-enter 入场动画（globals.css），动画结束摘类，滚轮路过不重放。 */
function Section({
  id,
  title,
  desc,
  enter,
  children,
}: {
  id: string;
  title: string;
  desc?: string;
  enter?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className={cn("scroll-mt-24 pt-11 first:pt-0", enter && "section-enter")}>
      <h2 className="font-display text-[22px] font-medium tracking-tight text-landing">{title}</h2>
      {desc ? <p className="mb-3.5 mt-1 text-xs leading-relaxed text-faint">{desc}</p> : null}
      {children}
    </section>
  );
}

/** 统一「单选卡」控件：圆点 + 标题 + 可选说明。所有带标签的单选项（引擎模式、快评
 *  provider、默认语言、未知雇主、申请按钮行为）都走这里，视觉一致；多选（扫描方式）
 *  保留独立切换卡以区分。纯原生 <button> + aria-pressed，键盘/读屏交给原生按钮语义。 */
function RadioChoice({
  selected,
  onSelect,
  title,
  desc,
  disabled,
}: {
  selected: boolean;
  onSelect: () => void;
  title: string;
  desc?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      onClick={disabled ? undefined : onSelect}
      className={cn(
        "flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-left transition-colors",
        disabled
          ? "cursor-not-allowed border-border bg-surface/30 opacity-55"
          : selected
            ? "border-brand/50 bg-brand-soft"
            : "border-border bg-surface/50 hover:bg-surface-hover",
      )}
    >
      <span
        className={cn(
          "mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full border-2 transition-colors",
          selected && !disabled ? "border-brand" : "border-border",
        )}
      >
        <span className={cn("size-2 rounded-full bg-brand transition-opacity", selected ? "opacity-100" : "opacity-0")} />
      </span>
      <span className="min-w-0">
        <span className="block text-[13.5px] font-semibold text-foreground">{title}</span>
        {desc ? <span className="mt-0.5 block text-xs leading-relaxed text-faint">{desc}</span> : null}
      </span>
    </button>
  );
}

/** 本页所有下拉的统一实现：原生 <select> + 自绘箭头。用原生控件（而非自绘
 *  combobox）是因为它自带键盘/读屏支持与移动端原生选择器，本项目不需要原生
 *  控件给不了的能力。`size` 只区分页内两种既有的视觉档位，不引入第三套。
 *  `layout="row"` 把文案放左、下拉放右（原型 row-card），仍共用同一个
 *  relative 包装——保证全页只有一个自绘下拉实现。现用于：AI 工具、模型、并发上限。 */
function SelectField({
  label,
  desc,
  size = "md",
  layout = "stack",
  value,
  onChange,
  className,
  children,
}: {
  label: string;
  desc?: string;
  size?: "sm" | "md";
  layout?: "stack" | "row";
  value: string;
  onChange: (value: string) => void;
  className?: string;
  children: React.ReactNode;
}) {
  const id = useId();
  const selectBlock = (
    <div className="relative">
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={cn(
          "w-full appearance-none border border-border bg-surface/60 pr-9 text-sm text-foreground outline-none transition-colors focus:border-brand/50 focus-visible:ring-2 focus-visible:ring-brand/40",
          size === "sm" ? "rounded-lg px-3 py-2" : "rounded-xl px-4 py-3",
        )}
      >
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
    </div>
  );
  if (layout === "row") {
    return (
      <div
        className={cn(
          "flex items-center justify-between gap-5 rounded-xl border border-border bg-surface px-4 py-3",
          className,
        )}
      >
        <div className="min-w-0">
          <label htmlFor={id} className="block text-[13px] font-semibold text-foreground">
            {label}
          </label>
          {desc ? <p className="mt-0.5 text-xs leading-relaxed text-faint">{desc}</p> : null}
        </div>
        <div className="w-28 shrink-0">{selectBlock}</div>
      </div>
    );
  }
  return (
    <div className={className}>
      <label
        htmlFor={id}
        className="mb-1 block text-xs font-semibold uppercase tracking-[0.18em] text-muted"
      >
        {label}
      </label>
      {desc ? <p className="mb-2 text-xs leading-relaxed text-faint">{desc}</p> : null}
      {selectBlock}
    </div>
  );
}
