/**
 * closed-report-status.mjs — 报告落盘后，若报告表明职位已关闭/失效，
 * 通过规范写入路径 set-status.mjs 把对应 tracker 行状态改成 Expired（职位已失效）。
 *
 * 为什么走 set-status.mjs：applications.md 只能由规范 CLI 在共享锁下改（见 AGENTS.md
 * 的 Pipeline Integrity）；`--report N` 按报告链接定位行，避开 tracker 行号与报告号
 * 长期分叉的问题。这里全程 best-effort：状态写失败只返回错误信息，绝不抛出拖垮评估。
 */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { detectClosedPosting } from "./report-liveness.mjs";
import { reportFileIndex } from "./report-files.mjs";
import { parseCliJson } from "./status-cli.mjs";

/** 写进 tracker Notes 的自动标记文案。 */
export const AUTO_EXPIRED_NOTE = "页面显示职位已关闭，自动标记为职位已失效";

const SET_STATUS_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

/**
 * 将备注单行化并去掉会破坏 Markdown 表格的字符（与 /api/status 同口径）。
 *
 * @param {unknown} note
 * @returns {string}
 */
export function sanitizeTrackerNote(note) {
  return String(note ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[|*]/g, "/")
    .trim()
    .slice(0, 200);
}

/**
 * 组装 set-status.mjs 的参数；报告号非法返回 null。
 *
 * @param {string | number} reportNum
 * @param {string} [note]
 * @returns {string[] | null}
 */
export function buildExpireArgs(reportNum, note = AUTO_EXPIRED_NOTE) {
  const raw = String(reportNum ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  return [
    "--report",
    String(parseInt(raw, 10)),
    "Expired",
    "--note",
    sanitizeTrackerNote(note),
    "--source",
    "web",
    "--json",
  ];
}

/**
 * 在 reports/ 下按报告号找正式报告文件（跳过 RESERVED 哨兵）；找不到返回 null。
 *
 * @param {string} rootDir career-ops 根目录
 * @param {string | number} reportNum
 * @returns {string | null}
 */
export function findReportFileForNum(rootDir, reportNum) {
  const num = parseInt(String(reportNum ?? ""), 10);
  if (!Number.isFinite(num)) return null;
  let names;
  try {
    names = fs.readdirSync(path.join(rootDir, "reports"));
  } catch {
    return null;
  }
  const name = reportFileIndex(names).get(num);
  return name ? path.join(rootDir, "reports", name) : null;
}

/** 默认的 set-status.mjs 调用（相对路径脚本 + 共享锁等待上限）。 */
function runSetStatusDefault({ rootDir, args, timeoutMs = SET_STATUS_TIMEOUT_MS, lockWaitMs = LOCK_WAIT_MS }) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(rootDir, "set-status.mjs"), ...args],
      {
        cwd: rootDir,
        timeout: timeoutMs,
        env: { ...process.env, CAREER_OPS_TRACKER_LOCK_TIMEOUT_MS: String(lockWaitMs) },
      },
      (err, stdout, stderr) => {
        const e = /** @type {(NodeJS.ErrnoException & { killed?: boolean }) | null} */ (err);
        const code = typeof e?.code === "number" ? e.code : e ? -1 : 0;
        resolve({
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut: e?.killed === true,
        });
      },
    );
  });
}

/**
 * 如果报告表明职位已关闭/失效，就把对应 tracker 行状态更新为 Expired。
 *
 * @param {{
 *   rootDir: string,
 *   reportNum: string | number,
 *   note?: string,
 *   findReportFile?: (reportNum: string | number) => string | null,
 *   readFileText?: (file: string) => string,
 *   runSetStatus?: (args: string[]) => Promise<{code: number, stdout: string, stderr: string, timedOut?: boolean}>,
 * }} opts
 * @returns {Promise<{
 *   closed: boolean, changed: boolean, evidence?: string, reason?: string,
 *   code?: number, error?: string,
 * }>}
 */
export async function expireClosedReport({
  rootDir,
  reportNum,
  note = AUTO_EXPIRED_NOTE,
  findReportFile = (n) => findReportFileForNum(rootDir, n),
  readFileText = (file) => fs.readFileSync(file, "utf8"),
  runSetStatus = (args) => runSetStatusDefault({ rootDir, args }),
}) {
  const args = buildExpireArgs(reportNum, note);
  if (!args) return { closed: false, changed: false, reason: "invalid-report-num" };

  const file = findReportFile(reportNum);
  if (!file) return { closed: false, changed: false, reason: "no-report" };

  let markdown;
  try {
    markdown = readFileText(file);
  } catch {
    return { closed: false, changed: false, reason: "unreadable-report" };
  }

  const detection = detectClosedPosting(markdown);
  if (!detection.closed) return { closed: false, changed: false, evidence: "" };

  let result;
  try {
    result = await runSetStatus(args);
  } catch (err) {
    return {
      closed: true,
      changed: false,
      evidence: detection.evidence,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const parsed = parseCliJson(result?.stdout ?? "");
  const changed = result?.code === 0 && parsed?.changed === true;
  const error =
    result?.code === 0
      ? changed
        ? ""
        : "set-status returned no change confirmation"
      : (typeof parsed?.error === "string" && parsed.error) ||
        (result?.timedOut ? "set-status timed out" : `set-status exited ${result?.code}`);
  return {
    closed: true,
    changed,
    evidence: detection.evidence,
    code: result?.code,
    ...(changed ? {} : { error }),
  };
}
