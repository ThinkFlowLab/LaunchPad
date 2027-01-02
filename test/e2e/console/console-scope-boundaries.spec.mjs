import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { managementFixture, command } from '../../fixtures/management-fixture.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { randomBytes } from 'node:crypto';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

async function login(page,h,password,hash,user='administrator') {
 await page.goto(h.admin+'/'+hash);await page.getByLabel('用户名',{exact:true}).fill(user);await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('#access')).toBeHidden();
}
async function fixture() {const h=await harness(),{admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');await repository(admin,a.id,'202');return {h,admin,password,a};}

test('a project receipt retains the navigation scope and both back links reopen its assistant without replaying a command',async({page})=>{
 const f=await managementFixture();try {
  const conversation=(await f.admin('/api/management/conversations','POST',{scope:'project:101'})).value.conversation.id;
  const receipt=(await command(f.admin,'manager.update',{project_id:'101'},{prompt:'Receipt scope regression.'})).value;
  await seed(f.h.store, 'UPDATE management_commands SET source_conversation=?,source_message=? WHERE id=?',conversation,'receipt-source',receipt.id);
  const before=copyGet(f.h.store, 'SELECT count(*) n FROM management_commands').n;
  await login(page,f.h,f.password,'#/projects/101/management');await expect(page.locator('.management-scope-name')).toHaveAttribute('data-scope','project:101');
  await page.goto(f.h.admin+'/#/management/commands/'+receipt.id);await expect(page.locator('[data-receipt-state]')).toHaveText('已执行');
  await expect(page.locator('#console-project')).toHaveAttribute('data-project-id','101');await expect(page.locator('[data-console-nav=tasks]')).toHaveAttribute('href','#/projects/101/tasks');
  expect(await page.evaluate(()=>localStorage.getItem('console-last-scope:'+me.id))).toBe('101');
  await page.setViewportSize({width:1440,height:1000});
  for(const caption of ['返回管理助手','回到管理会话']) {
   const link=page.locator('#management-receipt-page').getByRole('link',{name:caption,exact:true});await expect(link).toHaveAttribute('href','#/projects/101/management');await link.click();
   await expect(page.locator('.management-scope-name')).toHaveAttribute('data-scope','project:101');await expect(page.getByRole('button',{name:'发送',exact:true})).toBeEnabled();
   await page.goto(f.h.admin+'/#/management/commands/'+receipt.id);await expect(page.locator('[data-receipt-state]')).toBeVisible();
  }
  expect(copyGet(f.h.store, 'SELECT count(*) n FROM management_commands').n).toBe(before);
 }finally{await f.close();}
});

test('revoking a retained project clears neutral navigation and memory while its explicit address still explains denial',async({page})=>{
 const {h,admin,password}=await fixture(),memberPassword=testPassword();const member=(await admin('/api/users','POST',{username:'revoked-scope',password:memberPassword,repository_ids:['101','202']})).value.user;
 try{
  await login(page,h,memberPassword,'#/projects/101/tasks','revoked-scope');await expect(page.locator('.work-page')).toBeVisible();
  await admin('/api/project-admin-assignments','PUT',{user_id:member.id,repository_ids:['202']});await page.reload();await expect(page.locator('[data-project-unavailable=forbidden]')).toBeVisible();await expect(page).toHaveURL(/#\/projects\/101\/tasks$/);
  await page.goto(h.admin+'/#/identity');await expect(page.getByRole('heading',{name:'身份与权限',exact:true})).toBeVisible();await expect(page.locator('#console-project')).toHaveAttribute('data-project-id','');
  await expect(page.locator('#tabs').getByRole('link',{name:'项目',exact:true})).toHaveAttribute('href','#/projects');
  expect(await page.evaluate(id=>localStorage.getItem('console-last-scope:'+id),member.id)).toBe('all');await page.goto(h.admin+'/#/inbox');await expect(page.locator('.console-inbox')).toBeVisible();await expect(page).toHaveURL(/#\/inbox$/);
 }finally{await h.stop();}
});

test('empty and inverted cost dates survive a scope change without sending a default-range request',async({page})=>{
 const {h,password}=await fixture(),queries=[];page.on('request',r=>{const u=new URL(r.url());if(u.pathname==='/api/costs')queries.push(u.searchParams);});
 try{
  await login(page,h,password,'#/costs');await expect(page.locator('#cost-body').getByRole('heading',{name:'项目占比',exact:true})).toBeVisible();
  const from=page.getByLabel('开始日期（本地）',{exact:true}),to=page.getByLabel('结束日期（本地）',{exact:true});
  for(const [width,name,value] of [[1440,'empty',''],[390,'inverted','2099-12-31']]) {
   await page.setViewportSize({width,height:width===1440?1000:844});await from.fill(value);await expect(page.getByRole('heading',{name:'请填写有效日期范围',exact:true})).toBeVisible();const before=queries.length,oldForm=await page.locator('.cost-filters').elementHandle();
   await switchConsoleProject(page,width===1440?'101':'202');await expect(page).toHaveURL(new RegExp('#/projects/'+(width===1440?'101':'202')+'/costs$'));await expect.poll(()=>oldForm.evaluate(n=>n.isConnected)).toBe(false);await expect(from).toHaveValue(value);await expect(page.locator('#count')).toHaveText('未查询');await expect(page.getByRole('heading',{name:'请填写有效日期范围',exact:true})).toBeVisible();expect(queries.length).toBe(before);
  }
  await from.fill('2026-11-01');await to.fill('2026-11-02');await Promise.all([page.waitForResponse(r=>r.url().includes('/api/costs?')&&r.status()===200),page.getByRole('button',{name:'查看统计',exact:true}).click()]);
  await expect(page.locator('#count')).toHaveText('2026-11-01 至 2026-11-02');expect(queries.at(-1).get('from')).toBe('2026-11-01');expect(queries.at(-1).get('to')).toBe('2026-11-02');expect(queries.at(-1).get('repository_id')).toBe('202');
 }finally{await h.stop();}
});

test('an authorized project outside the first management directory page opens by target',async({page})=>{
 test.setTimeout(60000);const {h,admin,password,a}=await fixture();try{
  const now=new Date().toISOString();
  const projects=Array.from({length:100},(_,i)=>[String(1000+i),`fixture/project-${1000+i}`,'10',a.id]);
  await seed(h.store, 'INSERT INTO repositories VALUES '+projects.map(()=>'(?,?,?,?)').join(','),...projects.flat());
  await seed(h.store, `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
    VALUES ${projects.map(()=>'(?,?,?,?,?,0,1,?)').join(',')} ON CONFLICT DO NOTHING`,
    ...projects.flatMap(([id,name,owner,account])=>[account,id,name,owner,'fixture',now]));
  await seed(h.store, "INSERT INTO policies(repository_id,enabled,review_enabled,development_enabled,capability_ceiling) SELECT id,1,0,0,'comment' FROM repositories WHERE length(id)=4 AND id BETWEEN '1000' AND '1099'");
  const first=(await admin('/api/management/query','POST',{operation:'list_projects',target:{},arguments:{limit:100}})).value;
  const target=['101','202',...Array.from({length:100},(_,i)=>String(i+1000))].find(id=>!first.projects.some(p=>p.id===id));expect(first.projects).toHaveLength(100);expect(target).toBeTruthy();
  const seen=[];page.on('request',r=>{if(r.url().endsWith('/api/management/query')&&r.postDataJSON()?.operation==='list_projects')seen.push(r.postDataJSON().target);});
  await login(page,h,password,'#/projects/'+target+'/management');await expect(page.locator('.management-scope-name')).toHaveAttribute('data-scope','project:'+target);await expect(page.getByRole('button',{name:'发送',exact:true})).toBeEnabled();expect(seen).toContainEqual({project_id:target});await switchConsoleProject(page,'101');await expect(page.locator('.management-scope-name')).toHaveAttribute('data-scope','project:101');await switchConsoleProject(page,target);await expect(page.locator('.management-scope-name')).toHaveAttribute('data-scope','project:'+target);await expect(page.getByRole('heading',{name:'无法打开管理助手',exact:true})).toHaveCount(0);
 }finally{await h.stop();}
});

for(const member of [false,true]) test(`neutral-page refresh keeps the stored scope while root login opens the workbench (${member?'project admin':'super admin'})`,async({page})=>{
 const {h,admin,password}=await fixture();const user=member?'memory-member':'administrator',secret=member?testPassword():password;
 try{
  if(member)await admin('/api/users','POST',{username:user,password:secret,repository_ids:['101']});
  await login(page,h,secret,'#/projects/101/tasks',user);await expect(page.locator('.work-page')).toBeVisible();await expect(page.locator('#console-project')).toHaveAttribute('data-project-id','101');
  const key=await page.evaluate(()=> 'console-last-scope:'+me.id);expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe('101');
  await page.goto(h.admin+'/#/identity');await expect(page.getByRole('heading',{name:'身份与权限',exact:true})).toBeVisible();await page.reload();await expect(page.getByRole('heading',{name:'身份与权限',exact:true})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe('101');
  await page.locator('#logout').click();await expect(page.locator('#access')).toBeVisible();await login(page,h,secret,'',user);await expect(page).toHaveURL(/#\/workbench$/);await expect(page.locator('#console-project')).toHaveAttribute('data-project-id','');expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe('all');
 }finally{await h.stop();}
});

test.describe('control-plane', () => {
  test('管理员完成初始化、登记账号，项目管理员只看到自己的仓库', async ({ page, browser }) => {
    const h = await harness();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const password = testPassword(), admin = h.client();
    try {
      await page.goto(h.admin);
      await expect(page.getByRole('heading', { name: '创建第一名管理员' })).toBeVisible();
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '初始化并登录' }).click();
      await page.getByRole('link', { name: '项目', exact: true }).click();
      await expect(page.getByRole('heading', { name: '项目' })).toBeVisible();
      // Repositories come only from installation sync; there is no manual registration form.
      await expect(page.getByRole('button', { name: '新增', exact: true })).toHaveCount(0); await expect(page.getByRole('button', { name: '手动登记仓库' })).toHaveCount(0);
      await admin('/api/auth/login', 'POST', { username: 'administrator', password });
      // Accounts live in System Settings -> GitHub 接入.
      await page.getByRole('link', { name: '系统设置', exact: true }).click(); await page.locator('.project-nav').getByRole('link', { name: 'GitHub 接入', exact: true }).click();
      await expect(page).toHaveURL(/#\/settings\/github$/); await page.getByRole('button', { name: '新增账号', exact: true }).click();
      const secret = randomBytes(24).toString('hex');
      await page.getByLabel('账号名称', { exact: true }).fill('Browser account');
      await page.getByLabel('机器人 Token（仅机器人账号）', { exact: true }).fill(testPassword());
      await page.getByLabel('Webhook 签名凭据', { exact: true }).fill(secret);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.locator('#settings-panel').getByText('Browser account', { exact: true })).toBeVisible();
      const a = (await admin('/api/accounts')).value.accounts[0];
      await repository(admin, a.id, '101'); await repository(admin, a.id, '202');
      const memberPassword = testPassword();
      await admin('/api/users', 'POST', { username: 'project-admin', password: memberPassword, repository_ids: ['101'] });
      await page.getByRole('link', { name: '项目', exact: true }).click();
      await expect(page.locator('#rows')).toContainText('fixture/project-101');
      await expect(page.locator('#rows')).toContainText('fixture/project-202');
      await page.setViewportSize({ width: 1365, height: 900 });
      await page.getByRole('button', { name: '退出登录', exact: true }).click();
      await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible();
      await page.getByLabel('用户名', { exact: true }).fill('project-admin'); await page.getByLabel('密码', { exact: true }).fill(memberPassword);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      // The default home is the global workbench; projects stay reachable from the nav.
      await expect(page).toHaveURL(/#\/workbench$/);
      await page.getByRole('link', { name: '项目', exact: true }).click();
      await expect(page).toHaveURL(/#\/projects$/);
      // Each project row opens its settings page through the "设置" action.
      await page.locator('#rows .row').filter({ hasText: 'fixture/project-101' }).getByRole('button', { name: '设置', exact: true }).click();
      await expect(page).toHaveURL(/#\/projects\/101\/basic$/); await expect(page.getByRole('link', { name: '基本与自动化', exact: true })).toBeVisible();
      await switchConsoleProject(page, '');
      await expect(page.locator('#rows')).toContainText('fixture/project-101');
      await expect(page.locator('#rows')).not.toContainText('fixture/project-202');
      await expect(page.getByRole('link', { name: '系统设置', exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: '系统初始化', exact: true })).toBeHidden();
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const context = await browser.newContext(), fresh = await context.newPage(); await fresh.goto(h.admin);
      await expect(fresh.getByRole('heading', { name: '登录', exact: true })).toBeVisible(); await context.close();
      expect(errors).toEqual([]);
    } finally { await h.stop(); const { rmSync } = await import('node:fs'); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
