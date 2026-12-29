// eval-menu-pure.js — 评估工具菜单的纯逻辑层（web 菜单同口径）。
//
// 从 content script / background / popup 里剥出三件能脱离浏览器单测的判断：
//   • isSelectableTool     —— 已安装且可用（usable !== false）才能点选；
//   • splitInstalledTools  —— 把已安装工具拆成「当前设置」与「其他工具」两组；
//   • resolveDispatchEngine—— 显式选其他工具时只用该工具的默认模型，绝不继承
//                             配置页为「当前使用」保存的 model（跨引擎脏模型）。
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

  /**
   * 本次派发实际使用的引擎。
   * 未显式指定 cliId（或显式指定的就是配置页当前工具）→ 沿用配置页的 cliId + model；
   * 显式指定其他工具 → 用该工具自己的默认模型（model 为空时不回填 cfg.model）。
   */
  function resolveDispatchEngine(opts) {
    var o = opts || {};
    var cfgCliId = typeof o.cfgCliId === "string" ? o.cfgCliId : "";
    var cfgModel = typeof o.cfgModel === "string" && o.cfgModel ? o.cfgModel : null;
    var picked = typeof o.cliId === "string" ? o.cliId : "";
    var explicitModel = typeof o.model === "string" && o.model ? o.model : null;
    var effectiveCliId = picked || cfgCliId;
    if (picked && picked !== cfgCliId) {
      return { cliId: effectiveCliId, model: explicitModel };
    }
    return { cliId: effectiveCliId, model: explicitModel || cfgModel };
  }

  var api = {
    isSelectableTool: isSelectableTool,
    splitInstalledTools: splitInstalledTools,
    resolveDispatchEngine: resolveDispatchEngine,
  };

  if (typeof self !== "undefined" && self && !self.__careerOpsEvalMenuPure) {
    self.__careerOpsEvalMenuPure = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
