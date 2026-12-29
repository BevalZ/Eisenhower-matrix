import { useTasks } from "./useTasks";
import { useToast } from "./useToast";

export function useBatchActions() {
  const { tasks, writeTasks, reloadTasksFully, restoreTasks, refreshPlans } = useTasks();
  const toast = useToast();

  async function deleteTasksBatch(ids: number[]) {
    if (!ids.length) return;
    const idSet = new Set(ids);
    const removed = tasks.value.filter((t) => idSet.has(t.id));
    if (!removed.length) return;
    tasks.value = tasks.value.filter((t) => !idSet.has(t.id));
    try {
      const deleted = await writeTasks<number[]>("delete_tasks_batch", { ids: removed.map((t) => t.id) });
      if (removed.some(t => t.plan || t.done)) await refreshPlans();
      if (deleted.length) {
        toast.show(`已删除 ${deleted.length} 个任务`, {
          action: { label: "撤销", run: () => restoreTasks(deleted) },
        });
      }
    } catch (err) {
      toast.showError("批量删除失败", err);
      await reloadTasksFully().catch(() => {});
    }
  }

  return { deleteTasksBatch };
}
