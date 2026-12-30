// applied-date-sync.mjs + followup-cadence.withAppliedDate：真实投递日回写 Notes。
// Run:  node --test tests/lib/applied-date-sync.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { withAppliedDate, parseAppliedDate } = await import("file://" + join(ROOT, "followup-cadence.mjs").replace(/\\/g, "/"));

const HEADER = [
  "# Applications Tracker",
  "",
  "| # | Date | Company | Role | Score | Status | PDF | Report | Notes | URL |",
  "|---|------|---------|------|-------|--------|-----|--------|-------|-----|",
].join("\n");

test("withAppliedDate: 无日期时前置 Applied，且能被 parseAppliedDate 读到（避免 #1746 引用吞掉日期）", () => {
  const { notes, changed } = withAppliedDate("复评#1746·Skip", "2026-12-11");
  assert.equal(changed, true);
  assert.equal(notes, "Applied 2026-12-11; 复评#1746·Skip");
  assert.equal(parseAppliedDate(notes), "2026-12-11");
});

test("withAppliedDate: 已有自己的日期则原位替换；相同日期不改", () => {
  assert.deepEqual(withAppliedDate("良好匹配; Applied 2026-12-18", "2026-12-17"), {
    notes: "良好匹配; Applied 2026-12-17",
    changed: true,
  });
  assert.deepEqual(withAppliedDate("良好匹配; Applied 2026-12-17", "2026-12-17"), {
    notes: "良好匹配; Applied 2026-12-17",
    changed: false,
  });
  // 引用别人的日期不重写，改为前置自己的日期
  assert.deepEqual(withAppliedDate("#154 (applied 2026-08-04) 同组", "2026-12-17"), {
    notes: "Applied 2026-12-17; #154 (applied 2026-08-04) 同组",
    changed: true,
  });
});

test("applied-date-sync CLI: URL/jobId 匹配、前置/替换、未匹配计数、原子写回", () => {
  const dir = mkdtempSync(join(tmpdir(), "applied-date-sync-"));
  const tracker = join(dir, "applications.md");
  const original = `${HEADER}
| 1 | 2026-12-18 | 甲公司 | 岗A | 4.2/5 | Applied | ❌ | — | 良好匹配可投 | https://jobs.51job.com/all/174536450.html?s=mysq_sq_sqlb&t=0 |
| 2 | 2026-12-18 | 乙公司 | 岗B | 4.0/5 | Applied | ❌ | — | 复评#1746·Skip; Applied 2026-12-18 | https://www.zhaopin.com/jobdetail/CC230223130J40988108815.htm |
| 3 | 2026-12-24 | 丙公司 | 岗C | 3.5/5 | Applied | ❌ | — | 原备注 | https://www.liepin.com/job/1985305711.shtml |
`;
  writeFileSync(tracker, original, "utf8");
  try {
    const items = [
      { url: "https://jobs.51job.com/all/174536450.html", date: "2026-12-17" },
      { url: "https://www.zhaopin.com/jobdetail/CC230223130J40988108815.htm?refcode=4034&srccode=1", date: "2026-12-11" },
      { url: "https://www.liepin.com/job/1985305711.shtml?pgRef=x&d_sfrom=y", date: "2026-12-29" },
      { url: "https://www.zhipin.com/job_detail/notfound.html", date: "2026-12-01" },
    ];
    const out = execFileSync(process.execPath, [join(ROOT, "applied-date-sync.mjs"), "--items", JSON.stringify({ items }), "--json"], {
      encoding: "utf8",
      env: { ...process.env, CAREER_OPS_TRACKER: tracker },
    });
    const result = JSON.parse(out.trim());
    assert.equal(result.updated, 3);
    assert.equal(result.unmatched, 1);
    assert.equal(result.invalid, 0);
    const after = readFileSync(tracker, "utf8");
    assert.match(after, /Applied 2026-12-17; 良好匹配可投 \| https:\/\/jobs\.51job\.com\/all\/174536450\.html/);
    assert.match(after, /Applied 2026-12-11; 复评#1746·Skip; Applied 2026-12-18/);
    assert.match(after, /Applied 2026-12-29; 原备注/);

    // 重跑相同 items：全部 unchanged，不再改写
    const out2 = execFileSync(process.execPath, [join(ROOT, "applied-date-sync.mjs"), "--items", JSON.stringify({ items }), "--json"], {
      encoding: "utf8",
      env: { ...process.env, CAREER_OPS_TRACKER: tracker },
    });
    const result2 = JSON.parse(out2.trim());
    assert.equal(result2.updated, 0);
    assert.equal(result2.unchanged, 3);
    assert.equal(readFileSync(tracker, "utf8"), after);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
