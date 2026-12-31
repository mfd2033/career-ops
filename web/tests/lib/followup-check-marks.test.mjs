// 检查结果「不支持 / 失败」手动确认标记的持久化与弹窗接线：
// 上回标记过「未跟进 / 已回复」的职位，下次检查不再重复提示（同一失败原因）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ISSUE_MARKS_KEY,
  isIssueMarked,
  parseIssueMarks,
  readIssueMarks,
  withIssueMark,
  writeIssueMarks,
} from "../../src/lib/followup-check-marks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const webSrc = (rel) => readFileSync(join(here, "../../src", rel), "utf8");

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.map.set(k, String(v));
  }
}

test("parseIssueMarks：脏数据 / 非对象一律当空，合法标记保留", () => {
  assert.deepEqual(parseIssueMarks(null), {});
  assert.deepEqual(parseIssueMarks("not json"), {});
  assert.deepEqual(parseIssueMarks("[]"), {});
  assert.deepEqual(parseIssueMarks('{"abc":{"kind":"unfollowed"}}'), {});
  assert.deepEqual(
    parseIssueMarks(
      JSON.stringify({
        1342: { kind: "unfollowed", company: "河南匠多多", reasonKey: "followups.batch.check.unknownReason" },
        7: { kind: "weird", company: "x" },
        8: { kind: "replied", company: 123, reasonKey: 5 },
      }),
    ),
    {
      1342: { kind: "unfollowed", company: "河南匠多多", reasonKey: "followups.batch.check.unknownReason" },
      8: { kind: "replied", company: "", reasonKey: "" },
    },
  );
});

test("withIssueMark：记下确认不修改入参；读写 localStorage 往返一致；存储不可用不抛", () => {
  const before = { 1: { kind: "unfollowed", company: "A", reasonKey: "r1" } };
  const after = withIssueMark(before, 1342, "unfollowed", "河南匠多多", "followups.batch.check.unknownReason");
  assert.equal(after[1342].kind, "unfollowed");
  assert.equal(after[1342].company, "河南匠多多");
  assert.equal(after[1].company, "A");
  assert.equal(before[1342], undefined, "不修改入参");

  const real = globalThis.localStorage;
  globalThis.localStorage = new MemoryStorage();
  try {
    writeIssueMarks(after);
    assert.deepEqual(readIssueMarks(), after);
    assert.ok(globalThis.localStorage.getItem(ISSUE_MARKS_KEY));
    // 旧版没有 reasonKey 的脏记录被规整成空串，不参与「同原因」匹配
    globalThis.localStorage.setItem(ISSUE_MARKS_KEY, '{"9":{"kind":"replied","company":"B"}}');
    assert.deepEqual(readIssueMarks(), { 9: { kind: "replied", company: "B", reasonKey: "" } });
  } finally {
    if (real === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = real;
  }

  globalThis.localStorage = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  try {
    assert.deepEqual(readIssueMarks(), {});
    assert.doesNotThrow(() => writeIssueMarks(after));
  } finally {
    if (real === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = real;
  }
});

test("isIssueMarked：同一行同一失败原因才算已确认，原因变了或没标记照常提示", () => {
  const mark = { kind: "unfollowed", company: "A", reasonKey: "followups.batch.check.unknownReason" };
  assert.equal(isIssueMarked(mark, "followups.batch.check.unknownReason"), true);
  assert.equal(isIssueMarked(mark, "followups.batch.check.extensionReason"), false);
  assert.equal(isIssueMarked(undefined, "followups.batch.check.unknownReason"), false);
});

test("弹窗接线：打开时读回标记，确认时写回；已确认的归入「已手动确认」不再进待处理", () => {
  const dlg = webSrc("components/followups/batch-check-dialog.tsx");
  assert.match(
    dlg,
    /import \{ isIssueMarked, readIssueMarks, withIssueMark, writeIssueMarks \} from "@\/lib\/followup-check-marks\.mjs"/,
  );
  assert.match(dlg, /setIssueMarks\(readIssueMarks\(\)\)/);
  assert.match(dlg, /const next = withIssueMark\(prev, num, kind, company, reasonKey\);/);
  assert.match(dlg, /writeIssueMarks\(next\)/);
  // 待处理列表过滤掉已确认的（同一失败原因），页签计数与剩余数都按未确认的算
  assert.match(
    dlg,
    /const openIssues = useMemo\(\s*\(\) => buckets\.issues\.filter\(\(x\) => !isIssueMarked\(issueMarks\[x\.entry\.num\], x\.reasonKey\)\),/,
  );
  assert.match(dlg, /const confirmedIssues = useMemo\(/);
  assert.match(dlg, /\{confirmedIssues\.length > 0 && \(/);
});
