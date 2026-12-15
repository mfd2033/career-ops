import { NextRequest } from "next/server";
import path from "node:path";
import { careerOpsRoot } from "@/lib/career-ops";
import { loadScanMap, scanIdempotencyPath } from "@/lib/scan-idempotency.mjs";
import { countByBoard } from "@/lib/browser-progress.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 扩展驱动采集的进度信号(ADR-0007 E5/E14 修正实现)。
//
// ADR 原案是"前端 2s 轮询 whats-new 对比新增数作进度",但 whats-new 会剔除
// 已在 pipeline 的 offer(经 /api/explore/add 写入即 pending → 被 #pipeline-leak
// 维过滤),逐个新采集的职位根本不会在 whats-new 出现 → 字面轮询永远显示 0。
// 故改用真正反映"本 scanId 已采到几条"的权威信号 —— 路由幂等表
// data/scan-idempotency.tsv(scanId → 已写 URL 集合,/api/explore/add 每次成功写
// 一批就 +N)。读取它给前端按 scanId 查已采集条数,温和轮询(2s)。
//
// 采集"是否收尾"由前端另用扩展 SW 的 scan-status(active 平台列表为空即全收尾)
// 判定;本条只管条数。
//
// ADR-0069: 除全局 collected 外,再按 URL host 把本 scanId 已采键归集成
// perSource {zhipin, liepin, zhaopin, 51job} —— 探索页平台 chip 的「n/上限」逐平台进度。
// 计数是原始采到数(采集门收尾才跑,两线口径的取舍见 ADR-0069 决议 4)。
export async function GET(req: NextRequest) {
  const scanId = req.nextUrl.searchParams.get("scanId")?.trim() ?? "";
  if (!scanId) return Response.json({ collected: 0, perSource: countByBoard([]) });

  const map = loadScanMap(scanIdempotencyPath(path.join(careerOpsRoot(), "data")));
  // ADR-0021: 采集条数记在 `seen:` 命名空间下（采集只记「见过」，不再写 add）。
  const keys = map.get(`seen:${scanId}`) ?? map.get(scanId);
  return Response.json({
    collected: keys ? keys.size : 0,
    perSource: countByBoard(keys ?? []),
  });
}