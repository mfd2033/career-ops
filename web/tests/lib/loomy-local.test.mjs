// loomy-local.mjs 单测：本机 Loomy 账号读取（2.x 加密文件 + 旧版兜底）与纯函数。
//
// Run: node --test web/tests/lib/loomy-local.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  LOOMY_BASE_URL,
  LOOMY_DEFAULT_MODEL,
  fetchLoomyModels,
  isLoomyAuthPayload,
  isValidLoomySession,
  maskPhone,
  parseLoomyCredential,
  parseLoomyProfile,
  parseLoomySessionInput,
  parseLoomyUserDataDirs,
  pickLoomyChatModels,
  readLoomyLocalAccount,
  resetLoomyLocalCache,
  decryptLoomyV10,
} from "../../src/lib/loomy-local.mjs";

const SESSION = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

function encryptV10(masterKey, plain) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, nonce);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from("v10", "latin1"), nonce, body, cipher.getAuthTag()]);
}

function seedLoomyDir(dir, masterKey, credentialObj, profileObj) {
  mkdirSync(join(dir, "Cache", "official-models"), { recursive: true });
  mkdirSync(join(dir, "Cache", "auth"), { recursive: true });
  const enc = Buffer.concat([Buffer.from("DPAPI", "latin1"), Buffer.from("wrapped-master-key")]);
  writeFileSync(join(dir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: enc.toString("base64") } }), "utf8");
  writeFileSync(join(dir, "Cache", "official-models", "session.enc"), encryptV10(masterKey, JSON.stringify(credentialObj)));
  if (profileObj) writeFileSync(join(dir, "Cache", "auth", "profile.json"), JSON.stringify(profileObj), "utf8");
}

function seedLoomy2x(home, masterKey, credentialObj, profileObj) {
  seedLoomyDir(join(home, ".loomy"), masterKey, credentialObj, profileObj);
}

test("maskPhone：保留前 3 后 4，已打码或非手机号原样返回", () => {
  assert.equal(maskPhone("15912340753"), "159****0753");
  assert.equal(maskPhone("15912340753"), "159****0753");
  assert.equal(maskPhone("159****0753"), "159****0753");
  assert.equal(maskPhone(""), "");
  assert.equal(maskPhone("123"), "123");
});

test("isValidLoomySession / parseLoomySessionInput：32 位十六进制或 Loomy JSON", () => {
  assert.equal(isValidLoomySession(SESSION), true);
  assert.equal(isValidLoomySession("short"), false);
  assert.equal(isValidLoomySession("z".repeat(32)), false);
  assert.deepEqual(parseLoomySessionInput(SESSION), { session: SESSION, userId: "", phone: "" });
  assert.deepEqual(parseLoomySessionInput(SESSION.toUpperCase()), { session: SESSION, userId: "", phone: "" });
  // 旧版 auth-session.json
  assert.deepEqual(
    parseLoomySessionInput(JSON.stringify({ session: SESSION, userid: "u-legacy", phone: "15912340753" })),
    { session: SESSION, userId: "u-legacy", phone: "15912340753" },
  );
  // 新版 session.enc 明文形状
  assert.deepEqual(
    parseLoomySessionInput(JSON.stringify({ account: { userId: "u2" }, value: { userId: "u2", session: SESSION } })),
    { session: SESSION, userId: "u2", phone: "" },
  );
  assert.equal(parseLoomySessionInput("not-a-session"), null);
  assert.equal(parseLoomySessionInput(""), null);
});

test("decryptLoomyV10：AES-256-GCM 往返、错密钥/坏数据返回 null", () => {
  const key = crypto.randomBytes(32);
  const blob = encryptV10(key, JSON.stringify({ hello: "世界" }));
  assert.equal(decryptLoomyV10(key, blob), JSON.stringify({ hello: "世界" }));
  assert.equal(decryptLoomyV10(crypto.randomBytes(32), blob), null);
  assert.equal(decryptLoomyV10(key, Buffer.from("v10short")), null);
  assert.equal(decryptLoomyV10(crypto.randomBytes(16), blob), null);
});

test("parseLoomyCredential / parseLoomyProfile：抽账号与身份，userId 不匹配不给昵称", () => {
  const cred = parseLoomyCredential(
    JSON.stringify({
      version: 2,
      account: { userId: "u1" },
      value: { userId: "u1", session: SESSION, baseUrl: "https://custom/v1", expiresAt: 123 },
    }),
  );
  assert.deepEqual(cred, { userId: "u1", session: SESSION, baseUrl: "https://custom/v1", expiresAt: 123 });
  // baseUrl 缺失时回落默认网关
  const fallback = parseLoomyCredential(JSON.stringify({ value: { session: SESSION } }));
  assert.equal(fallback.baseUrl, LOOMY_BASE_URL);
  assert.equal(parseLoomyCredential("{}"), null);

  const profile = JSON.stringify({
    account: { userId: "u1" },
    identity: { maskedPhone: "159****0753" },
    profile: { nickname: "小马哥" },
  });
  assert.deepEqual(parseLoomyProfile(profile, "u1"), { nickname: "小马哥", maskedPhone: "159****0753" });
  assert.deepEqual(parseLoomyProfile(profile, "other"), { nickname: "", maskedPhone: "" });
});

test("isLoomyAuthPayload：识别业务码 100002（字符串与数字）", () => {
  assert.equal(isLoomyAuthPayload({ code: "100002", desc: "登录已失效" }), true);
  assert.equal(isLoomyAuthPayload({ code: 100002 }), true);
  assert.equal(isLoomyAuthPayload({ code: "0", choices: [] }), false);
  assert.equal(isLoomyAuthPayload(null), false);
});

test("pickLoomyChatModels：只留文本对话模型，排除生图/视频并去重", () => {
  const models = pickLoomyChatModels({
    data: [
      { id: "spark-x2.6", name: "Spark", type: "chat", capabilities: { output_modalities: ["text"] } },
      { id: "img-1", type: "image", capabilities: { output_modalities: ["image"] } },
      { id: "seedance-1", type: "chat", capabilities: { output_modalities: ["video"] } },
      { id: "spark-x2.6", name: "dup", type: "chat" },
      { id: "auto", type: "chat", capabilities: { output_modalities: ["text"] } },
      { id: "", name: "empty" },
    ],
  });
  assert.deepEqual(models, [
    { id: "spark-x2.6", name: "Spark" },
    { id: "auto", name: "auto" },
  ]);
});

test("readLoomyLocalAccount：解密 2.x session.enc 并合并 profile，按缓存复用", () => {
  const home = mkdtempSync(join(tmpdir(), "loomy-home-"));
  try {
    resetLoomyLocalCache();
    const masterKey = crypto.randomBytes(32);
    seedLoomy2x(
      home,
      masterKey,
      {
        version: 2,
        account: { userId: "u1" },
        value: { userId: "u1", session: SESSION, baseUrl: LOOMY_BASE_URL, expiresAt: 999 },
      },
      { account: { userId: "u1" }, identity: { maskedPhone: "159****0753" }, profile: { nickname: "小马哥" } },
    );
    let dpapiCalls = 0;
    let seen = null;
    const dpapi = (buf) => {
      dpapiCalls += 1;
      seen = buf;
      return masterKey;
    };
    const acc = readLoomyLocalAccount({ home, dpapi, useCache: false });
    assert.equal(acc.userId, "u1");
    assert.equal(acc.session, SESSION);
    assert.equal(acc.nickname, "小马哥");
    assert.equal(acc.maskedPhone, "159****0753");
    assert.equal(seen.toString(), "wrapped-master-key", "DPAPI 前缀应被剥掉");
    // 带缓存：第二次调用不再起 dpapi
    const cached = readLoomyLocalAccount({ home, dpapi, useCache: true });
    const cached2 = readLoomyLocalAccount({ home, dpapi, useCache: true });
    assert.equal(cached2.session, cached.session);
    assert.equal(dpapiCalls, 2, "缓存命中后不应再次解 DPAPI");
  } finally {
    resetLoomyLocalCache();
    rmSync(home, { recursive: true, force: true });
  }
});

test("readLoomyLocalAccount：2.x 缺失时回落旧版 auth-session.json", () => {
  const home = mkdtempSync(join(tmpdir(), "loomy-home-"));
  const appData = mkdtempSync(join(tmpdir(), "loomy-appdata-"));
  const prev = process.env.APPDATA;
  try {
    resetLoomyLocalCache();
    mkdirSync(join(appData, "loomy"), { recursive: true });
    writeFileSync(
      join(appData, "loomy", "auth-session.json"),
      JSON.stringify({ session: SESSION, userid: "u-old", phone: "15912340753" }),
      "utf8",
    );
    process.env.APPDATA = appData;
    const acc = readLoomyLocalAccount({ home, useCache: false });
    assert.equal(acc.session, SESSION);
    assert.equal(acc.userId, "u-old");
    assert.equal(acc.maskedPhone, "159****0753");
  } finally {
    if (prev === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prev;
    resetLoomyLocalCache();
    rmSync(home, { recursive: true, force: true });
    rmSync(appData, { recursive: true, force: true });
  }
});

test("parseLoomyUserDataDirs：从运行进程命令行抽 --user-data-dir 并去重", () => {
  const lines = [
    'Loomy.exe --type=renderer --user-data-dir="F:\\Temp\\loomy-package-qa-2" --lang=zh-CN',
    "Loomy.exe --user-data-dir=F:\\Temp\\other --type=gpu",
    'Loomy.exe --type=renderer --user-data-dir="F:\\Temp\\loomy-package-qa-2"',
    "Loomy.exe --package-validation",
    "",
  ];
  assert.deepEqual(parseLoomyUserDataDirs(lines), ["F:\\Temp\\loomy-package-qa-2", "F:\\Temp\\other"]);
  assert.deepEqual(parseLoomyUserDataDirs(null), []);
});

test("readLoomyLocalAccount：优先读运行中 Loomy 指定的数据目录，缺失时回落默认目录", () => {
  const home = mkdtempSync(join(tmpdir(), "loomy-home-"));
  const custom = mkdtempSync(join(tmpdir(), "loomy-qa-"));
  try {
    resetLoomyLocalCache();
    const masterKey = crypto.randomBytes(32);
    const customSession = "b".repeat(32);
    const dpapi = () => masterKey;
    // 默认目录只有旧账号
    seedLoomy2x(
      home,
      masterKey,
      { account: { userId: "u-default" }, value: { userId: "u-default", session: SESSION } },
      { account: { userId: "u-default" }, identity: { maskedPhone: "159****0753" }, profile: { nickname: "旧账号" } },
    );
    // 运行中实例的自定义目录是新账号
    seedLoomyDir(
      custom,
      masterKey,
      { account: { userId: "u-custom" }, value: { userId: "u-custom", session: customSession } },
      { account: { userId: "u-custom" }, identity: { maskedPhone: "156****6215" }, profile: { nickname: "NK8146215" } },
    );
    const fromCustom = readLoomyLocalAccount({
      home,
      dataDirs: [custom, join(home, ".loomy")],
      dpapi,
      useCache: false,
    });
    assert.equal(fromCustom.userId, "u-custom");
    assert.equal(fromCustom.session, customSession);
    assert.equal(fromCustom.maskedPhone, "156****6215");
    assert.equal(fromCustom.nickname, "NK8146215");
    // 自定义目录不可用（未登录/文件缺失）时回落默认目录
    const empty = mkdtempSync(join(tmpdir(), "loomy-empty-"));
    try {
      const fallback = readLoomyLocalAccount({
        home,
        dataDirs: [empty, join(home, ".loomy")],
        dpapi,
        useCache: false,
      });
      assert.equal(fallback.userId, "u-default");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    resetLoomyLocalCache();
    rmSync(home, { recursive: true, force: true });
    rmSync(custom, { recursive: true, force: true });
  }
});

test("fetchLoomyModels：带 token 拉目录；鉴权失败/404/网络异常分类", async () => {
  const seen = [];
  const okImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return {
      ok: true,
      status: 200,
      async json() {
        return { data: [{ id: LOOMY_DEFAULT_MODEL, name: "Spark", type: "chat", capabilities: { output_modalities: ["text"] } }] };
      },
    };
  };
  const ok = await fetchLoomyModels({ session: SESSION, fetchImpl: okImpl });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.models, [{ id: LOOMY_DEFAULT_MODEL, name: "Spark" }]);
  assert.equal(seen[0].url, `${LOOMY_BASE_URL}/models`);
  assert.equal(seen[0].headers.token, SESSION);

  const authImpl = async () => ({ ok: true, status: 200, async json() { return { code: "100002", desc: "登录已失效" }; } });
  assert.deepEqual(await fetchLoomyModels({ session: SESSION, fetchImpl: authImpl }), { ok: false, models: [], reason: "auth" });

  const notFoundImpl = async () => ({ ok: false, status: 404, async json() { return {}; } });
  assert.equal((await fetchLoomyModels({ session: SESSION, fetchImpl: notFoundImpl })).reason, "notFound");

  const networkImpl = async () => {
    throw new Error("boom");
  };
  assert.equal((await fetchLoomyModels({ session: SESSION, fetchImpl: networkImpl })).reason, "network");
});
