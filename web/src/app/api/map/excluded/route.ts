import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { putExcludedJob, removeExcludedJob } from "@/lib/map/map-locations.mjs";
import { normalizeMapLayer } from "@/lib/map/map-core.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 人工移出地图 / 恢复：写 data/map-locations.json 的 excluded 段。
// 移出后的岗位不再进入地图总览与自动补抓任务，可随时恢复。
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const action = typeof body.action === "string" ? body.action : "";
  const url = typeof body.url === "string" ? body.url.trim() : "";
  const id = typeof body.id === "string" ? body.id.trim().slice(0, 400) : "";
  const hasUrl = /^https?:\/\//i.test(url);
  if (!hasUrl && !id) return Response.json({ error: "valid job url or id required" }, { status: 400 });

  const root = careerOpsRoot();
  if (action === "exclude") {
    const record = putExcludedJob(root, {
      url,
      id,
      company: typeof body.company === "string" ? body.company.slice(0, 160) : "",
      role: typeof body.role === "string" ? body.role.slice(0, 160) : "",
      layer: normalizeMapLayer(body.layer),
      reportNum: typeof body.reportNum === "string" ? body.reportNum.trim().slice(0, 40) : "",
    });
    if (!record) return Response.json({ error: "could not exclude job" }, { status: 400 });
    return Response.json({ ok: true, excluded: record });
  }
  if (action === "restore") {
    const removed = removeExcludedJob(root, { url, id });
    return Response.json({ ok: true, removed });
  }
  return Response.json({ error: "unknown action" }, { status: 400 });
}
