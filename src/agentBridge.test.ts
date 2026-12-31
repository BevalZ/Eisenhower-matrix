import { describe, expect, it, vi } from "vitest";
import {
  buildMcpConfigSnippet,
  createHttpTransport,
  filterPopupTasks,
  formatTasksForAgent,
  missingProposalRef,
  normalizePopupPayload,
  normalizeProposal,
  orderPopupTasks,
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
  it("checks the final selection when a historical parent depends on a later child", () => {
    const group = normalizeProposal({ action: "create_group", title: "本轮" }, 0);
    const parent = normalizeProposal({ action: "create", title: "交付", ref: "p", group_id: "@new",
      origin_id: 1, depends_on_ids: ["@c"] }, 1);
    const child = normalizeProposal({ action: "create", title: "检查", origin_id: 2,
      ref: "c", parent_id: "@p" }, 2);
    expect(missingProposalRef([group, parent, child])).toBeNull();
    expect(missingProposalRef([parent, child])).toBe("@new");
    expect(missingProposalRef([group, parent])).toBe("@c");
    expect(missingProposalRef([group, child])).toBe("@p");
    expect(missingProposalRef([group, { ...parent, origin_id: undefined }, child])).toBe("@c");
  });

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

    const legacy = normalizeProposal({ quadrant: 99 as never }, 2);
    expect(legacy.action).toBe("create");
    expect(legacy.quadrant).toBe(2);
    expect(legacy.id).toBe("p-3");
  });

  it("keeps restore proposals with and without a title distinct from new tasks", () => {
    for (const title of ["仅作提示", undefined]) {
      const proposal = normalizeProposal({ action: "restore", task_id: 43, title }, 0);
      expect(proposal).toMatchObject({ action: "restore", task_id: 43, title: title ?? "",
        quadrant: null, priority: null, description: null });
    }
    expect(() => normalizeProposal({ action: "unknown" as never, title: "不能误建" }, 0)).toThrow(/不支持的提案操作/);
    expect(() => normalizeProposal({ action: "create", task_id: 43, title: "不能误建" }, 0)).toThrow(/task_id/);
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

  it("shows Agent order and session notes without changing tasks or hiding other pick candidates", () => {
    const tasks = [
      makeTask({ id: 1, title: "汇报", priority: 80 }),
      makeTask({ id: 2, title: "确认数据", priority: 25 }),
      makeTask({ id: 3, title: "核对预算", priority: 95 }),
    ];
    const original = structuredClone(tasks);
    const payload = normalizePopupPayload({
      mode: "focus", task_ids: [2, 1, 2, 404], task_notes: { 2: "先核实数据，再汇报。" },
    });
    const focus = orderPopupTasks(tasks, payload);
    expect(focus.map(t => t.id)).toEqual([2, 1]);
    expect(payload.task_notes[focus[0].id]).toBe("先核实数据，再汇报。");
    expect(orderPopupTasks(tasks, { ...payload, mode: "pick" }).map(t => t.id)).toEqual([2, 1, 3]);
    expect(orderPopupTasks(tasks, { ...payload, mode: "board" }).map(t => t.id)).toEqual([3, 1, 2]);
    expect(orderPopupTasks(tasks, { ...payload, task_ids: [404] })).toEqual([]);
    expect(tasks).toEqual(original);
    expect(normalizePopupPayload({ mode: "focus" }).task_notes).toEqual({});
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

  it("receives a replacement Agent session on the first poll, then refreshes only tasks", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    let session = "first";
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      text: async () => JSON.stringify({ session_id: session, mode: "focus", task_notes: { 2: session } }),
    }));
    const onPayload = vi.fn(), onTasksChanged = vi.fn();
    const transport = createHttpTransport("http://127.0.0.1:47322", "");
    let stop: (() => void) | undefined;
    try {
      expect((await transport.getPopupState()).session_id).toBe("first");
      stop = transport.subscribe({ onPayload, onTasksChanged });
      session = "second";
      await vi.advanceTimersByTimeAsync(2500);
      expect(onPayload).toHaveBeenCalledWith(expect.objectContaining({ session_id: "second", task_notes: { 2: "second" } }));
      expect(onTasksChanged).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2500);
      expect(onTasksChanged).toHaveBeenCalledTimes(1);
      expect(onPayload).toHaveBeenCalledTimes(1);
    } finally {
      stop?.();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("sends Bearer token via createHttpTransport", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ tasks: [makeTask({ id: 5, title: "HTTP 任务" })] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const token = crypto.randomUUID();
      const transport = createHttpTransport("http://127.0.0.1:47322/", token);
      const list = await transport.getTasks();
      expect(list).toHaveLength(1);
      await transport.getTasks([7, 2]);
      expect(fetchMock).toHaveBeenLastCalledWith(
        "http://127.0.0.1:47322/v1/tasks?include_done=true&ids=7,2", expect.anything(),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:47322/v1/tasks?include_done=true",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${token}`,
          }),
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
