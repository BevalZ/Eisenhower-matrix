import { expect, it, vi } from "vitest";
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { reconcileTasks } from "./taskSnapshot";
import { applyTaskDelta } from "./taskDelta";
import { compareTasks, lowerBound } from "./ordering";
import { selectDailyTriage, shouldPromptDailyTriage } from "./triage";
import type { Task } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./composables/useToast", () => ({ useToast: () => ({ showError: vi.fn(), show: vi.fn() }) }));

function fixture(count: number): Task[] {
  return Array.from({ length: count }, (_, id) => ({ id, title: `Task ${id}`, description: "benchmark",
    quadrant: 1, priority: id % 100, importance_score: -1, urgency_score: -1,
    done: false, created_at: 1, completed_at: null, due_at: null }));
}

it("keeps a 10,000-task unchanged refresh stable and measures before/after work", () => {
  const data = fixture(10_000);
  function measure(reconcile: boolean) {
    const tasks = ref(data.map((task) => ({ ...task })));
    let sorts = 0;
    const sorted = computed(() => { sorts++; return [...tasks.value].sort(compareTasks); });
    const first = sorted.value;
    const start = performance.now();
    for (let i = 0; i < 10; i++) {
      const incoming = data.map((task) => ({ ...task }));
      tasks.value = reconcile ? reconcileTasks(tasks.value, incoming) : incoming;
      expect(sorted.value).toHaveLength(data.length);
    }
    return { ms: +(performance.now() - start).toFixed(2), sorts: sorts - 1, retained: sorted.value === first };
  }
  const before = measure(false);
  const after = measure(true);
  expect(after.sorts).toBe(0);
  expect(after.retained).toBe(true);
  console.info("10 x 10,000-task no-op refresh (ms are informational):", { before, after });
});

it("bounds batch reorder lookup work linearly at 5,000 tasks", async () => {
  const store = (await import("./composables/useTasks")).useTasks();
  let idReads = 0;
  store.tasks.value = fixture(5_000).map((task) => ({ ...task, get id() { idReads++; return task.id; } }));
  const start = performance.now();
  await store.reorderTasks(Array.from({ length: 5_000 }, (_, id) => ({ id, quadrant: 1, priority: 50 })));
  const ms = +(performance.now() - start).toFixed(2);
  expect(invoke).toHaveBeenCalledWith("reorder_tasks", expect.anything());
  expect(idReads).toBeLessThanOrEqual(10_000);
  console.info("5,000-task batch reorder:", { ms, idReads, previousLinearScanReads: 5_000 * 5_001 / 2 });
});

it("folds a one-row delta into a 10,000-task board without touching the rest", () => {
  const tasks = ref(fixture(10_000));
  const sorted = computed(() => [...tasks.value].sort(compareTasks));
  const grouped = computed(() => {
    const out: Record<number, Task[]> = { 1: [], 2: [], 3: [], 4: [] };
    for (const task of sorted.value) out[task.quadrant].push(task);
    return out;
  });
  expect(grouped.value[1]).toHaveLength(10_000);

  const edited = tasks.value[4_242];
  const start = performance.now();
  const unchanged: Task[][] = [];
  for (let i = 0; i < 50; i++) unchanged.push(applyTaskDelta(tasks.value, {
    generation: 1, watermark: 100 + i, full: false, tasks: [], removed: [],
  }));
  const noOpMs = +(performance.now() - start).toFixed(2);
  expect(unchanged.every((list) => list === tasks.value)).toBe(true);

  // The index and the sorted board should survive an edit to a non-ordering field.
  const before = grouped.value[1];
  const array = tasks.value;
  const index = new Map(tasks.value.map((t) => [t.id, t]));
  const startEdit = performance.now();
  tasks.value = applyTaskDelta(tasks.value, {
    generation: 1, watermark: 200, full: false,
    tasks: [{ ...edited, title: "edited" }], removed: [],
  }, index);
  expect(tasks.value).toBe(array);
  expect(edited.title).toBe("edited");
  expect(grouped.value[1]).toBe(before);
  const editMs = +(performance.now() - startEdit).toFixed(3);
  console.info("10,000-task incremental refresh:", { noOpMsFor50Deltas: noOpMs, editMs, changedObjects: 1 });
});

function linkedFixture(): Task[] {
  return fixture(10_000).map((task, i) => {
    const priority = (i * 86719 % 1000) / 10;
    const due = i % 83 === 0 ? 2000 : null;
    return {
      ...task, id: i + 1, quadrant: (i % 4 + 1) as Task["quadrant"], priority, due_at: due, recurrence: null,
      plan: {
        parent_id: null, child_ids: [], dependent_ids: [], depends_on_ids: [], related_ids: [(i ^ 1) + 1],
        blocked_by_ids: [],
      },
    };
  });
}

function medianMs(run: (i: number) => unknown) {
  const samples: number[] = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    run(i);
    if (i >= 2) samples.push(performance.now() - start);
  }
  return +samples.sort((a, b) => a - b)[3].toFixed(3);
}

it("compares 10,000 fresh task plans without serializing or invalidating them", () => {
  const tasks = ref(linkedFixture());
  const incoming = linkedFixture();
  const first = tasks.value[0].plan;
  const notify = vi.fn();
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    const next = reconcileTasks(tasks.value, incoming, notify);
    expect(stringify).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(next).toBe(tasks.value);
    expect(next[0].plan).toBe(first);
  } finally {
    stringify.mockRestore();
  }
});

it("measures linked board refresh, Q1 focus and startup prompt independently", async () => {
  const store = (await import("./composables/useTasks")).useTasks();
  store.tasks.value = linkedFixture();
  const incoming = linkedFixture();
  const first = store.tasksByQuadrant(1);
  const index = store.taskIndex.value;
  const snapshot = medianMs(() => reconcileTasks(store.tasks.value, incoming));
  const edit = medianMs((i) => {
    store.tasks.value = applyTaskDelta(store.tasks.value, {
      generation: 1, watermark: i + 1, full: false,
      tasks: [{ ...incoming[0], title: "edit " + i }], removed: [],
    }, store.taskIndex.value);
    return store.tasksByQuadrant(1);
  });
  const triage = medianMs(() => selectDailyTriage(store.tasks.value, 4000));
  const prompt = medianMs(() => shouldPromptDailyTriage(store.tasks.value, true, 4000, null));
  console.info("10,000 linked tasks, median ms (7 warm samples):", { snapshot, edit, triage, prompt });
  expect(store.tasksByQuadrant(1)).toBe(first);
  expect(store.taskIndex.value).toBe(index);
  expect(first.find((t) => t.id === 1)?.title).toBe("edit 8");
  expect(shouldPromptDailyTriage(store.tasks.value, true, 4000, null)?.totalActionable)
    .toBe(selectDailyTriage(store.tasks.value, 4000).totalActionable);
});

it("retains untouched quadrant array identities when only one quadrant changes", async () => {
  const store = (await import("./composables/useTasks")).useTasks();
  store.tasks.value = [
    ...fixture(100).map((t) => ({ ...t, quadrant: 1 as const })),
    ...fixture(100).map((t, i) => ({ ...t, id: 1000 + i, quadrant: 2 as const })),
    ...fixture(100).map((t, i) => ({ ...t, id: 2000 + i, quadrant: 3 as const })),
    ...fixture(100).map((t, i) => ({ ...t, id: 3000 + i, quadrant: 4 as const })),
  ];
  const q2Before = store.tasksByQuadrant(2);
  const q3Before = store.tasksByQuadrant(3);
  const q4Before = store.tasksByQuadrant(4);
  store.tasks.value = [...store.tasks.value, { ...fixture(1)[0], id: 9999, quadrant: 1 }];
  expect(store.tasksByQuadrant(1)).toHaveLength(101);
  expect(store.tasksByQuadrant(2)).toBe(q2Before);
  expect(store.tasksByQuadrant(3)).toBe(q3Before);
  expect(store.tasksByQuadrant(4)).toBe(q4Before);
});

it("bounds geometry reads independently of total DOM size", () => {
  const rows = [100, 1000, 10_000].map((cards) => {
    let reads = 0;
    const target = Math.floor(cards * 0.7);
    expect(lowerBound(cards, (i) => { reads++; return i >= target; })).toBe(target);
    expect(reads).toBeLessThanOrEqual(Math.ceil(Math.log2(cards + 1)));
    return { cards, previousGeometryReads: cards, geometryReads: reads };
  });
  console.info("Drag geometry budget:", rows);
});
