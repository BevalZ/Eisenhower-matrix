<script setup lang="ts">
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { statusNames } from "../taskWorkspace";
import type { TaskStatus } from "../types";

const props = defineProps<{ groupId: string }>();
const fields = { goal: "目标", progress: "当前进展", pending: "待决定事项", result: "成果与引用", next: "下一步" };
type Draft = Record<keyof typeof fields, string>;
type Card = { task_uid: string; unavailable?: boolean; display_id: string; title: string; status: TaskStatus; archived: boolean };
type Review = { session_id: string; status: string; outcome: string | null; applied_count: number; rejected_count: number; failed_count: number };
interface Snapshot {
  handoff?: Draft & { saved_at: number; version: string; session_ids: string[] };
  change_cursor: string;
  tasks?: Card[];
  reviews?: Review[];
  delta?: { reset_required: boolean; count: number; next_cursor: string | null;
    changes: { kind: string; action: string; uid: string; task?: Card; notes_changed?: boolean }[] };
  brief: { ready_count: number; attention_count: number };
}
const data = ref<Snapshot>();
const saved = computed(() => data.value?.handoff);
const draft = ref<Draft>({ goal: "", progress: "", pending: "", result: "", next: "" });
const editing = ref(false);
const busy = ref(false);
const error = ref("");
const note = ref("");
const valid = computed(() => Object.values(draft.value).some(text => text.trim()));
function reviewText(r: Review) {
  if (r.status === "expired") return "回执已过期";
  if (r.status === "cancelled") return "已取消";
  if (r.status !== "submitted") return "未查到最终结果，请核对原任务";
  if (r.outcome === "feedback") return "仅反馈";
  return `已应用 ${r.applied_count} 项 · 跳过 ${r.rejected_count} 项 · 失败 ${r.failed_count} 项`;
}
function startEdit() {
  for (const key of Object.keys(fields) as (keyof Draft)[]) draft.value[key] = saved.value?.[key] ?? "";
  editing.value = true;
  note.value = "";
}
async function load() {
  if (busy.value) return;
  busy.value = true;
  error.value = note.value = "";
  try {
    data.value = await invoke<Snapshot>("resume_group_handoff", { groupId: props.groupId });
    if (editing.value) note.value = "已刷新。草稿仍保留，请对照最新交接再保存。";
  } catch (err) { error.value = String(err); }
  finally { busy.value = false; }
}
async function save(clear = false) {
  if (busy.value || !data.value) return;
  if (clear && !confirm("清除此组的本机交接？任务和审核结果会保留。")) return;
  busy.value = true;
  error.value = note.value = "";
  try {
    await invoke("save_group_handoff", { input: {
      ...draft.value, group_id: props.groupId, expected_version: saved.value?.version,
      change_cursor: data.value.change_cursor, clear,
      task_uids: data.value.tasks?.filter(t => !t.unavailable).map(t => t.task_uid),
      session_ids: saved.value?.session_ids,
    } });
    editing.value = false;
    busy.value = false;
    await load();
    note.value = clear ? "本机交接已清除" : "交接已保存在本机";
  } catch (err) { error.value = String(err); }
  finally { busy.value = false; }
}
function toggle(event: Event) {
  if ((event.target as HTMLDetailsElement).open && !editing.value) void load();
}
</script>

<template>
  <details class="handoff" @toggle="toggle">
    <summary>工作交接 <small>仅此设备</small></summary>
    <div class="body" :aria-busy="busy">
      <div class="line">
        <strong>{{ saved ? '上次交接 · ' + new Date(saved.saved_at).toLocaleString() : '本机交接' }}</strong>
        <button class="btn btn-ghost btn-sm" :disabled="busy" @click="load">刷新</button>
      </div>
      <dl v-if="saved">
        <template v-for="(label, key) in fields" :key="key">
          <template v-if="saved[key]"><dt>{{ label }}</dt><dd>{{ saved[key] }}</dd></template>
        </template>
      </dl>
      <p v-else-if="data">还没有交接。写下进展和下一步，方便下次继续。</p>
      <template v-if="data?.delta">
        <strong>当前情况</strong>
        <p>需关注 {{ data.brief.attention_count }} 项，其中 {{ data.brief.ready_count }} 项可推进。</p>
        <p v-for="t in data.tasks" :key="t.task_uid">{{ t.unavailable ? '原任务已移出或不可用' : '#' + t.display_id + ' ' + t.title + ' · ' + statusNames[t.status] + (t.archived ? ' · 已归档' : '') }}</p>
        <p v-for="r in data.reviews" :key="r.session_id">审核 · {{ reviewText(r) }}</p>
        <p v-if="data.delta.reset_required" role="alert">变更记录不完整，请重新核对组内任务。</p>
        <details v-else-if="data.delta.count">
          <summary>交接以来的变化 · {{ data.delta.next_cursor ? '前 20 项' : data.delta.count + ' 项' }}</summary>
          <p v-for="c in data.delta.changes" :key="c.kind + c.uid">
            {{ c.kind === 'group' ? '组信息有更新' : c.task ? '#' + c.task.display_id + ' ' + c.task.title + ' · ' + statusNames[c.task.status] + (c.notes_changed ? ' · 备注有变化' : '') : '任务已移出或删除' }}
          </p>
          <p v-if="data.delta.next_cursor">还有变化，请在组内核对全部任务。</p>
        </details>
        <p v-else>交接后没有任务或组变更。</p>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="note" role="status">{{ note }}</p>
      <form v-if="editing" @submit.prevent="save()">
        <label v-for="(label, key) in fields" :key="key">{{ label }}
          <textarea v-model="draft[key]" maxlength="1000" rows="2" :disabled="busy"></textarea>
        </label>
        <p>仅保存以上摘要和仍在本组的任务引用、审核编号。无需粘贴对话或密钥。</p>
        <div class="line">
          <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="editing = false">取消</button>
          <button class="btn btn-primary btn-sm" :disabled="busy || !valid">保存交接</button>
        </div>
      </form>
      <div v-else-if="data" class="line">
        <button class="btn btn-ghost btn-sm" :disabled="busy" @click="startEdit">{{ saved ? '更新交接' : '写交接' }}</button>
        <button v-if="saved" class="btn btn-ghost btn-sm" :disabled="busy" @click="save(true)">清除本组交接</button>
      </div>
    </div>
  </details>
</template>

<style scoped>
.handoff { flex:none; border:1px solid var(--border); border-radius:8px; padding:10px 12px; overflow-wrap:anywhere; }
summary { cursor:pointer; color:var(--primary); }
small,dt,p { color:var(--text-secondary); }
small { margin-left:6px; }
.body, form { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; margin-top:10px; }
.line { display:flex; align-items:center; gap:8px; justify-content:space-between; flex-wrap:wrap; }
dl { display:grid; grid-template-columns:6em minmax(0,1fr); gap:7px; }
dd { white-space:pre-wrap; margin:0; }
textarea { display:block; width:100%; margin-top:4px; }
details p { margin-top:4px; }
[role=alert] { color:var(--danger); }
</style>
