import { buildTree } from "../src/core/treeBuilder.js";
import { normalizeParams, defaultParams } from "../src/core/params.js";
const sig = (p) => {
  const r = buildTree(p, { validate: false });
  const g = r.flowerGeometry;
  if (!g) return "no-flower-geometry";
  const a = g.attributes.position.array;
  let h = 0; for (let i = 0; i < Math.min(a.length, 4000); i++) h = (h * 31 + Math.round(a[i] * 1e5)) | 0;
  return `${a.length}/${h}`;
};
const base = defaultParams();
console.log("flower enabled?", base.flower.enabled);
const p1 = normalizeParams(base); p1.seed = 20240607;
const p2 = normalizeParams(base); p2.seed = 20240607; p2.flower.enabled = true; p2.flower.curlRandom = 0;
const p3 = normalizeParams(base); p3.seed = 20240607; p3.flower.enabled = true; p3.flower.curlRandom = 0.6;
console.log("default:", sig(p1));
console.log("flower on, curlRandom=0:", sig(p2));
console.log("flower on, curlRandom=0.6:", sig(p3));
