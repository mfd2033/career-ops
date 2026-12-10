// tests/boss-detail-jd-fallback.test.mjs
// 锁定症状：BOSS 列表卡点「评估」弹「详情页没返回职位描述（可能需要验证）」。
//
// 根因（2026-12-10 在真实浏览器复现）：站内 fetch 连续抓详情页约 5 次后，BOSS 风控
// 把响应 302 到 /web/passport/zp/security.html（标题「请稍候 - BOSS直聘」，正文只有
// 加载骨架）。fetch 不执行该页的挑战脚本，所以 h1 与 .job-sec-text 都取不到，解析
// 结果长度 < 80，走到原报错。同一个 URL 用真实导航（隐藏 iframe）打开则风控自动求解
// 并跳回详情页，.job-sec-text 可读。
//
//   S1: 风控页响应必须被判成拦截，正常详情页响应不得误判
//   S2: 拦截页解析出的 JD 长度 < 80（复现原症状，防止有人把拦截页当正常页）
//   S3: fetchCardJd 命中拦截页时改走 iframe 导航并返回 iframe 里的 JD
//   S4: iframe 一直拿不到描述时按原文案报错并移除 iframe（不留 DOM 残渣）
//
// Auto-discovered by test-all.mjs；用 pass/fail 上报，不自行 exit。

import { pass, fail } from './helpers.mjs';

// ── 站点环境桩：site-boss.js 的 node 分支不读 window，但要能驱动 DOM 桩 ─────
const SECURITY_URL =
  'https://www.zhipin.com/web/passport/zp/security.html?seed=x&name=af570efa&callbackUrl=%2Fjob_detail%2F1.html';

const CHALLENGE_HTML =
  '<!doctype html><html><head><title>请稍候 - BOSS直聘</title></head><body>BOSS正在加载中...</body></html>';

const DETAIL_HTML =
  '<!doctype html><html><head><title>「产品经理招聘」_某公司招聘-BOSS直聘</title></head>' +
  '<body><h1>产品经理</h1><span class="salary">9-14K</span>' +
  '<div class="job-sec-text">' +
  '岗位职责：负责项目前期初步设计、技术方案沟通与设计；参与项目后期落地实施，产品到场及现场施工督导；' +
  '项目开展过程中与甲方沟通方案实施，负责项目验收；对已完成项目进行追踪，做好售后服务。' +
  '</div></body></html>';

// 极简文档桩：按键名命中 readJdFromDoc 的三个复合选择器。
function fakeDoc({ title = '', price = '', desc = '' } = {}) {
  const el = (text) => ({ textContent: text });
  return {
    querySelector(sel) {
      if (sel.includes('h1')) return title ? el(title) : null;
      if (sel.includes('salary')) return price ? el(price) : null;
      if (sel.includes('job-sec-text')) return desc ? el(desc) : null;
      return null;
    },
  };
}

const DETAIL_DESC =
  '岗位职责：负责项目前期初步设计、技术方案沟通与设计；参与项目后期落地实施，产品到场及现场施工督导；' +
  '项目开展过程中与甲方沟通方案实施，负责项目验收；对已完成项目进行追踪，做好售后服务。';

// DOMParser 桩：把 HTML 映射成对应的 fakeDoc（按标题区分拦截页/详情页）。
globalThis.DOMParser = class {
  parseFromString(html) {
    if (String(html).includes('请稍候')) return fakeDoc({});
    return fakeDoc({ title: '产品经理', price: '9-14K', desc: DETAIL_DESC });
  }
};

// iframe 桩：可切换「就绪」与「始终读不到描述」两种行为。
const iframeState = { ready: true, removed: [] };
globalThis.document = {
  body: {
    appendChild(frame) {
      if (iframeState.ready) {
        frame.contentDocument = fakeDoc({ title: '产品经理', price: '9-14K', desc: DETAIL_DESC });
      }
    },
  },
  createElement(tag) {
    if (tag !== 'iframe') return { setAttribute() {}, style: {} };
    return {
      tag,
      style: { cssText: '' },
      setAttribute() {},
      tabIndex: 0,
      contentDocument: null,
      removed: false,
      remove() {
        this.removed = true;
        iframeState.removed.push(this);
      },
    };
  },
};

globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  url: SECURITY_URL,
  redirected: true,
  text: async () => CHALLENGE_HTML,
});

const site = await import('../extension/site-boss.js');
const { parseDetailHtml, isSecurityChallenge, readJdFromDoc, loadJdViaIframe, fetchCardJd } =
  site.default || site;

console.log('\nboss-detail-jd-fallback — 风控拦截页回退 iframe 取 JD（列表卡「评估」报错）');

// ── S1 拦截页识别 ────────────────────────────────────────────────────────
const normalRes = { ok: true, status: 200, url: 'https://www.zhipin.com/job_detail/1.html', redirected: false };
if (
  isSecurityChallenge({ url: SECURITY_URL, redirected: true }, CHALLENGE_HTML) === true &&
  isSecurityChallenge({ url: 'https://www.zhipin.com/job_detail/1.html', redirected: false }, DETAIL_HTML) === false
) {
  pass('S1 风控页（重定向 URL + 请稍候标题）判拦截，正常详情页不误判');
} else {
  fail('S1 拦截页识别错误：风控页未命中或正常页被误判');
}
// 无重定向但直接返回「请稍候」骨架也要识别（服务端可能直出）。
if (isSecurityChallenge(normalRes, CHALLENGE_HTML) === true) {
  pass('S1b 无重定向的「请稍候」骨架页同样判拦截');
} else {
  fail('S1b 直出的「请稍候」骨架页未被识别');
}

// ── S2 拦截页解析不出 JD（原症状）────────────────────────────────────────
const challengeJd = parseDetailHtml(CHALLENGE_HTML);
if (challengeJd.text.length < 80 && readJdFromDoc(fakeDoc({})).text.length < 80) {
  pass(`S2 风控页解析长度 ${challengeJd.text.length} < 80（对应原报错条件）`);
} else {
  fail(`S2 风控页被解析出 ${challengeJd.text.length} 字符，未复现原失败条件`);
}

// ── S3 命中拦截页 → iframe 导航取 JD ────────────────────────────────────
const jd = await fetchCardJd('https://www.zhipin.com/job_detail/1.html');
if (jd.title === '产品经理' && jd.text.includes('岗位职责') && jd.text.length >= 80) {
  pass(`S3 拦截页经 iframe 回退取到 JD（${jd.text.length} 字符）`);
} else {
  fail(`S3 iframe 回退未取到 JD：title=${JSON.stringify(jd && jd.title)} len=${jd && jd.text && jd.text.length}`);
}
if (iframeState.removed.length === 1 && iframeState.removed[0].removed) {
  pass('S3b 成功后 iframe 已从 DOM 移除');
} else {
  fail(`S3b 成功后 iframe 未清理（removed=${iframeState.removed.length}）`);
}

// ── S4 超时按原文案报错，且不留 DOM ─────────────────────────────────────
iframeState.ready = false;
iframeState.removed.length = 0;
let timeoutError = null;
try {
  await loadJdViaIframe('https://www.zhipin.com/job_detail/1.html', 120);
} catch (err) {
  timeoutError = err;
}
if (timeoutError && String(timeoutError.message).includes('详情页没返回职位描述')) {
  pass('S4 iframe 超时抛原报错文案');
} else {
  fail(`S4 超时未按原文案报错：${timeoutError && timeoutError.message}`);
}
if (iframeState.removed.length === 1) {
  pass('S4b 超时后 iframe 已移除');
} else {
  fail(`S4b 超时后 iframe 未清理（removed=${iframeState.removed.length}）`);
}
