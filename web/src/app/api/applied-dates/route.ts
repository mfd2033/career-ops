import { NextResponse } from "next/server";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { careerOpsRoot, rootScript } from "@/lib/career-ops";
import { DATA_SCOPE_TRACKER, publishDataChange } from "@/lib/data-events.mjs";

export const runtime = "nodejs";

// 扩展在招聘站投递记录页读到的真实投递日期批量写回 tracker Notes
// （`Applied YYYY-MM-DD`）。写入委托给 applied-date-sync.mjs：整批一次锁、
// 一次原子写，解析与落盘规则都在核心 CLI 里，route 只管 HTTP 契约。
// 注意：批量 JSON（最多 300 条）在 Windows 上超过命令行长度上限（约 32K），
// 必须落临时文件走 --items-file，不能塞进 --items 参数。

const SYNC_TIMEOUT_MS = 60_000;
const MAX_ITEMS = 300;

function runAppliedDateSync(itemsJson: string): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean; spawnFailed: boolean }> {
  return new Promise((resolve) => {
    const tmpFile = path.join(os.tmpdir(), `applied-dates-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        /* 临时文件已被清理不致命 */
      }
    };
    try {
      fs.writeFileSync(tmpFile, itemsJson, "utf8");
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: `cannot write items temp file: ${(err as Error).message}`, timedOut: false, spawnFailed: true });
      return;
    }
    execFile(
      process.execPath,
      [rootScript("applied-date-sync"), "--items-file", tmpFile, "--json"],
      {
        cwd: careerOpsRoot(),
        timeout: SYNC_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, CAREER_OPS_TRACKER_LOCK_TIMEOUT_MS: "10000" },
      },
      (err, stdout, stderr) => {
        cleanup();
        const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        const timedOut = e?.killed === true;
        const code = typeof e?.code === "number" ? e.code : e ? -1 : 0;
        resolve({ code, stdout: stdout || "", stderr: stderr || "", timedOut, spawnFailed: !timedOut && code === -1 });
      },
    );
  });
}

export async function POST(req: Request) {
  let body: { items?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const items = Array.isArray(body.items) ? body.items : null;
  if (!items) {
    return NextResponse.json({ error: "items array required" }, { status: 400 });
  }
  if (items.length > MAX_ITEMS) {
    return NextResponse.json({ error: `too many items (${items.length}); max ${MAX_ITEMS}` }, { status: 400 });
  }

  const script = rootScript("applied-date-sync");
  if (!fs.existsSync(script)) {
    return NextResponse.json({ error: "applied-date sync needs the career-ops scripts; this root has data only" }, { status: 503 });
  }

  const { code, stdout, stderr, timedOut, spawnFailed } = await runAppliedDateSync(JSON.stringify({ items }));
  if (spawnFailed) {
    console.error(`/api/applied-dates: applied-date-sync.mjs failed to run: ${stderr.trim()}`);
    return NextResponse.json({ error: "applied-date sync failed to run" }, { status: 500 });
  }
  if (timedOut) {
    return NextResponse.json({ error: "applied-date sync timed out" }, { status: 504 });
  }

  let parsed: { ok?: boolean; updated?: number; unchanged?: number; unmatched?: number; ambiguous?: number; invalid?: number; items?: unknown[]; error?: string; code?: string } | null = null;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    parsed = null;
  }
  if (!parsed) {
    const firstBrace = stdout.indexOf("{");
    const lastBrace = stdout.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(stdout.slice(firstBrace, lastBrace + 1));
      } catch {
        parsed = null;
      }
    }
  }

  if (code !== 0) {
    if (!parsed && stderr.trim()) console.error(`/api/applied-dates: applied-date-sync.mjs exited ${code}: ${stderr.trim()}`);
    const status = code === 4 ? 503 : code === 1 && parsed?.code === "usage" ? 400 : code === 2 ? 404 : 500;
    return NextResponse.json(
      { error: parsed?.error || "applied-date sync failed", ...(parsed?.code ? { code: parsed.code } : {}) },
      { status, ...(status === 503 ? { headers: { "Retry-After": "5" } } : {}) },
    );
  }
  if (!parsed) {
    return NextResponse.json({ error: "applied-date sync returned no result" }, { status: 500 });
  }

  if ((parsed.updated ?? 0) > 0) publishDataChange(DATA_SCOPE_TRACKER);
  return NextResponse.json({ ok: true, ...parsed });
}
