//! Rank completed history on one read snapshot. Match the evidence and tie
//! order in agent/history.mjs. Never expose candidate descriptions or notes.
use super::{reads, Db};
use regex::Regex;
use rusqlite::{params, params_from_iter, types::Value as Param, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

#[derive(Default, Deserialize)]
pub(super) struct Input {
    q: Option<String>,
    task_id: Option<i64>,
    group_id: Option<String>,
    completed_after: Option<i64>,
    completed_before: Option<i64>,
    mode: Option<String>,
    source_id: Option<i64>,
    source_group_id: Option<String>,
    target_task_id: Option<i64>,
    target_group_id: Option<String>,
    dependency_map: Option<HashMap<String, i64>>,
}

fn words(lower: &str) -> Vec<String> {
    static WORDS: OnceLock<Regex> = OnceLock::new();
    let pattern = WORDS.get_or_init(|| Regex::new(r"[a-z]+[a-z0-9]*|[\p{Script=Han}]+").unwrap());
    let mut terms = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |word: String| {
        if seen.insert(word.clone()) {
            terms.push(word);
        }
    };
    for m in pattern.find_iter(lower) {
        let part = m.as_str();
        if part.is_ascii() {
            if !part
                .strip_prefix('v')
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            {
                push(part.into());
            }
        } else {
            let chars: Vec<_> = part.chars().collect();
            if chars.len() < 3 {
                push(part.into());
            } else {
                for pair in chars.windows(2) {
                    push(pair.iter().collect());
                }
            }
        }
    }
    terms
}

struct Matcher {
    term: String,
    keywords: HashSet<String>,
}

impl Matcher {
    fn hits(&self, lower: &str) -> Vec<String> {
        if self.keywords.is_empty()
            || lower.is_empty()
            || (self.keywords.len() <= 12
                && !self.keywords.iter().any(|w| lower.contains(w.as_str())))
        {
            return Vec::new();
        }
        words(lower)
            .into_iter()
            .filter(|w| self.keywords.contains(w))
            .collect()
    }

    fn related(&self, text: &str) -> bool {
        let lower = text.to_lowercase();
        lower.contains(&self.term) || !self.hits(&lower).is_empty()
    }
}

struct Hit {
    id: i64,
    completed_at: Option<i64>,
    score: f64,
    data: Value,
}

fn labels(
    conn: &Connection,
    input: &Input,
    ids: &[i64],
) -> Result<HashMap<i64, (String, i64)>, String> {
    let mut stmt = conn
        .prepare_cached(include_str!("../../../agent/history-labels.sql"))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![
                input.group_id,
                input.completed_after,
                input.completed_before,
                json!(ids).to_string()
            ],
            |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))),
        )
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

pub(super) fn find(conn: &Connection, input: &Input) -> Result<Value, String> {
    let (target, title, target_group): (Option<String>, String, Option<String>) =
        match input.task_id {
            Some(id) => conn
                .query_row(
                    "SELECT uid,title,group_uid FROM tasks WHERE id=? AND deleted_at IS NULL",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?
                .ok_or("目标任务不存在")?,
            None => (None, String::new(), None),
        };
    let term = input.q.as_deref().unwrap_or(&title).trim().to_lowercase();
    if term.is_empty() {
        return Err("请输入 q 或当前任务 task_id".into());
    }
    let number = term.strip_prefix('#').unwrap_or(&term);
    let numeric = number
        .split('.')
        .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()));
    let exact = numeric && term.starts_with('#');
    let mut numbered = None;
    if numeric {
        if let Some(id) = reads::lookup(conn, number)? {
            if labels(conn, input, &[id])?
                .get(&id)
                .is_some_and(|(path, _)| path == number)
            {
                numbered = Some(id);
            }
        }
    }
    let matcher = Matcher {
        keywords: words(&term).into_iter().collect(),
        term,
    };
    let mut sql = include_str!("../../../agent/history-candidates.sql").to_owned();
    let mut binds: Vec<Param> = vec![
        input.group_id.clone().into(),
        input.completed_after.into(),
        input.completed_before.into(),
        target.into(),
    ];
    if exact {
        sql.push_str(" AND t.id=?");
        binds.push(numbered.into());
    }
    let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params_from_iter(binds))
        .map_err(|e| e.to_string())?;
    let mut best = Vec::<Hit>::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id: i64 = row.get(0).map_err(|e| e.to_string())?;
        let title: String = row.get(1).map_err(|e| e.to_string())?;
        let description: Option<String> = row.get(2).map_err(|e| e.to_string())?;
        let group: Option<String> = row.get(3).map_err(|e| e.to_string())?;
        let completed_at: Option<i64> = row.get(4).map_err(|e| e.to_string())?;
        let name: String = row.get(5).map_err(|e| e.to_string())?;
        let notes: String = row.get(6).map_err(|e| e.to_string())?;
        let mut reasons = Vec::<String>::new();
        let mut score = 0.;
        if numbered == Some(id) {
            score += 200.;
            reasons.push("编号命中".into());
        }
        let lower = title.to_lowercase();
        if lower.contains(&matcher.term) {
            score += if lower == matcher.term { 100. } else { 70. };
            reasons.push("标题命中".into());
        } else {
            let mut hits = matcher.hits(&lower);
            if !hits.is_empty() {
                score += 20. + 35. * hits.len() as f64 / matcher.keywords.len() as f64;
                hits.truncate(3);
                reasons.push(format!("标题含「{}」", hits.join("、")));
            }
        }
        if matcher.related(&name) {
            score += 10.;
            reasons.push("组名相关".into());
        }
        if matcher.related(description.as_deref().unwrap_or_default()) {
            score += 8.;
            reasons.push("描述或标签相关".into());
        }
        if notes != "[]"
            && serde_json::from_str::<Vec<String>>(&notes)
                .map_err(|e| e.to_string())?
                .iter()
                .any(|body| matcher.related(body))
        {
            score += 8.;
            reasons.push("可复用备注相关".into());
        }
        if score == 0. {
            continue;
        }
        if target_group.is_some() && target_group == group {
            score += 4.;
            reasons.push("同一任务组".into());
        }
        best.push(Hit { id, completed_at, score, data: json!({
            "id":id,"title":title,"group_id":group,"group_name":name,"completed_at":completed_at,"reasons":reasons
        }) });
        best.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| {
                    b.completed_at
                        .unwrap_or(0)
                        .cmp(&a.completed_at.unwrap_or(0))
                })
                .then(a.id.cmp(&b.id))
        });
        best.truncate(3);
    }
    if best.is_empty() {
        return Ok(json!({"count":0,"matches":[],"message":"未找到历史依据"}));
    }
    let ids = best.iter().map(|h| h.id).collect::<Vec<_>>();
    let details = labels(conn, input, &ids)?;
    let mut matches = Vec::new();
    for mut hit in best {
        let (path, steps) = details
            .get(&hit.id)
            .ok_or("无法读取历史编号，请检查父子层级")?;
        hit.data["display_id"] = json!(path);
        hit.data["steps"] = json!(steps);
        matches.push(hit.data);
    }
    Ok(json!({"count":matches.len(),"matches":matches}))
}

pub(super) fn scope(conn: &Connection, input: &Input) -> Result<Value, String> {
    let replacements: Vec<_> = input
        .dependency_map
        .iter()
        .flat_map(|m| m.values())
        .collect();
    let mut stmt = conn
        .prepare_cached(include_str!("../../../agent/history-scope.sql"))
        .map_err(|e| e.to_string())?;
    let ids = stmt
        .query_map(
            params![
                input.source_id,
                input.source_group_id,
                input.target_task_id,
                input.target_group_id,
                json!(replacements).to_string()
            ],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<i64>, _>>()
        .map_err(|e| e.to_string())?;
    let mut rows = Vec::new();
    for task in Db::tasks_by_ids_in(conn, &ids)? {
        let mut out = json!({
            "id":task.id,"display_id":task.display_id,"title":task.title,"quadrant":task.quadrant,
            "group_id":task.group_id,"done":task.done,"status":task.status,"updated_at":task.updated_at,
            "archived_at":task.archived_at,"group_archived_at":task.group_archived_at,"origin_id":task.origin_id,
            "plan":task.plan.as_ref().map(|p| json!({"parent_id":p.parent_id,"child_ids":p.child_ids,"depends_on_ids":p.depends_on_ids}))
        });
        if Some(task.id) == input.source_id && input.mode.as_deref() == Some("split") {
            out["description"] = json!(task.description);
        }
        rows.push(out);
    }
    Ok(json!({"tasks":rows, "change_cursor":reads::revision(conn)?}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_matches_shared_evidence_and_only_reads_needed_draft_rows() {
        let db = Db::open_in_memory().unwrap();
        let fixture: Value =
            serde_json::from_str(include_str!("../../../agent/fixtures/workspace.json")).unwrap();
        for phase in ["setup", "finish"] {
            db.execute_batch_ops(
                &serde_json::from_value::<Vec<_>>(fixture[phase].clone()).unwrap(),
            )
            .unwrap();
        }
        let cases: Vec<(String, Value)> =
            serde_json::from_str(include_str!("../../../agent/fixtures/history.json")).unwrap();
        for (query, expected) in cases {
            let input = Input {
                q: Some(query),
                ..Default::default()
            };
            let hits = reads::snapshot(&db, |c| find(c, &input)).unwrap();
            let rows: Vec<_> = hits["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| json!([r["id"], r["display_id"], r["steps"], r["reasons"]]))
                .collect();
            assert_eq!(json!(rows), expected);
        }
        let input = Input {
            mode: Some("split".into()),
            source_id: Some(1),
            target_task_id: Some(5),
            ..Default::default()
        };
        let draft = reads::snapshot(&db, |c| scope(c, &input)).unwrap();
        assert_eq!(
            draft["change_cursor"],
            reads::snapshot(&db, reads::revision).unwrap()
        );
        let mut ids: Vec<_> = draft["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_i64().unwrap())
            .collect();
        ids.sort_unstable();
        assert_eq!(ids, [1, 2, 3, 5]);
        assert_eq!(words("𠮷野家 v2"), ["𠮷野", "野家"]);

        let copies = json!([
            {"action":"create","title":"本轮验收","parent_id":5,"ref":"parent"},
            {"action":"create","title":"校验","parent_id":"@parent",
             "origin_id":3,"origin_updated_at":db.get_task(3).unwrap().unwrap().updated_at}
        ]);
        db.execute_batch_ops(&serde_json::from_value::<Vec<_>>(copies).unwrap())
            .unwrap();
        let repeated = reads::snapshot(&db, |c| scope(c, &input)).unwrap();
        assert!(repeated["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["origin_id"] == 3 && row["plan"]["parent_id"] == 6));
    }
}
