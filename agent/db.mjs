import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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

export function normalizeCreateInput(raw) {
  const title = String(raw?.title ?? "").trim();
  if (!title) throw new Error("任务标题不能为空");
  if (title.length > 500) throw new Error("任务标题不能超过 500 个字符");
  const description = String(raw?.description ?? "");
  if (description.length > 10_000) throw new Error("任务描述不能超过 10000 个字符");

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
    if (!Number.isFinite(d) || d <= 0) throw new Error("截止时间无效");
    dueAt = Math.trunc(d);
  }

  const recurrence = normalizeRecurrence(raw?.recurrence);

  return {
    title,
    description,
    quadrant,
    priority,
    importance_score: importance,
    urgency_score: urgency,
    due_at: dueAt,
    recurrence,
  };
}

function rowToTask(row) {
  return {
    id: Number(row.id),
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
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_uid ON tasks(uid);
      CREATE INDEX IF NOT EXISTS idx_tasks_done_completed ON tasks(done, completed_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_quadrant ON tasks(quadrant, done);
      CREATE INDEX IF NOT EXISTS idx_tasks_active_order
        ON tasks(done ASC, priority DESC, id ASC) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks(updated_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_overdue
        ON tasks(due_at) WHERE done = 0 AND deleted_at IS NULL AND due_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_feedback_created_at ON feedback(created_at DESC);
    `);

    const wm = this.conn.prepare("SELECT COALESCE(MAX(updated_at), 0) AS wm FROM tasks").get();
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

  getTasks() {
    const rows = this.stmt(
      `SELECT id, title, description, quadrant, priority,
              importance_score, urgency_score, done,
              created_at, completed_at, due_at, recurrence
       FROM tasks
       WHERE deleted_at IS NULL
       ORDER BY done ASC, priority DESC, id ASC`,
    ).all();
    return rows.map(rowToTask);
  }

  filterTasks(query = {}) {
    const qVal = query.quadrant !== undefined && query.quadrant !== "" ? Number(query.quadrant) : null;
    if (qVal !== null && !Number.isFinite(qVal)) return [];

    const rawDone =
      query.done === undefined || query.done === null || query.done === ""
        ? null
        : typeof query.done === "string"
          ? query.done.trim().toLowerCase()
          : query.done;
    const includeDone =
      rawDone === "all" ||
      ["1", "true", "yes", true].includes(
        typeof query.include_done === "string"
          ? query.include_done.trim().toLowerCase()
          : query.include_done,
      );
    let doneVal;
    if (rawDone === "all") {
      doneVal = null;
    } else if (rawDone === null) {
      // 默认仅返回未完成项目，除非显式传 include_done=true 或 done=true / done=all。
      doneVal = includeDone ? null : false;
    } else if (["1", "true", "yes", true].includes(rawDone)) {
      doneVal = true;
    } else if (["0", "false", "no", false].includes(rawDone)) {
      doneVal = false;
    } else {
      doneVal = includeDone ? null : false;
    }
    const overdueOnly = ["1", "true", "yes", true].includes(
      typeof query.overdue === "string" ? query.overdue.toLowerCase() : query.overdue,
    );
    if (overdueOnly && doneVal === true) return [];

    const kw = String(query.q ?? "").trim().toLowerCase();
    const ids =
      typeof query.ids === "string" && query.ids.trim()
        ? new Set(
            query.ids
              .split(",")
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isFinite(n)),
          )
        : Array.isArray(query.ids) && query.ids.length
          ? new Set(query.ids.map(Number).filter((n) => Number.isFinite(n)))
          : null;
    if (ids && ids.size === 0) return [];

    const rawLimit = query.limit ? Number(query.limit) : null;
    const hasPositiveLimit = rawLimit !== null && Number.isFinite(rawLimit) && rawLimit > 0;
    const limitInt = hasPositiveLimit ? Math.floor(rawLimit) : null;
    if (hasPositiveLimit && limitInt === 0) return [];

    const now = Date.now();
    const conditions = ["deleted_at IS NULL"];
    const params = [];
    let jsIdFilter = null;
    let useDynamicSql = false;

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

    let sql = `SELECT id, title, description, quadrant, priority,
                      importance_score, urgency_score, done,
                      created_at, completed_at, due_at, recurrence
               FROM tasks
               WHERE ${conditions.join(" AND ")}
               ORDER BY done ASC, priority DESC, id ASC`;

    const pushLimitToSql = limitInt !== null && !kw && !jsIdFilter;
    if (pushLimitToSql) {
      sql += " LIMIT ?";
      params.push(limitInt);
    }

    const statement = useDynamicSql ? this.conn.prepare(sql) : this.stmt(sql);
    const rows = statement.all(...params);

    if (!kw && !jsIdFilter) {
      return rows.map(rowToTask);
    }

    const out = [];
    for (const row of rows) {
      if (jsIdFilter && !jsIdFilter.has(Number(row.id))) continue;
      if (kw && !`${row.title} ${row.description ?? ""}`.toLowerCase().includes(kw)) continue;
      out.push(rowToTask(row));
      if (limitInt !== null && out.length >= limitInt) break;
    }
    return out;
  }

  getTask(id) {
    const row = this.stmt(
      `SELECT id, title, description, quadrant, priority,
              importance_score, urgency_score, done,
              created_at, completed_at, due_at, recurrence
       FROM tasks WHERE id = ? AND deleted_at IS NULL`,
    ).get(Number(id));
    return row ? rowToTask(row) : null;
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
          `SELECT id, title, description, quadrant, priority,
                  importance_score, urgency_score, done,
                  created_at, completed_at, due_at, recurrence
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
    return out;
  }

  createTask(raw) {
    const input = normalizeCreateInput(raw);
    const now = this.nextStamp();
    const uid = crypto.randomUUID();
    const device = this.deviceId();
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
    return {
      id: Number(info.lastInsertRowid),
      ...input,
      done: false,
      created_at: now,
      completed_at: null,
    };
  }

  createTasksBatch(items) {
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
    this.conn.exec("BEGIN");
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
        created.push({
          id: Number(info.lastInsertRowid),
          ...input,
          done: false,
          created_at: now,
          completed_at: null,
        });
      }
      this.conn.exec("COMMIT");
      return created;
    } catch (err) {
      this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  patchTaskWithNext(id, patch) {
    const existing = this.getTask(id);
    if (!existing) throw new Error("任务不存在或已被删除");
    const title = patch.title !== undefined ? String(patch.title).trim() : existing.title;
    if (!title) throw new Error("任务标题不能为空");
    const description =
      patch.description !== undefined ? String(patch.description) : existing.description;
    const quadrant =
      patch.quadrant !== undefined ? validQuadrant(patch.quadrant) : existing.quadrant;
    if (!quadrant) throw new Error("无效象限");
    const priority =
      patch.priority !== undefined ? clamp(Number(patch.priority), 0, 100) : existing.priority;
    const dueAt =
      Object.prototype.hasOwnProperty.call(patch, "due_at")
        ? patch.due_at === null
          ? null
          : Math.trunc(Number(patch.due_at))
        : existing.due_at;
    const recurrence =
      Object.prototype.hasOwnProperty.call(patch, "recurrence")
        ? normalizeRecurrence(patch.recurrence)
        : existing.recurrence;

    const now = this.nextStamp();
    const device = this.deviceId();
    this.stmt(
      `UPDATE tasks
       SET title = ?, description = ?, quadrant = ?, priority = ?, due_at = ?, recurrence = ?,
           updated_at = ?, updated_by = ?
       WHERE id = ? AND deleted_at IS NULL`,
    ).run(title, description, quadrant, priority, dueAt, recurrence, now, device, Number(id));

    let nextTask = null;
    if (typeof patch.done === "boolean") {
      const res = this.setDoneWithNext(id, patch.done);
      nextTask = res.next_task;
    }
    return { task: this.getTask(id), next_task: nextTask };
  }

  patchTask(id, patch) {
    return this.patchTaskWithNext(id, patch).task;
  }

  toggleDoneWithNext(id) {
    const task = this.getTask(id);
    if (!task) throw new Error("任务不存在或已被删除");
    return this.setDoneWithNext(id, !task.done);
  }

  toggleDone(id) {
    return this.toggleDoneWithNext(id).task;
  }

  setDoneWithNext(id, done) {
    const targetDone = Boolean(done);
    const numId = Number(id);
    const device = this.deviceId();

    this.conn.exec("BEGIN");
    try {
      const row = this.stmt(
        `SELECT id, uid, title, description, quadrant, priority,
                importance_score, urgency_score, done, created_at,
                completed_at, due_at, recurrence
         FROM tasks WHERE id = ? AND deleted_at IS NULL`,
      ).get(numId);
      if (!row) throw new Error("任务不存在或已被删除");
      const wasDone = Number(row.done) !== 0;
      if (wasDone === targetDone) {
        this.conn.exec("COMMIT");
        return { task: rowToTask(row), next_task: null };
      }

      const now = this.nextStamp();
      const completedAt = targetDone ? now : null;
      this.stmt(
        `UPDATE tasks
         SET done = ?, completed_at = ?, updated_at = ?, updated_by = ?
         WHERE id = ? AND deleted_at IS NULL`,
      ).run(targetDone ? 1 : 0, completedAt, now, device, numId);

      let nextTask = null;
      if (targetDone && row.recurrence) {
        let normRec = null;
        try {
          normRec = normalizeRecurrence(row.recurrence);
        } catch {
          normRec = null;
        }
        if (normRec) {
          const nextDue = nextRecurrenceDueAt(row.due_at, normRec, now);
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
                row.title,
                row.description ?? "",
                Number(row.quadrant),
                Number(row.priority),
                Number(row.importance_score),
                Number(row.urgency_score),
                nextNow,
                childUid,
                nextNow,
                device,
                nextDue,
                normRec,
              );
              nextTask = {
                id: Number(info.lastInsertRowid),
                title: String(row.title),
                description: String(row.description ?? ""),
                quadrant: Number(row.quadrant),
                priority: Number(row.priority),
                importance_score: Number(row.importance_score),
                urgency_score: Number(row.urgency_score),
                done: false,
                created_at: nextNow,
                completed_at: null,
                due_at: nextDue,
                recurrence: normRec,
              };
            }
          }
        }
      }

      this.conn.exec("COMMIT");
      return { task: this.getTask(numId), next_task: nextTask };
    } catch (err) {
      this.conn.exec("ROLLBACK");
      throw err;
    }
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

  reorderTasks(moves) {
    if (!Array.isArray(moves) || moves.length === 0) return;
    const now = this.nextStamp();
    const device = this.deviceId();
    const stmt = this.stmt(
      `UPDATE tasks
       SET quadrant = ?, priority = ?, updated_at = ?, updated_by = ?
       WHERE id = ? AND deleted_at IS NULL`,
    );
    this.conn.exec("BEGIN");
    try {
      for (const m of moves) {
        const q = validQuadrant(m.quadrant);
        if (!q) throw new Error("无效象限");
        const p = clamp(Number(m.priority), 0, 100);
        const info = stmt.run(q, p, now, device, Number(m.id));
        if (info.changes === 0) throw new Error(`任务 #${m.id} 不存在或已被删除`);
      }
      this.conn.exec("COMMIT");
    } catch (err) {
      this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  applyProposal(proposal) {
    const action = proposal?.action || "create";
    switch (action) {
      case "create":
        return this.createTask(proposal);
      case "update":
      case "move": {
        const id = Number(proposal.task_id);
        if (!Number.isFinite(id)) throw new Error("缺少 task_id");
        const patch = {
          quadrant: proposal.quadrant,
          ...(proposal.title?.trim() ? { title: proposal.title } : {}),
          ...(proposal.description !== undefined && action !== "move"
            ? { description: proposal.description }
            : {}),
          ...(proposal.priority !== undefined && proposal.priority !== null
            ? { priority: proposal.priority }
            : {}),
          ...(proposal.due_at !== undefined ? { due_at: proposal.due_at } : {}),
          ...(proposal.recurrence !== undefined ? { recurrence: proposal.recurrence } : {}),
          ...(typeof proposal.done === "boolean" ? { done: proposal.done } : {}),
        };
        return this.patchTask(id, patch);
      }
      case "complete": {
        const id = Number(proposal.task_id);
        if (!Number.isFinite(id)) throw new Error("缺少 task_id");
        return this.setDone(id, proposal.done ?? true);
      }
      case "delete": {
        const id = Number(proposal.task_id);
        if (!Number.isFinite(id)) throw new Error("缺少 task_id");
        this.deleteTask(id);
        return null;
      }
      default:
        throw new Error(`未知提案动作: ${action}`);
    }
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
       WHERE deleted_at IS NULL OR done = 1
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
       WHERE done = 0 AND deleted_at IS NULL AND due_at IS NOT NULL AND due_at < ?`,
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

    if (includeDone) {
      const rows = this.stmt(
        `SELECT id, title, description, quadrant, priority,
                importance_score, urgency_score, done,
                created_at, completed_at, due_at, recurrence
         FROM tasks
         WHERE deleted_at IS NULL
         ORDER BY done ASC, priority DESC, id ASC`,
      ).all();
      for (const row of rows) {
        const isDone = Number(row.done) !== 0;
        const isOverdue = !isDone && row.due_at !== null && row.due_at !== undefined && Number(row.due_at) < now;
        const bucket = buckets[Number(row.quadrant)];
        if (bucket) {
          if (isDone) bucket.doneCount++;
          else bucket.pendingCount++;
        }
        const needInBucket = Boolean(bucket && bucket.tasks.length < maxPerQuadrant);
        if (isOverdue || needInBucket) {
          const task = rowToTask(row);
          if (isOverdue) overdue.push(task);
          if (needInBucket) bucket.tasks.push(task);
        }
      }
    } else {
      const rows = this.stmt(
        `SELECT id, title, description, quadrant, priority,
                importance_score, urgency_score, done,
                created_at, completed_at, due_at, recurrence
         FROM tasks
         WHERE deleted_at IS NULL AND done = 0
         ORDER BY done ASC, priority DESC, id ASC`,
      ).all();
      for (const row of rows) {
        const isOverdue = row.due_at !== null && row.due_at !== undefined && Number(row.due_at) < now;
        const bucket = buckets[Number(row.quadrant)];
        if (bucket) bucket.pendingCount++;
        const needInBucket = Boolean(bucket && bucket.tasks.length < maxPerQuadrant);
        if (isOverdue || needInBucket) {
          const task = rowToTask(row);
          if (isOverdue) overdue.push(task);
          if (needInBucket) bucket.tasks.push(task);
        }
      }
      const doneCounts = this.stmt(
        `SELECT quadrant, COUNT(*) AS cnt
         FROM tasks
         WHERE deleted_at IS NULL AND done = 1
         GROUP BY quadrant`,
      ).all();
      for (const r of doneCounts) {
        const bucket = buckets[Number(r.quadrant)];
        if (bucket) bucket.doneCount = Number(r.cnt);
      }
    }

    const quadrants = [1, 2, 3, 4].map((q) => ({
      quadrant: q,
      name: QUADRANT_NAMES[q],
      pending_count: buckets[q].pendingCount,
      done_count: buckets[q].doneCount,
      tasks: buckets[q].tasks,
    }));

    return {
      generated_at: now,
      stats,
      overdue,
      quadrants,
      recent_events: recentEvents,
    };
  }
}
