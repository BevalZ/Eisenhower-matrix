import { h } from "vue";
import { renderToString } from "vue/server-renderer";
import { expect, it } from "vitest";
import BatchPreview from "./components/BatchPreview.vue";
import HistoryDependencies from "./components/HistoryDependencies.vue";
import type { PreviewResult, PreviewState, Task } from "./types";

const state = (display_id: string, origin_id: number | null = null): PreviewState => ({
  display_id, origin_id, actionable: true, state: "ready", status: "pending", note_count: 0,
  quadrant: 1, priority: 50, archived: false, due_at: null, plan: null,
});

function review(changes: PreviewResult["changes"]) {
  return renderToString(h(BatchPreview, {
    preview: { changes, affected_count: changes.length, provisional_ids: [],
      preconditions: { request: "preview", versions: {} } },
    tasks: new Map(), busy: false,
  }));
}

it("删除和恢复历史来源时，用预演里的层级编号解释副本变化", async () => {
  const source = { id: 2, title: "原步骤", before: state("1.10"), after: null };
  const copy = { id: 4, title: "当前步骤", before: state("3.1", 2), after: state("3.1") };
  expect(await review([source, copy])).toContain("历史来源 #1.10 将不可见");
  const restored = await review([source, copy].map(c => ({ ...c, before: c.after, after: c.before })));
  expect(restored).toContain("恢复 #1.10 · 原步骤");
  expect(restored).toContain("历史来源 #1.10 将恢复可见");
});

it("移动时保留新旧编号，来源不变时不提示来源变动", async () => {
  const html = await review([{ id: 4, title: "复核", before: state("3.1", 2), after: state("5.10.1", 2) }]);
  expect(html).toContain("#3.1 → #5.10.1");
  expect(html).not.toContain("历史来源");
});

it("推荐改名后的前置副本时，显示当前编号、标题和状态", async () => {
  const task: Task = { id: 7, display_id: "5.1.1", origin_id: 3, title: "校验签名", description: "",
    quadrant: 1, priority: 50, importance_score: 3, urgency_score: 3,
    done: true, created_at: 100, completed_at: 101, due_at: null };
  const html = await renderToString(h(HistoryDependencies, {
    missing: [{ id: 4, dependency_id: 3, title: "签名", existing_id: 7 }],
    tasks: new Map([[7, task]]), sourceIds: new Set([3, 4]), targetId: 5, modelValue: {}, release: false,
  }));
  expect(html).toContain("使用 #5.1.1 校验签名 · 已完成");
  expect(html).not.toContain("同名");
});
