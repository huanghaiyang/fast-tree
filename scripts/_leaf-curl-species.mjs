import { composeTree } from "../src/core/species.js";
import { buildTree } from "../src/core/treeBuilder.js";

// 逐叶子统计: 用相邻两圈中点求"叶片弓弯"z 幅度, 判断模板是否真的被卷曲。
function leafStats(p) {
  const r = buildTree(p, { validate: false });
  const g = r.leafGeometry;
  if (!g) return "no-leaf-geometry";
  const pos = g.attributes.position.array;
  let h = 0;
  for (let i = 0; i < Math.min(pos.length, 30000); i++) h = (h * 31 + Math.round(pos[i] * 1e5)) | 0;
  return `verts=${pos.length} hash=${h} leaves=${r.stats ? r.stats.leaves : "?"}`;
}

for (const curl of [0, 1]) {
  const p = composeTree("oak", "mature", "summer", 20240607);
  p.leaves.curlRandom = curl;
  console.log("oak curlRandom=" + curl, "| cardMode:", p.leaves.cardMode, "| shapeMix:", p.leaves.shapeMix ? p.leaves.shapeMix.length : "none", "->", leafStats(p));
}
