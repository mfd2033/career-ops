// 跟进页「招聘平台」筛选的纯逻辑：把每条跟进记录的职位链接归到稳定的平台 key，
// 并给出当前数据里实际出现的平台顺序。平台标签与域名映射复用 source-label.mjs，
// 与 pipeline「来源」列、「跟进时机」列保持同一口径（不在组件里另写一份域名表）。
//
// 拆成纯 .mjs 是为了让 node --test 直接门住（web/tests/lib/followup-platform.test.mjs）。

import { sourceKey, sourceLabelForKey } from "./source-label.mjs";

/** 无职位链接 / 域名不在已知列表时的归组 key（chip 上显示「其他」，仅在有数据时出现）。 */
export const OTHER_PLATFORM = "other";

/** 未选平台时的哨兵值（不写进 URL；URL 里没有 platform 参数即代表它）。 */
export const ALL_PLATFORMS = "all";

/** chip 顺序：与 source-label.mjs 的 HOST_LABELS 一致，「其他」沉底。 */
export const PLATFORM_ORDER = [
  "boss",
  "liepin",
  "zhaopin",
  "51job",
  "lagou",
  "greenhouse",
  "lever",
  "ashby",
  "workday",
  OTHER_PLATFORM,
];

/**
 * 一条跟进记录的招聘平台 key。
 * @param {string | null | undefined} postingUrl 报告头里装配到 entry 上的职位链接
 * @returns {string} PLATFORM_ORDER 中的某个 key
 */
export function platformKeyFor(postingUrl) {
  return sourceKey(postingUrl) ?? OTHER_PLATFORM;
}

/**
 * 当前记录里实际出现过的平台 key（只列有数据的平台，避免空 chip）。
 * @param {Array<{ postingUrl?: string | null }>} entries
 * @returns {string[]}
 */
export function presentPlatforms(entries) {
  const seen = new Set(entries.map((entry) => platformKeyFor(entry.postingUrl)));
  return PLATFORM_ORDER.filter((key) => seen.has(key));
}

/**
 * 平台 key → 展示名；「其他」没有域名标签，由调用方传 i18n 文案。
 * @param {string} key
 * @param {string} otherLabel
 * @returns {string}
 */
export function platformLabelFor(key, otherLabel) {
  if (key === OTHER_PLATFORM) return otherLabel;
  return sourceLabelForKey(key) ?? otherLabel;
}

/**
 * 把 URL 里的 platform 参数收敛成合法筛选值：不在当前数据出现的平台
 * （比如旧链接或已清空的数据）一律落回「全部平台」，避免选中态无处可显示。
 * @param {string | null | undefined} raw
 * @param {Array<{ postingUrl?: string | null }>} entries
 * @returns {string} 平台 key 或 ALL_PLATFORMS
 */
export function resolvePlatformFilter(raw, entries) {
  if (!raw || raw === ALL_PLATFORMS) return ALL_PLATFORMS;
  return presentPlatforms(entries).includes(raw) ? raw : ALL_PLATFORMS;
}

/**
 * 该记录是否命中当前平台筛选。
 * @param {{ postingUrl?: string | null }} entry
 * @param {string} platform 平台 key 或 ALL_PLATFORMS
 * @returns {boolean}
 */
export function matchesPlatform(entry, platform) {
  return platform === ALL_PLATFORMS || platformKeyFor(entry.postingUrl) === platform;
}
