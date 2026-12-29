import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { formatTasksForAgent, missingProposalRef, normalizePopupPayload, normalizeProposal } from "./agentBridge";
import { emptyBoardFilter, matchesBoardFilter } from "./boardFilter";
import { applyTaskDelta } from "./taskDelta";
import { fieldsDiffer, reconcileTasks } from "./taskSnapshot";
import { selectDailyTriage } from "./triage";
import type { Task, TaskPlan } from "./types";

function linked(id: number, plan: Partial<TaskPlan>): Task {
  return {
    id, title: "任务 " + id, description: "", quadrant: 1, priority: 50,
    importance_score: 3, urgency_score: 3, done: false, created_at: 1,
    completed_at: null, due_at: null,
    plan: {
      parent_id: null, child_ids: [], depends_on_ids: [], related_ids: [], dependent_ids: [],
      blocked_by_ids: [],
      ...plan,
    },
  };
}

describe("task links", () => {
  it("preserves omitted and cleared fields separately through repeated popup normalization", () => {
    const sparse = normalizeProposal({ action: "update", task_id: 1, depends_on_ids: [4, "@qa"] }, 0);
    const clear = normalizeProposal({ action: "update", task_id: 2, parent_id: null, related_ids: [], recurrence: null }, 1);
    const payload = normalizePopupPayload({ proposals: [sparse, clear] });
    const [edit, reset] = JSON.parse(JSON.stringify(normalizePopupPayload(payload))).proposals;
    expect(edit).toMatchObject({ quadrant: null, priority: null, description: null, depends_on_ids: [4, "@qa"] });
    for (const key of ["due_at", "parent_id", "related_ids", "recurrence"]) expect(edit).not.toHaveProperty(key);
    expect(reset).toMatchObject({ parent_id: null, related_ids: [], recurrence: null });
    expect(normalizeProposal({ action: "create", importance_score: 4, urgency_score: 3 }, 1))
      .toMatchObject({ priority: 90, quadrant: 1 });
  });

  it("flags orphaned and forward references in review without treating task IDs as aliases", () => {
    const first = normalizeProposal({ action: "create", ref: "qa", parent_id: 10 }, 0);
    const second = normalizeProposal({ action: "create", depends_on_ids: ["@qa"] }, 1);
    expect(missingProposalRef([first, second])).toBeNull();
    expect(missingProposalRef([second])).toBe("@qa");
    expect(missingProposalRef([second, first])).toBe("@qa");
    expect(missingProposalRef([{ ...second, related_ids: ["@doc"] }, first])).toBe("@qa");
  });

  it("shows the stored quadrant and waiting IDs without ranking other quadrants", () => {
    const qa = { ...linked(1, { dependent_ids: [2] }), quadrant: 4 as const };
    const launch = { ...linked(2, { blocked_by_ids: [1], depends_on_ids: [1] }), due_at: 100, priority: 99 };
    const note = linked(3, { related_ids: [1] });
    const done = { ...linked(4, {}), done: true };
    const triage = selectDailyTriage([launch, note, qa, done], 200);
    expect(triage.overdue).toEqual([launch]);
    expect(triage.q1Focus).toEqual([launch, note]);
    expect(triage).not.toHaveProperty("nextActions");
    const ready = { ...emptyBoardFilter(), readiness: "ready" as const };
    expect(matchesBoardFilter(qa, ready)).toBe(true);
    expect(matchesBoardFilter(launch, ready)).toBe(false);
    expect(matchesBoardFilter(done, ready)).toBe(false);
    expect(matchesBoardFilter(launch, { ...ready, readiness: "blocked", quadrant: 1 })).toBe(true);
    expect(formatTasksForAgent([qa, launch])).toContain("等待 #1");
    expect(formatTasksForAgent([qa])).toContain("后续 #2");
  });

  it("avoids churn for identical plans, refreshes derived changes and clears the last link", () => {
    const task = linked(1, { parent_id: 5 });
    const current = [task];
    const incoming = JSON.parse(JSON.stringify(current));
    expect(reconcileTasks(current, incoming)).toBe(current);
    expect(fieldsDiffer(task, linked(1, { parent_id: 5, related_ids: [91] }))).toBe(true);
    const next = applyTaskDelta(current, {
      full: true, generation: 1, watermark: 2, removed: [], tasks: [{ ...task, plan: null }],
    });
    expect(next[0]).toBe(task);
    expect(next[0].plan).toBeNull();
  });

  it("preserves reactive plans across key reordering and still detects changes in each ID list", () => {
    const board = ref([linked(1, { related_ids: [2, 3] })]);
    const first = board.value[0].plan!;
    const edit = linked(1, { related_ids: [2, 3] });
    edit.title = "修改标题";
    edit.plan = Object.fromEntries(Object.entries(edit.plan!).reverse()) as TaskPlan;
    const changed = vi.fn();
    reconcileTasks(board.value, [edit], changed);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(board.value[0].title).toBe(edit.title);
    expect(board.value[0].plan).toBe(first);
    reconcileTasks(board.value, [linked(1, { related_ids: [2, 3] })], changed);
    expect(board.value[0].plan).toBe(first);
    for (const key of ["child_ids", "dependent_ids", "depends_on_ids", "related_ids", "blocked_by_ids"]) {
      expect(fieldsDiffer(board.value[0], linked(1, { related_ids: [2, 3], [key]: [2, 4] }))).toBe(true);
    }
    reconcileTasks(board.value, [linked(1, { related_ids: [2, 4] })], changed);
    expect(board.value[0].plan?.related_ids).toEqual([2, 4]);
    expect(changed).toHaveBeenCalledTimes(3);
  });
});
