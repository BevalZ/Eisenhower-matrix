import { parseDueText } from "./dueInput";
import { normalizeRecurrence } from "./recurrence";
import type { Quadrant } from "./types";

export interface ParsedQuickCapture {
  title: string;
  quadrant: Quadrant | null;
  dueAt: number | null;
  dueRaw: string | null;
  recurrence: string | null;
  tags: string[];
}

const QUADRANT_TOKEN_RE = /(?:^|\s)(?:[#!]?q([1-4])|!([1-4]))(?=\s|$)/i;
const TAG_TOKEN_RE = /(?:^|[\s([{,;，；（）【])#([\p{L}\p{N}_\-/]{1,32})/gu;

export function extractTags(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(TAG_TOKEN_RE)) {
    const raw = (m[1] ?? "").toLowerCase();
    if (!raw || raw === "q1" || raw === "q2" || raw === "q3" || raw === "q4" || /^\d+$/.test(raw)) {
      continue;
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}
const REC_PATTERNS: Array<{ re: RegExp; resolve: (m: RegExpExecArray) => string | null }> = [
  { re: /(?:^|\s)(?:every:(\d+))(?=\s|$)/i, resolve: (m) => normalizeRecurrence(`every:${m[1]}`) },
  { re: /(?:^|\s)每(\d+)天(?=\s|$)/, resolve: (m) => normalizeRecurrence(`every:${m[1]}`) },
  { re: /(?:^|\s)(?:每天|每日|daily)(?=\s|$)/i, resolve: () => "daily" },
  { re: /(?:^|\s)(?:每周|每星期|每礼拜|weekly)(?=\s|$)/i, resolve: () => "weekly" },
  { re: /(?:^|\s)(?:每月|monthly)(?=\s|$)/i, resolve: () => "monthly" },
];

/**
 * Parse a single-line quick capture input into title, optional quadrant, due date, and recurrence.
 * Examples:
 * - "周五前 写周报 #q2 每周" -> { title: "写周报", quadrant: 2, dueAt: ..., recurrence: "weekly" }
 * - "!1 明天 修复线上支付超时" -> { title: "修复线上支付超时", quadrant: 1, dueAt: ..., recurrence: null }
 */
export function parseQuickCapture(raw: string, now = Date.now()): ParsedQuickCapture {
  let working = raw.trim();
  let quadrant: Quadrant | null = null;
  let recurrence: string | null = null;
  let dueAt: number | null = null;
  let dueRaw: string | null = null;

  // 1. Extract quadrant token (#q1, q2, !1, etc.)
  const qm = QUADRANT_TOKEN_RE.exec(working);
  if (qm) {
    quadrant = Number(qm[1] ?? qm[2]) as Quadrant;
    working = `${working.slice(0, qm.index)} ${working.slice(qm.index + qm[0].length)}`.trim();
  }

  // 2. Extract recurrence token
  for (const { re, resolve } of REC_PATTERNS) {
    const rm = re.exec(working);
    if (rm) {
      const parsed = resolve(rm);
      if (parsed) {
        recurrence = parsed;
        working = `${working.slice(0, rm.index)} ${working.slice(rm.index + rm[0].length)}`.trim();
        break;
      }
    }
  }

  // 3. Extract due date token from whitespace-separated tokens using existing parseDueText
  const tokens = working.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (const tok of tokens) {
    if (dueAt === null && tok.length >= 2) {
      const parsed = parseDueText(tok, now);
      if (typeof parsed === "number") {
        dueAt = parsed;
        dueRaw = tok;
        continue;
      }
    }
    kept.push(tok);
  }

  const title = kept.join(" ").trim();
  const finalTitle = title || raw.trim();
  return {
    title: finalTitle,
    quadrant,
    dueAt,
    dueRaw,
    recurrence,
    tags: extractTags(finalTitle),
  };
}
