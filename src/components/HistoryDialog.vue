<script setup lang="ts">
import { matchesTaskTerm, numberOf, taskNumber } from "../taskNumber";
import { computed, onMounted, ref, watch } from "vue";
import { collectSources, draftHistory, similarCompleted, suggestedSteps } from "../../agent/history.mjs";
import { useWorkspace } from "../composables/useWorkspace";
import HistoryDependencies from "./HistoryDependencies.vue";
import BatchPreview from "./BatchPreview.vue";
import { appendPreview } from "../../agent/popup-review.mjs";
import { useTasks } from "../composables/useTasks";
import type { TaskGroup } from "../taskWorkspace";
import type { Task, Quadrant, PreviewResult } from "../types";
import { fromLocalInput } from "../dueInput";

const props = defineProps<{ target?: Task; source?: Task; group?: TaskGroup; groups: TaskGroup[] }>();
const emit = defineEmits<{ close: []; created: [group?: string] }>();
const { tasks } = useTasks();
const { previewBatch, applyBatch, loadWorkspace } = useWorkspace();
const query = ref(props.target?.title ?? "");
const selected = ref<Task>();
const sourceGroup = ref<TaskGroup>();
const destination = ref("");
const name = ref("");
const busy = ref(false);
const error = ref("");
const releaseMissing = ref(false);
const replacements = ref<Record<number, number>>({});
const blank = ref(false);
const editing = computed(() => !!selected.value || !!sourceGroup.value || blank.value);
const experience = ref<string[]>([]);
const extra = ref("");
const suggestions = ref<string[]>([]);
function addSuggestion(title: string) {
  const lines = extra.value.split("\n").filter(Boolean);
  if (!lines.includes(title)) extra.value = [...lines, title].join("\n");
}
const preview = ref<PreviewResult>();
let commitKey = "";
// Keep the source rows, draft versions and displayed evidence on the same snapshot.
// The writer checks the versions again at preview and at commit.
const snapshot = tasks.value.map(t => ({ ...t, plan: t.plan ? { ...t.plan } : null }));
const byId = new Map(snapshot.map(t => [t.id, t]));
const number = (id: number) => numberOf(byId, id);
const target = props.target ? byId.get(props.target.id) : undefined;
const excluded = new Set(target?.plan?.child_ids ?? []);
const history = snapshot.filter(t => t.done && !excluded.has(t.id))
  .sort((a,b) => (b.completed_at ?? 0) - (a.completed_at ?? 0));
const historyGroups = new Set(history.map(t => t.group_id));
const references = ref<{ task_id: number; body: string; reusable: boolean }[]>([]);
const matches = computed(() => similarCompleted(snapshot, props.groups, query.value, target, references.value));
const rows = ref<{ id: number; title: string; quadrant: Quadrant; due: string; checked: boolean }[]>([]);
const stepQuery = ref("");
const stepPage = ref(0);
const pageSize = 30;
const filtered = computed(() => {
  const term = stepQuery.value.trim().toLowerCase();
  if (!term) return rows.value;
  // Keep the edited row on screen when its title is changed.
  return rows.value.filter(r => {
    const source = byId.get(r.id);
    return source && matchesTaskTerm(source, term, source.title.toLowerCase());
  });
});
const pageCount = computed(() => Math.ceil(filtered.value.length / pageSize));
const pageRows = computed(() => filtered.value.slice(stepPage.value * pageSize, (stepPage.value + 1) * pageSize));
watch(stepQuery, () => { stepPage.value = 0; });
function selectSteps(pageOnly: boolean) {
  // One replacement avoids rerunning synchronous draft guards for each row.
  const page = new Set(pageRows.value.map(row => row.id));
  rows.value = rows.value.map(row => ({ ...row, checked: pageOnly && page.has(row.id) }));
}
const sourceIds = computed(() => {
  const ids = new Set(rows.value.map(row => row.id));
  if (selected.value) ids.add(selected.value.id);
  return ids;
});
const chosen = computed(() => rows.value.filter(r => r.checked));
const options = computed(() => ({
  mode: target ? "split" as const : "reuse" as const, target_task_id: target?.id,
  source_id: selected.value?.id, source_group_id: sourceGroup.value?.uid,
  target_group_id: destination.value || undefined, group_name: name.value,
  source_ids: chosen.value.map(row => row.id),
  title_overrides: Object.fromEntries(chosen.value.map(row => [row.id, row.title])),
}));
type Draft = ReturnType<typeof draftHistory>;
function empty(message?: string): Draft {
  return { ops: [], proposals: [], missing: [], skipped: [], message };
}
const selection = computed(() => {
  if (!editing.value || blank.value) return empty();
  try { return draftHistory(snapshot, options.value); }
  catch (err) { return empty(String(err)); }
});
// Permission to remove a dependency belongs only to the exact selection reviewed.
watch(() => JSON.stringify([destination.value, selected.value?.id, sourceGroup.value?.uid,
  options.value.source_ids, selection.value.missing.map(m => [m.id, m.dependency_id])]), () => {
  replacements.value = {};
  releaseMissing.value = false;
}, { flush: "sync" });
const draft = computed(() => {
  try {
    const initial = selection.value;
    if (initial.message && !initial.missing.length && !initial.skipped.length && chosen.value.length) return initial;
    const result = initial.missing.length ? draftHistory(snapshot, {
      ...options.value, dependency_map: replacements.value, release_missing: releaseMissing.value,
    }) : initial;
    if (result.missing.some(m => !m.replacement_id) && !releaseMissing.value) return result;
    const ops: object[] = result.ops.map(op => {
      const row = chosen.value.find(r => r.id === op.origin_id);
      return row ? { ...op, quadrant: row.quadrant, due_at: fromLocalInput(row.due) } : op;
    });
    if (target && (selected.value || blank.value)) {
      const existing = new Set(snapshot.filter(t => t.plan?.parent_id === target.id && t.status !== "canceled")
        .map(t => t.title.trim().toLowerCase()));
      for (const op of result.ops) existing.add(op.title.toLowerCase());
      for (const title of extra.value.split("\n").map(t => t.trim()).filter(Boolean)) {
        const key = title.toLowerCase();
        if (existing.has(key)) return empty("「" + title + "」与已有步骤同名，请修改或移除。");
        existing.add(key);
        ops.push({ action: "create", title, quadrant: target.quadrant, group_id: target.group_id,
          parent_id: target.id, target_id: target.id, target_updated_at: target.updated_at,
          ...(selected.value ? { origin_id: selected.value.id, origin_updated_at: selected.value.updated_at } : {}) });
      }
    }
    if (ops.length > 100) return empty("单次最多 100 项操作，请缩小选择。");
    return { ...result, ops };
  } catch (err) { return empty(String(err)); }
});
watch(draft, () => { preview.value = undefined; commitKey = ""; error.value = ""; }, { flush: "sync" });

async function selectSource(source?: Task, group?: TaskGroup) {
  rows.value = [];
  stepQuery.value = "";
  stepPage.value = 0;
  blank.value = false;
  if (source) source = byId.get(source.id);
  selected.value = source;
  sourceGroup.value = group;
  name.value = [...(source?.title ?? group?.name ?? "")].slice(0, 90).join("") + " · 新一轮";
  experience.value = [];
  suggestions.value = [];
  extra.value = "";
  try {
    const sources = collectSources(snapshot,options.value);
    const selectAll = sources.length <= 100;
    rows.value = sources.map(t => ({ id: t.id, title: t.title, quadrant: t.quadrant, due: "", checked: selectAll }));
    if (source) {
      const notes = source.note_count ? (await loadWorkspace(source.id)).notes.filter(n => n.reusable) : [];
      if (selected.value?.id !== source.id) return;
      experience.value = notes.map(n => n.body);
      if (props.target && !sources.length) suggestions.value = suggestedSteps(source, notes);
    }
  } catch (err) { error.value = String(err); }
}
onMounted(() => {
  void loadWorkspace(undefined,true).then(data => { references.value = data.references ?? []; })
    .catch(err => { error.value = String(err); });
  if (props.group || props.source) void selectSource(props.source,props.group);
});
function back() {
  blank.value = false;
  extra.value = "";
  suggestions.value = [];
  experience.value = [];
  selected.value = sourceGroup.value = undefined;
  rows.value = [];
  error.value = "";
}
async function submit() {
  if (busy.value || !draft.value.ops.length) return;
  busy.value = true;
  error.value = "";
  try {
    if (!preview.value || preview.value.next_cursor) {
      const current = draft.value;
      const prior = preview.value;
      const result = await previewBatch(current.ops, prior?.next_cursor ?? undefined);
      if (current !== draft.value || prior !== preview.value) return;
      preview.value = appendPreview(prior, result);
      commitKey ||= crypto.randomUUID();
    } else {
      if (preview.value.affected_count > preview.value.changes.length) return;
      const result = await applyBatch(draft.value.ops, preview.value.preconditions, commitKey);
      emit("created", result.created_group_ids?.[0] ?? props.target?.group_id ?? (destination.value || undefined));
    }
  } catch (err) {
    preview.value = undefined;
    error.value = String(err);
  } finally { busy.value = false; }
}
</script>

<template>
  <div class="overlay" @keydown.stop @click.self="!busy && emit('close')" @keydown.esc.stop="!busy && emit('close')">
    <section class="dialog card" role="dialog" aria-modal="true" aria-labelledby="history-title">
      <header>
        <h3 id="history-title">{{ target ? '用历史拆分 · ' + target.title : '从历史复用' }}</h3>
        <button aria-label="关闭" :disabled="busy" @click="emit('close')">×</button>
      </header>
      <div class="body">
        <template v-if="!editing">
          <input type="text" v-model="query" placeholder="按相近标题、标签或组名查找" aria-label="查找历史" />
          <button v-if="target" class="link blank" @click="blank = true">＋ 从空白草案拆分</button>
          <p v-if="!query.trim()">最近完成 · 含归档</p>
          <template v-if="query.trim()">
            <button class="case" v-for="m in matches" :key="m.id" @click="selectSource(byId.get(m.id))">
              <strong>{{ m.title }} · #{{ number(m.id) }}</strong>
              <small>{{ m.group_name }} · {{ m.reasons.join('、') }} · {{ m.steps }} 个已完成子任务</small>
            </button>
            <p v-if="!matches.length">未找到历史依据，请换一个关键词。</p>
          </template>
          <template v-else>
            <button v-for="t in history.slice(0,12)" :key="t.id" class="case" @click="selectSource(t)">
              <strong>{{ t.title }} · #{{ taskNumber(t) }}</strong>
              <small v-if="t.completed_at">{{ new Date(t.completed_at).toLocaleDateString() }}</small>
            </button>
            <p v-if="!history.length">完成任务后，可以在这里复用历史步骤。</p>
          </template>
          <p v-if="!target && groups.length">按任务组复用</p>
          <template v-if="!target">
            <button class="case" v-for="g in groups.filter(g=>historyGroups.has(g.uid))" :key="g.uid"
              @click="selectSource(undefined,g)">{{ g.name }}</button>
          </template>
        </template>
        <fieldset v-else :disabled="busy">
          <div class="source">
            <div v-if="blank">空白草案 · 不引用历史记录</div>
            <div v-else>来源 · {{ selected?.title ?? sourceGroup?.name }} {{ selected ? '#' + taskNumber(selected) : '' }}</div>
            <button class="link" @click="back">重选</button>
          </div>
          <p v-if="selected?.description">{{ selected.description }}</p>
          <p v-for="(body, idx) in experience" :key="idx" class="experience">复用参考 · {{ body }}</p>
          <div v-if="!target" class="destination">
            <select v-model="destination" aria-label="目标组">
              <option value="">新建任务组</option>
              <option v-for="g in groups.filter(g=>!g.archived_at)" :key="g.uid" :value="g.uid">{{ g.name }}</option>
            </select>
            <input v-if="!destination" type="text" v-model="name" maxlength="100" aria-label="新组名称" />
          </div>
          <p>只带入选中的步骤和内部关系。新任务为待处理，旧日期、周期和备注不会复制。</p>
          <template v-if="rows.length > pageSize">
            <p>共 {{ rows.length }} 步，已选 {{ chosen.length }} 步。预演每页显示 40 项，查看全部影响后即可确认。</p>
            <input type="search" v-model="stepQuery" placeholder="按原标题或 #编号筛选" aria-label="筛选历史步骤" />
            <div class="pages">
              <button class="link" :disabled="!stepPage" @click="stepPage--">上一页</button>
              <span>{{ pageCount ? stepPage + 1 : 0 }} / {{ pageCount }}</span>
              <button class="link" :disabled="stepPage + 1 >= pageCount" @click="stepPage++">下一页</button>
              <button class="link" :disabled="!pageRows.length" @click="selectSteps(true)">仅选本页</button>
              <button class="link" :disabled="!chosen.length" @click="selectSteps(false)">清空选择</button>
            </div>
            <p v-if="!pageRows.length">没有匹配的步骤。</p>
          </template>
          <div class="step" v-for="row in pageRows" :key="row.id">
            <label><input type="checkbox" v-model="row.checked" /> #{{ number(row.id) }}</label>
            <input type="text" maxlength="2000" v-model="row.title" :aria-label="'步骤标题 ' + number(row.id)" :disabled="!row.checked" />
            <select v-model="row.quadrant" :aria-label="'象限 ' + number(row.id)" :disabled="!row.checked">
              <option v-for="q in [1,2,3,4]" :key="q" :value="q">Q{{ q }}</option>
            </select>
            <input type="datetime-local" v-model="row.due" :aria-label="'截止日期 ' + number(row.id)" :disabled="!row.checked" />
            <small v-if="byId.get(row.id)?.plan?.depends_on_ids.length">原前置 · #{{ byId.get(row.id)?.plan?.depends_on_ids.map(number).join('、#') }}</small>
          </div>
          <template v-if="suggestions.length">
            <p>从描述和已标记备注提取的建议，点击加入本次草案。上次未记录独立子任务。</p>
            <button class="case" v-for="title in suggestions" :key="title" @click="addSuggestion(title)">＋ {{ title }}</button>
          </template>
          <label v-if="target" class="extra">本次新增建议 · 每行一项
            <textarea v-model="extra" :placeholder="blank ? '输入要完成的步骤' : '根据原描述或复盘补充步骤'" />
          </label>
          <p v-for="s in draft.skipped" :key="s.id">
            跳过「{{ s.title }}」 · 已有 #{{ number(s.existing_id) }} {{ byId.get(s.existing_id)?.title }}
          </p>
          <HistoryDependencies v-if="selection.missing.length" :missing="selection.missing" :tasks="byId"
            :target-id="target?.id" :source-ids="sourceIds" v-model="replacements" v-model:release="releaseMissing" />
          <p v-if="!draft.ops.length">{{ draft.message }}</p>
          <BatchPreview v-if="preview" :preview="preview" :tasks="byId" :busy="busy" @more="submit" />
        </fieldset>
        <p v-if="error" role="alert">{{ error }}</p>
      </div>
      <footer>
        <button class="btn btn-ghost" :disabled="busy" @click="emit('close')">取消</button>
        <button v-if="editing" class="btn btn-primary"
          :disabled="busy || !draft.ops.length || (!target && !destination && !name.trim()) || (preview && preview.affected_count > preview.changes.length)"
          @click="submit">{{ preview?.next_cursor ? '请先查看剩余影响' : preview ? '确认创建' : '预演变更' }}</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.overlay { position:fixed; inset:0; z-index:100; display:grid; place-items:center; background:#0006; backdrop-filter:blur(4px); }
.dialog { max-height:90vh; width:min(700px,95vw); display:flex; flex-direction:column; gap:14px; padding:20px; overflow-wrap:anywhere; }
.body,fieldset { display:flex; flex-direction:column; gap:10px; min-width:0; border:0; }
.body { overflow:auto; padding:3px; }
.body > *,fieldset > * { flex-shrink:0; }
header,footer,.source,.step,.destination { display:flex; gap:8px; justify-content:space-between; align-items:center; }
header button { font-size:20px; color:var(--text-muted); }
footer { justify-content:flex-end; }
.link { color:var(--primary); white-space:nowrap; }
.case,.experience { border:1px solid var(--border); padding:10px 14px; text-align:left; border-radius:var(--radius); color:var(--text); }
.case:hover { background:var(--primary-light); border-color:var(--primary); }
p,small { display:block; font-size:12px; color:var(--text-secondary); line-height:1.6; white-space:pre-wrap; }
.step { flex-wrap:wrap; border-bottom:1px solid var(--border-light); padding:4px 0 10px; }
.pages { display:flex; align-items:center; flex-wrap:wrap; gap:10px; font-size:12px; }
.pages :disabled { opacity:.45; }
.step input[type=text] { flex:1; min-width:120px; }
.step input[type=datetime-local] { width:200px; }
select { width:auto; max-width:190px; }
.step small { width:100%; }
.extra textarea { margin-top:6px; }
.blank { text-align:left; padding:6px 0; }
[role=alert] { color:var(--danger); }
@media(max-width:560px) {
  .dialog { padding:14px; }
  .destination { flex-wrap:wrap; }
  .step input[type=datetime-local] { width:100%; }
}
</style>
