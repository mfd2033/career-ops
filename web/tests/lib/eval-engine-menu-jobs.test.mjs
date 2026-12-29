// 工作器列表重试接入「评估时可选 AI 工具」的回归锚（二期）。
//
// 已确认的交互：主按钮一键直达（走配置页「当前使用」），点旁边 ▾ 才展开菜单；
// 点选其他工具只影响这一次派发。批量操作（重试所选 / 全部重试）点选工具后仍先
// 进入原有二次确认弹窗，所选工具带入确认后的派发；未选则沿用默认。
//
// TSX 不可在 node --test 里导入，接线按源码断言（同 eval-engine-menu.test.mjs）。
//
// Run:  node --test tests/lib/eval-engine-menu-jobs.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(WEB, "src", ...rel.split("/")), "utf8");
const flat = (s) => s.replace(/\s+/g, " ");

const STORE = read("components/jobs/job-store.tsx");
const RETRY_BUTTON = read("components/jobs/retry-job-button.tsx");
const BATCH_ITEM = read("components/jobs/batch-item-retry-button.tsx");
const BAR = read("components/jobs/batch-retry-bar.tsx");
const ALL_ACTIONS = read("components/jobs/worker-all-actions.tsx");
const PAGE = read("app/jobs/page.tsx");
const PILLS = read("components/jobs/worker-pills.tsx");
const DICT = read("lib/i18n/clusters/jobs.ts");

test("job-store：retryJob 支持本次工具覆盖，未选时仍取派发那一刻的最新设置", () => {
  assert.match(STORE, /retryJob: \(job: Job, choice\?: EvalEngineChoice\) => void/);
  const from = STORE.indexOf("const retryJob = useCallback(");
  assert.ok(from >= 0, "retryJob 不见了");
  const block = flat(STORE.slice(from, from + 1800));
  assert.match(block, /startJob\(\{[^}]*\.\.\.\(choice \?\? \{\}\)/, "ledger-only 卡重试须透传工具覆盖");
  assert.match(
    block,
    /const engine = choice\?\.cliId \? \{ cliId: choice\.cliId, model: choice\.model \|\| undefined \} : await resolveEngineFallback\(\);/,
    "本地卡重试：选了工具就用它，没选仍取最新设置",
  );
});

test("每个重试入口都接上了分段按钮与可选工具菜单", () => {
  const entries = [
    ["components/jobs/retry-job-button.tsx", "行内 / 详情整卡重试"],
    ["components/jobs/batch-item-retry-button.tsx", "批量失败子项重试"],
    ["components/jobs/batch-retry-bar.tsx", "批量条「重试所选」"],
    ["components/jobs/worker-all-actions.tsx", "页内 / 托盘「全部重试」"],
  ];
  for (const [rel, label] of entries) {
    const src = flat(read(rel));
    assert.match(src, /useEvalEngineMenu\(\)/, `${label} 没有接入可选工具菜单`);
    assert.match(src, /\.toggleAt\(e\.currentTarget,/, `${label} 的 ▾ 按钮没有打开菜单`);
    assert.match(src, /evalMenu\.node/, `${label} 没有渲染菜单节点`);
    assert.match(src, /t\("jobs\.evalMenuRetryToggle"\)/, `${label} 的 ▾ 按钮没有可读标签`);
  }
});

test("整卡重试：确认弹窗保留所选工具，确认后带入派发", () => {
  const src = flat(RETRY_BUTTON);
  assert.match(src, /const \[pendingChoice, setPendingChoice\] = useState<EvalEngineChoice>\(null\)/);
  assert.match(src, /setPendingChoice\(choice\);\s*setConfirmOpen\(true\)/, "批量重试先弹确认并记住所选工具");
  assert.match(src, /retryJob\(job, pendingChoice\)/, "确认后按所选工具重试");
});

test("批量条「重试所选」：点选工具后进入原有二次确认，确认时带入所选工具", () => {
  const src = flat(BAR);
  assert.match(src, /onRetry: \(ids: string\[\], choice: EvalEngineChoice\) => void/);
  assert.match(src, /setPendingChoice\(choice\);\s*setConfirmKind\("retry"\)/, "点选工具后进入二次确认");
  assert.match(src, /onRetry\(pickedRetry, choice\)/, "确认时把所选工具交给父级派发");
  // 主按钮仍一键走默认（清掉上一次的选择）。
  assert.match(src, /setPendingChoice\(null\);\s*setConfirmKind\("retry"\)/);
});

test("全部重试：页内与托盘都把所选工具带入确认后的派发", () => {
  const all = flat(ALL_ACTIONS);
  assert.match(all, /WorkerAllActionRequest = \{ kind: "stop" \| "retry"; targets: Job\[\]; choice\?: EvalEngineChoice \}/);
  assert.match(all, /onRequest\(\{ kind: "retry", targets: retryable, choice: null \}\)/, "主按钮一键走默认");
  const picks = all.match(/onRequest\(\{ kind: "retry", targets: retryable, choice \}\)/g) ?? [];
  assert.equal(picks.length, 2, "page 与 tray 两种形态的 ▾ 都要带上所选工具");
  const page = flat(PAGE);
  assert.match(page, /const \[allChoice, setAllChoice\] = useState<EvalEngineChoice>\(null\)/);
  assert.match(page, /setAllChoice\(request\.choice \?\? null\)/);
  assert.match(page, /retryAllVisible\(choice\)/);
  assert.match(page, /retryJob\(job, choice\)/);
  const pills = flat(PILLS);
  assert.match(pills, /const \[confirmChoice, setConfirmChoice\] = useState<EvalEngineChoice>\(null\)/);
  assert.match(pills, /retryJob\(job, choice\)/);
});

test("批量失败子项重试：临时选定的工具透传给 startJob，不继承父批量引擎", () => {
  const src = flat(BATCH_ITEM);
  assert.match(src, /\.\.\.\(choice \?\? \{\}\)/, "所选工具须透传给 startJob");
  assert.match(src, /startJob\(\{ title: t\("jobs\.batchItemRetryTitle"\), subtitle: item\.key, kind: "evaluate", input: item\.key, \.\.\.\(choice \?\? \{\}\),? \}\)/);
});

test("i18n：重试入口的 ▾ 文案在 en/zh 两份字典里成对", () => {
  for (const key of ["jobs.evalMenuRetryToggle", "jobs.evalMenuToggle"]) {
    const hits = DICT.split(`"${key}":`).length - 1;
    assert.equal(hits, 2, `${key} 必须在 en/zh 各出现一次`);
  }
});
