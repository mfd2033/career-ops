import { careerOpsRoot } from "@/lib/career-ops";
import { buildMapOverview } from "@/lib/map/map-overview.mjs";
import { clientMapConfig } from "@/lib/map/map-keys.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 地图页总览：新岗位（最近 30 天的本周新匹配口径）+ 进行中已申请岗位 + 地点文本 + 地图加载配置。
// 高德 Web 服务 Key 不在此返回；JS API Key 与安全密钥仅用于浏览器加载底图。
export async function GET() {
  const root = careerOpsRoot();
  let jobs: unknown[] = [];
  let poi: Record<string, unknown> = {};
  let error: string | undefined;
  try {
    const overview = buildMapOverview(root, { days: 30 });
    jobs = overview.jobs;
    poi = overview.poi;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return Response.json({
    jobs,
    poi,
    config: clientMapConfig(root),
    ...(error ? { error } : {}),
  });
}
