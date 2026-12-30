import type { Task, AgentProposal, TaskStatus } from "../src/types";
export function duplicateIndex(tasks: readonly Task[]): (input: AgentProposal) => {
  task: Task; reason: string; differences: string[];
}[];
export function blockers(index: ReadonlyMap<number,Task>, id: number, maxDepth?: number, limit?: number): {
  id: number;
  nodes: { id: number; depth: number; display_id: string; title: string; status: TaskStatus; reasons: string[]; actionable: boolean }[];
  edges: { from: number; to: number; kind: "dependency" | "canceled_dependency" | "child" }[];
  related_ids: number[]; missing_ids: number[]; truncated: boolean; needs_decision: boolean;
};
