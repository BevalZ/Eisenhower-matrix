import { describe, expect, it } from "vitest";
import {
  buildRecurrenceValue,
  normalizeRecurrence,
  parseRecurrenceState,
  recurrenceLabel,
} from "./recurrence";

describe("recurrence helpers", () => {
  it("normalizes valid recurrence expressions and rejects invalid ones", () => {
    expect(normalizeRecurrence(null)).toBeNull();
    expect(normalizeRecurrence("")).toBeNull();
    expect(normalizeRecurrence("  ")).toBeNull();
    expect(normalizeRecurrence("DAILY")).toBe("daily");
    expect(normalizeRecurrence(" weekly ")).toBe("weekly");
    expect(normalizeRecurrence("Monthly")).toBe("monthly");
    expect(normalizeRecurrence("every:1")).toBe("every:1");
    expect(normalizeRecurrence("every:365")).toBe("every:365");
    expect(normalizeRecurrence("every:0")).toBeNull();
    expect(normalizeRecurrence("every:366")).toBeNull();
    expect(normalizeRecurrence("hourly")).toBeNull();
  });

  it("formats Chinese recurrence labels", () => {
    expect(recurrenceLabel(null)).toBe("");
    expect(recurrenceLabel("daily")).toBe("每天");
    expect(recurrenceLabel("weekly")).toBe("每周");
    expect(recurrenceLabel("monthly")).toBe("每月");
    expect(recurrenceLabel("every:10")).toBe("每10天");
  });

  it("round-trips form preset state and clamps custom days", () => {
    expect(parseRecurrenceState(null)).toEqual({ preset: "", customDays: 3 });
    expect(parseRecurrenceState("weekly")).toEqual({ preset: "weekly", customDays: 3 });
    expect(parseRecurrenceState("every:14")).toEqual({ preset: "custom", customDays: 14 });
    expect(buildRecurrenceValue("", 5)).toBeNull();
    expect(buildRecurrenceValue("monthly", 5)).toBe("monthly");
    expect(buildRecurrenceValue("custom", 7)).toBe("every:7");
    expect(buildRecurrenceValue("custom", 999)).toBe("every:365");
    expect(buildRecurrenceValue("custom", 0)).toBe("every:1");
  });
});
