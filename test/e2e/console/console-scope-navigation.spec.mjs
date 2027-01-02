import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { consoleNavigate, selectLocale } from '../helpers/console-navigation.mjs';
import { rmSync } from 'node:fs';

import { seed } from '../../fixtures/store.mjs';
const out='.tmp/project-navigation', work=[['overview','项目总览'],['inbox','待处理'],['management','管理助手'],['board-editor','公开看板'],['release','发版本'],['knowledge','项目知识'],['activity','运行状态']];
async function login(page,h,user,password,hash='#/projects') {
  await page.goto(h.admin+'/'+hash);await page.getByLabel('用户名',{exact:true}).fill(user);await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('#rows .row')).toHaveCount(1);
}
async function hit(locator) {await expect(locator).toBeInViewport({ratio:1});expect(await locator.evaluate(n=>{const r=n.getBoundingClientRect();return r.height>=44&&r.width>=44&&n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})).toBe(true);}
for(const role of ['super','member']) test(`${role}: sidebar, phone destinations and settings follow the address scope`,async({page})=>{
  test.setTimeout(90000);const h=await harness(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  try {
    const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');const memberPassword=testPassword();await admin('/api/users','POST',{username:'navigation-member',password:memberPassword,repository_ids:['101']});
    await login(page,h,role==='super'?'administrator':'navigation-member',role==='super'?password:memberPassword);
    // #1369, #408: both roles see the same three top-level entries; the pinned 全局设置 below is the only difference.
    const all=[['workbench','工作台'],['projects','项目'],['management','助手']];
    const project=[work[0],['ai/decisions','待我决定'],['ai/running','正在处理'],['ai/history','历史记录'],['ai/roles','角色池'],work[2],work[3],work[4],work[5],['costs','用量与成本'],['basic','项目设置']];
    for(const scope of ['all','101']) {
      if(scope==='101'){await switchConsoleProject(page,'101');await expect(page.locator('.workspace-overview')).toBeVisible();}
      const entries=scope==='all'?all:project;
      for(const width of [1440,1024,768]) {
        await page.setViewportSize({width,height:1000});
        await expect(page.locator('.console-primary-nav a')).toHaveText([...entries.map(([,name])=>name),'飞书会话']);
        if(scope==='101') await expect(page.locator('#console-sidebar .ai-toggle')).toHaveText('AI 团队');
        expect(await page.locator('.console-primary-nav a').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('href')))).toEqual([...entries.map(([key])=>scope==='all'?'#/'+key:'#/projects/101/'+key),'#/conversations']);
        // High-frequency shortcut Agent API 与 Skill stays permanently pinned above 个人设置 and 系统设置 in every scope.
        await expect(page.locator('.console-settings-nav a')).toHaveText(['Agent API 与 Skill','个人设置','系统设置']);
        await expect(page.locator('#console-sidebar [data-console-nav=agent-tokens]')).toHaveCount(1);
        await expect(page.locator('#console-sidebar [data-console-nav=preferences]')).toHaveCount(1);
        await expect(page.locator('#tabs [aria-current=page]')).toHaveText(scope==='all'?'项目':'项目总览');
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      }
      for(const width of [390,320]) {
        await page.setViewportSize({width,height:844});const bar=page.locator('#console-mobile-nav');
        // #408: the bar carries three top-level destinations for every scope.
        await expect(bar.locator('a')).toHaveText(['工作台','项目','助手']);for(const a of await bar.locator('a').all())await hit(a);
        const workbench=bar.getByRole('link',{name:'工作台',exact:true});await expect(workbench).toHaveAttribute('href','#/workbench');
        await Promise.all([page.waitForResponse(r=>r.url().includes('/api/pr-metrics/cross-repo-snapshot')&&r.status()===200),workbench.click()]);
        await expect(page.getByTestId('workbench-home')).toBeVisible();await expect(workbench).toHaveAttribute('aria-current','page');
        const picker=page.getByLabel('当前页面',{exact:true});
        if(scope==='101') {
          await page.goto(h.admin+'/#/projects/101/costs');
          await hit(picker);await expect(picker).toHaveValue('#/projects/101/costs');
          await expect(picker.locator('optgroup[label="项目工作"] option')).toHaveText([work[0][1], work[1][1], '角色池', ...work.slice(2).map(([,name])=>name), '用量与成本']);
          await expect(picker.locator('optgroup[label="设置"] option')).toHaveText(['基本与自动化','自动化规则','模型','运行环境','定时与通知','成员与权限','接入与对外','审批策略']);
          await expect(picker.locator('optgroup[label="超管管控"]')).toHaveCount(0);
          await picker.selectOption('#/projects/101/basic');await expect(page.getByRole('button',{name:'刷新项目设置',exact:true})).toBeVisible();
          await hit(picker);await picker.selectOption('#/projects/101/inbox');await expect(page.locator('.console-inbox')).toBeVisible();
          await hit(picker);await expect(picker).toHaveValue('#/projects/101/inbox');
        }else await expect(picker).toBeHidden();
        await bar.getByRole('link',{name:'项目',exact:true}).click();await expect(page).toHaveURL(scope==='all'?/#\/projects$/:/#\/projects\/101\/overview$/);await expect(scope==='all'?page.locator('#rows .row'):page.locator('.workspace-overview')).toBeVisible();
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      }
    }
    await page.setViewportSize({width:1440,height:1000});await page.locator('#tabs').getByRole('link',{name:'待我决定',exact:true}).click();
    await page.getByRole('link',{name:'项目全部待办',exact:true}).click();await expect(page).toHaveURL(/#\/projects\/101\/inbox$/);await expect(page.locator('.console-inbox')).toBeVisible();
    await page.locator('#tabs').getByRole('link',{name:'项目设置',exact:true}).click();await expect(page.getByRole('button',{name:'刷新项目设置',exact:true})).toBeVisible();
    await page.locator('#console-secondary-nav').getByRole('link',{name:'模型',exact:true}).click();await expect(page.locator('#tabs [aria-current=page]')).toHaveText('项目设置');
    await page.setViewportSize({width:1440,height:600});const primary=page.locator('.console-primary-nav'),pinned=page.locator('.console-settings-nav'),pinnedAgent=pinned.getByRole('link',{name:'Agent API 与 Skill',exact:true}),pinnedPrefs=pinned.getByRole('link',{name:'个人设置',exact:true});
    expect(await primary.evaluate(n=>n.scrollHeight>n.clientHeight)).toBe(true);
    await primary.evaluate(n=>n.scrollTop=n.scrollHeight);
    await hit(pinnedAgent);await hit(pinnedPrefs);await hit(pinned.getByRole('link',{name:'系统设置',exact:true}));
    await expect(pinnedAgent).toBeInViewport({ratio:1});await expect(pinnedPrefs).toBeInViewport({ratio:1});
    // Clicking the permanently pinned Agent API 与 Skill from single-project scope highlights agent-tokens exclusively without clashing with 个人设置.
    await pinnedAgent.click();
    await expect(page).toHaveURL(/#\/identity\/agent-tokens$/);
    await expect(page.getByRole('heading',{name:'Agent API 与 Skill',exact:true})).toBeVisible();
    await expect(page.locator('#console-project')).toHaveAttribute('data-project-id','101');
    await expect(pinnedAgent).toHaveAttribute('aria-current','page');
    await expect(pinnedPrefs).not.toHaveAttribute('aria-current','page');
    await expect(page.locator('#console-sidebar [aria-current=page]')).toHaveCount(1);
    await expect(page.locator('.console-primary-nav a')).toHaveText([...project.map(([,name])=>name),'飞书会话']);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await page.setViewportSize({width:390,height:844});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await page.setViewportSize({width:1440,height:600});
    if(role==='super') {await pinnedPrefs.click();await expect(page.getByRole('heading',{name:'身份与权限',exact:true})).toBeVisible();await expect(pinnedPrefs).toHaveAttribute('aria-current','page');await expect(pinnedAgent).not.toHaveAttribute('aria-current','page');await expect(page.locator('.console-primary-nav a')).toHaveText([...project.map(([,name])=>name),'飞书会话']);}
    await page.locator('#tabs').getByRole('link',{name:'项目总览',exact:true}).click();await expect(page).toHaveURL(/#\/projects\/101\/overview$/);
    for(const width of [1440,390]) {
      await page.setViewportSize({width,height:width===1440?1000:844});
      for(const [key,caption] of [['board-editor','公开看板'],['release','发版本'],['knowledge','项目知识'],['activity','运行状态']]) {
        if(width>=768 && key==='activity') {
          await page.locator('#tabs').getByRole('link',{name:'项目设置',exact:true}).click();
          await page.locator('#project-page a[href="#/projects/101/activity"]').first().click();
        } else if(width>=768)await page.locator('#tabs').getByRole('link',{name:caption,exact:true}).click();
        else await page.getByLabel('当前页面',{exact:true}).selectOption('#/projects/101/'+key);
        if(key==='board-editor') {
          await expect(page.getByTestId('board-editor-page')).toBeVisible();
          await expect(page.getByTestId('board-editor-board-status')).toBeVisible();
          await expect(page.getByTestId('board-editor-settings-link')).toHaveAttribute('href','#/projects/101/integrations?tab=board');
          if(width>=768) {
            await expect(page.locator('#tabs [aria-current=page]')).toHaveText('公开看板');
            await expect(page.locator('#tabs [data-console-nav="board-editor"] svg.console-icon-board')).toBeVisible();
          } else {
            await expect(page.getByLabel('当前页面',{exact:true})).toHaveValue('#/projects/101/board-editor');
          }
          expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
        } else {
          await expect(page.locator('#project-page .project-head h1')).toHaveText(caption);
          await expect(page.locator('#project-page .project-content > .console-state-loading')).toHaveCount(0);
        }
      }
    }
    await page.setViewportSize({width:1440,height:1000});
    await selectLocale(page, 'English');
    await expect(page.locator('#console-sidebar .ai-toggle')).toHaveText('AI team');
    await expect(page.locator('.console-primary-nav a')).toHaveText(['Project overview','My decisions','In progress','History','Bot roles','Management assistant','Public board','Releases','Project knowledge','Usage & costs','Project settings','Feishu conversations']);
    await expect(page.locator('.console-settings-nav')).toHaveAccessibleName('Settings and administration');await expect(page.locator('.console-settings-nav a')).toHaveText(['Agent API & Skill','Personal settings','System settings']);
    await selectLocale(page, '中文');
    await expect(page.locator('.console-primary-nav a').first()).toHaveText('项目总览');
    await expect(page.locator('.console-settings-nav')).toHaveAccessibleName('设置与管理');await expect(page.locator('.console-settings-nav a')).toHaveText(['Agent API 与 Skill','个人设置','系统设置']);
    expect(errors).toEqual([]);
  }finally{await h.stop();}
});

test('retired menu replaces its history entry and task detail resolves project links without an active item',async({page})=>{
 const h=await harness();try{const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');await login(page,h,'administrator',password);
 await page.evaluate(()=>{location.hash='#/projects/101/menu';});await expect(page).toHaveURL(/#\/projects\/101\/overview$/);await expect(page.locator('.workspace-overview')).toBeVisible();await expect(page.getByText('项目入口',{exact:false})).toHaveCount(0);await page.goBack();await expect(page).toHaveURL(/#\/projects$/);
 await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)','nav-task','101','review.issue','queued','Navigation detail');await page.goto(h.admin+'/#/tasks/nav-task');await expect(page.locator('#task-title')).toHaveText('Navigation detail');await expect(page.locator('.console-primary-nav a').first()).toHaveText('项目总览');await expect(page.locator('#tabs [aria-current=page]')).toHaveCount(0);
 }finally{await h.stop();}
});

test.describe('console-addresses', () => {
  test('每个页面都有地址，旧看板与任务地址原地重定向；全局设置按类别打开', async ({ page, browser }) => {
    const h = await harness(), errors = []; page.on('pageerror', e => errors.push(e.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
      for (let i = 1; i <= 4; i++) await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,phase,head_sha,attempt) VALUES(?,?,?,?,?,?,?,?,1)",
        't' + i, '101', 'review.issue', i === 1 ? 'running' : 'succeeded', 'Task ' + i, i, i === 1 ? 'model' : 'done', 'a'.repeat(40));
      await page.goto(h.admin); await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      // Navigation and reload must wait until the login response has installed the session cookie.
      await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
      // Accounts, users, review and development no longer have top-level tabs.
      for (const gone of ['机器人账号', '用户', '检视', '开发', '接入向导', '消息渠道']) await expect(page.locator('#tabs').getByRole('button', { name: gone, exact: true })).toHaveCount(0);
      const tab = name => ({ click: () => consoleNavigate(page, name) }), current = () => page.locator('#console-sidebar [aria-current=page]');
      for (const [name, address] of [['工作台', '#/workbench'], ['助手', '#/management'], ['项目', '#/projects']]) {
        await tab(name).click(); await expect(page).toHaveURL(h.admin + '/' + address);
        await page.reload(); await expect(current()).toHaveText(name);
      }
      // #408: retired #/efficiency bookmark redirects smoothly to #/workbench.
      await page.goto(h.admin + '/#/efficiency');
      await expect(page).toHaveURL(/#\/workbench$/);
      await expect(current()).toHaveText('工作台');
      // #1222: legacy board/review/development routes redirect cleanly to projects or project overview tasks.
      for (const address of ['#/board', '#/reviews', '#/developments']) {
        await page.goto(h.admin + '/' + address);
        await expect(page).toHaveURL(/#\/projects$/);
        await expect(current()).toHaveText('项目');
      }
      // Legacy #/projects/<id>/board redirects cleanly to 接入与对外 → 公开看板.
      await page.goto(h.admin + '/#/projects/101/board');
      await expect(page).toHaveURL(/#\/projects\/101\/integrations\?tab=board$/);
      await expect(current()).toHaveText('项目设置');
      await expect(page.locator('#console-secondary-nav .project-nav [aria-current=page]')).toHaveText('接入与对外');
      await expect(page.getByTestId('integrations-tab-board')).toHaveAttribute('aria-current', 'page');
      // #966: the old delivery-list address is unknown. It shows the existing not-found page and does not read deliveries.
      const eventsRequests = [];
      const noteEvents = request => { if (request.url().includes('/api/events')) eventsRequests.push(request.url()); };
      page.on('request', noteEvents);
      await page.goto(h.admin + '/#/events');
      const missing = page.locator('#console-page [data-page-not-found="console"]');
      await expect(missing).toBeVisible();
      await expect(missing.getByRole('heading', { name: '找不到这个页面', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '查看详情', exact: true })).toHaveCount(0);
      await expect(page.locator('[data-delivery-record]')).toHaveCount(0);
      expect(eventsRequests).toEqual([]);
      page.off('request', noteEvents);
      // System settings: 10 consolidated pages across 3 groups, each with its own address + in-page subtabs; a reload keeps it.
      await tab('系统设置').click(); await expect(page).toHaveURL(/#\/settings\/access$/);
      const nav = page.locator('#console-secondary-nav .project-nav'), cards = () => page.locator('#settings-panel .side-card > :is(h2,h3):visible').allInnerTexts();
      await expect(nav.getByRole('link')).toHaveText(['公网接入', 'GitHub 接入', '飞书接入', '共享模型', '平台助手与记忆', '工作电脑与工具', '计算节点与 SSH', '组织与用户', '监控与存储', '角色意见箱']);
      for (const [caption, key, tabTestId, expectedHash, shown] of [
        ['公网接入', 'access', null, '#/settings/access', ['公网 HTTPS 地址', '公开看板独立域名', '项目周报封存与切周时间', 'Cloudflare Tunnel', 'GitHub 登录（只读）']],
        ['GitHub 接入', 'github', null, '#/settings/github', ['机器人与组织仓库', '系统初始化使用的 GitHub App', 'GitHub 登录', '平台排队限流状态', 'GitHub 请求额度']],
        ['飞书接入', 'feishu', null, '#/settings/feishu', ['飞书应用连接']],
        ['共享模型', 'models', null, '#/settings/models', ['默认共享模型', '平台共享模型']],
        ['平台助手与记忆', 'assistant', 'settings-tab-assistant-memory', '#/settings/assistant?tab=memory', ['夜间自动记忆整理', '全平台最近整理记录']],
        ['工作电脑与工具', 'computers', null, '#/settings/computers', ['同时运行的任务', '项目工具卷默认配额', '默认资源', '当前运行版本']],
        ['计算节点与 SSH', 'nodes', null, '#/settings/nodes', ['计算节点总览', '接入远端 Linux Docker 节点', '已注册计算节点']],
        ['计算节点与 SSH', 'nodes', 'settings-tab-nodes-ssh', '#/settings/nodes?tab=ssh', ['全局 SSH 远程主机池', '反向中转节点管理']],
        ['监控与存储', 'storage', 'settings-tab-storage-health', '#/settings/storage?tab=health', ['运行时健康与内存水位', '运行阻塞与慢查询', '平台告警推送']],
        ['监控与存储', 'storage', 'settings-tab-storage-storage', '#/settings/storage?tab=storage', ['整机磁盘', 'Launchpad 用量', '项目空间占比', '空间回收', '磁盘扫描计划', '预编译镜像缓存']],
        ['角色意见箱', 'feedback', null, '#/settings/feedback', ['角色意见箱']],
        ['组织与用户', 'organizations', 'settings-tab-organizations-users', '#/settings/organizations?tab=users', ['用户']],
      ]) {
        await expect(nav.getByRole('link', { name: caption, exact: true })).toHaveAttribute('href', `#/settings/${key}`);
        await nav.getByRole('link', { name: caption, exact: true }).click();
        if (tabTestId) await page.getByTestId(tabTestId).click();
        await expect(page).toHaveURL(h.admin + '/' + expectedHash);
        await expect(nav.locator('[aria-current=page]')).toHaveText(caption);
        await expect.poll(cards).toEqual(shown);
      }
      // Controls of the projects list stay with it.
      await expect(page.locator('#hidden-filter-label')).toBeHidden(); await expect(page.locator('#sync')).toBeHidden();
      await page.reload(); await expect(nav.locator('[aria-current=page]')).toHaveText('组织与用户'); await expect(page.getByTestId('settings-tab-organizations-users')).toHaveAttribute('aria-current', 'page'); await expect(page.locator('#settings-panel')).toContainText('administrator');
      // The old addresses of the removed tabs & legacy settings categories redirect cleanly.
      await page.goto(h.admin + '/#/accounts'); await expect(page).toHaveURL(/#\/settings\/github$/); await expect(page.locator('#settings-panel')).toContainText('Test account');
      await page.goto(h.admin + '/#/settings/installations'); await expect(page).toHaveURL(/#\/settings\/github$/); await expect(page.locator('#settings-panel')).toContainText('机器人与组织仓库');
      await page.goto(h.admin + '/#/settings/work-computers'); await expect(page).toHaveURL(/#\/settings\/computers$/); await expect(page.locator('#settings-panel')).toContainText('同时运行的任务');
      // Retired #/external shows the not-found page without calling removed APIs.
      await page.goto(h.admin + '/#/external');
      await expect(page.locator('#console-page [data-page-not-found="console"]')).toBeVisible();
      // #736: a malformed percent-encoding is an unknown address like any other, not a URIError shown to the reader.
      await page.goto(h.admin + '/#/settings/computers/%E0%A4%A');
      await expect(page.locator('#console-page [data-page-not-found="console"]')).toBeVisible();
      await expect(page.locator('#settings-panel .side-card > :is(h2,h3)')).toHaveCount(0);
      await expect(page.locator('#message')).not.toContainText('URI malformed');
      // A settings detail id that cannot be decoded reads as "no id": that section still opens as a list.
      await page.goto(h.admin + '/#/settings/users/%E0%A4%A');
      await expect(page.locator('#settings-panel')).toContainText('administrator');
      await expect(page.locator('#console-page [data-page-not-found="console"]')).toHaveCount(0);
      await expect(page.locator('#message')).not.toContainText('URI malformed');
      // A project administrator shares unified System Settings filtered by capability; restricted categories show settings-forbidden without restricted API calls.
      const memberPassword = testPassword(); await admin('/api/users', 'POST', { username: 'member', password: memberPassword, role: 'project_admin', repository_ids: ['101'] });
      const context = await browser.newContext(), member = await context.newPage(); await member.goto(h.admin + '/#/settings/users');
      await member.getByLabel('用户名', { exact: true }).fill('member'); await member.getByLabel('密码', { exact: true }).fill(memberPassword); await member.getByRole('button', { name: '登录', exact: true }).click();
      await expect(member.getByTestId('settings-forbidden')).toBeVisible();
      await expect(member.locator('.project-nav')).toHaveAccessibleName('系统设置类别');
      await expect(member.locator('.project-nav').getByRole('link')).toHaveText(['飞书接入', '监控与存储']);
      await member.goto(h.admin + '/#/settings/access');
      await expect(member.getByTestId('settings-forbidden')).toBeVisible();
      await member.goto(h.admin + '/#/storage');
      await expect(member).toHaveURL(/#\/settings\/storage$/);
      await expect(member.locator('#settings-panel')).toBeVisible();
      await expect(member.locator('.project-nav').getByRole('link', { name: '监控与存储', exact: true })).toHaveAttribute('aria-current', 'page');
      // A project administrator sees its projects' trajectories and computers, nothing of the host (#671).
      await expect.poll(() => member.locator('#settings-panel .side-card > :is(h2,h3)').allInnerTexts()).toEqual(['存储', '按项目', '项目电脑']);
      await expect(member.locator('#settings-panel')).toContainText('fixture/project-101'); await context.close();
      await page.setViewportSize({ width: 390, height: 844 }); await page.goto(h.admin + '/#/settings/organizations?tab=users'); await expect(page.locator('#settings-panel')).toContainText('administrator');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
  });
});
