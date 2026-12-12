import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {TaskCommands} from '../../../../dist/tasks/commands.js';
import {claimQueuedTask} from '../../../../dist/tasks/priority.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
const kind=['task.request'];
async function fixture(t){
 const s=await openStore(':memory:',Buffer.alloc(32,7));t.after(()=>{try{s.close();}catch{}});
 await seed(s, "INSERT OR IGNORE INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");await seed(s, "INSERT OR IGNORE INTO repositories VALUES('r','fixture/repo','o','a')");await seed(s, "INSERT OR IGNORE INTO policies(repository_id,enabled,task_concurrency) VALUES('r',1,2)");
 const create=async (id,status='queued',error=null)=>await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,error_code,summary,input,priority,created_at,updated_at) VALUES(?,'r','task.request',?,?,?,'{}','P2',?,?)",id,status,error,id,new Date().toISOString(),new Date().toISOString());
 return {s,create,commands:new TaskCommands(s),owner:{id:'u',username:'u',role:'super_admin',repositories:[]}};
}
const seq=(f,id)=>Number(copyGet(f.s, 'SELECT queue_seq FROM tasks WHERE id=?',id).queue_seq);

test('a task paused by the user keeps its queue ticket when it is continued',async t=>{
 const f=await fixture(t);await f.create('first');await f.create('second');const ticket=seq(f,'first');
 await f.commands.api(f.owner,'POST',new URL('http://local/api/tasks/first/pause'),{});
 assert.equal(copyGet(f.s, 'SELECT status FROM tasks WHERE id=?','first').status,'paused');
 await f.commands.api(f.owner,'POST',new URL('http://local/api/tasks/first/retry'),{});
 const resumed=copyGet(f.s, 'SELECT status,error_code FROM tasks WHERE id=?','first');
 assert.equal(resumed.status,'queued');assert.equal(resumed.error_code,null);
 assert.equal(seq(f,'first'),ticket,'the continued task keeps the queue ticket it held');
 assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'first');
});

test('a task that was created paused still joins the back of the queue when it is started',async t=>{
 const f=await fixture(t);await f.create('draft','paused');await f.create('queued');const before=seq(f,'draft');
 await f.commands.api(f.owner,'POST',new URL('http://local/api/tasks/draft/retry'),{});
 assert.ok(seq(f,'draft')>before);
 assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'queued');
});

test('resuming with a new configuration is a replan, so it joins the back of the queue',async t=>{
 const f=await fixture(t);await f.create('replanned');await f.create('waiting');const before=seq(f,'replanned');
 await f.commands.api(f.owner,'POST',new URL('http://local/api/tasks/replanned/pause'),{});
 await f.commands.api(f.owner,'POST',new URL('http://local/api/tasks/replanned/adopt-config'),{});
 assert.ok(seq(f,'replanned')>before);
 assert.equal((await claimQueuedTask(f.s,'r',kind,1)).id,'waiting');
});
