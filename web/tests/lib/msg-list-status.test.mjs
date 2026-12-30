// 消息列表行状态胶囊接线守卫。
//
// 背景：三站消息列表的已评估行原本只画分数胶囊，看不出投递进度（已评估 / 已申请 /
// 面试中……）。状态数据来自 /api/report-status 的 tracker 状态码，中文标签走
// detail-panel-pure 的 STATUS_DICT，改状态复用列表卡同一条写回链路。
//
// Run:  node --test tests/lib/msg-list-status.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const CORE = readFileSync(new URL("../../../extension/core.js", import.meta.url), "utf8");

function bodyOf(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  const brace = src.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${name}`);
}

test("renderMsgList：把 tracker 状态传进 msgRowView，并按状态/分数两枚胶囊判空", () => {
  const body = bodyOf(CORE, "renderMsgList");
  assert.match(body, /status: st\.full \? statusForChips\(st\.full\) : null/);
  assert.match(body, /!view\.chips\.status && !view\.chips\.score/);
});

test("paintMsgAction：按状态在前、分数在后的顺序画两枚胶囊", () => {
  const body = bodyOf(CORE, "paintMsgAction");
  assert.match(body, /if \(view\.chips\)/);
  assert.match(body, /\["status", view\.chips\.status\]/);
  assert.match(body, /\["score", view\.chips\.score\]/);
  assert.match(body, /paintMsgChip\(action, kind, chip\)/);
});

test("paintMsgChip：状态胶囊可点开九态菜单并写回 tracker", () => {
  const body = bodyOf(CORE, "paintMsgChip");
  assert.match(body, /kind === "status" && !!chip\.editable/);
  assert.match(body, /toggleStatusMenu\(el, chip\.raw/);
  assert.match(body, /writeCardStatus\(st\.fullKey, raw, \{ undoable: true, company: res\.company \|\| "" \}\)/);
  assert.match(body, /openReport\(reportNum\)/);
});

test("消息行胶囊类名加 career-chip- 前缀，且 CSS 锁住宽度防 BOSS .status 同名样式压扁", () => {
  const body = bodyOf(CORE, "paintMsgChip");
  assert.match(body, /career-chip career-chip-\$\{kind\}/);
  assert.doesNotMatch(body, /career-chip \$\{kind\}/);
  const css = bodyOf(CORE, "ensureMsgCss");
  assert.match(css, /\.career-chip\{[^}]*flex:0 0 auto;width:auto;/);
});
