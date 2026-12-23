#!/usr/bin/env node
/**
 * browser-extract.mjs — headless Playwright reader for the scan / JD-extraction
 * path (the opt-in alternative to the browser MCP; see #1449).
 *
 * The token cost of the MCP path is `browser_snapshot` streaming a page's whole
 * accessibility tree back to the model on every navigate. This helper renders
 * the same page headlessly and returns COMPACT JSON — just the fields the agent
 * needs — so the model processes a small result instead of a full snapshot.
 *
 * STRICTLY READ-ONLY: it navigates and reads the DOM. No clicks, typing, or form
 * fills — that boundary is exactly what keeps this separate from `apply`.
 *
 * Usage:
 *   node browser-extract.mjs <url> [--mode jd|listing] [--max N] [--max-chars N] [--timeout MS]
 *
 * `--max-chars` overrides the jd-mode text cap (default 12000) — raise it when a
 * long JD would otherwise be truncated at the tail, at the cost of more tokens.
 *
 * Modes:
 *   jd (default) — one posting page → { url, title, text }. `text` is the main
 *                  visible text, whitespace-collapsed and length-capped. For the
 *                  pipeline / oferta / auto-pipeline JD-extraction step.
 *   listing      — a careers/board page → { url, jobs: [{ title, url }] }. Visible
 *                  anchors that look like individual postings, deduped. For scan
 *                  Level 1 (reading a company's open roles).
 *
 * Output: compact JSON to stdout. Exit 0 on success; exit 1 on a hard error,
 * printing `{ "error": "...", "code": "..." }` (so a caller/mode can fall back
 * to the MCP path silently). Reuses liveness-browser.mjs's SSRF host guard and
 * realistic-UA context so it isn't instantly bot-walled.
 */

import { realpathSync,  readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import * as yaml from 'js-yaml';
import { LIVENESS_CONTEXT_OPTIONS, rejectPrivateOrInvalid } from './liveness-browser.mjs';
import { flagValue, hasFlag, validateFlags } from './lib/cli-flags.mjs';
import { isZhJobHost } from './lib/zh-jobs.mjs';

const CAREER_OPS = dirname(fileURLToPath(import.meta.url));

const DEFAULT_TIMEOUT_MS = 15_000;
const HYDRATION_WAIT_MS = 2_000;
const JD_TEXT_CAP = 12_000;     // plenty for a JD; a fraction of a full snapshot
const DEFAULT_LISTING_MAX = 200;

// Anchor labels that are navigation chrome, not job postings. Kept small and
// lowercase; matched against the trimmed label.
const NAV_LABEL_STOPWORDS = new Set([
  'home', 'about', 'about us', 'contact', 'contact us', 'login', 'log in', 'sign in',
  'sign up', 'register', 'privacy', 'privacy policy', 'terms', 'cookies', 'cookie policy',
  'careers', 'jobs', 'search', 'menu', 'back', 'next', 'previous', 'apply', 'apply now',
  'learn more', 'read more', 'faq', 'blog', 'news', 'help', 'support', 'english',
]);

/**
 * Resolve the configured scan extractor: `cli` (this helper) or `mcp` (default).
 * Reads `scan.extractor` from config/profile.yml; anything unrecognized — or a
 * missing/unreadable file — yields `mcp` so behavior never breaks. Exported so
 * doctor.mjs reports the same value.
 * @param {string} [profilePath]
 * @returns {'cli'|'mcp'}
 */
export function resolveExtractorMode(profilePath = join(CAREER_OPS, 'config/profile.yml')) {
  try {
    if (!existsSync(profilePath)) return 'mcp';
    const raw = yaml.load(readFileSync(profilePath, 'utf-8')) || {};
    const v = raw?.scan?.extractor;
    return v === 'cli' ? 'cli' : 'mcp';
  } catch {
    return 'mcp';
  }
}

// Collapse runs of whitespace and cap length so the JD text stays compact.
export function compactText(s, cap = JD_TEXT_CAP) {
  const text = String(s ?? '').replace(/[ \t ]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

/**
 * Shape a JD-mode result from the raw DOM read. Pure — exported for tests.
 *
 * 本岗事实置顶（ADR 级修正，实证 2026-11-04 猎聘 #1217）：中文招聘站把岗位标题 +
 * 薪资标签放在 <main> 之外的独立区块（猎聘 `.job-apply-container .name-box`），
 * 正文提取命中 main 时这块不在 text 里——而右侧「推荐位」其他岗位的薪资反而在。
 * 不置顶的话，评估员要么写「薪资未披露」（#1217），要么把别人的数字当本岗的。
 * 只有提取端确实拿到 heading/salary（raw 为 bsk 链路）时前缀才出现。去重只看正文
 * **是否以它开头**：任何「正文里出现过」式的 contains 都会被右侧推荐位里「别的
 * 岗位」撞掉——#1217 的正文后段就有推荐位别的职位的 20-30k/25-40k，拿它去重会让
 * 本岗事实又被吞掉一次。
 * @param {{ title?: string, heading?: string, salary?: string, company?: string, location?: string, text?: string }} raw
 * @param {string} finalUrl
 */
export function normalizeJd(raw, finalUrl, textCap = JD_TEXT_CAP) {
  const heading = compactText(raw?.heading || '', 300);
  const salary = compactText(raw?.salary || '', 120);
  const company = compactText(raw?.company || '', 120);
  const location = compactText(raw?.location || '', 120);
  const body = compactText(raw?.text || '', textCap);
  const banner = [];
  if (heading && !body.startsWith(heading)) banner.push(`Title: ${heading}`);
  if (salary && !body.startsWith(salary)) banner.push(`Advertised salary: ${salary}`);
  // 详情横幅里的公司与城市常不带「工作地点：」标签（BOSS 校招页的城市甚至与入职公司
  // 拼在一行），统一补成显式标签，评估与地图补抓才能直接取到本岗事实。
  if (company) banner.push(`公司名称: ${company}`);
  if (location) banner.push(`工作地点: ${location}`);
  const text = banner.length ? compactText(`${banner.join('\n')}\n\n${body}`, textCap) : body;
  return {
    url: finalUrl,
    title: compactText(raw?.title || heading || '', 300),
    text,
  };
}

/**
 * Shape a listing-mode result: keep visible anchors that look like individual
 * job postings, deduped by resolved URL, capped at `max`. Pure — exported for
 * tests. Anchors are dropped when the label is empty/too short or a nav
 * stopword, or the href isn't a resolvable http(s) URL.
 * @param {Array<{ href?: string, label?: string }>} anchors
 * @param {string} finalUrl - the page URL, used as the base to resolve relatives
 * @param {number} [max]
 */
export function normalizeListing(anchors, finalUrl, max = DEFAULT_LISTING_MAX) {
  const jobs = [];
  const seen = new Set();
  for (const a of Array.isArray(anchors) ? anchors : []) {
    const label = String(a?.label ?? '').replace(/\s+/g, ' ').trim();
    if (label.length < 3 || NAV_LABEL_STOPWORDS.has(label.toLowerCase())) continue;

    let url;
    try {
      url = new URL(String(a?.href ?? ''), finalUrl).href;
    } catch {
      continue;
    }
    if (!/^https?:$/.test(new URL(url).protocol)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    jobs.push({ title: label, url });
    if (jobs.length >= max) break;
  }
  return { url: finalUrl, jobs };
}

const VALUE_FLAGS = ['--mode', '--max', '--max-chars', '--timeout', '--extractor'];
const KNOWN_FLAGS = [...VALUE_FLAGS, '--help', '-h'];

// One synopsis, used by both --help and the no_url error, so the two cannot
// drift apart: the error's own copy already omitted --timeout.
const USAGE_SYNOPSIS = 'browser-extract.mjs <url> [--mode jd|listing] [--max N] [--max-chars N] [--timeout MS] [--extractor auto|playwright|bsk]';

const USAGE = `Usage:
  node ${USAGE_SYNOPSIS}

  --mode jd|listing   jd (default) returns { url, title, text }; listing returns { url, jobs }
  --max N             listing: maximum postings to return (default ${DEFAULT_LISTING_MAX})
  --max-chars N       jd: text cap (default ${JD_TEXT_CAP}); raise it for a long JD
  --timeout MS        navigation timeout (default ${DEFAULT_TIMEOUT_MS})
  --extractor M       auto (default): zh boards (zhipin/liepin/zhaopin) → bsk (user's
                      logged-in browser), everything else → Playwright; playwright:
                      never use bsk; bsk: always use bsk — the zh boards block
                      headless AND logged-out browsers with captcha walls, and bsk
                      hands slider captchas to the user via request-help
  --help, -h          Show this help`;

/**
 * Parse CLI args into { url, mode, max, maxChars, timeout }.
 *
 * Value reads go through lib/cli-flags.mjs so BOTH accepted forms reach the
 * extractor. The hand-rolled loop this replaces matched tokens exactly against
 * its own `FLAGS` set, so `--max-chars=50000` was never recognized as a flag:
 * it fell to the `!tok.startsWith('--')` branch, was not the URL either, and
 * the run silently proceeded at the 12000 default — a JD truncated at the tail
 * for a caller who explicitly asked for more. Same silent-wrong-answer shape as
 * the `--from=…` class in #2401/#2402 that lib/cli-flags.mjs exists to end.
 *
 * The URL is still found positionally, and an explicit `0` is still honored
 * rather than silently replaced by the default.
 *
 * @param {string[]} argv - process.argv.slice(2)
 */
export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];

  // A value token consumed by a space-separated flag is not the URL. Mirrors
  // validateFlags' own adjacency rule: only a token that does not itself start
  // with `--` is treated as a value, so `--mode --max 5` leaves `--max` to be
  // reported rather than swallowed as the mode.
  const consumed = new Set();
  args.forEach((a, i) => {
    if (VALUE_FLAGS.includes(a) && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) {
      consumed.add(i + 1);
    }
  });

  let url;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (typeof tok !== 'string' || consumed.has(i)) continue;
    if (!tok.startsWith('-') && url === undefined) url = tok;
  }

  // Each numeric read keeps its own range rule: `--max` admits 0 (a listing
  // capped at nothing is a meaningful request), the other two do not.
  const num = (flag, ok, fallback) => {
    if (!hasFlag(args, flag)) return fallback;
    const n = Number(flagValue(args, flag));
    return Number.isInteger(n) && ok(n) ? n : fallback;
  };

  const modeVal = hasFlag(args, '--mode') ? flagValue(args, '--mode') : undefined;
  const extractorVal = hasFlag(args, '--extractor') ? flagValue(args, '--extractor') : undefined;

  return {
    url,
    mode: modeVal == null ? 'jd' : modeVal,
    max: num('--max', (n) => n >= 0, DEFAULT_LISTING_MAX),
    maxChars: num('--max-chars', (n) => n > 0, JD_TEXT_CAP),
    timeout: num('--timeout', (n) => n > 0, DEFAULT_TIMEOUT_MS),
    extractor: extractorVal === 'playwright' || extractorVal === 'bsk' ? extractorVal : 'auto',
  };
}

/**
 * Pick which extractor handles a URL given an --extractor CLI value.
 *
 * On `auto`, only the zh job boards known to wall off headless / logged-out
 * browsers (zhipin, liepin, zhaopin) route to bsk; everything else stays on
 * Playwright. An explicit `playwright` never uses bsk. An explicit `bsk`
 * always does — with `allowNonZh: true` so the user can force bsk for a URL
 * outside the zh board list too.
 *
 * @param {string} extractor - CLI value, already normalized to bsk|playwright|auto
 * @param {string} url - the URL being extracted
 * @returns {'bsk'|'playwright'}
 */
export function pickExtractor(extractor, url) {
  if (extractor === 'bsk') return 'bsk';
  if (extractor === 'playwright') return 'playwright';
  return isZhJobHost(url) ? 'bsk' : 'playwright';
}

// Read the raw DOM inside the page: title, main visible text, and visible
// anchors. Runs in the browser context; returns plain data only.
async function readDom(page) {
  return page.evaluate(() => {
    const title = (document.querySelector('h1')?.innerText || document.title || '').trim();
    // 本岗标题/薪资定点提取：中文招聘站把标题区放在 <main> 之外，正文里往往没有
    // 薪资标签（与 bsk READ_DOM_JS 同口径，两处同改）。
    const pickText = (sels) => {
      for (const s of sels) {
        const el = document.querySelector(s);
        const v = el ? (el.innerText || '').trim() : '';
        if (v) return v;
      }
      return '';
    };
    const heading = pickText(['h1', '.name-box span.name', '[class*="name-box"] [class*="name"]']);
    const salary = pickText(['span.salary', '.name-box [class*="salary"]', '[class*="job-salary"]', '[class*="job-price"]']);

    // Main text: prefer <main>/[role=main]/<article>, else body; strip nav chrome.
    const root =
      document.querySelector('main, [role="main"], article') || document.body;
    let text = '';
    if (root) {
      const clone = root.cloneNode(true);
      clone.querySelectorAll('script, style, nav, header, footer, noscript').forEach((el) => el.remove());
      text = clone.innerText || '';
    }

    const anchors = Array.from(document.querySelectorAll('a[href]'))
      .filter((el) => {
        if (el.closest('nav, header, footer')) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        return el.getClientRects().length > 0;
      })
      .map((el) => ({ href: el.getAttribute('href') || '', label: (el.innerText || '').trim() }));

    return { title: title || heading, heading, salary, text, anchors };
  });
}

async function main() {
  const args = process.argv.slice(2);

  // Before anything launches a browser, because each of these used to fail in a
  // way that named the wrong thing (measured on 764f20f8):
  //   `--max-char 5000 <url>`  the typo was skipped, `5000` became the URL and
  //                            the real one was discarded — reported as
  //                            `invalid URL`, which is not what was wrong.
  //   `<url> --bogus`          skipped entirely; the scan ran and exited 0.
  //   `--help`                 exit 1 with a `no_url` error, never usage.
  //   `-h`                     one dash, so it was read AS the URL: `invalid URL`.
  // requireOperand: this script has nothing more specific to say about a missing
  // operand than the shared message, and without it `--max-chars --help` prints
  // usage and exits 0 with the malformed flag never reported (the ordering
  // CodeRabbit caught on #2961).
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });

  const { url, mode, max, maxChars, timeout, extractor } = parseArgs(args);

  if (!url) {
    console.error(JSON.stringify({ error: `usage: ${USAGE_SYNOPSIS}`, code: 'no_url' }));
    process.exit(1);
  }
  if (mode !== 'jd' && mode !== 'listing') {
    console.error(JSON.stringify({ error: `unknown mode "${mode}" (expected jd|listing)`, code: 'bad_mode' }));
    process.exit(1);
  }

  const guard = rejectPrivateOrInvalid(url);
  if (guard) {
    console.error(JSON.stringify({ error: guard.reason, code: guard.code }));
    process.exit(1);
  }

  // Zh boards (zhipin/liepin/zhaopin) wall off headless AND logged-out
  // browsers with captcha challenges. When bsk is selected for this URL, hand
  // the fetch to the user's logged-in browser first; only fall back to
  // Playwright if bsk is missing or the extraction fails. The import is lazy
  // (bsk-extract statically imports this file's normalizers, so a top-level
  // import here would create an import cycle) and stays ahead of the
  // Playwright import below.
  if (pickExtractor(extractor, url) === 'bsk') {
    const { extractWithBsk } = await import('./bsk-extract.mjs');
    try {
      const result = await extractWithBsk({ url, mode, max, maxChars, allowNonZh: extractor === 'bsk' });
      process.stdout.write(JSON.stringify(result));
      return;
    } catch (err) {
      // The zh boards (zhipin/liepin/zhaopin) and any explicit `bsk` request wall
      // off headless AND logged-out browsers, so a Playwright fallback here cannot
      // succeed — it would only hit the same captcha wall and return empty or
      // misleading content. Surface the real cause (e.g. bsk_missing,
      // session_failed, captcha help timeout) as a structured error so the caller
      // can tell the candidate to install/connect browser-skill, instead of
      // silently producing an inferred/empty JD.
      const code = String(err?.code || 'bsk_extract_error');
      const msg = String(err?.message || err).split('\n')[0].slice(0, 300);
      console.error(JSON.stringify({ error: `bsk extraction failed: ${msg}`, code }));
      process.exit(1);
    }
  }

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    console.error(JSON.stringify({ error: 'playwright not installed', code: 'no_playwright' }));
    process.exit(1);
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext(LIVENESS_CONTEXT_OPTIONS);
    // Block every request (main navigation, redirect hop, or subresource) to a
    // private/loopback/link-local or non-http(s) host. Guarding only the initial
    // URL isn't enough once we return page CONTENT: a server-side redirect could
    // otherwise steer the browser at internal infrastructure (SSRF).
    await context.route('**/*', (route) => {
      if (rejectPrivateOrInvalid(route.request().url())) return route.abort('blockedbyclient');
      return route.continue();
    });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForTimeout(HYDRATION_WAIT_MS); // let SPAs hydrate

    // Belt-and-suspenders: never emit content read from a private final URL.
    const finalUrl = page.url();
    const finalGuard = rejectPrivateOrInvalid(finalUrl);
    if (finalGuard) {
      console.error(JSON.stringify({ error: `blocked final URL: ${finalGuard.reason}`, code: finalGuard.code }));
      process.exitCode = 1;
      return;
    }
    const raw = await readDom(page);

    const result = mode === 'listing'
      ? normalizeListing(raw.anchors, finalUrl, max)
      : normalizeJd(raw, finalUrl, maxChars);
    process.stdout.write(JSON.stringify(result));
  } catch (err) {
    console.error(JSON.stringify({ error: `navigation error: ${String(err.message).split('\n')[0]}`, code: 'navigation_error' }));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// Only run main() when invoked directly, not when imported by tests.
// try/catch: realpathSync throws on non-path argv[1] (e.g. a file:/// URL passed via
// `node -e` when this module is imported by a test) -- treat any throw as "not main".
let isMainEntry = false;
try {
  isMainEntry = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
} catch { isMainEntry = false; }
if (isMainEntry) {
  main();
}
