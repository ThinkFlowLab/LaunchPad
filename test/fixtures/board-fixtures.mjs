import { seed } from './store.mjs';

export async function boardTask(store, id, number, kind, status, options={}) {
  const {repo='101',time='2026-10-01T12:00:00.000Z',title=`Fixture ${number}`,input={},result=null,errorCode=null}=options;
  await seed(store, `INSERT INTO tasks(id,repository_id,object_number,kind,status,error_code,summary,input,result,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,id,repo,number,kind,status,errorCode,id,JSON.stringify({title,...input}),result?JSON.stringify(result):null,time,time);
}
export async function boardRelease(store,id,repo,version,stage,options={}) {
  const time=options.time||'2026-10-02T12:00:00.000Z',active=['failed','published','externally_published'].includes(stage)?0:1;
  const data=JSON.stringify({release_url:`https://github.com/fixture/project-${repo}/releases/tag/${version}`,detail:'private release payload'});
  await seed(store, `INSERT INTO project_releases(id,repository_id,version,target_sha,actor_id,stage,active,data,created_at,updated_at)
    VALUES(?,?,?,?,'fixture',?,?,?,?,?)`, id, repo, version, 'a'.repeat(40), stage, active, data, time, time);
}
export async function boardFixtures(store) {
  await boardTask(store,'reviewed',1,'review.issue','succeeded',{title:'Only successful review'});
  await boardTask(store,'reviewing',2,'review.pr','running',{title:'Review in progress'});
  await boardTask(store,'source-review',3,'review.issue','succeeded',{title:'Develop this Issue'});
  await boardTask(store,'developing',3,'development.issue','implementing',{title:'Develop this Issue'});
  await boardTask(store,'developed-review',4,'review.issue','succeeded',{title:'Development has PR'});
  await boardTask(store,'developed',4,'development.issue','pr_opened',{title:'Development has PR',result:{pr_number:40}});
  await boardTask(store,'failed-review',5,'review.issue','failed',{title:'Review failed'});
  await boardTask(store,'foreign-review',1,'review.issue','succeeded',{repo:'202',title:'Foreign private card'});
}
