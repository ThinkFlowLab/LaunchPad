import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { nextFrames } from '../helpers/settle.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { seed as seedTable } from '../../fixtures/store.mjs';

async function fixture() {
  const manager={call:async(_method,path)=>({repository_id:path.split('/')[3],generation:1,state:'ready',desired:'ready',revision:1,computer:{}})};
  const h=await harness(undefined,manager),{admin,password}=await setup(h),a=await account(admin);
  await repository(admin,a.id,'101');await repository(admin,a.id,'202');
  const seed=async (id,status,repo='101')=>await seedTable(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',id,repo,'task.request',status,
    {active:'检查移动端导航与任务详情',publishing:'整理验证证据并准备回复',blocked:'补齐项目模型配置',failed:'检查验证失败的原因'}[id]||`项目工作 ${id}`,1,'2026-11-10T14:00:00Z','2026-11-10T14:00:00Z');
  await seed('active','running');await seed('publishing','result_ready');await seed('blocked','waiting_configuration');await seed('failed','failed');await seed('automatic','retry_wait');await seed('foreign-private','failed','202');
  const rows=Array.from({length:87},(_,i)=>{
    const id=i<12?'queued-'+String(i).padStart(2,'0'):'done-'+(i-12);
    return [id,'101','task.request',i<12?'queued':'succeeded',`项目工作 ${id}`,1,'2026-11-10T14:00:00Z','2026-11-10T14:00:00Z'];
  });
  await seedTable(h.store,'INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES '+
    rows.map(()=>'(?,?,?,?,?,?,?,?)').join(','),...rows.flat());
  return {h,admin,password,seed};
}
async function login(page,h,password,username='administrator',hash='#/projects/101/overview') {
  await page.goto(h.admin+'/'+hash);await page.getByLabel('用户名',{exact:true}).fill(username);await page.getByLabel('密码',{exact:true}).fill(password);
  await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('.workspace-overview')).toBeVisible();
}
const metric=(page,key)=>page.locator(`[data-task-group=${key}] strong`);

test('project defaults to collaboration workbench and switches cleanly to health, role and task views with real totals and pagination',async({page})=>{
  const {h,password,seed}=await fixture(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  try {
    await login(page,h,password);
    // Default project view is Collaboration Workbench
    await expect(page.locator('[data-workbench-view="workbench"]')).toHaveAttribute('aria-current','page');
    await expect(page.getByTestId('project-collaboration-workbench')).toBeVisible();
    await expect(page.locator('.workbench-top .workbench-tabs')).toBeVisible();
    await expect(page.locator('.project-head .workbench-tabs')).toHaveCount(0);

    // Switch to Project Checkup View (#1564)
    await page.locator('[data-workbench-view="health"]').click();
    await expect(page).toHaveURL(/overview\/health$/);
    await expect(page.locator('[data-workbench-view="health"]')).toHaveAttribute('aria-current','page');
    await expect(page.getByTestId('project-caretaking-overview')).toBeVisible();

    // Switch to AI 团队 -> 角色池 via footer quick link, verify split pool view, then open Task View
    await page.locator('.workbench-quick-links').getByRole('link',{name:'角色池 →',exact:true}).click();
    await expect(page).toHaveURL(/ai\/roles$/);
    await expect(page.locator('#console-sidebar [aria-current=page]')).toHaveText('角色池');
    await expect(page.locator('[data-role="manager"]')).toContainText('排队 12');
    await expect(page.getByTestId('ai-pool-view-board')).toHaveCount(0);

    // Switch to Task View via Role Pool summary bar link
    await page.locator('[data-workbench-view="tasks"]').click();
    await expect(page).toHaveURL(/overview\/tasks$/);
    await expect(metric(page,'all')).toHaveText('92');await expect(metric(page,'active')).toHaveText('2');
    await expect(metric(page,'queued')).toHaveText('12');await expect(metric(page,'attention')).toHaveText('2');
    await expect(metric(page,'completed')).toHaveText('75');
    await page.locator('[data-task-group=active]').click();
    await expect(page.locator('.workspace-task-rows [data-task-id]')).toHaveCount(2);
    await expect(page.locator('.workspace-health-status')).toContainText('不代表任务或 CI 成功');
    await page.locator('[data-task-group=queued]').click();await expect(page.locator('.workspace-task-rows [data-task-id]')).toHaveCount(10);
    const next=page.getByRole('navigation',{name:'总览任务分页'}).getByRole('link',{name:'下一页'});await next.focus();await seed('queued-fresh','queued');
    await expect(metric(page,'queued')).toHaveText('13',{timeout:10000});await expect(next).toBeFocused();
    await page.getByRole('navigation',{name:'总览任务分页'}).getByRole('link',{name:'下一页'}).click();
    await expect(page).toHaveURL(/overview\/queued\.10$/);await expect(page.locator('.workspace-task-rows [data-task-id]')).toHaveCount(3);
    await page.reload();await expect(page.locator('.workspace-task-status')).toContainText('显示 11–13 项');
    await page.locator('[data-task-group=attention]').click();await expect(page.locator('.workspace-task-rows')).toContainText('补齐任务所需的模型');
    expect(errors).toEqual([]);
  } finally {await h.stop();}
});

test('overview refresh preserves readings and focus, and labels stale or unavailable sources',async({page})=>{
  const {h,password,seed}=await fixture();
  try {
    await page.route('**/api/tasks?*',route=>route.fulfill({status:503,contentType:'application/json',body:'{"error":"tasks_unavailable"}'}));
    await login(page,h,password,'administrator','#/projects/101/overview/active');
    await expect(page.locator('.workspace-task-status')).toContainText('暂时无法判断');
    await expect(metric(page,'active')).toHaveText('—');await expect(page.locator('.workspace-health-status')).toContainText('记录读取于');
    await page.unroute('**/api/tasks?*');await page.getByRole('button',{name:'刷新总览'}).click();await expect(metric(page,'active')).toHaveText('2');
    const focus=page.locator('[data-task-id=active] button');await focus.focus();const y=await page.evaluate(()=>scrollY);
    await seed('queued-extra','queued');await expect(metric(page,'queued')).toHaveText('13',{timeout:10000});
    await expect(focus).toBeFocused();expect(await page.evaluate(()=>scrollY)).toBe(y);
    await seedTable(h.store, "UPDATE tasks SET summary='检查桌面端导航与任务详情' WHERE id='active'");
    await expect(page.locator('[data-task-id=active]')).toContainText('检查桌面端导航与任务详情',{timeout:10000});
    await expect(focus).toBeFocused();expect(await page.evaluate(()=>scrollY)).toBe(y);
    await page.route('**/api/tasks?*',route=>route.fulfill({status:503,contentType:'application/json',body:'{"error":"tasks_unavailable"}'}));
    await page.route('**/api/environments/101',route=>route.fulfill({status:503,contentType:'application/json',body:'{"error":"manager_unavailable"}'}));
    await page.getByRole('button',{name:'刷新总览'}).click();await expect(page.locator('.workspace-task-status')).toContainText('保留上次成功数据');
    await expect(page.locator('.workspace-health-status')).toContainText('可能已过期');await expect(metric(page,'active')).toHaveText('2');
    await page.unroute('**/api/tasks?*');await page.unroute('**/api/environments/101');await page.getByRole('button',{name:'刷新总览'}).click();
    await expect(page.locator('.workspace-task-status')).not.toContainText('可能已过期');
  }finally{await h.stop();}
});

test('overview deep links, live permissions and late responses retain scope across screen sizes',async({page})=>{
  const {h,admin}=await fixture(),password=testPassword();
  await admin('/api/users','POST',{username:'overview-member',password,repository_ids:['101']});
  try {
    await login(page,h,password,'overview-member','#/projects/101/overview/tasks');
    await expect(page.locator('.wb-drill-bar [data-workbench-view="tasks"]')).toContainText('92');
    for(const width of [320,390,768,1024,1440,1920]) {
      await page.setViewportSize({width,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    }
    await page.setViewportSize({width:390,height:844});
    await expect(page.locator('.workbench-top .workbench-tabs')).toBeVisible();
    await page.evaluate(()=>scrollTo(0,0));
    await page.setViewportSize({width:1440,height:900});
    await page.evaluate(()=>scrollTo(0,0));
    await page.setViewportSize({width:390,height:844});
    await page.locator('[data-task-group=attention]').click();
    await expect(page.locator('.workspace-task-rows [data-task-id]')).toHaveCount(2);await expect(page.locator('.workspace-task-rows')).not.toContainText('foreign-private');
    await page.locator('[data-task-id=blocked] button').click();await expect(page.locator('#task-view')).toBeVisible();await page.keyboard.press('Escape');
    await expect(page.locator('[data-task-id=blocked] button')).toBeFocused();
    let release;const gate=new Promise(resolve=>{release=resolve;});
    await page.route('**/api/tasks?*',async route=>{await gate;await route.continue();});
    await page.getByRole('button',{name:'刷新总览'}).click();await page.locator('#console-mobile-nav').getByRole('link',{name:'效率',exact:true}).click();release();
    await expect(page.getByTestId('efficiency-page')).toBeVisible();await expect(page.locator('.workspace-overview')).toHaveCount(0);
    await page.unroute('**/api/tasks?*');await page.goto(h.admin+'/#/projects/202/overview');await expect(page.locator('#project-page')).toContainText('403');
    await page.goto(h.admin+'/#/projects/101/overview/active');await expect(metric(page,'active')).toHaveText('2');
    const user=copyGet(h.store, "SELECT id FROM users WHERE username='overview-member'");await admin('/api/project-admin-assignments','PUT',{user_id:user.id,repository_ids:[]});
    await page.getByRole('button',{name:'刷新总览'}).click();await expect(page.locator('#project-page')).toContainText('项目访问已变化');
    await expect(page.locator('.workspace-task-rows')).toHaveCount(0);
  }finally{await h.stop();}
});

test.describe('project-header-actions', () => {
  test('overview owns the project heading and GitHub action; work and settings pages name their page',async({page})=>{
    const h=await harness();
    try {
      const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
      await page.goto(h.admin+'/#/projects/101/overview');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();
      for(const width of [1440,390]) {
        await page.setViewportSize({width,height:900});await page.goto(h.admin+'/#/projects/101/overview');
        await expect(page.locator('.workspace-overview')).toBeVisible();
        await expect(page.locator('.project-head h1')).toHaveText('fixture/project-101');
        await expect(page.locator('.project-head .status')).not.toHaveCount(0);
        await expect(page.locator('.project-head .title-group').getByRole('button', { name: '停用', exact: true })).toBeVisible();
        // #1: the action shares the status line; the header never grows a second row for it.
        const drift = await page.locator('.project-head .title-group').evaluate(group => {
          const marker = group.querySelector('.status').getBoundingClientRect(), action = group.querySelector('[data-project-lifecycle]').getBoundingClientRect();
          return Math.abs(marker.y + marker.height / 2 - action.y - action.height / 2);
        });
        expect(drift).toBeLessThanOrEqual(1);
        const offset = await page.locator('.project-head .title-group').evaluate(group => {
          const title = group.querySelector('h1').getBoundingClientRect(), marker = group.querySelector('.status').getBoundingClientRect();
          return Math.abs(title.y + title.height / 2 - marker.y - marker.height / 2);
        });
        expect(offset).toBeLessThanOrEqual(1);
        await expect(page.locator('.workbench-top .workbench-tabs')).toBeVisible();
        await expect(page.locator('#project-page > .project-head')).toBeVisible();
        if(width>=768) await expect(page.locator('#console-section-region')).toBeHidden();
        else {
          await expect(page.locator('#console-section-region')).toBeVisible();
          await expect(page.getByLabel('当前页面',{exact:true})).toBeVisible();
        }
        await expect(page.locator('.project-head .workbench-tabs')).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await expect(page.locator('.project-head').getByRole('link', { name: '在 GitHub 打开', exact: true })).toHaveText(['GitHub']);
        for(const [key,caption] of [['release','发版本'],['knowledge','项目知识'],['basic','基本与自动化']]) {
          if(width>=768) await page.locator('#tabs').getByRole('link',{name:key==='basic'?'项目设置':caption,exact:true}).click();
          else await page.getByLabel('当前页面',{exact:true}).selectOption('#/projects/101/'+key);
          await expect(page.locator('#project-page > .project-head h1')).toHaveText(caption);
          await expect(page.locator('#project-page > .project-head .project-head-scope')).toHaveText('fixture / project-101');
          await expect(page.locator('#project-page .project-content > .console-state-loading')).toHaveCount(0);
          await expect(page.locator('.project-head a')).toHaveCount(0);
          await expect(page.locator('.project-head .workbench-tabs')).toHaveCount(0);
        }
        await expect(page.locator('#main-content')).not.toContainText('← 全部项目');
        await expect(page.getByText('项目入口',{exact:false})).toHaveCount(0);
      }
    }finally{await h.stop();}
  });
});

test.describe('project-subpage-loading', () => {
  // #697: switching to another page of the same project shows that page's loading state at once, and the 当前页面 picker
  // follows the address. The previous page must not stay on screen under the new address while the project is re-read.
  const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };

  async function holdProject(page) {
    const waiting = [];
    let notifyIntercepted = null;
    const gate = {
      held: false,
      waitIntercepted: () => new Promise(resolve => { notifyIntercepted = resolve; }),
      release: () => { waiting.splice(0).forEach(resolve => resolve()); },
    };
    await page.route(/\/api\/repositories\/101$/, async route => {
      if (!gate.held) return route.continue();
      notifyIntercepted?.();
      notifyIntercepted = null;
      await new Promise(resolve => { waiting.push(resolve); });
      await route.continue();
    });
    return gate;
  }

  test('同一项目内切换子页面立即显示新页面的加载态，「当前页面」同步，同页刷新不闪', async ({ page }) => {
    test.setTimeout(120000);
    const h = await harness(undefined, manager), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      await h.projects.reconcile();
      const password = testPassword();
      expect((await admin('/api/users', 'POST', { username: 'member', password, role: 'project_admin', repository_ids: ['101'] })).status).toBe(201);
      await page.setViewportSize({ width: 390, height: 844 });
      const gate = await holdProject(page);
      await page.goto(h.admin + '/#/projects/101/members');
      await page.getByLabel('用户名', { exact: true }).fill('member');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const body = page.locator('#project-page');
      await expect(body.getByText('项目成员与授权来源', { exact: true })).toBeVisible();
      const picker = page.getByRole('combobox', { name: '当前页面', exact: true });
      await expect(picker).toHaveValue('#/projects/101/members');

      // 390: choose 发版本 from the picker while the project read is held.
      gate.held = true;
      await picker.selectOption('#/projects/101/release');
      await expect(page).toHaveURL(/#\/projects\/101\/release$/);
      const loading = body.getByTestId('console-state-loading');
      await expect(loading).toBeVisible();
      await expect(loading.getByRole('heading', { name: '正在打开「发版本」', exact: true })).toBeVisible();
      await expect(body.getByText('项目成员与授权来源', { exact: true })).toHaveCount(0);
      await expect(picker).toHaveValue('#/projects/101/release');
      await expect(body.getByRole('heading', { name: '发版本', level: 1, exact: true })).toBeVisible();
      gate.held = false; gate.release();
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      await expect(loading).toHaveCount(0);
      await expect(picker).toHaveValue('#/projects/101/release');

      // Going back to the page already rendered while another page's read is out names that page again at once.
      gate.held = true;
      await picker.selectOption('#/projects/101/model');
      await expect(loading.getByRole('heading', { name: '正在打开「模型」', exact: true })).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(/#\/projects\/101\/release$/);
      await expect(loading.getByRole('heading', { name: '正在打开「发版本」', exact: true })).toBeVisible();
      await expect(body.getByText('正在打开「模型」', { exact: true })).toHaveCount(0);
      await expect(picker).toHaveValue('#/projects/101/release');
      gate.held = false; gate.release();
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      await expect(loading).toHaveCount(0);
      await expect(picker).toHaveValue('#/projects/101/release');

      // 1440: the same through the address (sidebar breadcrumb instead of the picker).
      await page.setViewportSize({ width: 1440, height: 900 });
      gate.held = true;
      await page.evaluate(() => { location.hash = '#/projects/101/model'; });
      await expect(loading.getByRole('heading', { name: '正在打开「模型」', exact: true })).toBeVisible();
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toHaveCount(0);
      await expect(page.getByRole('navigation', { name: '项目设置类别' }).locator('[aria-current=page]')).toHaveText('模型');
      gate.held = false; gate.release();
      await expect(loading).toHaveCount(0);
      await expect(body.getByText('正在打开「模型」', { exact: true })).toHaveCount(0);

      // A re-render of the page already on screen keeps it while the read is out (no flash to a loading state).
      await page.evaluate(() => { location.hash = '#/projects/101/release'; });
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      gate.held = true;
      const intercepted = gate.waitIntercepted();
      const again = page.evaluate(() => renderProject({ id: '101', section: 'release' }));
      await intercepted;
      await nextFrames(page, 2);
      await expect(loading).toHaveCount(0);
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      gate.held = false; gate.release(); await again;
      await expect(body.getByRole('heading', { name: '准备新版本', exact: true })).toBeVisible();
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});

test('retired overview/delivery and overview/ops links redirect to 3-tab project overview while health keeps the public board card',async({page})=>{
  const {h,password}=await fixture(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  try {
    // Saved overview/ops and overview/delivery links redirect cleanly to #/projects/101/overview instead of 404.
    await login(page,h,password,'administrator','#/projects/101/overview/ops');
    await expect(page).toHaveURL(/#\/projects\/101\/overview$/);
    const tabs=page.locator('.workbench-tabs [data-workbench-view]');
    await expect(tabs).toHaveCount(3);
    await expect(page.locator('.workbench-tabs')).not.toContainText('交付指标');
    await expect(page.locator('.workbench-tabs')).not.toContainText('现网指标');
    await expect(page.locator('.workbench-tabs')).not.toContainText('角色视图');
    await expect(page.locator('[data-workbench-view="workbench"]')).toHaveAttribute('aria-current','page');
    await expect(page.getByTestId('project-collaboration-workbench')).toBeVisible();
    await expect(page.getByTestId('project-delivery-metrics')).toHaveCount(0);

    await page.goto(`${h.admin}/#/projects/101/overview/delivery?window=30d&metric=ready_to_merge`);
    await expect(page).toHaveURL(/#\/projects\/101\/overview$/);
    await expect(page.getByTestId('project-collaboration-workbench')).toBeVisible();

    // Project Checkup keeps the public board card directly above the caretaking overview section.
    await page.locator('[data-workbench-view="health"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/overview\/health$/);
    await expect(page.getByTestId('overview-board-open-editor')).toHaveText('可视化编辑公开看板');
    await expect(page.locator('.workspace-overview > .workbench-top + .overview-public-board + [data-testid="project-caretaking-overview"]')).toHaveCount(1);
    await expect(page.getByTestId('project-delivery-metrics')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
