// 跟进页 tab 改名 + 新增「今日跟进」接线守卫（ADR-0077：组件无测试面，锁源码接线）：
// tab 顺序与默认落点、今日跟进口径（已逾期 + 紧急，不另造字段）、旧链接兼容、
// 建议放弃图标换成禁止符 Ban、文案去掉引擎内部术语。
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const view = readFileSync(join(here, "../../src/components/followups/followups-view.tsx"), "utf8");
const i18n = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");

test("tab 顺序：今日跟进 / 暂不用跟 / 未回复 / 建议放弃 / 全部，默认落到今日跟进", () => {
  assert.match(view, /const TAB_KEYS = \["TODAY", "WAITING", "COLD", "FREEZE", "ALL"\] as const;/);
  assert.match(view, /const tab: string = \(TAB_KEYS as readonly string\[\]\)\.includes\(aliasTab\) \? aliasTab : "TODAY";/);
  assert.match(view, /urgency: tabKey === "TODAY" \? null : tabKey/);
});

test("旧链接兼容：OVERDUE / URGENT 落到 TODAY", () => {
  assert.match(view, /const LEGACY_TAB_ALIASES: Record<string, string> = \{ OVERDUE: "TODAY", URGENT: "TODAY" \};/);
  assert.match(view, /const aliasTab = LEGACY_TAB_ALIASES\[pTab\] \?\? pTab;/);
});

test("今日跟进口径 = 引擎的 overdue + urgent（不另造字段）", () => {
  assert.match(
    view,
    /function isDueToday\(e: CadenceEntry\): boolean \{\s*return e\.urgency === "overdue" \|\| e\.urgency === "urgent";\s*\}/,
  );
  assert.match(view, /if \(tab === "TODAY"\) rows = rows\.filter\(isDueToday\);/);
  assert.match(view, /tabKey === "TODAY"\s*\?\s*entries\.filter\(isDueToday\)\.length/);
});

test("默认视图仍显示「最急的」提示条（只在今日跟进/全部、无搜索且未选平台时）", () => {
  assert.match(
    view,
    /const showNarrative =\s*\(tab === "TODAY" \|\| tab === "ALL"\) && q\.trim\(\)\.length === 0 && platform === ALL_PLATFORMS;/,
  );
  assert.match(view, /\{meta && showNarrative && <NarrativeCard meta=\{meta\} entries=\{entries\} \/>\}/);
});

test("图标：雪花换成禁止符 Ban，不再引用 Snowflake", () => {
  assert.doesNotMatch(view, /Snowflake/);
  assert.match(view, /import \{[^}]*\bBan\b[^}]*\} from "lucide-react"/);
  assert.doesNotMatch(view, /❄/);
  assert.equal(view.split("<Ban ").length - 1, 3, "tab、沉默列、操作按钮三处都要用 Ban");
});

test("文案：去掉引擎内部术语，tab 悬停都有解释", () => {
  for (const s of ["今日跟进", "暂不用跟", "未回复", "建议放弃"]) {
    assert.ok(i18n.includes(`"${s}"`), `缺少新文案「${s}」`);
  }
  for (const s of ["等待中", "已冷却", "建议冻结", "确认冻结", "冻结原因", "转为 Discarded"]) {
    assert.ok(!i18n.includes(s), `不应再出现旧文案「${s}」`);
  }
  for (const key of ["tabHint.today", "tabHint.waiting", "tabHint.cold", "tabHint.freeze", "tabHint.all"]) {
    assert.equal(i18n.split(`followups.${key}`).length - 1, 2, `followups.${key} 应在 en/zh 各出现一次`);
  }
  assert.match(view, /title=\{t\(`followups\.tabHint\.\$\{tabKey\.toLowerCase\(\)\}`\)\}/);
});
