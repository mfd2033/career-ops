// card-status-pure 纯逻辑单测：列表卡「状态胶囊 + 分数胶囊」的组合规则。
//
// 三站共用一套胶囊，真正会出错的地方只有几条：临时态顶掉状态胶囊、状态胶囊的
// 可编辑判定（有 tracker 行号才写回得去）、↗ 只出现在可点的临时态上、完整评估
// 压过快评。这些分支在真实招聘站页面上几乎没法稳定复现（要等评估真进池、又要抢
// 在卡片重渲染的同一帧里观察），所以全在纯函数上钉住。
//
// Run:  node --test web/tests/lib/card-status-pure.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const mod = await import(pathToFileURL(join(ROOT, "extension", "card-status-pure.js")).href);
const {
  RUN_RUNNING_COLOR,
  RUN_QUEUED_COLOR,
  RUN_LINK_SUFFIX,
  EVAL_POLL_MAX_TRIES,
  isRunState,
  statusChip,
  scoreChip,
  cardChips,
  chipFingerprint,
  cardEvalGate,
  evalPollVerdict,
  evalButtonState,
  chatBarView,
  msgRowView,
  msgRowFingerprint,
  msgBulkView,
  msgBulkSummary,
  MSG_EVAL_BTN_COLOR,
  MSG_OFFLINE_TEXT,
  MSG_OFFLINE_TITLE,
  MSG_BULK_TEXT,
} = mod.default ?? mod;

const RUN_ID = "3f2b8c1e-9d4a-4c77-8f10-2a5b6c7d8e9f";
const status = (raw, text, color, reportNum = "42") => ({ raw, text, color, reportNum });
const score = (text, color = "#00c68d", reportNum = "42") => ({ text, color, reportNum });
const quick = (score_, color = "#7c5cff") => ({ score: score_, grade: "值得聊", reason: "岗位对口", color });

// ---- isRunState ----------------------------------------------------------

test("isRunState：只认 running / queued，大小写与空白归一", () => {
  assert.equal(isRunState("running"), "running");
  assert.equal(isRunState(" QUEUED "), "queued");
  assert.equal(isRunState("finished"), null);
  assert.equal(isRunState(""), null);
  assert.equal(isRunState(null), null);
  assert.equal(isRunState(undefined), null);
});

// ---- 状态胶囊：临时态优先 ------------------------------------------------

test("评估中：顶掉 tracker 状态、可点、带 ↗ 后缀与 runId，且不可改状态", () => {
  const chip = statusChip({ status: status("Applied", "已申请", "#3370ff"), run: { status: "running", runId: RUN_ID } });
  assert.equal(chip.kind, "run");
  assert.equal(chip.text, "评估中" + RUN_LINK_SUFFIX);
  assert.equal(chip.color, RUN_RUNNING_COLOR);
  assert.equal(chip.clickable, true);
  assert.equal(chip.editable, false, "临时态点击去 Worker，不提供改状态");
  assert.equal(chip.runId, RUN_ID);
});

test("排队中：同样顶掉状态、可点，取中性灰", () => {
  const chip = statusChip({ status: status("Applied", "已申请", "#3370ff"), run: { status: "queued", runId: RUN_ID } });
  assert.equal(chip.text, "排队中" + RUN_LINK_SUFFIX);
  assert.equal(chip.color, RUN_QUEUED_COLOR);
  assert.equal(chip.clickable, true);
});

test("run 状态认不出（finished 之类）→ 退回 tracker 状态，不显示临时态", () => {
  const chip = statusChip({ status: status("Applied", "已申请", "#3370ff"), run: { status: "done", runId: RUN_ID } });
  assert.equal(chip.kind, "status");
  assert.equal(chip.text, "已申请");
  assert.equal(chip.clickable, false);
});

// ---- 状态胶囊：哪些不出 --------------------------------------------------

test("Evaluated 也出状态胶囊，带 raw / reportNum 供菜单写回", () => {
  for (const raw of ["Evaluated", "evaluated"]) {
    const chip = statusChip({ status: status(raw, "已评估", "#6ea8fe") });
    assert.equal(chip.kind, "status", raw);
    assert.equal(chip.text, "已评估", raw);
    assert.equal(chip.color, "#6ea8fe", raw);
    assert.equal(chip.raw, raw, raw);
    assert.equal(chip.editable, true, raw);
    assert.equal(chip.reportNum, "42", raw);
    assert.equal(chip.title, "点击修改状态", raw);
  }
});

test("拿不到 tracker 行号 → 状态照显示，但不可编辑", () => {
  const chip = statusChip({ status: status("Applied", "已申请", "#3370ff", null) });
  assert.equal(chip.text, "已申请");
  assert.equal(chip.editable, false);
  assert.equal(chip.reportNum, null);
  assert.match(chip.title, /状态：Applied/);
});

test("tracker 行没有状态值 / 没有 tracker 行 → 不出状态胶囊", () => {
  assert.equal(statusChip({ status: null }), null);
  assert.equal(statusChip({ status: status("   ", "已评估", "#8a8f98") }), null);
  assert.equal(statusChip({}), null);
});

test("其它规范状态：照字典文案取色，可编辑但不可点跳转", () => {
  for (const [raw, text, color] of [
    ["Applied", "已申请", "#3370ff"],
    ["Responded", "已回复", "#00b8d9"],
    ["Interview", "面试中", "#f5a623"],
    ["Offer", "录用通知", "#14b8a6"],
    ["SKIP", "跳过", "#8a8f98"],
  ]) {
    const chip = statusChip({ status: status(raw, text, color) });
    assert.equal(chip.text, text, raw);
    assert.equal(chip.color, color, raw);
    assert.equal(chip.raw, raw, raw);
    assert.equal(chip.editable, true, raw);
    assert.equal(chip.clickable, false, raw);
    assert.equal(chip.runId, undefined, raw);
    assert.ok(!chip.text.includes("↗"), `${raw} 不可点跳转就不该带 ↗`);
  }
});

// ---- 分数胶囊 ------------------------------------------------------------

test("完整评估：文本照抄 tracker（4.3/5），可点开报告", () => {
  const chip = scoreChip({ score: score("4.3/5", "#00c68d", "42") });
  assert.equal(chip.text, "4.3/5");
  assert.equal(chip.color, "#00c68d");
  assert.equal(chip.clickable, true);
  assert.equal(chip.reportNum, "42");
});

test("报告号缺失 → 分数照显示但不可点（没有报告可开）", () => {
  const chip = scoreChip({ score: score("4.3/5", "#00c68d", null) });
  assert.equal(chip.clickable, false);
  assert.equal(chip.reportNum, null);
});

test("快评：补 /5、保留紫色通道色、不可点", () => {
  const chip = scoreChip({ quick: quick(4) });
  assert.equal(chip.text, "4/5");
  assert.equal(chip.color, "#7c5cff");
  assert.equal(chip.clickable, false);
  assert.equal(chip.reportNum, null);
  assert.match(chip.title, /值得聊/);
});

test("快评 0 分也算有值（不能被 falsy 当成缺值）", () => {
  assert.equal(scoreChip({ quick: quick(0) }).text, "0/5");
});

test("完整评估优先于快评（两者都在时只出评估分）", () => {
  const chip = scoreChip({ score: score("4.3/5", "#00c68d", "42"), quick: quick(3) });
  assert.equal(chip.text, "4.3/5");
  assert.equal(chip.color, "#00c68d");
});

test("两者都没有 → 没有分数胶囊", () => {
  assert.equal(scoreChip({}), null);
  assert.equal(scoreChip({ score: { text: "  " }, quick: { score: null } }), null);
});

// ---- 组合：cardChips -----------------------------------------------------

test("评估过但状态为空：只有分数胶囊（不额外贴「已评估」）", () => {
  const chips = cardChips({ status: null, score: score("4.3/5", "#f5a623", "7") });
  assert.equal(chips.status, null);
  assert.equal(chips.score.text, "4.3/5");
});

test("已申请 + 分数：状态在左、分数在右", () => {
  const chips = cardChips({ status: status("Applied", "已申请", "#3370ff"), score: score("3.5/5", "#f5a623", "9") });
  assert.deepEqual(
    [chips.status.text, chips.score.text],
    ["已申请", "3.5/5"],
  );
});

test("评估中：临时态可点，分数胶囊仍在（评估中不该丢掉上一次的分）", () => {
  const chips = cardChips({
    status: status("Applied", "已申请", "#3370ff"),
    score: score("3.5/5", "#f5a623", "9"),
    run: { status: "running", runId: RUN_ID },
  });
  assert.equal(chips.status.kind, "run");
  assert.equal(chips.status.clickable, true);
  assert.equal(chips.score.text, "3.5/5");
});

test("未评估的卡片：两颗胶囊都没有（操作区只剩按钮）", () => {
  assert.deepEqual(cardChips({}), { status: null, score: null });
});

// ---- 指纹：原地重绘的短路条件 --------------------------------------------

test("指纹对同内容稳定、对内容变化敏感", () => {
  const a = cardChips({ status: status("Applied", "已申请", "#3370ff") });
  const b = cardChips({ status: status("Applied", "已申请", "#3370ff") });
  assert.equal(chipFingerprint(a), chipFingerprint(b), "同样输入必须同指纹，否则每次 observer 都重建节点");

  const c = cardChips({ status: status("Interview", "面试中", "#f5a623") });
  assert.notEqual(chipFingerprint(a), chipFingerprint(c));

  const run = cardChips({ run: { status: "running", runId: RUN_ID } });
  const queued = cardChips({ run: { status: "queued", runId: RUN_ID } });
  assert.notEqual(chipFingerprint(run), chipFingerprint(queued), "评估中 → 排队中要重绘");
});

test("指纹把「点了会去哪」纳入：换了 runId 必须重绘", () => {
  const a = cardChips({ run: { status: "running", runId: RUN_ID } });
  const b = cardChips({ run: { status: "running", runId: RUN_ID.replace("3f2b", "aaaa") } });
  assert.notEqual(chipFingerprint(a), chipFingerprint(b));
});

test("指纹纳入可编辑性：同一文案，有行号与无行号必须区分", () => {
  const withNum = cardChips({ status: status("Applied", "已申请", "#3370ff") });
  const withoutNum = cardChips({ status: status("Applied", "已申请", "#3370ff", null) });
  assert.notEqual(chipFingerprint(withNum), chipFingerprint(withoutNum));
});

test("指纹不纳入 title 之类提示文案（不可见变化不必重绘）", () => {
  const base = { kind: "score", text: "4.3/5", color: "#00c68d", clickable: true, reportNum: "42" };
  assert.equal(
    chipFingerprint({ status: null, score: { ...base, title: "" } }),
    chipFingerprint({ status: null, score: { ...base, title: "换了个提示" } }),
  );
});

// ---- 点击闸门：完整评估同 URL 单飞（2026-11-10 改版） ----------------------
//
// 服务端全局并发池满员时 FIFO 入队（ADR-0014），卡片凭 /api/active-runs 出
// 「排队中」胶囊 —— 扩展不再全局单飞，第二张卡的「评估」必须放行。闸门只挡：
//   • 按钮自身禁用（文案就是「评估中…」）—— 静默，可见状态已足够；
//   • 同一 URL 已在评估（另一张卡 / 按钮被站点重渲染重建后 disabled 丢失）—— 必须开口。

test("cardEvalGate：同 URL 已在飞 → 挡下并给可读 toast", () => {
  const gate = cardEvalGate({ urlInFlight: true });
  assert.equal(gate.allow, false);
  assert.ok(gate.toast && gate.toast.includes("评估"), "toast 必须解释为什么点不动");
});

test("cardEvalGate：空闲 → 放行、不说话（其他卡在飞也不再挡）", () => {
  assert.deepEqual(cardEvalGate({}), { allow: true, toast: null });
  assert.deepEqual(cardEvalGate(null), { allow: true, toast: null });
});

test("cardEvalGate：按钮自身禁用 → 挡下但不再 toast（按钮已显示评估中）", () => {
  const gate = cardEvalGate({ btnDisabled: true });
  assert.equal(gate.allow, false);
  assert.equal(gate.toast, null);
});

test("cardEvalGate：按钮禁用优先于同 URL 在飞（都挡下，安静）", () => {
  const gate = cardEvalGate({ btnDisabled: true, urlInFlight: true });
  assert.equal(gate.allow, false);
  assert.equal(gate.toast, null);
});

test("cardEvalGate：脏值按布尔归一，truthy 即挡下", () => {
  assert.equal(cardEvalGate({ urlInFlight: 1 }).allow, false);
  assert.equal(cardEvalGate({ urlInFlight: "yes" }).allow, false);
  assert.equal(cardEvalGate({ urlInFlight: 0 }).allow, true);
});

// ---- 收尾轮询裁决：到期必须解锁按钮（不能只停轮询） -------------------------
//
// 回归点：轮询 240 次（12min）到期若只 stopEvalPoll，cardEvalInFlight 永久为 true，
// 之后所有卡片的「评估」点击永远无反应 —— 必须同时 settle（解锁）并告知用户。

test("evalPollVerdict：未到期 → 不停、不解锁", () => {
  assert.deepEqual(evalPollVerdict(EVAL_POLL_MAX_TRIES - 1), { stop: false, settle: false, toast: null, reset: false });
  assert.deepEqual(evalPollVerdict(0), { stop: false, settle: false, toast: null, reset: false });
});

test("evalPollVerdict：到期 → 停轮询 + 解锁按钮 + 告知用户", () => {
  const v = evalPollVerdict(EVAL_POLL_MAX_TRIES);
  assert.equal(v.stop, true);
  assert.equal(v.settle, true, "到期必须解锁，否则单飞锁永久卡死");
  assert.ok(v.toast && v.toast.includes("评估"), "toast 必须解释按钮为什么自己恢复了");
});

test("evalPollVerdict：脏 tries 不误停", () => {
  for (const bad of [null, undefined, NaN, -1, "abc"]) {
    assert.deepEqual(evalPollVerdict(bad), { stop: false, settle: false, toast: null, reset: false }, String(bad));
  }
});

test("evalPollVerdict：上限可覆盖（测试注入小上限即可验证到期分支）", () => {
  assert.deepEqual(evalPollVerdict(3, 3).stop, true);
  assert.deepEqual(evalPollVerdict(2, 3).stop, false);
});

// ---- 收尾轮询：任务仍在池里就续期（2026-11-11 智联实测） --------------------
//
// 回归点：12min 上限按墙上时间算，但单槽 FIFO 队列的排队时长只取决于积压。
// 实测一次评估 16:59:18 入队、17:48:43 才起跑（排队 49.4min），同批派发的卡片
// 在任务仍合法排队时就被弹「等待评估结果超时」。上限只该回答「既不在池里、
// 又没有报告」这一种失联。

test("evalPollVerdict：任务仍在池里（running/queued）→ 不判到期，只回 reset", () => {
  const v = evalPollVerdict(EVAL_POLL_MAX_TRIES, undefined, true);
  assert.equal(v.stop, false);
  assert.equal(v.settle, false, "续期不能顺手解锁按钮");
  assert.equal(v.toast, null, "续期不该弹任何提示");
  assert.equal(v.reset, true, "必须清零计数，否则下一 tick 立刻又撞上限");
});

test("evalPollVerdict：远超上限也照样续期（排队 49min 的真实场景）", () => {
  const v = evalPollVerdict(EVAL_POLL_MAX_TRIES * 20, undefined, true);
  assert.equal(v.stop, false);
  assert.equal(v.reset, true);
});

test("evalPollVerdict：离开池子后从零重新计，累计满上限才到期", () => {
  assert.equal(evalPollVerdict(1, 3, false).reset, false, "不在池里不进续期分支");
  assert.equal(evalPollVerdict(2, 3, false).stop, false);
  assert.equal(evalPollVerdict(3, 3, false).stop, true);
});

test("evalPollVerdict：runActive 脏值按布尔归一（0/空串/undefined 都不续期）", () => {
  for (const falsy of [0, "", undefined, null]) {
    assert.equal(evalPollVerdict(EVAL_POLL_MAX_TRIES, undefined, falsy).stop, true, String(falsy));
  }
});

// ---- 评估按钮状态派生（2026-11-10 个人中心实测第二组缺陷） ------------------
//
// 胶囊吃 /api/active-runs 快照（刷新可重建），按钮却只吃页内内存 —— 实测出两条：
//   • 第一份评估在跑时刷新页面，按钮回到可点的「评估」，看起来什么都没发生；
//   • 点击时按钮硬编码「评估中…」，任务进池排队后也永远不跟着改成「排队中…」。
// 修法与胶囊同源：按钮态从同一份 run 快照派生，纯层钉住。

test("evalButtonState：快照 running → 禁用 + 评估中…（刷新后按钮恢复在跑态）", () => {
  assert.deepEqual(evalButtonState({ run: { status: "running", runId: RUN_ID } }), {
    disabled: true,
    text: "评估中…",
  });
});

test("evalButtonState：快照 queued → 禁用 + 排队中…（按钮跟胶囊同口径）", () => {
  assert.deepEqual(evalButtonState({ run: { status: "queued", runId: RUN_ID } }), {
    disabled: true,
    text: "排队中…",
  });
});

test("evalButtonState：无 run 且不在飞 → 可点「评估」", () => {
  assert.deepEqual(evalButtonState({}), { disabled: false, text: "评估" });
  assert.deepEqual(evalButtonState(null), { disabled: false, text: "评估" });
  assert.deepEqual(evalButtonState({ run: null, inFlight: false }), { disabled: false, text: "评估" });
});

test("evalButtonState：页内在飞（点击后、进池前）→ 乐观评估中…", () => {
  assert.deepEqual(evalButtonState({ inFlight: true }), { disabled: true, text: "评估中…" });
});

test("evalButtonState：快照优先于页内在飞（queued 不能被乐观态盖回评估中…）", () => {
  assert.deepEqual(
    evalButtonState({ run: { status: "queued", runId: RUN_ID }, inFlight: true }),
    { disabled: true, text: "排队中…" },
  );
});

test("evalButtonState：run 状态认不出（done 之类）→ 退回在飞/空闲口径", () => {
  assert.deepEqual(evalButtonState({ run: { status: "done", runId: RUN_ID }, inFlight: true }), {
    disabled: true,
    text: "评估中…",
  });
  assert.deepEqual(evalButtonState({ run: { status: "done", runId: RUN_ID } }), {
    disabled: false,
    text: "评估",
  });
});

// ---- 聊天操作行三态（CO-69） ----------------------------------------------
//
// 原型确认口径：已有评估只显示状态/分数胶囊（不显示快评/评估按钮）；未评估显示
// 快评/评估按钮；评估进行中状态位显示「评估中/排队中 ↗」且按钮禁用。

test("chatBarView：已有完整评估 → 两颗胶囊、不显示快评/评估按钮", () => {
  const view = chatBarView({
    full: true,
    status: status("Interview", "面试中", "#f5a623"),
    score: score("4.3/5", "#00c68d", "42"),
  });
  assert.equal(view.showOps, false);
  assert.equal(view.chips.status.kind, "status");
  assert.equal(view.chips.status.text, "面试中");
  assert.equal(view.chips.status.editable, true);
  assert.equal(view.chips.score.text, "4.3/5");
  assert.equal(view.chips.score.clickable, true);
  assert.equal(view.evalBtn.visible, false);
  assert.equal(view.quickBtn.visible, false);
});

test("chatBarView：未评估 → 无胶囊、两个按钮可点", () => {
  const view = chatBarView({});
  assert.equal(view.showOps, true);
  assert.equal(view.chips.status, null);
  assert.equal(view.chips.score, null);
  assert.deepEqual(view.evalBtn, { visible: true, disabled: false, text: "评估" });
  assert.deepEqual(view.quickBtn, { visible: true, disabled: false, text: "快评" });
});

test("chatBarView：仅有快评分 → 显示快评分胶囊，评估按钮仍可点", () => {
  const view = chatBarView({ quick: quick(4) });
  assert.equal(view.showOps, true);
  assert.equal(view.chips.status, null);
  assert.equal(view.chips.score.text, "4/5");
  assert.equal(view.chips.score.clickable, false);
  assert.equal(view.evalBtn.disabled, false);
});

test("chatBarView：评估进行中 → 状态位显示「评估中 ↗」，两按钮禁用", () => {
  const view = chatBarView({ run: { status: "running", runId: RUN_ID }, inFlight: true });
  assert.equal(view.showOps, true);
  assert.equal(view.chips.status.kind, "run");
  assert.equal(view.chips.status.text, "评估中" + RUN_LINK_SUFFIX);
  assert.equal(view.chips.status.clickable, true);
  assert.deepEqual(view.evalBtn, { visible: true, disabled: true, text: "评估中…" });
  assert.deepEqual(view.quickBtn, { visible: true, disabled: true, text: "快评" });
});

test("chatBarView：排队中 → 胶囊与按钮文案跟快照走", () => {
  const view = chatBarView({ run: { status: "queued", runId: RUN_ID } });
  assert.equal(view.chips.status.text, "排队中" + RUN_LINK_SUFFIX);
  assert.equal(view.evalBtn.disabled, true);
  assert.equal(view.evalBtn.text, "排队中…");
  assert.equal(view.quickBtn.disabled, true);
});

test("chatBarView：乐观在飞（尚无 runId）也显示评估中胶囊并禁用按钮", () => {
  const view = chatBarView({ run: { status: "running", runId: null }, inFlight: true });
  assert.equal(view.chips.status.kind, "run");
  assert.equal(view.chips.status.text, "评估中" + RUN_LINK_SUFFIX);
  assert.equal(view.evalBtn.disabled, true);
});

test("chatBarView：快评进行中 → 快评按钮禁用并显示「快评中…」，评估按钮不受影响", () => {
  const view = chatBarView({ quickInFlight: true });
  assert.deepEqual(view.quickBtn, { visible: true, disabled: true, text: "快评中…" });
  assert.deepEqual(view.evalBtn, { visible: true, disabled: false, text: "评估" });
});

// ---- 消息列表行紧凑视图（三站会话列表共用） --------------------------------
//
// 口径：已评估行显示状态胶囊（已评估 / 已申请 / 面试中……，有行号时可点改状态）+
// 分数胶囊（点击开报告）；未评估只显示绿色「评估」按钮；评估中/排队中按钮禁用并
// 分别显示「评估中…」「排队中…」。

test("msgRowView：已评估 + 状态 → 状态胶囊在前、分数胶囊在后，不显示评估按钮", () => {
  const view = msgRowView({
    full: true,
    status: status("Evaluated", "已评估", "#6ea8fe"),
    score: score("4.3/5", "#00c68d", "42"),
  });
  assert.equal(view.chips.status.kind, "status");
  assert.equal(view.chips.status.text, "已评估");
  assert.equal(view.chips.status.color, "#6ea8fe");
  assert.equal(view.chips.status.editable, true);
  assert.equal(view.chips.status.reportNum, "42");
  assert.equal(view.chips.score.kind, "score");
  assert.equal(view.chips.score.text, "4.3/5");
  assert.equal(view.chips.score.clickable, true);
  assert.equal(view.chips.score.reportNum, "42");
  assert.equal(view.showEvalBtn, false);
  assert.equal(view.btn, null);
});

test("msgRowView：已申请等 tracker 状态原样进状态胶囊", () => {
  const view = msgRowView({
    full: true,
    status: status("Applied", "已申请", "#3370ff"),
    score: score("4.1/5", "#00c68d", "12"),
  });
  assert.equal(view.chips.status.text, "已申请");
  assert.equal(view.chips.status.color, "#3370ff");
  assert.equal(view.chips.status.raw, "Applied");
});

test("msgRowView：状态胶囊缺 tracker 行号 → 只读，不可点改状态", () => {
  const view = msgRowView({
    full: true,
    status: status("Interview", "面试中", "#f5a623", null),
    score: null,
  });
  assert.equal(view.chips.status.editable, false);
  assert.equal(view.chips.status.reportNum, null);
});

test("msgRowView：已评估但无状态码 / 无分数 → 两个胶囊都空，不退回评估按钮", () => {
  const view = msgRowView({ full: true, score: null });
  assert.equal(view.chips.status, null);
  assert.equal(view.chips.score, null);
  assert.equal(view.showEvalBtn, false);
  assert.equal(view.btn, null);
});

test("msgRowView：已评估但分数缺失 → 状态胶囊仍显示", () => {
  const view = msgRowView({
    full: true,
    status: status("Applied", "已申请", "#3370ff"),
    score: null,
  });
  assert.equal(view.chips.status.text, "已申请");
  assert.equal(view.chips.score, null);
  assert.equal(view.showEvalBtn, false);
});

test("msgRowView：未评估 → 只出绿色「评估」按钮，可点", () => {
  const view = msgRowView({});
  assert.equal(view.chips.status, null);
  assert.equal(view.chips.score, null);
  assert.equal(view.showEvalBtn, true);
  assert.deepEqual(view.btn, {
    disabled: false,
    text: "评估",
    color: MSG_EVAL_BTN_COLOR,
    running: false,
  });
});

test("msgRowView：评估中/页内在飞 → 按钮禁用、评估中…、进行中蓝", () => {
  for (const input of [
    { run: { status: "running", runId: RUN_ID } },
    { inFlight: true },
    { run: { status: "running", runId: null }, inFlight: true },
  ]) {
    const view = msgRowView(input);
    assert.equal(view.showEvalBtn, true);
    assert.equal(view.btn.disabled, true);
    assert.equal(view.btn.text, "评估中…");
    assert.equal(view.btn.color, RUN_RUNNING_COLOR);
    assert.equal(view.btn.running, true);
  }
});

test("msgRowView：排队中 → 禁用、排队中…、排队灰，且优先于页内在飞", () => {
  const view = msgRowView({ run: { status: "queued", runId: RUN_ID }, inFlight: true });
  assert.equal(view.btn.disabled, true);
  assert.equal(view.btn.text, "排队中…");
  assert.equal(view.btn.color, RUN_QUEUED_COLOR);
  assert.equal(view.btn.running, false);
});

test("msgRowView：已评估时即使有 run/在飞也只保留胶囊", () => {
  const view = msgRowView({
    full: true,
    status: status("Evaluated", "已评估", "#6ea8fe"),
    score: score("3.4/5", "#f5a623", "7"),
    run: { status: "running", runId: RUN_ID },
    inFlight: true,
  });
  assert.equal(view.chips.score.text, "3.4/5");
  assert.equal(view.chips.status.text, "已评估");
  assert.equal(view.showEvalBtn, false);
  assert.equal(view.btn, null);
});

test("msgRowFingerprint：同输入稳定、对状态与分数变化敏感", () => {
  const idle = msgRowView({});
  assert.equal(msgRowFingerprint(idle), msgRowFingerprint(msgRowView({})), "同内容必须同指纹，否则 observer 反复重建");
  assert.notEqual(msgRowFingerprint(idle), msgRowFingerprint(msgRowView({ inFlight: true })));
  assert.notEqual(
    msgRowFingerprint(msgRowView({ inFlight: true })),
    msgRowFingerprint(msgRowView({ run: { status: "queued", runId: RUN_ID } })),
  );
  const scored = msgRowView({ full: true, score: score("4.3/5", "#00c68d", "42") });
  const otherScore = msgRowView({ full: true, score: score("3.4/5", "#f5a623", "7") });
  assert.notEqual(msgRowFingerprint(scored), msgRowFingerprint(otherScore));
  assert.equal(msgRowFingerprint(scored), msgRowFingerprint(msgRowView({ full: true, score: score("4.3/5", "#00c68d", "42") })));
  const evaluated = msgRowView({
    full: true,
    status: status("Evaluated", "已评估", "#6ea8fe"),
    score: score("4.3/5", "#00c68d", "42"),
  });
  const applied = msgRowView({
    full: true,
    status: status("Applied", "已申请", "#3370ff"),
    score: score("4.3/5", "#00c68d", "42"),
  });
  assert.notEqual(msgRowFingerprint(evaluated), msgRowFingerprint(applied), "状态变化必须改变指纹");
});

test("msgRowView：未评估且已下线 → 不出评估按钮，改为只读「职位已下线」", () => {
  const view = msgRowView({ offline: true });
  assert.equal(view.chips.status, null);
  assert.equal(view.chips.score, null);
  assert.equal(view.showEvalBtn, false);
  assert.equal(view.btn, null);
  assert.deepEqual(view.offline, { text: MSG_OFFLINE_TEXT, title: MSG_OFFLINE_TITLE });
});

test("msgRowView：已评估时即使职位已下线也只保留状态/分数胶囊", () => {
  const view = msgRowView({
    full: true,
    offline: true,
    status: status("Evaluated", "已评估", "#6ea8fe"),
    score: score("4.3/5", "#00c68d", "42"),
  });
  assert.equal(view.chips.status.text, "已评估");
  assert.equal(view.chips.score.text, "4.3/5");
  assert.equal(view.showEvalBtn, false);
  assert.equal(view.offline, null);
});

test("msgRowFingerprint：在线/下线切换会改变指纹", () => {
  assert.notEqual(msgRowFingerprint(msgRowView({})), msgRowFingerprint(msgRowView({ offline: true })));
});

test("msgBulkView：空闲态显示「全部评估」分段按钮，不显示进度与停止", () => {
  const idle = msgBulkView();
  assert.equal(idle.visible, true);
  assert.equal(idle.disabled, false);
  assert.equal(idle.showSplit, true);
  assert.equal(idle.showStop, false);
  assert.equal(idle.showSpin, false);
  assert.equal(idle.tone, "idle");
  assert.equal(idle.text, MSG_BULK_TEXT);
});

test("msgBulkView：加载 / 检查 / 评估三个阶段显示进度与停止", () => {
  const loading = msgBulkView({ phase: "loading", loaded: 12 });
  assert.equal(loading.visible, true);
  assert.equal(loading.showSplit, false);
  assert.equal(loading.showStop, true);
  assert.equal(loading.showSpin, true);
  assert.equal(loading.text, "加载会话中… 12 条");

  const checking = msgBulkView({ phase: "checking", checked: 3, total: 10 });
  assert.equal(checking.text, "检查会话 3/10");
  assert.equal(checking.showStop, true);

  const evaluating = msgBulkView({ phase: "evaluating", done: 1, total: 4 });
  assert.equal(evaluating.text, "评估中 1/4");
  assert.equal(evaluating.showSplit, false);

  const evaluatingUnknown = msgBulkView({ phase: "evaluating", done: 0, total: 0 });
  assert.equal(evaluatingUnknown.text, "评估中…");
});

test("msgBulkView：解析职位阶段显示已解析数并可停止", () => {
  const resolving = msgBulkView({ phase: "resolving", resolved: 40, total: 230 });
  assert.equal(resolving.visible, true);
  assert.equal(resolving.busy, true);
  assert.equal(resolving.showStop, true);
  assert.equal(resolving.showSpin, true);
  assert.equal(resolving.text, "解析职位 40/230");
  const clamped = msgBulkView({ phase: "resolving", resolved: 300, total: 230 });
  assert.equal(clamped.text, "解析职位 230/230");
});

test("msgBulkView：汇总态只显示一行文字，不再显示停止与分段按钮", () => {
  const done = msgBulkView({ phase: "summary", tone: "done", text: "完成：评估 2 · 跳过 1", title: "明细" });
  assert.equal(done.visible, true);
  assert.equal(done.showSplit, false);
  assert.equal(done.showStop, false);
  assert.equal(done.showSpin, false);
  assert.equal(done.tone, "done");
  assert.equal(done.text, "完成：评估 2 · 跳过 1");
  assert.equal(done.title, "明细");
  const stopped = msgBulkView({ phase: "summary", tone: "stopped", text: "已停止：已派发 1 个，剩余 2 个未开始" });
  assert.equal(stopped.tone, "stopped");
});

test("msgBulkSummary：完成 / 没有需要评估 / 停止三种收尾文案", () => {
  const done = msgBulkSummary({ evaluated: 3, offline: 1, inFlight: 1, unresolved: 0, eval: 2, fail: 0 });
  assert.equal(done.tone, "done");
  assert.equal(done.text, "完成：评估 2 · 跳过 5");
  assert.match(done.title, /已评估 3/);
  assert.match(done.title, /已下线 1/);
  assert.match(done.title, /在途 1/);

  const none = msgBulkSummary({ evaluated: 4, offline: 2, inFlight: 0, unresolved: 0, eval: 0, fail: 0 });
  assert.equal(none.text, "没有需要评估的职位");
  assert.match(none.title, /已评估 4/);

  const noneUnresolved = msgBulkSummary({ evaluated: 4, offline: 2, inFlight: 0, unresolved: 3, eval: 0, fail: 0 });
  assert.match(noneUnresolved.text, /未识别 3/);
  assert.match(noneUnresolved.title, /未识别 3/);

  const stoppedEval = msgBulkSummary(
    { evaluated: 0, offline: 0, inFlight: 0, unresolved: 0, eval: 2, fail: 0 },
    { stopped: true, phase: "evaluating", done: 2, remaining: 3 },
  );
  assert.equal(stoppedEval.tone, "stopped");
  assert.equal(stoppedEval.text, "已停止：已派发 2 个，剩余 3 个未开始");

  const stoppedLoading = msgBulkSummary({}, { stopped: true, phase: "loading" });
  assert.equal(stoppedLoading.text, "已停止：在加载阶段中止，未派发评估");

  const stoppedChecking = msgBulkSummary({}, { stopped: true, phase: "checking" });
  assert.equal(stoppedChecking.text, "已停止：在检查阶段中止，未派发评估");

  const stoppedResolving = msgBulkSummary({}, { stopped: true, phase: "resolving" });
  assert.equal(stoppedResolving.text, "已停止：在检查阶段中止，未派发评估");
});
