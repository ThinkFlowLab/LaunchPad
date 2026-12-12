import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import {test,expect} from '@playwright/test';
import {releaseFixture,run,target,writes} from '../../fixtures/release-fixtures.mjs';
async function login(page,f){await page.goto(f.h.admin+'/#/projects/101/release');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(f.password);await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.getByRole('heading',{name:'发版本',level:1,exact:true})).toBeVisible();}

async function holdReleaseRead(page, url, json) {
  const requested = Promise.withResolvers(), gate = Promise.withResolvers();
  await page.evaluate(matchedUrl => {
    const readJson = Response.prototype.json;
    window.delayedReleaseRead = new Promise(resolve => {
      Response.prototype.json = function () {
        const reading = readJson.call(this);
        if (this.url === matchedUrl) {
          Response.prototype.json = readJson;
          // Run after the console's promise handlers have processed the JSON, before checking the DOM.
          void reading.then(body => setTimeout(() => resolve({ status: this.status, body }), 0), () => resolve(null));
        }
        return reading;
      };
    });
  }, url);
  await page.route(url, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    requested.resolve();
    await gate.promise;
    await route.fulfill({ json });
  });
  return {
    requested: requested.promise,
    release: gate.resolve,
    async deliver() {
      gate.resolve();
      expect(await page.evaluate(() => window.delayedReleaseRead)).toEqual({ status: 200, body: json });
    },
  };
}

test('release preparation exposes exact facts, waits for explicit writes and clears failed preflight data',async({page})=>{
 const cleanup=[],f=await releaseFixture({after:fn=>cleanup.push(fn)}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 try{
  await login(page,f);await page.getByLabel('版本号',{exact:true}).fill('v1.2.3');await page.getByRole('button',{name:'检查候选提交',exact:true}).click();await expect(page.getByRole('button',{name:'确认打标签',exact:true})).toBeEnabled();await expect(page.locator('.release-preview')).toContainText(target);await expect(page.locator('.release-preview')).toContainText('新增提交');expect(writes(f.state)).toEqual([]);
  for(const width of [320,390,768,1024,1440,1920]){await page.setViewportSize({width,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);}
  await page.route('**/releases/preflight?*',route=>route.fulfill({status:503,json:{error:'fixture_down'}}));await page.getByRole('button',{name:'检查候选提交',exact:true}).click();await expect(page.getByRole('button',{name:'确认打标签',exact:true})).toBeDisabled();await expect(page.locator('.release-preview')).not.toContainText(target);await expect(page.locator('.release-preview')).toContainText('读取失败');expect(writes(f.state)).toEqual([]);expect(errors).toEqual([]);
 }finally{for(const close of cleanup.reverse())await close();}
});

test('a later workflow attempt cannot inherit a previous attempt success and stale replies cannot redraw another section', async ({ page }) => {
  const cleanup = [], f = await releaseFixture({ after: fn => cleanup.push(fn) });
  let delayed;
  try {
    f.state.runs = [run()];
    f.state.jobs = [{ id: 1, run_id: 800, run_attempt: 1, name: 'release', status: 'completed', conclusion: 'success' }];
    const created = await f.create();
    for (let i = 0; i < 2; i++) await f.service.worker.process(created.value.release.id);
    const record = copyGet(f.h.store, 'SELECT * FROM project_releases WHERE id=?', created.value.release.id), data = JSON.parse(record.data);
    data.ci_success = { run_id: 800, attempt: 1 };
    data.run_attempt = 2;
    data.run = { status: 'in_progress', conclusion: null };
    await seed(f.h.store, "UPDATE project_releases SET stage='running',data=? WHERE id=?", JSON.stringify(data), record.id);

    await login(page, f);
    await expect(page.locator('.release-process')).toContainText('in_progress');
    await expect(page.locator('.release-process')).not.toContainText('attempt 1 已通过');
    delayed = await holdReleaseRead(page, f.h.admin + f.endpoint, {
      releases: [{ ...data, id: record.id, version: 'stale secret', stage: 'running', target_sha: target }],
    });
    await page.getByRole('button', { name: '刷新发布记录', exact: true }).click();
    await delayed.requested;
    await page.locator('#tabs').getByRole('link', { name: '项目总览', exact: true }).click();
    await expect(page).toHaveURL(/\/overview$/);
    await delayed.deliver();
    await expect(page).toHaveURL(/\/overview$/);
    await expect(page.getByText('stale secret', { exact: true })).toHaveCount(0);
  } finally {
    delayed?.release();
    try { await page.unrouteAll({ behavior: 'wait' }); }
    finally { for (const close of cleanup.reverse()) await close(); }
  }
});

test('access loss clears previews and records before an older successful preflight can return', async ({ page }) => {
  const cleanup = [], f = await releaseFixture({ after: fn => cleanup.push(fn) });
  const endpoint = f.h.admin + f.endpoint, version = 'v1.2.4', preflight = endpoint + '/preflight?version=' + version;
  const check = page.getByRole('button', { name: '检查候选提交', exact: true });
  const confirm = page.getByRole('button', { name: '确认打标签', exact: true });
  const input = page.getByLabel('版本号', { exact: true }), records = page.locator('.release-record');
  const releaseWrites = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && request.url().startsWith(endpoint)) releaseWrites.push(request.url());
  });
  const expectAccessLost = async () => {
    await expect(page.locator('.release-panel')).toContainText('发布权限已失效');
    await expect(page.locator('.release-preview')).toBeEmpty();
    await expect(page.locator('.release-overview')).toBeEmpty();
    await expect(records).toHaveCount(0);
    await expect(confirm).toBeDisabled();
  };
  let delayed;
  try {
    await f.create();
    await login(page, f);
    await input.fill(version);
    const [initial] = await Promise.all([page.waitForResponse(preflight), input.press('Tab')]);
    await expect(confirm).toBeEnabled();
    await expect(records).toHaveCount(1);
    const candidate = await initial.json();
    expect(candidate.available).toBe(true);
    // Reuse a successful fixture response so no upstream read can overlap the delayed browser reply.
    delayed = await holdReleaseRead(page, preflight, { ...candidate, target_title: 'stale candidate' });
    await check.click();
    await delayed.requested;

    await page.route(endpoint, route => route.request().method() === 'GET'
      ? route.fulfill({ status: 403, json: { error: 'repository_forbidden' } }) : route.fallback());
    await page.getByRole('button', { name: '刷新发布记录', exact: true }).click();
    await expectAccessLost();
    // A later denied poll can clear a briefly restored preview before a locator assertion sees it.
    const previewAdditions = await page.locator('.release-preview').evaluateHandle(preview => {
      const added = [];
      new MutationObserver(entries => {
        for (const entry of entries) {
          for (const node of entry.addedNodes) added.push(node.textContent);
        }
      }).observe(preview, { childList: true });
      return added;
    });
    await delayed.deliver();
    expect(await previewAdditions.jsonValue()).toEqual([]);
    await expectAccessLost();
    await expect(page.getByText('stale candidate', { exact: true })).toHaveCount(0);
    expect(releaseWrites).toEqual([]);
    expect(writes(f.state)).toEqual([]);
  } finally {
    delayed?.release();
    try { await page.unrouteAll({ behavior: 'wait' }); }
    finally { for (const close of cleanup.reverse()) await close(); }
  }
});

test('a published Release with an intentionally empty body is still shown as an existing Release',async({page})=>{
 const cleanup=[],f=await releaseFixture({after:fn=>cleanup.push(fn)});
 try{
  f.state.runs=[run()];f.state.jobs=[{id:1,run_id:800,run_attempt:1,name:'release',status:'completed',conclusion:'success'}];const created=await f.create();for(let i=0;i<4;i++)await f.service.worker.process(created.value.release.id);
  let record=(await f.admin(f.endpoint)).value.releases[0];const saved=await f.admin(f.endpoint+'/'+record.id+'/draft','PATCH',{body:'',revision:record.revision,body_revision:record.body_revision});expect(saved.status).toBe(200);record=saved.value.release;
  const published=await f.admin(f.endpoint+'/'+record.id+'/publish','POST',{revision:record.revision,body_revision:record.body_revision});expect(published.status).toBe(201);expect(published.value.release.stage).toBe('published');
  await login(page,f);await expect(page.locator('.release-process')).toContainText('已记录 Release');await expect(page.locator('.release-process')).not.toContainText('尚未生成');
 }finally{for(const close of cleanup.reverse())await close();}
});

// A failed release record has to say which step failed and quote that step's own error; a published one has no such
// block. The attempt line may not claim a retry happened after the failure: `run_attempt` is the number of the stored
// workflow snapshot and outlives an earlier retry, so a post-CI failure can carry attempt 2 with no retry of its own.
// Only `expected_attempt` above `run_attempt` proves a rerun was requested and not yet observed. Every record is
// inserted directly: this spec reads the page, it does not drive GitHub.
test('a failed release names the failing step and its error text, a published one has no such block', async ({ page }) => {
  const SHA = 'a'.repeat(40), NOW = '2026-11-11T00:00:00Z';
  const cleanup = [], f = await releaseFixture({ after: fn => cleanup.push(fn) });
  try {
    const actor = copyGet(f.h.store, 'SELECT id FROM users LIMIT 1').id;
    const insert = (id, version, stage, data) => seed(f.h.store, 'INSERT INTO project_releases(id,repository_id,version,target_sha,actor_id,stage,active,revision,data,next_poll,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', id, '101', version, SHA, actor, stage, 0, 1, JSON.stringify(data), 0, NOW, NOW);
    await insert('rel-failed', 'v1.0.1', 'failed', { failure_step: 'save_draft', error: 'draft_save_forbidden', detail: '保存草稿正文时被拒绝：权限不足（HTTP 403）。', run_attempt: 2, expected_attempt: null });
    await insert('rel-rerun', 'v1.0.2', 'failed', { failure_step: 'publishing', error: 'publish_rejected', detail: '发布时 GitHub 拒绝了请求（HTTP 422）。', run_attempt: 2, expected_attempt: 3 });
    await insert('rel-published', 'v1.0.0', 'published', { failure_step: null, error: null, detail: '', run_attempt: 1, expected_attempt: 1 });
    await page.goto(f.h.admin);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
    await page.goto(f.h.admin + '/#/projects/101/release');
    await expect(page.getByRole('heading', { name: '发版本', level: 1, exact: true })).toBeVisible();
    const failed = page.locator('[data-release-failure="save_draft"]');
    await expect(failed).toHaveCount(1);
    await failed.locator('summary').click();
    await expect(failed).toContainText('失败步骤');
    await expect(failed).toContainText('保存草稿正文');
    await expect(failed).toContainText('保存草稿正文时被拒绝：权限不足（HTTP 403）。');
    await expect(failed).toContainText('当前运行快照为第 2 次 attempt（该工作流曾重跑过）');
    await expect(failed).not.toContainText('之后有重试记录');
    const rerun = page.locator('[data-release-failure="publishing"]');
    await expect(rerun).toHaveCount(1);
    await rerun.locator('summary').click();
    await expect(rerun).toContainText('已请求重跑到第 3 次运行');
    const published = page.locator('.release-record').filter({ hasText: 'v1.0.0' });
    await expect(published).toHaveCount(1);
    await expect(published.locator('[data-release-failure]')).toHaveCount(0);
  } finally { for (const close of cleanup.reverse()) await close(); }
});

// #233: the release list is what a person reads before touching anything — version, exact commit, stage, initiator,
// update time and what is blocking right now. Every cell comes from a stored field, so a stage the page does not know
// says so instead of reading as fine; nothing here is inferred from GitHub at render time.
test('the release list names each stage, the exact commit and what is blocking without guessing', async ({ page }) => {
  const cleanup = [], f = await releaseFixture({ after: fn => cleanup.push(fn) }), errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    const created = await f.create('v1.2.3'), id = created.value.release.id, row = copyGet(f.h.store, 'SELECT * FROM project_releases WHERE id=?', id), data = JSON.parse(row.data), now = new Date().toISOString();
    const actor = copyGet(f.h.store, "SELECT id FROM users WHERE username='administrator'").id;
    const insert = (suffix, version, stage, patch) => seed(f.h.store, `INSERT INTO project_releases(id,repository_id,version,target_sha,actor_id,stage,active,data,created_at,updated_at)
    VALUES(?,?,?,?,?,?,0,?,?,?)`, 'release-' + suffix, '101', version, target, actor, stage, JSON.stringify({ ...data, version, stage, ...patch }), now, now);
    // One record per state that has to read differently: a failed step, an unconfirmed write, a draft waiting on a person,
    // and a release that needed nothing from anyone.
    await seed(f.h.store, 'UPDATE project_releases SET stage=?,data=? WHERE id=?', 'failed', JSON.stringify({ ...data, stage: 'failed', failure_step: 'tagging', error: 'release_tag_create_failed', detail: '同名标签已存在，未移动或删除。' }), id);
    await insert('write-unknown', 'v1.2.4', 'write_unknown', { failure_step: 'publishing', error: null, detail: '' });
    await insert('draft', 'v1.2.5', 'draft', { failure_step: null, error: null, detail: '', body: 'notes' });
    await insert('published', 'v1.2.6', 'published', { failure_step: null, error: null, detail: '已由仓库工作流／外部操作发布' });
    await login(page, f);
    const list = page.locator('.release-overview');
    await expect(list).toHaveCount(1);
    await expect(list.locator('tbody tr')).toHaveCount(4);
    // The full commit, not a shortening: the list has to be checkable against the tag the person is about to create.
    await expect(list).toContainText(target);
    await expect(list.locator('tr[data-version="v1.2.3"]')).toContainText('失败于');
    await expect(list.locator('tr[data-version="v1.2.3"]')).toContainText('同名标签已存在');
    await expect(list.locator('tr[data-version="v1.2.4"]')).toContainText('写入结果待查证');
    await expect(list.locator('tr[data-version="v1.2.5"]')).toContainText('草稿待人工确认发布');
    await expect(list.locator('tr[data-version="v1.2.6"]')).toContainText('无阻塞');
    // Reading the list writes nothing, and an unrecognised stage must not be reported as fine.
    expect(writes(f.state)).toEqual([]);
    await expect(page.locator('.release-panel')).not.toContainText('状态未确认，请以发布详情为准');
    // Phone: the table scrolls inside its own box instead of widening the page.
    await page.setViewportSize({ width: 390, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(list.locator('tr[data-version="v1.2.3"]')).toContainText(target);
    expect(errors).toEqual([]);
  } finally { for (const close of cleanup.reverse()) await close(); }
});
