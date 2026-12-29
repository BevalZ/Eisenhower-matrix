<script setup lang="ts">
import { computed, ref } from "vue";
import { useTasks } from "../composables/useTasks";
import { useTaskMutations } from "../composables/useTaskMutations";
import { useBatchActions } from "../composables/useBatchActions";
import { useToast } from "../composables/useToast";
import { clampIndex, naturalIndex, planDrop, type TaskMove } from "../ordering";
import { QUADRANT_META, type Quadrant } from "../types";

import { useGroupOptions, useWorkspace } from "../composables/useWorkspace";
import { onBoard } from "../taskWorkspace";

const props = defineProps<{
  selectedIds: number[];
}>();

const emit = defineEmits<{
  clear: [];
}>();

const { tasks, tasksByQuadrant, reorderTasks, toggleTaskDone } = useTasks();
const { updateTask } = useTaskMutations();
const { deleteTasksBatch } = useBatchActions();
const { show, showError } = useToast();
const busy = ref(false);
const { applyBatch } = useWorkspace();
const groups = useGroupOptions();
const destination = ref("");
const newGroupName = ref("");
async function moveToGroup() {
  const group = destination.value;
  if (!group) return;
  const title = group === "@new" ? newGroupName.value.trim() : undefined;
  if (group === "@new" && !title) return;
  busy.value = true;
  try {
    const ops: object[] = selectedTasks.value.map(t => ({ action: "move_to_group", id: t.id,
      expected_updated_at: t.updated_at, group_id: group === "none" ? null : group }));
    if (title) ops.unshift({ action: "create_group", title });
    await applyBatch(ops);
    show("任务组已更新");
    emit("clear");
  } catch (err) { showError("移组失败", err); }
  finally { busy.value = false; }
}

const selectedTasks = computed(() => {
  const idSet = new Set(props.selectedIds);
  return tasks.value.filter((t) => onBoard(t) && idSet.has(t.id));
});

const undoneCount = computed(() => selectedTasks.value.filter((t) => !t.done).length);

async function batchMove(q: Quadrant) {
  const list = selectedTasks.value.filter((t) => t.quadrant !== q);
  if (!list.length) {
    emit("clear");
    return;
  }
  busy.value = true;
  try {
    const dest = [...tasksByQuadrant(q)];
    const moves: TaskMove[] = [];
    for (const task of list) {
      const idx = clampIndex(dest, task.done, naturalIndex(dest, task));
      moves.push(...planDrop(task, q, dest, idx));
      dest.splice(idx, 0, { ...task, quadrant: q });
    }
    if (moves.length) await reorderTasks(moves);
    show(`已将 ${list.length} 项移至「${QUADRANT_META[q].name}」`);
    emit("clear");
  } catch (err) {
    showError("批量移动失败", err);
  } finally {
    busy.value = false;
  }
}

function targetDueAt(daysFromToday: number): number {
  const d = new Date();
  d.setDate(d.getDate() + daysFromToday);
  d.setHours(18, 0, 0, 0);
  return d.getTime();
}

async function batchPostpone(days: number, label: string) {
  const list = selectedTasks.value.filter((t) => !t.done);
  if (!list.length) {
    emit("clear");
    return;
  }
  busy.value = true;
  try {
    const due = targetDueAt(days);
    for (const t of list) {
      await updateTask({
        id: t.id,
        title: t.title,
        description: t.description,
        quadrant: t.quadrant,
        priority: t.priority,
        due_at: due,
        recurrence: t.recurrence ?? null,
      });
    }
    show(`已将 ${list.length} 项截止时间推迟至${label}`);
    emit("clear");
  } catch (err) {
    showError("批量推迟失败", err);
  } finally {
    busy.value = false;
  }
}

async function batchComplete() {
  const list = selectedTasks.value.filter((t) => !t.done);
  if (!list.length) {
    emit("clear");
    return;
  }
  busy.value = true;
  try {
    for (const t of list) {
      await toggleTaskDone(t.id);
    }
    show(`已完成 ${list.filter(t => t.done).length} 项任务`);
    emit("clear");
  } catch (err) {
    showError("批量完成失败", err);
  } finally {
    busy.value = false;
  }
}

async function batchDelete() {
  const ids = selectedTasks.value.map((t) => t.id);
  if (!ids.length) return;
  busy.value = true;
  try {
    await deleteTasksBatch(ids);
    emit("clear");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="batch-bar" role="toolbar" aria-label="批量操作">
    <span class="batch-count">已选 <strong>{{ selectedTasks.length }}</strong> 项</span>
    <div class="batch-group">
      <span class="batch-label">移至</span>
      <button
        v-for="q in ([1, 2, 3, 4] as Quadrant[])"
        :key="q"
        type="button"
        class="batch-btn q-btn"
        :style="{ '--q-color': QUADRANT_META[q].color, '--q-light': QUADRANT_META[q].bg }"
        :disabled="busy"
        :title="`移至${QUADRANT_META[q].name}`"
        @click="batchMove(q)"
      >Q{{ q }}</button>
    </div>
    <select class="batch-btn" style="width:auto;max-width:145px" aria-label="批量移组" :disabled="busy" v-model="destination" @change="destination !== '@new' && moveToGroup()">
      <option value="">移至任务组</option>
      <option value="@new">＋ 新建并移入</option>
      <option value="none">移出任务组</option>
      <option v-for="g in groups" :key="g.uid" :value="g.uid">{{ g.name }}</option>
    </select>
    <form v-if="destination==='@new'" class="batch-group" @submit.prevent="moveToGroup">
      <input v-model="newGroupName" type="text" maxlength="100" aria-label="新组名称" placeholder="新组名称" />
      <button class="batch-btn" :disabled="busy || !newGroupName.trim()">建组并移入</button>
    </form>
    <span class="sep" aria-hidden="true"></span>
    <div class="batch-group">
      <button type="button" class="batch-btn" :disabled="busy || !undoneCount" @click="batchPostpone(1, '明天 18:00')">推迟明天</button>
      <button type="button" class="batch-btn" :disabled="busy || !undoneCount" @click="batchPostpone(7, '下周 18:00')">推迟下周</button>
      <button type="button" class="batch-btn" :disabled="busy || !undoneCount" @click="batchComplete">标记完成</button>
      <button type="button" class="batch-btn danger" :disabled="busy" @click="batchDelete">删除</button>
    </div>
    <button type="button" class="batch-btn clear-btn" :disabled="busy" @click="emit('clear')">取消选择</button>
  </div>
</template>

<style scoped>
.batch-bar {
  position: fixed;
  width: max-content; max-width: 95vw;
  left: 50%;
  bottom: 20px;
  transform: translateX(-50%);
  z-index: 80;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-lg);
}
.batch-group input { width:135px; padding:5px 8px; font-size:12px; }
.batch-count {
  font-size: 12.5px;
  color: var(--text);
  white-space: nowrap;
}
.batch-group {
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  gap: 4px;
}
.batch-label {
  font-size: 12px;
  color: var(--text-muted);
  margin-right: 2px;
}
.sep {
  width: 1px;
  height: 16px;
  background: var(--border-light);
}
.batch-btn {
  padding: 4px 9px;
  border-radius: 6px;
  font-size: 12px;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  transition: all var(--dur-fast) var(--ease);
}
.batch-btn:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary);
}
.batch-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.q-btn:hover:not(:disabled) {
  border-color: var(--q-color);
  background: var(--q-light);
  color: var(--q-color);
}
.batch-btn.danger:hover:not(:disabled) {
  border-color: var(--danger);
  background: var(--danger-light);
  color: var(--danger);
}
.clear-btn {
  background: transparent;
  border-color: transparent;
  color: var(--text-muted);
}
.clear-btn:hover:not(:disabled) {
  background: var(--surface-2);
  color: var(--text);
}
</style>
