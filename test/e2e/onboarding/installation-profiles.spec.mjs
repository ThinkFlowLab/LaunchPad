import { test, expect } from '@playwright/test';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import { harness, setup, account } from '../../fixtures/helpers.mjs';
import { Onboarding } from '../../../dist/onboarding/service.js';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

// An installation profile has to answer three questions on its own: which registered account is the credential behind it,
// where the authorization comes from, and which permissions are missing. Unmatched evidence stays "unknown", not blank.
async function login(page, f, hash) {
  await page.goto(f.h.admin + hash);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(f.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('installation profiles name the account, the authorization source and the missing permissions', async ({ page }) => {
  const f = await identityFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    // The signed installation event is the authorization record behind the matched installation.
    // The event archive lives in PostgreSQL only.
    const sql = f.h.store.pg.sql, person = sql.json({ login: 'fixture', id: 10 });
    await sql`INSERT INTO installation_events (id, installation_ref, account_id, endpoint_id, delivery_id, event, action, signature_verified,
      received_at, payload_hash, payload, sender, requester, evidence_type, result, revision)
      VALUES ('ev-created', 'github.com/123/77', ${f.a.id}, ${f.a.endpoints[0].id}, 'd-1', 'installation', 'created', true, now(), 'hash-1', '{}',
        ${person}, ${person}, 'signed', 'accepted', 1)`;
    // An installation whose App is no longer registered: its profile must say the account is unknown, not guess one.
    await seed(f.h.store, `INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,
      target_login,repository_selection,status,completeness,revision,updated_at)
      VALUES('github.com/999/88','github.com','999','88','gone','1','Organization','orphan','selected','active','complete',1,?)`,
      new Date().toISOString());
    await login(page, f, '/#/settings/installations');
    const panel = page.locator('#settings-panel');
    await expect(page).toHaveURL(/#\/settings\/github$/);
    await expect(panel).toContainText('机器人与组织仓库');
    // Expand all levels (Bot -> Organization -> Repository + installation archive evidence).
    await panel.getByTestId('github-toggle-all').click();
    await expect(panel).toContainText('安装档案与授权证据');
    // The matched installation names the account that owns the credential, not just its App id.
    await expect(panel).toContainText('所属账号');
    await expect(panel).toContainText('Test account');
    // Authorization comes from the signed installation event.
    await expect(panel).toContainText('GitHub App 安装事件（签名验证）');
    // The account drawer says where its credential comes from.
    await expect(panel).toContainText('GitHub App 安装');
    await expect(panel).toContainText('凭据来源');
    // The orphan keeps its evidence: no account, authorization unknown, permissions unknown.
    await expect(panel).toContainText('未匹配到已登记账号');
    await expect(panel).toContainText('授权来源未知');
    await expect(panel).toContainText('未同步到权限');

    // Legacy #/settings/accounts redirects cleanly to the same unified view.
    await page.goto(f.h.admin + '/#/settings/accounts');
    await expect(page).toHaveURL(/#\/settings\/github$/);
    await expect(panel).toContainText('Test account');

    // The detail page has to answer the three checks on its own, not only from the list it was opened from.
    await page.goto(f.h.admin + '/#/settings/installations/github.com/123/77');
    await expect(panel).toContainText('App 定义检查');
    await expect(panel).toContainText('App ID 123');
    // The App definition check is the same check the list runs: it asks GitHub and names what a gap would block.
    await expect(panel.getByRole('button', { name: '检查权限和事件订阅', exact: true })).toBeVisible();
    // Both tables carry their column names on every cell, because the narrow layout prints them with td::before.
    const repoRow = panel.locator('table').first().locator('tbody tr').first();
    await expect(repoRow.locator('td')).toHaveCount(3);
    await expect(repoRow.locator('td[data-label]')).toHaveCount(3);
    const eventRow = panel.locator('table').nth(1).locator('tbody tr').first();
    await expect(eventRow.locator('td')).toHaveCount(7);
    await expect(eventRow.locator('td[data-label]')).toHaveCount(7);
    await expect(eventRow.locator('td').nth(2)).toHaveAttribute('data-label', '动作');
    // On a phone the same page stays inside the viewport with the labels in place.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(repoRow.locator('td[data-label]').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test.describe('installation-target', () => {
  test('安装步骤支持组织与个人账号，区分新安装和设置，错误或输入变动后清除旧入口',async({page,context})=>{
    let onboarding,installed=false,hold=null,lookupStarted;
    const h=await harness(undefined,undefined,store=>({onboarding:onboarding=new Onboarding(store,{fetcher:async(raw)=>{
      const path=new URL(raw).pathname;
      if(/^\/users\/[^/]+$/.test(path)){lookupStarted?.();if(hold)await hold;const name=path.split('/').at(-1);return new Response(JSON.stringify({id:name==='personal'?20:10,login:name==='personal'?'personal':name==='automation'?'automation':'fixture-org',type:name==='personal'?'User':name==='automation'?'Bot':'Organization'}));}
      const personal=path==='/users/personal/installation';return new Response(JSON.stringify(installed?{id:personal?88:77,app_id:123,account:{id:personal?20:10}}:{}),{status:installed?200:404});
    }})})),{admin,password}=await setup(h),errors=[];page.on('pageerror',error=>errors.push(error.message));
    try{
      const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'}),a=await account(admin,{type:'github_app',app_id:'123',private_key:key,token:undefined});await onboarding.save('app',{account_id:a.id,app_id:'123',slug:'fixture-app',install_url:'https://github.com/apps/fixture-app/installations/new'});
      await page.goto(h.admin);await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();await page.getByRole('link',{name:'系统设置',exact:true}).click();await page.getByTestId('settings-rerun-onboarding').click();await page.getByRole('button',{name:'4. 安装',exact:true}).click();
      const target=page.getByLabel('安装账号',{exact:true}),resolve=page.getByRole('button',{name:'解析账号',exact:true}),result=page.locator('.installation-target-result');
      await target.fill('https://github.com/fixture-org/private-repo/pull/7');await resolve.click();const install=page.getByRole('link',{name:'前往 fixture-org 安装',exact:true});await expect(install).toHaveAttribute('href',/^https:\/\/github\.com\/apps\/fixture-app\/installations\/new\/permissions\?suggested_target_id=10&state=[a-f0-9]{48}$/);await expect(result).toContainText('fixture-org');
      await context.route('https://github.com/**',route=>route.fulfill({contentType:'text/html',body:'<h1>GitHub installation confirmation</h1>'}));const opened=context.waitForEvent('page');await install.click();const popup=await opened;await popup.waitForLoadState('domcontentloaded');expect(new URL(popup.url()).searchParams.get('suggested_target_id')).toBe('10');await popup.close();
      await page.setViewportSize({width:1440,height:1000});await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await target.fill('https://github.com/personal/repo/issues/1');await expect(install).toHaveCount(0);await resolve.click();const personalInstall=page.getByRole('link',{name:'前往 personal 安装',exact:true});await expect(personalInstall).toHaveAttribute('href',/^https:\/\/github\.com\/apps\/fixture-app\/installations\/new\/permissions\?suggested_target_id=20&state=[a-f0-9]{48}$/);await expect(result).toContainText('个人账号');
      await page.setViewportSize({width:1440,height:1000});await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      const personalOpened=context.waitForEvent('page');await personalInstall.click();const personalPopup=await personalOpened;await personalPopup.waitForLoadState('domcontentloaded');expect(new URL(personalPopup.url()).searchParams.get('suggested_target_id')).toBe('20');await personalPopup.close();
      installed=true;await resolve.click();await expect(page.getByRole('link',{name:'打开 personal 安装设置',exact:true})).toHaveAttribute('href','https://github.com/settings/installations/88');
      await target.fill('automation');await resolve.click();await expect(page.locator('#onboarding-panel [role=alert]')).toContainText('仅支持 GitHub 组织或个人账号');await expect(page.getByRole('link',{name:'打开 personal 安装设置',exact:true})).toHaveCount(0);
      let release;hold=new Promise(done=>release=done);const started=new Promise(done=>lookupStarted=done);await target.fill('fixture-org');await resolve.click();await started;await expect(resolve).toBeDisabled();await expect(result).toContainText('正在向 GitHub 核对');await target.fill('personal');release();await expect(resolve).toBeEnabled();await expect(install).toHaveCount(0);hold=null;
      installed=true;await target.fill('git@github.com:fixture-org/repo.git');await resolve.click();await expect(page.getByRole('link',{name:'打开 fixture-org 安装设置',exact:true})).toHaveAttribute('href','https://github.com/organizations/fixture-org/settings/installations/77');
      expect(copyGet(h.store, 'SELECT count(*) n FROM repositories').n).toBe(0);expect(errors).toEqual([]);
    }finally{await h.stop();rmSync(h.directory,{recursive:true,force:true});}
  });
});
