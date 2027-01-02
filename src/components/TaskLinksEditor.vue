<script setup lang="ts">
import { matchesTaskTerm, numberOf, taskNumber } from "../taskNumber";
import { computed, ref } from "vue";
import { useTasks } from "../composables/useTasks";
import type { Task, TaskLinks } from "../types";

const props = defineProps<{ task?: Task }>();
// Keep a sparse patch. Opening the editor never rewrites existing links.
const changes = defineModel<TaskLinks>({ required: true });
const { tasks, taskIndex } = useTasks();
const kind = ref<keyof TaskLinks>("parent_id");
const search = ref("");
const plan = computed(() => props.task?.plan);
const labels = { parent_id: "父任务", depends_on_ids: "前置任务", related_ids: "关联任务" };
const hints = {
  parent_id: "当前任务是它的一部分，会列在它的子任务中。",
  depends_on_ids: "尚未完成的前置任务会显示为等待项。",
  related_ids: "双向关联，供查阅上下文。",
};
const selected = computed(() => {
  const parent = changes.value.parent_id === undefined ? plan.value?.parent_id : changes.value.parent_id;
  return {
    parent_id: parent == null ? [] : [parent],
    depends_on_ids: changes.value.depends_on_ids ?? plan.value?.depends_on_ids ?? [],
    related_ids: changes.value.related_ids ?? plan.value?.related_ids ?? [],
  };
});
const relations = computed(() => [
  ...Object.entries(selected.value).map(([key, ids]) => ({
    key: key as keyof TaskLinks, label: labels[key as keyof TaskLinks], ids,
  })),
  { key: null, label: "子任务", ids: plan.value?.child_ids ?? [] },
  { key: null, label: "后续任务", ids: plan.value?.dependent_ids ?? [] },
].filter((row) => row.ids.length));

const results = computed(() => {
  const term = search.value.trim().toLowerCase();
  const exclude = new Set(selected.value[kind.value]);
  const matches: Task[] = [];
  for (const task of tasks.value) {
    if (task.id === props.task?.id || exclude.has(task.id) || (task.done && !term)) continue;
    if (term && !matchesTaskTerm(task, term, task.title.toLowerCase())) continue;
    matches.push(task);
    if (matches.length === 12) break;
  }
  return matches;
});
function change(key: keyof TaskLinks, id: number, remove = false) {
  const next = key === "parent_id"
    ? remove ? null : id
    : remove ? selected.value[key].filter((other) => other !== id) : [...selected.value[key], id];
  changes.value = { ...changes.value, [key]: next };
  search.value = "";
}
</script>

<template>
  <details class="links" :open="!!plan">
    <summary>任务关系 <span v-if="task" class="number" :title="'#' + taskNumber(task)">#{{ taskNumber(task) }}</span>
      <span v-if="plan?.blocked_by_ids.length"> · 等待 {{ plan.blocked_by_ids.length }} 项</span>
    </summary>
    <div v-for="row in relations" :key="row.label" class="group">
      <span>{{ row.label }}</span>
      <div class="linked">
        <div v-for="id in row.ids" :key="id" class="item">
          <span class="name" :title="taskIndex.get(id)?.title">
            {{ taskIndex.get(id)?.done ? '✓ ' : '' }}#{{ numberOf(taskIndex, id) }} {{ taskIndex.get(id)?.title ?? "任务已移除" }}
          </span>
          <button v-if="row.key" type="button" :aria-label="`解除${row.label} #${numberOf(taskIndex, id)}`"
            @click="change(row.key, id, true)">×</button>
        </div>
      </div>
    </div>
    <div class="search">
      <select v-model="kind" aria-label="关系类型">
        <option v-for="(label, key) in labels" :key="key" :value="key">{{ label }}</option>
      </select>
      <input v-model="search" type="search" aria-label="查找要关联的任务"
        placeholder="按标题或 #编号查找" @keydown.enter.prevent />
    </div>
    <p class="hint">{{ hints[kind] }}</p>
    <div class="matches">
      <button v-for="other in results" :key="other.id" type="button" @click="change(kind, other.id)">
        <span class="name">#{{ taskNumber(other) }} {{ other.title }}</span>
        <span>{{ other.done ? "已完成" : "Q" + other.quadrant }} ＋</span>
      </button>
      <p v-if="!results.length" class="hint">暂无匹配任务</p>
    </div>
  </details>
</template>

<style scoped>
.links { border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; font-size: 12px; }
summary { cursor: pointer; font-weight: 600; color: var(--text); }
.number { display: inline-block; max-width: 50%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; vertical-align: bottom; }
summary span, .hint { color: var(--text-secondary); font-weight: 400; }
.search, .group, .item, .matches button { display: flex; gap: 8px; align-items: center; }
.search, .group { margin-top: 10px; }
.search select { width: 112px; flex-shrink: 0; }
.search input, .linked, .name { flex: 1; min-width: 0; }
.name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; text-align: left; }
.group > span { width: 52px; color: var(--text-secondary); }
.linked { display: grid; gap: 4px; grid-template-columns: minmax(0, 1fr); }
.item { background: var(--surface-2); padding: 3px 8px; min-height: 26px; border-radius: var(--radius-sm); }
.item button { color: var(--text-secondary); font-size: 16px; width: 24px; }
.item button:hover { color: var(--danger); }
.hint { margin-top: 6px; line-height: 1.5; }
.matches { max-height: 104px; overflow-y: auto; margin-top: 6px; }
.matches button { font-size: 12px; width: 100%; padding: 6px 8px; border-radius: var(--radius-sm); }
.matches button span + span { color: var(--primary); }
.matches button:hover, .matches button:focus-visible { background: var(--primary-light); }
</style>
