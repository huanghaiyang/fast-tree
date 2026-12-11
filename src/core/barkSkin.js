/**
 * 骨架蒙皮 (Single 2-manifold Bark Skin)
 * ------------------------------------------------------------
 * 作用: 把 barkSkeleton 的骨架图变成**一整张封闭的树皮几何** (树干 + 所有树枝 + 树根连成一体),
 *       分叉处是真的"在父枝上开洞, 再用一圈桥接面接到子枝根部", 而不是两根管子互相穿插。
 *
 * 输入: barkSkeleton 的骨架图 (节点 / 边 / 半径 / 父子关系), 需先跑过
 *       finalizeBarkSkeleton (补 attach) 与 enforceChildBranchRadii (子枝半径 ≤ 父枝 80%)。
 * 输出: 一整张封闭的树皮几何 (树干 + 所有树枝 + 树根连成一体)
 *       { geometry, stats, validation, rings, ringM, debug } —— 与 speedtreeBark 同形, 上层可平滑切换。
 *
 * 流程严格按"先骨架、后蒙皮":
 *   1) 骨架节点 -> 截面环 (rings): 每个骨架节点生成一圈顶点, 半径 = 骨架半径 × 截面调制
 *   2) 骨架边   -> 扫掠蒙皮: 相邻两圈环之间铺三角带
 *   3) 分叉节点 -> 显式环桥接: 在父分支的环带上**真的切一个窗口**(删掉那几格),
 *      再把窗口边缘的环和子分支根部的环用 zipper 缝合 (不是两根管子互相穿过)
 *   4) 根部/枝梢 -> 端盖: 树干基部一圈三角扇; 每条分支/树根的末梢一圈三角扇
 *
 * 因此:
 *   - 不会丢弃任何骨架分支 (每条分支都生成自己的环与三角面)
 *   - 不做最大连通过滤 (连通性是构造保证的)
 *   - 不用 SDF / 隐式场
 *   - 不做"每根树枝单独建管再合并/布尔并集"
 *
 * 与其他模块的关系:
 *   treeBuilder 生长骨架 -> barkSkeleton.finalizeBarkSkeleton / enforceChildBranchRadii
 *   -> 本文件 buildBarkSkin -> meshTopology.validateSkin 自检 -> treeBuilder 合并累加器
 *   -> sceneManager 注入材质/风场着色器, 导出走 exporter。
 *
 * 关键概念 / 约定 (读代码前先记住这五个词):
 *   - 环 (ring): 一个骨架节点对应的一圈顶点; 每圈存 M+1 个顶点, 第 M 个是 UV 接缝复制顶点
 *     (位置/法线同第 0 列, 只有 uv.x 不同), 见 ③ 节与 seamPairs。
 *   - 环带 (band): 第 i 条环带 = ring[i] 与 ring[i+1] 之间那圈三角带; 分叉窗口切在某条环带上。
 *   - 窗口 (window): 父枝环带上被删掉的 K 格三角面, 它留下的洞就是子枝的出口。
 *   - rim: 父枝被切出窗口后, 洞口剩余网格的边界环 (按剩余三角面的实际棱方向排序)。
 *   - 环坐标系 (side/up): 平行移动推进的正交基, 见 buildRingBases。
 *
 * 分叉窗口的几何意图 (为什么不能简单布尔并集):
 *   布尔并集的结果是隐式三角化 —— 拿不到可复用的环顶点, 也就无法把"这条三角面属于哪个骨架
 *   分支"写进 aNodeId, 节点树选中/隔离/拆分导出会直接失效; 而且在分叉薄壁处布尔运算容易
 *   产生非流形边、重合面与隐藏空腔。显式桥接则把分叉拆成三步可控的几何操作:
 *   在父枝精确位置加密环带 (窗口高度 ≈ 子枝直径) -> 切掉 K 格 -> 用两段 zipper 缝合,
 *   于是"骨架里每条分支都有面 + 整张网格单连通"是构造保证的, 不是事后修补的。
 *
 * 注意 (红线):
 *   - 本文件是"构造即证明": 拓扑合法性来自构造顺序, 改动顺序会直接破坏 2-manifold 性质,
 *     所以任何改动都必须跑 meshTopology 自检 (opts.validate 默认开启)。
 *   - 单位: 米 (位置/半径), 内部角度一律弧度, 坐标是世界坐标 (生成阶段没有局部变换)。
 */
import * as THREE from 'three'
import { GeoAcc, anyPerp, clamp01, organicRingNoise } from './mathUtils.js'
import { validateSkin } from './meshTopology.js'

const TAU = Math.PI * 2

// 调试开关的安全读取: 浏览器 (Vite) 里**没有 process 对象**, 直接写 process.env 的开关
// 会在运行时抛 "ReferenceError: process is not defined" 并让整棵树建不出来。
// 这里统一走 ENV: Node/脚本里读 process.env (selftest / render-junction 仍在用),
// 浏览器里读 globalThis.FT_ENV (需要时在控制台设 window.FT_ENV = { FT_AO: '1' }),
// 都没有就给空对象 —— 开关一律视为关闭。
const ENV = (() => {
  try {
    if (typeof process !== 'undefined' && process && process.env) return process.env
  } catch {
    /* 浏览器: 没有 process, 忽略 */
  }
  try {
    if (typeof globalThis !== 'undefined' && globalThis.FT_ENV) return globalThis.FT_ENV
  } catch {
    /* 忽略 */
  }
  return {}
})()

/**
 * 分叉倒角的中间环数量 (rim 与子枝根环之间)。
 *
 * 每圈把总转角切成 LOOPS+1 段, 段内法线是连续插值的, 所以"看得见的分界"只出现在圈之间:
 * 3 圈 → 每段 25% 总转角 (实测 30.0°), 4 圈 → 每段 20% (实测 24.0°)。4 圈的代价是
 * 桥接面 +28% (3 圈是 +45% 基线, 4 圈是 +87%)。2026-12 从 3 圈提到 4 圈: 洞口拐角处
 * 的折痕在 4 圈下明显变淡, 视觉收益大于面数代价, 再往上 (5 圈) 边际收益就接近 0 了。
 */
const FILLET_LOOPS = 6

/**
 * 平滑阶跃 3u²-2u³: 0→1 且两端导数为 0。
 * 截面的形状过渡 (基部 flare / 末梢收尖) 用它而不是线性插值, 否则过渡区两端
 * 会留下肉眼可见的折线棱。
 * @param {number} u 输入, 会 clamp 到 0..1
 * @returns {number} 0..1
 */
function smoothstep01(u) {
  u = clamp01(u)
  return u * u * (3 - 2 * u)
}

/**
 * 归一化颜色输入: 支持 THREE.Color 与任何带 r/g/b 字段的对象; 缺失时返回白色。
 * @param {THREE.Color|{r:number,g:number,b:number}|null|undefined} c
 * @returns {{r:number,g:number,b:number}} 线性 0..1
 */
function rgb(c) {
  if (!c) return { r: 1, g: 1, b: 1 }
  if (c.isColor || (c.r !== undefined && c.g !== undefined && c.b !== undefined)) return { r: c.r, g: c.g, b: c.b }
  return { r: 1, g: 1, b: 1 }
}

/**
 * 归一化向量输入: 支持 THREE.Vector3 与 {x,y,z} 普通对象, 缺失时用 fallback。
 * @param {THREE.Vector3|{x:number,y:number,z:number}|null|undefined} v
 * @param {THREE.Vector3} [fallback] 缺省值 (不给则为原点)
 * @returns {THREE.Vector3}
 */
function vec3(v, fallback) {
  if (!v) return fallback || new THREE.Vector3()
  if (v.isVector3) return v
  return new THREE.Vector3(v.x || 0, v.y || 0, v.z || 0)
}

/**
 * 用户周向分段 × barkDetail (自适应时会在此基础上增加, 但不会低于它)
 *
 * 含义是"用户参数构成的下限"而非最终值: 分叉窗口规划可能为了塞下窗口而抬高分段数
 * (见 planBranchWindows), 但绝不会低于用户设定。于是 UI 上调大 radialSegments 一定
 * 让几何更细, 参数审计能看到"改了真的变"。
 *
 * @param {object} branch 骨架分支 (读 branch.render.radialSegments, 缺省 8)
 * @param {number} barkDetail LOD 倍率
 * @returns {number} clamp 到 [3,48] 的周向面数
 */
function baseRadialSegments(branch, barkDetail) {
  const user = Math.round((branch.render.radialSegments === undefined ? 8 : branch.render.radialSegments) * barkDetail)
  return Math.max(3, Math.min(48, user))
}

/**
 * 单个环顶点处的半径调制 (截面形状 / 半径回调 / 基部领口 / 末梢收尖)。
 * 不含顶点噪声 (噪声只影响外观, 窗口尺寸估算用不到)。
 *
 * 这是"半径倍率"而不是"最终半径": 调用方拿 f.radius * mod 才是顶点到骨架中心的距离。
 *
 * 魔法数来历:
 *   - square 的 1/max(|cos|,|sin|) 在 45° 处等于 √2 ≈ 1.414; 不加下限时方形截面的
 *     四个角会尖到 1.414 倍半径, 看起来像四角星。截到 0.62 后角部最多比边短 38%,
 *     是一个"圆角方管"的比例。
 *   - star 的 (0.5 + 0.5·cos(angle·points)) 在 [0,1] 起伏: 峰值处倍率为 1 (凸起不变),
 *     谷值处被 starDepth 压下去, 所以星形不会整体缩小截面。
 *   - baseFlareLen 默认 0.14: 树干基部外扩段的归一化长度, 到 14% 枝高才完全消失。
 *   - tipRound 的 sqrt(1-u²): 圆弧剖面, 末梢收成半球而不是锥尖。
 *
 * @param {object} branch 骨架分支 (用到 render 与 frames)
 * @param {number} ringIndex 环序号 (= 骨架帧下标, 0 = 基部)
 * @param {number} angle 环上角度 (弧度, 0..2π)
 * @returns {number} 半径倍率 (1 = 不调制)
 */
function ringModifier(branch, ringIndex, angle) {
  const f = branch.frames[ringIndex]
  const r = branch.render
  let mod = 1
  const cs = r.crossSection || 'round'
  if (cs === 'star') {
    const depth = r.starDepth || 0
    const points = r.starPoints || 6
    mod *= 1 - depth * (0.5 + 0.5 * Math.cos(angle * points))
  } else if (cs === 'square') {
    mod *= 1 / Math.max(0.62, Math.max(Math.abs(Math.cos(angle)), Math.abs(Math.sin(angle))))
  }
  if (r.radiusModifier) mod *= r.radiusModifier(f.t, angle, f.radius)
  // 横截面噪声: 同 speedtreeBark, 用环向噪声打破完美圆形截面 (0 = 关闭)。
  const crossNoise = r.crossNoise || 0
  if (crossNoise > 0) {
    mod *= 1 + crossNoise * organicRingNoise(clamp01(f.t), angle, r.phase || 0)
  }
  // 竹节 (实体几何): 沿竿长等距排布的环状突起。
  // 为什么放在 ringModifier 而不在骨架里: 节是"周长方向一整圈"的凸起,
  // 用逐环半径调制即可, 不必新增分支/节点; 窗口宽度估计 (averageRingRadius)
  // 也走同一个调制器, 所以侧枝开口不会算错。
  // 相位对齐贴图: 竹节贴图的暗环峰值在 sin(π·fy·BANDS)=0, 即 v_tex·BANDS = 整数;
  // 换算回 t 就是 pow(t,curve)*count = 整数。所以这里取 gp*count 的小数部分当相位,
  // 不能带 -0.5 (带了就整体偏半个节间距, 这是用户报"突起和暗环没对齐"的根因之一)。
  const nb = r.nodeBands
  if (nb && nb.count > 0) {
    // 节心分布在 t 上按 pow(t, curve): curve>1 时越靠竿顶节越密 (真实竹子)
    const gp = Math.pow(clamp01(f.t), nb.curve || 1)
    // 节心相位必须与贴图暗环"同一个零点": 贴图里 ringDark 的峰值在
    // sin(π·fy·BANDS)=0, 即 v_tex·BANDS = 整数。而 v_tex = pow(t,curve)*span*uvScaleV
    // = pow(t,curve)*count/BANDS, 所以贴图暗环落在 pow(t,curve)*count = 整数处。
    // 这里若写成 (gp*count - 0.5) 取模, 几何节心就会整体偏"半个节间距"
    // (9 m 高、14 节的竿上是 32 cm), 看上去就是"突起在暗环上方/下方"——本轮修掉的就是这个常量偏移。
    const phase = ((gp * nb.count) % 1 + 1) % 1
    const dNode = Math.min(phase, 1 - phase) / nb.count
    const w = Math.max(1e-6, nb.width)
    // ① 节间的鼓包 (宽): 竹子节部整圈略粗
    if (nb.bulge) mod *= 1 + nb.bulge * Math.exp(-Math.pow(dNode / w, 2))
    // ② 节环 (窄): 鼓包中间一道更细的凸脊, 这才是"节"的硬边
    if (nb.ridge) mod *= 1 + nb.ridge * Math.exp(-Math.pow(dNode / (w * 0.55), 2))
  }
  const bf = r.baseFlare || 0
  if (bf > 0) {
    const u = Math.min(1, Math.max(0, f.t / Math.max(1e-4, r.baseFlareLen === undefined ? 0.14 : r.baseFlareLen)))
    mod *= 1 + bf * (1 - smoothstep01(u))
  }
  const tr = r.tipRound || 0
  if (tr > 0) {
    const u = Math.min(1, Math.max(0, (f.t - (1 - tr)) / Math.max(1e-4, tr)))
    if (u > 0) mod *= Math.sqrt(Math.max(1e-4, 1 - u * u))
  }
  return mod
}

/**
 * 环的平均有效半径 (估算窗口宽度用)。
 *
 * 沿环均匀取 8 个角度平均 ringModifier, 得到"这个环平均有多粗"。
 * 用平均而不是 f.radius 原值: 星形/方形截面的实际外廓可能比骨架半径大也可能小,
 * 窗口角宽必须按**真实外廓**换算, 否则截面一变窗口就小了。
 * 8 个采样点是不可导截面的折中 (再多对结果影响 <1%, 但每环都要算)。
 *
 * @param {object} branch 骨架分支
 * @param {number} ringIndex 环序号
 * @returns {number} 平均有效半径 (米), 下限 1e-5 防除零
 */
function averageRingRadius(branch, ringIndex) {
  const f = branch.frames[ringIndex]
  let sum = 0
  const n = 8
  for (let k = 0; k < n; k++) sum += ringModifier(branch, ringIndex, (k / n) * TAU)
  return Math.max(1e-5, f.radius * (sum / n))
}

/**
 * 子分支根部环的有效半径 (含基部领口)。
 *
 * 注意用的是 ringModifier(child, 0, ...) 的结果而不是 child.frames[0].radius:
 * 子枝基部通常带 baseFlare (领口外扩), 窗口必须按"实际最粗处"来开, 否则桥接面
 * 会从领口里穿出来。窗口角宽 ratio = childRadius / 父枝环平均半径 就取自这里。
 *
 * @param {object} child 子分支骨架
 * @returns {number} 子枝根部的平均有效半径 (米), 下限 1e-5
 */
function childBaseRadius(child) {
  const f = child.frames[0]
  let sum = 0
  const n = 8
  for (let k = 0; k < n; k++) sum += ringModifier(child, 0, (k / n) * TAU)
  return Math.max(1e-5, f.radius * (sum / n))
}

/**
 * 分叉圆角的局部几何: 洞口该开多大、子枝根环该抬多高。
 *
 * 为什么需要算它而不是套固定倍数 (2026-12 修"分叉像插上去的圆柱"):
 *   1) 洞口不是"直径 2r 的圆", 而是子枝圆柱与父枝曲面的交线。子枝轴与父枝表面法线
 *      夹角 β 越大 (越贴表面), 交线椭圆沿轴向投影方向被拉长 1/cosβ 倍; 固定 2r 的洞口
 *      在粗斜枝上会切得比真实交线小, 领口被挤成褶子。
 *   2) 根环如果正好落在父枝表面 (环心在表面点上), rim 与根环几乎重合, 中间没有材料,
 *      倒角只能压成一条"袖口"。把根环沿子枝轴抬出 (baseLift), 环心离表面就有一个
 *      真实高度 ≈ 1.15×圆角半径, 倒角才有鼓包空间。
 *
 * 椭圆几何: 半径为 r' 的圆柱, 轴与切平面法线夹角 β, 与切平面相交得到椭圆,
 *   长半轴 A = r'/cosβ (沿轴在切平面上的投影方向 p), 短半轴 B = r'。
 * 洞口是轴向 (e_a) × 周向 (e_c) 的矩形, 两个方向的半宽由椭圆在该方向上的极值给出:
 *   half = sqrt(A²·(p·e)² + B²·(1-(p·e)²))。
 * 直接用 1/cosβ 乘两个方向会高估洞口 (粗斜枝上会切掉半圈父枝), 所以必须按方向分解。
 *
 * @param {object} child 子分支骨架 (读 frames[0].dir / frames[0].pos / render)
 * @param {object} parentFrame 父分支在贴合处的帧 (读 pos / dir / radius)
 * @param {THREE.Vector3} surfaceNormal 父分支在该方位的表面法线 (单位向量)
 * @returns {{cosBeta:number, fillet:number, rChild:number, rParent:number,
 *            halfA:number, halfC:number, baseLift:number}}
 *   halfA = 沿父枝轴向的洞口半宽 (米); halfC = 周向半宽 (米); baseLift = 根环沿子枝轴的抬升量 (米)
 */
function filletGeom(child, parentFrame, surfaceNormal) {
  const d0 = child.frames[0].dir.clone().normalize()
  const n = surfaceNormal.clone().normalize()
  // β = 子枝轴与父枝表面法线的夹角; 下限 0.34 (~70°) 防止 1/cosβ 在贴表面时爆掉。
  // 贴表面的枝条本来就细, 洞口继续放大只会把父枝切穿, 截断比膨胀安全。
  const cosBeta = Math.max(0.34, Math.min(1, Math.abs(d0.dot(n))))
  const rChild = childBaseRadius(child)
  const rParent = Math.max(1e-6, parentFrame.radius || rChild)
  // 圆角半径: 子枝半径的一半, 且不超过父枝半径的 1/3 (粗子枝贴到树干上时长太大,
  // 洞口会吃掉父枝的大半圈, 桥接退化成薄壳)。
  const fillet = Math.max(0.0015, Math.min(0.5 * rChild, 0.33 * rParent))
  const rEff = rChild + fillet
  const A = rEff / cosBeta
  const B = rEff
  // 交线椭圆长轴方向 = 子枝轴在父枝切平面上的投影 (退化时 A = B, 方向无关紧要)
  const p = d0.clone().addScaledVector(n, -d0.dot(n))
  if (p.lengthSq() < 1e-10) p.copy(anyPerp(n))
  p.normalize()
  // 父枝轴向的切向分量: 洞口的"高度"沿这个方向量
  const ea = parentFrame.dir.clone().addScaledVector(n, -parentFrame.dir.dot(n))
  if (ea.lengthSq() < 1e-10) anyPerp(n, ea)
  ea.normalize()
  const pa = Math.abs(p.dot(ea))
  const pc = Math.sqrt(Math.max(0, 1 - pa * pa))
  const halfA = Math.sqrt(A * A * pa * pa + B * B * (1 - pa * pa))
  const halfC = Math.sqrt(A * A * pc * pc + B * B * (1 - pc * pc))
  // 根环抬升: 抬升后环心离表面的高度 ≈ 1.15×圆角半径, 倒角鼓包才有厚度;
  // 0.9r 上限保证细枝不会被抬到自己的第 1 圈之外 (那里还有一次按环距的钳制)。
  const baseLift = Math.min(0.9 * rChild, Math.max(0.2 * fillet, (1.15 * fillet) / cosBeta))
  return { cosBeta, fillet, rChild, rParent, halfA, halfC, baseLift }
}

/**
 * 与 buildTube 一致的平行移动坐标系 (只依赖骨架帧, 与周向分段数无关)。
 *
 * 为什么必须"平行移动"而不是每帧重新叉乘某个固定参考轴: 当枝条方向接近参考轴 (例如
 * 笔直向上的树干接近 UP) 时, 叉乘结果趋近 0, 归一化后方向发生 180° 跳变, 表现为
 * 截面的 0 列突然翻到对面 —— 贴图上就是沿枝条出现一条扭麻花。平行移动每次只把
 * 上一帧的 side 投影到新切平面, 旋转量最小, 因此沿枝条连续、无跳变。
 *
 * 这一步与周向分段数 M 无关, 所以"窗口规划 (只关心角度)"和"真正生成顶点 (关心 M)"
 * 可以共用同一套基 —— 两处算出的方位角一致, 窗口才对得齐子枝根部的顶点。
 *
 * @param {Array<{dir: THREE.Vector3, roll?: number}>} frames 骨架帧 (dir 已归一化)
 * @returns {Array<{side: THREE.Vector3, up: THREE.Vector3}>} 每帧正交基 (up = dir × side)
 */
function buildRingBases(frames) {
  const bases = []
  const side = anyPerp(frames[0].dir.clone()).normalize()
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]
    if (i > 0) {
      side.addScaledVector(f.dir, -side.dot(f.dir))
      if (side.lengthSq() < 1e-10) anyPerp(f.dir, side)
      side.normalize()
      const rollDelta = (f.roll || 0) - (frames[i - 1].roll || 0)
      if (rollDelta) side.applyAxisAngle(f.dir, rollDelta)
      side.addScaledVector(f.dir, -side.dot(f.dir))
      if (side.lengthSq() < 1e-10) anyPerp(f.dir, side)
      side.normalize()
    } else if (f.roll) {
      side.applyAxisAngle(f.dir, f.roll)
      side.addScaledVector(f.dir, -side.dot(f.dir)).normalize()
    }
    const up = new THREE.Vector3().crossVectors(f.dir, side).normalize()
    bases.push({ side: side.clone(), up })
  }
  return bases
}

/**
 * 计算某条分支的周向分段数 + 每个子分支的切孔窗口。
 * 自适应: 同一根父枝上同一环带里挂的子枝越多 / 越粗, 父枝的周向分段就越大,
 * 保证每个窗口之间有至少一格"桥墩", 不会互相吞掉。
 *
 * 这三个量要一起解 (单独看谁都解不出来):
 *   M       周向面数 —— 既要让用户的 radialSegments 真的生效, 又要足够容纳所有窗口 + 间隔;
 *   K       窗口宽度 (格数) —— 由"子枝粗细折算的角宽"决定, 拥挤时按角宽比例缩小;
 *   start   窗口起始列 —— 从子枝期望方位最近的列向两侧探, 找第一个放得下的位置。
 * 另外还有 band (窗口所在环带): 默认取子枝贴合高度所在的那条, 只有实在放不下才允许挪。
 *
 * 求解顺序 (失败时按"代价从小到大"降级, 这条优先级是本函数最重要的设计):
 *   ① 收窄窗口 K (仍在正确的贴合环带上, 只是洞口比子枝略窄 —— 桥接会自然收口);
 *   ② 抬高周向分辨率 M (更多列 = 更多空位, 代价是面数);
 *   ③ 只有 K 已经缩到 1 还放不下, 才把子枝挪到相邻环带。
 * 绝不为"放下窗口"把分叉挪到离贴合高度很远的环带: 那会让桥接面从子枝基部斜着拉出去,
 * 视觉上是"树枝被拉偏/长出一片斜鳍", 比洞口窄一点难看得多。
 *
 * 兜底与预算: 最多 maxAttempts 轮 / 500ms (极端参数不允许把交互卡住)。仍然失败时
 * 依次退到"窗口相邻无间隔"(只保证列不重叠) 和"返回已放下的窗口 + failed 标记",
 * 绝不假装成功 —— failed 会一路传到 stats.failedWindows 并由 validation.ok 置 false。
 *
 * @param {object} branch 父分支 (frames 是**蒙皮帧**, 已含分叉处加密环, 见 buildSkinFrames)
 * @param {Array<number>} children 挂在它上面的子分支 index 列表
 * @param {Map<number, {parentBranch:number, band:number, tGlobal:number,
 *        azimuth:number, surfaceNormal:THREE.Vector3, childRadius:number,
 *        windowRadius?:number}>} attachOf
 *        子分支 -> 贴合信息 (band/azimuth/windowRadius 是这里要用的;
 *        windowRadius = 交线椭圆周向半宽, 缺省时退回 childRadius)
 * @param {number} barkDetail LOD 倍率
 * @returns {{M:number, windows:Array<{child:number, band:number, start:number,
 *            K:number, parentBranch:number}>, K:Map<number, number>, failed?:boolean}}
 *          M = 该父枝的周向面数; windows 里每项 = 一个子枝的洞口; K 回传每个子枝的窗口宽度。
 */
function planBranchWindows(branch, children, attachOf, barkDetail) {
  const nBands = branch.frames.length - 1
  // 有子枝的分支至少 8 列: 窗口按列量化, 列数太少时(例如 4 列)一个列的偏移就是 90°,
  // 洞口会落到与生长方位差很远的侧面。树干保留用户设置 (参数有效性审计要求它真的生效)。
  const isTrunkBranch = branch.parent === null || branch.parent === undefined
  const userM = Math.max(baseRadialSegments(branch, barkDetail), (!isTrunkBranch && children.length > 0) ? 8 : 3)
  // 用户周向分段即使低于"窗口容量需求"也应该影响几何 (参数审计要求改了就变):
  // 在自适应分辨率之上再加一个与 userM 成比例的余量, 而不是被 requiredM 完全吃掉。
  const userBoost = Math.max(0, Math.round(userM / 3))
  const info = new Map()
  for (const idx of children) {
    const child = attachOf.get(idx)
    if (!child) continue
    let band = Math.max(0, Math.min(nBands - 1, child.band))
    // 父分支自己的基部是桥接出来的(不是端盖): 环 0 的边被基部桥接占用,
    // 再在环 0 上切窗口会让同一圈棱出现 3 个面, 所以避开 band 0。
    if (branch.parent !== null && branch.parent !== undefined && band === 0 && nBands >= 3) band = 1
    info.set(idx, { ...child, band })
  }
  if (!info.size) return { M: userM, windows: [], K: new Map() }

  // 周向分段上限随"父枝上挂多少子枝"放大: UI 内是 64 列, 但脚本/JSON 导入可能给出
  // 远超 UI 范围的 roots.count / 每枝子枝数。给到 4096 列 (可容纳单环带 ~2000 根子枝),
  // 保证每根子枝都能切到窗口; 超过这个极端输入会走 no-gap 兜底, 仍失败时 validation 如实报告。
  const radialCap = Math.max(64, Math.min(4096, 2 * info.size + 4))

  // 角宽比例: 子枝根部直径 / 父枝该环带周长
  for (const [, it] of info) {
    // 父枝"在那个高度"的平均外廓半径: 取环带上下两圈的平均值 (窗口跨两圈)。
    const rParent = 0.5 * (averageRingRadius(branch, it.band) + averageRingRadius(branch, it.band + 1))
    // ratio 是"洞口半宽 / 父枝半径"。0.06 下限保证窗口至少有可见宽度;
    // 0.92 上限是因为 asin 在自变量趋 1 时导数爆炸 (角度趋 π), 再大就没有桥接意义了。
    // 分子用 windowRadius (交线椭圆周向半宽 = (子枝半径+圆角)/cosβ 按方向分解),
    // 而不是裸的子枝半径: 斜插的枝洞口本来就更宽, 用裸半径会把洞口切小、领口挤成褶子。
    const wR = it.windowRadius === undefined ? it.childRadius : it.windowRadius
    const ratio = Math.max(0.06, Math.min(0.92, wR / Math.max(1e-6, rParent)))
    // 弦对角: 圆管贴在圆柱面上, 开口所张的圆心角 ≈ 2·asin(r_child / r_parent)。
    // 小比值时 ≈ 2·ratio (线性), 大比值时比线性更快外扩 —— 这正是需要的: 粗子枝要占更大的洞。
    it.angle = 2 * Math.asin(ratio)
    // frac = 洞口占整圈的比例, 后面用它把角度换算成"需要多少列"。
    it.frac = it.angle / TAU
  }

  // 按环带分组: 同一环带上的窗口共享同一对环棱, 必须一起排 (互相避让);
  // 组内按方位角排序, 使"相邻窗口在环上也是相邻的", 首次放置就大概率成功。
  const groupOf = new Map()
  for (const [idx] of info) groupOf.set(idx, info.get(idx).band)
  const groupKey = (band) => String(band)
  const buildGroups = () => {
    const g = new Map()
    for (const [idx] of info) {
      const b = groupOf.get(idx)
      const k = groupKey(b)
      if (!g.has(k)) g.set(k, { band: b, children: [] })
      g.get(k).children.push(idx)
    }
    for (const grp of g.values()) grp.children.sort((a, b) => info.get(a).azimuth - info.get(b).azimuth)
    return [...g.values()].sort((a, b) => a.band - b.band)
  }
  const requiredM = (groups) => {
    // 迭代抬高: 假设当前 M 不变, 数一遍"所有窗口 (各 k 列) + 两侧各 1 列间隔"需要多少列;
    // 不够就把 M 抬到 total 再重算。每轮 M 单调增长, 10 轮足够收敛或触顶 radialCap。
    let need = userM
    for (const grp of groups) {
      let m = need
      for (let iter = 0; iter < 10; iter++) {
        let total = 0
        for (const idx of grp.children) {
          const it = info.get(idx)
          const k = Math.max(1, Math.ceil(m * it.frac - 1e-9))
          total += k + 2 // 窗口 + 两侧各一格间隔 (rangeFree 会在 s-1..s+k 检查)
        }
        if (total <= m) break
        m = Math.min(radialCap, Math.max(m + 1, total))
      }
      need = Math.max(need, m)
    }
    return Math.min(radialCap, need)
  }

  const maxAttempts = Math.max(48, Math.min(400, info.size * 2))
  const planStart = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
  const planBudget = 500 // ms: 极端输入不允许把交互卡住; 超时后走兜底并如实报告失败
  let mFloor = userM
  /** 子枝窗口宽度上限: 放不下时先收窄窗口, 而不是把分叉窗口挪到别的环带 (会拉出斜鳍) */
  const kCap = new Map()
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const elapsed = (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()) - planStart
    if (elapsed > planBudget) break
    const groups = buildGroups()
    // 本轮采用的 M: 取"容量需求 (requiredM)"与"分辨率地板 (mFloor, 由失败重试抬高)"的较大者,
    // 再加 userBoost —— 后者保证用户调大 radialSegments 时, 即使容量需求更小, 几何也真的更细。
    const M = Math.min(radialCap, Math.max(requiredM(groups), mFloor) + userBoost)
    // 每个窗口的 K
    const K = new Map()
    for (const grp of groups) {
      // 按角宽比例换算每个窗口"理想宽度" (列数), ceil 保证不会比子枝细到看不出洞。
      const raws = grp.children.map((idx) => Math.max(1, Math.ceil(M * info.get(idx).frac - 1e-9)))
      // 一圈 M 列里, 每个窗口至少要占 1 列、窗口之间至少留 1 列桥墩,
      // 所以"窗口总宽"的预算上限是 M - 子枝数; max(子枝数, ...) 保证每根至少 1 列。
      let budget = Math.max(grp.children.length, M - grp.children.length)
      const sum = raws.reduce((a, b) => a + b, 0)
      if (sum <= budget) {
        grp.children.forEach((idx, i) => K.set(idx, raws[i]))
      } else {
        // 子枝太粗 / 太密: 按角宽比例缩窗口, 保证总占用(窗口+间隔)不超一圈
        const fracSum = grp.children.reduce((a, idx) => a + info.get(idx).frac, 0)
        let assigned = 0
        grp.children.forEach((idx, i) => {
          const share = info.get(idx).frac / Math.max(1e-9, fracSum)
          let k = Math.max(1, Math.floor(share * budget + 1e-9))
          if (i === grp.children.length - 1) k = Math.max(1, budget - assigned)
          k = Math.max(1, Math.min(k, budget - assigned - (grp.children.length - 1 - i)))
          assigned += k
          K.set(idx, k)
        })
      }
      for (const idx of grp.children) {
        const cap = kCap.get(idx)
        if (cap !== undefined) K.set(idx, Math.max(1, Math.min(K.get(idx) || 1, cap)))
      }
    }
    const placed = placeWindows(groups, info, K, M)
    if (placed.ok) {
      return { M, windows: placed.windows, K }
    }
    // 放不下时按"代价从小到大"处理:
    //   1) 先收窄这个子枝的窗口 (仍在正确的贴合环带上)
    //   2) 再提高周向分辨率
    //   3) 只有在 K 已经缩到 1 还放不下时, 才把子枝挪到相邻环带
    // 绝不为了放下窗口把分叉挪到离贴合高度很远的地方 (那会拉出大片斜鳍/看起来像树枝被拉偏)。
    const failed = placed.fail
    const capNow = kCap.get(failed)
    const curK = K.get(failed) || 1
    if (capNow === undefined && curK > 1) {
      kCap.set(failed, Math.max(1, Math.floor(curK / 2)))
      continue
    }
    if (capNow !== undefined && capNow > 1) {
      kCap.set(failed, Math.max(1, Math.floor(capNow / 2)))
      continue
    }
    if (M < radialCap) {
      mFloor = Math.min(radialCap, Math.max(mFloor, M) + 4)
      continue
    }
    // 环带全扫描: 先近后远, 找一条还有空位的环带 (K 已缩到 1, 尽量只挪 1~2 条)
    const cur = groupOf.get(failed)
    const candidates = []
    for (let b = 0; b < nBands; b++) {
      if (b === cur) continue
      if (branch.parent !== null && branch.parent !== undefined && b === 0) continue
      candidates.push(b)
    }
    candidates.sort((a, b) => Math.abs(a - cur) - Math.abs(b - cur))
    let moved = false
    for (const b of candidates) {
      groupOf.set(failed, b)
      kCap.delete(failed)
      moved = true
      break
    }
    if (!moved) break
  }

  // 最终兜底: 先压到 1 格并留间隔; 再不行就允许窗口相邻 (只保证列不重叠)。
  // 无论如何每个子分支都会得到桥接, 绝不出现"骨架有分支、蒙皮没接上"的开口。
  const groups = buildGroups()
  let M = Math.max(userM, mFloor) + userBoost
  for (const grp of groups) M = Math.max(M, grp.children.length * 2)
  M = Math.min(radialCap, M)
  const K = new Map()
  for (const grp of groups) for (const idx of grp.children) K.set(idx, 1)
  let placed = placeWindows(groups, info, K, M, true)
  if (placed.ok) return { M, windows: placed.windows, K }
  const noGapM = Math.min(radialCap, Math.max(M, groups.reduce((s, g) => s + g.children.length, 0) + 1))
  placed = placeWindows(groups, info, K, noGapM, false)
  if (placed.ok) return { M: noGapM, windows: placed.windows, K }
  // 理论上只有"单环带子枝数 > 1024"这种极端输入才会到这里:
  // 仍然返回已放下的窗口, 但把失败暴露给 stats.validation (不会假装全部桥接成功)
  return { M: noGapM, windows: placed.windows, K, failed: true }
}

/**
 * 在环带上给窗口找互不重叠的列。
 * - requireGap=true : 窗口之间至少留 1 格"桥墩"; 相邻环带的窗口列也必须错开
 *                     (共享同一圈环棱时, 同列窗口会让棱出现第 3 个面)
 * - requireGap=false: 兜底模式, 只保证窗口列本身不重叠
 *
 * 相邻环带为何必须错列 (更具体的后果): 上下两个窗口若列重叠, 它们会在中间那圈环上
 * 连成一个"8 字形"洞口 —— 中间共用的顶点 link 变成两个环 (非流形点), 两个子枝的桥接
 * 面还会在同一处交叉。错开至少 1 列就保证两个洞口之间仍有实体相连。
 *
 * 放置策略: 从"离子枝期望方位最近的那一列"开始向两侧交替探测 (0, +1, -1, +2, -2 ...),
 * 取第一个满足条件的列。正常情况下第一个候选就可用 (O(1)); 只有一圈上挤了很多子枝时
 * 才多探几步, 从而避免 M 很大时退化成 O(M × 子枝数)。
 *
 * @param {Array<{band:number, children:Array<number>}>} groups 按环带分组、组内按方位角排序
 * @param {Map} info 子枝 -> {azimuth, frac, ...} 贴合信息
 * @param {Map<number, number>} K 子枝 -> 窗口宽度 (列数)
 * @param {number} M 周向面数
 * @param {boolean} [requireGap=true] 是否要求窗口之间留桥墩 + 相邻环带错列
 * @returns {{ok:boolean, fail?:number, windows:Array}} ok=false 时 fail 是放不下的那个子枝 index
 */
function placeWindows(groups, info, K, M, requireGap = true) {
  const occByBand = new Map() // band -> Uint8Array(M), 只标记窗口列
  const windows = []
  // 每个环带一张 M 位的占用表 (Uint8Array: 一圈最多 4096 列, 按位组省内存也省 GC)。
  const getOcc = (band) => {
    if (!occByBand.has(band)) occByBand.set(band, new Uint8Array(M))
    return occByBand.get(band)
  }
  // 取模再取模是为了处理负数列号 (探测时会往左越过 0)。
  const colFree = (band, c) => {
    const arr = getOcc(band)
    return arr[((c % M) + M) % M] === 0
  }
  const mark = (band, s, k) => {
    const arr = getOcc(band)
    for (let c = s; c < s + k; c++) arr[((c % M) + M) % M] = 1
  }
  const rangeFree = (band, s, k) => {
    // 接缝两侧各留 1 列: 窗口只切 1..M-2 的格子, 不碰 UV 缝所在的两条棱
    if (s < 1 || s + k > M - 1) return false
    const from = requireGap ? s - 1 : s
    const to = requireGap ? s + k : s + k - 1
    for (let c = from; c <= to; c++) if (!colFree(band, c)) return false
    return true
  }
  for (const grp of groups) {
    const band = grp.band
    for (const idx of grp.children) {
      const it = info.get(idx)
      const k = K.get(idx) || 1
      // 期望方位对应的浮点列号 (0..M)。
      const desired = (it.azimuth / TAU) * M
      // 从"离目标方位最近的列"开始向两侧探测: 正常情况下第一个候选就可用 (O(1)),
      // 只有大量子枝挤在一圈时才会多探几步 —— 避免 M 很大时退化成 O(M × 子枝数)。
      // s0 让窗口以期望方位为中心: 起始列 = 中心列 - (k-1)/2。
      const s0 = Math.round(desired - (k - 1) / 2)
      // 窗口不能贴到 0 列 / M 列 (UV 缝所在的两条棱), 两侧各留 1 列缓冲。
      const lo = 1
      const hi = M - k - 1
      if (hi < lo) return { ok: false, fail: idx, windows }
      let bestS = -1
      for (let d = 0; d <= M; d++) {
        // d 展开成 0, +1, -1, +2, -2, ... 的探测序列 (step 取半、符号交替)。
        const step = Math.ceil(d / 2)
        const sign = d % 2 === 0 ? 1 : -1
        const s = s0 + sign * step
        if (s < lo || s > hi) continue
        if (!rangeFree(band, s, k)) continue
        let okAdj = true
        for (const nb of [band - 1, band + 1]) {
          if (nb < 0 || !occByBand.has(nb)) continue
          const from = requireGap ? s - 1 : s
          const to = requireGap ? s + k : s + k - 1
          for (let c = from; c <= to; c++) {
            if (!colFree(nb, c)) { okAdj = false; break }
          }
          if (!okAdj) break
        }
        if (!okAdj) continue
        bestS = s
        break
      }
      if (bestS < 0) return { ok: false, fail: idx, windows }
      mark(band, bestS, k)
      windows.push({ child: idx, band, start: bestS, K: k, parentBranch: it.parentBranch })
    }
  }
  return { ok: true, windows }
}

/** 按归一化弧长采样一个闭合环上的点 (返回插值后的属性, 不新建顶点)
 *
 * 用途: 在 rim 与子枝 ring0 之间生成中间领口环时, 需要"按同一条弧长进度"在两个环上
 * 各取一个对应点, 才能把它们配成一对 (否则两环顶点数不同, 直接按下标配对会拧成麻花)。
 *
 * @param {GeoAcc} acc 顶点累加器 (只读)
 * @param {Array<number>} loop 环的顶点下标数组 (闭合, 首尾不重复)
 * @param {number} u 归一化弧长位置 (0..1, 内部会取模到 [0,1))
 * @returns {object|null} 插值后的顶点属性; loop 为空时返回 null
 */
function sampleLoopVertex(acc, loop, u) {
  const n = loop.length
  if (!n) return null
  if (n === 1) return readVertex(acc, loop[0])
  const params = closedParams(loop, (a, b) => distanceBetween(acc, a, b))
  u = ((u % 1) + 1) % 1
  let k = 0
  while (k < n - 1 && params[k + 1] < u) k++
  const span = params[k + 1] - params[k]
  const f = span < 1e-9 ? 0 : (u - params[k]) / span
  return mixVertex(readVertex(acc, loop[k]), readVertex(acc, loop[(k + 1) % n]), f)
}

/**
 * 从顶点累加器里"读回"一个顶点的全部属性 (position/normal/uv/color/风场/aNodeId)。
 *
 * 为什么要读回: 桥接/领口需要在已有顶点**之间**插值, 而 GeoAcc 只提供 push 不提供 get;
 * 读回成普通对象后就能交给 mixVertex 做线性混合。
 *
 * @param {GeoAcc} acc 顶点累加器
 * @param {number} i 顶点下标
 * @returns {{pos:Array<number>, normal:Array<number>, uv:Array<number>, color:Array<number>,
 *            wind:number, phase:number, origin:Array<number>, grow:Array<number>, nodeId:number}}
 */
function readVertex(acc, i) {
  const p = acc.position
  const n = acc.normal
  const uv = acc.uv
  const c = acc.color
  return {
    pos: [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]],
    normal: [n[i * 3], n[i * 3 + 1], n[i * 3 + 2]],
    uv: [uv[i * 2], uv[i * 2 + 1]],
    color: [c[i * 3], c[i * 3 + 1], c[i * 3 + 2]],
    wind: acc.aWind[i], phase: acc.aPhase[i],
    origin: [acc.aOrigin[i * 3], acc.aOrigin[i * 3 + 1], acc.aOrigin[i * 3 + 2]],
    grow: [acc.aGrow[i * 2], acc.aGrow[i * 2 + 1]],
    nodeId: acc.aNodeId[i],
  }
}

/**
 * 两个顶点属性按 f 线性混合 (f=0 取 a, f=1 取 b)。
 *
 * 细节:
 *   - 法线插值后重新归一化: 两个单位向量线性插值后长度 <1, 不归一化会让光照变暗。
 *   - uv/color/风场/origin/grow 都直接线性插值, 保证领口环在视觉上与两侧一致。
 *   - nodeId 不能用插值 (会得到非法的浮点 id), 取较近的那一侧 (f<0.5 取 a 的)。
 *
 * @param {object} a readVertex 读出的顶点
 * @param {object} b readVertex 读出的顶点
 * @param {number} f 混合系数 0..1
 * @returns {object} 混合后的顶点 (同 readVertex 结构)
 */
function mixVertex(a, b, f) {
  const mix = (x, y) => x + (y - x) * f
  const nx = mix(a.normal[0], b.normal[0])
  const ny = mix(a.normal[1], b.normal[1])
  const nz = mix(a.normal[2], b.normal[2])
  const nl = Math.hypot(nx, ny, nz) || 1
  return {
    pos: [mix(a.pos[0], b.pos[0]), mix(a.pos[1], b.pos[1]), mix(a.pos[2], b.pos[2])],
    normal: [nx / nl, ny / nl, nz / nl],
    uv: [mix(a.uv[0], b.uv[0]), mix(a.uv[1], b.uv[1])],
    color: [mix(a.color[0], b.color[0]), mix(a.color[1], b.color[1]), mix(a.color[2], b.color[2])],
    wind: mix(a.wind, b.wind), phase: mix(a.phase, b.phase),
    origin: [mix(a.origin[0], b.origin[0]), mix(a.origin[1], b.origin[1]), mix(a.origin[2], b.origin[2])],
    grow: [mix(a.grow[0], b.grow[0]), mix(a.grow[1], b.grow[1])],
    nodeId: f < 0.5 ? a.nodeId : b.nodeId,
  }
}

/**
 * 分叉倒角: rim 与子枝根环之间的 3 圈圆弧过渡 —— "真·一体化蒙皮"的核心几何。
 *
 * 为什么不再用"中间点 45% 线性插值 + 单圈环"(2026-12 之前):
 *   只有一圈中间环时, 无论法线取父枝还是取子枝, 另一侧都会留下 ≥30° 的法线跳变 ——
 *   侧光下就是一圈"袖口"暗带; 位置又是线性插值, rim → 领口这一段与父枝表面不相切,
 *   能看出折棱。这不是调参问题, 是"一层环 + 线性插值"这套构造的自由度不够。
 *
 * 现在的做法: 每个点用三次贝塞尔取样, 两端切线由约束给定 ——
 *   P0 = rim 点 A, 切线 T0 = 父枝切平面内指向根环的方向 (与父表面相切);
 *   P3 = 子枝根环点 C, 切线 T3 = 子枝轴 (与子枝侧壁相切);
 *   P1 = A + T0·k, P2 = C − axis·k, k = 0.42·|C−A|。
 * 两端各有一段与相邻曲面共切的过渡, 中间自然鼓出圆角 —— 观感是"长出来的枝",
 * 而不是"插上去的管 + 一圈袖口"。
 *
 * 法线沿同一条参数做球面插值 (nlerp): 每圈只转约 夹角/(圈数+1) ≈ 10~15°,
 * 三角带内部再线性插值, 光照上看不出分界。位置与法线都用 smoothstep 缓动,
 * 两端导数为 0, 与相邻环带衔接处也不会出现折线。
 *
 * 属性 (wind/phase/origin/grow/uv/color) 按同一参数过渡: 起点是父枝的值, 终点严格
 * 等于子枝根环的值 —— 风吹/生长时倒角既不相对父枝滑动, 也不会在根环那一圈出现属性断差。
 *
 * 拓扑安全性不变: 只新增内部环, rim 与根环仍是原顶点, 每个三角带两侧各被恰好两个面
 * 共享, 仍是 2-manifold。
 *
 * @param {GeoAcc} acc 顶点累加器 (会写入新顶点)
 * @param {Array<number>} rim 父枝洞口边界环 (顶点下标, 已按边界走向排序)
 * @param {Array<number>} child 子枝根环 (已按最近接缝旋转对齐)
 * @param {number} count 每圈顶点数 (取 rim/子环较大者, 至少 24)
 * @param {THREE.Vector3} childAxis 子枝根部轴向 (单位向量, 指向梢部)
 * @param {{maxJumpDeg:number, minBulge:number}} metrics 倒角质量累计 (就地更新)
 * @returns {Array<Array<number>>} 由 rim 侧到根环侧的 3 圈顶点下标
 */
function buildFilletLoops(acc, rim, child, count, childAxis, metrics, parentSegs = null, rChild = 0) {
  // 每圈在倒角弧上的位置: **等分**。
  // 为什么不是"两端密中间疏" (2026-12 改): 着色上的跳变只取决于相邻两圈的法线夹角,
  // 也就是这两圈在**总转角**上隔多远, 跟路径曲率没关系。原来的 [0.24,0.52,0.78] 叠加
  // smoothstep 缓动后, 实际落点被推到总转角的 14% / 37% / 68%, 中间两步隔 31%、
  // 末尾一步隔 32% —— 每一步都是一次可见的硬折。等分后每步 25%, 同一条倒角上
  // 法线跳变从 46.2° 降到 30.0° (面数完全不变)。
  // 长度必须等于 FILLET_LOOPS (调用方的 stitch 循环按本数组长度推进)。
  const TS = Array.from({ length: FILLET_LOOPS }, (_, i) => (i + 1) / (FILLET_LOOPS + 1))
  const loops = TS.map(() => [])
  // 每圈"上一个落点", 用于同圈去重 (见下方 meridian 循环里的说明)
  // 倒角带的 UV 先记下来, 等所有圈都建好再统一写回 (理由见 meridian 循环里的注释)。
  const uvPlan = []
  const tPlan = []
  const axis = childAxis.clone().normalize()
  // ---- 防下沉约束 (2026-12 修"凹陷") ----
  // 实测: 带顶点在 t∈[0.2,0.4) 有 61% 落在父枝实体**里面** (最深 0.15 m), t∈[0.4,0.7) 44%。
  // 父枝这一段的壳已经被挖掉了 (洞口), 所以这些点是直接暴露在视线里的 —— 从洞口望进去
  // 就是一圈下沉的槽, 也就是"分叉凹陷"。成因: 倒角带的终点是子枝根环, 而子枝根环的
  // **内侧一半本来就在父枝体内** (管子必须穿过树干), 圆弧于是整段往里钻。
  // 修法只做**下限**: 可见侧 (facing) 的带顶点沿父枝径向推回到"洞口表面"之外,
  // 下限取 rim 顶点自己的 gap, 圆弧形状本身完全不动。
  // 曾经额外叠过一个"外鼓包"(峰值 t≈0.35, 幅度 0.18·r) 想让基部更饱满 —— 实测会把
  // 圆弧压成一块平台/搁板 (弧高被填平), 近景反而更假, 已删除。要饱满应该回调
  // halfPhys / FILLET_LOOPS / k, 不要动圆弧本身。
  const radialQuery = (x, y, z) => {
    let bd = Infinity, bR = 0, bqx = 0, bqy = 0, bqz = 0
    for (let i = 0; i + 1 < parentSegs.length; i++) {
      const f0 = parentSegs[i]
      const f1 = parentSegs[i + 1]
      const ex = f1.pos.x - f0.pos.x
      const ey = f1.pos.y - f0.pos.y
      const ez = f1.pos.z - f0.pos.z
      const L2 = ex * ex + ey * ey + ez * ez
      if (L2 < 1e-12) continue
      let u = ((x - f0.pos.x) * ex + (y - f0.pos.y) * ey + (z - f0.pos.z) * ez) / L2
      u = u < 0 ? 0 : (u > 1 ? 1 : u)
      const qx = f0.pos.x + ex * u
      const qy = f0.pos.y + ey * u
      const qz = f0.pos.z + ez * u
      const d = Math.hypot(x - qx, y - qy, z - qz)
      if (d < bd) {
        bd = d
        bR = f0.radius + (f1.radius - f0.radius) * u
        bqx = qx; bqy = qy; bqz = qz
      }
    }
    return { gap: bd - bR, qx: bqx, qy: bqy, qz: bqz }
  }
  const canPush = !!(parentSegs && parentSegs.length > 1)
  // 配对基准: rim 与子环各自绕自己的质心按**方位角**配对。
  // 为什么不按弧长比例 (2026-12 修正): 洞口是长条矩形、子环是圆, 两环的弧长分布完全不同,
  // 按 u 硬配对会把"洞口左端"接给"子环右端", 弦长横跨整个洞口 —— 倒角穿过洞口内部
  // (bulge 变负), 两端法线还可能接近反向 (线性插值退化)。按方位角配对才是倒角的本义:
  // 洞口边界上某个方向的点, 对应子枝侧壁同一方向的点。
  const rimC = loopCentroid(acc, rim)
  const childC = loopCentroid(acc, child)
  const nAvg = loopAverageNormal(acc, rim)
  const e1 = anyPerp(nAvg).normalize()
  const e2 = new THREE.Vector3().crossVectors(nAvg, e1).normalize()
  const childAng = loopAngles2D(acc, child, childC, e1, e2)
  const rimAng = loopAngles2D(acc, rim, rimC, e1, e2)
  let monoUc = null
  // 第一遍: 把 count 条子午线在 rim 上的落点先采出来。只有先知道"相邻两条子午线
  // 之间到底离多远", 第二遍才能判断哪些落点挤在洞口拐角里。
  const rimSamples = []
  for (let i = 0; i < count; i++) {
    const uArc = i / count
    // rim 侧的采样参数: **弧长 + 方位角各半**。
    // 为什么不是纯弧长 (2026-12 改): 洞口是"圆角矩形", 四个拐角用极短的弧长转掉近 90°。
    // 纯弧长采样会在拐角里塞进 2 条几乎重合的子午线 —— 它们之间弦长趋零, 倒角带在拐角
    // 处被挤成一片薄三角, 侧光下就是洞口角上那道 V 形折痕。
    // 按方位角等分能把子午线从拐角里"拉出来" (拐角在角度上占的份额远大于弧长份额),
    // 但它单独用会越过 rim 顶点顺序 (方位角对长条矩形不是单调的), 造成四边形翻面。
    // 两者都是单调映射, 各取一半 → 既保持单调 (不会翻面), 又把拐角密度降下来。
    const uAng = angleToParam(rimAng, rimAng[0] + uArc * TAU)
    const u = uAng === null ? uArc : (uArc + uAng) * 0.5
    const a = sampleLoopVertex(acc, rim, u)
    if (a) rimSamples.push(a)
  }
  // 每条子午线的倒角幅度: 按 rim 的**转角**判定"是不是洞口的角"。
  // 长边 (洞口两条长直边) 转角 ≈ 0 -> 满幅度, 圆角完整; 洞口两端各有一个 ~90° 的角
  // -> 幅度压到很小, 倒角在那里退化成贴着父枝表面的直弦。
  // 为什么不用"子午线间距" (上一版判据): 洞口端墙上相邻两条子午线隔得最远, 那个判据
  // 会给出满幅度, 端墙外的倒角就鼓成一块三角帆 —— 正是近景里那道沿洞口的硬折。
  const nRim = Math.max(1, rimSamples.length)
  const turn = new Array(nRim).fill(0)
  for (let i = 0; i < nRim; i++) {
    const p0 = rimSamples[(i - 1 + nRim) % nRim].pos
    const p1 = rimSamples[i].pos
    const p2 = rimSamples[(i + 1) % nRim].pos
    const ux = p1[0] - p0[0]
    const uy = p1[1] - p0[1]
    const uz = p1[2] - p0[2]
    const vx = p2[0] - p1[0]
    const vy = p2[1] - p1[1]
    const vz = p2[2] - p1[2]
    const lu = Math.hypot(ux, uy, uz)
    const lv = Math.hypot(vx, vy, vz)
    if (lu < 1e-9 || lv < 1e-9) { turn[i] = 0; continue }
    const cs = (ux * vx + uy * vy + uz * vz) / (lu * lv)
    turn[i] = Math.acos(Math.min(1, Math.max(-1, cs))) * 180 / Math.PI
  }
  // 幅度 = 1 - 转角/55°, 再对相邻三条做一次平均: 幅度沿环突变会把倒角带撕出折线。
  // 下限 0.18 而不是 0: 归零会让角上的倒角带塌成零宽度 (退化三角形)。
  const amp = new Array(nRim).fill(1)
  for (let i = 0; i < nRim; i++) {
    const t3 = (turn[(i - 1 + nRim) % nRim] + turn[i] + turn[(i + 1) % nRim]) / 3
    amp[i] = Math.max(0.18, clamp01(1 - t3 / 55))
  }
  for (let i = 0; i < nRim; i++) {
    const a = rimSamples[i]
    const am = amp[i]
    // 当前 rim 点的方位角 -> 子环上同方位的参数; 查不到时退回弧长比例 (不会留洞)
    const rx = a.pos[0] - rimC.x
    const ry = a.pos[1] - rimC.y
    const rz = a.pos[2] - rimC.z
    const ang = Math.atan2(
      rx * e2.x + ry * e2.y + rz * e2.z,
      rx * e1.x + ry * e1.y + rz * e1.z,
    )
    const uc0 = angleToParam(childAng, ang)
    // 子环参数必须随 rim 单调推进。angleToParam 是按角度查的, 洞口"圆角矩形"上
    // 有两条长边方位角几乎相同, 查表会在个别子午线上**倒退** (uc 突然跳回上一段),
    // 那条子午线的弦就横穿子枝内部 —— 倒角带在那里陷进去一个小坑, 侧光下就是
    // 洞口一端那块"内凹 + 一道折痕"。这里做单调展开: 只允许 uc 向前走,
    // 回退时补 +1 圈 (mod 1 采样), 曲线仍连续, 但不会再倒着扎回子枝里。
    let ucRaw = uc0 === null ? u : uc0
    if (monoUc !== null) {
      while (ucRaw < monoUc - 1e-6) ucRaw += 1
    }
    monoUc = ucRaw
    const uc = ucRaw - Math.floor(ucRaw)
    const c = sampleLoopVertex(acc, child, uc)
    if (!c) continue
    const dx = c.pos[0] - a.pos[0]
    const dy = c.pos[1] - a.pos[1]
    const dz = c.pos[2] - a.pos[2]
    const chord = Math.hypot(dx, dy, dz)
    // 退化 (rim 与根环几乎重合): 没有倒角空间, 退回线性混合, 保证拓扑仍然闭合。
    if (chord < 1e-6) {
      for (let k = 0; k < TS.length; k++) {
        const m = mixVertex(a, c, TS[k])
        loops[k].push(acc.vertex(
          m.pos[0], m.pos[1], m.pos[2],
          m.normal[0], m.normal[1], m.normal[2],
          m.uv[0], m.uv[1],
          m.color[0], m.color[1], m.color[2],
          m.wind, m.phase,
          m.origin[0], m.origin[1], m.origin[2],
          m.grow[0], m.grow[1], m.nodeId,
        ))
      }
      continue
    }
    // 端点切线: T0 投到父枝切平面上 (与父表面相切), T3 = 子枝轴 (与侧壁相切)。
    const an = a.normal
    const dn = dx * an[0] + dy * an[1] + dz * an[2]
    let t0x = dx - an[0] * dn
    let t0y = dy - an[1] * dn
    let t0z = dz - an[2] * dn
    const t0l = Math.hypot(t0x, t0y, t0z)
    if (t0l < 1e-9) {
      // 根环正好在 rim 的法线方向上 (极端情况): 任意取一个切向, 曲线仍然连续
      t0x = axis.y * an[2] - axis.z * an[1]
      t0y = axis.z * an[0] - axis.x * an[2]
      t0z = axis.x * an[1] - axis.y * an[0]
      const l = Math.hypot(t0x, t0y, t0z) || 1
      t0x /= l; t0y /= l; t0z /= l
    } else {
      t0x /= t0l; t0y /= t0l; t0z /= t0l
    }
    // 控制点距离: 90° 圆弧的贝塞尔系数 ≈ 0.5523。**但基数要用切向弦长** (弦在父枝切平面上
    // 的投影长), 不能用整条弦长 —— 2026-12 改。原因: 子枝根环内侧那些子午线的弦几乎是
    // 沿父枝法线方向扎进去的, 切向分量只有 1~2 cm; 方向是把它归一化出来的 (噪声放大),
    // 长度却按整条弦 (可达 0.2 m) 给, 于是弧线被控制点甩到侧向几十厘米外 —— 近景里那些
    // "鸟嘴"/三角帆和洞口沿上的硬折就是这么来的。改成 k = 0.5523×|切向分量| 之后,
    // 纯径向的子午线自然退化成直弦 (稳定), 只有真有切向余量的地方才鼓圆弧。
    const k = 0.5523 * Math.min(chord, t0l)
    const p1x = a.pos[0] + t0x * k
    const p1y = a.pos[1] + t0y * k
    const p1z = a.pos[2] + t0z * k
    // 末端控制点**收短到 0.3 倍** (2026-12 第五轮, 修沿子枝轴线看过去那圈"喇叭口")。
    // 两端都给 0.5523 时, 弧在子枝一侧与子枝侧壁相切, 切点又被拉得很远 —— 倒角面
    // 沿着子枝表面平铺出一圈宽檐, 正对子枝看就像枝子插在一块圆盘上。收短之后
    // 弧末端是"斜着切进子枝基部", 过渡变成一圈紧凑的领口: 树干表面一直保持平到子枝脚下,
    // 只在半径为 1.2~1.5 倍子枝半径的范围内抬起。实测沿轴视角的宽檐消失, 侧视的
    // 轮廓不变 (差异集中在分叉周围 13% 像素), 弧高 0.11 弦长 (原 0.19)。
    const k2 = k * 0.30
    const p2x = c.pos[0] - axis.x * k2
    const p2y = c.pos[1] - axis.y * k2
    const p2z = c.pos[2] - axis.z * k2
    // 上一段的法线 (用于累计相邻圈的法线跳变)
    let pnx = an[0], pny = an[1], pnz = an[2]
    // 可见侧判定: rim 法线与子环法线夹角 < 120° 的子午线才是露在外面的"山谷";
    // 另一侧 (接近反向) 的倒角整个埋在父枝实体里, 那里法线必须转 180°,
    // 把它算进"最大跳变"只会得到一个永远达标的假指标。
    const facing = an[0] * c.normal[0] + an[1] * c.normal[1] + an[2] * c.normal[2] > -0.5
    // 弦方向 (倒角偏离直线的度量基准)
    const chx = dx / chord, chy = dy / chord, chz = dz / chord
    // rim 顶点相对父枝"理想圆柱面"的偏差 (含 squash / 顶点噪声), 作为顶出的基准
    const rimGap = canPush ? radialQuery(a.pos[0], a.pos[1], a.pos[2]).gap : 0
    let maxSag = 0
    for (let li = 0; li < TS.length; li++) {
      const t = TS[li]
      const it = 1 - t
      const b0 = it * it * it
      const b1 = 3 * it * it * t
      const b2 = 3 * it * t * t
      const b3 = t * t * t
      const px0 = b0 * a.pos[0] + b1 * p1x + b2 * p2x + b3 * c.pos[0]
      const py0 = b0 * a.pos[1] + b1 * p1y + b2 * p2y + b3 * c.pos[1]
      const pz0 = b0 * a.pos[2] + b1 * p1z + b2 * p2z + b3 * c.pos[2]
      // 幅度调制: 把曲线朝着"直弦"方向收 (am=1 原样, am 越小越接近直弦)。
      // 只在拐角附近生效, 长边上 am≈1, 圆角形状不变。
      let px = px0
      let py = py0
      let pz = pz0
      if (am < 1) {
        const lx = a.pos[0] + dx * t
        const ly = a.pos[1] + dy * t
        const lz = a.pos[2] + dz * t
        px = lx + (px0 - lx) * am
        py = ly + (py0 - ly) * am
        pz = lz + (pz0 - lz) * am
      }
      // 质量指标 ③ (先算, 必须在防下沉之前): 偏离弦线的量 (归一化)。倒角是"圆角"而不是
      // "直切", 这个值应该落在 0.1~0.5 之间。防下沉会改动位置, 用它算会得到无意义的大数。
      const sag = (() => {
        const rx2 = px - a.pos[0]
        const ry2 = py - a.pos[1]
        const rz2 = pz - a.pos[2]
        const along = rx2 * chx + ry2 * chy + rz2 * chz
        return Math.hypot(rx2 - chx * along, ry2 - chy * along, rz2 - chz * along) / chord
      })()
      if (sag > maxSag) maxSag = sag
      // ---- 防下沉: 把可见侧的带顶点推回洞口表面之外 (见函数顶部注释) ----
      // 只在可见侧做: 背面的子午线本来就该埋进父枝实体 (那里是实心的), 推出去会和
      // 子枝侧壁、父枝背面打架。
      // 基准取 **rim 自己的 gap** 而不是 0: 父枝截面有 squash/顶点噪声, 环顶点并不在
      // "frame.radius 的理想圆柱"上 (实测洞口一圈比理想面低 6~7cm)。按 0 推会在洞口
      // 边缘顶出一道台阶; 按 rim 的 gap 推, 带子正好和洞口齐平。
      if (canPush && facing) {
        // ---- 带锥度的下限 (2026-12, 修侧视里那道横贯树干的硬棱) ----
        // 之前的硬下限 max(gap, rimGap) 有两个毛病:
        //   ① 在 dq 上 C0 不连续 —— 一圈没沉、下一圈沉了, 就多一个折点, 连成一条环棱;
        //   ② 更致命的是**在 rim 处不为零**: rim 顶点本身还在父枝表面上, 而紧挨它的第一圈
        //      带顶点已经被推到 rimGap, 两者之间凭空多出一级台阶 —— 近景里那条横贯树干、
        //      下边还鼓出一块的硬棱就是它。
        // 现在把修正量乘一个沿子午线的锥度: 洞口那一圈 (t=0, 不在采样点上) 为 0,
        // 到第一条内环 (t=1/7) 之前就爬满 (线性 / 0.14)。这样带子整体被抬出父枝体内,
        // 而紧贴洞口的那一格只承担 1~2 cm 的落差 —— 不会在洞口沿上留一道能看进去的缝。
        const tbase = Math.min(1, t / 0.14)
        const taper = tbase * tbase
        for (let it2 = 0; it2 < 3; it2++) {
          const q = radialQuery(px, py, pz)
          const deficit = rimGap - q.gap
          if (deficit <= 1e-5) break
          const want = q.gap + deficit * taper
          const ox = px - q.qx
          const oy = py - q.qy
          const oz = pz - q.qz
          const ol = Math.hypot(ox, oy, oz) || 1
          const add = (want - q.gap) / ol
          px += ox * add
          py += oy * add
          pz += oz * add
        }
        // 质量指标 ④: 相对**洞口表面**的下沉量 (米)。rim 的 gap 是基准 (父枝实际表面),
        // 带子低于它 = 从洞口望进去是坑。修复前实测最深 0.15 m (61% 顶点低于表面),
        // 现在应恒为 0 附近 —— selftest 用它守住"凹陷"不再复发。
        const qEnd = radialQuery(px, py, pz)
        const dip = rimGap - qEnd.gap
        if (dip > metrics.maxDip) metrics.maxDip = dip
      }
      // 法线插值参数: 与位置同用等分 t (不再叠 smoothstep)。
      // smoothstep 会把中间两步挤到一起, 等于把转角集中到两处; 等分才是转角均匀。
      const s = t
      // 法线走球面插值: 线性插值在两端接近反向时会缩到零向量, 归一化后方向乱跳。
      const nrm = slerpNormal(an, c.normal, s)
      const nx = nrm[0], ny = nrm[1], nz = nrm[2]
      // 质量指标 ①: 相邻圈的法线夹角 (光照连续性)
      const dot = Math.min(1, Math.max(-1, nx * pnx + ny * pny + nz * pnz))
      const jump = Math.acos(dot) * 180 / Math.PI
      if (jump > metrics.maxJumpDeg) metrics.maxJumpDeg = jump
      if (facing && jump > (metrics.maxVisibleJumpDeg || 0)) metrics.maxVisibleJumpDeg = jump
      pnx = nx; pny = ny; pnz = nz
      // 质量指标 ②: 相对 rim 切平面的有符号抬升 (负数 = 陷进父枝表面, 会形成凹槽)
      const bulge = ((px - a.pos[0]) * an[0] + (py - a.pos[1]) * an[1] + (pz - a.pos[2]) * an[2]) / chord
      if (bulge < metrics.minBulge) metrics.minBulge = bulge
      const mix = (x, y) => x + (y - x) * s
      const vi = acc.vertex(
        px, py, pz,
        nx, ny, nz,
        mix(a.uv[0], c.uv[0]), mix(a.uv[1], c.uv[1]),
        mix(a.color[0], c.color[0]), mix(a.color[1], c.color[1]), mix(a.color[2], c.color[2]),
        mix(a.wind, c.wind), mix(a.phase, c.phase),
        mix(a.origin[0], c.origin[0]), mix(a.origin[1], c.origin[1]), mix(a.origin[2], c.origin[2]),
        mix(a.grow[0], c.grow[0]), mix(a.grow[1], c.grow[1]),
        s < 0.5 ? a.nodeId : c.nodeId,
      )
      loops[li].push(vi)
      // 倒角带的 UV 单独算 (见函数末尾的注释):
      //   v = rim 的 v + 沿子午线走过的真实米数 (父枝与子枝的 v 起点完全不同,
      //       线性插值会把两套原点混在一起, 近景就是一道被抹开的横带);
      //   u = rim 的 u, 只在最后一圈才过渡到子环的 u (那一圈基本埋在父枝实体里,
      //       把唯一的压缩藏在看不见的地方)。
      const vBlend = Math.max(0, Math.min(1, (t - 0.72) / 0.28))
      tPlan.push(facing ? t : -(t + 1))
      uvPlan.push({
        idx: vi,
        u: a.uv[0] + (c.uv[0] - a.uv[0]) * vBlend,
        v: a.uv[1] + Math.hypot(px - a.pos[0], py - a.pos[1], pz - a.pos[2]),
      })
    }
    // 最后一圈 → 根环的法线跳变也计入 (跨到子枝侧壁的那一段)
    const dotEnd = Math.min(1, Math.max(-1,
      pnx * c.normal[0] + pny * c.normal[1] + pnz * c.normal[2]))
    const jumpEnd = Math.acos(dotEnd) * 180 / Math.PI
    if (jumpEnd > metrics.maxJumpDeg) metrics.maxJumpDeg = jumpEnd
    if (facing && jumpEnd > (metrics.maxVisibleJumpDeg || 0)) metrics.maxVisibleJumpDeg = jumpEnd
    if (maxSag > (metrics.maxSag || 0)) metrics.maxSag = maxSag
    if (facing && maxSag < (metrics.minSag === undefined ? Infinity : metrics.minSag)) metrics.minSag = maxSag
  }
  // 把算好的 UV 写回 (acc.vertex 已按旧规则写过一次, 这里覆盖)。
  // 为什么必须重算: rim 的 uv[0]/uv[1] 是**父枝**的周长弧长 / 轴向弧长, 子环的是**子枝**
  // 自己从根部起算的弧长 —— 两套原点完全没有关系。直接按 t 线性插值, 倒角带上就等于把
  // "0.5 m 处" 混到 "0.05 m 处", 贴图在一圈里被压缩好几倍, 近景就是一圈抹开的横纹。
  for (const e of uvPlan) {
    acc.uv[e.idx * 2] = e.u
    acc.uv[e.idx * 2 + 1] = e.v
  }
  loops.tPlan = tPlan
  return loops
}

/**
 * 分叉邻域的**法线**松弛: 按位置合并重复顶点 + 沿网格边做加权平均。
 *
 * 为什么需要: 几何上倒角带与父枝是同一张面 (验证 boundary = 0), 但法线来自三处
 * 互不相干的算法 (父枝管子的径向法线 / 洞口边沿沿用父枝法线 / 带内按三角形重算)。
 * 三种法线在洞口那一圈撞在一起, 差值 10°~40°, 侧光下就是一道硬折线 —— 用户说的
 * "洞口沿上一道细缝/暗线"。折线不是缝, 是法线不连续。
 *
 * 做法只有两步, 都很便宜:
 *   ① 同一位置 (量化到 0.1 mm) 的顶点法线取平均 —— 主要是 UV 缝复制出来的那一圈;
 *   ② 在邻域内沿网格边做 2 轮 `n ← normalize(n + 0.5·mean(邻居 n))` —— 把 10°~40°
 *      的台阶摊到 3~4 个顶点上, 视觉上就是连续过渡。
 * 邻域用"以子枝基部为球心、4.6×子枝半径"的球界定, 用网格哈希分桶, 避免对所有分叉
 * 做全网格遍历 (183 枝 × 19 万顶点是 3500 万次距离运算, 单帧就该明显卡了)。
 *
 * @param {GeoAcc} acc 顶点累加器 (就地修改 acc.normal)
 * @param {Array<object>} ranges 分叉区间表 (每项含 child)
 * @param {Array<object>} branchList 分支表 (取 frames[0] 的位置与半径)
 * @returns {number} 参与松弛的顶点数 (0 = 没有分叉)
 */
/**
 * 把 UV 缝两侧两个副本的法线取球面中点写回 (2026-12 第六轮)。
 *
 * 为什么需要: 每圈第 0 列与第 Mf 列是同一位置的两个顶点 (只差 uv.x), 生成时法线是
 * 同一个解析径向向量, 完全一致。但 smoothJunctionNormals 是**按顶点下标**沿网格边
 * 做邻接松弛的 —— 两个副本各自连的是缝两侧不同的面, 两轮下来就分叉了: 实测 2392 组
 * 缝对里 1429 组差 >5°, 平均 29.4°, 最大 144.7°。渲染上每根枝条沿长度方向都会出现
 * 一条笔直的纵向折痕 (跨缝法线不连续是硬边, 几何本身没缝)。
 *
 * 用球面中点而不是算术平均: 夹角接近 180° 时算术平均会退化到接近零向量, slerp
 * 在两向量反向时会稳定退化为取其中一个 (见 slerpNormal 的 s < 1e-5 分支)。
 *
 * @param {GeoAcc} acc 顶点累加器 (就地改 normal)
 * @param {Array<[number, number]>} pairs 缝顶点对 [复制顶点, 原顶点]
 */
function syncSeamNormals(acc, pairs) {
  if (!pairs || !pairs.length) return
  const N = acc.normal
  let merged = 0
  for (let i = 0; i < pairs.length; i++) {
    const a = pairs[i][0]
    const b = pairs[i][1]
    const an = [N[a * 3], N[a * 3 + 1], N[a * 3 + 2]]
    const bn = [N[b * 3], N[b * 3 + 1], N[b * 3 + 2]]
    const dot = Math.max(-1, Math.min(1, an[0] * bn[0] + an[1] * bn[1] + an[2] * bn[2]))
    const ang = Math.acos(dot) * 180 / Math.PI
    if (ang < 0.05) continue
    const m = slerpNormal(an, bn, 0.5)
    N[a * 3] = m[0]
    N[a * 3 + 1] = m[1]
    N[a * 3 + 2] = m[2]
    N[b * 3] = m[0]
    N[b * 3 + 1] = m[1]
    N[b * 3 + 2] = m[2]
    merged++
  }
  return merged
}

function smoothJunctionNormals(acc, ranges, branchList) {
  if (!ranges || !ranges.length || !branchList) return 0
  const P = acc.position
  const N = acc.normal
  const I = acc.index
  const nv = acc.vertexCount
  // ① 收集球心与半径
  const cells = []
  for (const rg of ranges) {
    const b = branchList[rg.child]
    const f = b && b.frames && b.frames[0]
    if (!f) continue
    const r = Math.max(0.05, (f.radius || 0.1) * 4.6)
    cells.push({ x: f.pos.x, y: f.pos.y, z: f.pos.z, r2: r * r, r })
  }
  if (!cells.length) return 0
  // ② 网格哈希: 桶边长取最大半径, 每个球最多落进 2×2×2 个桶
  const gs = cells.reduce((m, c) => Math.max(m, c.r), 0.1)
  const buckets = new Map()
  const keyOf = (ix, iy, iz) => `${ix},${iy},${iz}`
  for (const c of cells) {
    const x0 = Math.floor((c.x - c.r) / gs), x1 = Math.floor((c.x + c.r) / gs)
    const y0 = Math.floor((c.y - c.r) / gs), y1 = Math.floor((c.y + c.r) / gs)
    const z0 = Math.floor((c.z - c.r) / gs), z1 = Math.floor((c.z + c.r) / gs)
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        for (let iz = z0; iz <= z1; iz++) {
          const k = keyOf(ix, iy, iz)
          let arr = buckets.get(k)
          if (!arr) buckets.set(k, (arr = []))
          arr.push(c)
        }
      }
    }
  }
  const inside = (v) => {
    const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2]
    const arr = buckets.get(keyOf(Math.floor(x / gs), Math.floor(y / gs), Math.floor(z / gs)))
    if (!arr) return false
    for (const c of arr) {
      const dx = x - c.x, dy = y - c.y, dz = z - c.z
      if (dx * dx + dy * dy + dz * dz <= c.r2) return true
    }
    return false
  }
  const mark = new Uint8Array(nv)
  let count = 0
  for (let v = 0; v < nv; v++) if (inside(v)) { mark[v] = 1; count++ }
  if (!count) return 0
  // ③ 同位置合并 (0.1 mm 量化): UV 缝处复制的顶点取平均, 否则缝两侧光照仍然不同
  {
    const grid = new Map()
    for (let v = 0; v < nv; v++) {
      if (!mark[v]) continue
      const k = `${Math.round(P[v * 3] * 1e4)},${Math.round(P[v * 3 + 1] * 1e4)},${Math.round(P[v * 3 + 2] * 1e4)}`
      let a = grid.get(k)
      if (!a) grid.set(k, (a = []))
      a.push(v)
    }
    for (const a of grid.values()) {
      if (a.length < 2) continue
      let sx = 0, sy = 0, sz = 0
      for (const v of a) { sx += N[v * 3]; sy += N[v * 3 + 1]; sz += N[v * 3 + 2] }
      const l = Math.hypot(sx, sy, sz)
      if (l < 1e-9) continue
      sx /= l; sy /= l; sz /= l
      for (const v of a) { N[v * 3] = sx; N[v * 3 + 1] = sy; N[v * 3 + 2] = sz }
    }
  }
  // ④ 邻接表 (只保留两端都在邻域内的边, 避免把松弛扩散到整根树干)
  const nbr = new Map()
  const addEdge = (a, b) => {
    let la = nbr.get(a)
    if (!la) nbr.set(a, (la = []))
    la.push(b)
    let lb = nbr.get(b)
    if (!lb) nbr.set(b, (lb = []))
    lb.push(a)
  }
  for (let k = 0; k < I.length; k += 3) {
    const a = I[k], b = I[k + 1], c = I[k + 2]
    if (!mark[a] && !mark[b] && !mark[c]) continue
    if (mark[a] && mark[b]) addEdge(a, b)
    if (mark[b] && mark[c]) addEdge(b, c)
    if (mark[c] && mark[a]) addEdge(c, a)
  }
  // ⑤ 两轮加权平均 (λ=0.5): 一轮就能把台阶摊开, 两轮足够且不会把带子的圆角抹平
  const tmp = new Float32Array(N.length)
  for (let it = 0; it < 2; it++) {
    tmp.set(N)
    for (const [v, list] of nbr) {
      let sx = N[v * 3], sy = N[v * 3 + 1], sz = N[v * 3 + 2]
      for (const u of list) { sx += tmp[u * 3] * 0.5; sy += tmp[u * 3 + 1] * 0.5; sz += tmp[u * 3 + 2] * 0.5 }
      const l = Math.hypot(sx, sy, sz)
      if (l < 1e-9) continue
      N[v * 3] = sx / l; N[v * 3 + 1] = sy / l; N[v * 3 + 2] = sz / l
    }
  }
  return count
}

/**
 * 闭合环的质心 (位置平均值)。倒角配对的方位角基准点: rim 与子环各自算,
 * 两者在空间上几乎重合 (子环在洞口正上方), 所以"同方位"配对是良定义的。
 *
 * @param {GeoAcc} acc 顶点累加器
 * @param {Array<number>} loop 闭合环顶点下标
 * @returns {THREE.Vector3} 质心 (环为空时返回原点)
 */
function loopCentroid(acc, loop) {
  const v = new THREE.Vector3()
  if (!loop.length) return v
  for (const i of loop) v.x += acc.position[i * 3], v.y += acc.position[i * 3 + 1], v.z += acc.position[i * 3 + 2]
  return v.multiplyScalar(1 / loop.length)
}

/**
 * 闭合环的平均法线 (顶点法线求和后归一化), 用作方位角参考平面的法线。
 * 退化 (总长为 0) 时返回 +Y, 保证 anyPerp 仍能得到一个有效正交基。
 *
 * @param {GeoAcc} acc 顶点累加器
 * @param {Array<number>} loop 闭合环顶点下标
 * @returns {THREE.Vector3} 单位平均法线
 */
function loopAverageNormal(acc, loop) {
  const v = new THREE.Vector3()
  for (const i of loop) v.x += acc.normal[i * 3], v.y += acc.normal[i * 3 + 1], v.z += acc.normal[i * 3 + 2]
  if (v.lengthSq() < 1e-12) v.set(0, 1, 0)
  return v.normalize()
}

/**
 * 环上每个顶点相对质心的方位角 (在 e1/e2 平面内), 并**展开成单调递增**序列。
 *
 * 展开: 环是闭合的, atan2 在 ±π 处会跳变; 逐点补 2π 让表单调递增,
 * 后面的 angleToParam 才能用二分查找。单调方向跟随该环自身的顶点走向 (CW 或 CCW 都行),
 * 配对时两边各自用自己的走向即可 —— 只要参数是"同一方位"。
 *
 * @param {GeoAcc} acc 顶点累加器
 * @param {Array<number>} loop 闭合环顶点下标
 * @param {THREE.Vector3} center 质心
 * @param {THREE.Vector3} e1 角度 0 方向 (单位)
 * @param {THREE.Vector3} e2 角度 90° 方向 (单位)
 * @returns {Array<number>} 单调递增的方位角表 (长度 = 环顶点数)
 */
function loopAngles2D(acc, loop, center, e1, e2) {
  const out = []
  for (const i of loop) {
    const dx = acc.position[i * 3] - center.x
    const dy = acc.position[i * 3 + 1] - center.y
    const dz = acc.position[i * 3 + 2] - center.z
    out.push(Math.atan2(dx * e2.x + dy * e2.y + dz * e2.z, dx * e1.x + dy * e1.y + dz * e1.z))
  }
  for (let k = 1; k < out.length; k++) {
    while (out[k] < out[k - 1] - 1e-12) out[k] += TAU
  }
  return out
}

/**
 * 方位角 -> 环上的归一化参数 u (0..1)。表由 loopAngles2D 给出 (单调递增)。
 *
 * 环闭合: 表尾与表头相差 2π, 所以把目标角折进 [table[0], table[0]+2π) 后二分,
 * 落在最后一段时把区间端点当作 table[0]+2π。
 *
 * @param {Array<number>} table 单调递增的方位角表
 * @param {number} ang 目标方位角 (弧度)
 * @returns {number|null} 归一化参数; 表太短 (<3 点) 时返回 null (调用方退回避处理)
 */
function angleToParam(table, ang) {
  const n = table.length
  if (n < 3) return null
  const first = table[0]
  let a = ang
  while (a < first) a += TAU
  while (a >= first + TAU) a -= TAU
  let lo = 0
  let hi = n - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (table[mid] <= a) lo = mid
    else hi = mid
  }
  const a0 = table[lo]
  const a1 = lo + 1 < n ? table[lo + 1] : first + TAU
  const f = a1 - a0 < 1e-9 ? 0 : Math.min(1, Math.max(0, (a - a0) / (a1 - a0)))
  return (lo + f) / n
}

/**
 * 两个单位法线之间的球面插值 (slerp)。
 *
 * 为什么不用 nlerp: 两端接近反向时线性插值会经过零向量, 归一化后方向完全乱跳
 * (实测单步 126°), 三角带的着色会炸开。反向 (夹角 ≈ 180°) 时测地线不唯一,
 * 这里直接取较近的一端, 保证结果始终是有效单位向量而不是垃圾方向。
 *
 * @param {number[]|Float32Array} a 单位法线 (长度 3)
 * @param {number[]} b 单位法线 (长度 3)
 * @param {number} t 0..1
 * @returns {number[]} 单位法线
 */
function slerpNormal(a, b, t) {
  const d = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))
  const ang = Math.acos(d)
  const s = Math.sin(ang)
  if (s < 1e-5) {
    if (d > 0) return [a[0], a[1], a[2]]
    return t < 0.5 ? [a[0], a[1], a[2]] : [b[0], b[1], b[2]]
  }
  const w1 = Math.sin((1 - t) * ang) / s
  const w2 = Math.sin(t * ang) / s
  let x = a[0] * w1 + b[0] * w2
  let y = a[1] * w1 + b[1] * w2
  let z = a[2] * w1 + b[2] * w2
  const l = Math.hypot(x, y, z) || 1
  return [x / l, y / l, z / l]
}

/**
 * 把两个闭合环缝成一条三角带 (zipper stitching), 返回生成的三角形数。
 *
 * 核心思想: 不按顶点下标配对, 而按**归一化累积弧长**推进。每一步比较两侧"走到下一个
 * 顶点所需的弧长进度", 谁更小就先走谁, 于是两条顶点数不同的环也能均匀缝合,
 * 且长三角形最少 (按距离比按下标缝合能减少约一半的狭长面)。
 *
 * 绕序: A 环正向、B 环反向出现在三角形里 —— 因为洞口边界环 (rim) 是从"被删三角面"
 * 反推出来的走向, 而子环按自身自然顺序, 两者相对方向相反才能让桥接面法线朝外。
 *
 * @param {GeoAcc} acc 顶点累加器
 * @param {Array<number>} A 环 A 的顶点下标 (闭合)
 * @param {Array<number>} B 环 B 的顶点下标 (闭合)
 * @param {(u:number, v:number)=>number} scaleLoop 距离函数 (给两个顶点下标, 返回距离权重;
 *        内部按该函数算弧长比例, 所以传入 distanceBetween 即可按真实空间距离缝合)
 * @returns {number} 三角形数 (A、B 任一少于 2 个顶点时返回 0, 不做缝合)
 */
/**
 * 按**序号比例**缝合两个闭合环 (倒角带专用)。
 *
 * 为什么不用 stitchLoops (弧长 zipper, 2026-12 改): 倒角带的每一圈都是按**同一条子午线
 * 顺序**建出来的 (rim 采样 -> 每条子午线一个点), 所以两圈的点本来就是一一对应的,
 * 序号即对应关系。弧长 zipper 会把"走了环长的百分之几"当成公共进度轴, 而洞口是长条矩形、
 * 子环是椭圆, 两者的弧长分布完全不同: 洞口两端那条长边占的弧长份额很大, zipper 在那一侧
 * 几乎不推进, 于是吐出跨越大半条带的长针三角形 (实测最长边 0.98 m、面积 3e-5) ——
 * 侧光下就是分叉上那两道细亮的"发丝"。按序号比例配对没有这个问题: 对应关系来自构造,
 * 不是猜出来的。
 */
function stitchLoopsIndexed(acc, A, B) {
  const nA = A.length
  const nB = B.length
  if (nA < 2 || nB < 2) return 0
  let i = 0
  let j = 0
  let tris = 0
  while (i < nA || j < nB) {
    const pa = (i + 1) / nA
    const pb = (j + 1) / nB
    if (i < nA && (j >= nB || pa <= pb + 1e-9)) {
      acc.tri(A[i % nA], A[(i + 1) % nA], B[j % nB])
      i++
    } else {
      acc.tri(A[i % nA], B[(j + 1) % nB], B[j % nB])
      j++
    }
    tris++
  }
  return tris
}

function stitchLoops(acc, A, B, scaleLoop) {
  const nA = A.length
  const nB = B.length
  if (nA < 2 || nB < 2) return 0
  const tA = closedParams(A, scaleLoop)
  const tB = closedParams(B, scaleLoop)
  let i = 0
  let j = 0
  let tris = 0
  while (i < nA || j < nB) {
    const pa = i < nA ? tA[i + 1] : Infinity
    const pb = j < nB ? tB[j + 1] : Infinity
    if (i < nA && (j >= nB || pa <= pb + 1e-9)) {
      acc.tri(A[i % nA], A[(i + 1) % nA], B[j % nB])
      i++
    } else {
      acc.tri(A[i % nA], B[(j + 1) % nB], B[j % nB])
      j++
    }
    tris++
  }
  return tris
}

/**
 * 计算闭合环的归一化累积弧长参数表 (长度 n+1, out[0]=0, out[n]=1)。
 *
 * 这是 zipper 缝合的"公共进度轴": 两侧环各自把自己的弧长映射到 0..1,
 * 于是"走到 40%"在两边对应同一段相对位置。
 *
 * 退化处理: 若总弧长 < 1e-9 (环退化成一点, 例如子枝半径被 clamp 到极小),
 * 直接退回等分参数 k/n —— 既不除零, 也保证下面的 while 循环能推进完。
 *
 * @param {Array<number>} loop 环的顶点下标数组 (闭合, 首尾不重复)
 * @param {(u:number, v:number)=>number} scaleLoop 距离函数 (可为 null, 那时每段权重取 1)
 * @returns {Array<number>} 归一化累积参数, 长度 n+1
 */
function closedParams(loop, scaleLoop) {
  const n = loop.length
  const out = new Array(n + 1)
  out[0] = 0
  let total = 0
  const dist = (u, v) => (scaleLoop ? scaleLoop(u, v) : 1)
  const cum = [0]
  for (let k = 0; k < n; k++) {
    total += dist(loop[k], loop[(k + 1) % n])
    cum.push(total)
  }
  if (total < 1e-9) {
    for (let k = 0; k <= n; k++) out[k] = k / n
    return out
  }
  for (let k = 0; k <= n; k++) out[k] = cum[k] / total
  return out
}

/**
 * 子分支在父分支骨架上的贴合参数 t (0..1, 按节点序号线性)。
 *
 * 把 finalizeBarkSkeleton 存下的 (段序号 segment + 段内参数 t) 换算成沿整条父枝的
 * 归一化位置: (segment + t) / (节点数 - 1)。注意分母是**骨架帧**的段数而不是蒙皮帧:
 * t 是纯相对量, 蒙皮帧只是在同一段曲线上多插了几个采样点, 相对位置含义不变。
 *
 * @param {object} child 子分支 (读 child.attach)
 * @param {object} parent 父分支 (读 frames.length)
 * @returns {number} 沿父枝的归一化位置 0..1 (无 attach 时回 0)
 */
function childAttachT(child, parent) {
  const a = child.attach
  const n = parent.frames.length
  if (!a || n < 2) return 0
  const seg = Math.max(0, Math.min(n - 2, a.segment))
  return clamp01((seg + clamp01(a.t)) / (n - 1))
}

/**
 * 在骨架帧序列的 t 处插值出一帧 (位置/方向/半径/roll 线性插值)。
 *
 * 只在 buildSkinFrames 往父枝里插"加密环"时被调用: 加密位置几乎不会正好落在原骨架
 * 节点上, 所以必须临时造一个帧。方向先 lerp 再 normalize (线性插值会缩短长度);
 * 位置用 Vector3.lerp; 半径/roll/profileRoll 直接线性插值。返回值是**新对象**,
 * 不与 frames 里的帧共享引用, 调用方可安全修改。
 *
 * @param {Array<object>} frames 骨架帧序列 (至少 1 帧)
 * @param {number} t 归一化位置 0..1
 * @returns {object} 新帧 { pos, dir, radius, t, roll, profileRoll }
 */
function sampleSkinFrame(frames, t) {
  const n = frames.length
  if (n === 1) return { ...frames[0], t }
  const x = clamp01(t) * (n - 1)
  const i = Math.min(n - 2, Math.floor(x))
  const f = x - i
  const a = frames[i]
  const b = frames[i + 1]
  return {
    pos: a.pos.clone().lerp(b.pos, f),
    dir: a.dir.clone().lerp(b.dir, f).normalize(),
    radius: a.radius + (b.radius - a.radius) * f,
    t,
    roll: (a.roll || 0) + ((b.roll || 0) - (a.roll || 0)) * f,
    profileRoll: (a.profileRoll || 0) + ((b.profileRoll || 0) - (a.profileRoll || 0)) * f,
  }
}

/**
 * 找出归一化位置 t 落在哪一条环带 (返回环带序号 i, 满足 t <= frames[i+1].t)。
 *
 * 环带序号同时是"窗口切在哪两圈环之间"的编号, 所以子枝贴合点 -> 环带 -> 窗口是
 * 一条链。t = 1 (贴到最末端) 时没有下一条带, 返回最后一条, 避免越界。
 *
 * @param {Array<{t:number}>} frames 帧序列 (t 递增)
 * @param {number} t 归一化位置 0..1
 * @returns {number} 环带下标 0..frames.length-2
 */
function findBandAt(frames, t) {
  for (let i = 0; i < frames.length - 1; i++) {
    if (t <= frames[i + 1].t + 1e-9) return i
  }
  return Math.max(0, frames.length - 2)
}

/**
 * 蒙皮用骨架帧: 在每条子分支的贴合高度处, 往父分支里插入两圈截面环
 * (t_attach ± 1.15×洞口半高)。这样分叉窗口的高度约等于交线椭圆的轴向跨度,
 * 桥接环紧贴树枝基部, 不会因为父枝环带过高被拉成大片斜鳍 (视觉上像树枝被拉偏)。
 * 只影响蒙皮取样, 不改骨架图本身。
 *
 * 三个细节决定"分叉看起来正不正常":
 *   ① 加密位置用**弧长**折成 t: epsT = 1.15·halfA / 父枝总弧长。halfA 来自 filletGeom
 *      (交线椭圆沿父枝轴向的半宽, 已含圆角与 1/cosβ 拉长), 不再固定 1.15×子枝半径;
 *      用弧长而不是节点序号, 保证粗细不同的父枝上窗口物理高度一致。
 *   ② 带内的原骨架帧必须删掉: 否则 attach 的 t 可能落在加密带的一侧, 窗口整体偏向
 *      树枝根部的上方/下方, 桥接就会被拉出一大片斜三角。
 *   ③ 加密带太薄 (hi-lo < 0.0015) 时强行撑到 0.0015: 否则可能落在两条环之间连
 *      一条环带都没有, 窗口无处可切。
 *
 * 返回的帧序列只用于蒙皮 (bases/rings/窗口规划都基于它), 骨架图与 stats 里的节点数
 * 仍按原始 frames 统计, 所以"蒙皮帧数 > 骨架节点数"是正常的。
 *
 * @param {object} branch 骨架分支 (读 frames / children / parent)
 * @param {Array<object>} branchList 全部分支 (用 childAttachT/childBaseRadius 查子枝)
 * @returns {Array<object>} 加密后的帧序列 (按 t 升序; 未涉及分叉的分支原样返回)
 */
function buildSkinFrames(branch, branchList, opts = {}) {
  const frames = branch.frames
  const n = frames.length
  if (!branch.children || !branch.children.length || n < 2) return frames
  let total = 0
  for (let i = 1; i < n; i++) total += frames[i].pos.distanceTo(frames[i - 1].pos)
  if (total < 1e-6) return frames
  const isChildOfSomething = branch.parent !== null && branch.parent !== undefined
  const cuts = []
  // 加密带内部的行 (只用于插环, 不参与 cuts 的成对语义: 成对的 lo/hi 才是'带')
  const innerTs = []
  for (const childIdx of branch.children) {
    const child = branchList[childIdx]
    if (!child) continue
    const t = childAttachT(child, branch)
    const tAttach = t
    // 洞口半高 = 交线椭圆沿父枝轴向的半宽 (含圆角), 见 filletGeom。
    // 早期版本固定用 1.15×子枝半径, 粗斜枝上洞口比真实交线短, 领口被挤成褶子。
    const parentFrame = sampleSkinFrame(branch.frames, t)
    const n = child.frames[0].pos.clone().sub(parentFrame.pos)
    n.addScaledVector(parentFrame.dir, -n.dot(parentFrame.dir))
    if (n.lengthSq() < 1e-12) n.copy(child.frames[0].dir)
    n.normalize()
    const g = filletGeom(child, parentFrame, n)
    // 把物理半宽折成 t 方向的长度; 0.0015 是 t 上的最小可分辨量,
    // 防止总弧长很大时 epsT 小到浮点无法与相邻帧区分。0.3 上限避免单根枝把父枝环
    // 全部加密 (斜插的细枝上 halfA 会随 1/cosβ 变大)。
    // 洞口半高 (物理长度): 交线椭圆沿父枝轴向的半宽, 但**上限按子枝半径收**。
    // 为什么 (2026-12, 修"斜插细枝衔接处那一团皱面"): 细枝以 40°~60° 斜插时,
    // 交线椭圆被拉得很长 (实测 r=0.168 的枝开出 0.76m 高的洞 = 4.5×半径),
    // 洞是"长条矩形", 子环是个小圆 —— 从长条矩形缝到小圆, 倒角带必然折叠,
    // 折出来的就是那团皱面。视觉上真实的细枝只有一段短领口, 交线长出来的部分
    // 本来就该埋在父枝实体里。所以这里把洞口半高压到 2.5×子枝半径 (约 1.1 倍直径),
    // 多出来的交线交给倒角面自身去贴 —— 宁可有一道浅棱, 也不要折叠。
    const rChild0 = child.frames[0].radius
    const halfPhys = Math.max(1.2 * rChild0, Math.min(g.halfA * 1.15, (opts.widen ? 3.0 : 2.2) * rChild0))
    const epsT = Math.min(0.3, Math.max(0.0015, halfPhys / total))
    // 有父枝的分支, 基部 t=0 附近已经被"基部桥接"占用, 加密带整体向内让一点 (0.002),
    // 避免与父枝给它开的窗口抢同一圈环。
    const loFloor = isChildOfSomething ? 0.002 : 0
    // 洞口必须**以贴合点为中心**: 父枝够长时就是 ±epsT; 贴近父枝两端时按可用长度
    // 对称收缩 (而不是只夹住一端)。只夹一端会把窗口整体推到贴合点一侧, 窗口中心与
    // 子枝轴线错开, 桥接面被拉成斜鳍 —— selftest 的"分叉窗口轴向对中"就是查这个。
    const half = Math.min(epsT, Math.max(0.00075, Math.min(t - loFloor, 0.998 - t)))
    let lo = Math.max(loFloor, t - half)
    let hi = Math.min(0.998, t + half)
    if (hi - lo < 0.0015) hi = Math.min(0.998, lo + 0.0015)
    cuts.push(lo, hi)
    // ---- 加密带内部再分小行 (2026-12, 修"分叉处一大片下沉/板状") ----
    // 之前加密带里**只有 lo 和 hi 两圈**: 洞口高度 = 整个加密带 = 2×halfPhys ≈ 4.4×子枝半径
    // (实测 rChild=0.30 的枝开出 1.4 m 高的竖长条洞, 而它自己是 0.6 m 的圆)。倒角带要把
    // 这条 1.4 m×0.5 m 的长条缝到 0.3 m 半径的圆上, 于是从洞口望进去必然是一只大碗,
    // 推平又是搁板 —— 这不是倒角形状的问题, 是洞口本身大得不像话。
    // 在 (lo, hi) 里再插几圈, 让**真正被切掉的那一行的行高 ≈ 子枝直径**, 洞口才和子枝
    // 截面是同一个量级; 多出来的那些行照常铺面, 变成父枝自己的连续曲面 (不会再被切)。
    //
    // 分法是**以贴合点 t 为中心对称**并且让 t 正好落在某一行的正中间 (行数取偶数、
    // 环落在 t ± (k+0.5)·step)。为什么不按 lo..hi 等分: 等分后 t 只会落在某一行的
    // 一侧, 窗口中心就偏离子枝轴线最多半行 (≈0.55×半径), 桥接面被拉成斜鳍 ——
    // selftest 的"分叉窗口轴向对中"就是查这个。
    {
      const physHalf = 0.5 * (hi - lo) * total
      const step = Math.max(1e-4, 1.1 * rChild0)
      const rows = Math.min(opts.widen ? 25 : 11, 2 * Math.max(1, Math.ceil(physHalf / step)) + 1)
      const realStep = (hi - lo) / rows
      for (let i = 1; i < rows; i++) {
        const tIn = tAttach + (i - rows / 2) * realStep
        if (tIn > 1e-5 && tIn < 1 - 1e-5) innerTs.push(tIn)
      }
      // 并集模式的加密带比一般的宽 (肩部隆起要铺到 ±3r), 如果带边和带内行距一刀切,
      // 带边缘就会出现一圈"密度跳变"的横棱 —— 带内 0.35r、带外 0.3~0.5 m, 差一个量级。
      // 这里在带外再按几何级数补几行 (1.6×, 1.6²× …), 让密度平滑地退回骨架原密度。
      // 试过在加密带外侧按几何级数补几行, 让密度平滑退回原环距: 近景肉眼看不出差别,
  // 却让随机重树的面数超预算 (+25%), 已撤掉。
    }
  }
  // ---- 树干基部 (板根 / 外扩) 的竖向加密: 试过, 撤掉 ----
  // 设想是"外扩区只有 3~5 圈, 翼板的竖轮廓被压成平直三棱板"; 实测在基部补 8 圈后
  // 与不补几乎逐像素相同 (.shots/up30-nodense.png vs .shots/uq30-dense.png, 裁图
  // .shots/ur-base-ab2.png) —— 翼板的"尖"来自 radiusModifier 的 cos^2.5 窄瓣本身,
  // 不是竖向采样不够。留着只会白发三角, 所以整段删掉。
  if (!cuts.length && !innerTs.length) return frames
  const ts = []
  for (let i = 0; i < n; i++) {
    const t = frames[i].t
    // 分叉局部加密带内不要再被原有骨架帧切断: 否则 attach t 会落在带的一侧,
    // 窗口整体偏向树枝根部的上方/下方, 桥接就会拉出一大片斜三角。
    let insideCut = false
    for (let c = 0; c < cuts.length; c += 2) {
      if (t > cuts[c] + 1e-5 && t < cuts[c + 1] - 1e-5) { insideCut = true; break }
    }
    if (!insideCut) ts.push(t)
  }
  for (const t of cuts.concat(innerTs)) {
    // 端点附近不插环: t≈0 或 t≈1 处只有一圈环, 围不出"上下两圈"的窗口带。
    if (t <= 1e-5 || t >= 1 - 1e-5) continue
    // 与已有帧重合的也不插 (1e-4 容差): 两条几乎重合的环会形成零宽度环带,
    // 窗口在那儿算出的 K 会变成 0, 后续除零/空三角。
    let dup = false
    for (const e of ts) {
      if (Math.abs(e - t) < 1e-4) { dup = true; break }
    }
    if (!dup) ts.push(t)
  }
  ts.sort((a, b) => a - b)
  const out = []
  for (const t of ts) {
    // t 与某个原始骨架帧完全重合 (1e-9) 时直接复用原帧对象: 省一次插值,
    // 也保证该处的位置/方向与骨架严格一致 (不然插值会引入极小抖动)。
    let exact = null
    for (let i = 0; i < n; i++) {
      if (Math.abs(frames[i].t - t) < 1e-9) { exact = frames[i]; break }
    }
    out.push(exact || sampleSkinFrame(frames, t))
  }
  return out
}

/**
 * 生成整张树皮蒙皮。
 *
 * 六个阶段 (与代码里 ①~⑥ 的分节横幅一一对应):
 *   ① 把"子分支贴到父分支哪一段"换算成蒙皮帧上的环带 + 方位角 (attachOf);
 *   ② 为每条分支规划周向分段数 M 与每个子枝的切孔窗口 (planBranchWindows);
 *   ③ 按蒙皮帧生成全部截面环, 每圈 M+1 个顶点 (最后一个为 UV 接缝复制顶点);
 *   ④ 沿环带铺侧壁三角面, 遇到窗口格就跳过 (洞口由 ⑤ 补上);
 *   ⑤ 每个窗口: 取 rim -> 插 3 圈倒角 (圆弧剖面 + 法线球面插值) -> 四段 zipper 接到子枝 root ring;
 *   ⑥ 端盖: 只有"无父枝"的树干/主根封底, 所有分支的末梢封顶。
 *
 * 分叉倒角 (2026-12) 与肩部权重的关系: 子枝根环先沿自身轴抬出父枝表面 (baseLift),
 * 再用 rim -> 3 圈倒角 -> 根环的圆弧剖面接上, 两端分别与父枝表面、子枝侧壁相切。
 * 因此第 0 圈默认 shoulder0 = 1 (截面垂直于子枝轴), 不再借"掰向父枝切平面"来假装贴合;
 * 肩部权重仍保留, 只是默认不再启用 (老观感可显式传 shoulder0=0.7)。
 *
 * @param {object} skeleton finalizeBarkSkeleton 之后的骨架 (含 branches/nodes/edges)
 * @param {{barkDetail?:number, validate?:boolean, shoulder0?:number, shoulder1?:number,
 *          debug?:boolean}} [opts]
 *   barkDetail: 周向分段倍率 (LOD), 最终 M 仍被 clamp 在 [3,48] 或按窗口容量抬高
 *   validate  : 默认 true, 结束时跑 meshTopology.validateSkin (拓扑 + 覆盖 + 体积)
 *   shoulder0 / shoulder1: 第 0/1 圈"自身方向"的权重 (0..1), 见上
 *   debug     : true 时返回 plan/attachOf/skinFrames 供调试面板查看
 * @returns {{geometry: THREE.BufferGeometry, stats: object, validation: object|null,
 *            rings: Array<Array<number>>, ringM: Array<number>, debug: object|null}}
 *   rings[branchIndex] = 该分支每圈第一个顶点的全局下标; ringM[branchIndex] = 周向面数。
 */
export function buildBarkSkin(skeleton, opts = {}) {
  const barkDetail = opts.barkDetail === undefined ? 1 : opts.barkDetail
  // 肩部权重: 0 = 完全贴父枝表面法线, 1 = 完全回到子枝自身方向。
  // 有倒角时根环已经抬离表面, 默认 1 (不掰), 让根环严格垂直于子枝轴; 调低只用于老观感。
  const shoulder0 = opts.shoulder0 === undefined ? 1 : clamp01(opts.shoulder0)
  const shoulder1 = opts.shoulder1 === undefined ? 1.0 : clamp01(opts.shoulder1)
  const branchList = skeleton.branches
  const unionModeEarly = opts.union === true || ENV.FT_UNION === '1'
  // 蒙皮帧 = 骨架帧 + 子分支贴合处的局部加密环 (让分叉切口高度≈子枝直径)
  // 注意 slice(): 并集模式要在前面 unshift "埋根环"、改写头几圈的半径/位置,
  // 若直接改 buildSkinFrames 返回的数组, 当它原样返回 b.frames 时就会污染骨架本身
  // (同一次构建里再建一遍蒙皮, 环序会重复叠加)。数组复制一层即可, 帧对象都是替换而不是就地改。
  const skinFrames = branchList.map((b) => buildSkinFrames(b, branchList, { widen: unionModeEarly }).slice())
  // ---- 实心并集模式的"埋根" (见 ② 里的说明) ----
  // 不开洞就没有桥接, 子枝的根部环就成了**敞口**; 敞口正好贴在父枝表面上时会看进去。
  // 这里在子枝前面补一圈"插进父枝内部"的环 (沿自身轴反向退 2.4 倍半径, 半径相同),
  // 把它埋进父枝实体里 —— 敞口在实体内部, 不透明材质下完全看不见。
  if (unionModeEarly) {
    for (const b of branchList) {
      if (b.parent === null || b.parent === undefined) continue
      const fs = skinFrames[b.index]
      if (!fs || !fs.length) continue
      const f0 = fs[0]
      const rc0 = Math.max(1e-4, f0.radius)
      const plug = {
        pos: f0.pos.clone().addScaledVector(f0.dir, -rc0 * 2.4),
        dir: f0.dir.clone(),
        radius: rc0 * 1.0,
        t: f0.t,
        roll: f0.roll,
        profileRoll: f0.profileRoll,
      }
      fs.unshift(plug)
      // 第 0 圈整体往里挪一点 (不是放大): 让它的整个圆周都落进父枝实体,
      // 露出来的只有"从父枝表面钻出来"的那一段, 不再有一圈圆鼓鼓的"指头肚".
      fs[1] = { ...fs[1], pos: fs[1].pos.clone().addScaledVector(fs[1].dir, -rc0 * 0.7) }
      // 根部细分: 骨架帧在枝根附近可能只有 1~2 圈 (间距 0.3~0.5 m), 于是"从父枝里
      // 钻出来"这一小段只有一条又长又斜的锥面, 看上去就是个圆鼓鼓的指头肚。
      // 把第 1→2 圈之间加密, 让这段过渡有足够的行数去弯。
      if (fs.length >= 3) {
        const a = fs[1]
        const b = fs[2]
        const seg = a.pos.distanceTo(b.pos)
        const nSub = Math.max(1, Math.min(8, Math.ceil(seg / (rc0 * 0.35))))
        const mids = []
        for (let k = 1; k < nSub; k++) {
          const u = k / nSub
          mids.push({
            pos: a.pos.clone().lerp(b.pos, u),
            dir: a.dir.clone().lerp(b.dir, u).normalize(),
            radius: a.radius + (b.radius - a.radius) * u,
            t: a.t + (b.t - a.t) * u,
            roll: a.roll === undefined ? a.roll : a.roll + ((b.roll === undefined ? a.roll : b.roll) - a.roll) * u,
            profileRoll: a.profileRoll,
          })
        }
        if (mids.length) fs.splice(2, 0, ...mids)
      }
      // 根部外扩 (flare) 试过 1.85 倍与 1.32 倍两档, 都会让枝根变成"鼓槌", 视觉上更像
      // 插上去的; 真正的凹圆角不是靠加粗子枝得到的。撤掉, 只保留细分 + 埋根。
    }
  }
  const bases = skinFrames.map((frames) => buildRingBases(frames))

  /* ---------- 1. 骨架子分支 -> 父骨架边的贴合信息 (段 / 方位角) ---------- */
  // 这里产出的 attachOf 是后面两件事的唯一依据:
  //   窗口开在父枝的哪条环带 (band)、第几列 (azimuth 换算成列号)、开多大 (childRadius)。
  // 注意所有计算都在**蒙皮帧** (skinFrames) 上做, 因为窗口切的是蒙皮环, 不是骨架帧。
  const attachOf = new Map()
  for (const branch of branchList) {
    if (branch.parent === null || branch.parent === undefined) continue
    const parent = branchList[branch.parent]
    const parentFrames = skinFrames[parent.index]
    const tGlobal = childAttachT(branch, parent)
    const band = findBandAt(parentFrames, tGlobal)
    const frame = parentFrames[band]
    const basis = bases[parent.index][band]
    // 方位角: 树枝用"生长方向的径向分量"(细枝更稳); 树根用起点位置
    // (根基是按世界水平方向放在 flare 表面上的, 与倾斜主干的径向分量可能不一致)。
    const dir0 = branch.frames[0].dir
    const vDir = dir0.clone().addScaledVector(frame.dir, -dir0.dot(frame.dir))
    let az = 0
    if (branch.type !== 'root' && vDir.lengthSq() > 1e-12) {
      az = Math.atan2(vDir.dot(basis.up), vDir.dot(basis.side))
    } else {
      const v = branch.frames[0].pos.clone().sub(frame.pos)
      v.addScaledVector(frame.dir, -v.dot(frame.dir))
      az = v.lengthSq() < 1e-12 ? 0 : Math.atan2(v.dot(basis.up), v.dot(basis.side))
    }
    const azNorm = az < 0 ? az + TAU : az
    // atan2(v·up, v·side) 的含义: 把"切平面内的径向方向"换算成相对环坐标系的极角,
    // 0 = 环的第 0 列 (side 方向), 逆时针增大。于是窗口列号 = azNorm/2π · M 可直接算出,
    // 与生成顶点时用的 angle = (j/M)·2π 完全同一套角度基准 —— 两侧必须共用 basis
    // (见 buildRingBases 的说明), 否则窗口会开偏。
    // 父枝在该方位的表面法线: 用于分叉圆角 (根环抬升方位 / 倒角起点的切平面)
    const surfaceNormal = basis.side.clone().multiplyScalar(Math.cos(az)).addScaledVector(basis.up, Math.sin(az)).normalize()
    // 分叉圆角几何: 洞口尺寸 (halfC/halfA) 与根环抬升量 (baseLift)。
    // 这里用贴合环自己的帧 (而不是骨架帧) 计算, 因为窗口切的是蒙皮环;
    // 与 buildSkinFrames 里的粗算同源同公式, 只是帧更精确 (加密后的帧)。
    const fg = filletGeom(branch, frame, surfaceNormal)
    attachOf.set(branch.index, {
      parentBranch: parent.index,
      band,
      tGlobal,
      azimuth: azNorm,
      surfaceNormal,
      childRadius: childBaseRadius(branch),
      // 洞口周向半径 = **真实交线**的周向半宽, 不再按圆角外扩。
      // 为什么改 (2026-12 第六轮): 原来用 fg.halfC (= rChild + 圆角, 再按斜插分解),
      // 粗枝上会到 1.5×rChild, 于是 ratio 触到 0.92 上限、洞口张到 133° —— 倒角带要从
      // 133° 的长条口收成一圈子枝根环, 只能往外翻, 沿子枝轴线看过去就是"枝子插在圆盘上"。
      // 交线本身只需要 2·asin(rChild/rParent) (本例 ~79°); 留 15% 余量保证子枝根环
      // 完整落在洞口内 (否则根环会骑在没删的壳面上)。圆角该由**倒角带**吃, 不该靠扩洞。
      windowRadius: fg.rChild * 1.15,
      // 洞口轴向半宽: 只做统计/校验, 环带高度已在 buildSkinFrames 里按同一公式加密过。
      windowHalfLen: fg.halfA,
      filletRadius: fg.fillet,
      baseLift: fg.baseLift,
    })
  }

  /* ---------- 2. 规划每个骨架节点的环 (周向分段) + 分叉窗口 ---------- */
  const plan = new Map()
  for (const branch of branchList) {
    // 用一个"frames 已被替换成蒙皮帧"的浅拷贝去规划: planBranchWindows 内部要按帧下标
    // 算平均半径, 必须和 ③ 节真正生成顶点时的帧序列完全一致 (多一环少一环窗口就错位);
    // 浅拷贝保证骨架对象本身不被改动。
    const planBranch = { ...branch, frames: skinFrames[branch.index] }
    plan.set(branch.index, planBranchWindows(planBranch, branch.children, attachOf, barkDetail))
  }
  // ---- 实心并集模式 (实验, 2026-12 第八轮): 不开洞、不桥接, 只把父枝表面"顶起来" ----
  // 为什么试这个: 洞口 + 倒角带这条路线已经走到边际收益为零的地方 —— 带子要同时满足
  // "洞口一圈与父枝相切"和"最后一圈落在埋进父枝的子枝根环上", 在洞口长边的两端必然自交,
  // 折出来的部分一片露在剪影上是"薄刃", 一片翻回去是"针孔/台阶", 七个轮次的参数都只是
  // 在两种缺陷之间换来换去。而枝干真实的分叉根本不是一个"洞加一圈领口", 是**两根管子
  // 融在一起**: 树干表面在子枝脚下鼓起来一个肩, 子枝直接从肩里长出去。
  // 做法: ① 规划阶段把窗口清空 (= 父枝壳保持完整闭合); ② 生成完环之后, 把父枝表面在
  // 子枝轴线附近沿径向顶出去一个平滑的鼓包 (距离衰减用 (1-x²)², 一阶二阶都连续)。
  // 代价: 子枝根环埋在父枝实体里, 两张面互相穿模 —— 都是不透明实体, 看不出来。
  const unionMode = unionModeEarly
  if (unionMode) for (const p of plan.values()) p.windows.length = 0
  // 每个子分支都应该切到一个窗口 (树干没有父分支); 统计缺口, 失败时如实报告
  // expectedWindows 的口径 = 所有分支的 children 数之和 = "应开的窗口总数";
  // plannedWindows = 实际规划出来的窗口数; 两者之差就是没接上的分叉数。
  const expectedWindows = unionMode ? 0 : branchList.reduce((s, b) => s + b.children.length, 0)
  let plannedWindows = 0
  for (const p of plan.values()) plannedWindows += p.windows.length
  const missingWindows = Math.max(0, expectedWindows - plannedWindows)

  /* ---------- 3. 在骨架节点生成截面环 ---------- */
  // acc 是全树共用的顶点累加器: 所有分支的顶点按生成顺序连续存放, 所以
  // "ringStarts[branch][ring] + 列号" 能唯一定位任意顶点 —— 桥接与封口全靠这个寻址方式。
  const acc = new GeoAcc()
  /** rings[branchIndex] = [ringVertexStart, ...] */
  const rings = branchList.map(() => [])
  const ringM = branchList.map(() => 0)
  // UV 接缝: 每圈多复制 1 个顶点 (位置/法线同第 0 列, uv.x = uMeters),
  // 这样最后一格贴图不会从 0.97 回插到 0 (那会在树干/树枝上留下一条拉伸带)。
  // 渲染上是一条零宽 UV 缝; 拓扑校验按 seamPairs 焊接后仍是封闭 2-manifold。
  const seamPairs = []

  for (const branch of branchList) {
    const r = branch.render
    const M = Math.max(3, plan.get(branch.index).M || baseRadialSegments(branch, barkDetail))
    ringM[branch.index] = M
    const frames = skinFrames[branch.index]
    // 半径调制 (领口/收尖) 按加密后的帧取 t; 其余渲染参数不变
    const skinBranch = frames === branch.frames ? branch : { ...branch, frames }
    // 肩部: 有父枝的分支, 前两圈把截面环法线从"父枝表面法线"平滑转回"自身生长方向",
    // 让分叉处贴平父枝再抬出, 而不是一圈斜截面直接怼出尖角。
    const attach = (branch.parent === null || branch.parent === undefined) ? null : attachOf.get(branch.index)
    const Mf = M
    const color = rgb(r.color)
    const color2 = r.color2 ? rgb(r.color2) : null
    const colorVariance = r.colorVariance || 0
    const rng = r.rng || null
    const wind0 = r.wind0 || 0
    const wind1 = r.wind1 === undefined ? 1 : r.wind1
    const windCurve = r.windCurve || 1.4
    const grow = r.grow || [0, 1]
    const origin = vec3(r.origin, frames[0].pos)
    const phase = r.phase || 0
    const uvScaleV = r.uvScaleV === undefined ? 1 : r.uvScaleV
    const uvScaleU = r.uvScaleU === undefined ? 1 : r.uvScaleU
    const noiseAmp = r.vertexNoise === undefined ? 0.035 : r.vertexNoise
    const noiseSeedA = rng ? rng.range(0, 100) : 0
    const noiseSeedB = rng ? rng.range(0, 100) : 0
    const squashX = r.squashX === undefined ? 1 : r.squashX
    const squashZ = r.squashZ === undefined ? 1 : r.squashZ
    const slot = branch.slot

    let sumR = 0
    for (const f of frames) sumR += f.radius
    const avgR = sumR / frames.length
    // U 方向直接按"周长(米)"展开: 1 个 UV 单位 = 1 米, 由材质 repeat 统一控制每米重复次数。
    // 不能用 round + clamp(≥1): 半径 <16cm 的细枝会被强制包满整张贴图, 纹理横向被压缩
    // 5~10 倍, 树干与细枝的纹理比例对不上 ("细枝上贴图变小、接不上"的根因)。
    const uMeters = TAU * avgR * uvScaleU
    // 每圈自己的周长: U 必须按**该圈真实周长**展开, 否则整根枝共用 avgR 的周长,
    // 根粗尖细的枝在两端都会横向拉伸 (细端把整圈贴图挤进很小的周长 = 横向涂抹)。

    // arc = 从基部累计到当前帧的弧长 (米), 直接作为 v 坐标: U/V 都以米为单位,
    // 贴图在两个方向上密度一致, 不会被斜着拉伸。
    let arc = 0
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i]
      if (i > 0) arc += f.pos.distanceTo(frames[i - 1].pos)
      const basis = bases[branch.index][i]
      let side = basis.side
      let up = basis.up
      // 分叉圆角: 子枝第 0 圈沿自身轴向抬出父枝表面 (baseLift), 环心离表面就有
      // 约 1.15×圆角半径的真实高度 —— 倒角才有地方鼓出来, 不再和洞口 rim 挤在同一平面上
      // (那是"袖口"观感的根因)。抬升量按到第 1 圈的距离钳制, 保证环序不被越过。
      let fpos = f.pos
      if (attach && i === 0 && !unionMode && attach.baseLift > 0) {
        const nextGap = frames.length > 1 ? f.pos.distanceTo(frames[1].pos) : attach.baseLift
        const lift = Math.min(attach.baseLift, 0.45 * nextGap)
        if (lift > 1e-6) fpos = f.pos.clone().addScaledVector(f.dir, lift)
      }
      if (attach && i <= 1) {
        // 肩部 (兼容开关): 0.7 = 第 0 圈 70% 自身方向 + 30% 父枝表面, 让根部贴平父枝。
        // 有倒角时默认 shoulder0 = 1 (完全不掰), 因为根环已被抬离表面, 再掰向切平面
        // 会把圆截面压斜, 倒角起点跟着偏; 只有关掉倒角或需要老观感时才调低。
        const w = i === 0 ? shoulder0 : shoulder1
        // n = lerp(父枝表面法线, 子枝方向, w): w 越大越靠"子枝自身方向"。
        const n = attach.surfaceNormal.clone().lerp(f.dir, w)
        // 若两者接近反向 (夹角 > ~157°), 线性插值结果趋近零向量, 归一化会得到垃圾方向;
        // 0.04 是长度平方阈值 (对应长度 0.2), 此时直接取子枝方向更安全。
        if (n.lengthSq() < 0.04) n.copy(f.dir)
        n.normalize()
        // 把 basis.side 投影到以 n 为法线的切平面上得到该圈的 side, 再叉乘出 up,
        // 保证这一圈的截面仍是正交系 (只是朝向被"掰"向父枝表面)。
        const s = basis.side.clone().addScaledVector(n, -basis.side.dot(n))
        if (s.lengthSq() < 1e-10) anyPerp(n, s)
        s.normalize()
        side = s
        up = new THREE.Vector3().crossVectors(n, s).normalize()
      }
      const baseIndex = acc.vertexCount
      // 记下本圈第一个顶点的全局下标: ⑤ 的桥接正是用 "环起点 + 列号" 定位 A_s / B_s。
      rings[branch.index].push(baseIndex)
      const wind = wind0 + (wind1 - wind0) * Math.pow(clamp01(f.t), windCurve)
      // v 坐标: 默认用弧长 (米); 竹子这类"节位由骨架 t 定义"的分支改用
      // v = pow(t, curve) × span, 保证贴图环节心与几何节心逐节重合 (见 bamboo.js nodeBands.span)
      const nbSpan = r.nodeBands && r.nodeBands.span ? r.nodeBands.span : 0
      const nbCurve = (r.nodeBands && r.nodeBands.curve) || 1
      const vCoord = nbSpan > 0 ? Math.pow(clamp01(f.t), nbCurve) * nbSpan : arc * uvScaleV
      for (let j = 0; j <= Mf; j++) {
        const jm = j % Mf
        const angle = (jm / Mf) * TAU
        const ca = Math.cos(angle)
        const sa = Math.sin(angle)
        let mod = ringModifier(skinBranch, i, angle)
        // 顶点噪声: 两个不同频率的正弦叠加 (周向 3 个波 + 纵向 9π 相位), 幅值默认 0.035。
        // 3.5% 的半径起伏足以打碎"完美圆柱"的塑料感, 又不会破坏树的轮廓;
        // 种子来自 rng 子流 (确定性): 同一个 seed 永远得到同一棵树。
        if (noiseAmp > 0) {
          const w = Math.sin(angle * 3 + noiseSeedA) * 0.5 + Math.sin(f.t * 9 * Math.PI + noiseSeedB) * 0.5
          mod *= 1 + w * noiseAmp
        }
        const rr = Math.max(0.0008, f.radius * mod)
        const nx = side.x * ca * squashX + up.x * sa * squashZ
        const ny = side.y * ca * squashX + up.y * sa * squashZ
        const nz = side.z * ca * squashX + up.z * sa * squashZ
        const nl = Math.hypot(nx, ny, nz) || 1
        const px = fpos.x + side.x * ca * rr * squashX + up.x * sa * rr * squashZ
        const py = fpos.y + side.y * ca * rr * squashX + up.y * sa * rr * squashZ
        const pz = fpos.z + side.z * ca * rr * squashX + up.z * sa * rr * squashZ
        let cr = color.r
        let cg = color.g
        let cb = color.b
        // 沿 t 从基部色过渡到梢部色 (color2 缺省时不渐变, 全部用基色)。
        if (color2) {
          cr = color.r + (color2.r - color.r) * f.t
          cg = color.g + (color2.g - color.g) * f.t
          cb = color.b + (color2.b - color.b) * f.t
        }
        // 颜色扰动: 有 rng 用确定性随机 (rng.signed()), 没有则退回按角度/高度取正弦 ——
        // 两条路都是确定性的, 只是前者更像"随机斑驳"。
        if (colorVariance) {
          const v = 1 + (rng ? rng.signed() * colorVariance : Math.sin(angle * 5 + f.t * 20) * colorVariance)
          cr *= v
          cg *= v
          cb *= v
        }
        // U 必须按**这一圈的真实周长**展开, 而不是整根枝共用 avgR 的周长:
        // 枝根粗、枝尖细, 共用 avgR 时细端会把整圈贴图挤进一个很小的周长 (横向涂抹),
        // 粗端又把贴图拉长。按圈取周长等于把每圈单独剪开摊平, 横向密度恒定 —— 这是
        // "贴图拉伸" 最直接的一条根因。
        const uRing = TAU * f.radius * uvScaleU
        acc.vertex(
          px, py, pz,
          nx / nl, ny / nl, nz / nl,
          (j / Mf) * uRing, vCoord,
          clamp01(cr), clamp01(cg), clamp01(cb),
          wind, phase,
          origin.x, origin.y, origin.z,
          grow[0], grow[1],
          slot,
        )
      }
      // 第 Mf 号顶点与第 0 号位置/法线相同, 只有 uv.x = uMeters (而不是 0)。
      // 这一对要登记下来, 拓扑校验时焊回; Mf > 2 是防御性判断 (M 已被 clamp 到 >=3)。
      if (Mf > 2) seamPairs.push([baseIndex + Mf, baseIndex])
    }
  }

  /* ---------- 4. 沿骨架边扫掠蒙皮 (环带), 分叉处跳过窗口 ---------- */
  // 窗口原本是按"子枝"生成的 (每个子枝一个 w), 但扫掠是按"父枝的环带"遍历的,
  // 所以这里先转置成 父分支 -> 环带 -> 该带上的所有窗口, 扫掠时 O(1) 就能查到要跳哪几列。
  const windowAt = new Map() // branchIndex -> Map(band -> [window])
  for (const [branchIndex, p] of plan) {
    for (const w of p.windows) {
      if (!windowAt.has(w.parentBranch)) windowAt.set(w.parentBranch, new Map())
      const m = windowAt.get(w.parentBranch)
      if (!m.has(w.band)) m.set(w.band, [])
      m.get(w.band).push(w)
    }
  }

  for (const branch of branchList) {
    const M = ringM[branch.index]
    const ringStart = rings[branch.index]
    const wins = windowAt.get(branch.index)
    for (let b = 0; b < ringStart.length - 1; b++) {
      const a0 = ringStart[b]
      const b0 = ringStart[b + 1]
      const bandWins = wins ? wins.get(b) : null
      for (let j = 0; j < M; j++) {
        // 一格 = 两个三角形。落在窗口列区间 [start, start+K) 的格整列不铺 ——
        // 这里**只留洞**, 补洞是 ⑤ 的桥接; 若在这里顺手补面, 同一个洞口会被缝两次,
        // 直接产生非流形边。
        if (bandWins) {
          let skipped = false
          for (const w of bandWins) {
            const s = w.start
            if (j >= s && j < s + w.K) { skipped = true; break }
          }
          if (skipped) continue
        }
        // 最后一格用接缝复制顶点 (j2 = M), 不回到 0: 贴图 UV 连续, 不再拉伸
        const j2 = j + 1
        acc.tri(a0 + j, a0 + j2, b0 + j2)
        acc.tri(a0 + j, b0 + j2, b0 + j)
      }
    }
  }

  // ---- 实心并集模式: 父枝表面的"肩部隆起" (见 ② 里的说明) ----
  // 对每个分叉, 把父枝环上**离子枝轴线足够近**的顶点沿"离开轴线"的方向顶出去一个
  // 平滑鼓包; 法线顺带按 δ 对 perp 的导数倾斜, 否则鼓包边上会出现一圈假的高光折线。
  if (unionMode) {
    let unionMoved = 0
    let unionJunctions = 0
    // 接触阴影默认关闭: 顶点密度不够, 压出来的是一块脏斑而不是暗影 (见 .shots/ux12-ao3.png); 调好再开。
    const aoOn = ENV.FT_AO === '1'
    for (const [childIdx, at] of attachOf) {
      unionJunctions++
      const child = branchList[childIdx]
      const cf = child.frames[0]
      const B = cf.pos
      const axX = cf.dir.x, axY = cf.dir.y, axZ = cf.dir.z
      const rc = Math.max(1e-4, cf.radius)
      const Rinf = rc * 1.9
      const hMax = rc * 0.16
      const R2 = Rinf * Rinf
      const par = branchList[at.parentBranch]
      const R = rings[par.index]
      const M = ringM[par.index]
      for (let k = 0; k < R.length; k++) {
        for (let j = 0; j < M; j++) {
          const vi = R[k] + j
          const vx = acc.position[vi * 3]
          const vy = acc.position[vi * 3 + 1]
          const vz = acc.position[vi * 3 + 2]
          const wx = vx - B.x
          const wy = vy - B.y
          const wz = vz - B.z
          const axial = wx * axX + wy * axY + wz * axZ
          const rx = wx - axX * axial
          const ry = wy - axY * axial
          const rz = wz - axZ * axial
          const perp = Math.hypot(rx, ry, rz)
          if (perp < 1e-6 || perp > Rinf) continue
          // 沿轴线方向也要衰减, 否则鼓包会顺着父枝拉成一条长棱
          const axialFade = Math.max(0, 1 - (axial / (rc * 3.0)) * (axial / (rc * 3.0)))
          if (axialFade <= 0) continue
          const x = perp / Rinf
          const x2 = x * x
          const w = (1 - x2) * (1 - x2) * axialFade
          const delta = hMax * w
          unionMoved++
          // 沿**父枝自身的径向法线**鼓出去 (不沿"离开子枝轴线"的方向: 子枝轴线附近
          // 那个方向会退化, 一万个顶点挤在一个点上摊开, 就是一整片假平面)
          const n0x = acc.normal[vi * 3]
          const n0y = acc.normal[vi * 3 + 1]
          const n0z = acc.normal[vi * 3 + 2]
          acc.position[vi * 3] = vx + n0x * delta
          acc.position[vi * 3 + 1] = vy + n0y * delta
          acc.position[vi * 3 + 2] = vz + n0z * delta
          // 法线倾斜: dδ/dperp = hMax · d/dperp[(1-x²)²] · axialFade
          const dW = -4 * hMax * x * (1 - x2) * axialFade / Rinf
          const ux = perp > 1e-9 ? rx / perp : 0
          const uy = perp > 1e-9 ? ry / perp : 0
          const uz = perp > 1e-9 ? rz / perp : 0
          acc.normal[vi * 3] += ux * dW * 2.2
          acc.normal[vi * 3 + 1] += uy * dW * 2.2
          acc.normal[vi * 3 + 2] += uz * dW * 2.2
          const nl = Math.hypot(acc.normal[vi * 3], acc.normal[vi * 3 + 1], acc.normal[vi * 3 + 2]) || 1
          acc.normal[vi * 3] /= nl
          acc.normal[vi * 3 + 1] /= nl
          acc.normal[vi * 3 + 2] /= nl
          // 交线处的接触阴影 (顶点色): 并集没有倒角面, 两条实体的交线在**明暗**上是一条硬边界。
          // 在交线周围把顶点色压暗一段 (父枝侧按到子枝轴线的距离, 子枝侧按离枝根的距离),
          // 视线里就是一圈自然的"腋窝暗影", 交线不再是刀切一样的分界。
          if (aoOn) {
            const aow = Math.max(0, 1 - perp / (rc * 1.7))
            const k = 1 - 0.2 * aow * aow * axialFade
            acc.color[vi * 3] *= k
            acc.color[vi * 3 + 1] *= k
            acc.color[vi * 3 + 2] *= k
          }
        }
      }
      // 子枝侧的同一圈暗影: 沿子枝轴向衰减, 离开枝根约 2.6×半径就完全消失。
      if (aoOn) {
        const CR = rings[child.index]
        const CM = ringM[child.index]
        if (CR && CM) {
          for (let k = 0; k < CR.length; k++) {
            let dAx = 0
            for (let j = 0; j < CM; j++) {
              const vi = CR[k] + j
              dAx += (acc.position[vi * 3] - B.x) * axX + (acc.position[vi * 3 + 1] - B.y) * axY + (acc.position[vi * 3 + 2] - B.z) * axZ
              }
            dAx /= CM
            if (dAx > rc * 1.3) break
            const q = Math.max(0, 1 - Math.max(0, dAx) / (rc * 0.9))
            const kk = 1 - 0.2 * q * q
            for (let j = 0; j < CM; j++) {
              const vi = CR[k] + j
              acc.color[vi * 3] *= kk
              acc.color[vi * 3 + 1] *= kk
              acc.color[vi * 3 + 2] *= kk
            }
          }
        }
      }
    }
    if (ENV.FT_UNION_DEBUG === '1') {
      console.log('[FastTree] union 肩部: junctions', unionJunctions, 'moved', unionMoved)
    }
  }

  /* ---------- 5. 分叉节点: 显式环桥接 (窗口边缘环 <-> 子分支根部环) ---------- */
  // 这是整条管线唯一的"缝合"环节: 洞口已在 ④ 留出, 这里把 rim 与子枝 ring0 接上。
  // 每个窗口产生 1 条桥接带 (bridgeStrips) 与圆角 + zipper 的三角形 (bridgeTriangles);
  // bridgeFailed 收集"环缺失"这种不该发生的不一致, 交给 stats 暴露 —— 不静默吞掉。
  let bridgeStrips = 0
  let bridgeTriangles = 0
  // 调试: 每个分叉倒角带的顶点区间 (只在 opts.debug 时导出, 见 stats.junctionRanges)
  const junctionRanges = []
  // 实心并集模式没有倒角带, 但**一样需要**分叉邻域的法线松弛:
  // 父枝是"管子径向法线", 子枝是另一套径向法线, 两套在交线处相交 -> 一条硬折痕。
  // 这里把每个分叉的子枝登记进去, 后面那一步会以子枝基部为球心做按位置合并 + 邻接松弛,
  // 把交线两侧的法线摊成连续过渡 (位置本来就在两个实体的重叠处, 不需要改)。
  if (unionMode) {
    for (const [ci] of attachOf) junctionRanges.push({ child: ci, union: true })
  }
  const bridgeFailed = []
  // 分叉质量: 倒角相邻圈的最大法线跳变 (度) 与最小有符号抬升 (负 = 陷进父枝表面)。
  // 两者都不是拓扑硬伤, 但直接决定"看起来是不是长出来的", 所以逐分叉累计后进 stats。
  // maxVisibleJumpDeg 只统计露在外面的子午线 (rim 法线与根环法线夹角 < 120°):
  // 山谷外侧的倒角埋在父枝实体里, 那里法线必然转 180°, 不该算进观感指标。
  // maxSag/minSag = 倒角点偏离弦线的最大/最小比例 (0 = 斜切, 0.1~0.5 = 正常圆角)。
  const junctionMetrics = { maxJumpDeg: 0, maxVisibleJumpDeg: 0, minBulge: 0, maxSag: 0, minSag: Infinity, maxDip: 0 }
  for (const branch of branchList) {
    const p = plan.get(branch.index)
    for (const w of p.windows) {
      const parentBranch = branchList[w.parentBranch]
      const M = ringM[parentBranch.index]
      const childM = ringM[w.child]
      const ringA = rings[parentBranch.index][w.band]
      const ringB = rings[parentBranch.index][w.band + 1]
      const childRing = rings[w.child][0]
      // 环缺失说明"规划认为有这条环带, 但环没生成出来" —— 属于编程错误而非输入问题。
      // 记下来让 stats.failedWindows > 0 -> validation.ok = false, 不要静默跳过 (那会留下一个洞)。
      if (ringA === undefined || ringB === undefined || childRing === undefined) { bridgeFailed.push(w.child); continue }
      const s = w.start
      const K = w.K
      // 删除窗口后, 剩下网格在洞口的边界棱方向 (从被删三角面推出来):
      //   B_s -> A_s -> A_{s+1} -> ... -> A_{s+K} -> B_{s+K} -> B_{s+K-1} -> ... -> B_{s+1}
      // 桥接三角形要沿这些棱同向走, 所以 A 环用这个顺序; 子环按自身自然顺序 (在桥接里反向出现)。
      //
      // 这个顺序是怎么推出来的 (每条边界棱都被"剩下的那个面"和"桥接面"共享, 两者必须反向遍历):
      //   - 底边 A_j-A_{j+1} (下圈): 剩下的面是上一条环带的 T2, 它按 A_{j+1}->A_j 走,
      //     所以桥接要按 A_j->A_{j+1} (递增) 走 —— 对应 rim 里 A 段递增;
      //   - 顶边 B_j-B_{j+1} (上圈): 剩下的面是下一条环带的 T1, 它按 B_j->B_{j+1} 走,
      //     所以桥接要按递减走 —— 对应 rim 里 B 段倒序;
      //   - 两条竖棱 A_s-B_s 与 A_{s+K}-B_{s+K}: 分别由左邻格 T1 / 右邻格 T2 保留,
      //     方向要求桥接走 B_s->A_s 与 A_{s+K}->B_{s+K} —— 即 rim 的首尾两段。
      // 顺序一旦写反, 桥接面绕序与周围曲面相反: 法线朝内、有向体积变负, 表现为黑边/漏光。
      const rim = []
      rim.push(ringB + s)
      for (let k = 0; k <= K; k++) rim.push(ringA + (s + k))
      rim.push(ringB + (s + K))
      for (let k = K - 1; k >= 1; k--) rim.push(ringB + (s + k))
      const B = []
      for (let j = 0; j < childM; j++) B.push(childRing + j)
      // 旋转子环, 让接缝落在最近的位置 (避免桥接面绕一圈)
      const offset = bestRotation(acc, rim, B, childM)
      const B2 = B.slice(offset).concat(B.slice(0, offset))
      // 倒角: rim -> 3 圈圆弧剖面 -> 子枝根环, 共 4 段 zipper。
      // 每圈至少 12 个点 (小洞口也要够密, 否则单带里就出现长条面), 且不少于
      // rim/子环顶点数 —— 取较大者让各段 zipper 的单步跨度接近, 不会出现
      // "第一段很粗、最后一段很细"的密度跳变。细枝上不硬抬到 24: 那会让面数翻倍。
      const filletCount = Math.max(12, rim.length)
      const childAxis = branchList[w.child].frames[0].dir
      // 父枝分叉附近 5 帧 (≈ ±2 圈), 供倒角带的"顶出父枝表面"约束做轴向查询。
      // 注意: w.band 是**加密后**的环下标 (rings 由 skinFrames 生成), 不能用 frames 索引 ——
      // 用错会查到树干基部, gap 直接变成 +0.6 m, 顶出约束静默失效。
      const pFrames = skinFrames[parentBranch.index]
      const pf0 = Math.max(0, w.band - 2)
      const pf1 = Math.min(pFrames.length - 1, w.band + 3)
      const pSegs = pFrames.slice(pf0, pf1 + 1)
      const rChild = branchList[w.child].frames[0].radius
      const bandVertStart = acc.vertexCount
      const loops = buildFilletLoops(acc, rim, B2, filletCount, childAxis, junctionMetrics, pSegs, rChild)
      // 调试用: 记录倒角带的顶点区间, 供 .tmp 探针量化"带子是否扎进父枝体内"。
      junctionRanges.push({
        child: w.child, parent: w.parentBranch,
        bandStart: bandVertStart, bandEnd: acc.vertexCount,
        rim: rim.slice(), childLoop: B2.slice(),
        t: loops.tPlan ? loops.tPlan.slice() : [],
      })
      let prev = rim
      const triStart = acc.index.length
      for (const loop of loops) {
        bridgeTriangles += stitchLoopsIndexed(acc, prev, loop)
        prev = loop
      }
      bridgeTriangles += stitchLoopsIndexed(acc, prev, B2)
      // ---- 倒角带法线按实际几何重算 (2026-12) ----
      // 带内法线原来是"rim 法线 → 子枝侧壁法线"的球面插值, 它只保证两端方向对,
      // 中间怎么转完全由参数 t 决定, 和带子真实的弯曲对不上: 洞口那一圈是硬拐点
      // (法线本该还贴着父枝表面), 插值却已经转走了 1/6 的角 —— 侧光下就是洞口沿上
      // 一道细亮的折线, 也就是用户说的"没有平滑过渡"。
      // 这里把带内顶点 (不含 rim 与子枝根环, 它们属于相邻曲面) 的法线直接用相邻三角形
      // 的**面积加权面法线**重算: 洞口一圈的三角形都以 rim 为底, 自然回到父枝表面法线;
      // 越往子枝走, 法线越贴近真实弯曲, 折线消失。
      {
        const A = acc.position
        const I = acc.index
        const N = acc.normal
        for (let v = bandVertStart; v < acc.vertexCount; v++) { N[v * 3] = 0; N[v * 3 + 1] = 0; N[v * 3 + 2] = 0 }
        for (let k = triStart; k < I.length; k += 3) {
          const ia = I[k], ib = I[k + 1], ic = I[k + 2]
          const ax = A[ib * 3] - A[ia * 3], ay = A[ib * 3 + 1] - A[ia * 3 + 1], az = A[ib * 3 + 2] - A[ia * 3 + 2]
          const bx = A[ic * 3] - A[ia * 3], by = A[ic * 3 + 1] - A[ia * 3 + 1], bz = A[ic * 3 + 2] - A[ia * 3 + 2]
          let nx = ay * bz - az * by
          let ny = az * bx - ax * bz
          let nz = ax * by - ay * bx
          // 绕序反了的三角形 (历史遗留的个别翻面) 按原法线翻回来, 不污染平均
          const sr = ia >= bandVertStart ? ia : (ib >= bandVertStart ? ib : ic)
          if (sr >= bandVertStart && sr < acc.vertexCount) {
            if (nx * N[sr * 3] + ny * N[sr * 3 + 1] + nz * N[sr * 3 + 2] < -1e-12) { nx = -nx; ny = -ny; nz = -nz }
          }
          for (const v of [ia, ib, ic]) {
            if (v < bandVertStart || v >= acc.vertexCount) continue
            N[v * 3] += nx; N[v * 3 + 1] += ny; N[v * 3 + 2] += nz
          }
        }
        for (let v = bandVertStart; v < acc.vertexCount; v++) {
          const l = Math.hypot(N[v * 3], N[v * 3 + 1], N[v * 3 + 2])
          if (l > 1e-12) { N[v * 3] /= l; N[v * 3 + 1] /= l; N[v * 3 + 2] /= l }
        }
      }
      bridgeStrips++
    }
  }

  /* ---------- 6. 端盖: 树干基部 + 所有枝梢/根梢 ---------- */
  // 封口规则只有两条, 但必须严格遵守, 否则会出现"双层面"(非流形)或"洞"(边界边):
  //   - 基部: **只有**没有父枝的分支 (树干/主根) 才封底。其他分支的基部已经被 ⑤ 的
  //     桥接缝合到父枝上, 再封一层就是同一圈棱上有 3 个面 (非流形边);
  //   - 末梢: 所有分支都封顶 (枝条末端本来就没有别的面来接)。
  let caps = 0
  for (const branch of branchList) {
    const M = ringM[branch.index]
    const ringStart = rings[branch.index]
    const r = branch.render
    const frames = skinFrames[branch.index]
    const color = rgb(r.color)
    const color2 = r.color2 ? rgb(r.color2) : null
    const origin = vec3(r.origin, frames[0].pos)
    const phase = r.phase || 0
    const grow = r.grow || [0, 1]
    const slot = branch.slot
    const last = frames.length - 1
    // 基部: 树干封底; 并集模式下每条子枝的"埋根环"也要封底 (整圈埋在父枝实体里,
    // 封上之后每条分支都是独立闭合流形, boundary = 0)
    if (branch.parent === null || branch.parent === undefined || unionMode) {
      const f = frames[0]
      // 封底中心点: 法线取 -dir (朝下/朝外), 颜色取基色。
      const ci = acc.vertex(
        f.pos.x, f.pos.y, f.pos.z,
        -f.dir.x, -f.dir.y, -f.dir.z,
        0, 0,
        clamp01(color.r), clamp01(color.g), clamp01(color.b),
        r.wind0 || 0, phase, origin.x, origin.y, origin.z, grow[0], grow[1], slot,
      )
      const a0 = ringStart[0]
      for (let j = 0; j < M; j++) {
        const j2 = (j + 1) % M
        acc.tri(a0 + j2, a0 + j, ci)
      }
      caps++
    }
    // 末梢: 所有分支/树根都以三角扇收口
    {
      const f = frames[last]
      // 梢部颜色取 color2 (若有), 与侧壁沿 t 的渐变终点一致, 封口不会出现色差。
      const cc = color2 || color
      const ci = acc.vertex(
        f.pos.x, f.pos.y, f.pos.z,
        f.dir.x, f.dir.y, f.dir.z,
        0, 0,
        clamp01(cc.r), clamp01(cc.g), clamp01(cc.b),
        r.wind1 === undefined ? 1 : r.wind1, phase, origin.x, origin.y, origin.z, grow[0], grow[1], slot,
      )
      const b0 = ringStart[last]
      for (let j = 0; j < M; j++) {
        const j2 = (j + 1) % M
        acc.tri(b0 + j, b0 + j2, ci)
      }
      caps++
    }
  }

  // ---- 分叉邻域的法线松弛 (2026-12, 修洞口沿上的"细缝/硬折线") ----
  // 位置是连续的 (validation.boundary = 0), 但法线在三处互不相干地生成:
  //   ① 父枝本体: 管子的径向法线 (整段按 frame 算好写死的);
  //   ② 洞口边沿: 那几个顶点**同时**属于父枝环和倒角带, 法线却只按父枝算;
  //   ③ 倒角带内部: 本轮改成"按相邻三角形面积加权重算"。
  // 三套法线在洞口那一圈相遇, 差 10°~40° 就是侧光下那道硬折线 —— 几何没缝,
  // 缝是**法线**的。这里不再猜哪一套更对, 直接对分叉邻域做一次"按位置合并 + 邻接松弛":
  // 同一个位置上的所有副本取平均, 再沿网格边做两轮加权平均, 折线被摊成一段连续过渡。
  // 实心并集: 没有倒角带, 但**一样需要**分叉邻域的法线松弛 (见上面 junctionRanges 的说明)。
  // 试过再叠一层"位置圆角" (受限拉普拉斯), 效果是交线处的黑孔 —— 两个实体的表面一互相
  // 吸就露出中间的空隙, 所以位置不动, 只把法线摊平。
  smoothJunctionNormals(acc, junctionRanges, branchList)

  // ---- UV 缝两侧法线对齐 (2026-12 第六轮) ----
  // 每圈的第 0 列和第 Mf 列是同一个位置的两个副本 (只差 uv.x), 位置/解析法线本来
  // 完全一样。但上面的光滑化是**按顶点下标**沿网格边做的: 两个副本各自连的是不同
  // 的那一侧面, 两轮松弛下来就分叉了 —— 实测 2392 组缝对里 1429 组差 >5°,
  // 平均 29.4°、最大 144.7°。渲染上这就是沿每根枝条长度方向那条笔直的纵向折痕。
  // 这里在最后把每对缝顶点的法线取平均写回, 保证跨缝 C0 连续 (位置本来就连续)。
  syncSeamNormals(acc, seamPairs)

  const geometry = acc.build()
  // 接缝顶点对 (复制顶点 -> 原顶点): 渲染用 UV 缝, 拓扑校验时焊回
  if (seamPairs.length) geometry.userData.seamPairs = seamPairs
  // stats 字段含义 (与 speedtreeBark 同名同义, 便于 UI 用同一套展示):
  //   bridgeStrips/bridgeTriangles  桥接带数与桥接三角形数 (分叉缝合的工作量);
  //   filletLoops                   每处倒角的中间环数 (0 = 没开倒角);
  //   junctionMaxNormalJumpDeg      所有分叉倒角里相邻两圈的最大法线夹角 (越小光照越连续);
  //   junctionMinBulge              倒角点相对 rim 切平面的最小有符号抬升 (归一化, 负 = 凹槽);
  //   caps                          端盖数 (= 1 个树干底 + 每根分支 1 个梢部封口);
  //   expectedWindows/plannedWindows/failedWindows  应开/已开/未开的分叉窗口数;
  //   radialByBranch                每根分支最终采用的周向面数 (排查"参数没生效"用);
  //   triangles/vertices            几何规模。
  const stats = {
    skeletonBranches: branchList.length,
    skeletonNodes: skeleton.nodes.length,
    skeletonEdges: skeleton.edges.length,
    bridgeStrips,
    bridgeTriangles,
    filletLoops: FILLET_LOOPS,
    junctionMaxNormalJumpDeg: junctionMetrics.maxJumpDeg,
    junctionVisibleJumpDeg: junctionMetrics.maxVisibleJumpDeg,
    junctionMinBulge: junctionMetrics.minBulge,
    junctionSag: junctionMetrics.minSag === Infinity
      ? 0 : { min: junctionMetrics.minSag, max: junctionMetrics.maxSag },
    junctionMaxDip: junctionMetrics.maxDip,
    junctionRanges: opts.debug ? junctionRanges : undefined,
    caps,
    expectedWindows,
    plannedWindows,
    failedWindows: missingWindows + bridgeFailed.length,
    radialByBranch: ringM,
    triangles: acc.triangleCount,
    vertices: acc.vertexCount,
  }
  let validation = null
  if (opts.validate !== false) {
    // validateSkin 会自动从 userData.seamPairs 取 UV 缝配对, 所以这里不需要显式传 weldPairs。
    validation = validateSkin(geometry, branchList,
      // 并集模式: 每根枝是各自闭合的实体, 期望分量数 = 分支数 (不是 1)
      unionMode ? { expectedComponents: branchList.length } : {})
    // 两个判据都要看: 拓扑 (boundary/nonManifold/components/missing) + 窗口是否全部接上。
    // 缺窗口时拓扑通常也会报 boundary, 但显式置 ok=false 能把"哪一步失败"区分开。
    validation.failedWindows = stats.failedWindows
    if (stats.failedWindows > 0) validation.ok = false
    // 分叉质量 (非拓扑判据): 只报告不置 ok=false —— 洞口被容量压缩时法线跳变会变大,
    // 但几何仍然合法; 交给上层/自检按阈值判断"够不够一体化"。
    validation.junction = {
      loops: FILLET_LOOPS,
      maxNormalJumpDeg: stats.junctionMaxNormalJumpDeg,
      visibleJumpDeg: stats.junctionVisibleJumpDeg,
      minBulge: stats.junctionMinBulge,
      sag: stats.junctionSag,
    }
    stats.validation = validation
  }
  // 失败一定发声: 这个警告在开发期能直接定位是"容量不够"还是"环缺失"。
  if (stats.failedWindows > 0) {
    console.warn('[FastTree] 骨架蒙皮有子分支未完成窗口桥接:', stats.failedWindows,
      `(expected ${expectedWindows}, planned ${plannedWindows}, bridgeErrors ${bridgeFailed.length})`)
  }
  // 分叉圆角质量告警: 露在外面的子午线上法线跳变 >35°, 或倒角退化成斜切
  // (整条弧都贴着弦线) / 鼓过头 (sag > 0.6, 相邻子午线有自交风险) 时提示。
  // 退化判据用 **maxSag** 而不是 minSag: minSag 是最靠近 rim 那一圈的量, 它天然
  // 等于 TS[0] 附近的小值 (4 圈时只有 0.02~0.03), 拿它当"斜切"判据会随环数误报;
  // 真正退化成斜切时每个 t 的 sag 都趋近 0, maxSag 一定跟着掉下来。
  if (junctionMetrics.maxVisibleJumpDeg > 35
    || (junctionMetrics.minSag !== Infinity && (junctionMetrics.maxSag < 0.05 || junctionMetrics.maxSag > 0.6))) {
    console.warn('[FastTree] 分叉圆角质量不足:',
      `可见法线跳变 ${junctionMetrics.maxVisibleJumpDeg.toFixed(1)}°`,
      `倒角弧高 ${junctionMetrics.minSag.toFixed(3)}~${junctionMetrics.maxSag.toFixed(3)} 弦长`,
      '(检查该父枝的窗口容量 / radialCap)')
  }
  // debug 里带着完整的 plan / attachOf / skinFrames (可能上万帧), 只在显式 opts.debug 时构建,
  // 且不要把它序列化进导出文件 —— 它只用于调试面板与离线诊断。
  const debug = opts.debug ? {
    plan,
    attachOf,
    skinFrameCount: skinFrames.map((f) => f.length),
    skinFrames,
  } : null
  return { geometry, stats, validation, rings, ringM, debug }
}

/**
 * 找出子枝根环的旋转偏移: 让 ring 的第 0 个顶点尽量靠近 rim 的第 0 个顶点。
 *
 * 为什么需要: rim 与子枝 ring0 的顶点顺序各自从自己的"起点"开始 (rim 由窗口左边界起,
 * 子枝从它的 UV 接缝起), 直接 stitch 会让桥接面绕着洞口拧一整圈。这里只做**循环移位**,
 * 不改变环的走向, 因此拓扑上完全等价, 只是让缝合路径变短、更均匀。
 *
 * @param {GeoAcc} acc 顶点累加器 (读位置)
 * @param {Array<number>} rim 父枝洞口边界环
 * @param {Array<number>} childRing 子枝根环顶点下标
 * @param {number} childM 子枝环的顶点数 (相邻两列的角距 = 2π/childM)
 * @returns {number} 0..childM-1 的旋转偏移量
 */
function bestRotation(acc, rim, childRing, childM) {
  if (childM <= 1) return 0
  const pos = acc.position
  const ax = pos[rim[0] * 3]
  const ay = pos[rim[0] * 3 + 1]
  const az = pos[rim[0] * 3 + 2]
  let best = 0
  let bestD = Infinity
  for (let k = 0; k < childM; k++) {
    const idx = childRing[k]
    const dx = pos[idx * 3] - ax
    const dy = pos[idx * 3 + 1] - ay
    const dz = pos[idx * 3 + 2] - az
    const d = dx * dx + dy * dy + dz * dz
    if (d < bestD) { bestD = d; best = k }
  }
  return best
}

/**
 * 两个顶点之间的欧氏距离 (米), 用作 zipper 缝合的弧长权重。
 * 距离为 0 时返回 1: 退化段若返回 0, 累积弧长会停滞, 缝合循环可能原地打转。
 * @param {GeoAcc} acc 顶点累加器
 * @param {number} ia 顶点下标 a
 * @param {number} ib 顶点下标 b
 * @returns {number} 距离 (下限 1)
 */
function distanceBetween(acc, ia, ib) {
  const p = acc.position
  const dx = p[ia * 3] - p[ib * 3]
  const dy = p[ia * 3 + 1] - p[ib * 3 + 1]
  const dz = p[ia * 3 + 2] - p[ib * 3 + 2]
  return Math.sqrt(dx * dx + dy * dy + dz * dz) || 1
}












































