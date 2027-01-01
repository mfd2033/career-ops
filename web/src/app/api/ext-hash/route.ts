import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { careerOpsRoot } from "@/lib/career-ops";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 磁盘上扩展文件（manifest + 脚本/页面/样式）的指纹：面板页拿它和上次同步值比较，
// 发现变化就让扩展 chrome.runtime.reload() 一次，省得每次改扩展都要去 Edge 扩展页手动重载。
export async function GET() {
  try {
    const dir = path.join(careerOpsRoot(), "extension");
    const names = fs
      .readdirSync(dir)
      .filter((n) => /\.(js|json|html|css)$/i.test(n))
      .sort();
    const h = crypto.createHash("sha256");
    for (const n of names) {
      h.update(n);
      h.update(fs.readFileSync(path.join(dir, n)));
    }
    return Response.json({ hash: h.digest("hex").slice(0, 16) });
  } catch {
    return Response.json({ hash: "" });
  }
}
