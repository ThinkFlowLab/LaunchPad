import { test, expect } from '@playwright/test';
import { openModelCatalog } from '../helpers/open-model-folds.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { rmSync } from 'node:fs';
import { modelCatalog } from '../../../dist/models/catalog.js';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { consoleSave } from '../helpers/console-save.mjs';

test('provider search, draft tests, pricing and conflict comparison share real state on desktop and mobile',async({page})=>{
  const calls=[],server=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    calls.push({path:req.url,key:req.headers.authorization,body:raw?JSON.parse(raw):null});res.setHeader('Content-Type','application/json');
    res.end(req.url.endsWith('/models')?JSON.stringify({data:Array.from({length:80},(_,i)=>({id:'model-'+i}))}):JSON.stringify({model:'fixture',choices:[{message:{content:'ok'}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin=`http://127.0.0.1:${server.address().port}`,h=await harness();
  try{
    const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
    const key=testPassword(),group=(await admin('/api/models/provider','POST',{repository_id:'101',name:'fixture',api_url:origin+'/v1',api_key:key,model_names:['alpha','beta']})).value.models;
    await admin('/api/models/provider','POST',{name:'fixture-shared',api_url:origin+'/v1',api_key:testPassword(),model_names:['shared']});
    await admin(`/api/models/${group[0].id}`,'PATCH',{version:1,pricing:{currency:'CNY',input_per_million:2,output_per_million:8,cache_per_million:0.2}});
    await page.goto(h.admin+'/#/projects/101/model');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();
    await openModelCatalog(page);
    const own=page.locator('.side-card').filter({has:page.getByRole('heading',{name:'本项目专属模型',exact:true})});
    await expect(own).toContainText('CNY / 百万 token');await expect(own).toContainText('未定价');
    const search=own.getByLabel('搜索供应商或模型',{exact:true});await search.fill('alpha');await expect(own.locator('.model-entry:visible')).toHaveCount(1);await search.fill('none');await expect(own).toContainText('没有匹配');await search.fill('');
    await own.getByRole('button',{name:'编辑供应商',exact:true}).click();const editor=page.locator('#provider-edit');
    await editor.getByLabel('接口 URL',{exact:true}).fill(origin+'/draft/v1');
    await editor.getByRole('button',{name:'测试当前连接',exact:true}).click();await expect(editor.locator('.probe-result')).toContainText('测试通过');
    expect(calls.at(-1).path).toBe('/draft/v1/chat/completions');expect(calls.at(-1).key).toBe('Bearer '+key);
    expect((await admin(`/api/models/${group[0].id}`)).value.model.api_url).toBe(origin+'/v1');
    await editor.getByRole('button',{name:'获取模型列表',exact:true}).click();await editor.getByRole('button',{name:'model-79',exact:true}).click();await expect(editor).toContainText('已选 1 个待添加模型');
    await page.setViewportSize({width:390,height:600});await expect(editor.getByRole('button',{name:'保存',exact:true})).toBeInViewport();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    const bounds=await editor.boundingBox();expect([bounds.x,bounds.y,bounds.width,bounds.height]).toEqual([0,0,390,600]);
    const latest=(await admin(`/api/models/${group[0].id}`)).value.model;
    await admin(`/api/models/${group[0].id}`,'PATCH',{version:latest.version,model_name:'alpha-updated'});
    await editor.getByRole('button',{name:'保存',exact:true}).click();await expect(editor.getByRole('alert')).toContainText('草稿已保留');
    await expect(editor.getByLabel('接口 URL',{exact:true})).toHaveValue(origin+'/draft/v1');
    await editor.getByRole('button',{name:'读取最新版本并比较',exact:true}).click();await expect(editor.locator('.provider-comparison')).toContainText('alpha-updated');
    await expect(editor.getByLabel('API Key（留空保持不变）',{exact:true})).toHaveValue('');
    await editor.getByRole('button',{name:'保存',exact:true}).click();await expect(editor).toHaveCount(0);
    // #385: the list repaints once the save round-trip lands, so a one-shot allTextContents() could read a
    // frame between the old and the new row. expect.poll re-reads until the rendered set is the expected one.
    await expect.poll(async()=>(await own.locator('.model-address').allTextContents()).sort()).toEqual(['alpha-updated','beta','model-79']);
    const models=(await admin('/api/models')).value.models;expect(models.filter(m=>m.repository_id==='101').every(m=>m.api_url===origin+'/draft/v1')).toBe(true);expect(models.find(m=>m.model_name==='shared').api_url).toBe(origin+'/v1');
    await page.setViewportSize({width:1440,height:1000});
    expect(await page.content()).not.toContain(key);
  }finally{await h.stop();await new Promise(resolve=>server.close(resolve));}
});

test.describe('model-catalog', () => {
  const entry=(id)=>({id,name:id,canonical_model_id:'deepseek/'+id,attachment:false,reasoning:true,limit:{context:1048576,output:393216},modalities:{input:['text'],output:['text']},cost:{input:0.15,output:0.6,cache_read:0.003}});
  async function login(page,url,username,password){await page.goto(url);await page.getByLabel('用户名',{exact:true}).fill(username);await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();}
  test('模型目录刷新、匹配与手动覆盖通过真实页面保存，失败保留快照，项目成员只能编辑自己的模型',async({page,browser})=>{
    const h=await harness(),{admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
    const catalog=modelCatalog(h.store);catalog.fetcher=async()=>new Response(JSON.stringify({deepseek:{models:{'deepseek-flash':entry('deepseek-flash')}}}));
    const shared=(await admin('/api/models','POST',{api_url:'https://relay.example/v1',api_key:testPassword(),model_name:'deepseek-flash'})).value.model;
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    try {
      await login(page,h.admin+'/#/settings/models','administrator',password);
      await expect(page.locator('.model-catalog-status')).toContainText('目录尚未成功下载');
      await page.getByRole('button',{name:'立即刷新目录',exact:true}).click();
      await expect(page.locator('.model-catalog-status')).toContainText('1 个模型');
      const row=page.locator('.model-entry').filter({hasText:'deepseek-flash'});
      await expect(row).toContainText('deepseek/deepseek-flash');await expect(row).toContainText('最大输出 393216');await expect(row).toContainText('目录 USD 参考价');await expect(row).toContainText('不支持图像输入');
      await row.getByRole('button',{name:'能力与目录',exact:true}).click();let dialog=page.locator('#model-capabilities');
      await dialog.getByLabel('最大输出（token）',{exact:true}).fill('12000');await dialog.getByLabel('推理能力',{exact:true}).selectOption('false');await dialog.getByLabel('图像输入',{exact:true}).selectOption('true');
      await dialog.getByRole('button',{name:'保存能力与目录',exact:true}).click();await expect(dialog).toHaveCount(0);await expect(row).toContainText('最大输出 12000');await expect(row).toContainText('非推理模型');await expect(row).toContainText('支持图像输入');
      await row.getByRole('button',{name:'计费单价',exact:true}).click();dialog=page.locator('#model-pricing');
      await expect(dialog.getByLabel('输入单价 / 百万 token',{exact:true})).toHaveValue('');await dialog.getByLabel('输入单价 / 百万 token',{exact:true}).fill('2');
      await page.setViewportSize({width:1440,height:1000});await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await dialog.getByRole('button',{name:'保存单价',exact:true}).click();
      await expect(row).toContainText('输入 2 · 输出 0.6 · 缓存 0.003');
      await row.getByRole('button',{name:'计费单价',exact:true}).click();await page.locator('#model-pricing').getByRole('button',{name:'清除单价',exact:true}).click();await expect(row).toContainText('输入 0.15');
      await row.getByRole('button',{name:'能力与目录',exact:true}).click();dialog=page.locator('#model-capabilities');
      await dialog.getByLabel('目录匹配',{exact:true}).selectOption('manual');await dialog.getByLabel('搜索目录',{exact:true}).fill('deepseek-flash');await expect(dialog.getByLabel('目录条目',{exact:true})).toContainText('deepseek/deepseek-flash');
      await dialog.getByLabel('目录条目',{exact:true}).selectOption('deepseek/deepseek-flash');await dialog.getByLabel('最大输出（token）',{exact:true}).fill('');await dialog.getByLabel('推理能力',{exact:true}).selectOption('');await dialog.getByLabel('图像输入',{exact:true}).selectOption('');
      await dialog.getByRole('button',{name:'保存能力与目录',exact:true}).click();await expect(row).toContainText('最大输出 393216');await expect(row).toContainText('不支持图像输入');
      await row.getByRole('button',{name:'能力与目录',exact:true}).click();dialog=page.locator('#model-capabilities');
      await page.setViewportSize({width:1440,height:900});
      await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await dialog.getByLabel('目录匹配',{exact:true}).selectOption('disabled');await dialog.getByRole('button',{name:'保存能力与目录',exact:true}).click();await expect(row).toContainText('最大输出 32768');await expect(row).toContainText('未定价');await expect(row).toContainText('图像输入（默认允许）');
      await row.getByRole('button',{name:'能力与目录',exact:true}).click();await page.locator('#model-capabilities').getByLabel('目录匹配',{exact:true}).selectOption('auto');await page.locator('#model-capabilities').getByRole('button',{name:'保存能力与目录',exact:true}).click();
      // The save redraws the page with a new catalog panel that reads the status once; refreshing before that read landed
      // would race it (the click would also land on the panel being replaced).
      await expect(row).toContainText('最大输出 393216');await expect(page.locator('.model-catalog-status')).toContainText('1 个模型');
      catalog.fetcher=async()=>{throw new Error('offline');};await page.getByRole('button',{name:'立即刷新目录',exact:true}).click();await expect(page.locator('.model-catalog-status')).toContainText('最近刷新失败');await expect(row).toContainText('最大输出 393216');
      await page.setViewportSize({width:1440,height:1000});await page.setViewportSize({width:390,height:844});
      await admin('/api/models/'+shared.id+'/projects','PUT',{repository_ids:['101']});
      const memberPassword=testPassword();await admin('/api/users','POST',{username:'catalog-member',password:memberPassword,repository_ids:['101']});
      await admin('/api/models','POST',{repository_id:'101',api_url:'https://own-relay.example/v1',api_key:testPassword(),model_name:'deepseek-flash'});
      const context=await browser.newContext({viewport:{width:390,height:844}}),member=await context.newPage();
      try {await login(member,h.admin+'/#/projects/101/model','catalog-member',memberPassword);await openModelCatalog(member);await expect(member.getByRole('button',{name:'立即刷新目录',exact:true})).toHaveCount(0);await expect(member.getByRole('button',{name:'能力与目录',exact:true})).toHaveCount(1);
        const sharedGroup=member.locator('.provider-group').filter({hasText:'https://relay.example/v1'});await expect(sharedGroup.getByRole('button',{name:'能力与目录',exact:true})).toHaveCount(0);await expect(sharedGroup).toContainText('deepseek/deepseek-flash');
        await member.getByRole('button',{name:'能力与目录',exact:true}).click();await member.locator('#model-capabilities').getByLabel('最大输出（token）',{exact:true}).fill('10000');await member.locator('#model-capabilities').getByRole('button',{name:'保存能力与目录',exact:true}).click();await expect(member.locator('.provider-group').filter({hasText:'own-relay.example'})).toContainText('最大输出 10000');
        await member.setViewportSize({width:1440,height:1000});await member.setViewportSize({width:390,height:844});expect(await member.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);}
      finally{await context.close();}
      expect(errors).toEqual([]);
    } finally{await h.stop();rmSync(h.directory,{recursive:true,force:true});}
  });
});

test.describe('model-defaults', () => {
  async function loginModel(page, h, password) {
    await page.goto(h.admin + '/#/projects/101/model');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '项目默认模型', exact: true })).toBeVisible();
  }

  test('#1122 模型页移除按任务类型覆写，只保留项目默认模型与角色页引导，1440 与 390 布局正常', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Project default', api_url: 'https://model.invalid/v1', api_key: testPassword() });

      await page.setViewportSize({ width: 1440, height: 900 });
      await loginModel(page, h, password);
      await expect(page.getByTestId('console-save-bar')).toBeVisible();
      await expect(consoleSave(page)).toBeHidden();
      await expect(page.getByTestId('model-overrides')).toHaveCount(0);
      await expect(page.getByRole('table', { name: '工作类型模型', exact: true })).toHaveCount(0);
      await expect(page.getByText('按任务类型覆写')).toHaveCount(0);
      await expect(page.getByRole('link', { name: /按角色配置模型/ })).toHaveAttribute('href', '#/projects/101/roles');
      // Project own models and shared models are now flat top-level cards (no collapsed model-catalog trap).
      await expect(page.getByTestId('model-catalog')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: '本项目专属模型', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: '平台共享模型', exact: true })).toBeVisible();

      await openModelCatalog(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(page.getByRole('heading', { name: '项目默认模型', exact: true })).toBeVisible();
      await expect(page.getByTestId('console-save-bar')).toBeVisible();
      await expect(consoleSave(page)).toBeHidden();
      await expect(page.getByTestId('model-overrides')).toHaveCount(0);
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
    } finally { await h.stop(); }
  });
});

test.describe('models-by-provider', () => {
  test('供应商新增和编辑使用同一表单，连接管理集中在供应商层，模型保留自己的操作',async({page,browser})=>{
   const requests=[],upstream=createServer((req,res)=>{
    requests.push({url:req.url,key:req.headers.authorization});res.setHeader('Content-Type','application/json');
    if(req.url.endsWith('/models'))res.end(JSON.stringify({data:['alpha','beta','gamma'].map(id=>({id}))}));
    else if(req.url.endsWith('/chat/completions'))res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}));
    else if(req.url.endsWith('/responses'))res.end(JSON.stringify({output_text:'ok',status:'completed'}));
    else{res.statusCode=404;res.end('{}');}
   });upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
   const origin=`http://127.0.0.1:${upstream.address().port}`,h=await harness(),errors=[];page.on('pageerror',e=>errors.push(e.message));
   try{
    const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
    const ownKey=testPassword(),sharedKey=testPassword(),rotated=testPassword();
    const create=async(repo,name,url,names,key)=>(await admin('/api/models/provider','POST',{repository_id:repo,name,api_url:origin+url,api_key:key,model_names:names})).value.models;
    const own=await create('101','own','/v1',['beta'],ownKey);await create('101','own-other','/other/v1',['delta'],testPassword());await create(null,'shared','/v1',['alpha'],sharedKey);
    await admin('/api/repositories/101/policy','PATCH',{model_id:own[0].id});
    await page.goto(h.admin+'/#/projects/101/model');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();
    await openModelCatalog(page);
    // Pickers name the provider of each model, so the same model name under two providers stays distinguishable (#1332).
    const picker=page.getByRole('combobox',{name:'默认模型',exact:true});
    await expect(picker.locator('option')).toContainText(['beta · own · 本项目专属','delta · own-other · 本项目专属','alpha · shared · 部署共享']);
    const ownCard=page.locator('.side-card').filter({has:page.getByRole('heading',{name:'本项目专属模型',exact:true})}),dialog=page.locator('#provider-edit');
    await expect(ownCard.locator('.provider-group')).toHaveCount(2);await expect(ownCard.getByRole('button',{name:'获取模型列表',exact:true})).toHaveCount(0);await expect(ownCard.getByRole('button',{name:/修改 URL|更换 Key|撤销 Key/})).toHaveCount(0);
    const group=ownCard.locator('.provider-group').first();await group.getByRole('button',{name:'编辑供应商',exact:true}).click();await expect(dialog.getByLabel('API Key（留空保持不变）',{exact:true})).toHaveValue('');
    await dialog.getByRole('button',{name:'获取模型列表',exact:true}).click();await expect(dialog.locator('.model-chips').first().getByRole('button',{name:'beta · 已添加',exact:true})).toBeDisabled();
    await dialog.getByRole('button',{name:'gamma',exact:true}).click();await dialog.getByLabel('手动模型名',{exact:true}).fill('custom-x');
    // Enter in the manual name box adds the name; it does not save the provider.
    await dialog.getByLabel('手动模型名',{exact:true}).press('Enter');await expect(dialog.getByRole('button',{name:'custom-x ×',exact:true})).toBeVisible();await expect(dialog.getByLabel('手动模型名',{exact:true})).toHaveValue('');
    await dialog.getByRole('button',{name:'保存',exact:true}).click();await expect(dialog).toHaveCount(0);
    // The list API breaks equal update times by name. Check the saved members and the order the page received.
    const savedNames = (await admin('/api/models')).value.models
      .filter(model => model.repository_id === '101' && model.provider_name === 'own').map(model => model.model_name);
    expect([...savedNames].sort()).toEqual(['beta', 'custom-x', 'gamma']);
    await expect(ownCard.locator('.provider-group').filter({hasText:origin+'/v1'}).locator('.model-address')).toHaveText(savedNames);
    expect(requests.at(-1).key).toBe('Bearer '+ownKey);expect((await admin('/api/repositories/101')).value.policy.model_id).toBe(own[0].id);
    // The same editor is used in global settings, with no per-model connection/list actions.
    await page.goto(h.admin+'/#/settings/models');const shared=page.locator('.side-card').filter({has:page.getByRole('heading',{name:'平台共享模型',exact:true})});await expect(shared.locator('.provider-group')).toHaveCount(1);
    await shared.getByRole('button',{name:'新增供应商',exact:true}).click();await expect(dialog.getByRole('heading',{name:'新增供应商',exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:'获取模型列表',exact:true})).toHaveCount(1);
    // The same address as the provider "shared" is allowed under another name, with its own interface (#1332). The name
    // follows the host until typed, and Responses changes the addresses the form shows and probes.
    const providerName=dialog.getByLabel('名称',{exact:true});await dialog.getByLabel('接口 URL',{exact:true}).fill(origin+'/v1');await expect(providerName).toHaveValue(new URL(origin).host);
    await expect(dialog.locator('.provider-protocol-hint')).toContainText('自动推断：Chat Completions（默认）');
    await dialog.getByRole('combobox',{name:'接口协议',exact:true}).selectOption('openai-responses');await expect(dialog.locator('.provider-protocol-hint')).toHaveText('全部模型使用 Responses（手动），之后加入的模型也使用它。');
    await dialog.getByText('查看实际请求地址',{exact:true}).click();await expect(dialog.locator('.endpoint-preview')).toContainText(origin+'/v1/responses');
    await providerName.fill('shared');await dialog.getByLabel('API Key',{exact:true}).fill(sharedKey);await dialog.getByRole('button',{name:'获取模型列表',exact:true}).click();await dialog.getByRole('button',{name:'beta',exact:true}).click();await dialog.getByRole('button',{name:'gamma',exact:true}).click();
    expect(requests.at(-1).url).toBe('/v1/models');
    // Enter in the filter only filters: with the URL, Key and models filled in, it must not create the provider.
    const filter=dialog.getByLabel('筛选上游模型',{exact:true});await filter.fill('gam');await filter.press('Enter');
    await expect(dialog.locator('.model-chips').first().getByRole('button')).toHaveText(['gamma ✓']);await expect(shared.locator('.provider-group')).toHaveCount(1);await filter.fill('');
    await page.setViewportSize({width:1440,height:1000});await dialog.getByRole('button',{name:'保存',exact:true}).click();await expect(dialog.getByRole('alert')).toHaveText('同一范围内已有同名供应商，请换一个名称。');
    await providerName.fill('shared-responses');await dialog.getByRole('button',{name:'保存',exact:true}).click();await expect(shared.locator('.provider-group')).toHaveCount(2);
    const added=shared.locator('.provider-group').filter({hasText:'shared-responses'});
    await expect(added.locator('.provider-title')).toContainText('接口 Responses');await expect(added.locator('.model-protocol')).toHaveText(['接口 Responses（手动）','接口 Responses（手动）']);
    await expect(shared.locator('.provider-group').filter({hasText:'shared'}).first().locator('.model-protocol')).toHaveText(['接口 Chat Completions（默认）']);await added.getByRole('button',{name:'编辑供应商',exact:true}).click();await expect(dialog.getByLabel('API Key（留空保持不变）',{exact:true})).toHaveValue('');
    await dialog.getByLabel('接口 URL',{exact:true}).fill(origin+'/new/v1');await dialog.getByLabel('API Key（留空保持不变）',{exact:true}).fill(rotated);await dialog.getByRole('button',{name:'获取模型列表',exact:true}).click();await expect(dialog.getByRole('status')).toContainText('返回 3 个模型');expect(requests.at(-1).key).toBe('Bearer '+rotated);expect(requests.at(-1).url).toBe('/new/v1/models');
    await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.route('**/api/models/*/provider',route=>route.fulfill({status:503,contentType:'application/json',body:'{"error":"storage_unavailable"}'}));await dialog.getByRole('button',{name:'保存',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('storage_unavailable');await expect(dialog.getByLabel('接口 URL',{exact:true})).toHaveValue(origin+'/new/v1');await page.unroute('**/api/models/*/provider');
    await dialog.getByRole('button',{name:'保存',exact:true}).click();await expect(dialog).toHaveCount(0);const updated=shared.locator('.provider-group').filter({hasText:origin+'/new/v1'});await expect(updated.locator('.model-address')).toHaveText(['beta','gamma']);
    await updated.locator('.model-entry').first().getByRole('button',{name:'测试模型',exact:true}).click();await expect(updated.locator('.probe-result').first()).toContainText('测试通过');expect(requests.at(-1).key).toBe('Bearer '+rotated);
    await page.setViewportSize({width:1440,height:1000});await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await updated.getByRole('button',{name:'编辑供应商',exact:true}).click();await dialog.getByRole('button',{name:'撤销供应商 Key',exact:true}).click();await page.getByRole('dialog',{name:'撤销此供应商的 API Key？',exact:true}).getByRole('button',{name:'撤销',exact:true}).click();await expect(dialog).toHaveCount(0);await expect(updated.locator('.model-entry').getByText('Key 已撤销',{exact:true})).toHaveCount(2);
    await updated.getByRole('button',{name:'编辑供应商',exact:true}).click();await expect(dialog.getByLabel('API Key（留空保持不变）',{exact:true})).toHaveValue('');await dialog.getByLabel('API Key（留空保持不变）',{exact:true}).fill(rotated);await dialog.getByRole('button',{name:'保存',exact:true}).click();await expect(updated.getByRole('button',{name:'测试模型',exact:true})).toHaveCount(2);
    const before=(await admin('/api/models')).value.models.length;await shared.getByRole('button',{name:'新增供应商',exact:true}).click();await dialog.getByLabel('接口 URL',{exact:true}).fill(origin+'/cancel/v1');await dialog.getByRole('button',{name:'取消',exact:true}).click();expect((await admin('/api/models')).value.models.length).toBe(before);
    const raw=JSON.stringify((await admin('/api/models')).value);expect(raw).not.toContain(sharedKey);expect(raw).not.toContain(rotated);expect(raw).not.toContain(ownKey);
    const memberPassword=testPassword();await admin('/api/users','POST',{username:'member',password:memberPassword,repository_ids:['101']});const context=await browser.newContext({viewport:{width:390,height:844}}),member=await context.newPage();
    await member.goto(h.admin+'/#/projects/101/model');await member.getByLabel('用户名',{exact:true}).fill('member');await member.getByLabel('密码',{exact:true}).fill(memberPassword);await member.getByRole('button',{name:'登录',exact:true}).click();await openModelCatalog(member);await expect(member.getByRole('button',{name:'编辑供应商',exact:true})).toHaveCount(2);await expect(member.getByRole('heading',{name:'平台共享模型',exact:true})).toHaveCount(1);await context.close();expect(errors).toEqual([]);
   }finally{await h.stop();rmSync(h.directory,{recursive:true,force:true});await new Promise(resolve=>upstream.close(resolve));}
  });
});

test.describe('provider-probe-timeout', () => {
  // #230 验收第 4 条：「测试超时…有自动化用例」。上游 15 秒不响应必须是它自己的原因
  // （upstream_timeout →「上游 15 秒内没有响应」），不能笼统报成「无法连接上游」——前者要人去看上游，
  // 后者要人改地址，处理方向完全相反。这里也钉住：超时之后表单草稿还在、没有落库。
  test('a provider probe that never answers is reported as a timeout, not as an unreachable address', async ({ page }) => {
    test.setTimeout(120000);
    const server = createServer((req, res) => {
      // /slow never answers: the probe's own deadline is what has to end the wait.
      if (req.url.startsWith('/slow')) return;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'alpha' }], model: 'fixture', choices: [{ message: { content: 'ok' } }] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const h = await harness(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const group = (await admin('/api/models/provider', 'POST', { repository_id: '101', name: 'slow', api_url: origin + '/v1', api_key: testPassword(), model_names: ['alpha'] })).value.models;
      const before = (await admin('/api/models')).value.models;
      await page.goto(h.admin + '/#/projects/101/model');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await openModelCatalog(page);
      const own = page.locator('.side-card').filter({ has: page.getByRole('heading', { name: '本项目专属模型', exact: true }) });
      await own.getByRole('button', { name: '编辑供应商', exact: true }).click();
      const editor = page.locator('#provider-edit');
      await editor.getByLabel('接口 URL', { exact: true }).fill(origin + '/slow/v1');
      await editor.getByRole('button', { name: '测试当前连接', exact: true }).click();
      const result = editor.locator('.probe-result');
      await expect(result).toContainText('上游 15 秒内没有响应', { timeout: 40000 });
      // The two failures point at different people, so a timeout must never be worded as an unreachable address.
      await expect(result).not.toContainText('无法连接上游');
      // A failed test is not a save: the draft stays in the form and nothing extra is stored.
      await expect(editor.getByLabel('接口 URL', { exact: true })).toHaveValue(origin + '/slow/v1');
      await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeEnabled();
      const after = (await admin('/api/models')).value.models;
      expect(after.length).toBe(before.length);
      expect(after.every(m => m.api_url !== origin + '/slow/v1')).toBe(true);
      expect((await admin(`/api/models/${group[0].id}`)).value.model.api_url).toBe(origin + '/v1');
      expect(errors).toEqual([]);
    } finally {
      await h.stop();
      await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
    }
  });
});
