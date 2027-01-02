import { invoke } from "@tauri-apps/api/core";
import {
  isUnscored,
  quadrantFromScores,
  scoresForQuadrant,
  type Quadrant,
  type Task,
  type TaskInput,
  type TaskUpdate,
} from "../types";
import { useTasks } from "./useTasks";
import { useToast } from "./useToast";
import { isThirdLevelChild } from "../taskTree";

export interface QuadrantCorrection {
  taskTitle: string;
  aiImportance: number;
  aiUrgency: number;
  aiQuadrant: number;
  userImportance: number;
  userUrgency: number;
  userQuadrant: Quadrant;
}

export function recordQuadrantCorrection(input: QuadrantCorrection) {
  invoke("record_feedback", { ...input }).catch(() => {});
}

/** AI learning: a first move out of the AI-chosen quadrant counts as a correction. */
export function learnFromMove(task: Task, from: Quadrant, to: Quadrant) {
  if (from === to || isUnscored(task)) return;
  if (quadrantFromScores(task.importance_score, task.urgency_score) !== from) return;
  const user = scoresForQuadrant(task.importance_score, task.urgency_score, to);
  recordQuadrantCorrection({
    taskTitle: task.title,
    aiImportance: task.importance_score,
    aiUrgency: task.urgency_score,
    aiQuadrant: from,
    userImportance: user.importance,
    userUrgency: user.urgency,
    userQuadrant: to,
  });
}

export function useTaskMutations() {
  const {
    tasks,
    taskIndex,
    writeTasks,
    loadTasks,
    reloadTasksFully,
    refreshPlans,
    restoreTasks,
    invalidateTaskCache,
  } = useTasks();
  const toast = useToast();

  function notifyChildAdded(parentId: number | null | undefined) {
    if (parentId != null && isThirdLevelChild(parentId, taskIndex.value)) {
      toast.show("层数过多可能会影响任务");
    }
  }

  async function createTask(input: TaskInput): Promise<Task> {
    const task = await writeTasks<Task>("create_task", { input });
    notifyChildAdded(input.parent_id);
    tasks.value = [...tasks.value, task];
    if (task.plan) await refreshPlans();
    return task;
  }

  async function updateTask(input: TaskUpdate) {
    const task = taskIndex.value.get(input.id);
    if (!task) throw new Error("任务已被删除");
    const previous = task.quadrant;
    const previousParent = task.plan?.parent_id;
    await writeTasks("update_task", { input });
    if (input.parent_id !== previousParent) notifyChildAdded(input.parent_id);
    learnFromMove(task, previous, input.quadrant);
    await refreshPlans();
  }

  async function clearDone() {
    if (!tasks.value.some((t) => t.done)) {
      toast.show("没有已完成的任务");
      return;
    }
    const linked = tasks.value.some((t) => t.done && t.plan);
    tasks.value = tasks.value.filter((t) => !t.done);
    try {
      const ids = await writeTasks<number[]>("clear_done_tasks");
      if (linked) await refreshPlans();
      toast.show(`已清除 ${ids.length} 个已完成任务`, {
        action: { label: "撤销", run: () => restoreTasks(ids) },
      });
    } catch (err) {
      toast.showError("清除失败", err);
      invalidateTaskCache();
      await loadTasks({ quiet: true }).catch(() => {});
    }
  }

  async function importData(json: string): Promise<number> {
    const count = await writeTasks<number>("import_data", { json });
    await reloadTasksFully();
    return count;
  }

  return { createTask, updateTask, clearDone, importData, recordQuadrantCorrection };
}
