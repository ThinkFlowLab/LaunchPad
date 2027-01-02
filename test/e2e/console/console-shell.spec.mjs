import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { DispatchBacklogMonitor } from '../../../dist/dispatch/backlog.js';
import { segments, choose } from '../helpers/segments.mjs';

import { seed } from '../../fixtures/store.mjs';
async function login(page,h,password,username='administrator',hash='#/projects') {
  await page.goto(h.admin+'/'+hash);
  await page.getByLabel('用户名',{exact:true}).fill(username);await page.getByLabel('密码',{exact:true}).fill(password);
  await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('#workspace')).toBeVisible();
}

test('shared desktop rail and mobile navigation expose real destinations across breakpoints',async({page})=>{
  const h=await harness(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  try {
    const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
    await login(page,h,password);
    for(const width of [320,390,768,1024,1440,1920]) {
      await page.setViewportSize({width,height:900});await page.goto(h.admin+'/#/projects');
      await expect(page.locator('.project-list-row')).toHaveCount(1);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      if(width>=768) {
        await expect(page.locator('#console-sidebar')).toBeVisible();
        await expect(page.locator('body > header')).toBeHidden();
        await expect(page.locator('#console-sidebar #locale-switch')).toBeVisible();
        await expect(page.locator('#console-sidebar #identity')).toBeVisible();
        await expect(page.locator('#console-sidebar').getByRole('link',{name:'更多功能',exact:true})).toHaveCount(0);
        const footer=await page.locator('.console-sidebar-meta').boundingBox();
        expect(footer.y+footer.height).toBeLessThanOrEqual(900);
        expect(footer.y+footer.height).toBeGreaterThan(870);
      } else {
        await expect(page.locator('#console-sidebar')).toBeHidden();
        await expect(page.locator('body > header')).toBeVisible();
      }
      if(width<768){
        await expect(page.locator('#console-mobile-nav')).toBeVisible();
        // #1369, #408: no 更多 or 效率 on the phone either; the bar carries the sidebar's three all-projects pages.
        await expect(page.locator('#console-mobile-nav a')).toHaveText(['待处理', '项目', '任务', '助手']);
        await expect(page.locator('#console-mobile-nav a svg.console-icon')).toHaveCount(4);
        const boxes=await page.locator('#console-mobile-nav a').evaluateAll(nodes=>nodes.map(n=>({width:n.getBoundingClientRect().width,height:n.getBoundingClientRect().height})));
        expect(boxes.every(b=>b.width>=44&&b.height>=44)).toBe(true);
      }
    }
    await page.setViewportSize({width:1440,height:1000});await page.goto(h.admin+'/#/projects/101/roles');
    for(const name of ['任务','AI 团队','自动化','知识库','用量','助手','Agent API 与 Skill','个人设置','系统设置']) await expect(page.locator('#console-sidebar').getByRole('link',{name,exact:true})).toBeVisible();
    await expect(page.locator('#tabs').getByRole('button',{name:'仓库事件',exact:true})).toHaveCount(0);
    // Role configuration belongs to AI 团队 rather than 项目设置类别.
    await expect(page.locator('#console-sidebar [aria-current=page]')).toHaveText('AI 团队');
    await expect(page.getByRole('navigation', { name: '项目设置类别' })).toHaveCount(0);
    await expect(page.getByTestId('roles-tab-pool')).toHaveAttribute('href', '#/projects/101/ai/roles');
    await expect(page.getByTestId('roles-tab-team')).toHaveAttribute('aria-current', 'page');
    await page.locator('#console-sidebar').getByRole('link', { name: '项目设置', exact: true }).click();
    // Settings categories stay separate from the scope work navigation.
    const projectNav = page.getByRole('navigation', { name: '项目设置类别' });
    await expect(projectNav.locator('[aria-current=page]')).toHaveText('基本与自动化');
    await expect(projectNav.getByRole('link',{name:'角色与工作流',exact:true})).toHaveCount(0);
    await expect(projectNav.getByRole('link',{name:'知识库',exact:true})).toHaveCount(0);
    await projectNav.getByRole('link',{name:'模型',exact:true}).click();
    await expect(page).toHaveURL(/#\/projects\/101\/model$/);await page.reload();
    await expect(projectNav.locator('[aria-current=page]')).toHaveText('模型');
    await page.setViewportSize({width:390,height:844});
    await page.getByLabel('当前页面',{exact:true}).selectOption('#/projects/101/knowledge');
    await expect(page).toHaveURL(/#\/projects\/101\/knowledge$/);
    // #1369: the 当前页面 picker carries every page of the project, and the account menu both settings entries.
    const picker=page.getByLabel('当前页面',{exact:true});
    for(const key of ['release','automation','costs','basic','members','audit']) await expect(picker.locator(`option[value="#/projects/101/${key}"]`)).toHaveCount(1);
    await page.locator('#console-account').click();
    await expect(page.locator('#console-account-menu .console-link:visible')).toHaveText(['个人画像','Agent API 与 Skill','个人设置','系统设置', '用量', '飞书会话']);
    await page.locator('#console-account-menu').getByRole('link',{name:'系统设置',exact:true}).click();
    await expect(page).toHaveURL(/#\/settings\/access$/);await expect(page.locator('#console-account-menu')).toBeHidden();
    await expect(picker.locator('option[value="#/settings/access"]')).toHaveCount(1);
    await expect(picker.locator('option[value="#/settings/onboarding"]')).toHaveCount(0);
    const redundantBar=page.locator('.list-panel > .heading.toolbar');
    for(const width of [390,1440]) {
      await page.setViewportSize({width,height:width===390?844:900});
      await expect(redundantBar).toBeHidden();
      await expect(page.locator('#console-platform-header #page-title')).toBeVisible();
      await expect(page.locator('#console-platform-header #refresh')).toBeVisible();
      await expect(page.locator('h1:visible')).toHaveCount(1);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    }
    await page.locator('#console-platform-header #refresh').focus();await page.evaluate(()=>syncConsoleShell());
    await expect(page.locator('#console-platform-header #refresh')).toBeFocused();
    const refreshed=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/onboarding'&&response.request().method()==='GET');
    await page.locator('#console-platform-header #refresh').click();await refreshed;
    // A short desktop keeps settings visible while a long category list scrolls above them.
    await page.setViewportSize({width:1440,height:360});await page.goto(h.admin+'/#/settings/users');
    await expect(page.locator('#settings-panel')).toContainText('administrator');
    const primary=page.locator('.console-primary-nav'), settings=page.locator('.console-settings-nav'), meta=page.locator('.console-sidebar-meta');
    expect(await primary.evaluate(node=>node.scrollHeight>node.clientHeight)).toBe(true);
    await primary.evaluate(node=>node.scrollTop=node.scrollHeight);
    await page.setViewportSize({width:1440,height:500});
    const mainBox=await primary.boundingBox(), settingsBox=await settings.boundingBox(), metaBox=await meta.boundingBox();
    expect(mainBox.y+mainBox.height).toBeLessThanOrEqual(settingsBox.y);
    expect(settingsBox.y+settingsBox.height).toBeLessThanOrEqual(metaBox.y);
    expect(metaBox.y+metaBox.height).toBeLessThanOrEqual(500);
    const pinnedPrefs=settings.getByRole('link',{name:'个人设置',exact:true});
    await pinnedPrefs.click();
    await expect(page.getByRole('heading',{name:'身份与权限',exact:true})).toBeVisible();
    await expect(redundantBar).toBeVisible();
    await expect(redundantBar.locator('#page-title')).toBeVisible();
    await expect(redundantBar.locator('#refresh')).toBeVisible();
    await expect(page.locator('#console-platform-header')).toBeHidden();
    await expect(pinnedPrefs).toHaveAttribute('aria-current','page');
    await page.locator('#console-secondary-nav').getByRole('link',{name:'Agent API 与令牌',exact:true}).click();
    await expect(page).toHaveURL(/#\/identity\/agent-tokens$/);
    await expect(page.locator('h1:visible')).toHaveCount(1);
    await expect(page.getByRole('heading',{name:'Agent API 与 Skill',exact:true})).toBeVisible();
    await expect(page.locator('#console-secondary-nav').getByRole('link',{name:'Agent API 与令牌',exact:true})).toHaveAttribute('aria-current','page');
    await expect(settings.getByRole('link',{name:'Agent API 与 Skill',exact:true})).toHaveAttribute('aria-current','page');
    await expect(pinnedPrefs).not.toHaveAttribute('aria-current','page');
    await expect(primary.locator('[aria-current=page]')).toHaveCount(0);
    await expect(page.getByTestId('agent-paste-prompt-card')).toBeVisible();
    await expect(page.getByTestId('agent-paste-prompt-text')).toContainText('/docs/agent-bootstrap.md');
    await page.setViewportSize({width:390,height:844});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.setViewportSize({width:1440,height:1000});
    expect(errors).toEqual([]);
  } finally {await h.stop();}
});

test('attention uses real tasks, does not count queued work, and handles failure, retry and details',async({page})=>{
  const h=await harness();
  try {
    const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
    for(const [id,status,text]of [['blocked','waiting_configuration','补齐模型配置'],['queued','queued','自动排队任务']])
      await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,phase) VALUES(?,?,?,?,?,?)',id,'101','review.issue',status,text,'model');
    await page.setViewportSize({width:390,height:844});await login(page,h,password,'administrator','#/inbox');
    await expect(page.locator('.inbox-row')).toHaveCount(1);await expect(page.locator('.inbox-row')).toContainText('补齐模型配置');
    await page.locator('.inbox-row').click();await page.getByRole('button',{name:'查看任务',exact:true}).click();await expect(page.locator('#task-view')).toBeVisible();
    await page.keyboard.press('Escape');await expect(page.locator('#task-view')).not.toBeVisible();
    await expect(page.getByRole('button',{name:'查看任务',exact:true})).toBeFocused();
    await page.route('**/api/board/delivery-progress*',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'fixture_unavailable'})}));
    await page.goto(h.admin+'/#/inbox');await page.reload();
    await expect(page.getByRole('heading',{name:'待处理事项读取失败'})).toBeVisible();
    // A failed read is no empty list.
    await expect(page.getByTestId('inbox')).not.toContainText('没有等你处理的事');
    await page.unroute('**/api/board/delivery-progress*');
    await page.getByRole('button',{name:'重新加载',exact:true}).click();await expect(page.locator('.inbox-row')).toHaveCount(1);
    await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id='blocked'");
    await page.reload();await expect(page.getByTestId('inbox')).toContainText('没有等你处理的事');
  }finally{await h.stop();}
});

test('permissions, in-flight navigation, keyboard and history keep their boundaries',async({page})=>{
  const h=await harness();
  try {
    const {admin}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');await repository(admin,a.id,'202');
    const password=testPassword();await admin('/api/users','POST',{username:'member-shell',password,repository_ids:['101']});
    // #1369, #50 S1: a saved #/more opens 待处理 instead of the retired 更多功能 page.
    await page.setViewportSize({width:390,height:844});await login(page,h,password,'member-shell','#/more');
    await expect(page).toHaveURL(/#\/inbox$/);await expect(page.getByRole('heading',{name:'待处理',exact:true})).toBeVisible();
    // The member still sees only their granted project on the explicit project list.
    await page.goto(h.admin+'/#/projects');await expect(page.locator('.project-list-row')).toHaveCount(1);
    await expect(page.getByRole('heading',{name:'系统设置',exact:true})).toHaveCount(0);
    await expect(page.getByRole('link',{name:'飞书接入',exact:false})).toHaveCount(0);
    await page.setViewportSize({width:1440,height:900});
    // Both roles share the same left-rail entries (Agent API 与 Skill, 个人设置, 系统设置); System Settings filters categories by capability.
    const prefs=page.locator('.console-settings-nav').getByRole('link',{name:'个人设置',exact:true});
    await expect(prefs).toBeVisible();
    await prefs.click();
    await expect(page.locator('#identity-panel')).toBeVisible();
    await expect(prefs).toHaveAttribute('aria-current','page');
    await expect(page.locator('.console-settings-nav').getByRole('link',{name:'系统设置',exact:true})).toBeVisible();
    await expect(page.locator('#tabs').getByRole('link',{name:'待处理',exact:true})).toBeVisible();
    await expect(page.locator('#tabs').getByRole('link',{name:'效率',exact:true})).toHaveCount(0);
    await expect(page.locator('#tabs').getByRole('button',{name:'仓库事件',exact:true})).toHaveCount(0);
    await page.setViewportSize({width:390,height:844});
    await expect(page.locator('#console-scope-projects [data-project-id="202"]')).toHaveCount(0);
    await page.goto(h.admin+'/#/settings/users');await expect(page.getByTestId('settings-forbidden')).toBeVisible();
    await page.goto(h.admin+'/#/projects/202/tasks');await expect(page.locator('.console-state')).toContainText('403');
    let release;const gate=new Promise(resolve=>{release=resolve;});
    await page.route('**/api/board/delivery-progress*',async route=>{await gate;await route.continue();});
    await page.goto(h.admin+'/#/inbox');await page.reload();await expect(page.getByRole('heading',{name:'正在读取待处理事项'})).toBeVisible();
    await page.locator('#console-mobile-nav').getByRole('link',{name:'项目',exact:true}).click();
    release();await expect(page.getByRole('heading',{name:'项目',exact:true})).toBeVisible();
    await expect(page.locator('.inbox-row')).toHaveCount(0);
    await page.emulateMedia({reducedMotion:'reduce'});await page.setViewportSize({width:320,height:500});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.keyboard.press('Tab');
    // The account menu holds 个人画像, Agent API 与 Skill, 个人设置, 系统设置, and 飞书会话 for every logged-in role.
    await page.locator('#console-account').click();await expect(page.locator('#console-account-menu .console-link:visible')).toHaveText(['个人画像','Agent API 与 Skill','个人设置','系统设置', '用量', '飞书会话']);
    await page.locator('#console-account-menu').getByRole('link',{name:'个人设置',exact:true}).click();await expect(page.locator('#identity-panel')).toBeVisible();
    await page.goBack();await expect(page.getByRole('heading',{name:'项目',exact:true})).toBeVisible();
    await page.locator('#console-account').click();await page.locator('#console-account-menu').getByRole('button',{name:'退出登录',exact:true}).click();await expect(page.locator('#console-mobile-nav')).toBeHidden();await expect(page.locator('#console-sidebar')).toBeHidden();
  }finally{await h.stop();}
});

test('a personal assignment moves from the console to the selected local client and back', async ({ page }) => {
  const h = await harness();
  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    const project = (await repository(admin, acc.id, '101')).id;
    const { token } = (await admin('/api/identity/tokens', 'POST', {
      name: 'Local client', scopes: ['tasks'], project_ids: [project],
    })).value;
    await login(page, h, password, 'administrator', '#/identity/agent-tokens');
    const card = page.getByTestId('personal-jobs');
    await card.getByLabel('目标项目').selectOption(project);
    await card.getByLabel('Issue 编号').fill('42');
    await card.getByLabel('任务说明与验收标准').fill('Check migration without publishing');
    await card.getByRole('button', { name: '派单', exact: true }).click();
    await expect(card.getByText('待接单 · Issue #42')).toBeVisible();
    await expect(card.getByText('复制接单指令')).toBeVisible();
    const tool = async (name, args = {}) => {
      const result = await fetch(h.admin + '/api/agent/v1/tools/' + name, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ project, ...args }),
      });
      expect(result.status).toBe(200);
      return (await result.json()).result;
    };
    const [job] = (await tool('personal_jobs_list')).jobs;
    const { job: claimed } = await tool('personal_job_update', { job_id: job.id, action: 'claim', expected_revision: job.revision });
    await tool('personal_job_update', { job_id: job.id, action: 'complete', expected_revision: claimed.revision,
      summary: 'Migration checked on a fresh instance', pr_number: 108 });
    await expect(card.getByText('Migration checked on a fresh instance')).toBeVisible({ timeout: 12000 });
    await expect(card.getByText(/Agent 报告 PR #108/)).toBeVisible();
    await expect(card.getByText('取消派单')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await h.stop(); }
});

test('personal agent tokens show repositories and scopes on creation and listing, and support editing permissions and renewal', async ({ page }) => {
  const h = await harness();
  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    const repoA = await repository(admin, acc.id, '101');
    const repoB = await repository(admin, acc.id, '102');

    await login(page, h, password, 'administrator', '#/identity/agent-tokens');
    const createForm = page.getByTestId('agent-token-create-form');
    await expect(createForm).toBeVisible();

    // Create form displays all 5 permissions and lists authorized repositories in default "all" mode.
    await expect(page.getByTestId('agent-token-create-scopes')).toContainText('只读与个人事件（read）');
    await expect(page.getByTestId('agent-token-create-projects')).toContainText(repoA.full_name);
    await expect(page.getByTestId('agent-token-create-projects')).toContainText(repoB.full_name);

    // Create a narrowed read-only token scoped to repoA only.
    await createForm.getByLabel('新建令牌名称（选填）').fill('Event Watcher');
    await choose(segments(createForm, '有效期'), '7');
    await page.getByTestId('agent-token-create-scopes').getByRole('button', { name: '仅只读（含事件订阅）' }).click();
    await choose(segments(page.getByTestId('agent-token-create-projects'), '仓库范围'), 'selected');
    await page.getByTestId('agent-token-create-projects').locator(`[data-project-option="${repoA.id}"] input`).check();
    await createForm.getByRole('button', { name: '新建令牌', exact: true }).click();

    const row = page.locator('.agent-token-row').first();
    await expect(row).toContainText('Event Watcher');
    await expect(row.getByTestId('agent-token-row-scopes')).toContainText('1 / 5 项');
    await expect(row.getByTestId('agent-token-row-scopes')).toContainText('只读与个人事件 (read)');
    await expect(row.getByTestId('agent-token-row-projects')).toContainText('仅指定（1 个）');
    await expect(row.getByTestId('agent-token-row-projects')).toContainText(repoA.full_name);
    await expect(row.getByTestId('agent-token-row-projects')).not.toContainText(repoB.full_name);
    await expect(row).toContainText('剩余约 7 天');

    // Edit token inline: add `tasks` scope, switch to all authorized repos, and extend by 30 days.
    await row.getByRole('button', { name: '修改权限 / 延期', exact: true }).click();
    const editForm = row.getByTestId('agent-token-edit-form');
    await expect(editForm).toBeVisible();
    const topBox = await row.locator('.agent-token-row-top').boundingBox();
    const editBox = await editForm.boundingBox();
    expect(editBox.y).toBeGreaterThanOrEqual(topBox.y + topBox.height - 1);
    expect(editBox.width).toBeGreaterThan(topBox.width * 0.85);
    await editForm.getByTestId('agent-token-edit-scopes').locator('[data-scope-option="tasks"] input').check();
    await choose(segments(editForm.getByTestId('agent-token-edit-projects'), '仓库范围'), 'all');
    await choose(segments(editForm, '有效期延期'), 'extend:30');
    await expect(editForm.getByTestId('agent-token-renewal-preview')).toContainText('延期后到期');
    await editForm.getByRole('button', { name: '保存修改', exact: true }).click();

    await expect(editForm).toHaveCount(0);
    await expect(row.getByTestId('agent-token-row-scopes')).toContainText('2 / 5 项');
    await expect(row.getByTestId('agent-token-row-scopes')).toContainText('任务与派单 (tasks)');
    await expect(row.getByTestId('agent-token-row-projects')).toContainText('全部已授权（2 个）');
    await expect(row.getByTestId('agent-token-row-projects')).toContainText(repoB.full_name);
    await expect(row).toContainText(/剩余约 3[67] 天/);
    await expect(page.getByTestId('agent-paste-prompt-text')).toContainText('授权范围：read, tasks；项目范围：全部已授权项目');

    // Mobile viewport has zero horizontal overflow with both token cards and inline editor open.
    await row.getByRole('button', { name: '修改权限 / 延期', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await h.stop(); }
});

test('super-admin sees global dispatch backlog banner across console routes until recovery; non-super-admin never sees it (#307)', async ({ page }) => {
  await page.clock.install();
  let monitor;
  const h = await harness(undefined, undefined, store => {
    monitor = new DispatchBacklogMonitor(store, { log: () => {} });
    return { dispatchBacklog: monitor };
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    const memberPassword = testPassword();
    await admin('/api/users', 'POST', { username: 'member-backlog', password: memberPassword, repository_ids: ['101'] });

    const agedAt = new Date(Date.now() - 16 * 60_000).toISOString();
    await h.store.pg.sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,summary,facts,options,thread_key,state,next_run_at,created_at)
      SELECT 'e2e-backlog-' || n, '101', 'e2e-backlog-' || n, 'issue.updated', 'github', 'backlog', '{}', '[]', '101:issue:' || n, 'pending', 0, ${agedAt}
      FROM generate_series(1, 5) n`;
    await monitor.check();

    // 1. Super admin sees the banner on 待处理, navigates via its link to #/settings/storage, and keeps layout clean on desktop & mobile.
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h, password, 'administrator', '#/inbox');
    const banner = page.getByTestId('dispatch-backlog-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('分派队列积压告警');
    await expect(banner).toContainText('5 条');
    await expect(banner).toContainText('fixture/project-101 5 条');
    await banner.getByTestId('dispatch-backlog-storage-link').click();
    await expect(page).toHaveURL(/#\/settings\/storage$/);
    await expect(banner).toBeVisible();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // 2. Once backlog recovers, the 60s lightweight poll hides the banner automatically without reload.
    await h.store.pg.sql`UPDATE dispatch_events SET state='decided', decided_at=${new Date().toISOString()} WHERE state='pending'`;
    await monitor.check();
    const pollResp = page.waitForResponse(r => new URL(r.url()).pathname === '/api/storage/dispatch-backlog' && r.status() === 200);
    await page.clock.runFor(61_000);
    await pollResp;
    await expect(banner).toBeHidden();

    // 3. Re-trigger backlog, sign out, and sign in as non-super-admin -> banner stays hidden and /api/storage/dispatch-backlog is never requested.
    await h.store.pg.sql`UPDATE dispatch_events SET state='pending', decided_at=NULL WHERE id LIKE 'e2e-backlog-%'`;
    await monitor.check();
    let memberBacklogRequests = 0;
    page.on('request', req => {
      if (new URL(req.url()).pathname === '/api/storage/dispatch-backlog') memberBacklogRequests++;
    });
    await page.locator('#logout').click();
    await expect(page.locator('#access')).toBeVisible();
    await login(page, h, memberPassword, 'member-backlog', '#/inbox');
    await expect(banner).toBeHidden();
    await page.clock.runFor(65_000);
    expect(memberBacklogRequests).toBe(0);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
