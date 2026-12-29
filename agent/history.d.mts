import type { Task, Quadrant } from "../src/types";
import type { TaskGroup } from "../src/taskWorkspace";

type Source = { mode: "split" | "reuse"; target_task_id?: number; source_id?: number; source_group_id?: string };
export function similarCompleted(tasks: Task[], groups: TaskGroup[], query: string, target?: Task,
  notes?: { task_id: number; body: string; reusable: boolean }[]):
  { id: number; display_id: string; title: string; group_name: string; completed_at: number | null; reasons: string[]; steps: number }[];
export function collectSources(tasks: Task[], options: Source): Task[];
export function draftHistory(tasks: Task[], options: Source & {
  target_group_id?: string; group_name?: string; source_ids?: number[]; release_missing?: boolean;
  title_overrides?: Record<number, string>; dependency_map?: Record<number, number>;
}): {
  ops: { action: string; title: string; quadrant?: Quadrant; origin_id?: number; due_at?: number | null }[];
  proposals: object[];
  missing: { id: number; dependency_id: number; title: string; existing_id?: number; replacement_id?: number }[];
  skipped: { id: number; title: string; existing_id: number }[];
  message?: string;
};
export function suggestedSteps(source: Task, notes?: { body: string; reusable: boolean }[]): string[];
