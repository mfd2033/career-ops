/**
 * lib/zh-antibot.mjs — 中文招聘站（猎聘 / 前程无忧）的反爬节流与风险墙识别策略。
 *
 * 为什么单独抽一层：批量直接打开职位详情页（bsk 逐条导航）会触发站点风控——
 * 猎聘出现「安全中心-验证码 / 账号行为异常」（账号级风控），前程无忧出现滑块
 * 验证页；随后 5 分钟内的页面都会是验证墙，越重试越难恢复。把「拟人节奏」和
 * 「风险墙识别」收成纯策略层，bsk 读取通道与批量存活核查共用同一套阈值，
 * 避免各处散落魔数或各自判定不一致。
 *
 * 纯函数：无 IO、无网络、无子进程。
 */

/** 猎聘 / 前程无忧的节流档位（毫秒）。只覆盖这两站，其余中文站保持原节奏。 */
export const ZH_ANTIBOT_PROFILES = {
  liepin: {
    label: '猎聘',
    // 先落在站内搜索页再进详情，带出正常的站内跳转与 cookie，避免冷启动直链。
    warmupUrl: 'https://www.liepin.com/zhaopin/',
    warmupDwellMinMs: 2200,
    warmupDwellMaxMs: 4000,
    settleMinMs: 3500,
    settleMaxMs: 6500,
    // 单次抽取（browser-extract / 评估链路）后的站内停留，降风控概率。
    batchGapMinMs: 4000,
    batchGapMaxMs: 9000,
    // 批量存活核查等高风险场景用「保守档」：每条间隔 25-50 秒。
    cautiousGapMinMs: 25000,
    cautiousGapMaxMs: 50000,
    pollIntervalMs: 1500,
    maxReads: 4,
    riskCooldownMs: 10 * 60 * 1000,
  },
  '51job': {
    label: '前程无忧',
    warmupUrl: 'https://we.51job.com/pc/search',
    warmupDwellMinMs: 1800,
    warmupDwellMaxMs: 3200,
    settleMinMs: 2800,
    settleMaxMs: 5000,
    batchGapMinMs: 3000,
    batchGapMaxMs: 7000,
    cautiousGapMinMs: 15000,
    cautiousGapMaxMs: 30000,
    pollIntervalMs: 1200,
    maxReads: 4,
    riskCooldownMs: 6 * 60 * 1000,
  },
};

const BOARD_SUFFIXES = [
  ['liepin.com', 'liepin'],
  ['51job.com', '51job'],
  ['zhipin.com', 'zhipin'],
  ['kanzhun.com', 'zhipin'],
  ['zhaopin.com', 'zhaopin'],
];

/**
 * URL 属于哪个中文招聘站。
 * @param {string} url
 * @returns {'zhipin'|'liepin'|'zhaopin'|'51job'|''}
 */
export function boardOfZhHost(url) {
  let host = '';
  try {
    host = new URL(String(url ?? '')).hostname.toLowerCase();
  } catch {
    return '';
  }
  for (const [suffix, board] of BOARD_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return board;
  }
  return '';
}

/**
 * 某 URL 是否命中需要拟人节流的站点档位；其余站点返回 null（保持原行为）。
 * @param {string} url
 * @returns {(typeof ZH_ANTIBOT_PROFILES)[keyof typeof ZH_ANTIBOT_PROFILES] | null}
 */
export function getZhAntibotProfile(url) {
  const board = boardOfZhHost(url);
  return board && ZH_ANTIBOT_PROFILES[board] ? ZH_ANTIBOT_PROFILES[board] : null;
}

/**
 * 统一详情页 URL：剥掉跟踪参数，保留真实详情路径。
 *
 * 猎聘 /a/<id>.shtml 是猎头发布的职位，与 /job/<id>.shtml 不是同一套 ID 空间，
 * 不能互换：把 /a/ 改写成 /job/ 会落到 404「此页面似乎不存在」（2026-12-30 实测
 * /a/83004167.shtml 是真实在招的猎头职位，而 /job/83004167.shtml 是 404）。
 * 所以这里只去 query/hash，路径原样保留。
 * 51job 详情保留真实路径前缀但剥掉 ?s=...&t=... 之类的来源标记。
 * 非这两站的详情页原样返回。
 * @param {string} rawUrl
 * @returns {string}
 */
export function canonicalZhJobUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl ?? ''));
  } catch {
    return String(rawUrl ?? '');
  }
  const board = boardOfZhHost(u.href);
  if (board === 'liepin') {
    return `${u.origin}${u.pathname}`;
  }
  if (board === '51job') {
    if (/^\/[A-Za-z0-9_-]+\/\d+\.html$/i.test(u.pathname)) {
      return `${u.origin}${u.pathname}`;
    }
    return u.href;
  }
  return u.href;
}

function pickInRange(profile, key, rand) {
  if (!profile) return 0;
  const min = Number(profile[`${key}MinMs`] ?? 0);
  const max = Number(profile[`${key}MaxMs`] ?? min);
  if (!(min > 0)) return 0;
  if (!(max > min)) return min;
  const r = typeof rand === 'function' ? rand() : 0.5;
  return min + Math.floor(r * (max - min + 1));
}

/** 预热落地后原地停留时长（拟人浏览）。 */
export function pickZhWarmupDwellMs(platform, rand = Math.random) {
  return pickInRange(ZH_ANTIBOT_PROFILES[platform], 'warmupDwell', rand);
}

/** 详情页导航后等待渲染 / 阅读的停留时长。 */
export function pickZhSettleMs(platform, rand = Math.random) {
  return pickInRange(ZH_ANTIBOT_PROFILES[platform], 'settle', rand);
}

/**
 * 相邻两条同站请求之间的随机间隔。
 * @param {string} platform
 * @param {{cautious?: boolean, rand?: () => number}} [opts]
 * @returns {number}
 */
export function pickZhGapMs(platform, { cautious = false, rand = Math.random } = {}) {
  return pickInRange(ZH_ANTIBOT_PROFILES[platform], cautious ? 'cautiousGap' : 'batchGap', rand);
}

const RISK_TITLE_RE = /安全中心|安全验证|人机验证|访问验证|滑动验证|验证码/;
const LIEPIN_ACCOUNT_RISK_RE = /账号行为异常|帐号存在异常行为|猎聘安全中心|账号存在异常行为/;
const JOB51_SLIDER_RE = /访问验证|滑动验证|请按住滑块|按住滑块|拖动到最右边|别离开，为了更好的访问体验/;
const LIEPIN_SAFE_HOST_RE = /(^|\.)safe\.liepin\.com$/i;

/**
 * 页面是否是站点风控 / 验证墙（比 looksLikeCaptchaWall 更宽：猎聘账号风控页
 * 正文可能超过 400 字，标题「安全中心-验证码」或「账号行为异常」才是判据）。
 * @param {string} requestedUrl
 * @param {{ title?: string, text?: string, url?: string }} page
 * @returns {string} 命中原因；未命中返回空串
 */
export function zhRiskControlReason(requestedUrl, page = {}) {
  const finalUrl = String(page?.url ?? '');
  const board = boardOfZhHost(requestedUrl) || boardOfZhHost(finalUrl);
  if (!board) return '';
  const title = String(page?.title ?? '').trim();
  const text = String(page?.text ?? '');
  const hay = `${title}\n${text}`;

  if (board === 'liepin') {
    try {
      if (finalUrl && LIEPIN_SAFE_HOST_RE.test(new URL(finalUrl).hostname)) return 'liepin_safe_host';
    } catch {
      /* invalid final URL — 继续用文案判定 */
    }
    if (LIEPIN_ACCOUNT_RISK_RE.test(hay)) return 'liepin_account_risk';
    if (RISK_TITLE_RE.test(title)) return 'liepin_verify_title';
    return '';
  }

  if (board === '51job') {
    if (RISK_TITLE_RE.test(title)) return '51job_verify_title';
    if (JOB51_SLIDER_RE.test(hay)) return '51job_slider_wall';
    return '';
  }

  return '';
}

/** 布尔包装，便于调用方做 if 判断。 */
export function isZhRiskControlWall(requestedUrl, page = {}) {
  return Boolean(zhRiskControlReason(requestedUrl, page));
}
