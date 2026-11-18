import { buildLeafCardTemplate, buildLeafTemplate } from "../src/core/leaf.js";

const a = buildLeafCardTemplate({ aspect: 1, cols: 1, rows: 3, curl: 0.1, fold: 0.12 });
const b = buildLeafCardTemplate({ aspect: 1, cols: 1, rows: 3, curl: 0.1 + 0.248, fold: 0.12 });
let maxDz = 0;
for (let i = 2; i < a.positions.length; i += 3) maxDz = Math.max(maxDz, Math.abs(a.positions[i] - b.positions[i]));
console.log("card 模板 z 最大差:", maxDz.toFixed(4), "顶点数:", a.vertexCount, "法线首 6:", Array.from(a.normals.slice(0, 6)));
console.log("card b 法线首 6:", Array.from(b.normals.slice(0, 6)));

const c = buildLeafTemplate({ shape: "oval", segments: 5, curl: 0.18, fold: 0.28 });
const d = buildLeafTemplate({ shape: "oval", segments: 5, curl: 0.18 + 0.248, fold: 0.28 });
let maxDz2 = 0;
for (let i = 2; i < c.positions.length; i += 3) maxDz2 = Math.max(maxDz2, Math.abs(c.positions[i] - d.positions[i]));
console.log("procedural 模板 z 最大差:", maxDz2.toFixed(4), "法线首 6:", Array.from(c.normals.slice(0, 6)), Array.from(d.normals.slice(0, 6)));
