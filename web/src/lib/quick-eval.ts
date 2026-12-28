// quick-eval.ts — 浏览器插件「快评」的直连 LLM 核心。
//
// 与完整评估（/api/run、/api/batch-evaluate，走 CLI agent 生成报告+写 tracker）
// 完全独立：快评只用【单轮 OpenAI 兼容 chat/completions】对 JD 打分，不写
// tracker、不入管道、不生成报告/CV。目标亚秒~秒级出分。
//
// 分数与完整评不等价——快评浅扫（JD + 简历要点），完整评深评（读 cv/profile/
// 全套模板）。两者 `/5` 不同属预期，互不覆盖。
//
// 配置持有：密钥唯一落盘点是 gitignore 的 data/quick-eval.json（v2 密钥库形状，
// 读写与迁移全部在 quick-vault.mjs）；本模块只接受调用方传入的密钥束，
// 读取后仅内存使用，不打印不写日志。绝不进 localStorage / chrome 存储。

import { classifyProbeFailure } from "@/lib/quick-vault.mjs";
import { isLoomyAuthPayload, LOOMY_BASE_URL, LOOMY_DEFAULT_MODEL } from "@/lib/loomy-local.mjs";

// Quick-eval 支持的 provider 预设（OpenAI 兼容 chat/completions 端点）。
// baseUrl 留空时使用对应 provider 的默认端点。仅快评用，不触及 CLI 引擎。
const PROVIDER_DEFAULTS: Record<string, string> = {
  agnes: "https://api.agnes-ai.cn/v1",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  loomy: LOOMY_BASE_URL,
};

const defaultModelFor = (provider?: string) => (provider === "loomy" ? LOOMY_DEFAULT_MODEL : "agnes-2.5-flash");

export type QuickConfig = {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
};

/** 解决实际请求端点：显式 baseUrl 优先，否则按 provider 默认。 */
function resolveBaseUrl(cfg: QuickConfig): string {
  const b = (cfg.baseUrl || "").trim().replace(/\/+$/, "");
  if (b) return b;
  const d = PROVIDER_DEFAULTS[cfg.provider || ""] || PROVIDER_DEFAULTS.agnes;
  return d;
}

/**
 * 从 cv.md + profile 记忆构建紧凑的简历摘要，用于内联进快评 prompt。
 * 取头部 + 技能/经验要点，截断到 ~4000 字符，保证单轮 completion 仍亚秒级。
 */
export function buildCvSummary(cvText: string, memory: string, maxLen = 4000): string {
  const parts: string[] = [];
  if (cvText.trim()) parts.push(cvText.trim());
  if (memory.trim()) parts.push(`[profile]\n${memory.trim()}`);
  let s = parts.join("\n\n----\n\n");
  // 去掉 markdown 语法噪音，压缩空白，避免无谓 token 损耗。
  s = s.replace(/[#*`>_~|-]/g, " ").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (s.length > maxLen) s = s.slice(0, maxLen) + "…";
  return s;
}

/**
 * 构建快评 prompt：JD 内联 + 简历要点，限定短输出、严格格式。
 * 输出约束：grade / score / reason，便于机器人侧解析成徽章。
 */
export function buildQuickPrompt(title: string, jdText: string, cvSummary: string): string {
  return [
    "You are a fast job-fit scorer. Judge whether THIS candidate (resume below) is a strong fit for THIS job.",
    "Score honestly on a 5-point scale using HALF steps (0.5, 1.5, 2.5 ...). Ground the score in the resume, not just the job.",
    "Assess: core-fit of candidate's skills/experience to the role, seniority match, and AI/tech relevance where the JD mentions it.",
    `Resume:\n${cvSummary}`,
    "",
    `Job title: ${title}`,
    `Job description:\n${jdText}`,
    "",
    "Output ONE line exactly, nothing else:",
    'grade: <High|Medium|Low> / score: <N.N>/5 / reason: <≤15 words, why>',
  ].join("\n");
}

export type QuickResult = { grade: string; score: number; reason: string; raw: string };

/**
 * 快评单次 LLM 调用的超时上限（毫秒）。必须显著大于真实远程端点的往返延迟
 * （网络抖动 / 冷启动 / 把 ~4k 字简历摘要 + 整段 JD 内联进 prompt 的生成时间），
 * 又必须小于插件侧 /api/quick-eval 的外层 fetch 超时（见 extension/background.js
 * 的 AbortSignal.timeout），否则外层先 abort、错误会被降级成笼统的「本地 web
 * 服务/接口异常」。原写死 3000ms 过紧，正常偏慢的端点几乎必被 abort，抛出裸
 * DOMException「This operation was aborted」直显给用户。
 */
export const QUICK_EVAL_TIMEOUT_MS = 15000;

/**
 * 单轮快评的输出预算。使用中的密钥可能是推理型模型（如 u2-flash），思考过程同样
 * 计入 completion token：原写死 300 时实测 reasoning_content 吃掉 1039 token、
 * finish_reason=length、message.content 为空，解析静默回退成 0 分，用户误当成真实
 * 打分。1500 给「思考 + 单行答案」都留出余量。
 */
export const QUICK_EVAL_MAX_TOKENS = 1500;

/**
 * 连接测试（ADR-0083 工单 04）的内层超时：探测请求只发一条 ping 消息、
 * max_tokens=1，正常端点亚秒级返回；8s 仍无响应即可判定不可达。必须显著
 * 小于前端 fetch 的外层预算（key-vault-card 的 12s），否则外层先 abort、
 * 用户只能看到笼统的「服务异常」而拿不到分类文案（quick-eval-timeout 同族教训）。
 */
export const QUICK_TEST_TIMEOUT_MS = 8000;

export type ProbeResult = { ok: boolean; reason?: string; latencyMs?: number };

/**
 * 向密钥束指向的端点发一次最小 chat/completions 探测。失败原因经
 * classifyProbeFailure 分类；结果里绝不回显密钥，也不打印任何请求头。
 */
export async function probeQuickKey(cfg: QuickConfig): Promise<ProbeResult> {
  const baseUrl = resolveBaseUrl(cfg);
  const endpoint = `${baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QUICK_TEST_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey || ""}`,
      },
      body: JSON.stringify({
        model: cfg.model || defaultModelFor(cfg.provider),
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, reason: classifyProbeFailure({ status: res.status }) };
    }
    // Loomy 登录失效也返回 HTTP 200 + 业务码 100002：只看状态码会误判为可用。
    if (cfg.provider === "loomy") {
      const payload = await res.json().catch(() => null);
      if (isLoomyAuthPayload(payload)) return { ok: false, reason: "auth" };
    }
    return { ok: true, latencyMs: Date.now() - startedAt };
  } catch {
    // fetch 抛错只有两类：超时 abort / 真网络异常（DNS/拒绝连接），分类器区分。
    return { ok: false, reason: classifyProbeFailure({ aborted: controller.signal.aborted }) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 单轮直连 LLM 快评。OpenAI 兼容 /chat/completions，非流式，max_tokens 下限保证
 * 解析；受 QUICK_EVAL_TIMEOUT_MS 超时保护，失败抛错（供 route 降级为「快评不可用」）。
 */
export async function quickEvaluate(
  cfg: QuickConfig,
  opts: { title: string; jdText: string; cvSummary: string },
): Promise<QuickResult> {
  const baseUrl = resolveBaseUrl(cfg);
  const endpoint = `${baseUrl}/chat/completions`;
  const prompt = buildQuickPrompt(opts.title, opts.jdText, opts.cvSummary);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QUICK_EVAL_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey || ""}`,
      },
      body: JSON.stringify({
        model: cfg.model || defaultModelFor(cfg.provider),
        messages: [{ role: "user", content: prompt }],
        max_tokens: QUICK_EVAL_MAX_TOKENS,
        temperature: 0.2,
        stream: false,
      }),
      signal: controller.signal,
    });
  } catch (e) {
    // 超时经 AbortController 触发 → fetch 抛 name=AbortError 的 DOMException
    // （message="This operation was aborted"）。翻译成可读中文，绝不让裸英文
    // 漏到中文 UI；非超时的网络错误（DNS/连接失败等）原样上抛。
    if ((e as Error)?.name === "AbortError") {
      throw new Error(
        `快评超时：AI 端点 ${QUICK_EVAL_TIMEOUT_MS / 1000}s 内未响应，请稍后重试或换更快的模型`,
      );
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`quick-eval LLM HTTP ${res.status}`);
  }
  const data = await res.json();
  // Loomy 登录失效是 HTTP 200 + 业务码 100002：不拦下来会被当成「返回为空」。
  if (isLoomyAuthPayload(data)) {
    throw new Error(
      "快评失败：Loomy 登录已失效 —— 到 Loomy 桌面端重新登录后在配置页点「重新读取」，或编辑该账号粘贴新的 session",
    );
  }
  const choice = data?.choices?.[0];
  const content: string = choice?.message?.content ?? data?.content ?? "";
  // 空正文必须抛错，不能落成 0 分：推理型模型把预算烧在 reasoning_content 上时
  // 正文为空，静默回退会让徽章显示「快评 0/5」，用户误读成真实打分。
  if (!String(content).trim()) {
    throw new Error(
      choice?.finish_reason === "length"
        ? `快评失败：模型输出被截断（max_tokens=${QUICK_EVAL_MAX_TOKENS} 用尽），请换非推理型模型或调高上限`
        : "快评失败：模型返回为空，请稍后重试或换模型",
    );
  }
  const parsed = parseQuickResult(content);
  // 分数解析不出（模型换了写法，如「2.5 out of 5」）时同样不能落 0 分：
  // 0 不在打分刻度上（下限 0.5），出现 0 一定是解析失败而不是真实评价。
  if (parsed.score <= 0) {
    const snippet = String(parsed.raw || content).trim().slice(0, 120);
    throw new Error(`快评失败：模型没按格式给出分数（${snippet}）`);
  }
  return parsed;
}

/**
 * 全角数字/句点/斜杠/冒号归一。中文模型时常把「2.5/5」写成「２.５／５」，
 * 不归一的话 score 正则整条落空、分数静默变 0。
 */
function normalizeScalars(raw: string): string {
  return String(raw ?? "")
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    .replace(/[．。]/g, ".")
    .replace(/／/g, "/")
    .replace(/：/g, ":");
}

/** 解析 LLM 输出的单行，宽容处理：提取 grade/score/reason，失败回退空值。 */
export function parseQuickResult(raw: string): QuickResult {
  const text = normalizeScalars(raw).trim();
  const line = text.split("\n").find((l) => /score\s*:\s*\d/.test(l)) || "";
  const gradeMatch = line.match(/grade\s*:\s*(\w+)/i);
  // 分母写法不固定：`2.5/5`、`2.5 out of 5`、`2.5 of 5`、只给 `2.5` 都要认。
  const scoreMatch = line.match(/score\s*:\s*(\d+(?:\.\d+)?)\s*(?:\/\s*5|out\s+of\s+5|of\s+5)?/i);
  const reasonMatch = line.match(/reason\s*:\s*(.+)$/i);
  const score = scoreMatch ? clampScore(parseFloat(scoreMatch[1])) : 0;
  return {
    grade: gradeMatch ? gradeMatch[1] : "",
    score,
    reason: reasonMatch ? reasonMatch[1].trim() : "",
    raw: line,
  };
}

/** 归一化到 0~5。 */
function clampScore(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(5, Math.max(0, n));
}