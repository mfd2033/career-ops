// tests/merge-tracker-no-auto-skip.test.mjs — 评估产物（TSV 状态列）写 SKIP 时，
// merge-tracker 不得把新行自动落成 SKIP：Skip 只是建议，状态保持 Evaluated。
import { pass, fail, rmSync } from './helpers.mjs';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MERGE = join(HERE, '..', 'merge-tracker.mjs');
const ok = (name, fn) => { try { fn(); pass(name); } catch (e) { fail(`${name} — ${e.message}`); } };

const HEADER = '| # | Date | Company | Role | Score | Status | PDF | Report | Notes | URL |';
const SEP = '|---|---|---|---|---|---|---|---|---|---|';

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'merge-no-skip-test-'));
  const dataDir = join(base, 'data');
  const addDir = join(base, 'additions');
  const reportsDir = join(base, 'reports');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(addDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });
  return { base, addDir, tracker: join(dataDir, 'applications.md') };
}
function writeTracker(env, rows) {
  writeFileSync(env.tracker, ['# Applications Tracker', '', HEADER, SEP, ...rows, ''].join('\n'));
}
function runMerge(env) {
  const r = spawnSync('node', [MERGE], {
    encoding: 'utf-8',
    env: { ...process.env, CAREER_OPS_TRACKER: env.tracker, CAREER_OPS_ADDITIONS: env.addDir },
  });
  assert.equal(r.status, 0, `merge-tracker exited ${r.status}: ${r.stderr}`);
  return `${r.stdout}\n${r.stderr}`;
}
function trackerRows(env) {
  return readFileSync(env.tracker, 'utf-8').split('\n')
    .filter(l => l.startsWith('|') && !/^\|[\s|:-]+\|\s*$/.test(l) && !/^\|\s*#\s*\|/.test(l));
}
function cells(row) {
  return row.split('|').slice(1, -1).map(s => s.trim());
}
const cleanup = (env) => rmSync(env.base, { recursive: true, force: true });

console.log('\nmerge-tracker — 评估不得自动写 SKIP');

ok('新行 TSV 状态写 SKIP → 合并后状态保持 Evaluated，且有告警', () => {
  const env = makeEnv();
  try {
    writeTracker(env, []);
    writeFileSync(join(env.addDir, '900-acme.tsv'), [
      '900', '2027-01-01', 'Acme', '项目经理', 'SKIP', '1.5/5', '❌', '[900](reports/900-acme-2027-01-01.md)', '薪资低，建议跳过', 'https://example.com/jobs/900',
    ].join('\t'));
    const out = runMerge(env);
    const rows = trackerRows(env);
    assert.equal(rows.length, 1, `expected 1 row, got ${rows.length}`);
    const c = cells(rows[0]);
    assert.equal(c[5], 'Evaluated', `status must stay Evaluated, got ${c[5]}`);
    assert.match(out, /SKIP treated as a suggestion/i);
    assert.match(c[8], /建议跳过/, 'suggestion text in notes must survive');
  } finally { cleanup(env); }
});

ok('已有行更新时 incoming SKIP 不改写其现有状态', () => {
  const env = makeEnv();
  try {
    writeTracker(env, [
      '| 901 | 2026-12-01 | Acme | 项目经理 | 3.0/5 | Applied | ❌ | [901](reports/901-acme-2026-12-01.md) | 已投递 | https://example.com/jobs/901 |',
    ]);
    writeFileSync(join(env.addDir, '901-acme.tsv'), [
      '901', '2027-01-01', 'Acme', '项目经理', 'SKIP', '2.0/5', '❌', '[902](reports/902-acme-2027-01-01.md)', '复评建议跳过', 'https://example.com/jobs/901',
    ].join('\t'));
    runMerge(env);
    const rows = trackerRows(env);
    assert.equal(rows.length, 1, 'updated in place');
    const c = cells(rows[0]);
    assert.equal(c[5], 'Applied', `existing Applied must be preserved, got ${c[5]}`);
  } finally { cleanup(env); }
});
