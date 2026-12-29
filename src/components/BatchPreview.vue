<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { statusNames } from "../taskWorkspace";
import type { PreviewResult, PreviewState, Task } from "../types";

const props = defineProps<{ preview: PreviewResult; tasks: ReadonlyMap<number, Task> }>();
const panel = ref<HTMLElement>();
const ready = computed(() => props.preview.changes.filter(c => c.after?.actionable).length);
const blocked = computed(() => props.preview.changes.filter(c => c.after?.state === "blocked").length);
const truncated = computed(() => props.preview.affected_count > props.preview.changes.length);
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });

function numberLabel(c: PreviewResult["changes"][number]) {
  const before = c.before?.display_id;
  const after = c.after?.display_id;
  if (props.preview.provisional_ids.includes(c.id)) return after?.includes(".") ? "新增 #" + after : "新增";
  if (before && after && before !== after) return "#" + before + " → #" + after;
  return "#" + (after || before || c.id);
}

function describe(before: PreviewState | null, after: PreviewState | null) {
  if (!after) return "移入回收站";
  const status = (s: PreviewState) => statusNames[s.status] + (s.archived ? "（归档）" : "");
  const parts = [before && status(before) !== status(after) ? status(before) + " → " + status(after) : status(after)];
  if (!before || before.quadrant !== after.quadrant) parts.push("Q" + after.quadrant);
  if (before && before.priority !== after.priority) parts.push("优先级 " + after.priority);
  if ((before?.due_at ?? null) !== after.due_at) parts.push(after.due_at == null ? "清除截止" : "截止 " + date.format(after.due_at));
  if (before && before.note_count !== after.note_count) parts.push("备注 " + after.note_count + " 条");
  if (after.actionable) parts.push("可推进");
  if (after.state === "blocked") {
    const waits = after.plan?.blocked_by_ids ?? [];
    const title = (id: number) => {
      const change = props.preview.changes.find(c => c.id === id);
      const task = props.tasks.get(id);
      const number = change?.after?.display_id ?? task?.display_id ?? id;
      return ("#" + number + " " + (change?.title ?? task?.title ?? "")).trim();
    };
    parts.push("等待 " + waits.map(title).join("、"));
  }
  return parts.join(" · ");
}
onMounted(() => panel.value?.scrollIntoView({ block: "start" }));
</script>

<template>
  <section ref="panel" class="preview" aria-label="预演结果" aria-live="polite">
    <strong>预演 · 影响 {{ preview.affected_count }} 个任务</strong>
    <p v-if="truncated" role="alert">仅列出前 {{ preview.changes.length }} 项，请缩小范围后重新预演。</p>
    <p v-else-if="preview.changes.length">新建 {{ preview.provisional_ids.length }} 项 · 可推进 {{ ready }} 项 · 有阻塞 {{ blocked }} 项</p>
    <p v-else>本次操作不改变任务列表。</p>
    <ul>
      <li v-for="c in preview.changes" :key="c.id">
        <span>{{ numberLabel(c) }} · {{ c.title }}</span>
        <small>{{ describe(c.before, c.after) }}</small>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.preview { border:1px solid var(--primary); background:var(--primary-light); border-radius:var(--radius); padding:12px; font-size:13px; overflow-wrap:anywhere; }
.preview p, small { font-size:12px; display:block; color:var(--text-secondary); margin-top:4px; }
.preview [role=alert] { color:var(--danger); }
ul { list-style:none; }
li { margin-top:9px; padding-top:8px; border-top:1px solid var(--border); }
</style>
