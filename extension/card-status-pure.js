// card-status-pure.js — 列表卡片「状态胶囊 + 分数胶囊」的纯逻辑层。
//
// 三站（BOSS / 猎聘 / 智联）的列表卡与收藏卡共用同一套胶囊口径，差异只在挂载点
// （谁家的卡片骨架长什么样）——那部分留在 site-*.js 的 cardActionMounts 里。这里
// 只回答「这张卡该显示哪几颗胶囊、能不能点」：
//   • 状态胶囊：已申请 / 已回复 / 面试中 / 录用通知 …… 文案与取色来自
//     detail-panel-pure.js 的 STATUS_DICT（由调用方 resolve 好再传进来，本文件不
//     持有第二份字典）；
//   • 分数胶囊：纯分数（`4.3/5`），颜色由调用方按既有分档规则算好；
//   • 临时态：评估中 / 排队中顶掉状态胶囊、保留分数胶囊，且**可点** —— 点了跳
//     web 端工作器里对应的那条任务。
//
// 两条口径：
//   1. 状态胶囊一律可编辑（点击开九态菜单改 tracker 状态）——包括 `Evaluated`：
//      分数胶囊只回答「多少分」，不回答「投到哪一步」，而列表里没有第二个改状态
//      的入口；
//   2. tracker 行没有状态值时不出状态胶囊（老行/状态列为空）——没有原始码也就
//      没有能写回的值。
//
// 之所以抽成纯函数：胶囊的组合规则（谁顶掉谁、什么时候可点、↗ 后缀跟不跟）在真实
// 招聘站页面上几乎没法稳定复现 —— 既要等评估真正进池、又要在卡片被站点重渲染时
// 抢在同一帧里观察，只有纯函数才测得起（同 detail-panel-pure.js / report-target-pure.js
// 的口径）。
//
// content script 侧经 self.__careerOpsCardStatusPure 取用；node 单测经 module.exports
// 守卫直接 import。本文件严禁引用 chrome / window / document / location。

(function () {
  "use strict";

  // 临时态取色：与 web 端工作器卡片同源（running 蓝、queued 中性灰）。不新增色板。
  const RUN_RUNNING_COLOR = "#4aa3ff";
  const RUN_QUEUED_COLOR = "#8a8f98";
  // 可点胶囊的文字后缀：整颗胶囊没有别的位置能挂图标，`↗` 是唯一的可点暗示
  // （悬停变手型 + 下划线由 DOM 侧补）。
  const RUN_LINK_SUFFIX = " ↗";
  const RUN_RUNNING_TEXT = "评估中";
  const RUN_QUEUED_TEXT = "排队中";

  /**
   * 临时态码归一并校验：只认 running / queued，其余（含空值）返回 null。
   * @param {string|null|undefined} status
   * @returns {"running"|"queued"|null}
   */
  function isRunState(status) {
    const v = typeof status === "string" ? status.trim().toLowerCase() : "";
    return v === "running" || v === "queued" ? v : null;
  }

  /** 状态胶囊：临时态优先（顶掉 tracker 状态），其次 tracker 状态，否则没有。 */
  function statusChip(p = {}) {
    const state = isRunState(p.run && p.run.status);
    if (state) {
      const running = state === "running";
      return {
        kind: "run",
        text: (running ? RUN_RUNNING_TEXT : RUN_QUEUED_TEXT) + RUN_LINK_SUFFIX,
        color: running ? RUN_RUNNING_COLOR : RUN_QUEUED_COLOR,
        clickable: true,
        editable: false,
        runId: (p.run && p.run.runId) || null,
        title: "在 Worker 列表里打开这个任务",
      };
    }
    const st = p.status;
    if (!st || typeof st.raw !== "string" || !st.raw.trim()) return null;
    const raw = st.raw.trim();
    // reportNum 就是 tracker 行号（/api/status 的 n）：拿不到行号就只能显示、不能改。
    const reportNum = st.reportNum == null ? null : String(st.reportNum).trim();
    return {
      kind: "status",
      text: st.text,
      color: st.color,
      clickable: false,
      editable: !!reportNum,
      reportNum: reportNum || null,
      raw,
      title: reportNum ? "点击修改状态" : st.title || `状态：${raw}`,
    };
  }

  /**
   * 分数胶囊：完整评估优先（可点开报告），其次快评（只读、无报告可开）。
   * 颜色不在这里算 —— 分档规则归 core.js 的 scoreColor / detail-panel-pure 的
   * scoreBand，调用方把色一起传进来，避免同一个分数在浮窗与卡片上是两种颜色。
   */
  function scoreChip(p = {}) {
    const full = p.score;
    if (full && typeof full.text === "string" && full.text.trim()) {
      const reportNum = full.reportNum == null ? null : String(full.reportNum).trim();
      return {
        kind: "score",
        text: full.text.trim(),
        color: full.color,
        clickable: !!reportNum,
        reportNum: reportNum || null,
        title: reportNum ? `点击打开报告 #${reportNum}` : "评估分数",
      };
    }
    const quick = p.quick;
    if (quick && quick.score != null && Number.isFinite(Number(quick.score))) {
      return {
        kind: "score",
        text: `${Number(quick.score)}/5`,
        // 快评是另一条通道（秒出、只读、不写 tracker）：沿用「与快评按钮同色」的
        // 既有口径，不与完整评估的分档色混成一片。
        color: quick.color,
        clickable: false,
        reportNum: null,
        title: quick.grade
          ? `快评：${quick.grade}${quick.reason ? ` — ${quick.reason}` : ""}`
          : "快评分数",
      };
    }
    return null;
  }

  /**
   * 一张卡该显示的两颗胶囊（顺序：状态在前、分数在后）。
   * @param {object} [p]
   * @param {?{raw:string, text:string, color:string, title?:string, reportNum?:string|number}} [p.status] 已 resolve 的 tracker 状态
   * @param {?{text:string, color:string, reportNum?:string|number}} [p.score] 完整评估分数
   * @param {?{score:number, grade?:string, reason?:string, color:string}} [p.quick] 快评分
   * @param {?{status:string, runId:string}} [p.run] /api/active-runs 里同 URL 的任务
   * @returns {{status:(object|null), score:(object|null)}}
   */
  function cardChips(p = {}) {
    return { status: statusChip(p), score: scoreChip(p) };
  }

  /**
   * 幂等指纹：MutationObserver 在懒加载页打得很密，胶囊内容没变就不该重建节点。
   * 只纳入「看得见」与「点了会去哪」两类事实 —— title 之类的提示文案变了不必重绘。
   * 状态胶囊的 raw 必须进指纹：文案相同而规范码不同（理论上不该发生）仍要重绘，
   * 否则菜单会在旧码上继续写。
   */
  function chipFingerprint(chips) {
    const one = (c) =>
      c
        ? `${c.kind}:${c.text}:${c.color}:${c.clickable ? 1 : 0}:${c.editable ? 1 : 0}:${
            c.runId || c.reportNum || ""
          }:${c.raw || ""}`
        : "-";
    return `${one(chips && chips.status)}|${one(chips && chips.score)}`;
  }

  // ---- 点击闸门与收尾轮询裁决（完整评估同 URL 单飞配套） ----------------------
  //
  // 扩展不再全局单飞：服务端全局并发池满员时 FIFO 入队（ADR-0014），第二张卡的
  // 「评估」照常派发，卡片凭 /api/active-runs 出「评估中 / 排队中」胶囊。闸门只挡
  // 同一 URL 重复派发（另一张同职位卡 / 按钮被站点重渲染重建后 disabled 丢失）。
  // 2026-11-10 个人中心「感兴趣」列表实测出两个真缺陷：
  //   • 第一份评估在跑时点第二张卡的「评估」被全局单飞无声吞掉 —— 像按钮坏了；
  //   • 收尾轮询 12min 到期只停轮询不解锁 —— 单飞锁永久卡死，之后所有「评估」
  //     点击永远无反应。
  // 两处决策都在真实页面上无法稳定复现（要等评估真在跑/真超时），故抽到这里钉住。

  // 收尾轮询上限（次）。3s/次 × 240 = 12min，与 core.js 原有上限同值。
  // 2026-11-11 修正：这是「失联」上限，不是「评估耗时」上限 —— 任务仍在服务端
  // 并发池里（running/queued）时永不计入（见 evalPollVerdict 的 runActive）。
  const EVAL_POLL_MAX_TRIES = 240;
  const EVAL_BUSY_TOAST = "该职位的评估已在进行中，请等它完成";
  // 文案跟着新的到期口径走：只在「不在任务池里 + 没有报告」持续满 12min 才弹，
  // 所以它不再意味「可能还在跑」，而是「服务端已经没这个任务了，报告可能没产出」。
  const EVAL_POLL_EXPIRED_TOAST = "等待评估结果超时，按钮已恢复；任务已不在队列里，可能没有产出报告";

  /**
   * 卡片「评估」点击闸门：这次点击放不放行、要不要说话。
   * 按钮自身禁用（文案就是「评估中…」）时不重复 toast —— 可见状态已足够；
   * 同一 URL 已在评估（跨卡/重建按钮）时挡下并开口；其余一律放行交给并发池排队。
   * @param {{btnDisabled?: boolean, urlInFlight?: boolean}} [p]
   * @returns {{allow: boolean, toast: string|null}}
   */
  function cardEvalGate(p) {
    const btnDisabled = !!(p && p.btnDisabled);
    const urlInFlight = !!(p && p.urlInFlight);
    if (btnDisabled || urlInFlight) {
      return { allow: false, toast: btnDisabled ? null : EVAL_BUSY_TOAST };
    }
    return { allow: true, toast: null };
  }

  /**
   * 收尾轮询一次 tick 的到期裁决。到期不能只停轮询：必须同时 settle（解锁按钮）
   * 并告知用户，否则单飞锁永久卡死（见上方实测记录）。
   *
   * runActive（2026-11-11 实测）：该 URL 此刻仍在服务端并发池里（running/queued）
   * 时**永不判到期**，只回 reset 让调用方把计数清零续期。12 分钟上限按墙上时间算，
   * 而单槽 FIFO 队列的排队时长只取决于积压多少 —— 实测一次评估排队 49.4 分钟
   * （16:59:18 入队、17:48:43 才起跑），同一批派发的卡片在任务还合法排队时就被
   * 误报「超时」。上限只该回答一种情况：这段时间里它既不在池里、也没有报告。
   * @param {number} tries 已轮询次数（脏值一律视为未到期）
   * @param {number} [max] 上限覆盖（测试注入用，缺省 EVAL_POLL_MAX_TRIES）
   * @param {boolean} [runActive] 该 URL 此刻在服务端任务池里（评估中/排队中）
   * @returns {{stop: boolean, settle: boolean, toast: string|null, reset: boolean}}
   */
  function evalPollVerdict(tries, max, runActive) {
    if (runActive) return { stop: false, settle: false, toast: null, reset: true };
    const cap = Number.isFinite(max) && max > 0 ? max : EVAL_POLL_MAX_TRIES;
    const n = Number(tries);
    if (Number.isFinite(n) && n >= cap) {
      return { stop: true, settle: true, toast: EVAL_POLL_EXPIRED_TOAST, reset: false };
    }
    return { stop: false, settle: false, toast: null, reset: false };
  }

  // 评估按钮的乐观态与终态文案（与状态胶囊同源不同件：胶囊说这张卡在跑/在排队，
  // 按钮说自己不可再点）。
  const BTN_EVAL_TEXT = "评估";
  const BTN_EVAL_RUNNING_TEXT = "评估中…";
  const BTN_EVAL_QUEUED_TEXT = "排队中…";
  // 消息会话列表未评估行的「评估」按钮底色，与列表卡同一颗绿，不新增色板。
  const MSG_EVAL_BTN_COLOR = "#00c68d";
  // 已下线且未评估的行不显示「评估」，改为只读灰色胶囊。
  const MSG_OFFLINE_TEXT = "职位已下线";
  const MSG_OFFLINE_TITLE = "职位已下线，无法评估";
  // 列表顶部「全部评估」按钮文案。
  const MSG_BULK_TEXT = "全部评估";
  const MSG_BULK_TITLE = "自动滚动加载全部会话，剔除已评估和职位已下线的，再按所选 AI 工具评估";

  /**
   * 卡片「评估」按钮的状态派生：与状态胶囊同源（/api/active-runs 快照 + 页内在飞）。
   * 2026-11-10 个人中心「感兴趣」列表实测出第二组真缺陷 —— 按钮态只活在页内内存：
   *   • 第一份评估在跑时刷新页面，按钮回到可点的「评估」，看起来什么都没发生；
   *   • 点击时按钮硬编码「评估中…」，任务进池排队后也永远不跟着改成「排队中…」。
   * 修法：按钮态从胶囊同一份 run 快照派生（running → 评估中…、queued → 排队中…），
   * 页内在飞（点击后、进池前的窗口）保留乐观「评估中…」。快照优先于在飞 —— 排队
   * 不能被乐观态盖回「评估中…」。
   * @param {{run?: {status?: string}|null, inFlight?: boolean}|null} [p]
   * @returns {{disabled: boolean, text: string}}
   */
  function evalButtonState(p) {
    const run = p && p.run;
    const state = isRunState(run && run.status);
    if (state === "running") return { disabled: true, text: BTN_EVAL_RUNNING_TEXT };
    if (state === "queued") return { disabled: true, text: BTN_EVAL_QUEUED_TEXT };
    if (p && p.inFlight) return { disabled: true, text: BTN_EVAL_RUNNING_TEXT };
    return { disabled: false, text: BTN_EVAL_TEXT };
  }

  // ---- 聊天操作行三态（CO-69） ---------------------------------------------
  //
  // 聊天窗口头部注入的操作行与列表卡共用胶囊/按钮口径，但组合规则不同：
  //   • 已有完整评估 → 只显示状态胶囊 + 分数胶囊，不再显示快评/评估按钮；
  //   • 未评估 → 右侧显示快评 / 评估按钮（有快评分时左侧仍显示快评分胶囊）；
  //   • 评估进行中 → 状态位显示临时态胶囊（评估中/排队中 ↗），按钮禁用。
  // 与 cardChips / evalButtonState 同源，这里只回答「显示哪些、能不能点」。
  function chatBarView(p = {}) {
    const hasFull = !!p.full;
    const run = p.run || null;
    const quickInFlight = !!p.quickInFlight;
    const chips = cardChips({
      status: hasFull ? p.status : null,
      score: hasFull ? p.score : null,
      quick: hasFull ? null : p.quick,
      run,
    });
    const showOps = !hasFull;
    const evalState = evalButtonState({ run, inFlight: !!p.inFlight });
    return {
      showOps,
      chips,
      evalBtn: { visible: showOps, disabled: evalState.disabled, text: evalState.text },
      quickBtn: {
        visible: showOps,
        // 完整评估在跑/排队时快评一并禁用（与原型的「评估中…」态一致）
        disabled: quickInFlight || evalState.disabled,
        text: quickInFlight ? "快评中…" : "快评",
      },
    };
  }

  // ---- 消息会话列表行（BOSS / 智联 / 猎聘）---------------------------------
  //
  // 列表每行在最后一条消息 / 预览行右侧放紧凑的状态区，与列表卡共用胶囊口径：
  //   • 已评估 → 状态胶囊（已评估 / 已申请 / 面试中 …… 点击可改状态）+ 分数胶囊
  //     （点击开报告）；没有状态码的老行只出分数胶囊；
  //   • 未评估 + 职位已下线 → 不显示「评估」按钮，改为只读「职位已下线」；
  //   • 未评估 + 在线 → 只显示「评估」按钮，评估中/排队中禁用并分别显示
  //     「评估中…」「排队中…」，颜色沿用任务快照的蓝/灰，空闲用评估绿。
  // 组合规则复用 cardChips / evalButtonState，DOM 侧只按这里的结论画胶囊和按钮。
  function msgRowView(p = {}) {
    const hasFull = !!p.full;
    const chips = hasFull
      ? cardChips({ status: p.status || null, score: p.score || null })
      : { status: null, score: null };
    const offline = !hasFull && !!p.offline;
    const showEvalBtn = !hasFull && !offline;
    let btn = null;
    if (showEvalBtn) {
      const evalState = evalButtonState({ run: p.run || null, inFlight: !!p.inFlight });
      const runState = isRunState(p.run && p.run.status);
      const active = runState || (p.inFlight ? "running" : "");
      btn = {
        disabled: evalState.disabled,
        text: evalState.text,
        color:
          active === "queued" ? RUN_QUEUED_COLOR : active === "running" ? RUN_RUNNING_COLOR : MSG_EVAL_BTN_COLOR,
        running: active === "running",
      };
    }
    return {
      chips,
      showEvalBtn,
      btn,
      offline: offline ? { text: MSG_OFFLINE_TEXT, title: MSG_OFFLINE_TITLE } : null,
    };
  }

  /** 消息列表行动作的幂等指纹：内容没变就不重建按钮，避免 observer 死循环。 */
  function msgRowFingerprint(view) {
    const chips = view && view.chips ? chipFingerprint(view.chips) : "-";
    const btn = view && view.btn
      ? `${view.btn.disabled ? 1 : 0}:${view.btn.text}:${view.btn.color}:${view.btn.running ? 1 : 0}`
      : "-";
    const offline = view && view.offline ? `offline:${view.offline.text}` : "-";
    return `${chips}|${btn}|${offline}`;
  }

  /**
   * 消息列表顶部「全部评估」操作栏视图（自动加载全部会话 → 解析职位 → 检查 → 评估）。
   * 栏固定显示：空闲时只出分段按钮；运行中显示转圈 + 进度文字 + 停止，隐藏按钮；
   * 收尾时显示一行汇总（完成 / 没有需要评估的职位 / 已停止）。
   * @param {{phase?: "idle"|"loading"|"resolving"|"checking"|"evaluating"|"summary",
   *   loaded?: number, resolved?: number, checked?: number, total?: number, done?: number,
   *   tone?: "done"|"stopped", text?: string, title?: string}} [p]
   */
  function msgBulkView(p = {}) {
    const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
    const phase = typeof p.phase === "string" ? p.phase : "idle";
    if (phase === "loading") {
      return {
        visible: true,
        disabled: true,
        busy: true,
        showSplit: false,
        showStop: true,
        showSpin: true,
        tone: "busy",
        text: `加载会话中… ${num(p.loaded)} 条`,
        title: "正在滚动加载全部会话",
      };
    }
    if (phase === "resolving") {
      const total = num(p.total);
      const resolved = total > 0 ? Math.min(num(p.resolved), total) : num(p.resolved);
      return {
        visible: true,
        disabled: true,
        busy: true,
        showSplit: false,
        showStop: true,
        showSpin: true,
        tone: "busy",
        text: `解析职位 ${resolved}/${total}`,
        title: "解析会话对应的职位信息：部分站点需逐条向服务端查询，会话多时要等一会儿",
      };
    }
    if (phase === "checking") {
      const total = num(p.total);
      const checked = total > 0 ? Math.min(num(p.checked), total) : num(p.checked);
      return {
        visible: true,
        disabled: true,
        busy: true,
        showSplit: false,
        showStop: true,
        showSpin: true,
        tone: "busy",
        text: `检查会话 ${checked}/${total}`,
        title: "逐个检查会话：剔除已评估、职位已下线、在途的会话",
      };
    }
    if (phase === "evaluating") {
      const total = num(p.total);
      const done = total > 0 ? Math.min(num(p.done), total) : num(p.done);
      return {
        visible: true,
        disabled: true,
        busy: true,
        showSplit: false,
        showStop: true,
        showSpin: true,
        tone: "busy",
        text: total > 0 ? `评估中 ${done}/${total}` : "评估中…",
        title: "按所选 AI 工具逐个派发评估",
      };
    }
    if (phase === "summary") {
      return {
        visible: true,
        disabled: false,
        busy: false,
        showSplit: false,
        showStop: false,
        showSpin: false,
        tone: p.tone === "stopped" ? "stopped" : "done",
        text: String(p.text || ""),
        title: String(p.title || ""),
      };
    }
    return {
      visible: true,
      disabled: false,
      busy: false,
      showSplit: true,
      showStop: false,
      showSpin: false,
      tone: "idle",
      text: MSG_BULK_TEXT,
      title: MSG_BULK_TITLE,
    };
  }

  /**
   * 聊天页「全部评估」收尾汇总文案。
   * counts: { evaluated, offline, inFlight, unresolved, eval, fail }
   * opts: { stopped?, phase?: "loading"|"resolving"|"checking"|"evaluating", done?, remaining? }
   */
  function msgBulkSummary(counts, opts = {}) {
    const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
    const c = counts && typeof counts === "object" ? counts : {};
    const evaluated = num(c.evaluated);
    const offline = num(c.offline);
    const inFlight = num(c.inFlight);
    const unresolved = num(c.unresolved);
    const fail = num(c.fail);
    if (opts.stopped) {
      const phase = typeof opts.phase === "string" ? opts.phase : "evaluating";
      if (phase === "evaluating") {
        const done = num(opts.done);
        const remaining = num(opts.remaining);
        return {
          tone: "stopped",
          text: `已停止：已派发 ${done} 个，剩余 ${remaining} 个未开始`,
          title: `已停止：已派发 ${done} 个，剩余 ${remaining} 个未开始；已派发的评估继续在后台运行`,
        };
      }
      const phaseName = phase === "checking" || phase === "resolving" ? "检查" : "加载";
      return {
        tone: "stopped",
        text: `已停止：在${phaseName}阶段中止，未派发评估`,
        title: `已停止：在${phaseName}阶段中止，未派发评估`,
      };
    }
    const evalCount = num(opts.eval != null ? opts.eval : c.eval);
    if (!evalCount) {
      const extra = [
        inFlight ? `在途 ${inFlight}` : "",
        unresolved ? `未识别 ${unresolved}` : "",
        fail ? `失败 ${fail}` : "",
      ]
        .filter(Boolean)
        .map((s) => ` · ${s}`)
        .join("");
      return {
        tone: "done",
        // 未识别行数必须露出来：解析没拿到职位的行不算「已检查完」，否则界面只报
        // 一句「没有需要评估的职位」，用户看不出还有会话被漏掉了。
        text: unresolved ? `没有需要评估的职位 · 未识别 ${unresolved}` : "没有需要评估的职位",
        title: "没有需要评估的职位（已评估 " + evaluated + " · 已下线 " + offline + extra + "）",
      };
    }
    const skipped = evaluated + offline + inFlight + unresolved;
    const parts = [`已评估 ${evaluated}`, `已下线 ${offline}`];
    if (inFlight) parts.push(`在途 ${inFlight}`);
    if (unresolved) parts.push(`未识别 ${unresolved}`);
    if (fail) parts.push(`失败 ${fail}`);
    return {
      tone: "done",
      text: `完成：评估 ${evalCount} · 跳过 ${skipped}`,
      title: `完成：评估 ${evalCount} 个 · 跳过 ${skipped} 个（${parts.join(" · ")}）`,
    };
  }

  const api = {
    RUN_RUNNING_COLOR,
    RUN_QUEUED_COLOR,
    RUN_LINK_SUFFIX,
    EVAL_POLL_MAX_TRIES,
    MSG_EVAL_BTN_COLOR,
    MSG_OFFLINE_TEXT,
    MSG_OFFLINE_TITLE,
    MSG_BULK_TEXT,
    MSG_BULK_TITLE,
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
  };

  // content script（页面全局）：挂 self。
  if (typeof self !== "undefined" && self && !self.__careerOpsCardStatusPure) {
    self.__careerOpsCardStatusPure = api;
  }
  // node 单测：module.exports 守卫（同 detail-panel-pure.js 口径）。
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
