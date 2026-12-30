// Run with Node 22. Uses only synthetic data in an isolated in-memory Bridge.
// Timing is observational. Assertions cover results, transport and rollback.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { EisenhowerBridgeClient } from "../agent/bridge-client.mjs";
import { handleRpcMessage } from "../agent/mcp-server.mjs";

const size = 10_000, warmups = 4, repeats = 31;
const client = new EisenhowerBridgeClient({dbPath: ":memory:", preferStandalone: true});
const results = [];

function seed(db) {
  const now = Date.now();
  const add = db.conn.prepare(`INSERT INTO tasks
    (id,uid,title,description,quadrant,priority,created_at,updated_at,updated_by,done,status,due_at,links)
    VALUES (?,?,?,?,?,?,?,?,?,0,'pending',?,?)`);
  db.conn.exec("BEGIN IMMEDIATE");
  try {
    for (let i=1; i<=size; i++) {
      const stamp = now - 86400000 - size + i;
      const parent = i%4===2 ? JSON.stringify({parent_uid:"bench-uid-"+(i-1)}) : null;
      add.run(i,"bench-uid-"+i,"核对工作项 "+i+" #项目"+(i%7),"示例说明".repeat(25),
        1+Math.floor(i/4)%4,(i*31)%101,stamp,stamp,"bench",i%10===0 ? now-3600000 : null,parent);
    }
    db.conn.exec("COMMIT");
  } catch (error) {
    db.conn.exec("ROLLBACK");
    throw error;
  }
}

async function invoke(name, args) {
  const response = await handleRpcMessage(client, {
    jsonrpc:"2.0", id:1, method:"tools/call", params:{name:"eisenhower_"+name,arguments:args},
  });
  assert.ok(!response.error && !response.result.isError, name+" failed");
  return response.result.content[0].text;
}

// Collect HTTP payload sizes on a separate pass, outside timed loops.
async function inspect(name, args) {
  const original = globalThis.fetch;
  let requests = 0, bridge_bytes = 0;
  try {
    globalThis.fetch = async (...input) => {
      const response = await original(...input);
      requests++;
      const bytes = Number(response.headers.get("content-length"));
      assert.ok(bytes>0);
      bridge_bytes += bytes;
      return response;
    };
    const text = await invoke(name,args);
    return { requests, bridge_bytes, bytes:Buffer.byteLength(text), data:JSON.parse(text) };
  } finally {globalThis.fetch = original;}
}

async function measure(cases) {
  const jobs = [];
  for (const [id,name,args,check] of cases) {
    const {data,...metrics} = await inspect(name,args);
    check(data,metrics);
    jobs.push({id,name,args,metrics,samples:[]});
  }
  for (let i=0; i<warmups+repeats; i++) {
    for (let j=0; j<jobs.length; j++) {
      const job = jobs[(i+j)%jobs.length];
      const start = performance.now();
      await invoke(job.name,job.args);
      const elapsed = performance.now()-start;
      if (i>=warmups) job.samples.push(elapsed);
    }
  }
  for (const {id,metrics,samples} of jobs) {
    samples.sort((a,b)=>a-b);
    const percentile = p => Number(samples[Math.ceil(samples.length*p)-1].toFixed(2));
    results.push({id,...metrics,p50_ms:percentile(0.5),p95_ms:percentile(0.95)});
  }
}

try {
  await client.ensureConnected();
  const db = client.standalone.db;
  assert.equal(db.dbPath, ":memory:");
  seed(db);
  const page = data => assert.equal(data.tasks.length,30);
  const single = data => assert.deepEqual(data.tasks.map(t=>t.id),[2]);
  const today = (data,metrics) => {
    assert.equal(data.sections.overdue.count,1000);
    assert.equal(data.sections.overdue.truncated,true);
    assert.ok(metrics.bytes<=16384);
  };
  const baseline = JSON.parse(await invoke("get_triage",{view:"brief"}));
  await measure([
    ["compact30","list_tasks",{compact:true,limit:30},page],
    ["by_integer","list_tasks",{ids:[2]},single],
    ["by_path","list_tasks",{ids:["1.1"]},single],
    ["ready30","list_tasks",{compact:true,actionable:true,limit:30},page],
    ["tag30","list_tasks",{compact:true,tag:"项目1",limit:30},page],
    ["brief","get_context",{view:"brief"},today],
    ["digest","get_digest",{period:"daily"},data=>assert.equal(data.period,"daily")],
    ["preview1","preview_changes",{ops:[{action:"update",id:2,priority:97}]},data=>assert.equal(data.affected_count,1)],
  ]);
  assert.equal(db.getTask(2).priority,62);
  await measure([
    ["no_changes","get_changes",{since:baseline.change_cursor},data=>{
      assert.equal(data.change_cursor,baseline.change_cursor);
      assert.deepEqual(data.changes,[]);
    }],
  ]);

  db.conn.exec(`UPDATE tasks SET status='done',done=1,completed_at=updated_at+1000,due_at=NULL WHERE id<=8000;
    INSERT INTO task_comments(uid,task_uid,body,kind,author,reusable,created_at,updated_at,updated_by)
    SELECT 'note-'||id,uid,'对照归档清单 '||id,'retrospective','user',1,updated_at,updated_at,'bench'
      FROM tasks WHERE id<=8000 AND id%8=0;`);
  const history = (data,metrics) => {
    assert.equal(data.count,3);
    assert.ok(metrics.requests<=2 && metrics.bridge_bytes<=65536);
  };
  await measure([
    ["history","find_similar_completed",{q:"核对工作项"},history],
    ["history_path","find_similar_completed",{q:"#1.1"},data=>assert.deepEqual(data.matches.map(t=>t.id),[2])],
  ]);
  const {data,...metrics} = await inspect("draft_history",{mode:"split",source_id:1,target_task_id:8003});
  assert.equal(data.ops.length,1);
  assert.equal(data.preview.affected_count,2);
  results.push({id:"draft",...metrics});
  console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,size,
    parents:size/4,warmups,repeats,results},null,2));
} finally { await client.close(); }
