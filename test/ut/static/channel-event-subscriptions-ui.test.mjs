import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
const findAll = (node, predicate, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findAll(child, predicate, out);
  return out;
};

const CATALOG = [
  { type: 'workflow_run.completed', category: 'github', label: 'Actions 工作流完成' },
  { type: 'issue.opened', category: 'github', label: 'Issue 新建' },
  { type: 'task.needs_human', category: 'platform', label: '平台任务需人工处理' },
  { type: 'board_data.uploaded', category: 'platform', label: '看板数据已上传' },
];

const SAMPLE_SCRIPT = 'function filter(event, helpers) { return { decision: "match", reason: "命中核心 L3 UI E2E" }; }';

test('channel event subscriptions UI maps error/reason copy, renders cards/history, previews 7-day four-state dry-run, and edits/deletes', async () => {
  const requests = [];
  const createdAt = Date.UTC(2026, 11, 18, 8, 30, 0); // 2026-12-18 16:30:00 Asia/Shanghai
  let subscriptions = [
    {
      id: 'sub-1',
      chat_id: 'chat-1',
      kind: 'group',
      name: 'L3 UI E2E 失败告警',
      prompt: '汇报失败根因和关联 Issue/PR 链接。',
      filter_script: SAMPLE_SCRIPT,
      has_filter_script: true,
      script_dependencies: ['pr.changed_files'],
      projects: [{ id: '101', full_name: 'acme/app' }],
      project_ids: ['101'],
      project_names: ['acme/app'],
      events: ['workflow_run.completed', 'task.needs_human'],
      filters: {
        workflow_run_name: 'L3 UI E2E*',
        conclusions: ['failure'],
        task_sources: ['actions.run_failed'],
        exclude_bot_dispatched: true,
      },
      timezone: 'Asia/Shanghai',
      aggregate_ms: 120_000,
      cooldown_ms: 300_000,
      quiet_start: '23:00',
      quiet_end: '08:00',
      quiet_policy: 'defer',
      max_triggers_per_day: 15,
      max_script_error_escalations_per_day: 6,
      write_policy: 'read_only',
      state: 'active',
      reason: null,
      revision: 2,
      deliveries: [{
        id: 'del-latest',
        event_type: 'workflow_run.completed',
        state: 'delivered',
        reason: 'script_unknown:待确认的新失败类型',
        error: null,
        created_at: createdAt,
      }],
      can_manage: true,
    },
    {
      id: 'sub-2',
      chat_id: 'chat-1',
      kind: 'group',
      name: '看板数据同步',
      prompt: '检查数据完整性，正常则 stay_silent。',
      filter_script: null,
      has_filter_script: false,
      projects: [{ id: '102', full_name: 'acme/docs' }],
      project_ids: ['102'],
      project_names: ['acme/docs'],
      events: ['board_data.uploaded'],
      filters: { board_sources: ['oidc'] },
      timezone: 'Asia/Shanghai',
      aggregate_ms: 0,
      cooldown_ms: 0,
      quiet_start: null,
      quiet_end: null,
      quiet_policy: 'defer',
      max_triggers_per_day: 20,
      max_script_error_escalations_per_day: 5,
      write_policy: 'read_only',
      state: 'paused',
      reason: 'authority_revoked',
      revision: 1,
      deliveries: [],
      can_manage: true,
    },
  ];

  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/channels.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/channels/chats/chat-1/event-subscriptions') {
      return [200, {
        can_manage: true,
        available_projects: [
          { id: '101', full_name: 'acme/app' },
          { id: '102', full_name: 'acme/docs' },
        ],
        event_catalog: CATALOG,
        subscriptions,
      }];
    }
    if (method === 'GET' && path === '/api/channels/event-subscriptions/sub-1/history?limit=30') {
      return [200, {
        subscription_id: 'sub-1',
        name: 'L3 UI E2E 失败告警',
        state: 'active',
        deliveries: [
          {
            id: 'd-1',
            repository: 'acme/app',
            event_type: 'workflow_run.completed',
            dedup_key: 'run:9001',
            state: 'delivered',
            reason: 'script_unknown:待确认的新失败类型',
            error: null,
            script_decision: 'unknown',
            script_reason: '待确认的新失败类型',
            script_tags: ['e2e', 'triage'],
            title: 'L3 UI E2E Nightly #9001',
            html_url: 'https://github.com/acme/app/actions/runs/9001',
            created_at: createdAt,
          },
          {
            id: 'd-2',
            repository: 'acme/app',
            event_type: 'workflow_run.completed',
            dedup_key: 'run:9002',
            state: 'filtered_script',
            reason: '仅为文档拼写检查',
            error: null,
            script_decision: 'ignore',
            script_reason: '仅为文档拼写检查',
            script_tags: [],
            title: 'L3 UI E2E Docs #9002',
            html_url: 'javascript:alert(1)',
            created_at: createdAt - 60_000,
          },
          {
            id: 'd-3',
            repository: 'acme/app',
            event_type: 'task.needs_human',
            dedup_key: 'task:55',
            state: 'suppressed',
            reason: 'script_error_circuit_open',
            error: null,
            script_decision: 'error',
            script_reason: 'TypeError: boom',
            script_error_code: 'runtime_error',
            script_error_line: 7,
            script_tags: [],
            title: '排查失败',
            html_url: null,
            created_at: createdAt - 120_000,
          },
        ],
      }];
    }
    if (method === 'GET' && path.startsWith('/api/channels/event-schemas')) {
      return [200, {
        schema_version: '1.0',
        json_schema_draft: 'https://json-schema.org/draft/2020-12/schema',
        contract: {
          helpers: {
            'helpers.glob(value, pattern, caseInsensitive?)': 'Linear-time glob matching',
            'helpers.anyPathMatch(paths, patterns)': 'Path glob matching',
          },
        },
        events: [{
          event_type: 'workflow_run.completed',
          label: 'Actions 工作流完成',
          description: 'GitHub Actions workflow_run completed event.',
          optional_dependencies: [{ key: 'pr.changed_files', note: '按需拉取 PR 改动文件列表' }],
          schema: {
            type: 'object',
            properties: {
              data: {
                type: 'object',
                required: ['repository', 'conclusion'],
                properties: {
                  repository: { type: 'string' },
                  display_title: { type: ['string', 'null'] },
                  conclusion: { type: ['string', 'null'] },
                },
              },
            },
          },
          example: { event_type: 'workflow_run.completed', data: { display_title: 'L3 UI E2E Nightly' } },
        }],
      }];
    }
    if (method === 'POST' && path === '/api/channels/chats/chat-1/event-subscriptions/preview') {
      return [201, {
        window_days: 7,
        scanned_events: 42,
        truncated: true,
        stage1_matched: 6,
        script_evaluated: 6,
        script_counts: { ignore: 2, match: 2, unknown: 1, error: 1 },
        script_dependencies: ['pr.changed_files'],
        quiet_dropped: 1,
        estimated_triggers: 3,
        warnings: [
          { code: 'webhook_event_missing', repository: 'acme/app', message: 'GitHub App 尚未订阅 workflow_run 事件。' },
        ],
        sample_matches: [
          {
            event_type: 'workflow_run.completed',
            project_id: '101',
            repository: 'acme/app',
            dedup_key: 'run:9001',
            title: 'L3 UI E2E Nightly',
            html_url: 'https://github.com/acme/app/actions/runs/9001',
            created_at: createdAt,
            script_decision: 'match',
            script_reason: '核心主流程失败',
            script_tags: ['ci', 'p0'],
          },
          {
            event_type: 'workflow_run.completed',
            project_id: '101',
            repository: 'acme/app',
            dedup_key: 'run:9003',
            title: 'L3 UI E2E Flake',
            html_url: null,
            created_at: createdAt - 30_000,
            script_decision: 'error',
            script_reason: 'TypeError: cannot read property',
            script_error_code: 'runtime_error',
            script_error_line: 4,
            script_tags: [],
          },
        ],
      }];
    }
    if (method === 'POST' && path === '/api/channels/chats/chat-1/event-subscriptions') {
      return [201, {
        subscription: subscriptions[0],
        warnings: [{ code: 'webhook_event_missing', repository: 'acme/app', message: '请确认已勾选 workflow_run Webhook。' }],
      }];
    }
    if (method === 'PATCH' && path === '/api/channels/event-subscriptions/sub-1') {
      return [200, { subscription: { ...subscriptions[0], revision: 3 } }];
    }
    if (method === 'DELETE' && path === '/api/channels/event-subscriptions/sub-2') {
      subscriptions = subscriptions.filter(s => s.id !== 'sub-2');
      return [200, { id: 'sub-2', state: 'deleted' }];
    }
    return [200, {}];
  });
  page.run('confirmDialog = async () => globalThis.__confirmReply;');
  page.run('globalThis.__confirmReply = true;');

  assert.equal(page.run("eventSubError('400 · channel_event_projects_required')"), '请至少显式勾选一个可访问的项目（不支持通配符）。');
  assert.equal(page.run("eventSubError('channel_event_project_wildcard_forbidden')"), '不支持通配符订阅，请显式选择具体项目。');
  assert.equal(page.run("eventSubError('script_error_folded')"), '相同脚本错误指纹已折叠（未重复唤醒助手）');
  assert.equal(page.run("eventSubError('script_error_circuit_open')"), '已达当日脚本错误升级上限，已熔断停止自动唤醒');
  assert.equal(page.run("eventSubError('quiet_dropped')"), '静默时段内已按策略丢弃');
  assert.equal(page.run("eventSubReasonText('script_unknown:待确认的新失败类型')"), '脚本未知交助手：待确认的新失败类型');
  assert.equal(page.run("eventSubDuration(0)"), '即时（0 秒）');
  assert.equal(page.run("eventSubDuration(120000)"), '2 分钟');
  assert.equal(page.run("eventSubDuration(45000)"), '45 秒');
  assert.deepEqual([...page.run("eventSubCsv('failure, timed_out，cancelled\\naction_required')")], ['failure', 'timed_out', 'cancelled', 'action_required']);
  assert.equal(page.run("eventSubUtf8Bytes('hello中文')"), 11);
  assert.match(page.run("eventSubScriptTemplateForEvents(['pull_request.opened'])"), /@requires pr\.changed_files/);
  assert.match(page.run("eventSubScriptTemplateForEvents(['workflow_run.completed'])"), /display_title/);
  assert.match(page.run("eventSubScriptTemplateForEvents(['issue.opened'])"), /hasAnyLabel/);

  const box = await page.run("channelEventSubscriptions('chat-1')");
  const articles = findAll(box, n => n.tagName === 'ARTICLE');
  assert.equal(articles.length, 2);

  const firstText = textOf(articles[0]);
  assert.match(firstText, /生效中 · L3 UI E2E 失败告警/);
  assert.match(firstText, /只读唤醒/);
  assert.match(firstText, /筛选脚本/);
  assert.match(firstText, /按需依赖: pr\.changed_files/);
  assert.match(firstText, /项目：acme\/app/);
  assert.match(firstText, /运行名: L3 UI E2E\*/);
  assert.match(firstText, /排除 AI 自身派发/);
  assert.match(firstText, /任务来源: actions\.run_failed/);
  assert.match(firstText, /聚合 2 分钟 · 冷却 5 分钟 · 每日触发上限 15 次 · 脚本错误每日升级上限 6 次 · 静默 23:00–08:00（延后，Asia\/Shanghai）/);
  assert.match(firstText, /脚本未知交助手：待确认的新失败类型/);

  const secondText = textOf(articles[1]);
  assert.match(secondText, /已暂停 · 看板数据同步/);
  assert.match(secondText, /原因：项目权限或会话授权已变化，订阅已自动暂停/);
  assert.doesNotMatch(secondText, /筛选脚本/);

  // History drawer toggles open, fetches deliveries, sanitizes unsafe URLs, and toggles closed.
  const histBtn = findAll(articles[0], n => n.tagName === 'BUTTON' && n.textContent === '投递记录')[0];
  histBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const drawer = findAll(articles[0], n => n.dataset?.testid === 'event-subscription-history')[0];
  assert.equal(drawer.hidden, false);
  assert.equal(histBtn.textContent, '收起记录');
  const drawerText = textOf(drawer);
  assert.match(drawerText, /已发送消息/);
  assert.match(drawerText, /脚本已忽略/);
  assert.match(drawerText, /已抑制/);
  assert.match(drawerText, /脚本未知（交助手）/);
  assert.match(drawerText, /#e2e/);
  assert.match(drawerText, /脚本报错/);
  assert.match(drawerText, /第 7 行/);
  assert.match(drawerText, /脚本未知交助手：待确认的新失败类型/);
  assert.match(drawerText, /已达当日脚本错误升级上限，已熔断停止自动唤醒/);
  const histLinks = findAll(drawer, n => n.tagName === 'A');
  assert.equal(histLinks.length, 1);
  assert.equal(histLinks[0].href, 'https://github.com/acme/app/actions/runs/9001');
  histBtn.click();
  assert.equal(drawer.hidden, true);
  assert.equal(histBtn.textContent, '投递记录');

  // Edit fills every field, opens Stage 1 & Guardrails folds, previews 7-day dry-run, and submits PATCH.
  const editBtn = findAll(articles[0], n => n.tagName === 'BUTTON' && n.textContent === '编辑')[0];
  editBtn.click();
  const form = findAll(box, n => n.tagName === 'FORM')[0];
  assert.equal(findAll(box, n => n.dataset?.testid === 'event-subscription-form-title')[0].textContent, '编辑事件订阅「L3 UI E2E 失败告警」');
  const stage1Fold = findAll(form, n => n.dataset?.testid === 'event-sub-stage1-filters')[0];
  const guardrailsFold = findAll(form, n => n.dataset?.testid === 'event-sub-guardrails')[0];
  assert.equal(stage1Fold.open, true);
  assert.equal(guardrailsFold.open, true);

  const previewBtn = findAll(form, n => n.dataset?.testid === 'event-sub-preview-btn')[0];
  previewBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const previewBox = findAll(form, n => n.dataset?.testid === 'event-subscription-preview')[0];
  assert.equal(previewBox.hidden, false);
  const previewText = textOf(previewBox);
  assert.match(previewText, /扫描近 7 天事件 42 条（已达 500 条扫描上限）/);
  assert.match(previewText, /基础过滤命中 6 条/);
  assert.match(previewText, /筛选脚本评估 6 条（命中 2 \/ 忽略 2 \/ 未知 1 \/ 报错 1）/);
  assert.match(previewText, /检测到脚本按需数据依赖：pr\.changed_files/);
  assert.match(previewText, /命中 \(match\)/);
  assert.match(previewText, /未知交助手 \(unknown\)/);
  assert.match(previewText, /#ci/);
  assert.match(previewText, /静默丢弃 1 条/);
  assert.match(previewText, /预计触发 3 次/);
  assert.match(previewText, /核心主流程失败/);
  assert.match(previewText, /第 4 行/);
  assert.match(previewText, /GitHub App 尚未订阅 workflow_run 事件/);

  // Interactive Event JSON Schema viewer loads selected events and renders helpers + data fields.
  const schemaDetails = findAll(form, n => n.dataset?.testid === 'event-sub-schema-viewer')[0];
  schemaDetails.open = true;
  schemaDetails.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  const schemaText = textOf(schemaDetails);
  assert.match(schemaText, /helpers\.glob/);
  assert.match(schemaText, /data\.display_title/);
  assert.match(schemaText, /pr\.changed_files/);
  assert.match(schemaText, /示例事件 JSON/);
  assert.match(schemaText, /完整 JSON Schema（Draft 2020-12）/);

  // Byte counter reflects current script size.
  const bytesText = findAll(form, n => n.dataset?.testid === 'event-sub-script-bytes')[0].textContent;
  assert.match(bytesText, /\d+ \/ 16384 B/);

  const previewReq = requests.find(r => r.path === '/api/channels/chats/chat-1/event-subscriptions/preview');
  assert.deepEqual(previewReq.body.projects, ['101']);
  assert.deepEqual(previewReq.body.events, ['workflow_run.completed', 'task.needs_human']);
  assert.equal(previewReq.body.filter_script, SAMPLE_SCRIPT);
  assert.equal(previewReq.body.filters.workflow_run_name, 'L3 UI E2E*');
  assert.equal(previewReq.body.filters.exclude_bot_dispatched, true);
  assert.equal(previewReq.body.aggregate_ms, 120_000);
  assert.equal(previewReq.body.cooldown_ms, 300_000);
  assert.equal(previewReq.body.quiet_start, '23:00');
  assert.equal(previewReq.body.quiet_end, '08:00');

  await form.listeners.submit[0]({ preventDefault() {} });
  const patchReq = requests.find(r => r.method === 'PATCH' && r.path === '/api/channels/event-subscriptions/sub-1');
  assert.equal(patchReq.body.expected_revision, 2);
  assert.equal(patchReq.body.name, 'L3 UI E2E 失败告警');
  assert.equal(patchReq.body.filter_script, SAMPLE_SCRIPT);
  assert.equal(patchReq.body.max_script_error_escalations_per_day, 6);

  // Cancel confirmation leaves sub-2 intact; confirmed deletion sends DELETE with expected_revision.
  const latestArticles = findAll(box, n => n.tagName === 'ARTICLE');
  page.run('globalThis.__confirmReply = false;');
  findAll(latestArticles[1], n => n.tagName === 'BUTTON' && n.textContent === '删除')[0].click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requests.some(r => r.method === 'DELETE'), false);

  page.run('globalThis.__confirmReply = true;');
  findAll(latestArticles[1], n => n.tagName === 'BUTTON' && n.textContent === '删除')[0].click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const delReq = requests.find(r => r.method === 'DELETE' && r.path === '/api/channels/event-subscriptions/sub-2');
  assert.deepEqual(delReq.body, { expected_revision: 1 });

  // Creating a new subscription retains returned webhook warnings after reload.
  const freshForm = findAll(box, n => n.tagName === 'FORM')[0];
  findAll(freshForm, n => n.tagName === 'INPUT' && n.name === 'event_sub_name_chat-1')[0].value = '新建告警';
  findAll(freshForm, n => n.tagName === 'TEXTAREA' && n.name === 'event_sub_prompt_chat-1')[0].value = '只读汇总。';
  findAll(freshForm, n => n.tagName === 'INPUT' && n.value === '101')[0].checked = true;
  findAll(freshForm, n => n.tagName === 'INPUT' && n.value === 'workflow_run.completed')[0].checked = true;
  await freshForm.listeners.submit[0]({ preventDefault() {} });
  const postReq = requests.find(r => r.method === 'POST' && r.path === '/api/channels/chats/chat-1/event-subscriptions');
  assert.equal(postReq.body.name, '新建告警');
  assert.deepEqual(postReq.body.projects, ['101']);
  assert.deepEqual(postReq.body.events, ['workflow_run.completed']);
  assert.match(textOf(findAll(box, n => n.dataset?.testid === 'event-subscription-save-warnings')[0]), /请确认已勾选 workflow_run Webhook/);
});

test('channel event subscriptions UI hides form for read-only platform admin and exposes admin disable button', async () => {
  const requests = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/channels.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/channels/chats/chat-ro/event-subscriptions') {
      return [200, {
        can_manage: false,
        available_projects: [],
        event_catalog: CATALOG,
        subscriptions: [{
          id: 'sub-ro',
          chat_id: 'chat-ro',
          kind: 'personal',
          name: '个人关注',
          prompt: '提醒我。',
          filter_script: null,
          has_filter_script: false,
          projects: [{ id: '101', full_name: 'acme/app' }],
          project_ids: ['101'],
          project_names: ['acme/app'],
          events: ['issue.opened'],
          filters: {},
          timezone: 'Asia/Shanghai',
          aggregate_ms: 0,
          cooldown_ms: 0,
          quiet_start: null,
          quiet_end: null,
          quiet_policy: 'defer',
          max_triggers_per_day: 20,
          max_script_error_escalations_per_day: 5,
          write_policy: 'read_only',
          state: 'active',
          reason: null,
          revision: 4,
          deliveries: [],
          can_manage: false,
        }],
      }];
    }
    if (method === 'PATCH' && path === '/api/channels/event-subscriptions/sub-ro') {
      return [200, { subscription: { id: 'sub-ro', state: 'paused', revision: 5 } }];
    }
    return [200, {}];
  });

  const box = await page.run("channelEventSubscriptions('chat-ro')");
  assert.equal(findAll(box, n => n.tagName === 'FORM').length, 0);
  const disableBtn = findAll(box, n => n.tagName === 'BUTTON' && n.textContent === '停用（管理员）')[0];
  assert.ok(disableBtn);
  assert.equal(findAll(box, n => n.tagName === 'BUTTON' && ['编辑', '删除', '暂停'].includes(n.textContent)).length, 0);
  disableBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const patchReq = requests.find(r => r.method === 'PATCH' && r.path === '/api/channels/event-subscriptions/sub-ro');
  assert.deepEqual(patchReq.body, { expected_revision: 4, enabled: false });
});

test('channel event subscriptions UI supports direct_template dual mode, quick templates, and notification_outbox history', async () => {
  const requests = [];
  const createdAt = Date.UTC(2026, 11, 23, 8, 0, 0);
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/channels.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/channels/chats/chat-dual/event-subscriptions') {
      return [200, {
        can_manage: true,
        available_projects: [{ id: '101', full_name: 'acme/app' }],
        event_catalog: [
          ...CATALOG,
          { type: 'task.failed', category: 'platform', label: '任务失败', alert: true },
          { type: 'ci.failed', category: 'platform', label: 'CI 失败', alert: true },
          { type: 'ci.recovered', category: 'platform', label: 'CI 恢复', alert: true },
        ],
        subscriptions: [{
          id: 'sub-direct-1',
          chat_id: 'chat-dual',
          kind: 'personal',
          delivery_mode: 'direct_template',
          name: 'CI 故障直发',
          prompt: '',
          filter_script: null,
          has_filter_script: false,
          projects: [{ id: '101', full_name: 'acme/app' }],
          project_ids: ['101'],
          project_names: ['acme/app'],
          events: ['task.failed', 'ci.failed', 'ci.recovered'],
          filters: {},
          timezone: 'Asia/Shanghai',
          aggregate_ms: 60_000,
          cooldown_ms: 0,
          quiet_start: '23:00',
          quiet_end: '08:00',
          quiet_policy: 'defer',
          max_triggers_per_day: 100,
          max_script_error_escalations_per_day: 5,
          write_policy: 'read_only',
          state: 'active',
          reason: null,
          revision: 1,
          deliveries: [],
          can_manage: true,
        }],
      }];
    }
    if (method === 'GET' && path === '/api/channels/event-subscriptions/sub-direct-1/history?limit=30') {
      return [200, {
        subscription_id: 'sub-direct-1',
        name: 'CI 故障直发',
        delivery_mode: 'direct_template',
        state: 'active',
        deliveries: [{
          id: 'msg_1',
          repository: 'acme/app',
          event_type: 'ci.recovered',
          dedup_key: 'sub:sub-direct-1:1:ci:workflow_run:77:recovery',
          incident: 'ci:workflow_run:77',
          parent_id: 'msg_0',
          state: 'unknown',
          reason: 'notification_timeout',
          error: 'notification_timeout',
          profile_deferred_until: createdAt + 3600_000,
          policy_deferred_until: 0,
          title: 'ci:workflow_run:77',
          html_url: 'https://github.com/acme/app/actions/runs/77',
          created_at: createdAt,
        }],
      }];
    }
    if (method === 'POST' && path === '/api/channels/chats/chat-dual/event-subscriptions') {
      return [201, { subscription: { id: 'sub-new', ...body } }];
    }
    return [200, {}];
  });

  const box = await page.run("channelEventSubscriptions('chat-dual')");
  const card = findAll(box, n => n.tagName === 'ARTICLE')[0];
  const cardText = textOf(card);
  assert.match(cardText, /直发通知 · 0 AI 成本/);
  assert.doesNotMatch(cardText, /只读唤醒/);
  assert.doesNotMatch(cardText, /处理提示词：/);

  // History drawer renders outbox states, incident/parent_id linkage, and quiet-hours deferral.
  findAll(card, n => n.tagName === 'BUTTON' && n.textContent === '投递记录')[0].click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const drawerText = textOf(findAll(card, n => n.dataset?.testid === 'event-subscription-history')[0]);
  assert.match(drawerText, /结果未知（需核对）/);
  assert.match(drawerText, /关联：ci:workflow_run:77/);
  assert.match(drawerText, /恢复关联原通知 msg_0/);
  assert.match(drawerText, /个人免打扰顺延至/);

  // Quick template switches form to direct_template, hides prompt, and submits delivery_mode='direct_template'.
  const form = findAll(box, n => n.tagName === 'FORM')[0];
  const tmplBtn = findAll(form, n => n.tagName === 'BUTTON' && n.textContent === '套用：CI/任务失败直发告警')[0];
  tmplBtn.click();
  const modeSelect = findAll(form, n => n.dataset?.testid === 'event-sub-delivery-mode')[0];
  assert.equal(modeSelect.value, 'direct_template');
  await form.listeners.submit[0]({ preventDefault() {} });
  const postReq = requests.find(r => r.method === 'POST' && r.path === '/api/channels/chats/chat-dual/event-subscriptions');
  assert.equal(postReq.body.delivery_mode, 'direct_template');
  assert.equal(postReq.body.prompt, '');
  assert.deepEqual(postReq.body.events, ['task.failed', 'ci.failed', 'ci.recovered']);
});

test('channel event subscriptions UI exposes all_accessible & personal_filters only for p2p chats, renders GitHub binding hint, and keeps group chats scoped', async () => {
  const requests = [];
  const createdAt = Date.UTC(2026, 11, 24, 8, 0, 0);
  const fullCatalog = [
    ...CATALOG,
    { type: 'issue.edited', category: 'github', label: 'Issue 编辑' },
    { type: 'issue.commented', category: 'github', label: 'Issue/PR 评论' },
    { type: 'pull_request.opened', category: 'github', label: 'PR 新建' },
    { type: 'pull_request.edited', category: 'github', label: 'PR 编辑' },
    { type: 'pull_request.review_requested', category: 'github', label: 'PR 请求检视' },
    { type: 'pull_request.review_submitted', category: 'github', label: 'PR 检视提交' },
    { type: 'pull_request_review_comment.created', category: 'github', label: 'PR 行内评审评论' },
  ];

  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/channels.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/channels/chats/chat-p2p/event-subscriptions') {
      return [200, {
        chat_type: 'p2p',
        github_identity: { bound: false, login: null },
        can_manage: true,
        available_projects: [{ id: '101', full_name: 'acme/app' }],
        event_catalog: fullCatalog,
        subscriptions: [{
          id: 'sub-p2p-1',
          chat_id: 'chat-p2p',
          kind: 'personal',
          delivery_mode: 'direct_template',
          project_scope: 'all_accessible',
          name: '全仓 @我 提醒',
          prompt: '',
          filter_script: null,
          has_filter_script: false,
          projects: [],
          project_ids: [],
          project_names: [],
          events: ['issue.commented', 'pull_request_review_comment.created'],
          filters: {},
          personal_filters: { mentions_me: true, review_requested_for_me: true, exclude_self: true },
          timezone: 'Asia/Shanghai',
          aggregate_ms: 0,
          cooldown_ms: 0,
          quiet_start: null,
          quiet_end: null,
          quiet_policy: 'defer',
          max_triggers_per_day: 100,
          max_script_error_escalations_per_day: 5,
          write_policy: 'read_only',
          state: 'active',
          reason: null,
          revision: 1,
          deliveries: [],
          can_manage: true,
        }],
      }];
    }
    if (method === 'GET' && path === '/api/channels/chats/chat-grp/event-subscriptions') {
      return [200, {
        chat_type: 'group',
        can_manage: true,
        available_projects: [{ id: '101', full_name: 'acme/app' }],
        event_catalog: fullCatalog,
        subscriptions: [],
      }];
    }
    if (method === 'POST' && path === '/api/channels/chats/chat-p2p/event-subscriptions/preview') {
      return [201, {
        window_days: 7,
        delivery_mode: 'direct_template',
        project_scope: 'all_accessible',
        resolved_project_count: 1,
        scanned_events: 5,
        truncated: false,
        stage1_matched: 1,
        quiet_dropped: 0,
        estimated_triggers: 1,
        sample_matches: [{
          event_type: 'pull_request_review_comment.created',
          project_id: '101',
          repository: 'acme/app',
          dedup_key: 'pr_review_comment:9101',
          title: 'PR #42 fix',
          html_url: 'https://github.com/acme/app/pull/42#discussion_r9101',
          created_at: createdAt,
          match_reasons: ['mentions_me'],
        }],
      }];
    }
    if (method === 'POST' && path === '/api/channels/chats/chat-p2p/event-subscriptions') {
      return [201, { subscription: { id: 'sub-p2p-new', ...body } }];
    }
    return [200, {}];
  });

  // 1. Private chat exposes project_scope, personal_filters, unbound GitHub hint, quick template, and match_reasons preview pills.
  const p2pBox = await page.run("channelEventSubscriptions('chat-p2p')");
  const cardText = textOf(findAll(p2pBox, n => n.tagName === 'ARTICLE')[0]);
  assert.match(cardText, /全部有权限项目/);
  assert.match(cardText, /我有权限的全部项目/);
  assert.match(cardText, /个人匹配：@我 · 请求我检视 · 排除本人操作/);

  const p2pForm = findAll(p2pBox, n => n.tagName === 'FORM')[0];
  assert.equal(findAll(p2pForm, n => n.dataset?.testid === 'event-sub-project-scope').length, 1);
  const pfSection = findAll(p2pForm, n => n.dataset?.testid === 'event-sub-personal-filters')[0];
  assert.ok(pfSection);
  assert.match(textOf(pfSection), /尚未绑定 GitHub 身份/);

  const personalTmplBtn = findAll(p2pForm, n => n.tagName === 'BUTTON' && n.textContent === '套用：全仓 GitHub @我与待检视直发提醒')[0];
  assert.ok(personalTmplBtn);
  personalTmplBtn.click();
  assert.equal(findAll(p2pForm, n => n.dataset?.testid === 'event-sub-project-scope')[0].value, 'all_accessible');
  assert.equal(findAll(p2pForm, n => n.dataset?.testid === 'event-sub-projects')[0].hidden, true);

  // Preview succeeds with project_scope='all_accessible' and empty projects=[] and renders match_reasons pill.
  findAll(p2pForm, n => n.dataset?.testid === 'event-sub-preview-btn')[0].click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const p2pPreviewReq = requests.find(r => r.path === '/api/channels/chats/chat-p2p/event-subscriptions/preview');
  assert.equal(p2pPreviewReq.body.project_scope, 'all_accessible');
  assert.deepEqual(p2pPreviewReq.body.projects, []);
  assert.deepEqual(p2pPreviewReq.body.personal_filters, {
    mentions_me: true,
    review_requested_for_me: true,
    exclude_self: true,
  });
  const previewText = textOf(findAll(p2pForm, n => n.dataset?.testid === 'event-subscription-preview')[0]);
  assert.match(previewText, /@你/);

  await p2pForm.listeners.submit[0]({ preventDefault() {} });
  const p2pPostReq = requests.find(r => r.method === 'POST' && r.path === '/api/channels/chats/chat-p2p/event-subscriptions');
  assert.equal(p2pPostReq.body.project_scope, 'all_accessible');
  assert.deepEqual(p2pPostReq.body.projects, []);
  assert.equal(p2pPostReq.body.delivery_mode, 'direct_template');
  assert.deepEqual(p2pPostReq.body.personal_filters, {
    mentions_me: true,
    review_requested_for_me: true,
    exclude_self: true,
  });

  // Error mappings for new personal errors work cleanly.
  assert.match(page.run("eventSubError('github_identity_required')"), /GitHub 身份绑定/);
  assert.match(page.run("eventSubError('channel_event_personal_scope_p2p_only')"), /仅飞书私聊/);
  assert.match(page.run("eventSubError('channel_event_personal_filters_p2p_only')"), /仅支持飞书私聊/);

  // 2. Group chat strictly omits project_scope, personal_filters, and the personal quick template.
  const grpBox = await page.run("channelEventSubscriptions('chat-grp')");
  const grpForm = findAll(grpBox, n => n.tagName === 'FORM')[0];
  assert.equal(findAll(grpForm, n => n.dataset?.testid === 'event-sub-project-scope').length, 0);
  assert.equal(findAll(grpForm, n => n.dataset?.testid === 'event-sub-personal-filters').length, 0);
  assert.equal(findAll(grpForm, n => n.tagName === 'BUTTON' && n.textContent.includes('@我')).length, 0);
});
