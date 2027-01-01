// Batch evaluate — the pipeline page's "re-evaluate N selected" path.
//
// Runs the SAME engine as single evaluation (/api/run): the CLI + model picked
// on the config page, the same evaluate prompt per URL, the same honesty gate
// (green requires a clean exit AND a report actually written). Where it differs
// is ORCHESTRATION, and that is exactly what lets it run in PARALLEL where a
// row of single-evaluate cards cannot:
//
//   The single evaluate prompt (buildPrompt) tells each worker to reserve its
//   OWN report number and merge the tracker ITSELF. N concurrent workers doing
//   that on the same files races both — which is why /api/run serializes. This
//   route instead reserves a CONTIGUOUS RANGE up front
//   (reserve-report-num.mjs --count N), hands each worker its own number via
//   buildBatchPrompt, and tells it NOT to merge. Each worker then writes only
//   ITS OWN reports/{num}-*.md and batch/tracker-additions/{num}-*.tsv — no
//   shared mutable state, so concurrency is safe by construction. When every
//   worker is done, the orchestrator runs merge-tracker.mjs ONCE to fold all
//   rows into data/applications.md, then releases the whole reserved range.
//
// Streams NDJSON events the client job runner parses:
// {type:"status"|"text"|"item"|"done"|"error"|"keepalive"} — "item" per URL.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { registerBatchRun, recordBatchItem, completeBatchRun, getBatchItems } from "@/lib/batch-items.mjs";
import { appendRunRecord } from "@/lib/run-ledger.mjs";
import { buildRunLedgerSteps } from "@/lib/run-steps.mjs";
import { buildBatchLedgerRecord } from "@/lib/batch-ledger.mjs";
import { buildBatchChildRecord } from "@/lib/batch-child-ledger.mjs";
import { resolveCli, dropCrossEngineModel, type CliSpec } from "@/lib/clis";
import { readRequestedEngines, engineForIndex } from "@/lib/batch-engines.mjs";
import { codebuddyAccountEnv, hasCodebuddyAccount, resolveCodebuddyAccountId } from "@/lib/codebuddy-accounts.mjs";
import { codeartsAccountEnv, hasCodeartsAccount, resolveCodeartsAccountId } from "@/lib/codearts-accounts.mjs";
import { qwenworkAccountEnv, hasQwenworkAccount, resolveQwenworkAccountId } from "@/lib/qwenwork-accounts.mjs";
import { hasLoomyAccount, resolveLoomyAccountId } from "@/lib/quick-vault.mjs";
import { loomyAccountEnv } from "@/lib/loomy-runtime.mjs";
import { withModelFlag, isFatalGenericStderr, classifyFatalStderr, fatalStopMessage, parseReservationOutput } from "@/lib/run-cli-support.mjs";
import { resolveWorkerInvocation } from "@/lib/worker-invocation.mjs";
import { isReservedReportFile } from "@/lib/report-files.mjs";
import { hasCompletedReportForNum } from "@/lib/run-reconcile.mjs";
import { spawnHeadlessCli, terminateCli } from "@/lib/spawn-cli.mjs";
import { careerOpsRoot, readMemory, readInbox, readApplications, readScanDates, readMarketModesDir, listMarketModes } from "@/lib/career-ops";
import { readAppConfig } from "@/lib/app-config";
import { buildBatchPrompt } from "@/lib/run-prompts.mjs";
// 报告表明职位已关闭/失效时，自动把对应 tracker 行状态改为 Expired。
import { expireClosedReport } from "@/lib/closed-report-status.mjs";
import { scheduleEvaluationCapture } from "@/lib/map/capture-runtime.mjs";
// 任务卡可读标题（「公司 · 岗位」）：派发时从 pipeline 行带、完成后从报告回填。
import { pipelineUrlLabels, reportJobLabel, trackerUrlLabels } from "@/lib/job-label.mjs";
import { normalizeUrl } from "@/lib/core/url-key.mjs";
// 评估模式（CO-65）：profile.yml 的 language.modes_dir → 实际评估模式文件。
import { resolveMarketMode } from "@/lib/market-modes.mjs";
import { acquireTrackerWrite, releaseTrackerWrite } from "@/lib/core/run-registry";
import { acquire, release, __setSizeSource, DEFAULT_POOL_SIZE, poolBucketKey, poolBucketCap, type PoolHandle } from "@/lib/core/concurrency-pool";

// Feed the per-tool concurrency pool the live configured size (app-config), re-read
// on every dispatch so a config-page edit takes effect without restart.
__setSizeSource(() => readAppConfig().concurrencyPool ?? DEFAULT_POOL_SIZE);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 800;

const MAX_URLS = 20;
// ADR-0094：批量 worker 的两道停机阀（此前一道都没有——2026-11-03 那次 OpenCode
// 额度耗尽后进程不退出，池槽被占满 61 分钟，后面排队的 worker 一起饿死）。
//   • 总时长与 /api/run 的 kind:evaluate 同口径（30 分钟）；
//   • 静默阈值更早发现“挂死”：任何 stdout/stderr 字节都会重置它，只有真的停在
//     原地才会触发；15 分钟留足了慢速 CLI（codebuddy/hy3 工具间隔实测 1-4 分钟）的余量。
const WORKER_KILL_MS = 1_800_000;
const WORKER_SILENCE_MS = 900_000;

const execFileAsync = promisify(execFile);

export async function POST(req: Request) {
  let body: { urls?: unknown; cliId?: unknown; model?: unknown; engines?: unknown; engineOffset?: unknown; jdText?: unknown; company?: unknown };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "bad json" }), { status: 400 });
  }
  const urls = Array.isArray(body.urls)
    ? body.urls.filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u.trim())).map((u) => u.trim())
    : [];
  if (urls.length === 0) {
    return new Response(JSON.stringify({ error: "at least one http(s) URL required" }), { status: 400 });
  }
  if (urls.length > MAX_URLS) {
    return new Response(JSON.stringify({ error: `too many URLs (max ${MAX_URLS} per batch)` }), { status: 400 });
  }
  // 内联 JD 文本(浏览器扩展 DOM 提取,绕过登录墙):只对单 URL 评估有意义 —
  // 一条 jdText 对应一个职位,多 URL 混用会让其余 worker 的提示错位。
  const jdText = typeof body.jdText === "string" ? body.jdText : "";
  if (jdText.trim() && urls.length !== 1) {
    return new Response(JSON.stringify({ error: "jdText is only valid with exactly one URL" }), { status: 400 });
  }
  const company = typeof body.company === "string" ? body.company : "";
  // 多工具批量：body.engines 可带多个 {cliId, model}（按菜单顺序轮流分给各项任务）；
  // 旧调用方只带 {cliId, model} 时退回单工具路径，行为不变。
  const requestedEngines = readRequestedEngines(body);
  const resolvedEngines: Array<{ cliId: string; model: string; accountId?: string; spec: CliSpec; binPath: string }> = [];
  for (const pick of requestedEngines) {
    if (pick.cliId === "codebuddy" && pick.accountId && !hasCodebuddyAccount(pick.accountId, careerOpsRoot())) {
      return new Response(JSON.stringify({ error: `Unknown CodeBuddy account '${pick.accountId}'` }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (pick.cliId === "codearts" && pick.accountId && !hasCodeartsAccount(pick.accountId, careerOpsRoot())) {
      return new Response(JSON.stringify({ error: `Unknown CodeArts account '${pick.accountId}'` }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (pick.cliId === "qwenwork" && pick.accountId && !hasQwenworkAccount(pick.accountId, careerOpsRoot())) {
      return new Response(JSON.stringify({ error: `Unknown QwenWork account '${pick.accountId}'` }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (pick.cliId === "loomy" && pick.accountId && !hasLoomyAccount(pick.accountId, careerOpsRoot())) {
      return new Response(JSON.stringify({ error: `Unknown Loomy account '${pick.accountId}'` }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const resolved = await resolveCli(pick.cliId, { accountId: pick.accountId });
    if (!resolved) {
      return new Response(JSON.stringify({ error: `CLI '${pick.cliId}' not found` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    // ADR-0073 决议 4：跨引擎脏模型守卫，与 /api/run 同一道——必须按每个工具
    // 清洗它自己的模型（不能拿一个 model 变量套给所有 worker）。清洗后的值
    // 同时用于 argv、并发池快照与台账/子台账。
    resolvedEngines.push({
      cliId: pick.cliId,
      model: dropCrossEngineModel(pick.cliId, pick.model || ""),
      ...(pick.accountId ? { accountId: pick.accountId } : {}),
      spec: resolved.spec,
      binPath: resolved.binPath,
    });
  }
  if (resolvedEngines.length === 0) {
    return new Response(JSON.stringify({ error: "CLI '' not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  // 重试多张卡时，后一张卡的分配顺位接着前一张继续数（客户端传累计项数）。
  const engineOffset =
    typeof body.engineOffset === "number" && Number.isFinite(body.engineOffset)
      ? Math.max(0, Math.trunc(body.engineOffset))
      : 0;
  const root = careerOpsRoot();
  // Same completeness + CV gates as /api/run's evaluate kind.
  for (const f of ["modes/oferta.md", "cv.md"]) {
    if (!fs.existsSync(path.join(root, f))) {
      return new Response(
        JSON.stringify({
          error: `This needs a complete career-ops checkout (${f}). CAREER_OPS_ROOT has data only — point it at a full checkout.`,
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  // 派发时的可读标签：pipeline.md 待办行写着 `URL | 公司 | 岗位`，批量 URL 与它同源，
  // 命中即让池卡片一开局就显示「公司 · 岗位」而不是裸链接；pipeline 行没写全的
  // （如管线页选中的 tracker 行重跑）再查 tracker 行的 URL 列兜底，都拼不出才回退 URL。
  const inbox = readInbox();
  const inboxLabels = pipelineUrlLabels(inbox);
  const trackerLabels = trackerUrlLabels(readApplications());
  const inboxPostedAt = new Map(inbox.filter((j) => j.url).map((j) => [j.url as string, j.postedAt]));
  // 采集卡片薪资（2026-11-04 #1217）：scan 阶段早把卡片原文写进了 pipeline.md 的 note
  // 尾段（ADR-0023），但评估 prompt 从来没传过它 —— 而两个提取链路都不保证能拿到本岗
  // 薪资（猎聘把标题+薪资区块放在 <main> 之外）。这里作为第三事实源交给 worker。
  const inboxSalary = new Map(
    inbox
      .filter((j) => j.url && j.salaryText)
      .map((j) => [j.url as string, j.salaryText as string]),
  );
  const scanDates = readScanDates();
  const reportsDir = path.join(root, "reports");
  const reportEntries = () => {
    try {
      return fs.readdirSync(reportsDir);
    } catch {
      return [];
    }
  };
  // 报告号 → 已完成报告文件（排除预留哨兵）。未知/找不到返回 null。
  const reportFileForNum = (num: number): string | null => {
    if (!Number.isFinite(num)) return null;
    const prefix = String(num).padStart(3, "0") + "-";
    const name = reportEntries().find((n) => n.startsWith(prefix) && n.endsWith(".md") && !isReservedReportFile(n));
    return name ? path.join(reportsDir, name) : null;
  };
  // 任务卡展示标签：优先「完成后回填」的报告 Machine Summary，其次派发时从 pipeline
  // 行带来的标签，两者都没有才回退 URL（不猜、不编造）。
  const labelForNum = (num: number, url: string): string => {
    const file = reportFileForNum(num);
    if (file) {
      try {
        const label = reportJobLabel(fs.readFileSync(file, "utf8"));
        if (label) return label;
      } catch {
        /* unreadable report falls back to the inbox label */
      }
    }
    return inboxLabels.get(url) || url;
  };
  // 派发时的池卡片标题：pipeline 行标签 > tracker 行标签（归一化 URL）> 扩展详情页
  // 传来的公司名（仅单 URL 有效）> URL。
  const dispatchedLabel = (u: string): string =>
    inboxLabels.get(u) || trackerLabels.get(normalizeUrl(u)) || (urls.length === 1 && company.trim() ? company.trim() : "") || u;
  const runNode = (script: string, args: string[]) =>
    execFileAsync(process.execPath, [path.join(root, script), ...args], { cwd: root });

  // promisify(execFile) resolves { stdout, stderr } on Node builds that set
  // customPromisifyArgs on execFile, but on others (some v22.x) it resolves
  // the stdout string itself — destructuring `{ stdout }` from that yields
  // undefined, and a `.trim()` on it crashes with "Cannot read properties of
  // undefined (reading 'trim')". Normalize both shapes to the text.
  const runNodeText = (out: unknown): string => {
    if (typeof out === "string") return out;
    if (out && typeof out === "object" && typeof (out as { stdout?: unknown }).stdout === "string") {
      return (out as { stdout: string }).stdout;
    }
    return "";
  };

  // --- Reserve a contiguous report-number range up front -----------------------
  // Parallel workers must NEVER compute max+1 themselves (#749); the range is
  // the single point of allocation. Each URL gets its own number in order.
  let reserved: number[] = [];
  const reserveRange = async () => {
    const stdout = runNodeText(await runNode("reserve-report-num.mjs", ["--count", String(urls.length)]));
    // parseReservationOutput (tested in tests/reservation-output-parse.test.mjs)
    // accepts 3+ digits: the allocator keeps emitting ranges past #999
    // (formatReportNumber pads, never truncates), and the old inline \d{3}
    // regex made every batch die there once reports crossed #999.
    const parsed = parseReservationOutput(stdout);
    if (!parsed) throw new Error(`unexpected reservation output: ${stdout.trim()}`);
    reserved = parsed;
    if (reserved.length !== urls.length) throw new Error(`reserved ${reserved.length} but needed ${urls.length}`);
  };

  // Did THIS worker's own number get a real (non-sentinel) report? Parallel-safe:
  // each worker owns {num}, so a match keyed on the number proves that worker
  // persisted — no cross-worker interference, unlike a global before/after diff.
  const wroteReportForNum = (num: number) => hasCompletedReportForNum(reportEntries(), num);

  // Remove this batch's reservation sentinels (reports/{NNN}-RESERVED.md).
  // Called from BOTH the normal completion path and the client-cancel path —
  // the CLI --release path runs with force:true, so it needs no ownership token.
  // Best-effort: a failure only leaves sentinels to the stale GC, never breaks
  // the batch's own outcome events.
  const releaseReserved = async () => {
    if (reserved.length === 0) return;
    try {
      await runNode("reserve-report-num.mjs", [
        "--release",
        `${reserved[0].toString().padStart(3, "0")}-${reserved[reserved.length - 1].toString().padStart(3, "0")}`,
      ]);
    } catch {
      /* release is best-effort; stale GC is the fallback */
    }
  };

  let cancelled = false;
  // ADR-0042 决议 6：服务端逐项登记的键。open 事件把它交给客户端（跨页签恢复
  // 清单用），扩展端忽略未知事件类型不受影响。
  const batchId = randomUUID();
  // ADR-0045 决议 2/5：终态即落台账（done/error/cancel 都写）——startedAt 在
  // 派发前取，ledgerEnd 随终结分支更新（默认保守判 error：没走到任何终态分支
  // 就被 finally 收场的 run 不是成功）。
  const runStartedAt = Date.now();
  const ledgerEnd: { status: "done" | "error"; msg?: string } = { status: "error", msg: "batch ended before a final status was reported" };
  const children = new Set<ReturnType<typeof spawnHeadlessCli>>();
  // Every dispatched worker holds a global-pool handle; on batch cancel we
  // dequeue the ones still waiting for a slot so they never spawn.
  const poolHandles = new Set<PoolHandle>();
  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      let closed = false;
      const send = (ev: Record<string, unknown>) => {
        if (closed) return;
        controller.enqueue(enc.encode(JSON.stringify(ev) + "\n"));
      };
      const heartbeat = setInterval(() => send({ type: "keepalive" }), 10_000);
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      // Tracker-mutating (the final merge folds rows into applications.md), so a
      // concurrent tracker.mjs delete must not race it. One token for the batch.
      const writeToken = acquireTrackerWrite();
      let ok = 0;
      let failed = 0;
      // Successfully-evaluated (report number, URL) pairs, folded into the
      // tracker by mergeTrackerRows below AND moved out of pipeline.md's
      // Pendientes by reconcilePipelineRows — without the latter, every JD
      // evaluated from the web inbox kept its `- [ ]` row and re-surfaced in
      // Pendientes on the next refresh (the "evaluated JDs came back to the
      // inbox" bug: the web path never wrote pipeline.md at all).
      const okEntries: { num: number; url: string }[] = [];

      try {
        // ADR-0042 决议 6：首个事件宣告 batchId 并登记逐项真相源——之后每个 item
        // 事件同步写入登记表，GET /api/batch-items 供其他页签/丢失累积的详情页恢复。
        send({ type: "open", batchId, kind: "batch-evaluate", total: urls.length });
        registerBatchRun(batchId, { kind: "batch-evaluate", total: urls.length });
        await reserveRange();

        // Evaluate one URL with a pre-reserved, exclusively-owned report number.
        // Each batch worker needs a slot in the global per-tool pool before it
        // spawns (ADR-0014 Q1/Q7): report numbers are still handed out in array
        // order regardless of which worker grabs a slot first. A worker dequeued
        // while queued is counted `cancelled` and never spawns.
        // ADR-0049/0054: structured workers (spec-driven — was Claude-only in
        // ADR-0049) switch to stream-json argv, enabling per-tool event
        // passthrough for real-time progress monitoring.
        const evaluateOne = (i: number, num: number) =>
          new Promise<{ cleanExit: boolean; sawError: boolean; verdict: string | null; errMsg: string | null; cancelled: boolean; startedMs: number; collectedEvents: Array<{type: string, name?: string, detail?: string, ts?: number}> }>((resolve) => {
            let sawError = false;
            let verdict: string | null = null;
            // ADR-0046：子 worker 真实执行起点（获槽后、spawn 前），供子台账行时长。
            let startedMs = 0;
            // 代理显式输出的错误行(如登录墙 `ERROR: cannot extract JD ...`)。
            // 用于让 pipeline 卡片显示真实失败原因,而非误导性的通用双消息。
            let errMsg: string | null = null;
            // ADR-0094：命中跨引擎致命错误（额度/认证/模型/传输）时的停机原因。
            let fatalReason: string | null = null;
            // 停机幂等：致命错误、看门狗、close 三条路径都会走到 finish，只允许生效一次。
            let settled = false;
            let killer: ReturnType<typeof setTimeout> | null = null;
            let idle: ReturnType<typeof setTimeout> | null = null;
            const clearTimers = () => {
              if (killer) { clearTimeout(killer); killer = null; }
              if (idle) { clearTimeout(idle); idle = null; }
            };
            // ADR-0049：收集逐工具事件供子台账持久化（T03 消费）。
            const collectedEvents: Array<{type: string, name?: string, detail?: string, ts?: number}> = [];
            const url = urls[i];
            // 本轮这一项实际分到的工具与模型（round-robin，跨工具各自独立清洗）。
            const engine = engineForIndex(resolvedEngines, i, engineOffset) ?? resolvedEngines[0];
            const { spec, binPath } = engine;
            const poolHandle = acquire({
              url,
              title: dispatchedLabel(url),
              reportNum: num,
              source: "batch",
              cliId: engine.cliId,
              model: engine.model || undefined,
              // 同账号串行：codebuddy 按有效账号分桶（每桶 1 个），其余引擎忽略。
              accountId:
                resolveCodebuddyAccountId(engine.cliId, engine.accountId, root) ||
                resolveCodeartsAccountId(engine.cliId, engine.accountId, root) ||
                resolveQwenworkAccountId(engine.cliId, engine.accountId, root) ||
                resolveLoomyAccountId(engine.cliId, engine.accountId, root) ||
                undefined,
            });
            poolHandles.add(poolHandle);
            const postedAt = inboxPostedAt.get(url) ?? scanDates.get(url);
            // 内联 JD/雇主名只对唯一 URL(扩展详情页单评估)有意义;多 URL 时
            // 上面的 400 已拦截,这里无需按 i 区分。
            const prompt = buildBatchPrompt(String(num).padStart(3, "0"), {
              input: url,
              memory: readMemory(),
              today,
              postedAt,
              unknownEmployer: readAppConfig().unknownEmployer,
              jdText: jdText.trim() || undefined,
              company: company.trim() || undefined,
              // 卡片薪资按 URL 取（每个 worker 拿自己那一条），与 jdText/company
              // 不同 —— 后者只对唯一 URL 有意义，卡片是 URL-keyed 的。
              cardSalary: inboxSalary.get(url),
              // 评估模式（CO-65）：同一份解析逻辑，批量与单条不能给出不同口径。
              marketMode: resolveMarketMode({ raw: readMarketModesDir(), available: listMarketModes() }),
            });
            // ADR-0054: worker argv comes from the shared spec-driven selector —
            // streamArgsFor (claude/qoder-cn/codebuddy audited per-kind flags) >
            // streamArgs (codex --json) > plain args — never spelled in the route.
            // `structured` engines get JSONL parsing + per-tool event passthrough
            // (ADR-0049's chain, now engine-agnostic); the rest stay plain text.
            const invocation = resolveWorkerInvocation(spec, { kind: "evaluate", prompt });
            const args = withModelFlag(
              invocation.args,
              spec.model,
              engine.model,
            );
            const finish = (outcome: { cleanExit: boolean; sawError: boolean; verdict: string | null; errMsg: string | null; cancelled?: boolean }) => {
              // close 事件可能在人工/看门狗停机之后才到达——只认第一次，否则池槽会被
              // 释放两次、状态也会被后来的“干净退出”覆盖成成功。
              if (settled) return;
              settled = true;
              clearTimers();
              poolHandles.delete(poolHandle);
              release(poolHandle.id);
              resolve({ ...outcome, startedMs, collectedEvents } as { cleanExit: boolean; sawError: boolean; verdict: string | null; errMsg: string | null; cancelled: boolean; startedMs: number; collectedEvents: typeof collectedEvents });
            };
            // Queue in the global pool; spawn only once a slot is granted. If the
            // task is dequeued (queued-cancel) while waiting, grant=false → skip.
            void (async () => {
              const started = await poolHandle.ready;
              if (!started) {
                finish({ cleanExit: false, sawError: true, verdict: null, errMsg: null, cancelled: true });
                return;
              }
              startedMs = Date.now();
              const child = spawnHeadlessCli(binPath, args, { cwd: root, env: { ...process.env, ...codebuddyAccountEnv(engine.cliId, engine.accountId, root), ...codeartsAccountEnv(engine.cliId, engine.accountId, root), ...qwenworkAccountEnv(engine.cliId, engine.accountId, root), ...loomyAccountEnv(engine.cliId, engine.accountId, root) } });
              children.add(child);
              child.stdout?.setEncoding("utf-8");
              child.stderr?.setEncoding("utf-8");
              // ADR-0049 决议 5：spawn 后立即宣告 item-running，让客户端建立
              // reportNum→行映射，后续 tool 事件凭 itemKey 路由到正确卡片。
              send({
                type: "item-running",
                reportNum: num,
                url,
                label: dispatchedLabel(url),
                cliId: engine.cliId,
                ...(engine.model ? { model: engine.model } : {}),
              });
              // ADR-0094：停机阀。三道触发源（致命错误行 / 静默过久 / 总时长）共用一个出口：
              // 写清原因 → 终止整棵进程树 → 交给 close 收尾（finish 幂等）。
              const stopNow = (reason: string) => {
                if (settled) return;
                fatalReason = reason;
                errMsg = reason;
                send({ type: "text", text: `\n\u274C ${url}: ${reason} — the run was stopped.\n` });
                terminateCli(child);
                // 立即结案，不等 close：这是「停止评估」的语义——拿回池槽、把失败写进
                // 卡片与子台账，都发生在此刻；taskkill 迟迟不回也不会再堵住队列
                // （close 到达时会被 settled 拦住，不会二次结案）。
                finish({ cleanExit: false, sawError: true, verdict, errMsg: reason });
              };
              const armIdle = () => {
                if (settled) return;
                if (idle) clearTimeout(idle);
                idle = setTimeout(
                  () => stopNow(`The CLI produced no output for ${Math.round(WORKER_SILENCE_MS / 60000)} minutes — it appears hung`),
                  WORKER_SILENCE_MS,
                );
              };
              killer = setTimeout(() => stopNow("This run hit the harness's 30-minute limit and was stopped"), WORKER_KILL_MS);
              armIdle();
              if (invocation.structured) {
                // Structured engines (ADR-0054): JSONL-buffer stdout, parse each
                // event via the engine's OWN spec.parseEvent, forward tool events
                // and extract VERDICT/ERROR from parsed text.
                let textBuf = "";
                let lineBuf = "";
                const processLine = (line: string) => {
                  const ev = spec.parseEvent!(line);
                  if (ev?.text) {
                    textBuf += ev.text;
                    // 取最后一条匹配（与原逐 chunk 覆盖语义一致：多条时最贴近失败处的胜出）。
                    const vms = textBuf.match(/VERDICT:[^\n]*/gi);
                    if (vms?.length) verdict = vms[vms.length - 1];
                    const ems = textBuf.match(/ERROR:[^\n]*/gi);
                    if (ems?.length) errMsg = ems[ems.length - 1];
                  }
                  if (ev?.tool) {
                    const detail = ev.detail || undefined;
                    send({ type: "tool", itemKey: num, name: ev.tool, ...(detail ? { detail } : {}) });
                    collectedEvents.push({ type: "tool", name: ev.tool, ...(detail ? { detail } : {}), ts: Date.now() });
                  }
                  if (ev?.error) {
                    sawError = true;
                    // ADR-0094：结构化引擎自报的 error 同样立即停机，不等它自己退。
                    stopNow(fatalStopMessage({ reason: "The CLI reported an error", text: ev.error }));
                  }
                };
                child.stdout?.on("data", (chunk: string) => {
                  armIdle();
                  lineBuf += chunk;
                  let nl: number;
                  while ((nl = lineBuf.indexOf("\n")) !== -1) {
                    const line = lineBuf.slice(0, nl).trim();
                    lineBuf = lineBuf.slice(nl + 1);
                    if (line) processLine(line);
                  }
                });
                // Flush any trailing line the CLI didn't newline-terminate.
                child.on("close", () => {
                  if (lineBuf.trim()) { processLine(lineBuf.trim()); lineBuf = ""; }
                });
              } else {
                // Non-structured engines (ADR-0054): plain text stdout, regex-sniff
                // VERDICT/ERROR (legacy path, byte-identical to pre-0054 behavior).
                child.stdout?.on("data", (chunk: string) => {
                  armIdle();
                  const vm = chunk.match(/VERDICT:[^\n]*/i);
                  if (vm) verdict = vm[0];
                  const em = chunk.match(/ERROR:[^\n]*/i);
                  if (em) errMsg = em[0];
                });
              }
              // 逐行分类 stderr,而非裸嗅探 "error|fatal":openCode/Claude 会把进度
              // 遥测(横幅、模型行、MCP 透传)写到 stderr,裸词会误判干净运行为失败 —
              // 与 /api/run 同一套 per-CLI 分类器(spec.stderrIsFatal,回退 generic)。
              // 分块可能切在词中间,先按行缓冲再分类;关闭时冲刷残留行。
              const isFatalStderr = spec.stderrIsFatal ?? isFatalGenericStderr;
              let stderrBuf = "";
              const flagStderrLine = (line: string) => {
                if (!line.trim()) return;
                // ADR-0094：先问跨引擎致命类别（额度/认证/模型/传输）——命中就停，
                // 不等进程自己退出。OpenCode 在额度耗尽后正是永不退出（2026-11-03）。
                const fatal = classifyFatalStderr(line);
                if (fatal) {
                  stopNow(fatalStopMessage(fatal));
                  return;
                }
                // 旧的 per-CLI 宽判定保留：它只参与最终成败标记，不再触发停机。
                if (isFatalStderr(line)) sawError = true;
              };
              child.stderr?.on("data", (chunk: string) => {
                armIdle();
                stderrBuf += chunk;
                let nl;
                while ((nl = stderrBuf.indexOf("\n")) !== -1) {
                  const line = stderrBuf.slice(0, nl);
                  stderrBuf = stderrBuf.slice(nl + 1);
                  flagStderrLine(line);
                }
              });
              child.on("error", (err) => {
                sawError = true;
                send({ type: "text", text: `\u274C ${url}: ${err.message}\n` });
                finish({ cleanExit: false, sawError: true, verdict: null, errMsg });
              });
              child.on("close", (code) => {
                if (stderrBuf) {
                  flagStderrLine(stderrBuf);
                  stderrBuf = "";
                }
                // fatalReason 优先：它比通用的 "hit an error" 信息量高得多。
                finish({ cleanExit: code === 0 && !fatalReason, sawError, verdict, errMsg: fatalReason ?? errMsg });
                children.delete(child);
              });
            })();
          });
        // 并发名额按「每个工具 N 个」计算（配置项 concurrencyPool）：同时放行的
        // 上限 = 本轮工具数 × N（再受任务总数约束），与 round-robin 的周期一致，
        // 每完成一项补上的下一顺位正好回到刚空出的那个工具；真正的跨批次/跨卡
        // 互斥仍由 per-tool 并发池按 cliId 分桶把关。
        const perToolCap = Math.max(1, Math.trunc(readAppConfig().concurrencyPool ?? DEFAULT_POOL_SIZE) || DEFAULT_POOL_SIZE);
        // 放行上限 = 各桶上限之和：普通工具每桶 perToolCap；codebuddy 按有效账号分桶、每桶 1
        // （同账号串行，见 concurrency-pool.ts）。
        const bucketCaps = new Map<string, number>();
        for (const e of resolvedEngines) {
          const k = poolBucketKey({
            cliId: e.cliId,
            accountId: resolveCodebuddyAccountId(e.cliId, e.accountId, root) || resolveCodeartsAccountId(e.cliId, e.accountId, root) || resolveQwenworkAccountId(e.cliId, e.accountId, root) || resolveLoomyAccountId(e.cliId, e.accountId, root),
          });
          bucketCaps.set(k, poolBucketCap(k, perToolCap));
        }
        const poolLimit = Math.max(1, Math.min(urls.length, [...bucketCaps.values()].reduce((s, n) => s + n, 0)));
        let cursor = 0;
        let active = 0;
        await new Promise<void>((poolDone) => {
          const pump = () => {
            if (cancelled) {
              if (active === 0) poolDone();
              return;
            }
            while (cursor < urls.length && active < poolLimit) {
              const i = cursor++;
              const num = reserved[i];
              active++;
              send({ type: "status", label: `[${i + 1}/${urls.length}] ${urls[i]} (report #${num})` });
              evaluateOne(i, num)
                .then((outcome) => {
                  const itemOk = outcome.cleanExit && !outcome.sawError && wroteReportForNum(num);
                  if (itemOk) {
                    ok++;
                    okEntries.push({ num, url: urls[i] });
                  }
                  else failed++;
                  // 展示名：成功项读报告回填「公司 · 岗位」，失败项保留 URL（无报告可读，
                  // 猜公司名就是编造）。子项清单与逐项登记表共用这个名字。
                  const itemLabel = itemOk ? labelForNum(num, urls[i]) : urls[i];
                  // reason 判定链只算一次，NDJSON item 事件与服务端登记表共用
                  // （评审修复：两条通道的失败原因必须一致，恢复清单不得比实时
                  // 流少兜底文案）。
                  const score = itemOk && outcome.verdict
                    ? parseFloat((outcome.verdict.match(/([0-5](?:\.\d)?)/) ?? [])[1] ?? "") || null
                    : null;
                  const reason = itemOk
                    ? undefined
                    : outcome.cancelled
                      ? "cancelled"
                      : outcome.errMsg
                        ? outcome.errMsg.slice(0, 200)
                        : !outcome.cleanExit || outcome.sawError
                          ? "the run hit an error before finishing — re-run it to verify"
                          : "the worker ran but never saved a report/tracker row";
                  // ADR-0046：子项计时（成功项才有真实起点），供卡片「时长」与子台账行同值。
                  const itemEndedMs = Date.now();
                  const itemStartedMs = itemOk && outcome.startedMs ? outcome.startedMs : undefined;
                  // 本项实际分到的工具（与 evaluateOne 内同一套 round-robin 取法），供事件、
                  // 登记表、子台账与终态台账记录逐项归属。
                  const engine = engineForIndex(resolvedEngines, i, engineOffset) ?? resolvedEngines[0];
                  send({
                    type: "item",
                    url: urls[i],
                    ok: itemOk,
                    score,
                    // ADR-0046：成功项把预分配报告号透出，供卡片跳 /report/{num}（失败无报告不带）。
                    reportNum: itemOk ? num : undefined,
                    startedAt: itemStartedMs,
                    finishedAt: itemStartedMs != null ? itemEndedMs : undefined,
                    reason,
                    cliId: engine.cliId,
                    ...(engine.model ? { model: engine.model } : {}),
                  });
                  // ADR-0049：折叠收集到的逐工具事件为步骤时间线（供子台账 + 登记表）。
                  const itemSteps = itemOk && outcome.collectedEvents.length > 0
                    ? buildRunLedgerSteps(outcome.collectedEvents)
                    : undefined;
                  // ADR-0042 决议 6：逐项结论同步入服务端登记表（幂等，事件乱序安全）。
                  recordBatchItem(batchId, {
                    key: urls[i],
                    label: itemLabel,
                    ok: itemOk,
                    skipped: false,
                    score,
                    reportNum: itemOk ? num : undefined,
                    startedAt: itemStartedMs,
                    finishedAt: itemStartedMs != null ? itemEndedMs : undefined,
                    reason,
                    ...(itemSteps?.length ? { steps: itemSteps } : {}),
                    cliId: engine.cliId,
                    ...(engine.model ? { model: engine.model } : {}),
                  });
                  // ADR-0046：成功子项即时写一条独立子台账行（不等批量终态），
                  // 使其能被 /jobs/[id] 当独立工作器打开。fire-and-forget，失败不反噬 run。
                  if (itemOk) {
                    try {
                      appendRunRecord(root, buildBatchChildRecord({
                        batchId,
                        childKind: "batch-evaluate-item",
                        key: urls[i],
                        label: itemLabel,
                        startedAt: outcome.startedMs || runStartedAt,
                        finishedAt: itemEndedMs,
                        cliId: engine.cliId,
                        model: engine.model,
                        reportNum: num,
                        steps: itemSteps,
                      }));
                    } catch (e) {
                      console.error("[run-ledger] batch child append failed:", e instanceof Error ? e.message : e);
                    }
                  }
                  send({
                    type: "text",
                    text: itemOk
                      ? `\u2705 [${i + 1}/${urls.length}] done: ${urls[i]}${outcome.verdict ? ` — ${outcome.verdict}` : ""}\n`
                      : outcome.cancelled
                        ? `\u2391 [${i + 1}/${urls.length}] cancelled: ${urls[i]}\n`
                        : `\u26A0\uFE0F [${i + 1}/${urls.length}] NOT recorded: ${urls[i]}\n`,
                  });
                })
                .catch(() => failed++)
                .finally(() => {
                  active--;
                  pump();
                });
            }
            if (cursor >= urls.length && active === 0) poolDone();
          };
          pump();
        });
        // Fold all tracker-additions rows into data/applications.md ONCE.
        // merge-tracker takes the core tracker lock itself, so this is the only
        // writer of applications.md for this batch — workers never touched it.
        // Runs in BOTH branches, cancelled or not: workers may have completed
        // and written valid reports+TSVs before a client disconnect, and
        // leaving those rows out of the tracker would silently lose a finished
        // re-evaluation (the user's "date column didn't change" after a web
        // re-eval was exactly this — reports written, merge never ran).
        const mergeTrackerRows = async () => {
          send({ type: "status", label: "Merging tracker rows..." });
          try {
            const stdout = runNodeText(await runNode("merge-tracker.mjs", []));
            if (stdout.trim()) send({ type: "text", text: `${stdout.trim()}\n` });
          } catch (err) {
            send({ type: "text", text: `\u26A0\uFE0F merge-tracker: ${(err as Error).message}\n` });
          }
        };
        // 报告表明职位已关闭/失效时，自动把对应 tracker 行状态改为 Expired（--report N
        // 按报告链接定位，避开 tracker 行号与报告号分叉）。已由 worker 写成 Expired
        // 的项在 set-status 里是幂等 no-op；状态写失败只记日志，不影响批量收尾。
        const expireClosedReports = async () => {
          if (okEntries.length === 0) return;
          for (const entry of okEntries) {
            try {
              const closed = await expireClosedReport({
                rootDir: root,
                reportNum: String(entry.num).padStart(3, "0"),
              });
              if (closed.changed) {
                send({
                  type: "text",
                  text: `\u2139\uFE0F 页面显示职位已关闭/失效，报告 #${entry.num} 的状态已自动更新为职位已失效（Expired）\n`,
                });
              } else if (closed.closed && closed.error) {
                console.error(`[batch-evaluate] auto-expire report #${entry.num} failed: ${closed.error}`);
              }
            } catch (err) {
              console.error(`[batch-evaluate] auto-expire report #${entry.num} crashed:`, err instanceof Error ? err.message : err);
            }
          }
        };
        // Move the batch's successfully-evaluated rows out of pipeline.md's
        // Pendientes (into Procesadas, with their report links). Best-effort:
        // a failure only means those rows stay in the inbox for a later pass —
        // the tracker merge above has already recorded them, so this must
        // never fail the batch or misreport a finished evaluation.
        const reconcilePipelineRows = async () => {
          if (okEntries.length === 0) return;
          send({ type: "status", label: "Reconciling pipeline.md..." });
          try {
            const stdout = runNodeText(
              await runNode("reconcile-pipeline.mjs", okEntries.flatMap((e) => ["--entry", `${e.num}|${e.url}`])),
            );
            if (stdout.trim()) send({ type: "text", text: `${stdout.trim()}\n` });
          } catch (err) {
            send({ type: "text", text: `\u26A0\uFE0F reconcile-pipeline: ${(err as Error).message}\n` });
          }
        };
        if (cancelled) {
          // Client dropped the connection mid-batch: still fold whatever the
          // workers finished, then release the reserved range so the numbers
          // are not held hostage until the stale GC.
          await mergeTrackerRows();
          await expireClosedReports();
          await reconcilePipelineRows();
          await releaseReserved();
          send({ type: "error", msg: "Batch cancelled." });
          ledgerEnd.status = "error";
          ledgerEnd.msg = "Batch cancelled.";
        } else {
          await mergeTrackerRows();
          await expireClosedReports();
          await reconcilePipelineRows();
          // Clean up reservation sentinels — completed slots already hold real
          // reports, so releasing the range only removes leftover placeholders.
          await releaseReserved();
          // Honesty gate, same discipline as /api/run's: a batch where NOTHING
          // was recorded is a failed batch, not a green card. The 2026-09-15
          // permission outage ended 80/80 workers with zero reports and this
          // still sent done — the card banked "done" and fired co-job-done
          // refreshes for data that did not exist.
          if (ok === 0 && failed > 0) {
            const allFailedMsg = `All ${failed} evaluation(s) failed — no reports or tracker rows were written. See the NOT recorded lines above for per-URL reasons.`;
            send({ type: "error", msg: allFailedMsg });
            ledgerEnd.status = "error";
            ledgerEnd.msg = allFailedMsg;
          } else {
            send({ type: "done", ok, failed });
            ledgerEnd.status = "done";
            ledgerEnd.msg = undefined;
          }
        }
        // 评估完成后自动补抓地点（fire-and-forget，逐条串行）：无论正常结束还是中途取消，
        // 已写出报告的岗位都补一次地点，让它们在地图上直接可见。
        if (okEntries.length > 0) {
          void scheduleEvaluationCapture(
            root,
            okEntries.map((entry) => ({ url: entry.url, layer: "evaluated" })),
          );
        }
      } catch (err) {
        // Anything after a successful reserveRange() that throws (e.g. send()
        // failing on a dropped stream) skips both the cancel and normal-completion
        // branches above, so release the reserved range here too — otherwise the
        // sentinels sit until the 4h stale GC. Best-effort, same as everywhere else.
        await releaseReserved();
        send({ type: "error", msg: (err as Error).message });
        ledgerEnd.status = "error";
        ledgerEnd.msg = (err as Error).message;
      } finally {
        // ADR-0042 决议 6：批量终态（含取消/异常），登记表条目转为淘汰候选。
        completeBatchRun(batchId);
        // ADR-0045 决议 2/5：终态即落台账，内嵌已完成部分的逐项快照。
        // fire-and-forget，与 /api/run 的 recordEnd 同纪律：台账失败绝不反噬 run。
        try {
          // 单条批量（扩展详情页单评估走这条路径）在终态历史卡上也显示「公司 · 岗位」，
          // 而不是笼统的「批量评估 · 1 项」；回填不到（无报告/无标签）时保留计数标题。
          const singleTitle = urls.length === 1 ? labelForNum(reserved[0], urls[0]) : "";
          appendRunRecord(root, buildBatchLedgerRecord({
            batchId,
            kind: "batch-evaluate",
            title: singleTitle && singleTitle !== urls[0] ? singleTitle : `批量评估 · ${urls.length} 项`,
            input: urls.length === 1 ? urls[0] : `${urls[0]} +${urls.length - 1}`,
            startedAt: runStartedAt,
            total: urls.length,
            status: ledgerEnd.status,
            msg: ledgerEnd.msg,
            cliId: resolvedEngines[0]?.cliId,
            model: resolvedEngines[0]?.model,
            engines: resolvedEngines.map((e) => ({ cliId: e.cliId, ...(e.model ? { model: e.model } : {}) })),
            items: getBatchItems(batchId) ?? [],
          }));
        } catch (e) {
          console.error("[run-ledger] batch append failed:", e instanceof Error ? e.message : e);
        }
        releaseTrackerWrite(writeToken);
        close();
      }
    },
    cancel() {
      cancelled = true;
      // SIGTERM 每个 in-flight worker；pool pump 检查 `cancelled` 并停止
      // 分发更多。必须按进程树终止（terminateCli），否则 CLI 派生的子进程
      // 残留成孤儿。
      for (const child of children) {
        terminateCli(child);
      }
      children.clear();
      // 排队中的 worker 还未 spawn——dequeue 它们，让各自的 pool-ready 以 false
      // resolve，从而永不 spawn（ADR-0014 Q5 的 dequeue 路径）。
      for (const h of poolHandles) {
        h.cancel();
      }
      poolHandles.clear();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}