import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskRecords, validateVerdict } from '../../../../dist/tasks/service.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function fixture(t,path=':memory:',key=randomBytes(32)) {
 const store=await openStore(path,key);t.after(()=>{try{store.close();}catch{}});
 await seed(store, "INSERT OR IGNORE INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
 await seed(store, "INSERT OR IGNORE INTO repositories VALUES('r','fixture/project','o','a')");
 const records=new TaskRecords(store);
 const create=async (id,kind='task.request')=>await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,'r',?,'queued','A real bounded goal')",id,kind);
 return {store,records,create,key};
}
const contract={goal:'Deliver a report',scope:['report'],criteria:['contains verified observations'],endpoint:'report',source:{type:'request'},completeness:'explicit'};
const pass={outcome:'pass',reason:'Observed requested result',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true};
const submit=(records,id,version='v1')=>records.submit(id,[{kind:'report',reference:'report.md',version,content:'observations'}],[{source:'command',version,verified:true,result:{exit_code:0}}],{summary:'executor claim'});

test('all task kinds acquire structured records and real transition history, without invented legacy acceptance',async t=>{
 const {store,records,create}=await fixture(t);
 for(const [i,kind] of ['review.issue','review.pr','development.issue','workflow.issue','release.observe','release.notes','actions.failures','task.request','custom.analysis'].entries()){
  const id=String(i);await create(id,kind);const initial=await records.get(id);assert.equal(initial.contract.completeness,'unspecified');assert.equal(initial.acceptance,null);
  await seed(store, "UPDATE tasks SET status='running',phase='model',attempt=2,error_code='prior_fault' WHERE id=?",id);
  assert.equal((await records.get(id)).progress.attempt,2);assert.equal(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id=?",id).n,2);
  assert.equal((await records.get(id)).progress.waiting_reason,null);
  await seed(store, "UPDATE tasks SET status='retry_wait' WHERE id=?",id);assert.equal((await records.get(id)).progress.waiting_reason,'prior_fault');
 }
});
test('contract revision invalidates previous candidate; no old verdict can complete a new revision or artifact',async t=>{
 const {records,create}=await fixture(t);await create('a');await records.contract('a',contract);let c=await submit(records,'a');
 await records.progress('a',['Old goal-specific claim'],'Old next action');
 await records.contract('a',{...contract,criteria:['new requirement']},2);assert.deepEqual((await records.get('a')).progress.completed,[]);assert.equal((await records.get('a')).progress.next_action,null);
 await assert.rejects(()=>records.decide('a',c.id,2,pass),/stale_acceptance/);
 c=await submit(records,'a');const replacement=await submit(records,'a','v2');
 await assert.rejects(()=>records.decide('a',c.id,c.revision,pass),/stale_acceptance/);
 assert.equal((await records.decide('a',replacement.id,replacement.revision,pass)).outcome,'pass');
 await assert.rejects(()=>records.contract('a',contract,1),/task_revision_changed/);
});
test('retired guide tools cannot change the contract or historical selections',async t=>{
 const {store,records,create}=await fixture(t);await create('a');const original=(await records.get('a')).contract;
 const selections=[{id:'research',version:'historical-hash',purpose:'Original report'}];
 await seed(store, 'UPDATE task_records SET selections=? WHERE task_id=?',JSON.stringify(selections),'a');
 await records.history('a','playbook_read',selections[0]);await records.history('a','playbooks',{selections});
 for(const name of ['read_playbook','select_playbooks'])assert.deepEqual(await records.tool('a',name,{}),{error:'tool_not_allowed'});
 assert.deepEqual((await records.get('a')).selections,selections);assert.deepEqual((await records.get('a')).contract,original);
 assert.equal(copyGet(store, "SELECT count(*) n FROM task_history WHERE type IN ('playbook_read','playbooks')").n,2);
 assert.deepEqual(await records.tool('a','record_progress',{completed:['Retained observed fact'],next_action:'Continue'}),{ok:true});
 assert.ok((await records.tool('a','read_task_history',{})).observations.some(r=>r.type==='checkpoint'));
});
test('all five decisions map to explicit task states, for code and non-code artifacts',async t=>{
 const {store,records,create}=await fixture(t);
 for(const [i,outcome] of ['pass','return','insufficient_evidence','needs_human'].entries()){
  const id=String(i);await create(id);await records.contract(id,contract);const c=await submit(records,id);
  const verdict={...pass,outcome,...(outcome==='pass'?{}:{gaps:['A specific missing observation'],core_complete:false})};
  await records.decide(id,c.id,c.revision,verdict);
  assert.equal(copyGet(store, 'SELECT status FROM tasks WHERE id=?',id).status,outcome==='pass'?'completed':'queued');
 }
});
const residual={key:'accessibility',description:'Missing accessible label in optional export panel',evidence:'Browser inspection at export button',impact:'Keyboard discoverability',nonblocking_reason:'Core requested flow is complete; export polish is independent',goal:'Label the export button',criteria:['Accessible name exposed in browser']};
test('pass with issues retains observations without scheduling work, and replay is idempotent',async t=>{
 const {store,records,create}=await fixture(t);await create('a');await records.contract('a',contract);const c=await submit(records,'a');
 const verdict={...pass,outcome:'pass_with_issues',residuals:[residual,{...residual,key:'docs',goal:'Document export'}]};
 const result=await records.decide('a',c.id,c.revision,verdict);assert.deepEqual(result.followups,[]);
 assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='a'").status,'completed');
 assert.deepEqual((await records.get('a')).acceptance.residuals,verdict.residuals);
 assert.equal(copyGet(store, 'SELECT count(*) n FROM task_followups').n,0);
 assert.deepEqual(await records.decide('a',c.id,c.revision,verdict),result);assert.equal(copyGet(store, 'SELECT count(*) n FROM tasks').n,1);
});
test('a history fault rolls back completion and observations; retry persists both exactly once',async t=>{
 const {store,records,create}=await fixture(t);await create('a');const c=await submit(records,'a');
 const sql=store.pg.sql;await sql`CREATE FUNCTION inject_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected crash'; END $$`;
 await sql`CREATE TRIGGER inject_failure BEFORE INSERT ON task_history FOR EACH ROW WHEN (NEW.type='acceptance') EXECUTE FUNCTION inject_failure()`;
 await assert.rejects(()=>records.decide('a',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]}),/injected crash/);
 assert.equal(copyGet(store, 'SELECT count(*) n FROM tasks').n,1);assert.equal((await records.get('a')).acceptance,null);
 assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='a'").status,'queued');
 await sql`DROP TRIGGER inject_failure ON task_history`;await records.decide('a',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});assert.equal(copyGet(store, 'SELECT count(*) n FROM tasks').n,1);
 assert.deepEqual((await records.get('a')).acceptance.residuals,[residual]);
 assert.equal(copyGet(store, "SELECT count(*) n FROM task_history WHERE type='acceptance'").n,1);
});
test('core gaps, missing mandatory evidence and unacceptable risk cannot pass with issues',()=>{
 for(const field of ['core_complete','required_evidence_complete','acceptable_risk'])assert.throws(()=>validateVerdict({...pass,outcome:'pass_with_issues',residuals:[residual],[field]:false}),/core_incomplete/);
 assert.throws(()=>validateVerdict({...pass,outcome:'pass_with_issues'}),/residual_mismatch/);
 assert.throws(()=>validateVerdict({...pass,outcome:'return',gaps:[]}),/gap_required/);
});
test('three rejected candidates report to Manager while all tasks remain runnable',async t=>{
 const {store,records,create}=await fixture(t);await create('a');await create('other');
 const verdict={...pass,outcome:'return',core_complete:false,gaps:['Requirement missing']};
 for(let i=0;i<3;i++){const c=await submit(records,'a','v'+i);const a=await records.decide('a',c.id,c.revision,verdict);assert.equal(a.exhausted,false);}
 assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='a'").status,'queued');assert.equal(copyGet(store, "SELECT count(*) n FROM task_history WHERE type='retry_report'").n,1);assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='other'").status,'queued');
});
test('repeated identical rejected candidates remain repairable',async t=>{
 const {store,records,create}=await fixture(t);await create('a');const c=await submit(records,'a');const v={...pass,outcome:'insufficient_evidence',required_evidence_complete:false,gaps:['missing raw output']};
 await records.decide('a',c.id,c.revision,v);assert.equal((await records.decide('a',c.id,c.revision,v)).exhausted,false);assert.equal(copyGet(store, "SELECT status FROM tasks WHERE id='a'").status,'queued');
});
test('restart persists task contract, candidate, project facts, progress, acceptance and residual identity',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bot-task-record-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'state.sqlite'),first=await fixture(t,path),{records,create,key}=first;await create('a');await records.contract('a',contract);
 await records.progress('a',['Read actual code'],'Verify browser');await records.setProject('r',[{source:'repository:abc',fact:'Browser tests run with npm run test:e2e'}],0);
 const c=await submit(records,'a');const accepted=await records.decide('a',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});first.store.close();
 const second=await fixture(t,path,key);const restored=await second.records.get('a');assert.equal(restored.acceptance.candidate_id,c.id);assert.deepEqual(restored.acceptance.followups,accepted.followups);assert.equal(restored.project.context.revision,1);assert.deepEqual(restored.progress.completed,['Read actual code']);
 assert.deepEqual(restored.acceptance.residuals,[residual]);
 await second.records.decide('a',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});assert.equal(copyGet(second.store, 'SELECT count(*) n FROM tasks').n,1);
});
test('cancellation fences late acceptance without losing history',async t=>{
 const {store,records,create}=await fixture(t);await create('a');const c=await submit(records,'a');await seed(store, "UPDATE tasks SET status='cancelled' WHERE id='a'");await assert.rejects(()=>records.decide('a',c.id,c.revision,pass),/task_cancelled/);
});

test('late decisions with an obsolete execution claim cannot complete a reclaimed task or create residuals',async t=>{
 const {store,records,create}=await fixture(t);await create('a');const c=await submit(records,'a');
 await seed(store, "UPDATE tasks SET status='running',claim_token='new-owner' WHERE id='a'");await seed(store, "INSERT INTO task_claims VALUES('a','r','new-owner','now')");
 await assert.rejects(()=>records.decide('a',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]},'completed',true,'old-owner'),{code:'task_claim_revoked'});
 assert.equal(copyGet(store, 'SELECT count(*) n FROM task_followups').n,0);assert.equal((await records.get('a')).acceptance,null);
});
test('a new verdict on the same candidate can pass after missing evidence is independently recovered',async t=>{
 const {records,create}=await fixture(t);await create('a');const c=await submit(records,'a');
 await records.decide('a',c.id,c.revision,{...pass,outcome:'insufficient_evidence',required_evidence_complete:false,gaps:['Read the actual artifact']});
 assert.equal((await records.decide('a',c.id,c.revision,pass)).outcome,'pass');assert.equal((await records.get('a')).progress.status,'completed');
 await assert.rejects(()=>submit(records,'a','different-delivery'),/task_already_delivered/);
});

test('large evidence stays addressable by digest and cannot read another task’s observations',async t=>{
 const {observation,readEvidence}=await import('../../../../dist/tasks/evidence.js');
 const {store,records,create}=await fixture(t);await create('a');await create('b');
 const raw=JSON.stringify({execution:'one',version:'tree-one',result:{exit_code:0,output:'meaningful observation '.repeat(2000)}});
 await records.history('a','execution_evidence',JSON.parse(raw));const row=copyGet(store, "SELECT id,data FROM task_history WHERE task_id='a' AND type='execution_evidence'");
 const e=observation('task_history:'+row.id,'tree-one',row.data);assert.ok(JSON.stringify(e).length<6000);
 const c={id:'c',revision:1,artifacts:[],evidence:[e],claims:{},created_at:'now'};
 const historical=await readEvidence(store,'a',{...c,evidence:[]},{source:e.source});assert.equal(historical.historical,true);assert.equal(historical.version,'tree-one');
 const page=await readEvidence(store,'a',c,{source:e.source,offset:0,length:8000});assert.equal(page.chunk,row.data.slice(0,8000));assert.equal(page.total,row.data.length);
 assert.equal((await readEvidence(store,'b',c,{source:e.source})).error,'raw_evidence_unavailable');
 await seed(store, 'UPDATE task_history SET data=? WHERE id=?',JSON.stringify({tampered:true}),row.id);
 assert.equal((await readEvidence(store,'a',c,{source:e.source})).error,'evidence_digest_changed');
});

for(const family of ['legacy residual','explicit children'])test(`${family} draft artifacts remain readable without peer approval or cross-family access`,async t=>{
 const {relatedDeliveries,readRelatedArtifact}=await import('../../../../dist/tasks/related.js');
 const {Workspace}=await import('../../../../dist/agent/workspace.js');const {Redactor}=await import('../../../../dist/agent/common.js');
 const {store,records,create}=await fixture(t);await create('root');const parent=await submit(records,'root');
 await records.decide('root',parent.id,parent.revision,pass);
 // Existing installations may already have related work created under the earlier policy.
 const [first,peer,second]=['first','peer','reader'];
 for(const id of [first,peer,second]){
  await create(id);await seed(store, "UPDATE tasks SET source_task_id='root' WHERE id=?",id);
  if(family==='legacy residual')await seed(store, "INSERT INTO task_followups VALUES('root',?,?,?)",parent.id,id,id);
  else await seed(store, "INSERT INTO task_children VALUES('root',?,'now')",id);
 }
 await seed(store, "UPDATE tasks SET workspace_id=?,generation=1,status='retry_wait',phase='acceptance' WHERE id=?",'1'.repeat(48),first);
 await records.submit(first,[{kind:'files',reference:'draft-report',version:'b'.repeat(40),content:{local_sha:'c'.repeat(40),files:[{path:'report.md',sha:'d'.repeat(40)}]}}],[],{summary:'Submitted, not yet accepted'});
 await seed(store, "UPDATE tasks SET workspace_id=?,generation=1,status='retry_wait',phase='acceptance' WHERE id=?",'3'.repeat(48),peer);
 const same=(await records.get(first)).candidate;const peerCandidate=await records.submit(peer,same.artifacts,[],same.claims);assert.equal(peerCandidate.id,same.id);
 await seed(store, "UPDATE tasks SET workspace_id=?,generation=2,status='running' WHERE id=?",'2'.repeat(48),second);
 const task=copyGet(store, 'SELECT * FROM tasks WHERE id=?',second),source=(await relatedDeliveries(store,task)).find(d=>d.row.id===first);
 assert.equal(source.description.relationship,'submitted_sibling');assert.equal(source.description.accepted,false);assert.equal(source.description.acceptance_outcome,null);
 const calls=[],manager={call:async(_m,_p,body)=>{calls.push(body);return {ok:true,result:{content:'Observed draft',version:'c'.repeat(40)}};}};
 const workspace=new Workspace(store,manager,task,new Redactor(),async()=>{},()=>{});
 const result=await readRelatedArtifact(store,task,workspace,{task_id:first,path:'report.md'});
 assert.equal(result.content,'Observed draft');assert.equal(result.candidate_id,source.candidate.id);assert.equal(result.blob_sha,'d'.repeat(40));
 assert.equal(calls[0].generation,2);assert.equal(calls[0].request.workspace_id,'1'.repeat(48));assert.equal(calls[0].request.sha,'c'.repeat(40));
 assert.equal(copyGet(store, 'SELECT task_id FROM task_tools').task_id,second);
 const again=await readRelatedArtifact(store,task,workspace,{task_id:peer,path:'report.md'});assert.equal(again.candidate_id,result.candidate_id);assert.equal(calls.length,2);assert.equal(copyGet(store, 'SELECT count(*) n FROM task_tools').n,2);
 assert.equal((await readRelatedArtifact(store,task,workspace,{task_id:'unrelated',path:'report.md'})).error,'related_delivery_not_available');
 assert.equal(copyGet(store, 'SELECT status FROM tasks WHERE id=?',first).status,'retry_wait');assert.equal((await records.get(second)).acceptance,null);
 assert.equal(copyGet(store, 'SELECT count(*) n FROM tasks').n,4);
});

test('an existing residual task can complete with observations without extending its chain',async t=>{
 const {store,records,create}=await fixture(t);await create('root');const parent=await submit(records,'root');await records.decide('root',parent.id,parent.revision,pass);
 await create('legacy');await seed(store, "UPDATE tasks SET source_task_id='root',input=? WHERE id='legacy'",JSON.stringify({parent_task:'root',residual}));
 await seed(store, "INSERT INTO task_followups VALUES('root',?,'old-residual','legacy')",parent.id);
 const candidate=await submit(records,'legacy');
 const verdict={...pass,outcome:'pass_with_issues',residuals:[{...residual,key:'another-report-note'}]};
 const decision=await records.decide('legacy',candidate.id,candidate.revision,verdict);
 assert.equal((await records.get('legacy')).progress.status,'completed');assert.deepEqual(decision.residuals,verdict.residuals);
 assert.deepEqual(decision.followups,[]);assert.equal(copyGet(store, 'SELECT count(*) n FROM tasks').n,2);
 assert.equal(copyGet(store, 'SELECT count(*) n FROM task_followups').n,1);
});

test('history reconstruction starts with recent facts, pages older observations and excludes private/foreign data',async t=>{
 const {records,store,create}=await fixture(t);await create('a');await create('b');
 await seed(store, "UPDATE tasks SET messages=? WHERE id='a'",JSON.stringify([{content:'PRIVATE_MODEL_MESSAGES'}]));
 for(let i=0;i<25;i++)await records.history('a','execution_evidence',{result:{output:'fact-'+i}});
 await records.history('a','private_internal',{content:'PRIVATE_INTERNAL'});await records.history('b','execution_evidence',{result:'FOREIGN_TASK'});
 const latest=await records.tool('a','read_task_history',{});assert.equal(latest.total,25);assert.equal(latest.next_offset,10);
 assert.deepEqual(latest.observations.map(r=>r.data.result.output),Array.from({length:10},(_,i)=>'fact-'+(15+i)));
 const older=await records.tool('a','read_task_history',{offset:20,limit:10});assert.equal(older.next_offset,null);assert.equal(older.observations.length,5);
 assert.ok(!JSON.stringify(latest).includes('PRIVATE'));assert.ok(!JSON.stringify(latest).includes('FOREIGN_TASK'));
});
