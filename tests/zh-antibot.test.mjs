// tests/zh-antibot.test.mjs — 猎聘 / 前程无忧的反爬节流与风险墙识别纯策略层。
// 覆盖：站点识别、详情 URL 归一化、保守/常规间隔区间、风险墙识别（含正常 JD 不误判），
// 以及 bsk-extract 确实接入了这套策略（源码守卫）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail, ROOT } from './helpers.mjs';
import {
  ZH_ANTIBOT_PROFILES,
  boardOfZhHost,
  canonicalZhJobUrl,
  getZhAntibotProfile,
  isZhRiskControlWall,
  pickZhGapMs,
  pickZhSettleMs,
  pickZhWarmupDwellMs,
  zhRiskControlReason,
} from '../lib/zh-antibot.mjs';

const check = (label, got, expected) => {
  if (JSON.stringify(got) === JSON.stringify(expected)) pass(label);
  else fail(`${label} => ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
};

// ── 站点识别 ────────────────────────────────────────────────────────────
check('boardOfZhHost liepin', boardOfZhHost('https://www.liepin.com/job/1966120999.shtml'), 'liepin');
check('boardOfZhHost 51job jobs 子域', boardOfZhHost('https://jobs.51job.com/all/171619814.html'), '51job');
check('boardOfZhHost 51job we 子域', boardOfZhHost('https://we.51job.com/pc/search'), '51job');
check('boardOfZhHost zhipin', boardOfZhHost('https://www.zhipin.com/job_detail/123.html'), 'zhipin');
check('boardOfZhHost 未知域名', boardOfZhHost('https://example.com/job/1'), '');
check('getZhAntibotProfile liepin 有档位', Boolean(getZhAntibotProfile('https://www.liepin.com/job/1.shtml')), true);
check('getZhAntibotProfile zhipin 不节流', getZhAntibotProfile('https://www.zhipin.com/job_detail/1.html'), null);
check('ZH_ANTIBOT_PROFILES 只含猎聘与 51job', Object.keys(ZH_ANTIBOT_PROFILES).sort(), ['51job', 'liepin']);

// ── 详情 URL 归一化 ─────────────────────────────────────────────────────
check(
  'canonicalZhJobUrl 猎聘 /job/ 去跟踪参数',
  canonicalZhJobUrl('https://www.liepin.com/job/1966120999.shtml?pgRef=x&skId=y'),
  'https://www.liepin.com/job/1966120999.shtml',
);
// 回归：猎聘 /a/<id>.shtml 是猎头职位，与 /job/<id>.shtml 不是同一套 ID 空间。
// 2026-12-30 曾因把 /a/ 改写成 /job/ 使 5 条猎头职位落到 404「此页面似乎不存在」。
check(
  'canonicalZhJobUrl 猎聘 /a/ 保留路径只去跟踪参数',
  canonicalZhJobUrl('https://www.liepin.com/a/83004167.shtml?pgRef=x&skId=y'),
  'https://www.liepin.com/a/83004167.shtml',
);
check(
  'canonicalZhJobUrl 51job 去 s/t 跟踪参数',
  canonicalZhJobUrl('https://jobs.51job.com/all/171619814.html?s=mysq_sq_sqlb&t=0'),
  'https://jobs.51job.com/all/171619814.html',
);
check(
  'canonicalZhJobUrl 51job 保留城市目录路径',
  canonicalZhJobUrl('https://jobs.51job.com/zhengzhou/173973628.html?s=sou_sou_soulb&t=0_0'),
  'https://jobs.51job.com/zhengzhou/173973628.html',
);
check(
  'canonicalZhJobUrl 非目标站原样返回',
  canonicalZhJobUrl('https://www.zhipin.com/job_detail/123.html?ka=search_list'),
  'https://www.zhipin.com/job_detail/123.html?ka=search_list',
);

// ── 节流区间（注入 rand 锁上下界）────────────────────────────────────────
check('pickZhGapMs liepin 初始值取下界', pickZhGapMs('liepin', { rand: () => 0 }), ZH_ANTIBOT_PROFILES.liepin.batchGapMinMs);
check('pickZhGapMs liepin 最大取上界', pickZhGapMs('liepin', { rand: () => 0.999999 }), ZH_ANTIBOT_PROFILES.liepin.batchGapMaxMs);
check(
  'pickZhGapMs liepin 保守档明显慢于常规档',
  pickZhGapMs('liepin', { cautious: true, rand: () => 0 }) > pickZhGapMs('liepin', { rand: () => 1 }),
  true,
);
check(
  'pickZhGapMs 51job 保守档落在 15-30s',
  pickZhGapMs('51job', { cautious: true, rand: () => 0 }) === 15000 &&
    pickZhGapMs('51job', { cautious: true, rand: () => 0.999999 }) === 30000,
  true,
);
check('pickZhSettleMs 未知站点返回 0', pickZhSettleMs('zhipin'), 0);
check(
  'pickZhWarmupDwellMs liepin 在区间内',
  pickZhWarmupDwellMs('liepin', () => 0.5) >= ZH_ANTIBOT_PROFILES.liepin.warmupDwellMinMs &&
    pickZhWarmupDwellMs('liepin', () => 0.5) <= ZH_ANTIBOT_PROFILES.liepin.warmupDwellMaxMs,
  true,
);

// ── 风险墙识别 ──────────────────────────────────────────────────────────
check(
  '猎聘安全中心标题识别为风控页',
  zhRiskControlReason('https://www.liepin.com/job/1.shtml', { title: '安全中心-验证码', text: '请完成验证' }),
  'liepin_verify_title',
);
check(
  '猎聘账号行为异常长正文也识别为风控页',
  zhRiskControlReason('https://www.liepin.com/job/1.shtml', {
    title: '安全中心',
    text: '账号行为异常 '.repeat(200),
  }),
  'liepin_account_risk',
);
check(
  '跳转 safe.liepin.com 识别为风控页',
  zhRiskControlReason('https://www.liepin.com/job/1.shtml', { title: '', text: '', url: 'https://safe.liepin.com/verify?x=1' }),
  'liepin_safe_host',
);
check(
  '51job 滑块验证页识别为风控页',
  isZhRiskControlWall('https://jobs.51job.com/all/171619814.html', {
    title: '访问验证',
    text: '请按住滑块，拖动到最右边',
  }),
  true,
);
check(
  '51job 已下线提示不算风控墙（是失效信号）',
  zhRiskControlReason('https://jobs.51job.com/all/171619814.html', {
    title: 'Java 开发工程师',
    text: '当前职位审核中或已下线，看看其他职位',
  }),
  '',
);
check(
  '正常 JD 提到验证码 / 安全验证不误判',
  zhRiskControlReason('https://www.liepin.com/job/1.shtml', {
    title: '高级 Java 工程师',
    text: '岗位职责：负责开发验证码系统，熟悉安全验证流程与账号风控规则。'.repeat(10),
  }),
  '',
);
check(
  '正常 51job 详情不误判',
  isZhRiskControlWall('https://jobs.51job.com/all/171619814.html', {
    title: 'Java 开发工程师',
    text: '岗位职责：参与 HPC 平台研发，工作地址：郑州市。',
  }),
  false,
);

// ── 接线守卫：bsk-extract 确实调用了这套策略 ────────────────────────────
const bskSrc = readFileSync(join(ROOT, 'bsk-extract.mjs'), 'utf8');
const batchSrc = bskSrc.slice(bskSrc.indexOf('export async function extractJdBatchWithBsk'));
const singleSrc = bskSrc.slice(bskSrc.indexOf('export async function extractWithBsk'), bskSrc.indexOf('export async function extractJdBatchWithBsk'));
check('bsk-extract 导入 zh-antibot', bskSrc.includes("from './lib/zh-antibot.mjs'"), true);
check('batch 路径接入站内预热', batchSrc.includes('profile.warmupUrl') && batchSrc.includes('pickZhWarmupDwellMs'), true);
check('batch 路径接入风控冷却跳过', batchSrc.includes('blockedUntil') && batchSrc.includes('skippedByCooldown'), true);
check('single 路径接入 URL 归一化与风险墙判定', singleSrc.includes('canonicalZhJobUrl') && singleSrc.includes('zhRiskControlReason'), true);
