// inline JD 地点补齐回归测试（2026-12-26）。
// 症状：#1998/#1996/#2029 用扩展 inline(DOM) 评估时，JD 文本只带标题/薪资/正文，
// 工作地点没有进入评估输入，报告与地图都拿不到地点。
// 约束：三站（BOSS/智联/猎聘）的详情页提取与卡片抓取解析都必须带上「工作地点：…」。

import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const bossMod = await import(pathToFileURL(join(ROOT, "extension", "site-boss.js")).href);
const zpMod = await import(pathToFileURL(join(ROOT, "extension", "site-zhaopin.js")).href);
const lpMod = await import(pathToFileURL(join(ROOT, "extension", "site-liepin.js")).href);

const { readJdFromDoc } = bossMod.default ?? bossMod;
const { extractLocationFromRoot: zpLocationFromRoot, parseDetailHtml: zpParseDetailHtml } = zpMod.default ?? zpMod;
const {
  extractWorkLocationFromText: lpLocationFromText,
  extractLocationFromRoot: lpLocationFromRoot,
  extractDetailJd: lpExtractDetailJd,
  parseDetailHtml: lpParseDetailHtml,
} = lpMod.default ?? lpMod;

function element(text) {
  return { textContent: text, innerText: text };
}

test("BOSS readJdFromDoc：卡片抓取的 JD 文本包含工作地点", () => {
  const doc = {
    querySelector(sel) {
      if (sel.includes("h1")) return element("产品经理");
      if (sel.includes("salary")) return element("9-14K");
      if (sel.includes("text-city")) return element("郑州·金水区");
      if (sel.includes("job-sec-text")) return element("岗位职责：" + "负责产品规划与落地。".repeat(8));
      return null;
    },
  };
  const jd = readJdFromDoc(doc);
  assert.match(jd.text, /^工作地点：郑州·金水区$/m);
  assert.ok(jd.hasDesc);
});

test("智联 extractLocationFromRoot：读取工作地点卡片", () => {
  const root = {
    querySelector(sel) {
      if (sel.includes("job-location")) return element("工作地点\n郑州中原区国弘大厦B座17楼");
      return null;
    },
    querySelectorAll() {
      return [];
    },
    body: element(""),
  };
  assert.equal(zpLocationFromRoot(root), "郑州中原区国弘大厦B座17楼");
});

test("智联 parseDetailHtml：卡片抓取的 JD 文本包含工作地点", () => {
  const prevDOMParser = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString() {
      return {
        querySelector(sel) {
          if (sel === "h1") return element("技术副总监");
          if (sel.includes("summary-planes__salary")) return element("1.5-2万");
          if (sel.includes("job-location")) return element("工作地点\n郑州中原区国弘大厦B座17楼");
          if (sel.includes("describtion-card")) return element("岗位职责：" + "负责研发管理。".repeat(10));
          return null;
        },
        querySelectorAll() {
          return [];
        },
        body: element(""),
      };
    }
  };
  try {
    const jd = zpParseDetailHtml("<html></html>");
    assert.match(jd.text, /^工作地点：郑州中原区国弘大厦B座17楼$/m);
  } finally {
    globalThis.DOMParser = prevDOMParser;
  }
});

test("猎聘 extractWorkLocationFromText：读取职位地址标签", () => {
  assert.equal(lpLocationFromText("高级产品经理\n20-30k\n职位地址：郑州-金水区\n职位描述"), "郑州-金水区");
  assert.equal(lpLocationFromText("工作地点\n郑州郑东新区"), "郑州郑东新区");
});

test("猎聘 extractLocationFromRoot：读取结构化地址区块", () => {
  const root = {
    querySelector(sel) {
      if (sel.includes("job-address")) return element("职位地址：郑州-金水区");
      return null;
    },
    body: element(""),
  };
  assert.equal(lpLocationFromRoot(root), "郑州-金水区");
});

test("猎聘 parseDetailHtml：卡片抓取的 JD 文本包含工作地点", () => {
  const prevDOMParser = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString() {
      return {
        querySelector(sel) {
          if (sel.includes("name-box")) return element("高级产品经理");
          if (sel.includes("salary")) return element("20-30k");
          if (sel.includes("job-address")) return element("职位地址：郑州-金水区");
          if (sel.includes("job-intro-content")) return element("岗位职责：" + "负责产品设计。".repeat(10));
          return null;
        },
        body: element(""),
      };
    }
  };
  try {
    const jd = lpParseDetailHtml("<html></html>");
    assert.match(jd.text, /^工作地点：郑州-金水区$/m);
  } finally {
    globalThis.DOMParser = prevDOMParser;
  }
});

test("猎聘 extractDetailJd：详情页 inline JD 文本包含工作地点", () => {
  const prevDocument = globalThis.document;
  globalThis.document = {
    querySelector(sel) {
      if (sel.includes("name-box")) return element("高级产品经理");
      if (sel.includes("salary")) return element("20-30k");
      if (sel.includes("job-address")) return element("职位地址：郑州-金水区");
      if (sel.includes("job-intro-content")) return element("岗位职责：" + "负责产品设计。".repeat(10));
      return null;
    },
    querySelectorAll() {
      return [];
    },
    body: element(""),
  };
  try {
    const jd = lpExtractDetailJd();
    assert.match(jd.text, /^工作地点：郑州-金水区$/m);
  } finally {
    globalThis.document = prevDocument;
  }
});
