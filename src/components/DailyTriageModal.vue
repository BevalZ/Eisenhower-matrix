<script setup lang="ts">
import { numberOf } from "../taskNumber";
import { computed, onMounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { useTasks } from "../composables/useTasks";
import { useTaskMutations } from "../composables/useTaskMutations";
import { useToast } from "../composables/useToast";
import { usePlatform } from "../composables/usePlatform";
import { dueLabel } from "../due";
import { quickDue } from "../dueInput";
import { clampIndex, naturalIndex, planDrop, type TaskMove } from "../ordering";
import { markDailyTriagePrompted, selectDailyTriage } from "../triage";
import { QUADRANT_META, type Quadrant, type Task } from "../types";

const emit = defineEmits<{ close: [] }>();

const { tasks, taskIndex, tasksByQuadrant, reorderTasks, toggleTaskDone } = useTasks();
const number = (id: number) => numberOf(taskIndex.value, id);
const { updateTask } = useTaskMutations();
const { show, showError } = useToast();
const { isMobile } = usePlatform();

const now = ref(Date.now());
const busy = ref(false);

const triage = computed(() => selectDailyTriage(tasks.value, now.value));
const hasAny = computed(
  () =>
    triage.value.escalations.length > 0 ||
    triage.value.overdue.length > 0 ||
    triage.value.dueToday.length > 0 ||
    triage.value.q1Focus.length > 0,
);

onMounted(() => {
  markDailyTriagePrompted(now.value);
});

async function escalateOne(task: Task, target: Quadrant) {
  if (busy.value) return;
  busy.value = true;
  try {
    const list = tasksByQuadrant(target);
    const idx = clampIndex(list, task.done, naturalIndex(list, task));
    const moves = planDrop(task, target, list, idx);
    if (moves.length) {
      await reorderTasks(moves);
      show(`已将「${task.title}」移至${QUADRANT_META[target].name}`);
    }
  } finally {
    busy.value = false;
  }
}

async function escalateAll() {
  const items = triage.value.escalations;
  if (!items.length || busy.value) return;
  busy.value = true;
  try {
    // Plan moves against simulated per-quadrant lists so priorities stay distinct.
    const sim: Record<Quadrant, Task[]> = {
      1: [...tasksByQuadrant(1)],
      2: [...tasksByQuadrant(2)],
      3: [...tasksByQuadrant(3)],
      4: [...tasksByQuadrant(4)],
    };
    const moveMap = new Map<number, TaskMove>();
    for (const { task, target } of items) {
      const targetList = sim[target].filter((t) => t.id !== task.id);
      const idx = clampIndex(targetList, task.done, naturalIndex(targetList, task));
      const stepMoves = planDrop(task, target, targetList, idx);
      for (const m of stepMoves) moveMap.set(m.id, m);
      const movedTask: Task = {
        ...task,
        quadrant: target,
        priority: moveMap.get(task.id)?.priority ?? task.priority,
      };
      sim[task.quadrant] = sim[task.quadrant].filter((t) => t.id !== task.id);
      targetList.splice(idx, 0, movedTask);
      sim[target] = targetList;
    }
    const moves = [...moveMap.values()];
    if (moves.length) {
      await reorderTasks(moves);
      show(`已批量升级 ${items.length} 项临近截止任务`);
    }
  } finally {
    busy.value = false;
  }
}

async function postpone(task: Task, kind: "tomorrow" | "nextWeek") {
  if (busy.value) return;
  busy.value = true;
  try {
    const nextDue = quickDue(kind, Date.now());
    await updateTask({
      id: task.id,
      title: task.title,
      description: task.description,
      quadrant: task.quadrant,
      priority: task.priority,
      due_at: nextDue,
      recurrence: task.recurrence ?? null,
    });
    show(kind === "tomorrow" ? `已顺延「${task.title}」到明天` : `已顺延「${task.title}」到下周`);
  } catch (err) {
    showError("顺延失败", err);
  } finally {
    busy.value = false;
  }
}

async function completeTask(id: number) {
  await toggleTaskDone(id);
}

async function openAgentTriage() {
  const focusIds = Array.from(
    new Set([
      ...triage.value.escalations.map((e) => e.task.id),
      ...triage.value.overdue.map((t) => t.id),
      ...triage.value.dueToday.map((t) => t.id),
      ...triage.value.q1Focus.map((t) => t.id),
    ]),
  );
  try {
    await invoke("open_agent_popup", {
      payload: {
        session_id: `daily-triage-${Date.now()}`,
        mode: "pick",
        title: "今日聚焦 · Agent 协同梳理",
        message: "勾选需要优先推进或让 Agent 拆解/重排的任务，也可直接附上今日安排。",
        quadrant: null,
        task_ids: focusIds,
        include_done: false,
        proposals: [],
        always_on_top: true,
        waiting: false,
        created_at: Date.now(),
      },
    });
    emit("close");
  } catch (err) {
    showError("无法打开 Agent 迷你窗", err);
  }
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')" @keydown.esc.stop="emit('close')">
    <div class="dialog anim-popIn" role="dialog" aria-modal="true" aria-labelledby="triage-title">
      <div class="head">
        <div>
          <h3 id="triage-title">今日聚焦</h3>
          <p class="sub">
            临近升级 {{ triage.escalations.length }} · 已逾期 {{ triage.overdue.length }} · 今日截止 {{ triage.dueToday.length }}
          </p>
        </div>
        <button type="button" class="close-btn" aria-label="关闭" @click="emit('close')">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <path d="M3 3l8 8M11 3l-8 8" />
          </svg>
        </button>
      </div>

      <div v-if="!hasAny" class="empty">
        <p class="empty-title">今天节奏清爽 ✨</p>
        <p class="empty-sub">暂无逾期、今日截止或需要紧急升级的任务。</p>
      </div>

      <div v-else class="body">
        <!-- 1. Escalations -->
        <section v-if="triage.escalations.length" class="section">
          <div class="sec-head">
            <h4>临近截止 · 建议升级紧急度（{{ triage.escalations.length }}）</h4>
            <button type="button" class="btn btn-primary btn-sm" :disabled="busy" @click="escalateAll">
              全部升级
            </button>
          </div>
          <ul class="list">
            <li v-for="{ task, target } in triage.escalations" :key="task.id" class="row">
              <div class="row-info">
                <span class="row-title">{{ task.title }}</span>
                <span v-if="task.plan?.blocked_by_ids.length" class="row-meta">等待 #{{ task.plan.blocked_by_ids.map(number).join('、#') }}</span>
                <span class="row-meta">
                  Q{{ task.quadrant }} → Q{{ target }}
                  <span v-if="task.due_at" class="meta-due">· ⏰ {{ dueLabel(task.due_at, now) }}</span>
                </span>
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-primary btn-sm" :disabled="busy" @click="escalateOne(task, target)">
                  移至 Q{{ target }}
                </button>
                <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="postpone(task, 'tomorrow')">
                  改到明天
                </button>
              </div>
            </li>
          </ul>
        </section>

        <!-- 2. Overdue -->
        <section v-if="triage.overdue.length" class="section">
          <div class="sec-head">
            <h4 class="danger-title">已逾期（{{ triage.overdue.length }}）</h4>
          </div>
          <ul class="list">
            <li v-for="task in triage.overdue" :key="task.id" class="row">
              <div class="row-info">
                <span class="row-title">{{ task.title }}</span>
                <span v-if="task.plan?.blocked_by_ids.length" class="row-meta">等待 #{{ task.plan.blocked_by_ids.map(number).join('、#') }}</span>
                <span class="row-meta">Q{{ task.quadrant }} · {{ QUADRANT_META[task.quadrant].name }}</span>
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="completeTask(task.id)">
                  完成
                </button>
                <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="postpone(task, 'tomorrow')">
                  顺延明天
                </button>
                <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="postpone(task, 'nextWeek')">
                  顺延下周
                </button>
              </div>
            </li>
          </ul>
        </section>

        <!-- 3. Due Today -->
        <section v-if="triage.dueToday.length" class="section">
          <div class="sec-head">
            <h4>今日截止（{{ triage.dueToday.length }}）</h4>
          </div>
          <ul class="list">
            <li v-for="task in triage.dueToday" :key="task.id" class="row">
              <div class="row-info">
                <span class="row-title">{{ task.title }}</span>
                <span v-if="task.plan?.blocked_by_ids.length" class="row-meta">等待 #{{ task.plan.blocked_by_ids.map(number).join('、#') }}</span>
                <span class="row-meta">
                  Q{{ task.quadrant }}
                  <span v-if="task.due_at">· ⏰ {{ dueLabel(task.due_at, now) }}</span>
                </span>
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="completeTask(task.id)">
                  完成
                </button>
                <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="postpone(task, 'tomorrow')">
                  改到明天
                </button>
              </div>
            </li>
          </ul>
        </section>

        <!-- 4. Q1 Focus -->
        <section v-if="triage.q1Focus.length" class="section">
          <div class="sec-head">
            <h4>重要且紧急 · 优先关注（Top {{ triage.q1Focus.length }}）</h4>
          </div>
          <ul class="list">
            <li v-for="task in triage.q1Focus" :key="task.id" class="row">
              <div class="row-info">
                <span class="row-title">{{ task.title }}</span>
                <span v-if="task.plan?.blocked_by_ids.length" class="row-meta">等待 #{{ task.plan.blocked_by_ids.map(number).join('、#') }}</span>
                <span class="row-meta">优先级 {{ Math.round(task.priority) }}</span>
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="completeTask(task.id)">
                  完成
                </button>
              </div>
            </li>
          </ul>
        </section>
      </div>

      <div class="foot">
        <button v-if="!isMobile" type="button" class="btn btn-ghost btn-sm" @click="openAgentTriage">
          用 Agent 迷你窗梳理
        </button>
        <button type="button" class="btn btn-primary btn-sm foot-close" @click="emit('close')">
          开始专注
        </button>
      </div>
    </div>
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
  width: min(560px, 92vw);
  max-height: 82vh;
  background: var(--surface);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  padding: 18px 20px 12px;
  border-bottom: 1px solid var(--border-light);
}
h3 {
  font-size: 16px;
  font-weight: 700;
}
.sub {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 2px;
}
.close-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
}
.close-btn:hover {
  background: var(--surface-2);
  color: var(--text);
}
.body {
  padding: 14px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
h4 {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
}
.danger-title {
  color: var(--danger);
}
.list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--radius);
  border: 1px solid var(--border-light);
  background: var(--surface-2);
}
.row-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.row-title {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row-meta {
  font-size: 11px;
  color: var(--text-muted);
}
.meta-due {
  color: var(--warning);
  font-weight: 500;
}
.row-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.empty {
  padding: 36px 24px;
  text-align: center;
}
.empty-title {
  font-size: 15px;
  font-weight: 600;
}
.empty-sub {
  font-size: 12.5px;
  color: var(--text-muted);
  margin-top: 6px;
}
.foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 20px;
  border-top: 1px solid var(--border-light);
}
.foot-close {
  margin-left: auto;
}
</style>
