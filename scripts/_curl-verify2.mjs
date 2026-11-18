import { composeTree } from "../src/core/species.js";
import { buildTree } from "../src/core/treeBuilder.js";
import { buildLeafCardTemplate, buildLeafTemplate } from "../src/core/leaf.js";

// 1) 模板层: 叶尖卷曲是否有效 (位置位移 + 法线是否跟着变)
const base = buildLeafCardTemplate({ aspect: 1, cols: 1, rows: 3, curl: 0.1, fold: 0.12 });
const curled = buildLeafCardTemplate({ aspect: 1, cols: 1, rows: 3, curl: 0.1, fold: 0.12, bendTip: 0.44 });
let maxDz = 0;
for (let i = 0; i < base.positions.length; i += 3) {
  maxDz = Math.max(maxDz, Math.abs(base.positions[i + 2] - curled.positions[i + 2]));
}
console.log("[card] 顶点数 base/curled:", base.vertexCount, curled.vertexCount, "| z 最大差:", maxDz.toFixed(4));
console.log("[card] 法线 base[0..2]:", Array.from(base.normals.slice(0, 3)), "curled[0..2]:", Array.from(curled.normals.slice(0, 3)));

const pBase = buildLeafTemplate({ shape: "oval", segments: 5, curl: 0.18, fold: 0.28 });
const pCurled = buildLeafTemplate({ shape: "oval", segments: 5, curl: 0.18, fold: 0.28, bendTip: 0.44 });
let maxDz2 = 0;
for (let i = 0; i < pBase.positions.length; i += 3) {
  maxDz2 = Math.max(maxDz2, Math.abs(pBase.positions[i + 2] - pCurled.positions[i + 2]));
}
console.log("[procedural] z 最大差:", maxDz2.toFixed(4));

// 2) 整树: 基线不变 + 开启后变化
function sig(p) {
  const r = buildTree(p, { validate: false });
  const g = r.leafGeometry;
  if (!g) return "no-leaf";
  const pos = g.attributes.position.array;
  const nrm = g.attributes.normal.array;
  let h = 0, hn = 0;
  for (let i = 0; i < Math.min(pos.length, 30000); i++) h = (h * 31 + Math.round(pos[i] * 1e5)) | 0;
  for (let i = 0; i < Math.min(nrm.length, 30000); i++) hn = (hn * 31 + Math.round(nrm[i] * 1e5)) | 0;
  return `verts=${pos.length} pos=${h} nrm=${hn}`;
}
for (const c of [0, 0.5, 1]) {
  const p = composeTree("oak", "mature", "summer", 20240607);
  p.leaves.curlRandom = c;
  console.log("oak curlRandom=" + c + " ->", sig(p));
}
