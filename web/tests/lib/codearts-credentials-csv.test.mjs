import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_CODEARTS_CSV_CHARS,
  akTailOf,
  parseCodeartsCredentialsCsv,
} from "../../src/lib/codearts-credentials-csv.mjs";

// 华为云「我的凭证 → 访问密钥」下载的 credentials.csv 解析守卫（服务端保存与前端预览共用）。

test("标准三列 CSV：取 User Name / Access Key Id / Secret Access Key（含 BOM 与 CRLF）", () => {
  const csv = "\uFEFFUser Name,Access Key Id,Secret Access Key\r\naccount-demo,ABCDEFGHIJKLMNOPQRST,abcdefghijklmnopqrstuvwxyz0123456789\r\n";
  assert.deepEqual(parseCodeartsCredentialsCsv(csv), {
    ok: true,
    userName: "account-demo",
    ak: "ABCDEFGHIJKLMNOPQRST",
    sk: "abcdefghijklmnopqrstuvwxyz0123456789",
  });
  assert.equal(akTailOf("ABCDEFGHIJKLMNOPQRST"), "QRST");
});

test("列顺序无关、表头大小写/空格/下划线容错、支持带引号字段", () => {
  const csv = 'access_key_id,Secret_Access_Key,User Name\n"AK1234567890","SK1234567890","王 五"\n';
  const parsed = parseCodeartsCredentialsCsv(csv);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ak, "AK1234567890");
  assert.equal(parsed.sk, "SK1234567890");
  assert.equal(parsed.userName, "王 五");
});

test("缺列 / 空文件 / 只有表头 / 超限 / 值带空白 → invalid-csv", () => {
  assert.equal(parseCodeartsCredentialsCsv("").ok, false);
  assert.equal(parseCodeartsCredentialsCsv("User Name,Access Key Id\nfoo,bar\n").ok, false);
  assert.equal(parseCodeartsCredentialsCsv("User Name,Access Key Id,Secret Access Key\n").ok, false);
  assert.equal(
    parseCodeartsCredentialsCsv("User Name,Access Key Id,Secret Access Key\nfoo,has space,SK123456\n").ok,
    false,
  );
  assert.equal(
    parseCodeartsCredentialsCsv("User Name,Access Key Id,Secret Access Key\nfoo,AK,SK\n" + "x".repeat(MAX_CODEARTS_CSV_CHARS)).ok,
    false,
  );
  assert.equal(parseCodeartsCredentialsCsv(null).ok, false);
});

test("没有 User Name 列也能解析（别名交给调用方/页面）", () => {
  const parsed = parseCodeartsCredentialsCsv("Access Key Id,Secret Access Key\nAK1234567890,SK1234567890\n");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.userName, "");
});
