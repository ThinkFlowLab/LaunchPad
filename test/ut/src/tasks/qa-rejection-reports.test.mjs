import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {traceEvent} from '../../../../dist/tasks/trace.js';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
const verdict=outcome=>({outcome,reason:'Candidate evidence',gaps:outcome==='pass'?[]:['Missing CI evidence'],residuals:[],core_complete:true,required_evidence_complete:outcome==='pass',acceptable_risk:true});
test('QA rejection reports count 3/6/9 without stopping, passes do not reset, repeated receipts do not double count',async t=>{
 const s=await openStore(':memory:',Buffer.alloc(32,4));t.after(()=>s.close());await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT INTO repositories VALUES('r','fixture/project','o','a')");await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','r','task.request','running','fixture','{}')");const r=new TaskRecords(s);r.contract('t',{goal:'fixture',scope:[],criteria:['CI evidence'],endpoint:'artifact'});
 for(let n=1;n<=9;n++){
  await seed(s, "UPDATE tasks SET status='running' WHERE id='t'");const c=await r.submit('t',[{kind:'report',reference:'report:'+n,version:String(n)}],[],{});
  await traceEvent(s,'t','acceptance_evaluated',{evaluation_id:'qa:'+n,candidate_id:c.id,verdict:verdict('return')});
  await r.decide('t',c.id,c.revision,verdict('return'),'running',false);await r.decide('t',c.id,c.revision,verdict('return'),'running',false);
  assert.equal(copyGet(s, "SELECT status FROM tasks WHERE id='t'").status,'queued');
  if(n===4){await seed(s, "UPDATE tasks SET status='running' WHERE id='t'");const p=await r.submit('t',[{kind:'report',reference:'pass',version:'pass'}],[],{});await traceEvent(s,'t','acceptance_evaluated',{evaluation_id:'pass',candidate_id:p.id,verdict:verdict('pass')});await r.decide('t',p.id,p.revision,verdict('pass'),'running',false);}
 }
 assert.deepEqual(copyAll(s, "SELECT data FROM task_history WHERE type='retry_report'").map(x=>JSON.parse(x.data).count),[3,6,9]);
 assert.equal(copyGet(s, "SELECT count(*) n FROM task_history WHERE type='acceptance' AND json_extract(data,'$.outcome')='return'").n,9);
});
