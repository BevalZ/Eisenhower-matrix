<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { parseQuickCapture } from "../quickCapture";
import { dueLabel } from "../due";
import { recurrenceLabel } from "../recurrence";
import { useTasks } from "../composables/useTasks";
import { useTaskMutations } from "../composables/useTaskMutations";
import { useToast } from "../composables/useToast";
import { QUADRANT_META, UNSCORED, type ClassificationResult, type Quadrant } from "../types";

import type { TaskGroup } from "../taskWorkspace";
const props = defineProps<{ group?: TaskGroup }>();
const emit = defineEmits<{
  close: [];
  "open-wizard": [];
}>();

const { settings } = useTasks();
const { createTask } = useTaskMutations();
const { show, showError } = useToast();

const raw = ref("");
const manualQuadrant = ref<Quadrant | null>(null);
const useAi = ref(false);
const busy = ref(false);
const inputEl = ref<HTMLInputElement>();

const parsed = computed(() => parseQuickCapture(raw.value));
const effectiveQuadrant = computed<Quadrant>(() => manualQuadrant.value ?? parsed.value.quadrant ?? 2);
const aiReady = computed(() => Boolean(settings.value.api_key_configured));
const duePreview = computed(() => (parsed.value.dueAt != null ? dueLabel(parsed.value.dueAt, Date.now()) : ""));
const recPreview = computed(() => recurrenceLabel(parsed.value.recurrence));

onMounted(() => {
  inputEl.value?.focus();
});

async function submit() {
  const text = raw.value.trim();
  if (!text || busy.value) return;
  busy.value = true;
  try {
    const info = parsed.value;
    let quadrant: Quadrant = manualQuadrant.value ?? info.quadrant ?? 2;
    let importance = UNSCORED;
    let urgency = UNSCORED;
    let priority = quadrant === 1 ? 80 : quadrant === 2 ? 60 : quadrant === 3 ? 40 : 20;

    // Only invoke AI when user opted in and did not explicitly pick a quadrant.
    if (useAi.value && aiReady.value && manualQuadrant.value === null && info.quadrant === null) {
      try {
        const res = await invoke<ClassificationResult>("classify_task", { description: info.title });
        quadrant = res.quadrant;
        importance = res.importance_score;
        urgency = res.urgency_score;
        priority = res.priority;
      } catch {
        /* fallback silently to default quadrant so capture never blocks */
      }
    }

    await createTask({
      group_id: props.group?.uid,
      title: info.title,
      description: "",
      quadrant,
      importance_score: importance,
      urgency_score: urgency,
      priority,
      due_at: info.dueAt,
      recurrence: info.recurrence,
    });
    show(`已加入「${QUADRANT_META[quadrant].name}」`);
    emit("close");
  } catch (err) {
    showError("速记创建失败", err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')" @keydown.esc.stop.prevent="emit('close')">
    <form class="capture-box" @submit.prevent="submit">
      <p v-if="group" class="tip" style="overflow-wrap:anywhere">添加到「{{ group.name }}」</p>
      <div class="input-row">
        <span class="bolt" aria-hidden="true">⚡</span>
        <input
          ref="inputEl"
          v-model="raw"
          type="text"
          class="capture-input"
          placeholder="输入任务，支持「明天」「周五前」「#q1」「每周」「每3天」… 回车创建"
          aria-label="极速录入任务"
        />
        <button type="submit" class="btn btn-primary btn-sm" :disabled="busy || !raw.trim()">
          {{ busy ? "保存中…" : "添加" }}
        </button>
      </div>

      <div class="meta-bar">
        <div class="q-picks">
          <button
            v-for="q in ([1, 2, 3, 4] as Quadrant[])"
            :key="q"
            type="button"
            class="q-pill"
            :class="{ active: effectiveQuadrant === q }"
            :style="{ '--q-color': QUADRANT_META[q].color, '--q-light': QUADRANT_META[q].bg }"
            :title="QUADRANT_META[q].name"
            @click="manualQuadrant = manualQuadrant === q ? null : q"
          >
            Q{{ q }} {{ QUADRANT_META[q].subtitle }}
          </button>
        </div>

        <div class="parsed-tags">
          <span v-if="duePreview" class="chip due">⏰ {{ duePreview }}</span>
          <span v-if="recPreview" class="chip rec">↻ {{ recPreview }}</span>
        </div>
      </div>

      <div class="footer-row">
        <label v-if="aiReady" class="ai-opt">
          <input v-model="useAi" type="checkbox" />
          未指定象限时由 AI 静默归类
        </label>
        <span v-else class="tip">语法示例：<code>周五前 写周报 #q2 每周</code></span>

        <button type="button" class="link-btn" @click="emit('open-wizard')">
          打开完整 AI 向导 →
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 120;
  background: rgba(15, 23, 42, 0.36);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 14vh;
}
.capture-box {
  width: min(620px, calc(100vw - 32px));
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: var(--shadow-lg);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.input-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.bolt {
  font-size: 16px;
  flex-shrink: 0;
}
.capture-input {
  flex: 1;
  font-size: 14.5px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
}
.capture-input:focus {
  outline: none;
  border-color: var(--primary);
  background: var(--surface);
}
.meta-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.q-picks {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.q-pill {
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-secondary);
}
.q-pill.active {
  border-color: var(--q-color);
  background: var(--q-light);
  color: var(--q-color);
  font-weight: 600;
}
.parsed-tags {
  display: flex;
  align-items: center;
  gap: 6px;
}
.chip {
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary);
  font-weight: 500;
}
.footer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 4px;
  border-top: 1px solid var(--border-light);
  font-size: 12px;
  color: var(--text-muted);
}
.ai-opt {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.tip code {
  background: var(--surface-2);
  padding: 1px 5px;
  border-radius: 4px;
}
.link-btn {
  font-size: 12px;
  color: var(--primary);
  background: transparent;
}
.link-btn:hover {
  text-decoration: underline;
}
</style>
