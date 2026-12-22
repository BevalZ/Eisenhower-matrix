import { describe, expect, it, vi } from "vitest";
import {
  buildMcpConfigSnippet,
  createHttpTransport,
  filterPopupTasks,
  formatTasksForAgent,
  normalizePopupPayload,
  normalizeProposal,
} from "./agentBridge";
import type { Task } from "./types";

function makeTask(partial: Partial<Task> & { id: number; title: string }): Task {
  return {
    description: "",
    quadrant: 2,
    priority: 60,
    importance_score: 3,
    urgency_score: 2,
    done: false,
    created_at: 1000,
    completed_at: null,
    due_at: null,
    ...partial,
  };
}

describe("agentBridge pure helpers", () => {
  it("normalizes proposals and defaults to review mode when proposals are present", () => {
    const payload = normalizePopupPayload({
      proposals: [
        {
          id: "",
          action: "create",
          title: "补齐发布说明",
          description: "来自对话",
          quadrant: 1,
          reason: "发版前必须完成",
        },
      ],
    });
    expect(payload.mode).toBe("review");
    expect(payload.proposals).toHaveLength(1);
    expect(payload.proposals[0].id).toBe("p-1");
    expect(payload.proposals[0].priority).toBe(70);

    const invalid = normalizeProposal({ action: "unknown" as never, quadrant: 99 as never }, 2);
    expect(invalid.action).toBe("create");
    expect(invalid.quadrant).toBe(2);
    expect(invalid.id).toBe("p-3");
  });

  it("filters popup tasks by quadrant, overdue, taskIds, done state and search query", () => {
    const now = 10_000;
    const tasks = [
      makeTask({ id: 1, title: "修复登录崩溃", quadrant: 1, due_at: 5_000 }),
      makeTask({ id: 2, title: "重构文档", quadrant: 2, due_at: 20_000 }),
      makeTask({ id: 3, title: "已完成旧项", quadrant: 1, done: true, due_at: 1_000 }),
    ];

    expect(filterPopupTasks(tasks, { quadrant: "all", includeDone: false, now }).map((t) => t.id)).toEqual([1, 2]);
    expect(filterPopupTasks(tasks, { quadrant: "overdue", includeDone: true, now }).map((t) => t.id)).toEqual([1]);
    expect(filterPopupTasks(tasks, { quadrant: 1, includeDone: true, now }).map((t) => t.id)).toEqual([1, 3]);
    expect(filterPopupTasks(tasks, { quadrant: "all", includeDone: true, query: "文档", now }).map((t) => t.id)).toEqual([2]);
    expect(filterPopupTasks(tasks, { quadrant: "all", includeDone: true, taskIds: [2, 3], now }).map((t) => t.id)).toEqual([2, 3]);
  });

  it("formats tasks and note as structured Markdown for any Agent chat", () => {
    const text = formatTasksForAgent(
      [makeTask({ id: 7, title: "上线前压测", quadrant: 1, priority: 92, description: "验证 10k 列表" })],
      "请帮我拆成今天下午的时间表",
    );
    expect(text).toContain("四象限任务上下文");
    expect(text).toContain("请帮我拆成今天下午的时间表");
    expect(text).toContain("#7 [Q1 重要且紧急] 上线前压测");
    expect(text).toContain("验证 10k 列表");
  });

  it("builds valid MCP JSON config snippet", () => {
    const parsed = JSON.parse(buildMcpConfigSnippet("/repo/agent/mcp-server.mjs"));
    expect(parsed.mcpServers["eisenhower-matrix"]).toEqual({
      command: "node",
      args: ["/repo/agent/mcp-server.mjs"],
    });
  });

  it("sends Bearer token via createHttpTransport", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ tasks: [makeTask({ id: 5, title: "HTTP 任务" })] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const transport = createHttpTransport("http://127.0.0.1:47322/", "secret-token");
      const list = await transport.getTasks();
      expect(list).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:47322/v1/tasks?include_done=true",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer secret-token",
          }),
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
