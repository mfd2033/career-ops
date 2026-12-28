#!/usr/bin/env node
/**
 * bsk-extract.mjs — fetch a job page through the user's OWN logged-in browser
 * (browser-skill / `bsk` CLI), for boards that wall headless and logged-out
 * browsers: BOSS直聘, 猎聘, 智联招聘, 前程无忧(51job).
 *
 * WHY THIS EXISTS
 * Those boards serve captcha / anti-bot walls headlessly and to logged-out
 * browsers, so browser-extract.mjs (Playwright) and the browser MCP both come
 * back empty on them. The reliable path is the user's real Edge/Chrome with a
 * real login session: bsk drives it, and when a slider captcha or verify wall
 * appears, `bsk request-help` hands the page to the user for a ~5-second manual
 * solve and then we re-read the DOM.
 *
 * Usage:
 *   node bsk-extract.mjs <url> [--mode jd|listing] [--max N] [--max-chars N]
 *
 * Mirrors browser-extract.mjs's contract so callers can route between them:
 *   jd       → { url, title, text }   (whitespace-collapsed, length-capped)
 *   listing  → { url, jobs: [{title,url}] }
 * Output: compact JSON to stdout. Exit 0 on success; exit 1 on a hard error,
 * printing { "error": "...", "code": "..." } on stderr.
 *
 * Prerequisites: `bsk` CLI on PATH and a browser-skill extension connected
 * (check `bsk status`). Nothing else — no Playwright, no cloud, no API keys.
 */

import { realpathSync } from 'fs';
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';
import { rejectPrivateOrInvalid } from './liveness-browser.mjs';
import { normalizeJd, normalizeListing } from './browser-extract.mjs';
import { isZhJobDetailUrl, isZhJobHost, looksLikeCaptchaWall } from './lib/zh-jobs.mjs';
import {
  boardOfZhHost,
  canonicalZhJobUrl,
  getZhAntibotProfile,
  pickZhGapMs,
  pickZhSettleMs,
  pickZhWarmupDwellMs,
  zhRiskControlReason,
} from './lib/zh-antibot.mjs';
import { CITY_NAMES } from './web/src/lib/browser-search.mjs';

const DEFAULT_TIMEOUT_MS = 30_000;
const NAVIGATE_TIMEOUT_MS = 45_000;
const CAPTCHA_HELP_TIMEOUT_MS = 3 * 60_000; // user needs a moment to solve the slider
const DAEMON_PROBE_TIMEOUT_MS = 10_000; // `bsk status` is a local ping, not a fetch
const COOPERATE_SYNC_TIMEOUT_MS = 20_000; // local sync; slowness means a stuck daemon
// Fast re-sync attempts before handing the refusal back to the DOM poller.
const COOPERATE_RETRIES = 3;

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * Find the first known Chinese city name inside a job-card text blob (方案1:
 * BOSS/猎聘 cards carry no structured city field, so we scan the card text for
 * the first BROWSER_CITY_MAP city name — BOSS renders "郑州·金水区·经五路",
 * 猎聘 "【 郑州-金水区 】"). Matches the FIRST occurrence: card text reads
 * title→company→city, so the first hit is the job's city, not a company-name
 * coincidence. Pure — exported for tests AND inlined into READ_DOM_JS via
 * extractCityFromText.toString() so the injected page script and the Node-side
 * tests share ONE implementation.
 * @param {string} [text]
 * @param {string[]} [cityNames]
 * @returns {string} matched city name, or "" when none found
 */
export function extractCityFromText(text, cityNames = CITY_NAMES) {
  const t = String(text ?? '');
  if (!t) return '';
  for (const name of cityNames) {
    if (t.includes(name)) return name;
  }
  return '';
}

/**
 * Find the first salary-looking token inside a job-card text blob (工单 03:
 * BOSS/猎聘 cards carry no structured salary field, so we scan the card text
 * for the first salary form — card text reads title→company→salary, so the
 * first hit is the job's salary, not experience years ("5-10年") or "13薪"
 * standalone). Range-first (10-18K / 1.5-2.5万·13薪), then single (30K).
 * 元/天 etc. are NOT captured — they parse to no monthly value downstream and
 * ride the 薪资未知 path. Pure — exported for tests AND inlined into
 * READ_DOM_JS via extractSalaryFromText.toString() so the injected page script
 * and the Node-side tests share ONE implementation.
 * @param {string} [text]
 * @returns {string} matched salary text, or "" when none found
 */
export function extractSalaryFromText(text) {
  // BOSS PUA 数字实证映射: \uE031+n → 数字 n(E031=0 … E039=8、E03A=9)。E03A=9 由
  // 2026-09-14 四个搜索列表页取证 + 详情页明文反查确认(卡片 {E039}-{E03A}K /
  // {E037}-{E03A}K ↔ 详情页 8-9K / 6-9K);E030 零观测,保持未映射 —— 混有未映射码点
  // 的薪资部分解码会失真 → 整体不提取,归「薪资未知」。规则与 extension/scan-pure.js
  // 的 decodeBossPuaDigits 同步,两处同改。
  const decoded = String(text ?? '').replace(
    /[\uE031-\uE03A]/g,
    (c) => String.fromCharCode(0x30 + (c.charCodeAt(0) - 0xE031)),
  );
  if (!decoded) return '';
  if (/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u.test(decoded)) return '';
  const m = decoded.match(
    /\d+(?:\.\d+)?\s*[-–~]\s*\d+(?:\.\d+)?\s*(?:千|[kK]|万)(?:\s*·\s*\d+\s*薪)?|\d+(?:\.\d+)?\s*(?:千|[kK]|万)(?:\s*·\s*\d+\s*薪)?/,
  );
  return m ? m[0].trim() : '';
}

/**
 * 前程无忧职位卡片（`.joblist-item` 上的 `[sensorsdata]` 埋点 JSON）→ 合成 anchor。
 *
 * 为什么必须合成：51job 卡片里唯一的 `<a>` 是公司主页（`jobs.51job.com/all/co….html`），
 * 没有职位详情锚点。照搬「a[href] + isZhJobDetailUrl」在 51job 上必然采到 0 条，
 * 还会把公司页当成职位（ADR-0104 实测）。埋点属性里 jobId/jobTitle/jobSalary/jobArea
 * 齐全，足够还原一条职位。
 *
 * sensorsdata 不含 jobHref，所以 href 用 `jobId` 拼兜底地址 `/all/<id>.html`
 * ——与真实地址 `/城市拼音/<id>.html` 共用同一个职位 id。该拼法已复测：同一 id
 * 两条 URL 的标题/公司/薪资一致（ADR-0104 复测记录，2026-12-15）。
 *
 * Pure —— 导出供测试，同时经 toString() 内联进 READ_DOM_JS，页面脚本与 Node 侧
 * 测试共用同一份实现。注意：本函数会被塞进模板字符串，内部不能出现反引号或
 * 美元大括号。
 *
 * @param {string|object} raw 埋点属性原文（getAttribute 已解码 HTML 实体）
 * @returns {{href: string, label: string, city: string, salary: string}|null}
 */
export function sensors51ToAnchor(raw) {
  let data;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  const jobId = String(data?.jobId ?? '').trim();
  const label = String(data?.jobTitle ?? '').replace(/\s+/g, ' ').trim();
  if (!jobId || !label) return null;
  return {
    href: 'https://jobs.51job.com/all/' + jobId + '.html',
    label,
    city: String(data?.jobArea ?? '').trim(),
    salary: String(data?.jobSalary ?? '').trim(),
  };
}

// SPA listing pages (zhipin search, liepin search) render their rows
// asynchronously: domcontentloaded fires on an empty body, and a single
// immediate read returns zero anchors. Poll until the page has content.
// 15s ceiling — zhipin's search results frequently land 5-8s in, and an 8s
// budget intermittently cut the poll short right before the rows arrived
// (handing back the intermediate recommend page as a 1-row listing).
const DOM_READY_POLL_MS = 500;
const DOM_READY_TIMEOUT_MS = 15_000;

const READ_DOM_JS = `(() => {
  const CITY_NAMES = ${JSON.stringify(CITY_NAMES)};
  ${extractCityFromText.toString()}
  ${extractSalaryFromText.toString()}
  ${sensors51ToAnchor.toString()}
  const title = (document.querySelector('h1')?.innerText || document.title || '').trim();
  // 本岗标题 / 薪资**定点**提取（实证 2026-11-04 猎聘 #1217）：猎聘把标题区块
  // .job-apply-container（含 .name-box 与 span.salary）放在 <main> 之外，root 命中
  // main 时 text 里只剩招聘者卡 + 职位介绍 + 右侧推荐位——本岗的「20-30k」整块缺失，
  // 而**推荐位里其他岗位**的 20-30k / 25-40k 反而进了 text，worker 极易张冠李戴。
  // 这里不赌容器，定点取一次，交由 normalizeJd 置顶成「本岗事实」前缀。
  // 注：本文件是模板字符串，注释里不能出现反引号或美元大括号。
  const pickText = (sels) => {
    for (const s of sels) {
      const el = document.querySelector(s);
      const v = el ? (el.innerText || '').trim() : '';
      if (v) return v;
    }
    return '';
  };
  const heading = pickText(['h1', '.name-box span.name', '[class*="name-box"] [class*="name"]']);
  let salary = pickText(['span.salary', '.name-box [class*="salary"]', '[class*="job-salary"]', '[class*="job-price"]']);
  // 前程无忧详情页（登录态）：薪资只挂在 .tHeader .jTitle strong，上面那组通用
  // 选择器（span.salary / -salary / -price）全不命中。只在本站兜底，不往通用列表里
  // 加 .tHeader 这类结构性选择器，免得撞到别站同名结构。
  if (!salary && /(^|\\.)51job\\.com$/i.test(location.hostname)) {
    salary = pickText(['.tHeader .jTitle strong']);
  }
  if (!salary) {
    const nb = document.querySelector('.name-box');
    if (nb) salary = extractSalaryFromText(nb.innerText || '');
  }
  // BOSS 详情横幅（含校招详情页）：城市是独立的 .text-city 节点，公司放在 .brand-name
  // （文本带「入职公司：」前缀）。innerText 会把两者粘成「入职公司：XX设计院郑州」，
  // 既没有「工作地点：」标签，也会把城市和「在校/应届」混进公司名，所以定点读取。
  const isZhipin = /(^|\\.)zhipin\\.com$/i.test(location.hostname);
  const company = isZhipin
    ? pickText(['.job-banner .brand-name', '.job-banner .company-name', '.job-banner .job-co-name', '.job-banner .company-info .name']).replace(/^入职公司[:：]/, '').trim()
    : '';
  const jobLocation = isZhipin
    ? pickText(['.job-banner .text-city', '.job-primary .text-city', '.job-banner .job-area', '.job-primary .job-area'])
    : '';
  // Prefer a semantic container, then a Chinese board's job-body class, then body.
  // 前程无忧详情页（2026-12-23）：「工作地址」与 .job-detail 是同级区块，都在 .lft-content 里；
  // 通用 root 会先命中只包住职位描述的 .job-detail，把工作地址整块漏掉。本站在详情页优先取 .lft-content。
  const is51 = /(^|\\.)51job\\.com$/i.test(location.hostname);
  const root =
    (is51 ? document.querySelector('.lft-content, .inner-wrapper') : null) ||
    document.querySelector('main, [role="main"], article, [class*="job-detail"], [class*="jobDetail"], [class*="job-intro"], [class*="job-intro-container"]') ||
    document.body;
  let text = '';
  if (root) {
    const c = root.cloneNode(true);
    c.querySelectorAll('script, style, nav, header, footer, noscript').forEach((el) => el.remove());
    text = c.innerText || '';
  }
  // 兜底：若 51job 的 root 没带上地址区块，把页面上的 .job-address 补进正文，避免再漏地点。
  if (is51 && !text.includes('工作地址')) {
    const addrEl = document.querySelector('.job-address');
    if (addrEl && addrEl.innerText) text = (text + '\\n\\n' + addrEl.innerText).trim();
  }
  // Boards with no semantic container dump the whole page in body.innerText —
  // we keep that rather than return nothing; the nav chrome is cheap for the
  // downstream model to ignore.
  if (!text || text.trim().length < 100) {
    const body = document.body.cloneNode(true);
    body.querySelectorAll('script, style, noscript').forEach((el) => el.remove());
    text = body.innerText || '';
  }
  const anchors = Array.from(document.querySelectorAll('a[href]'))
    .filter((el) => {
      if (el.closest('nav, header, footer')) return false;
      // 前程无忧：真实列表卡片没有职位锚点（见下方 .joblist-item 分支），页面上能
      // 命中的 jobs.51job.com 详情锚点全部来自「相关推荐 / 热门职位」等模块，label
      // 是「标题 薪资 公司 城市」糊成一串。51job 页面上把这些锚点整批丢掉，只信
      // 合成条目——不过滤会混进推荐位，还会与合成条目重复（实测 2026-12-15）。
      if (/(^|\.)51job\.com$/i.test(location.hostname) && /(^|\.)51job\.com$/i.test(el.hostname)) return false;
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      return el.getClientRects().length > 0;
    })
    .map((el) => ({ href: el.getAttribute('href') || '', label: (el.innerText || '').trim(), el }));
  // 方案1: BOSS/猎聘 的职位 anchor 没有结构化 city 字段（BOSS 卡片无 city 属性,
  // 猎聘 anchor 只有 label）, 导致 matchesBrowserCity 只能回退 title.includes(城市),
  // 而 BOSS 标题("项目经理")不含城市名 → 城市门控把所有真实职位全误杀。
  // 这里向上遍历卡片父链(≤4层)用 extractCityFromText 匹配已知城市名
  // (BOSS "郑州·金水区·经五路" / 猎聘 "【 郑州-金水区 】") 写入 anchor.city,
  // matchesBrowserCity 优先信任 job.city 字段 → 门控不再误杀。
  // 工单 03: 同一趟父链遍历顺带用 extractSalaryFromText 提取薪资原文写入
  // anchor.salary（卡片文本 title→company→salary 序，首个命中即薪资）——
  // 两个条件都凑齐或深度用尽才停，避免重复遍历。
  for (const a of anchors) {
    if (!a.label) continue;
    let el = a.el;
    let city = '';
    let salary = '';
    let depth = 0;
    while (el && el !== document.body && depth < 4 && !(city && salary)) {
      if (!city) city = extractCityFromText(el.innerText || '', CITY_NAMES);
      if (!salary) salary = extractSalaryFromText(el.innerText || '');
      el = el.parentElement;
      depth += 1;
    }
    a.city = city;
    a.salary = salary;
    delete a.el;
  }
  // 智联招聘 (zhaopin.com/jobs) 的职位卡片是 DIV.job-card 而非 <a href>，上面的
  // a[href] 抓不到任何职位（"结果很少"的根因）。真实数据在
  // window.__INITIAL_STATE__.positionList，每项含 positionUrl/name/workCity。
  // 合成 anchor（附 city/salary——薪资取结构化 salary60 展示串，兜底 salary）追加，
  // 让 zhListingAnchors 按 isZhJobDetailUrl 统一过滤。
  // 绝不读 positionCount（实测 =0，不可信）；positionList 才是真数据。
  let synth = [];
  try {
    const st = window.__INITIAL_STATE__;
    if (st && Array.isArray(st.positionList)) {
      synth = st.positionList
        .filter((p) => p && p.positionUrl)
        .map((p) => ({
          href: String(p.positionUrl),
          label: String(p.name || '').trim(),
          city: String(p.workCity || '').trim(),
          salary: String(p.salary60 || p.salary || '').trim(),
        }))
        .filter((a) => a.label && a.href);
    }
  } catch (e) { /* a state read must never sink the DOM read */ }
  // 前程无忧：职位卡片是 .joblist-item，卡内唯一的 <a> 是公司主页，职位字段只在
  // [sensorsdata] 埋点属性里。按所属卡片排除右侧推荐位（[class*="rightbox"]
  // .job-item）与页脚 SEO 区（.seo-tab-panel a.list-item）——那两处也挂着
  // jobs.51job.com 链接，不排除就会被当成职位混进 listing（ADR-0104 实测）。
  let job51 = [];
  try {
    job51 = Array.from(document.querySelectorAll('.joblist-item'))
      .filter((card) => !card.closest('[class*="rightbox"], .seo-tab-panel'))
      .map((card) => {
        const holder = card.matches('[sensorsdata]') ? card : card.querySelector('[sensorsdata]');
        return holder ? sensors51ToAnchor(holder.getAttribute('sensorsdata')) : null;
      })
      .filter(Boolean);
  } catch (e) { /* 埋点属性格式变化不能拖垮整页读取 */ }
  return JSON.stringify({ title: title || heading, heading, salary, company, location: jobLocation, text, anchors: anchors.concat(synth, job51), url: location.href });
})()`;

// ── bsk plumbing ─────────────────────────────────────────────────────────

/**
 * Run a command and ALWAYS settle within timeoutMs + a short flush grace.
 *
 * Why not util.promisify(execFile): its promise resolves on the child's
 * 'close' event — exit AND every inherited stdio handle closed. When `bsk`
 * waits on a daemon that isn't up, the daemon/bootstrap child holds the
 * stdout pipe; the timeout kill takes down the direct child but 'close'
 * never fires, so the await hangs forever — every timeoutMs below would be
 * decorative. (Found 2026-09-20: checkup worker #222 stalled 29 minutes
 * inside a nominally-15s `bsk session start`; the batch harness's 30-minute
 * cap killed it with zero artifacts.)
 *
 * A 'exit'+grace settle is NOT enough either: measured on Windows (Node
 * 22.x, .scratch probe 2026-09-20), the 'exit' event itself is DELAYED until
 * every inherited stdio pipe reaches EOF — libuv holds the process handle on
 * the stdio async loop — so a pipe-holding grandchild silences 'exit' too.
 * The bound here is the kill timer itself: at timeoutMs it kills the child
 * and settles STRAIGHT from the buffered output, never waiting for
 * exit/close. Buffered bytes resolve (a client whose answer arrived but
 * whose daemon keeps the pipe open must not read as a failure — callers
 * parse and fail loudly if the JSON isn't there); silence rejects as
 * timeout. The exit+grace path still delivers the full result of a FAST
 * child before the timer. Exported for tests/bsk-extract.test.mjs — the
 * pipe-hold regression is proven there with plain node, no `bsk` install.
 */
export function execWithHardTimeout(bin, args, timeoutMs, { graceMs = 250 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    let out = '';
    let errOut = '';
    let timedOut = false;
    let exitCode = null;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      // Output is already buffered; stop streaming so a grandchild that keeps
      // the inherited pipe open cannot pin our event loop (a long-lived
      // server — the batch route spawns these — would leak the handles).
      child.stdout?.destroy();
      child.stderr?.destroy();
      const stdout = String(out).trim();
      const stderr = String(errOut).trim();
      if (timedOut) {
        const e = new Error(`${bin} ${args.join(' ')} exceeded ${timeoutMs}ms and was killed`);
        e.code = 'timeout';
        reject(e);
      } else if (exitCode != null && exitCode !== 0) {
        const e = new Error(`${bin} ${args.join(' ')} failed with exit code ${exitCode}`);
        e.code = 'exit';
        e.exitCode = exitCode;
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
      } else {
        resolve({ stdout, stderr });
      }
    };
    const killer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      // Settle from buffered output NOW — on Windows exit/close may never
      // surface while a grandchild holds the pipes. Bytes in hand count as
      // an answer; pure silence is the honest timeout.
      if (!out.trim()) timedOut = true;
      settle();
    }, timeoutMs);
    child.stdout?.on('data', (d) => {
      out += d;
    });
    child.stderr?.on('data', (d) => {
      errOut += d;
    });
    child.on('error', (err) => {
      // spawn-level failure (ENOENT, EINVAL...) — no exit/close will follow.
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      reject(err);
    });
    child.on('exit', (code) => {
      exitCode = code ?? 1;
      // Flush grace for bytes already in flight. A pipe held by a grandchild
      // can DELAY this event itself — the killer above bounds the wait even
      // when it never arrives.
      const t = setTimeout(settle, graceMs);
      if (typeof t.unref === 'function') t.unref();
    });
    child.on('close', (code) => {
      if (code != null) exitCode = code;
      settle();
    });
  });
}

/** Run a bsk subcommand. Rejects on non-zero exit / timeout with a joined message. */
async function runBsk(args, timeoutMs = DEFAULT_TIMEOUT_MS) {
  try {
    const { stdout, stderr } = await execWithHardTimeout('bsk', args, timeoutMs);
    return { stdout, stderr };
  } catch (err) {
    if (err.code === 'timeout') {
      const e = new Error(`bsk ${args.join(' ')} exceeded ${timeoutMs}ms and was killed — daemon or browser-skill connection likely stalled`);
      e.code = 'bsk_timeout';
      throw e;
    }
    const detail = [err.stderr, err.stdout]
      .filter(Boolean)
      .map((s) => String(s).trim())
      .join(' | ')
      .slice(0, 500);
    const code = err.code === 'ENOENT' ? 'bsk_missing' : 'bsk_command_failed';
    const msg =
      err.code === 'ENOENT'
        ? 'bsk CLI not found on PATH (install browser-skill, or check `bsk status`)'
        : `bsk ${args.join(' ')} failed: ${detail || err.message}`;
    const e = new Error(msg);
    e.code = code;
    // 保留底层失败类型（'exit' = bsk 正常退出但退出码非零，其余是 spawn 层
    // 错误如 EINVAL/ENOENT）。协议拒绝与「进程根本没起来」在这里必须能分开：
    // 前者可以重新 sync 再读，后者重试也只会重复同一个环境故障。
    e.spawnCode = err.code ?? '';
    throw e;
  }
}

/** Parse the 4-letter session token out of `bsk session start` output. */
export function parseSessionId(output) {
  if (!output) return '';
  try {
    const j = JSON.parse(output);
    const id = j?.session_id ?? j?.sessionId ?? j?.id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  } catch {
    // not JSON — fall through to the bare-token form
  }
  const m = String(output).match(/\b([A-Za-z]{4})\b/);
  return m ? m[1] : '';
}

// ── extraction ───────────────────────────────────────────────────────────

/**
 * Fetch one job page through the user's logged-in browser.
 * Throws Error with `code` for every failure (callers fall back or report).
 *
 * @param {{ url: string, mode?: 'jd'|'listing', max?: number, maxChars?: number,
 *          allowNonZh?: boolean }} opts
 */
export async function extractWithBsk({ url, mode = 'jd', max = 200, maxChars = 12000, allowNonZh = false }) {
  const guard = rejectPrivateOrInvalid(url);
  if (guard) {
    const e = new Error(guard.reason);
    e.code = guard.code;
    throw e;
  }
  if (!allowNonZh && !isZhJobHost(url)) {
    const e = new Error(`bsk extractor is wired for the Chinese boards (zhipin/liepin/zhaopin/51job); got ${hostOf(url)}`);
    e.code = 'not_zh_job';
    throw e;
  }

  // Fail fast when the daemon is not up. A dead daemon is an environment
  // state no amount of retrying inside the worker's budget fixes — name it
  // within seconds so the caller marks the dimension 「未获取到」 and moves on
  // (2026-09-20 #222 burned the whole 30-minute cap on exactly this). Best
  // effort on purpose: if a future `bsk status` starts answering green while
  // the daemon is down, execWithHardTimeout still bounds every call after it.
  try {
    await runBsk(['status'], DAEMON_PROBE_TIMEOUT_MS);
  } catch (err) {
    if (err.code === 'bsk_missing') throw err;
    const e = new Error('bsk daemon not reachable — start browser-skill (`bsk status`) and re-run; do not retry blindly');
    e.code = 'bsk_daemon_offline';
    throw e;
  }

  // 猎聘 / 前程无忧的详情抽取加拟人预热与停留：先落站内搜索页再进详情，详情页
  // 导航后等页面渲染完再读，URL 顺带剥掉跟踪参数，降低触发账号风控 / 滑块验证的概率。
  // 其余站点（zhipin/zhaopin 与 listing 模式）保持原有节奏不变。
  const platform = boardOfZhHost(url);
  const profile = mode === 'jd' ? getZhAntibotProfile(url) : null;
  const targetUrl = profile ? canonicalZhJobUrl(url) : url;
  const readOpts = profile
    ? { pollIntervalMs: profile.pollIntervalMs, maxReads: profile.maxReads }
    : undefined;

  let sessionId = '';
  try {
    const started = await runBsk(['session', 'start', '--json'], 15_000);
    sessionId = parseSessionId(started.stdout);
    if (!sessionId) {
      const e = new Error(`could not parse a session id from: ${started.stdout || '(empty output)'}`);
      e.code = 'session_failed';
      throw e;
    }

    if (profile && profile.warmupUrl) {
      await runBsk(['navigate', profile.warmupUrl, '--session', sessionId, '--wait-until', 'domcontentloaded'], NAVIGATE_TIMEOUT_MS);
      await sleep(pickZhWarmupDwellMs(platform));
      await navigateViaBsk(sessionId, targetUrl);
      await sleep(pickZhSettleMs(platform));
    } else {
      await runBsk(['navigate', targetUrl, '--session', sessionId, '--wait-until', 'domcontentloaded'], NAVIGATE_TIMEOUT_MS);
    }

    const raw = await readDomReadyViaBsk(sessionId, mode, targetUrl, readOpts);

    // A captcha/login wall surfaced instead of the job body: hand the page to
    // the user for a manual solve, then re-read. At most one help round.
    // zhRiskControlReason 兜住正文超过 400 字的猎聘账号风控页（「账号行为异常」）。
    if (mode === 'jd' && (looksLikeCaptchaWall(raw) || zhRiskControlReason(targetUrl, raw))) {
      // request-help is a shared-tab action in the cooperate protocol too. Best
      // effort: when the sync is unavailable (old bsk) or yields no context (a
      // human already holds the tab) the plain call is still the right move —
      // asking for help must never be blocked by its own authorization step.
      const sync = await syncActionContext(sessionId);
      const helpArgs = [
        'request-help',
        '--session', sessionId,
        '--title', '需要人工过验证',
        '--prompt', '站点弹出了验证码或登录墙。请完成验证（如滑动滑块/点击验证按钮），完成后点击页面上的 Done。我会自动继续抓取职位内容。',
        '--timeout', `${Math.round(CAPTCHA_HELP_TIMEOUT_MS / 1000)}s`,
      ];
      if (sync.contextId) helpArgs.push('--context', sync.contextId);
      if (sync.observationId) helpArgs.push('--observation', sync.observationId);
      await runBsk(helpArgs, CAPTCHA_HELP_TIMEOUT_MS + 20_000);
      const rawAfter = await readDomReadyViaBsk(sessionId, mode, targetUrl, readOpts);
      return mode === 'listing'
        ? listingWithCities(rawAfter, rawAfter.url || targetUrl, max)
        : normalizeJd(rawAfter, rawAfter.url || targetUrl, maxChars);
    }

    return mode === 'listing'
      ? listingWithCities(raw, raw.url || targetUrl, max)
      : normalizeJd(raw, raw.url || targetUrl, maxChars);
  } finally {
    if (sessionId) {
      try {
        await runBsk(['session', 'stop', sessionId], 10_000);
      } catch {
        // the session auto-expires after idle; never mask the real result
      }
    }
  }
}

/**
 * 组装 `bsk navigate` 参数。同一会话内第二次及以后的导航属于共享标签页动作：
 * bsk 0.4.1+ 要求带 cooperate sync 返回的 `--context` 与 `--observation`，否则
 * 直接拒绝（"this action needs an explicit current observation"）——这正是
 * 批量读 JD 只有第一条成功、其余全失败的原因。Pure — 导出供测试。
 * @param {{ sessionId: string, url: string, contextId?: string, observationId?: string }} opts
 */
export function buildNavigateArgs({ sessionId, url, contextId = '', observationId = '' } = {}) {
  const args = ['navigate', url, '--session', sessionId, '--wait-until', 'domcontentloaded'];
  if (contextId) args.push('--context', contextId);
  if (observationId) args.push('--observation', observationId);
  return args;
}

/**
 * 导航到一个 URL。每次导航前先 cooperate sync 拿一次性凭据（旧版 bsk 不支持
 * cooperate 时 syncActionContext 返回 supported:false，退回裸参数），撞上观察
 * 窗口失效（协议拒绝）就重新 sync 再试，最多 COOPERATE_RETRIES 次。
 */
async function navigateViaBsk(sessionId, url) {
  for (let attempt = 1; ; attempt++) {
    const sync = await syncActionContext(sessionId);
    const args = buildNavigateArgs({
      sessionId,
      url,
      contextId: sync.contextId,
      observationId: sync.observationId,
    });
    try {
      await runBsk(args, NAVIGATE_TIMEOUT_MS);
      return;
    } catch (err) {
      if (attempt < COOPERATE_RETRIES && (isObservationRefusal(err) || isRetryableEvaluateFailure(err))) continue;
      throw err;
    }
  }
}

/**
 * 批量读取职位详情（职责模糊匹配用）：同一个 bsk 会话内依次导航每个 URL 读 JD，
 * 每读完一条立即回调 onResult（成功返回 normalizeJd 的 { url, title, text }；
 * 失败返回 { url, error, code }）。单条失败不中断整批；遇到验证码/登录墙不做
 * request-help（批量场景下交给调用方把该平台未读岗位标为「未匹配」）。
 *
 * 反爬节流：猎聘 / 前程无忧按站点档位做「站内预热 + 详情停留 + 相邻请求随机间隔」，
 * 详情 URL 先去跟踪参数；任一站点一旦命中验证墙/账号风控，立即进入冷却并在同一批
 * 里跳过该站后续 URL（仍按顺序回调结果，避免越重试越难恢复）。cautious=true 时用
 * 更慢的保守间隔（批量存活核查用）；其余站点节奏不变。
 * @param {{ urls: string[], maxChars?: number, onResult?: (r: object) => void, cautious?: boolean }} opts
 */
export async function extractJdBatchWithBsk({ urls, maxChars = 12000, onResult, cautious = false }) {
  const list = (Array.isArray(urls) ? urls : []).map((u) => String(u ?? '').trim()).filter(Boolean);
  if (list.length === 0) return;
  try {
    await runBsk(['status'], DAEMON_PROBE_TIMEOUT_MS);
  } catch (err) {
    if (err.code === 'bsk_missing') throw err;
    const e = new Error('bsk daemon not reachable — start browser-skill (`bsk status`) and re-run; do not retry blindly');
    e.code = 'bsk_daemon_offline';
    throw e;
  }

  let sessionId = '';
  const warmedPlatforms = new Set();
  const lastNavAt = new Map();
  const blockedUntil = new Map();
  try {
    const started = await runBsk(['session', 'start', '--json'], 15_000);
    sessionId = parseSessionId(started.stdout);
    if (!sessionId) {
      const e = new Error(`could not parse a session id from: ${started.stdout || '(empty output)'}`);
      e.code = 'session_failed';
      throw e;
    }
    for (const rawUrl of list) {
      let result;
      // 保持名为 url 的局部变量：导航仍走 navigateViaBsk(sessionId, url)（源码守卫锁定）。
      let url = rawUrl;
      try {
        const guard = rejectPrivateOrInvalid(url);
        if (guard) {
          const e = new Error(guard.reason);
          e.code = guard.code;
          throw e;
        }
        if (!isZhJobHost(url)) {
          const e = new Error(`bsk extractor is wired for the Chinese boards (zhipin/liepin/zhaopin/51job); got ${hostOf(url)}`);
          e.code = 'not_zh_job';
          throw e;
        }
        const platform = boardOfZhHost(url);
        const profile = getZhAntibotProfile(url);
        if (profile) {
          url = canonicalZhJobUrl(url);
          if (Date.now() < (blockedUntil.get(platform) || 0)) {
            result = {
              url,
              error: `${profile.label}已触发风控，冷却期内跳过该站后续请求以免加重验证`,
              code: 'captcha_wall',
              skippedByCooldown: true,
            };
            if (typeof onResult === 'function') onResult(result);
            continue;
          }
          if (!warmedPlatforms.has(platform)) {
            await navigateViaBsk(sessionId, profile.warmupUrl);
            warmedPlatforms.add(platform);
            lastNavAt.set(platform, Date.now());
            await sleep(pickZhWarmupDwellMs(platform));
          } else {
            const gap = pickZhGapMs(platform, { cautious });
            const wait = gap - (Date.now() - (lastNavAt.get(platform) || 0));
            if (wait > 0) await sleep(wait);
          }
          await navigateViaBsk(sessionId, url);
          lastNavAt.set(platform, Date.now());
          await sleep(pickZhSettleMs(platform));
          const raw = await readDomReadyViaBsk(sessionId, 'jd', url, {
            pollIntervalMs: profile.pollIntervalMs,
            maxReads: profile.maxReads,
          });
          const wallReason = looksLikeCaptchaWall(raw) ? 'captcha_or_login_wall' : zhRiskControlReason(url, raw);
          if (wallReason) {
            blockedUntil.set(platform, Date.now() + profile.riskCooldownMs);
            result = {
              url,
              error: `${profile.label}弹出验证/风控（${wallReason}），需人工完成验证后再查`,
              code: 'captcha_wall',
              wall: wallReason,
            };
          } else {
            result = normalizeJd(raw, raw.url || url, maxChars);
          }
        } else {
          await navigateViaBsk(sessionId, url);
          const raw = await readDomReadyViaBsk(sessionId, 'jd', url);
          result = looksLikeCaptchaWall(raw)
            ? { url, error: '需要人工过验证', code: 'captcha_wall' }
            : normalizeJd(raw, raw.url || url, maxChars);
        }
      } catch (err) {
        result = { url, error: (err && err.message) || String(err), code: (err && err.code) || 'bsk_extract_error' };
      }
      if (typeof onResult === 'function') onResult(result);
    }
  } finally {
    if (sessionId) {
      try {
        await runBsk(['session', 'stop', sessionId], 10_000);
      } catch {
        // the session auto-expires after idle; never mask the real result
      }
    }
  }
}

/**
 * Parse `bsk cooperate sync --json` into the one-shot credentials a shared-tab
 * action needs.
 *
 * Two facts this must get right, both learned the hard way (2026-11-02):
 *   • bsk prefixes its JSON with a UTF-8 BOM, which `JSON.parse` rejects. An
 *     unstripped BOM made EVERY sync look unsupported, so the caller silently
 *     fell back to a bare `evaluate` — harmless while the old policy tolerated
 *     it, fatal once bsk 0.4.1 (protocol 1.8) enforced strict observations.
 *   • 0.4.1 hands the authorization out as TWO ids: `context_id` plus the
 *     `observation_id` of the read the caller is authorizing. `evaluate` needs
 *     both (`--context` AND `--observation`); context alone is refused with
 *     "this action needs an explicit current observation".
 *
 * Pure — exported for tests.
 *
 * @param {string} stdout raw `cooperate sync --json` output
 * @returns {{ supported: boolean, contextId: string, observationId: string }}
 */
export function parseSyncOutput(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? '').replace(/^\uFEFF/, ''));
    const ctx = parsed?.context_id;
    const obs = [parsed?.observation_id, parsed?.observation?.observation_id].find(
      (v) => typeof v === 'string' && v.trim(),
    );
    return {
      supported: true,
      contextId: typeof ctx === 'string' ? ctx.trim() : '',
      observationId: typeof obs === 'string' ? obs.trim() : '',
    };
  } catch {
    return { supported: false, contextId: '', observationId: '' };
  }
}

/**
 * Ask the daemon to authorize the NEXT shared-tab action.
 *
 * bsk 0.4 (protocol 1.7) introduced the cooperate protocol: every action that
 * touches the borrowed tab — `evaluate`, `request-help` — is REFUSED with
 * "shared page control or observation changed … this action requires the
 * context returned by the latest cooperate sync". Navigation and session
 * lifecycle are not affected. The contract is one-shot — "each context
 * authorizes one action; sync after it" — so this must run immediately before
 * EVERY action, never once per session.
 *
 * Best effort on purpose, as a discriminated result rather than a throw:
 *   • `supported: false` — the command failed. Older bsk (0.2.x, protocol 1.1)
 *     has no `cooperate` subcommand at all and the plain call still works
 *     there, so the caller must fall back to the legacy argument list instead
 *     of failing the read.
 *   • `supported: true, contextId: ''` — a successful sync with NO context.
 *     That means a HUMAN is holding the tab (`request-help` overlay, or they
 *     grabbed it): nothing is authorized, and firing anyway would fail. The
 *     caller retries rather than guessing.
 *
 * @param {string} sessionId
 * @returns {Promise<{ supported: boolean, contextId: string, observationId: string }>}
 */
async function syncActionContext(sessionId) {
  try {
    const { stdout } = await runBsk(
      ['cooperate', 'sync', '--session', sessionId, '--json', '--settle'],
      COOPERATE_SYNC_TIMEOUT_MS,
    );
    return parseSyncOutput(stdout);
  } catch (err) {
    // A vanished CLI is terminal — degrading to the legacy call would only
    // replace the honest `bsk_missing` with a confusing `bsk_command_failed`.
    if (err?.code === 'bsk_missing') throw err;
    return { supported: false, contextId: '', observationId: '' };
  }
}

/**
 * Did this failure come from the cooperate guard rather than from the page?
 * The guard fires when the tab moved between `cooperate sync` and the action
 * dispatch — on a board whose SPA is still landing rows, that is the NORMAL
 * first read right after `navigate`, not a broken page: re-syncing and firing
 * again succeeds. bsk words it two ways depending on where it trips, so match
 * both. Pure — exported for tests.
 */
export function isObservationRefusal(err) {
  const m = String(err?.message ?? '');
  return (
    m.includes('shared page control or observation changed') ||
    m.includes('The observed page or control state changed') ||
    // bsk 0.4.1 (protocol 1.8) strict policy: the sync succeeded but the action
    // did not name the observation it acts on. Same recovery as the two above
    // (re-sync, re-fire) — and without this match the refusal skipped the
    // retry loop entirely and surfaced as a terminal `bsk_command_failed`.
    m.includes('this action needs an explicit current observation') ||
    // bsk 0.5.0 (protocol 1.9) words the same condition differently: the frame
    // changed under the borrowed tab. Matching it here keeps the error message
    // honest ("page kept changing"); the retry gate below no longer depends on
    // any of these strings.
    m.includes('the control context no longer belongs to the current document or control state')
  );
}

/**
 * 这次 DOM 读取失败能不能靠「重新 cooperate sync 再读一次」恢复。
 *
 * bsk 0.4/0.5 把「观察窗口已失效」表达为 evaluate 非零退出（spawnCode `exit`），
 * 但措辞随版本变——0.4.x 三种说法，0.5.0 又新增 "the control context no longer
 * belongs to the current document or control state"。按文案白名单做重试 gate
 * 会漏掉新措辞，把一次本可恢复的首读当成终态失败（2026-11-20 猎聘 JD 抽取即
 * 此：首读撞上页面帧变化 → 文案未匹配 → 直接 bsk_command_failed，任务空跑）。
 *
 * evaluate 是只读 DOM 读取，重复执行没有副作用，所以这里按失败类别判定而非
 * 文案：只排除环境级不可恢复项（daemon 离线 / CLI 缺失 / 超时 / 进程未起来），
 * bsk 自身非零退出的一律允许重新 sync 再读。文案 continue 只服务错误消息。
 *
 * Pure — exported for tests.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryableEvaluateFailure(err) {
  const code = String(err?.code ?? '');
  if (!code) return false;
  if (code === 'bsk_missing' || code === 'bsk_timeout' || code === 'bsk_daemon_offline') return false;
  if (code !== 'bsk_command_failed') return false;
  return err?.spawnCode === 'exit';
}

/**
 * 组装 `bsk evaluate` 参数。末尾必须带 `--full`：bsk 默认把 stdout 截断在
 * 24 KiB，BOSS/猎聘详情页的 DOM JSON 远超上限，截断后 JSON.parse 失败，
 * 整页补抓会报「bsk evaluate returned non-JSON」。Pure — 导出供测试。
 * @param {{ sessionId: string, contextId?: string, observationId?: string }} opts
 */
export function buildEvaluateArgs({ sessionId, contextId = '', observationId = '' } = {}) {
  const args = ['evaluate', READ_DOM_JS, '--session', sessionId];
  if (contextId) args.push('--context', contextId);
  if (observationId) args.push('--observation', observationId);
  args.push('--full');
  return args;
}

/** readDomViaBsk: run the DOM reader in the page via bsk evaluate. */
async function readDomViaBsk(sessionId) {
  for (let attempt = 1; ; attempt++) {
    const sync = await syncActionContext(sessionId);
    // No context while the protocol is supported ⇒ a human holds the tab. Same
    // signal as an empty stdout below: let the poller wait and re-sync.
    if (sync.supported && !sync.contextId) return null;
    // 0.4.1 (protocol 1.8) strict policy: context alone is refused — the read
    // must name the observation it is authorizing, or evaluate never runs.
    const args = buildEvaluateArgs({
      sessionId,
      contextId: sync.contextId,
      observationId: sync.observationId,
    });
    let stdout;
    try {
      ({ stdout } = await runBsk(args, 20_000));
    } catch (err) {
      if (attempt < COOPERATE_RETRIES && isRetryableEvaluateFailure(err)) continue;
      if (isRetryableEvaluateFailure(err)) {
        const e = new Error(
          `bsk refused the DOM read ${attempt}× — the page kept changing between cooperate sync and evaluate (a churning SPA or an anti-bot loop): ${err.message}`,
        );
        e.code = 'extract_failed';
        throw e;
      }
      throw err;
    }
    const s = String(stdout ?? '');
    // bsk evaluate occasionally returns an EMPTY stdout for a multi-line script
    // (a daemon/page hiccup, observed on liepin) even though the page is fine —
    // that is transient, so signal the poller to retry rather than fail the read.
    if (!s.trim()) return null;
    try {
      return JSON.parse(s);
    } catch {
      const e = new Error(`bsk evaluate returned non-JSON: ${s.slice(0, 200)}`);
      e.code = 'extract_failed';
      throw e;
    }
  }
}

/**
 * SPA boards (zhipin search, liepin search) render their rows asynchronously:
 * domcontentloaded can fire on a near-empty body, and the rows appear a moment
 * later. A single immediate read yields the static nav chrome only — enough to
 * count as "content" but not enough for a listing. Poll until the JOB anchor
 * count stabilizes across two consecutive reads.
 *
 * TWO corrections over the naive "any anchors" rule:
 *   • The stability signal is the count of anchors that PASS the zh job-detail
 *     filter, never the raw anchor count — a board's nav chrome (猎聘: 首页 /
 *     职位 / 校园 / 海归 / 简历优化; BOSS: APP / 消息) is present from the very
 *     first read, so "stable raw anchors" fires before the dynamic rows land
 *     and returns an empty listing. (It also fires on an intermediate
 *     recommend/home page that holds 0-1 job-looking links — BUSINESS直聘's
 *     search results replace that page a moment later.)
 *   • A genuinely empty result page stays at 0 job anchors the whole window;
 *     it costs the full budget and returns the last read (0 jobs), which is
 *     the right trade against shipping a prematurely-empty hunt.
 *
 * KNOWN LIMITATION (anti-bot, 2026-09): after many rapid bsk-driven requests,
 * zhipin and liepin pages enter an anti-bot loop — zhipin's SPA keeps cycling
 * readyState between 'loading' and 'complete' (the DOM clears and the job rows
 * reappear, so jobAnchors oscillates 21→0→21 and the stability rule below
 * never fires), and liepin navigates to an interstitial page or about:blank.
 * Both yield the last read (often 0 jobs). The reload-on-zero retry in
 * readDomReadyViaBsk absorbs the COMMON case (rows land late on a cold
 * first-nav) by re-navigating once; the most stubborn anti-bot case (rows stay
 * empty across a reload) still returns 0 — a fully human navigation strategy
 * (request-help/SURFACE_UNCLEAR) is the remaining escape hatch.
 *
 * @param {string} sessionId
 * @param {'jd'|'listing'} mode
 * @param {string} [targetUrl] the URL already navigated to; used to RE-load
 *   once when a listing poll ends at zero job anchors (below).
 * @returns {Promise<object>}
 */

/** Pure decision rule: should a listing poll trigger one re-navigation retry?
 *  A listing that ends a warm-up window at zero job anchors is most often a
 *  stale/anti-bot SPA (see KNOWN LIMITATION below), not a real empty result —
 *  but only while retries remain and only for listing mode. Exported so the
 *  reload-on-zero behavior can be locked by a unit test at a real seam. */
export function shouldReloadListing({ mode, jobAnchors, attempt, maxAttempts }) {
  return mode === 'listing' && jobAnchors === 0 && attempt < (maxAttempts ?? 2) - 1;
}

async function readDomReadyViaBsk(sessionId, mode, targetUrl, readOpts = {}) {
  // Single-source hunts surface this SPA staleness as "no results"; multi-source
  // hunts hide it because another board reliably fills the list. Reloading the
  // same URL once forces the SPA to re-request its list — cheap and observably
  // recovers the rows. At most one re-navigation so a genuinely empty query
  // never loops forever.
  const attempts = 2;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const raw = await pollReadableDom(sessionId, mode, readOpts);
    const lUrl = typeof raw?.url === 'string' ? raw.url : '';
    const jobAnchors = mode === 'listing' ? zhListingAnchors(raw?.anchors ?? [], lUrl).length : -1;
    const staleFirstLoad = Boolean(targetUrl) && shouldReloadListing({ mode, jobAnchors, attempt, maxAttempts: attempts });
    if (staleFirstLoad) {
      // Let the anti-bot page breathe, then hand the SPA a fresh load.
      await new Promise((r) => setTimeout(r, 1_200));
      await navigateViaBsk(sessionId, targetUrl);
      continue;
    }
    return raw;
  }
  // Unreachable (a return always fires on the last attempt); keep TS/JS honest.
  throw new Error('unreachable: listing re-navigation loop exhausted');
}

/**
 * Run the DOM reader against the page, polling until the content criterion for
 * the given mode is met or the budget is spent.
 *   • jd       → break on the first read with non-empty text (a job body);
 *   • listing  → break when the dynamic job-anchor set is stable AND non-zero
 *                (the rows landed); otherwise spend the whole window and return
 *                the LAST read (some rows / the empty skeleton — the caller
 *                decides via jobAnchors whether a reload retry is worth it).
 * A window in which every read is empty/non-JSON throws `extract_failed`.
 * @param {string} sessionId
 * @param {'jd'|'listing'} mode
 * @param {{ pollIntervalMs?: number, maxReads?: number }} [readOpts] 可选的轮询节奏
 *   （猎聘/前程无忧走更慢的间隔与更少的读取次数，降低页面读取痕迹）
 * @returns {Promise<object>}
 */
async function pollReadableDom(sessionId, mode, { pollIntervalMs = DOM_READY_POLL_MS, maxReads = Infinity } = {}) {
  const deadline = Date.now() + DOM_READY_TIMEOUT_MS;
  let raw = null;
  let prev = -1;
  let lastRetryable = null;
  let reads = 0;
  while (Date.now() <= deadline && reads < maxReads) {
    reads += 1;
    let next;
    try {
      next = await readDomViaBsk(sessionId);
    } catch (e) {
      // Non-JSON evaluate output can also be transient (same daemon hiccup):
      // retry within the window instead of failing the whole extraction.
      if (e.code === 'extract_failed') {
        lastRetryable = e;
        await sleep(pollIntervalMs);
        continue;
      }
      throw e;
    }
    // Empty evaluate output (readDomViaBsk returned null) → retry within window.
    if (!next) {
      await sleep(pollIntervalMs);
      continue;
    }
    raw = next;
    if (mode === 'listing') {
      const url = typeof next?.url === 'string' ? next.url : '';
      const jobAnchors = zhListingAnchors(next?.anchors ?? [], url).length;
      // Stable AND non-zero ⇒ the dynamic row set has landed.
      if (jobAnchors > 0 && jobAnchors === prev) break;
      prev = jobAnchors;
    } else if (String(next?.text ?? '').trim().length > 0) {
      break; // a jd has text; done on first non-empty read
    }
    await sleep(pollIntervalMs);
  }
  // The whole window produced no readable DOM (every attempt empty/non-JSON):
  // surface the failure explicitly rather than hand a null up to callers
  // that would crash on `raw.url`.
  if (!raw) {
    const e = new Error(
      `bsk evaluate never returned a readable DOM (every attempt was empty, non-JSON or refused)${
        lastRetryable ? ` — last: ${lastRetryable.message}` : ''
      }`,
    );
    e.code = 'extract_failed';
    throw e;
  }
  return raw;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '(unparseable)';
  }
}

/**
 * Keep only anchors that resolve to a zh job-detail page. Listing pages carry
 * plenty of plausible-looking nav/footer/company links (APP, 消息, 张三,
 * company pages); without this filter they'd dominate the listing output.
 * Pure — exported for tests. Relative hrefs resolve against `baseUrl`.
 * @param {Array<{ href?: string, label?: string }>} anchors
 * @param {string} baseUrl
 * @returns {Array<{ href: string, label?: string }>}
 */
export function zhListingAnchors(anchors, baseUrl) {
  return (Array.isArray(anchors) ? anchors : []).filter((a) => {
    try {
      const href = new URL(String(a?.href ?? ''), baseUrl).href;
      return isZhJobDetailUrl(href);
    } catch {
      return false;
    }
  });
}

/**
 * Shape a listing result and carry each job's explicit city (智联 positionList
 * `workCity`) and salary text (工单 03) onto its `{ title, url }` entry.
 * normalizeListing is shared with the Playwright path and intentionally drops
 * unknown anchor fields, so city/salary are re-attached here by resolved URL —
 * bsk-extract is the only caller whose anchors may carry them. Jobs without a
 * city/salary keep none (their platform relies on the search URL's own city
 * parameter; the browser-scan post-gate falls back to the title). Pure —
 * exported for tests.
 * @param {{ anchors?: Array<{ href?: string, label?: string, city?: string, salary?: string }>, url?: string }} raw
 * @param {string} baseUrl
 * @param {number} [max]
 * @returns {{ url: string, jobs: Array<{ title: string, url: string, city?: string, salary?: string }> }}
 */
export function listingWithCities(raw, baseUrl, max = 200) {
  const base = String(raw?.url || baseUrl || '');
  const listing = normalizeListing(zhListingAnchors(raw?.anchors, base), base, max);
  const cityByHref = new Map();
  const salaryByHref = new Map();
  for (const a of Array.isArray(raw?.anchors) ? raw.anchors : []) {
    let resolved = '';
    try {
      resolved = new URL(String(a.href ?? ''), base).href;
    } catch {
      continue; /* unparseable href — nothing to attach */
    }
    const c = String(a?.city ?? '').trim();
    if (c) cityByHref.set(resolved, c);
    const s = String(a?.salary ?? '').trim();
    if (s) salaryByHref.set(resolved, s);
  }
  if (cityByHref.size > 0 || salaryByHref.size > 0) {
    for (const j of listing.jobs) {
      const c = cityByHref.get(j.url);
      if (c) j.city = c;
      const s = salaryByHref.get(j.url);
      if (s) j.salary = s;
    }
  }
  return listing;
}

// ── CLI ──────────────────────────────────────────────────────────────────

const USAGE = `Usage:
  node bsk-extract.mjs <url> [--mode jd|listing] [--max N] [--max-chars N]
  node bsk-extract.mjs --mode jd-batch [--max-chars N] [--cautious] < urls.txt

  --mode jd|listing  jd (default) returns { url, title, text }; listing returns { url, jobs }
  --mode jd-batch    read JD-detail URLs from stdin (one per line), emit one JSON line each
  --max N            listing: maximum postings to return (default 200)
  --max-chars N      jd: text cap (default 12000)
  --cautious         jd-batch: slower liepin/51job pacing (25-50s / 15-30s gaps), for
                     batch liveness checks where risk-control walls must be avoided
  --help, -h         Show this help

Requires the bsk CLI + browser-skill extension connected (\`bsk status\`).`;

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  let url;
  let mode = 'jd';
  let max = 200;
  let maxChars = 12000;
  let cautious = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--mode') mode = args[++i];
    else if (tok === '--max' && args[i + 1] !== undefined) max = Number(args[++i]);
    else if (tok === '--max-chars' && args[i + 1] !== undefined) maxChars = Number(args[++i]);
    else if (tok === '--cautious') cautious = true;
    else if (typeof tok === 'string' && !tok.startsWith('-') && url === undefined) url = tok;
  }
  if (mode !== 'jd' && mode !== 'listing' && mode !== 'jd-batch') {
    console.error(JSON.stringify({ error: `unknown mode "${mode}" (expected jd|listing|jd-batch)`, code: 'bad_mode' }));
    process.exit(1);
  }
  if (mode === 'jd-batch') {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => {
      const urls = chunks
        .join('')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      extractJdBatchWithBsk({
        urls,
        maxChars,
        cautious,
        onResult: (result) => {
          process.stdout.write(`${JSON.stringify(result)}\n`);
        },
      }).catch((err) => {
        console.error(JSON.stringify({ error: err.message, code: err.code || 'bsk_extract_error' }));
        process.exitCode = 1;
      });
    });
    return;
  }
  if (!url) {
    console.error(JSON.stringify({ error: `usage: ${USAGE.split('\n')[1].trim()}`, code: 'no_url' }));
    process.exit(1);
  }

  extractWithBsk({ url, mode, max, maxChars })
    .then((result) => {
      process.stdout.write(JSON.stringify(result));
    })
    .catch((err) => {
      console.error(JSON.stringify({ error: err.message, code: err.code || 'bsk_extract_error' }));
      process.exitCode = 1;
    });
}

// Only run main() when invoked directly, not when imported by tests/callers.
// try/catch: realpathSync throws on non-path argv[1] (e.g. a file:/// URL passed via
// `node -e` when this module is imported by a test) -- treat any throw as "not main".
let isMainEntry = false;
try {
  isMainEntry = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
} catch { isMainEntry = false; }
if (isMainEntry) {
  main();
}