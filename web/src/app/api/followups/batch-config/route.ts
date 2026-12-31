import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { careerOpsRoot } from "@/lib/career-ops";
import { atomicWriteWithBackup } from "@/lib/core/safe-write";
import { mergeYamlPatch } from "@/lib/core/profile-merge.mjs";
import { logConfigWrite } from "@/lib/op-log-server";
import { normalizeBatchConfig, validateBatchConfig } from "@/lib/followup-batch.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 「批量自动跟进」设置：发送间隔（秒，区间随机）与单批上限。
// 存在 config/profile.yml → followup_batch（USER-LAYER，与 followup_cadence 同级），
// 读时脏值回落默认；写时严格校验 + 保留注释的文本级合并 + 原子写（同 cadence 路由）。

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function readOverrides(): Record<string, unknown> {
  const file = path.join(careerOpsRoot(), "config", "profile.yml");
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = yaml.load(fs.readFileSync(file, "utf8"));
    return isObj(parsed) && isObj(parsed.followup_batch) ? parsed.followup_batch : {};
  } catch {
    // profile 坏了时读侧回落默认（写侧会拒绝覆盖，见 POST）
    return {};
  }
}

export async function GET() {
  const overrides = readOverrides();
  return Response.json({ config: normalizeBatchConfig(overrides), overrides });
}

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const checked = validateBatchConfig(body);
  if (!checked.ok) return Response.json({ error: checked.error }, { status: 400 });
  const config = checked.config;

  const root = careerOpsRoot();
  const file = path.join(root, "config", "profile.yml");
  let next: string;
  if (!fs.existsSync(file)) {
    // 首次创建：从 example 起底，避免留下只有一段配置的 profile
    let base: Record<string, unknown> = {};
    try {
      const seeded = yaml.load(fs.readFileSync(path.join(root, "config", "profile.example.yml"), "utf8"));
      base = isObj(seeded) ? seeded : {};
    } catch {
      base = {};
    }
    next = yaml.dump({ ...base, followup_batch: config }, { lineWidth: 100, noRefs: true });
  } else {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
      yaml.load(text);
    } catch {
      return Response.json(
        { error: "config/profile.yml exists but could not be read as YAML — refusing to overwrite it." },
        { status: 409 },
      );
    }
    const merged = mergeYamlPatch(text, { followup_batch: config });
    if (merged.skipped.length) {
      return Response.json(
        { error: `refusing to overwrite ${merged.skipped.join(", ")}: the existing value has a different shape` },
        { status: 409 },
      );
    }
    next = merged.text;
  }
  try {
    atomicWriteWithBackup(file, next);
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : "write failed" }, { status: 500 });
  }
  logConfigWrite("batch-followup-save", {
    title: "config/profile.yml",
    fields: ["intervalMinSeconds", "intervalMaxSeconds", "maxPerBatch"],
  });
  return Response.json({ ok: true, config });
}
