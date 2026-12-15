import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { channelFixture, inGroup, post, until } from '../../../fixtures/channel-fixture.mjs';
import { git, gitServer } from '../../../fixtures/git-server.mjs';
import { GitCache } from '../../../../dist/agent/git-cache.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { seed } from '../../../fixtures/store.mjs';
import '../../../fixtures/scripted-driver.mjs';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';

const pass={outcome:'pass',reason:'Read the actual fixed candidate and its policy evidence',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true};

async function createGitHubRepoStub(t, root, tokenGetter) {
  const gitRoot = join(root, 'git-root');
  const bareDir = join(gitRoot, 'fixture', 'project-101.git');
  const seedDir = join(root, 'seed');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  git(bareDir, 'init', '--bare', '--initial-branch=main');
  git(bareDir, 'config', 'http.receivepack', 'true');
  git(seedDir, 'init', '--initial-branch=main');
  writeFileSync(join(seedDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
  git(seedDir, 'add', '--all');
  git(seedDir, 'commit', '-m', 'init');
  git(seedDir, 'remote', 'add', 'origin', bareDir);
  git(seedDir, 'push', 'origin', 'main');
  const mainSha = git(bareDir, 'rev-parse', 'refs/heads/main');
  const gitHttp = await gitServer(t, gitRoot, tok => tok === tokenGetter());
  const cloneUrl = `${gitHttp.url}/fixture/project-101.git`;
  const readRef = branch => { try { return git(bareDir, 'rev-parse', '--verify', `refs/heads/${branch}`) || null; } catch { return null; } };
  const state = { prs: [], nextPr: 10 };
  const api = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const path = decodeURIComponent(new URL(req.url, 'http://fixture').pathname);
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main', clone_url: cloneUrl });
    const repo = '/repos/fixture/project-101';
    if (!path.startsWith(repo)) return send({ message: 'Not Found' }, 404);
    const sub = path.slice(repo.length);
    if (sub === '/labels') return send([]);
    const refMatch = /^\/git\/ref\/heads\/(.+)$/.exec(sub);
    if (refMatch && req.method === 'GET') {
      const sha = readRef(refMatch[1]);
      return sha ? send({ ref: 'refs/heads/' + refMatch[1], object: { sha } }) : send({ message: 'Not Found' }, 404);
    }
    if (sub === '/pulls' && req.method === 'GET') return send(state.prs);
    if (sub === '/pulls' && req.method === 'POST') {
      const headSha = readRef(body.head);
      if (!headSha) return send({ message: 'Head not found' }, 422);
      const num = state.nextPr++;
      const pr = { id: 2000 + num, number: num, state: 'open', draft: false, title: body.title, body: body.body, html_url: `https://github.invalid/fixture/project-101/pull/${num}`, head: { ref: body.head, sha: headSha, repo: { id: 101 } }, base: { ref: body.base, sha: readRef(body.base) || mainSha }, user: { id: 999 } };
      state.prs.push(pr);
      return send(pr, 201);
    }
    const prMatch = /^\/pulls\/(\d+)$/.exec(sub);
    if (prMatch && req.method === 'GET') {
      const pr = state.prs.find(p => p.number === Number(prMatch[1]));
      if (!pr) return send({ message: 'Not Found' }, 404);
      const live = readRef(pr.head.ref);
      if (live) pr.head.sha = live;
      return send(pr);
    }
    return send({ message: 'Not Found' }, 404);
  });
  api.listen(0, '127.0.0.1'); await once(api, 'listening');
  return { api, url: `http://127.0.0.1:${api.address().port}`, state, gitRequests: gitHttp.requests, readRef };
}

// A task a legacy group employee created before #312 keeps its scheduler, QA, publication and group notification.
for(const scenario of ['report','reviewable_pull_request','revoked_after_qa'])test('a legacy group employee task uses the real scheduler/role/QA and returns '+scenario+' once (local protocol fixtures)',{timeout:180000},async t=>{
  const endpoint=scenario==='report'?'report':'reviewable_pull_request',software=endpoint!=='report',revoked=scenario==='revoked_after_qa',role=software?'dev':'reviewer',root=mkdtempSync(join(tmpdir(),'channel-engine-')),manager=new LocalManager('101',join(root,'computer')),gitCache=new GitCache(join(root,'cache'));
  let engine,f,release;const gate=new Promise(r=>release=r);let executing=false,qaReads=0,deliveryTask,modelError;
  const ghStub = await createGitHubRepoStub(t, root, () => f?.a?.token);
  try{
    f=await channelFixture(undefined,store=>({engine:engine=new TaskEngine(store,manager,ghStub.url,gitCache)}));
    await seed(f.h.store, "UPDATE repositories SET full_name='fixture/project-101' WHERE id='101'");
    await seed(f.h.store, "UPDATE tasks SET status='cancelled'");
    // Legacy test_command column value is silently ignored even if present in an upgraded DB.
    await seed(f.h.store, "UPDATE policies SET capability_ceiling=?,development_enabled=?,test_command=?,work_settings=? WHERE repository_id='101'",software?'develop':'comment',software?1:0,software?'exit 1':'',JSON.stringify({'task.request':{writes:software?['code','pull_request']:[]}}));
    await roleApi(f.h.store,{id:f.principal,role:'super_admin',repositories:[]},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:0,enabled:false,roles:[
      {role_id:role,harness_ref:{id:'scripted'},permissions:{task_management:'write',delegation:'deny',...(software?{github_write:'develop'}:{commands:'deny'})}},
      {role_id:'qa',harness_ref:{id:'scripted'}}]});
    const discovery=inGroup('Discover for actual execution');discovery.event.message.mentions=[];await post(f.h,f.id,discovery);
    const chat=(await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_group'"));
    await f.service.employees.configure(resolvePrincipalActor(f.h.store,f.principal,null,'101'),chat.id,{project_id:'101',role_id:role,capabilities:['tasks.read','tasks.manage_own','knowledge.read'],enabled:true,expected_revision:0});
    const before=ghStub.state.prs.length;
    f.modelState.respond=async(body,res)=>{try{
      const names=body.messages.filter(m=>m.role==='assistant').flatMap(m=>m.tool_calls??[]).map(c=>c.function.name),tools=body.tools.map(t=>t.function.name);
      const results=body.messages.filter(m=>m.role==='tool').map(m=>{try{return JSON.parse(m.content);}catch{return {};}});
      const send=(name,args)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'step-'+f.requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}],usage:{prompt_tokens:8,completion_tokens:4}}));};
      if(tools.includes('submit_acceptance')){
        if(!names.includes('read_file'))return send('read_file',{path:software?'feature.mjs':'calc.mjs'});
        assert.ok(body.messages.some(m=>m.role==='tool'&&m.content.includes(software?'verified = true':'export const add')));qaReads++;
        assert.equal(ghStub.state.prs.length,before,'no publication before independent acceptance');
        assert.equal(ghStub.gitRequests.filter(r => r.method === 'POST' && r.path.includes('git-receive-pack')).length, 0, 'no git push before independent acceptance');
        // Disabling the executor role after QA stops push_bot_branch before git push.
        if(revoked)await roleApi(f.h.store,{id:f.principal,role:'super_admin',repositories:[]},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:(await liveRoleConfiguration(f.h.store, '101')).revision,enabled:false,roles:[{role_id:role,enabled:false}]});
        return send('submit_acceptance',pass);
      }
      if(tools.includes('submit_report')){
        executing=true;await gate;
        if(!names.includes('read_file'))return send('read_file',{path:'calc.mjs'});
        assert.equal(tools.includes('push_bot_branch'),software);
        assert.ok(!tools.includes('open_pull_request'));
        if(software){
          if(!names.includes('run_command'))return send('run_command',{command:'printf "export const verified = true;\\n" > feature.mjs && git add feature.mjs && git commit -m "feat: add verified module"'});
          if(!names.includes('push_bot_branch'))return send('push_bot_branch',{summary:'Verified software delivered from the group',test_command:'Project policy check'});
          if(!names.includes('github_write')){
            const pushed=results.find(r=>r?.branch&&r?.remote_sha);
            return send('github_write',{method:'POST',path:'/pulls',key:'open-group-pr',body:{title:'feat: add verified module',head:pushed.branch,base:pushed.base_branch,body:`Verified software delivered from the group (\`${pushed.remote_sha}\`).`}});
          }
          return send('submit_report',{summary:'Verified software delivered from the group',artifacts:[{path:'feature.mjs',description:'Verified module'}],evidence:[],unknowns:[]});
        }
        return send('submit_report',{summary:'Verified report delivered from the group',artifacts:[],evidence:[],unknowns:[]});
      }
      throw new Error('unexpected model request: '+tools.join(','));
    }catch(error){modelError=error;if(!res.writableEnded){res.statusCode=500;res.end(JSON.stringify({error:{message:'Local fixture assertion failed'}}));}}};
    // The legacy employee's caller is what its conversation used to create the task; the source is an unbound member's message.
    const commands=f.service.management.service.tasks,quiet=async text=>{const e=inGroup(text,'ou_bob');e.event.message.mentions=[];const r=await post(f.h,f.id,e);
      await until(async ()=>(await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?',r.value.operation_id)),row=>row&&['completed','failed'].includes(row.state));return {event:e,receipt:r};};
    const {event:source,receipt}=await quiet('Start tracked work from an unbound member'),caller=id=>f.service.employees.caller(chat.id,'101',id);
    await commands.tool(await caller(receipt.value.operation_id),'create_task',{request:'Independently deliver '+endpoint,criteria:['Return verified work to this group'],endpoint});
    const origin=copyGet(f.h.store, 'SELECT * FROM task_origins WHERE conversation_id=?',chat.id);assert.ok(origin);deliveryTask=origin.task_id;assert.equal(origin.executor_role,role);
    await until(()=>executing||copyGet(f.h.store, 'SELECT error_code FROM tasks WHERE id=?',origin.task_id)?.error_code,v=>!!v,120000);
    assert.ok(executing,JSON.stringify(copyAll(f.h.store, 'SELECT content FROM task_logs WHERE task_id=?',origin.task_id)));
    const continued=await post(f.h,f.id,inGroup('Continue while the independent task is running','ou_alice'));
    assert.equal((await until(async ()=>(await channelGet(f.h.store, 'SELECT * FROM channel_inbox WHERE id=?',continued.value.operation_id)),r=>r&&['completed','failed'].includes(r.state),120000)).state,'completed');
    assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?',origin.task_id).status,'running');
    release();
    let ended=await until(()=>copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?',origin.task_id),r=>r&&(['completed','pr_opened','failed','waiting_permission','waiting_configuration','retry_wait','needs_replan'].includes(r.status)),120000);
    assert.ifError(modelError);
    if(revoked){
      assert.equal(ended.status,'waiting_permission',ended.error_code);assert.equal(qaReads,1);
      assert.equal(ghStub.state.prs.length,before);assert.equal(ghStub.gitRequests.filter(r=>r.method==='POST'&&r.path.includes('git-receive-pack')).length,0);return;
    }
    assert.ifError(modelError);
    assert.equal(ended.status,software?'pr_opened':'completed',JSON.stringify(copyAll(f.h.store, 'SELECT content FROM task_logs WHERE task_id=?',origin.task_id)));
    assert.equal((await new TaskRecords(f.h.store).get(origin.task_id)).acceptance.outcome,'pass');assert.equal(qaReads,!software?0:1);
    assert.deepEqual(copyAll(f.h.store, 'SELECT role FROM role_instances WHERE task_id=? ORDER BY role',origin.task_id).map(r=>r.role),(software?[role,'qa']:[role]).sort());
    assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM task_runs WHERE task_id=? AND role=?',origin.task_id,role).n,1);
    assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM external_identities WHERE external_actor=?','ou_bob').n,0);
    await until(()=>f.wire.sent.find(s=>JSON.stringify(s.content).includes('Verified '+(software?'software':'report')+' delivered from the group')),v=>!!v,120000);
    await f.service.tick();await post(f.h,f.id,source);await f.service.tick();
    assert.equal((await channelGet(f.h.store, "SELECT count(*) n FROM channel_outbox WHERE idempotency_key LIKE 'task-result:%'")).n,1);
    assert.equal(ghStub.state.prs.length,before+(software?1:0));
    if(software){const pr=ghStub.state.prs.at(-1);assert.equal(pr.head.ref,'bot/task-'+origin.task_id);assert.ok(!/Closes #(?:0|null|undefined)/.test(pr.body));assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM development_candidates WHERE task_id=?',origin.task_id).n,0);}
  }finally{
    release?.();await engine?.close();await manager.recover();if(f){await f.close();rmSync(f.h.directory,{recursive:true,force:true});}await new Promise(r=>{ghStub.api.close(r);ghStub.api.closeAllConnections();});rmSync(root,{recursive:true,force:true});
  }
});
