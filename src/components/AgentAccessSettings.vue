<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../composables/useToast";
import type { AgentAccess } from "../types";

type SavedAccess = AgentAccess & { version: string };
const saved = ref<SavedAccess>();
const mode = ref<AgentAccess["mode"]>("read_only");
const limited = ref(true);
const selected = ref<string[]>([]);
const busy = ref(false);
const message = ref("");
const modes = [
  { id: "read_only", title: "只读", hint: "可查询、展示与选择任务，不能提案或修改。" },
  { id: "propose", title: "仅提案", hint: "可预演修改，须由你在审核小窗确认后才能写入。" },
  { id: "direct", title: "按授权直接写入", hint: "允许 Agent 直接执行修改。使用时仍需明确授权。" },
] as const;
const changed = computed(() => saved.value && (mode.value !== saved.value.mode ||
  JSON.stringify(limited.value ? selected.value : null) !== JSON.stringify(saved.value.group_ids)));

async function sync(save = false) {
  busy.value = true;
  message.value = "";
  try {
    const next = save
      ? await invoke<SavedAccess>("set_agent_access", {
          input: { mode: mode.value, group_ids: limited.value ? selected.value : null, version: saved.value?.version },
        })
      : await invoke<SavedAccess>("get_agent_access");
    saved.value = next;
    mode.value = next.mode;
    limited.value = next.group_ids !== null;
    selected.value = next.group_ids?.filter(id => next.groups?.some(g => g.uid === id)) ?? [];
    if (save) message.value = "接入权限已生效，请重新打开待审核的提案。";
  } catch (error) {
    message.value = errorText(error);
  } finally { busy.value = false; }
}
onMounted(() => void sync());
</script>

<template>
  <h3 class="section-label">Agent 接入权限</h3>
  <p class="hint">同一台设备、同一数据库的新版桌面与独立服务共用。此设置不随同步或备份转移。</p>
  <fieldset v-if="saved" :disabled="busy">
    <legend>允许的操作</legend>
    <label v-for="option in modes" :key="option.id">
      <input v-model="mode" type="radio" name="access-mode" :value="option.id" />
      <span>{{ option.title }}<small>{{ option.hint }}</small></span>
    </label>
    <label class="scope">
      <input v-model="limited" type="checkbox" />
      仅允许选中的任务组
    </label>
    <div v-if="limited" class="groups">
      <label v-for="g in saved.groups" :key="g.uid">
        <input v-model="selected" type="checkbox" :value="g.uid" />
        <span>{{ g.name }} <small>{{ g.uid }}</small></span>
      </label>
    </div>
    <p class="hint" v-if="!limited">允许全部组和未分组的任务。</p>
    <p class="hint" v-else-if="!selected.length">未选中任务组，保存后 Agent 将看不到任何任务。</p>
    <p class="hint" v-else>已选 {{ selected.length }} 组。可看组内简报，不提供全局统计。涉及其他组的修改请到主看板操作。</p>
  </fieldset>
  <div class="controls">
    <button class="btn btn-primary btn-sm" :disabled="busy || !changed" @click="sync(true)">保存权限</button>
    <button class="btn btn-ghost btn-sm" :disabled="busy" @click="sync()">重新读取</button>
    <span role="status" class="hint">{{ message }}</span>
  </div>
</template>

<style scoped>
h3 { margin: 0; font-size: 14px; }
fieldset { min-width: 0; border: none; padding: 0; margin: 10px 0; }
legend, .hint, small { color: var(--text-secondary); font-size: 12px; line-height: 1.6; }
label { display: flex; align-items: flex-start; gap: 8px; margin: 9px 0; cursor: pointer; font-size: 13px; overflow-wrap: anywhere; }
input { flex: none; margin: 2px 0; accent-color: var(--primary); }
small { display: block; }
.scope { border-top: 1px solid var(--border); padding-top: 12px; }
.groups { max-height: 156px; overflow-y: auto; padding-left: 20px; }
.controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
</style>
