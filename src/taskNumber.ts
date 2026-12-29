import type { Task } from "./types";

type Numbered = Pick<Task, "id" | "display_id">;

/** Older bridges only supply the local integer ID. */
export function taskNumber(task: Numbered): string {
  return task.display_id || String(task.id);
}

export function numberOf(index: ReadonlyMap<number, Numbered>, id: number): string {
  return index.get(id)?.display_id || String(id);
}

export function parentNumber(task: Task): string {
  const path = taskNumber(task);
  const dot = path.lastIndexOf(".");
  return dot < 0 ? String(task.plan?.parent_id ?? "") : path.slice(0, dot);
}

// A complete #number is exact. A trailing dot explicitly searches descendants.
// Plain text and tags remain searchable, including numbers in titles.
export function matchesTaskTerm(task: Task, term: string, text: string): boolean {
  if (/^#?\d+(?:\.\d+)*\.?$/.test(term)) {
    const number = term.replace(/^#/, "");
    if (number.endsWith(".")) return taskNumber(task).startsWith(number);
    if (taskNumber(task) === number) return true;
    if (term.startsWith("#")) return false;
  }
  return text.includes(term);
}
