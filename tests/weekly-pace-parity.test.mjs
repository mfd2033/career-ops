// tests/weekly-pace-parity.test.mjs — web/src/lib/weekly-pace.mjs 的 isoWeek
// 镜像必须与根 stats.mjs 的 isoWeek 逐日期一致，否则 CLI 报表和 Analytics
// 卡片会把同一条投递算进两个 ISO 周。
//
// 放在根套件而不是 web/tests/lib：web-ci 只安装 web/ 依赖，导入根 stats.mjs
// 需要的 js-yaml 不在其中；根套件有完整依赖，能真正跑通这条跨边界守卫。
import { pass, fail, warn, ROOT, lastRunFailure } from './helpers.mjs';
import { existsSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nweekly-pace — web isoWeek mirror vs core stats.mjs');

const WEB_MIRROR = join(ROOT, 'web', 'src', 'lib', 'weekly-pace.mjs');
if (!existsSync(join(ROOT, 'web', 'src'))) {
  warn('web/ not present in this checkout — skipping the weekly-pace parity check');
} else if (!existsSync(WEB_MIRROR)) {
  fail('web/ exists but web/src/lib/weekly-pace.mjs is missing — the parity check cannot verify (moved?)');
} else {
  try {
    const { isoWeek: webIsoWeek } = await import(pathToFileURL(WEB_MIRROR).href);
    const { isoWeek: coreIsoWeek } = await import(pathToFileURL(join(ROOT, 'stats.mjs')).href);
    const dates = [
      '2025-12-29',
      '2026-01-01',
      '2024-12-31',
      '2027-01-01',
      '2026-06-10',
      '2026-06-01',
    ];
    const drift = dates.filter((date) => webIsoWeek(date) !== coreIsoWeek(date));
    if (drift.length === 0) {
      pass(`web isoWeek mirror matches core stats.mjs across ${dates.length} boundary dates`);
    } else {
      fail(`isoWeek drift on ${drift.map((d) => `${d}: web=${webIsoWeek(d)} core=${coreIsoWeek(d)}`).join('; ')}`);
    }
  } catch (err) {
    const killed = lastRunFailure()?.signal;
    fail(`weekly-pace parity check crashed${killed ? ` (killed: ${killed})` : ''}: ${err.message}`);
  }
}
