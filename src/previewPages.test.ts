import { describe, expect, it } from "vitest";
import { appendPreview } from "../agent/popup-review.mjs";
import type { PreviewResult } from "./types";

function page(offset: number, count: number, cursor: string | null): PreviewResult {
  return {
    offset, next_cursor: cursor, affected_count: 81, provisional_ids: [],
    preconditions: { request: "same", versions: { "预演分页": cursor ? "pending" : "final" } },
    changes: Array.from({ length: count }, (_, i) => ({ id: offset + i + 1, title: "部署", before: null, after: null })),
  };
}

describe("分页审核", () => {
  it("末页条件覆盖中间页，保留所有已读项", () => {
    const first = appendPreview(undefined, page(0, 40, "p2"));
    const second = appendPreview(first, page(40, 40, "p3"));
    const last = appendPreview(second, page(80, 1, null));
    expect(last.changes.map(c => c.id)).toEqual(Array.from({ length: 81 }, (_, i) => i + 1));
    expect(last.preconditions.versions["预演分页"]).toEqual("final");
  });
  it("拒绝旧版截断、跳页、混入其他操作或重复任务", () => {
    const first = appendPreview(undefined, page(0, 40, "p2"));
    expect(() => appendPreview(undefined, page(0, 40, null))).toThrow();
    expect(() => appendPreview(first, page(80, 1, null))).toThrow();
    const other = page(40, 40, "p3");
    other.preconditions.request = "other";
    expect(() => appendPreview(first, other)).toThrow();
    const duplicate = page(40, 40, "p3");
    duplicate.changes[1].id = 1;
    expect(() => appendPreview(first, duplicate)).toThrow();
  });
});
