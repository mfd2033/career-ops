import "./map.css";
import { MapView } from "@/components/map/map-view";

// 地图页数据每次请求时重新读取（ADR-0105）：岗位与地点来自本地磁盘与缓存，
// 客户端加载后按需调用 POI / 驾车 / 补抓接口。
export const dynamic = "force-dynamic";

export default function MapPage() {
  return <MapView />;
}
