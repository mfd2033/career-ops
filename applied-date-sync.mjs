#!/usr/bin/env node

/**
 * applied-date-sync.mjs — batch-write real submission dates into tracker Notes.
 *
 * Usage:
 *   node applied-date-sync.mjs --items '<json>' [--json]
 *   node applied-date-sync.mjs --items-file <path> [--json]
 *
 * --items accepts a JSON array (or {items:[...]}) of {url, date} pairs. `date`
 * is a real calendar date YYYY-MM-DD. Items come from the browser extension's
 * platform record pages (51job 投递记录 / 智联 投递成功 / 猎聘 已投递 / BOSS 会话).
 * --items-file reads the same JSON from a file (a 300-item batch exceeds the
 * Windows command-line length limit, so callers with large batches pass a file).
 *
 * Matching: normalized posting URL (same normalizeUrl the extension and
 * /api/report-status use), falling back to the platform's job id so a tracker
 * URL that kept a click-tracking query still matches.
 *
 * Writing: each matched row gets `Applied YYYY-MM-DD` in its Notes cell through
 * withAppliedDate() (replaces an existing own date, else prepends), preserving
 * every other byte of the tracker. One lock, one atomic write for the whole
 * batch; a hash check immediately before writing refuses to overwrite an
 * out-of-band change. Rows whose own date already equals the item are counted
 * unchanged and not rewritten.
 *
 * Exit codes: 0 success (including all-unmatched) · 1 usage / bad items /
 * lock or write failure · 2 tracker missing · 4 tracker lock timeout.
 */

import { readFileSync, existsSync } from 'fs';
import { createHash } from 'crypto';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parseTrackerRow, resolveColumns } from './tracker-parse.mjs';
import { normalizeUrl } from './url-key.mjs';
import { withAppliedDate, isRealCalendarDate } from './followup-cadence.mjs';
import {
  rebuildRow, cell, resolveTrackerPath, writeFileAtomic,
  CLI_EXIT, makeCliFailWith, acquireTrackerLockForCli,
} from './tracker-utils.mjs';

const CAREER_OPS = dirname(fileURLToPath(import.meta.url));
const MAX_ITEMS = 300;
const rawArgs = process.argv.slice(2);
const jsonMode = rawArgs.includes('--json');

function failUsage(message) {
  if (jsonMode) console.log(JSON.stringify({ ok: false, error: message, code: 'usage' }));
  else console.error(`❌ ${message}`);
  process.exit(CLI_EXIT.USAGE);
}

let itemsRaw = null;
let itemsFile = null;
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--items') itemsRaw = rawArgs[i + 1] ?? null;
  if (rawArgs[i] === '--items-file') itemsFile = rawArgs[i + 1] ?? null;
}
if (!itemsRaw && itemsFile) {
  try {
    itemsRaw = readFileSync(itemsFile, 'utf-8');
  } catch (err) {
    failUsage(`cannot read --items-file: ${err.message}`);
  }
}
if (!itemsRaw) failUsage("--items '<json>' is required");

let parsedInput;
try {
  parsedInput = JSON.parse(itemsRaw);
} catch (err) {
  failUsage(`--items is not valid JSON: ${err.message}`);
}
const rawItems = Array.isArray(parsedInput)
  ? parsedInput
  : (parsedInput && Array.isArray(parsedInput.items) ? parsedInput.items : null);
if (!rawItems) failUsage('--items must be a JSON array of {url, date} (or {items:[...]})');
if (rawItems.length > MAX_ITEMS) failUsage(`too many items (${rawItems.length}); max ${MAX_ITEMS}`);

/**
 * Platform job id key, used as a matching fallback when the tracker URL still
 * carries a click-tracking query (normalizeUrl keeps non-listed params like
 * 51job's `s`/`t`, so the normalized forms would not meet).
 *
 * @param {string} raw
 * @returns {string} '' when the URL is not one of the four supported boards
 */
function platformJobKey(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return '';
  }
  const host = u.hostname.toLowerCase();
  let m;
  if (/(^|\.)51job\.com$/.test(host) && (m = /^\/all\/(\d+)\.html$/i.exec(u.pathname))) return `51job:${m[1]}`;
  if (/(^|\.)zhaopin\.com$/.test(host) && (m = /^\/jobdetail\/([^/?#.]+)\.html?$/i.exec(u.pathname))) return `zhaopin:${m[1]}`;
  if (/(^|\.)zhipin\.com$/.test(host) && (m = /^\/job_detail\/([^/?#.]+)\.html?$/i.exec(u.pathname))) return `boss:${m[1]}`;
  if (/(^|\.)liepin\.com$/.test(host) && (m = /^\/(job|a)\/(\d+)\.shtml$/i.exec(u.pathname))) return `liepin:${m[1].toLowerCase()}:${m[2]}`;
  return '';
}

// Validate items up-front; bad rows are reported, never written.
const items = [];
let invalid = 0;
for (const raw of rawItems) {
  const url = raw && typeof raw.url === 'string' ? raw.url.trim() : '';
  const date = raw && typeof raw.date === 'string' ? raw.date.trim() : '';
  const httpUrl = /^https?:\/\//i.test(url);
  if (!httpUrl || !isRealCalendarDate(date)) {
    invalid++;
    continue;
  }
  items.push({ url, date, norm: normalizeUrl(url), jobKey: platformJobKey(url) });
}

const failWith = makeCliFailWith(jsonMode);
const APPS_FILE = resolveTrackerPath(CAREER_OPS);
if (!existsSync(APPS_FILE)) failWith(CLI_EXIT.NOT_FOUND, 'no-tracker', `No tracker found at ${APPS_FILE}`);

const lock = await acquireTrackerLockForCli(APPS_FILE, { dryRun: false, failWith });

let content;
try {
  content = readFileSync(APPS_FILE, 'utf-8');
} catch (err) {
  failWith(CLI_EXIT.NOT_FOUND, 'read-failure', `Cannot read tracker at ${APPS_FILE}: ${err.message}`);
}
const contentHash = createHash('sha256').update(content).digest('hex');
const lines = content.split('\n');
const colmap = resolveColumns(lines);
if (colmap.notes == null) {
  lock?.release();
  failWith(CLI_EXIT.USAGE, 'no-column', `${APPS_FILE} has no Notes column`);
}

const rowsByNorm = new Map();
const rowsByJobKey = new Map();
for (let i = 0; i < lines.length; i++) {
  const row = parseTrackerRow(lines[i], colmap);
  if (!row) continue;
  const entry = { row, lineIdx: i, norm: normalizeUrl(row.url || ''), jobKey: platformJobKey(row.url || '') };
  if (entry.norm) {
    if (!rowsByNorm.has(entry.norm)) rowsByNorm.set(entry.norm, []);
    rowsByNorm.get(entry.norm).push(entry);
  }
  if (entry.jobKey) {
    if (!rowsByJobKey.has(entry.jobKey)) rowsByJobKey.set(entry.jobKey, []);
    rowsByJobKey.get(entry.jobKey).push(entry);
  }
}

const resultItems = [];
let updated = 0;
let unchanged = 0;
let unmatched = 0;
let ambiguous = 0;

for (const item of items) {
  const viaNorm = item.norm ? (rowsByNorm.get(item.norm) || []) : [];
  const candidates = viaNorm.length > 0 ? viaNorm : (item.jobKey ? (rowsByJobKey.get(item.jobKey) || []) : []);
  const unique = [...new Set(candidates)];
  if (unique.length === 0) {
    unmatched++;
    resultItems.push({ url: item.url, date: item.date, status: 'unmatched' });
    continue;
  }
  if (unique.length > 1) {
    ambiguous++;
    resultItems.push({ url: item.url, date: item.date, status: 'ambiguous', nums: unique.map(e => e.row.num) });
    continue;
  }
  const target = unique[0];
  const currentNotes = String(target.row.notes || '');
  const next = withAppliedDate(currentNotes, item.date);
  if (!next.changed) {
    unchanged++;
    resultItems.push({ num: target.row.num, url: item.url, date: item.date, status: 'unchanged' });
    continue;
  }
  const parts = lines[target.lineIdx].split('|').map(part => part.trim());
  while (parts.length <= Math.max(...Object.values(colmap))) parts.push('');
  parts[colmap.notes] = cell(next.notes);
  lines[target.lineIdx] = rebuildRow(parts);
  updated++;
  resultItems.push({ num: target.row.num, url: item.url, date: item.date, status: 'updated' });
}

if (updated > 0) {
  let currentHash;
  try {
    currentHash = createHash('sha256').update(readFileSync(APPS_FILE)).digest('hex');
  } catch (err) {
    lock?.release();
    failWith(CLI_EXIT.USAGE, 'write-failure', `Cannot re-read tracker: ${err.message}`);
  }
  if (currentHash !== contentHash) {
    lock?.release();
    failWith(CLI_EXIT.AMBIGUOUS, 'concurrent-modification', 'Tracker changed while preparing the batch — nothing was written. Retry.');
  }
  try {
    writeFileAtomic(APPS_FILE, lines.join('\n'));
  } catch (err) {
    lock?.release();
    failWith(CLI_EXIT.USAGE, 'write-failure', `Cannot write tracker: ${err.message}`);
  }
}
lock?.release();

const result = { ok: true, updated, unchanged, unmatched, ambiguous, invalid, items: resultItems };
if (jsonMode) console.log(JSON.stringify(result));
else console.log(`✅ applied-date sync: ${updated} updated, ${unchanged} unchanged, ${unmatched} unmatched, ${ambiguous} ambiguous, ${invalid} invalid`);
process.exit(CLI_EXIT.OK);
