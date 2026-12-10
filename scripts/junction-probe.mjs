/**
 * 分叉圆角探针: 打印各树种的蒙皮拓扑 + 倒角质量指标。
 *
 * 用途: 改 barkSkin 的分叉构造后, 一眼确认
 *   - 拓扑没坏 (boundary / nonManifold / components / failedWindows)
 *   - 倒角真的生效 (filletLoops / junctionMaxNormalJumpDeg / junctionMinBulge)
 *   - 面数代价 (triangles / bridgeTriangles)
 *
 * 用法: node scripts/junction-probe.mjs [seed]
 */
import { buildTree } from '../src/core/treeBuilder.js'
import { defaultParams, normalizeParams } from '../src/core/params.js'
import { applyPreset, PRESETS } from '../src/core/presets.js'
import { analyzeTopology } from '../src/core/meshTopology.js'

const seed = Number(process.argv[2] || 4242)
const names = (Array.isArray(PRESETS) ? PRESETS : []).map((p) => p.id).filter(Boolean).slice(0, 5)

const rows = []
const run = (label, p) => {
  // 默认管线是 speedtree (逐枝管体), 本探针只测"单张蒙皮"管线的分叉圆角
  p = normalizeParams({ ...p, bark: { ...(p.bark || {}), pipeline: 'skin' } })
  const r = buildTree(p)
  const v = r.stats.skin.validation
  // 注意: 只认 validateSkin 在**蒙皮几何**上的结论。r.barkGeometry 之后还会并入
  // 果实/断口等独立壳体, 那些本来就带开放边, 不能拿来判蒙皮拓扑。
  const topo = v
  rows.push({
    label,
    branches: r.stats.branches,
    tris: r.stats.skin.triangles,
    bridgeTris: r.stats.skin.bridgeTriangles,
    fillet: r.stats.skin.filletLoops,
    jump: r.stats.skin.junctionVisibleJumpDeg,
    sag: r.stats.skin.junctionSag,
    bulge: r.stats.skin.junctionMinBulge,
    boundary: topo.boundary,
    nonManifold: topo.nonManifold,
    components: topo.components,
    failed: v ? v.failedWindows : -1,
    ok: v ? v.ok : 'n/a',
  })
}

run('默认参数', defaultParams())
for (const n of names) run(n, applyPreset(defaultParams(), n, 'mature', 'summer'))

// 极端: 5 级枝 + 16 根 + 6 分叉主枝
const stress = normalizeParams(applyPreset(defaultParams(), names[0] || 'oak', 'mature', 'summer'))
stress.branches.levels = 5
stress.roots = { ...stress.roots, enabled: true, count: 16 }
stress.trunk.fork = { ...stress.trunk.fork, enabled: true, count: 6 }
run('极端(5级+16根+6主枝)', stress)

const pad = (s, n) => String(s).padEnd(n)
console.log(pad('case', 20), pad('branches', 9), pad('tris', 8), pad('bridge', 8), pad('fillet', 7),
  pad('jump°', 7), pad('sag', 13), pad('bulge', 8), pad('bound', 6), pad('nonMan', 7), pad('comp', 5), pad('failed', 7), 'ok')
for (const r of rows) {
  const sag = r.sag ? `${r.sag.min.toFixed(2)}~${r.sag.max.toFixed(2)}` : 'n/a'
  console.log(pad(r.label, 20), pad(r.branches, 9), pad(r.tris, 8), pad(r.bridgeTris, 8), pad(r.fillet, 7),
    pad(r.jump.toFixed(1), 7), pad(sag, 13), pad(r.bulge.toFixed(3), 8), pad(r.boundary, 6), pad(r.nonManifold, 7),
    pad(r.components, 5), pad(r.failed, 7), r.ok)
}
const bad = rows.filter((r) => r.boundary !== 0 || r.nonManifold !== 0 || r.components !== 1 || r.failed !== 0)
console.log(bad.length ? `\n❌ 拓扑不合格: ${bad.map((b) => b.label).join(', ')}` : '\n✅ 全部通过拓扑验收')
process.exitCode = bad.length ? 1 : 0