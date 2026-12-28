// Tests for the report → Expired status writer used by the evaluation routes.
//
// expireClosedReport must only spawn set-status.mjs when the report actually
// says the posting is closed, must route through the canonical CLI with
// --report N (not a bare number or a hand edit), and must never throw into the
// evaluation run: a failed status write is narrated, not fatal.
//
// Run:  node --test tests/lib/closed-report-status.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUTO_EXPIRED_NOTE,
  buildExpireArgs,
  expireClosedReport,
  findReportFileForNum,
  sanitizeTrackerNote,
} from "../../src/lib/closed-report-status.mjs";

const CLOSED_MD = `# Evaluation: Acme — Dev
**Legitimacy:** Suspicious
## Machine Summary
\`\`\`yaml
discard_reasons:
  - posting_closed
\`\`\`
`;
const OPEN_MD = `# Evaluation: Acme — Dev
**Legitimacy:** Proceed with Caution
## Machine Summary
\`\`\`yaml
discard_reasons:
  - salary_too_low
\`\`\`
`;

test("buildExpireArgs: canonical CLI args with --report and --source web", () => {
  const args = buildExpireArgs("042");
  assert.deepEqual(args, [
    "--report",
    "42",
    "Expired",
    "--note",
    AUTO_EXPIRED_NOTE,
    "--source",
    "web",
    "--json",
  ]);
  assert.equal(buildExpireArgs("bad"), null);
});

test("sanitizeTrackerNote: strips table-breaking characters and newlines", () => {
  assert.equal(sanitizeTrackerNote("  a|b\nc*d  "), "a/b c/d");
  assert.equal(sanitizeTrackerNote("x".repeat(300)).length, 200);
});

test("expireClosedReport: a closed report triggers set-status and reports changed", async () => {
  const calls = [];
  const res = await expireClosedReport({
    rootDir: path.join(os.tmpdir(), "career-ops-does-not-matter"),
    reportNum: "042",
    findReportFile: () => "C:\\fake\\reports\\042-acme-2026-12-28.md",
    readFileText: () => CLOSED_MD,
    runSetStatus: async (args) => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify({ changed: true, num: 42, newStatus: "Expired" }), stderr: "" };
    },
  });
  assert.equal(res.closed, true);
  assert.equal(res.changed, true);
  assert.match(res.evidence, /posting_closed/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "--report");
  assert.equal(calls[0][1], "42");
  assert.equal(calls[0][2], "Expired");
});

test("expireClosedReport: an open report never spawns set-status", async () => {
  let called = false;
  const res = await expireClosedReport({
    rootDir: path.join(os.tmpdir(), "career-ops-does-not-matter"),
    reportNum: "043",
    findReportFile: () => "C:\\fake\\reports\\043-acme-2026-12-28.md",
    readFileText: () => OPEN_MD,
    runSetStatus: async () => {
      called = true;
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  assert.equal(res.closed, false);
  assert.equal(res.changed, false);
  assert.equal(called, false);
});

test("expireClosedReport: missing or unreadable report is a no-op", async () => {
  let called = false;
  const runSetStatus = async () => {
    called = true;
    return { code: 0, stdout: "{}", stderr: "" };
  };
  const missing = await expireClosedReport({
    rootDir: "/tmp",
    reportNum: "044",
    findReportFile: () => null,
    runSetStatus,
  });
  assert.equal(missing.closed, false);
  assert.equal(missing.reason, "no-report");

  const unreadable = await expireClosedReport({
    rootDir: "/tmp",
    reportNum: "044",
    findReportFile: () => "/tmp/044.md",
    readFileText: () => {
      throw new Error("EACCES");
    },
    runSetStatus,
  });
  assert.equal(unreadable.closed, false);
  assert.equal(unreadable.reason, "unreadable-report");
  assert.equal(called, false);
});

test("expireClosedReport: a failed or throwing CLI does not throw into the run", async () => {
  const base = {
    rootDir: path.join(os.tmpdir(), "career-ops-does-not-matter"),
    reportNum: "045",
    findReportFile: () => "/tmp/045.md",
    readFileText: () => CLOSED_MD,
  };
  const failed = await expireClosedReport({
    ...base,
    runSetStatus: async () => ({ code: 2, stdout: JSON.stringify({ error: "not found" }), stderr: "" }),
  });
  assert.equal(failed.closed, true);
  assert.equal(failed.changed, false);
  assert.equal(failed.code, 2);

  const thrown = await expireClosedReport({
    ...base,
    runSetStatus: async () => {
      throw new Error("spawn failed");
    },
  });
  assert.equal(thrown.closed, true);
  assert.equal(thrown.changed, false);
  assert.match(thrown.error, /spawn failed/);
});

test("findReportFileForNum: resolves the real report and ignores reserved sentinels", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "career-ops-report-"));
  try {
    fs.mkdirSync(path.join(dir, "reports"));
    fs.writeFileSync(path.join(dir, "reports", "046-RESERVED.md"), "");
    fs.writeFileSync(path.join(dir, "reports", "046-acme-2026-12-28.md"), CLOSED_MD);
    const file = findReportFileForNum(dir, "046");
    assert.equal(file, path.join(dir, "reports", "046-acme-2026-12-28.md"));
    assert.equal(findReportFileForNum(dir, "999"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
