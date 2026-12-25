// 工作器剩余任务预计完成时间的接线守卫。
//
// TSX 不在 node --test 里渲染（同 jobs-filter-wiring.test.mjs 口径），这里钉住
// 声明式事实：/jobs 页头与侧栏托盘都渲染同一个 WorkerEtaSummary 组件、估算走
// 纯函数模块、新增 i18n 键在 en/zh 各有一处。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PAGE = readFileSync(join(WEB, "src", "app", "jobs", "page.tsx"), "utf8");
const PILLS = readFileSync(join(WEB, "src", "components", "jobs", "worker-pills.tsx"), "utf8");
const COMPONENT = readFileSync(join(WEB, "src", "components", "jobs", "worker-eta.tsx"), "utf8");
const DICT = readFileSync(join(WEB, "src", "lib", "i18n", "clusters", "jobs.ts"), "utf8");

test("/jobs 页头渲染 WorkerEtaSummary（page 变体，传入合并后的全量列表）", () => {
  assert.match(PAGE, /import \{ WorkerEtaSummary \} from "@\/components\/jobs\/worker-eta"/);
  assert.match(PAGE, /<WorkerEtaSummary jobs=\{merged\} variant="page" \/>/);
});

test("侧栏托盘渲染 WorkerEtaSummary（tray 变体，传入合并后的全量列表）", () => {
  assert.match(PILLS, /import \{ WorkerEtaSummary \} from "@\/components\/jobs\/worker-eta"/);
  assert.match(PILLS, /<WorkerEtaSummary jobs=\{merged\} variant="tray" \/>/);
});

test("估算组件：纯函数 + 每秒刷新 + 两套文案 + 无数据隐藏", () => {
  assert.match(COMPONENT, /from "@\/lib\/worker-eta\.mjs"/);
  assert.match(COMPONENT, /estimateRemainingEta\(/);
  assert.match(COMPONENT, /setInterval\(\(\) => setNow\(Date\.now\(\)\), 1000\)/);
  assert.match(COMPONENT, /t\("jobs\.etaSummary"/);
  assert.match(COMPONENT, /t\("jobs\.etaTray"/);
  assert.match(COMPONENT, /t\("jobs\.etaHint"\)/);
  assert.match(COMPONENT, /if \(!eta\) return null/);
});

test("i18n：预计完成时间新增键在 en/zh 两份字典各有一处", () => {
  for (const key of [
    "jobs.etaSummary",
    "jobs.etaTray",
    "jobs.etaHint",
    "jobs.etaAbout",
    "jobs.etaUnderMinute",
    "jobs.etaMinutes",
    "jobs.etaHours",
    "jobs.etaHoursMinutes",
  ]) {
    const hits = DICT.match(new RegExp(`"${key}":`, "g")) ?? [];
    assert.equal(hits.length, 2, `${key} 必须在 en/zh 两份字典各有一处`);
  }
});
