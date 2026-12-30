<script setup lang="ts">
import { matchesTaskTerm, taskNumber } from "../taskNumber";
import { computed, defineAsyncComponent, onMounted, ref } from "vue";
import { useTasks } from "../composables/useTasks";
import { useWorkspace } from "../composables/useWorkspace";
import { useAppEvent } from "../composables/useAppEvent";
import { actionable, archived, groupProgress, stage, statusNames, type TaskGroup } from "../taskWorkspace";
import type { Task } from "../types";
const TaskEditDialog = defineAsyncComponent(() => import("./TaskEditDialog.vue"));
const HistoryDialog = defineAsyncComponent(() => import("./HistoryDialog.vue"));
const GroupHandoff = defineAsyncComponent(() => import("./GroupHandoff.vue"));
const props = defineProps<{ initialGroup?: TaskGroup }>();
const emit = defineEmits<{ board: [group: TaskGroup] }>();
const { tasks } = useTasks();
const { loadWorkspace, applyBatch } = useWorkspace();
const groups = ref<TaskGroup[]>([]);
const scope = ref(props.initialGroup?.uid ?? "all");
const query = ref("");
const filter = ref("");
const editing = ref<Task | null>(null);
const reuse = ref<{ target?: Task; source?: Task; group?: TaskGroup }>();
const creating = ref(false);
const name = ref("");
const taskName = ref("");
const quadrant = ref(2);
const goal = ref("");
const busy = ref(false);
const error = ref("");
const limit = ref(100);
const current = computed(() => groups.value.find(g => g.uid === scope.value));
const sections = { all: "全部任务", none: "未分组", done: "已完成历史", canceled: "已取消" };
const groupRows = computed(() => {
  const map = new Map<string, Task[]>();
  for (const t of tasks.value) {
    const key = t.group_id ?? "none";
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(t);
  }
  return map;
});
const members = computed(() => {
  if (scope.value === "all") return tasks.value;
  if (scope.value === "done") return tasks.value.filter(t => t.done)
    .sort((a,b) => (b.completed_at ?? 0) - (a.completed_at ?? 0));
  if (scope.value === "canceled") return tasks.value.filter(t => stage(t) === "canceled");
  return groupRows.value.get(scope.value) ?? [];
});
const progress = computed(() => groupProgress(members.value));
const visible = computed(() => {
  const term = query.value.trim().toLowerCase();
  return members.value.filter(t => {
    if (term && !matchesTaskTerm(t, term, (t.title + " " + t.description).toLowerCase())) return false;
    if (!filter.value) return true;
    if (filter.value === "actionable") return actionable(t);
    if (filter.value === "blocked") return t.plan?.blocked_by_ids.length;
    if (filter.value === "archived") return archived(t);
    return filter.value === stage(t);
  });
});
function choose(key: string) {
  scope.value = key;
  taskName.value = "";
  query.value = filter.value = error.value = "";
  limit.value = 100;
}
async function refresh() {
  try {
    groups.value = (await loadWorkspace()).groups;
    if (!(scope.value in sections) && !current.value) choose("all");
  }
  catch (err) { error.value = String(err); }
}
onMounted(refresh);
useAppEvent("tasks-changed", refresh);
async function groupAction(ops: object[]) {
  busy.value = true;
  error.value = "";
  try {
    const result = await applyBatch(ops);
    await refresh();
    if (result.created_ids.length) { taskName.value = query.value = filter.value = ""; }
    if (result.created_group_ids?.length) {
      choose(result.created_group_ids[0]);
      name.value = goal.value = "";
      creating.value = false;
    }
  } catch (err) { error.value = String(err); }
  finally { busy.value = false; }
}
async function created(group?: string) {
  reuse.value = undefined;
  await refresh();
  choose(group || "all");
}
</script>

<template>
  <div class="workspace">
    <aside class="card">
      <div class="row"><h3>我的任务组</h3><button class="link" @click="creating = !creating">＋ 新建</button></div>
      <form v-if="creating" @submit.prevent="groupAction([{action:'create_group', title:name, description:goal}])">
        <input type="text" v-model="name" required maxlength="100" aria-label="任务组名称" placeholder="任务组名称" />
        <textarea rows="2" maxlength="2000" v-model="goal" aria-label="组目标" placeholder="目标（可选）" />
        <div class="row"><button type="button" class="btn btn-ghost btn-sm" @click="creating=false">取消</button>
          <button class="btn btn-primary btn-sm" :disabled="busy || !name.trim()">创建</button></div>
      </form>
      <div class="menu">
        <button v-for="(label,key) in sections" :key="key" :class="{ active: scope===key }" @click="choose(key)">{{ label }}</button>
      </div>
      <template v-for="closed in [false,true]" :key="String(closed)">
        <h4 v-if="groups.some(g=>!!g.archived_at===closed)">{{ closed ? "已归档" : "当前任务组" }}</h4>
        <div class="menu">
          <button v-for="g in groups.filter(g=>!!g.archived_at===closed)" :key="g.uid" :class="{active:scope===g.uid}" @click="choose(g.uid)">
            <span>{{ g.name }}</span><small>{{ groupRows.get(g.uid)?.length ?? 0 }}</small>
          </button>
        </div>
      </template>
    </aside>
    <section class="card main">
      <div class="row">
        <h2>{{ current?.name ?? sections[scope as keyof typeof sections] }}</h2>
        <div class="actions">
          <button v-if="current && !current.archived_at" class="btn btn-ghost btn-sm"
            @click="emit('board',current)">在看板查看</button>
          <button v-if="current" class="btn btn-ghost btn-sm" :disabled="busy"
            @click="groupAction([{ action:'archive_group',group_id:current.uid,archived:!current.archived_at }])">
            {{ current.archived_at ? "恢复组" : "归档组" }}
          </button>
          <button v-if="current && progress.done" class="btn btn-ghost btn-sm" @click="reuse={ group:current }">复用此组</button>
          <button class="btn btn-primary btn-sm" @click="reuse={}">从历史复用</button>
        </div>
      </div>
      <p v-if="current?.goal" class="goal">{{ current.goal }}</p>
      <GroupHandoff v-if="current" :key="current.uid" :group-id="current.uid" />
      <div class="summary" v-if="scope !== 'done' && scope !== 'canceled'">
        <span>{{ progress.total ? progress.done + ' / ' + progress.total + ' 已完成' : '暂无有效任务' }}</span>
        <progress v-if="progress.total" :value="progress.done" :max="progress.total"></progress>
        <span>{{ progress.ready }} 可推进</span>
        <span>{{ progress.blocked }} 有阻塞</span>
        <span>{{ progress.canceled }} 已取消</span>
      </div>
      <div class="tools">
        <input type="text" v-model="query" placeholder="搜索标题、描述或 #编号" aria-label="搜索组内任务" />
        <select v-model="filter" aria-label="筛选组内状态">
          <option value="">全部状态</option>
          <option value="actionable">可推进</option><option value="blocked">有阻塞</option>
          <option value="archived">已归档</option>
          <option v-for="(label,key) in statusNames" :key="key" :value="key">{{ label }}</option>
        </select>
      </div>
      <form v-if="current && !current.archived_at" class="new-task"
        @submit.prevent="groupAction([{ action:'create', title:taskName, quadrant, group_id:current.uid }])">
        <input v-model="taskName" type="text" maxlength="2000" aria-label="新成员标题" placeholder="在此组添加任务" />
        <select v-model="quadrant" aria-label="新成员象限">
          <option v-for="q in [1,2,3,4]" :value="q" :key="q">Q{{ q }}</option>
        </select>
        <button class="btn btn-primary btn-sm" :disabled="busy || !taskName.trim()">添加</button>
      </form>
      <p v-if="error" role="alert">{{ error }}</p>
      <div class="list">
        <article v-for="t in visible.slice(0,limit)" :key="t.id" class="row task">
          <button class="title" @click="editing=t">
            <strong>{{ t.title }}</strong>
            <small>#{{ taskNumber(t) }} · Q{{ t.quadrant }}
              <template v-if="t.note_count"> · 备注 {{ t.note_count }}</template>
              <template v-if="archived(t)"> · 已归档</template>
              <template v-if="t.completed_at"> · {{ new Date(t.completed_at).toLocaleDateString() }}</template>
              <template v-if="t.plan?.blocked_by_ids.length"> · 等待 {{ t.plan.blocked_by_ids.length }} 项</template>
            </small>
          </button>
          <div class="actions">
            <button class="badge" @click="editing=t">{{ statusNames[stage(t)] }}</button>
            <button v-if="t.done" class="link" @click="reuse={source:t}">复用</button>
            <button v-else-if="stage(t)!=='canceled'" class="link" @click="reuse={target:t}">用历史拆分</button>
          </div>
        </article>
        <button v-if="visible.length > limit" class="link" @click="limit+=100">加载更多 · 还剩 {{ visible.length-limit }} 项</button>
        <p v-if="!visible.length" class="empty">{{ current && !members.length ? "在任务详情中选择此组，或从看板多选后移入。" : "暂无匹配任务" }}</p>
      </div>
    </section>
    <TaskEditDialog v-if="editing" :task="editing" @close="editing=null; refresh()" />
    <HistoryDialog v-if="reuse" v-bind="reuse" :groups="groups" @close="reuse=undefined" @created="created" />
  </div>
</template>

<style scoped>
.workspace { display:grid; grid-template-columns: minmax(180px, 23%) minmax(0,1fr); gap:14px; padding:16px; height:100%; font-size:13px; }
aside,.main { padding:18px; overflow:auto; min-width:0; }
.main { display:flex; flex-direction:column; gap:14px; }
.row,.actions,.tools,.summary { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.row { justify-content:space-between; }
h2,h3,.goal,.menu span { overflow-wrap:anywhere; }
h2 { font-size:18px; }
h3 { font-size:14px; }
h4,.goal,small,.summary,.empty { color:var(--text-secondary); }
h4 { font-weight:500; margin:20px 0 0; font-size:12px; }
.menu,form { display:flex; flex-direction:column; gap:4px; margin-top:10px; }
.menu button { display:flex; justify-content:space-between; text-align:left; color:var(--text-secondary); padding:9px; border-radius:7px; }
.menu button:hover,.task:hover,.badge { background:var(--surface-2); }
.menu button.active { background:var(--primary-light); color:var(--primary); font-weight:600; }
.link { color:var(--primary); padding:5px 0; font-size:12px; }
.link:hover { text-decoration:underline; }
.summary { background:var(--surface-2); border-radius:8px; padding:12px; }
progress { height:6px; width:110px; accent-color:var(--primary); }
.tools input { flex:1; min-width:115px; }
select { width:auto; }
.new-task { flex-direction:row; margin:0; gap:8px; }
.new-task input { min-width:0; }
.list { overflow:auto; }
.task { padding:12px 6px; border-top:1px solid var(--border-light); }
.title { flex:1; text-align:left; min-width:135px; overflow-wrap:anywhere; color:var(--text); }
.title small { display:block; margin-top:4px; }
.badge { color:var(--text-secondary); font-size:12px; padding:4px 8px; border:1px solid var(--border); border-radius:12px; }
.empty { padding:40px 10px; text-align:center; }
[role=alert] { color:var(--danger); }
@media(max-width:700px) {
  .workspace { display:block; padding:8px; overflow:auto; }
  .main,aside { padding:12px; }
  aside { margin-bottom:8px; }
  .menu { flex-direction:row; flex-wrap:wrap; }
  .menu button { gap:6px; padding:6px; }
  .list { overflow:visible; }
}
</style>
