import type { PreviewResult } from "./types";

// Refuse out-of-order, repeated, mixed or incomplete results from older bridges.
// Only the final page has a usable commit guard.
export function appendPreview(previous: PreviewResult | undefined, page: PreviewResult): PreviewResult {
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
