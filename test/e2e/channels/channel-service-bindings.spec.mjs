import { test, expect } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import ssh2 from 'ssh2';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { transport, connector, bindFixture, inGroup, post, envelope } from '../../fixtures/channel-fixture.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { sshPublicKey } from '../../../dist/projects/ssh-access.js';
import { copyGet, copyAll } from '../../fixtures/identity-copies.mjs';

import { seed } from '../../fixtures/store.mjs';
import { channelAll, channelGet } from '../../../dist/channels/repo.js';
import { choose, expectChosen, segments } from '../helpers/segments.mjs';
for (const width of [1440, 390]) test(`maintainer binds a group to the repository assistant over chosen repositories, chooses its permission level, manages schedules inside Feishu conversations and disables it at ${width}px (protocol fixtures)`, async ({ page }) => {
  const wire = transport(), errors = [], h = await harness(undefined, undefined, store => ({
    engine: new TaskEngine(store, { call: async () => null }), channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false }
  }));
  page.on('pageerror', error => errors.push(error.message));
  // This deployment has a search service (#1533) and a page reader; nothing is searched or read in this test.
  const searchUrl = process.env.BOT_SEARXNG_URL; process.env.BOT_SEARXNG_URL = 'http://127.0.0.1:9';
  const readerUrl = process.env.BOT_CRAWL4AI_URL; process.env.BOT_CRAWL4AI_URL = 'http://127.0.0.1:9';
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101'); await repository(admin, a.id, '102');
    for (const project of ['101', '102']) expect((await admin(`/api/repositories/${project}/policy`, 'PATCH', { capability_ceiling: 'issue' })).status).toBe(200);
    const id = await connector(admin), principal = (await admin('/api/auth/me')).value.id;
    await bindFixture(h, id, principal); const quiet = inGroup('', 'ou_alice'); quiet.event.message.mentions = []; quiet.event.message.content = JSON.stringify({ text: 'Original local group decision' }); await post(h, id, quiet);
    await page.setViewportSize({ width, height: 900 }); await page.goto(h.admin + '/#/identity/feishu');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '飞书身份绑定', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '飞书群聊助手', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '创建个人绑定', exact: true })).toBeVisible();
    await page.getByRole('link', { name: '创建群绑定', exact: true }).click();
    await expect(page).toHaveURL(/#\/identity\/feishu\/groups\/new$/);
    await expect(page.getByLabel('助手模型', { exact: true })).toHaveValue('');
    // A new group starts at decoupled defaults (#1206): tasks none, project_memory read; platform capabilities visible directly.
    const github = page.getByRole('group', { name: 'GitHub 权限', exact: true });
    const tasks = page.getByRole('group', { name: '项目任务权限', exact: true });
    const platform = page.getByRole('group', { name: '平台能力', exact: true });
    // #1540: a new group starts at the comment tier, five tiers in all.
    await expect(github.getByLabel('可评论', { exact: true })).toBeChecked();
    await expect(github.getByRole('radio')).toHaveCount(5);
    await expect(tasks.getByLabel('不可访问', { exact: true })).toBeChecked();
    await expect(tasks.getByRole('radio')).toHaveCount(4);
    await expect(platform).toBeVisible();
    await expectChosen(segments(platform, '项目共享知识'), 'read');
    await expectChosen(segments(platform, '项目设置与角色配置'), 'none');
    await expectChosen(segments(platform, '项目定时与通知'), 'none');
    await expect(segments(platform, '使用虚拟电脑')).toHaveCount(0);
    await expect(segments(platform, '使用任务浏览器')).toHaveCount(0);
    await expect(platform).toContainText('不影响本群定时任务');
    // #1555, #576: group assistant binds built-in service skills directly (defaults: feishu-cards, merge-digest, automation-rules, feishu-schedules-and-events, feishu-github-and-media).
    const groupSkills = page.getByTestId('group-skills');
    await expect(groupSkills).toBeVisible();
    for (const defaultSkill of ['feishu-cards', 'merge-digest', 'automation-rules', 'feishu-schedules-and-events', 'feishu-github-and-media']) {
      await expect(groupSkills.locator(`input[data-skill-id="${defaultSkill}"]`)).toBeChecked();
    }
    await expect(groupSkills.locator('input[data-skill-id="layered-ci-gates"]')).not.toBeChecked();
    await expect(page.getByRole('group', { name: '群聊助手技能包', exact: true })).toHaveCount(0);
    // Web search (#1533) and page reading share one switch: on for a new group, saying where queries and addresses go.
    const webSearch = page.getByRole('group', { name: '联网搜索与网页读取', exact: true });
    await expect(webSearch.getByLabel('允许本群聊助手联网搜索和读取网页', { exact: true })).toBeChecked();
    await expect(webSearch).toContainText('搜索词和网址会发到外部');
    await expect(webSearch.getByTestId('group-web-search-unavailable')).toHaveCount(0);
    await expect(page.locator('#feishu-group-editor')).toContainText('包括没有平台账号的人和其他企业的外部成员');
    await expect(segments(github, 'Contents')).toBeHidden();
    await expect(page.getByText(/群内所有成员都能看到助手读取的所选仓库内容/)).toBeVisible();
    await page.getByRole('checkbox', { name: 'fixture/project-101', exact: true }).check(); await page.getByRole('checkbox', { name: 'fixture/project-102', exact: true }).check();
    // #1540: both projects are at issue, so no tier above it can be chosen, nor the preset that needs one.
    await expect(github).toContainText('所选仓库的权限上限最高是「可提 Issue」，更高的档位不能选。');
    for (const tier of ['可开 PR', '可合并']) await expect(github.getByLabel(tier, { exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '可开 PR + 可派活', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '保存群聊助手', exact: true }).click();
    await expect(page).toHaveURL(/#\/identity\/feishu$/);
    const binding = page.getByRole('article', { name: '群聊助手绑定' });
    await expect(binding.getByText('生效中', { exact: true })).toBeVisible();
    await expect(binding.getByText('未配置模型', { exact: true })).toBeVisible();
    await expect(binding.getByText('项目范围：fixture/project-101、fixture/project-102', { exact: true })).toBeVisible();
    await expect(binding).toContainText('GitHub 写入「可评论」');
    await expect(binding).toContainText('平台 项目共享知识 只读');
    await expect(binding).toContainText('联网搜索与网页读取 开启');
    await expect(binding).toContainText('负责人：administrator');
    // Repositories and the decoupled permissions remain one click away via the dedicated configuration route.
    await binding.getByRole('link', { name: '配置群聊助手', exact: true }).click();
    await expect(page.locator('#feishu-group-editor')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'fixture/project-101', exact: true })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'fixture/project-102', exact: true })).toBeChecked();
    // #1540: each tier says what the group may write itself; the group never opens PRs or writes branches.
    await expect(github).toContainText('另外可以触发和取消 Actions 工作流（例如「跑一下 Nightly」）；派出的任务可以改代码、开 PR');
    await expect(github).toContainText('群从不直接提交文件或推送分支');
    // Quick preset: the issue tier without tasks.
    await page.getByRole('button', { name: '可提 Issue', exact: true }).click();
    await expect(github.getByLabel('可提 Issue', { exact: true })).toBeChecked();
    await expect(tasks.getByLabel('不可访问', { exact: true })).toBeChecked();
    await expectChosen(segments(platform, '项目共享知识'), 'read');
    await github.evaluate(node => { node.scrollIntoView({ block: 'start' }); scrollBy(0, -100); });
    await platform.evaluate(node => { node.scrollIntoView({ block: 'start' }); scrollBy(0, -100); });
    await page.getByRole('button', { name: '保存群聊助手', exact: true }).click();
    await expect(binding).toContainText('GitHub 写入「可提 Issue」');
    await expect(binding).toContainText('项目任务 不可访问');
    expect(JSON.parse((await channelGet(h.store, 'SELECT permissions FROM channel_service_bindings')).permissions)).toMatchObject({ github_write: 'issue', project_tasks: 'none', github_issues: 'read', github_actions: 'read', github_contents: 'read', project_memory: 'read' });
    // Quick preset for develop + dispatch once one project reaches merge: the tasks it creates may open PRs, and the card names
    // the project whose ceiling keeps the group lower.
    expect((await admin('/api/repositories/102/policy', 'PATCH', { capability_ceiling: 'merge' })).status).toBe(200);
    await page.reload();
    await binding.getByRole('link', { name: '配置群聊助手', exact: true }).click();
    await page.getByRole('button', { name: '可开 PR + 可派活', exact: true }).click();
    await expect(github).toContainText('项目权限上限更低的仓库按上限生效：fixture/project-101 按「可提 Issue」。');
    await page.getByRole('button', { name: '保存群聊助手', exact: true }).click();
    await expect(binding).toContainText('GitHub 写入「可开 PR」（fixture/project-101 按上限「可提 Issue」）');
    expect(JSON.parse((await channelGet(h.store, 'SELECT permissions FROM channel_service_bindings')).permissions)).toMatchObject({ github_write: 'develop', delegation: 'allow', project_tasks: 'create', github_issues: 'read', github_contents: 'read', project_memory: 'read' });
    // Merging is its own tier; reads can be narrowed per resource, and a develop tier without task creation says what it lacks.
    await binding.getByRole('link', { name: '配置群聊助手', exact: true }).click();
    await expect(github.getByLabel('可开 PR', { exact: true })).toBeChecked();
    await tasks.getByLabel('只读', { exact: true }).check();
    await expect(github.getByLabel('可开 PR', { exact: true })).toBeDisabled();
    await expect(github).toContainText('派出改代码、开 PR 的任务还需要项目任务权限「只读 + 可新增」以上');
    await github.getByLabel('可合并', { exact: true }).check();
    await tasks.getByLabel('完全可读写', { exact: true }).check();
    await github.getByText('逐项设置 GitHub 读取', { exact: true }).click();
    await choose(segments(github, 'Contents'), 'none');
    await choose(segments(platform, '项目共享知识'), 'write');
    await webSearch.getByLabel('允许本群聊助手联网搜索和读取网页', { exact: true }).uncheck();
    await groupSkills.locator('input[data-skill-id="layered-ci-gates"]').check();
    await github.evaluate(node => { node.scrollIntoView({ block: 'start' }); scrollBy(0, -100); });
    await page.getByRole('button', { name: '保存群聊助手', exact: true }).click();
    await expect(binding).toContainText('联网搜索与网页读取 关闭');
    expect((await channelGet(h.store, 'SELECT web_search FROM channel_service_bindings')).web_search).toBe(0);
    expect(JSON.parse((await channelGet(h.store, 'SELECT skill_ids FROM channel_service_bindings')).skill_ids)).toEqual([
      'layered-ci-gates',
      'feishu-cards',
      'merge-digest',
      'automation-rules',
      'feishu-schedules-and-events',
      'feishu-github-and-media',
    ]);
    await expect(binding).toContainText('GitHub 写入「可合并」（fixture/project-101 按上限「可提 Issue」）；不读 Contents');
    await expect(binding).toContainText('项目任务 完全可读写');
    await expect(binding).toContainText('平台 项目共享知识 读写');
    expect(JSON.parse((await channelGet(h.store, 'SELECT permissions FROM channel_service_bindings')).permissions)).toMatchObject({ github_write: 'merge', project_tasks: 'write', github_contents: 'none', project_memory: 'write' });
    await binding.getByRole('link', { name: '配置群聊助手', exact: true }).click();
    await expect(tasks.getByLabel('完全可读写', { exact: true })).toBeChecked();
    await expect(github.getByLabel('可合并', { exact: true })).toBeChecked(); await expectChosen(segments(github, 'Contents'), 'none');
    await expectChosen(segments(platform, '项目共享知识'), 'write');
    await expect(webSearch.getByLabel('允许本群聊助手联网搜索和读取网页', { exact: true })).not.toBeChecked();
    await page.locator('#feishu-group-editor').getByRole('link', { name: '← 返回飞书绑定', exact: true }).click();
    await expect(page).toHaveURL(/#\/identity\/feishu$/);
    // A group saved before the ladder with read-only GitHub items and task creation writes nothing itself; its tier only caps
    // the tasks it creates (#1540).
    const legacyRow = (await channelGet(h.store, 'SELECT id,permissions FROM channel_service_bindings')), legacy = { ...JSON.parse(legacyRow.permissions), delegation: 'allow', project_tasks: 'create' };
    delete legacy.github_write;
    for (const key of ['github_issues', 'github_pull_requests', 'github_actions', 'github_contents', 'github_checks', 'github_statuses']) legacy[key] = 'read';
    await seed(h.store, 'UPDATE channel_service_bindings SET permissions=? WHERE id=?', JSON.stringify(legacy), legacyRow.id);
    await page.reload();
    await expect(binding).toContainText('GitHub 写入「只读」；派出的任务按「可开 PR」封顶（fixture/project-101 按上限「可提 Issue」） · 项目任务 只读 + 可新增');
    const row = (await channelGet(h.store, 'SELECT * FROM channel_service_bindings'));
    expect(row.service_role_id).toBe('group-assistant');
    expect(copyAll(h.store, 'SELECT project_id FROM scoped_grants WHERE principal_id=? ORDER BY project_id', row.principal_id).map(g => g.project_id)).toEqual(['101', '102']);
    expect(copyGet(h.store, 'SELECT kind FROM principals WHERE id=?', row.principal_id).kind).toBe('service');
    // Chat schedules live inside Feishu Conversations (#1232): clicking 定时任务 opens #/conversations/<id>?section=schedules.
    await binding.getByRole('link', { name: '定时任务', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#/conversations/${row.chat_id}\\?section=schedules$`));
    const schedulesPanel = page.locator('.channel-schedules-details');
    await expect(schedulesPanel).toBeVisible();
    await expect(schedulesPanel.getByLabel('定时任务名称', { exact: true })).toBeVisible();
    await schedulesPanel.getByLabel('定时任务名称', { exact: true }).fill('工作日巡检');
    await schedulesPanel.getByLabel('任务提示词', { exact: true }).fill('检查本群绑定仓库今天新开的 bug 类 Issue 和仍未合入的 PR，整理成简报。');
    await schedulesPanel.getByLabel('Cron 表达式（分 时 日 月 周）', { exact: true }).fill('0 18 * * 1-5');
    await schedulesPanel.getByRole('button', { name: '预览触发时间', exact: true }).click();
    await expect(schedulesPanel.getByText(/^接下来：/)).toBeVisible();
    await schedulesPanel.getByRole('button', { name: '保存定时任务', exact: true }).click();
    const timer = page.getByRole('article', { name: '定时任务 工作日巡检' });
    await expect(timer.getByText('生效中 · 工作日巡检', { exact: true })).toBeVisible();
    await expect(timer.getByText(/^接下来：/)).toBeVisible();
    expect({ ...(await channelGet(h.store, 'SELECT kind,state,cron,timezone FROM channel_schedules')) }).toEqual({ kind: 'group', state: 'active', cron: '0 18 * * 1-5', timezone: 'Asia/Shanghai' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await timer.getByRole('button', { name: '暂停', exact: true }).click();
    await expect(page.getByRole('article', { name: '定时任务 工作日巡检' }).getByText('已暂停 · 工作日巡检', { exact: true })).toBeVisible();
    expect((await channelGet(h.store, 'SELECT reason FROM channel_schedules')).reason).toBe('user_paused');
    // One-shot (run_at) schedule: create via datetime-local in the chosen timezone, show completed state, and reactivate via edit.
    await schedulesPanel.getByLabel('定时任务名称', { exact: true }).fill('发版后一次复查');
    await schedulesPanel.getByLabel('任务提示词', { exact: true }).fill('检查本群仓库发版后的构建与告警状态，无异常简短汇报。');
    await choose(segments(schedulesPanel, '触发方式'), 'once');
    await schedulesPanel.getByLabel('触发时间（按上方时区）', { exact: true }).fill('2027-06-15T14:30');
    await schedulesPanel.getByRole('button', { name: '预览触发时间', exact: true }).click();
    await expect(schedulesPanel.getByRole('status')).toHaveText('接下来：2027-06-15 14:30:00');
    await schedulesPanel.getByRole('button', { name: '保存定时任务', exact: true }).click();
    const oneshot = page.getByRole('article', { name: '定时任务 发版后一次复查' });
    await expect(oneshot.getByText('生效中 · 发版后一次复查', { exact: true })).toBeVisible();
    await expect(oneshot.getByText('一次性 2027-06-15 14:30:00（Asia/Shanghai）', { exact: true })).toBeVisible();
    const oneshotRow = await channelGet(h.store, 'SELECT id,state,cron,run_at,next_at FROM channel_schedules WHERE name=?', '发版后一次复查');
    expect({ state: oneshotRow.state, cron: oneshotRow.cron, run_at: oneshotRow.run_at, next_at: oneshotRow.next_at }).toEqual({
      state: 'active', cron: null, run_at: Date.UTC(2027, 5, 15, 6, 30, 0), next_at: Date.UTC(2027, 5, 15, 6, 30, 0),
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await seed(h.store, "UPDATE channel_schedules SET state='completed',next_at=NULL WHERE id=?", oneshotRow.id);
    await page.reload();
    const completedOneshot = page.getByRole('article', { name: '定时任务 发版后一次复查' });
    await expect(completedOneshot.getByText('已完成 · 发版后一次复查', { exact: true })).toBeVisible();
    await expect(completedOneshot.getByRole('button', { name: '暂停', exact: true })).toHaveCount(0);
    await expect(completedOneshot.getByRole('button', { name: '恢复', exact: true })).toHaveCount(0);
    await completedOneshot.getByRole('button', { name: '编辑', exact: true }).click();
    await expectChosen(segments(schedulesPanel, '触发方式'), 'once');
    await expect(schedulesPanel.getByLabel('保存后立即生效', { exact: true })).toBeChecked();
    await schedulesPanel.getByLabel('触发时间（按上方时区）', { exact: true }).fill('2027-06-16T09:00');
    await schedulesPanel.getByRole('button', { name: '保存定时任务', exact: true }).click();
    await expect(page.getByRole('article', { name: '定时任务 发版后一次复查' }).getByText('生效中 · 发版后一次复查', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: '返回飞书绑定', exact: true }).click();
    await expect(page).toHaveURL(/#\/identity\/feishu$/);
    // Clicking the group binding row opens its chat history directly, with local search and a return link.
    await binding.locator('.feishu-row-title strong').click();
    await expect(page).toHaveURL(new RegExp(`#/conversations/${row.chat_id}$`));
    await expect(page.getByLabel('消息与执行时间线')).toContainText('Original local group decision');
    await expect(page.getByText('当前群绑定：模型 未配置 · 范围：fixture/project-101、fixture/project-102', { exact: true })).toBeVisible();
    await page.getByText('搜索本地消息记录', { exact: true }).click();
    await page.getByLabel('消息关键词', { exact: true }).fill('absent-local-term');
    await page.getByRole('button', { name: '搜索本地记录', exact: true }).click();
    await expect(page.getByText('本地已同步范围没有匹配消息；这不代表飞书历史中从未存在。', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: '返回飞书绑定', exact: true }).click();
    await expect(page).toHaveURL(/#\/identity\/feishu$/);
    await page.getByRole('article', { name: '群聊助手绑定' }).getByRole('button', { name: '停用群聊助手', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认停用', exact: true }).click();
    await expect(page.getByRole('article', { name: '群聊助手绑定' }).getByText('已停用', { exact: true })).toBeVisible();
    await expect(page.getByRole('article', { name: '群聊助手绑定' }).getByRole('link', { name: '重新启用并配置', exact: true })).toBeVisible();
    expect(copyGet(h.store, 'SELECT active FROM principals WHERE id=?', row.principal_id).active).toBe(0); expect(errors).toEqual([]);
  } finally {
    if (searchUrl === undefined) delete process.env.BOT_SEARXNG_URL; else process.env.BOT_SEARXNG_URL = searchUrl;
    if (readerUrl === undefined) delete process.env.BOT_CRAWL4AI_URL; else process.env.BOT_CRAWL4AI_URL = readerUrl;
    await h.stop();
  }
});

test('saving explains an app without the member scope, and a gateway page, instead of a JSON parse error (protocol fixtures)', async ({ page }) => {
  const wire = transport(), errors = [], h = await harness(undefined, undefined, store => ({
    engine: new TaskEngine(store, { call: async () => null }), channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false }
  }));
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    const id = await connector(admin), principal = (await admin('/api/auth/me')).value.id;
    await bindFixture(h, id, principal); const quiet = inGroup('', 'ou_alice'); quiet.event.message.mentions = []; quiet.event.message.content = JSON.stringify({ text: 'Group discussion' }); await post(h, id, quiet);
    // Feishu refuses the member lookup when the app holds none of the member-reading scopes.
    const permissionDenied = () => Response.json({ code: 99991672, msg: 'Access denied.' }, { status: 400 });
    wire.state.audience = permissionDenied;
    await page.setViewportSize({ width: 1440, height: 900 }); await page.goto(h.admin + '/#/identity/feishu/groups');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '暂时无法核验飞书群', exact: true })).toBeVisible();
    await expect(page.getByLabel('助手所在群', { exact: true })).toHaveCount(0);
    wire.state.audience = null;
    await page.getByRole('button', { name: '重新核验群成员', exact: true }).click();
    await page.getByRole('checkbox', { name: 'fixture/project-101', exact: true }).check();
    const save = page.getByRole('button', { name: '保存群聊助手', exact: true }), alert = page.locator('form').filter({ has: save }).getByRole('alert');
    wire.state.audience = permissionDenied;
    await save.click();
    await expect(alert).toHaveText('飞书应用还没有读取群成员的权限，无法核验你是否在群中。请超级管理员在「系统设置 → 飞书接入」查看缺少的权限，为应用开通 im:chat.members:read 并发布新版本后再保存。');
    // After the scope is granted, an entry proxy still answers once with its own page (Cloudflare replaces 502 bodies).
    wire.state.audience = null;
    await page.route('**/service-binding', route => route.fulfill({ status: 502, contentType: 'text/html', body: '<!DOCTYPE html><html><body>Bad gateway</body></html>' }), { times: 1 });
    await save.click();
    await expect(alert).toHaveText('502 · 入口网关返回了错误页面，没有带回具体原因。请稍后重试；持续出现时请管理员查看服务日志。');
    await save.click();
    const boundRow = page.getByRole('article', { name: '群聊助手绑定' });
    await expect(boundRow.getByText('生效中', { exact: true })).toBeVisible();
    await expect(boundRow.getByText('未配置模型', { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

async function seedSshTarget(store, { alias, ownerProject = null, host = '198.51.100.42', port = 2242, verified = 1, jumpHost = null }) {
  const id = randomBytes(24).toString('hex');
  let pair, pub;
  for (;;) {
    pair = ssh2.utils.generateKeyPairSync('ed25519');
    pub = sshPublicKey(pair.private);
    if (pub) break;
  }
  const sealed = store.secrets.seal({ private_key: pair.private }, 'ssh-target:' + id);
  await seed(store,
    `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key,relay_node,jump_host,jump_port,jump_username,jump_host_key_sha256,verified,verified_at)
     VALUES(?,?,?,?,?,'deploy',?,'key',?,'tunnel',NULL,'[]',0,?,NULL,?,?,?,?,?,?)`,
    id, ownerProject, alias, host, port, 'SHA256:' + 'A'.repeat(43), sealed, pub,
    jumpHost, jumpHost ? 22 : null, jumpHost ? 'bastion' : null, jumpHost ? 'SHA256:' + 'J'.repeat(43) : null,
    verified, verified ? new Date().toISOString() : null,
  );
  return id;
}

for (const width of [1440, 390]) test(`Feishu group SSH toggle defaults off, filters verified hosts by scope, persists allowlist, hides real addresses, and respects project admin scope at ${width}px`, async ({ page }) => {
  const wire = transport(), errors = [], h = await harness(undefined, undefined, store => ({
    engine: new TaskEngine(store, { call: async () => null }), channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false }
  }));
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    await repository(admin, a.id, '102');
    const id = await connector(admin), principal = (await admin('/api/auth/me')).value.id;
    await bindFixture(h, id, principal);
    const quiet = inGroup('', 'ou_alice'); quiet.event.message.mentions = []; quiet.event.message.content = JSON.stringify({ text: 'SSH setup discussion' }); await post(h, id, quiet);

    const globalBound101 = await seedSshTarget(h.store, { alias: 'shared-lab', ownerProject: null, host: '198.51.100.77', port: 2299 });
    await seed(h.store, 'INSERT INTO ssh_target_projects(repository_id,target_id) VALUES(?,?)', '101', globalBound101);
    await seedSshTarget(h.store, { alias: 'unbound-global', ownerProject: null, host: '198.51.100.88', port: 2288 });
    const proj101Host = await seedSshTarget(h.store, { alias: 'prod-1', ownerProject: '101', host: '198.51.100.11', port: 2211, jumpHost: '198.51.100.2' });
    const proj102Host = await seedSshTarget(h.store, { alias: 'prod-1', ownerProject: '102', host: '198.51.100.22', port: 2222 });
    await seedSshTarget(h.store, { alias: 'unverified-101', ownerProject: '101', verified: 0 });

    await page.setViewportSize({ width, height: 900 });
    await page.goto(h.admin + '/#/identity/feishu/groups/new');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    const sshSection = page.getByTestId('group-ssh-section');
    const sshToggle = page.getByTestId('group-ssh-toggle');
    const sshPicker = page.getByTestId('group-ssh-picker');
    await expect(sshSection).toBeVisible();
    await expect(sshToggle).not.toBeChecked();
    await expect(sshPicker).toBeHidden();

    // Selecting project 101 and toggling SSH ON reveals only 101's verified hosts (global bound + prefixed project host).
    await page.getByRole('checkbox', { name: 'fixture/project-101', exact: true }).check();
    await sshToggle.check();
    await expect(sshPicker).toBeVisible();
    const targetsList = page.getByTestId('group-ssh-targets');
    await expect(targetsList).toContainText('shared-lab');
    await expect(targetsList).toContainText('fixture__project-101--prod-1');
    await expect(targetsList).toContainText('经跳板机');
    await expect(targetsList).not.toContainText('fixture__project-102--prod-1');
    await expect(targetsList).not.toContainText('unbound-global');
    await expect(targetsList).not.toContainText('unverified-101');
    // Real host IPs and ports never appear in the console DOM.
    const bodyText = await page.locator('#feishu-group-editor').innerText();
    expect(bodyText).not.toMatch(/198\.51\.100\.|2299|2288|2211|2222/);

    // Checking project 102 dynamically adds 102's prefixed host.
    await page.getByRole('checkbox', { name: 'fixture/project-102', exact: true }).check();
    await expect(targetsList).toContainText('fixture__project-102--prod-1');

    // Check shared-lab via keyboard Space (verifying focus stays on the checkbox) and fixture__project-101--prod-1, leave 102 unchecked, then save.
    const sharedBox = page.locator(`input[data-ssh-target-id="${globalBound101}"]`);
    await sharedBox.focus();
    await page.keyboard.press('Space');
    await expect(sharedBox).toBeChecked();
    await expect(sharedBox).toBeFocused();
    await page.locator(`input[data-ssh-target-id="${proj101Host}"]`).check();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name: '保存群聊助手', exact: true }).click();
    await expect(page).toHaveURL(/#\/identity\/feishu$/);

    const bindingCard = page.getByRole('article', { name: '群聊助手绑定' });
    await expect(bindingCard.getByText('SSH 2 台', { exact: true })).toBeVisible();
    await expect(bindingCard).toContainText('fixture__project-101--prod-1');
    await expect(bindingCard).toContainText('shared-lab');
    await expect(bindingCard).not.toContainText('fixture__project-102--prod-1');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // Reopen editor and verify round-trip persistence + unavailable host warning when one checked host is deleted.
    await seed(h.store, 'DELETE FROM ssh_targets WHERE id=?', proj101Host);
    await bindingCard.getByRole('link', { name: '配置群聊助手', exact: true }).click();
    await expect(sshToggle).toBeChecked();
    await expect(page.getByTestId('group-ssh-unavailable-warning')).toContainText('1 台 SSH 主机已不可用');
    await expect(page.locator(`input[data-ssh-target-id="${globalBound101}"]`)).toBeChecked();
    await expect(page.locator(`input[data-ssh-target-id="${proj102Host}"]`)).not.toBeChecked();
    // Saving cleanly drops the deleted host without throwing a 403/400.
    await page.getByRole('button', { name: '保存群聊助手', exact: true }).click();
    await expect(page).toHaveURL(/#\/identity\/feishu$/);
    await expect(bindingCard.getByText('SSH 1 台', { exact: true })).toBeVisible();

    // Verify DB state after cleanup, then test toggling SSH back OFF and saving (non-default -> default round-trip).
    const row = (await channelGet(h.store, 'SELECT ssh_enabled, ssh_target_ids FROM channel_service_bindings'));
    expect(row.ssh_enabled).toBe(1);
    expect(JSON.parse(row.ssh_target_ids)).toEqual([globalBound101]);
    await bindingCard.getByRole('link', { name: '配置群聊助手', exact: true }).click();
    await sshToggle.uncheck();
    await expect(sshPicker).toBeHidden();
    await page.getByRole('button', { name: '保存群聊助手', exact: true }).click();
    await expect(page).toHaveURL(/#\/identity\/feishu$/);
    await expect(bindingCard.getByText('SSH 1 台', { exact: true })).toHaveCount(0);
    expect((await channelGet(h.store, 'SELECT ssh_enabled FROM channel_service_bindings')).ssh_enabled).toBe(0);

    // Create a project_admin scoped only to repository 101 and verify /api/channels/service-bindings & editor isolation.
    const paPassword = 'ProjectAdmin1436!Pass';
    const createdPa = await admin('/api/users', 'POST', { username: 'pa101', password: paPassword, role: 'project_admin', repository_ids: ['101'] });
    expect(createdPa.status).toBe(201);
    const paId = createdPa.value.user.id;
    await bindFixture(h, id, paId, 'ou_bob');
    const quiet2 = inGroup('', 'ou_bob');
    quiet2.event.message.chat_id = 'oc_group_pa';
    quiet2.event.message.mentions = [];
    quiet2.event.message.content = JSON.stringify({ text: 'Project admin group discussion' });
    await post(h, id, quiet2);

    const paCtx = await page.context().browser().newContext({ locale: 'zh-CN', viewport: { width, height: 900 } });
    const paPage = await paCtx.newPage();
    paPage.on('pageerror', error => errors.push(error.message));
    try {
      await paPage.goto(h.admin + '/#/identity/feishu/groups/new');
      await paPage.getByLabel('用户名', { exact: true }).fill('pa101');
      await paPage.getByLabel('密码', { exact: true }).fill(paPassword);
      await paPage.getByRole('button', { name: '登录', exact: true }).click();
      await paPage.getByRole('checkbox', { name: 'fixture/project-101', exact: true }).check();
      await paPage.getByTestId('group-ssh-toggle').check();
      const paTargets = paPage.getByTestId('group-ssh-targets');
      await expect(paTargets).toContainText('shared-lab');
      await expect(paTargets).not.toContainText('fixture__project-102--prod-1');
      await expect(paTargets).not.toContainText('unbound-global');
      expect(await paPage.locator('#feishu-group-editor').innerText()).not.toMatch(/198\.51\.100\.|2299|2288|2211|2222/);
      expect(await paPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      await paCtx.close();
    }
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test.describe('channel-assistant-roles', () => {
  // #849 / #1249: a project administrator configures a group binding's model and prompt directly on the group
  // binding editor (#/identity/feishu/groups/new), choosing project-owned models for single-repo groups and shared models
  // for multi-repo groups, without hopping to a separate service-role page.
  for (const width of [1440, 390]) test(`a project administrator configures a group binding's model and prompt inline at ${width}px (protocol fixtures)`, async ({ page }) => {
    const wire = transport(), errors = [], h = await harness(undefined, undefined, store => ({
      engine: new TaskEngine(store, { call: async () => null }), channels: { origin: 'https://console.example.test', fetch: wire.fetch, longConnections: false }
    }));
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101'); await repository(admin, a.id, '102');
      const id = await connector(admin);
      const projectModel = (await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Project 101 model', api_url: 'http://127.0.0.1:9/v1', api_key: 'fixture-provider-key' })).value.model;
      const sharedModel = (await admin('/api/models', 'POST', { model_name: 'Shared team model', api_url: 'http://127.0.0.1:9/v1', api_key: 'fixture-provider-key' })).value.model;
      // A project administrator of both repositories, bound to Feishu and in two groups; no super administrator from here on.
      const password = testPassword(), owner = (await admin('/api/users', 'POST', { username: 'project-owner', password, repository_ids: ['101', '102'] })).value.user;
      await bindFixture(h, id, owner.id, 'ou_owner'); wire.state.members.push({ member_id_type: 'open_id', member_id: 'ou_owner', tenant_key: 'actor-tenant' });
      for (const chat_id of ['oc_group', 'oc_group_2']) {
        const joined = envelope('', { header: { event_type: 'im.chat.member.bot.added_v1' } });
        joined.event = { chat_id };
        expect((await post(h, id, joined)).status).toBe(200);
      }
      expect((await channelGet(h.store, 'SELECT count(*) n FROM channel_messages')).n).toBe(0);
      await page.setViewportSize({ width, height: 900 }); await page.goto(h.admin + '/#/identity/feishu');
      await page.getByLabel('用户名', { exact: true }).fill('project-owner'); await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      // Separate project assistant role links are gone; everything lives in the group binding editor.
      await expect(page.locator('#feishu-group-bindings').getByRole('link', { name: 'fixture/project-101', exact: true })).toHaveCount(0);
      await page.getByRole('link', { name: '创建群绑定', exact: true }).click();
      await expect(page).toHaveURL(/#\/identity\/feishu\/groups\/new$/);
      const groups = page.getByLabel('助手所在群', { exact: true });
      await expect(groups.locator('option')).toHaveCount(2);
      expect(new Set(await groups.locator('option').allTextContents()).size).toBe(2);
      await expect(groups).toContainText('项目讨论群');
      await page.getByRole('checkbox', { name: 'fixture/project-101', exact: true }).check();
      // Single-repo scope offers project 101's own model and shared models.
      const modelSelect = page.getByLabel('助手模型', { exact: true });
      await modelSelect.selectOption(projectModel.id);
      await page.getByLabel('提示词与职责说明', { exact: true }).fill('先给结论，再列出处。');
      // A group assistant runs only on Pi (#1337): the editor offers no backend. This deployment has no assistant computers,
      // so the editor says why its turns would fail (#1254).
      await expect(page.getByLabel('Agent 后端', { exact: true })).toHaveCount(0);
      await expect(page.getByText('高级设置：Agent 后端', { exact: true })).toHaveCount(0);
      await expect(page.locator('#feishu-group-editor').getByRole('status').filter({ hasText: '助手电脑现在不可用' })).toContainText('控制面没有挂载 assistant-homes 卷');
      // Widening scope to include 102 keeps the stale choice visible with a warning and refuses save naming 102.
      await page.getByRole('checkbox', { name: 'fixture/project-102', exact: true }).check();
      await expect(page.locator('#feishu-group-editor .feishu-model-warning')).toContainText('fixture/project-102');
      const save = page.getByRole('button', { name: '保存群聊助手', exact: true }), alert = page.locator('form').filter({ has: save }).getByRole('alert');
      await save.click();
      await expect(alert).toHaveText('所选模型没有授权给 fixture/project-102。群助手只能用对范围内每个项目都可用的模型：请换一个模型，或请超级管理员把共享模型授权给这些项目。');
      // Unchecking 102 clears the warning and saves cleanly with project 101's own model.
      await page.getByRole('checkbox', { name: 'fixture/project-102', exact: true }).uncheck();
      await expect(page.locator('#feishu-group-editor .feishu-model-warning')).toBeHidden();
      await save.click();
      const binding = page.getByRole('article', { name: '群聊助手绑定' });
      await expect(binding.getByText('生效中', { exact: true })).toBeVisible();
      // The binding names the model's provider too (#1332): a model created alone is named after its host.
      await expect(binding.getByText('Project 101 model · 127.0.0.1:9', { exact: true })).toBeVisible();
      await expect(binding).toContainText('先给结论，再列出处。');
      expect((await channelGet(h.store, 'SELECT scope,model_id,prompt,harness FROM channel_service_bindings'))).toEqual({ scope: 'repositories', model_id: projectModel.id, prompt: '先给结论，再列出处。', harness: 'pi' });
      // There is no backend badge.
      await expect(binding.locator('.feishu-binding-badge-info')).toHaveCount(0);
      // Now bind the second group across both 101 and 102 with a shared model, copying prompt from the first group.
      await page.getByRole('link', { name: '创建群绑定', exact: true }).click();
      await page.getByRole('checkbox', { name: 'fixture/project-101', exact: true }).check();
      await page.getByRole('checkbox', { name: 'fixture/project-102', exact: true }).check();
      await page.getByRole('button', { name: '复制模型与提示词', exact: true }).click();
      await expect(page.getByLabel('提示词与职责说明', { exact: true })).toHaveValue('先给结论，再列出处。');
      await page.getByLabel('助手模型', { exact: true }).selectOption(sharedModel.id);
      await expect(page.locator('#feishu-group-editor').getByRole('status').filter({ hasText: '助手电脑现在不可用' })).toContainText('助手的每一轮都在助手电脑上用 Pi 运行');
      await save.click();
      await expect(page.getByRole('article', { name: '群聊助手绑定' })).toHaveCount(2);
      await expect(page.getByRole('article', { name: '群聊助手绑定' }).last()).toContainText('Shared team model');
      expect((await channelAll(h.store, 'SELECT harness FROM channel_service_bindings')).map(row => row.harness)).toEqual(['pi', 'pi']);
      // Project Settings -> Roles no longer displays a separate 群助手角色 view.
      await page.goto(h.admin + '/#/projects/101/roles');
      await expect(page.locator('[data-testid="role-assistant-roles-link"]')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});
