// Shared by Vue and the standalone popup, which inlines this module without a build.
export function accessLabel(access) {
  if (!access) return "";
  const mode = { read_only: "只读与选择", propose: "仅提案，确认后写入", direct: "按授权直接写入" }[access.mode];
  const scope = access.group_ids === null ? "全部任务组及未分组" :
    access.groups?.map(g => g.name).join("、") || "没有可用任务组";
  return mode + " · " + scope;
}

/** Deselecting a new task must not leave an accepted proposal pointing to it. */
export function missingProposalRef(accepted) {
  const created = new Set();
  const future = new Set(accepted.every(p => p.action === "create" || p.action === "create_group")
    ? accepted.filter(p => p.action === "create" && p.ref).map(p => "@" + p.ref)
    : []);
  let newGroup = false;
  for (const p of accepted) {
    if (p.action === "create_group") newGroup = true;
    if (p.group_id === "@new" && !newGroup) return "@new";
    if (typeof p.parent_id === "string" && !created.has(p.parent_id)) return p.parent_id;
    for (const target of p.depends_on_ids ?? []) {
      if (typeof target === "string" && !created.has(target) &&
          !(p.origin_id != null && p.action === "create" && future.has(target))) return target;
    }
    for (const target of p.related_ids ?? []) {
      if (typeof target === "string" && !created.has(target)) return target;
    }
    if (p.action === "create" && p.ref) created.add(`@${p.ref}`);
  }
  return null;
}

// Refuse out-of-order, repeated, mixed or incomplete results from older bridges.
// Only the final page has a usable commit guard.
export function appendPreview(previous, page) {
  if (!page.preconditions) throw new Error("请升级并重启 Bridge 后再审核");
  const seen = previous?.changes ?? [];
  const changes = [...seen, ...page.changes];
  if ((page.offset ?? 0) !== seen.length ||
      (previous && (!previous.next_cursor || page.affected_count !== previous.affected_count ||
        page.preconditions.request !== previous.preconditions.request || !page.changes.length)) ||
      changes.length > page.affected_count || new Set(changes.map(c => c.id)).size !== changes.length ||
      (!!page.next_cursor !== (changes.length < page.affected_count))) {
    throw new Error("预演页不完整，请重新预演。旧版 Bridge 需要升级并重启。");
  }
  return { ...page, changes };
}
