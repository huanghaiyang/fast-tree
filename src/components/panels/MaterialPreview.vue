<template>
  <Section title="材质球预览" hint="Preview">
    <div class="mat-preview">
      <div v-for="kind in kinds" :key="kind" class="mp-item">
        <canvas :key="kind + ':' + mountKey" :ref="(el) => setCanvas(kind, el)" class="mp-canvas" title="拖动可旋转" />
        <span>{{ errors[kind] || labels[kind] || kind }}</span>
      </div>
    </div>
    <p class="mp-tip">拖动材质球可四方旋转 · 显示当前参数与所选贴图</p>
  </Section>
</template>

<script setup>
import { watch, onMounted, onBeforeUnmount, reactive, ref, nextTick } from 'vue'
import Section from '../ui/Section.vue'
import { state } from '../../store/treeStore.js'
import { createMaterialPreview } from '../../core/materialPreview.js'

const props = defineProps({
  kinds: { type: Array, default: () => ['bark'] },
})

const labels = { bark: '树皮', leaf: '树叶', flower: '花朵' }
const canvases = {}
const previews = {}
const errors = reactive({})
// canvas 元素不能跨后端复用: 同一张 canvas 一旦被 WebGPU 或 WebGL 绑定过, 就再也不能
// 换成另一种上下文 (getContext 会返回 null)。切换后端时递增这个 key 让 Vue 重建 canvas。
const mountKey = ref(0)
let timer = 0

/**
 * 预览必须跟主场景用同一个后端体系 (WebGL 的 GLSL 材质 / WebGPU 的 TSL 材质)。
 * 判断依据优先取视口实际选中的后端名 (`state.renderBackend`), 首帧前它是空的,
 * 这时按参数里的引擎模式推: 'webgl' 才走经典路径, auto/webgpu 都先按 Node 路径试
 * (createMaterialPreview 内部失败会自动回退, 和主场景的回退顺序一致)。
 * @returns {boolean} true = Node 材质体系
 */
function wantNodeBackend() {
  const name = state.renderBackend
  if (name) return name !== 'WebGL'
  const mode = state.params && state.params.scene ? state.params.scene.renderer : 'auto'
  return mode !== 'webgl'
}

function setCanvas(kind, el) {
  if (el) canvases[kind] = el
}

function refresh() {
  for (const pv of Object.values(previews)) {
    try { pv?.setParams(state.params) } catch (e) { /* 单个预览失败不影响其他 */ }
  }
}

function schedule() {
  clearTimeout(timer)
  timer = setTimeout(refresh, 100)
}

/** 建/重建全部材质球 (后端切换时需要整体重建: 材质体系跟着后端走) */
function mountPreviews() {
  for (const kind of props.kinds) {
    const canvas = canvases[kind]
    if (!canvas) continue
    previews[kind] = createMaterialPreview(canvas, kind, { nodeBackend: wantNodeBackend() })
    errors[kind] = ''
  }
  // 主场景先完成首帧再画 (贴图缓存已就绪时纹理能立刻显示)
  setTimeout(refresh, 350)
  // renderer 是异步就绪的 (WebGPURenderer 要 await init), 失败信息晚一点才拿得到
  setTimeout(() => {
    for (const [kind, pv] of Object.entries(previews)) {
      const err = pv && pv.getError ? pv.getError() : ''
      if (err) errors[kind] = err
    }
  }, 900)
}

function disposePreviews() {
  for (const pv of Object.values(previews)) pv?.dispose()
  for (const kind of props.kinds) delete previews[kind]
}

onMounted(() => {
  mountPreviews()
  // 后端热切换 (WebGPU <-> WebGL): 旧实例的 renderer/材质都不能复用 (体系不同),
  // 连 canvas 也要换一张新的 (上下文类型不能原地切换), 所以先销毁 -> 重建 canvas -> 再挂。
  watch(() => state.renderBackend, () => {
    disposePreviews()
    mountKey.value++
    nextTick(mountPreviews)
  })
})

onBeforeUnmount(() => {
  clearTimeout(timer)
  disposePreviews()
})

watch(
  () => JSON.stringify({
    bark: state.params.bark,
    leafMat: state.params.leafMat,
    flower: state.params.flower,
    leaves: state.params.leaves,
    custom: state.params.custom,
    wind: { leafFlutter: state.params.wind.leafFlutter, leafTwist: state.params.wind.leafTwist },
  }),
  schedule,
)
</script>

<style scoped>
.mat-preview { display: flex; flex-wrap: wrap; gap: 14px; justify-content: center; padding: 4px 0 6px; }
.mp-item { display: flex; flex-direction: column; align-items: center; gap: 4px; }
.mp-canvas {
  width: 88px; height: 88px; border-radius: 50%; background: #0b0e13;
  border: 1px solid var(--line); touch-action: none; display: block;
}
.mp-item span { font-size: 10.5px; color: var(--text-2); }
.mp-tip { margin: 0; font-size: 10.5px; color: var(--text-2); }
</style>
