// 聊天跳转入口（💬）纯口径：职位 URL → 四家平台之一与入口形态。
// Run:  node --test web/tests/lib/followup-chat.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chatJumpForUrl, chatQrContentForUrl, CHAT_SITES } from "../../src/lib/followup-chat.mjs";

const OFFICIAL_51JOB_QR = (jobId) =>
  `https://app.51job.com/?c=pc_myjobhr_app&deeplink=qiancheng%3A%2F%2Fhome%2Fshow_job_info%3Fjobid%3D${jobId}`;

test("BOSS / 猎聘 / 智联 → 打开聊天窗口（open）", () => {
  assert.deepEqual(chatJumpForUrl("https://www.zhipin.com/job_detail/abc123.html"), { id: "boss", mode: "open" });
  assert.deepEqual(chatJumpForUrl("https://www.liepin.com/job/1971234567.shtml"), { id: "liepin", mode: "open" });
  assert.deepEqual(chatJumpForUrl("https://jobs.zhaopin.com/CC123456789J40000000000.htm"), { id: "zhaopin", mode: "open" });
  assert.deepEqual(chatJumpForUrl("https://www.zhaopin.com/jobdetail/123.htm"), { id: "zhaopin", mode: "open" });
});

test("前程无忧 → 扫码（qr）：网页端没有聊天窗口", () => {
  assert.deepEqual(chatJumpForUrl("https://jobs.51job.com/zhengzhou/158000001.html"), { id: "51job", mode: "qr" });
  assert.deepEqual(chatJumpForUrl("https://we.51job.com/pc/job-detail?jobId=123"), { id: "51job", mode: "qr" });
});

test("51job 二维码内容 = 官方「来 App 与 HR 沟通」深链，不是职位网页链接", () => {
  // 与 cupid.51job.com/open/noauth/hr/card 返回的 jobScheme 逐字一致
  assert.equal(chatQrContentForUrl("https://jobs.51job.com/all/171865790.html"), OFFICIAL_51JOB_QR("171865790"));
  // 带追踪参数的链接同样能取出 jobId
  assert.equal(
    chatQrContentForUrl("https://jobs.51job.com/all/171865790.html?s=mysq_sq_sqlb&t=0"),
    OFFICIAL_51JOB_QR("171865790"),
  );
  // 新版详情页的 ?jobId= 也认
  assert.equal(chatQrContentForUrl("https://we.51job.com/pc/job-detail?jobId=172429921"), OFFICIAL_51JOB_QR("172429921"));
  // 解出来的 deeplink 应是 qiancheng:// 职位页
  const deeplink = new URL(chatQrContentForUrl("https://jobs.51job.com/all/174254211.html")).searchParams.get("deeplink");
  assert.equal(deeplink, "qiancheng://home/show_job_info?jobid=174254211");
});

test("51job 链接里提不出职位编号时退回职位链接本身；其它平台没有二维码内容", () => {
  assert.equal(chatQrContentForUrl("https://www.51job.com/"), "https://www.51job.com/");
  assert.equal(chatQrContentForUrl("https://www.zhipin.com/job_detail/abc.html"), "");
  assert.equal(chatQrContentForUrl("https://careers.tencent.com/job/1"), "");
  assert.equal(chatQrContentForUrl(""), "");
});

test("其它来源、非法地址、空值一律没有入口（null）", () => {
  for (const url of [
    "https://careers.tencent.com/job/123",
    "https://boards.greenhouse.io/acme/jobs/1",
    "https://www.lagou.com/wn/jobs/123.html",
    "https://notzhipin.com/job_detail/1.html",
    "ftp://www.zhipin.com/job_detail/1.html",
    "not a url",
    "",
    null,
    undefined,
  ]) {
    assert.equal(chatJumpForUrl(url), null, `${String(url)} 不该有聊天入口`);
  }
});

test("平台表覆盖四家招聘平台，只有 51job 走扫码", () => {
  assert.deepEqual([...CHAT_SITES].sort(), ["51job", "boss", "liepin", "zhaopin"]);
  for (const id of CHAT_SITES) {
    const sample = {
      boss: "https://www.zhipin.com/job_detail/1.html",
      liepin: "https://www.liepin.com/job/1.shtml",
      zhaopin: "https://jobs.zhaopin.com/1.htm",
      "51job": "https://jobs.51job.com/1.html",
    }[id];
    const jump = chatJumpForUrl(sample);
    assert.equal(jump?.id, id);
    assert.equal(jump?.mode, id === "51job" ? "qr" : "open");
  }
});
