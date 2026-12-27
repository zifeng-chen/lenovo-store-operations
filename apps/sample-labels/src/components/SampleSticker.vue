<script setup>
import { computed } from 'vue';

const props = defineProps({
  item: { type: Object, required: true }
});

const MAX_SKU_LENGTH = 6;

const sku = computed(() => String(props.item.sku ?? '').trim());

// 贴纸改为纵向 A4 的 3×3 后，信息区可用宽度收窄到约 42mm：
// 6 位为基准档按 28pt（留出渲染差异余量），位数越少字号越大；超过 6 位继续收小，避免出框。
const skuStyle = computed(() => {
  const delta = MAX_SKU_LENGTH - sku.value.length;
  return `--sku-pt: ${Math.max(11, 28 + delta * 3)}pt`;
});
</script>

<template>
  <article class="sticker">
    <div class="sample-panel">
      <div class="sample-text">出样</div>
    </div>
    <div class="info-panel">
      <div class="sku-row">
        <span class="sku" :style="skuStyle">{{ sku }}</span>
      </div>
      <div class="model">{{ item.name }}</div>
      <div v-if="item.config" class="config">{{ item.config }}</div>
    </div>
  </article>
</template>
