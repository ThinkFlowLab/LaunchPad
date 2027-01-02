import test from 'node:test';
import assert from 'node:assert/strict';
import {harness,setup,account,repository,testPassword} from '../../fixtures/helpers.mjs';
import {loadConsole} from '../../fixtures/console-page.mjs';
import { seed } from '../../fixtures/store.mjs';

const pendingPage = (account = 'a') => {
  const page = loadConsole(['static/app.js', 'static/views.js'], () => [200, {}]);
  page.run(`me = {id: '${account}', role: 'project_admin'}`);
  return { page, group: rows => page.run(`pendingActivationGroup(${JSON.stringify(rows)})`) };
};
const named = (count, name) => Array.from({ length: count }, (_, i) => ({ id: String(200 + i), full_name: `fixture/${name}-${i}` }));
const visible = group => group.querySelectorAll('.project-pending-row').filter(row => !row.hidden).map(row => row.dataset.name);

test('an installed-but-not-started repository has one entry into the onboarding in the management assistant (#934)', () => {
  const group = pendingPage().group([{ id: '101', full_name: 'fixture/project-101' }]);
  assert.equal(group.querySelector('h2').textContent, '待接入的仓库');
  assert.equal(group.querySelector('strong').textContent, 'fixture/project-101');
  assert.equal(group.querySelector('.status').textContent, '启动需超级管理员同意');
  assert.equal(group.querySelector('.project-pending-row p'), null, '#979: the group intro says it once; the row does not repeat it');
  assert.equal(group.querySelector('[data-testid=pending-repo-fold]'), null, 'a short pending list stays open');
  const links = group.querySelectorAll('a');
  assert.deepEqual(links.map(a => a.href), ['#/management', '#/identity'], 'an unstarted repository has no project page');
  assert.equal(links[0].textContent, '开始接入'); assert.equal(links[0].getAttribute('aria-label'), '开始接入 fixture/project-101');
  assert.equal(links[1].querySelector('span').textContent, '查看身份与权限');
});

// #979: dozens of pending repositories fold behind one summary line, and a long list gains a name filter.
test('a long pending-activation list folds behind a count and filters by name', () => {
  const fold = pendingPage().group(named(12, 'repo')).querySelector('[data-testid=pending-repo-fold]');
  assert.ok(fold, 'more than five pending repositories fold');
  assert.equal(fold.tagName, 'DETAILS');
  assert.ok(!fold.open, 'the fold starts closed');
  assert.equal(fold.querySelector('summary').textContent, '查看 12 个待接入仓库');
  assert.equal(visible(fold).length, 12);
  const input = fold.querySelector('[data-testid=pending-repo-search]');
  assert.ok(input, 'more than ten pending repositories get a name filter');
  input.value = 'REPO-1'; input.listeners.input[0]();
  assert.deepEqual(visible(fold), ['fixture/repo-1', 'fixture/repo-10', 'fixture/repo-11']);
  assert.ok(fold.querySelector('.pending-repo-empty').hidden);
  input.value = 'nothing'; input.listeners.input[0]();
  assert.equal(visible(fold).length, 0);
  assert.equal(fold.querySelector('.pending-repo-empty').textContent, '没有名称包含「nothing」的待接入仓库');
  assert.ok(!fold.querySelector('.pending-repo-empty').hidden);
});

test('a pending list of six folds without a name filter; the fold and filter survive a redraw', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], () => [200, {}]);
  page.run(`var projectRoute = () => null; me = {role: 'project_admin'}`);
  const six = Array.from({ length: 6 }, (_, i) => ({ id: String(i), full_name: 'fixture/six-' + i }));
  const group = page.run(`pendingActivationGroup(${JSON.stringify(six)})`);
  const fold = group.querySelector('[data-testid=pending-repo-fold]');
  assert.equal(fold.querySelector('summary').textContent, '查看 6 个待接入仓库');
  assert.equal(fold.querySelector('[data-testid=pending-repo-search]'), null);
  fold.open = true; fold.listeners.toggle[0]();
  assert.ok(page.run(`pendingActivationGroup(${JSON.stringify(six)})`).querySelector('[data-testid=pending-repo-fold]').open, 'an opened fold stays open after a redraw');
  const many = Array.from({ length: 11 }, (_, i) => ({ id: String(i), full_name: 'fixture/many-' + i }));
  const first = page.run(`pendingActivationGroup(${JSON.stringify(many)})`).querySelector('[data-testid=pending-repo-search]');
  first.value = 'many-10'; first.listeners.input[0]();
  const again = page.run(`pendingActivationGroup(${JSON.stringify(many)})`);
  assert.equal(again.querySelector('[data-testid=pending-repo-search]').value, 'many-10');
  assert.deepEqual(again.querySelectorAll('.project-pending-row').filter(row => !row.hidden).map(row => row.dataset.name), ['fixture/many-10']);
});

test('changing the signed-in account clears the pending fold and filter', () => {
  const { page, group } = pendingPage(), many = named(12, 'private'), fold = group(many).querySelector('[data-testid=pending-repo-fold]');
  fold.open = true; fold.listeners.toggle[0]();
  const input = fold.querySelector('[data-testid=pending-repo-search]');
  input.value = 'private-1'; input.listeners.input[0]();
  assert.equal(visible(fold).length, 3);
  page.run(`me = {id: 'b', role: 'project_admin'}`);
  const again = group(many).querySelector('[data-testid=pending-repo-fold]');
  assert.ok(!again.open, 'the fold is closed after the account changes');
  assert.equal(again.querySelector('[data-testid=pending-repo-search]').value, '');
  assert.equal(visible(again).length, 12, 'every pending row is visible again');
});

test('a mixed pending group names who starts each repository and gives every row the onboarding entry', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], () => [200, {}]);
  page.run(`var projectRoute = () => null; me = {role: 'project_admin'}`);
  const group = page.run(`pendingActivationGroup(${JSON.stringify([
    { id: '1', full_name: 'trusted/repo', self_start: true },
    { id: '2', full_name: 'other/repo', self_start: false },
  ])})`);
  assert.equal(group.querySelector('h2').textContent, '待接入的仓库');
  assert.equal(group.querySelector('.project-pending-intro').textContent, '这些仓库已装好 GitHub App。点「开始接入」打开管理助手并自动填入接入提示词：助手先只读分析仓库并提出关键选项，你确认后启动（所属组织未受信任的会提交启动申请，由超级管理员同意后启动）。启动后它们出现在上面的项目列表里。');
  const rows = [...group.querySelectorAll('.project-pending-row')];
  assert.equal(rows[0].querySelector('.status').textContent, '可自行启动');
  assert.equal(rows[0].querySelector('a').href, '#/management');
  assert.equal(rows[1].querySelector('.status').textContent, '启动需超级管理员同意');
  assert.equal(rows[1].querySelector('a').href, '#/management');
  assert.equal(rows[0].querySelector('button')?.dataset.testid, 'self-start-btn', 'trusted org row offers 直接启动 for account selection');
  assert.equal(rows[0].querySelector('button')?.textContent, '直接启动');
  assert.ok(!rows[1].querySelector('button'), 'untrusted org row keeps neither 启动 nor 复制提醒');
  // Only trusted organizations: the intro does not mention a super administrator.
  const trusted = page.run(`pendingActivationGroup(${JSON.stringify([{ id: '1', full_name: 'trusted/repo', self_start: true }])})`);
  assert.equal(trusted.querySelector('.project-pending-intro').textContent, '这些仓库已装好 GitHub App。点「开始接入」打开管理助手并自动填入接入提示词：助手先只读分析仓库并提出关键选项，你确认后启动。启动后它们出现在上面的项目列表里。');
});

test('project list endpoints filter before taking 50 rows and never expand administrator scope', async t => {
  const h = await harness(t), {admin} = await setup(h), a = await account(admin);
  for (let i = 0; i < 53; i++) {
    const id = String(1000 + i), owner = i % 2 ? '20' : '10', name = `fixture/project-${id}`;
    await seed(h.store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', id, name, owner, a.id);
    await seed(h.store, 'INSERT INTO policies(repository_id) VALUES(?)', id);
    await seed(h.store, 'INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,installed,synced_at) VALUES(?,?,?,?,1,?)', a.id, id, name, owner, new Date().toISOString());
  }
  const ids = result => result.value.repositories.map(row => row.id);
  for (const endpoint of ['/api/repositories', '/api/installations']) {
    const all = ids(await admin(endpoint));
    assert.equal(ids(await admin(endpoint + '?limit=50&offset=0')).length, 50);
    assert.deepEqual(ids(await admin(endpoint + '?limit=50&offset=50')), all.slice(50));
    const owned = (await admin(endpoint + '?owner_id=20&limit=50&offset=0')).value.repositories;
    assert.equal(owned.length, 26); assert.ok(owned.every(row => row.owner_id === '20'));
    assert.deepEqual(ids(await admin(endpoint + '?repository_id=1002&limit=50')), ['1002']);
    assert.deepEqual(ids(await admin(endpoint + '?account_id=unknown&limit=50')), []);
    assert.equal((await admin(endpoint + '?limit=1.5')).status, 400);
  }
  const password = testPassword();
  await admin('/api/users', 'POST', {username: 'scoped', password, repository_ids: ['1000', '1001']});
  const member = h.client(); await member('/api/auth/login', 'POST', {username: 'scoped', password});
  assert.deepEqual(ids(await member('/api/repositories?limit=50&offset=0')), ['1000', '1001']);
  assert.deepEqual(ids(await member('/api/repositories?owner_id=20&limit=50')), ['1001']);
  assert.deepEqual(ids(await member('/api/repositories?repository_id=1002&limit=50')), []);
  assert.equal((await member('/api/installations?limit=50')).status, 403);
  await seed(h.store, 'UPDATE installed_repositories SET hidden=1');
  const hidden = '/api/installations/hidden';
  assert.equal(ids(await admin(hidden + '?limit=50&offset=0')).length, 50);
  assert.deepEqual(ids(await admin(hidden + '?limit=50&offset=50')), ['1050', '1051', '1052']);
  assert.equal(ids(await admin(hidden + '?owner_id=20&limit=50')).length, 26);
  assert.deepEqual(ids(await admin(hidden + '?repository_id=1002&limit=50')), ['1002']);
  assert.equal((await member(hidden + '?limit=50')).status, 403);
});

test('installation name search applies to visible records before pagination', async t => {
  const h = await harness(t), {admin} = await setup(h), a = await account(admin);
  const synced = new Date().toISOString(), rows = [];
  for (let i = 100; i < 151; i++) rows.push([a.id, String(i), `alpha/app-${i}`, '10', 'alpha', 0, synced]);
  rows.push([a.id, '201', 'zeta/widget', '20', 'new-zeta', 0, synced], [a.id, '202', 'zeta/widget-hidden', '20', 'new-zeta', 1, synced]);
  await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,installed,hidden,synced_at)
    VALUES${rows.map(() => '(?,?,?,?,?,1,?,?)').join(',')}`, ...rows.flat());
  const ids = async (query, offset = 0) => {
    const params = new URLSearchParams({q: query, offset: String(offset), limit: '50'});
    const response = await admin('/api/installations?' + params);
    assert.equal(response.status, 200);
    return response.value.repositories.map(row => row.id);
  };
  assert.deepEqual(await ids('', 50), ['150', '201']);
  for (const query of [' NEW-ZETA ', 'WiDgEt', 'ZETA/WIDGET']) assert.deepEqual(await ids(query), ['201']);
  assert.deepEqual(await ids('alpha', 50), ['150']);
  assert.deepEqual(await ids('widget-hidden'), []);
  assert.deepEqual(await ids('%'), []);
  const password = testPassword();
  await admin('/api/users', 'POST', {username: 'search-member', password, repository_ids: []});
  const member = h.client();
  await member('/api/auth/login', 'POST', {username: 'search-member', password});
  assert.equal((await member('/api/installations?q=new-zeta')).status, 403);
});

test('project lists count all executing and queued tasks without including waiting or finished work, within administrator scope',async t=>{
  const h=await harness(t),{admin}=await setup(h),a=await account(admin);
  await repository(admin,a.id,'101');await repository(admin,a.id,'202');
  const insert=async (id,repo,status)=>await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',id,repo,'review.issue',status,'fixture task');
  await insert('running','101','running');await insert('other','202','running');
  for(let i=0;i<65;i++)await insert('queued-'+i,'101','queued');
  for(const status of ['waiting_configuration','waiting_environment','waiting_pr_head','retry_wait','failed','succeeded','completed','cancelled','superseded'])await insert(status,'101',status);
  const counts=rows=>rows.map(r=>[r.id,r.running_tasks,r.queued_tasks]);
  assert.deepEqual(counts((await admin('/api/repositories')).value.repositories),[['101',1,65],['202',1,0]]);
  assert.deepEqual(counts((await admin('/api/installations')).value.repositories),[['101',1,65],['202',1,0]]);
  for(const status of ['preparing','implementing','validating','publishing','result_ready']){
    await seed(h.store, 'UPDATE tasks SET status=? WHERE id=?',status,'running');
    assert.equal((await admin('/api/repositories')).value.repositories[0].running_tasks,1);
  }
  await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id='running'");
  await seed(h.store, "UPDATE tasks SET status='running' WHERE id='queued-0'");
  assert.deepEqual(counts((await admin('/api/repositories')).value.repositories),[['101',1,64],['202',1,0]]);
  const password=testPassword();await admin('/api/users','POST',{username:'member',password,repository_ids:['101']});
  const member=h.client();await member('/api/auth/login','POST',{username:'member',password});
  assert.deepEqual(counts((await member('/api/repositories')).value.repositories),[['101',1,64]]);
  assert.equal((await member('/api/installations')).status,403);
  assert.equal((await member('/api/repositories/202/policy','PATCH',{review_enabled:true})).status,403);
  assert.equal((await member('/api/repositories/101/policy','PATCH',{development_enabled:true})).status,200);
  assert.equal((await member('/api/repositories/101/policy','PATCH',{review_enabled:true})).status,200);
  const policy=(await admin('/api/repositories/101')).value.policy;
  assert.equal(policy.review_enabled,1);assert.equal(policy.development_enabled,1);
  assert.equal((await admin('/api/repositories/202')).value.policy.review_enabled,0);
  await admin('/api/project-admin-assignments','PUT',{user_id:(await admin('/api/users')).value.users.find(u=>u.username==='member').id,repository_ids:[]});
  assert.deepEqual((await member('/api/repositories')).value.repositories,[]);
});
