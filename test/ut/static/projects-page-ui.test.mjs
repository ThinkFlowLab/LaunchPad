import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// 项目: one line per project, filtered, sorted and paged on the page itself.
// shell.js draws the whole chrome when it loads; the page needs only its icons, its page head and its sidebar number.
const shell = `var consoleIcon = name => Object.assign(element('svg', ''), { icon: name }), syncWorkCount = (id, total) => { window.sidebarCount = [id, total]; }, updateConsoleGaps = rows => { window.gapRows = rows.length; },
  pageHead = title => { const head = element('div', '', 'project-head'); head.append(element('h1', title)); return head; }, replaceConsoleAddress = hash => { location.hash = hash; };`;
const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/workbench.js', 'static/overview.js', 'static/workspace.js'];
const textOf = node => [node.textContent, ...(node.children || []).map(textOf)].join(' ').replace(/\s+/g, ' ').trim();
const plain = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setTimeout(resolve, 25));

const project = (id, overrides = {}) => ({ id, full_name: 'acme/project-' + id, owner_id: '10', owner_login: 'acme', private: true, account_id: 'a1', account_name: 'Acme App', installed: true, registered: true, enabled: true,
  capability_ceiling: 'develop', review_enabled: true, model_id: 'm', running_tasks: 0, queued_tasks: 0, access_gaps: [], permissions_stale: false, permissions_checked_at: '2026-12-20T00:00:00.000Z', board_enabled: false, board_state: 'none', board_origin_configured: true, ...overrides });
const figures = (repository_id, overrides = {}) => ({ repository_id, full_name: 'acme/project-' + repository_id, default_branch: 'main', health_status: 'healthy', breach_count: 0, merged_7d: 3, merge_p50_hours: 4, merge_p90_hours: 30, merge_p90_breached: false,
  reverts_7d_count: 0, reverts_7d_rate_per_1k: 0, reverts_30d_count: 1, reverts_30d_rate_per_1k: 4.166, fix_forward_30d_count: 2, revert_breached: false, high_risk_stale_count: 0, high_risk_stale_breached: false,
  open_non_draft_count: 4, conflicted_count: 1, conflict_ratio_pct: 25, conflict_breached: false, main_ci_status: 'healthy', main_ci_red_hours: 0, main_ci_breached: false, nightly_count: 0, nightly_breached_count: 0, primary_nightly: null,
  release_last_tag: 'v1.2.0', release_overdue_days: 2, release_breached: true, formal_approved_rate_pct: 80, human_approved_rate_pct: 60, ai_approved_rate_pct: 20, public_board_url: null, ...overrides });
const totals = (overrides = {}) => ({ repositories: 2, breached: 0, attention: 0, healthy: 2, merged_7d: 6, reverts_7d: 0, reverts_30d: 1, high_risk_stale_total: 0, main_ci_red_repos: 0, nightly_breached_repos: 0, ...overrides });

// Draws the page on a fake document. `state` is what the server holds; a test changes it between reads. `polls` holds the
// page's own timers, so a test decides when the next read happens.
async function open(t, { role = 'super_admin', hash = '#/projects', respond = () => null, ...start } = {}) {
  const state = { rows: [project('1'), project('2')], hidden: [], syncs: [], pending: [], waiting: {}, health: [], totals: totals(), integrations: [], ...start };
  const page = loadConsole(scripts, (method, url, body) => {
    const own = respond(method, url, body);
    if (own) return own;
    if (url === '/api/installations/hidden') return [200, { repositories: state.hidden }];
    if (url === '/api/installations') return [200, { repositories: state.rows, syncs: state.syncs }];
    if (url === '/api/repositories') return [200, { repositories: state.rows }];
    if (url === '/api/identity') return [200, { github_connection: { pending_repositories: state.pending } }];
    if (url === '/api/board/attention') return [200, { total: Object.values(state.waiting).reduce((sum, count) => sum + count, 0), repositories: Object.entries(state.waiting).map(([id, total]) => ({ id, total })) }];
    if (url === '/api/integrations') return [200, { integrations: state.integrations }];
    if (url.startsWith('/api/pr-metrics/cross-repo-snapshot')) return [200, { totals: state.totals, repositories: state.health }];
    return [404, { error: 'not_found' }];
  });
  page.run(`
    Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } });
    document.removeEventListener = () => {};
    var getSelection = () => '', projectRoute = () => null;
    ${shell}
    window.polls = []; window.started = 0; setTimeout = (fn, ms) => ms === 5000 ? window.polls.push(fn) : ms === 200 ? (fn(), 0) : 0; history.replaceState = () => {};
    start = async () => { window.started++; };
    me = { id: 'u1', role: ${JSON.stringify(role)} }; tab = 'projects'; location.hash = ${JSON.stringify(hash)}; accounts = [{ id: 'a1', name: 'Acme App' }, { id: 'a2', name: 'Robot' }];
  `);
  t.after(() => page.run('forgetProjectList()'));
  const draw = async () => { await page.run('renderProjects()'); await settle(); };
  await draw();
  const root = () => page.$('console-page').querySelector('.projects-page'), row = id => root().querySelector(`.project-list-row[data-repository-id="${id}"]`);
  return { page, state, root, row, draw, settle, poll: async () => { page.run('window.polls.pop()()'); await settle(); }, ids: () => root().querySelectorAll('.project-list-row').map(line => line.dataset.repositoryId),
    cell: (id, name) => textOf(row(id).querySelector(`[data-column="${name}"]`)).replace(/^\S+( 权限)? /, ''), notice: name => root().querySelector(`[data-notice="${name}"]`), reads: path => page.requests.filter(request => request.endsWith(path)).length,
    filter: (name, value) => root().querySelectorAll(`[data-work-filter="${name}"]`).find(pick => pick.dataset.workValue === value).click(), hash: () => page.run('location.hash') };
}

test('a line says where to go next: what waits, what runs, the branch checks, what the bot may do and the health', async t => {
  const { row, cell, page, root } = await open(t, { rows: [project('1', { running_tasks: 2, queued_tasks: 4 }), project('2', { capability_ceiling: 'read', review_enabled: false })], waiting: { 1: 5 },
    health: [figures('1', { health_status: 'breached', breach_count: 3, main_ci_status: 'broken', main_ci_red_hours: 27 }), figures('2')], totals: totals({ breached: 1, high_risk_stale_total: 1 }) });
  assert.deepEqual(['waiting', 'running', 'branch', 'ceiling', 'health'].map(name => cell('1', name)), ['5', '2 排队 4', '失败 1 天', '可开 PR', '越线 3 项']);
  assert.deepEqual(['waiting', 'running', 'branch', 'ceiling', 'health'].map(name => cell('2', name)), ['0', '0', '通过', '只读', '正常']);
  // The number is the one of the sidebar and of 待处理, and every cell that has a page of its own leads to it.
  assert.deepEqual(plain(page.run('window.sidebarCount')), ['', 5]);
  assert.deepEqual(row('1').querySelectorAll('.project-thing a, .project-column a').map(link => link.href), ['#/projects/1/tasks', '#/projects/1/tasks', '#/projects/1/tasks/running', 'https://github.com/acme/project-1/actions', '#/projects/1/health']);
  // Nothing is marked on a project that is as it should be.
  assert.deepEqual([row('2').querySelectorAll('.status').length, textOf(row('2').querySelector('.project-thing'))], [0, 'project-2 acme · 私有']);
  // What is zero is not in the summary; the kinds of trouble filter the list.
  assert.equal(textOf(root().querySelector('.project-summary')), '2 个项目 越线 1 近 7 天合入 6 个 PR 回滚 7 天 0 次、30 天 1 次 滞留的高风险 PR 1 个');
  root().querySelector('[data-project-health="breached"]').click();
  assert.equal(page.run('location.hash'), '#/projects?health=breached');
  assert.equal(root().querySelectorAll('.project-list-row').length, 1);
});

test('only what is not normal is marked beside the name', async t => {
  const { row } = await open(t, { rows: [project('1', { enabled: false }), project('2', { registered: false, enabled: false }), project('3', { installed: false }), project('4', { installed: null, model_id: null }), project('6', { registered: false, enabled: false, installed: false }),
    project('5', { access_gaps: [{ kind: 'role', name: 'write', features: ['review'] }], account_id: 'a2', account_name: 'Robot' })] });
  const tags = id => row(id).querySelectorAll('.project-name .status').map(tag => tag.textContent);
  assert.deepEqual(['1', '2', '3', '4', '5'].map(tags), [['已停用'], ['未启动'], ['已移出安装'], ['不在安装列表', '没有默认模型'], ['机器人账号权限不足']]);
  // Two GitHub accounts work for these projects, so each line names its own.
  assert.equal(textOf(row('5').querySelector('.project-about')), 'acme · 私有 · Robot');
  // A stopped project has no health and nothing to open; one that was not started offers only its next step.
  assert.equal(row('1').querySelector('[data-part="toggle"]'), null);
  assert.deepEqual(row('2').querySelectorAll('.project-column').length, 0);
  assert.deepEqual(row('2').querySelectorAll('.project-actions [data-part]').map(part => part.dataset.part), ['onboard', 'start', 'menu']);
  const commands = id => row(id).querySelectorAll('.console-menu button').map(item => item.textContent);
  assert.deepEqual([commands('2'), commands('6')], [['开启公开看板…', '隐藏…'], ['从列表删除…']]);
});

test('a gap of a GitHub App is said once, over the list, with every repository it touches', async t => {
  const gap = { kind: 'permission', name: 'actions', current: 'read', required: 'write', features: ['release'] }, event = { kind: 'event', name: 'release', features: ['board'] };
  const { page, root, row, notice } = await open(t, { rows: [project('1', { access_gaps: [gap] }), project('2', { access_gaps: [gap, event] }), project('3', { access_gaps: [gap], permissions_stale: true }), project('4')],
    respond: (method, url) => method === 'POST' && url === '/api/installations/permissions/check' ? [200, { repositories: [] }] : null });
  assert.equal(root().querySelectorAll('[data-notice]').filter(line => line.dataset.notice.startsWith('app-')).length, 1);
  assert.match(textOf(notice('app-a1')), /^GitHub App「Acme App」缺少权限 Actions；没有订阅事件 Release，涉及 2 个仓库。受影响的功能：.+。 处理方法$/, 'a reading that is due for a new check is not used');
  assert.equal(row('1').querySelectorAll('.status').length, 0, 'the line of a repository does not repeat it');
  // It is a warning only when a project uses what it stops.
  const tone = () => notice('app-a1').className; assert.equal(tone(), 'work-notice is-info');
  page.run('projectListView().rows[1].board_enabled = true; projectListView().draw()'); assert.equal(tone(), 'work-notice is-warning');
  notice('app-a1').querySelector('button').click();
  const view = page.$('access-gap-view').children.length ? page.$('access-gap-view') : page.run('document.body');
  assert.match(textOf(view), /涉及的 2 个仓库 acme\/project-1 acme\/project-2/);
});

test('the health comes later than the list, and a failed read stays in its own columns', async t => {
  const answer = Promise.withResolvers();
  const { cell, root, settle } = await open(t, { waiting: { 1: 2 }, respond: (method, url) => url.startsWith('/api/pr-metrics/cross-repo-snapshot') ? answer.promise : null });
  assert.deepEqual([cell('1', 'waiting'), cell('1', 'health'), cell('1', 'branch')], ['2', '…', '…']);
  assert.match(textOf(root().querySelector('.project-summary')), /正在计算健康状态/);
  answer.resolve([503, { error: 'busy' }]); await settle();
  assert.deepEqual([cell('1', 'waiting'), cell('1', 'health'), cell('1', 'branch')], ['2', '读取失败', '读取失败']);
  assert.match(textOf(root().querySelector('.project-summary')), /健康状态读取失败：503 · busy 重新读取$/);
});

test('a list filtered by the health says that the health is being read, or could not be, instead of that nothing matches', async t => {
  let answer = Promise.withResolvers();
  const { root, ids, settle, poll } = await open(t, { hash: '#/projects?health=breached', respond: (method, url) => url.startsWith('/api/pr-metrics/cross-repo-snapshot') ? answer.promise : null });
  const list = () => root().querySelector('.project-rows'), box = () => list().children[0], summary = () => textOf(root().querySelector('.project-summary'));
  assert.deepEqual([textOf(list()), summary()], ['正在计算健康状态…', '2 个项目']);
  answer.resolve([503, { error: 'busy' }]); await settle();
  assert.deepEqual([textOf(list()), summary()], ['健康状态读取失败 503 · busy 重新加载', '2 个项目']);
  // It is drawn once: a new node would be read out again at every poll.
  const shown = box(); await poll(); assert.equal(box(), shown);
  answer = Promise.withResolvers(); box().querySelector('button').click(); assert.equal(textOf(list()), '正在计算健康状态…');
  answer.resolve([200, { totals: totals({ breached: 1 }), repositories: [figures('1', { health_status: 'breached', breach_count: 2 }), figures('2')] }]); await settle();
  assert.deepEqual(ids(), ['1']);
});

test('numbers whose next read fails stay, and the page says since when', async t => {
  let status = 200;
  const { page, state, cell, notice, poll, settle, root } = await open(t, { waiting: { 1: 2 }, health: [figures('1'), figures('2')], respond: (method, url) => status !== 200 && /attention|cross-repo/.test(url) ? [status, { error: 'busy' }] : null });
  const columns = () => ['waiting', 'health', 'branch'].map(name => cell('1', name)), before = page.run('timestamp(new Date(projectListView().healthReadAt).toISOString())');
  page.run('var clock = Date.now(); Date.now = () => clock; clock += 301000'); status = 503; await poll();
  assert.deepEqual(columns(), ['2', '正常', '通过']);
  assert.deepEqual(['waiting', 'health'].map(name => textOf(notice(name))), [`「等我处理」没有更新：503 · busy。下面是 ${before} 的数据。 重新读取`, `健康状态没有更新：503 · busy。下面是 ${before} 的数据。 重新读取`]);
  assert.match(textOf(root().querySelector('.project-summary')), /近 7 天合入 6 个 PR/);
  status = 200; state.waiting = { 1: 3 }; for (const name of ['waiting', 'health']) { notice(name).querySelector('button').click(); await settle(); }
  assert.deepEqual([columns(), notice('waiting'), notice('health')], [['3', '正常', '通过'], null, null]);
});

test('a project started while the health is read gets its figures from a read that follows', async t => {
  const answers = [], read = () => answers.length;
  const { state, cell, draw, settle } = await open(t, { rows: [project('1'), project('2', { enabled: false })], respond: (method, url) => url.startsWith('/api/pr-metrics/cross-repo-snapshot') ? (answers.push(Promise.withResolvers()), answers.at(-1).promise) : null });
  state.rows = [project('1'), project('2')]; await draw(); assert.equal(read(), 1, 'one read at a time');
  answers[0].resolve([200, { totals: totals(), repositories: [figures('1')] }]); await settle();
  assert.deepEqual([read(), cell('1', 'health'), cell('2', 'health')], [2, '正常', '…']);
  answers[1].resolve([200, { totals: totals(), repositories: [figures('1'), figures('2')] }]); await settle();
  assert.deepEqual([read(), cell('2', 'health')], [2, '正常']);
});

test('a stopped project keeps no figures of the time before, and starting or stopping one reads them again', async t => {
  const { page, state, cell, draw, reads } = await open(t, { health: [figures('1'), figures('2')] }), read = () => reads('GET /api/pr-metrics/cross-repo-snapshot?window=7d');
  assert.deepEqual([cell('1', 'health'), read()], ['正常', 1]);
  await draw(); assert.equal(read(), 1, 'a new visit alone does not read them again');
  state.rows = [project('1', { enabled: false }), project('2')]; await draw();
  assert.deepEqual([cell('1', 'health'), cell('1', 'branch'), cell('2', 'health'), read()], ['—', '—', '正常', 2]);
  page.run("location.hash = '#/projects?health=healthy'"); await draw();
  assert.deepEqual(page.$('console-page').querySelectorAll('.project-list-row').map(line => line.dataset.repositoryId), ['2']);
});

test('an opened line lists the figures, and 30 days are read from the project itself', async t => {
  const overview = { velocity: { merged_window_count: 21, merge_time_window_p50_hours: 10, merge_time_window_p90_hours: 50 }, formal_approval: { formal_approved_window_rate_pct: 70.4, human_approved_window_rate_pct: 50, ai_approved_window_rate_pct: 20 } };
  const { page, row, reads, settle, poll } = await open(t, { health: [figures('1', { merge_p90_breached: true }), figures('2')], integrations: [{ repository_id: '1', gate_state: 'live', stale: false }, { repository_id: '2', gate_state: 'none', stale: false }],
    respond: (method, url) => url === '/api/repositories/1/pr-metrics/overview?window=30d' ? [200, overview] : null });
  const figure = name => textOf(row('1').querySelector(`[data-figure="${name}"]`));
  row('1').querySelector('[data-part="toggle"]').click();
  assert.equal(row('2').querySelector('.project-detail'), null, 'only the line that was opened');
  assert.deepEqual(['merged', 'reverts', 'conflicts', 'branch', 'nightly', 'release', 'approval'].map(figure), ['合入的 PR 3 一半在 4 小时内合入，九成在 1 天内', '回滚 7 天 0 次，30 天 1 次 每千次合入：0 次，4.2 次 近 30 天修复回归 2 次',
    '有冲突的 PR / 开放的 PR 1 / 4 占 25%', '默认分支检查 通过 main 合入检查已生效', '定时回归，近 7 天 没有配置', '最近的版本 v1.2.0 比计划晚 2 天', '合入前有他人批准 80% 人 60%，AI 20%']);
  // What is over its limit is red: here the time to merge and the late release, not the number beside them.
  assert.deepEqual(row('1').querySelectorAll('.is-bad, .is-bad-note').map(node => node.dataset.figure), ['merged', 'release']);
  row('1').querySelector('[data-part="range-30d"]').click(); await settle();
  assert.deepEqual([reads('/api/repositories/1/pr-metrics/overview?window=30d'), figure('merged'), figure('approval')], [1, '合入的 PR 21 一半在 10 小时内合入，九成在 2 天内', '合入前有他人批准 70% 人 50%，AI 20%']);
  // It stays open, on the same range, while the page reads again.
  await poll(); assert.match(figure('merged'), /21/);
  // They are read again together with the health; until then the earlier ones stay.
  overview.velocity.merged_window_count = 22; page.run('projectListView().healthAt = 0'); await poll();
  assert.deepEqual([reads('/api/repositories/1/pr-metrics/overview?window=30d'), figure('merged').slice(0, 9)], [2, '合入的 PR 22']);
  row('1').querySelector('[data-part="range-7d"]').click(); assert.match(figure('merged'), /合入的 PR 3 /);
});

test('30 days that could not be read can be asked for again, from the message and from the range', async t => {
  const window = '/api/repositories/1/pr-metrics/overview?window=30d', overview = { velocity: { merged_window_count: 21 }, formal_approval: {} }; let status = 503;
  const { row, reads, settle } = await open(t, { health: [figures('1')], respond: (method, url) => url === window ? [status, status === 200 ? overview : { error: 'unavailable' }] : null });
  const merged = () => textOf(row('1').querySelector('[data-figure="merged"]')), part = name => row('1').querySelector(`[data-part="${name}"]`);
  part('toggle').click(); part('range-30d').click(); await settle();
  assert.match(textOf(row('1').querySelector('.view-error')), /^近 30 天的数字读取失败：.*下面是近 7 天的。 重新读取$/); assert.match(merged(), /合入的 PR 3 /);
  part('range-30d').click(); await settle(); assert.equal(reads(window), 2, 'the range that is already chosen asks again after a failure');
  status = 200; part('month-retry').click(); assert.equal(row('1').querySelector('.view-error'), null, 'the message goes while it is read'); await settle();
  assert.equal(reads(window), 3); assert.match(merged(), /合入的 PR 21/);
  part('range-30d').click(); await settle(); assert.equal(reads(window), 3, 'nothing to ask for when it is there');
});

test('the checks of the branch lead to the public board when there is one, and a gate nobody set up is said', async t => {
  const { row, cell } = await open(t, { health: [figures('1', { public_board_url: 'https://boards.example.test/boards/acme/one/' }), figures('2', { main_ci_status: 'unknown' })], integrations: [{ repository_id: '2', gate_state: 'none', stale: false }] });
  assert.equal(row('1').querySelector('[data-part="branch"]').href, 'https://boards.example.test/boards/acme/one/#ci');
  assert.equal(cell('2', 'branch'), '没有配置检查');
  const menu = id => row(id).querySelectorAll('.console-menu a, .console-menu button').map(item => [item.textContent, item.href]);
  assert.deepEqual(menu('1'), [['项目设置', '#/projects/1/basic'], ['打开公开看板', 'https://boards.example.test/boards/acme/one/'], ['停用…', undefined]]);
  assert.deepEqual(menu('2'), [['项目设置', '#/projects/2/basic'], ['公开看板：已关闭', '#/projects/2/integrations?tab=board'], ['停用…', undefined]]);
});

test('organizations have a heading only when there is more than one, and it folds', async t => {
  const rows = [project('1', { owner_id: '20', owner_login: '', full_name: 'old-name/first' }), project('2'), project('3', { owner_id: '20', owner_login: 'renamed', full_name: 'renamed/third' }), project('4', { owner_id: '30', owner_login: '', full_name: 'no-slash' })];
  const { root, row, state, draw, page } = await open(t, { rows });
  const groups = () => root().querySelectorAll('.project-group').map(group => [group.dataset.ownerId, textOf(group.querySelector('.project-group-title')), group.querySelectorAll('.project-list-row').map(line => line.dataset.repositoryId)]);
  assert.deepEqual(groups(), [['20', 'old-name 2', ['1', '3']], ['10', 'acme 1', ['2']], ['30', '所有者 30 1', ['4']]], 'the order of the server, each project once');
  assert.equal(textOf(row('2').querySelector('.project-about')), '私有', 'the heading says the organization');
  const fold = () => root().querySelectorAll('.project-group').find(group => group.dataset.ownerId === '20');
  fold().querySelector('button').click();
  assert.deepEqual([fold().querySelector('button').getAttribute('aria-expanded'), fold().querySelector('.project-rows').hidden], ['false', true]);
  await draw(); assert.equal(fold().querySelector('.project-rows').hidden, true, 'it stays folded after a new visit');
  // Sorted by what waits, the organizations would tear the order apart.
  page.run("location.hash = '#/projects?sort=waiting'"); state.waiting = { 2: 1, 4: 7 }; page.run('projectList.waitingAt = 0'); await draw();
  assert.deepEqual([groups(), root().querySelectorAll('.project-list-row').map(line => line.dataset.repositoryId)], [[], ['4', '2', '1', '3']]);
  state.rows = rows.slice(1, 2); page.run("location.hash = '#/projects'"); await draw();
  assert.deepEqual([groups(), textOf(row('2').querySelector('.project-about'))], [[], 'acme · 私有']);
});

test('filters live in the address, work on the whole list and start again from its first page', async t => {
  const rows = Array.from({ length: 105 }, (_, i) => project(String(1001 + i), { owner_id: i % 2 ? '20' : '10', owner_login: i % 2 ? 'northwind' : 'acme', full_name: `${i % 2 ? 'northwind' : 'acme'}/repo-${i}` }));
  const { root, page, ids, hash, draw, reads } = await open(t, { rows, hash: '#/projects?offset=50' });
  const paging = () => textOf(root().querySelector('.work-paging')), links = () => root().querySelectorAll('.work-paging a').map(link => link.href);
  assert.deepEqual([ids().length, links()], [50, ['#/projects', '#/projects?offset=100']]); assert.match(paging(), /51.*100.*105/);
  page.run("location.hash = '#/projects?offset=100'"); await draw(); assert.deepEqual([ids().length, links()], [5, ['#/projects?offset=50']]);

  const owner = root().querySelector('[data-project-filter="owner"]'); owner.value = '20'; owner.listeners.change[0]();
  assert.deepEqual([hash(), ids().length, links()], ['#/projects?owner=20', 50, ['#/projects?owner=20&offset=50']]);
  const search = root().querySelector('[data-part="search"]'); search.value = 'REPO-10'; search.listeners.input[0]();
  assert.equal(hash(), '#/projects?owner=20&q=REPO-10'); assert.deepEqual(ids(), ['1102', '1104'], 'repo-101 and repo-103; the others of that name belong to the first owner');
  assert.deepEqual(root().querySelectorAll('[data-work-chip]').map(chip => chip.dataset.workChip), ['owner'], 'the search stands in its own field');
  search.value = 'nothing'; search.listeners.input[0]();
  assert.match(textOf(root().querySelector('.console-state')), /没有符合条件的项目 清空筛选/);
  root().querySelector('.console-state button').click();
  assert.deepEqual([hash(), ids().length, search.value], ['#/projects', 50, '']);
  page.run("location.hash = '#/projects?offset=500&owner=10&health=bogus&sort=x'"); await draw();
  assert.match(textOf(root().querySelector('.console-state')), /这一页没有项目了 回到第一页/);
  assert.equal(root().querySelector('.console-state a').href, '#/projects?owner=10', 'unknown values are dropped');
  assert.equal(reads('GET /api/installations'), 3, 'one read per visit, none per filter');
});

test('everybody but a super administrator filters by the own role and sees no command of the platform', async t => {
  const as = (id, my_role, can_configure, can_write_tasks) => { const { private: _, access_gaps, permissions_stale, ...row } = project(id, { my_role, my_role_sources: ['manual'], can_configure, can_write_tasks }); return row; };
  const { root, row, ids, filter, page } = await open(t, { role: 'project_admin', rows: [as('1', 'project_admin', true, true), as('2', 'project_member', false, true), as('3', 'project_reader', false, false)] });
  assert.match(textOf(row('1').querySelector('.project-about')), /^acme 项目管理员 管理员手动授权$/);
  assert.deepEqual([root().querySelector('[data-part="sync"]'), root().querySelector('[data-project-filter="hidden"]'), root().querySelector('.project-synced').textContent], [null, null, '']);
  assert.deepEqual(row('1').querySelectorAll('.console-menu a, .console-menu button').map(item => item.textContent), ['项目设置', '公开看板：已关闭']);
  filter('role', 'member'); assert.deepEqual(ids(), ['2']);
  filter('role', 'reader'); assert.deepEqual(ids(), ['3']);
  filter('role', 'all'); assert.deepEqual(ids(), ['1', '2', '3']);
  assert.ok(!page.requests.some(request => /installations|integrations/.test(request)), 'none of the reads of a super administrator');
  assert.equal(root().querySelectorAll('[data-notice]').length, 0, 'permissions this reader is not told about are not "not checked yet"');
});

test('the counts of running tasks are read every five seconds, wait longer after a failure and stop where asking again is useless', async t => {
  let status = 200;
  const { page, state, cell, notice, poll, reads, settle } = await open(t, { rows: [project('1', { running_tasks: 1 })], respond: (method, url) => url === '/api/repositories' && status !== 200 ? [status, { error: 'unavailable' }] : null });
  // The end of the permission check replaces the signed-in user with a new reading of the same one: the page goes on.
  page.run('var clock = Date.now(); Date.now = () => clock; me = { ...me }');
  state.rows = [project('1', { running_tasks: 3 })]; await poll();
  assert.deepEqual([cell('1', 'running'), reads('GET /api/repositories')], ['3', 1]);
  status = 503; await poll(); assert.match(textOf(notice('activity')), /503 · unavailable。5 秒后重试/); assert.equal(cell('1', 'running'), '3', 'the last numbers stay');
  await poll(); assert.equal(reads('GET /api/repositories'), 2, 'the delay is waited out');
  page.run('clock += 5000'); await poll(); assert.match(textOf(notice('activity')), /10 秒后重试/);
  page.run('clock += 10000'); status = 200; await poll(); assert.equal(notice('activity'), null);
  status = 403; await poll(); assert.match(textOf(notice('activity')), /停止更新/);
  const before = reads('GET /api/repositories'); page.run('clock += 600000'); await poll(); assert.equal(reads('GET /api/repositories'), before, 'a 403 is not asked again');
  status = 200; notice('activity').querySelector('button').click(); await settle();
  assert.deepEqual([reads('GET /api/repositories'), notice('activity')], [before + 1, null]);
});

test('a line waits with its update until its menu is closed, and every line until a dialog is closed', async t => {
  const { page, state, row, cell, poll } = await open(t, { rows: [project('1')] });
  const menu = row('1').querySelector('.project-menu'), line = row('1'); menu.open = true;
  state.rows = [project('1', { running_tasks: 2 })]; await poll(); assert.equal(row('1'), line);
  menu.open = false; for (const listener of menu.listeners.toggle) listener({ type: 'toggle', target: menu });
  assert.deepEqual([row('1') === line, cell('1', 'running')], [false, '2']);
  // A dialog gives the focus back to the button it was opened from, so that button has to be there still.
  const held = row('1'); page.run("var box = element('dialog', ''); box.setAttribute('open', ''); $('editor').append(box)");
  const show = count => { page.run(`projectListView().rows[0].running_tasks = ${count}; projectListView().draw()`); return [row('1') === held, cell('1', 'running')]; };
  assert.deepEqual(show(5), [true, '2']); page.run('box.remove()'); assert.deepEqual(show(5), [false, '5']);
});

// #869: both checks run behind the list. A failure keeps the reading that was there, and says so with its time.
test('a failed check is stated with the time of the last reading until a later reading proves it over', async t => {
  let answer = [503, { error: 'github_unavailable' }];
  const old = { permissions_stale: true, permissions_checked_at: '2026-01-01T00:00:00.000Z' }, fresh = { permissions_stale: false, permissions_checked_at: '2026-01-02T00:00:00.000Z' };
  const { page, state, notice, settle, draw, reads } = await open(t, { rows: [project('1', old)], integrations: [{ repository_id: '1', gate_state: 'configured', checked_at: null, stale: true }], respond: (method, url) => method === 'POST' && url.endsWith('/check') ? answer : null });
  assert.match(textOf(notice('permissions')), /^GitHub 权限没有重新读到：503 · github_unavailable。上次读到是 2026-01-01 \d\d:00:00。 重新检查$/);
  assert.match(textOf(notice('integrations')), /没有重新读到：503 · github_unavailable。还没有读到过。 重新检查$/, 'no time is made up');
  assert.equal(reads('POST /api/installations/permissions/check'), 1, 'nothing repeats by itself');
  // The button asks once more; its answer replaces the rows and takes the statement away.
  answer = [200, { repositories: [project('1', fresh)], integrations: [{ repository_id: '1', gate_state: 'live', checked_at: '2026-01-02T00:00:00.000Z', stale: false }] }];
  notice('permissions').querySelector('button').click(); await settle();
  assert.deepEqual([notice('permissions'), page.run('window.gapRows')], [null, 1]); assert.ok(notice('integrations'));
  // The server checked the other one on its own meanwhile.
  state.rows = [project('1', fresh)]; state.integrations = [{ repository_id: '1', gate_state: 'live', checked_at: '2026-01-02T00:00:00.000Z', stale: false }]; await draw();
  assert.equal(notice('integrations'), null);
});

test('a check that answers after another account signed in changes nothing of its page', async t => {
  const late = Promise.withResolvers(); let checks = 0;
  const { page, state, root, draw, settle } = await open(t, { rows: [project('1', { permissions_stale: true })], integrations: [{ repository_id: '1', gate_state: 'live', stale: false }], respond: (method, url) => method === 'POST' && url === '/api/installations/permissions/check' ? (checks++, late.promise) : null });
  page.run('endSession()');
  assert.equal(root(), null, 'signing out takes the list away');
  state.rows = [project('7')]; page.run("me = { id: 'u2', role: 'super_admin' }; tab = 'projects'; location.hash = '#/projects'"); await draw();
  late.resolve([503, { error: 'github_unavailable' }]); await settle();
  assert.deepEqual([checks, root().querySelectorAll('.project-list-row').map(line => line.dataset.repositoryId), root().querySelectorAll('[data-notice]').length], [1, ['7'], 0]);
});

test('hidden repositories are a list of their own that can only be put back', async t => {
  const pending = Promise.withResolvers();
  const { root, row, ids, hash, settle, page } = await open(t, { hidden: [project('9')], respond: (method, url) => method === 'POST' ? [200, {}] : url === '/api/integrations' ? pending.promise : null });
  root().querySelector('[data-project-filter="hidden"]').click(); await settle();
  assert.deepEqual([hash(), ids(), textOf(root().querySelector('.project-summary'))], ['#/projects?hidden=1', ['9'], '1 个已隐藏的仓库']);
  assert.deepEqual([row('9').querySelectorAll('button').map(item => item.textContent), root().querySelector('.project-heads').hidden], [['恢复'], true]);
  // An answer meant for the other list changes neither this one nor its number.
  const asked = page.requests.length; pending.resolve([200, { integrations: [] }]); await settle();
  assert.deepEqual([ids(), page.requests.slice(asked).filter(request => request.startsWith('GET'))], [['9'], []]);
  row('9').querySelector('button').click(); await settle();
  assert.deepEqual([page.requests.at(-1), page.run('window.started')], ['POST /api/installations/9/restore', 1]);
});

test('a failed read is an error that reads again, not an empty list', async t => {
  let status = 500;
  const { root, ids, settle, draw, notice } = await open(t, { respond: (method, url) => url === '/api/installations' && status !== 200 ? [status, { error: 'upstream' }] : null });
  const state = root().querySelector('.console-state');
  assert.deepEqual([state.getAttribute('role'), state.querySelector('h2').textContent], ['alert', '项目列表读取失败']); assert.match(textOf(state), /500 · upstream。这不是空列表/);
  status = 200; state.querySelector('button').click(); await settle(); assert.deepEqual(ids(), ['1', '2']);
  // A later failure keeps what is shown and says how old it is, unless it was nothing: then the failure is the answer.
  status = 500; await draw(); assert.deepEqual(ids(), ['1', '2']); assert.match(textOf(notice('list')), /500 · upstream/);
  const none = await open(t, { rows: [], respond: (method, url) => url === '/api/installations' && status !== 200 ? [status, { error: 'upstream' }] : null });
  status = 200; await none.draw(); assert.match(textOf(none.root().querySelector('.console-state')), /^还没有仓库/);
  status = 500; await none.draw();
  assert.match(textOf(none.root().querySelector('.console-state')), /^项目列表读取失败/); assert.equal(textOf(none.root().querySelector('.project-summary')), '');
});

// #945: the read that follows the permission check of a sign-in failed; the notice at the top of the page owns its retry.
test('an empty list whose read failed after the permission check says so, without a second retry', async t => {
  const { root, state, page, poll, draw } = await open(t, { role: 'project_admin', rows: [] });
  page.run("showProjectsUnread(new Error('500 · fixture_unavailable'))");
  const shown = () => root().querySelector('.project-rows .console-state');
  assert.match(textOf(shown()), /^项目列表读取失败 500 · fixture_unavailable。权限核验已完成，点页面上方的/); assert.equal(shown().querySelector('button'), null);
  assert.equal(textOf(root().querySelector('.project-summary')), '', 'nobody knows yet that there are 0 projects');
  await poll(); assert.match(textOf(shown()), /^项目列表读取失败/, 'the counts that are read every five seconds do not take it away');
  page.run('repositoriesUnreadOwner = me.id'); state.rows = [project('1')]; await draw(); assert.deepEqual([shown(), page.run('repositoriesUnreadOwner')], [null, null], 'a good read is the recovery');
  page.run("showProjectsUnread(new Error('500'))"); assert.equal(root().querySelectorAll('.project-list-row').length, 1, 'projects that are known stay');
});

test('an empty list says why', async t => {
  const empty = async options => textOf((await open(t, { rows: [], ...options })).root().querySelector('.console-state') || { textContent: '' });
  assert.match(await empty({}), /^还没有仓库 安装 GitHub App 后/);
  assert.match(await empty({ hash: '#/projects?hidden=1' }), /^没有已隐藏的仓库/);
  assert.match(await empty({ role: 'project_admin' }), /^已登录，还没有你能管理的项目/);
  assert.equal(await empty({ role: 'project_admin', pending: [{ id: '5', full_name: 'acme/new' }] }), '', 'a repository that waits to be started is not "none"');
  assert.match(await empty({ role: 'project_admin', respond: (method, url) => url === '/api/identity' ? [500, { error: 'identity_unavailable' }] : null }), /identity_unavailable/);
});

test('repositories nobody started stand below the list of everyone who cannot start them from it', async t => {
  const { root, filter, page, draw } = await open(t, { role: 'project_admin', rows: [project('1')], pending: [{ id: '1', full_name: 'acme/project-1' }, { id: '5', full_name: 'acme/new' }] });
  const group = () => root().querySelector('.project-after .project-pending-group');
  assert.deepEqual(group().querySelectorAll('.project-pending-row').map(line => line.dataset.name), ['acme/new'], 'a started one is not among them');
  assert.match(textOf(root().querySelector('.project-summary')), /^1 个项目 1 个仓库未启动/);
  filter('role', 'reader'); assert.equal(group(), null, 'a filter asks for projects');
  page.run("location.hash = '#/projects'"); await draw(); assert.ok(group());
});
