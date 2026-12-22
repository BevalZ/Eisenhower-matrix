export type RecurrencePreset = "" | "daily" | "weekly" | "monthly" | "custom";

export const RECURRENCE_OPTIONS: { value: RecurrencePreset; label: string }[] = [
  { value: "", label: "不重复" },
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
  { value: "monthly", label: "每月" },
  { value: "custom", label: "自定义天数" },
];

export function normalizeRecurrence(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === "daily" || s === "weekly" || s === "monthly") return s;
  const m = /^every:(\d+)$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 365) return `every:${n}`;
  }
  return null;
}

export function recurrenceLabel(raw: string | null | undefined): string {
  const norm = normalizeRecurrence(raw);
  if (!norm) return "";
  if (norm === "daily") return "每天";
  if (norm === "weekly") return "每周";
  if (norm === "monthly") return "每月";
  return `每${norm.slice(6)}天`;
}

export function parseRecurrenceState(raw: string | null | undefined): {
  preset: RecurrencePreset;
  customDays: number;
} {
  const norm = normalizeRecurrence(raw);
  if (!norm) return { preset: "", customDays: 3 };
  if (norm === "daily" || norm === "weekly" || norm === "monthly") {
    return { preset: norm, customDays: 3 };
  }
  return { preset: "custom", customDays: Number(norm.slice(6)) || 3 };
}

export function buildRecurrenceValue(preset: RecurrencePreset, customDays: number): string | null {
  if (!preset) return null;
  if (preset === "daily" || preset === "weekly" || preset === "monthly") return preset;
  const clamped = Math.min(365, Math.max(1, Math.round(Number(customDays) || 1)));
  return `every:${clamped}`;
}
