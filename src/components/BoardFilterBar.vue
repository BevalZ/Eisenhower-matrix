<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import {
  buildBoardFilterPredicate,
  emptyBoardFilter,
  isBoardFilterActive,
} from "../boardFilter";
import { useTasks } from "../composables/useTasks";
import { QUADRANT_META, type Quadrant, type Task } from "../types";

const emit = defineEmits<{
  change: [predicate: ((task: Task) => boolean) | null];
  "select-matched": [ids: number[]];
  close: [];
}>();

import { onBoard, statusNames, type TaskGroup } from "../taskWorkspace";
import { useGroupOptions } from "../composables/useWorkspace";
const { tasks: allTasks } = useTasks();
const tasks = computed(() => allTasks.value.filter(onBoard));
const group = defineModel<TaskGroup>("group");
const groups = useGroupOptions();
const filter = reactive({ ...emptyBoardFilter(), group: group.value?.uid ?? "" });
watch(groups, rows => {
  if (filter.group && filter.group !== "none" && !rows.some(g => g.uid === filter.group)) filter.group = "";
});
watch(() => filter.group, uid => { group.value = groups.value.find(g => g.uid === uid); });
const inputEl = ref<HTMLInputElement>();

const active = computed(() => isBoardFilterActive(filter));
const predicate = computed(() => buildBoardFilterPredicate(filter, Date.now()));
const matchCount = computed(() => {
  const fn = predicate.value;
  if (!fn) return tasks.value.length;
  let count = 0;
  for (const t of tasks.value) if (fn(t)) count++;
  return count;
});

watch(
  predicate,
  (fn) => emit("change", fn),
  { immediate: true },
);

function focusInput() {
  inputEl.value?.focus();
  inputEl.value?.select();
}

function reset() {
  Object.assign(filter, emptyBoardFilter());
  focusInput();
}

function toggleQuadrant(q: Quadrant) {
  filter.quadrant = filter.quadrant === q ? null : q;
}

function selectMatched() {
  const fn = predicate.value;
  const ids = (fn ? tasks.value.filter(fn) : tasks.value).map((t) => t.id);
  emit("select-matched", ids);
}

function closeBar() {
  Object.assign(filter, emptyBoardFilter());
  emit("change", null);
  emit("close");
}

onMounted(() => { if (!filter.group) focusInput(); });
onUnmounted(() => emit("change", null));

defineExpose({ focusInput });
</script>

<template>
  <div class="filter-bar" role="search" aria-label="快捷搜索与过滤" @keydown.esc.stop.prevent="closeBar">
    <div class="search-wrap">
      <svg class="search-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
        <circle cx="7" cy="7" r="4.8" />
        <path d="M10.8 10.8L14 14" />
      </svg>
      <input
        ref="inputEl"
        v-model="filter.query"
        type="text"
        class="search-input"
        placeholder="搜索标题、描述或 #编号（如 #14.1）…"
        aria-label="搜索任务关键词"
      />
      <button
        v-if="filter.query"
        type="button"
        class="clear-x"
        aria-label="清空关键词"
        @click="filter.query = ''; focusInput()"
      >×</button>
    </div>

    <div class="chips">
      <button
        type="button"
        class="chip"
        :class="{ active: filter.onlyUndone }"
        :aria-pressed="filter.onlyUndone"
        @click="filter.onlyUndone = !filter.onlyUndone"
      >只看未完成</button>
      <button
        type="button"
        class="chip"
        :class="{ active: filter.dueTodayOrOverdue }"
        :aria-pressed="filter.dueTodayOrOverdue"
        @click="filter.dueTodayOrOverdue = !filter.dueTodayOrOverdue"
      >今日或逾期</button>
      <select v-model="filter.status" class="chip" aria-label="执行状态" :class="{ active: filter.status }">
        <option value="">全部状态</option>
        <template v-for="(label,key) in statusNames" :key="key">
          <option v-if="key !== 'canceled'" :value="key">{{ label }}</option>
        </template>
      </select>
      <select v-if="groups.length" v-model="filter.group" class="chip" aria-label="筛选任务组" :class="{ active: filter.group }">
        <option value="">全部任务组</option><option value="none">未分组</option>
        <option v-for="g in groups" :key="g.uid" :value="g.uid">{{ g.name }}</option>
      </select>
      <select v-model="filter.readiness"
        aria-label="推进条件" class="chip" :class="{ active: filter.readiness !== 'all' }">
        <option value="all">推进条件</option>
        <option value="actionable">可推进</option>
        <option value="ready">无等待项</option>
        <option value="blocked">有阻塞</option>
      </select>
      <span class="sep" aria-hidden="true"></span>
      <button
        v-for="q in ([1, 2, 3, 4] as Quadrant[])"
        :key="q"
        type="button"
        class="chip q-chip"
        :class="{ active: filter.quadrant === q }"
        :style="{ '--q-color': QUADRANT_META[q].color, '--q-light': QUADRANT_META[q].bg }"
        :aria-pressed="filter.quadrant === q"
        :title="QUADRANT_META[q].name"
        @click="toggleQuadrant(q)"
      >Q{{ q }}</button>
    </div>

    <div class="bar-right">
      <span class="match-stat" :class="{ active }">
        {{ active ? `${matchCount} / ${tasks.length}` : `共 ${tasks.length} 项` }}
      </span>
      <button v-if="matchCount > 0" type="button" class="btn btn-ghost btn-sm" title="选中当前显示的全部任务进行批量操作（也可按住 Ctrl/Cmd 点击单张卡片多选）" @click="selectMatched">全选结果</button>
      <button v-if="active" type="button" class="btn btn-ghost btn-sm" @click="reset">重置</button>
      <button type="button" class="close-btn" title="关闭筛选（Esc）" aria-label="关闭筛选" @click="closeBar">
        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <path d="M3 3l8 8M11 3l-8 8" />
        </svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
.filter-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding: 8px 16px;
  background: var(--surface);
  border-bottom: 1px solid var(--border-light);
}
.search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 220px;
  min-width: 180px;
  max-width: 360px;
}
.search-icon {
  position: absolute;
  left: 10px;
  color: var(--text-muted);
  pointer-events: none;
}
.search-input {
  width: 100%;
  padding: 5px 26px 5px 30px;
  font-size: 13px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
}
.search-input:focus {
  outline: none;
  border-color: var(--primary);
  background: var(--surface);
}
.clear-x {
  position: absolute;
  right: 6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  font-size: 13px;
  line-height: 1;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
}
.clear-x:hover {
  background: var(--border-light);
  color: var(--text);
}
.chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.sep {
  width: 1px;
  height: 16px;
  background: var(--border-light);
  margin: 0 2px;
}
.chip {
  padding: 4px 10px;
  font-size: 12px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-secondary);
  transition: all var(--dur-fast) var(--ease);
}
select.chip { width: auto; max-width: 155px; }
.chip:hover {
  border-color: var(--primary);
  color: var(--primary);
}
.chip.active {
  background: var(--primary-light);
  border-color: var(--primary);
  color: var(--primary);
  font-weight: 600;
}
.q-chip.active {
  background: var(--q-light);
  border-color: var(--q-color);
  color: var(--q-color);
}
.bar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.match-stat {
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
}
.match-stat.active {
  color: var(--primary);
  font-weight: 600;
}
.close-btn {
  width: 26px;
  height: 26px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
}
.close-btn:hover {
  background: var(--surface-2);
  color: var(--text);
}
@media (max-width: 720px) {
  .filter-bar { padding: 6px 8px; gap: 5px; max-height: 36dvh; overflow-y: auto; }
  .chips { gap: 4px; }
  .chip { padding: 4px 7px; }
  .bar-right { gap: 5px; flex-wrap: wrap; }
}
</style>
