import { policy, checkOps, checkResult } from "./access.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fingerprint, lookupReceipt, preconditions, previewPage, verify } from "./batch-guard.mjs";
import { attachPlans, planReader, buildPlans, hasLinks, previewChanges, proposalAction, registerRef, writeLinks } from "./planning.mjs";

import { addAgentNote, applyFields, archiveGroup, createGroup, initFields, isActionable, nextStatus, statuses } from "./workspace.mjs";

const TASK_COLUMNS = fs.readFileSync(new URL("./task-columns.sql", import.meta.url), "utf8");
const REFERENCE_NOTES = fs.readFileSync(new URL("./reusable-notes.sql", import.meta.url), "utf8");
const DIGEST = fs.readFileSync(new URL("./digest.sql", import.meta.url), "utf8");
const WORKSPACE = fs.readFileSync(new URL("./workspace.sql", import.meta.url), "utf8");
const WATERMARK = `SELECT MAX(COALESCE((SELECT MAX(updated_at) FROM tasks),0),
  COALESCE((SELECT MAX(updated_at) FROM task_groups),0),COALESCE((SELECT MAX(updated_at) FROM task_comments),0)) AS wm`;

const QUADRANT_NAMES = {
  1: "重要且紧急（立即做）",
  2: "重要不紧急（计划做）",
  3: "紧急不重要（委托或快做）",
  4: "不重要不紧急（删除或少做）",
};

const DEFAULT_PRIORITY = { 1: 70, 2: 60, 3: 40, 4: 20 };

export function scoresToQuadrant(importance, urgency) {
  const important = importance >= 2.5;
  const urgent = urgency >= 2.5;
  if (important && urgent) return 1;
  if (important) return 2;
  if (urgent) return 3;
  return 4;
}

export function computePriority(importance, urgency) {
  return (importance / 4.0 * 0.6 + urgency / 4.0 * 0.4) * 100.0;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function validQuadrant(q) {
  const n = Number(q);
  return Number.isInteger(n) && n >= 1 && n <= 4 ? n : null;
}

export function normalizeRecurrence(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (s === "daily" || s === "weekly" || s === "monthly") return s;
  if (s.startsWith("every:")) {
    const rest = s.slice(6);
    if (/^\d+$/.test(rest)) {
      const n = Number(rest);
      if (Number.isInteger(n) && n >= 1 && n <= 365) {
        return `every:${n}`;
      }
    }
  }
  throw new Error("重复周期仅支持 daily / weekly / monthly / every:N（1-365天）");
}

function daysInMonth(year, month1Based) {
  return new Date(year, month1Based, 0).getDate();
}

export function nextRecurrenceDueAt(dueAt, recurrence, nowMs = Date.now()) {
  const norm = normalizeRecurrence(recurrence);
  if (!norm) return null;

  let base;
  if (dueAt !== null && dueAt !== undefined && Number.isFinite(Number(dueAt)) && Number(dueAt) > 0) {
    base = new Date(Math.trunc(Number(dueAt)));
  } else {
    const today = new Date(nowMs);
    base = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 59, 59, 999);
  }

  const h = base.getHours();
  const min = base.getMinutes();
  const s = base.getSeconds();
  const ms = base.getMilliseconds();

  if (norm === "monthly") {
    const origDay = base.getDate();
    let totalMonths = base.getFullYear() * 12 + base.getMonth();
    for (let i = 0; i < 2000; i++) {
      totalMonths += 1;
      const ny = Math.floor(totalMonths / 12);
      const nm0 = totalMonths % 12;
      const day = Math.min(origDay, daysInMonth(ny, nm0 + 1));
      const candidate = new Date(ny, nm0, day, h, min, s, ms).getTime();
      if (candidate > nowMs) return candidate;
    }
    const ny = Math.floor(totalMonths / 12);
    const nm0 = totalMonths % 12;
    return new Date(ny, nm0, Math.min(origDay, daysInMonth(ny, nm0 + 1)), h, min, s, ms).getTime();
  }

  const stepDays = norm === "daily" ? 1 : norm === "weekly" ? 7 : Number(norm.slice(6));
  let y = base.getFullYear();
  let m0 = base.getMonth();
  let d = base.getDate();
  for (let i = 0; i < 2000; i++) {
    d += stepDays;
    const candidateDate = new Date(y, m0, d, h, min, s, ms);
    y = candidateDate.getFullYear();
    m0 = candidateDate.getMonth();
    d = candidateDate.getDate();
    const ts = candidateDate.getTime();
    if (ts > nowMs) return ts;
  }
  return new Date(y, m0, d, h, min, s, ms).getTime();
}

export function deterministicRecurrenceUid(parentUid, nextDueAt) {
  let root = String(parentUid || "");
  if (root.startsWith("rec:")) {
    const rest = root.slice(4);
    const idx = rest.lastIndexOf(":");
    if (idx > 0 && /^\d+$/.test(rest.slice(idx + 1))) {
      root = rest.slice(0, idx);
    } else {
      root = rest;
    }
  }
  const direct = `rec:${root}:${nextDueAt}`;
  if (direct.length <= 80) return direct;
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const buf = Buffer.from(root, "utf8");
  for (const b of buf) {
    h ^= BigInt(b);
    h = (h * prime) & mask;
  }
  return `rec:${h.toString(16).padStart(16, "0")}:${nextDueAt}`;
}

// Count Unicode code points just like Rust's chars().count(), including any
// tags added to the final title. A standalone edit must remain syncable.
function validateTaskText(title, description) {
  if ([...title].length > 2000 || [...description].length > 20_000) {
    throw new Error("任务标题或描述过长");
  }
}

export function normalizeCreateInput(raw) {
  const title = String(raw?.title ?? "").trim();
  if (!title) throw new Error("任务标题不能为空");
  const description = String(raw?.description ?? "");

  const hasBothScores =
    typeof raw?.importance_score === "number" &&
    Number.isFinite(raw.importance_score) &&
    typeof raw?.urgency_score === "number" &&
    Number.isFinite(raw.urgency_score);

  let quadrant;
  let priority;
  let importance;
  let urgency;

  if (hasBothScores) {
    importance = clamp(raw.importance_score, 0, 4);
    urgency = clamp(raw.urgency_score, 0, 4);
    quadrant = validQuadrant(raw.quadrant) ?? scoresToQuadrant(importance, urgency);
    priority = clamp(
      typeof raw.priority === "number" && Number.isFinite(raw.priority)
        ? raw.priority
        : computePriority(importance, urgency),
      0,
      100,
    );
  } else {
    quadrant = validQuadrant(raw?.quadrant) ?? 2;
    priority = clamp(
      typeof raw?.priority === "number" && Number.isFinite(raw.priority)
        ? raw.priority
        : DEFAULT_PRIORITY[quadrant],
      0,
      100,
    );
    importance = clamp(
      typeof raw?.importance_score === "number" && Number.isFinite(raw.importance_score)
        ? raw.importance_score
        : 2.5,
      0,
      4,
    );
    urgency = clamp(
      typeof raw?.urgency_score === "number" && Number.isFinite(raw.urgency_score)
        ? raw.urgency_score
        : 2.5,
      0,
      4,
    );
  }

  let dueAt = null;
  if (raw?.due_at !== undefined && raw?.due_at !== null) {
    const d = Number(raw.due_at);
    if (!Number.isSafeInteger(d) || d < 0) throw new Error("截止时间无效");
    dueAt = d;
  }

  const recurrence = normalizeRecurrence(raw?.recurrence);
  const finalTitle =
    Array.isArray(raw?.tags) && raw.tags.length > 0
      ? appendTagsToTitle(title, description, raw.tags)
      : title;

  validateTaskText(finalTitle, description);
  return {
    title: finalTitle,
    description,
    quadrant,
    priority,
    importance_score: importance,
    urgency_score: urgency,
    due_at: dueAt,
    recurrence,
  };
}

const TAG_CHAR_RE = /^[\p{L}\p{N}_\-/]+$/u;
const TAG_PREFIX_RE = /[\s([{,;，；（）【]/;

function normalizeTagToken(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^#+/, "");
  if (!cleaned || [...cleaned].length > 32) return null;
  if (!TAG_CHAR_RE.test(cleaned)) return null;
  const lower = cleaned.toLowerCase();
  if (lower === "q1" || lower === "q2" || lower === "q3" || lower === "q4") return null;
  if (/^\d+$/.test(lower)) return null;
  return lower;
}

export function extractTags(title = "", description = "") {
  const out = [];
  const seen = new Set();
  for (const text of [String(title ?? ""), String(description ?? "")]) {
    if (!text.includes("#")) continue;
    const chars = [...text];
    const len = chars.length;
    let i = 0;
    while (i < len) {
      if (chars[i] === "#") {
        const validPrefix = i === 0 || TAG_PREFIX_RE.test(chars[i - 1]);
        if (validPrefix) {
          let end = i + 1;
          while (end < len && TAG_CHAR_RE.test(chars[end])) end++;
          if (end > i + 1) {
            const candidate = chars.slice(i + 1, end).join("");
            const norm = normalizeTagToken(candidate);
            if (norm && !seen.has(norm)) {
              seen.add(norm);
              out.push(norm);
            }
            i = end;
            continue;
          }
        }
      }
      i++;
    }
  }
  return out;
}

export function appendTagsToTitle(title, description = "", tags = []) {
  const existing = new Set(extractTags(title, description));
  let out = String(title ?? "").trim();
  for (const raw of tags) {
    const norm = normalizeTagToken(raw);
    if (norm && !existing.has(norm)) {
      existing.add(norm);
      const clean = String(raw ?? "").trim().replace(/^#+/, "");
      out = out ? `${out} #${clean}` : `#${clean}`;
    }
  }
  return out;
}

function rowToTask(row) {
  return {
    id: Number(row.id),
    display_id: String(row.id),
    status: row.status, updated_at: row.updated_at,
    note_count: row.note_count, group_id: row.group_id, archived_at: row.archived_at,
    group_archived_at: row.group_archived_at, origin_id: row.origin_id, has_origin: Boolean(row.has_origin),
    plan: null,
    title: String(row.title),
    description: String(row.description ?? ""),
    quadrant: Number(row.quadrant),
    priority: Number(row.priority),
    importance_score: Number(row.importance_score),
    urgency_score: Number(row.urgency_score),
    done: Number(row.done) !== 0,
    created_at: Number(row.created_at),
    completed_at: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
    due_at: row.due_at === null || row.due_at === undefined ? null : Number(row.due_at),
    recurrence: row.recurrence ? String(row.recurrence) : null,
  };
}

function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export class AgentTaskDb {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.conn = new DatabaseSync(dbPath);
    this.conn.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;
    `);
    if (dbPath !== ":memory:") {
      this.conn.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
      `);
    }
    this.lastStamp = 0;
    this._deviceId = null;
    this._stmts = new Map();
    this.migrate();
  }

  stmt(sql) {
    let s = this._stmts.get(sql);
    if (!s) {
      s = this.conn.prepare(sql);
      this._stmts.set(sql, s);
    }
    return s;
  }

  close() {
    this._stmts.clear();
    this._deviceId = null;
    try {
      this.conn.close();
    } catch {
      /* ignore */
    }
  }

  migrate() {
    this.conn.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        quadrant INTEGER NOT NULL,
        priority REAL NOT NULL DEFAULT 50,
        importance_score REAL NOT NULL DEFAULT 2.5,
        urgency_score REAL NOT NULL DEFAULT 2.5,
        done INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_title TEXT NOT NULL DEFAULT '',
        ai_importance REAL NOT NULL,
        ai_urgency REAL NOT NULL,
        ai_quadrant INTEGER NOT NULL,
        user_importance REAL NOT NULL,
        user_urgency REAL NOT NULL,
        user_quadrant INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        created_at INTEGER NOT NULL
      );
    `);

    const cols = new Set(
      this.conn.prepare("PRAGMA table_info(tasks)").all().map((r) => String(r.name)),
    );
    const additions = [
      ["uid", "uid TEXT"],
      ["updated_at", "updated_at INTEGER NOT NULL DEFAULT 0"],
      ["updated_by", "updated_by TEXT NOT NULL DEFAULT ''"],
      ["deleted_at", "deleted_at INTEGER"],
      ["due_at", "due_at INTEGER"],
      ["recurrence", "recurrence TEXT"],
      ["links", "links TEXT"],
      ["status", "status TEXT NOT NULL DEFAULT 'pending'"],
      ["group_uid", "group_uid TEXT"],
      ["archived_at", "archived_at INTEGER"],
      ["origin_uid", "origin_uid TEXT"],
    ];
    for (const [col, ddl] of additions) {
      if (!cols.has(col)) {
        this.conn.exec(`ALTER TABLE tasks ADD COLUMN ${ddl}`);
      }
    }

    const missingUid = this.conn
      .prepare("SELECT id, created_at FROM tasks WHERE uid IS NULL OR uid = ''")
      .all();
    const fillUid = this.conn.prepare(
      "UPDATE tasks SET uid = ?, updated_at = CASE WHEN updated_at = 0 THEN ? ELSE updated_at END WHERE id = ?",
    );
    for (const row of missingUid) {
      fillUid.run(crypto.randomUUID(), row.created_at, row.id);
    }

    this.conn.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_links ON tasks(id) WHERE links IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_uid ON tasks(uid);
      CREATE INDEX IF NOT EXISTS idx_tasks_done_completed ON tasks(done, completed_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_quadrant ON tasks(quadrant, done);
      CREATE INDEX IF NOT EXISTS idx_tasks_active_order
        ON tasks(done ASC, priority DESC, id ASC) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks(updated_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_overdue
        ON tasks(due_at) WHERE done = 0 AND deleted_at IS NULL AND due_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_feedback_created_at ON feedback(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_task_events_task_id ON task_events(task_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_task_events_kind_time ON task_events(kind, created_at DESC);
    `);

    const pruneCutoff = Date.now() - 180 * 24 * 3600 * 1000;
    this.conn.prepare("DELETE FROM task_events WHERE created_at < ?").run(pruneCutoff);

    this.conn.exec(WORKSPACE);
    const wm = this.conn.prepare(WATERMARK).get();
    this.lastStamp = Number(wm?.wm ?? 0);
  }

  nextStamp() {
    const now = Date.now();
    this.lastStamp = now > this.lastStamp ? now : this.lastStamp + 1;
    return this.lastStamp;
  }

  deviceId() {
    if (this._deviceId) return this._deviceId;
    const row = this.stmt("SELECT value FROM settings WHERE key = 'device_id'").get();
    if (row?.value) {
      this._deviceId = String(row.value);
      return this._deviceId;
    }
    const id = crypto.randomUUID();
    this.stmt("INSERT OR REPLACE INTO settings (key, value) VALUES ('device_id', ?)").run(id);
    this._deviceId = id;
    return id;
  }

  getAllSettings() {
    const rows = this.stmt("SELECT key, value FROM settings").all();
    const out = {};
    for (const row of rows) {
      out[String(row.key)] = String(row.value);
    }
    return out;
  }

  setSettingsBatch(entries) {
    if (!entries) return;
    const list = Array.isArray(entries)
      ? entries
      : entries instanceof Map
        ? [...entries.entries()]
        : typeof entries === "object"
          ? Object.entries(entries)
          : [];
    if (list.length === 0) return;
    const upsert = this.stmt("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
    const del = this.stmt("DELETE FROM settings WHERE key = ?");
    this.conn.exec("BEGIN");
    try {
      for (const item of list) {
        const key = Array.isArray(item) ? item[0] : item?.key;
        const value = Array.isArray(item) ? item[1] : item?.value;
        if (key === undefined || key === null) continue;
        if (value === null || value === undefined) {
          del.run(String(key));
        } else {
          upsert.run(String(key), String(value));
        }
      }
      this.conn.exec("COMMIT");
    } catch (err) {
      this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  groups() {
    return this.stmt("SELECT uid,name,goal,archived_at,updated_at,updated_by FROM task_groups ORDER BY updated_at DESC,uid").all();
  }

  referenceNotes(limit, offset) {
    return this.stmt(REFERENCE_NOTES).all(limit, offset).map(n => ({ ...n, reusable: true }));
  }

  notes(id, reusable = false, limit = 100, offset = 0) {
    return this.stmt(`SELECT uid,task_uid,body,kind,author,reusable,created_at,updated_at,updated_by,deleted_at
      FROM task_comments WHERE task_uid=(SELECT uid FROM tasks WHERE id=? AND deleted_at IS NULL)
      AND deleted_at IS NULL AND (NOT ? OR reusable=1) ORDER BY created_at DESC,uid LIMIT ? OFFSET ?`)
      .all(id, Number(reusable), limit, offset).map((note) => ({ ...note, reusable: Boolean(note.reusable) }));
  }

  getTasks() {
    const rows = this.stmt(
      `SELECT ${TASK_COLUMNS}
       FROM tasks
       WHERE deleted_at IS NULL
       ORDER BY done ASC, priority DESC, id ASC`,
    ).all();
    return attachPlans(this, rows.map(rowToTask));
  }

  // A retained slot can point to a child which has since moved. Check each
  // live parent declaration, including the root, but allow hidden ancestors.
  lookupNumber(key) {
    if (!/^[1-9]\d*(\.[1-9]\d*)*$/.test(key)) return null;
    const [id,...slots]=key.split(".").map(Number);
    if (![id,...slots].every(Number.isSafeInteger)) return null;
    if (!slots.length) return id;
    let row=this.stmt("SELECT uid,id FROM tasks WHERE id=? AND json_extract(links,'$.parent_uid') IS NULL").get(id);
    for (const slot of slots) {
      if (!row) return null;
      row=this.stmt(`SELECT t.id,t.uid FROM task_child_slots s JOIN tasks t ON t.uid=s.child_uid
        WHERE s.parent_uid=? AND s.slot=? AND json_extract(t.links,'$.parent_uid')=s.parent_uid`).get(row.uid,slot);
    }
    return row?.id ?? null;
  }

  filterTasks(query = {}, offset = 0, now = Date.now()) {
    const qVal = query.quadrant !== undefined && query.quadrant !== "" ? Number(query.quadrant) : null;
    if (qVal !== null && !Number.isFinite(qVal)) return [];

    const rawDone =
      query.done === undefined || query.done === null || query.done === ""
        ? null
        : typeof query.done === "string"
          ? query.done.trim().toLowerCase()
          : query.done;
    const parseBool = (val) => {
      if (val === undefined || val === null || val === "") return null;
      const norm = typeof val === "string" ? val.trim().toLowerCase() : val;
      if (["1", "true", "yes", true].includes(norm)) return true;
      if (["0", "false", "no", false].includes(norm)) return false;
      return null;
    };
    const parseIntOpt = (val) => {
      if (val === undefined || val === null || val === "") return null;
      const n = Number(val);
      return Number.isFinite(n) ? Math.trunc(n) : null;
    };

    const deletedOnly = parseBool(query.deleted_only) === true;
    const includeDeleted = parseBool(query.include_deleted) === true;
    const hasCompletedRange =
      parseIntOpt(query.completed_after) !== null || parseIntOpt(query.completed_before) !== null;
    const includeDone =
      rawDone === "all" || deletedOnly || parseBool(query.include_done) === true;
    let doneVal;
    if (rawDone === "all") {
      doneVal = null;
    } else if (rawDone === null) {
      // 默认仅返回未完成项目；若按完成时间区间查询且未显式指定 done，则默认查已完成项。
      doneVal = hasCompletedRange ? true : includeDone ? null : false;
    } else {
      const parsed = parseBool(rawDone);
      doneVal = parsed !== null ? parsed : includeDone ? null : false;
    }
    const status = query.status || null;
    if (status && !statuses.includes(status)) throw new Error("无效的任务状态");
    if (status === "done" && rawDone === null) doneVal = true;
    const actionable = parseBool(query.actionable);
    const archived = parseBool(query.archived);
    const overdueOnly = parseBool(query.overdue) === true;
    if (overdueOnly && doneVal === true) return [];

    const hasDue = parseBool(query.has_due);
    const recurring = parseBool(query.recurring);
    const dueAfter = parseIntOpt(query.due_after);
    const dueBefore = parseIntOpt(query.due_before);
    const rawWithinHours = query.due_within_hours !== undefined && query.due_within_hours !== ""
      ? Number(query.due_within_hours)
      : null;
    const dueWithinHours =
      rawWithinHours !== null && Number.isFinite(rawWithinHours) && rawWithinHours > 0
        ? rawWithinHours
        : null;
    const createdAfter = parseIntOpt(query.created_after);
    const createdBefore = parseIntOpt(query.created_before);
    const completedAfter = parseIntOpt(query.completed_after);
    const completedBefore = parseIntOpt(query.completed_before);
    const sort = String(query.sort ?? "").trim().toLowerCase();

    const kw = String(query.q ?? "").trim().toLowerCase();
    const wantedTags = [];
    for (const rawField of [query.tag, query.tags]) {
      if (rawField === undefined || rawField === null || rawField === "") continue;
      const parts = Array.isArray(rawField) ? rawField : String(rawField).split(",");
      for (const p of parts) {
        const clean = String(p).trim().replace(/^#+/, "").toLowerCase();
        if (clean && !wantedTags.includes(clean)) wantedTags.push(clean);
      }
    }
    const tagFilter = wantedTags.length ? wantedTags : null;
    const rawIds = Array.isArray(query.ids) ? query.ids : String(query.ids ?? "").split(",");
    const keys = rawIds.map(s => String(s).trim().replace(/^#/, "")).filter(Boolean);
    const ids = keys.length ? new Set(keys.map(key=>this.lookupNumber(key)).filter(id=>id!=null)) : null;
    if (ids && ids.size === 0) return [];

    const rawLimit = query.limit ? Number(query.limit) : null;
    const hasPositiveLimit = rawLimit !== null && Number.isFinite(rawLimit) && rawLimit > 0;
    const limitInt = hasPositiveLimit ? Math.floor(rawLimit) : null;
    if (hasPositiveLimit && limitInt === 0) return [];

    const blocked = parseBool(query.blocked);
    if (deletedOnly && blocked !== null) return [];
    const conditions = deletedOnly
      ? ["deleted_at IS NOT NULL"]
      : includeDeleted && blocked === null
        ? ["1 = 1"]
        : ["deleted_at IS NULL"];
    const params = [];
    let jsIdFilter = null;
    let useDynamicSql = false;

    if (status) {
      conditions.push("status = ?");
      params.push(status);
    } else if (!deletedOnly) conditions.push("status <> 'canceled'");
    if (query.group_id) {
      conditions.push("group_uid = ?");
      params.push(query.group_id);
    }
    if (archived !== null) {
      conditions.push(archived ? "(archived_at IS NOT NULL OR group_archived_at IS NOT NULL)"
        : "(archived_at IS NULL AND group_archived_at IS NULL)");
    }
    if (actionable !== null) conditions.push("deleted_at IS NULL");
    if (qVal !== null) {
      conditions.push("quadrant = ?");
      params.push(qVal);
    }

    if (overdueOnly) {
      // Literal `done = 0` + `due_at IS NOT NULL` enables SQLite partial index `idx_tasks_overdue`.
      conditions.push("done = 0", "due_at IS NOT NULL", "due_at < ?");
      params.push(now);
    } else if (doneVal !== null) {
      conditions.push(doneVal ? "done = 1" : "done = 0");
    }

    if (hasDue === true) {
      conditions.push("due_at IS NOT NULL");
    } else if (hasDue === false) {
      conditions.push("due_at IS NULL");
    }
    if (recurring === true) {
      conditions.push("recurrence IS NOT NULL AND recurrence != ''");
    } else if (recurring === false) {
      conditions.push("(recurrence IS NULL OR recurrence = '')");
    }
    if (dueAfter !== null) {
      conditions.push("due_at IS NOT NULL AND due_at >= ?");
      params.push(dueAfter);
    }
    if (dueBefore !== null) {
      conditions.push("due_at IS NOT NULL AND due_at <= ?");
      params.push(dueBefore);
    }
    if (dueWithinHours !== null) {
      conditions.push("done = 0 AND due_at IS NOT NULL AND due_at <= ?");
      params.push(now + Math.round(dueWithinHours * 3600 * 1000));
    }
    if (createdAfter !== null) {
      conditions.push("created_at >= ?");
      params.push(createdAfter);
    }
    if (createdBefore !== null) {
      conditions.push("created_at <= ?");
      params.push(createdBefore);
    }
    if (completedAfter !== null) {
      conditions.push("completed_at IS NOT NULL AND completed_at >= ?");
      params.push(completedAfter);
    }
    if (completedBefore !== null) {
      conditions.push("completed_at IS NOT NULL AND completed_at <= ?");
      params.push(completedBefore);
    }

    if (query.uids !== undefined) {
      const uids = String(query.uids).split(",").filter(Boolean);
      if (!uids.length || uids.length>100) throw new Error("uids 需要 1–100 个任务 UID");
      conditions.push("uid IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(uids));
    }
    if (ids) {
      const idList = [...ids];
      if (idList.length <= 500) {
        conditions.push(`id IN (${idList.map(() => "?").join(", ")})`);
        params.push(...idList);
        useDynamicSql = true;
      } else {
        jsIdFilter = ids;
      }
    }

    let orderClause = deletedOnly
      ? "ORDER BY deleted_at DESC, id DESC"
      : "ORDER BY done ASC, priority DESC, id ASC";
    if (sort === "due_asc") {
      orderClause = "ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC, due_at ASC, priority DESC, id ASC";
    } else if (sort === "created_desc") {
      orderClause = "ORDER BY created_at DESC, id DESC";
    } else if (sort === "created_asc" || sort === "oldest") {
      orderClause = "ORDER BY created_at ASC, id ASC";
    } else if (sort === "completed_desc") {
      orderClause = "ORDER BY COALESCE(completed_at, 0) DESC, id DESC";
    }

    let sql = `SELECT ${TASK_COLUMNS}
               FROM tasks
               WHERE ${conditions.join(" AND ")}
               ${orderClause}`;

    const parent = String(query.parent_id ?? "").trim().replace(/^#/, "");
    const numberQuery = /^#?\d+(\.\d+)*$/.test(kw) ? kw.replace(/^#/, "") : "";
    const usePlan = blocked !== null || !!parent || actionable !== null || !!numberQuery;
    const pushLimitToSql = !usePlan && limitInt !== null && !kw && !jsIdFilter && !tagFilter;
    if (pushLimitToSql) {
      sql += " LIMIT ? OFFSET ?";
      params.push(limitInt, offset);
    }

    const statement = useDynamicSql ? this.conn.prepare(sql) : this.stmt(sql);
    if (pushLimitToSql || (!usePlan && !kw && !jsIdFilter && !tagFilter)) {
      return attachPlans(this, statement.all(...params).map(rowToTask));
    }

    // Stream through the ordered rows. A post-filter can match arbitrarily
    // late, so stop only once the requested number of matches has been seen.
    const out = [];
    const attach = usePlan ? planReader(this) : null;
    for (const row of statement.iterate(...params)) {
      if (jsIdFilter && !jsIdFilter.has(Number(row.id))) continue;
      if (tagFilter) {
        const taskTags = extractTags(row.title, row.description ?? "");
        if (!tagFilter.some(w => taskTags.includes(w))) continue;
      }
      if (kw && !numberQuery && !`${row.title} ${row.description ?? ""}`.toLowerCase().includes(kw)) continue;
      const task = rowToTask(row);
      if (attach) attach(task);
      if (actionable !== null && isActionable(task) !== actionable) continue;
      if (numberQuery && task.display_id !== numberQuery &&
          (kw.startsWith("#") || !`${task.title} ${task.description}`.includes(kw))) continue;
      if (parent && !(task.plan?.parent_id != null && (String(task.plan.parent_id) === parent ||
          task.display_id.slice(0, task.display_id.lastIndexOf(".")) === parent))) continue;
      if (blocked !== null && (task.done || Boolean(task.plan?.blocked_by_ids.length || task.plan?.blocked_outside_scope) !== blocked)) continue;
      if (offset > 0) { offset--; continue; }
      out.push(task);
      if (limitInt !== null && out.length >= limitInt) break;
    }
    return attach ? out : attachPlans(this,out);
  }

  getTask(id) {
    const row = this.stmt(
      `SELECT ${TASK_COLUMNS}
       FROM tasks WHERE id = ? AND deleted_at IS NULL`,
    ).get(Number(id));
    return row ? attachPlans(this, [rowToTask(row)])[0] : null;
  }

  getTasksByIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const ordered = [];
    const seen = new Set();
    for (const raw of ids) {
      const n = Number(raw);
      if (!Number.isFinite(n) || seen.has(n)) continue;
      seen.add(n);
      ordered.push(n);
    }
    if (ordered.length === 0) return [];

    const byId = new Map();
    const CHUNK = 500;
    for (let i = 0; i < ordered.length; i += CHUNK) {
      const slice = ordered.slice(i, i + CHUNK);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = this.conn
        .prepare(
          `SELECT ${TASK_COLUMNS}
           FROM tasks
           WHERE deleted_at IS NULL AND id IN (${placeholders})`,
        )
        .all(...slice);
      for (const row of rows) {
        const task = rowToTask(row);
        byId.set(task.id, task);
      }
    }

    const out = [];
    for (const id of ordered) {
      const task = byId.get(id);
      if (task) out.push(task);
    }
    return attachPlans(this, out);
  }

  createTask(raw) {
    return this.createTasksBatch([raw])[0];
  }

  createTasksBatch(items, nested = false) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const normalized = items.map((raw) => normalizeCreateInput(raw));
    const device = this.deviceId();
    const insert = this.stmt(
      `INSERT INTO tasks
         (title, description, quadrant, priority, importance_score, urgency_score,
          done, created_at, uid, updated_at, updated_by, due_at, recurrence)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    );
    const created = [];
    const refs = new Map();
    if (!nested) this.conn.exec("BEGIN IMMEDIATE");
    try {
      for (const input of normalized) {
        const now = this.nextStamp();
        const uid = crypto.randomUUID();
        const info = insert.run(
          input.title,
          input.description,
          input.quadrant,
          input.priority,
          input.importance_score,
          input.urgency_score,
          now,
          uid,
          now,
          device,
          input.due_at,
          input.recurrence,
        );
        const id = Number(info.lastInsertRowid);
        const raw = items[created.length];
        writeLinks(this, id, raw, refs, now, device);
        registerRef(refs, raw.ref, id);
        created.push({
          id, display_id: String(id), plan: null,
          ...input,
          ...initFields(this, id, raw, now, device),
          done: false,
          created_at: now,
          completed_at: null,
        });
      }
      if (items.some(hasLinks)) {
        buildPlans(this, true, refs);
        attachPlans(this, created);
      }
      if (!nested) this.conn.exec("COMMIT");
      return created;
    } catch (err) {
      if (!nested) this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  recordTaskEvent(taskId, kind, oldValue, newValue, createdAt) {
    this.stmt(
      `INSERT INTO task_events (task_id, kind, old_value, new_value, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      Number(taskId),
      String(kind),
      oldValue === null || oldValue === undefined ? null : String(oldValue),
      newValue === null || newValue === undefined ? null : String(newValue),
      Number(createdAt),
    );
  }

  getTaskEvents(taskId, limit = 50) {
    const cap = clamp(Math.trunc(Number(limit) || 50), 1, 200);
    const rows = this.stmt(
      `SELECT id, task_id, kind, old_value, new_value, created_at
       FROM task_events
       WHERE task_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    ).all(Number(taskId), cap);
    return rows.map((r) => ({
      id: Number(r.id),
      task_id: Number(r.task_id),
      kind: String(r.kind),
      old_value: r.old_value === null || r.old_value === undefined ? null : String(r.old_value),
      new_value: r.new_value === null || r.new_value === undefined ? null : String(r.new_value),
      created_at: Number(r.created_at),
    }));
  }

  patchTaskWithNext(id, patch, nested = false) {
    if (patch.title !== undefined && !String(patch.title).trim()) throw new Error("任务标题不能为空");
    const result = this.executeBatchOps([{ ...patch, action: "update", id: Number(id) }], false, {}, nested);
    return { task: this.getTask(id), next_task: result.spawned_tasks[0] ?? null };
  }

  patchTask(id, patch) {
    return this.patchTaskWithNext(id, patch).task;
  }

  toggleDoneWithNext(id, nested = false) {
    const task = this.getTask(id);
    if (!task) throw new Error("任务不存在或已被删除");
    return this.patchTaskWithNext(id, {done: !task.done}, nested);
  }

  toggleDone(id) {
    return this.toggleDoneWithNext(id).task;
  }

  setDoneWithNext(id, done) {
    return this.patchTaskWithNext(id, { done: Boolean(done) });
  }

  setDone(id, done) {
    return this.setDoneWithNext(id, done).task;
  }

  deleteTask(id) {
    const now = this.nextStamp();
    const device = this.deviceId();
    this.stmt(
      `UPDATE tasks
       SET deleted_at = ?, updated_at = ?, updated_by = ?
       WHERE id = ? AND deleted_at IS NULL`,
    ).run(now, now, device, Number(id));
  }

  restoreTasks(ids, nested = false) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    const now = this.nextStamp();
    const device = this.deviceId();
    const stmt = this.stmt(
      `UPDATE tasks
       SET deleted_at = NULL, updated_at = ?, updated_by = ?
       WHERE id = ? AND deleted_at IS NOT NULL`,
    );
    let restored = 0;
    if (!nested) this.conn.exec("BEGIN");
    try {
      for (const raw of ids) {
        const id = Number(raw);
        if (!Number.isFinite(id)) continue;
        const info = stmt.run(now, device, id);
        restored += Number(info.changes ?? 0);
      }
      if (!nested) this.conn.exec("COMMIT");
      return restored;
    } catch (err) {
      if (!nested) this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  reorderTasks(moves, nested = false) {
    if (!Array.isArray(moves) || moves.length === 0) return;
    const now = this.nextStamp();
    const device = this.deviceId();
    const getQ = this.stmt("SELECT quadrant FROM tasks WHERE id = ? AND deleted_at IS NULL");
    const stmt = this.stmt(
      `UPDATE tasks
       SET quadrant = ?, priority = ?, updated_at = ?, updated_by = ?
       WHERE id = ? AND deleted_at IS NULL`,
    );
    if (!nested) this.conn.exec("BEGIN");
    try {
      for (const m of moves) {
        const q = validQuadrant(m.quadrant);
        if (!q) throw new Error("无效象限");
        const p = clamp(Number(m.priority), 0, 100);
        const prev = getQ.get(Number(m.id));
        const info = stmt.run(q, p, now, device, Number(m.id));
        if (info.changes === 0) throw new Error(`任务 #${m.id} 不存在或已被删除`);
        if (prev && Number(prev.quadrant) !== q) {
          this.recordTaskEvent(Number(m.id), "quadrant_moved", Number(prev.quadrant), q, now);
        }
      }
      if (!nested) this.conn.exec("COMMIT");
    } catch (err) {
      if (!nested) this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  // Use exactly the same sparse patch for review previews and accepted proposals.
  proposalOps(proposals) {
    return proposals.map(({ id: _proposalId, task_id, action, ...fields }) => {
      const op = { ...fields, action: proposalAction({ action, task_id }), id: task_id };
      for (const key of ["description", "quadrant", "priority", "done"]) {
        if (op[key] == null) delete op[key];
      }
      return op;
    });
  }

  commitProposals(proposals, options, nested = false) {
    const ops = this.proposalOps(proposals);
    const result = this.executeBatchOps(ops, false, options, nested);
    let created = 0;
    const tasks = this.getTasksByIds(ops.filter((op) => op.action !== "delete").map((op) =>
      op.action === "create" ? result.created_ids[created++] : op.id).filter(Number.isSafeInteger));
    return { tasks, result };
  }

  applyProposals(proposals) {
    return proposals.length ? this.commitProposals(proposals).tasks : [];
  }

  applyProposal(proposal) {
    return this.applyProposals([proposal])[0] ?? null;
  }

  getStats() {
    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const weekStartMs = todayStart.getTime() - 6 * 24 * 60 * 60 * 1000;

    let total = 0;
    let done = 0;
    const byQuadrant = {
      1: { total: 0, done: 0 },
      2: { total: 0, done: 0 },
      3: { total: 0, done: 0 },
      4: { total: 0, done: 0 },
    };

    const quadRows = this.stmt(
      `SELECT quadrant,
              COUNT(*) AS total,
              SUM(CASE WHEN done = 1 THEN 1 ELSE 0 END) AS done
       FROM tasks
       WHERE (deleted_at IS NULL OR done = 1) AND status <> 'canceled'
       GROUP BY quadrant`,
    ).all();
    for (const r of quadRows) {
      const q = Number(r.quadrant);
      const qTotal = Number(r.total);
      const qDone = Number(r.done);
      total += qTotal;
      done += qDone;
      if (byQuadrant[q]) {
        byQuadrant[q].total = qTotal;
        byQuadrant[q].done = qDone;
      }
    }

    const overdueRow = this.stmt(
      `SELECT COUNT(*) AS cnt
       FROM tasks
       WHERE done = 0 AND deleted_at IS NULL AND status <> 'canceled' AND due_at IS NOT NULL AND due_at < ?`,
    ).get(now);
    const overdue = Number(overdueRow?.cnt ?? 0);

    const weekByQuadrant = { 1: 0, 2: 0, 3: 0, 4: 0 };
    const daily = new Map();
    for (let i = 6; i >= 0; i--) {
      const key = localDateKey(todayStart.getTime() - i * 24 * 60 * 60 * 1000);
      daily.set(key, 0);
    }

    const recentRows = this.stmt(
      `SELECT quadrant, completed_at
       FROM tasks
       WHERE done = 1 AND completed_at IS NOT NULL AND completed_at >= ?`,
    ).all(weekStartMs);
    for (const r of recentRows) {
      const q = Number(r.quadrant);
      const comp = Number(r.completed_at);
      if (weekByQuadrant[q] !== undefined) weekByQuadrant[q]++;
      const key = localDateKey(comp);
      if (daily.has(key)) daily.set(key, daily.get(key) + 1);
    }

    const pending = total - done;
    return {
      total,
      done,
      pending,
      completion_rate: total > 0 ? Math.round((done / total) * 1000) / 10 : 0,
      by_quadrant: byQuadrant,
      recent_completed: [...daily.entries()].map(([date, count]) => ({ date, count })),
      week_by_quadrant: weekByQuadrant,
      overdue,
    };
  }

  buildTriage(now = Date.now()) {
    const tasks = this.filterTasks({ done: false });
    const d = new Date(now);
    const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const todayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    const soonWindow = 48 * 3600 * 1000;

    const overdue = [];
    const due_today = [];
    const promote_candidates = [];
    const q1_focus = [];

    for (const t of tasks) {
      if (t.done) continue;
      if (t.quadrant === 1 && q1_focus.length < 5) q1_focus.push(t);
      if (t.due_at == null) continue;
      const isOverdue = t.due_at < now;
      const isSoon = t.due_at - now <= soonWindow;
      if (isOverdue) {
        overdue.push(t);
      } else if (t.due_at >= todayStart && t.due_at < todayEnd) {
        due_today.push(t);
      }
      if ((isOverdue || isSoon) && (t.quadrant === 2 || t.quadrant === 4)) {
        promote_candidates.push({
          task: t,
          suggested_quadrant: t.quadrant === 2 ? 1 : 3,
        });
      }
    }

    overdue.sort((a, b) => (a.due_at ?? 0) - (b.due_at ?? 0));
    due_today.sort((a, b) => (a.due_at ?? 0) - (b.due_at ?? 0));
    const actionableIds = new Set([
      ...overdue.map((t) => t.id),
      ...due_today.map((t) => t.id),
      ...promote_candidates.map((p) => p.task.id),
    ]);

    return {
      generated_at: now,
      overdue,
      due_today,
      promote_candidates,
      q1_focus,
      total_actionable: actionableIds.size,
    };
  }

  getLearningStats() {
    const agg = this.stmt(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN ai_quadrant = user_quadrant THEN 1 ELSE 0 END), 0) AS correct,
              COALESCE(AVG(user_importance - ai_importance), 0) AS imp_bias,
              COALESCE(AVG(user_urgency - ai_urgency), 0) AS urg_bias
       FROM feedback`,
    ).get();
    const total = Number(agg?.total ?? 0);
    const correct = Number(agg?.correct ?? 0);
    const recentRows = this.stmt(
      `SELECT id, task_title, ai_importance, ai_urgency, ai_quadrant,
              user_importance, user_urgency, user_quadrant, created_at
       FROM feedback
       ORDER BY created_at DESC
       LIMIT 10`,
    ).all();
    return {
      total_corrections: total,
      importance_bias: total > 0 ? Number(agg.imp_bias) : 0,
      urgency_bias: total > 0 ? Number(agg.urg_bias) : 0,
      accuracy_rate: total > 0 ? correct / total : 1,
      recent_corrections: recentRows.map((r) => ({
        id: Number(r.id),
        task_title: String(r.task_title ?? ""),
        ai_importance: Number(r.ai_importance),
        ai_urgency: Number(r.ai_urgency),
        ai_quadrant: Number(r.ai_quadrant),
        user_importance: Number(r.user_importance),
        user_urgency: Number(r.user_urgency),
        user_quadrant: Number(r.user_quadrant),
        created_at: Number(r.created_at),
      })),
    };
  }

  getAnalytics({ days = 30, staleDays = 7 } = {}) {
    const windowDays = clamp(Math.trunc(Number(days) || 30), 1, 365);
    const staleThreshold = clamp(Math.trunc(Number(staleDays) || 7), 1, 365);
    const now = Date.now();
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const dayMs = 24 * 3600 * 1000;
    const firstDayDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (windowDays - 1));
    const windowStart = firstDayDate.getTime();
    const prevFirstDate = new Date(
      firstDayDate.getFullYear(),
      firstDayDate.getMonth(),
      firstDayDate.getDate() - windowDays,
    );
    const prevStart = prevFirstDate.getTime();
    const staleCutoff = now - staleThreshold * dayMs;

    const dateIndex = new Map();
    const dailySeries = [];
    for (let i = 0; i < windowDays; i++) {
      const d = new Date(firstDayDate.getFullYear(), firstDayDate.getMonth(), firstDayDate.getDate() + i);
      const key = localDateKey(d.getTime());
      dateIndex.set(key, i);
      dailySeries.push({ date: key, created: 0, completed: 0 });
    }

    const weekdayCompleted = [0, 0, 0, 0, 0, 0, 0];
    let createdInWindow = 0;
    let completedInWindow = 0;
    let prevCreated = 0;
    let prevCompleted = 0;
    let onTimeTotal = 0;
    let onTimeCount = 0;
    let recurringActive = 0;
    let recurringCompleted = 0;
    let deletedCount = 0;

    const allCycles = [];
    const byQuad = {
      1: { pending: 0, overdue: 0, created_in_window: 0, completed_in_window: 0, _sum: 0, _cnt: 0 },
      2: { pending: 0, overdue: 0, created_in_window: 0, completed_in_window: 0, _sum: 0, _cnt: 0 },
      3: { pending: 0, overdue: 0, created_in_window: 0, completed_in_window: 0, _sum: 0, _cnt: 0 },
      4: { pending: 0, overdue: 0, created_in_window: 0, completed_in_window: 0, _sum: 0, _cnt: 0 },
    };
    const staleTasks = [];
    const tagMap = new Map();
    const pendingById = new Map();
    const getTagBucket = (tag) => {
      let b = tagMap.get(tag);
      if (!b) {
        b = { tag, pending: 0, overdue: 0, created_in_window: 0, completed_in_window: 0, _sum: 0, _cnt: 0 };
        tagMap.set(tag, b);
      }
      return b;
    };

    const rows = this.stmt(
      `SELECT id,title,description,quadrant,done,status,deleted_at,created_at,completed_at,due_at,recurrence
       FROM tasks`,
    ).iterate();

    for (const row of rows) {
      const isDeleted = row.deleted_at !== null && row.deleted_at !== undefined;
      if (isDeleted) deletedCount++;
      const isDone = Number(row.done) !== 0;
      if (row.status === "canceled" || (isDeleted && !isDone)) continue;

      const task = row;
      const qBucket = byQuad[task.quadrant];
      const hasRec = Boolean(task.recurrence);
      const tags = extractTags(task.title, task.description);

      if (!isDone && !isDeleted) {
        const isOverdue = task.due_at !== null && task.due_at < now;
        if (qBucket) {
          qBucket.pending++;
          if (isOverdue) qBucket.overdue++;
        }
        for (const tag of tags) {
          const tb = getTagBucket(tag);
          tb.pending++;
          if (isOverdue) tb.overdue++;
        }
        if (hasRec) recurringActive++;
        if (task.created_at <= staleCutoff) {
          staleTasks.push({
            task,
            age_days: Math.max(0, Math.floor((now - task.created_at) / dayMs)),
          });
        }
        pendingById.set(task.id, task);
      }

      if (task.created_at >= windowStart) {
        createdInWindow++;
        if (qBucket) qBucket.created_in_window++;
        for (const tag of tags) getTagBucket(tag).created_in_window++;
        const idx = dateIndex.get(localDateKey(task.created_at));
        if (idx !== undefined) dailySeries[idx].created++;
      } else if (task.created_at >= prevStart) {
        prevCreated++;
      }

      if (isDone && task.completed_at !== null) {
        const doneAt = task.completed_at;
        if (doneAt >= windowStart) {
          completedInWindow++;
          if (qBucket) qBucket.completed_in_window++;
          if (hasRec) recurringCompleted++;
          const idx = dateIndex.get(localDateKey(doneAt));
          if (idx !== undefined) dailySeries[idx].completed++;
          const dow = (new Date(doneAt).getDay() + 6) % 7; // Monday = 0 .. Sunday = 6
          weekdayCompleted[dow]++;
          let cycleHrs = null;
          if (doneAt >= task.created_at) {
            cycleHrs = (doneAt - task.created_at) / 3600000;
            allCycles.push(cycleHrs);
            if (qBucket) {
              qBucket._sum += cycleHrs;
              qBucket._cnt++;
            }
          }
          for (const tag of tags) {
            const tb = getTagBucket(tag);
            tb.completed_in_window++;
            if (cycleHrs !== null) {
              tb._sum += cycleHrs;
              tb._cnt++;
            }
          }
          if (task.due_at !== null) {
            onTimeTotal++;
            if (doneAt <= task.due_at) onTimeCount++;
          }
        } else if (doneAt >= prevStart) {
          prevCompleted++;
        }
      }
    }

    let postponeEventsInWindow = 0;
    let q2ToQ1EscalationsInWindow = 0;
    let reopenEventsInWindow = 0;
    const procMap = new Map();
    const evRows = this.stmt(
      "SELECT task_id, kind, old_value, new_value, created_at FROM task_events",
    ).all();
    for (const ev of evRows) {
      const taskId = Number(ev.task_id);
      const kind = String(ev.kind);
      const oldVal = ev.old_value === null || ev.old_value === undefined ? null : String(ev.old_value);
      const newVal = ev.new_value === null || ev.new_value === undefined ? null : String(ev.new_value);
      const createdAt = Number(ev.created_at);

      if (createdAt >= windowStart) {
        if (kind === "due_postponed") postponeEventsInWindow++;
        else if (kind === "reopened") reopenEventsInWindow++;
        else if (kind === "quadrant_moved" && oldVal === "2" && newVal === "1") {
          q2ToQ1EscalationsInWindow++;
        }
      }
      if (pendingById.has(taskId)) {
        let entry = procMap.get(taskId);
        if (!entry) {
          entry = { postpone_count: 0, move_count: 0, reopen_count: 0, last_event_at: 0 };
          procMap.set(taskId, entry);
        }
        if (kind === "due_postponed") entry.postpone_count++;
        else if (kind === "quadrant_moved") entry.move_count++;
        else if (kind === "reopened") entry.reopen_count++;
        if (createdAt > entry.last_event_at) entry.last_event_at = createdAt;
      }
    }

    let avgCycleHours = null;
    let medianCycleHours = null;
    if (allCycles.length > 0) {
      avgCycleHours = Math.round((allCycles.reduce((a, b) => a + b, 0) / allCycles.length) * 10) / 10;
      allCycles.sort((a, b) => a - b);
      const mid = Math.floor(allCycles.length / 2);
      const med = allCycles.length % 2 === 1 ? allCycles[mid] : (allCycles[mid - 1] + allCycles[mid]) / 2;
      medianCycleHours = Math.round(med * 10) / 10;
    }

    const onTimeRate =
      onTimeTotal > 0 ? Math.round((onTimeCount / onTimeTotal) * 1000) / 1000 : null;

    let bestStreak = 0;
    let run = 0;
    for (const day of dailySeries) {
      if (day.completed > 0) {
        run++;
        if (run > bestStreak) bestStreak = run;
      } else {
        run = 0;
      }
    }
    let currentStreak = 0;
    let curIdx = dailySeries.length;
    if (curIdx > 0 && dailySeries[curIdx - 1].completed === 0) curIdx--;
    while (curIdx > 0 && dailySeries[curIdx - 1].completed > 0) {
      currentStreak++;
      curIdx--;
    }

    const byQuadrantOut = {};
    for (const q of [1, 2, 3, 4]) {
      const b = byQuad[q];
      byQuadrantOut[q] = {
        pending: b.pending,
        overdue: b.overdue,
        created_in_window: b.created_in_window,
        completed_in_window: b.completed_in_window,
        avg_cycle_hours: b._cnt > 0 ? Math.round((b._sum / b._cnt) * 10) / 10 : null,
      };
    }

    const byTag = [...tagMap.values()]
      .map((b) => ({
        tag: b.tag,
        pending: b.pending,
        overdue: b.overdue,
        created_in_window: b.created_in_window,
        completed_in_window: b.completed_in_window,
        avg_cycle_hours: b._cnt > 0 ? Math.round((b._sum / b._cnt) * 10) / 10 : null,
      }))
      .sort(
        (a, b) =>
          b.pending + b.completed_in_window - (a.pending + a.completed_in_window) ||
          b.pending - a.pending ||
          a.tag.localeCompare(b.tag),
      )
      .slice(0, 30);

    const procrastinationTasks = [];
    for (const [taskId, stats] of procMap.entries()) {
      if (stats.postpone_count + stats.move_count + stats.reopen_count === 0) continue;
      const task = pendingById.get(taskId);
      if (task) {
        procrastinationTasks.push({
          task,
          ...stats,
        });
      }
    }
    procrastinationTasks.sort((a, b) => {
      const aScore = a.postpone_count * 3 + a.reopen_count * 2 + a.move_count;
      const bScore = b.postpone_count * 3 + b.reopen_count * 2 + b.move_count;
      return bScore - aScore || b.last_event_at - a.last_event_at || a.task.id - b.task.id;
    });

    staleTasks.sort(
      (a, b) => b.age_days - a.age_days || a.task.quadrant - b.task.quadrant || a.task.id - b.task.id,
    );

    // Resolve full workspace fields and plans only for exposed risk cards.
    const risks = [...staleTasks.slice(0, 20), ...procrastinationTasks.slice(0, 15)];
    const details = new Map(this.getTasksByIds(risks.map(r => r.task.id)).map(t => [t.id, t]));
    for (const risk of risks) risk.task = details.get(risk.task.id);
    return {
      generated_at: now,
      window_days: windowDays,
      stale_days: staleThreshold,
      created_in_window: createdInWindow,
      completed_in_window: completedInWindow,
      net_backlog_delta: createdInWindow - completedInWindow,
      prev_created_in_window: prevCreated,
      prev_completed_in_window: prevCompleted,
      avg_cycle_hours: avgCycleHours,
      median_cycle_hours: medianCycleHours,
      on_time_total: onTimeTotal,
      on_time_count: onTimeCount,
      on_time_rate: onTimeRate,
      current_streak_days: currentStreak,
      best_streak_days: bestStreak,
      weekday_completed: weekdayCompleted,
      recurring_active_count: recurringActive,
      recurring_completed_in_window: recurringCompleted,
      deleted_count: deletedCount,
      postpone_events_in_window: postponeEventsInWindow,
      q2_to_q1_escalations_in_window: q2ToQ1EscalationsInWindow,
      reopen_events_in_window: reopenEventsInWindow,
      by_quadrant: byQuadrantOut,
      by_tag: byTag,
      daily_series: dailySeries,
      stale_tasks: staleTasks.slice(0, 20),
      procrastination_tasks: procrastinationTasks.slice(0, 15),
    };
  }

  getDigest({ period = "daily", days } = {}) {
    const normPeriod = String(period ?? "").trim().toLowerCase() === "weekly" ? "weekly" : "daily";
    const windowDays = clamp(
      Math.trunc(Number(days) || (normPeriod === "weekly" ? 7 : 1)),
      1,
      365,
    );
    const analytics = this.getAnalytics({ days: windowDays, staleDays: 7 });
    const learningFull = this.getLearningStats();

    const toBrief = (t) => ({
      id: t.id,
      display_id: t.display_id,
      title: t.title,
      quadrant: t.quadrant,
      due_at: t.due_at,
      recurrence: t.recurrence,
      tags: extractTags(t.title, t.description),
    });

    const today = new Date(analytics.generated_at);
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const firstDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (windowDays - 1));
    const selection = this.stmt(DIGEST).get(analytics.generated_at, midnight.getTime(), firstDay.getTime());
    const focus = JSON.parse(selection.focus_ids);
    const completed = JSON.parse(selection.completed_ids);
    const cards = this.getTasksByIds([...focus, ...completed]).map(toBrief);
    const focusTop = cards.slice(0, focus.length);
    const completedHighlights = cards.slice(focus.length);
    const totalPending = Object.values(analytics.by_quadrant).reduce((s, q) => s + q.pending, 0);

    return {
      generated_at: analytics.generated_at,
      period: normPeriod,
      window_days: windowDays,
      summary: {
        pending: totalPending,
        overdue: selection.overdue,
        due_today: selection.due_today,
        created_in_window: analytics.created_in_window,
        completed_in_window: analytics.completed_in_window,
        prev_completed_in_window: analytics.prev_completed_in_window,
        net_backlog_delta: analytics.net_backlog_delta,
        on_time_rate: analytics.on_time_rate,
        current_streak_days: analytics.current_streak_days,
        postpone_events_in_window: analytics.postpone_events_in_window,
        q2_to_q1_escalations_in_window: analytics.q2_to_q1_escalations_in_window,
      },
      focus_top: focusTop,
      completed_highlights: completedHighlights,
      risk_watch: {
        stale_top: analytics.stale_tasks.slice(0, 5),
        procrastination_top: analytics.procrastination_tasks.slice(0, 5),
        promote_candidates_count: selection.promote,
      },
      top_tags: analytics.by_tag.slice(0, 8),
      learning: {
        total_corrections: learningFull.total_corrections,
        accuracy_rate: learningFull.accuracy_rate,
        importance_bias: learningFull.importance_bias,
        urgency_bias: learningFull.urgency_bias,
      },
    };
  }

  executeBatchOps(ops, preview = false, options = {}, nested = false, bridge = false) {
    if (!Array.isArray(ops) || ops.length === 0) throw new Error("ops 不能为空");
    if (ops.length > 100) throw new Error("单次批量操作不能超过 100 条");

    const device = preview ? "preview" : this.deviceId();
    const previousStamp = this.lastStamp;
    const createdIds = [];
    const updatedIds = [];
    const deletedIds = [];
    const restoredIds = [];
    const spawnedTasks = [];
    const createdGroupIds = [];
    const refs = new Map();
    // Only a create-only history plan may need forward dependency refs.
    // Write parents immediately so duplicate checks still see sibling steps.
    const createOnly = ops.every(op => ["create", "create_group"].includes(op?.action));
    const deferredDeps = [];

    if (!nested) this.conn.exec("BEGIN IMMEDIATE");
    try {
      const access = bridge || nested ? policy(this) : null;
      if (access) checkOps(this, access, ops, preview || nested);
      const key = preview ? null : options.idempotency_key;
      const request = preview || key != null || options.preconditions != null ? fingerprint(ops) : null;
      if (key != null) {
        const cached = lookupReceipt(this, key, request);
        if (cached) {
          if (access) checkResult(this, access, cached);
          if (!nested) this.conn.exec("ROLLBACK");
          return cached;
        }
      }
      const versions = preview || options.preconditions != null ? preconditions(this, ops, request) : null;
      const page = preview ? previewPage(this, versions, options.cursor) : null;
      const projectedAt = !preview && options.preconditions != null
        ? verify(this, options.preconditions, versions) : undefined;
      this.lastStamp = Math.max(this.lastStamp, this.stmt(WATERMARK).get().wm);
      const only = ops.length===1 && ops[0]?.action==="update" && Number.isSafeInteger(ops[0].id)
        && typeof ops[0].priority==="number"
        && Object.keys(ops[0]).every(k=>["action","id","priority","expected_updated_at"].includes(k));
      const readAffected = () => only ? this.getTasksByIds([ops[0].id]) : this.getTasks();
      const before = preview ? readAffected() : null;
      for (const op of ops) {
        if (op.expected_updated_at != null && this.stmt("SELECT updated_at FROM tasks WHERE id=? AND deleted_at IS NULL")
          .get(op.id ?? op.task_id ?? null)?.updated_at !== op.expected_updated_at) {
          throw new Error("任务已变化，请刷新后重新预演");
        }
      }
      for (let idx = 0; idx < ops.length; idx++) {
        const op = ops[idx] || {};
        const action = String(op.action ?? "").trim().toLowerCase();
        const targetId = op.id !== undefined ? Number(op.id) : op.task_id !== undefined ? Number(op.task_id) : null;
        if (action !== "create" && op.ref != null) throw new Error("只有 create 操作可以声明 ref");
        if ((action === "delete" || action === "restore") && hasLinks(op)) {
          throw new Error("删除或恢复时不能同时设置任务关系，请单独使用 update");
        }

        if (op.origin_id != null && action !== "create") throw new Error("仅创建任务时可指定来源");
        if (op.note != null && action !== "add_note") throw new Error("请用 add_note 添加备注");
        if (action === "create_group") {
          if (createdGroupIds.length) throw new Error("每批最多新建一个任务组");
          createdGroupIds.push(createGroup(this, op, this.nextStamp(), device));
        } else if (action === "archive_group") {
          archiveGroup(this, op, this.nextStamp(), device);
        } else if (action === "add_note") {
          if (!targetId) throw new Error("缺少任务 id");
          addAgentNote(this, targetId, op.note, this.nextStamp(), device);
          updatedIds.push(targetId);
        } else if (action === "create") {
          const input = normalizeCreateInput(op);
          const now = this.nextStamp();
          const uid = crypto.randomUUID();
          const info = this.stmt(
            `INSERT INTO tasks
               (title, description, quadrant, priority, importance_score, urgency_score,
                done, created_at, uid, updated_at, updated_by, due_at, recurrence)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
          ).run(
            input.title,
            input.description,
            input.quadrant,
            input.priority,
            input.importance_score,
            input.urgency_score,
            now,
            uid,
            now,
            device,
            input.due_at,
            input.recurrence,
          );
          const id = Number(info.lastInsertRowid);
          if (createOnly && op.origin_id != null && Array.isArray(op.depends_on_ids) &&
              op.depends_on_ids.some(dep => typeof dep === "string" && dep.startsWith("@") && !refs.has(dep.slice(1)))) {
            deferredDeps.push({ id, now, depends_on_ids: op.depends_on_ids });
            writeLinks(this, id, { ...op, depends_on_ids: undefined }, refs, now, device);
          } else {
            writeLinks(this, id, op, refs, now, device);
          }
          registerRef(refs, op.ref, id);
          initFields(this, id, op, now, device, createdGroupIds[0]);
          createdIds.push(id);
        } else if (["update", "move", "complete", "set_status", "move_to_group"].includes(action)) {
          if (action === "set_status" && op.status == null) throw new Error("缺少 status");
          if (action === "move_to_group" && op.group_id === undefined) throw new Error("缺少 group_id");
          if (!Number.isFinite(targetId)) throw new Error(`第 ${idx + 1} 项 ${action} 缺少 id`);
          const row = this.stmt(
            `SELECT id, uid, title, description, quadrant, priority,
                    importance_score, urgency_score, done, created_at,
                    completed_at, due_at, recurrence, status
             FROM tasks WHERE id = ? AND deleted_at IS NULL`,
          ).get(targetId);
          if (!row) throw new Error(`第 ${idx + 1} 项任务 #${targetId} 不存在或已被删除`);

          const existing = rowToTask(row);
          const baseTitle =
            typeof op.title === "string" && op.title.trim() ? op.title.trim() : existing.title;
          const newDesc = op.description != null ? String(op.description) : existing.description;
          const newTitle =
            Array.isArray(op.tags) && op.tags.length > 0
              ? appendTagsToTitle(baseTitle, newDesc, op.tags)
              : baseTitle;
          validateTaskText(newTitle, newDesc);
          const newQ = op.quadrant != null ? validQuadrant(op.quadrant) : existing.quadrant;
          if (!newQ) throw new Error(`第 ${idx + 1} 项无效象限`);
          const newP = op.priority ?? existing.priority;
          if (!Number.isFinite(newP) || newP < 0 || newP > 100) throw new Error("优先级必须在 0 到 100 之间");
          const newDue = Object.prototype.hasOwnProperty.call(op, "due_at")
            ? op.due_at === null
              ? null
              : Number(op.due_at)
            : existing.due_at;
          if (newDue !== null && (!Number.isSafeInteger(newDue) || newDue < 0)) {
            throw new Error(`第 ${idx + 1} 项截止时间无效`);
          }
          const newRec = Object.prototype.hasOwnProperty.call(op, "recurrence")
            ? normalizeRecurrence(op.recurrence)
            : existing.recurrence;

          const now = this.nextStamp();
          const needsFields =
            newTitle !== existing.title ||
            newDesc !== existing.description ||
            newQ !== existing.quadrant ||
            newP !== existing.priority ||
            newDue !== existing.due_at ||
            newRec !== existing.recurrence;
          if (needsFields) {
            this.stmt(
              `UPDATE tasks
               SET title = ?, description = ?, quadrant = ?, priority = ?, due_at = ?, recurrence = ?,
                   updated_at = ?, updated_by = ?
               WHERE id = ? AND deleted_at IS NULL`,
            ).run(newTitle, newDesc, newQ, newP, newDue, newRec, now, device, targetId);
            if (existing.quadrant !== newQ) {
              this.recordTaskEvent(targetId, "quadrant_moved", existing.quadrant, newQ, now);
            }
            if (existing.due_at !== null && newDue !== null && newDue > existing.due_at) {
              this.recordTaskEvent(targetId, "due_postponed", existing.due_at, newDue, now);
            }
          }

          writeLinks(this, targetId, op, refs, now, device);
          const status = nextStatus(existing.status, op.status, action === "complete" ? op.done ?? true : op.done);
          const changed = existing.status !== status;
          applyFields(this, targetId, changed ? { ...op, status } : op, status, createdGroupIds[0], now, device);
          if (changed) {
            const targetDone = status === "done";
            const doneStamp = this.nextStamp();
            this.stmt("UPDATE tasks SET done=?, completed_at=?, updated_at=?, updated_by=?, status=? WHERE id=?")
              .run(Number(targetDone), targetDone ? doneStamp : null, doneStamp, device, status, targetId);
            this.recordTaskEvent(targetId, "status_changed", existing.status, status, doneStamp);
            if (existing.done && !targetDone) {
              this.recordTaskEvent(targetId, "reopened", "1", "0", doneStamp);
            } else if (!existing.done && targetDone && newRec) {
              const nextDue = nextRecurrenceDueAt(newDue, newRec, page?.recurrenceTime() ?? projectedAt ?? doneStamp);
              if (nextDue !== null) {
                const childUid = deterministicRecurrenceUid(row.uid, nextDue);
                const exists = this.stmt("SELECT 1 AS hit FROM tasks WHERE uid = ? LIMIT 1").get(childUid);
                if (!exists) {
                  const nextNow = this.nextStamp();
                  const info = this.stmt(
                    `INSERT INTO tasks
                       (title, description, quadrant, priority, importance_score, urgency_score,
                        done, created_at, uid, updated_at, updated_by, due_at, recurrence)
                     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
                  ).run(
                    newTitle,
                    newDesc,
                    newQ,
                    newP,
                    existing.importance_score,
                    existing.urgency_score,
                    nextNow,
                    childUid,
                    nextNow,
                    device,
                    nextDue,
                    newRec,
                  );
                  spawnedTasks.push({
                    id: Number(info.lastInsertRowid), display_id: String(info.lastInsertRowid), plan: null,
                    ...initFields(this, Number(info.lastInsertRowid), {}, nextNow, device),
                    title: newTitle,
                    description: newDesc,
                    quadrant: newQ,
                    priority: newP,
                    importance_score: existing.importance_score,
                    urgency_score: existing.urgency_score,
                    done: false,
                    created_at: nextNow,
                    completed_at: null,
                    due_at: nextDue,
                    recurrence: newRec,
                  });
                }
              }
            }
          }
          updatedIds.push(targetId);
        } else if (action === "delete") {
          if (!Number.isFinite(targetId)) throw new Error(`第 ${idx + 1} 项 delete 缺少 id`);
          const now = this.nextStamp();
          const info = this.stmt(
            `UPDATE tasks SET deleted_at = ?, updated_at = ?, updated_by = ?
             WHERE id = ? AND deleted_at IS NULL`,
          ).run(now, now, device, targetId);
          if (Number(info.changes ?? 0) === 0) {
            throw new Error(`第 ${idx + 1} 项任务 #${targetId} 不存在或已被删除`);
          }
          deletedIds.push(targetId);
        } else if (action === "restore") {
          if (!Number.isFinite(targetId)) throw new Error(`第 ${idx + 1} 项 restore 缺少 id`);
          const now = this.nextStamp();
          const info = this.stmt(
            `UPDATE tasks SET deleted_at = NULL, updated_at = ?, updated_by = ?
             WHERE id = ? AND deleted_at IS NOT NULL`,
          ).run(now, device, targetId);
          if (Number(info.changes ?? 0) === 0) {
            throw new Error(`第 ${idx + 1} 项任务 #${targetId} 不在回收站中`);
          }
          restoredIds.push(targetId);
        } else {
          throw new Error(`第 ${idx + 1} 项不支持的操作类型: ${action}`);
        }
      }
      for (const { id, now, depends_on_ids } of deferredDeps) {
        writeLinks(this, id, { depends_on_ids }, refs, now, device);
      }
      if (access) checkResult(this, access, {
        created_group_ids: createdGroupIds, created_ids: createdIds, updated_ids: updatedIds, deleted_ids: deletedIds,
        restored_ids: restoredIds, spawned_tasks: spawnedTasks,
      });
      if (ops.some(hasLinks)) buildPlans(this, true, refs);
      if (preview) {
        const result = previewChanges(before, readAffected(), [...createdIds, ...spawnedTasks.map((t) => t.id)],
          [...createdIds, ...updatedIds, ...deletedIds, ...restoredIds], page, createdGroupIds[0]);
        if (!nested) this.conn.exec("ROLLBACK");
        return { ...result, preconditions: versions };
      }
      const result = {
        ok: true,
        applied: ops.length,
        created_ids: createdIds,
        updated_ids: updatedIds,
        deleted_ids: deletedIds,
        restored_ids: restoredIds,
        spawned_tasks: spawnedTasks,
        ...(createdGroupIds.length ? { created_group_ids: createdGroupIds } : {}),
      };
      if (key != null) {
        this.stmt("INSERT INTO batch_receipts(request_key,fingerprint,result,created_at) VALUES(?,?,?,?)")
          .run(key, request, JSON.stringify(result), Date.now());
      }
      if (!nested) this.conn.exec("COMMIT");
      return result;
    } catch (err) {
      if (!nested) this.conn.exec("ROLLBACK");
      throw err;
    } finally {
      if (preview) this.lastStamp = previousStamp;
    }
  }

  buildContext({ includeDone = false, maxPerQuadrant = 30, recentEvents = [] } = {}) {
    const stats = this.getStats();
    const now = Date.now();
    const overdue = [];
    const buckets = {
      1: { pendingCount: 0, doneCount: 0, tasks: [] },
      2: { pendingCount: 0, doneCount: 0, tasks: [] },
      3: { pendingCount: 0, doneCount: 0, tasks: [] },
      4: { pendingCount: 0, doneCount: 0, tasks: [] },
    };

    const tasks = this.filterTasks({ include_done: includeDone });
    for (const task of tasks) {
      const bucket = buckets[task.quadrant];
      if (task.done) bucket.doneCount++;
      else bucket.pendingCount++;
      if (!task.done && task.due_at !== null && task.due_at < now) overdue.push(task);
      if (bucket.tasks.length < maxPerQuadrant) bucket.tasks.push(task);
    }
    if (!includeDone) {
      const counts = this.stmt(`SELECT quadrant, COUNT(*) AS cnt FROM tasks
        WHERE deleted_at IS NULL AND done = 1 GROUP BY quadrant`).all();
      for (const r of counts) buckets[r.quadrant].doneCount = Number(r.cnt);
    }

    const quadrants = [1, 2, 3, 4].map((q) => ({
      quadrant: q,
      name: QUADRANT_NAMES[q],
      pending_count: buckets[q].pendingCount,
      done_count: buckets[q].doneCount,
      tasks: buckets[q].tasks,
    }));

    const learningFull = this.getLearningStats();
    return {
      generated_at: now,
      stats,
      overdue,
      quadrants,
      recent_events: recentEvents,
      learning: {
        total_corrections: learningFull.total_corrections,
        accuracy_rate: learningFull.accuracy_rate,
        importance_bias: learningFull.importance_bias,
        urgency_bias: learningFull.urgency_bias,
      },
    };
  }
}
