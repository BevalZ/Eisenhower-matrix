<script setup lang="ts">
import { matchesTaskTerm, numberOf, taskNumber } from "../taskNumber";
import { computed, ref } from "vue";
import type { draftHistory } from "../../agent/history.mjs";
import { archived, stage, statusNames } from "../taskWorkspace";
import type { Task } from "../types";

const props = defineProps<{
  missing: ReturnType<typeof draftHistory>["missing"];
  tasks: Map<number, Task>;
  targetId?: number;
  sourceIds: Set<number>;
}>();
const replacements = defineModel<Record<number, number>>({ required: true });
const release = defineModel<boolean>("release", { required: true });
const picking = ref<number>();
const query = ref("");
const gaps = computed(() => {
  const grouped = new Map<number, { title: string; steps: number[]; existing_id?: number }>();
  for (const m of props.missing) {
    if (!grouped.has(m.dependency_id)) {
      grouped.set(m.dependency_id, { title: m.title, existing_id: m.existing_id, steps: [] });
    }
    grouped.get(m.dependency_id)!.steps.push(m.id);
  }
  return grouped;
});
const number = (id: number) => numberOf(props.tasks, id);
function taskLabel(id: number) {
  const task = props.tasks.get(id);
  return task ? `#${taskNumber(task)} ${task.title} · ${statusNames[stage(task)]}` : "#" + id;
}
function available(id: number) {
  const task = props.tasks.get(id);
  return task && id !== props.targetId && !props.sourceIds.has(id) && !gaps.value.has(id)
    && stage(task) !== "canceled" && !archived(task);
}
const matches = computed(() => {
  const term = query.value.trim().toLowerCase();
  const found: Task[] = [];
  for (const task of props.tasks.values()) {
    if (!available(task.id) || (task.done && !term)) continue;
    if (term && !matchesTaskTerm(task, term, task.title.toLowerCase())) continue;
    found.push(task);
    if (found.length === 10) break;
  }
  return found;
});
function pick(id: number, replacement?: number) {
  const next = { ...replacements.value };
  if (replacement) next[id] = replacement;
  else delete next[id];
  replacements.value = next;
  picking.value = undefined;
  release.value = false;
}
</script>

<template>
  <section aria-label="处理缺失的前置项">
    <div class="gap" v-for="[id, gap] in gaps" :key="id">
      <p>步骤 #{{ gap.steps.map(number).join('、#') }} 缺少前置「{{ gap.title }}」 #{{ number(id) }}</p>
      <div v-if="replacements[id]" class="row">
        <strong>改用 {{ taskLabel(replacements[id]) }}</strong>
        <button @click="pick(id)">撤回</button>
      </div>
      <div v-else class="row">
        <button v-if="gap.existing_id && available(gap.existing_id)" @click="pick(id, gap.existing_id)">
          使用 {{ taskLabel(gap.existing_id) }}
        </button>
        <button @click="query = ''; picking = picking === id ? undefined : id">
          {{ picking === id ? "收起" : "选择已有任务" }}
        </button>
      </div>
      <div v-if="picking === id" class="matches">
        <input type="search" :aria-label="'替换前置 ' + number(id)" placeholder="按标题或 #编号查找" v-model="query" />
        <button v-for="task in matches" :key="task.id" @click="pick(id, task.id)">
          {{ taskLabel(task.id) }}
        </button>
        <span v-if="!matches.length">暂无匹配任务</span>
      </div>
    </div>
    <label v-if="missing.some(m => !replacements[m.dependency_id])">
      <input type="checkbox" v-model="release" /> 仅在新计划中解除其余未匹配的前置关系
    </label>
  </section>
</template>

<style scoped>
section, .gap, .matches { display: grid; gap: 8px; min-width: 0; }
section { font-size: 13px; }
.gap { background: var(--surface-2); padding: 10px; border-radius: var(--radius); }
.row { display: flex; gap: 10px; flex-wrap: wrap; justify-content: space-between; }
button { color: var(--primary); padding: 4px 0; text-align: left; overflow-wrap: anywhere; }
button:hover { text-decoration: underline; }
.matches { max-height: 210px; overflow: auto; }
</style>
