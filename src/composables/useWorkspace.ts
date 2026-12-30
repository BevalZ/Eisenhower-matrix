import { invoke } from "@tauri-apps/api/core";
import { onMounted, ref, watch } from "vue";
import { useAppEvent } from "./useAppEvent";
import { useToast } from "./useToast";
import { useTasks } from "./useTasks";
import type { TaskGroup, TaskNote, NoteInput, StatusEvent } from "../taskWorkspace";
import type { PreviewResult, BatchPreconditions } from "../types";

export interface Workspace {
  groups: TaskGroup[];
  notes: TaskNote[];
  events: StatusEvent[];
  references?: {task_id: number; body: string; reusable: boolean}[];
}
export interface BatchResult {
  created_group_ids?: string[];
  created_ids: number[];
  updated_ids: number[];
}

const groupRevision = ref(0);

/** Keep open selectors in sync with groups created by another board control. */
export function useGroupOptions() {
  const groups = ref<TaskGroup[]>([]);
  const { showError } = useToast();
  let request = 0;
  async function refresh() {
    const current = ++request;
    try {
      const data = await invoke<Workspace>("task_workspace");
      if (current === request) groups.value = data.groups.filter(g => !g.archived_at);
    } catch (err) {
      if (current === request) showError("读取任务组失败", err);
    }
  }
  onMounted(refresh);
  useAppEvent("tasks-changed", refresh);
  watch(groupRevision, refresh);
  return groups;
}

export function useWorkspace() {
  const { writeTasks, refreshPlans } = useTasks();
  function loadWorkspace(id?: number, references = false) {
    return invoke<Workspace>("task_workspace", { id, references });
  }
  async function saveNote(id: number, note: NoteInput | null, old?: TaskNote) {
    const edit = old ? [old.uid, old.updated_at, old.updated_by] : null;
    await writeTasks("save_task_note", { id, edit, note });
    await refreshPlans();
  }
  function previewBatch(ops: object[], cursor?: string) {
    return invoke<PreviewResult>("workspace_batch", { ops, preview: true, cursor });
  }
  async function applyBatch(ops: object[], preconditions?: BatchPreconditions, idempotencyKey?: string) {
    const result = await writeTasks<BatchResult>("workspace_batch", { ops, preview: false, preconditions, idempotencyKey });
    if (result.created_group_ids?.length || ops.some(op => "action" in op && op.action === "archive_group")) {
      groupRevision.value++;
    }
    await refreshPlans();
    return result;
  }
  return { loadWorkspace, saveNote, previewBatch, applyBatch };
}
