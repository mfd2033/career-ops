import test from "node:test";
import assert from "node:assert/strict";
import {
  extractPostingMeta,
  extractFromJobPosting,
  extractJsonLdBlocks,
  createCaptureManager,
} from "../../src/lib/map/map-capture.mjs";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("extractPostingMeta：新岗位提取公司与地点，已申请保留原公司", () => {
  const text = "公司名称：超聚变数字技术有限公司\n工作地点：郑州-郑东新区\n岗位职责：负责产品";
  const n = extractPostingMeta({ text, title: "产品经理", layer: "new", company: "", role: "产品经理" });
  assert.deepEqual(n, { company: "超聚变数字技术有限公司", location: "郑州 · 郑东新区" });
  const a = extractPostingMeta({ text: "工作地点：北京市海淀区", title: "产品经理", layer: "applied", company: "字节跳动", role: "产品经理" });
  assert.equal(a.company, "字节跳动");
  assert.match(a.location, /北京市海淀区/);
});

test("extractFromJobPosting 与 extractJsonLdBlocks", () => {
  const ld = {
    "@context": "https://schema.org",
    "@type": "JobPosting",
    hiringOrganization: { "@type": "Organization", name: "Acme" },
    jobLocation: [{ address: { addressLocality: "郑州", addressRegion: "河南" } }],
  };
  assert.deepEqual(extractFromJobPosting(ld), { company: "Acme", location: "郑州 · 河南" });
  assert.deepEqual(extractFromJobPosting({ "@graph": [ld] }), { company: "Acme", location: "郑州 · 河南" });
  assert.deepEqual(extractFromJobPosting({ "@type": "JobPosting", jobLocationType: "TELECOMMUTE" }), { company: "", location: "远程" });
  const html = `<script type="application/ld+json">${JSON.stringify(ld)}</script><script type="application/ld+json">not json</script>`;
  const blocks = extractJsonLdBlocks(html);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].hiringOrganization.name, "Acme");
});

test("CaptureManager：去重、错误记录、暂停与续跑", async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const manager = createCaptureManager({
    captureTask: async (task) => {
      calls.push(task.url);
      if (task.url.endsWith("/1")) await gate;
      if (task.url.endsWith("/bad")) throw new Error("blocked");
      return { ok: true };
    },
  });
  const tasks = [
    { url: "https://x.test/1", company: "A", role: "r1", layer: "new" },
    { url: "https://x.test/1", company: "A", role: "r1", layer: "new" },
    { url: "https://x.test/bad", company: "B", role: "r2", layer: "applied" },
    { url: "not-a-url", company: "C" },
    { url: "https://x.test/2", company: "D", role: "r3", layer: "applied" },
  ];
  const snap = manager.start(tasks);
  assert.equal(snap.state, "running");
  assert.equal(snap.total, 3);
  assert.equal(snap.completed, 0);
  // 运行中重复 start 不重开
  manager.start([{ url: "https://x.test/other" }]);
  assert.equal(manager.status().total, 3);
  manager.pause();
  release();
  await tick();
  await tick();
  const paused = manager.status();
  assert.equal(paused.state, "paused");
  assert.equal(paused.completed, 1);
  assert.equal(paused.succeeded, 1);
  assert.equal(paused.failed, 0);
  assert.equal(paused.current, null);
  manager.pause();
  assert.equal(manager.status().state, "paused");
  manager.resume();
  await tick();
  await tick();
  await tick();
  const done = manager.status();
  assert.equal(done.state, "done");
  assert.equal(done.completed, 3);
  assert.equal(done.succeeded, 2);
  assert.equal(done.failed, 1);
  assert.equal(done.errors[0].url, "https://x.test/bad");
  assert.deepEqual(calls, ["https://x.test/1", "https://x.test/bad", "https://x.test/2"]);
  assert.ok(done.finishedAt);
});

test("CaptureManager.one 直接返回成功或失败", async () => {
  const manager = createCaptureManager({
    captureTask: async (t) => {
      if (t.url.endsWith("/x")) throw new Error("nope");
      return { location: "郑州" };
    },
  });
  assert.deepEqual(await manager.one({ url: "https://x.test/ok" }), { ok: true, result: { location: "郑州" } });
  assert.deepEqual(await manager.one({ url: "https://x.test/x" }), { ok: false, error: "nope" });
});
