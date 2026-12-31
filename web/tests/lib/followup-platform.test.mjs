// 跟进页「招聘平台」筛选：纯逻辑（平台归类 / 出现顺序 / URL 参数收敛）+ 组件接线守卫。
// 平台标签与域名映射复用 source-label.mjs，这里锁住它按 host 后缀归类的口径。
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_PLATFORMS,
  OTHER_PLATFORM,
  matchesPlatform,
  platformKeyFor,
  platformLabelFor,
  presentPlatforms,
  resolvePlatformFilter,
} from "../../src/lib/followup-platform.mjs";
import { sourceKey, sourceLabelForKey } from "../../src/lib/source-label.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const view = readFileSync(join(here, "../../src/components/followups/followups-view.tsx"), "utf8");
const i18n = readFileSync(join(here, "../../src/lib/i18n/clusters/followups.ts"), "utf8");

test("platformKeyFor：已知平台按域名后缀归到稳定 key，未知/空/非法链接归入 other", () => {
  assert.equal(platformKeyFor("https://www.zhipin.com/job_detail/abc.html"), "boss");
  assert.equal(platformKeyFor("https://www.liepin.com/job/1986192773.shtml"), "liepin");
  assert.equal(platformKeyFor("https://www.zhaopin.com/jobdetail/CC123.htm"), "zhaopin");
  assert.equal(platformKeyFor("https://jobs.51job.com/shanghai/123.html"), "51job");
  assert.equal(platformKeyFor("https://www.lagou.com/wn/jobs/123.html"), "lagou");
  assert.equal(platformKeyFor("https://boards.greenhouse.io/acme/jobs/1"), "greenhouse");
  assert.equal(platformKeyFor("https://jobs.lever.co/acme/1"), "lever");
  assert.equal(platformKeyFor("https://jobs.ashbyhq.com/acme/1"), "ashby");
  assert.equal(platformKeyFor("https://acme.myworkdayjobs.com/careers"), "workday");
  assert.equal(platformKeyFor("https://notzhipin.com/job/1"), OTHER_PLATFORM, "后缀匹配不能被子串误伤");
  assert.equal(platformKeyFor("https://example.com/job/1"), OTHER_PLATFORM);
  assert.equal(platformKeyFor("not a url"), OTHER_PLATFORM);
  assert.equal(platformKeyFor(null), OTHER_PLATFORM);
  assert.equal(platformKeyFor(undefined), OTHER_PLATFORM);
  assert.equal(platformKeyFor(""), OTHER_PLATFORM);
});

test("sourceKey / sourceLabelForKey 与展示标签共用同一份映射", () => {
  assert.equal(sourceKey("https://www.zhipin.com/job_detail/abc.html"), "boss");
  assert.equal(sourceKey("https://www.lagou.com/wn/jobs/123.html"), "lagou");
  assert.equal(sourceKey("https://example.com/job/1"), null);
  assert.equal(sourceLabelForKey("boss"), "BOSS直聘");
  assert.equal(sourceLabelForKey("zhaopin"), "智联招聘");
  assert.equal(sourceLabelForKey("51job"), "前程无忧");
  assert.equal(sourceLabelForKey("lagou"), "拉勾");
  assert.equal(sourceLabelForKey("nope"), null);
});

test("platformLabelFor：已知平台给中文标签，「其他」走调用方传入的 i18n 文案", () => {
  assert.equal(platformLabelFor("boss", "其他"), "BOSS直聘");
  assert.equal(platformLabelFor(OTHER_PLATFORM, "其他"), "其他");
  assert.equal(platformLabelFor("nope", "其他"), "其他");
});

test("presentPlatforms：只列实际出现的平台，顺序固定（BOSS → 猎聘 → 智联 → 前程无忧 → ATS → 其他沉底）", () => {
  const entries = [
    { postingUrl: "https://jobs.51job.com/a/1.html" },
    { postingUrl: null },
    { postingUrl: "https://www.zhipin.com/job_detail/1.html" },
    { postingUrl: "https://www.liepin.com/job/1.shtml" },
    { postingUrl: "https://www.zhaopin.com/jobdetail/1.htm" },
  ];
  assert.deepEqual(presentPlatforms(entries), ["boss", "liepin", "zhaopin", "51job", "other"]);
  assert.deepEqual(presentPlatforms([]), []);
  assert.deepEqual(presentPlatforms([{ postingUrl: "https://boards.greenhouse.io/acme/jobs/1" }]), ["greenhouse"]);
  assert.deepEqual(
    presentPlatforms([{ postingUrl: "https://www.zhipin.com/job_detail/1.html" }]),
    ["boss"],
    "没数据的平台不出现",
  );
});

test("resolvePlatformFilter：参数只在对应平台有数据时生效，其余一律落回全部平台", () => {
  const entries = [
    { postingUrl: "https://www.zhipin.com/job_detail/1.html" },
    { postingUrl: "https://www.liepin.com/job/1.shtml" },
  ];
  assert.equal(resolvePlatformFilter("boss", entries), "boss");
  assert.equal(resolvePlatformFilter("liepin", entries), "liepin");
  assert.equal(resolvePlatformFilter("zhaopin", entries), ALL_PLATFORMS, "没有数据的平台不生效");
  assert.equal(resolvePlatformFilter("bogus", entries), ALL_PLATFORMS);
  assert.equal(resolvePlatformFilter("other", entries), ALL_PLATFORMS);
  assert.equal(resolvePlatformFilter(null, entries), ALL_PLATFORMS);
  assert.equal(resolvePlatformFilter(undefined, entries), ALL_PLATFORMS);
  assert.equal(resolvePlatformFilter("", entries), ALL_PLATFORMS);
  assert.equal(resolvePlatformFilter("boss", []), ALL_PLATFORMS);
});

test("matchesPlatform：全部平台放行所有行，选中平台只放行同平台行", () => {
  const boss = { postingUrl: "https://www.zhipin.com/job_detail/1.html" };
  const unknown = { postingUrl: null };
  assert.equal(matchesPlatform(boss, ALL_PLATFORMS), true);
  assert.equal(matchesPlatform(unknown, ALL_PLATFORMS), true);
  assert.equal(matchesPlatform(boss, "boss"), true);
  assert.equal(matchesPlatform(boss, "liepin"), false);
  assert.equal(matchesPlatform(unknown, OTHER_PLATFORM), true);
  assert.equal(matchesPlatform(boss, OTHER_PLATFORM), false);
});

test("接线：平台筛选行放在 tab 行之后，筛选值来自 URL，和 tab/搜索 AND 叠加", () => {
  assert.match(view, /from "@\/lib\/followup-platform\.mjs"/);
  assert.match(view, /const platform = resolvePlatformFilter\(params\.get\("platform"\), allEntries\);/);
  assert.match(view, /const entries = useMemo\(\(\) => allEntries\.filter\(\(e\) => matchesPlatform\(e, platform\)\), \[allEntries, platform\]\);/);
  assert.match(view, /const filtering = tab !== "ALL" \|\| q\.trim\(\)\.length > 0 \|\| platform !== ALL_PLATFORMS;/);
  assert.match(view, /platform === ALL_PLATFORMS;\s*$/m, "选了平台后顶部最紧急提示条要隐藏");
  assert.match(view, /aria-label=\{t\("followups\.platformAria"\)\}/);
  assert.match(view, /aria-pressed=\{platform === ALL_PLATFORMS\}/);
  assert.match(view, /onClick=\{\(\) => setParams\(\{ platform: p\.key \}\)\}/);
  assert.match(view, /onClick=\{\(\) => setParams\(\{ platform: null \}\)\}/);
  assert.match(view, /presentPlatformList\.map\(/);
});

test("接线：chip 是圆角矩形（非胶囊）、选中态用 brand-text 小字色；空态给清除平台筛选按钮", () => {
  assert.match(view, /rounded-md border px-2\.5 py-1 text-xs/);
  assert.doesNotMatch(view.slice(view.indexOf("function platformChipClass"), view.indexOf("const NO_ENTRIES")), /rounded-full/);
  assert.match(view, /border-brand\/40 bg-brand-soft font-semibold text-brand-text/);
  assert.match(view, /t\("followups\.emptyPlatformBody"\)/);
  assert.match(view, /t\("followups\.clearPlatform"\)/);
  assert.match(view, /function isInTab\(e: CadenceEntry, tabKey: string\): boolean/);
});

test("文案：新增平台筛选用到的键在 en / zh 各出现一次", () => {
  for (const key of [
    "followups.platformLabel",
    "followups.platformAria",
    "followups.platform.all",
    "followups.platform.other",
    "followups.clearPlatform",
    "followups.emptyPlatformBody",
  ]) {
    assert.equal(i18n.split(`"${key}"`).length - 1, 2, `${key} 应在 en/zh 各出现一次`);
  }
});
