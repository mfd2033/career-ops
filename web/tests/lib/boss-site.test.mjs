// site-boss 适配对象契约测试（CO-69 聊天操作行部分）。
//
// BOSS 聊天页 /web/geek/chat 不是职位页，职位 URL 由后台主世界读 chatStore 后
// 用 encryptJobId 拼回规范地址；这里钉住路径判定、URL 拼装与站点钩子契约。
//
// Run:  node --test tests/lib/boss-site.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "site-boss.js")).href);
const { BOSS_SITE, isChatPath, bossChatUrl } = mod.default ?? mod;

test("isChatPath: 只认 /web/geek/chat 及其子路径", () => {
  assert.equal(isChatPath("/web/geek/chat"), true);
  assert.equal(isChatPath("/web/geek/chat/"), true);
  assert.equal(isChatPath("/web/geek/chat/abc"), true);
  assert.equal(isChatPath("/web/geek/jobs"), false);
  assert.equal(isChatPath("/web/geek/recommend"), false);
  assert.equal(isChatPath("/job_detail/abc.html"), false);
  assert.equal(isChatPath(""), false);
  assert.equal(isChatPath(null), false);
});

test("bossChatUrl: encryptJobId 拼回规范职位 URL，非法值返回空串", () => {
  assert.equal(bossChatUrl("abcDEF123_-="), "https://www.zhipin.com/job_detail/abcDEF123_-=.html");
  assert.equal(bossChatUrl("  abc123  "), "https://www.zhipin.com/job_detail/abc123.html");
  assert.equal(bossChatUrl(""), "");
  assert.equal(bossChatUrl(null), "");
  assert.equal(bossChatUrl("a/b"), "");
  assert.equal(bossChatUrl("a b"), "");
});

test("BOSS_SITE: 聊天操作行钩子已声明（CO-69）", () => {
  assert.equal(typeof BOSS_SITE.chatMount, "function");
  assert.equal(typeof BOSS_SITE.chatKey, "function");
  assert.equal(typeof BOSS_SITE.resolveChatJob, "function");
});
