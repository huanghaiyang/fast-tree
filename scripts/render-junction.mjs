/**
 * 离线分叉特写渲染器 (Node, 无浏览器)
 * ------------------------------------------------------------
 * 为什么需要它: 分叉倒角的好坏最终是**看图**说话的 —— 拓扑自检只能证明"水密",
 * 证明不了"没有袖口暗带 / 没有穿模凹陷"。而跑 dev server + 截图的回路太长,
 * 且默认管线还不是 skin。这里用一个最小 z-buffer 光栅化器直接出 PNG:
 *   - 平滑法线着色 (跟渲染器一致, 能暴露法线跳变造成的暗带)
 *   - 法线可视化 (RGB) 用来单独看倒角区的法线是否连续
 *   - 线框叠加用来数倒角圈数 / 看三角形是否被拉成长条
 *
 * 用法:
 *   node scripts/render-junction.mjs                        # oak, 侧面
 *   node scripts/render-junction.mjs --preset maple --view below
 *   node scripts/render-junction.mjs --mode normal --view below --out .shots/probe.png
 *   node scripts/render-junction.mjs --all                  # 一次出四视图
 */
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { buildTree } from '../src/core/treeBuilder.js'
import { defaultParams, normalizeParams } from '../src/core/params.js'
import { applyPreset, PRESETS } from '../src/core/presets.js'

// ---------- 参数 ----------
const argv = process.argv.slice(2)
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def
}
const flag = (name) => argv.includes(`--${name}`)

const preset = arg('preset', 'oak')
const seed = Number(arg('seed', 4242))
const mode = arg('mode', 'shade') // shade | normal | flat
const viewName = arg('view', 'side')
const outPath = resolve(arg('out', `.shots/junction-${preset}-${viewName}-${mode}.png`))
const SS = Number(arg('ss', 2)) // 超采样倍数
const W = Number(arg('w', 760))
const H = Number(arg('h', 620))
const branchMode = arg('branch', 'split') // split | fillet | collar  (探索不同部位用)

// ---------- 小工具: vec3 ----------
const v3 = (x = 0, y = 0, z = 0) => ({ x, y, z })
const add = (a, b) => v3(a.x + b.x, a.y + b.y, a.z + b.z)
const sub = (a, b) => v3(a.x - b.x, a.y - b.y, a.z - b.z)
const mul = (a, s) => v3(a.x * s, a.y * s, a.z * s)
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z
const cross = (a, b) => v3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x)
const len = (a) => Math.sqrt(dot(a, a))
const norm = (a) => { const l = len(a) || 1; return mul(a, 1 / l) }

// ---------- PNG ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const out = Buffer.alloc(8 + data.length + 4)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}
function encodePNG(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------- 建树 ----------
const params = normalizeParams(
  preset === 'default' ? defaultParams() : applyPreset(defaultParams(), preset, 'mature', 'summer'),
)
params.randomSeed = seed
params.bark = { ...(params.bark || {}), pipeline: arg('pipeline', 'skin') }
// 特写不需要叶片遮挡
params.leaves = { ...(params.leaves || {}), enabled: false }
params.fruit = { ...(params.fruit || {}), enabled: false }

const r = buildTree(params)
const geo = r.barkGeometry
const pos = geo.attributes.position.array
const nor = geo.attributes.normal ? geo.attributes.normal.array : null
const uvA = geo.attributes.uv ? geo.attributes.uv.array : null
// 顶点色: 和 app 里一样参与漫反射 (只有 --nocolor 时忽略), 用来验证"接触阴影/顶点色"这类改动
const colA = !flag('nocolor') && geo.attributes.color ? geo.attributes.color.array : null
const idx = geo.index ? geo.index.array : null
const triCount = idx ? idx.length / 3 : pos.length / 9

// ---------- 选一个"看着像分叉"的接合点 ----------
const branches = (r.skeleton && r.skeleton.branches) || []
const cands = branches
  .filter((b) => b.parent != null && b.frames && b.frames.length > 2)
  .map((b) => {
    const f0 = b.frames[0]
    const rc = f0.radius || 0
    // 父枝在接合点处的半径: 找父级 frames 里最近的那圈
    return { b, p: v3(f0.pos.x, f0.pos.y, f0.pos.z), dir: norm(v3(f0.dir.x, f0.dir.y, f0.dir.z)), rc }
  })
  .filter((c) => c.rc > 0)
  .sort((a, b) => b.rc - a.rc)

if (!cands.length) {
  console.error('找不到带父枝的分支, 无法取特写')
  process.exit(1)
}
const target = cands[Math.min(Number(arg('pick', 0)), cands.length - 1)]
const T = target.p
const Rc = target.rc

// 视角: 以"从树干向外 + 稍微俯/仰"的方式绕着接合点转
const outward = norm(v3(T.x, 0, T.z))
const angles = { side: [35, 12], 'side-b': [115, 10], below: [40, -38], top: [40, 52], 'along': [0, 0] }
const [azDeg, elDeg] = angles[viewName] || angles.side
const az = (azDeg * Math.PI) / 180
const el = (elDeg * Math.PI) / 180
// 绕 Y 轴旋转 outward
const baseDir = norm(v3(outward.x * Math.cos(az) + outward.z * Math.sin(az), 0, -outward.x * Math.sin(az) + outward.z * Math.cos(az)))
const eyeDir = norm(v3(baseDir.x * Math.cos(el), Math.sin(el), baseDir.z * Math.cos(el)))

const fovDeg = Number(arg('fov', 32))
const fitScale = Number(arg('fit', 5.2)) // 画面覆盖 fit*子枝半径
let sceneSize = fitScale * Rc
let camTarget = T
if (flag('whole')) {
  // 整树: 用几何包围盒取景, 判断整体观感 (袖口/暗带在整树尺度上才看得出来)
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let i = 0; i < pos.length; i += 3) {
    if (pos[i] < minX) minX = pos[i]
    if (pos[i] > maxX) maxX = pos[i]
    if (pos[i + 1] < minY) minY = pos[i + 1]
    if (pos[i + 1] > maxY) maxY = pos[i + 1]
    if (pos[i + 2] < minZ) minZ = pos[i + 2]
    if (pos[i + 2] > maxZ) maxZ = pos[i + 2]
  }
  camTarget = v3((minX + maxX) / 2, (minY + maxY) / 2 + (maxY - minY) * 0.04, (minZ + maxZ) / 2)
  sceneSize = Math.max(maxX - minX, maxY - minY, maxZ - minZ) * 1.12
}
const dist = sceneSize / (2 * Math.tan((fovDeg * Math.PI) / 360))
const eye = add(camTarget, mul(eyeDir, dist))

// ---------- 光栅化 ----------
const RW = W * SS
const RH = H * SS
const color = new Float32Array(RW * RH * 3)
const depth = new Float32Array(RW * RH).fill(Infinity)
// 三角形 id 缓冲: --probe x,y 时用来指认"这个像素是哪个三角形画的", 排查几何归属用
const tid = new Int32Array(RW * RH).fill(-1)

// 背景: 深蓝渐变 (与 .shots/sculpt-skin-full.png 的观感一致)
for (let y = 0; y < RH; y++) {
  const t = y / RH
  const cr = 0.055 + 0.03 * (1 - t)
  const cg = 0.075 + 0.04 * (1 - t)
  const cb = 0.11 + 0.06 * (1 - t)
  for (let x = 0; x < RW; x++) {
    const i = (y * RW + x) * 3
    color[i] = cr
    color[i + 1] = cg
    color[i + 2] = cb
  }
}

// 相机基
const fwd = norm(sub(camTarget, eye))
const worldUp = v3(0, 1, 0)
let right = norm(cross(worldUp, fwd))
if (len(right) < 1e-6) right = v3(1, 0, 0)
const up = norm(cross(fwd, right))
const focal = RH / 2 / Math.tan((fovDeg * Math.PI) / 360)

const toView = (p) => {
  const d = sub(p, eye)
  return v3(dot(d, right), dot(d, up), dot(d, fwd))
}
const project = (v) => v3(RW / 2 + (v.x / v.z) * focal, RH / 2 - (v.y / v.z) * focal, v.z)

const lightKey = norm(add(add(mul(fwd, -1), mul(up, 0.55)), mul(right, -0.45)))
const lightFill = norm(add(mul(fwd, -0.4), mul(right, 0.8)))
const hemi = (n) => 0.5 + 0.5 * n.y

// 只渲染接合点附近, 省时间也避免远处枝叶糊满画面
const nearLimit = flag('whole') ? 1e9 : sceneSize * 6
const useNotch = flag('wire')
const cull = !flag('nocull')

function shade(n, p) {
  const ndl = Math.max(0, dot(n, lightKey))
  const ndl2 = Math.max(0, dot(n, lightFill))
  const amb = 0.16 + 0.14 * hemi(n)
  const viewDir = norm(sub(eye, p))
  const fres = Math.pow(1 - Math.max(0, dot(n, viewDir)), 3) * 0.22
  const base = [0.52, 0.45, 0.38]
  const k = amb + ndl * 0.78 + ndl2 * 0.2
  return [base[0] * k + fres, base[1] * k + fres * 0.9, base[2] * k + fres * 0.75]
}

let drawn = 0
// 只看蒙皮几何: barkGeometry 里除了蒙皮还合并了叶片/果实等附加几何,
// 那些三角会被这套"只有树皮着色"的管线画成一团团亮面, 在分叉特写里
// 极易被误判成"衔接处内凹/皱面"。默认只画蒙皮部分 (--allgeo 关掉)。
const skinVerts = flag('allgeo') ? Infinity : (r.stats?.skin?.vertices ?? Infinity)
for (let t = 0; t < triCount; t++) {
  const i0 = idx ? idx[t * 3] : t * 3
  const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1
  const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2
  if (i0 >= skinVerts || i1 >= skinVerts || i2 >= skinVerts) continue
  const p0 = v3(pos[i0 * 3], pos[i0 * 3 + 1], pos[i0 * 3 + 2])
  const p1 = v3(pos[i1 * 3], pos[i1 * 3 + 1], pos[i1 * 3 + 2])
  const p2 = v3(pos[i2 * 3], pos[i2 * 3 + 1], pos[i2 * 3 + 2])
  // 距离剔除
  if (len(sub(p0, camTarget)) > nearLimit && len(sub(p1, camTarget)) > nearLimit && len(sub(p2, camTarget)) > nearLimit) continue

  const v0 = toView(p0)
  const v1 = toView(p1)
  const v2 = toView(p2)
  if (v0.z <= 0.02 || v1.z <= 0.02 || v2.z <= 0.02) continue
  const s0 = project(v0)
  const s1 = project(v1)
  const s2 = project(v2)

  const area = (s1.x - s0.x) * (s2.y - s0.y) - (s2.x - s0.x) * (s1.y - s0.y)
  if (Math.abs(area) < 1e-9) continue
  // 背面剔除 (默认开, --nocull 关): three.js 材质默认 FrontSide, 双面渲染会把
  // "从洞口看进去的倒角带内壁"画成一块亮面, 看起来像凹陷/破洞 —— 那是渲染器假象, 不是几何缺陷。
  if (cull && area > 0) continue
  const inv = 1 / area

  let minX = Math.max(0, Math.floor(Math.min(s0.x, s1.x, s2.x)))
  let maxX = Math.min(RW - 1, Math.ceil(Math.max(s0.x, s1.x, s2.x)))
  let minY = Math.max(0, Math.floor(Math.min(s0.y, s1.y, s2.y)))
  let maxY = Math.min(RH - 1, Math.ceil(Math.max(s0.y, s1.y, s2.y)))
  if (minX > maxX || minY > maxY) continue
  drawn++

  const n0 = nor ? v3(nor[i0 * 3], nor[i0 * 3 + 1], nor[i0 * 3 + 2]) : null
  const n1 = nor ? v3(nor[i1 * 3], nor[i1 * 3 + 1], nor[i1 * 3 + 2]) : null
  const n2 = nor ? v3(nor[i2 * 3], nor[i2 * 3 + 1], nor[i2 * 3 + 2]) : null
  const fn = norm(cross(sub(p1, p0), sub(p2, p0)))

  const iz0 = 1 / v0.z
  const iz1 = 1 / v1.z
  const iz2 = 1 / v2.z

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5
      const py = y + 0.5
      let w0 = ((s1.x - px) * (s2.y - py) - (s2.x - px) * (s1.y - py)) * inv
      let w1 = ((s2.x - px) * (s0.y - py) - (s0.x - px) * (s2.y - py)) * inv
      let w2 = 1 - w0 - w1
      if (w0 < 0 || w1 < 0 || w2 < 0) continue
      const iz = w0 * iz0 + w1 * iz1 + w2 * iz2
      const z = 1 / iz
      const o = y * RW + x
      if (z >= depth[o]) continue
      depth[o] = z
      tid[o] = t

      const wp = add(add(mul(p0, w0), mul(p1, w1)), mul(p2, w2))
      let n
      if (mode === 'flat' || !n0) {
        n = fn
      } else if (mode === 'normal') {
        n = norm(add(add(mul(n0, w0), mul(n1, w1)), mul(n2, w2)))
      } else {
        n = norm(add(add(mul(n0, w0), mul(n1, w1)), mul(n2, w2)))
      }

      let cr, cg, cb
      if (mode === 'uv' && uvA) {
        // UV 棋盘: 直接把 uv 当米用, 每 0.25 m 一格。格子在屏幕上明显被拉长/压扁的地方
        // 就是贴图被拉伸的地方 —— 这是"贴图拉伸"唯一能一眼看出来的渲染方式。
        const uu = uvA[i0 * 2] * w0 + uvA[i1 * 2] * w1 + uvA[i2 * 2] * w2
        const vv = uvA[i0 * 2 + 1] * w0 + uvA[i1 * 2 + 1] * w1 + uvA[i2 * 2 + 1] * w2
        const ck = (Math.floor(uu / 0.25) + Math.floor(vv / 0.25)) & 1
        const sh = 0.55 + 0.45 * Math.max(0, dot(n, lightKey))
        cr = (ck ? 0.92 : 0.32) * sh
        cg = (ck ? 0.80 : 0.26) * sh
        cb = (ck ? 0.62 : 0.20) * sh
      } else if (mode === 'normal') {
        cr = 0.5 + 0.5 * n.x
        cg = 0.5 + 0.5 * n.y
        cb = 0.5 + 0.5 * n.z
      } else {
        const c = shade(n, wp)
        cr = c[0]
        cg = c[1]
        cb = c[2]
        if (colA) {
          cr *= colA[i0 * 3] * w0 + colA[i1 * 3] * w1 + colA[i2 * 3] * w2
          cg *= colA[i0 * 3 + 1] * w0 + colA[i1 * 3 + 1] * w1 + colA[i2 * 3 + 1] * w2
          cb *= colA[i0 * 3 + 2] * w0 + colA[i1 * 3 + 2] * w1 + colA[i2 * 3 + 2] * w2
        }
      }
      // 线框: 靠近三角形边时压暗
      if (useNotch) {
        const e = Math.min(w0, w1, w2)
        const lw = 1.4 / Math.max(4, Math.hypot(s1.x - s0.x, s1.y - s0.y))
        if (e < lw * 6) { cr *= 0.35; cg *= 0.35; cb *= 0.35 }
      }
      const ci = o * 3
      color[ci] = cr
      color[ci + 1] = cg
      color[ci + 2] = cb
    }
  }
}

// ---------- 探针: 打印某像素背后的三角形及其顶点/法线/绕序朝向 ----------
{
  const pr = arg('probe', '')
  if (pr) {
    const [px0, py0] = pr.split(',').map(Number)
    const o = Math.round((py0 + 0.5) * SS) * RW + Math.round((px0 + 0.5) * SS)
    const t = tid[Math.min(tid.length - 1, Math.max(0, o))]
    if (t < 0) console.log('probe: 该像素没有几何 (背景)')
    else {
      const gi = [0, 1, 2].map((k) => (idx ? idx[t * 3 + k] : t * 3 + k))
      const P = gi.map((i) => v3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]))
      const N = nor ? gi.map((i) => v3(nor[i * 3], nor[i * 3 + 1], nor[i * 3 + 2])) : null
      const fn = norm(cross(sub(P[1], P[0]), sub(P[2], P[0])))
      console.log(`probe (${px0},${py0}) -> tri #${t} verts [${gi.join(', ')}]`)
      P.forEach((p, k) => console.log(`  v${k} (${p.x.toFixed(4)}, ${p.y.toFixed(4)}, ${p.z.toFixed(4)})` +
        (N ? `  n (${N[k].x.toFixed(3)}, ${N[k].y.toFixed(3)}, ${N[k].z.toFixed(3)})` : '')))
      console.log(`  面法线 (${fn.x.toFixed(3)}, ${fn.y.toFixed(3)}, ${fn.z.toFixed(3)})`)
      for (const [k, n] of [['a', fn], ['n0', N && N[0]]]) {
        if (!n) continue
        const s = dot(n, norm(sub(eye, P[0])))
        console.log(`  ${k} 与视线方向点积 ${s.toFixed(3)} ${s < 0 ? '(朝内/背面)' : ''}`)
      }
    }
  }
}

// ---------- 降采样 & 输出 ----------
const out = Buffer.alloc(W * H * 3)
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    let cr = 0, cg = 0, cb = 0
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const i = ((y * SS + sy) * RW + (x * SS + sx)) * 3
        cr += color[i]
        cg += color[i + 1]
        cb += color[i + 2]
      }
    }
    const n = SS * SS
    const o = (y * W + x) * 3
    // 简单 gamma
    out[o] = Math.min(255, Math.round(255 * Math.pow(Math.min(1, cr / n), 1 / 2.2)))
    out[o + 1] = Math.min(255, Math.round(255 * Math.pow(Math.min(1, cg / n), 1 / 2.2)))
    out[o + 2] = Math.min(255, Math.round(255 * Math.pow(Math.min(1, cb / n), 1 / 2.2)))
  }
}

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, encodePNG(W, H, out))
console.log(`junction @ (${T.x.toFixed(2)}, ${T.y.toFixed(2)}, ${T.z.toFixed(2)}) rC=${Rc.toFixed(3)}  tris drawn=${drawn}`)
console.log(`→ ${outPath}`)