// 评估工具菜单的「上次选择」记忆（纯逻辑，node --test 可直接钉住）。
//
// 记几样东西：上次在单选菜单里选的工具、每个工具上次用的模型、CodeBuddy / CodeArts /
// 千问办公 / Loomy 上次选的账号。存在服务端 ~/.career-ops-web/config.json 的 evalMemory 字段里，Web 端与
// 招聘平台扩展共用同一份；只影响 ▾ 菜单的默认带出，不改配置页的「当前使用」。

const MAX_MODELS = 64;
const MAX_LEN = 200;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;
/** 支持在评估菜单里临时选账号的引擎（其余引擎的 accountId 一律丢弃）。 */
const MULTI_ACCOUNT_CLIS = new Set(["codebuddy", "codearts", "qwenwork", "loomy"]);

/** @param {unknown} v */
function cleanId(v) {
  if (typeof v !== "string") return "";
  const s = v.trim();
  if (!s || s.length > MAX_LEN || !SAFE_ID_RE.test(s)) return "";
  return s;
}

/**
 * 清洗任意输入的记忆对象：只留合法字符串，脏值一律丢弃而不是报错。
 * @param {unknown} raw
 * @returns {{ cliId?: string, models: Record<string, string>, codebuddyAccountId?: string, codeartsAccountId?: string, qwenworkAccountId?: string, loomyAccountId?: string }}
 */
export function sanitizeEvalMemory(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = { models: {} };
  const cliId = cleanId(src.cliId);
  if (cliId) out.cliId = cliId;
  const models = src.models && typeof src.models === "object" && !Array.isArray(src.models) ? src.models : {};
  let count = 0;
  for (const [key, value] of Object.entries(models)) {
    if (count >= MAX_MODELS) break;
    const cli = cleanId(key);
    const model = cleanId(value);
    if (!cli || !model) continue;
    out.models[cli] = model;
    count += 1;
  }
  const account = cleanId(src.codebuddyAccountId);
  if (account) out.codebuddyAccountId = account;
  const codeartsAccount = cleanId(src.codeartsAccountId);
  if (codeartsAccount) out.codeartsAccountId = codeartsAccount;
  const qwenworkAccount = cleanId(src.qwenworkAccountId);
  if (qwenworkAccount) out.qwenworkAccountId = qwenworkAccount;
  const loomyAccount = cleanId(src.loomyAccountId);
  if (loomyAccount) out.loomyAccountId = loomyAccount;
  return out;
}

/**
 * 把一次新的选择并入已有记忆：同名字段覆盖，其余保留。
 * @param {unknown} current
 * @param {unknown} patch
 */
export function mergeEvalMemory(current, patch) {
  const base = sanitizeEvalMemory(current);
  const next = sanitizeEvalMemory(patch);
  const rawPatch = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  const mergedModels = { ...base.models, ...next.models };
  // 显式传空串 = 清除该工具记住的模型（用户这次选了「默认模型」）。
  if (rawPatch.models && typeof rawPatch.models === "object" && !Array.isArray(rawPatch.models)) {
    for (const [key, value] of Object.entries(rawPatch.models)) {
      const cli = cleanId(key);
      if (cli && value === "") delete mergedModels[cli];
    }
  }
  let account = next.codebuddyAccountId || base.codebuddyAccountId || "";
  // 显式传空串 = 清除记住的账号（用户这次选了「跟随当前账号」）。
  if (Object.prototype.hasOwnProperty.call(rawPatch, "codebuddyAccountId") && rawPatch.codebuddyAccountId === "") {
    account = "";
  }
  let codeartsAccount = next.codeartsAccountId || base.codeartsAccountId || "";
  if (Object.prototype.hasOwnProperty.call(rawPatch, "codeartsAccountId") && rawPatch.codeartsAccountId === "") {
    codeartsAccount = "";
  }
  let qwenworkAccount = next.qwenworkAccountId || base.qwenworkAccountId || "";
  if (Object.prototype.hasOwnProperty.call(rawPatch, "qwenworkAccountId") && rawPatch.qwenworkAccountId === "") {
    qwenworkAccount = "";
  }
  let loomyAccount = next.loomyAccountId || base.loomyAccountId || "";
  if (Object.prototype.hasOwnProperty.call(rawPatch, "loomyAccountId") && rawPatch.loomyAccountId === "") {
    loomyAccount = "";
  }
  let cliId = next.cliId || base.cliId || "";
  if (Object.prototype.hasOwnProperty.call(rawPatch, "cliId") && rawPatch.cliId === "") cliId = "";
  return {
    ...(cliId ? { cliId } : {}),
    models: mergedModels,
    ...(account ? { codebuddyAccountId: account } : {}),
    ...(codeartsAccount ? { codeartsAccountId: codeartsAccount } : {}),
    ...(qwenworkAccount ? { qwenworkAccountId: qwenworkAccount } : {}),
    ...(loomyAccount ? { loomyAccountId: loomyAccount } : {}),
  };
}

/**
 * 该工具在菜单里默认带出的模型：记住的值必须仍在该工具的模型目录里（当前工具也允许
 * 等于已保存模型），否则回落到默认档。
 * @param {{ model?: { options?: { id?: string }[] } } | null | undefined} cli
 * @param {boolean} isCurrent
 * @param {string | null | undefined} savedModel
 * @param {string | undefined} rememberedModel
 * @returns {string}
 */
export function resolveRememberedModel(cli, isCurrent, savedModel, rememberedModel) {
  const saved = typeof savedModel === "string" ? savedModel : "";
  const remembered = cleanId(rememberedModel);
  const options = Array.isArray(cli?.model?.options) ? cli.model.options : [];
  const known = options.some((o) => o && o.id === remembered);
  if (remembered && (known || (isCurrent && remembered === saved))) return remembered;
  return isCurrent ? saved : "";
}

/**
 * 默认带出的账号（CodeBuddy / CodeArts）：记住的账号必须在当前账号列表里且可用
 * （CodeBuddy 看 hasAuth，CodeArts 看 hasCredentials），否则跟随当前账号（空串）。
 * @param {{ id?: string, hasAuth?: boolean, hasCredentials?: boolean }[] | null | undefined} accounts
 * @param {string | undefined} rememberedAccountId
 * @returns {string}
 */
export function resolveRememberedAccount(accounts, rememberedAccountId) {
  const id = cleanId(rememberedAccountId);
  if (!id) return "";
  const list = Array.isArray(accounts) ? accounts : [];
  const hit = list.find((a) => a && a.id === id);
  return hit && hit.hasAuth !== false && hit.hasCredentials !== false ? id : "";
}

/**
 * 单选菜单的最后派发参数。选的是当前工具且模型 / 账号都没改时返回 null
 * （让派发沿用配置页当前设置）；其余情况返回只影响本次的覆盖值。
 * @param {{ currentCliId?: string | null, currentModel?: string | null, selectedCliId: string, pickedModel?: string, accountId?: string }} p
 * @returns {{ cliId: string, model?: string, accountId?: string } | null}
 */
export function buildSingleEnginePick(p) {
  const cliId = cleanId(p && p.selectedCliId);
  if (!cliId) return null;
  const model = cleanId(p.pickedModel);
  const accountId = MULTI_ACCOUNT_CLIS.has(cliId) ? cleanId(p.accountId) : "";
  const isCurrent = !!p.currentCliId && cliId === p.currentCliId;
  const saved = typeof p.currentModel === "string" ? p.currentModel : "";
  if (isCurrent) {
    const modelSame = !model || model === saved;
    if (modelSame && !accountId) return null;
    return { cliId, ...(model ? { model } : {}), ...(accountId ? { accountId } : {}) };
  }
  return { cliId, ...(model ? { model } : {}), ...(accountId ? { accountId } : {}) };
}

/**
 * 把一次选择折成要写入服务端记忆的补丁。
 * @param {{ cliId?: string, model?: string, accountId?: string } | null | undefined} pick
 */
export function memoryPatchFromPick(pick) {
  const cliId = cleanId(pick && pick.cliId);
  if (!cliId) return { models: {} };
  const model = cleanId(pick.model);
  const accountId = MULTI_ACCOUNT_CLIS.has(cliId) ? cleanId(pick.accountId) : "";
  return {
    cliId,
    // 空串也一并带上：服务端把它当作「清除该工具记住的模型」，回到默认档。
    models: { [cliId]: model },
    ...(cliId === "codebuddy" ? { codebuddyAccountId: accountId } : {}),
    ...(cliId === "codearts" ? { codeartsAccountId: accountId } : {}),
    ...(cliId === "qwenwork" ? { qwenworkAccountId: accountId } : {}),
    ...(cliId === "loomy" ? { loomyAccountId: accountId } : {}),
  };
}

/**
 * 批量菜单：把每个选中工具的模型与账号（多账号引擎）一起并入记忆补丁。
 * @param {{ cliId?: string, model?: string, accountId?: string }[] | null | undefined} picks
 */
export function memoryPatchFromPicks(picks) {
  const models = {};
  let codebuddyAccountId = null;
  let codeartsAccountId = null;
  let qwenworkAccountId = null;
  let loomyAccountId = null;
  for (const pick of Array.isArray(picks) ? picks : []) {
    const cliId = cleanId(pick && pick.cliId);
    if (!cliId) continue;
    const model = cleanId(pick.model);
    models[cliId] = model;
    if (cliId === "codebuddy") codebuddyAccountId = cleanId(pick.accountId);
    if (cliId === "codearts") codeartsAccountId = cleanId(pick.accountId);
    if (cliId === "qwenwork") qwenworkAccountId = cleanId(pick.accountId);
    if (cliId === "loomy") loomyAccountId = cleanId(pick.accountId);
  }
  return {
    models,
    ...(codebuddyAccountId !== null ? { codebuddyAccountId } : {}),
    ...(codeartsAccountId !== null ? { codeartsAccountId } : {}),
    ...(qwenworkAccountId !== null ? { qwenworkAccountId } : {}),
    ...(loomyAccountId !== null ? { loomyAccountId } : {}),
  };
}
