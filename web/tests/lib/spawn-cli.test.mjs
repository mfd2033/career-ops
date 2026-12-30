// Tests for spawnHeadlessCli() using Node's built-in test runner.
// Imports directly from spawn-cli.mjs (the single source of truth) so the
// test and production code can never drift out of sync.
//
// Run:  node --test tests/lib/spawn-cli.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isNodeScript, sanitizeWorkerEnv, spawnHeadlessCli, spawnTargetFor, terminateCli } from "../../src/lib/spawn-cli.mjs";

// --- isNodeScript as a lookup predicate --------------------------------------
//
// findBin (clis.ts) now asks the same content question BEFORE accepting an
// npm package's extensionless entry: "resolvable" must mean "spawnable", and
// only the shebang can tell a node script from a bash shim wearing the same
// name. The rules the rest of this file already rely on, pinned directly.

test("isNodeScript recognizes a #!/…node… script by content", () => {
  const dir = fixtureDir();
  try {
    const script = path.join(dir, "codebuddy");
    fs.writeFileSync(script, "#!/usr/bin/env node\nconsole.log(1);\n");
    assert.equal(isNodeScript(script), true);

    // A bash shim (what npm writes at the prefix root) must NOT pass: handing
    // it to the interpreter would fail differently and more quietly.
    const sh = path.join(dir, "bash-shim");
    fs.writeFileSync(sh, "#!/bin/sh\necho hi\n");
    assert.equal(isNodeScript(sh), false);

    // An extension always means a Windows-native form, never a node script:
    // a `.cmd` whose body mentions node is still a cmd shim.
    const cmd = path.join(dir, "codebuddy.cmd");
    fs.writeFileSync(cmd, "@echo off\r\nnode \"%~dp0codebuddy\" %*\r\n");
    assert.equal(isNodeScript(cmd), false);

    assert.equal(isNodeScript(path.join(dir, "absent")), false, "a missing path is not a script");
  } finally {
    cleanup(dir);
  }
});

// --- running a resolved entry that is a SCRIPT, not an executable -----------
//
// Windows `spawn()` maps to CreateProcess, which needs an executable extension:
// handing it an extensionless `#!/usr/bin/env node` script fails with ENOENT.
// Both of CodeBuddy Code's channels ship exactly that (npm's `bin` map and
// WorkBuddy's bundle — ADR-0053), so the spawn path, not each caller, has to
// know how to start one.

/** Write a file into a throwaway dir and hand back its path. */
function fixtureDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "spawn-target-"));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows may still hold a handle on a just-exited child's files */
  }
}

test("spawnTargetFor runs an extensionless node script through the interpreter", () => {
  const dir = fixtureDir();
  try {
    const script = path.join(dir, "codebuddy");
    fs.writeFileSync(script, "#!/usr/bin/env node\nprocess.stdout.write('OK');\n");
    const target = spawnTargetFor(script);
    if (process.platform === "win32") {
      assert.equal(target.command, process.execPath, "a node script must go through the interpreter");
      assert.deepEqual(target.args, [script]);
      // Ignored by a real node; required when the dashboard runs under Electron.
      assert.equal(target.env.ELECTRON_RUN_AS_NODE, "1");
    } else {
      assert.equal(target.command, script, "POSIX runs a shebang script directly");
      assert.deepEqual(target.args, []);
    }
  } finally {
    cleanup(dir);
  }
});

test("spawnTargetFor leaves anything that is not a node script alone", () => {
  const dir = fixtureDir();
  try {
    // An extensionless sh shim: handing this to node would fail differently and
    // more quietly than letting spawn report it.
    const sh = path.join(dir, "shim");
    fs.writeFileSync(sh, "#!/bin/sh\necho hi\n");
    assert.equal(spawnTargetFor(sh).command, sh);

    // A `.cmd` shim: the name says Windows already has a way to run it, and the
    // spawn contract forbids routing prompts through cmd.exe.
    const cmd = path.join(dir, "codebuddy.cmd");
    fs.writeFileSync(cmd, "@echo off\r\nnode \"%~dp0codebuddy\" %*\r\n");
    assert.equal(spawnTargetFor(cmd).command, cmd);

    // A missing path: report it through spawn, don't guess.
    assert.equal(spawnTargetFor(path.join(dir, "nope")).command, path.join(dir, "nope"));
  } finally {
    cleanup(dir);
  }
});

test("spawnHeadlessCli actually runs an extensionless node-script entry", async () => {
  const dir = fixtureDir();
  try {
    const script = path.join(dir, "codebuddy");
    fs.writeFileSync(script, "#!/usr/bin/env node\nprocess.stdout.write('SCRIPT-RAN');\n");
    if (process.platform !== "win32") fs.chmodSync(script, 0o755);

    const child = spawnHeadlessCli(script, [], { cwd: dir, env: process.env });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    assert.equal(code, 0);
    assert.equal(stdout, "SCRIPT-RAN");
  } finally {
    cleanup(dir);
  }
});

test("spawnHeadlessCli closes stdin so a headless CLI can start", async () => {
  // Given: a child that only speaks once its stdin has reached EOF — a stand-in
  // for `codex exec`, which waits on an open stdin pipe for more prompt input
  // and so produces no stdout at all until it is closed (#2085).
  const script = [
    'process.stdin.on("end", () => process.stdout.write("READY"));',
    "process.stdin.resume();",
  ].join("");

  // When: it is spawned through the shared headless spawner.
  const child = spawnHeadlessCli(process.execPath, ["-e", script], {
    cwd: process.cwd(),
    env: process.env,
  });

  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });

  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  // If stdin regressed and stayed open, fail fast with a clear message instead
  // of hanging until the test runner's own timeout.
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("child did not close — stdin may not have been closed")), 3000);
  });

  const code = await Promise.race([closed, timedOut]);
  clearTimeout(timer); // don't keep node --test alive 3s after a clean close

  // Then: it saw EOF, spoke, and exited cleanly.
  assert.equal(code, 0);
  assert.equal(stdout, "READY");
});

test("spawnHeadlessCli tolerates a caller that passes stdio itself", async () => {
  // Given: no call site spells stdio today — the typed options omit it so
  // stdout/stderr stay non-null pipes. But an untyped or future caller could
  // pass stdio: ["ignore", …], which makes child.stdin null, and a hard
  // .end() would then throw. This pins the optional call that prevents it.
  const child = spawnHeadlessCli(process.execPath, ["-e", 'process.stdout.write("OK")'], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // When: the child runs to completion.
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  // Then: no stdin pipe existed, and the run still succeeded.
  assert.equal(child.stdin, null);
  assert.equal(code, 0);
  assert.equal(stdout, "OK");
});

// ── 环境清理：不把宿主（QwenWork / opencode harness）的污染变量带进 worker ──
//
// 2026-12-30 事故：托盘服务被从带 QwenWork harness 环境变量的 shell 启动，worker
// 继承了 OPENCODE_DISABLE_PROJECT_CONFIG=true（项目 opencode.json 的权限配置全部
// 失效，external_directory 被自动拒绝）、OPENCODE_DB / XDG_DATA_HOME（opencode
// 会话写进别人的数据库）。这里锁住「派生 CLI 前剥离这些变量、保留 Loomy 的
// OPENCODE_CONFIG 与普通变量」的契约。

test("sanitizeWorkerEnv strips inherited harness vars and keeps ordinary ones", () => {
  const out = sanitizeWorkerEnv({
    PATH: "C:\\bin",
    TEMP: "F:\\Temp",
    OPENCODE: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_DB: "C:\\Users\\x\\.qwenworkcn\\qwenwork.db",
    OPENCODE_TEST_HOME: "C:\\Users\\x\\.qwenworkcn\\home",
    OPENCODE_CONFIG: "C:\\career-ops\\data\\loomy\\opencode.json",
    QWENWORK_TOKEN: "secret",
    QWENWORK_CLIENT: "acp",
    XDG_DATA_HOME: "C:\\Users\\x\\.qwenworkcn\\.harness\\flash-cli",
    XDG_CONFIG_HOME: "C:\\Users\\x\\.qwenworkcn\\xdg-config",
    XDG_CACHE_HOME: "C:\\Users\\x\\.qwenworkcn\\xdg-cache",
    XDG_STATE_HOME: "C:\\Users\\x\\.qwenworkcn\\xdg-state",
  });
  assert.equal(out.PATH, "C:\\bin");
  assert.equal(out.TEMP, "F:\\Temp");
  assert.equal(out.OPENCODE, undefined);
  assert.equal(out.OPENCODE_DISABLE_PROJECT_CONFIG, undefined);
  assert.equal(out.OPENCODE_DB, undefined);
  assert.equal(out.OPENCODE_TEST_HOME, undefined);
  assert.equal(out.QWENWORK_TOKEN, undefined);
  assert.equal(out.QWENWORK_CLIENT, undefined);
  assert.equal(out.XDG_DATA_HOME, undefined);
  assert.equal(out.XDG_CONFIG_HOME, undefined);
  assert.equal(out.XDG_CACHE_HOME, undefined);
  assert.equal(out.XDG_STATE_HOME, undefined);
  // Loomy 的运行时配置由 career-ops 自己注入，必须保留。
  assert.equal(out.OPENCODE_CONFIG, "C:\\career-ops\\data\\loomy\\opencode.json");
});

test("spawnHeadlessCli hands the child a sanitized environment", async () => {
  const script = [
    "process.stdout.write(JSON.stringify({",
    "  disabled: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,",
    "  xdg: process.env.XDG_DATA_HOME ?? null,",
    "  loomy: process.env.OPENCODE_CONFIG ?? null,",
    "  keep: process.env.KEEP_ME ?? null,",
    "}))",
  ].join("");
  const child = spawnHeadlessCli(process.execPath, ["-e", script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      XDG_DATA_HOME: "C:\\polluted",
      OPENCODE_CONFIG: "loomy.json",
      KEEP_ME: "yes",
    },
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), { disabled: null, xdg: null, loomy: "loomy.json", keep: "yes" });
});

test("terminateCli kills the whole process tree, not just the direct child", async () => {
  // 旧行为 (child.kill) 在 Windows 只杀直接子进程，CLI 派生的孙进程会残留成
  // 孤儿 —— 中断评估后曾观察到 13 个 Git find.exe 空转全盘扫描。terminateCli
  // 必须递归终止整棵进程树，此测试即该泄漏的回归防护。
  const script = [
    'const { spawn } = require("node:child_process");',
    'const g = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });',
    'process.stdout.write("SPAWNED:" + g.pid + "\\n");',
    "setInterval(()=>{},1000);",
  ].join(" ");
  const child = spawnHeadlessCli(process.execPath, ["-e", script], {
    cwd: process.cwd(),
    env: process.env,
  });

  // 读取孙进程 PID
  let grandchildPid = 0;
  const gotPid = new Promise((resolve) => {
    child.stdout.on("data", (chunk) => {
      const m = String(chunk).match(/SPAWNED:(\d+)/);
      if (m) {
        grandchildPid = parseInt(m[1], 10);
        resolve();
      }
    });
  });
  await gotPid;
  assert.ok(grandchildPid > 0, "grandchild spawned");

  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  try {
    terminateCli(child);

    // taskkill / 进程组信号是异步的，轮询等待整树退出
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (alive(child.pid) || alive(grandchildPid))) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(alive(child.pid), false, "direct child terminated");
    assert.equal(alive(grandchildPid), false, "grandchild terminated — process tree killed");
  } finally {
    // 断言失败时兜底清理，避免测试残留孤儿进程
    for (const pid of [child.pid, grandchildPid]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
});


