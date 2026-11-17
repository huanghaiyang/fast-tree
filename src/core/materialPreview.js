import * as THREE from 'three'
import { getActiveBackend } from './rendererBackend.js'
import { createSharedUniforms, createBarkMaterial, createLeafMaterial, createFlowerMaterial } from './materials.js'

/**
 * 材质球预览 (实时 + 可拖动旋转)
 * ------------------------------------------------------------
 * 每个实例一个独立 renderer + 球体, 画到传入的 <canvas> 上。
 * - setParams(params): 用当前参数重建材质并重绘 (贴图异步加载完会自动补画)
 * - 鼠标拖动: 相机绕球体旋转 (光照固定 -> 从各角度看高光/法线/贴图)
 * - 只在需要时渲染, 没有常驻 rAF 循环
 *
 * 作用: 给材质编辑面板里的每个"材质球"提供独立的小画布预览, 让用户在不看整棵树
 *       的情况下判断贴图路径 / 颜色 / 粗糙度 / 自发光参数是否对。
 * 输入 / 输出: 输入是真实 `<canvas>` 元素 + 与主场景同一份的 params 参数对象;
 *       输出是控制句柄 { setParams, render, dispose, getCamera, rotateBy },
 *       不返回任何 DOM (画在哪由调用方决定)。
 * 与其他模块的关系:
 *       - WebGL 后端: 材质由 `materials.js` 的 create*Material() 生产 (GLSL);
 *       - WebGPU(Node) 后端: 材质由 `materialsGPU.js` 的 create*MaterialGPU() 生产 (TSL),
 *         与主视口**同一套材质体系**, 否则预览和主场景的明暗/苔藓/背面参数会对不上;
 *       - 材质的 uniform 来自 `createSharedUniforms()`, 与场景**不共享**同一个对象
 *         (每个预览一份), 避免预览的时间/种子影响主场景;
 *       - 与 `exporter.js` 无关: 这里用的是视口材质, 不是导出期临时补槽的材质。
 * 关键概念 / 约定:
 *       - 单位: 球半径 1 (无量纲), 相机轨道半径 3.05 个球半径, FOV 30°, 近远裁面 0.1/20;
 *       - 每个实例独占一个 renderer —— 上下文是浏览器级稀缺资源, 面板里同时存在的球数量
 *         必须由调用方控制、不用时调用 dispose();
 *       - 颜色管线必须与主场景对齐: outputColorSpace = sRGB + ACESFilmic 色调映射,
 *         否则预览偏暗/偏灰会误导用户调参。
 * 注意: 贴图是异步解码的, setParams() 返回时纹理往往还没上传到 GPU,
 *       首次渲染球上可能是纯色 —— 所以必须有 scheduleRetries() 的补画机制。
 *
 * 为什么后端要跟随主场景 (2026-11 修复 "WebGPU 下材质球预览失败"):
 *   旧实现无条件 `new THREE.WebGLRenderer(...)`, 于是 WebGPU 后端下页面会同时持有
 *   WebGPU device + 若干个 WebGL 上下文; 实测浏览器会直接拒绝新建 WebGL 上下文
 *   ("A WebGL context could not be created. Reason: Web page caused context loss and
 *   was blocked"), 材质球变成黑圆。改成"主场景用什么后端, 预览就用什么后端"后,
 *   WebGPU 模式下不再申请任何 WebGL 上下文, 问题消失。
 *   代价是 WebGPURenderer 必须 await init() —— 所以 createMaterialPreview 仍是同步返回
 *   句柄, 内部异步 boot; 这段时间里的 setParams 会先存进 pendingParams, 就绪后补建。
 */

/**
 * 贴图解码完成前的补画时刻 (毫秒, 相对 setParams 的延时)。
 * 四档 120 / 350 / 800 / 1600 递增覆盖不同耗时: 前两档对应已在内存里的图片
 * (解码通常在 1 帧内完成), 后两档对应网络加载或大图解码。
 * 4 次之后仍没画上就说明加载失败, 不再重试 —— 避免残留定时器一直跑。
 */
const RETRY_MS = [120, 350, 800, 1600]

/**
 * 给预览球补上 Node 材质需要的顶点属性。
 *
 * 为什么必须补: `materialsGPU.js` 的顶点节点会读 aWind / aPhase / aOrigin / aGrow /
 * aNodeId (+ 贴图路径上的 color / aEpiphyte)。树皮/树叶几何是生成器写的, 天然带这些属性;
 * 而预览球是 THREE.SphereGeometry, 缺属性时 WebGPU 顶点布局与节点声明对不上,
 * 轻则全部顶点被当成 0 (球塌成一点), 重则管线创建失败。
 * 取值: 全部取"静止且已长成"的中性值 —— 预览只判断材质外观, 不播放风/生长动画。
 *
 * @param {THREE.BufferGeometry} geo 球体几何 (原地补属性)
 * @returns {THREE.BufferGeometry}
 */
function addPreviewAttributes(geo) {
  const count = geo.attributes.position.count
  const color = new Float32Array(count * 3).fill(1)      // 白色 = 不做顶点色调制
  const wind = new Float32Array(count)                    // 柔度 0 = 完全不动
  const phase = new Float32Array(count)                   // 风相位
  const origin = new Float32Array(count * 3)              // 生长起点 (0,0,0)
  const grow = new Float32Array(count * 2)                // (开始, 结束): 0 -> 1 表示整球已长成
  const nodeId = new Float32Array(count).fill(-1)         // -1 = 不属于任何可选中节点
  const epi = new Float32Array(count)                     // 附生遮罩 0
  for (let i = 0; i < count; i++) grow[i * 2 + 1] = 1
  geo.setAttribute('color', new THREE.BufferAttribute(color, 3))
  geo.setAttribute('aWind', new THREE.BufferAttribute(wind, 1))
  geo.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1))
  geo.setAttribute('aOrigin', new THREE.BufferAttribute(origin, 3))
  geo.setAttribute('aGrow', new THREE.BufferAttribute(grow, 2))
  geo.setAttribute('aNodeId', new THREE.BufferAttribute(nodeId, 1))
  geo.setAttribute('aEpiphyte', new THREE.BufferAttribute(epi, 1))
  return geo
}

/**
 * 给 renderer.init() 加超时。
 *
 * 为什么要超时: WebGPURenderer.init() 内部会 await requestAdapter/requestDevice,
 * 这两个 Promise 在驱动异常时会**永久 pending** (不会 reject), 不加超时面板就永远黑着,
 * 也永远等不到 WebGL 回退。超时后按失败处理, 走回退链。
 *
 * @param {{init: Function}} renderer 待初始化的渲染器
 * @param {number} ms 超时毫秒
 * @returns {Promise<void>}
 */
function initWithTimeout(renderer, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`渲染器初始化超时 (${ms}ms)`)), ms)
    renderer.init().then(
      () => { clearTimeout(timer); resolve() },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/**
 * 创建一个材质球预览实例。
 *
 * 内部先建好场景 / 三点光 / 相机 (同步), renderer 与材质在 boot() 里异步就绪;
 * 就绪前 setParams 只记下参数, 不渲染 (球是透明的, 表现为空画布而不是黑球)。
 *
 * @param {HTMLCanvasElement} canvas 预览画布 (由调用方提供, 尺寸由本函数接管)
 * @param {'bark'|'leaf'|'flower'} [kind] 预览哪种材质; 未知值按 'bark' 处理
 * @param {{nodeBackend?: boolean}} [opts] nodeBackend=true 时走 WebGPU(Node) 材质体系,
 *        必须与主场景的 isNodeRenderer 一致 (调用方从 state.renderBackend 判断)
 * @returns {{setParams: Function, render: Function, dispose: Function,
 *            getCamera: Function, rotateBy: Function, isReady: Function,
 *            getError: Function}|null}
 *          无 canvas 或非浏览器环境 (无 document) 时返回 null, 调用方据此跳过挂载
 */
export function createMaterialPreview(canvas, kind = 'bark', opts = {}) {
  if (!canvas || typeof document === 'undefined') return null
  const nodeBackend = !!opts.nodeBackend
  // 固定 96×96 逻辑像素: 材质球足够看出贴图细节, 又不会让面板里的十几个球
  // 各自吃掉一张大 framebuffer。
  const size = 96

  const scene = new THREE.Scene()
  // FOV 30° 的窄视角: 透视畸变小, 球体轮廓接近正圆, 便于判断法线/高光。
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 20)
  /* ---------------- 三点光照: 主光 / 补光 / 轮廓光 ---------------- */
  // 光放进 Group 便于整体旋转; 目前只在初始化时设置一次, 相机绕球转、光保持固定,
  // 这样拖动时看到的是"同一盏灯下的不同角度", 能暴露法线/高光问题。
  const light = new THREE.Group()
  const key = new THREE.DirectionalLight(0xffffff, 2.8)   // 主光: 右上前方, 强度足以压出高光
  key.position.set(2.4, 2.8, 3.2)
  const fill = new THREE.DirectionalLight(0x9fc4ff, 0.75) // 补光: 左前方偏冷, 抬起阴影里树皮的青蓝色调
  fill.position.set(-2.8, 0.5, 1.6)
  const rim = new THREE.DirectionalLight(0xffe2b8, 1.0)   // 轮廓光: 后方偏暖, 勾出球体边缘与叶片透光
  rim.position.set(-1.0, -1.8, -2.6)
  light.add(key, fill, rim)
  scene.add(light, new THREE.AmbientLight(0xffffff, 0.3)) // 环境光: 保证背光面不是纯黑, 否则看不出固有色

  // 64×40 分段的球: 材质无 displacement, 分段只为让高光过渡平滑 (低分段会出现棱面)。
  // Node 路径的顶点属性依赖几何体, 而是否走 Node 要等 boot() 里 import 完才知道,
  // 所以几何在这里就建好并补属性 —— 多几个 attribute 对 WebGL 路径只是白占一点内存,
  // 换来"不用在两套路径里各建一份球"。
  // 注意: 几何必须在这里就交给 Mesh (不能先 new Mesh(null, null)) —— three 的
  // Mesh 构造函数会立刻读 geometry.morphAttributes, 传 null 直接抛 TypeError。
  const mesh = new THREE.Mesh(addPreviewAttributes(new THREE.SphereGeometry(1, 64, 40)), null)
  scene.add(mesh)

  let renderer = null
  let nodeMod = null       // materialsGPU.js 模块 (只有 Node 路径导入)
  let mat = null
  let pending = null       // boot 完成前收到的参数
  let ready = false
  let disposed = false
  let failure = ''
  // 初始机位: yaw 0.55 rad (≈31.5°) + pitch 0.28 rad (≈16°) —— 四分之三侧前方视角,
  // 能同时看到高光、法线和贴图的横向走向, 比正对球面更有信息量。
  let yaw = 0.55
  let pitch = 0.28
  let drag = null          // 拖动状态: {x, y} = 上一次 pointer 的屏幕坐标; null = 未拖动
  let retryTimers = []     // 待执行的补画定时器 id 列表 (重新 setParams 时全部清掉)
  let texPollTimer = null  // 等首张贴图解码完成的轮询定时器 (见 renderWhenTextureReady)

  /**
   * 按 (yaw, pitch) 把相机放到球面外的轨道上并看向原点。
   *
   * 球坐标约定 (Y 轴向上, 右手系):
   *   x = sin(yaw)·cos(pitch)·r
   *   y = sin(pitch)·r
   *   z = cos(yaw)·cos(pitch)·r
   * pitch 被调用方钳在 ±1.45 rad (≈±83°) 内, 所以 cos(pitch) 恒为正, 不会在
   * 极点处出现相机翻转/万向锁。
   */
  function placeCamera() {
    const r = 3.05            // 轨道半径: FOV 30° 下球体约占画面 2/3, 四周留白便于看轮廓
    camera.position.set(
      Math.sin(yaw) * Math.cos(pitch) * r,
      Math.sin(pitch) * r,
      Math.cos(yaw) * Math.cos(pitch) * r,
    )
    camera.lookAt(0, 0, 0)
  }

  /** 立刻画一帧 (renderer/材质没就绪时直接返回, 避免用 null 材质着色出黑球) */
  function render() {
    if (!ready || disposed || !renderer || !mat) return
    placeCamera()
    // 兜底把渲染目标切回画布自身: 外部若曾把 renderer 指向 RT, 这里要复位,
    // 否则这一帧会画到离屏目标上、画布看起来没刷新。
    renderer.setRenderTarget(null)
    // 透明清屏 (alpha=0): 球外区域必须透出面板背景。
    renderer.setClearColor(0x000000, 0)
    renderer.clear(true, true, true)
    renderer.render(scene, camera)
  }

  /** 贴图可能还没解码完 -> 过一会儿补画几次, 保证纹理真的出现在球上 */
  function scheduleRetries() {
    // 先清掉上一轮的定时器: 参数连续变化时不会累积出几十次重绘。
    retryTimers.forEach(clearTimeout)
    retryTimers = RETRY_MS.map((ms) => setTimeout(render, ms))
  }

  /** 预览用的 1×1 白图: 贴图彻底加载不出来时的兜底 (乘法单位元, 球仍然可见) */
  let _whiteFallback = null
  function whiteFallback() {
    if (!_whiteFallback) {
      _whiteFallback = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat)
      _whiteFallback.colorSpace = THREE.NoColorSpace
      _whiteFallback.needsUpdate = true
    }
    return _whiteFallback
  }

  /**
   * 等主贴图**真正解码完成**再画第一帧。
   *
   * 踩过的坑 (2026-11, WebGPU 下树叶材质球黑圆):
   *   ① loadTexture 是异步的, 材质建好时 texture.image 还是 null。WebGPU 后端遇到
   *      "version > 0 但 image 为 null" 的贴图会在上传时读 image.complete -> 抛
   *      TypeError, 整帧中断, 球自然不显示 (WebGL 后端只是跳过这张图, 所以看不出来);
   *   ② 贴图没就绪时 alpha 采样是 0, 配合 alphaTest(0.4) 会把整球的所有片元裁掉 ——
   *      等贴图到位再画才有东西可看。
   * 所以: 轮询贴图 image, 到位就画; 万一彻底失败(404/超时)则退回白图, 保证"至少有球"。
   *
   * @param {THREE.Material} material 刚建好的材质 (只在它还是当前 mat 时才继续)
   */
  function renderWhenTextureReady(material) {
    clearTimeout(texPollTimer)
    texPollTimer = null
    let tries = 0
    const check = () => {
      texPollTimer = null
      if (disposed || material !== mat) return   // 期间又被 setParams 换过材质: 交给新的一轮
      const tex = material.map
      const failed = !!(tex && tex.userData && tex.userData.loadFailed)
      if (tex && !tex.image && !failed && tries < 40) {
        tries++
        texPollTimer = setTimeout(check, 120)
        return
      }
      if (tex && !tex.image) {
        material.map = null
        if (material.userData && material.userData.texNodes) material.userData.texNodes.map.value = whiteFallback()
        material.needsUpdate = true
      } else if (tex && (kind === 'leaf' || kind === 'flower')) {
        // 球面把整张叶卡(256²)压进 96px 的球里, mipmap 会把"叶片占卡片 ~15%"的 alpha
        // 平均到 0.2 以下, alphaTest 0.4 于是把整球裁掉(黑圆)。预览这张贴图是
        // 预览材质自己 new 出来的实例, 关掉 mipmap 不会影响主场景。
        tex.generateMipmaps = false
        tex.minFilter = THREE.LinearFilter
        tex.needsUpdate = true
      }
      render()
      scheduleRetries()
    }
    check()
  }

  /**
   * 用一份新的参数重建材质并重绘 (面板滑杆变化时的主要入口)。
   *
   * 每次都会**新建**材质实例而不是原地改参数: 树皮/叶片的贴图缓存键、着色器注入
   * 都绑在创建流程里, 重建最省心; 旧材质立即 dispose(), 否则每次滑杆都会泄漏
   * 一份 GPU 资源。
   *
   * @param {object} params 与主场景相同的参数树 (bark / leafMat / flower / wind ...)
   */
  function applyParams(params) {
    if (!ready || disposed) return
    const uniforms = createSharedUniforms(params)
    if (mat) mat.dispose()
    if (nodeMod) {
      // Node 路径: 与主视口同一套 TSL 材质 (内含 legacy 材质作为参数容器)
      mat = kind === 'leaf'
        ? nodeMod.createLeafMaterialGPU(params, uniforms)
        : kind === 'flower'
          ? nodeMod.createFlowerMaterialGPU(params, uniforms)
          : nodeMod.createBarkMaterialGPU(params, uniforms)
    } else {
      mat = kind === 'leaf'
        ? createLeafMaterial(params, uniforms)
        : kind === 'flower'
          ? createFlowerMaterial(params, uniforms)
          : createBarkMaterial(params, uniforms)
    }
    mesh.material = mat
    renderWhenTextureReady(mat)
  }

  function setParams(params) {
    if (disposed) return
    pending = params
    // renderer 还没就绪: 只记参数, boot() 结束后会补建材质
    if (!ready) return
    applyParams(params)
  }

  /**
   * 异步建 renderer (Node 路径要走 WebGPURenderer.init) 并完成首帧。
   * 失败时依次降级: Node -> WebGL -> 只报错不出图 (调用方显示"预览不可用")。
   */
  async function boot() {
    if (nodeBackend) {
      try {
        // 动态 import: three/webgpu 体积很大, 只有真的在 WebGPU 后端下才加载。
        const { WebGPURenderer } = await import('three/webgpu')
        // 关键: 复用主场景的 GPUDevice。
        // 本机实测第二个 device 的 requestAdapter() 会永久挂起 (Promise 不 resolve),
        // 而 WebGPUBackend 支持参数里直接传 device (见 WebGPUBackend.js L213 分支),
        // 传进来就完全跳过 requestAdapter/adapter.requestDevice。
        const main = getActiveBackend()
        const device = main && main.renderer && main.renderer.backend ? main.renderer.backend.device : null
        const r = new WebGPURenderer({
          canvas,
          antialias: true,
          // alpha: 让球以外的区域透明, 才能叠在面板背景/圆角卡片上
          alpha: true,
          powerPreference: 'high-performance',
          ...(device ? { device } : {}),
        })
        // 必须等 device/pipeline 就绪; 加超时是为了不把面板永久卡在"黑球"状态
        await initWithTimeout(r, 6000)
        renderer = r
        nodeMod = await import('./materialsGPU.js')
        // WebGPU 的 maxVertexBuffers 只有 8, 而 three 后端是"一个 BufferAttribute 占一个 buffer"。
        // 预览球补了 7 个自定义属性 (position/normal/uv/color/aWind/aPhase/aOrigin/aGrow/aNodeId/aEpiphyte
        // = 10 个), 直接报 "Vertex buffer count (10) exceeds the maximum number of vertex buffers (8)"
        // 且 pipeline 作废 -> 球黑。这里和主场景走同一套交错打包 (降到 5 个), 不是新发明。
        nodeMod.interleaveGpuAttributes(mesh.geometry)
      } catch (e) {
        console.warn('[fast-tree] 材质球 WebGPU 预览初始化失败, 回退经典 WebGL:', e)
        renderer = null
        nodeMod = null
      }
    }
    if (!renderer) {
      try {
        // 与旧实现一致: alpha + preserveDrawingBuffer(截图/导出要读回上一帧像素)
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' })
      } catch (e) {
        failure = '浏览器拒绝了渲染上下文, 材质球预览不可用'
        console.warn('[fast-tree] 材质球预览创建渲染器失败:', e)
        return
      }
    }
    if (disposed) {
      // boot 期间组件已卸载: 立刻归还上下文, 不要泄漏
      try { renderer.dispose() } catch { /* ignore */ }
      renderer = null
      return
    }
    // 上限 2 倍: 3x DPR 手机上一张 96px 的球没必要渲染成 288px (4 倍像素量换不到观感)。
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
    // 第三个参数 false = 不让 renderer 改 canvas 的 CSS 尺寸 (由布局/样式决定)。
    renderer.setSize(size, size, false)
    // 与主视口同一套输出管线, 否则预览的明暗和饱和度和真实结果对不上。
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    ready = true
    if (pending) {
      try {
        applyParams(pending)
      } catch (e) {
        failure = '材质预览构建失败: ' + (e && e.message ? e.message : e)
        console.warn('[fast-tree] 材质球预览构建失败:', e)
      }
    }
  }
  boot()

  /* ---------------- 指针拖动: 相机绕球旋转 ---------------- */
  // 用 Pointer Events 而不是 mouse/touch 两套: 一套代码同时覆盖鼠标、触控笔、手指。
  function onDown(e) {
    drag = { x: e.clientX, y: e.clientY }
    // 捕获指针: 手指/鼠标拖出 canvas 边界时仍能继续收到 move/up (不会"拖丢")。
    canvas.setPointerCapture?.(e.pointerId)
    e.preventDefault()
  }
  function onMove(e) {
    if (!drag) return
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    drag = { x: e.clientX, y: e.clientY }
    yaw -= dx * 0.012                  // 左右拖 -> 绕 Y 轴
    // pitch 钳在 ±1.45 rad (≈±83°): 留 7° 余量避免相机贴到极点时 up 向量退化、
    // 画面在球顶附近抖一下。
    pitch = Math.max(-1.45, Math.min(1.45, pitch + dy * 0.012))  // 上下拖 -> 俯仰
    render()
  }
  function onUp(e) {
    drag = null
    canvas.releasePointerCapture?.(e.pointerId)
  }
  canvas.addEventListener('pointerdown', onDown)
  canvas.addEventListener('pointermove', onMove)
  canvas.addEventListener('pointerup', onUp)
  // pointercancel: 系统抢占 (来电、手势返回) 时不会补发 pointerup, 不处理会永久卡在拖动态。
  canvas.addEventListener('pointercancel', onUp)
  canvas.style.cursor = 'grab'

  return {
    setParams,
    render,
    /** 释放全部资源: 定时器 / 事件监听 / 材质 / 几何 / 渲染上下文。不可再用。 */
    dispose() {
      disposed = true
      retryTimers.forEach(clearTimeout)
      retryTimers = []
      clearTimeout(texPollTimer)
      texPollTimer = null
      canvas.removeEventListener('pointerdown', onDown)
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointercancel', onUp)
      if (mat) mat.dispose()
      mat = null
      mesh.geometry.dispose()
      // forceContextLoss 省略: dispose() 已让上下文可回收, 强制丢失会让同页其它
      // 共享该 GPU 进程的上下文也短暂受影响。
      if (renderer) {
        try { renderer.dispose() } catch { /* ignore */ }
        renderer = null
      }
      ready = false
    },
    isReady: () => ready,
    getError: () => failure,
    // 便于测试/外部控制
    getCamera: () => camera,
    /**
     * 供程序化控制机位 (自检截图、参数复位), 与鼠标拖动等效但屏幕上没有指针。
     * @param {number} dx 水平增量 (像素量级, 内部乘 0.012 rad/px)
     * @param {number} dy 垂直增量 (像素量级, 内部乘 0.012 rad/px, 并钳在 ±1.45 rad)
     */
    rotateBy(dx, dy) {
      yaw -= dx * 0.012
      pitch = Math.max(-1.45, Math.min(1.45, pitch + dy * 0.012))
      render()
    },
  }
}
