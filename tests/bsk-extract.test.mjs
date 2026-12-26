// tests/bsk-extract.test.mjs
// Locks the bsk-extract bridge behavior (issue #2973):
//   S1: pickExtractor() routing (browser-extract.mjs) — explicit extractor wins,
//       'auto'/undefined falls through to zh-host detection.
//   S2: extractWithBsk() guard throws + parseSessionId() parsing (bsk-extract.mjs)
//       — guards fire before ANY subprocess launch; parseSessionId prefers the
//       JSON branch, then the standalone-4-letter regex.
//   S3: bsk-extract.mjs CLI with a stripped PATH (no bsk resolvable) — help exits
//       0, no-url/bad-mode fail fast, a valid zh URL reaches runBsk and fails
//       with bsk_missing (proving no hardcoded bsk path exists).
//   S4: browser-extract.mjs CLI rejects an invalid URL with invalid_url before
//       importing playwright/bsk.
//   S5: zhListingAnchors() (bsk-extract.mjs) — listing pages carry nav/footer/
//       company anchors with plausible labels; only job-detail URLs survive.
//       isZhJobDetailUrl (lib/zh-jobs.mjs) drives the filter.
//
// Auto-discovered by test-all.mjs: a discovered suite is a guest, not a
// co-host — it reports through the pass/fail helpers and returns, leaving
// the exit and the global summary to test-all.mjs itself.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { pass, fail, ROOT } from './helpers.mjs';
import { pickExtractor } from '../browser-extract.mjs';
import { extractWithBsk, parseSessionId, zhListingAnchors, listingWithCities, extractCityFromText, extractSalaryFromText, sensors51ToAnchor, shouldReloadListing, isObservationRefusal, isRetryableEvaluateFailure, parseSyncOutput, execWithHardTimeout, buildEvaluateArgs, buildNavigateArgs } from '../bsk-extract.mjs';
import { isZhJobDetailUrl, isZhJobHost, looksLikeCaptchaWall } from '../lib/zh-jobs.mjs';

const NODE = process.execPath;
const BSK_EXTRACT = join(ROOT, 'bsk-extract.mjs');
const BROWSER_EXTRACT = join(ROOT, 'browser-extract.mjs');

const ZH_PAGE = 'https://www.zhipin.com/job_detail/123.html';
const EN_PAGE = 'https://jobs.apple.com/en-us/details/1';

// ── S0: captcha wall detection ──────────────────────────────────────────
const wallCases = [
  [{ title: '访问验证', text: '请稍候，正在验证您的访问'.repeat(30) }, true, 'title 就是访问验证（页脚可能把正文撑过 400 字）'],
  [{ title: '项目负责人', text: '工作地址 河南省郑州市… 岗位职责…' }, false, '正常职位页不误判'],
  [{ title: '项目负责人', text: '岗位职责：负责开发验证码系统，熟悉安全验证流程。'.repeat(20) }, false, '正文提到验证码且内容不算短，不误判'],
  [{ title: '', text: '安全验证' }, true, '正文短且含验证墙字样'],
];
for (const [page, expected, why] of wallCases) {
  const got = looksLikeCaptchaWall(page);
  if (got === expected) pass(`looksLikeCaptchaWall: ${why}`);
  else fail(`looksLikeCaptchaWall: ${why} => ${got}, expected ${expected}`);
}

// ── S1: pickExtractor routing ────────────────────────────────────────────
const pickCases = [
  ['bsk', ZH_PAGE, 'bsk'],
  ['bsk', EN_PAGE, 'bsk'],
  ['playwright', ZH_PAGE, 'playwright'],
  ['playwright', EN_PAGE, 'playwright'],
  ['auto', ZH_PAGE, 'bsk'],
  ['auto', EN_PAGE, 'playwright'],
  [undefined, ZH_PAGE, 'bsk'],
  [undefined, EN_PAGE, 'playwright'],
];
for (const [extractor, url, expected] of pickCases) {
  const got = pickExtractor(extractor, url);
  if (got === expected) {
    pass(`pickExtractor(${JSON.stringify(extractor)}, ${url}) -> ${expected}`);
  } else {
    fail(`pickExtractor(${JSON.stringify(extractor)}, ${url}) -> ${got}, expected ${expected}`);
  }
}

// ── S2: extractWithBsk guard throws (no subprocess launched) ─────────────
const guardCases = [
  [{ url: 'not a url' }, 'invalid_url', 'invalid URL'],
  [{ url: 'ftp://example.com/job' }, 'unsupported_protocol', 'ftp:'],
  [{ url: 'http://127.0.0.1/jobs' }, 'blocked_host', '127.0.0.1'],
  [{ url: EN_PAGE }, 'not_zh_job', 'jobs.apple.com'],
];
for (const [opts, code, msg] of guardCases) {
  try {
    await extractWithBsk(opts);
    fail(`extractWithBsk(${JSON.stringify(opts)}) should have thrown ${code}`);
  } catch (e) {
    if (e.code === code && String(e.message).includes(msg)) {
      pass(`extractWithBsk(${JSON.stringify(opts)}) throws ${code} (${msg})`);
    } else {
      fail(`extractWithBsk(${JSON.stringify(opts)}) threw code=${e.code} msg=${e.message}, expected ${code}/${msg}`);
    }
  }
}

// ── S2b: parseSessionId ──────────────────────────────────────────────────
const sessionCases = [
  ['', ''],
  [null, ''],
  ['abcd', 'abcd'],
  ['session abcd running', 'abcd'],
  ['  pqrs  ', 'pqrs'],
  ['{"session_id":"  pqrs  "}', 'pqrs'],
  ['{"sessionId":"ABCD"}', 'ABCD'],
  ['{"id":"foot"}', 'foot'],
  ['hello', ''],
];
for (const [input, expected] of sessionCases) {
  const got = parseSessionId(input);
  if (got === expected) {
    pass(`parseSessionId(${JSON.stringify(input)}) -> ${JSON.stringify(expected)}`);
  } else {
    fail(`parseSessionId(${JSON.stringify(input)}) -> ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
  }
}

// ── subprocess runner ────────────────────────────────────────────────────
// Run a script with optional env; non-zero exit is a thrown error in
// execFileSync, so always returns { code, out }.
function run(script, args, env) {
  const opts = { cwd: tmpdir(), encoding: 'utf-8', timeout: 30000 };
  if (env) opts.env = env;
  try {
    const out = execFileSync(NODE, [script, ...args], opts);
    return { code: 0, out };
  } catch (e) {
    const out = (e.stdout || '') + (e.stderr || '');
    return { code: e.status ?? 1, out };
  }
}

// Strip PATH down to node.exe's own directory so a child process cannot
// resolve the real 'bsk' binary — proving runBsk resolves bsk from PATH.
const NODE_ONLY_ENV = { ...process.env, PATH: dirname(process.execPath) };

// ── S3: bsk-extract.mjs CLI (no bsk on PATH) ─────────────────────────────
const bskCliCases = [
  [['--help'], 0, 'Usage:'],
  [['-h'], 0, 'Usage:'],
  [[], 1, '"code":"no_url"'],
  [[ZH_PAGE, '--mode', 'bogus'], 1, '"code":"bad_mode"'],
  [[ZH_PAGE], 1, '"code":"bsk_missing"'],
];
for (const [args, expectedExit, needle] of bskCliCases) {
  const { code, out } = run(BSK_EXTRACT, args, NODE_ONLY_ENV);
  if (code === expectedExit && out.includes(needle)) {
    pass(`bsk-extract.mjs ${JSON.stringify(args)} -> exit ${expectedExit}, has ${needle}`);
  } else {
    fail(`bsk-extract.mjs ${JSON.stringify(args)} -> exit ${code} out=${JSON.stringify(out.slice(0, 200))}, expected exit ${expectedExit} with ${needle}`);
  }
}

// ── S4: browser-extract.mjs CLI guard (invalid URL fails fast) ───────────
{
  const { code, out } = run(BROWSER_EXTRACT, ['--extractor', 'bsk', 'not-a-url']);
  const ok = code === 1 && out.includes('"code":"invalid_url"') && out.includes('invalid URL');
  if (ok) {
    pass('browser-extract.mjs --extractor bsk not-a-url -> exit 1, invalid_url (guard fires pre-import)');
  } else {
    fail(`browser-extract.mjs --extractor bsk not-a-url -> exit ${code} out=${JSON.stringify(out.slice(0, 200))}, expected exit 1 with invalid_url`);
  }
}

// ── S5: isZhJobDetailUrl / zhListingAnchors (zh listing filtering) ────────
// Zhipin search pages return ~80 anchors: nav chrome (APP, 消息, 张三),
// company-page links and footer links all carry plausible labels. Only
// job-detail URLs may reach the listing output.
const detailUrlCases = [
  ['https://www.zhipin.com/job_detail/c77e0ef3bf9daf3503d42dm7FFtV.html', true],
  ['https://www.liepin.com/job/1982729989.shtml', true],
  ['https://jobs.zhaopin.com/CZ1234567890000000.htm', true],
  ['https://www.zhaopin.com/jobdetail/123456789.htm', true],
  ['https://www.zhipin.com/job/1982729989/', true],
  ['https://www.zhipin.com/gongsi/50c37b6c958360011nF929y8GVo~.html', false],
  ['https://www.zhipin.com/web/geek/recommend', false],
  ['https://www.zhipin.com/web/geek/chat?sessionId=abc', false],
  ['https://app.zhipin.com/', false],
  ['https://www.zhipin.com/accessible_job/', false],
  ['https://www.zhipin.com/', false],
  // 前程无忧：详情页「城市拼音目录 + 数字 id」，公司页 /all/co<数字>.html 不算职位。
  ['https://jobs.51job.com/guanchenghuizuqu/164928722.html', true],
  ['https://jobs.51job.com/guanchenghuizuqu/164928722.html?s=sou_sou_soulb&t=0_0&req=abc123', true],
  ['https://jobs.51job.com/all/co1234567890.html', false],
  ['https://we.51job.com/pc/search?jobArea=170200&keyword=%E8%BF%90%E7%BB%B4', false],
  ['about:blank', false],
  [undefined, false],
  ['', false],
];
for (const [href, expected] of detailUrlCases) {
  const got = isZhJobDetailUrl(href);
  if (got === expected) {
    pass(`isZhJobDetailUrl(${JSON.stringify(href)}) -> ${expected}`);
  } else {
    fail(`isZhJobDetailUrl(${JSON.stringify(href)}) -> ${got}, expected ${expected}`);
  }
}

// 域名闸门：51job 的搜索页/详情页/首页三个子域都要认成国内招聘站。这组 URL 与
// web/tests/lib/bsk-daemon.test.mjs 的 isBskBoardUrl 用例一致——web 侧那份域名
// 副本没法跨目录 import，只能靠两边跑同一组用例锁住口径。
const zhHostCases = [
  ['https://we.51job.com/pc/search?jobArea=170200&keyword=x', true],
  ['https://jobs.51job.com/guanchenghuizuqu/164928722.html', true],
  ['https://www.51job.com/', true],
  ['https://51job.com/', true],
  ['https://not51job.com/job/1', false],
  ['not a url', false],
];
for (const [url, expected] of zhHostCases) {
  const got = isZhJobHost(url);
  if (got === expected) {
    pass(`isZhJobHost(${JSON.stringify(url)}) -> ${expected}`);
  } else {
    fail(`isZhJobHost(${JSON.stringify(url)}) -> ${got}, expected ${expected}`);
  }
}

// zhListingAnchors drops nav/footer/company anchors; relative hrefs resolve
// against the base URL before the pattern match.
{
  const base = 'https://www.zhipin.com/web/geek/jobs?query=%E5%85%A8%E6%A0%88';
  const anchors = [
    { href: '/web/geek/recommend', label: '张三' },
    { href: 'https://app.zhipin.com/', label: 'APP' },
    { href: '/job_detail/c77e0ef3bf9daf3503d42dm7FFtV.html', label: '中犇科技--全栈技术经理' },
    { href: '/gongsi/50c37b6c958360011nF929y8GVo~.html', label: '中犇科技' },
    { href: '/job_detail/e8253c0bdfc0c5260nJ72Nq-E1JS.html', label: '初级全栈工程师（接受小白）' },
    { href: undefined, label: 'broken anchor' },
  ];
  const filtered = zhListingAnchors(anchors, base);
  const urls = filtered.map((a) => new URL(a.href, base).href);
  if (
    filtered.length === 2 &&
    urls.includes('https://www.zhipin.com/job_detail/c77e0ef3bf9daf3503d42dm7FFtV.html') &&
    urls.includes('https://www.zhipin.com/job_detail/e8253c0bdfc0c5260nJ72Nq-E1JS.html')
  ) {
    pass('zhListingAnchors keeps only job-detail anchors, resolves relatives against base');
  } else {
    fail(`zhListingAnchors => ${JSON.stringify(filtered)}`);
  }

  // Non-array / empty input is safe.
  const safe = zhListingAnchors(undefined, base);
  if (Array.isArray(safe) && safe.length === 0) pass('zhListingAnchors(undefined) -> []');
  else fail(`zhListingAnchors(undefined) -> ${JSON.stringify(safe)}`);
}

// ── S6: listingWithCities (zhaopin positionList → city-carrying listing) ───
// The zhaopin search page renders job cards as DIVs (no <a>), so READ_DOM_JS
// synthesizes anchors from window.__INITIAL_STATE__.positionList with a `city`
// field (workCity). listingWithCities must keep those postings AND attach the
// city onto each { title, url } entry; non-zh anchors and city-less postings
// behave exactly as before.
{
  const base = 'https://www.zhaopin.com/jobs?kw=%E9%A1%B9%E7%9B%AE%E7%BB%8F%E7%90%86&jl=%E9%83%91%E5%B7%9E';
  const raw = {
    url: base,
    anchors: [
      { href: 'http://www.zhaopin.com/jobdetail/CC634185820J40852229109.htm', label: '项目经理（郑州）', city: '郑州' },
      { href: 'http://www.zhaopin.com/jobdetail/CC634185820J40852229110.htm', label: '高级项目经理', city: '北京' },
      { href: 'https://www.zhaopin.com/', label: '首页', city: '' },
    ],
  };
  const listing = listingWithCities(raw, base, 200);
  const jobs = listing.jobs;
  const byCity = Object.fromEntries(jobs.map((j) => [j.city, j.title]));
  if (
    jobs.length === 2 &&
    byCity['郑州'] === '项目经理（郑州）' &&
    byCity['北京'] === '高级项目经理' &&
    jobs.every((j) => j.url.startsWith('http://www.zhaopin.com/jobdetail/'))
  ) {
    pass('listingWithCities keeps synthesized zhaopin postings with their city');
  } else {
    fail(`listingWithCities => ${JSON.stringify(listing)}`);
  }
}

{
  // City-less anchors (猎聘/BOSS anchor cards) keep a plain { title, url }.
  const raw = {
    url: 'https://www.liepin.com/zhaopin/?key=x&dq=150020',
    anchors: [
      { href: 'https://www.liepin.com/job/1982729989.shtml', label: '郑州 项目经理' },
      { href: 'https://www.liepin.com/job/1982729990.shtml', label: '技术经理' },
    ],
  };
  const listing = listingWithCities(raw, raw.url, 200);
  const jobs = listing.jobs;
  if (
    jobs.length === 2 &&
    jobs.every((j) => !Object.prototype.hasOwnProperty.call(j, 'city')) &&
    jobs.some((j) => j.title === '郑州 项目经理')
  ) {
    pass('listingWithCities passes city-less anchors through without a city field');
  } else {
    fail(`listingWithCities(city-less) => ${JSON.stringify(listing)}`);
  }
}

// ── S7: extractCityFromText (方案1 city extraction from card text) ────────
// BOSS/猎聘 anchors carry no structured city; the extraction scans the card
// text for the first BROWSER_CITY_MAP city name. BOSS renders "郑州·金水区·经五路",
// 猎聘 "【 郑州-金水区 】". Matches the first hit (title→company→city order).
{
  const cases = [
    // [text, expected]
    ['土建项目经理 10-18K 5-10年 大专 南阳力源 郑州·金水区·经五路', '郑州'],
    ['项目经理（GA方向）【 郑州-金水区 】 18-25k·13薪 3年以上 统招本科', '郑州'],
    ['IT项目经理 深圳·南山区', '深圳'],
    ['高级产品经理 杭州·余杭区·未来科技城', '杭州'],
    ['土建项目经理 10-18K 5-10年 大专（无城市字段）', ''],
    ['', ''],
    [undefined, ''],
    [null, ''],
  ];
  for (const [text, expected] of cases) {
    const got = extractCityFromText(text);
    if (got === expected) {
      pass(`extractCityFromText(${JSON.stringify(String(text ?? '').slice(0, 24))}...) -> ${JSON.stringify(expected)}`);
    } else {
      fail(`extractCityFromText(${JSON.stringify(String(text ?? ''))}) -> ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
    }
  }

  // Custom city list respected (defaults to BROWSER_CITY_MAP keys).
  const custom = extractCityFromText('项目经理 南昌·红谷滩', ['北京', '南昌']);
  if (custom === '南昌') {
    pass('extractCityFromText honors a custom city list');
  } else {
    fail(`extractCityFromText custom list -> ${JSON.stringify(custom)}, expected 南昌`);
  }
}

// ── S8: shouldReloadListing (reload-on-zero SPA/anti-bot retry decision) ───
// The exact rule that fixes "single-source hunt returns 0 for BOSS/猎聘 when the
// SPA sits stale": a listing poll that ends at zero job anchors gets (at most)
// one re-navigation retry, then gives up so a genuinely empty query cannot loop.
const reloadCases = [
  // [desc, input, expected]
  ['listing + 0 jobs + attempt 0 -> reload', { mode: 'listing', jobAnchors: 0, attempt: 0 }, true],
  ['listing + 0 jobs + last attempt -> give up (no infinite loop)', { mode: 'listing', jobAnchors: 0, attempt: 1 }, false],
  ['listing + rows present -> no reload', { mode: 'listing', jobAnchors: 8, attempt: 0 }, false],
  ['jd mode + 0 anchors -> no reload (jd polls on text, not anchors)', { mode: 'jd', jobAnchors: 0, attempt: 0 }, false],
  ['custom maxAttempts honored', { mode: 'listing', jobAnchors: 0, attempt: 0, maxAttempts: 3 }, true],
  ['custom maxAttempts: middle attempt still retries', { mode: 'listing', jobAnchors: 0, attempt: 1, maxAttempts: 3 }, true],
  ['custom maxAttempts: last attempt gives up', { mode: 'listing', jobAnchors: 0, attempt: 2, maxAttempts: 3 }, false],
];
for (const [desc, args, expected] of reloadCases) {
  const got = shouldReloadListing(args);
  if (got === expected) {
    pass(`shouldReloadListing(${desc}) -> ${expected}`);
  } else {
    fail(`shouldReloadListing(${desc}) -> ${got}, expected ${expected}`);
  }
}

// ── S9b: isObservationRefusal (cooperate-protocol re-sync retry gate) ─────
// bsk 0.4 refuses a shared-tab action whose tab moved between `cooperate sync`
// and dispatch. That is the NORMAL first read after `navigate` on a churning
// SPA, so readDomViaBsk re-syncs and re-fires — but ONLY for this one refusal;
// a dead daemon or a missing CLI must still surface immediately.
const refusalCases = [
  // [desc, message, expected]
  ['sync/dispatch wording', 'bsk evaluate ... failed: error: shared page control or observation changed', true],
  ['observation wording (sync-side)', 'error: The observed page or control state changed; synchronize', true],
  // bsk 0.4.1 (protocol 1.8) strict policy — same recovery, different wording
  ['strict observation wording', 'error: this action needs an explicit current observation', true],
  // bsk 0.5.0 (protocol 1.9) — the frame changed under the borrowed tab
  ['frame-change wording', 'error: the control context no longer belongs to the current document or control state', true],
  ['daemon offline -> NOT retried', 'bsk daemon not reachable — start browser-skill (`bsk status`) and re-run', false],
  ['missing CLI -> NOT retried', 'bsk CLI not found on PATH (install browser-skill, or check `bsk status`)', false],
  ['empty message -> NOT retried', '', false],
];
for (const [desc, message, expected] of refusalCases) {
  const got = isObservationRefusal(message ? new Error(message) : undefined);
  if (got === expected) {
    pass(`isObservationRefusal(${desc}) -> ${expected}`);
  } else {
    fail(`isObservationRefusal(${desc}) -> ${got}, expected ${expected}`);
  }
}

// ── S9b2: isRetryableEvaluateFailure (class-based retry gate) ────────────
// 重试 gate 不能按错误文案白名单判定：bsk 0.5.0 换了措辞，猎聘首读被误解为终态
// 失败，整次评估空跑（2026-11-20）。只区分「协议拒绝（可重新 sync 再读）」与
// 「环境不可恢复（重试无意义）」。
const retryableCases = [
  // [desc, err, expected]
  ['frame-change refusal (exit) -> retried', { code: 'bsk_command_failed', spawnCode: 'exit' }, true],
  ['old wording refusal (exit) -> retried', { code: 'bsk_command_failed', spawnCode: 'exit' }, true],
  ['daemon offline -> NOT retried', { code: 'bsk_daemon_offline' }, false],
  ['missing CLI -> NOT retried', { code: 'bsk_missing' }, false],
  ['timeout -> NOT retried', { code: 'bsk_timeout' }, false],
  ['spawn-level failure (EINVAL) -> NOT retried', { code: 'bsk_command_failed', spawnCode: 'EINVAL' }, false],
  ['unknown error without code -> NOT retried', {}, false],
  ['undefined -> NOT retried', undefined, false],
];
for (const [desc, err, expected] of retryableCases) {
  const got = isRetryableEvaluateFailure(err);
  if (got === expected) {
    pass(`isRetryableEvaluateFailure(${desc}) -> ${expected}`);
  } else {
    fail(`isRetryableEvaluateFailure(${desc}) -> ${got}, expected ${expected}`);
  }
}

// ── S9c: parseSyncOutput (cooperate-sync credential parsing) ──────────────
// bsk writes a UTF-8 BOM in front of its JSON. An unstripped BOM made every
// sync look "unsupported", so evaluate ran bare — tolerated by protocol 1.7,
// refused by 1.8 strict policy. Both credential ids must survive parsing.
const syncCases = [
  // [desc, stdout, expected]
  [
    'BOM + top-level observation_id',
    '\uFEFF{"context_id":"ctx-1","observation_id":"obs-1","control_policy":"target"}',
    { supported: true, contextId: 'ctx-1', observationId: 'obs-1' },
  ],
  [
    'observation_id nested under observation',
    '{"context_id":"ctx-2","observation":{"observation_id":"obs-2"}}',
    { supported: true, contextId: 'ctx-2', observationId: 'obs-2' },
  ],
  [
    'legacy bsk: context only, no observation',
    '{"context_id":"ctx-3"}',
    { supported: true, contextId: 'ctx-3', observationId: '' },
  ],
  [
    'human holds the tab: no context',
    '{"context_id":null,"observation_id":null,"ready":false}',
    { supported: true, contextId: '', observationId: '' },
  ],
  [
    'not JSON (old bsk has no cooperate) -> unsupported',
    'error: unrecognized subcommand `cooperate`',
    { supported: false, contextId: '', observationId: '' },
  ],
  ['empty output -> unsupported', '', { supported: false, contextId: '', observationId: '' }],
];
for (const [desc, stdout, expected] of syncCases) {
  const got = parseSyncOutput(stdout);
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  if (ok) {
    pass(`parseSyncOutput(${desc}) -> ${JSON.stringify(got)}`);
  } else {
    fail(`parseSyncOutput(${desc}) -> ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
  }
}

// ── S9: extractSalaryFromText（工单 03：bsk 卡片薪资原文提取）───────────────
// BOSS/猎聘 anchors carry no structured salary field; the extraction scans the
// card text for the first salary-looking token (title→company→salary order).
// Must NOT confuse experience years ("5-10年") or "13薪" standalone with salary.
{
  const cases = [
    // [text, expected]
    ['土建项目经理 10-18K 5-10年 大专 南阳力源 郑州·金水区·经五路', '10-18K'],
    ['项目经理（GA方向）【 郑州-金水区 】 18-25k·13薪 3年以上 统招本科', '18-25k·13薪'],
    ['技术经理 1.5-2.5万·13薪 本科 郑州', '1.5-2.5万·13薪'],
    ['高级项目经理 20-35万 五年以上经验', '20-35万'],
    ['项目经理 30K以上 经验不限', '30K'],
    // BOSS PUA 数字经实证映射（E031+n = 数字 n；E03A=9 于 2026-09-14 列表页取证 +
    // 详情页明文反查确认）解码后可提取
    ['\uE032\uE036-\uE034\uE031K·\uE032\uE034薪 3-5年 大专', '15-30K·13薪'],
    ['项目经理 \uE033\uE031-\uE034\uE031K 五年', '20-30K'],
    ['\uE039-\uE03AK 经验不限 郑州', '8-9K'],
    ['项目经理 \uE03A-\uE032\uE031K 经验不限', '9-10K'],
    // 至今零观测的 PUA 码点（E030）混入 → 部分解码失真，整体归「薪资未知」
    ['项目经理 1\uE030-15K 经验不限', ''],
    ['项目经理 5-10年 大专', ''],
    ['项目经理', ''],
    ['', ''],
    [undefined, ''],
    [null, ''],
  ];
  for (const [text, expected] of cases) {
    const got = extractSalaryFromText(text);
    if (got === expected) {
      pass(`extractSalaryFromText(${JSON.stringify(String(text ?? '').slice(0, 20))}...) -> ${JSON.stringify(expected)}`);
    } else {
      fail(`extractSalaryFromText(${JSON.stringify(String(text ?? ''))}) -> ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
    }
  }
}

// ── S10: listingWithCities 透传 salary（工单 03）───────────────────────────
// Salary text rides the same re-attach mechanism as city: normalizeListing
// drops unknown anchor fields, so the salary is re-attached by resolved URL.
{
  const base = 'https://www.zhaopin.com/jobs?kw=x';
  const raw = {
    url: base,
    anchors: [
      { href: 'http://www.zhaopin.com/jobdetail/CC634185820J40852229109.htm', label: '项目经理', city: '郑州', salary: '1.5-2.5万·13薪' },
      { href: 'http://www.zhaopin.com/jobdetail/CC634185820J40852229110.htm', label: '技术经理', city: '郑州' },
    ],
  };
  const listing = listingWithCities(raw, base, 200);
  const j1 = listing.jobs.find((j) => j.title === '项目经理');
  const j2 = listing.jobs.find((j) => j.title === '技术经理');
  if (j1 && j1.salary === '1.5-2.5万·13薪' && j2 && !Object.prototype.hasOwnProperty.call(j2, 'salary')) {
    pass('listingWithCities re-attaches salary where present, omits where absent');
  } else {
    fail(`listingWithCities(salary) => ${JSON.stringify(listing)}`);
  }
}

// ── S11: sensors51ToAnchor（前程无忧卡片埋点属性 → 合成职位条目）─────────────
// 51job 卡片里唯一的 <a> 是公司主页，职位字段只在 [sensorsdata] 埋点 JSON 里。
// 不合成的话 listing 模式在 51job 上恒为 0 条（ADR-0104 实测）。
{
  const SENSORS =
    '{"jobId":"164928722","jobTitle":"运维工程师","jobSalary":"6-7千","jobArea":"郑州·管城回族区","companyId":"123456","jobTime":"2026-12-10"}';
  const anchor = sensors51ToAnchor(SENSORS);
  if (
    anchor &&
    anchor.label === '运维工程师' &&
    anchor.href === 'https://jobs.51job.com/all/164928722.html' &&
    anchor.city === '郑州·管城回族区' &&
    anchor.salary === '6-7千'
  ) {
    pass('sensors51ToAnchor 还原 title/city/salary 并合成详情地址');
  } else {
    fail(`sensors51ToAnchor => ${JSON.stringify(anchor)}`);
  }

  // 参与合成的地址必须过详情 URL 闸门，否则 zhListingAnchors 会把它们全丢掉。
  if (isZhJobDetailUrl(anchor && anchor.href)) pass('sensors51ToAnchor 合成地址通过 isZhJobDetailUrl');
  else fail(`synthesized href rejected by isZhJobDetailUrl: ${anchor && anchor.href}`);

  // 埋点缺失/坏掉时返回 null，不猜。
  const broken = [
    sensors51ToAnchor('not json'),
    sensors51ToAnchor('{}'),
    sensors51ToAnchor('{"jobId":"1"}'),
    sensors51ToAnchor('{"jobTitle":"运维工程师"}'),
    sensors51ToAnchor(undefined),
  ];
  if (broken.every((x) => x === null)) pass('sensors51ToAnchor 坏数据一律 null');
  else fail(`sensors51ToAnchor(broken) => ${JSON.stringify(broken)}`);
}

{
  // 合成 anchor 与真实详情锚点一起过滤网；公司主页 / 右侧推荐位残留都不许进。
  const base = 'https://we.51job.com/pc/search?jobArea=170200&keyword=x';
  const anchors = [
    { href: 'https://jobs.51job.com/all/164928722.html', label: '运维工程师', city: '郑州', salary: '6-7千' },
    { href: 'https://jobs.51job.com/zhengzhou/173973628.html?s=sou_sou_soulb&t=0_0', label: '驻场运维工程师' },
    { href: 'https://jobs.51job.com/all/co1234567890.html', label: '河南某某信息技术有限公司' },
    { href: 'https://we.51job.com/pc/search', label: '首页' },
  ];
  const filtered = zhListingAnchors(anchors, base);
  const urls = filtered.map((a) => a.href);
  const listing = listingWithCities({ url: base, anchors }, base, 200);
  const synth = listing.jobs.find((j) => j.title === '运维工程师');
  if (
    filtered.length === 2 &&
    urls.includes('https://jobs.51job.com/all/164928722.html') &&
    urls.includes('https://jobs.51job.com/zhengzhou/173973628.html?s=sou_sou_soulb&t=0_0') &&
    synth &&
    synth.city === '郑州' &&
    synth.salary === '6-7千'
  ) {
    pass('51job listing 保留合成条目与真实详情锚点，公司主页被挡掉');
  } else {
    fail(`51job listing => ${JSON.stringify(listing)}`);
  }
}

// ── S13: buildEvaluateArgs（bsk evaluate 24 KiB stdout 截断回归锁）─────────
// bsk evaluate 默认把 stdout 截断在 24 KiB；BOSS/猎聘详情页的 DOM JSON 远超上限，
// 截断后 JSON.parse 失败，整页补抓报「非 JSON」。evaluate 必须带 --full 关闭截断。
{
  const full = buildEvaluateArgs({ sessionId: 'abcd', contextId: 'ctx-1', observationId: 'obs-1' });
  if (
    full[0] === 'evaluate' &&
    full.includes('--session') &&
    full.includes('--context') &&
    full.includes('--observation') &&
    full.includes('--full')
  ) {
    pass('buildEvaluateArgs includes --full alongside session/context/observation');
  } else {
    fail(`buildEvaluateArgs(full) => ${JSON.stringify(full.slice(0, 2).concat(full.slice(-6)))}`);
  }
  const bare = buildEvaluateArgs({ sessionId: 'abcd' });
  if (bare.includes('--full') && !bare.includes('--context') && !bare.includes('--observation')) {
    pass('buildEvaluateArgs omits absent context/observation but keeps --full');
  } else {
    fail(`buildEvaluateArgs(bare) => ${JSON.stringify(bare.slice(0, 2).concat(bare.slice(-6)))}`);
  }
}

// ── S14: buildNavigateArgs（批量读 JD 同会话二次导航被协议拒绝的回归锁）──
// bsk 0.4.1+/0.7+ 把同会话内后续 navigate 当作共享标签页动作：不带 cooperate
// sync 给出的 --context/--observation 会被拒（"this action needs an explicit
// current observation"），表现为 jd-batch 只有第一条成功、其余全失败。
{
  const full = buildNavigateArgs({ sessionId: 'abcd', url: ZH_PAGE, contextId: 'ctx-1', observationId: 'obs-1' });
  if (
    full[0] === 'navigate' &&
    full[1] === ZH_PAGE &&
    full.includes('--session') &&
    full.includes('--context') &&
    full.includes('--observation')
  ) {
    pass('buildNavigateArgs passes context/observation for shared-tab navigation');
  } else {
    fail(`buildNavigateArgs(full) => ${JSON.stringify(full)}`);
  }
  const bare = buildNavigateArgs({ sessionId: 'abcd', url: ZH_PAGE });
  if (bare[0] === 'navigate' && !bare.includes('--context') && !bare.includes('--observation')) {
    pass('buildNavigateArgs omits absent context/observation');
  } else {
    fail(`buildNavigateArgs(bare) => ${JSON.stringify(bare)}`);
  }
  const src = readFileSync(BSK_EXTRACT, 'utf8');
  const batchFn = src.slice(src.indexOf('export async function extractJdBatchWithBsk'));
  if (batchFn.includes('navigateViaBsk(sessionId, url)')) {
    pass('extractJdBatchWithBsk navigates through navigateViaBsk (sync + retry)');
  } else {
    fail('extractJdBatchWithBsk still calls bare bsk navigate');
  }
}

// ── S12: execWithHardTimeout（2026-09-20 #222 挂死回归锁）────────────────
// promisify(execFile) resolves on 'close' = exit AND every inherited stdio
// handle closed. A grandchild that keeps the pipe open (what a bsk daemon
// bootstrap does when no daemon is up) therefore made every timeoutMs in
// bsk-extract.mjs decorative — worker #222 stalled 29 minutes inside a
// nominally-15s `bsk session start`. execWithHardTimeout settles on 'exit'
// with a short flush grace; these cases pin that contract using plain node
// (no bsk install needed), so they run anywhere test-all runs.
{
  // Happy path: output captured, zero exit.
  try {
    const t0 = Date.now();
    const { stdout } = await execWithHardTimeout(NODE, ['-e', 'console.log("hi")'], 5000);
    if (stdout === 'hi' && Date.now() - t0 < 4000) pass('execWithHardTimeout captures stdout on clean exit');
    else fail(`execWithHardTimeout clean exit => stdout=${JSON.stringify(stdout)} ms=${Date.now() - t0}`);
  } catch (e) {
    fail(`execWithHardTimeout clean exit threw ${e.code}/${e.message}`);
  }

  // Non-zero exit rejects with the collected detail.
  try {
    await execWithHardTimeout(NODE, ['-e', 'console.error("boom");process.exit(3)'], 5000);
    fail('execWithHardTimeout should reject on exit 3');
  } catch (e) {
    if (e.code === 'exit' && e.exitCode === 3 && String(e.stderr).includes('boom')) {
      pass('execWithHardTimeout rejects non-zero exit with stderr detail');
    } else {
      fail(`execWithHardTimeout exit-3 threw code=${e.code} exitCode=${e.exitCode} stderr=${JSON.stringify(e.stderr || '')}`);
    }
  }

  // THE regression, slow variant: parent prints and exits 0 while a
  // grandchild (alive ~3s, never writing) holds the inherited stdout pipe.
  // Windows delays the 'exit' event itself until that pipe reaches EOF
  // (probe 2026-09-20), so the close-driven settle is what carries this one.
  try {
    const t0 = Date.now();
    const hold = 'const{spawn}=require("child_process");spawn(process.execPath,["-e","setTimeout(()=>{},3000)"],{stdio:"inherit"});console.log("held")';
    const { stdout } = await execWithHardTimeout(NODE, ['-e', hold], 5000, { graceMs: 250 });
    const ms = Date.now() - t0;
    if (stdout === 'held' && ms < 4500) pass(`execWithHardTimeout settles despite grandchild holding the pipe (${ms}ms)`);
    else fail(`execWithHardTimeout pipe-hold => stdout=${JSON.stringify(stdout)} ms=${ms} (expected 'held' well under 5s)`);
  } catch (e) {
    fail(`execWithHardTimeout pipe-hold threw ${e.code}/${e.message} — the #222 hang is back`);
  }

  // THE regression, killer variant: the grandchild outlives the timeout AND
  // the exit event stays silenced. The kill timer must settle from buffered
  // bytes — a client answer that fully arrived while its daemon keeps the
  // pipe open is a RESULT, not a timeout.
  try {
    const t0 = Date.now();
    const hold = 'const{spawn}=require("child_process");spawn(process.execPath,["-e","setTimeout(()=>{},2000)"],{stdio:"inherit"});console.log("held")';
    const { stdout } = await execWithHardTimeout(NODE, ['-e', hold], 600);
    const ms = Date.now() - t0;
    if (stdout === 'held' && ms >= 500 && ms < 1800) pass(`execWithHardTimeout resolves buffered output when the kill timer fires (${ms}ms)`);
    else fail(`execWithHardTimeout killer-hold => stdout=${JSON.stringify(stdout)} ms=${ms} (expected 'held' at ~600ms)`);
  } catch (e) {
    fail(`execWithHardTimeout killer-hold threw ${e.code}/${e.message} — buffered output was mistaken for a timeout`);
  }

  // Windows nuance (probe 2, 2026-09-20): a DEAD silent child settles fast
  // even with a live grandchild — pipe EOF is only held when bytes are still
  // in flight. The #222 shape is the next case instead: a LIVE silent child
  // (bsk waiting on a daemon that isn't up) — the kill timer must bound it.
  try {
    const t0 = Date.now();
    const hold = 'const{spawn}=require("child_process");spawn(process.execPath,["-e","setTimeout(()=>{},2000)"],{stdio:"inherit"});process.exit(0)';
    const { stdout } = await execWithHardTimeout(NODE, ['-e', hold], 5000);
    const ms = Date.now() - t0;
    if (stdout === '' && ms < 1500) pass(`dead silent child settles without the kill timer (${ms}ms)`);
    else fail(`dead-silent => stdout=${JSON.stringify(stdout)} ms=${ms} (expected '' well under 5s)`);
  } catch (e) {
    fail(`dead-silent threw ${e.code}/${e.message}`);
  }

  // Timeout still bounds a live child.
  try {
    await execWithHardTimeout(NODE, ['-e', 'setTimeout(()=>{},9000)'], 400);
    fail('execWithHardTimeout should reject on timeout');
  } catch (e) {
    if (e.code === 'timeout') pass('execWithHardTimeout kills and rejects a live child past the timeout');
    else fail(`execWithHardTimeout timeout threw code=${e.code} msg=${e.message}`);
  }
}