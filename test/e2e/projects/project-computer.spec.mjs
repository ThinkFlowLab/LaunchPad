import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { fail } from '../../../dist/core/security.js';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { RuleService } from '../../../dist/rules/service.js';

import { seed } from '../../fixtures/store.mjs';
async function fixture() {
  const state={offline:false,absent:false,recovering:false,responseError:false,liveState:'ready',metricsFail:false,stats:{running:true,cpu_percent:0,memory_bytes:1048576,memory_limit_bytes:2147483648,pids:3},computer:{cpus:2,memory_mb:2048,pids:512,tmp_mb:512,
    defaults:{cpus:2,memory_mb:2048,pids:512,tmp_mb:512},inherited:['cpus','memory_mb','pids','tmp_mb'],packages:[],env:{},setup_script:'',network_policy:'internal, no egress',
    image:'approved/project-computer@sha256:'+'a'.repeat(64),build:{state:'ready',output:'Public package build output'},setup:{state:'succeeded',exit_code:0,output:'Public initialization output',generation:1}}};
  const manager={async call(_method,path){const id=path.split('/')[3];if(path.endsWith('/stats')){if(state.offline)fail(503,'manager_unavailable');if(state.absent)fail(404,'project_not_registered');if(state.recovering)fail(503,'manager_not_ready');if(state.responseError)fail(403,'resource_ownership_mismatch');if(state.metricsFail)throw new Error('metrics_unavailable');return {...state.stats,sampled_at:state.stats.sampled_at||new Date().toISOString()};}
    if(state.offline)throw new Error('manager_unavailable');if(state.recovering)fail(503,'manager_not_ready');if(state.responseError)fail(403,'private_response_detail');if(state.absent)return null;
    return {repository_id:id,generation:1,state:state.liveState,desired:'ready',revision:1,computer:{...structuredClone(state.computer),...(id==='202'?{cpus:8}: {})}};}};
  const h=await harness(undefined,manager),{admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');await repository(admin,a.id,'202');
  for(const id of ['101','202'])await new RuleService(h.store).cache(id,'a'.repeat(40),{});
  for(const [id,status] of [['active','running'],['queued-old','queued'],['queued-new','queued']])await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,'101','task.request',?,?)",id,status,id);
  await seed(h.store, "INSERT INTO task_claims VALUES('active','101','fixture-claim',?)",new Date().toISOString());
  return {h,admin,password,state,close:async()=>{await h.stop();rmSync(h.directory,{recursive:true,force:true});}};
}
async function login(page,f) {
  await page.goto(f.h.admin+'/#/settings/computers/101');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(f.password);
  await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('#machine-status')).toContainText('运行任务记录');
}
const observation=page=>card(page,'机器').locator('dt:has-text("实时核验") + dd');
const card=(page,name)=>page.locator('#machine-status .side-card').filter({has:page.getByRole('heading',{name,exact:true})});

test('computer state, real zero metrics and the same activity records stay readable across six widths',async({page})=>{
  const f=await fixture(),errors=[];page.on('pageerror',err=>errors.push(err.message));
  try{
    await login(page,f);await expect(card(page,'实时资源')).toContainText('0%');await expect(card(page,'机器')).toContainText('不是电脑心跳');await expect(card(page,'机器')).toContainText('2 CPU · 内存 2048 MB · 进程 512 个 · /tmp 512 MB');
    await expect(card(page,'运行与排队记录')).toContainText('运行任务记录1排队任务记录2');
    for(const width of [320,390,768,1024,1440,1920]){await page.setViewportSize({width,height:1000});await page.evaluate(()=>scrollTo(0,0));
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      }
    await page.getByRole('link',{name:'查看运行与排队任务',exact:false}).click();await expect(page).toHaveURL(/#\/projects\/101\/activity$/);
    const queue=page.locator('#activity-status .side-card').filter({has:page.getByRole('heading',{name:'排队任务 2',exact:true})});
    await expect(queue.getByRole('button')).toHaveCount(2);
    await expect(page.getByRole('heading',{name:'正在执行 1／1',exact:true})).toBeVisible();expect(errors).toEqual([]);
  }finally{await f.close();}
});

test('a manager outage or absent record is unknown instead of the saved ready state, and retry restores observation',async({page})=>{
  const f=await fixture();
  try{await login(page,f);f.state.offline=true;await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();
    await expect(card(page,'机器')).toContainText('manager_unavailable');await expect(observation(page)).toHaveText('未知');
    await expect(page.locator('#computer-action-1')).toBeDisabled();
    f.state.offline=false;f.state.absent=true;await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();await expect(card(page,'机器')).toContainText('未找到电脑记录');
    f.state.absent=false;await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();await expect(observation(page)).toHaveText('就绪');
    await expect(page.locator('#computer-action-1')).toBeEnabled();
  }finally{await f.close();}
});

test('an initially unavailable computer offers explicit configuration recovery after its connection returns',async({page})=>{
  const f=await fixture();
  try{f.state.offline=true;await login(page,f);await expect(page.getByLabel('CPU（核）',{exact:true})).toHaveCount(0);
    f.state.offline=false;await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();await expect(observation(page)).toHaveText('就绪');
    await page.getByRole('button',{name:'重新读取电脑配置',exact:true}).click();await expect(page.getByLabel('CPU（核）',{exact:true})).toBeVisible();
  }finally{await f.close();}
});

test('missing metrics remain unknown, old samples are marked stale, and a read outage retains labelled evidence',async({page})=>{
  const f=await fixture();
  try{await login(page,f);f.state.stats={running:true};await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();
    await expect(card(page,'实时资源')).toContainText('未知');await expect(card(page,'实时资源')).not.toContainText('undefined');await expect(card(page,'实时资源')).not.toContainText('0%');
    f.state.stats={running:true,cpu_percent:12.5,sampled_at:'2020-01-01T00:00:00Z'};await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();
    await expect(card(page,'实时资源')).toContainText('采样已过期');await expect(card(page,'实时资源')).toContainText('12.5%');
    f.state.metricsFail=true;await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();await expect(card(page,'实时资源')).toContainText('保留上次成功采样');
    await expect(card(page,'实时资源')).toContainText('12.5%');
    f.state.metricsFail=false;f.state.stats={};await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();
    await expect(card(page,'实时资源')).toContainText('运行状态未知');await expect(card(page,'实时资源')).not.toContainText('虚拟电脑未运行');
  }finally{await f.close();}
});

test('status refresh preserves form drafts, expanded logs, focus and position while stale page responses are discarded',async({page})=>{
  const f=await fixture();let release=()=>{};
  try{await login(page,f);await page.getByTestId('machine-tab-build').click();const pkgs=page.getByLabel('额外系统软件包',{exact:true});await pkgs.fill('jq');
    const build=page.locator('#machine-build-status details').filter({has:page.getByText('构建输出',{exact:true})});await build.locator('summary').click();
    const refresh=page.getByRole('button',{name:'刷新构建状态',exact:true});await refresh.focus();const y=await page.evaluate(()=>scrollY);await page.evaluate(()=>refreshProjectStatus(renderToken));
    await expect(refresh).toBeFocused();await expect(build).toHaveAttribute('open','');await expect(pkgs).toHaveValue('jq');expect(await page.evaluate(()=>scrollY)).toBe(y);
    const gate=new Promise(resolve=>{release=resolve;});await page.route('**/api/environments/101',async route=>{const response=await route.fetch();await gate;await route.fulfill({response});});
    await page.evaluate(()=>{void refreshProjectStatus(renderToken);});await page.evaluate(()=>{location.hash='#/projects/202/machine';});
    await expect(page.locator('.project-head h1')).toHaveText('运行环境');await expect(page.locator('.project-head .project-head-scope')).toHaveText('fixture / project-202');await expect(card(page,'机器')).toContainText('8 CPU');release();await page.unrouteAll({behavior:'wait'});
    await expect(page.locator('.project-head h1')).toHaveText('运行环境');await expect(page.locator('.project-head .project-head-scope')).toHaveText('fixture / project-202');await expect(card(page,'机器')).toContainText('8 CPU');
  }finally{release();await f.close();}
});

test('permission loss clears all previous computer data and a late successful read cannot restore it',async({page})=>{
  const f=await fixture();let release=()=>{},first=true;
  try{await login(page,f);const gate=new Promise(resolve=>{release=resolve;});
    await page.route('**/api/environments/101',async route=>{if(first){first=false;const response=await route.fetch();await gate;await route.fulfill({response});}else await route.fulfill({status:403,json:{error:'repository_forbidden'}});});
    await page.evaluate(()=>{void refreshProjectStatus(renderToken);});await expect.poll(()=>first).toBe(false);
    await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();await expect(page.getByRole('heading',{name:'项目电脑暂不可访问',exact:true})).toBeVisible();
    release();await page.unrouteAll({behavior:'wait'});await expect(page.locator('#machine-status')).toHaveCount(0);await expect(page.getByLabel('CPU（核）',{exact:true})).toHaveCount(0);
  }finally{release();await f.close();}
});


test('manager recovery and answered errors remain distinct from an outage in the live observation and project overview',async({page})=>{
  const f=await fixture();
  try{await login(page,f);
    f.state.recovering=true;await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();
    await expect(card(page,'机器')).toContainText('manager_not_ready');await expect(card(page,'机器')).not.toContainText('暂不可达');
    await expect(observation(page)).toHaveText('未知');
    f.state.recovering=false;f.state.responseError=true;await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();
    await expect(card(page,'机器')).toContainText('manager_read_failed');await expect(card(page,'机器')).not.toContainText('private_response_detail');
    await expect(observation(page)).toHaveText('未知');
    f.state.responseError=false;f.state.liveState='future_state';await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();
    await expect(observation(page)).toHaveText('未知');
    await expect(page.locator('#computer-action-1')).toBeDisabled();
    f.state.offline=true;await page.evaluate(()=>{location.hash='#/projects/101/basic';});
    await page.getByTestId('project-tech-info').locator('summary').click();
    await expect(page.locator('.project-body [data-project-environment-state]')).toHaveText('电脑待核验');
  }finally{await f.close();}
});


test('an absent manager record keeps the saved project and draft when its real stats read is 404',async({page})=>{
  const f=await fixture();
  const buildCard=(p,name)=>p.locator('#machine-build-status .side-card').filter({has:p.getByRole('heading',{name,exact:true})});
  try{await login(page,f);await page.getByTestId('machine-tab-build').click();const pkgs=page.getByLabel('额外系统软件包',{exact:true});await pkgs.fill('jq');f.state.absent=true;
    await page.getByRole('button',{name:'刷新构建状态',exact:true}).click();
    await expect(page.locator('#machine-build-status')).toBeVisible();await expect(pkgs).toHaveValue('jq');
    await expect(buildCard(page,'软件安装与初始化')).toContainText('初始化状态未知');
    await expect(buildCard(page,'软件安装与初始化')).not.toContainText('没有初始化脚本');
    expect(await page.evaluate(async()=>{try{await api('/api/environments/101/stats');}catch(err){return {status:err.status,code:err.code};}})).toEqual({status:404,code:'project_not_registered'});
    await page.evaluate(()=>refreshProjectStatus(renderToken));await expect(page.locator('#machine-build-status')).toBeVisible();
    await expect(page.getByRole('heading',{name:'项目电脑暂不可访问',exact:true})).toHaveCount(0);
    f.state.absent=false;await page.getByRole('button',{name:'刷新构建状态',exact:true}).click();
    await expect(buildCard(page,'软件安装与初始化')).toContainText('初始化脚本成功');
  }finally{await f.close();}
});

for(const suffix of ['', '/stats'])test(`a control-plane project 404 still clears private data from ${suffix||'the environment read'}`,async({page})=>{
  const f=await fixture();
  try{await login(page,f);await page.route('**/api/environments/101'+suffix,route=>route.fulfill({status:404,json:{error:'repository_not_found'}}));
    await page.getByRole('button',{name:'刷新电脑状态',exact:true}).click();
    await expect(page.getByRole('heading',{name:'项目电脑暂不可访问',exact:true})).toBeVisible();
    await expect(page.locator('#machine-status')).toHaveCount(0);await expect(page.getByLabel('CPU（核）',{exact:true})).toHaveCount(0);
  }finally{await f.close();}
});

test('#553 an unreadable computer record shows one error state whose retry recovers the machine page',async({page})=>{
  const f=await fixture(),out='.tmp/console-states-553';
  try{await page.setViewportSize({width:1440,height:1000});
    await page.route('**/api/environments/101',route=>route.fulfill({status:500,json:{error:'internal_error'}}));
    await page.goto(f.h.admin+'/#/settings/computers/101');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(f.password);
    await page.getByRole('button',{name:'登录',exact:true}).click();
    const state=page.locator('#machine-status [data-testid=console-state-error]');
    await expect(state.getByRole('heading',{name:'电脑状态未知',exact:true})).toBeVisible();
    await expect(state).toHaveAttribute('role','alert');
    // The retry inside the error state is the page's only refresh control, so it keeps the #computer-refresh id.
    await expect(page.locator('#computer-refresh')).toHaveCount(1);await expect(state.locator('#computer-refresh')).toHaveText('刷新电脑状态');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.setViewportSize({width:390,height:844});await page.evaluate(()=>scrollTo(0,0));
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.unrouteAll({behavior:'wait'});await state.locator('#computer-refresh').click();
    await expect(page.locator('#machine-status')).toContainText('运行任务记录');await expect(page.locator('[data-testid=console-state-error]')).toHaveCount(0);
  }finally{await f.close();}
});

test.describe('project-computer-provisioning', () => {
  async function fixture() {
    const state = { liveState: 'provisioning', offline: false };
    const manager = { async call(_method, path) {
      const id = path.split('/')[3];
      if (path.endsWith('/stats')) { if (state.offline) fail(503, 'manager_unavailable'); return { running: false, cpu_percent: 0, memory_bytes: 1048576, memory_limit_bytes: 2147483648, pids: 3, sampled_at: new Date().toISOString() }; }
      if (state.offline) throw new Error('manager_unavailable');
      return { repository_id: id, generation: 1, state: state.liveState, desired: 'ready', revision: 1,
        computer: { cpus: 2, memory_mb: 2048, pids: 512, tmp_mb: 512, defaults: { cpus: 2, memory_mb: 2048, pids: 512, tmp_mb: 512 }, inherited: ['cpus', 'memory_mb', 'pids', 'tmp_mb'],
          packages: [], env: {}, setup_script: '', network_policy: 'internal, no egress', image: 'approved/project-computer@sha256:' + 'a'.repeat(64),
          build: { state: 'ready', output: '' }, setup: { state: 'succeeded', exit_code: 0, output: '', generation: 1 } } };
    } };
    const h = await harness(undefined, manager), { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    return { h, password, state, close: async () => { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); } };
  }

  async function login(page, f) {
    await page.goto(f.h.admin + '/#/projects/101/machine');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#machine-status')).toContainText('运行任务记录');
  }

  // #231: 创建中 / 重置中 / 重置失败 are transitional states, and the page must name them. A transitional computer that
  // silently reads 「就绪」 is the worst case: it tells the admin the machine is usable while it is being created or reset,
  // and it hides a failed reset behind the same badge as a healthy machine.
  test('creating, resetting and a failed reset are named, never folded into 就绪', async ({ page }) => {
    const f = await fixture(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await login(page, f);
      await page.setViewportSize({ width: 1440, height: 900 });
      const badge = page.locator('#machine-status .side-card').filter({has:page.getByRole('heading',{name:'机器',exact:true})}).locator('dt:has-text("实时核验") + dd');
      const seen = [];
      for (const [live, label] of [['provisioning', '创建中'], ['resetting', '重置中'], ['reset_failed', '重置失败']]) {
        f.state.liveState = live;
        await page.getByRole('button', { name: '刷新电脑状态', exact: true }).click();
        await expect(badge).toHaveText(label);
        // A transitional or failed state is never presented as ready.
        await expect(badge).not.toHaveText('就绪');
        seen.push(label);
      }
      expect(seen).toEqual(['创建中', '重置中', '重置失败']);

      // Mobile: the badge stays readable and the page never scrolls sideways; every section is still reachable.
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(badge).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      for (const name of ['实时资源', '机器', '运行与排队记录']) {
        await expect(page.locator('#machine-status .side-card').filter({ has: page.getByRole('heading', { name, exact: true }) })).toBeVisible();
      }

      // A manager outage is still unknown rather than the last transitional word: the fallback text is its own state.
      f.state.offline = true;
      await page.getByRole('button', { name: '刷新电脑状态', exact: true }).click();
      await expect(badge).toHaveText('未知');
      await expect(page.locator('#machine-status')).toContainText('manager_unavailable');
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});
