<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { previewLabels } from "../../agent/preview-labels.mjs";
import type { PreviewResult, Task } from "../types";

const props = defineProps<{ preview: PreviewResult; tasks: ReadonlyMap<number, Task>; busy: boolean }>();
defineEmits<{ more: [] }>();
const start = ref(0);
const current = computed(() => props.preview.changes.slice(start.value, start.value + 40));
watch(() => props.preview.offset, offset => { start.value = offset ?? 0; });
watch(start, () => panel.value?.scrollIntoView({ block: "start" }), { flush: "post" });
const panel = ref<HTMLElement>();
const ready = computed(() => props.preview.changes.filter(c => c.after?.actionable).length);
const blocked = computed(() => props.preview.changes.filter(c => c.after?.state === "blocked").length);
const truncated = computed(() => props.preview.affected_count > props.preview.changes.length);
const labels = computed(() => previewLabels(props.preview, props.tasks));
onMounted(() => panel.value?.scrollIntoView({ block: "start" }));
</script>

<template>
  <section ref="panel" class="preview" aria-label="预演结果" aria-live="polite">
    <strong>预演 · 影响 {{ preview.affected_count }} 个任务</strong>
    <p v-if="preview.direct_count !== undefined">直接修改 {{ preview.direct_count }} 项 · 解锁 {{ preview.unlocked_count }} 项</p>
    <p v-if="truncated">已加载 {{ preview.changes.length }} 项，请查看全部影响后确认。</p>
    <p v-else-if="preview.changes.length">新建 {{ preview.provisional_ids.length }} 项 · 可推进 {{ ready }} 项 · 有阻塞 {{ blocked }} 项</p>
    <p v-else>本次操作不改变任务列表。</p>
    <ul>
      <li v-for="c in current" :key="c.id">
        <span>{{ labels.number(c) }} · {{ c.title }}</span>
        <small>{{ labels.describe(c) }}</small>
      </li>
    </ul>
    <nav v-if="preview.affected_count > 40" aria-label="预演分页">
      <button type="button" :disabled="!start || busy" @click="start -= 40">上一页</button>
      <span>{{ start + 1 }}–{{ start + current.length }} / {{ preview.affected_count }}</span>
      <button v-if="start + 40 < preview.changes.length" type="button" :disabled="busy" @click="start += 40">下一页</button>
      <button v-else type="button" :disabled="!preview.next_cursor || busy" @click="$emit('more')">下一页</button>
    </nav>
  </section>
</template>

<style scoped>
.preview { border:1px solid var(--primary); background:var(--primary-light); border-radius:var(--radius); padding:12px; font-size:13px; overflow-wrap:anywhere; }
.preview p, small { font-size:12px; display:block; color:var(--text-secondary); margin-top:4px; }
nav { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px; margin-top:12px; }
nav button { color:var(--primary); background:var(--bg-card); border:1px solid var(--border); padding:6px 10px; border-radius:6px; }
nav button:disabled { opacity:.5; }
ul { list-style:none; }
li { margin-top:9px; padding-top:8px; border-top:1px solid var(--border); }
</style>
