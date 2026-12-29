<script setup lang="ts">
import { taskNumber } from "../taskNumber";
import { ref } from "vue";
import type { Task } from "../types";
import { useTasks } from "../composables/useTasks";
import { useWorkspace } from "../composables/useWorkspace";
import { useToast } from "../composables/useToast";

const props = defineProps<{ rows: Task[]; forceOpen?: boolean }>();
const emit = defineEmits<{ edit: [task: Task] }>();

const { toggleTaskDone, deleteTask } = useTasks();
const { applyBatch } = useWorkspace();
const toast = useToast();
const busy = ref(false);
async function archiveDone() {
  if (busy.value) return;
  const rows = props.rows.slice(0, 100);
  busy.value = true;
  try {
    await applyBatch(rows.map(t => ({ action: "update", id: t.id, archived: true, expected_updated_at: t.updated_at })));
    toast.show(`已归档 ${rows.length} 项，可在「任务组 → 已完成历史」中查阅`);
  } catch (err) { toast.showError("归档失败", err); }
  finally { busy.value = false; }
}
const expanded = ref(false);
</script>

<template>
  <div class="done-drawer">
    <div class="done-bar">
      <button
        class="done-toggle"
        :aria-expanded="expanded || !!forceOpen"
        @click="expanded = !expanded"
      >
        <span class="done-arrow" :class="{ open: expanded || !!forceOpen }">▸</span>
        已完成 {{ rows.length }}
      </button>
      <button class="done-clear" title="归档当前列表的已完成任务" :disabled="busy" @click="archiveDone">归档{{ rows.length > 100 ? "前 100 项" : "" }}</button>
    </div>
    <div v-if="expanded || forceOpen" class="done-list">
      <div v-for="t in rows" :key="t.id" class="done-item">
        <button class="done-check" title="恢复为未完成" @click="toggleTaskDone(t.id)">✓</button>
        <button class="done-title" :title="t.title" @click="emit('edit', t)">#{{ taskNumber(t) }} {{ t.title }}</button>
        <span v-if="t.note_count">备注 {{ t.note_count }}</span>
        <button class="done-del" title="移入回收站" @click="deleteTask(t.id)">×</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.done-drawer {
  flex-shrink: 0;
  border-top: 1px solid var(--border-light);
  background: var(--surface-2);
}
.done-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 10px;
}
.done-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.done-toggle:hover { color: var(--text-secondary); }
.done-arrow { display: inline-block; transition: transform var(--dur-fast) var(--ease); }
.done-arrow.open { transform: rotate(90deg); }
.done-clear {
  font-size: 11px;
  color: var(--text-muted);
  opacity: 0;
  padding: 1px 6px;
  border-radius: 4px;
  transition: opacity var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.done-drawer:hover .done-clear,
.done-drawer:focus-within .done-clear { opacity: 1; }
.done-clear:hover { color: var(--danger); }
@media (max-width: 720px) {
  .done-bar { padding: 4px; flex-wrap: wrap; }
  .done-clear { opacity: 1; }
}
.done-list {
  max-height: 120px;
  overflow-y: auto;
  padding: 0 10px 6px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.done-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
  padding: 2px 4px;
  border-radius: 4px;
}
.done-item:hover { background: var(--surface); }
.done-check {
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: var(--success);
  color: #fff;
  font-size: 10px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  opacity: 0.7;
}
.done-check:hover { opacity: 1; }
.done-title {
  text-align: left; color: inherit;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-decoration: line-through;
}
.done-del {
  font-size: 13px;
  color: var(--text-muted);
  opacity: 0;
  padding: 0 4px;
}
.done-item:hover .done-del { opacity: 1; }
.done-del:hover { color: var(--danger); }
</style>
