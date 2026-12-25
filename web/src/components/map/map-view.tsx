"use client";

// 地图页（ADR-0105）。数据来自 /api/map/overview；高德 JS API 只负责底图渲染，
// POI 匹配与驾车路径规划都走服务端代理。用户位置与驾车缓存只存浏览器 localStorage。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Compass,
  Crosshair,
  DownloadCloud,
  ExternalLink,
  EyeOff,
  FileText,
  Info,
  ListChecks,
  Loader2,
  Map as MapIcon,
  MapPin,
  MapPinOff,
  Maximize,
  Minus,
  Pause,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { useJobs } from "@/components/jobs/job-store";
import { normalizeUrl } from "@/lib/core/url-key.mjs";
import {
  ALL_STATUSES,
  DURATION_FILTERS,
  IN_PROGRESS_STATUSES,
  STATUS_LABELS,
  WINDOW_DAYS,
  buildListRows,
  cityFromLocation,
  clusterGrid,
  clusterPoints,
  countByLayer,
  expandVariants,
  filterVariants,
  formatDrivingMinutes,
  formatKm,
  haversineKm,
  isJobMissingForMap,
  nextPoiLookupKey,
  poiKeysToReset,
  poiLookupKeys,
  poiLookupStatus,
  prefilterNearby,
  wgs84ToGcj02,
  normalizeMapLayer,
  normalizeReportId,
  findJobByReportId,
  routeCacheKey,
} from "@/lib/map/map-core.mjs";
import {
  formatCaptureClock,
  formatCaptureDuration,
  formatCaptureFinished,
  formatCapturePeriod,
} from "@/lib/map/map-capture.mjs";

/* eslint-disable @typescript-eslint/no-explicit-any */

type Layer = "new" | "evaluated" | "applied";

type ManualLocation = {
  location: string;
  district?: string;
  poiName?: string;
  address?: string;
  lng: number;
  lat: number;
};

type MapJob = {
  id: string;
  layer: Layer;
  url: string;
  company: string;
  role: string;
  n?: string;
  location: string;
  locations: string[];
  salary?: string;
  source?: string;
  postedAt?: string;
  postedDays?: number;
  status?: string;
  score?: string;
  reportNum?: string;
  manual?: ManualLocation | null;
};

type MapConfig = {
  configured: boolean;
  jsKey: string;
  securityCode: string;
  missing: string[];
  missingLabels: string[];
};

type PoiCandidate = {
  poiId?: string;
  name: string;
  address: string;
  district: string;
  city: string;
  province?: string;
  lng: number;
  lat: number;
};

type PoiInfo = { lng: number; lat: number; name?: string; poiName?: string; address?: string; district?: string; city?: string };

type Variant = {
  id: string;
  jobId: string;
  layer: Layer;
  url: string;
  company: string;
  role: string;
  n?: string;
  location: string;
  locations?: string[];
  salary?: string;
  source?: string;
  postedAt?: string;
  postedDays?: number;
  status?: string;
  score?: string;
  reportNum?: string;
  manual?: boolean;
  poiName?: string;
  poiAddress?: string;
  poiDistrict?: string;
  destination: { lng: number; lat: number } | null;
  straightKm?: number | null;
  drivingMinutes?: number | null;
  drivingKm?: number | null;
};

type ListRow = { jobId: string; representative: Variant; variants: Variant[] };

type Origin = { lng: number; lat: number; label: string };

type RouteRec = { minutes: number; km: number; at: number };

type CaptureResultItem = {
  url: string;
  layer: Layer;
  company: string;
  role: string;
  ok: boolean;
  location: string;
  error: string;
  source?: string;
  at?: string;
};

type CaptureRun = {
  startedAt: string;
  finishedAt: string;
  total: number;
  succeeded: number;
  failed: number;
  results: CaptureResultItem[];
};

type ExcludedJob = {
  key: string;
  url: string;
  id: string;
  company: string;
  role: string;
  layer: Layer;
  reportNum?: string;
  at: string;
};

type CaptureResultTab = "fail" | "ok" | "all";
type ToastAction = { label: string; onClick: () => void };

type CaptureStatus = {
  state: "idle" | "running" | "paused" | "done";
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  current?: { url: string; company: string; role: string; layer: string } | null;
  elapsedMs?: number | null;
  avgTaskMs?: number | null;
  remainingMs?: number | null;
  etaAt?: string | null;
  errors?: { url: string; role: string; error: string }[];
  lastRun?: CaptureRun | null;
};

type EditModal = {
  mode: "relocate" | "fill" | "origin";
  job?: MapJob;
  title: string;
  subtitle: string;
  initialKeyword: string;
};

type FailModal = {
  scope: "poi" | "route";
  message: string;
  info?: string;
  infocode?: string;
  quota?: boolean;
  time: string;
  retry: () => void;
};

type EvalFail = { job: MapJob; message: string };

const ORIGIN_KEY = "career-ops:map-origin";
const ROUTE_CACHE_KEY = "career-ops:map-route-cache";
const ROUTE_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_CENTER: [number, number] = [113.6254, 34.7466];
// 高德个人开发者 Web 服务 QPS 较低：POI / 驾车请求按最小间隔串行发送，
// 命中并发/QPS 限制（10019/10021/CUQPS）时退避重试，不直接打断批次。
const AMAP_MIN_GAP_MS = 400;
const AMAP_QPS_RETRIES = 4;
// 缩放停稳后重建聚合点的延迟：覆盖高德 wheel 事件到 zoomend 的动画延迟，
// 连续滚轮期间不重建，停手约 250ms 后一次性更新聚合。
const MARKER_RESYNC_DELAY_MS = 250;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function paceWait(lastAt: number, minGap = AMAP_MIN_GAP_MS): number {
  return Math.max(0, minGap - (Date.now() - lastAt));
}

function isAmapTransientLimit(data: { infocode?: string; info?: string } | null): boolean {
  const infocode = String(data?.infocode || "");
  const info = String(data?.info || "");
  return infocode === "10019" || infocode === "10021" || /CUQPS|TOO_FREQUENT/i.test(info);
}

let amapPromise: Promise<any> | null = null;
let amapLoadedFor: string | null = null;

function loadAmapSdk(jsKey: string, securityCode: string): Promise<any> {
  const w = window as unknown as { AMap?: any; _AMapSecurityConfig?: unknown };
  const token = `${jsKey}:${securityCode}`;
  if (w.AMap?.Map && amapLoadedFor === token) return Promise.resolve(w.AMap);
  if (amapPromise && amapLoadedFor === token) return amapPromise;
  amapLoadedFor = token;
  w._AMapSecurityConfig = { securityJsCode: securityCode };
  amapPromise = new Promise((resolve, reject) => {
    const existing = document.getElementById("career-ops-amap-sdk");
    if (existing) existing.remove();
    if (w.AMap?.Map) {
      resolve(w.AMap);
      return;
    }
    const s = document.createElement("script");
    s.id = "career-ops-amap-sdk";
    s.async = true;
    s.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(jsKey)}`;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      s.remove();
      reject(new Error("高德地图脚本加载超时"));
    }, 15000);
    s.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (w.AMap?.Map) resolve(w.AMap);
      else reject(new Error("高德地图脚本已加载但未初始化"));
    };
    s.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("无法加载高德地图脚本，请检查网络或 JS API Key"));
    };
    document.head.appendChild(s);
  });
  amapPromise.catch(() => {
    amapPromise = null;
    amapLoadedFor = null;
  });
  return amapPromise;
}

function isDarkNow(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark");
}

function readOrigin(): Origin | null {
  try {
    const raw = JSON.parse(localStorage.getItem(ORIGIN_KEY) || "null");
    if (raw && Number.isFinite(Number(raw.lng)) && Number.isFinite(Number(raw.lat))) {
      return { lng: Number(raw.lng), lat: Number(raw.lat), label: String(raw.label || "当前位置") };
    }
  } catch {
    /* 坏缓存按未定位处理 */
  }
  return null;
}

function writeOrigin(origin: Origin | null) {
  try {
    if (origin) localStorage.setItem(ORIGIN_KEY, JSON.stringify(origin));
    else localStorage.removeItem(ORIGIN_KEY);
  } catch {
    /* 隐私模式等禁用存储时忽略 */
  }
}

function readRouteCache(): Record<string, RouteRec> {
  try {
    const raw = JSON.parse(localStorage.getItem(ROUTE_CACHE_KEY) || "{}");
    const out: Record<string, RouteRec> = {};
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw as Record<string, RouteRec>)) {
        if (v && Number.isFinite(Number(v.minutes)) && Number.isFinite(Number(v.km)) && Number.isFinite(Number(v.at))) {
          out[k] = { minutes: Number(v.minutes), km: Number(v.km), at: Number(v.at) };
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeRouteCache(cache: Record<string, RouteRec>) {
  try {
    localStorage.setItem(ROUTE_CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* ignore quota */
  }
}

function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function statusLabel(status?: string): string {
  return (STATUS_LABELS as Record<string, string>)[status || ""] || status || "";
}

function statusClass(status?: string): string {
  const s = String(status || "Applied");
  if (s === "Evaluated") return "st-evaluated";
  return IN_PROGRESS_STATUSES.includes(s as never) ? `st-${s.toLowerCase()}` : "st-applied";
}

function layerLabel(layer?: string): string {
  if (layer === "new") return "新岗位";
  if (layer === "evaluated") return "已评估";
  return "已申请";
}

function candidateLocation(c: PoiCandidate): string {
  const text = [c.district || c.city, c.address].filter(Boolean).join(" · ").trim();
  return (text || c.name || c.city || "已选位置").slice(0, 78);
}

function candidateTitle(c: PoiCandidate): string {
  return c.name || candidateLocation(c);
}

function clockNow(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function postedLabel(days?: number): string {
  const n = Number(days) || 0;
  if (n <= 0) return "今天";
  if (n === 1) return "昨天";
  return `${n} 天前`;
}

export function MapView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const deepReportParam = (searchParams.get("report") || "").trim();
  const { jobs: workerJobs, startJob } = useJobs();

  const [jobs, setJobs] = useState<MapJob[]>([]);
  const [config, setConfig] = useState<MapConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [updatedAt, setUpdatedAt] = useState("");
  const [mapLoadError, setMapLoadError] = useState("");
  const [sdkRetryTick, setSdkRetryTick] = useState(0);
  const [amapReady, setAmapReady] = useState(false);

  const [layers, setLayers] = useState({ new: true, evaluated: true, applied: true });
  const [duration, setDuration] = useState(0);
  const [windowDays, setWindowDays] = useState(7);
  const [query, setQuery] = useState("");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
  const [missingOnly, setMissingOnly] = useState(false);
  const [removedOpen, setRemovedOpen] = useState(false);
  const [excluded, setExcluded] = useState<ExcludedJob[]>([]);
  const [bannerDismissed, setBannerDismissed] = useState(false);

  const [origin, setOrigin] = useState<Origin | null>(null);
  const [geoStatus, setGeoStatus] = useState<"idle" | "requesting" | "ok" | "denied" | "unavailable">("idle");

  const [poiByKey, setPoiByKey] = useState<Record<string, PoiInfo | null>>({});
  const [poiTick, setPoiTick] = useState(0);
  const [routeDisabled, setRouteDisabled] = useState(false);
  const [poiDisabled, setPoiDisabled] = useState(false);
  const [routes, setRoutes] = useState<Record<string, RouteRec>>({});

  const [capture, setCapture] = useState<CaptureStatus>({ state: "idle", total: 0, completed: 0, succeeded: 0, failed: 0 });
  const [resultModalOpen, setResultModalOpen] = useState(false);
  const [resultTab, setResultTab] = useState<CaptureResultTab>("fail");
  const [resultQuery, setResultQuery] = useState("");
  const [fetchingIds, setFetchingIds] = useState<Set<string>>(new Set());
  const [evaluatingIds, setEvaluatingIds] = useState<Set<string>>(new Set());

  const [editModal, setEditModal] = useState<EditModal | null>(null);
  const [editSearch, setEditSearch] = useState("");
  const [editCandidates, setEditCandidates] = useState<PoiCandidate[]>([]);
  const [editSelected, setEditSelected] = useState(0);
  const [editStatus, setEditStatus] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [editMessage, setEditMessage] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  const [failModal, setFailModal] = useState<FailModal | null>(null);
  const [evalFail, setEvalFail] = useState<EvalFail | null>(null);
  const [pickJob, setPickJob] = useState<MapJob | null>(null);
  const [toast, setToast] = useState<{ text: string; action?: ToastAction; seq: number } | null>(null);

  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const originRef = useRef<Origin | null>(null);
  originRef.current = origin;
  const jobsRef = useRef<MapJob[]>([]);
  jobsRef.current = jobs;
  const geoAskedRef = useRef(false);

  const mapElRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<any>(null);
  const markersRef = useRef<any[]>([]);
  const markerZoomRef = useRef(12);
  const markerZoomBucketRef = useRef(clusterGrid(12));
  const markerResyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncMarkersRef = useRef<() => void>(() => {});
  const userMarkerRef = useRef<any>(null);
  const selectedVariantRef = useRef<string | null>(null);
  selectedVariantRef.current = selectedVariantId;

  const poiByKeyRef = useRef<Record<string, PoiInfo | null>>({});
  poiByKeyRef.current = poiByKey;
  const poiInFlightRef = useRef<Set<string>>(new Set());
  const poiPumpingRef = useRef(false);
  const poiDisabledRef = useRef(false);
  const neededPoisRef = useRef<{ key: string; company: string; location: string }[]>([]);

  const variantsRef = useRef<Variant[]>([]);
  const routeCacheRef = useRef<Record<string, RouteRec>>({});
  const routeQueueRef = useRef<string[]>([]);
  const routeQueuedRef = useRef<Set<string>>(new Set());
  const routeInFlightRef = useRef<Set<string>>(new Set());
  const routePumpingRef = useRef(false);
  const routeDisabledRef = useRef(false);
  const prefilterSigRef = useRef("");
  const poiLastRequestAtRef = useRef(0);
  const routeLastRequestAtRef = useRef(0);
  // 深链定位（/map?report=N）：定位完成后锁住地图中心，直到用户主动选点/选岗位/重新定位。
  const focusLockRef = useRef(false);
  const pendingFocusCenterRef = useRef(false);
  const pendingFocusScrollRef = useRef(false);
  const deepHandledRef = useRef("");

  const capturePrevRef = useRef<string>("idle");
  const editSeqRef = useRef(0);
  const pendingEvalRef = useRef<Map<string, MapJob>>(new Map());
  const pickJobRef = useRef<MapJob | null>(null);
  pickJobRef.current = pickJob;
  const pickJobSaveRef = useRef<(job: MapJob, lng: number, lat: number) => void>(() => {});

  const showToast = useCallback((text: string, actionOrUndo?: (() => void) | ToastAction) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    const action = typeof actionOrUndo === "function" ? { label: "撤销", onClick: actionOrUndo } : actionOrUndo;
    setToast({ text, action, seq: Date.now() });
    toastTimer.current = setTimeout(() => setToast(null), action ? 6500 : 3600);
  }, []);
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  /* ── 数据加载 ───────────────────────────────────────────────────────── */
  const loadOverview = useCallback(async (soft = false) => {
    if (!soft) setLoading(true);
    try {
      const r = await fetch("/api/map/overview", { cache: "no-store" });
      const data = (await r.json().catch(() => null)) as {
        jobs?: MapJob[];
        poi?: Record<string, PoiInfo | null>;
        excluded?: ExcludedJob[];
        config?: MapConfig;
        error?: string;
      } | null;
      if (!r.ok || !data) throw new Error(data?.error || `HTTP ${r.status}`);
      const prevJobs = jobsRef.current;
      const nextJobs = Array.isArray(data.jobs) ? data.jobs : [];
      setConfig(data.config || null);
      setJobs(nextJobs);
      setExcluded(Array.isArray(data.excluded) ? data.excluded : []);
      // 服务端已有 POI 缓存随总览一起下发，直接灌入本地状态；已缓存的键不再逐个请求。
      // 本次会话刚解析出的结果放在后面，避免被较旧的服务端缓存覆盖。
      const serverPoi =
        data.poi && typeof data.poi === "object" && !Array.isArray(data.poi) ? data.poi : {};
      const mergedPoi = { ...serverPoi, ...poiByKeyRef.current };
      // 补抓/改地点后旧地点/旧公司名负缓存作废，否则新详细地址会被旧 null 挡住、永远判缺地点。
      for (const key of poiKeysToReset(prevJobs, nextJobs, mergedPoi)) delete mergedPoi[key];
      poiByKeyRef.current = mergedPoi;
      setPoiByKey(mergedPoi);
      setLoadError(data.error || "");
      setUpdatedAt(clockNow());
    } catch {
      if (!soft) setLoadError("读取岗位数据失败，请刷新重试");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  // 评估 worker 完成后（无论从地图页还是其他入口派发），自动重拉总览让新评估岗位出现在地图上。
  useEffect(() => {
    const onDone = (event: Event) => {
      const detail = (event as CustomEvent).detail as { kind?: string } | undefined;
      if (detail?.kind === "evaluate" || detail?.kind === "batch-evaluate") void loadOverview(true);
    };
    window.addEventListener("co-job-done", onDone);
    return () => window.removeEventListener("co-job-done", onDone);
  }, [loadOverview]);

  /* ── 位置：读取本地记录；没有就请求一次定位 ─────────────────────────── */
  const applyOrigin = useCallback((next: Origin | null) => {
    // 手动选点/改位置后解除深链定位锁定，让地图中心跟随新的用户位置。
    focusLockRef.current = false;
    pendingFocusCenterRef.current = false;
    setOrigin(next);
    writeOrigin(next);
    if (next) setGeoStatus("ok");
    prefilterSigRef.current = "";
  }, []);

  const requestGeolocation = useCallback(
    (manualClick = false) => {
      if (typeof navigator === "undefined" || !navigator.geolocation) {
        setGeoStatus("unavailable");
        if (manualClick) showToast("当前浏览器不支持定位，请在弹窗里搜索或在地图上选点");
        return;
      }
      setGeoStatus("requesting");
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          // Geolocation 返回 WGS-84，高德地图与路径规划用 GCJ-02；不转换会偏移数百米。
          const gcj = wgs84ToGcj02(pos.coords.longitude, pos.coords.latitude);
          if (!gcj) {
            setGeoStatus(originRef.current ? "ok" : "denied");
            if (manualClick) showToast("定位结果无效，可搜索地点或在地图上点选");
            return;
          }
          const next: Origin = { lng: gcj.lng, lat: gcj.lat, label: "当前位置" };
          // 用户主动点「定位到我」时解除深链定位锁定；进入页面时的自动定位不覆盖深链定位。
          if (manualClick) {
            focusLockRef.current = false;
            pendingFocusCenterRef.current = false;
          }
          setOrigin(next);
          writeOrigin(next);
          setGeoStatus("ok");
          prefilterSigRef.current = "";
          if (manualClick) showToast("已定位到当前位置");
        },
        () => {
          setGeoStatus(originRef.current ? "ok" : "denied");
          if (manualClick) showToast("定位失败或未授权，可搜索地点或在地图上点选");
        },
        { enableHighAccuracy: true, timeout: 9000, maximumAge: 300000 },
      );
    },
    [showToast],
  );

  useEffect(() => {
    const saved = readOrigin();
    if (saved) {
      setOrigin(saved);
      setGeoStatus("ok");
    }
    // 进页即请求一次浏览器定位；失败时保留已保存的位置（如果有）。
    if (!geoAskedRef.current) {
      geoAskedRef.current = true;
      requestGeolocation(false);
    }
  }, [requestGeolocation]);

  useEffect(() => {
    const cache = readRouteCache();
    const fresh: Record<string, RouteRec> = {};
    const now = Date.now();
    for (const [k, v] of Object.entries(cache)) if (now - v.at < ROUTE_TTL_MS) fresh[k] = v;
    routeCacheRef.current = fresh;
    setRoutes(fresh);
  }, []);

  /* ── 变体、POI 匹配 ─────────────────────────────────────────────────── */
  const baseVariants = useMemo(() => expandVariants(jobs) as Variant[], [jobs]);

  const scopedBase = useMemo(
    () => filterVariants(baseVariants, { layers, windowDays, query, duration: 0 }) as Variant[],
    [baseVariants, layers, windowDays, query],
  );

  const neededPois = useMemo(() => {
    const map = new Map<string, { key: string; company: string; location: string }>();
    for (const v of scopedBase) {
      if (v.manual || v.destination || !v.location) continue;
      // 没有公司名的岗位不猜 POI，留给未定位区补抓或补地点。
      const keyword = v.company || "";
      if (!keyword) continue;
      const lookup = poiLookupKeys(keyword, v.location);
      if (!lookup.length) continue;
      // 取真正待查的键：详细地址键负缓存后要退回公司键，不能一直盯着已查过的地址键。
      const key = nextPoiLookupKey(keyword, v.location, poiByKey);
      if (!key) continue;
      if (!map.has(key)) map.set(key, { key, company: keyword, location: v.location });
    }
    return [...map.values()];
  }, [scopedBase, poiByKey]);

  const poiStats = useMemo(() => {
    const keys = new Set<string>();
    const doneKeys = new Set<string>();
    for (const v of scopedBase) {
      if (v.manual || v.destination || !v.location) continue;
      const keyword = v.company || "";
      if (!keyword) continue;
      const lookup = poiLookupKeys(keyword, v.location);
      if (!lookup.length) continue;
      const key = lookup[0];
      keys.add(key);
      if (poiLookupStatus(keyword, v.location, poiByKey) !== "pending") doneKeys.add(key);
    }
    return { total: keys.size, done: doneKeys.size };
  }, [scopedBase, poiByKey]);

  const pumpPoiQueue = useCallback(async () => {
    if (poiPumpingRef.current || poiDisabledRef.current) return;
    // 先改 ref 再提交 state：下一次循环立刻读得到新结果，不会在渲染提交前重复请求同一个键。
    const storePoi = (key: string, value: PoiInfo | null) => {
      poiByKeyRef.current = { ...poiByKeyRef.current, [key]: value };
      setPoiByKey(poiByKeyRef.current);
    };
    poiPumpingRef.current = true;
    try {
      for (;;) {
        if (poiDisabledRef.current) return;
        const next = neededPoisRef.current.find(
          (p) => !has(poiByKeyRef.current, p.key) && !poiInFlightRef.current.has(p.key),
        );
        if (!next) return;
        poiInFlightRef.current.add(next.key);
        try {
          let r: Response | null = null;
          let data: any = null;
          for (let attempt = 0; attempt <= AMAP_QPS_RETRIES; attempt += 1) {
            const wait = paceWait(poiLastRequestAtRef.current);
            if (wait > 0) await sleepMs(wait);
            poiLastRequestAtRef.current = Date.now();
            r = await fetch("/api/map/poi/resolve", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ company: next.company, location: next.location }),
            });
            data = (await r.json().catch(() => null)) as any;
            if (r.ok || !isAmapTransientLimit(data)) break;
            await sleepMs(900 * (attempt + 1));
          }
          if (!r || !r.ok) {
            if (r && (r.status === 409 || data?.code === "map_keys_missing" || String(data?.code || "").startsWith("amap"))) {
              poiDisabledRef.current = true;
              setPoiDisabled(true);
              const retry = () => {
                poiDisabledRef.current = false;
                setPoiDisabled(false);
                setFailModal(null);
                setPoiTick((t) => t + 1);
              };
              setFailModal({
                scope: "poi",
                message: data?.error || "高德服务请求失败",
                info: data?.info,
                infocode: data?.infocode,
                quota: Boolean(data?.quota),
                time: clockNow(),
                retry,
              });
              return;
            }
            storePoi(next.key, null);
            continue;
          }
          const value: PoiInfo | null = data?.found && data.poi ? (data.poi as PoiInfo) : null;
          storePoi(next.key, value);
        } catch {
          poiDisabledRef.current = true;
          setPoiDisabled(true);
          const retry = () => {
            poiDisabledRef.current = false;
            setPoiDisabled(false);
            setFailModal(null);
            setPoiTick((t) => t + 1);
          };
          setFailModal({
            scope: "poi",
            message: "高德服务网络异常，请检查网络后重试",
            info: "network",
            time: clockNow(),
            retry,
          });
          return;
        } finally {
          poiInFlightRef.current.delete(next.key);
        }
      }
    } finally {
      poiPumpingRef.current = false;
    }
  }, []);

  // 队列变了或重试后重新泵一次。poiTick 用于重试后即使队列没变也会重跑 effect。
  const neededSignature = useMemo(() => neededPois.map((p) => p.key).join("\n"), [neededPois]);
  useEffect(() => {
    neededPoisRef.current = neededPois;
    if (!config?.configured || mapLoadError) return;
    void pumpPoiQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [neededSignature, poiTick, config?.configured, mapLoadError]);

  // 同一时间只允许一个阻断弹窗；POI 失败弹窗出现时不再弹新的。
  useEffect(() => {
    if (!config?.configured || mapLoadError) return;
    if (neededPois.length === 0) return;
    void pumpPoiQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poiByKey, config?.configured, mapLoadError]);

  const placedVariants = useMemo(() => {
    return baseVariants.map((v) => {
      let destination = v.destination;
      let poiName = v.poiName || "";
      let poiAddress = v.poiAddress || "";
      let poiDistrict = v.poiDistrict || "";
      if (!destination) {
        const keyword = v.company || "";
        const lookup = keyword && v.location ? poiLookupKeys(keyword, v.location) : [];
        for (const key of lookup) {
          const poi = has(poiByKey, key) ? poiByKey[key] : null;
          if (!poi) continue;
          destination = { lng: Number(poi.lng), lat: Number(poi.lat) };
          poiName = poi.name || poi.poiName || "";
          poiAddress = poi.address || "";
          poiDistrict = poi.district || "";
          break;
        }
      }
      const straightKm = origin && destination ? haversineKm(origin, destination) : null;
      let drivingMinutes: number | null = null;
      let drivingKm: number | null = null;
      if (origin && destination) {
        const key = routeCacheKey(origin, destination);
        const rec = key ? routes[key] : undefined;
        if (rec && Date.now() - rec.at < ROUTE_TTL_MS) {
          drivingMinutes = rec.minutes;
          drivingKm = rec.km;
        }
      }
      return { ...v, destination, poiName, poiAddress, poiDistrict, straightKm, drivingMinutes, drivingKm };
    });
  }, [baseVariants, poiByKey, origin, routes]);

  variantsRef.current = placedVariants;

  const scopedVariants = useMemo(
    () => filterVariants(placedVariants, { layers, windowDays, query, duration }) as Variant[],
    [placedVariants, layers, windowDays, query, duration],
  );
  const locatedScoped = useMemo(() => scopedVariants.filter((v) => v.destination), [scopedVariants]);
  const rows = useMemo(() => buildListRows(locatedScoped) as ListRow[], [locatedScoped]);
  // 缺少地点视图只看缺少地点的岗位，地图上不保留定位点。
  const mapVariants = useMemo(() => (missingOnly ? [] : locatedScoped), [locatedScoped, missingOnly]);
  const rowByJob = useMemo(() => {
    const m = new Map<string, ListRow>();
    for (const r of rows) m.set(r.jobId, r);
    return m;
  }, [rows]);
  const counts = useMemo(
    () => countByLayer(jobs, { layers, windowDays, query, duration: 0 }) as { new: number; evaluated: number; applied: number },
    [jobs, layers, windowDays, query],
  );

  // 深链定位目标：按报告号匹配已评估/已申请图层岗位（reportNum 优先，tracker n 兜底）。
  const deepTargetJob = useMemo(
    () => (deepReportParam ? (findJobByReportId(jobs, deepReportParam) as MapJob | null) : null),
    [jobs, deepReportParam],
  );
  const deepTargetVariants = useMemo(
    () => (deepTargetJob ? baseVariants.filter((v) => v.jobId === deepTargetJob.id) : []),
    [baseVariants, deepTargetJob?.id],
  );
  const deepTargetWaiting = useMemo(() => {
    if (!deepTargetJob || poiDisabled) return false;
    return deepTargetVariants.some((v) => {
      if (v.manual || v.destination || !v.location || !v.company) return false;
      return poiLookupStatus(v.company, v.location, poiByKey) === "pending";
    });
  }, [deepTargetJob?.id, deepTargetVariants, poiByKey, poiDisabled]);

  const unlocatedJobs = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out: MapJob[] = [];
    for (const job of jobs) {
      if (job.layer === "new") {
        if (!layers.new || (Number(job.postedDays) || 0) > windowDays) continue;
      } else if (job.layer === "evaluated") {
        if (!layers.evaluated) continue;
      } else if (!layers.applied) continue;
      if (q) {
        const hay = [job.company, job.role, job.location, (job.locations || []).join(" "), job.source].filter(Boolean).join(" ").toLowerCase();
        if (!hay.includes(q)) continue;
      }
      if (isJobMissingForMap(job, baseVariants, poiByKey)) out.push(job);
    }
    return out;
  }, [jobs, layers, windowDays, query, baseVariants, poiByKey]);

  // 深链定位（/map?report=N）：目标岗位定位完成后才清除待处理标记，避免 POI 异步解析期间
  // 误判为缺少地点；缺少地点时切到「缺少地点」列表并定位到对应卡片。
  useEffect(() => {
    deepHandledRef.current = "";
  }, [deepReportParam]);

  useEffect(() => {
    if (!deepReportParam || loading || loadError) return;
    if (deepHandledRef.current === deepReportParam) return;
    if (config && (!config.configured || mapLoadError)) return;
    if (!config) return;
    if (!deepTargetJob) {
      deepHandledRef.current = deepReportParam;
      const target = normalizeReportId(deepReportParam);
      const excludedHit = excluded.find((rec) => {
        if (normalizeReportId(rec.reportNum) === target) return true;
        const id = String(rec.id || "");
        const rowId = id.startsWith("applied:") ? id.slice("applied:".length) : "";
        return Boolean(rowId) && normalizeReportId(rowId) === target;
      });
      if (excludedHit) {
        setRemovedOpen(true);
        showToast("该岗位已移出地图，可在「已移出地图」中恢复");
      } else {
        showToast("未在地图中找到该报告对应的岗位（可能不在图层或已移出地图）");
      }
      return;
    }
    // 确保目标岗位所在图层开启、没有筛选条件挡住定位，再等待 POI 匹配结果。
    const targetLayer = deepTargetJob.layer;
    if (!layers[targetLayer] || query.trim() || duration > 0 || missingOnly) {
      if (!layers[targetLayer]) setLayers((prev) => ({ ...prev, [targetLayer]: true }));
      if (query.trim()) setQuery("");
      if (duration > 0) setDuration(0);
      if (missingOnly) setMissingOnly(false);
      return;
    }
    if (deepTargetWaiting) return;
    const placedForTarget = placedVariants.filter((v) => v.jobId === deepTargetJob.id);
    if (!placedForTarget.some((v) => v.destination)) {
      deepHandledRef.current = deepReportParam;
      focusLockRef.current = true;
      pendingFocusCenterRef.current = false;
      pendingFocusScrollRef.current = true;
      setDuration(0);
      setQuery("");
      setSelectedVariantId(null);
      setSelectedJobId(deepTargetJob.id);
      setMissingOnly(true);
      showToast("该岗位缺少可定位地址，已切到「缺少地点」列表");
      return;
    }
    const row = rowByJob.get(deepTargetJob.id);
    if (!row) return;
    deepHandledRef.current = deepReportParam;
    focusLockRef.current = true;
    pendingFocusCenterRef.current = true;
    pendingFocusScrollRef.current = true;
    setMissingOnly(false);
    setSelectedJobId(deepTargetJob.id);
    setSelectedVariantId(row.representative.id);
    if (!row.representative.drivingMinutes) enqueueRoutesRef.current([row.representative.id]);
    const label = [deepTargetJob.company, deepTargetJob.role].filter(Boolean).join(" · ") || "该岗位";
    showToast(`已定位到 ${label} 的工作地点`);
  }, [
    deepReportParam, deepTargetJob, deepTargetWaiting, loading, loadError, config, mapLoadError,
    layers, query, duration, missingOnly, placedVariants, rowByJob, excluded, showToast,
  ]);

  // 深链定位把地图放大并居中到目标点位；只执行一次，之后用户可自由拖动地图。
  useEffect(() => {
    if (!pendingFocusCenterRef.current || !amapReady || !selectedVariantId) return;
    const map = mapRef.current;
    if (!map) return;
    const variant = placedVariants.find((v) => v.id === selectedVariantId);
    if (!variant?.destination) return;
    try { map.setZoomAndCenter(15, [variant.destination.lng, variant.destination.lat]); } catch { /* ignore */ }
    pendingFocusCenterRef.current = false;
  }, [amapReady, selectedVariantId, placedVariants]);

  // 深链定位后把列表滚动到高亮卡片，避免用户还要在长列表里手动找。
  useEffect(() => {
    if (!pendingFocusScrollRef.current || !selectedJobId) return;
    const card = document.querySelector(`.map-page [data-job-id="${CSS.escape(selectedJobId)}"]`);
    if (!card) return;
    card.scrollIntoView({ block: "center" });
    pendingFocusScrollRef.current = false;
  }, [selectedJobId, missingOnly, rows.length, unlocatedJobs.length]);

  /* ── 驾车路由队列 ───────────────────────────────────────────────────── */
  const cacheRoute = useCallback((key: string, rec: RouteRec) => {
    const next = { ...routeCacheRef.current, [key]: rec };
    routeCacheRef.current = next;
    writeRouteCache(next);
    setRoutes(next);
  }, []);

  const pumpRouteQueue = useCallback(async () => {
    if (routePumpingRef.current) return;
    routePumpingRef.current = true;
    try {
      while (routeQueueRef.current.length > 0) {
        if (routeDisabledRef.current) return;
        const id = routeQueueRef.current.shift() as string;
        routeQueuedRef.current.delete(id);
        const currentOrigin = originRef.current;
        const variant = variantsRef.current.find((v) => v.id === id);
        if (!currentOrigin || !variant?.destination) continue;
        const key = routeCacheKey(currentOrigin, variant.destination);
        if (!key) continue;
        const cached = routeCacheRef.current[key];
        if (cached && Date.now() - cached.at < ROUTE_TTL_MS) continue;
        if (routeInFlightRef.current.has(key)) continue;
        routeInFlightRef.current.add(key);
        try {
          let r: Response | null = null;
          let data: any = null;
          for (let attempt = 0; attempt <= AMAP_QPS_RETRIES; attempt += 1) {
            const wait = paceWait(routeLastRequestAtRef.current);
            if (wait > 0) await sleepMs(wait);
            routeLastRequestAtRef.current = Date.now();
            r = await fetch("/api/map/driving", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                origin: { lng: currentOrigin.lng, lat: currentOrigin.lat },
                destination: { lng: variant.destination.lng, lat: variant.destination.lat },
              }),
            });
            data = (await r.json().catch(() => null)) as any;
            if (r.ok || !isAmapTransientLimit(data)) break;
            await sleepMs(900 * (attempt + 1));
          }
          if (!r || !r.ok) {
            routeDisabledRef.current = true;
            setRouteDisabled(true);
            // 失败项与队列里尚未请求的项都保留给「重试」。
            const remaining = [id, ...routeQueueRef.current];
            routeQueueRef.current = [];
            routeQueuedRef.current.clear();
            const retry = () => {
              routeDisabledRef.current = false;
              setRouteDisabled(false);
              setFailModal(null);
              enqueueRoutesRef.current(remaining);
            };
            setFailModal({
              scope: "route",
              message: data?.error || "高德驾车请求失败",
              info: data?.info,
              infocode: data?.infocode,
              quota: Boolean(data?.quota),
              time: clockNow(),
              retry,
            });
            return;
          }
          const minutes = Number(data?.durationMinutes);
          const km = Number(data?.distanceMeters) / 1000;
          if (!Number.isFinite(minutes) || !Number.isFinite(km)) throw new Error("bad route response");
          cacheRoute(key, { minutes, km: Math.round(km * 10) / 10, at: Date.now() });
        } catch (err) {
          routeDisabledRef.current = true;
          setRouteDisabled(true);
          const remaining = [id, ...routeQueueRef.current];
          routeQueueRef.current = [];
          routeQueuedRef.current.clear();
          const retry = () => {
            routeDisabledRef.current = false;
            setRouteDisabled(false);
            setFailModal(null);
            enqueueRoutesRef.current(remaining);
          };
          setFailModal({
            scope: "route",
            message: "高德驾车服务网络异常，请检查网络后重试",
            info: err instanceof Error ? err.message : "network",
            time: clockNow(),
            retry,
          });
          return;
        } finally {
          routeInFlightRef.current.delete(key);
        }
      }
    } finally {
      routePumpingRef.current = false;
    }
  }, [cacheRoute]);

  const enqueueRoutes = useCallback(
    (ids: string[]) => {
      if (!originRef.current || routeDisabledRef.current) return;
      for (const id of ids) {
        if (!id || routeQueuedRef.current.has(id)) continue;
        routeQueuedRef.current.add(id);
        routeQueueRef.current.push(id);
      }
      void pumpRouteQueue();
    },
    [pumpRouteQueue],
  );
  const enqueueRoutesRef = useRef(enqueueRoutes);
  enqueueRoutesRef.current = enqueueRoutes;

  // 直线预筛：30 km 内或最近 50 条，只给这批自动算驾车。
  useEffect(() => {
    if (!origin || !config?.configured || routeDisabled || loading || mapLoadError) return;
    const scoped = filterVariants(placedVariants, { layers, windowDays, query, duration: 0 }) as Variant[];
    const pending = scoped
      .filter((v) => v.destination && v.drivingMinutes == null)
      .map((v) => ({ id: v.id, destination: v.destination as { lng: number; lat: number } }));
    const targets = prefilterNearby(pending, origin).map((t: { id: string }) => t.id);
    if (targets.length === 0) return;
    const sig = `${origin.lng.toFixed(3)},${origin.lat.toFixed(3)}|${targets.join(",")}`;
    if (prefilterSigRef.current === sig) return;
    prefilterSigRef.current = sig;
    enqueueRoutes(targets);
  }, [placedVariants, origin, config?.configured, routeDisabled, loading, mapLoadError, layers, windowDays, query, enqueueRoutes]);

  /* ── 高德地图初始化 ─────────────────────────────────────────────────── */
  const blocked = Boolean(config && (!config.configured || mapLoadError));

  useEffect(() => {
    if (!config?.configured || mapLoadError) return;
    let cancelled = false;
    let onMapWheel: ((ev: WheelEvent) => void) | null = null;
    const cancelMarkerResync = () => {
      if (markerResyncTimerRef.current) {
        clearTimeout(markerResyncTimerRef.current);
        markerResyncTimerRef.current = null;
      }
    };
    const scheduleMarkerResync = () => {
      cancelMarkerResync();
      markerResyncTimerRef.current = setTimeout(() => {
        markerResyncTimerRef.current = null;
        syncMarkersRef.current();
      }, MARKER_RESYNC_DELAY_MS);
    };
    setAmapReady(false);
    loadAmapSdk(config.jsKey, config.securityCode)
      .then((AMap) => {
        if (cancelled) return;
        if (!mapElRef.current || !AMap?.Map) {
          setMapLoadError("高德地图脚本未就绪，请检查 JS API Key");
          return;
        }
        if (mapRef.current) {
          try { mapRef.current.destroy(); } catch { /* ignore */ }
          mapRef.current = null;
        }
        markersRef.current = [];
        userMarkerRef.current = null;
        markerZoomRef.current = 12;
        markerZoomBucketRef.current = clusterGrid(12);
        cancelMarkerResync();
        const o = originRef.current;
        const map = new AMap.Map(mapElRef.current, {
          zoom: 12,
          center: o ? [o.lng, o.lat] : DEFAULT_CENTER,
          mapStyle: isDarkNow() ? "amap://styles/dark" : "amap://styles/whitesmoke",
          viewMode: "2D",
          resizeEnable: true,
        });
        mapRef.current = map;
        map.on("zoomend", () => {
          try {
            const zoom = Number(map.getZoom()) || 12;
            markerZoomRef.current = zoom;
            const bucket = clusterGrid(zoom);
            if (bucket === markerZoomBucketRef.current) return;
            markerZoomBucketRef.current = bucket;
            // 等缩放停稳后只重建一次聚合点，避免滚轮连续缩放时每帧拆装标记。
            scheduleMarkerResync();
          } catch { /* ignore */ }
        });
        // 滚轮还在持续输入时继续后推聚合重建，保证缩放过程不掉帧。
        // 高德会在内层截断 wheel 冒泡，改在 window 捕获阶段按地图范围过滤。
        const mapEl = mapElRef.current;
        onMapWheel = (ev: WheelEvent) => {
          if (markerResyncTimerRef.current && mapEl.contains(ev.target as Node)) scheduleMarkerResync();
        };
        window.addEventListener("wheel", onMapWheel, { passive: true, capture: true });
        map.on("click", (e: any) => {
          const lng = Number(e?.lnglat?.getLng?.());
          const lat = Number(e?.lnglat?.getLat?.());
          if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
          const pickingJob = pickJobRef.current;
          if (pickingJob) {
            void pickJobSaveRef.current(pickingJob, lng, lat);
            return;
          }
          applyOrigin({ lng, lat, label: "地图选点" });
          showToast("已把地图选点设为你的位置");
        });
        setAmapReady(true);
      })
      .catch((err) => {
        if (!cancelled) setMapLoadError(err instanceof Error ? err.message : "高德地图加载失败");
      });
    return () => {
      cancelled = true;
      setAmapReady(false);
      cancelMarkerResync();
      if (onMapWheel) window.removeEventListener("wheel", onMapWheel, { capture: true });
      if (mapRef.current) {
        try { mapRef.current.destroy(); } catch { /* ignore */ }
        mapRef.current = null;
      }
      markersRef.current = [];
      userMarkerRef.current = null;
    };
  }, [config?.configured, config?.jsKey, config?.securityCode, mapLoadError, sdkRetryTick, applyOrigin, showToast]);

  // 底图主题跟随根节点 .dark 切换
  useEffect(() => {
    const root = document.documentElement;
    const obs = new MutationObserver(() => {
      const map = mapRef.current;
      if (!map) return;
      try { map.setMapStyle(isDarkNow() ? "amap://styles/dark" : "amap://styles/whitesmoke"); } catch { /* ignore */ }
    });
    obs.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);

  // 位置变化时把地图中心移过去；深链定位锁定期间跳过，避免自动定位覆盖目标岗位位置。
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !amapReady || !origin) return;
    if (focusLockRef.current) return;
    try { map.setCenter([origin.lng, origin.lat]); } catch { /* ignore */ }
  }, [origin?.lng, origin?.lat, amapReady]);

  // 用户位置标记
  useEffect(() => {
    const map = mapRef.current;
    const AMap = (window as unknown as { AMap?: any }).AMap;
    if (!map || !amapReady || !AMap) return;
    if (userMarkerRef.current) {
      try { map.remove(userMarkerRef.current); } catch { /* ignore */ }
      userMarkerRef.current = null;
    }
    if (!origin) return;
    const el = document.createElement("div");
    el.className = "mp-user";
    el.innerHTML = '<span class="mp-user-halo"></span><span class="mp-user-dot"></span><span class="mp-user-label">你在这里</span>';
    const marker = new AMap.Marker({ position: [origin.lng, origin.lat], content: el, anchor: "center", zIndex: 150, clickable: false });
    try { map.add(marker); } catch { /* ignore */ }
    userMarkerRef.current = marker;
  }, [amapReady, origin?.lng, origin?.lat]);

  // 岗位标记与聚合：只在点位集合 / 选中项 / 缩放跨档后重建；驾车时长逐条返回不触发重建，
  // 避免几十次全量拆装标记。
  const markerItemsRef = useRef<Variant[]>([]);
  markerItemsRef.current = mapVariants;
  const markerSig = useMemo(
    () =>
      mapVariants
        .map((v) => `${v.id}@${v.destination?.lng},${v.destination?.lat}:${v.layer}:${v.status || ""}:${v.manual ? 1 : 0}`)
        .join("|"),
    [mapVariants],
  );

  /* ── 交互：选中、筛选、卡片操作 ─────────────────────────────────────── */
  const handleSelectRow = useCallback(
    (row: ListRow) => {
      focusLockRef.current = false;
      pendingFocusCenterRef.current = false;
      setSelectedJobId(row.jobId);
      setSelectedVariantId(row.representative.id);
      if (!row.representative.drivingMinutes) enqueueRoutesRef.current([row.representative.id]);
    },
    [],
  );
  const handleSelectMarker = useCallback(
    (v: Variant) => {
      focusLockRef.current = false;
      pendingFocusCenterRef.current = false;
      setSelectedJobId(v.jobId);
      setSelectedVariantId(v.id);
      if (!v.drivingMinutes) enqueueRoutesRef.current([v.id]);
      const card = document.querySelector(`.map-page [data-job-id="${CSS.escape(v.jobId)}"]`);
      if (card) card.scrollIntoView({ block: "nearest" });
    },
    [],
  );
  const handleSelectMarkerRef = useRef(handleSelectMarker);
  handleSelectMarkerRef.current = handleSelectMarker;

  // 聚合点位直接走命令式重建，既不触发整页 React 重渲染，也能在缩放跨档后批量替换标记。
  const syncMarkers = useCallback(() => {
    const map = mapRef.current;
    const AMap = (window as unknown as { AMap?: any }).AMap;
    if (!map || !AMap) return;
    const oldMarkers = markersRef.current;
    markersRef.current = [];
    if (oldMarkers.length) {
      try {
        map.remove(oldMarkers);
      } catch {
        for (const m of oldMarkers) {
          try { map.remove(m); } catch { /* ignore */ }
        }
      }
    }
    const clusters = clusterPoints(markerItemsRef.current, markerZoomRef.current) as any[];
    const nextMarkers: any[] = [];
    for (const c of clusters) {
      if (c.type === "cluster") {
        const el = document.createElement("button");
        el.type = "button";
        el.className = "mp-cluster";
        el.dataset.kind = c.layer;
        el.textContent = String(c.count);
        el.setAttribute("aria-label", `该区域有 ${c.count} 个岗位，点击放大`);
        el.addEventListener("click", (ev) => {
          ev.stopPropagation();
          try {
            const nextZoom = Math.min(16, (map.getZoom() || 12) + 2);
            map.setZoomAndCenter(nextZoom, [c.lng, c.lat]);
          } catch { /* ignore */ }
        });
        nextMarkers.push(new AMap.Marker({ position: [c.lng, c.lat], content: el, anchor: "center", zIndex: 120 }));
        continue;
      }
      const v = c.item as Variant;
      const selected = selectedVariantRef.current === v.id;
      const el = document.createElement("button");
      el.type = "button";
      el.className = `mp-marker${selected ? " is-selected" : ""}${v.layer === "applied" || v.layer === "evaluated" ? ` ${statusClass(v.status)}` : ""}`;
      el.dataset.kind = v.layer;
      el.title = `${v.company || "未知公司"} · ${v.role} · ${v.location}`;
      el.setAttribute("aria-label", `${v.company || "未知公司"}，${v.role}，${v.location}`);
      const tip = selected
        ? `<span class="mp-pin-tip">${escapeHtml(v.company || v.role)} · ${escapeHtml(v.location)}</span>`
        : "";
      el.innerHTML = `<span class="mp-pin"></span>${tip}`;
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        handleSelectMarkerRef.current(v);
      });
      nextMarkers.push(new AMap.Marker({ position: [c.lng, c.lat], content: el, anchor: "bottom-center", zIndex: selected ? 140 : 100 }));
    }
    if (nextMarkers.length) {
      try {
        map.add(nextMarkers);
      } catch {
        for (const m of nextMarkers) {
          try { map.add(m); } catch { /* ignore */ }
        }
      }
    }
    markersRef.current = nextMarkers;
  }, []);
  syncMarkersRef.current = syncMarkers;

  useEffect(() => {
    if (!amapReady) return;
    syncMarkersRef.current();
  }, [amapReady, markerSig, selectedVariantId]);

  const removeJobLocally = useCallback((job: MapJob) => {
    setJobs((prev) => prev.filter((j) => j.id !== job.id));
    setSelectedJobId((cur) => (cur === job.id ? null : cur));
    setSelectedVariantId((cur) => (cur && cur.startsWith(`${job.id}#`) ? null : cur));
    setPickJob((cur) => (cur && cur.id === job.id ? null : cur));
  }, []);

  /* ── 人工移出地图 / 恢复 ─────────────────────────────────────────────── */
  const restoreExcluded = useCallback(
    async (record: ExcludedJob) => {
      try {
        const r = await fetch("/api/map/excluded", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "restore", url: record.url || "", id: record.id || "" }),
        });
        if (!r.ok) {
          showToast("恢复失败，请重试");
          return;
        }
        await loadOverview(true);
        showToast(`已恢复「${record.company || record.role || "岗位"}」`);
      } catch {
        showToast("恢复失败：网络异常");
      }
    },
    [loadOverview, showToast],
  );

  const excludeJob = useCallback(
    async (job: MapJob) => {
      try {
        const r = await fetch("/api/map/excluded", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "exclude",
            url: job.url || "",
            id: job.id,
            company: job.company || "",
            role: job.role || "",
            layer: job.layer,
            reportNum: job.reportNum || job.n || "",
          }),
        });
        const d = (await r.json().catch(() => null)) as { error?: string; excluded?: ExcludedJob } | null;
        if (!r.ok || !d?.excluded) {
          showToast(`移出失败：${d?.error || `HTTP ${r.status}`}`);
          return;
        }
        const record = d.excluded;
        removeJobLocally(job);
        setExcluded((prev) => [...prev.filter((e) => e.key !== record.key), record]);
        showToast("已移出地图，后续补抓会跳过", {
          label: "撤销",
          onClick: () => void restoreExcluded(record),
        });
      } catch {
        showToast("移出失败：网络异常");
      }
    },
    [removeJobLocally, restoreExcluded, showToast],
  );

  const excludeResultItem = useCallback(
    (item: CaptureResultItem) => {
      const urlKey = normalizeUrl(item.url) || "";
      const existing = jobsRef.current.find((j) => normalizeUrl(j.url) === urlKey);
      void excludeJob(
        existing || {
          id: `${item.layer}:${urlKey || item.url}`,
          layer: normalizeMapLayer(item.layer) as Layer,
          url: item.url,
          company: item.company || "",
          role: item.role || "",
          location: item.location || "",
          locations: item.location ? [item.location] : [],
        },
      );
    },
    [excludeJob],
  );

  const addToPipeline = useCallback(async (job: MapJob): Promise<boolean> => {
    if (!/^https?:\/\//i.test(job.url || "")) return false;
    const offer = {
      url: job.url,
      company: job.company || "",
      title: job.role || "",
      location: job.location || "",
      postedAt: job.postedAt || "",
      ats: job.source || "map",
      source: "map",
      ...(job.salary ? { salaryText: job.salary } : {}),
    };
    try {
      const r = await fetch("/api/explore/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offers: [offer] }),
      });
      const d = (await r.json().catch(() => null)) as { added?: number; skipped?: number; error?: string } | null;
      if (!r.ok || d?.error) return false;
      const ok = (d?.added ?? 0) > 0 || (d?.skipped ?? 0) > 0;
      if (ok && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("co-job-done", { detail: { kind: "explore-add" } }));
      }
      return ok;
    } catch {
      return false;
    }
  }, []);

  const handleAdd = useCallback(
    async (job: MapJob) => {
      if (evaluatingIds.has(job.id)) return;
      const ok = await addToPipeline(job);
      if (!ok) {
        showToast("加入管道失败，请稍后重试");
        return;
      }
      removeJobLocally(job);
      showToast(`已加入管道：${job.company || job.role}`, async () => {
        try {
          const r = await fetch("/api/pipeline/remove", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ urls: [job.url] }),
          });
          const d = (await r.json().catch(() => null)) as { removed?: number } | null;
          if (!r.ok || !(d?.removed ?? 0)) {
            showToast("撤销失败：岗位未移出管道");
            return;
          }
          setJobs((prev) => (prev.some((j) => j.id === job.id) ? prev : [...prev, job]));
          showToast("已撤销加入管道");
        } catch {
          showToast("撤销失败：网络异常");
        }
      });
    },
    [addToPipeline, evaluatingIds, removeJobLocally, showToast],
  );

  const hasActiveEvaluation = useCallback(
    (url: string) => {
      if (!url) return false;
      const active = workerJobs.some(
        (j) => j.kind === "evaluate" && j.input === url && (j.status === "running" || j.status === "queued"),
      );
      return active;
    },
    [workerJobs],
  );

  const handleEvaluate = useCallback(
    async (job: MapJob) => {
      if (evaluatingIds.has(job.id)) return;
      if (hasActiveEvaluation(job.url)) {
        showToast("该岗位已有评估任务在进行中");
        return;
      }
      setEvaluatingIds((prev) => new Set(prev).add(job.id));
      try {
        const ok = await addToPipeline(job);
        if (!ok) {
          showToast("加入管道失败，未派发评估");
          return;
        }
        removeJobLocally(job);
        const startId = startJob({
          title: `评估 ${job.company || job.role}`,
          subtitle: job.role,
          kind: "evaluate",
          input: job.url,
          page: "/map",
        });
        if (!startId) {
          setEvalFail({ job, message: "评估 worker 未能派发" });
          return;
        }
        pendingEvalRef.current.set(startId, job);
        showToast(`已派发评估：${job.company || job.role}`);
      } finally {
        setEvaluatingIds((prev) => {
          const next = new Set(prev);
          next.delete(job.id);
          return next;
        });
      }
    },
    [addToPipeline, evaluatingIds, hasActiveEvaluation, removeJobLocally, showToast, startJob],
  );

  // 监听已派发评估的 worker 终态：失败时弹窗提供重试评估 / 去管道页。
  useEffect(() => {
    if (pendingEvalRef.current.size === 0) return;
    for (const [startId, job] of [...pendingEvalRef.current.entries()]) {
      const w = workerJobs.find((j) => j.id === startId);
      if (!w) continue;
      if (w.status === "error") {
        pendingEvalRef.current.delete(startId);
        const lastStep = [...(w.steps || [])].reverse().find((s) => s.label)?.label || "";
        const textLine = String(w.text || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
        setEvalFail({ job, message: lastStep || textLine || "评估 worker 启动或执行失败" });
      } else if (w.status === "done") {
        pendingEvalRef.current.delete(startId);
      }
    }
  }, [workerJobs]);

  const handleStatusChange = useCallback(
    async (job: MapJob, value: string) => {
      if (!job.n || !value) return;
      const prev = job.status || "Applied";
      if (value === prev) return;
      const label = statusLabel(value);
      try {
        const r = await fetch("/api/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ n: job.n, status: value }),
        });
        const d = (await r.json().catch(() => null)) as { error?: string } | null;
        if (!r.ok) {
          showToast(`状态修改失败：${d?.error || `HTTP ${r.status}`}`);
          return;
        }
      } catch {
        showToast("状态修改失败，请重试");
        return;
      }
      const valueLayer: Layer = value === "Evaluated" ? "evaluated" : "applied";
      if (value === "Evaluated" || IN_PROGRESS_STATUSES.includes(value as never)) {
        setJobs((prevJobs) => prevJobs.map((j) => (j.id === job.id ? { ...j, status: value, layer: valueLayer } : j)));
        showToast(`状态已改为「${label}」`);
        return;
      }
      removeJobLocally(job);
      showToast(`状态已改为「${label}」，岗位已从地图移除`, async () => {
        try {
          const r = await fetch("/api/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ n: job.n, status: prev }),
          });
          if (!r.ok) {
            showToast("撤销失败：状态未改回");
            return;
          }
          setJobs((prevJobs) => (prevJobs.some((j) => j.id === job.id) ? prevJobs : [...prevJobs, { ...job, status: prev }]));
          showToast(`已撤销，状态改回「${statusLabel(prev)}」`);
        } catch {
          showToast("撤销失败：网络异常");
        }
      });
    },
    [removeJobLocally, showToast],
  );

  /* ── 批量补抓 ───────────────────────────────────────────────────────── */
  const fetchCaptureStatus = useCallback(async () => {
    try {
      const r = await fetch("/api/map/capture", { cache: "no-store" });
      if (r.ok) {
        const s = (await r.json()) as CaptureStatus;
        setCapture(s);
      }
    } catch {
      /* 状态查询失败不打扰浏览 */
    }
  }, []);

  useEffect(() => {
    void fetchCaptureStatus();
  }, [fetchCaptureStatus]);

  useEffect(() => {
    if (capture.state !== "running" && capture.state !== "paused") return;
    const t = setInterval(() => void fetchCaptureStatus(), 1000);
    return () => clearInterval(t);
  }, [capture.state, fetchCaptureStatus]);

  const openResultModal = useCallback(() => {
    const run = capture.lastRun;
    if (!run || !run.total || !Array.isArray(run.results)) {
      showToast("还没有上一轮补抓结果");
      return;
    }
    setResultTab(run.failed > 0 ? "fail" : "ok");
    setResultQuery("");
    setResultModalOpen(true);
  }, [capture.lastRun, showToast]);

  useEffect(() => {
    const prev = capturePrevRef.current;
    capturePrevRef.current = capture.state;
    if (capture.state === "done" && (prev === "running" || prev === "paused")) {
      const failedCount = capture.failed;
      showToast(
        `补抓完成：成功 ${capture.succeeded} 条${failedCount ? `，失败 ${failedCount} 条` : ""}`,
        {
          label: "查看结果",
          onClick: () => {
            setResultTab(failedCount > 0 ? "fail" : "ok");
            setResultQuery("");
            setResultModalOpen(true);
          },
        },
      );
      void loadOverview(true);
    }
  }, [capture.state, capture.succeeded, capture.failed, loadOverview, showToast]);

  const captureAction = useCallback(
    async (action: "start" | "pause" | "resume") => {
      try {
        const r = await fetch("/api/map/capture", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        });
        const s = (await r.json().catch(() => null)) as CaptureStatus | null;
        if (s && typeof s.state === "string") {
          setCapture(s);
          if (action === "start") {
            setBannerDismissed(false);
            if (s.total === 0) showToast("当前没有需要补抓的岗位");
          } else if (action === "pause" && s.state === "running") {
            showToast("正在暂停：当前任务结束后停止");
          }
        }
      } catch {
        showToast("补抓服务暂时不可用，请稍后重试");
      }
    },
    [showToast],
  );

  const handleRefetchOne = useCallback(
    async (job: MapJob) => {
      if (fetchingIds.has(job.id)) return;
      setFetchingIds((prev) => new Set(prev).add(job.id));
      try {
        const r = await fetch("/api/map/capture", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "capture-one", url: job.url, layer: job.layer, company: job.company, role: job.role, location: job.location }),
        });
        const d = (await r.json().catch(() => null)) as { error?: string; location?: string; company?: string } | null;
        if (!r.ok || !d) {
          showToast(`补抓失败：${d?.error || `HTTP ${r.status}`}`);
          return;
        }
        await loadOverview(true);
        showToast(d.location ? `已补抓：${d.company ? d.company + " · " : ""}${d.location}` : "已补抓岗位信息");
      } catch {
        showToast("补抓失败：网络异常");
      } finally {
        setFetchingIds((prev) => {
          const next = new Set(prev);
          next.delete(job.id);
          return next;
        });
      }
    },
    [fetchingIds, loadOverview, showToast],
  );

  /* ── 改位置 / 补地点 / 选择位置弹窗 ─────────────────────────────────── */
  const openEditModal = useCallback((modal: EditModal) => {
    setEditModal(modal);
    setEditSearch(modal.initialKeyword);
    setEditCandidates([]);
    setEditSelected(0);
    setEditStatus("idle");
    setEditMessage("");
    setFailModal(null);
  }, []);

  useEffect(() => {
    if (!editModal) return;
    const keyword = editSearch.trim();
    if (!keyword) {
      setEditCandidates([]);
      setEditStatus("done");
      setEditMessage("");
      return;
    }
    const seq = ++editSeqRef.current;
    setEditStatus("loading");
    setEditMessage("");
    const timer = setTimeout(async () => {
      try {
        const city = editModal.job ? cityFromLocation(editModal.job.location || editModal.job.locations?.[0] || "") : "";
        const r = await fetch(`/api/map/poi/search?keyword=${encodeURIComponent(keyword)}&city=${encodeURIComponent(city)}`, { cache: "no-store" });
        const d = (await r.json().catch(() => null)) as { candidates?: PoiCandidate[]; error?: string } | null;
        if (seq !== editSeqRef.current) return;
        if (!r.ok) {
          setEditCandidates([]);
          setEditStatus("error");
          setEditMessage(d?.error || `搜索失败（HTTP ${r.status}）`);
          return;
        }
        setEditCandidates(Array.isArray(d?.candidates) ? (d!.candidates as PoiCandidate[]) : []);
        setEditSelected(0);
        setEditStatus("done");
      } catch {
        if (seq !== editSeqRef.current) return;
        setEditStatus("error");
        setEditMessage("搜索失败，请检查网络后重试");
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [editModal, editSearch]);

  const saveEditModal = useCallback(async () => {
    if (!editModal || editSaving) return;
    const selected = editCandidates[editSelected];
    if (!selected) return;
    if (editModal.mode === "origin") {
      applyOrigin({
        lng: Number(selected.lng),
        lat: Number(selected.lat),
        label: `${selected.name || selected.city || "已选位置"}${selected.district ? ` · ${selected.district}` : ""}`,
      });
      setEditModal(null);
      showToast("已设为你的位置");
      return;
    }
    const job = editModal.job;
    if (!job?.url) return;
    setEditSaving(true);
    try {
      const r = await fetch("/api/map/poi/override", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: job.url,
          location: candidateLocation(selected),
          district: selected.district || selected.city || "",
          poiName: selected.name || "",
          address: selected.address || "",
          lng: Number(selected.lng),
          lat: Number(selected.lat),
        }),
      });
      const d = (await r.json().catch(() => null)) as { error?: string } | null;
      if (!r.ok) {
        setEditMessage(d?.error || `保存失败（HTTP ${r.status}）`);
        return;
      }
      const wasFill = editModal.mode === "fill";
      setEditModal(null);
      await loadOverview(true);
      showToast(wasFill ? "地点已保存并加入地图" : "位置已保存到本地地图缓存");
    } catch {
      setEditMessage("保存失败，请检查网络后重试");
    } finally {
      setEditSaving(false);
    }
  }, [applyOrigin, editCandidates, editModal, editSelected, editSaving, loadOverview, showToast]);

  const savePickedLocation = useCallback(
    async (job: MapJob, lng: number, lat: number) => {
      if (!job.url) return;
      try {
        const r = await fetch("/api/map/poi/override", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: job.url,
            location: `地图选点（${lng.toFixed(4)}, ${lat.toFixed(4)}）`,
            district: "",
            poiName: "地图选点",
            address: `${lng.toFixed(5)}, ${lat.toFixed(5)}`,
            lng,
            lat,
          }),
        });
        const d = (await r.json().catch(() => null)) as { error?: string } | null;
        if (!r.ok) {
          showToast(`保存位置失败：${d?.error || `HTTP ${r.status}`}`);
          return;
        }
        setPickJob(null);
        await loadOverview(true);
        showToast("已用地图选点保存位置");
      } catch {
        showToast("保存位置失败，请检查网络后重试");
      }
    },
    [loadOverview, showToast],
  );
  pickJobSaveRef.current = (job, lng, lat) => void savePickedLocation(job, lng, lat);

  /* ── 批量操作的派生展示 ─────────────────────────────────────────────── */
  const missingCount = unlocatedJobs.length;
  const filtersOn = Boolean(query.trim()) || duration > 0 || !layers.new || !layers.evaluated || !layers.applied || windowDays !== 7;
  const clearFilters = () => {
    setQuery("");
    setDuration(0);
    setLayers({ new: true, evaluated: true, applied: true });
    setWindowDays(7);
  };
  // 进入缺少地点视图：驾车时长筛选不适用，先清空，避免残留筛选影响返回后的列表。
  const enterMissingView = () => {
    setDuration(0);
    setSelectedJobId(null);
    setSelectedVariantId(null);
    setMissingOnly(true);
  };
  const exitMissingView = () => setMissingOnly(false);
  const locationBusy = geoStatus === "requesting";
  const poiPending = poiStats.total > poiStats.done;
  const captureElapsedText = typeof capture.elapsedMs === "number" ? formatCaptureDuration(capture.elapsedMs) : null;
  const captureRemainingText = typeof capture.remainingMs === "number" ? formatCaptureDuration(capture.remainingMs) : null;
  const captureEtaText = capture.etaAt ? formatCaptureClock(capture.etaAt) : null;
  const lastRun =
    capture.lastRun && capture.lastRun.total > 0 && Array.isArray(capture.lastRun.results) ? capture.lastRun : null;
  const lastRunFinishedText = lastRun?.finishedAt ? formatCaptureFinished(lastRun.finishedAt) : null;
  const excludedKeySet = useMemo(() => new Set(excluded.map((e) => e.key)), [excluded]);
  const isResultExcluded = (url: string) => {
    const key = normalizeUrl(url);
    return Boolean(key && excludedKeySet.has(key));
  };

  const captureBanner = (() => {
    if (pickJob) {
      return (
        <div className="banner">
          <span className="banner-icon"><MapPin className="ic" /></span>
          <div className="banner-body">
            <div className="banner-title">在地图上点选位置：{pickJob.company || pickJob.role}</div>
            <div className="banner-desc">点击地图上的目标地点即保存到本地地图缓存；取消后可改用搜索。</div>
          </div>
          <div className="banner-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPickJob(null)}>取消选点</button>
          </div>
        </div>
      );
    }
    if (capture.state === "running") {
      const pct = capture.total ? Math.round((capture.completed / capture.total) * 100) : 0;
      const cur = capture.current?.company || capture.current?.role || "";
      return (
        <div className="banner">
          <span className="banner-icon"><DownloadCloud className="ic" /></span>
          <div className="banner-body">
            <div className="banner-title">
              正在补抓地点 <span className="num">{capture.completed} / {capture.total}</span>
              {cur ? <span style={{ fontWeight: 400, color: "var(--muted)" }}> · {cur}</span> : null}
            </div>
            <div className="banner-desc">通过浏览器通道读取原帖，可暂停，进度自动保存。</div>
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={capture.total} aria-valuenow={capture.completed} aria-label="补抓进度"><i style={{ width: `${pct}%` }} /></div>
            <div className="banner-eta">
              {captureElapsedText ? <span>已用 <span className="val num">{captureElapsedText}</span></span> : null}
              {captureRemainingText ? (
                <>
                  {captureElapsedText ? <span className="sep">·</span> : null}
                  <span>预计耗时 <span className="val num">{captureRemainingText}</span></span>
                  {captureEtaText ? (
                    <>
                      <span className="sep">·</span>
                      <span>预计结束时间 <span className="val is-strong num">{captureEtaText}</span></span>
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  {captureElapsedText ? <span className="sep">·</span> : null}
                  <span>正在按已完成任务估算耗时…</span>
                </>
              )}
            </div>
          </div>
          <div className="banner-actions">
            <button type="button" className="btn btn-outline btn-sm" onClick={() => void captureAction("pause")}><Pause className="ic" />暂停</button>
          </div>
        </div>
      );
    }
    if (capture.state === "paused") {
      return (
        <div className="banner">
          <span className="banner-icon"><Pause className="ic" /></span>
          <div className="banner-body">
            <div className="banner-title">补抓已暂停 <span className="num">{capture.completed} / {capture.total}</span></div>
            <div className="banner-desc">进度已保存，继续后会从断点接着抓。</div>
            <div className="progress"><i style={{ width: `${capture.total ? Math.round((capture.completed / capture.total) * 100) : 0}%` }} /></div>
            {captureElapsedText || captureRemainingText ? (
              <div className="banner-eta">
                {captureElapsedText ? <span>已用 <span className="val num">{captureElapsedText}</span></span> : null}
                {captureRemainingText ? (
                  <>
                    {captureElapsedText ? <span className="sep">·</span> : null}
                    <span>预计剩余耗时 <span className="val num">{captureRemainingText}</span></span>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="banner-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void captureAction("resume")}>继续补抓</button>
          </div>
        </div>
      );
    }
    if (!origin && !locationBusy && geoStatus !== "ok") {
      return (
        <div className="banner">
          <span className="banner-icon"><Crosshair className="ic" /></span>
          <div className="banner-body">
            <div className="banner-title">还没有你的位置</div>
            <div className="banner-desc">定位失败或未授权，选择地点后按驾车时长排序。</div>
          </div>
          <div className="banner-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => openEditModal({ mode: "origin", title: "选择你的位置", subtitle: "搜索城市、小区或地标，设为通勤起点", initialKeyword: "" })}>选择位置</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => requestGeolocation(true)}>重新定位</button>
          </div>
        </div>
      );
    }
    if (!origin && locationBusy) {
      return (
        <div className="banner">
          <span className="banner-icon"><Crosshair className="ic" /></span>
          <div className="banner-body">
            <div className="banner-title">正在获取你的位置…</div>
            <div className="banner-desc">首次打开需要浏览器授权；拒绝后仍可手动选择地点。</div>
          </div>
        </div>
      );
    }
    if (poiDisabled && poiPending) {
      return (
        <div className="banner">
          <span className="banner-icon"><Info className="ic" /></span>
          <div className="banner-body">
            <div className="banner-title">公司地址匹配已停用</div>
            <div className="banner-desc">本次会话不再请求高德 POI；可以手动补地点，或刷新页面恢复自动匹配。</div>
          </div>
        </div>
      );
    }
    if (poiPending) {
      const pct = poiStats.total ? Math.round((poiStats.done / poiStats.total) * 100) : 0;
      return (
        <div className="banner">
          <span className="banner-icon"><Loader2 className="ic animate-spin" /></span>
          <div className="banner-body">
            <div className="banner-title">正在匹配公司地址 <span className="num">{poiStats.done} / {poiStats.total}</span></div>
            <div className="banner-desc">按公司名与城市匹配高德 POI，已缓存的不会重复请求。</div>
            <div className="progress"><i style={{ width: `${pct}%` }} /></div>
          </div>
        </div>
      );
    }
    if (!bannerDismissed && missingCount > 0) {
      return (
        <div className="banner">
          <span className="banner-icon"><MapPinOff className="ic" /></span>
          <div className="banner-body">
            <div className={`banner-title${missingOnly ? "" : " has-link"}`}>
              还有 {missingCount} 条岗位缺少地点
              {!missingOnly ? (
                <button type="button" className="banner-link" onClick={enterMissingView}>查看列表</button>
              ) : null}
            </div>
            <div className="banner-desc">
              {lastRun ? (
                <>
                  上一轮补抓：成功 <span className="val num">{lastRun.succeeded}</span> 条
                  {lastRun.failed ? <>，失败 <span className="val num">{lastRun.failed}</span> 条</> : null}
                  {lastRunFinishedText ? <><span className="sep">·</span>{lastRunFinishedText} 完成</> : null}
                </>
              ) : (
                "补抓原帖后可定位到公司，并按驾车时长参与排序。"
              )}
            </div>
          </div>
          <div className="banner-actions">
            {lastRun ? (
              <button type="button" className="btn btn-outline btn-sm" onClick={openResultModal}>查看结果</button>
            ) : null}
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void captureAction("start")}>开始补抓</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setBannerDismissed(true)}>稍后</button>
          </div>
        </div>
      );
    }
    return null;
  })();

  /* ── 渲染辅助 ───────────────────────────────────────────────────────── */
  const viewJob = (job: MapJob) => {
    const isNew = job.layer === "new";
    const badge = isNew
      ? <span className="badge badge-new"><span className="dot" />新岗位</span>
      : <span className={`badge ${statusClass(job.status)}`}><span className="dot" />{statusLabel(job.status)}</span>;
    const displayLoc = job.locations?.length ? job.locations.join(" / ") : job.location || "";
    return { isNew, badge, displayLoc };
  };

  const unlocatedCard = (job: MapJob) => {
    const { isNew, badge } = viewJob(job);
    const fetching = fetchingIds.has(job.id);
    const reason = !job.company && isNew
      ? "缺公司名与地点"
      : !(job.locations?.length || job.location)
        ? "缺地点"
        : "未匹配到公司地址";
    return (
      <div className={`u-card${selectedJobId === job.id ? " is-focus" : ""}`} key={job.id} role="listitem" data-job-id={job.id}>
        <div className="u-top">
          <span className="u-co">{job.company || "公司名与地点待补抓"}</span>
          {badge}
        </div>
        <div className="u-role">{job.role}</div>
        <div className="u-meta">
          {job.location ? (<><span>{job.location}</span><span>·</span></>) : null}
          {isNew ? (
            <>
              <span>{job.source || "招聘平台"}</span><span>·</span>
              {job.salary ? (<><span>{job.salary}</span><span>·</span></>) : null}
              <span className="reason">{reason}</span>
            </>
          ) : (
            <>
              <span>{statusLabel(job.status)}</span><span>·</span>
              <span>报告 #{job.reportNum || "—"}</span>
              {job.score ? (<><span>·</span><span>{job.score}</span></>) : null}
              <span>·</span><span className="reason">{reason}</span>
            </>
          )}
        </div>
        <div className="u-actions">
          <button type="button" className="act act-eval" onClick={() => openEditModal({ mode: "fill", job, title: "补充地点", subtitle: `${job.company || "待补抓公司"} · ${job.role}`, initialKeyword: job.company || job.role })}>
            <MapPin className="ic" />补地点
          </button>
          <button type="button" className="act act-primary" disabled={fetching} onClick={() => void handleRefetchOne(job)}>
            {fetching ? "补抓中…" : "补抓"}
          </button>
          <button
            type="button"
            className="act act-remove"
            title="确认职位页没有任何地点信息后移出地图，后续补抓会跳过"
            onClick={() => void excludeJob(job)}
          >
            <EyeOff className="ic" />移出地图
          </button>
          <span className="act-spacer" />
          {isNew ? (
            <>
              <a className="act act-icon" href={job.url} target="_blank" rel="noreferrer" aria-label="打开原帖" title="打开原帖"><ExternalLink className="ic" /></a>
              <button type="button" className="act act-icon" onClick={() => router.push("/explore")} aria-label="去探索页" title="去探索页"><Compass className="ic" /></button>
            </>
          ) : (
            <>
              <Link className="act act-icon" href={`/report/${job.reportNum || job.n || ""}`} aria-label="看报告" title="看报告"><FileText className="ic" /></Link>
              {job.url ? (
                <a className="act act-icon" href={job.url} target="_blank" rel="noreferrer" aria-label="打开职位链接" title="打开职位链接"><ExternalLink className="ic" /></a>
              ) : null}
              <Link className="act act-icon" href={`/pipeline?q=${encodeURIComponent(job.n || "")}`} aria-label="去管道页" title="去管道页"><ListChecks className="ic" /></Link>
            </>
          )}
        </div>
      </div>
    );
  };

  const listPanel = (
    <section className="list-panel" aria-label="岗位列表">
      <div className="sheet-handle" aria-hidden="true" />
      <div className="panel-controls">
        <div className="search-row">
          <label className="searchbox">
            <Search className="ic" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索公司、岗位或地点"
              aria-label="搜索公司、岗位或地点"
              autoComplete="off"
            />
            {query ? (
              <button type="button" className="search-clear" onClick={() => setQuery("")} aria-label="清空搜索" title="清空搜索">
                <X className="ic" />
              </button>
            ) : null}
          </label>
          <label className="window-select">
            <span className="sr-only">新岗位时间窗</span>
            <select value={String(windowDays)} onChange={(e) => setWindowDays(Number(e.target.value))} aria-label="新岗位时间窗">
              {WINDOW_DAYS.map((d) => (
                <option key={d} value={String(d)}>近 {d} 天</option>
              ))}
            </select>
            <ChevronDown className="ic" />
          </label>
        </div>
        <div className="chip-row" role="group" aria-label="岗位图层">
          <button type="button" className={`chip layer-chip${layers.new ? " is-on" : ""}`} aria-pressed={layers.new} onClick={() => setLayers((s) => ({ ...s, new: !s.new }))}>
            <span className="dot dot-new" />新岗位 <span className="chip-count">{loading ? "…" : counts.new}</span>
          </button>
          <button type="button" className={`chip layer-chip${layers.evaluated ? " is-on" : ""}`} aria-pressed={layers.evaluated} onClick={() => setLayers((s) => ({ ...s, evaluated: !s.evaluated }))}>
            <span className="dot dot-evaluated" />已评估 <span className="chip-count">{loading ? "…" : counts.evaluated}</span>
          </button>
          <button type="button" className={`chip layer-chip${layers.applied ? " is-on" : ""}`} aria-pressed={layers.applied} onClick={() => setLayers((s) => ({ ...s, applied: !s.applied }))}>
            <span className="dot dot-applied" />已申请 <span className="chip-count">{loading ? "…" : counts.applied}</span>
          </button>
          {missingCount > 0 || missingOnly ? (
            <>
              <span className="chip-divider" aria-hidden="true" />
              <button
                type="button"
                className={`chip missing-chip${missingOnly ? " is-on" : ""}`}
                aria-pressed={missingOnly}
                title="只看缺少地点的岗位"
                onClick={() => (missingOnly ? exitMissingView() : enterMissingView())}
              >
                <MapPinOff className="ic" />缺少地点 <span className="chip-count">{loading ? "…" : missingCount}</span>
              </button>
            </>
          ) : null}
        </div>
        <div className="chip-row" role="group" aria-label="驾车时长筛选">
          {DURATION_FILTERS.map((d) => (
            <button
              key={d}
              type="button"
              className={`chip${duration === d ? " is-on" : ""}`}
              aria-pressed={duration === d}
              disabled={missingOnly || (routeDisabled && d !== 0)}
              title={missingOnly ? "缺少地点的岗位不参与驾车时长筛选" : routeDisabled && d !== 0 ? "本次会话已停用驾车计算" : undefined}
              onClick={() => setDuration(d)}
            >
              {d === 0 ? "不限" : `${d} 分钟`}
            </button>
          ))}
        </div>
      </div>
      <div className="list-meta">
        <span>
          {loading ? "正在读取岗位与地点…" : missingOnly ? (
            <>缺少地点 <span className="num">{missingCount}</span> 条 <span className="meta-extra">· 不参与驾车时长筛选</span></>
          ) : (
            <>地图内 <span className="num">{locatedScoped.length}</span> 个点位 · 列表 <span className="num">{rows.length}</span> 条</>
          )}
        </span>
        <span className="list-meta-right">
          {missingOnly && !loading ? <button type="button" className="link-btn" onClick={exitMissingView}>返回全部岗位</button> : null}
          {filtersOn && !loading ? <button type="button" className="link-btn" onClick={clearFilters}>清空筛选</button> : null}
          {lastRun ? <button type="button" className="link-btn" onClick={openResultModal}>上次补抓结果</button> : null}
        </span>
      </div>
      <div className="list-scroll" role="list" aria-busy={loading}>
        {loading ? (
          Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="sk-card" aria-hidden="true">
              <div className="sk-line" style={{ width: "42%", height: 12 }} />
              <div className="sk-line" style={{ width: "76%" }} />
              <div className="sk-line" style={{ width: "62%" }} />
              <div className="sk-line" style={{ width: "88%" }} />
              <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                <div className="sk-line" style={{ width: 64, height: 24 }} />
                <div className="sk-line" style={{ width: 48, height: 24 }} />
              </div>
            </div>
          ))
        ) : (
          <>
            {loadError ? (
              <div className="empty-box">
                <AlertTriangle className="ic" />
                <div className="empty-title">读取岗位数据失败</div>
                <div className="empty-desc">{loadError}</div>
                <div className="empty-actions"><button type="button" className="btn btn-outline btn-sm" onClick={() => void loadOverview()}>重试</button></div>
              </div>
            ) : null}
            {missingOnly ? (
              <>
                {!loadError && missingCount === 0 ? (
                  <div className="empty-box">
                    <MapPinOff className="ic" />
                    <div className="empty-title">{filtersOn ? "没有符合条件的岗位" : "没有缺少地点的岗位"}</div>
                    <div className="empty-desc">
                      {filtersOn
                        ? "当前筛选下没有缺少地点的岗位，可以清空筛选或返回全部岗位。"
                        : "当前所有岗位都已有地点。关掉「缺少地点」可回到地图岗位列表。"}
                    </div>
                    <div className="empty-actions">
                      {filtersOn ? <button type="button" className="btn btn-outline btn-sm" onClick={clearFilters}>清空筛选</button> : null}
                      <button type="button" className="btn btn-outline btn-sm" onClick={exitMissingView}>返回全部岗位</button>
                    </div>
                  </div>
                ) : null}
                {missingCount > 0 ? <div className="u-list">{unlocatedJobs.map(unlocatedCard)}</div> : null}
              </>
            ) : (
              <>
                {rows.length === 0 && unlocatedJobs.length === 0 && !loadError ? (
                  <div className="empty-box">
                    {!layers.new && !layers.evaluated && !layers.applied ? <MapIcon className="ic" /> : <Search className="ic" />}
                    <div className="empty-title">{!layers.new && !layers.evaluated && !layers.applied ? "三个图层都已关闭" : filtersOn ? "没有符合条件的岗位" : excluded.length > 0 ? "当前没有在图的岗位" : "暂时没有可定位的岗位"}</div>
                    <div className="empty-desc">
                      {!layers.new && !layers.evaluated && !layers.applied
                        ? "打开图层后，这里会显示附近的岗位。"
                        : filtersOn
                          ? "试试放宽驾车时长、切换时间窗，或清空搜索关键字。"
                          : excluded.length > 0
                            ? `已移出 ${excluded.length} 条岗位，可在下方「已移出地图」里展开恢复。`
                            : "近 7 天没有新岗位，也没有已评估或进行中的申请。可以切换时间窗或去探索页扫描。"}
                    </div>
                    <div className="empty-actions">
                      {!layers.new && !layers.evaluated && !layers.applied ? (
                        <button type="button" className="btn btn-outline btn-sm" onClick={() => setLayers({ new: true, evaluated: true, applied: true })}>打开全部图层</button>
                      ) : filtersOn ? (
                        <button type="button" className="btn btn-outline btn-sm" onClick={clearFilters}>清空筛选</button>
                      ) : (
                        <Link href="/explore" className="btn btn-outline btn-sm">去探索页</Link>
                      )}
                    </div>
                  </div>
                ) : null}
                {rows.length === 0 && unlocatedJobs.length > 0 && !loadError ? (
                  <div className="empty-box">
                    <MapPinOff className="ic" />
                    <div className="empty-title">{poiPending ? "正在匹配岗位位置…" : "当前定位岗位都在缺少地点列表里"}</div>
                    <div className="empty-desc">可以放宽筛选，或点筛选行「缺少地点」查看并补抓、补地点。</div>
                  </div>
                ) : null}

                {rows.map((row) => {
              const rep = row.representative;
              const job = jobs.find((j) => j.id === row.jobId) || (rep as unknown as MapJob);
              const { isNew, badge, displayLoc } = viewJob({ ...job, location: rep.location, locations: job.locations || rep.locations || [] });
              const selected = selectedJobId === row.jobId;
              const evaluating = evaluatingIds.has(row.jobId);
              const jobIdAttr = row.jobId;
              const multiNote = (job.locations || []).length > 1 ? `多地点：${job.locations.join("、")}` : job.manual?.poiName ? `已手动确认：${job.manual.poiName}` : job.manual ? "已手动确认位置" : "";
              const note = `${rep.poiAddress ? `地址：${rep.poiAddress}（公司 POI，可能非实际办公地）` : "公司地址（可能非实际办公地）"}${multiNote ? ` · ${multiNote}` : ""}`;
              const distNode = rep.drivingMinutes != null ? (
                <span className="job-dist"><strong>{formatDrivingMinutes(rep.drivingMinutes)}</strong><span>{formatKm(rep.drivingKm)}</span></span>
              ) : rep.straightKm != null ? (
                <span className="job-dist"><strong>{formatKm(rep.straightKm)}</strong><span>直线 · 待算驾车</span></span>
              ) : (
                <span className="job-dist"><span>待计算</span></span>
              );
              const metaNode = isNew ? (
                <>
                  {rep.salary ? <><span className="job-salary">{rep.salary}</span><span className="sep">·</span></> : null}
                  <span>{rep.source || "招聘平台"}</span><span className="sep">·</span><span>{postedLabel(rep.postedDays)}</span>
                </>
              ) : (
                <>
                  {job.score ? <><span className="job-score">{job.score}</span><span className="sep">·</span></> : null}
                  <span>报告 #{job.reportNum || "—"}</span>
                </>
              );
              return (
                <article
                  key={row.jobId}
                  className={`job-card${selected ? " is-selected" : ""}`}
                  data-job-id={row.jobId}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  aria-label={`${rep.company || "未知公司"}，${rep.role}，${displayLoc}`}
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("button, a, select")) return;
                    handleSelectRow(row);
                  }}
                  onKeyDown={(e) => {
                    if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
                      e.preventDefault();
                      handleSelectRow(row);
                    }
                  }}
                >
                  <div className="job-top">
                    <span className="job-co">{rep.company || "待补抓公司名"}</span>
                    <span className="job-badges">{badge}</span>
                  </div>
                  <h3 className="job-role">{rep.role}</h3>
                  <div className="job-loc-row">
                    <span className="job-loc"><MapPin className="ic" />{displayLoc || "地点待补抓"}</span>
                    {distNode}
                  </div>
                  <div className="job-addr-note">{note}</div>
                  <div className="job-meta">{metaNode}</div>
                  <div className="job-actions">
                    {isNew ? (
                      <>
                        <button type="button" className="act act-primary" disabled={evaluating} onClick={() => void handleAdd(job)}>加入管道</button>
                        <button type="button" className="act act-eval" disabled={evaluating} onClick={() => void handleEvaluate(job)}>
                          {evaluating ? "派发中…" : "评估"}
                        </button>
                        <button type="button" className="act" onClick={() => openEditModal({ mode: "relocate", job, title: "修改位置", subtitle: `${job.company || "待补抓公司"} · ${job.role}`, initialKeyword: job.company || job.role })}>
                          <MapPin className="ic" />改位置
                        </button>
                        <button type="button" className="act act-icon act-remove" onClick={() => void excludeJob(job)} aria-label="移出地图" title="移出地图"><EyeOff className="ic" /></button>
                        <a className="act act-icon" href={job.url} target="_blank" rel="noreferrer" aria-label="打开原帖" title="打开原帖"><ExternalLink className="ic" /></a>
                        <button type="button" className="act act-icon" onClick={() => router.push("/explore")} aria-label="去探索页" title="去探索页"><Compass className="ic" /></button>
                      </>
                    ) : (
                      <>
                        <span className="select-wrap">
                          <select
                            className="act act-select"
                            value=""
                            aria-label={`改状态：${rep.company || "未知公司"} ${rep.role}`}
                            onChange={(e) => void handleStatusChange(job, e.target.value)}
                          >
                            <option value="">改状态</option>
                            {ALL_STATUSES.map((s) => (
                              <option key={s} value={s}>{statusLabel(s)}</option>
                            ))}
                          </select>
                          <ChevronDown className="ic" />
                        </span>
                        <button type="button" className="act" onClick={() => openEditModal({ mode: "relocate", job, title: "修改位置", subtitle: `${job.company || "未知公司"} · ${job.role}`, initialKeyword: job.company || job.role })}>
                          <MapPin className="ic" />改位置
                        </button>
                        <Link className="act" href={`/report/${job.reportNum || job.n || ""}`}><FileText className="ic" />看报告</Link>
                        <button type="button" className="act act-icon act-remove" onClick={() => void excludeJob(job)} aria-label="移出地图" title="移出地图"><EyeOff className="ic" /></button>
                        <a className="act act-icon" href={job.url} target="_blank" rel="noreferrer" aria-label="打开原帖" title="打开原帖"><ExternalLink className="ic" /></a>
                        <Link className="act act-icon" href={`/pipeline?q=${encodeURIComponent(job.n || "")}`} aria-label="去管道页" title="去管道页"><ListChecks className="ic" /></Link>
                      </>
                    )}
                  </div>
                </article>
              );
                })}
              </>
            )}

            {excluded.length > 0 ? (
              <div className="unlocated removed">
                <button type="button" className="unloc-toggle" aria-expanded={removedOpen} onClick={() => setRemovedOpen((v) => !v)}>
                  <ChevronRight className="ic chev" />
                  已移出地图 <span className="num" style={{ fontWeight: 500, color: "var(--faint)" }}>{excluded.length}</span>
                  <span className="unloc-hint">{removedOpen ? "收起" : "不再自动补抓"}</span>
                </button>
                {removedOpen ? (
                  <div className="unloc-list">
                    {excluded.map((rec) => (
                      <div className="u-card" key={rec.key} role="listitem">
                        <div className="u-top">
                          <span className="u-co">{rec.company || rec.role || "未命名岗位"}</span>
                          <span className="badge badge-offmap">已移出</span>
                        </div>
                        <div className="u-role">{rec.role || "—"}</div>
                        <div className="u-meta">{layerLabel(rec.layer)} · 后续补抓不再包含</div>
                        <div className="u-actions">
                          <button type="button" className="act act-restore" onClick={() => void restoreExcluded(rec)}>
                            <RotateCcw className="ic" />恢复
                          </button>
                          <span className="act-spacer" />
                          {rec.url ? (
                            <a className="act act-icon" href={rec.url} target="_blank" rel="noreferrer" aria-label="打开原帖" title="打开原帖"><ExternalLink className="ic" /></a>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );

  const mapPanel = (
    <section className={`map-panel${!loading && (missingOnly || (!poiPending && mapVariants.length === 0)) ? " no-pins" : ""}`} aria-label="岗位地图">
      <div className="amap-box" ref={mapElRef} />
      {!amapReady ? (
        <div className="map-loading-cover">
          <Loader2 className="ic animate-spin" />
          <span>正在加载高德地图…</span>
        </div>
      ) : null}
      <div className="map-controls-left">
        <button
          type="button"
          className="map-btn"
          onClick={() => requestGeolocation(true)}
          title="重新获取当前位置"
        >
          {locationBusy ? <Loader2 className="ic animate-spin" /> : <Crosshair className="ic" />}定位到我
        </button>
        <div className="zoom-group" role="group" aria-label="缩放地图">
          <button type="button" aria-label="放大" onClick={() => { try { mapRef.current?.zoomIn?.(); } catch { /* ignore */ } }}><Plus className="ic" /></button>
          <button type="button" aria-label="缩小" onClick={() => { try { mapRef.current?.zoomOut?.(); } catch { /* ignore */ } }}><Minus className="ic" /></button>
        </div>
      </div>
      <div className="map-controls-right">
        <button
          type="button"
          className="map-btn"
          onClick={() => {
            const map = mapRef.current;
            if (!map) return;
            if (markersRef.current.length === 0) {
              showToast("当前地图上没有可定位的岗位");
              return;
            }
            try { map.setFitView(markersRef.current); } catch { /* ignore */ }
          }}
        >
          <Maximize className="ic" />查看全部
        </button>
      </div>
      <div className="map-legend" aria-hidden="true">
        <span className="lg-item"><span className="lg-dot" style={{ background: "var(--cat-new)" }} />新岗位</span>
        <span className="lg-item"><span className="lg-dot" style={{ background: "var(--st-evaluated-dot)" }} />已评估</span>
        <span className="lg-item"><span className="lg-dot" style={{ background: "var(--st-applied-dot)" }} />已申请</span>
        <span className="lg-item"><span className="lg-dot" style={{ background: "var(--st-responded-dot)" }} />已回复</span>
        <span className="lg-item"><span className="lg-dot" style={{ background: "var(--st-interview-dot)" }} />面试中</span>
        <span className="lg-item"><span className="lg-dot" style={{ background: "var(--st-offer-dot)" }} />录用通知</span>
        <span className="lg-item"><span className="lg-dot" style={{ background: "var(--st-hired-dot)" }} />已入职</span>
      </div>
      <div className="map-empty-pill">
        {missingOnly ? "缺少地点的岗位不在地图上显示" : poiPending ? "正在匹配岗位位置…" : "当前筛选下没有可定位的岗位"}
      </div>
      {!missingOnly && !loading && !poiPending && rows.length === 0 ? (
        <div className="map-pins-empty">
          {unlocatedJobs.length > 0 ? "当前没有可定位的岗位，缺少地点的岗位在「缺少地点」列表里。" : "当前筛选条件下没有岗位。"}
        </div>
      ) : null}
    </section>
  );

  /* ── 弹窗层 ─────────────────────────────────────────────────────────── */
  const editPois = editModal ? (
    editStatus === "loading" ? (
      <div className="poi-empty"><Loader2 className="ic animate-spin" style={{ display: "inline", verticalAlign: "-3px", marginRight: 6 }} />正在搜索…</div>
    ) : editStatus === "error" ? (
      <div className="poi-empty">{editMessage || "搜索失败"}</div>
    ) : editCandidates.length === 0 ? (
      <div className="poi-empty">{editSearch.trim() ? "没有找到匹配的地点，换个关键词试试。" : "输入公司名或地址开始搜索。"}</div>
    ) : (
      <div className="poi-list" role="radiogroup" aria-label="候选位置">
        {editCandidates.map((c, idx) => (
          <button
            key={`${c.poiId || c.name}-${idx}`}
            type="button"
            className={`poi${idx === editSelected ? " is-on" : ""}`}
            role="radio"
            aria-checked={idx === editSelected}
            onClick={() => setEditSelected(idx)}
          >
            <span className="poi-radio" aria-hidden="true" />
            <span className="poi-body">
              <span className="poi-name">{candidateTitle(c)}</span>
              <span className="poi-addr">{[c.city, c.district, c.address].filter(Boolean).join(" · ") || "高德 POI"}</span>
            </span>
          </button>
        ))}
      </div>
    )
  ) : null;

  const modalNode = (() => {
    if (failModal) {
      return (
        <>
          <div className="modal-scrim" role="presentation" />
          <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="map-fail-title">
            <span className="modal-ic"><AlertTriangle className="ic" /></span>
            <h2 id="map-fail-title">高德服务请求失败</h2>
            <p className="modal-p">
              {failModal.scope === "route"
                ? "驾车计算已暂停，已成功的结果已缓存在浏览器里。"
                : "公司地址匹配已暂停，已成功的结果已保留。"}
              {failModal.quota ? "当前配额或 Key 权限受限，处理后重试。" : "处理后点重试可继续剩余岗位。"}
            </p>
            <div className="modal-detail">
              <span>{failModal.message}{failModal.info && failModal.info !== failModal.message ? ` · ${failModal.info}` : ""}</span>
              {failModal.infocode ? <code>{failModal.infocode}</code> : null}
              <span className="detail-time">{failModal.time}</span>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-primary" onClick={() => failModal.retry()}>重试</button>
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => {
                  if (failModal.scope === "route") {
                    routeDisabledRef.current = true;
                    setRouteDisabled(true);
                    routeQueueRef.current = [];
                    routeQueuedRef.current.clear();
                  } else {
                    poiDisabledRef.current = true;
                    setPoiDisabled(true);
                  }
                  setFailModal(null);
                  showToast(failModal.scope === "route" ? "已停用本次会话的驾车计算" : "已停用本次会话的公司地址匹配");
                }}
              >
                关闭并停用本次会话此功能
              </button>
            </div>
          </div>
        </>
      );
    }
    if (evalFail) {
      return (
        <>
          <div className="modal-scrim" role="presentation" />
          <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="eval-fail-title">
            <span className="modal-ic"><AlertTriangle className="ic" /></span>
            <h2 id="eval-fail-title">评估派发失败</h2>
            <p className="modal-p">岗位已加入求职管道，但评估 worker 没有成功启动。{evalFail.message ? `原因：${evalFail.message}` : ""}</p>
            <p className="modal-sub">{evalFail.job.company || "未知公司"} · {evalFail.job.role}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const job = evalFail.job;
                  const startId = startJob({ title: `评估 ${job.company || job.role}`, subtitle: job.role, kind: "evaluate", input: job.url, page: "/map" });
                  if (!startId) {
                    showToast("仍然无法派发评估，请检查 AI 引擎配置");
                    return;
                  }
                  pendingEvalRef.current.set(startId, job);
                  setEvalFail(null);
                  showToast("正在重试评估");
                }}
              >
                重试评估
              </button>
              <button type="button" className="btn btn-outline" onClick={() => { setEvalFail(null); router.push(`/pipeline?q=${encodeURIComponent(evalFail.job.n || "")}`); }}>
                去管道页
              </button>
            </div>
          </div>
        </>
      );
    }
    if (resultModalOpen && lastRun) {
      const query = resultQuery.trim().toLowerCase();
      const baseRows =
        resultTab === "fail"
          ? lastRun.results.filter((r) => !r.ok)
          : resultTab === "ok"
            ? lastRun.results.filter((r) => r.ok)
            : lastRun.results;
      const resultRows = query
        ? baseRows.filter((r) => [r.company, r.role, r.location, r.error].filter(Boolean).join(" ").toLowerCase().includes(query))
        : baseRows;
      const periodText = formatCapturePeriod(lastRun.startedAt, lastRun.finishedAt);
      const startedMs = Date.parse(lastRun.startedAt);
      const finishedMs = Date.parse(lastRun.finishedAt);
      const durationText =
        Number.isFinite(startedMs) && Number.isFinite(finishedMs) && finishedMs >= startedMs
          ? formatCaptureDuration(finishedMs - startedMs)
          : null;
      const tabs: { key: CaptureResultTab; label: string; count: number }[] = [
        { key: "fail", label: "失败", count: lastRun.failed },
        { key: "ok", label: "成功", count: lastRun.succeeded },
        { key: "all", label: "全部", count: lastRun.total },
      ];
      return (
        <>
          <div className="modal-scrim" role="presentation" onClick={() => setResultModalOpen(false)} />
          <div className="modal result-modal" role="dialog" aria-modal="true" aria-labelledby="map-result-title">
            <div className="modal-head">
              <div>
                <h2 id="map-result-title">上一轮补抓结果</h2>
                <p className="modal-sub">
                  {periodText ? (<>{periodText}<span className="sep">·</span></>) : null}
                  {durationText ? (<>用时 <span className="num">{durationText}</span><span className="sep">·</span></>) : null}
                  成功 <span className="num">{lastRun.succeeded}</span><span className="sep">·</span>失败 <span className="num">{lastRun.failed}</span>
                </p>
              </div>
              <button type="button" className="icon-btn" onClick={() => setResultModalOpen(false)} aria-label="关闭" title="关闭"><X className="ic" /></button>
            </div>
            <div className="result-toolbar">
              <div className="result-tabs" role="group" aria-label="按补抓结果筛选">
                {tabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    className={`result-tab${resultTab === tab.key ? " is-on" : ""}`}
                    aria-pressed={resultTab === tab.key}
                    onClick={() => setResultTab(tab.key)}
                  >
                    {tab.label} <span className="num">{tab.count}</span>
                  </button>
                ))}
              </div>
              <label className="modal-search result-search">
                <Search className="ic" />
                <input
                  type="text"
                  value={resultQuery}
                  onChange={(e) => setResultQuery(e.target.value)}
                  placeholder="搜索公司或岗位"
                  aria-label="搜索补抓结果"
                />
              </label>
            </div>
            <div className="result-list" role="list">
              {resultRows.length === 0 ? (
                <div className="result-empty">没有匹配的岗位</div>
              ) : resultRows.map((item, idx) => {
                const layerName = layerLabel(item.layer);
                const removed = isResultExcluded(item.url);
                if (item.ok) {
                  return (
                    <div className={`result-row${removed ? " is-removed" : ""}`} role="listitem" key={`${item.url}-${idx}`}>
                      <div className="result-main">
                        <div className="result-top">
                          <span className="result-co">{item.company || "公司名待补抓"}</span>
                          <span className="badge badge-ok"><span className="dot" />已补抓</span>
                          {removed ? <span className="badge badge-offmap">已移出</span> : null}
                        </div>
                        <div className="result-role">{item.role || "—"}</div>
                        <div className="result-detail">
                          <span className="layer-tag">{layerName}</span><span className="sep">·</span>地点：{item.location}
                        </div>
                      </div>
                    </div>
                  );
                }
                return (
                  <div className={`result-row${removed ? " is-removed" : ""}`} role="listitem" key={`${item.url}-${idx}`}>
                    <div className="result-main">
                      <div className="result-top">
                        <span className="result-co">{item.company || "公司名待补抓"}</span>
                        <span className="badge badge-fail"><span className="dot" />失败</span>
                        {removed ? <span className="badge badge-offmap">已移出</span> : null}
                      </div>
                      <div className="result-role">{item.role || "—"}</div>
                      <div className="result-detail is-fail">
                        <span className="layer-tag">{layerName}</span><span className="sep">·</span>{item.error || "抓取失败"}
                      </div>
                    </div>
                    <div className="result-actions">
                      {removed ? (
                        <span className="result-removed-tag"><EyeOff className="ic" />已移出地图</span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="act"
                            title="确认职位页没有任何地点信息后移出地图，后续补抓会跳过"
                            onClick={() => excludeResultItem(item)}
                          >
                            <EyeOff className="ic" /><span className="act-text">移出</span>
                          </button>
                          <button
                            type="button"
                            className="act"
                            onClick={() => {
                              const job: MapJob = jobs.find((j) => j.url === item.url) || {
                                id: `${item.layer}:${item.url}`,
                                layer: normalizeMapLayer(item.layer) as Layer,
                                url: item.url,
                                company: item.company || "",
                                role: item.role || "",
                                location: item.location || "",
                                locations: item.location ? [item.location] : [],
                              };
                              setResultModalOpen(false);
                              openEditModal({
                                mode: "fill",
                                job,
                                title: "补充地点",
                                subtitle: `${job.company || "待补抓公司"} · ${job.role}`,
                                initialKeyword: job.company || job.role,
                              });
                            }}
                          >
                            <MapPin className="ic" /><span className="act-text">补地点</span>
                          </button>
                        </>
                      )}
                      <a className="act act-icon" href={item.url} target="_blank" rel="noreferrer" aria-label="打开原帖" title="打开原帖">
                        <ExternalLink className="ic" />
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="result-foot">
              <span>只保留最近一轮补抓记录</span>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => setResultModalOpen(false)}>关闭</button>
            </div>
          </div>
        </>
      );
    }
    if (editModal) {
      return (
        <>
          <div className="modal-scrim" role="presentation" onClick={() => setEditModal(null)} />
          <div className="modal" role="dialog" aria-modal="true" aria-label={editModal.title}>
            <div className="modal-head">
              <div>
                <h2>{editModal.title}</h2>
                <p className="modal-sub">{editModal.subtitle}</p>
              </div>
              <button type="button" className="icon-btn" onClick={() => setEditModal(null)} aria-label="关闭" title="关闭"><X className="ic" /></button>
            </div>
            <label className="modal-search">
              <Search className="ic" />
              <input
                type="text"
                value={editSearch}
                onChange={(e) => setEditSearch(e.target.value)}
                aria-label="搜索高德 POI"
                placeholder={editModal.mode === "origin" ? "搜索城市、小区或地标" : "搜索公司名或地址"}
                autoFocus
              />
            </label>
            {editPois}
            {editMessage && !editModal.mode.startsWith("origin") ? <p className="modal-msg is-error">{editMessage}</p> : null}
            <p className="modal-note">
              <Info className="ic" />
              {editModal.mode === "origin"
                ? "选中的位置只保存在本机浏览器 localStorage，不会写入服务端数据文件。也可以关闭弹窗后直接在地图上点选。"
                : editModal.mode === "fill"
                  ? "确认后写入本地地图缓存（data/map-locations.json），不修改追踪表，也不会自动修改 applications.md。"
                  : "确认后写入本地地图缓存，手动结果优先于自动匹配，不修改追踪表。"}
            </p>
            <div className="modal-actions">
              {editModal.mode !== "origin" && editModal.job ? (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    const pickedJob = editModal.job as MapJob;
                    setEditModal(null);
                    setPickJob(pickedJob);
                  }}
                >
                  在地图上选点
                </button>
              ) : null}
              <button type="button" className="btn btn-outline" onClick={() => setEditModal(null)}>取消</button>
              <button type="button" className="btn btn-primary" disabled={!editCandidates[editSelected] || editSaving} onClick={() => void saveEditModal()}>
                {editSaving ? <Loader2 className="ic animate-spin" /> : null}
                {editModal.mode === "origin" ? "设为我的位置" : "保存位置"}
              </button>
            </div>
          </div>
        </>
      );
    }
    return null;
  })();

  /* ── 整页阻断（未配置 / 地图脚本加载失败）──────────────────────────── */
  const blockedNode = config ? (
    <div className="blocked-view">
      <div className="blocked">
        <span className="blocked-icon"><MapIcon className="ic" /></span>
        <h2>{mapLoadError ? "地图服务加载失败" : "地图服务尚未配置"}</h2>
        <p>
          {mapLoadError
            ? `${mapLoadError}。请检查网络、JS API Key 与安全密钥后重试。`
            : `地图底图、公司地址匹配和驾车时长都依赖高德服务。请先在配置页填写 ${config.missingLabels?.length ? config.missingLabels.join("、") : "JS API Key、安全密钥与 Web 服务 Key"}。`}
        </p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            if (mapLoadError) {
              setMapLoadError("");
              amapPromise = null;
              amapLoadedFor = null;
              setSdkRetryTick((t) => t + 1);
            } else {
              router.push("/config#engine");
            }
          }}
        >
          {mapLoadError ? "重试加载" : "去配置高德服务"}
        </button>
        {mapLoadError ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => router.push("/config#engine")}>去配置高德服务</button>
        ) : null}
        <span className="blocked-hint">配置仅保存在本机，不会进入 git；保存后回到本页即可加载地图。</span>
      </div>
    </div>
  ) : null;

  return (
    <div className="map-page">
      <header className="page-head">
        <div>
          <h1>地图</h1>
          {blocked ? (
            <p className="page-sub"><MapIcon className="ic" />配置高德服务后加载地图与驾车时长</p>
          ) : (
            <p className="page-sub">
              <MapPin className="ic" />
              {origin ? `${origin.label || "当前位置"}` : "尚未定位"}
              <span className="sep">·</span>以你为中心，按驾车时长排序
            </p>
          )}
        </div>
        <div className="page-head-right">
          <span className="updated num">更新于 {updatedAt || "—"}</span>
          <button type="button" className="icon-btn" onClick={() => void loadOverview(true)} aria-label="刷新岗位与地点" title="刷新">
            <RefreshCw className="ic" />
          </button>
        </div>
      </header>

      {blocked ? blockedNode : (
        <>
          <div className="banner-slot">{captureBanner}</div>
          <div className="content">
            {listPanel}
            {mapPanel}
          </div>
        </>
      )}

      <div className={`modal-layer${modalNode ? " open" : ""}`}>{blocked ? null : modalNode}</div>

      {toast ? (
        <div className="map-toast" role="status" key={toast.seq}>
          <span>{toast.text}</span>
          {toast.action ? (
            <button
              type="button"
              className="undo"
              onClick={() => {
                const fn = toast.action?.onClick;
                if (toastTimer.current) clearTimeout(toastTimer.current);
                setToast(null);
                fn?.();
              }}
            >
              {toast.action.label}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function escapeHtml(value: string): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}
