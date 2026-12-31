import type { PreviewResult, Task, TaskStatus } from "../src/types";

type Change = PreviewResult["changes"][number];
export const statusNames: Record<TaskStatus, string>;
export function previewLabels(preview: PreviewResult, tasks: ReadonlyMap<number, Pick<Task, "display_id" | "title">>): {
  number(change: Change): string;
  describe(change: Change): string;
};
