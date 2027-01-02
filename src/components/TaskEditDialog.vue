<script setup lang="ts">
import { blockers } from "../../agent/insights.mjs";
import TaskNotes from "./TaskNotes.vue";
import { numberOf, taskNumber } from "../taskNumber";
import { useWorkspace, type Workspace } from "../composables/useWorkspace";
import { useTasks } from "../composables/useTasks";
import { confirmCompletion, stage, statusEnglish, statusNames } from "../taskWorkspace";
import TaskLinksEditor from "./TaskLinksEditor.vue";
import type { TaskLinks } from "../types";
import { computed, onMounted, reactive, ref } from "vue";
import { QUADRANT_META, type Quadrant, type Task } from "../types";
import { fromLocalInput, toLocalInput } from "../dueInput";
import {
  RECURRENCE_OPTIONS,
  buildRecurrenceValue,
  parseRecurrenceState,
} from "../recurrence";
import { useTaskMutations } from "../composables/useTaskMutations";

const props = defineProps<{ task: Task }>();
const emit = defineEmits<{ close: [] }>();
const { updateTask } = useTaskMutations();
const { taskIndex } = useTasks();
const showChain = ref(false);
const chain = computed(() => blockers(taskIndex.value, props.task.id));
const origin = computed(() => props.task.origin_id ? taskIndex.value.get(props.task.origin_id) : undefined);
const { loadWorkspace } = useWorkspace();
const data = ref<Workspace>({ groups: [], notes: [], events: [] });
const notes = ref<InstanceType<typeof TaskNotes>>();
const version = props.task.updated_at;
const originalStatus = stage(props.task);
const originalGroup = props.task.group_id ?? null;
const loadError = ref("");
async function reload() {
  try {
    data.value = await loadWorkspace(props.task.id);
    loadError.value = "";
  } catch (err) { loadError.value = String(err); }
}
function discardDraft() {
  return !notes.value?.isDirty() || window.confirm("有尚未保存的备注，确定放弃？");
}
function close() {
  if (!saving.value && discardDraft()) emit("close");
}

const recInit = parseRecurrenceState(props.task.recurrence);
const links = ref<TaskLinks>({});
const form = reactive({
  status: originalStatus,
  group: originalGroup,
  archived: props.task.archived_at != null,
  title: props.task.title,
  description: props.task.description,
  quadrant: props.task.quadrant as Quadrant,
  priority: props.task.priority,
  due: toLocalInput(props.task.due_at),
  recPreset: recInit.preset,
  recDays: recInit.customDays,
});
const error = ref("");
const saving = ref(false);
const titleInput = ref<HTMLInputElement>();
// Same 2×2 arrangement as the board: important on top, urgent on the right.
const pickerOrder: Quadrant[] = [2, 1, 4, 3];

onMounted(() => { titleInput.value?.focus(); void reload(); });

async function save() {
  if (saving.value) return;
  const title = form.title.trim();
  const priority = Number(form.priority);
  if (!title) {
    error.value = "标题不能为空";
    return;
  }
  if (!Number.isFinite(priority) || priority < 0 || priority > 100) {
    error.value = "优先级需要是 0 到 100 之间的数字";
    return;
  }
  if (originalStatus !== "done" && form.status === "done") {
    const deps = links.value.depends_on_ids ?? props.task.plan?.depends_on_ids ?? [];
    const children = (props.task.plan?.child_ids ?? []).filter(id => taskIndex.value.get(id)?.status !== "canceled");
    const pending = [...new Set([...deps,...children])].filter(id => !taskIndex.value.get(id)?.done);
    if (pending.length && !confirmCompletion(props.task, pending.length)) return;
  }
  if (!discardDraft()) return;
  saving.value = true;
  error.value = "";
  try {
    await updateTask({
      ...links.value,
      id: props.task.id,
      expected_updated_at: version,
      ...(form.status !== originalStatus ? { status: form.status } : {}),
      ...(form.group !== originalGroup ? { group_id: form.group } : {}),
      ...(["done","canceled"].includes(form.status) && form.archived !== (props.task.archived_at != null)
        ? { archived: form.archived } : {}),
      title,
      description: form.description.trim(),
      quadrant: form.quadrant,
      priority,
      due_at: fromLocalInput(form.due),
      recurrence: buildRecurrenceValue(form.recPreset, form.recDays),
    });
    emit("close");
  } catch (err) {
    error.value = `保存失败：${err}`;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="overlay" @keydown.stop @click.self="close" @keydown.esc.stop="close">
    <form class="dialog anim-popIn" role="dialog" aria-modal="true" aria-labelledby="edit-title" @submit.prevent="save">
      <div class="head">
        <h3 id="edit-title">任务详情 <small :title="'#' + taskNumber(task)">#{{ taskNumber(task) }}</small></h3>
        <button type="button" class="jump" @click="notes?.focus()">写备注</button>
        <button type="button" class="close-btn" aria-label="关闭" @click="close">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l8 8M11 3l-8 8"/></svg>
        </button>
      </div>
      <p v-if="loadError" class="error" role="alert">详情读取失败 · {{ loadError }} <button type="button" @click="reload">重试</button></p>
      <div class="columns">
      <div class="fields">
      <label class="field">
        <span>标题</span>
        <input ref="titleInput" v-model="form.title" type="text" maxlength="2000" />
      </label>
      <label class="field">
        <span>描述</span>
        <textarea v-model="form.description" rows="3" maxlength="20000"></textarea>
      </label>
      <div class="pair">
        <label class="field"><span>执行状态</span>
          <select v-model="form.status">
            <option v-for="(label, key) in statusNames" :value="key" :key="key">{{ label }} · {{ statusEnglish[key] }}</option>
          </select>
        </label>
        <label class="field"><span>任务组</span>
          <select v-model="form.group">
            <option :value="null">未分组</option>
            <option v-for="g in data.groups.filter(g => !g.archived_at || g.uid === originalGroup)" :key="g.uid" :value="g.uid">
              {{ g.name }}{{ g.archived_at ? "（已归档）" : "" }}
            </option>
          </select>
        </label>
      </div>
      <p v-if="task.plan?.blocked_by_ids.length" class="blocked">
        {{ task.plan.canceled_dependency_ids?.length ? "前置已取消，需处理" : "受阻" }} ·
        {{ task.plan.blocked_by_ids.map(id => '#' + numberOf(taskIndex, id) + ' ' + (taskIndex.get(id)?.title ?? '')).join('、') }}
      </p>
      <details v-if="task.plan?.blocked_by_ids.length || task.plan?.related_ids.length || ['waiting','in_review'].includes(originalStatus)"
        class="source origin" @toggle="showChain = ($event.target as HTMLDetailsElement).open">
        <summary>查看阻塞链与关联 · 已保存的状态</summary>
        <template v-if="showChain">
          <p v-for="n in chain.nodes" :key="n.id">
            #{{ n.display_id }} {{ n.title }} · {{ statusNames[n.status] }}
            <template v-if="n.actionable"> · 可推进</template>
            <template v-if="n.reasons.includes('archived')"> · 已归档</template>
          </p>
          <p v-for="e in chain.edges" :key="e.from + '-' + e.to">
            #{{ numberOf(taskIndex, e.from) }} 等待{{ e.kind === 'child' ? '子任务' : '前置' }} #{{ numberOf(taskIndex, e.to) }}
            <template v-if="e.kind === 'canceled_dependency'"> · 已取消，请决定是否更换或解除前置</template>
          </p>
          <p v-if="chain.related_ids.length">仅关联，不阻塞 · {{ chain.related_ids.map(id => '#' + numberOf(taskIndex, id)).join('、') }}</p>
          <p v-if="chain.truncated || chain.missing_ids.length">仅展示部分链路，可打开相关任务继续查看。</p>
        </template>
      </details>
      <details v-if="origin" class="source origin">
        <summary>查看原任务 · #{{ taskNumber(origin) }} {{ origin.title }}</summary>
        <p>{{ statusNames[stage(origin)] }} · Q{{ origin.quadrant }}
          <template v-if="origin.completed_at"> · {{ new Date(origin.completed_at).toLocaleDateString() }} 完成</template>
          <template v-if="origin.group_id"> · {{ data.groups.find(g => g.uid === origin?.group_id)?.name ?? "原组不可用" }}</template>
        </p>
        <p v-if="origin.description">{{ origin.description }}</p>
      </details>
      <p v-else-if="task.has_origin" class="source">来源 · 原记录不可用</p>
      <label v-if="form.status === 'done' || form.status === 'canceled'" class="source">
        <input v-model="form.archived" type="checkbox" /> 归档，保留在历史中
      </label>
      <fieldset class="field">
        <legend>象限</legend>
        <div class="picker">
          <label
            v-for="q in pickerOrder"
            :key="q"
            class="pick"
            :class="{ active: form.quadrant === q }"
            :style="{ '--q-color': QUADRANT_META[q].color, '--q-light': QUADRANT_META[q].bg }"
          >
            <input v-model="form.quadrant" type="radio" name="quadrant" :value="q" class="sr-only" />
            <span class="pick-name">{{ QUADRANT_META[q].name }}</span>
            <span class="pick-sub">{{ QUADRANT_META[q].subtitle }}</span>
          </label>
        </div>
      </fieldset>
      <label class="field">
        <span>优先级（0-100，决定象限内同级任务的顺序）</span>
        <input v-model.number="form.priority" type="number" min="0" max="100" step="any" />
      </label>
      <label class="field">
        <span>截止时间（可选，临近时会提醒并建议移到紧急象限）</span>
        <div class="due-row">
          <input v-model="form.due" type="datetime-local" />
          <button v-if="form.due" type="button" class="btn btn-ghost btn-sm" @click="form.due = ''">清除</button>
        </div>
      </label>
      <label class="field">
        <span>重复周期（完成后自动生成下一次实例）</span>
        <div class="due-row">
          <select v-model="form.recPreset">
            <option v-for="opt in RECURRENCE_OPTIONS" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
          <input
            v-if="form.recPreset === 'custom'"
            v-model.number="form.recDays"
            type="number"
            min="1"
            max="365"
            class="days-input"
            aria-label="间隔天数"
          />
          <span v-if="form.recPreset === 'custom'" class="unit">天</span>
        </div>
      </label>
      <TaskLinksEditor v-model="links" :task="task" />
      </div>
      <TaskNotes ref="notes" :task-id="task.id" :done="task.done" :notes="data.notes" :events="data.events" @refresh="reload" />
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button type="button" class="btn btn-ghost" @click="close">取消</button>
        <button type="submit" class="btn btn-primary" :disabled="saving">{{ saving ? "保存中…" : "保存" }}</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
}
.dialog {
  width: min(850px, 95vw);
  max-height: 92vh;
  max-height: 92dvh;
  overflow-y: auto;
  background: var(--surface);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  padding: 18px 22px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.columns { display: grid; grid-template-columns: minmax(0,1.25fr) minmax(0,1fr); min-height: 0; gap: 18px; }
.fields, .notes { min-width: 0; overflow-y: auto; overscroll-behavior: contain; padding: 3px 8px 8px 3px; }
.fields { display: flex; flex-direction: column; gap: 12px; }
.notes { border-left: 1px solid var(--border-light); padding-left: 16px; }
.pair { display: grid; grid-template-columns: minmax(0,1.3fr) minmax(0,1fr); gap: 10px; }
.field { min-width: 0; }
small, .source { font-size: 12px; color: var(--text-secondary); font-weight: 400; }
.origin { padding: 8px; border-radius: var(--radius-sm); background: var(--surface-2); overflow-wrap: anywhere; }
.origin summary { cursor: pointer; color: var(--primary); }
.origin p { white-space: pre-wrap; user-select: text; margin-top: 6px; }
.blocked { background: var(--warning-light); padding: 8px; font-size: 12px; border-radius: var(--radius-sm); overflow-wrap: anywhere; }
.head, .actions { flex-shrink: 0; }
@media (max-width: 700px) {
  .dialog { padding: 14px; }
  .columns { display: flex; flex-direction: column; overflow-y: auto; }
  .fields, .notes { flex: none; overflow-y: visible; }
  .notes { padding: 0; border-left: none; }
  .pair { grid-template-columns: 1fr; }
  .due-row input { min-width: 0; }
}
.jump, .close-btn { flex-shrink: 0; }
.jump { color: var(--primary); margin-left: auto; margin-right: 10px; font-size: 13px; }
.head { display: flex; align-items: center; justify-content: space-between; }
h3 { display: flex; align-items: baseline; gap: 6px; min-width: 0; white-space: nowrap; font-size: 16px; font-weight: 700; }
h3 small { overflow-x: auto; user-select: text; margin-right: 8px; }
.close-btn {
  display: flex; align-items: center; justify-content: center;
  width: 28px; height: 28px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
}
.close-btn:hover { background: var(--surface-2); color: var(--text); }
.field { display: flex; flex-direction: column; gap: 6px; border: none; }
.field > span, legend { font-size: 12px; font-weight: 500; color: var(--text-secondary); margin-bottom: 0; }
legend { margin-bottom: 6px; }
.picker { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.pick {
  display: flex; flex-direction: column; gap: 2px;
  padding: 8px 10px;
  border: 1.5px solid var(--border);
  border-radius: var(--radius);
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
}
.pick:hover { border-color: var(--q-color); }
.pick.active { border-color: var(--q-color); background: var(--q-light); }
.pick:focus-within { outline: 2px solid var(--q-color); outline-offset: 1px; }
.pick-name { font-size: 13px; font-weight: 600; color: var(--q-color); }
.pick-sub { font-size: 11px; color: var(--text-muted); }
.error { font-size: 12px; color: var(--danger); }
.due-row { display: flex; gap: 8px; align-items: center; }
.days-input { width: 84px; }
.unit { font-size: 12px; color: var(--text-secondary); }

.actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
</style>
