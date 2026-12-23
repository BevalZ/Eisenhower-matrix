import { describe, expect, it } from "vitest";
import { parseQuickCapture } from "./quickCapture";

describe("parseQuickCapture", () => {
  // 2026-06-15 Monday 10:00 local
  const now = new Date(2026, 5, 15, 10, 0, 0).getTime();

  it("extracts quadrant, due date, and recurrence while keeping clean title", () => {
    const res = parseQuickCapture("周五前 写周报 #q2 每周", now);
    expect(res.title).toBe("写周报");
    expect(res.quadrant).toBe(2);
    expect(res.recurrence).toBe("weekly");
    expect(res.dueRaw).toBe("周五前");
    expect(res.dueAt).toBe(new Date(2026, 5, 19, 23, 59).getTime());
  });

  it("supports !1 shorthand and custom every:N days", () => {
    const res = parseQuickCapture("!1 明天 给绿植浇水 每3天", now);
    expect(res.title).toBe("给绿植浇水");
    expect(res.quadrant).toBe(1);
    expect(res.recurrence).toBe("every:3");
    expect(res.dueAt).toBe(new Date(2026, 5, 16, 23, 59).getTime());
  });

  it("handles plain titles without metadata tokens", () => {
    const res = parseQuickCapture("整理季度 OKR 文档", now);
    expect(res.title).toBe("整理季度 OKR 文档");
    expect(res.quadrant).toBeNull();
    expect(res.dueAt).toBeNull();
    expect(res.recurrence).toBeNull();
  });

  it("rejects out-of-range custom recurrence days", () => {
    const res = parseQuickCapture("测试任务 每0天 every:400", now);
    expect(res.recurrence).toBeNull();
  });

  it("preserves original text as title if input only has metadata tokens", () => {
    const res = parseQuickCapture("#q1 明天", now);
    expect(res.title).toBe("#q1 明天");
    expect(res.quadrant).toBe(1);
    expect(res.dueAt).not.toBeNull();
    expect(res.tags).toEqual([]);
  });

  it("extracts #tags while keeping them visible in title and ignoring #q1..#q4 / numeric hashes", () => {
    const res = parseQuickCapture("明天 修复回调超时 #支付 #API #q1 #123 每周", now);
    expect(res.title).toBe("修复回调超时 #支付 #API #123");
    expect(res.quadrant).toBe(1);
    expect(res.recurrence).toBe("weekly");
    expect(res.tags).toEqual(["支付", "api"]);
  });
});
