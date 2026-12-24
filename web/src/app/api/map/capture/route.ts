import { NextRequest } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { captureStatus, startCapture, pauseCapture, resumeCapture, captureOne } from "@/lib/map/capture-runtime.mjs";
import { readLastCaptureRun } from "@/lib/map/map-locations.mjs";
import { normalizeMapLayer } from "@/lib/map/map-core.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 批量补抓缺失地点 / 公司名：单进程任务管理器，同一时间只跑一条抓取。
// GET 查状态与上一轮结果；POST action: start | pause | resume | capture-one。
function capturePayload(root: string) {
  return { ...captureStatus(root), lastRun: readLastCaptureRun(root) };
}

export async function GET() {
  return Response.json(capturePayload(careerOpsRoot()));
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const root = careerOpsRoot();
  const action = typeof body.action === "string" ? body.action : "";
  if (action === "start") {
    startCapture(root);
    return Response.json(capturePayload(root));
  }
  if (action === "pause") {
    pauseCapture(root);
    return Response.json(capturePayload(root));
  }
  if (action === "resume") {
    resumeCapture(root);
    return Response.json(capturePayload(root));
  }
  if (action === "capture-one") {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) return Response.json({ error: "valid job url required" }, { status: 400 });
    const result = await captureOne(root, {
      url,
      layer: normalizeMapLayer(body.layer),
      company: typeof body.company === "string" ? body.company : "",
      role: typeof body.role === "string" ? body.role : "",
      location: typeof body.location === "string" ? body.location : "",
    });
    if (!result.ok) return Response.json({ error: result.error || "补抓失败", code: "capture_failed" }, { status: 502 });
    return Response.json({ ok: true, ...result.result });
  }
  return Response.json({ error: "unknown action" }, { status: 400 });
}
