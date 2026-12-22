<script setup lang="ts">
import { ref } from "vue";
import type { Task } from "../types";
import { useTasks } from "../composables/useTasks";
import { useTaskMutations } from "../composables/useTaskMutations";

defineProps<{ rows: Task[]; forceOpen?: boolean }>();
const emit = defineEmits<{ edit: [task: Task] }>();

const { toggleTaskDone, deleteTask } = useTasks();
const { clearDone } = useTaskMutations();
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
      <button class="done-clear" title="清除全部已完成（可撤销）" @click="clearDone">清除</button>
    </div>
    <div v-if="expanded || forceOpen" class="done-list">
      <div v-for="t in rows" :key="t.id" class="done-item">
        <button class="done-check" title="恢复为未完成" @click="toggleTaskDone(t.id)">✓</button>
        <span class="done-title" :title="t.title" @dblclick="emit('edit', t)">{{ t.title }}</span>
        <button class="done-del" title="删除" @click="deleteTask(t.id)">×</button>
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
