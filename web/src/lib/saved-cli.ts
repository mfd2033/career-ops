import {
  UNKNOWN_EMPLOYER_OPTIONS,
  UNKNOWN_EMPLOYER_DEFAULT,
  isUnknownEmployerPolicy,
  resolveUnknownEmployer,
} from "./unknown-employer.mjs";
import { preferServerEngine, reconcileEnginePick } from "./model-ownership.mjs";
import { sanitizeToolOrder } from "./eval-engine-menu.mjs";

export const CONFIG_KEY = "career-ops:config";

// Mirror the selected CLI/model onto the server (/api/config) so the BOSS直聘
// extension can reuse it without re-asking. Best-effort in the sense that it
// never throws — but it now REPORTS the outcome, because for `unknownEmployer`
// a lost write is invisible otherwise: the client store still shows the user's
// pick while every evaluation reads the server's old value (report #836).
// @returns {Promise<boolean>} true when the server accepted the write.
/** ADR-0028 决议 3：导出给 config-form——cliId/model 的保存回执必须可见，
 *  静默丢写正是「以为存了 claude、实际派发了 opencode」的根因（#836 同教训）。 */
export async function pushServerConfig(patch: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function readSavedCliId(): string | null {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const id = raw ? JSON.parse(raw).cliId : "";
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

/** `/api/clis` 响应里 `persistCliId` 需要的那一小片：模型目录就是归属判定的证据。 */
export type CliCatalogRow = { id: string; model?: { options?: { id: string }[] } };

/**
 * 落盘选中的 CLI —— 同时校正 model（ADR-0073 决议 3）。
 *
 * 只 POST `{cliId}` 是那次 `claude + hy3` 事故的产地：`hy3` 是 CodeBuddy 目录里的模型，
 * 而「换了引擎没换模型」在以前这条路径上根本不会被发现。现在带上了 `clis` 目录作证据，
 * 并且**无论是否判定为脏组合都同时提交 model**（空串 = 删除该键）：服务端绝不能留下
 * 「新引擎 + 旧引擎的模型」这种半份配置。
 *
 * @param {string} cliId
 * @param {CliCatalogRow[]} [clis] - 本机引擎目录；不传 = 没有证据，保守地不动 model
 */
export function persistCliId(cliId: string, clis?: CliCatalogRow[]) {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const prev = raw ? JSON.parse(raw) : {};
    const picked = reconcileEnginePick({
      cliId,
      model: typeof prev.model === "string" ? prev.model : "",
      modelCliId: typeof prev.modelCliId === "string" ? prev.modelCliId : "",
      clis: clis || [],
    });
    localStorage.setItem(
      CONFIG_KEY,
      JSON.stringify({
        ...prev,
        mode: prev.mode || "cli",
        cliId,
        model: picked.model,
        modelCliId: picked.modelCliId,
      }),
    );
    void pushServerConfig({ cliId, model: picked.model });
  } catch {
    /* quota / private mode */
  }
}

function readSavedModelCliId(): string {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const id = raw ? JSON.parse(raw).modelCliId : "";
    return typeof id === "string" ? id : "";
  } catch {
    return "";
  }
}

export function readSavedModel(): string | null {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const model = raw ? JSON.parse(raw).model : "";
    return typeof model === "string" && model ? model : null;
  } catch {
    return null;
  }
}

export function persistModel(model: string) {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const prev = raw ? JSON.parse(raw) : {};
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ ...prev, mode: prev.mode || "cli", model }));
    pushServerConfig({ model });
  } catch {
    /* quota / private mode */
  }
}

/** 未知雇主策略——词表与优先级规则都住在 unknown-employer.mjs（可被 node --test 直接钉住）。 */
export { UNKNOWN_EMPLOYER_OPTIONS };
export type UnknownEmployerPolicy = (typeof UNKNOWN_EMPLOYER_OPTIONS)[number];

/** 本地镜像值（配置页绘制 / 报告页历史 `?` 行回退显示用）。完整评估不读它。 */
export function readSavedUnknownEmployer(): UnknownEmployerPolicy {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const v: unknown = raw ? JSON.parse(raw).unknownEmployer : "";
    return resolveUnknownEmployer({ local: v });
  } catch {
    return UNKNOWN_EMPLOYER_DEFAULT;
  }
}

/**
 * 服务端（`/api/config` → `~/.career-ops-web/config.json`）持有的策略：**这正是完整评估
 * 实际读取的那个值**（worker 是 headless CLI，读不到 localStorage —— ADR-0004 D3）。
 * 读不到 / 不合法 / 请求失败 → null（未知），调用方保留本地镜像而不是误判为默认档。
 */
export async function readServerUnknownEmployer(): Promise<UnknownEmployerPolicy | null> {
  try {
    const res = await fetch("/api/config");
    if (!res.ok) return null;
    const data = (await res.json()) as { unknownEmployer?: unknown };
    return isUnknownEmployerPolicy(data.unknownEmployer)
      ? (data.unknownEmployer as UnknownEmployerPolicy)
      : null;
  } catch {
    return null;
  }
}

/** 只把服务端真值回写本地镜像（报告页回退显示口径与评估一致），不触发新的服务端写入。 */
export function mirrorUnknownEmployer(policy: UnknownEmployerPolicy) {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const prev = raw ? JSON.parse(raw) : {};
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ ...prev, mode: prev.mode || "cli", unknownEmployer: policy }));
  } catch {
    /* quota / private mode */
  }
}

/**
 * 持久化未知雇主策略到本地镜像 + 服务端 /api/config。
 *
 * 返回服务端是否确认写入 —— 调用方必须把这个 false 显示出来。丢写以前是纯静默的
 * （`catch(() => {})`）：配置页照样显示用户选的档位，而每次评估读到的都是服务端旧值。
 *
 * @returns {Promise<boolean>}
 */
export async function persistUnknownEmployer(policy: UnknownEmployerPolicy): Promise<boolean> {
  mirrorUnknownEmployer(policy);
  return pushServerConfig({ unknownEmployer: policy });
}

export const CONCURRENCY_POOL_DEFAULT = 4;

/**
 * 每工具并发上限（服务端持真值）：写入 /api/config（~/.career-ops-web/config.json），
 * 由 global 并发池每次 dispatch 时读取、即时生效。CLI 评估引擎不读 localStorage，
 * 只读服务端配置，所以这里不写 localStorage（与 cliId/model 不同路）。
 */
export async function persistConcurrencyPool(n: number): Promise<boolean> {
  const value = Number.isInteger(n) && n >= 1 ? n : CONCURRENCY_POOL_DEFAULT;
  try {
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ concurrencyPool: value }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 从服务端读取当前每个 AI 工具的并发上限；失败回落默认 4。 */
export async function readSavedConcurrencyPool(): Promise<number> {
  try {
    const r = await fetch("/api/config");
    if (!r.ok) return CONCURRENCY_POOL_DEFAULT;
    const d = (await r.json()) as { concurrencyPool?: unknown };
    const v = d.concurrencyPool;
    return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : CONCURRENCY_POOL_DEFAULT;
  } catch {
    return CONCURRENCY_POOL_DEFAULT;
  }
}

/**
 * 用户为某个引擎指定的安装目录（ADR-0097）：服务端持真值。
 *
 * 不放 localStorage —— 派发是 headless 子进程，读不到浏览器存储（ADR-0004 D3），
 * 存两份只会造出「配置页显示已指定、实际派发用不上」这类静默不一致。读回只用于
 * 配置页回显草稿。
 *
 * 读不到 / 请求失败 → 空表（引擎照旧走自动检测，不因一次请求失败而报错）。
 */
export async function readSavedCliDirs(): Promise<Record<string, string>> {
  try {
    const res = await fetch("/api/config");
    if (!res.ok) return {};
    const data = (await res.json()) as { cliDirs?: unknown };
    const raw = data.cliDirs;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [engineId, dir] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof dir === "string" && dir) out[engineId] = dir;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 评估 / 重试菜单的工具顺序（配置页拖拽调整过的顺序）。服务端持真值，
 * 读不到 / 请求失败 / 未配置 → 空数组（菜单按默认顺序显示）。
 */
export async function readSavedToolOrder(): Promise<string[]> {
  try {
    const res = await fetch("/api/config", { cache: "no-store" });
    if (!res.ok) return [];
    const data = (await res.json()) as { toolOrder?: unknown };
    return sanitizeToolOrder(data.toolOrder);
  } catch {
    return [];
  }
}

/**
 * 引擎模式的默认工具：本机安装的第一个可用 CLI。
 * `usable === false`（装了但 headless 探针无输出，ADR-0028）的先跳过；
 * 全部不可用时退回第一个 installed，至少让用户看到一个可选值；
 * 一个都没装才返回 null。以前只在「恰好装了一个」时给默认值，
 * 多装几个的场景下拉虽高亮但不持久化，派发端读到的是空配置。
 */
export function pickDefaultInstalled(
  clis: (CliCatalogRow & { installed?: boolean; usable?: boolean })[] | undefined,
): string | null {
  const list = clis || [];
  const firstUsable = list.find((c) => c.installed && c.usable !== false);
  const firstInstalled = list.find((c) => c.installed);
  const pick = firstUsable || firstInstalled;
  return pick ? pick.id : null;
}

export type ServerEngineRead =
  | { reachable: false }
  | { reachable: true; cliId: string; model: string };

/**
 * 读服务端引擎镜像（`/api/config`）。与 `readServerUnknownEmployer` 同一口径：
 * 区分「服务端不可达」与「服务端就是空配置」——前者绝不能触发任何写入，后者才允许
 * 首次初始化。
 */
export async function readServerEngineConfig(): Promise<ServerEngineRead> {
  try {
    const res = await fetch("/api/config", { cache: "no-store" });
    if (!res.ok) return { reachable: false };
    const data = (await res.json()) as { cliId?: unknown; model?: unknown };
    return {
      reachable: true,
      cliId: typeof data.cliId === "string" ? data.cliId : "",
      model: typeof data.model === "string" ? data.model : "",
    };
  } catch {
    return { reachable: false };
  }
}

/** 把服务端引擎镜像回写 localStorage（只镜像，不 POST，不动其它字段）。 */
export function mirrorServerEngine(engine: { cliId: string; model?: string }) {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const prev = raw ? JSON.parse(raw) : {};
    const model = typeof engine.model === "string" ? engine.model : "";
    localStorage.setItem(
      CONFIG_KEY,
      JSON.stringify({
        ...prev,
        mode: prev.mode || "cli",
        cliId: engine.cliId,
        model,
        modelCliId: model ? engine.cliId : "",
      }),
    );
  } catch {
    /* quota / private mode */
  }
}

/**
 * 派发用的引擎解析（唯一入口）：服务端镜像 > 本地 localStorage > 本机默认 CLI。
 *
 * 服务端有值时直接以它为准并回写本地镜像，**不写服务端**；只有服务端可达且确实
 * 没有存过 cliId（全新安装）时，才把选中的引擎连同校正后的 model 一起初始化进
 * 服务端。2026-12-21 的覆盖事故就出在旧实现跳过第一步：本地空 → 取 KNOWN 第一个
 * `claude` → 只 POST `{cliId}`，把用户已配置的 `codebuddy` 覆盖掉，还留下了
 * `claude + deepseek-v4.1-flash`。
 */
export async function resolveEngineConfig(): Promise<{ cliId: string | null; model: string | null }> {
  const server = await readServerEngineConfig();
  if (!server.reachable) {
    // 服务端不可达：只用本地镜像，绝不尝试写服务端（写也可能打到一个已有配置的
    // 服务端上，或在网络恢复时把默认值落成真相）。
    return { cliId: readSavedCliId(), model: readSavedModel() };
  }
  const local = { cliId: readSavedCliId() || "", model: readSavedModel() || "" };
  const chosen = preferServerEngine({ server, local });
  if (chosen.from === "server") {
    mirrorServerEngine(chosen);
    return { cliId: chosen.cliId, model: chosen.model || null };
  }
  // 服务端可达但没有 cliId：fresh 初始化。先取引擎目录做模型校正证据。
  let list: (CliCatalogRow & { installed?: boolean; usable?: boolean })[] = [];
  try {
    const r = await fetch("/api/clis");
    const d = (await r.json()) as {
      clis?: (CliCatalogRow & { installed?: boolean; usable?: boolean })[];
    };
    list = d.clis || [];
  } catch {
    /* 没有目录证据时 reconcileEnginePick 保守保留模型 */
  }
  const cliId = chosen.cliId || pickDefaultInstalled(list);
  if (!cliId) return { cliId: null, model: null };
  const picked = reconcileEnginePick({
    cliId,
    model: chosen.model,
    modelCliId: chosen.from === "local" ? readSavedModelCliId() : "",
    clis: list,
  });
  // 只会走到这里：服务端 cliId 为空 → 写入不会覆盖任何已配置的引擎。
  persistCliId(cliId, list);
  return { cliId, model: picked.model || null };
}
