import { buildTree } from "../src/core/treeBuilder.js";
import { normalizeParams, defaultParams } from "../src/core/params.js";

// 叶子几何签名: 顶点数 + 位置/法线 hash, 用于判断 curlRandom 是否真的改了叶子几何。
function leafSig(p) {
  const r = buildTree(p, { validate: false });
  const g = r.leafGeometry || r.geometry;
  if (!g) return "no-leaf-geometry";
  const pos = g.attributes.position.array;
  const nrm = g.attributes.normal.array;
  let h = 0;
  for (let i = 0; i < Math.min(pos.length, 20000); i++) h = (h * 31 + Math.round(pos[i] * 1e5)) | 0;
  let hn = 0;
  for (let i = 0; i < Math.min(nrm.length, 20000); i++) hn = (hn * 31 + Math.round(nrm[i] * 1e5)) | 0;
  return `verts=${pos.length} posHash=${h} nrmHash=${hn}`;
}

const base = defaultParams();
const mk = (curl) => {
  const p = normalizeParams(base);
  p.seed = 20240607;
  p.leaves.curlRandom = curl;
  return p;
};
for (const c of [0, 0.3, 0.9, 1.0]) {
  console.log("leaves.curlRandom =", c, "->", leafSig(mk(c)));
}
