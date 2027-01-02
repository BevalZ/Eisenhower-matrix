import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Task } from "../types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./useToast", () => ({ useToast: () => ({ showError: vi.fn(), show: vi.fn() }) }));

function task(id: number): Task {
  return { id, title: `Task ${id}`, description: "", quadrant: 1, priority: 50,
    importance_score: 3, urgency_score: 3, done: false, created_at: 1,
    completed_at: null, due_at: null };
}
/** A full answer from `get_tasks_delta`, which is what a first read returns. */
function snapshot(tasks: Task[]) {
  return { generation: 1, watermark: 1, full: true, tasks, removed: [] };
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
beforeEach(() => { vi.resetModules(); vi.mocked(invoke).mockReset(); });

describe("task store", () => {
  it("captures the version before confirmation and does not restore on cancellation", async () => {
    const { restoreFromWebdav } = (await import("./useSettingsActions")).useSettingsActions();
    vi.mocked(invoke).mockResolvedValueOnce("old:1").mockResolvedValueOnce("new:2");
    await expect(restoreFromWebdav(() => {
      expect(invoke).toHaveBeenCalledWith("webdav_restore_version");
      return false;
    })).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    const conflict = new Error("本机数据已变化");
    vi.mocked(invoke).mockRejectedValueOnce(conflict);
    await expect(restoreFromWebdav(() => true)).rejects.toBe(conflict);
    expect(invoke).toHaveBeenLastCalledWith("restore_from_webdav", { expectedVersion: "new:2" });
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("skips the ID index on empty reads and keeps it live across edits and moves", async () => {
    const store = (await import("./useTasks")).useTasks();
    let reads = 0;
    const first = { ...task(1), get id() { reads++; return 1; } };
    const incremental = (rows: Task[], removed: number[] = []) => ({
      generation: 1, watermark: 2, full: false, tasks: rows, removed,
    });
    vi.mocked(invoke)
      .mockResolvedValueOnce(snapshot([first, task(2)]))
      .mockResolvedValueOnce(incremental([]))
      .mockResolvedValueOnce(incremental([{ ...task(1), title: "edited" }], [99]))
      .mockResolvedValueOnce(incremental([{ ...task(1), quadrant: 2 }]))
      .mockResolvedValueOnce(incremental([task(3)], [1]));
    await store.loadTasks();
    await store.loadTasks();
    expect(reads).toBe(0);

    const index = store.taskIndex.value;
    const sorted = store.tasksByQuadrant(1);
    await store.loadTasks();
    expect(store.taskIndex.value).toBe(index);
    expect(store.tasksByQuadrant(1)).toBe(sorted);
    expect(sorted[0].title).toBe("edited");
    await store.loadTasks();
    expect(store.taskIndex.value).toBe(index);
    expect(store.tasksByQuadrant(2)[0]).toBe(index.get(1));
    expect(store.tasksByQuadrant(1)).toEqual([index.get(2)]);
    await store.loadTasks();
    expect([...store.taskIndex.value.keys()]).toEqual([2, 3]);
    expect(store.tasksByQuadrant(2)).toHaveLength(0);
  });

  it("serializes writes while keeping optimistic updates immediate", async () => {
    const store = (await import("./useTasks")).useTasks();
    store.tasks.value = [task(1)];
    let firstDone!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise((resolve) => { firstDone = () => resolve(undefined); }))
      .mockResolvedValue(undefined);
    const first = store.toggleTaskDone(1);
    expect(store.tasks.value[0].done).toBe(true);
    const second = store.toggleTaskDone(1);
    expect(store.tasks.value[0].done).toBe(false);
    await flush();
    expect(invoke).toHaveBeenCalledTimes(1);
    firstDone();
    await Promise.all([first, second]);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("rolls back every move on failure and permits a subsequent write", async () => {
    const store = (await import("./useTasks")).useTasks();
    store.tasks.value = [task(1), task(2)];
    vi.mocked(invoke).mockRejectedValueOnce(new Error("disk full")).mockResolvedValue(undefined);
    await store.reorderTasks([{ id: 1, quadrant: 2, priority: 10 }, { id: 2, quadrant: 3, priority: 20 }]);
    expect(store.tasks.value.map((t) => [t.quadrant, t.priority])).toEqual([[1, 50], [1, 50]]);
    await store.toggleTaskDone(1);
    expect(store.tasks.value[0].done).toBe(true);
  });

  it("does not reload under a drag, and coalesces requests when the hold ends", async () => {
    const store = (await import("./useTasks")).useTasks();
    vi.mocked(invoke).mockResolvedValue(snapshot([task(1)]));
    const release = store.holdRemoteRefresh();
    const requests = Array.from({ length: 100 }, () => store.loadTasks({ quiet: true }));
    await flush();
    expect(invoke).not.toHaveBeenCalled();
    release();
    await Promise.all(requests);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(store.tasks.value).toHaveLength(1);
  });

  it("asks for increments once it has a cursor, and takes a full snapshot again after a bulk command", async () => {
    const store = (await import("./useTasks")).useTasks();
    const answers: Record<string, unknown> = {
      get_tasks_delta: snapshot([task(1)]),
      import_data: 1,
    };
    vi.mocked(invoke).mockImplementation((async (command: string) =>
      command in answers ? answers[command] : undefined) as never);

    await store.loadTasks();
    expect(invoke).toHaveBeenCalledWith("get_tasks_delta", { generation: null, watermark: null });

    answers.get_tasks_delta = { generation: 1, watermark: 5, full: false, tasks: [], removed: [1] };
    await store.loadTasks();
    expect(invoke).toHaveBeenLastCalledWith("get_tasks_delta", { generation: 1, watermark: 1 });
    expect(store.tasks.value).toHaveLength(0);

    // Import rewrites the table, so the cursor is dropped and the next read is a full one.
    const { importData } = (await import("./useTaskMutations")).useTaskMutations();
    await importData("{}");
    expect(invoke).toHaveBeenCalledWith("import_data", { json: "{}" });
    expect(invoke).toHaveBeenLastCalledWith("get_tasks_delta", { generation: null, watermark: null });
  });

  it("shows a committed WebDAV merge and preserves the upload error on conflict", async () => {
    const store = (await import("./useTasks")).useTasks();
    const { syncToWebdav } = (await import("./useSettingsActions")).useSettingsActions();
    vi.mocked(invoke).mockResolvedValueOnce(snapshot([task(1)]));
    await store.loadTasks();
    const conflict = new Error("WebDAV 文件再次被其他设备修改");
    vi.mocked(invoke).mockClear().mockImplementation((async (command: string) => {
      if (command === "sync_to_webdav") throw conflict;
      if (command === "get_tasks_delta") return snapshot([task(1), task(2)]);
      throw new Error("settings unavailable");
    }) as never);
    await expect(syncToWebdav()).rejects.toBe(conflict);
    expect(invoke).toHaveBeenCalledWith("get_tasks_delta", { generation: null, watermark: null });
    expect(invoke).toHaveBeenCalledWith("get_settings");
    expect(store.tasks.value.map(t => t.id)).toEqual([1, 2]);
  });

  it("appends the spawned recurring occurrence when toggle_task_done returns one", async () => {
    const store = (await import("./useTasks")).useTasks();
    const t1 = { ...task(1), recurrence: "daily" };
    const t2 = { ...task(2), recurrence: "daily", due_at: 9999 };
    store.tasks.value = [t1];
    vi.mocked(invoke).mockResolvedValueOnce(t2);

    await store.toggleTaskDone(1);
    expect(store.tasks.value.map((t) => t.id)).toEqual([1, 2]);
    expect(store.tasks.value[0].done).toBe(true);
    expect(store.tasks.value[1].done).toBe(false);
  });

  it("removes tasks optimistically in deleteTasksBatch and invokes delete_tasks_batch", async () => {
    const store = (await import("./useTasks")).useTasks();
    const { deleteTasksBatch } = (await import("./useBatchActions")).useBatchActions();
    store.tasks.value = [task(1), task(2), task(3)];
    vi.mocked(invoke).mockResolvedValueOnce([1, 3]);

    await deleteTasksBatch([1, 3]);
    expect(store.tasks.value.map((t) => t.id)).toEqual([2]);
    expect(invoke).toHaveBeenCalledWith("delete_tasks_batch", { ids: [1, 3] });
  });
});
