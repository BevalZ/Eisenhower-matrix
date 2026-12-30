// The in-memory result may contain text. Persist only decision metadata,
// local task IDs and failure positions. The outer transaction includes both
// the decision and the batch receipt, even for legacy per-item reviews.
import { policy, checkIds, checkOps, checkSession, deny } from "./access.mjs";
import { randomUUID } from "node:crypto";
import { fingerprint } from "./batch-guard.mjs";
import { hasLinks } from "./planning.mjs";
import { revision } from "./reads.mjs";

const lifetime = 30 * 24 * 3600 * 1000;
const validEpoch = (db,id) => !/^r_[a-f0-9]{32}_/.test(id) || id.startsWith("r_"+revision(db).epoch+"_");
export const freshSession = db => "r_"+revision(db).epoch+"_"+randomUUID();

function stored(db,id) {
  const row=db.stmt("SELECT * FROM agent_reviews WHERE session_id=?").get(id);
  if (!row) return null;
  if (!row.summary || row.saved_at<=Date.now()-lifetime) return {expired:true};
  return {fingerprint:row.fingerprint,result:JSON.parse(row.summary)};
}

export function sessionStatus(server,id) {
  const row=stored(server.db,id);
  const local=server.submissions.get(id);
  if (row?.expired) return {session_id:id,status:"expired",code:"REVIEW_EXPIRED"};
  if (row) {
    const result=row.result;
    if (local && local.submitted_at===result.submitted_at && local.action===result.action) {
      return {session_id:id,status:local.action,result:local};
    }
    return {session_id:id,status:result.action,result,recovered:true};
  }
  if (validEpoch(server.db,id) && id===server.currentPopup.session_id) {
    if (local?.action==="message") return {session_id:id,status:"message",result:local};
    return {session_id:id,status:"pending"};
  }
  return {session_id:id,status:"unknown",code:"REVIEW_UNKNOWN"};
}

export function commitReview(server,body,browser = false) {
  const {db}=server;
  const id=body.session_id?.trim() || server.currentPopup.session_id || "";
  const action=body.action || "submitted";
  if (!["submitted","cancelled","message"].includes(action)) throw new Error("无效的审核操作");
  const accepted=action==="submitted" && Array.isArray(body.accepted_proposals) ? body.accepted_proposals : [];
  const selected=Array.isArray(body.selected_task_ids) ? body.selected_task_ids.map(Number).filter(Number.isSafeInteger) : [];
  const rejected=Number(body.rejected_count ?? 0);
  if (!Number.isSafeInteger(rejected) || rejected<0) throw new Error("无效的跳过数量");
  const digest=fingerprint(db.proposalOps(accepted));
  const signature=JSON.stringify([action,digest,selected,rejected]);
  db.conn.exec("BEGIN IMMEDIATE");
  try {
    const access = policy(db);
    if (access.limited) {
      checkSession(access, id);
      if (id !== server.currentPopup.session_id || (!browser && action !== "cancelled")) deny();
      checkIds(db, access, selected);
    }
    if (!validEpoch(db,id)) throw new Error("REVIEW_UNKNOWN 数据库已恢复，请重新核对任务");
    const prior=id && stored(db,id);
    if (prior?.expired) throw new Error("REVIEW_EXPIRED 审核已过期，请核对任务");
    if (prior && prior.result.outcome!=="failed") {
      if (prior.fingerprint!==signature) throw new Error("REVIEW_CONFLICT 该会话已结束，不能更改确认内容");
      const local=server.submissions.get(id);
      const r=prior.result;
      const submission=local?.submitted_at===r.submitted_at ? local : {
        ...r,selected_tasks:db.getTasksByIds(r.selected_task_ids),applied_tasks:db.getTasksByIds(r.applied_task_ids),
      };
      db.conn.exec("COMMIT");
      return {submission,replay:true};
    }
    if (access.limited && accepted.length) {
      if (!body.preconditions || !server.currentPopup.proposals.length) deny();
      checkOps(db, access, db.proposalOps(accepted), true);
    }
    const applied_tasks=[],created_group_ids=[],deleted_ids=[],errors=[],failed_indices=[];
    let applied_count=0;
    if (accepted.length) {
      const linked=body.preconditions!=null || body.idempotency_key!=null ||
        accepted.some(p=>hasLinks(p)||p.ref!=null||p.group_id!==undefined||p.origin_id!=null||p.action==="create_group");
      const groups=linked ? [accepted] : accepted.map(p=>[p]);
      for (const [i,group] of groups.entries()) {
        db.conn.exec("SAVEPOINT review_item");
        try {
          const {tasks,result}=db.commitProposals(group,body,true);
          db.conn.exec("RELEASE review_item");
          applied_tasks.push(...tasks);
          applied_count+=result.applied;
          created_group_ids.push(...(result.created_group_ids??[]));
          deleted_ids.push(...result.deleted_ids);
        } catch (err) {
          db.conn.exec("ROLLBACK TO review_item; RELEASE review_item");
          errors.push(err.message);
          failed_indices.push(...group.map((_,j)=>i+j));
        }
      }
    }
    const outcome=action!=="submitted" ? action : errors.length ? (applied_count?"partial":"failed")
      : applied_count?"applied":rejected?"skipped":"feedback";
    const summary={ session_id:id,action,outcome,note:"",selected_task_ids:selected,selected_tasks:[],
      applied_tasks:[],applied_task_ids:applied_tasks.map(t=>t.id),applied_count,created_group_ids,deleted_ids,
      rejected_count:rejected,failed_indices,errors:errors.map(()=>"REVIEW_ITEM_FAILED"),submitted_at:Date.now() };
    const submission={...summary,note:String(body.note??""),errors,applied_tasks,selected_tasks:db.getTasksByIds(selected)};
    if (id && action!=="message") {
      db.stmt("INSERT OR REPLACE INTO agent_reviews(session_id,fingerprint,request_key,summary,saved_at) VALUES(?,?,?,?,?)")
        .run(id,signature,body.idempotency_key??null,JSON.stringify(summary),summary.submitted_at);
    }
    db.conn.exec("COMMIT");
    return {submission,replay:false};
  } catch (err) {
    db.conn.exec("ROLLBACK");
    throw err;
  }
}
