// The page of one task: its time line in order, how it stands now, one main action, one box for more instructions, and
// the panes that only show what there is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsoleShell } from '../../fixtures/console-shell.mjs';
import { explainFailure } from '../../../dist/agent/failures.js';

const day = '2026-12-19T', at = time => `${day}${time}:00.000Z`;
const text = node => [node.textContent, ...node.children.map(text)].filter(Boolean).join(' ');
const run = (run_id, role, state, started, ended, extra = {}) => ({ run_id, role, name: { dev: 'Developer', reviewer: 'Reviewer' }[role] || role, state, title: role, started_at: at(started), ended_at: ended && at(ended), history_steps: [], steps_loaded: true, ...extra });
const task = (status, error_code = null, extra = {}) => ({ id: 't9', repository_id: '101', full_name: 'acme/app', kind: 'task.request', object_number: 7, target: { type: 'issue', number: 7 }, status, error_code, error_cause: explainFailure(error_code, status),
  phase: 'model', summary: 'Rotate the key', priority: 'P2', attempt: 1, queue_seq: 1, created_at: at('06:00'), updated_at: at('09:00'), ...extra });
const entry = (kind, time, extra = {}) => ({ id: `${kind}-${time}`, kind, at: at(time), actor: { by: 'self', name: null }, ...extra });
const detailOf = (value, entries = [], extra = {}) => ({ task: value, role_runs: [], can_manage: true, publications: [], activity: { entries, truncated: false }, ...extra });

/** The page of task t9. `answers` may be changed between two reads; `sent` lists what the page posted. */
function open(t, answers) {
  const sent = [];
  const page = loadConsoleShell((method, path, body) => {
    if (method === 'POST') { sent.push([path, body]); return answers.post?.(path) || [200, {}]; }
    if (path === '/api/tasks/t9') return [200, answers.detail];
    if (path === '/api/tasks/t9/logs') return [200, { logs: answers.logs || [], log_page: { has_older: false, has_newer: false } }];
    if (path === '/api/tasks/t9/progress') return answers.progress ? [200, answers.progress] : [404, {}];
    if (path === '/api/tasks/t9/delivery-summary') return answers.summary ? [200, answers.summary] : [404, {}];
    return [404, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section', ''); history.replaceState = (_state, _title, hash) => { location.hash = hash; };");
  t.after(() => page.run('taskView.close(); clearTimeout(taskTimer);'));
  const settle = code => page.run(`(async () => { await ${code}; clearTimeout(taskTimer); })()`);
  return { page, sent, settle, open: () => settle("openTask('t9')"), refresh: () => settle('refreshTask()'),
    titles: () => page.$('role-runs-list').children.map(node => node.dataset.runId ? 'run ' + node.dataset.runId : node.querySelector('.task-entry-title').textContent),
    entry: key => page.$('role-runs-list').children.find(node => node.dataset.entry === key),
    button: (id, name) => page.$(id).querySelectorAll('button').find(node => node.textContent === name) };
}
/** How a task stands, as its title and lines. */
const now = (page, detail, more = {}) => JSON.parse(page.run(`JSON.stringify((({ title, lines, tone }) => ({ title, lines, tone }))(taskEntries(${JSON.stringify(detail)}, ${JSON.stringify(more)}).now))`));

test('the time line puts people, events, role runs and GitHub writes in one order and says each thing once', async t => {
  const detail = detailOf(task('failed', 'model_not_available'), [
    entry('created', '06:00'),
    entry('steering', '06:20', { guidance_id: 'g', text: 'Keep the error codes.', state: 'absorbed', role: 'dev', state_at: at('06:25'), reply: 'They stay.' }),
    entry('stopped', '06:41', { status: 'retry_wait', code: 'model_unavailable', cause: 'external', label: '外部服务或网络波动' }),
    entry('stopped', '06:50', { status: 'retry_wait', code: 'model_unavailable', cause: 'external', label: '外部服务或网络波动' }),
    entry('stopped', '06:55', { status: 'retry_wait', code: 'model_unavailable', cause: 'external', label: '外部服务或网络波动' }),
    entry('priority', '07:00', { actor: { by: 'user', name: 'lina' }, from: 'P2', to: 'P1', reason: 'release' }),
    entry('retried', '07:05', { actor: { by: 'user', name: null } }),
    entry('published', '07:30', { what: 'comment', url: 'https://github.com/acme/app/issues/7#c1' }), entry('published', '07:31', { what: 'label', url: null }),
    entry('stopped', '08:00', { status: 'failed', code: 'model_not_available', cause: 'model', label: '模型服务或模型配置' }),
  ], { role_runs: [run('r1', 'dev', 'failed', '06:10', '06:40'), run('r2', 'reviewer', 'completed', '07:10', '07:20')],
    dispatch: [{ event_id: 'e1', relation: 'created', summary: 'Issue opened', created_at: at('05:59') }, { event_id: 'e2', relation: 'follow_up', summary: 'New comment', reason: 'about the same key', created_at: at('07:08') }] });
  const answers = { detail, summary: { delivery_summary: { milestones: [{ key: 'plan', at: at('06:15'), summary: 'Two keys at once', items: ['src/a.ts'] }, { key: 'steering', at: at('06:20'), summary: 'Keep the error codes.' }] } } };
  const f = open(t, answers); await f.open();
  assert.deepEqual(f.titles(), ['你创建了任务', 'run r1', '方案已定', '你补充了要求', '停下：外部服务或网络波动（model_unavailable）', 'lina 把优先级从 P2 改成 P1', '有人让任务继续执行', '任务收到新的事件', 'run r2', '发布到 GitHub：评论、标签', '任务失败：模型服务或模型配置（model_not_available）']);
  const line = key => text(f.entry(key));
  assert.match(line('created'), /Issue opened/);
  assert.match(line('steering-06:20'), /Keep the error codes\. .*Developer 在 .* 确认：They stay\./);
  assert.match(line('priority-07:00'), /原因：release/);
  assert.match(line('event:e2'), /New comment 原因：about the same key/);
  assert.match(text(f.entry('now')), /任务失败：模型服务或模型配置（model_not_available） .*打开模型设置/);
  // The stop that follows the message is not told again by the run before it; the same stop three times is one entry.
  assert.match(line('stopped-06:41'), /同样的停顿共 3 次/);
  assert.deepEqual(f.entry('published-07:30').querySelectorAll('a').map(node => node.href), ['https://github.com/acme/app/issues/7#c1']);

  // A poll that brings nothing new keeps every node, so a focused button stays; a changed entry is drawn anew.
  const before = [...f.page.$('role-runs-list').children];
  await f.refresh();
  assert.ok(before.every((node, index) => node === f.page.$('role-runs-list').children[index]));
  detail.activity.entries[1].reply = 'They stay as they are.';
  await f.refresh();
  assert.equal(f.page.$('role-runs-list').children[0], before[0]);
  assert.match(line('steering-06:20'), /They stay as they are\./);

  f.page.run("setLocale('en')"); await f.refresh();
  assert.deepEqual(f.titles().filter(title => !title.startsWith('run ')), ['You created the task', 'Plan decided', 'You added instructions', 'Stopped: an outside service or the network (model_unavailable)', 'lina changed the priority from P2 to P1', 'Someone let the task continue',
    'The task was given a new event', 'Published to GitHub: comment, labels', 'The task failed: the model service or its settings (model_not_available)']);
});

test('a stop right after a run is written into that run, and the last one only says how the task stands', async t => {
  const again = at => entry('stopped', at, { status: 'retry_wait', code: 'model_unavailable', cause: 'external', label: '外部服务或网络波动' });
  const answers = { detail: detailOf(task('running'), [again('06:41')],
    { role_runs: [run('r1', 'dev', 'failed', '06:10', '06:40'), run('r2', 'dev', 'running', '06:45', null)], role_flow: { active_role: 'dev', stages: [] } }) };
  const f = open(t, answers); await f.open();
  assert.deepEqual(f.titles().slice(0, 3), ['任务已创建', 'run r1', 'run r2']);
  assert.equal(f.page.$('role-runs-list').children[1].querySelector('.role-run-stop').textContent, '停下：外部服务或网络波动（model_unavailable）');
  // Only the run that goes on is open, and the line under the title names its role.
  assert.deepEqual(f.page.$('role-runs-list').querySelectorAll('.role-run-fold').map(node => !!node.open), [false, true]);
  assert.match(text(f.page.$('task-badges')), /Developer 正在处理/);
  // The same stop again before the next run is counted there; it does not become an entry that leaves the first one out.
  answers.detail.activity.entries.push(again('06:42'), again('06:43')); await f.page.run('refreshTask()');
  assert.deepEqual(f.titles().slice(0, 3), ['任务已创建', 'run r1', 'run r2']);
  assert.match(f.page.$('role-runs-list').children[1].querySelector('.role-run-stop').textContent, /^停下：外部服务或网络波动（model_unavailable） · 同样的停顿共 3 次/);
});

test('how a task stands comes from its status, its cause and what was recorded, never from a guess', () => {
  const page = loadConsoleShell(), sub = (events, extra) => ({ id: 's', events, hints: {}, state: 'active', timeout_at: Date.parse(at('10:00')), ...extra });
  const title = (value, extra) => now(page, detailOf(value, [], extra)).title;
  assert.equal(title(task('queued')), '排队中，轮到后自动开始');
  // #476: a preempted task keeps its ticket and its attempts.
  assert.deepEqual(now(page, detailOf(task('queued', 'preempted_by_priority', { queue_seq: 12 }))).lines, ['保留排队序号 12，有空位后自动继续，不消耗重试次数。']);
  assert.equal(title(task('queued', 'maintenance_paused')), '系统更新，任务暂时停下');
  assert.equal(title(task('waiting_event'), { event_subscriptions: [sub(['workflow_run'], { hints: { branch: 'main' } })] }), '正在等待：workflow_run · branch=main');
  assert.match(title(task('waiting_event'), { event_subscriptions: [sub([], { hints: { scheduled: true } })] }), /^等到 .* 自动继续$/);
  assert.equal(title(task('waiting_pr_head', 'pr_head_pending')), '等 GitHub 更新 PR');
  assert.equal(title(task('waiting_configuration', 'repository_has_no_commit')), '仓库还没有提交，推送第一个提交后自动继续');
  assert.equal(title(task('paused', 'bot_pr_author_changed')), 'PR 的作者变了，需要管理员确认');
  assert.equal(title(task('running')), '正在执行');
  assert.match(now(page, detailOf(task('running'))).lines[0], /读不到角色记录/);
  // Only a call on record is what the role does now; the server's words for a phase without one are not.
  const doing = (kind, words) => now(page, detailOf(task('running')), { progress: { current_action: { kind, text: words } } }).lines.at(-1);
  assert.equal(doing('command', '运行命令：npm test'), '当前动作：运行命令：npm test');
  assert.match(doing('working', '正在理解任务'), /读不到角色记录/);
  assert.equal(title(task('failed')), '任务失败，没有记录原因');
  assert.equal(title(task('failed', 'new_code', { error_cause: null })), '任务失败：new_code');
  assert.equal(title(task('publishing')), '正在发布到 GitHub');
  assert.equal(title(task('succeeded')), '已完成');

  // What the project controller wrote down when it stopped is told in its words, not as a kind of cause.
  const asked = { reason: 'The rule is not in the issue.', help_from: 'product owner', resume_condition: 'one rule is chosen' };
  const stop = code => entry('stopped', '08:00', { status: code === 'manager_needs_help' ? 'needs_help' : 'retry_wait', code, cause: 'task_changed', label: '任务条件已变化', asked });
  const help = detailOf(task('needs_help', 'manager_needs_help'), [stop('manager_needs_help')]);
  assert.deepEqual(now(page, help), { tone: 'warning', title: 'Project controller 请人帮忙', lines: ['The rule is not in the issue.', '需要：product owner', '继续的条件：one rule is chosen'] });
  const nodes = value => page.run(`taskEntryNode(taskEntries(${JSON.stringify(value)}, {}).now)`).querySelectorAll('a').map(node => [node.textContent, node.href]);
  assert.deepEqual(nodes(help), [['去待处理里回答', '#/inbox?item=task%3At9']]);
  assert.deepEqual(nodes({ ...help, can_manage: false }), []);
  const later = now(page, detailOf(task('retry_wait', 'manager_deferred', { next_run_at: at('09:30') }), [stop('manager_deferred')]));
  assert.equal(later.title, 'Project controller 决定稍后再继续');
  assert.match(later.lines.at(-1), /^下次重试：/);
});

test('one main action, and the rest in the menu beside it', () => {
  const page = loadConsoleShell();
  const shown = (value, detail = {}) => {
    page.run(`renderTaskHeader(${JSON.stringify(value)}, ${JSON.stringify({ can_manage: true, ...detail })})`);
    const host = page.$('task-actions'), menu = host.querySelector('nav');
    return [host.children.filter(node => !node.contains(menu)).map(node => node.textContent), menu.children.map(node => node.textContent)];
  };
  assert.deepEqual(shown(task('running')), [['暂停'], ['取消任务…', '刷新']]);
  assert.deepEqual(shown(task('paused', 'user_pause', { stopped: { by: 'self', name: null, at: at('08:00') } })), [['继续执行'], ['定时继续…', '取消任务…', '刷新']]);
  assert.deepEqual(shown(task('failed', 'model_unavailable')), [['重试'], ['刷新']]);
  assert.deepEqual(shown(task('pr_opened', null, { result: { pr_url: 'https://github.com/acme/app/pull/8' } })), [['打开 PR'], ['刷新']]);
  // Someone who may only read gets no action that changes the task.
  for (const value of [task('running'), task('paused', 'user_pause'), task('failed', 'model_unavailable')]) assert.deepEqual(shown(value, { can_manage: false }), [[], ['刷新']]);
});

test('the one box for instructions sends them to the running role and keeps a message that was not sent', async t => {
  let status = 503;
  const answers = { detail: detailOf(task('running')), post: () => status === 503 ? [503, { error: 'unavailable' }] : [201, { guidance_id: 'g1' }] };
  const f = open(t, answers); await f.open();
  const input = f.page.$('task-guidance-input'), submit = () => f.page.run("$('task-guidance-form').listeners.submit[0]({ preventDefault() {} })");
  assert.equal(f.page.$('task-guidance').hidden, false);
  await submit();
  assert.deepEqual([f.sent.length, f.page.$('task-guidance-status').textContent], [0, '请先写下要补充的要求']);
  input.value = '  Add a test.  '; await submit();
  assert.match(f.page.$('task-guidance-status').textContent, /503/);
  assert.equal(input.value, '  Add a test.  ');
  status = 201; await submit(); f.page.run('clearTimeout(taskTimer)');
  assert.deepEqual(f.sent.at(-1), ['/api/tasks/t9/steering', { instruction: 'Add a test.' }]);
  assert.deepEqual([input.value, f.page.$('task-guidance-status').textContent], ['', '已发送']);
  // While nothing runs the hint says when a role will see it.
  answers.detail = detailOf(task('paused', 'user_pause')); await f.refresh();
  assert.match(f.page.$('task-guidance-hint').textContent, /任务继续后/);
  for (const detail of [{ ...detailOf(task('running')), can_manage: false }, detailOf(task('succeeded'))]) {
    answers.detail = detail; await f.refresh();
    assert.equal(f.page.$('task-guidance').hidden, true);
    input.value = 'late'; await submit();
    assert.equal(f.sent.length, 2);
  }
});

test('a pane without content has no tab, the address keeps the pane and an unchanged poll leaves it alone', async t => {
  const answers = { detail: detailOf(task('succeeded')) }, f = open(t, answers);
  f.page.run("me = { id: 'u' }; syncConsoleShell = () => {}; location.hash = '#/tasks/t9?tab=changes'");
  await f.settle("startTaskDetailSession('t9')");
  const tab = key => f.page.$('task-tabs').querySelectorAll('button').find(node => node.dataset.taskTab === key), shown = () => ['task-layout', 'task-changes', 'task-records'].filter(id => !f.page.$(id).hidden);
  assert.equal(tab('changes').hidden, true);
  assert.deepEqual(shown(), ['task-layout'], 'an empty pane falls back to the time line');

  answers.progress = { stages: [{ key: 'code', state: 'done' }], files: { changed: ['src/a.ts'], proposed: ['src/a.ts', 'src/b.ts'] } };
  await f.refresh();
  assert.deepEqual([tab('changes').hidden, shown()], [false, ['task-changes']]);
  assert.deepEqual(f.page.$('task-progress').querySelectorAll('li').filter(node => node.dataset.fileState).map(node => [text(node), node.dataset.fileState]), [['src/a.ts', 'changed'], ['src/b.ts', 'proposed']]);
  const files = f.page.$('task-progress').children[1];
  await f.refresh();
  assert.equal(f.page.$('task-progress').children[1], files);

  tab('records').click();
  assert.deepEqual([f.page.run('location.hash'), shown(), tab('records').getAttribute('aria-pressed')], ['#/tasks/t9?tab=records', ['task-records'], 'true']);
  tab('').click();
  assert.equal(f.page.run('location.hash'), '#/tasks/t9');
});

test('opening a running task again keeps the box for the running command', async t => {
  const answers = { detail: detailOf(task('running'), [], { role_runs: [run('r1', 'dev', 'running', '06:10', null)] }) }, f = open(t, answers);
  await f.open();
  const box = f.page.$('timeline-command');
  assert.ok(f.page.$('role-runs-list').contains(box), 'the output of the command sits in the run that started it');
  await f.open();
  assert.ok(f.page.$('role-runs-list').contains(box));
  answers.detail = detailOf(task('succeeded'), [], { role_runs: [run('r1', 'dev', 'completed', '06:10', '06:20')] });
  await f.refresh();
  assert.equal(box.parentElement, f.page.$('task-layout'));
});

test('a task from before the role runs shows its entries and then its log', async t => {
  const logs = [['submitted', { actor: 'u-1', source: 'console', instruction: 'Use B.' }], ['absorbed', { role: 'dev', actor: 'role:dev', source: 'executing_role_reply', instruction: 'Use B.', summary: 'B it is.' }]]
    .map(([phase, data], index) => ({ id: 'l' + index, created_at: at('07:0' + index), content: JSON.stringify({ type: 'steering', phase, ...data }) }));
  const f = open(t, { detail: detailOf(task('succeeded')), logs }); await f.open();
  assert.deepEqual(f.titles(), ['任务已创建', '已完成']);
  assert.equal(f.page.$('task-error').childElementCount, 0);
  const shown = text(f.page.$('timeline'));
  for (const label of ['运行中指导', '已提交', '执行角色已吸收', 'Use B.', '操作者：u-1', '来源：控制台', '操作者：角色 dev', '来源：执行角色回复', 'B it is.']) assert.ok(shown.includes(label), label);
});
