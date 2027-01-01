// popup — connection state, batch selection, live NDJSON progress.
"use strict";

const $ = (sel) => document.querySelector(sel);

const stateEl = $("#state");
const reprobeBtn = $("#reprobe");
const selectionEl = $("#selection");
const selCountEl = $("#selCount");
const evaluateBtn = $("#evaluateBtn");
const evaluateMenuBtn = $("#evaluateMenuBtn");
const evalToolNote = $("#evalToolNote");
const evalMenuEl = $("#evalMenu");
const progressEl = $("#progress");
const progressListEl = $("#progressList");
const progressSummaryEl = $("#progressSummary");
const footTipEl = $("#footTip");
const diagEl = $("#diag");
const copyDiagBtn = $("#copyDiag");
const diagOverlay = $("#diagOverlay");
const diagBtn = $("#diagBtn");
const diagCloseBtn = $("#diagClose");
const diagDismissBtn = $("#diagDismiss");

let activeTabId = null;
let worker = null; // chrome.runtime.connect({name:"eval"})
const items = new Map(); // url → {status:"pending"|"running"|"done"|"failed", score}
const EVAL_MENU = window.__careerOpsEvalMenuPure || null;
let selectedUrls = [];
let evaluating = false;
let toolsData = null; // get-eval-tools 的最近一次结果（仅用于说明文案）
let toolsReq = 0;
let menuOpen = false;
let menuState = { status: "idle" };
let menuChecked = [];
let menuModels = {};
let menuAccounts = {};

function msg(type, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...payload }, (res) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(res);
    });
  });
}

/**
 * 连接状态三态落 UI：已连接 / 服务在忙（探测超时）/ 未检测到服务。
 *
 * 三态是这一版的关键：托盘只肯在「连续 30s 答不上」时才报挂，而扩展的探测窗口只有
 * 几秒，两者之间的窗口里服务进程在、端口在听、但事件循环被重路由占住。那个状态下
 * 说「未检测到本地 web 服务」会把用户指向一个根本没停的服务。
 * 徽章仍是二值（ADR-0050 决策：版本校验失败按未连处理），三态只落在 popup 文案上。
 */
async function paintState(s) {
  if (s && s.ok && s.connected && s.port) {
    stateEl.textContent = `已连接 localhost:${s.port}`;
    stateEl.className = "state connected";
    reprobeBtn.hidden = true;
    await paintSelection();
    return;
  }
  reprobeBtn.hidden = false;
  selectionEl.hidden = true;
  if (s && s.ok && s.reason === "timeout") {
    const secs = Math.round((s.timeoutMs || 6000) / 1000);
    stateEl.textContent = "本地服务在忙（探测超时）";
    stateEl.className = "state busy";
    footTipEl.textContent = `服务进程在，但 ${secs} 秒内没答复；稍后点「重新探测」`;
  } else {
    stateEl.textContent = "未检测到本地 web 服务";
    stateEl.className = "state disconnected";
    footTipEl.textContent = "请先启动 career-dashboard";
  }
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab && typeof tab.id === "number" ? tab.id : null;

  await paintState(await msg("get-state"));
  await paintDiag();
}

/** Show background-side state (eval map key count, resolved port) for debugging.
 * 诊断数据只进 lastDiagJson，不再常驻展开；浮层打开时才可见。 */
let lastDiagJson = "";
async function paintDiag() {
  const d = await msg("get-diagnostics");
  const base = {
    connected: d.connected,
    port: d.port,
    cachedPort: d.cachedPort,
    versionErr: d.versionErr,
    evalKeys: d.evalKeys,
  };
  // 逐端口明细：哪一口超时、哪一口拒连、哪一口坐着别的服务，一眼可见。
  if (d.probeDiag) base.probeDiag = d.probeDiag;
  if (d.probeAt) base.probeAt = new Date(d.probeAt).toISOString();
  if (d.contentDiag) base.contentDiag = d.contentDiag;
  lastDiagJson = JSON.stringify(base, null, 2);
  diagEl.textContent = lastDiagJson;
}

async function paintSelection() {
  if (activeTabId == null) {
    selectionEl.hidden = true;
    selectedUrls = [];
    closeMenu();
    return;
  }
  const r = await msg("get-selection", { tabId: activeTabId });
  const urls = r.ok && Array.isArray(r.urls) ? r.urls : [];
  const selected = urls.filter((u) => /^https?:\/\//i.test(u));
  selectedUrls = selected;
  if (selected.length === 0) {
    selectionEl.hidden = true;
    closeMenu();
    return;
  }
  selectionEl.hidden = false;
  selCountEl.textContent = `已选择 ${selected.length} 个职位`;
  evaluateBtn.disabled = evaluating;
  evaluateBtn.textContent = evaluating ? `评估中 ${selected.length} 个…` : "评估选中职位";
  evaluateBtn.onclick = () => startBatch(selectedUrls, null);
  if (evaluateMenuBtn) evaluateMenuBtn.disabled = evaluating || !EVAL_MENU;
  if (!toolsData) refreshToolsForNote();
  paintToolNote();
}

function currentToolName(data) {
  const cur = (data && data.current) || {};
  if (!cur.cliId) return "未配置";
  const clis = Array.isArray(data.clis) ? data.clis : [];
  const row = clis.find((c) => c && c.id === cur.cliId);
  return (row && row.name) || cur.cliId;
}

/** 按钮下方说明：默认走配置页「当前使用」，点 ▾ 可临时换工具。 */
function paintToolNote() {
  if (!evalToolNote) return;
  if (selectedUrls.length === 0) {
    evalToolNote.hidden = true;
    return;
  }
  evalToolNote.hidden = false;
  evalToolNote.textContent = "";
  if (toolsData) {
    evalToolNote.appendChild(document.createTextNode("默认用配置页「当前使用」："));
    const strong = document.createElement("strong");
    strong.textContent = currentToolName(toolsData);
    evalToolNote.appendChild(strong);
    evalToolNote.appendChild(document.createTextNode("；点 ▾ 可选工具、模型和账号（可多选）。"));
  } else {
    evalToolNote.textContent = "默认用配置页「当前使用」；点 ▾ 可选工具、模型和账号（可多选）。";
  }
}

function refreshToolsForNote() {
  const req = ++toolsReq;
  msg("get-eval-tools").then((res) => {
    if (req !== toolsReq) return;
    if (res && res.ok) {
      toolsData = res;
      paintToolNote();
      if (menuOpen) {
        menuState = { status: "ready", data: res };
        renderMenu();
      }
    }
  });
}

function closeMenu() {
  menuOpen = false;
  menuState = { status: "idle" };
  if (evalMenuEl) {
    evalMenuEl.hidden = true;
    evalMenuEl.textContent = "";
  }
  if (evaluateMenuBtn) evaluateMenuBtn.setAttribute("aria-expanded", "false");
}

function openMenu() {
  if (!evaluateMenuBtn || !EVAL_MENU) return;
  if (menuOpen) {
    closeMenu();
    return;
  }
  menuOpen = true;
  evaluateMenuBtn.setAttribute("aria-expanded", "true");
  menuChecked = [];
  menuModels = {};
  menuAccounts = {};
  menuState = { status: "loading" };
  renderMenu();
  // 每次点开 ▾ 都重新读一次（与 web 菜单同口径；服务端 /api/clis 自身有缓存）。
  const req = ++toolsReq;
  msg("get-eval-tools").then((res) => {
    if (req !== toolsReq || !menuOpen) return;
    if (res && res.ok) {
      toolsData = res;
      menuState = { status: "ready", data: res };
      paintToolNote();
    } else {
      menuState = { status: "error" };
    }
    renderMenu();
  });
}

function emEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function fmtVersion(v) {
  if (!v) return "";
  return /^v/i.test(v) ? v : `v${v}`;
}

function openConfig() {
  const url = (toolsData && toolsData.configUrl) || "";
  if (url) {
    chrome.tabs.create({ url }).catch(() => {});
  } else {
    msg("open-config");
  }
}

function renderMenu() {
  if (!evalMenuEl) return;
  evalMenuEl.hidden = false;
  evalMenuEl.textContent = "";
  const state = menuState;
  if (state.status === "ready") {
    const data = state.data || {};
    const cur = data.current || {};
    const memory = EVAL_MENU ? EVAL_MENU.cleanMemory(data.evalMemory) : { models: {} };
    const split = EVAL_MENU
      ? EVAL_MENU.splitInstalledTools(data.clis, cur.cliId)
      : { current: null, others: [] };
    // 与 web 菜单 / 页内菜单同口径：配了自定义顺序按配置页顺序排，当前设置只打标不置顶。
    const rows = EVAL_MENU
      ? EVAL_MENU.evalMenuRows(data.clis, cur.cliId, data.toolOrder)
      : [
          ...(cur.cliId ? [{ cli: split.current || { id: cur.cliId }, isCurrent: true }] : []),
          ...(split.others || []).map((cli) => ({ cli, isCurrent: false })),
        ];
    evalMenuEl.appendChild(emEl("p", "em-title", "本次批量评估用哪些 AI 工具？"));
    evalMenuEl.appendChild(emEl("p", "em-sub", "可多选，任务平均分配。"));
    if (!rows.length) {
      evalMenuEl.appendChild(emEl("div", "em-alert", "没有可用的 AI 工具"));
      const foot = emEl("div", "em-foot");
      const go = emEl("button", "em-link", "去配置页 →");
      go.type = "button";
      go.addEventListener("click", openConfig);
      foot.appendChild(go);
      evalMenuEl.appendChild(foot);
      return;
    }
    const engineAccountsOf = (cliId) => {
      const byCli = data.engineAccounts && typeof data.engineAccounts === "object" ? data.engineAccounts : null;
      const entry = byCli && byCli[cliId] ? byCli[cliId] : null;
      if (entry && Array.isArray(entry.accounts)) {
        return {
          accounts: entry.accounts,
          activeAccountId: entry.activeAccountId || (cliId === "codearts" ? "env" : "default"),
        };
      }
      if (cliId === "codebuddy") {
        return {
          accounts: Array.isArray(data.accounts) ? data.accounts : [],
          activeAccountId: data.activeAccountId || "default",
        };
      }
      return { accounts: [], activeAccountId: cliId === "codearts" ? "env" : "default" };
    };
    const accountLabel = (cliId, a) => {
      if (cliId === "codearts") {
        const base = a.isDefault ? "本机环境变量" : a.alias || a.id;
        return a.userName ? `${base} · ${a.userName}` : base;
      }
      if (cliId === "qwenwork") {
        const base = a.isDefault ? "默认账号" : a.alias || a.id;
        const who = a.name || a.username || "";
        return who ? `${base} · ${who}` : base;
      }
      const base = a.isDefault ? "默认账号" : a.alias || a.id;
      return a.nickname ? `${base} · ${a.nickname}` : base;
    };
    const showAccountPicker = (cliId, accounts) =>
      cliId === "codebuddy"
        ? accounts.length > 0
        : cliId === "codearts" || cliId === "qwenwork"
          ? accounts.length > 1
          : false;
    const rememberedAccountFor = (cliId, accounts) => {
      const key = EVAL_MENU ? EVAL_MENU.accountMemoryKey(cliId) : "";
      return EVAL_MENU ? EVAL_MENU.resolveRememberedAccount(accounts, key ? memory[key] : "") : "";
    };
    const effectiveModels = {};
    const effectiveAccounts = {};
    rows.forEach((row) => {
      const cli = row.cli;
      effectiveModels[cli.id] = Object.prototype.hasOwnProperty.call(menuModels, cli.id)
        ? menuModels[cli.id]
        : EVAL_MENU.resolveRememberedModel(cli, row.isCurrent, cur.model, memory.models && memory.models[cli.id]);
      const cliAccounts = engineAccountsOf(cli.id).accounts;
      effectiveAccounts[cli.id] = EVAL_MENU.isMultiAccountCli(cli.id)
        ? Object.prototype.hasOwnProperty.call(menuAccounts, cli.id)
          ? menuAccounts[cli.id]
          : rememberedAccountFor(cli.id, cliAccounts)
        : "";
    });
    const picks = EVAL_MENU
      ? EVAL_MENU.buildBatchEnginePicks(split, menuChecked, effectiveModels, cur.model, effectiveAccounts, data.toolOrder)
      : [];
    const list = emEl("div", "em-list");
    rows.forEach((row) => {
      const cli = row.cli;
      const isCurrent = row.isCurrent;
      const selectable = isCurrent || EVAL_MENU.isSelectableTool(cli);
      const selected = selectable && menuChecked.indexOf(cli.id) >= 0;
      const wrap = emEl("div", "em-row" + (selected ? " sel" : ""));
      const btn = emEl("button", "em-item");
      btn.type = "button";
      btn.setAttribute("role", "menuitemcheckbox");
      btn.setAttribute("aria-checked", selected ? "true" : "false");
      if (!selectable) {
        btn.disabled = true;
        btn.setAttribute("aria-disabled", "true");
      }
      const check = emEl("span", "em-check");
      check.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
      btn.appendChild(check);
      const body = emEl("span", "em-body");
      const nm = emEl("span", "em-name");
      nm.appendChild(document.createTextNode(cli.name || cli.id));
      if (cli.version) nm.appendChild(emEl("span", "em-ver", fmtVersion(cli.version)));
      body.appendChild(nm);
      const note = isCurrent
        ? cur.model
          ? `已保存模型：${cur.model}`
          : "沿用已保存设置"
        : selectable
          ? "默认模型"
          : "暂时不可用";
      body.appendChild(emEl("span", "em-desc", note));
      btn.appendChild(body);
      if (isCurrent) btn.appendChild(emEl("span", "em-badge current", "当前设置"));
      if (memory.cliId === cli.id && !isCurrent) btn.appendChild(emEl("span", "em-badge remembered", "上次选择"));
      if (!selectable) btn.appendChild(emEl("span", "em-badge unusable", "不可用"));
      if (selectable) {
        btn.addEventListener("click", () => {
          menuChecked = selected ? menuChecked.filter((x) => x !== cli.id) : menuChecked.concat([cli.id]);
          renderMenu();
        });
      }
      wrap.appendChild(btn);
      if (selected) {
        const extra = emEl("div", "em-extra");
        const choices = EVAL_MENU.modelSelectChoices(cli, isCurrent, cur.model);
        if (choices.length) {
          const line = emEl("div", "em-fl");
          line.appendChild(emEl("label", null, "模型"));
          const sel = document.createElement("select");
          choices.forEach((o) => {
            const opt = document.createElement("option");
            opt.value = o.id;
            opt.textContent =
              o.labelKind === "keep"
                ? o.model
                  ? `已保存模型：${o.model}`
                  : "沿用已保存设置"
                : o.labelKind === "default"
                  ? `默认模型（${o.model || "自动"}）`
                  : o.label;
            sel.appendChild(opt);
          });
          sel.value = effectiveModels[cli.id] || "";
          sel.addEventListener("change", () => {
            menuModels[cli.id] = sel.value;
            renderMenu();
          });
          line.appendChild(sel);
          extra.appendChild(line);
        }
        const { accounts: cliAccounts, activeAccountId: cliActiveAccountId } = engineAccountsOf(cli.id);
        if (showAccountPicker(cli.id, cliAccounts)) {
          const line = emEl("div", "em-fl");
          line.appendChild(emEl("label", null, "账号"));
          const sel = document.createElement("select");
          const activeAcc = cliAccounts.find((a) => a && a.id === cliActiveAccountId);
          const activeAccLabel = activeAcc
            ? accountLabel(cli.id, activeAcc)
            : cli.id === "codearts"
              ? "本机环境变量"
              : "默认账号";
          const notReady = (a) => (cli.id === "codearts" ? a.hasCredentials === false : a.hasAuth === false);
          const notReadyText = cli.id === "codearts" ? " · 未配置" : " · 未登录";
          const follow = document.createElement("option");
          follow.value = "";
          follow.textContent = `跟随当前账号（${activeAccLabel}）`;
          sel.appendChild(follow);
          cliAccounts.forEach((a) => {
            const opt = document.createElement("option");
            opt.value = a.id;
            opt.textContent = accountLabel(cli.id, a) + (notReady(a) ? notReadyText : "");
            sel.appendChild(opt);
          });
          sel.value = effectiveAccounts[cli.id] || "";
          sel.addEventListener("change", () => {
            menuAccounts[cli.id] = sel.value;
            renderMenu();
          });
          line.appendChild(sel);
          extra.appendChild(line);
        }
        wrap.appendChild(extra);
      }
      list.appendChild(wrap);
    });
    evalMenuEl.appendChild(list);

    const total = selectedUrls.length;
    const apply = emEl(
      "button",
      "primary em-apply",
      picks.length === 0
        ? "请选择 AI 工具"
        : picks.length === 1
          ? `用 ${(rows.find((r) => r.cli.id === picks[0].cliId) || {}).cli?.name || picks[0].cliId} 评估 ${total} 项`
          : `用 ${picks.length} 个工具评估 ${total} 项`,
    );
    apply.type = "button";
    apply.disabled = picks.length === 0;
    apply.addEventListener("click", () => {
      if (!picks.length) return;
      msg("remember-eval-memory", { memory: EVAL_MENU.memoryPatchFromPicks(picks) });
      startBatch(selectedUrls, picks);
    });
    evalMenuEl.appendChild(apply);

    const foot = emEl("div", "em-foot");
    const manage = emEl("button", "em-link", "管理 AI 工具 →");
    manage.type = "button";
    manage.addEventListener("click", openConfig);
    foot.appendChild(manage);
    evalMenuEl.appendChild(foot);
    return;
  }
  if (state.status === "error") {
    evalMenuEl.appendChild(emEl("p", "em-title", "本次评估用哪个 AI 工具？"));
    evalMenuEl.appendChild(emEl("div", "em-alert", "读取本机 AI 工具失败。"));
    const foot = emEl("div", "em-foot");
    const retry = emEl("button", "em-link", "重试");
    retry.type = "button";
    retry.style.color = "var(--muted)";
    retry.addEventListener("click", () => {
      menuState = { status: "loading" };
      renderMenu();
      const req = ++toolsReq;
      msg("get-eval-tools").then((res) => {
        if (req !== toolsReq || !menuOpen) return;
        if (res && res.ok) {
          toolsData = res;
          menuState = { status: "ready", data: res };
          paintToolNote();
        } else {
          menuState = { status: "error" };
        }
        renderMenu();
      });
    });
    const go = emEl("button", "em-link", "去配置页 →");
    go.type = "button";
    go.addEventListener("click", openConfig);
    foot.appendChild(retry);
    foot.appendChild(go);
    evalMenuEl.appendChild(foot);
    return;
  }
  evalMenuEl.appendChild(emEl("p", "em-title", "本次批量评估用哪些 AI 工具？"));
  evalMenuEl.appendChild(emEl("p", "em-sub", "正在读取本机 AI 工具…"));
  const list = emEl("div", "em-list");
  for (let i = 0; i < 3; i++) {
    const sk = emEl("div", "em-skel");
    sk.appendChild(emEl("span", "em-dot"));
    const b1 = document.createElement("i");
    b1.style.width = i === 0 ? "55%" : "45%";
    const b2 = document.createElement("i");
    b2.style.width = "24%";
    b2.style.marginLeft = "auto";
    sk.appendChild(b1);
    sk.appendChild(b2);
    list.appendChild(sk);
  }
  evalMenuEl.appendChild(list);
}

function renderItem(url) {
  let li = items.get(url).li;
  if (!li) {
    li = document.createElement("li");
    li.className = "p-state pending";
    const dot = document.createElement("span");
    dot.className = "p-dot";
    const urlEl = document.createElement("span");
    urlEl.className = "p-url";
    urlEl.textContent = shortUrl(url);
    const scoreEl = document.createElement("span");
    scoreEl.className = "p-score";
    li.append(dot, urlEl, scoreEl);
    progressListEl.appendChild(li);
    items.get(url).li = li;
  }
  const st = items.get(url);
  st.li.className = `p-state ${st.status}`;
  st.li.querySelector(".p-score").textContent =
    st.status === "done" ? (st.score != null ? String(st.score) : "完成") : st.status === "failed" ? "失败" : "";
  return st.li;
}

function shortUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, "") + u.pathname;
  } catch {
    return url;
  }
}

function startBatch(urls, choice) {
  closeMenu();
  evaluating = true;
  progressEl.hidden = false;
  progressListEl.innerHTML = "";
  items.clear();
  for (const url of urls) items.set(url, { status: "pending", score: null, li: null });

  evaluateBtn.disabled = true;
  evaluateBtn.textContent = `评估中 ${urls.length} 个…`;
  if (evaluateMenuBtn) evaluateMenuBtn.disabled = true;

  worker = chrome.runtime.connect({ name: "eval" });
  worker.onMessage.addListener(handleEvalEvent);
  worker.onDisconnect.addListener(() => worker = null);
  const payload = { type: "batch-evaluate", urls };
  // 批量菜单选出的多工具引擎列表；旧调用传单个工具对象时保持原字段。
  if (Array.isArray(choice) && choice.length) {
    payload.engines = choice;
  } else if (choice && choice.cliId) {
    payload.cliId = choice.cliId;
    if (choice.model) payload.model = choice.model;
    if (choice.accountId) payload.accountId = choice.accountId;
  }
  worker.postMessage(payload);
  renderAll();
  refreshSummary();
}

function renderAll() {
  for (const url of items.keys()) renderItem(url);
}

function refreshSummary() {
  const total = items.size;
  const done = [...items.values()].filter((i) => i.status === "done").length;
  const failed = [...items.values()].filter((i) => i.status === "failed").length;
  if (total === 0) {
    progressSummaryEl.textContent = "";
    return;
  }
  const running = total - done - failed - [...items.values()].filter((i) => i.status === "pending").length;
  progressSummaryEl.textContent = `${done}/${total} 完成${running ? ` · ${running} 进行中` : ""}${failed ? ` · ${failed} 失败` : ""}`;
}

function handleEvalEvent(ev) {
  if (!ev) return;
  if (ev.stage === "start") {
    // already seeded by startBatch
  } else if (ev.stage === "status" && ev.text) {
    // "[i/N] http://... (report #n)" → mark that url running
    const url = /(https?:\/\/\S+)/.exec(ev.text)?.[1];
    if (url && items.has(url)) {
      items.get(url).status = "running";
      renderItem(url);
    }
  } else if (ev.stage === "item") {
    if (ev.url && items.has(ev.url)) {
      const it = items.get(ev.url);
      it.status = ev.ok ? "done" : "failed";
      it.score = ev.ok && ev.score != null ? ev.score : null;
      renderItem(ev.url);
    }
  } else if (ev.stage === "done") {
    evaluating = false;
    evaluateBtn.disabled = false;
    evaluateBtn.textContent = "评估选中职位";
    if (evaluateMenuBtn) evaluateMenuBtn.disabled = !EVAL_MENU;
    progressSummaryEl.textContent = `全部完成：${ev.ok} 成功${ev.failed ? `，${ev.failed} 失败` : ""}`;
    // badges refresh happens in the background; nudge the page too via re-probe of selection
    setTimeout(() => paintSelection(), 0);
  } else if (ev.stage === "error") {
    evaluating = false;
    evaluateBtn.disabled = false;
    evaluateBtn.textContent = "评估选中职位";
    if (evaluateMenuBtn) evaluateMenuBtn.disabled = !EVAL_MENU;
    progressSummaryEl.textContent = `评估出错：${ev.error}`;
  }
  refreshSummary();
}

if (evaluateMenuBtn) {
  evaluateMenuBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (evaluateMenuBtn.disabled) return;
    openMenu();
  });
}

document.addEventListener("click", (e) => {
  if (!menuOpen) return;
  if (e.target === evaluateMenuBtn || evaluateMenuBtn?.contains(e.target)) return;
  if (evalMenuEl && evalMenuEl.contains(e.target)) return;
  closeMenu();
});

reprobeBtn.addEventListener("click", () => {
  stateEl.textContent = "检测中…";
  stateEl.className = "state probing";
  chrome.runtime.sendMessage({ type: "get-state", force: true }, async (res) => {
    if (chrome.runtime.lastError) {
      await paintState(null);
      return;
    }
    await paintState(res);
    await paintDiag();
  });
});

document.addEventListener("DOMContentLoaded", () => init());

// 诊断浮层开关：打开时先拉一份最新诊断（popup 每次点开都重建，保证 contentDiag 是当前的）
function closeDiag() { diagOverlay.hidden = true; }
diagBtn.addEventListener("click", async () => {
  await paintDiag();
  diagOverlay.hidden = false;
});
diagCloseBtn.addEventListener("click", closeDiag);
diagDismissBtn.addEventListener("click", closeDiag);
diagOverlay.addEventListener("click", (e) => { if (e.target === diagOverlay) closeDiag(); });

// 复制结果反馈必须落在浮层内部：`#footTip` 在主界面 footer 上，而浮层是全屏
// fixed 覆盖，写在 footer 里用户一个字都看不见，于是「点了没反应」。
// 这里把按钮本身切成成功态，2 秒后复位（按钮 flex:1 定宽居中，换字不抖动）。
const COPY_LABEL = "一键复制诊断";
const COPY_FLASH_MS = 2000;
let copyFlashTimer = null;

function flashCopyResult(ok) {
  if (copyFlashTimer) clearTimeout(copyFlashTimer);
  copyDiagBtn.textContent = ok ? "已复制 ✓" : "复制失败";
  copyDiagBtn.classList.toggle("copied", ok);
  copyFlashTimer = setTimeout(() => {
    copyDiagBtn.textContent = COPY_LABEL;
    copyDiagBtn.classList.remove("copied");
    copyFlashTimer = null;
  }, COPY_FLASH_MS);
}

// One-click copy of the last diagnostic snapshot (popup re-opens each click,
// so lastDiagJson may be stale until paintDiag runs; refresh it on demand and
// copy the freshest values).
copyDiagBtn.addEventListener("click", async () => {
  await paintDiag(); // re-pull so contentDiag is current
  try {
    await navigator.clipboard.writeText(lastDiagJson);
    footTipEl.textContent = "诊断已复制 ✓";
    flashCopyResult(true);
  } catch {
    // Clipboard API can be unavailable in some popup contexts; fall back to
    // a select-and-copy of the pre element. `<pre>` 没有 .select()，须先判断，
    // 否则抛 TypeError 变成 unhandled rejection。
    if (typeof diagEl.select === "function") diagEl.select();
    // execCommand 返回布尔值，只有真的复制成功才报成功，否则用户依旧不知道。
    const copied = document.execCommand("copy");
    footTipEl.textContent = copied ? "诊断已复制 ✓" : "复制失败：请手动选中诊断文本复制";
    flashCopyResult(copied);
  }
});