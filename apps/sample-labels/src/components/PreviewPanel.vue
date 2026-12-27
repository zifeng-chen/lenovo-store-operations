<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import SampleSticker from './SampleSticker.vue';

const props = defineProps({
  pages: { type: Array, default: () => [] },
  total: { type: Number, default: 0 }
});

const scrollRef = ref();
const sheetWidth = ref(820);
let observer;

// 每页固定 3×3 九个格位。打印机从远人端（纸张上方）进纸，首枚贴纸要落在出纸端一侧，
// 因此按「最后一行 → 第一行」的顺序逐行填充，行内仍从左到右，先打印的从最下方开始。
const GRID_COLS = 3;
const GRID_SIZE = 9;

function padToGrid(page) {
  const slots = Array.from({ length: GRID_SIZE }, () => null);
  page.forEach((item, index) => {
    // index 0 落到第 3 行第 1 列，依次向右，再往上换行
    const row = GRID_COLS - 1 - Math.floor(index / GRID_COLS);
    const col = index % GRID_COLS;
    const slot = Math.max(0, row) * GRID_COLS + col;
    slots[slot] = item;
  });
  return slots;
}

// A4 横向在 CSS 中的实际宽度（297mm ≈ 1122.5px），用作预览缩放基准。
const A4_WIDTH_PX = 297 / 25.4 * 96;

// 预览按容器宽度等比缩放：整页 transform 缩小，内部字号（pt/mm）随之等比，与打印完全一致。
const sheetStyle = computed(() => {
  const width = Math.max(320, sheetWidth.value);
  const height = width * 210 / 297;
  return {
    '--sheet-w': `${width}px`,
    '--sheet-h': `${height}px`,
    '--preview-scale': `${width / A4_WIDTH_PX}`
  };
});

function applyScale() {
  const available = scrollRef.value?.clientWidth ?? 0;
  if (!available) return;
  // 留出滚动条与内边距的余量
  sheetWidth.value = Math.max(320, Math.min(1120, available - 60));
}

onMounted(() => {
  observer = new ResizeObserver(applyScale);
  if (scrollRef.value) observer.observe(scrollRef.value);
  requestAnimationFrame(applyScale);
});

onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <section class="right-panel">
    <div class="preview-header">
      <strong>A4 打印预览</strong>
      <span v-if="total">共 {{ total }} 枚 · {{ pages.length }} 页</span>
      <span v-else>勾选左侧商品后显示预览</span>
    </div>

    <div ref="scrollRef" class="preview-scroll">
      <div v-if="!pages.length" class="preview-empty">
        <div class="empty-icon">A4</div>
        <strong>暂无贴纸</strong>
        <p>在左侧勾选需要出样的商品</p>
      </div>

      <div v-else class="preview-container" :style="sheetStyle">
        <div v-for="(page, pageIndex) in pages" :key="pageIndex" class="page-shell">
          <div class="sheet">
            <template v-for="(item, index) in padToGrid(page)" :key="`${pageIndex}-${index}`">
              <SampleSticker v-if="item" :item="item" />
              <div v-else class="sticker-slot" aria-hidden="true"></div>
            </template>
          </div>
          <div class="page-number">第 {{ pageIndex + 1 }} 页 / 共 {{ pages.length }} 页</div>
        </div>
      </div>
    </div>
  </section>
</template>
