// 扩展自动重载接线守卫：背景 ext-reload（只认本地面板）+ 面板按磁盘扩展指纹自动触发重载并刷新页面。
// Run:  node --test web/tests/lib/ext-auto-reload.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const readRepo = (rel) => readFileSync(join(ROOT, rel), "utf8");

test("扩展自己重载：背景 ext-reload 只接受 localhost / 127.0.0.1 面板来源，调用 chrome.runtime.reload()", () => {
  const bg = readRepo("extension/background.js");
  assert.match(bg, /case "ext-reload": \{/);
  const at = bg.indexOf('case "ext-reload": {');
  const body = bg.slice(at, at + 900);
  assert.match(body, /\^https\?:\\\/\\\/\(localhost\|127\\\.0\\.0\\\.1\)\(:\\d\+\)\?\\\//);
  assert.match(body, /sendResponse\(\{ ok: false, error: "forbidden" \}\)/);
  assert.match(body, /chrome\.runtime\.reload\(\)/);
});

test("磁盘扩展指纹接口：按文件名排序对 extension 下脚本/清单/页面/样式做 sha256", () => {
  const route = readRepo("web/src/app/api/ext-hash/route.ts");
  assert.match(route, /careerOpsRoot\(\)/);
  assert.match(route, /"extension"/);
  assert.match(route, /createHash\("sha256"\)/);
  assert.match(route, /filter\(\(n\) => \/\\\.\(js\|json\|html\|css\)\$\/i\.test\(n\)\)/);
  assert.match(route, /slice\(0, 16\)/);
});

test("面板自动同步：比对指纹 → ext-ping → ext-reload → 记下已同步值并刷新页面；扩展不在/旧版安静跳过", () => {
  const comp = readRepo("web/src/components/ext-auto-reload.tsx");
  assert.match(comp, /const SYNC_KEY = "career-ops:ext-hash"/);
  assert.match(comp, /fetch\("\/api\/ext-hash"\)/);
  assert.match(comp, /localStorage\.getItem\(SYNC_KEY\)/);
  assert.match(comp, /extRequest\(\{ type: "ext-ping" \}, 1500\)/);
  assert.match(comp, /extRequest\(\{ type: "ext-reload" \}, 4000\)/);
  assert.match(comp, /localStorage\.setItem\(SYNC_KEY, hash\)/);
  assert.match(comp, /window\.location\.reload\(\)/);
  const layout = readRepo("web/src/app/layout.tsx");
  assert.match(layout, /import \{ ExtAutoReload \} from "@\/components\/ext-auto-reload"/);
  assert.match(layout, /<ExtAutoReload \/>/);
  assert.ok(existsSync(join(ROOT, "web/src/components/ext-auto-reload.tsx")));
});
