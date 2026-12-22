<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";
import { parseQuickCapture } from "../quickCapture";
import { useTaskMutations } from "../composables/useTaskMutations";
import type { Quadrant } from "../types";

const props = defineProps<{ quadrant: Quadrant }>();
const emit = defineEmits<{ close: []; "open-wizard": [] }>();

const { createTask } = useTaskMutations();
const text = ref("");
const saving = ref(false);
const inputEl = ref<HTMLInputElement | null>(null);

const DEFAULT_SCORES: Record<Quadrant, [number, number, number]> = {
  1: [85, 4.5, 4.5],
  2: [65, 4.5, 2.0],
  3: [45, 2.0, 4.5],
  4: [25, 2.0, 2.0],
};

async function focusInput() {
  await nextTick();
  inputEl.value?.focus();
}

onMounted(() => void focusInput());

function onBlur() {
  if (!text.value.trim() && !saving.value) emit("close");
}

async function submit() {
  const raw = text.value.trim();
  if (!raw || saving.value) return;
  saving.value = true;
  try {
    const parsed = parseQuickCapture(raw);
    const targetQ: Quadrant = parsed.quadrant ?? props.quadrant;
    const [priority, imp, urg] = DEFAULT_SCORES[targetQ];
    await createTask({
      title: parsed.title || raw,
      description: "",
      quadrant: targetQ,
      priority,
      importance_score: imp,
      urgency_score: urg,
      due_at: parsed.dueAt,
      recurrence: parsed.recurrence,
    });
    text.value = "";
    await focusInput();
  } finally {
    saving.value = false;
  }
}

defineExpose({ focusInput });
</script>

<template>
  <form class="inline-add" @submit.prevent="submit">
    <input
      ref="inputEl"
      v-model="text"
      class="inline-input"
      type="text"
      :disabled="saving"
      placeholder="写下任务，回车添加（可带 明天 18:00、每周）…"
      @keydown.esc.stop.prevent="emit('close')"
      @blur="onBlur"
    />
    <button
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
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border-light);
  background: var(--surface);
  flex-shrink: 0;
}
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
