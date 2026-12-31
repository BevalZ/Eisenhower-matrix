// Local-only matching and draft construction shared by the board, MCP and CLI.
// Never infer permission to copy notes or revive a deadline from a source task.
export function words(value) {
  const terms = new Set();
  for (const part of value.toLowerCase().match(/[a-z]+[a-z0-9]*|[\p{Script=Han}]+/gu) ?? []) {
    if (/^v\d+$/.test(part)) continue;
    if (/^[a-z]/.test(part)) terms.add(part);
    else {
      const chars = Array.from(part);
      if (chars.length < 3) terms.add(part);
      else for (let i = 1; i < chars.length; i++) terms.add(chars[i-1] + chars[i]);
    }
  }
  return terms;
}

function matches(terms, text) {
  if (!terms.size || !text) return [];
  // A matched token must occur literally. Skip full segmentation on the
  // common negative path, without changing adjacency or word boundaries.
  if (terms.size <= 12) {
    const lower = text.toLowerCase();
    let possible = false;
    for (const term of terms) {
      if (lower.includes(term)) { possible = true; break; }
    }
    if (!possible) return [];
  }
  return [...words(text)].filter(t => terms.has(t));
}

export function similarCompleted(tasks, groups, query, target, notes = []) {
  const term = query.trim().toLowerCase();
  const keywords = words(term);
  if (!term) return [];
  const titles = new Map(groups.map(g => [g.uid, g.name]));
  const excluded = new Set([target?.id, ...(target?.plan?.child_ids ?? [])]);
  const noteHits = new Set(notes.filter(n => n.reusable && !n.deleted_at &&
    (n.body.toLowerCase().includes(term) || matches(keywords, n.body).length)).map(n => n.task_id));
  const completed = new Set(tasks.filter(t => t.done && !t.deleted_at).map(t => t.id));
  const results = [];
  for (const t of tasks) {
    if (!completed.has(t.id) || excluded.has(t.id)) continue;
    const number = t.display_id || String(t.id);
    const byNumber = number === term.replace(/^#/, "");
    if (!byNumber && /^#\d+(?:\.\d+)*$/.test(term)) continue;
    const reasons = [];
    const title = t.title.toLowerCase();
    let score = 0;
    if (byNumber) {
      score += 200;
      reasons.push("编号命中");
    }
    if (title.includes(term)) {
      score += title === term ? 100 : 70;
      reasons.push("标题命中");
    } else {
      const hits = matches(keywords, title);
      if (hits.length) {
        score += 20 + 35 * hits.length / keywords.size;
        reasons.push("标题含「" + hits.slice(0, 3).join("、") + "」");
      }
    }
    const name = titles.get(t.group_id) ?? "";
    if (name.toLowerCase().includes(term) || matches(keywords, name).length) {
      score += 10;
      reasons.push("组名相关");
    }
    if (t.description?.toLowerCase().includes(term) || matches(keywords, t.description ?? "").length) {
      score += 8;
      reasons.push("描述或标签相关");
    }
    if (noteHits.has(t.id)) {
      score += 8;
      reasons.push("可复用备注相关");
    }
    if (!score) continue;
    const steps = t.plan?.child_ids.filter(id => completed.has(id)).length ?? 0;
    if (target?.group_id && t.group_id === target.group_id) {
      reasons.push("同一任务组");
      score += 4;
    }
    results.push({ id: t.id, display_id: number, title: t.title, group_id: t.group_id ?? null, group_name: name,
      completed_at: t.completed_at, reasons, steps, score });
  }
  results.sort((a, b) => b.score - a.score || b.completed_at - a.completed_at || a.id - b.id);
  return results.slice(0, 3).map(({ score, ...match }) => match);
}

export function collectSources(tasks, { source_id, source_group_id, mode, target_task_id }) {
  const index = new Map(tasks.map(t => [t.id, t]));
  const target = index.get(target_task_id);
  if (mode === "split" && (!target || target.done || target.status === "canceled" || target.deleted_at ||
      target.archived_at != null || target.group_archived_at != null)) {
    throw new Error("拆分需要指定当前未完成的目标任务");
  }
  if (source_group_id != null) {
    if (typeof source_group_id !== "string" || !source_group_id.trim()) throw new Error("请指定来源组");
    if (source_id != null) throw new Error("请选择单项或整组其中一种来源");
    return tasks.filter(t => t.group_id === source_group_id && t.done && !t.deleted_at);
  }
  const root = index.get(source_id);
  if (!root?.done || root.deleted_at) throw new Error("没有可用的已完成来源任务");
  if (mode === "split" && target.plan?.child_ids.includes(root.id)) {
    throw new Error("目标已有的子任务不能作为拆分来源，请选择其他历史任务");
  }
  const out = [];
  const seen = new Set();
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    if (seen.has(item.id) || !item.done || item.deleted_at) continue;
    seen.add(item.id);
    out.push(item);
    for (const child of item.plan?.child_ids ?? []) {
      if (index.has(child)) queue.push(index.get(child));
    }
  }
  // Splitting replaces the historical root with the existing target.
  return mode === "split" ? out.slice(1) : out;
}

function idMap(value, field) {
  if (value === undefined) return new Map();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(field + " 需要按编号指定");
  return new Map(Object.entries(value).map(([id, entry]) => {
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error(field + " 编号无效");
    return [Number(id), entry];
  }));
}

// A renamed copy still identifies its source. Canceled parents can lead to
// live descendants, and a completed descendant can be a source group member.
function splitCopies(index, target, steps) {
  const copies = new Map();
  const descendants = new Set(target?.plan?.child_ids);
  for (const id of descendants) {
    const task = index.get(id);
    if (!task || task.deleted_at) continue;
    for (const child of task.plan?.child_ids ?? []) descendants.add(child);
    if (task.status === "canceled") continue;
    if (steps.has(id)) copies.set(id, id);
    if (steps.has(task.origin_id) && !copies.has(task.origin_id)) copies.set(task.origin_id, id);
  }
  return copies;
}

export function draftHistory(tasks, options) {
  const { mode, target_task_id, target_group_id, group_name, source_ids, release_missing } = options;
  if (!["split", "reuse"].includes(mode)) throw new Error("请选择 split 或 reuse");
  if (mode === "reuse" && target_task_id != null) throw new Error("复用请指定目标组，拆分现有任务请用 split");
  if (mode === "split" && target_group_id != null) throw new Error("拆分步骤跟随目标任务所在组");
  if (target_group_id != null && (typeof target_group_id !== "string" || !target_group_id.trim())) {
    throw new Error("请指定有效的目标组");
  }
  if (release_missing != null && typeof release_missing !== "boolean") throw new Error("release_missing 必须为布尔值");
  if (source_ids !== undefined && !Array.isArray(source_ids)) throw new Error("source_ids 需要一组来源编号");
  const index = new Map(tasks.map(t => [t.id,t]));
  const number = id => index.get(id)?.display_id || id;
  const target = mode === "split" ? index.get(target_task_id) : undefined;
  const candidates = collectSources(tasks, options);
  const sourceIds = new Set(candidates.map(t => t.id));
  const copies = splitCopies(index, target, sourceIds);
  if (options.source_id != null) sourceIds.add(options.source_id);
  const wanted = new Set(source_ids ?? candidates.map(t => t.id));
  if (source_ids && wanted.size !== source_ids.length) throw new Error("来源编号重复，请核对选择");
  const sources = candidates.filter(t => wanted.has(t.id));
  if (sources.length !== wanted.size) throw new Error("所选来源不可用，请重新查询历史");
  const titles = idMap(options.title_overrides, "title_overrides");
  const replacements = idMap(options.dependency_map, "dependency_map");
  for (const [id, title] of titles) {
    if (!wanted.has(id)) throw new Error("改名的步骤 #" + number(id) + " 未选中");
    if (typeof title !== "string" || !title.trim()) throw new Error("步骤 #" + number(id) + " 的标题不能为空");
    if ([...title.trim()].length > 2000) throw new Error("步骤 #" + number(id) + " 的标题最多 2000 字");
  }
  const makeGroup = !target && !target_group_id;
  const group = target ? target.group_id ?? null : target_group_id ?? "@new";
  const existing = new Map();
  const children = new Map();
  for (const id of copies.values()) children.set(id, new Map());
  for (const task of tasks) {
    if (task.status === "canceled" || task.deleted_at) continue;
    const parent = task.plan?.parent_id;
    const inScope = target ? parent === target.id : !makeGroup && task.group_id === group;
    const siblings = inScope ? existing : children.get(parent);
    siblings?.set(task.title.trim().toLowerCase(), task.id);
  }
  const matchStep = (task, key) => copies.get(task.id)
    ?? children.get(copies.get(task.plan?.parent_id))?.get(key)
    ?? existing.get(key);
  const skipped = [];
  const kept = new Map();
  const usedTitles = new Map();
  for (const t of sources) {
    const title = (titles.get(t.id) ?? t.title).trim();
    const key = title.toLowerCase();
    const match = matchStep(t, key);
    if (match != null) {
      skipped.push({ id: t.id, title, existing_id: match });
      continue;
    }
    if (usedTitles.has(key)) {
      throw new Error("步骤 #" + number(usedTitles.get(key)) + " 和 #" + number(t.id) + " 同名，请改名或只选一项");
    }
    usedTitles.set(key, t.id);
    kept.set(t.id, t);
  }
  const missing = [];
  const missingIds = new Set();
  for (const [id, t] of kept) {
    for (const dep of t.plan?.depends_on_ids ?? []) {
      if (kept.has(dep)) continue;
      missingIds.add(dep);
      const original = index.get(dep);
      missing.push({ id, dependency_id: dep, title: original?.title ?? "原记录不可用",
        ...(replacements.has(dep) ? { replacement_id: replacements.get(dep) } : {}) });
    }
  }
  const canReplace = id => {
    const current = index.get(id);
    return current && !current.deleted_at && current.status !== "canceled" && current.archived_at == null &&
      current.group_archived_at == null && id !== target?.id && !missingIds.has(id) && !sourceIds.has(id);
  };
  for (const gap of missing) {
    const original = index.get(gap.dependency_id);
    const match = original && matchStep(original, original.title.trim().toLowerCase());
    if (canReplace(match)) gap.existing_id = match;
  }
  for (const [dep, id] of replacements) {
    if (!missingIds.has(dep)) throw new Error("前置 #" + number(dep) + " 不需要替换，请重新核对选择");
    if (!canReplace(id)) {
      throw new Error("前置 #" + number(dep) + " 需要指定本轮可用的任务编号");
    }
  }
  const ops = [];
  const proposals = [];
  if (kept.size === 0) return { ops, proposals, skipped, missing, message: "没有可直接复用的历史步骤，请核对重复项或另拟建议。" };
  if (kept.size + Number(makeGroup) > 100) throw new Error("单次最多 100 项操作，请缩小选择");
  if (makeGroup) {
    const label = index.get(options.source_id)?.title ?? "历史任务";
    const title = group_name?.trim() || ([...label].slice(0, 90).join("") + " · 新一轮");
    ops.push({ action: "create_group", title });
    proposals.push({ action: "create_group", title, reason: "为新一轮任务建组" });
  }
  const pending = new Map(kept);
  const ref = id => "s" + id;
  // A parent may also explicitly depend on a descendant. Prefer earlier refs,
  // but let the transaction resolve forward dependencies in a history batch.
  let deferDependency = false;
  while (pending.size) {
    const count = pending.size;
    for (const [id, t] of pending) {
      const parent = t.plan?.parent_id;
      const deps = t.plan?.depends_on_ids ?? [];
      if (pending.has(parent) || (!deferDependency && deps.some(dep => pending.has(dep)))) continue;
      deferDependency = false;
      const parent_id = kept.has(parent) ? "@" + ref(parent) : copies.get(parent) ?? target?.id;
      const op = {
        action: "create", ref: ref(id), title: titles.get(id)?.trim() ?? t.title, quadrant: t.quadrant, group_id: group,
        status: "pending", origin_id: id, origin_updated_at: t.updated_at,
        ...(parent_id != null ? { parent_id } : {}),
        ...(target ? { target_id: target.id, target_updated_at: target.updated_at } : {}),
        depends_on_ids: [...new Set(deps.map(dep => kept.has(dep) ? "@" + ref(dep) : replacements.get(dep))
          .filter(dep => dep != null))],
      };
      ops.push(op);
      proposals.push({ ...op, reason: "历史步骤 #" + number(id) + " · " + t.title });
      pending.delete(id);
    }
    if (count === pending.size) {
      if (deferDependency) throw new Error("历史父子关系形成循环，请核对来源任务");
      deferDependency = true;
    }
  }
  if (missing.some(m => !m.replacement_id) && !release_missing) {
    return { ops: [], proposals: [], missing, skipped, message: "请补选前置、指定本轮任务或确认解除新计划中的这些依赖。" };
  }
  return { ops, proposals, missing, skipped };
}

// Checklist lines are evidence for suggestions, not verified completed steps.
// Ignore free-form instructions, and never include unmarked notes.
export function suggestedSteps(source, notes = []) {
  const entries = [source?.description, ...notes.filter(n => n.reusable && !n.deleted_at).map(n => n.body)];
  const suggestions = new Set();
  for (const entry of entries) {
    for (const line of (entry ?? "").split("\n")) {
      const match = line.trim().match(/^(?:[-*•]|\d{1,3}[.)、])\s*(?:\[[xX ]\]\s*)?(.{2,160})$/u);
      if (match && match[1].trim()) suggestions.add(match[1].trim());
      if (suggestions.size === 20) return [...suggestions];
    }
  }
  return [...suggestions];
}
