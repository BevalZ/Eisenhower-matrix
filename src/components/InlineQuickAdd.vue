<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";
import { parseQuickCapture } from "../quickCapture";
import { useTaskMutations } from "../composables/useTaskMutations";
import { useToast } from "../composables/useToast";
import { taskNumber } from "../taskNumber";
import type { TaskGroup } from "../taskWorkspace";
import { UNSCORED, type Quadrant, type Task } from "../types";

const props = defineProps<{ quadrant: Quadrant; group?: TaskGroup; parent?: Task }>();
const emit = defineEmits<{ close: [child?: Task]; "open-wizard": [] }>();

const { createTask } = useTaskMutations();
const { showError } = useToast();
const text = defineModel<string>({ default: "" });
const saving = ref(false);
const inputEl = ref<HTMLInputElement | null>(null);

const INLINE_PRIORITY: Record<Quadrant, number> = { 1: 85, 2: 65, 3: 45, 4: 25 };

async function focusInput() {
  await nextTick();
  inputEl.value?.focus();
}

onMounted(() => void focusInput());

function onBlur() {
  if (!props.parent && !text.value.trim() && !saving.value) emit("close");
}

async function submit() {
  const raw = text.value.trim();
  if (!raw || saving.value) return;
  saving.value = true;
  try {
    const parsed = parseQuickCapture(raw);
    const targetQ: Quadrant = parsed.quadrant ?? props.quadrant;
    const created = await createTask({
      group_id: props.parent?.group_id ?? props.group?.uid,
      parent_id: props.parent?.id,
      title: parsed.title || raw,
      description: "",
      quadrant: targetQ,
      priority: INLINE_PRIORITY[targetQ],
      importance_score: UNSCORED,
      urgency_score: UNSCORED,
      due_at: parsed.dueAt,
      recurrence: parsed.recurrence,
    });
    text.value = "";
    if (props.parent) emit("close", created);
  } catch (err) {
    showError("添加任务失败", err);
  } finally {
    saving.value = false;
    await focusInput();
  }
}

defineExpose({ focusInput });
</script>

<template>
  <form class="inline-add" @submit.prevent="submit">
    <div v-if="parent" class="parent">
      <span :title="parent.title">添加子任务 · #{{ taskNumber(parent) }} {{ parent.title }}</span>
      <button type="button" aria-label="取消添加子任务" :disabled="saving" @click="emit('close')">×</button>
    </div>
    <input
      ref="inputEl"
      v-model="text"
      class="inline-input"
      type="text"
      :disabled="saving"
      :aria-label="parent ? '子任务标题' : '任务标题'"
      :placeholder="parent ? '子任务标题' : group ? '添加到「' + group.name + '」' : '写下任务，回车添加（可带 明天 18:00、每周）…'"
      @keydown.esc.stop.prevent="emit('close')"
      @blur="onBlur"
    />
    <button v-if="parent" type="submit" class="inline-ai" :disabled="saving || !text.trim()">添加</button>
    <button
      v-else
      type="button"
      class="inline-ai"
      title="拿不准象限？打开 AI 帮分向导"
      @mousedown.prevent="emit('open-wizard')"
    >AI</button>
  </form>
</template>

<style scoped>
.inline-add {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border-light);
  background: var(--surface);
  flex-shrink: 0;
}
.parent {
  flex: 0 0 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  color: var(--text-secondary);
  font-size: 12px;
}
.parent span { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.parent button { width: 22px; height: 22px; font-size: 16px; color: inherit; }
.inline-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  padding: 4px 2px;
}
.inline-ai {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 6px;
  color: var(--text-muted);
  background: var(--surface-2);
  border: 1px solid var(--border-light);
}
.inline-ai:hover { color: var(--primary); border-color: var(--primary); }
</style>
