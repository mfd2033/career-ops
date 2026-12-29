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
    evalToolNote.appendChild(document.createTextNode("；点 ▾ 可临时换一个工具。"));
  } else {
    evalToolNote.textContent = "默认用配置页「当前使用」；点 ▾ 可临时换一个工具。";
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
    const split = EVAL_MENU
      ? EVAL_MENU.splitInstalledTools(data.clis, cur.cliId)
      : { current: null, others: [] };
    const name = currentToolName(data);
    evalMenuEl.appendChild(emEl("p", "em-title", "本次评估用哪个 AI 工具？"));
    const sub = emEl("p", "em-sub");
    sub.appendChild(document.createTextNode("不选就用配置页的「当前使用」："));
    const strong = document.createElement("strong");
    strong.textContent = name;
    sub.appendChild(strong);
    evalMenuEl.appendChild(sub);
    const list = emEl("div", "em-list");
    const curRow = cur.cliId ? split.current || { id: cur.cliId } : null;
    if (curRow) {
      const btn = emEl("button", "em-item current");
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      btn.appendChild(emEl("span", "em-dot"));
      const body = emEl("span", "em-body");
      const nm = emEl("span", "em-name");
      nm.appendChild(document.createTextNode(curRow.name || curRow.id));
      if (curRow.version) nm.appendChild(emEl("span", "em-ver", fmtVersion(curRow.version)));
      body.appendChild(nm);
      body.appendChild(emEl("span", "em-desc", cur.model ? `沿用已保存模型：${cur.model}` : "沿用已保存的模型设置"));
      btn.appendChild(body);
      btn.appendChild(emEl("span", "em-badge current", "当前设置"));
      btn.addEventListener("click", () => {
        closeMenu();
        startBatch(selectedUrls, null);
      });
      list.appendChild(btn);
    }
    split.others.forEach((cli) => {
      const selectable = EVAL_MENU ? EVAL_MENU.isSelectableTool(cli) : true;
      const btn = emEl("button", "em-item");
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      if (!selectable) {
        btn.disabled = true;
        btn.setAttribute("aria-disabled", "true");
      }
      btn.appendChild(emEl("span", "em-dot"));
      const body = emEl("span", "em-body");
      const nm = emEl("span", "em-name");
      nm.appendChild(document.createTextNode(cli.name || cli.id));
      if (cli.version) nm.appendChild(emEl("span", "em-ver", fmtVersion(cli.version)));
      body.appendChild(nm);
      body.appendChild(
        emEl("span", "em-desc", selectable ? "使用该工具默认模型" : "已安装，但 --version 无输出，暂时不可用"),
      );
      btn.appendChild(body);
      if (!selectable) btn.appendChild(emEl("span", "em-badge unusable", "不可用"));
      if (selectable) {
        btn.addEventListener("click", () => {
          closeMenu();
          startBatch(selectedUrls, { cliId: cli.id });
        });
      }
      list.appendChild(btn);
    });
    evalMenuEl.appendChild(list);
    evalMenuEl.appendChild(
      emEl("p", "em-note", "切到其他工具时使用它的默认模型；配置页的「当前使用」和已保存的模型都不会改变。"),
    );
    const foot = emEl("div", "em-foot");
    const manage = emEl("button", "em-link", "管理 AI 工具 →");
    manage.type = "button";
    manage.addEventListener("click", openConfig);
    foot.appendChild(manage);
    foot.appendChild(emEl("span", "em-hint", "点选即开始评估"));
    evalMenuEl.appendChild(foot);
    return;
  }
  if (state.status === "error") {
    evalMenuEl.appendChild(emEl("p", "em-title", "本次评估用哪个 AI 工具？"));
    evalMenuEl.appendChild(emEl("p", "em-sub", "不选就用配置页「当前使用」的 AI 工具。"));
    evalMenuEl.appendChild(emEl("div", "em-alert", "读取本机 AI 工具失败。可以重试；主按钮仍可直接用当前设置评估。"));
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
  evalMenuEl.appendChild(emEl("p", "em-title", "本次评估用哪个 AI 工具？"));
  evalMenuEl.appendChild(emEl("p", "em-sub", "不选就用配置页「当前使用」的 AI 工具。"));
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
  evalMenuEl.appendChild(emEl("p", "em-note", "正在读取这台电脑上已安装的 AI 工具…"));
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
  if (choice && choice.cliId) payload.cliId = choice.cliId;
  if (choice && choice.model) payload.model = choice.model;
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