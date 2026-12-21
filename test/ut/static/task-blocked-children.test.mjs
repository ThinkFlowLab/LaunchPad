import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #1285: when every unreturned child waits on the project computer or its configuration, the parent used to show only
// "automatically continues when any result arrives". The summary now names each child's status, error code and recovery.
// The aggregate cause and settings destination must come from each child's failure cause (status + error code), so a
// model/repository wait never opens the wrong settings page and disagreeing children fall back to the child entries.
const scripts = ['static/app/states.js', 'static/app/state.js', 'static/app/api.js', 'static/app/addresses.js', 'static/views.js'];
const child = (id, status, error_code, recovery) => ({ id, status, error_code, recovery });
const task = (blocked, error_cause = null) => ({
  id: 'parent', repository_id: '101', status: 'waiting_coordination', error_code: 'task_children_pending',
  summary: 'Parent task', error_cause: error_cause || { cause: blocked?.cause || null, label: blocked?.label || '', action: blocked?.action || '' },
  structured: { contract: { goal: 'Parent task', criteria: [] }, children: { blocked } },
});
const block = (children, { cause = null, destination = null, mixed = false, label = '子任务分别等待不同原因',
  action = '请打开子任务查看各自的阻塞原因；条件恢复后子任务会自动继续。' } = {}) => ({
  count: children.length, statuses: [...new Set(children.map(item => item.status))], error_codes: children.map(item => item.error_code),
  cause, destination, mixed, label, action, children,
});

test('#1285: an all-waiting parent lists each child, derives its settings entry and does not rebuild unchanged polls', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  const environment = task(block([
    child('c-env', 'waiting_environment', 'fixture_tool_scope_denied', '环境或外部条件恢复后子任务会自动继续。'),
    child('c-config', 'waiting_configuration', 'model_not_configured', '按子任务说明修正模型配置后子任务会自动继续。'),
  ], { cause: 'environment', destination: { section: 'machine', caption: '检查项目电脑' }, label: '子任务等待项目电脑或运行环境',
    action: '检查项目电脑或运行环境，并打开子任务查看各自的阻塞原因；条件恢复后子任务会自动继续。' }));
  page.run(`renderTaskSummaryBody(${JSON.stringify(environment)}, {})`);
  const box = page.$('task-fault-box');
  assert.equal(box.hidden, false);
  assert.equal(box.classList.contains('task-blocked-callout'), true);
  assert.equal(box.children[0].textContent, '子任务阻塞原因：');
  assert.equal(box.children[1].textContent, '子任务等待项目电脑或运行环境（2 个子任务）');
  const rows = box.children[2].children;
  assert.equal(box.children[2].className, 'task-blocked-children');
  assert.deepEqual(rows.map(item => item.children[0].tagName), ['BUTTON', 'BUTTON']);
  assert.deepEqual(rows.map(item => item.children[0].textContent), ['子任务 c-env', '子任务 c-config']);
  assert.deepEqual(rows.map(item => item.children[1].textContent), [
    ' · 等待环境 · fixture_tool_scope_denied · 环境或外部条件恢复后子任务会自动继续。',
    ' · 配置待补 · model_not_configured · 按子任务说明修正模型配置后子任务会自动继续。',
  ]);
  assert.match(box.children[3].textContent, /检查项目电脑或运行环境/);
  assert.deepEqual(JSON.parse(JSON.stringify(page.run(`taskConfigurationDestination(${JSON.stringify(environment)})`))), { section: 'machine', caption: '检查项目电脑' });

  // The poll redraws the same aggregate object: the focusable child button must survive until the content changes.
  const button = rows[0].children[0];
  page.run(`renderTaskSummaryBody(${JSON.stringify(environment)}, {})`);
  assert.equal(page.$('task-fault-box').children[2].children[0].children[0], button);
  const changed = structuredClone(environment);
  changed.structured.children.blocked.children[0].recovery = '等待环境恢复后子任务会自动继续。';
  page.run(`renderTaskSummaryBody(${JSON.stringify(changed)}, {})`);
  assert.notEqual(page.$('task-fault-box').children[2].children[0].children[0], button);
  assert.match(page.$('task-fault-box').children[2].children[0].children[1].textContent, /等待环境恢复/);
});

test('#1285: recovery follows the real child causes and mixed causes stay neutral', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  const configuration = task(block([child('c-role', 'waiting_configuration', 'role_configuration_changed', '按子任务说明修正配置后子任务会自动继续。')],
    { cause: 'role_configuration', destination: { section: 'roles', caption: '打开角色配置' }, label: '子任务等待配置', action: '按子任务说明修正项目、角色或集成配置；条件满足后子任务会自动继续。' }));
  assert.deepEqual(JSON.parse(JSON.stringify(page.run(`taskConfigurationDestination(${JSON.stringify(configuration)})`))), { section: 'roles', caption: '打开角色配置' });
  page.run(`renderTaskSummaryBody(${JSON.stringify(configuration)}, {})`);
  assert.match(page.$('task-fault-box').children[1].textContent, /子任务等待配置/);

  const model = task(block([child('c-model', 'waiting_configuration', 'model_not_configured', '按子任务说明修正模型配置后子任务会自动继续。')],
    { cause: 'model', destination: { section: 'model', caption: '打开项目模型配置' }, label: '子任务等待模型配置', action: '按子任务说明修正项目模型配置；条件满足后子任务会自动继续。' }));
  assert.deepEqual(JSON.parse(JSON.stringify(page.run(`taskConfigurationDestination(${JSON.stringify(model)})`))), { section: 'model', caption: '打开项目模型配置' });

  // Repository-class waits have no settings page; the parent offers the child entries instead of guessing one.
  const repository = task(block([child('c-repo', 'waiting_configuration', 'repository_has_no_commit', '按子任务说明修正仓库内容或规则后子任务会自动继续。')],
    { cause: 'repository', label: '子任务等待仓库内容或规则修正', action: '按子任务说明修正仓库内容或规则；条件满足后子任务会自动继续。' }));
  assert.equal(page.run(`taskConfigurationDestination(${JSON.stringify(repository)})`), null);
  page.run(`renderTaskHeader(${JSON.stringify(repository)}, {}); renderTaskSummaryBody(${JSON.stringify(repository)}, {})`);
  assert.equal(page.$('task-actions').children[0].textContent, '查看子任务');
  assert.match(page.$('task-fault-box').children[1].textContent, /仓库内容或规则/);

  const mixed = task(block([
    child('c-model', 'waiting_configuration', 'model_not_configured', '按子任务说明修正模型配置后子任务会自动继续。'),
    child('c-repo', 'waiting_configuration', 'repository_has_no_commit', '按子任务说明修正仓库内容或规则后子任务会自动继续。'),
  ], { mixed: true }));
  assert.equal(page.run(`taskConfigurationDestination(${JSON.stringify(mixed)})`), null);
  page.run(`renderTaskHeader(${JSON.stringify(mixed)}, {}); renderTaskSummaryBody(${JSON.stringify(mixed)}, {})`);
  assert.equal(page.$('task-actions').children[0].textContent, '查看子任务');
  assert.equal(page.$('task-fault-box').children[1].textContent, '子任务分别等待不同原因（2 个子任务）');

  // A sibling that can still return keeps the ordinary wait-first contract: no aggregate child list is invented.
  const ordinary = task(null);
  page.run(`renderTaskSummaryBody(${JSON.stringify(ordinary)}, {})`);
  assert.equal(page.$('task-fault-box').hidden, false);
  assert.equal(page.$('task-fault-box').children[0].textContent, '异常原因：');
  assert.equal(page.$('task-fault-box').classList.contains('task-blocked-callout'), false);
  assert.equal(page.run(`taskConfigurationDestination(${JSON.stringify(ordinary)})`), null);
});

test('#1285: the progress sentence keeps only the short aggregate label while the callout owns the action', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  const blocked = block([child('c-role', 'waiting_configuration', 'role_configuration_changed', '按子任务说明修正配置后子任务会自动继续。')],
    { cause: 'role_configuration', destination: { section: 'roles', caption: '打开角色配置' }, label: '子任务等待配置', action: '按子任务说明修正项目、角色或集成配置；条件满足后子任务会自动继续。' });
  // The server keeps error_cause.action empty for the parent; the callout still carries the full advice.
  const waiting = task(blocked, { cause: 'role_configuration', label: '子任务等待配置', action: '' });
  assert.equal(page.run(`liveText(${JSON.stringify(waiting)})`), '已暂停：等待协调 · 子任务等待配置（task_children_pending）。');
  assert.equal(page.run(`taskNextStep(${JSON.stringify(waiting)}, null)`), '已暂停（等待协调）：子任务等待配置。');
  page.run(`renderTaskSummaryBody(${JSON.stringify(waiting)}, {})`);
  assert.match(page.$('task-fault-box').children[3].textContent, /按子任务说明修正项目、角色或集成配置/);
});

describe('task-goal-text', () => {
  // #1106: a review task's goal quotes the pull request body. The task view kept it on one line and showed the bot's hidden
  // `<!-- dept-bot:… -->` marker, which GitHub never shows. The goal now keeps its line breaks and leaves HTML comments out.
  const scripts = ['static/app/state.js', 'static/app/api.js', 'static/views.js'];

  test('#1106: the task goal keeps its line breaks and leaves out HTML comments such as the bot markers', () => {
    const page = loadConsole(scripts, async () => [200, {}]);
    const goal = 'review.pr: Fix add. Requested result: ## What changed\n\nAdd rejects negatives.   \n\n\n\n### Tests\n\n```\nnpm test\n```\n\n<!-- dept-bot:'
      + 'a'.repeat(48) + ' -->\n\n<!-- dept-bot:' + 'b'.repeat(48) + ' -->';
    page.run(`renderTaskSummaryBody({ id: 't', status: 'running', summary: 'Fix add', structured: { contract: { goal: ${JSON.stringify(goal)}, criteria: [] } } }, {})`);
    const [label, text] = page.$('task-goal-box').children[0].children;
    assert.equal(label.textContent, '任务目标：');
    // The span is the one styled white-space: pre-wrap (static/views.css), so the breaks show as written.
    assert.equal(text.className, 'task-goal-text');
    assert.equal(text.textContent, 'review.pr: Fix add. Requested result: ## What changed\n\nAdd rejects negatives.\n\n### Tests\n\n```\nnpm test\n```');
    // A comment the stored goal cut off ends the text; a goal that is only a comment falls back to the task's own label.
    assert.equal(page.run(`goalText('Body\\n<!-- dept-bot:abc')`), 'Body');
    assert.equal(page.run(`goalText('<!-- dept-bot:abc -->')`), '');
    assert.equal(page.run(`goalText('a <b> c')`), 'a <b> c');
  });
});

describe('task-preemption-status', () => {
  // #476: a task preempted by a higher priority one is queued again, keeps its queue ticket and does not spend an attempt.
  // The console must explain that instead of showing a bare error code (or the generic queue line) as the reason.
  const preempted = caption => ({ id: 'task-1', repository_id: '101', status: 'queued', error_code: 'preempted_by_priority', queue_seq: 12,
    summary: 'Docs task', error_detail: caption, error_cause: { cause: 'task_changed', label: '任务条件已变化', action: caption, automatic: true } });

  test('#476: a preempted task says it kept its queue ticket and its retry budget', () => {
    const page = loadConsole(scripts, async () => [200, {}]);
    const text = page.run(`liveText(${JSON.stringify(preempted('被更高优先级任务抢占，保留原排队序号、不消耗重试'))})`);
    assert.match(text, /更高优先级/);
    assert.match(text, /排队序号/);
    assert.match(text, /不消耗重试/);
    // `queue_seq` is a monotonic ticket, not the current position: a queue holding a few tasks would make "第 12 位" lie.
    assert.match(text, /原排队序号 12/);
    assert.doesNotMatch(text, /第 12 位/);
    // The task card names the same reason where it shows a fault, instead of the raw error code.
    assert.equal(page.run('taskErrorText("preempted_by_priority")'), '被更高优先级任务抢占，保留原排队序号、不消耗重试');
    // A plain queued task, and a task waiting for another reason, keep their existing wording.
    const plain = { ...preempted(null), error_code: null, error_cause: null };
    assert.equal(page.run(`liveText(${JSON.stringify(plain)})`), '排队中，等待这个仓库的虚拟电脑空闲…');
    assert.equal(page.run('taskErrorText("model_unavailable")'), 'model_unavailable');
    // The next-step line in the same view says what happened too, instead of the plain queue wait (a task that only
    // gave up its slot keeps its place, not its turn at the front of a fresh queue).
    const next = page.run(`taskNextStep(${JSON.stringify(preempted(null))},null,null)`);
    assert.match(next, /更高优先级/);
    assert.match(next, /原排队序号 12/);
    assert.equal(page.run(`taskNextStep(${JSON.stringify({...preempted(null),error_code:null,error_cause:null})},null,null)`), '排队中：等这个仓库的项目电脑空闲后开始。');
  });
});

describe('task-create-error-copy', () => {
  // #527: this page formats its own request failures through static/task-create.js's taskCreationRequestError, in both
  // languages. A kind it can name is a dictionary phrase; anything else keeps the status and, only when the service's
  // code is a short ASCII identifier, that code — never the service's prose, which can be Chinese on an English page.
  const cjk = /[\u4e00-\u9fff]/;

  function page(locale) {
    const console = loadConsole(['static/task-create.js'], () => [200, {}]);
    console.run(`setLocale(${JSON.stringify(locale)})`);
    return console;
  }
  const message = (locale, expression) => page(locale).run(`taskCreationRequestError(${expression})`);

  const cancelled = `(() => { const err = new Error('aborted'); err.name = 'AbortError'; return err; })()`;
  const cases = [
    { name: 'a cancelled request', error: cancelled, en: 'Request cancelled', zh: '请求已取消' },
    { name: 'a refused connection', error: `new TypeError('Failed to fetch')`,
      en: 'The network request failed, try again shortly', zh: '网络连接失败，请稍后重试' },
    { name: 'a gateway error page on 500', error: `({ code: 'response_not_json', status: 500 })`,
      en: '500 · The gateway answered with an error page and no specific reason. Try again shortly; if it persists, ask an administrator to read the service log.',
      zh: '500 · 入口网关返回了错误页面，没有带回具体原因。请稍后重试；持续出现时请管理员查看服务日志。' },
    { name: 'an unreadable body on 200', error: `({ code: 'response_not_json', status: 200 })`,
      en: '200 · The service answered with content that could not be read; reload the page and try again.',
      zh: '200 · 服务返回了无法识别的内容，请刷新页面后重试。' },
    { name: 'a changed authorization', error: `({ code: 'authorization_changed', status: 409 })`,
      en: 'Permissions changed; reload the page and retry under the current permissions.',
      zh: '权限已变化，请刷新页面后按当前权限重试。' },
    { name: 'a safe ASCII code kept', error: `({ status: 403, code: 'capability_forbidden' })`,
      en: '403 · capability_forbidden', zh: '403 · capability_forbidden' },
    // The service answers prose when it does not answer a code; the page shows the status alone rather than that prose.
    { name: 'a prose code dropped', error: `({ status: 500, code: '服务暂时不可用，请联系管理员' })`, en: '500', zh: '500' },
    { name: 'a code missing', error: `({ status: 500 })`, en: '500', zh: '500' },
    { name: 'neither status nor code', error: `({})`, en: 'The request failed', zh: '请求失败' },
  ];

  test('English new-task request failures stay purely English across every failure kind', () => {
    for (const failure of cases) {
      const text = message('en', failure.error);
      assert.equal(text, failure.en, failure.name);
      assert.doesNotMatch(text, cjk, `Chinese leaked into English (${failure.name}): ${text}`);
      assert.doesNotMatch(text, /taskCreate\./, `raw dictionary key left for ${failure.name}: ${text}`);
    }
  });

  test('Chinese new-task request failures ' + 'preserve the exact wording the page showed before', () => {
    for (const failure of cases) {
      const text = message('zh-CN', failure.error);
      assert.equal(text, failure.zh, failure.name);
      assert.doesNotMatch(text, /taskCreate\./, `raw dictionary key left for ${failure.name}: ${text}`);
    }
  });
});

describe('delivery-detail', () => {
  // #1403: a delivery body kept in its own file can be unreadable (gone, damaged, or briefly unreadable). The raw section
  // names the reason, so it never looks like a body the retention cleanup emptied.
  const scripts = ['static/app/states.js', 'static/app/state.js', 'static/app/api.js', 'static/app/addresses.js', 'static/views/status-text.js',
    'static/views/widgets.js', 'static/app/boot.js', 'static/app/delivery.js'];
  const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');
  const event = extra => ({ id: 'd1', delivery_id: 'gh-1', event: 'pull_request', route: 'pull_request.opened', status: 'accepted', http_status: 200,
    received_at: '2026-11-26T08:00:00.000Z', request_headers: {}, payload: '', response: {}, processing_result: 'not_trigger', tasks: [], dispatch: [],
    reception: { accepted: true, code: 'accepted', http_status: 200, body_complete: true, received_at: '2026-11-26T08:00:00.000Z' },
    signature: { state: 'verified', reason: null }, source: { reference: 'deliveries:d1', record_id: 'd1', delivery_id: 'gh-1', event: 'pull_request' }, ...extra });

  test('the raw section says why a body file cannot be shown, and says nothing for a readable body', () => {
    const page = loadConsole(scripts, async () => [200, {}]);
    const raw = value => page.run(`deliveryDetail(${JSON.stringify({ event: value })})`).find(node => node.className?.includes('raw-payload'));
    assert.match(textOf(raw(event({ payload_unreadable: 'delivery_body_corrupt' }))), /正文文件与归档时记录的校验值不一致，已拒绝显示。/);
    assert.match(textOf(raw(event({ payload_unreadable: 'delivery_body_missing' }))), /正文文件已不存在/);
    assert.match(textOf(raw(event({ payload_unreadable: 'delivery_body_other' }))), /正文文件读取失败（delivery_body_other）/);
    assert.doesNotMatch(textOf(raw(event({ payload: '{"action":"opened"}' }))), /正文文件/);
  });

  test('#1402 delivery captions and outcomes distinguish queued and processing_failed states in Chinese', () => {
    const page = loadConsole(scripts, async () => [200, {}]);
    assert.deepEqual([...page.run(`deliveryOutcome(${JSON.stringify({ processing_result: 'queued' })})`)], ['排队处理中', 'info']);
    assert.deepEqual([...page.run(`deliveryOutcome(${JSON.stringify({ processing_result: 'processing_failed' })})`)], ['处理失败', 'danger']);
    const queuedNodes = page.run(`deliveryDetail(${JSON.stringify({ event: event({ processing_result: 'queued' }) })})`);
    const queuedProcessing = textOf(queuedNodes.find(n => n.dataset?.detailSection === 'processing'));
    const queuedDispatch = textOf(queuedNodes.find(n => n.dataset?.detailSection === 'dispatch'));
    assert.match(queuedProcessing, /排队处理中/);
    assert.match(queuedProcessing, /通知已验签落库，正在后台异步处理。/);
    assert.match(queuedDispatch, /尚未进入分派/);
    assert.doesNotMatch(queuedDispatch, /通知已验签落库，正在后台异步处理。/);
    const failedNodes = page.run(`deliveryDetail(${JSON.stringify({ event: event({ processing_result: 'processing_failed' }) })})`);
    const failedProcessing = textOf(failedNodes.find(n => n.dataset?.detailSection === 'processing'));
    const failedDispatch = textOf(failedNodes.find(n => n.dataset?.detailSection === 'dispatch'));
    assert.match(failedProcessing, /处理失败/);
    assert.match(failedProcessing, /通知已验签落库，但后台异步处理失败。/);
    assert.match(failedDispatch, /未进入任务分派/);
    assert.doesNotMatch(failedDispatch, /通知已验签落库，但后台异步处理失败。/);
  });
});
