// Guards the job-intention card's wording + level dropdown rework.
//
//   1. The second block is named 职业画像（Archetypes）— the old literal
//      translation 「原型」 must not survive in the card's labels/hints.
//   2. Level is a fixed-preset dropdown: 不指定 + ARCHETYPE_LEVEL_VALUES, with no
//      extra option appended for hand-edited legacy values (user decision).
//   3. New rows default fit to "secondary" (合适), not "primary" (梦想职位).
//   4. Every new copy key exists in BOTH dictionaries.
//
// job-target-settings.tsx and config.ts are read as text, matching the other
// wiring guards in this folder. Run: node --test tests/lib/job-target-level-select.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARCHETYPE_LEVEL_VALUES } from "../../src/lib/profile-patch.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMPONENT = readFileSync(join(WEB, "src", "components", "job-target-settings.tsx"), "utf8");
const DICT = readFileSync(join(WEB, "src", "lib", "i18n", "clusters", "config.ts"), "utf8");
const [enBlock, zhBlock] = DICT.split("export const zh");

const COPY_KEYS = [
  "config.jobTargetArchetypeLevel",
  "config.jobTargetLevelUnset",
  "config.jobTargetLevelJunior",
  "config.jobTargetLevelMid",
  "config.jobTargetLevelSenior",
  "config.jobTargetLevelLead",
  "config.jobTargetLevelExpert",
];

test("fixtures still look like themselves", () => {
  assert.ok(enBlock.includes('"config.jobTargetArchetypes"'), "config.ts shape changed — key parsing is stale");
  assert.ok(zhBlock && zhBlock.includes('"config.jobTargetArchetypes"'), "no Chinese block parsed — config.ts shape changed");
  assert.ok(COMPONENT.includes("ARCHETYPE_LEVEL_VALUES"), "job-target-settings.tsx shape changed");
});

test("level presets are a fixed Chinese ladder and never empty", () => {
  assert.deepEqual(ARCHETYPE_LEVEL_VALUES, ["初级", "中级", "高级", "资深", "专家"]);
});

test("card copy names the block 职业画像, not 原型", () => {
  assert.match(zhBlock, /"config\.jobTargetArchetypes": "职业画像（Archetypes）"/);
  assert.match(zhBlock, /"config\.jobTargetHint": "[^"]*职业画像/);
  assert.doesNotMatch(zhBlock, /"config\.jobTarget(?:Hint|ArchetypeHint)": "[^"]*原型/);
  assert.doesNotMatch(zhBlock, /"config\.jobTargetArchetypes": "[^"]*原型/);
  assert.match(zhBlock, /"config\.jobTargetArchetypeHint": "[^"]*拿不准匹配度就选「合适」/);
});

test("level renders as a preset-only <select> with no legacy-value append", () => {
  assert.match(COMPONENT, /aria-label=\{t\("config\.jobTargetArchetypeLevel"\)\}/);
  assert.match(COMPONENT, /ARCHETYPE_LEVEL_VALUES\.map\(/);
  assert.doesNotMatch(COMPONENT, /jobTargetArchetypeLevelPlaceholder/);
  // A <select> whose value fell outside the rendered options would silently show
  // the wrong level; loading maps anything outside the presets to "" (不指定).
  assert.match(COMPONENT, /ARCHETYPE_LEVEL_VALUES\.includes\(/);
  // fit keeps its ADR-0092 legacy-value option; level deliberately does not.
  assert.match(COMPONENT, /ARCHETYPE_FIT_VALUES\.includes\(row\.fit\)/);
});

test("new archetype rows default fit to 合适 (secondary)", () => {
  assert.match(COMPONENT, /\{ name: "", level: "", fit: "secondary" \}/);
});

test("new copy keys exist in both dictionaries and old placeholder key is gone", () => {
  for (const key of COPY_KEYS) {
    assert.ok(enBlock.includes(`"${key}":`), `English dict is missing ${key}`);
    assert.ok(zhBlock.includes(`"${key}":`), `Chinese dict is missing ${key}`);
  }
  assert.ok(!DICT.includes("config.jobTargetArchetypeLevelPlaceholder"), "dead placeholder key should be removed");
});
