// eval-menu-pure.js — 评估工具菜单的纯逻辑层（web 菜单同口径）。
//
// 从 content script / background / popup 里剥出能脱离浏览器单测的判断：
//   • isSelectableTool / splitInstalledTools —— 已安装且可用才能点选；当前设置单独取出；
//   • sanitizeToolOrder / sortToolsByOrder / orderInstalledTools / evalMenuRows —— 配置页拖拽
//                               设置的工具顺序（与 web 菜单同口径，当前设置只打标不置顶）；
//   • resolveDispatchEngine —— 显式换工具时只用该工具选定的模型（没有就交给默认），绝不继承
//                              配置页为「当前使用」保存的 model（跨引擎脏模型）；多账号引擎透传账号；
//   • modelSelectChoices / effectiveEngineModel —— 单选、批量菜单里的模型下拉项；
//   • resolveRememberedModel / resolveRememberedAccount —— 上次选择的模型 / 账号是否仍有效；
//   • buildSingleEnginePick / buildBatchEnginePicks —— 把菜单状态折成派发参数；
//   • distributeCounts / engineSlots —— 批量按顺序轮流分配预览；
//   • memoryPatchFromPick / memoryPatchFromPicks —— 折成写入服务端记忆的补丁。
//
// content script / popup 以经典脚本加载，经 self.__careerOpsEvalMenuPure 取用；
// background.js 经 importScripts 引入；node 单测以 module.exports 守卫直接 import。
// 本文件严禁引用 chrome/window/document/location —— service worker 里没有 window。

(function () {
  "use strict";

  /** 已安装且 --version 有输出的工具才可点选（与 web isSelectableTool 同口径）。 */
  function isSelectableTool(cli) {
    return !!cli && cli.installed !== false && cli.usable !== false;
  }

  /**
   * 只列已安装工具；当前设置项单独取出，其余按检测顺序保留。
   * 当前设置未安装（或未配置）时 current 为 null，仍返回其余已安装工具。
   */
  function splitInstalledTools(clis, currentCliId) {
    var list = Array.isArray(clis) ? clis : [];
    var installed = list.filter(function (c) {
      return c && c.installed;
    });
    var current = currentCliId
      ? installed.find(function (c) {
          return c.id === currentCliId;
        }) || null
      : null;
    var others = installed.filter(function (c) {
      return c.id !== currentCliId;
    });
    return { current: current, others: others };
  }

  /** 清洗配置页设置的工具顺序：只留非空字符串，去重保序（同 web sanitizeToolOrder）。 */
  function sanitizeToolOrder(value) {
    var list = Array.isArray(value) ? value : [];
    var out = [];
    var seen = {};
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (typeof item !== "string") continue;
      var id = item.trim();
      if (!id || Object.prototype.hasOwnProperty.call(seen, id)) continue;
      seen[id] = true;
      out.push(id);
    }
    return out;
  }

  /** 按用户顺序重排工具列表：表里没有的（如新装的）保持原相对顺序排在末尾（同 web sortToolsByOrder）。 */
  function sortToolsByOrder(list, toolOrder) {
    var items = Array.isArray(list)
      ? list.filter(function (c) {
          return !!c;
        })
      : [];
    var order = sanitizeToolOrder(toolOrder);
    if (!order.length) return items;
    var rank = {};
    order.forEach(function (id, index) {
      rank[id] = index;
    });
    return items
      .map(function (item, index) {
        return { item: item, index: index };
      })
      .sort(function (a, b) {
        var ra = Object.prototype.hasOwnProperty.call(rank, a.item.id) ? rank[a.item.id] : Infinity;
        var rb = Object.prototype.hasOwnProperty.call(rank, b.item.id) ? rank[b.item.id] : Infinity;
        if (ra !== rb) return ra - rb;
        return a.index - b.index;
      })
      .map(function (entry) {
        return entry.item;
      });
  }

  /** 已安装工具按用户顺序排列（同 web orderInstalledTools）。 */
  function orderInstalledTools(clis, toolOrder) {
    var installed = (Array.isArray(clis) ? clis : []).filter(function (c) {
      return c && c.installed;
    });
    return sortToolsByOrder(installed, toolOrder);
  }

  /**
   * 评估 / 重试菜单的完整行列表（同 web evalMenuRows）：
   * - 配了自定义顺序：整表按顺序排，当前设置只打标不再强制置顶；
   *   当前工具不在已安装列表里时仍占位保留在最前；
   * - 没配顺序：当前设置置顶，其余按检测顺序（旧行为）。
   */
  function evalMenuRows(clis, currentCliId, toolOrder) {
    var split = splitInstalledTools(clis, currentCliId);
    var order = sanitizeToolOrder(toolOrder);
    if (!order.length) {
      var legacy = [];
      if (currentCliId) legacy.push({ cli: split.current || { id: currentCliId }, isCurrent: true });
      split.others.forEach(function (cli) {
        legacy.push({ cli: cli, isCurrent: false });
      });
      return legacy;
    }
    var rows = orderInstalledTools(clis, order).map(function (cli) {
      return { cli: cli, isCurrent: !!currentCliId && cli.id === currentCliId };
    });
    var hasCurrent = rows.some(function (r) {
      return r.isCurrent;
    });
    if (currentCliId && !hasCurrent) {
      rows.unshift({ cli: split.current || { id: currentCliId }, isCurrent: true });
    }
    return rows;
  }

  function cleanId(v) {
    if (typeof v !== "string") return "";
    var s = v.trim();
    if (!s || s.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(s)) return "";
    return s;
  }

  // 多账号引擎：菜单显示账号下拉、派发透传 accountId 白名单，以及各自在 evalMemory 里的字段名。
  var ACCOUNT_MEMORY_KEY = {
    codebuddy: "codebuddyAccountId",
    codearts: "codeartsAccountId",
    qwenwork: "qwenworkAccountId",
    loomy: "loomyAccountId",
  };

  function isMultiAccountCli(cliId) {
    return Object.prototype.hasOwnProperty.call(ACCOUNT_MEMORY_KEY, cliId);
  }

  function accountMemoryKey(cliId) {
    return isMultiAccountCli(cliId) ? ACCOUNT_MEMORY_KEY[cliId] : "";
  }

  function cleanMemory(raw) {
    var src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    var out = { models: {} };
    var cliId = cleanId(src.cliId);
    if (cliId) out.cliId = cliId;
    var models = src.models && typeof src.models === "object" && !Array.isArray(src.models) ? src.models : {};
    var count = 0;
    Object.keys(models).forEach(function (key) {
      if (count >= 64) return;
      var cli = cleanId(key);
      var model = cleanId(models[key]);
      if (!cli || !model) return;
      out.models[cli] = model;
      count += 1;
    });
    Object.keys(ACCOUNT_MEMORY_KEY).forEach(function (cli) {
      var account = cleanId(src[ACCOUNT_MEMORY_KEY[cli]]);
      if (account) out[ACCOUNT_MEMORY_KEY[cli]] = account;
    });
    return out;
  }

  /**
   * 本次派发实际使用的引擎。
   * 未显式指定 cliId（或显式指定的就是配置页当前工具）→ 沿用配置页的 cliId + model；
   * 显式指定其他工具 → 用显式模型或空（交给该工具的默认模型），不回填 cfg.model。
   * accountId 仅多账号引擎（CodeBuddy / CodeArts / 千问办公 / Loomy）透传（未指定 = 跟随后端登记的当前账号）。
   */
  function resolveDispatchEngine(opts) {
    var o = opts || {};
    var cfgCliId = typeof o.cfgCliId === "string" ? o.cfgCliId : "";
    var cfgModel = typeof o.cfgModel === "string" && o.cfgModel ? o.cfgModel : null;
    var picked = typeof o.cliId === "string" ? o.cliId : "";
    var explicitModel = typeof o.model === "string" && o.model ? o.model : null;
    var explicitAccount = typeof o.accountId === "string" && o.accountId ? o.accountId : "";
    var effectiveCliId = picked || cfgCliId;
    var model = picked && picked !== cfgCliId ? explicitModel : explicitModel || cfgModel;
    var out = { cliId: effectiveCliId, model: model };
    if (isMultiAccountCli(effectiveCliId) && explicitAccount) out.accountId = explicitAccount;
    return out;
  }

  /** 某个工具的模型下拉项（同 web modelSelectChoices）：第一项恒为「沿用/默认」档。 */
  function modelSelectChoices(cli, isCurrent, savedModel) {
    var saved = typeof savedModel === "string" ? savedModel : "";
    var options = cli && cli.model && Array.isArray(cli.model.options) ? cli.model.options : [];
    var list = options
      .filter(function (o) {
        return o && typeof o.id === "string" && o.id;
      })
      .map(function (o) {
        return { id: o.id, labelKind: "option", label: o.label || o.id };
      });
    if (isCurrent) {
      var rest = saved
        ? list.filter(function (o) {
            return o.id !== saved;
          })
        : list;
      return [{ id: saved, labelKind: "keep", model: saved }].concat(rest);
    }
    return [{ id: "", labelKind: "default", model: (cli && cli.model && cli.model.default) || "" }].concat(list);
  }

  /** 该工具最终会用的模型（分配预览 / 按钮文案用）。 */
  function effectiveEngineModel(cli, isCurrent, savedModel, pickedModel) {
    var picked = typeof pickedModel === "string" ? pickedModel : "";
    if (isCurrent) return picked || (typeof savedModel === "string" ? savedModel : "");
    return picked || (cli && cli.model && cli.model.default) || "";
  }

  function resolveRememberedModel(cli, isCurrent, savedModel, rememberedModel) {
    var saved = typeof savedModel === "string" ? savedModel : "";
    var remembered = cleanId(rememberedModel);
    var options = cli && cli.model && Array.isArray(cli.model.options) ? cli.model.options : [];
    var known = options.some(function (o) {
      return o && o.id === remembered;
    });
    if (remembered && (known || (isCurrent && remembered === saved))) return remembered;
    return isCurrent ? saved : "";
  }

  function resolveRememberedAccount(accounts, rememberedAccountId) {
    var id = cleanId(rememberedAccountId);
    if (!id) return "";
    var list = Array.isArray(accounts) ? accounts : [];
    var hit = list.find(function (a) {
      return a && a.id === id;
    });
    return hit && hit.hasAuth !== false && hit.hasCredentials !== false ? id : "";
  }

  /** 单选菜单的派发参数：当前工具且模型 / 账号都没改时 null（走配置页默认）。 */
  function buildSingleEnginePick(p) {
    var src = p || {};
    var cliId = cleanId(src.selectedCliId);
    if (!cliId) return null;
    var model = cleanId(src.pickedModel);
    var accountId = isMultiAccountCli(cliId) ? cleanId(src.accountId) : "";
    var isCurrent = !!src.currentCliId && cliId === src.currentCliId;
    var saved = typeof src.currentModel === "string" ? src.currentModel : "";
    if (isCurrent && (!model || model === saved) && !accountId) return null;
    var out = { cliId: cliId };
    if (model) out.model = model;
    if (accountId) out.accountId = accountId;
    return out;
  }

  /** 批量菜单的勾选状态折成有序引擎列表（同 web buildBatchEnginePicks；配了自定义顺序按顺序排）。 */
  function buildBatchEnginePicks(split, checkedIds, models, savedModel, accounts, toolOrder) {
    var checked = checkedIds instanceof Set ? checkedIds : new Set(Array.isArray(checkedIds) ? checkedIds : []);
    var picks = [];
    var rows = sortToolsByOrder(
      []
        .concat(split && split.current ? [split.current] : [])
        .concat((split && split.others) || []),
      toolOrder
    );
    rows.forEach(function (cli) {
      if (!cli || !cli.id || !checked.has(cli.id) || !isSelectableTool(cli)) return;
      var isCurrent = !!(split && split.current && split.current.id === cli.id);
      var picked = models && typeof models[cli.id] === "string" ? models[cli.id] : "";
      var model = isCurrent
        ? picked || (typeof savedModel === "string" ? savedModel : "")
        : picked;
      var acct = accounts && typeof accounts[cli.id] === "string" ? accounts[cli.id] : "";
      var pick = { cliId: cli.id };
      if (model) pick.model = model;
      if (acct && isMultiAccountCli(cli.id)) pick.accountId = acct;
      picks.push(pick);
    });
    return picks;
  }

  function distributeCounts(total, engines, offset) {
    var list = Array.isArray(engines) ? engines : [];
    if (!list.length) return [];
    var counts = list.map(function () {
      return 0;
    });
    var m = Math.max(0, Math.trunc(total) || 0);
    var base = Math.trunc(offset) || 0;
    for (var i = 0; i < m; i++) counts[(((base + i) % list.length) + list.length) % list.length] += 1;
    return counts;
  }

  function engineSlots(total, engines) {
    var list = Array.isArray(engines) ? engines : [];
    var slots = list.map(function () {
      return [];
    });
    if (!list.length) return slots;
    var m = Math.max(0, Math.trunc(total) || 0);
    for (var i = 0; i < m; i++) slots[i % list.length].push(i + 1);
    return slots;
  }

  function memoryPatchFromPick(pick) {
    var cliId = cleanId(pick && pick.cliId);
    if (!cliId) return { models: {} };
    var model = cleanId(pick && pick.model);
    var accountId = isMultiAccountCli(cliId) ? cleanId(pick && pick.accountId) : "";
    var out = { cliId: cliId, models: {} };
    // 空串表示清除该工具记住的模型 / 账号（用户这次选了默认模型 / 跟随当前账号）。
    out.models[cliId] = model;
    var key = accountMemoryKey(cliId);
    if (key) out[key] = accountId;
    return out;
  }

  function memoryPatchFromPicks(picks) {
    var models = {};
    var accountIds = {};
    (Array.isArray(picks) ? picks : []).forEach(function (pick) {
      var cliId = cleanId(pick && pick.cliId);
      if (!cliId) return;
      models[cliId] = cleanId(pick && pick.model);
      var key = accountMemoryKey(cliId);
      if (key) accountIds[key] = cleanId(pick && pick.accountId);
    });
    var out = { models: models };
    Object.keys(accountIds).forEach(function (key) {
      out[key] = accountIds[key];
    });
    return out;
  }

  var api = {
    isSelectableTool: isSelectableTool,
    splitInstalledTools: splitInstalledTools,
    sanitizeToolOrder: sanitizeToolOrder,
    sortToolsByOrder: sortToolsByOrder,
    orderInstalledTools: orderInstalledTools,
    evalMenuRows: evalMenuRows,
    isMultiAccountCli: isMultiAccountCli,
    accountMemoryKey: accountMemoryKey,
    cleanMemory: cleanMemory,
    resolveDispatchEngine: resolveDispatchEngine,
    modelSelectChoices: modelSelectChoices,
    effectiveEngineModel: effectiveEngineModel,
    resolveRememberedModel: resolveRememberedModel,
    resolveRememberedAccount: resolveRememberedAccount,
    buildSingleEnginePick: buildSingleEnginePick,
    buildBatchEnginePicks: buildBatchEnginePicks,
    distributeCounts: distributeCounts,
    engineSlots: engineSlots,
    memoryPatchFromPick: memoryPatchFromPick,
    memoryPatchFromPicks: memoryPatchFromPicks,
  };

  if (typeof self !== "undefined" && self && !self.__careerOpsEvalMenuPure) {
    self.__careerOpsEvalMenuPure = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
