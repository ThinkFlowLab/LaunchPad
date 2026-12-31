import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].filter(Boolean).join(' ');

function setupConversationConsole(responder, { loadScheduleGuard = false } = {}) {
  const scripts = [
    'static/app.js',
    'static/views.js',
    'static/project.js',
    ...(loadScheduleGuard ? ['static/actions-schedule-guard.js'] : []),
    'static/management.js',
  ];
  const page = loadConsole(scripts, responder);
  page.run(`
    me = { id: 'u1', csrf_token: 'csrf' };
    var consoleMedia = { matches: false };
    var getSelection = () => null;
    var requestAnimationFrame = fn => { fn(); return 1; };
    var cancelAnimationFrame = () => {};
    renderManagementMarkdown = (node, text) => {
      const p = document.createElement('p');
      p.textContent = text;
      node.replaceChildren(p);
    };
  `);
  return page;
}

async function waitUntil(page, expr, label) {
  for (let tries = 0; tries < 80; tries++) {
    if (page.run(expr)) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('timed out waiting for: ' + label);
}

test('get_actions_schedule_guard workflows render name, path and readiness cleanly without breaking history', async () => {
  const at = '2026-12-14T02:00:00.000Z';
  const conversation = { id: 'c-guard', scope: 'project:101', title: '定时工作流排查', created_at: at, last_activity_at: at };
  const messages = [
    { id: 'm1', state: 'completed', input: { content: '检查仓库定时工作流兜底状态' }, created_at: at, updated_at: at },
    { id: 'm2', state: 'completed', input: { content: '继续确认后续建议' }, created_at: at, updated_at: at },
  ];
  const guardResult = {
    project_id: '101',
    revision: 'rev-1',
    settings: { enabled: true, grace_minutes: 15, cancel_late_duplicate: true, excluded_workflows: [] },
    preflight: { ready_for_dispatch: true, blockers: [] },
    summary: { total_workflows: 3, ready_workflows: 1, excluded_workflows: 0, ineligible_workflows: 2 },
    workflows: [
      {
        workflow_path: '.github/workflows/nightly.yml',
        workflow_basename: 'nightly.yml',
        workflow_name: 'Nightly CI',
        crons: ['0 16 * * *'],
        readiness: 'ready',
        readiness_reason: '已纳管：超过 15 分钟未触发时自动补触发。',
      },
      {
        workflow_path: '.github/workflows/weekly.yml',
        workflow_basename: 'weekly.yml',
        workflow_name: '.github/workflows/weekly.yml',
        crons: ['0 2 * * 1'],
        readiness: 'missing_workflow_dispatch',
        readiness_reason: '未声明 on.workflow_dispatch，无法由控制面补触发。',
      },
      {
        workflow_path: '.github/workflows/release-check.yml',
        workflow_basename: 'release-check.yml',
        workflow_name: 'Release Check',
        crons: ['0 4 * * *'],
        readiness: 'event_branch_mismatch',
        readiness_reason: 'schedule 与无参 workflow_dispatch 会触发不同 job，已自动跳过。',
      },
    ],
    dispatches: [],
    cancels: [],
  };
  const events = [
    { sequence: 1, message_id: 'm1', type: 'running', data: {}, created_at: at },
    { sequence: 2, message_id: 'm1', type: 'tool_call', data: { call_id: 'call-guard', name: 'management_query', arguments: { operation: 'get_actions_schedule_guard', target: { project_id: '101' }, arguments: {} } }, created_at: at },
    { sequence: 3, message_id: 'm1', type: 'tool_result', data: { call_id: 'call-guard', name: 'management_query', result: guardResult }, created_at: at },
    { sequence: 4, message_id: 'm1', type: 'reply', data: { text: '已查到 3 个定时工作流：nightly 已托管，其余 2 个未就绪。' }, created_at: at },
    { sequence: 5, message_id: 'm1', type: 'done', data: { state: 'completed' }, created_at: at },
    { sequence: 6, message_id: 'm2', type: 'reply', data: { text: '后续建议已记录。' }, created_at: at },
    { sequence: 7, message_id: 'm2', type: 'done', data: { state: 'completed' }, created_at: at },
  ];

  const page = setupConversationConsole((_method, path) => {
    if (path === '/api/management/query') {
      return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    }
    if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
    if (path === '/api/management/conversations/c-guard/events?limit=15') {
      return [200, { conversation, messages, events, has_older: false, oldest_cursor: null, latest_sequence: 7, title_pending: false }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run(`
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await page.run('view');
  await waitUntil(page, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'schedule guard history ready');

  assert.equal(page.run(`panel.querySelector('.management-status-bar button').hidden`), true, 'reconnect button stays hidden');
  assert.equal(page.run(`panel.querySelectorAll('.management-turn').length`), 2, 'all turns render without blanking');
  assert.equal(page.run(`panel.querySelector('.management-step-caption').textContent`), '查询定时工作流兜底');
  assert.equal(page.run(`panel.querySelector('.management-step-status').textContent`), '已完成');

  const lines = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-observation > p').map(n => n.textContent))`));
  assert.deepEqual(lines, [
    'Nightly CI（.github/workflows/nightly.yml） · 托管中 · 已纳管：超过 15 分钟未触发时自动补触发。',
    '.github/workflows/weekly.yml · 缺少 workflow_dispatch · 未声明 on.workflow_dispatch，无法由控制面补触发。',
    'Release Check（.github/workflows/release-check.yml） · 事件分支不一致（已跳过） · schedule 与无参 workflow_dispatch 会触发不同 job，已自动跳过。',
  ]);

  const replies = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-markdown p').map(n => n.textContent))`));
  assert.deepEqual(replies, [
    '已查到 3 个定时工作流：nightly 已托管，其余 2 个未就绪。',
    '后续建议已记录。',
  ]);
  const rawJson = page.run(`panel.querySelector('.management-observation details pre').textContent`);
  assert.match(rawJson, /"workflow_path": "\.github\/workflows\/nightly\.yml"/);
});

test('legacy workflow.prompt config results keep original format and coexist with partial/generic workflow objects', async () => {
  const at = '2026-12-14T02:05:00.000Z';
  const conversation = { id: 'c-legacy', scope: 'project:101', title: '历史配置会话', created_at: at, last_activity_at: at };
  const messages = [{ id: 'm1', state: 'completed', input: { content: '查看旧版工作配置' }, created_at: at, updated_at: at }];
  const events = [
    { sequence: 1, message_id: 'm1', type: 'tool_call', data: { call_id: 'call-1', name: 'management_query', arguments: { operation: 'get_effective_config' } }, created_at: at },
    {
      sequence: 2,
      message_id: 'm1',
      type: 'tool_result',
      data: {
        call_id: 'call-1',
        name: 'management_query',
        result: {
          workflows: [
            { name: 'review', prompt: { source: 'console', version: 'abcdef1234567890' } },
            { name: 'implement', prompt: { source: 'builtin' } },
            { id: 9, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
          ],
        },
      },
      created_at: at,
    },
    { sequence: 3, message_id: 'm1', type: 'reply', data: { text: '旧版与通用工作流结构均已读取。' }, created_at: at },
    { sequence: 4, message_id: 'm1', type: 'done', data: { state: 'completed' }, created_at: at },
  ];

  const page = setupConversationConsole((_method, path) => {
    if (path === '/api/management/query') {
      return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    }
    if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
    if (path === '/api/management/conversations/c-legacy/events?limit=15') {
      return [200, { conversation, messages, events, has_older: false, oldest_cursor: null, latest_sequence: 4, title_pending: false }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run(`
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await page.run('view');
  await waitUntil(page, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'legacy workflows ready');

  const lines = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-observation > p').map(n => n.textContent))`));
  assert.deepEqual(lines, [
    'review · 生效来源：项目控制台 · 版本 abcdef123456',
    'implement',
    'CI（.github/workflows/ci.yml） · active',
  ]);
  assert.equal(page.run(`panel.querySelector('.management-markdown p').textContent`), '旧版与通用工作流结构均已读取。');
});

test('malformed, null, colliding, and throwing tool results degrade to raw JSON without blanking conversation history', async () => {
  const at = '2026-12-14T02:10:00.000Z';
  const conversation = { id: 'c-edge', scope: 'project:101', title: '畸形回执容错', created_at: at, last_activity_at: at };
  const messages = [
    { id: 'm1', state: 'completed', input: { content: '第一轮：空值与字段撞名' }, created_at: at, updated_at: at },
    { id: 'm2', state: 'completed', input: { content: '第二轮：运行时异常隔离' }, created_at: at, updated_at: at },
  ];
  const events = [
    { sequence: 1, message_id: 'm1', type: 'tool_result', data: { call_id: 'c-null', name: 'management_query', result: null }, created_at: at },
    { sequence: 2, message_id: 'm1', type: 'tool_result', data: { call_id: 'c-prim', name: 'management_query', result: 42 }, created_at: at },
    { sequence: 3, message_id: 'm1', type: 'tool_result', data: { call_id: 'c-proj', name: 'management_query', result: { projects: [{ full_name: 'acme/no-gaps', enabled: true }, null] } }, created_at: at },
    { sequence: 4, message_id: 'm1', type: 'tool_result', data: { call_id: 'c-proj-bad', name: 'management_query', result: { projects: 'not-an-array' } }, created_at: at },
    { sequence: 5, message_id: 'm1', type: 'tool_result', data: { call_id: 'c-tasks', name: 'management_query', result: { tasks: [{ id: 't1', summary: '平铺任务', status: 'running' }, { task: { summary: '嵌套任务', status: 'completed' } }, null] } }, created_at: at },
    { sequence: 6, message_id: 'm1', type: 'tool_result', data: { call_id: 'c-task-str', name: 'management_query', result: { task: 'board-ext:run-1' } }, created_at: at },
    { sequence: 7, message_id: 'm1', type: 'tool_result', data: { call_id: 'c-op-noncmd', name: 'github_read', result: { operation: 'sync_only', ok: true } }, created_at: at },
    { sequence: 8, message_id: 'm1', type: 'tool_result', data: { call_id: 'c-wf-bad', name: 'management_query', result: { workflows: 'unexpected-string' } }, created_at: at },
    { sequence: 9, message_id: 'm1', type: 'reply', data: { text: '第一轮答复完整保留。' }, created_at: at },
    { sequence: 10, message_id: 'm1', type: 'done', data: { state: 'completed' }, created_at: at },
    { sequence: 11, message_id: 'm2', type: 'tool_result', data: { call_id: 'c-hostile', name: 'management_query', result: { workflows: [{ name: 'normal' }] } }, created_at: at },
    { sequence: 12, message_id: 'm2', type: 'reply', data: { text: '第二轮答复也完整保留。' }, created_at: at },
    { sequence: 13, message_id: 'm2', type: 'done', data: { state: 'completed' }, created_at: at },
  ];

  // Inject an unexpected runtime TypeError inside structured rendering for c-hostile via a getter.
  const hostileResult = {};
  Object.defineProperty(hostileResult, 'workflows', {
    enumerable: true,
    get() { throw new TypeError('simulated unexpected structured renderer failure'); },
  });
  events[10].data.result = hostileResult;

  const page = setupConversationConsole((_method, path) => {
    if (path === '/api/management/query') {
      return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    }
    if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
    if (path === '/api/management/conversations/c-edge/events?limit=15') {
      return [200, { conversation, messages, events, has_older: false, oldest_cursor: null, latest_sequence: 13, title_pending: false }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run(`
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await page.run('view');
  await waitUntil(page, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'malformed results settled');

  assert.equal(page.run(`panel.querySelectorAll('.management-turn').length`), 2);
  const replies = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-markdown p').map(n => n.textContent))`));
  assert.deepEqual(replies, ['第一轮答复完整保留。', '第二轮答复也完整保留。']);

  const observationCount = page.run(`panel.querySelectorAll('.management-observation').length`);
  const rawSummaries = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-observation details summary').map(n => n.textContent))`));
  assert.equal(observationCount, 9, 'every non-command tool result rendered an observation box');
  assert.equal(rawSummaries.filter(s => s === '原始事实与确认记录').length, 9, 'every degraded tool result preserved raw JSON fallback');

  const summaryLines = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-observation > p').map(n => n.textContent))`));
  assert.ok(summaryLines.includes('acme/no-gaps · 已启用'), `expected project without configuration_gaps to render: ${summaryLines}`);
  assert.ok(summaryLines.includes('平铺任务 · 执行中'), `expected flat task item to render: ${summaryLines}`);
  assert.ok(summaryLines.includes('嵌套任务 · 已完成'), `expected nested task item to render: ${summaryLines}`);
});

test('globalErrorText and conversation history distinguish render TypeError from real network failures', async () => {
  const at = '2026-12-14T02:15:00.000Z';
  const conversation = { id: 'c-err', scope: 'project:101', title: '归因检查', created_at: at, last_activity_at: at };
  const makePage = (mode) => {
    let failOlderWith = null;
    const page = setupConversationConsole((_method, path) => {
      if (path === '/api/management/query') {
        return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
      }
      if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
      if (path === '/api/management/conversations/c-err/events?limit=15') {
        if (mode === 'initial-network') throw new TypeError('Failed to fetch');
        return [200, {
          conversation,
          messages: [{ id: 'm2', state: 'completed', input: { content: '最新问题' }, created_at: at, updated_at: at }],
          events: [
            { sequence: 10, message_id: 'm2', type: 'reply', data: { text: '最新回答' }, created_at: at },
            { sequence: 11, message_id: 'm2', type: 'done', data: { state: 'completed' }, created_at: at },
          ],
          has_older: true,
          oldest_cursor: 2,
          latest_sequence: 11,
          title_pending: false,
        }];
      }
      if (path === '/api/management/conversations/c-err/events?before=2&limit=15') {
        if (failOlderWith === 'network') throw new TypeError('Failed to fetch');
        return [200, {
          conversation,
          messages: [{ id: 'm1', state: 'completed', input: { content: '更早问题' }, created_at: at, updated_at: at }],
          events: [
            { sequence: 1, message_id: 'm1', type: 'reply', data: { text: '更早回答' }, created_at: at },
            { sequence: 2, message_id: 'm1', type: 'done', data: { state: 'completed' }, created_at: at },
          ],
          has_older: false,
          oldest_cursor: null,
          latest_sequence: 11,
          title_pending: false,
        }];
      }
      return [404, { error: 'not_found' }];
    });
    return { page, setOlderMode: next => { failOlderWith = next; } };
  };

  // Direct unit checks on globalErrorText().
  {
    const { page } = makePage('ok');
    assert.equal(page.run(`globalErrorText(new TypeError('Failed to fetch'))`), '网络连接失败，请稍后重试');
    assert.equal(page.run(`globalErrorText(new TypeError('fetch failed'))`), '网络连接失败，请稍后重试');
    assert.equal(page.run(`globalErrorText(new TypeError('NetworkError when attempting to fetch resource.'))`), '网络连接失败，请稍后重试');
    assert.equal(page.run(`globalErrorText(new TypeError('Load failed'))`), '网络连接失败，请稍后重试');
    assert.equal(
      page.run(`globalErrorText(new TypeError("Cannot read properties of undefined (reading 'source')"))`),
      "Cannot read properties of undefined (reading 'source')",
    );
    assert.equal(page.run(`globalErrorText(Object.assign(new Error('aborted'), { name: 'AbortError' }))`), '请求已取消');
    assert.equal(page.run(`globalErrorText(Object.assign(new Error('503 · temporary_unavailable'), { status: 503 }))`), '503 · temporary_unavailable');
  }

  // Case 1: Initial history render throws TypeError -> reported as render error, never as network disconnect.
  {
    const { page } = makePage('initial-render');
    page.run(`
      renderManagementMarkdown = () => { throw new TypeError("Cannot read properties of undefined (reading 'source')"); };
      var panel = Object.assign(document.createElement('section'), { isConnected: true });
      var view = renderManagement(panel, '101');
    `);
    await page.run('view');
    await waitUntil(page, `panel.querySelector('.management-status').classList.contains('view-error')`, 'initial render error shown');
    const statusText = page.run(`panel.querySelector('.management-status').textContent`);
    assert.match(statusText, /会话内容渲染失败/);
    assert.match(statusText, /Cannot read properties of undefined \(reading 'source'\)/);
    assert.doesNotMatch(statusText, /网络连接失败/);
    assert.doesNotMatch(statusText, /连接已中断/);
  }

  // Case 2: Initial history fetch throws real Failed to fetch -> still reported as connection interrupted + network failure.
  {
    const { page } = makePage('initial-network');
    page.run(`
      var panel = Object.assign(document.createElement('section'), { isConnected: true });
      var view = renderManagement(panel, '101');
    `);
    await page.run('view');
    await waitUntil(page, `panel.querySelector('.management-status').classList.contains('view-error')`, 'initial network error shown');
    const statusText = page.run(`panel.querySelector('.management-status').textContent`);
    assert.match(statusText, /连接已中断/);
    assert.match(statusText, /网络连接失败，请稍后重试/);
    assert.doesNotMatch(statusText, /Failed to fetch/);
  }

  // Case 3: loadOlderHistory differentiates render TypeError vs real network failure.
  {
    const { page, setOlderMode } = makePage('ok');
    page.run(`
      var panel = Object.assign(document.createElement('section'), { isConnected: true });
      var view = renderManagement(panel, '101');
    `);
    await page.run('view');
    await waitUntil(page, `panel.querySelector('.management-history-bar').dataset.state === 'more'`, 'initial page ready');

    // First click: simulate rendering TypeError during older history batch.
    page.run(`renderManagementMarkdown = () => { throw new TypeError("Cannot read properties of undefined (reading 'older')"); };`);
    page.run(`panel.querySelector('.management-history-action').click()`);
    await waitUntil(page, `panel.querySelector('.management-history-bar').dataset.state === 'error'`, 'older render error shown');
    const renderErrText = page.run(`panel.querySelector('.management-history-text').textContent`);
    assert.match(renderErrText, /渲染更早记录失败/);
    assert.match(renderErrText, /Cannot read properties of undefined \(reading 'older'\)/);
    assert.doesNotMatch(renderErrText, /网络连接失败/);

    // Retry click: real network failure still says 加载更早记录失败：网络连接失败，请稍后重试.
    setOlderMode('network');
    page.run(`panel.querySelector('.management-history-action').click()`);
    await waitUntil(page, `panel.querySelector('.management-history-text').textContent.includes('网络连接失败')`, 'older network error shown');
    const netErrText = page.run(`panel.querySelector('.management-history-text').textContent`);
    assert.match(netErrText, /加载更早记录失败：网络连接失败，请稍后重试/);
    assert.doesNotMatch(netErrText, /Failed to fetch/);
  }
});

test('Feishu conversation replay page distinguishes render TypeError from real network failures', async () => {
  const chatId = 'a'.repeat(48);
  const setupChannelPage = (mode) => {
    const page = loadConsole([
      'static/app.js',
      'static/views.js',
      'static/project.js',
      'static/channels.js',
      'static/channel-console.js',
    ], (_method, path) => {
      if (path.startsWith('/api/channels/conversations')) {
        return [200, { conversations: [], total: 0, counts: { group: 0, private: 0 }, next_offset: null }];
      }
      if (path.startsWith(`/api/channels/chats/${chatId}/timeline`)) {
        if (mode === 'network') throw new TypeError('Failed to fetch');
        // Deliberately omit `chat` to trigger a rendering-phase TypeError after fetch succeeds.
        return [200, {
          chat: null,
          messages: [],
          conversation: { mode: 'service', turns: [], next_offset: null, usage: { requests: 0 } },
          gaps: [],
          sync_state: 'idle',
          read_at: Date.now(),
        }];
      }
      if (path.startsWith(`/api/channels/chats/${chatId}/tasks`)) {
        return [200, { tasks: [], own_tasks: [], next_offset: null }];
      }
      return [200, {}];
    });
    page.run(`
      try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
      me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };
      renderVersion = 1;
      var consoleMedia = { matches: false };
      location.hash = '#/conversations/${chatId}';
    `);
    return page;
  };

  {
    const page = setupChannelPage('render');
    await page.run(`renderChannelConsole(1)`);
    const shown = textOf(page.$('console-page').querySelector('.channel-messages'));
    assert.match(shown, /会话渲染失败/);
    assert.doesNotMatch(shown, /网络连接失败/);
  }

  {
    const page = setupChannelPage('network');
    await page.run(`renderChannelConsole(1)`);
    const shown = textOf(page.$('console-page').querySelector('.channel-messages'));
    assert.match(shown, /会话读取失败/);
    assert.match(shown, /网络连接失败，请稍后重试/);
    assert.doesNotMatch(shown, /Failed to fetch/);
  }
});

test('stopping paused and queued management turns updates turn state, advances active stop target, and settles cleanly', async () => {
  const at = '2026-12-23T07:00:00.000Z';
  const conversation = { id: 'c-paused', scope: 'project:101', title: '暂停会话', created_at: at, last_activity_at: at };
  const stateById = new Map([['m-paused', 'paused'], ['m-queued', 'queued']]);
  const eventsLog = [
    { sequence: 1, message_id: 'm-paused', type: 'running', data: {}, created_at: at },
    { sequence: 2, message_id: 'm-paused', type: 'paused', data: {}, created_at: at },
  ];
  let nextSeq = 3;
  const stoppedCalls = [];
  let streamResolvers = [];
  const pushStreamEvent = event => {
    eventsLog.push(event);
    for (const notify of streamResolvers.splice(0)) notify();
  };

  const makeMessages = () => [
    { id: 'm-paused', state: stateById.get('m-paused'), input: { content: '第一条暂停中消息' }, created_at: at, updated_at: at },
    { id: 'm-queued', state: stateById.get('m-queued'), input: { content: '第二条排队中消息' }, created_at: at, updated_at: at },
  ];

  const page = setupConversationConsole((method, path) => {
    if (path === '/api/management/query') {
      return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    }
    if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
    if (path === '/api/management/conversations/c-paused/events?limit=15') {
      return [200, { conversation, messages: makeMessages(), events: [...eventsLog], has_older: false, oldest_cursor: null, latest_sequence: eventsLog.at(-1).sequence, title_pending: false }];
    }
    if (path.startsWith('/api/management/conversations/c-paused/events?after=')) {
      const after = Number(new URL('http://local' + path).searchParams.get('after'));
      const newer = eventsLog.filter(e => e.sequence > after);
      return [200, { conversation, messages: makeMessages(), events: newer, next_after: newer.at(-1)?.sequence ?? after, has_more: false, title_pending: false }];
    }
    const stopMatch = /^\/api\/management\/conversations\/c-paused\/messages\/([^/]+)\/stop$/.exec(path);
    if (method === 'POST' && stopMatch) {
      const msgId = stopMatch[1];
      stoppedCalls.push(msgId);
      stateById.set(msgId, 'stopped');
      pushStreamEvent({ sequence: nextSeq++, message_id: msgId, type: 'stopped', data: { notice: '已停止后续调用' }, created_at: at });
      return [200, { id: msgId, state: 'stopped' }];
    }
    return [404, { error: 'not_found' }];
  });

  // Wire a lightweight NDJSON stream mock so we verify real-time stopped events across paused + queued turns.
  page.run(`(install) => install(window)`)(win => {
    win.document.removeEventListener = () => {};
    win.TextDecoder = TextDecoder;
    const origFetch = win.fetch;
    win.fetch = async (url, init) => {
      const path = String(url);
      if (path.startsWith('/api/management/conversations/c-paused/events?stream=1')) {
        let sentCursor = Number(new URL('http://local' + path).searchParams.get('after'));
        return {
          ok: true,
          status: 200,
          body: {
            getReader() {
              return {
                async read() {
                  while (true) {
                    if (init?.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
                    const pending = eventsLog.filter(e => e.sequence > sentCursor);
                    if (pending.length) {
                      sentCursor = pending.at(-1).sequence;
                      const payload = pending.map(e => JSON.stringify(e)).join('\n') + '\n';
                      return { done: false, value: new TextEncoder().encode(payload) };
                    }
                    const hasActive = [...stateById.values()].some(s => ['pending', 'running', 'paused', 'queued'].includes(s));
                    if (!hasActive) return { done: true, value: undefined };
                    await new Promise(resolve => { streamResolvers.push(resolve); });
                  }
                },
                async cancel() {},
              };
            },
          },
        };
      }
      return origFetch(url, init);
    };
  });

  page.run(`
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await page.run('view');
  await waitUntil(page, `panel.querySelectorAll('.management-turn').length === 2`, 'both paused and queued turns rendered');

  const initialBadges = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-turn-state').map(n => n.textContent))`));
  assert.deepEqual(initialBadges, ['系统更新中，更新后自动继续', '系统更新中，更新后自动继续']);
  assert.equal(page.run(`Array.from(panel.querySelectorAll('.management-input .actions button')).find(b => b.textContent === '停止').hidden`), false, 'stop button visible while paused/queued');

  // First click stops the paused turn; active advances immediately to the queued turn while stream stays open.
  page.run(`Array.from(panel.querySelectorAll('.management-input .actions button')).find(b => b.textContent === '停止').click()`);
  await waitUntil(page, `panel.querySelectorAll('.management-turn-state')[0].textContent === '已停止'`, 'first paused turn stopped');
  assert.deepEqual(stoppedCalls, ['m-paused']);
  assert.equal(page.run(`panel.querySelectorAll('.management-turn-state')[0].dataset.state`), 'stopped');
  assert.equal(page.run(`panel.querySelectorAll('.management-turn-state')[1].textContent`), '系统更新中，更新后自动继续');
  assert.equal(page.run(`Array.from(panel.querySelectorAll('.management-input .actions button')).find(b => b.textContent === '停止').hidden`), false, 'stop button remains visible for queued turn');

  // Second click stops the remaining queued turn; once both stop, stream closes and UI returns to ready.
  page.run(`Array.from(panel.querySelectorAll('.management-input .actions button')).find(b => b.textContent === '停止').click()`);
  await waitUntil(page, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'conversation ready after both stopped');
  assert.deepEqual(stoppedCalls, ['m-paused', 'm-queued']);
  const finalBadges = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-turn-state').map(n => [n.textContent, n.dataset.state]))`));
  assert.deepEqual(finalBadges, [['已停止', 'stopped'], ['已停止', 'stopped']]);
  assert.equal(page.run(`Array.from(panel.querySelectorAll('.management-input .actions button')).find(b => b.textContent === '停止').hidden`), true, 'stop button hides after all turns stop');
  assert.equal(page.run(`panel.querySelector('.management-send').disabled`), false, 'send button re-enabled after stop');
  const notices = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-run-notice').map(n => n.textContent))`));
  assert.equal(notices.length, 2);
  assert.ok(notices.every(text => text.includes('已停止后续处理')));

  await (await page.run('view')).dispose();
});

test('an orphan paused turn settled to interrupted via management_resume_unclaimed renders as interrupted and clears active state', async () => {
  const at = '2026-12-23T07:05:00.000Z';
  const conversation = { id: 'c-orphan', scope: 'project:101', title: '孤儿暂停行', created_at: at, last_activity_at: at };
  const messages = [{ id: 'm-orphan', state: 'interrupted', input: { content: '未知来源消息' }, created_at: at, updated_at: at }];
  const events = [
    { sequence: 1, message_id: 'm-orphan', type: 'paused', data: {}, created_at: at },
    { sequence: 2, message_id: 'm-orphan', type: 'error', data: { error: 'management_resume_unclaimed' }, created_at: at },
  ];
  const page = setupConversationConsole((_method, path) => {
    if (path === '/api/management/query') {
      return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    }
    if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
    if (path === '/api/management/conversations/c-orphan/events?limit=15') {
      return [200, { conversation, messages, events, has_older: false, oldest_cursor: null, latest_sequence: 2, title_pending: false }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run(`
    document.removeEventListener = () => {};
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await page.run('view');
  await waitUntil(page, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'orphan turn settled');
  assert.equal(page.run(`panel.querySelector('.management-turn-state').textContent`), '运行中断');
  assert.equal(page.run(`panel.querySelector('.management-turn-state').dataset.state`), 'interrupted');
  assert.match(page.run(`panel.querySelector('.management-run-notice').textContent`), /management_resume_unclaimed/);
  assert.equal(page.run(`Array.from(panel.querySelectorAll('.management-input .actions button')).find(b => b.textContent === '停止').hidden`), true);
  assert.equal(page.run(`panel.querySelector('.management-send').disabled`), false);
  await (await page.run('view')).dispose();
});

test('Feishu conversation replay renders private turn error/detail without duplicating reply and shows error reasons in execution steps', async () => {
  const chatId = 'b'.repeat(48);
  const now = Date.parse('2026-12-24T12:00:00.000Z');
  const diskReply = '宿主机数据盘剩余空间低于安全预留，已拒绝创建或写入助手电脑；请管理员在控制台「系统设置 → 监控与存储」查看占用并清理磁盘后重试。';
  const diskDetail = '宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。';
  const cfgNotice = '管理助手尚未配置模型，请超级管理员在控制台「系统设置 → 平台助手与记忆」中为它选择共享模型。';
  const page = loadConsole([
    'static/app.js',
    'static/views.js',
    'static/project.js',
    'static/channels.js',
    'static/channel-console.js',
  ], (_method, path) => {
    if (path.startsWith('/api/channels/conversations')) {
      return [200, { conversations: [], total: 0, counts: { group: 0, private: 1 }, next_offset: null }];
    }
    if (path.startsWith(`/api/channels/chats/${chatId}/timeline`)) {
      return [200, {
        chat: { id: chatId, chat_id: 'oc_dm_err', type: 'p2p', display_name: '测试私聊', app_name: '研发助手', tenant_name: '示例企业', state: 'active', revision: 1, can_manage: true, can_sync: true },
        messages: [],
        conversation: {
          mode: 'management',
          can_continue: true,
          next_offset: null,
          usage: { requests: 0 },
          turns: [
            {
              id: 'turn-disk-full',
              source_message: 'feishu:in-1',
              created_at: now,
              state: 'failed',
              state_label: '未完成',
              role_id: '管理助手',
              reply: diskReply,
              error: 'assistant_computer_disk_full',
              error_detail: diskDetail,
              delivery: { state: 'sent', error: null },
              messages: [],
              incoming_messages: [],
            },
            {
              id: 'turn-dup-notice',
              source_message: 'feishu:in-2',
              created_at: now + 1000,
              state: 'failed',
              state_label: '未完成',
              role_id: '管理助手',
              reply: cfgNotice,
              error: 'service_role_model_not_configured',
              error_detail: cfgNotice,
              delivery: { state: 'sent', error: null },
              messages: [],
              incoming_messages: [],
            },
          ],
        },
        gaps: [],
        sync_state: 'idle',
        read_at: now + 2000,
      }];
    }
    if (path.startsWith(`/api/channels/chats/${chatId}/turns/turn-disk-full`)) {
      return [200, {
        events: [
          { sequence: 1, type: 'running', name: '', created_at: now },
          { sequence: 2, type: 'model_retry', name: '', retry: 1, retries: 5, error: 'model_unavailable', created_at: now + 50 },
          { sequence: 3, type: 'tool_error', name: 'management_command', error: 'capability_forbidden', created_at: now + 80 },
          { sequence: 4, type: 'error', name: '', error: 'assistant_computer_disk_full', detail: diskDetail, created_at: now + 140 },
        ],
        has_more: false,
        next_after: 4,
        coverage: 'recorded_steps',
      }];
    }
    if (path.startsWith(`/api/channels/chats/${chatId}/tasks`)) {
      return [200, { tasks: [], own_tasks: [], next_offset: null }];
    }
    return [200, {}];
  });

  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };
    renderVersion = 1;
    var consoleMedia = { matches: false };
    location.hash = '#/conversations/${chatId}';
  `);

  // Verify exact-match precedence in employeeError (assistant_computer_disk_full must not match disk_full).
  assert.match(page.run(`employeeError('assistant_computer_disk_full')`), /已拒绝创建或写入助手电脑/);
  assert.match(page.run(`employeeError('disk_full')`), /宿主机或工作卷数据盘剩余空间低于安全预留/);
  assert.match(page.run(`employeeError('assistant_computer_unavailable')`), /助手电脑暂不可用/);

  await page.run(`renderChannelConsole(1)`);
  const runs = page.$('console-page').querySelectorAll('.channel-run');
  assert.equal(runs.length, 2);

  // Turn 1: disk_full shows reply once, error code, and root-cause detail without duplicating the reply guidance sentence.
  const firstRunText = textOf(runs[0]);
  assert.equal(firstRunText.split(diskReply).length - 1, 1, 'reply text must not be duplicated');
  assert.match(firstRunText, /错误码：assistant_computer_disk_full/);
  assert.match(firstRunText, /原因：宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。/);

  // Turn 2: error_detail identical to reply is deduplicated cleanly while preserving the error code.
  const secondRunText = textOf(runs[1]);
  assert.equal(secondRunText.split(cfgNotice).length - 1, 1, 'identical notice must not be repeated below reply');
  assert.match(secondRunText, /错误码：service_role_model_not_configured/);
  assert.doesNotMatch(secondRunText, /原因：/);

  // Expanding execution steps displays detailed error, tool_error, and model_retry descriptions.
  page.run(`
    const details = document.getElementById('console-page').querySelectorAll('.channel-run')[0].querySelector('details');
    details.open = true;
    for (const listener of details.listeners.toggle || []) listener({ type: 'toggle', target: details });
  `);
  await waitUntil(page, `document.getElementById('console-page').querySelectorAll('.channel-step').length === 4`, 'channel steps rendered');
  const steps = JSON.parse(page.run(`JSON.stringify(document.getElementById('console-page').querySelectorAll('.channel-step').map(n => n.textContent))`));
  assert.match(steps[0], /开始执行$/);
  assert.match(steps[1], /模型请求失败，等待后重试 · 第 1\/5 次 · model_unavailable/);
  assert.match(steps[2], /工具调用失败 · 执行管理操作 · .*config\.write.*（capability_forbidden）/);
  assert.match(steps[3], /本轮失败 · 宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。（assistant_computer_disk_full）/);
  assert.match(page.run(`channelStepSummary({ type: 'tool_call', name: 'manage_background', created_at: ${now} })`), /调用工具 · 管理后台命令/);
  assert.match(page.run(`channelStepSummary({ type: 'tool_call', name: 'platform_call:tasks/create', created_at: ${now} })`), /调用工具 · 调用平台能力 · tasks\/create/);
  assert.match(page.run(`channelStepSummary({ type: 'tool_call', name: 'platform_call:list', created_at: ${now} })`), /调用工具 · 调用平台能力 · 列出可用端点/);
  assert.match(page.run(`channelStepSummary({ type: 'tool_call', name: 'platform_call', created_at: ${now} })`), /调用工具 · 调用平台能力$/);
});

test('web management assistant renders readable Chinese guidance for assistant_computer_unavailable and assistant_computer_disk_full', async () => {
  const at = '2026-12-24T12:10:00.000Z';
  const conversation = { id: 'c-comp', scope: 'project:101', title: '助手电脑报错', created_at: at, last_activity_at: at };
  const messages = [
    { id: 'm1', state: 'failed', input: { content: '第一轮：不可用' }, created_at: at, updated_at: at },
    { id: 'm2', state: 'failed', input: { content: '第二轮：磁盘满' }, created_at: at, updated_at: at },
  ];
  const events = [
    { sequence: 1, message_id: 'm1', type: 'error', data: { error: 'assistant_computer_unavailable' }, created_at: at },
    { sequence: 2, message_id: 'm2', type: 'error', data: { error: 'assistant_computer_disk_full', detail: '宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。' }, created_at: at },
  ];
  const page = setupConversationConsole((_method, path) => {
    if (path === '/api/management/query') return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
    if (path === '/api/management/conversations/c-comp/events?limit=15') return [200, { conversation, messages, events, has_older: false, oldest_cursor: null, latest_sequence: 2, title_pending: false }];
    return [404, { error: 'not_found' }];
  });
  page.run(`
    document.removeEventListener = () => {};
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await page.run('view');
  await waitUntil(page, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'computer error conversation ready');
  const notices = JSON.parse(page.run(`JSON.stringify(panel.querySelectorAll('.management-run-notice').map(n => n.textContent))`));
  assert.match(notices[0], /助手电脑暂不可用.*系统设置 → 监控与存储.*（assistant_computer_unavailable）/);
  assert.match(notices[1], /宿主机数据盘剩余空间低于安全预留，已拒绝创建助手电脑以保护控制面与持久化数据。（assistant_computer_disk_full）/);
  await (await page.run('view')).dispose();
});
