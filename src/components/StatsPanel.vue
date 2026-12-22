<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { useAppEvent } from "../composables/useAppEvent";
import { createRefreshQueue } from "../refreshQueue";
import { useToast } from "../composables/useToast";
import { QUADRANT_META, type LearningStats, type StatsSummary, type Quadrant } from "../types";

const { show, showError } = useToast();
const stats = ref<StatsSummary | null>(null);
const learning = ref<LearningStats | null>(null);
const clearingLearning = ref(false);
const loading = ref(true);
const error = ref("");
const refresh = createRefreshQueue(() => invoke<StatsSummary>("get_stats"), (value) => { stats.value = value; });
let pendingHiddenRefresh = false;

async function refreshLearning() {
  try {
    learning.value = await invoke<LearningStats>("get_learning_stats");
  } catch {
    learning.value = null;
  }
}

async function resetLearning() {
  if (clearingLearning.value) return;
  if (!confirm("确定清空所有 AI 分类纠偏学习记录？清空后 AI 将恢复默认偏好。")) return;
  clearingLearning.value = true;
  try {
    const removed = await invoke<number>("clear_feedback");
    await refreshLearning();
    show(removed ? `已清空 ${removed} 条 AI 学习记录` : "暂无可清空的学习记录");
  } catch (err) {
    showError("清空失败", err);
  } finally {
    clearingLearning.value = false;
  }
}

async function refreshStats(quiet = false) {
  if (!quiet) loading.value = true;
  error.value = "";
  try {
    await refresh.request();
  } catch (e) {
    if (!quiet || !stats.value) {
      error.value = e instanceof Error ? e.message : String(e);
    }
  } finally {
    loading.value = false;
  }
}

function onVisibilityChange() {
  if (!document.hidden && pendingHiddenRefresh) {
    pendingHiddenRefresh = false;
    void refreshStats(true);
  }
}

useAppEvent("tasks-changed", () => {
  if (document.hidden) {
    pendingHiddenRefresh = true;
    return;
  }
  void refreshStats(true);
});
onMounted(() => {
  document.addEventListener("visibilitychange", onVisibilityChange);
  void refreshStats();
  void refreshLearning();
});
onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", onVisibilityChange);
});

const quadrants: Quadrant[] = [1, 2, 3, 4];
// Bars scale to the busiest day instead of capping at 4 tasks.
const weekTotal = computed(() =>
  stats.value ? quadrants.reduce((n, q) => n + (stats.value!.week_by_quadrant[q] ?? 0), 0) : 0,
);
const q2Share = computed(() =>
  weekTotal.value ? Math.round(((stats.value?.week_by_quadrant[2] ?? 0) / weekTotal.value) * 100) : 0,
);
const q1Open = computed(() => (stats.value ? stats.value.by_quadrant[1].total - stats.value.by_quadrant[1].done : 0));
const trendMax = computed(
() => Math.max(1, ...(stats.value?.recent_completed.map((d) => d.count) ?? [])));
</script>

<template>
  <div class="stats-panel">
    <div class="panel-header">
      <h2>统计概览</h2>
      <p class="sub">你的任务完成情况一览</p>
    </div>

    <!-- Loading -->
    <div v-if="loading" class="loading-grid">
      <div v-for="i in 4" :key="i" class="skeleton" style="height: 90px; border-radius: 10px;"></div>
      <div class="skeleton" style="height: 60px; grid-column: span 4;"></div>
    </div>

    <p v-else-if="error" class="stats-error">统计加载失败：{{ error }}</p>

    <div v-else-if="stats" class="grid">
      <!-- Overall cards -->
      <div class="stat-card anim-slideUp" v-for="(item, i) in [
        { num: stats.total, label: '总任务', color: 'var(--text)' },
        { num: stats.done, label: '已完成', color: 'var(--success)' },
        { num: stats.pending, label: '待处理', color: 'var(--danger)' },
        { num: Math.round(stats.completion_rate * 100) + '%', label: '完成率', color: 'var(--primary)' },
      ]" :key="i" :style="{ animationDelay: i * 0.06 + 's' }">
        <span class="num" :style="{ color: item.color }">{{ item.num }}</span>
        <span class="lbl">{{ item.label }}</span>
      </div>

      <!-- Completion rate bar -->
      <div class="full rate-section">
        <div class="rate-label">
          <span>整体完成进度</span>
          <span class="rate-pct">{{ Math.round(stats.completion_rate * 100) }}%</span>
        </div>
        <div class="bar-wrap">
          <div class="bar-fill" :style="{ width: stats.completion_rate * 100 + '%' }"></div>
        </div>
      </div>

      <!-- Per-quadrant -->
      <div
        v-for="q in quadrants"
        :key="q"
        class="q-stat anim-slideUp"
        :style="{ animationDelay: (4 + q) * 0.06 + 's' }"
      >
        <div class="q-head">
          <span class="q-dot" :style="{ background: QUADRANT_META[q].color }"></span>
          <span class="q-name">{{ QUADRANT_META[q].name }}</span>
          <span class="q-count">{{ stats.by_quadrant[q].done }}/{{ stats.by_quadrant[q].total }}</span>
        </div>
        <div class="bar-wrap sm">
          <div
            class="bar-fill"
            :style="{
              width:
                (stats.by_quadrant[q].total
                  ? stats.by_quadrant[q].done / stats.by_quadrant[q].total
                  : 0) * 100 + '%',
              background: QUADRANT_META[q].color,
            }"
          ></div>
        </div>
      </div>

      <!-- Recent activity -->
      <div class="full trend-section anim-slideUp" style="animation-delay: 0.4s;">
        <h3>近 7 天完成趋势</h3>
        <div class="trend">
          <div v-for="d in stats.recent_completed" :key="d.date" class="trend-item">
            <span class="trend-count">{{ d.count || '' }}</span>
            <div class="trend-bar">
              <div
                class="trend-fill"
                :style="{ height: (d.count / trendMax) * 100 + '%' }"
              ></div>
            </div>
            <span class="trend-date">{{ d.date }}</span>
          </div>
        </div>
      </div>

      <!-- Weekly review -->
      <div class="full review anim-slideUp" style="animation-delay: 0.46s;">
        <h3>本周回顾</h3>
        <p v-if="!weekTotal" class="review-line">最近 7 天还没有完成的任务。</p>
        <template v-else>
          <div class="share-bar" role="img" :aria-label="`本周完成 ${weekTotal} 个，按象限分布`">
            <span
              v-for="q in quadrants"
              :key="q"
              :style="{ width: (stats.week_by_quadrant[q] / weekTotal) * 100 + '%', background: QUADRANT_META[q].color }"
              :title="`${QUADRANT_META[q].name}：${stats.week_by_quadrant[q]}`"
            ></span>
          </div>
          <p class="review-line">
            完成 {{ weekTotal }} 个，其中「重要不紧急」占 <strong>{{ q2Share }}%</strong>。
            {{ q2Share >= 40 ? "大部分精力花在了真正重要的事上。" : "Q2 越多，救火就越少，可以多给它留时间。" }}
          </p>
        </template>
        <p v-if="q1Open >= 5" class="review-line warn">「重要且紧急」里还有 {{ q1Open }} 个未完成任务，长期偏多说明一直在救火，试着把能提前规划的事放进 Q2。</p>
        <p v-if="stats.overdue" class="review-line warn">有 {{ stats.overdue }} 个任务已过截止时间。</p>
      </div>

      <!-- AI classification learning feedback -->
      <div v-if="learning" class="full review anim-slideUp" style="animation-delay: 0.52s;">
        <div class="learning-head">
          <h3>AI 分类学习反馈</h3>
          <button
            v-if="learning.total_corrections > 0"
            type="button"
            class="btn btn-ghost btn-sm"
            :disabled="clearingLearning"
            @click="resetLearning"
          >
            {{ clearingLearning ? "清空中…" : "重置学习记录" }}
          </button>
        </div>
        <p v-if="!learning.total_corrections" class="review-line">
          暂无 AI 分类学习样本。使用 AI 向导创建任务并调整象限后，系统会自动学习你的优先级偏好。
        </p>
        <template v-else>
          <p class="review-line">
            已累计学习 <strong>{{ learning.total_corrections }}</strong> 条分类反馈，
            象限一致率 <strong>{{ Math.round(learning.accuracy_rate * 100) }}%</strong>，
            偏好偏移：重要性 <code>{{ learning.importance_bias >= 0 ? "+" : "" }}{{ learning.importance_bias.toFixed(1) }}</code> ·
            紧急性 <code>{{ learning.urgency_bias >= 0 ? "+" : "" }}{{ learning.urgency_bias.toFixed(1) }}</code>。
          </p>
          <ul v-if="learning.recent_corrections.length" class="correction-list">
            <li v-for="c in learning.recent_corrections.slice(0, 3)" :key="c.id" class="correction-item">
              <span class="c-title">{{ c.task_title }}</span>
              <span class="c-delta">AI Q{{ c.ai_quadrant }} → Q{{ c.user_quadrant }}</span>
            </li>
          </ul>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.stats-panel {
  padding: 24px 28px;
  overflow-y: auto;
  height: 100%;
}
.stats-error {
  color: var(--danger);
  font-size: 13px;
}
.panel-header {
  margin-bottom: 20px;
}
h2 {
  font-size: 20px;
  font-weight: 700;
}
.sub {
  font-size: 13px;
  color: var(--text-muted);
  margin-top: 4px;
}
h3 {
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 14px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 14px;
}
.stat-card {
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius);
  padding: 20px 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
  box-shadow: var(--shadow-sm);
}
.num {
  font-size: 30px;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.lbl {
  font-size: 12px;
  color: var(--text-muted);
}
.full {
  grid-column: span 4;
}
.rate-section {
  padding: 16px;
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
}
.rate-label {
  display: flex;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 500;
  margin-bottom: 10px;
}
.rate-pct {
  color: var(--primary);
  font-weight: 700;
}
.bar-wrap {
  height: 10px;
  background: var(--surface-2);
  border-radius: 5px;
  overflow: hidden;
}
.bar-wrap.sm {
  height: 6px;
  margin-top: 8px;
}
.bar-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--primary), #5b7ff0);
  border-radius: 5px;
  transition: width var(--dur-slow) var(--ease);
}
.q-stat {
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius);
  padding: 14px 16px;
  box-shadow: var(--shadow-sm);
}
.q-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.q-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.q-name {
  font-size: 13px;
  font-weight: 500;
  flex: 1;
}
.q-count {
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.trend-section {
  padding: 18px;
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
}
.trend {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  height: 140px;
  padding: 4px 0;
}
.trend-item {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  height: 100%;
}
.trend-count {
  font-size: 13px;
  font-weight: 700;
  color: var(--primary);
  min-height: 16px;
  font-variant-numeric: tabular-nums;
}
.trend-bar {
  flex: 1;
  width: 100%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
}
.trend-fill {
  width: 65%;
  background: linear-gradient(180deg, var(--primary), #5b7ff0);
  border-radius: 5px 5px 0 0;
  min-height: 3px;
  transition: height var(--dur-slow) var(--ease);
}
.trend-date {
  font-size: 11px;
  color: var(--text-muted);
}
.review {
  padding: 18px;
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
}
.share-bar {
  display: flex;
  height: 10px;
  border-radius: 5px;
  overflow: hidden;
  background: var(--surface-2);
  margin-bottom: 12px;
}
.share-bar span { height: 100%; transition: width var(--dur-slow) var(--ease); }
.review-line { font-size: 13px; color: var(--text-secondary); line-height: 1.6; }
.review-line + .review-line { margin-top: 6px; }
.review-line.warn { color: var(--warning); }
.learning-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.learning-head h3 {
  margin-bottom: 0;
}
.correction-list {
  list-style: none;
  margin-top: 8px;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.correction-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--surface-2);
}
.c-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.c-delta {
  flex-shrink: 0;
  font-weight: 600;
  color: var(--primary);
}
.loading-grid {

  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 14px;
}
</style>
