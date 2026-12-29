<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { useWorkspace } from "../composables/useWorkspace";
import { noteKinds, statusNames, type NoteInput, type TaskNote, type StatusEvent } from "../taskWorkspace";

const props = defineProps<{ taskId: number; notes: TaskNote[]; events: StatusEvent[]; done: boolean }>();
const emit = defineEmits<{ refresh: [] }>();
const { saveNote } = useWorkspace();
const draft = ref<NoteInput>(blank());
const editing = ref<TaskNote>();
const field = ref<HTMLTextAreaElement>();
const busy = ref(false);
const error = ref("");
const timeline = computed(() => [
  ...props.notes,
  ...props.events.filter(e => e.kind === "status_changed"),
].sort((a, b) => b.created_at - a.created_at));
const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });

function blank(): NoteInput {
  return { body: "", kind: props.done ? "retrospective" : "progress", reusable: false };
}
function reset() {
  editing.value = undefined;
  draft.value = blank();
  error.value = "";
}
function edit(note: TaskNote) {
  if (draft.value.body && !window.confirm("放弃尚未保存的备注？")) return;
  editing.value = note;
  draft.value = { body: note.body, kind: note.kind, reusable: note.reusable };
  void nextTick(() => field.value?.focus());
}
async function submit(remove?: TaskNote) {
  if (busy.value || (!remove && !draft.value.body.trim())) return;
  if (remove && !window.confirm("删除这条备注？删除后也将停止用于历史推荐。")) return;
  error.value = "";
  busy.value = true;
  try {
    await saveNote(props.taskId, remove ? null : { ...draft.value }, remove ?? editing.value);
    if (!remove || editing.value?.uid === remove.uid) reset();
    emit("refresh");
  } catch (err) { error.value = String(err); }
  finally { busy.value = false; }
}
async function toggleReuse(note: TaskNote) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await saveNote(props.taskId, { body: note.body, kind: note.kind, reusable: !note.reusable }, note);
    emit("refresh");
  } catch (err) { error.value = String(err); }
  finally { busy.value = false; }
}
function shortcut(e: KeyboardEvent) {
  if (!e.isComposing && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    void submit();
  }
}
defineExpose({ focus: () => field.value?.focus(), isDirty: () => busy.value || Boolean(draft.value.body.trim()) });
</script>

<template>
  <section class="notes" aria-label="备注与动态">
    <div class="bar"><h4>备注与动态 · {{ notes.length }}</h4>
      <select v-model="draft.kind" aria-label="备注类型">
        <option v-for="(label, kind) in noteKinds" :key="kind" :value="kind">{{ label }}</option>
      </select>
    </div>
    <textarea ref="field" v-model="draft.body" :disabled="busy" rows="3" maxlength="10000"
      aria-label="备注内容" placeholder="记录进展、决定或复盘…  Ctrl / ⌘ + Enter 提交" @keydown.enter.stop="shortcut" />
    <div class="bar">
      <label title="勾选后允许 Agent 检索这条内容"><input type="checkbox" v-model="draft.reusable" /> 供复用参考</label>
      <div>
        <button v-if="editing" type="button" class="btn btn-ghost btn-sm" @click="reset">取消编辑</button>
        <button type="button" class="btn btn-primary btn-sm" :disabled="busy || !draft.body.trim()" @click="submit()">
          {{ editing ? '保存备注' : '添加备注' }}
        </button>
      </div>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p class="sub">备注单独保存。仅标记的内容供 Agent 查阅。</p>
    <ol v-if="timeline.length">
      <li v-for="item in timeline" :key="'uid' in item ? item.uid : item.id">
        <template v-if="'uid' in item">
          <div class="bar sub"><strong>{{ item.author === 'agent' ? 'Agent' : '我' }} · {{ noteKinds[item.kind] }}</strong>
            <time>{{ fmt.format(item.created_at) }}{{ item.updated_at > item.created_at ? ' · 已编辑' : '' }}</time>
          </div>
          <p class="body">{{ item.body }}</p>
          <div class="bar">
            <button type="button" class="link" :class="{ reuse: item.reusable }" :disabled="busy || !!editing" @click="toggleReuse(item)">
              {{ item.reusable ? "✓ 取消复用标记" : "标记为可复用" }}
            </button>
            <div>
              <button v-if="item.author === 'user'" type="button" class="link" :disabled="busy" @click="edit(item)">编辑</button>
              <button type="button" class="link remove" :disabled="busy" @click="submit(item)">删除</button>
            </div>
          </div>
        </template>
        <div v-else class="bar sub">
          <span>{{ statusNames[item.old_value] }} → {{ statusNames[item.new_value] }}</span>
          <time>{{ fmt.format(item.created_at) }}</time>
        </div>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.notes { font-size: 12px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
h4 { font-size: 14px; }
.bar { display: flex; flex-wrap: wrap; gap: 6px; justify-content: space-between; align-items: center; }
select { width: auto; padding: 5px 9px; }
textarea { font-size: 13px; line-height: 1.6; }
input { accent-color: var(--primary); vertical-align: middle; }
.bar label, .sub { color: var(--text-secondary); }
ol { list-style: none; }
li { border-top: 1px solid var(--border); padding: 12px 0; }
.body { user-select: text; white-space: pre-wrap; overflow-wrap: anywhere; margin: 7px 0; line-height: 1.65; font-size: 13px; }
.link { padding: 3px 6px; color: var(--text-secondary); }
.link:hover, .reuse { color: var(--primary); }
.remove:hover, .error { color: var(--danger); }
</style>
