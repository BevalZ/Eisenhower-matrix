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

  return {
    title,
    description,
    quadrant,
    priority,
    importance_score: importance,
    urgency_score: urgency,
    due_at: dueAt,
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
    this.lastStamp = 0;
    this.migrate();
  }

  close() {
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
    const row = this.conn.prepare("SELECT value FROM settings WHERE key = 'device_id'").get();
    if (row?.value) return String(row.value);
    const id = crypto.randomUUID();
    this.conn
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('device_id', ?)")
      .run(id);
    return id;
  }

  getTasks() {
    const rows = this.conn
      .prepare(
        `SELECT id, title, description, quadrant, priority,
                importance_score, urgency_score, done,
                created_at, completed_at, due_at
         FROM tasks
         WHERE deleted_at IS NULL
         ORDER BY done ASC, priority DESC, id ASC`,
      )
      .all();
    return rows.map(rowToTask);
  }

  filterTasks(query = {}) {
    const all = this.getTasks();
    const qVal = query.quadrant !== undefined && query.quadrant !== "" ? Number(query.quadrant) : null;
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
          ? new Set(query.ids.map(Number))
          : null;
    const limit = query.limit ? Number(query.limit) : null;
    const now = Date.now();

    let out = all.filter((t) => {
      if (qVal !== null && t.quadrant !== qVal) return false;
      if (doneVal !== null && t.done !== doneVal) return false;
      if (overdueOnly && (t.done || t.due_at === null || t.due_at >= now)) return false;
      if (ids && !ids.has(t.id)) return false;
      if (kw && !`${t.title} ${t.description}`.toLowerCase().includes(kw)) return false;
      return true;
    });

    if (limit && limit > 0) out = out.slice(0, limit);
    return out;
  }

  getTask(id) {
    const row = this.conn
      .prepare(
        `SELECT id, title, description, quadrant, priority,
                importance_score, urgency_score, done,
                created_at, completed_at, due_at
         FROM tasks WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(Number(id));
    return row ? rowToTask(row) : null;
  }

  createTask(raw) {
    const input = normalizeCreateInput(raw);
    const now = this.nextStamp();
    const uid = crypto.randomUUID();
    const device = this.deviceId();
    const info = this.conn
      .prepare(
        `INSERT INTO tasks
           (title, description, quadrant, priority, importance_score, urgency_score,
            done, created_at, uid, updated_at, updated_by, due_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      );
    return {
      id: Number(info.lastInsertRowid),
      ...input,
      done: false,
      created_at: now,
      completed_at: null,
    };
  }

  patchTask(id, patch) {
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

    const now = this.nextStamp();
    const device = this.deviceId();
    this.conn
      .prepare(
        `UPDATE tasks
         SET title = ?, description = ?, quadrant = ?, priority = ?, due_at = ?,
             updated_at = ?, updated_by = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(title, description, quadrant, priority, dueAt, now, device, Number(id));

    if (typeof patch.done === "boolean") {
      this.setDone(id, patch.done);
    }
    return this.getTask(id);
  }

  toggleDone(id) {
    const task = this.getTask(id);
    if (!task) throw new Error("任务不存在或已被删除");
    return this.setDone(id, !task.done);
  }

  setDone(id, done) {
    const existing = this.getTask(id);
    if (!existing) throw new Error("任务不存在或已被删除");
    if (existing.done === done) return existing;
    const now = this.nextStamp();
    const device = this.deviceId();
    const completedAt = done ? now : null;
    this.conn
      .prepare(
        `UPDATE tasks
         SET done = ?, completed_at = ?, updated_at = ?, updated_by = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(done ? 1 : 0, completedAt, now, device, Number(id));
    return this.getTask(id);
  }

  deleteTask(id) {
    const now = this.nextStamp();
    const device = this.deviceId();
    this.conn
      .prepare(
        `UPDATE tasks
         SET deleted_at = ?, updated_at = ?, updated_by = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(now, now, device, Number(id));
  }

  reorderTasks(moves) {
    if (!Array.isArray(moves) || moves.length === 0) return;
    const now = this.nextStamp();
    const device = this.deviceId();
    const stmt = this.conn.prepare(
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
    const rows = this.conn
      .prepare(
        "SELECT quadrant, done, completed_at, due_at, deleted_at FROM tasks WHERE deleted_at IS NULL OR done = 1",
      )
      .all();

    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const weekStartMs = todayStart.getTime() - 6 * 24 * 60 * 60 * 1000;

    let total = 0;
    let done = 0;
    let overdue = 0;
    const byQuadrant = {
      1: { total: 0, done: 0 },
      2: { total: 0, done: 0 },
      3: { total: 0, done: 0 },
      4: { total: 0, done: 0 },
    };
    const weekByQuadrant = { 1: 0, 2: 0, 3: 0, 4: 0 };
    const daily = new Map();
    for (let i = 6; i >= 0; i--) {
      const key = localDateKey(todayStart.getTime() - i * 24 * 60 * 60 * 1000);
      daily.set(key, 0);
    }

    for (const r of rows) {
      const q = Number(r.quadrant);
      const isDone = Number(r.done) !== 0;
      const isVisible = r.deleted_at === null || r.deleted_at === undefined;
      if (isVisible || isDone) {
        total++;
        if (byQuadrant[q]) byQuadrant[q].total++;
      }
      if (isDone) {
        done++;
        if (byQuadrant[q]) byQuadrant[q].done++;
        const comp = r.completed_at !== null ? Number(r.completed_at) : null;
        if (comp !== null && comp >= weekStartMs) {
          if (weekByQuadrant[q] !== undefined) weekByQuadrant[q]++;
          const key = localDateKey(comp);
          if (daily.has(key)) daily.set(key, daily.get(key) + 1);
        }
      } else if (isVisible && r.due_at !== null && Number(r.due_at) < now) {
        overdue++;
      }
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

  buildContext({ includeDone = false, maxPerQuadrant = 30, recentEvents = [] } = {}) {
    const all = this.getTasks();
    const stats = this.getStats();
    const now = Date.now();
    const overdue = all.filter((t) => !t.done && t.due_at !== null && t.due_at < now);
    const quadrants = [1, 2, 3, 4].map((q) => {
      const inQ = all.filter((t) => t.quadrant === q);
      const pendingCount = inQ.filter((t) => !t.done).length;
      const doneCount = inQ.length - pendingCount;
      const visible = inQ.filter((t) => includeDone || !t.done).slice(0, maxPerQuadrant);
      return {
        quadrant: q,
        name: QUADRANT_NAMES[q],
        pending_count: pendingCount,
        done_count: doneCount,
        tasks: visible,
      };
    });
    return {
      generated_at: now,
      stats,
      overdue,
      quadrants,
      recent_events: recentEvents,
    };
  }
}
