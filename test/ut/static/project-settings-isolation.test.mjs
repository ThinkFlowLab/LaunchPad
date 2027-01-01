import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/i18n.js', 'static/app.js', 'static/views.js', 'static/project.js', 'static/manager.js'];

test('project settings catalog exposes 8 role-uniform business sections including automation and moves roles entry under AI team role pool', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const expectedKeys = ['basic', 'automation', 'model', 'machine', 'schedules', 'members', 'integrations', 'approval-policy'];

  for (const role of ['project_admin', 'super_admin']) {
    page.run(`me = { id: 'u-${role}', role: '${role}' }`);
    assert.deepEqual(Array.from(page.run('visibleProjectSettingsSections().map(([k]) => k)')), expectedKeys, role);
    assert.equal(page.run("isProjectSettingsSection('admin')"), false, role);
    assert.equal(page.run("isProjectSettingsSection('roles')"), false, role);
    assert.equal(page.run("isProjectSettingsSection('automation')"), true, role);
    assert.equal(page.run("projectSectionCaption('admin')"), null, role);
    assert.equal(page.run("projectSectionCaption('ai')"), 'AI 团队', role);
    assert.equal(page.run("projectSectionCaption('roles')"), '角色与工作流', role);
    assert.equal(page.run("projectSectionCaption('basic')"), '基本与自动化', role);
    assert.equal(page.run("projectSectionCaption('automation')"), '自动化规则', role);
    assert.equal(page.run("projectSectionCaption('members')"), '成员与权限', role);
    assert.equal(page.run("projectSectionCaption('integrations')"), '接入与对外', role);
    assert.deepEqual(Array.from(page.run('projectNavigationGroups().map(([title]) => title)')), ['项目工作', '设置'], role);
    assert.ok(Array.from(page.run('projectNavigationGroups()[0][1].map(([k]) => k)')).includes('ai/roles'), role);
  }
});

test('normalizeProjectHash redirects all retired project settings routes (including admin & members tabs) cleanly', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const norm = hash => {
    const val = page.run(`normalizeProjectHash(${JSON.stringify(hash)})`);
    return val == null ? val : JSON.parse(JSON.stringify(val));
  };

  assert.deepEqual(norm('#/projects/101/notes'), { hash: '#/projects/101/knowledge' });
  assert.deepEqual(norm('#/projects/101/overview/delivery'), { hash: '#/projects/101/overview' });
  assert.deepEqual(norm('#/projects/101/overview/delivery?window=30d&metric=ci_first_pass'), { hash: '#/projects/101/overview' });
  assert.deepEqual(norm('#/projects/101/overview/ops'), { hash: '#/projects/101/overview' });
  assert.deepEqual(norm('#/projects/101/triggers'), { hash: '#/projects/101/automation', focus: 'automation-event-intake' });
  assert.deepEqual(norm('#/projects/101/basic?tab=events'), { hash: '#/projects/101/automation', focus: 'automation-event-intake' });
  assert.deepEqual(norm('#/projects/101/schedules?tab=events'), { hash: '#/projects/101/automation', focus: 'automation-rules-table' });
  assert.deepEqual(norm('#/projects/101/schedules?tab=guard'), { hash: '#/projects/101/automation', focus: 'actions-schedule-guard' });
  assert.deepEqual(norm('#/projects/101/secrets'), { hash: '#/projects/101/machine?tab=secrets' });
  assert.deepEqual(norm('#/projects/101/board'), { hash: '#/projects/101/integrations?tab=board' });
  assert.equal(norm('#/projects/101/external'), null);
  assert.equal(norm('#/projects/101/external/client-9'), null);
  assert.equal(page.run("projectSectionCaption('external')"), null);
  assert.deepEqual(norm('#/projects/101/admin'), { hash: '#/projects/101/basic' });
  assert.deepEqual(norm('#/projects/101/admin?tab=controls'), { hash: '#/projects/101/basic' });
  assert.deepEqual(norm('#/projects/101/admin?tab=compute'), { hash: '#/projects/101/machine' });
  assert.deepEqual(norm('#/projects/101/admin?tab=ssh'), { hash: '#/projects/101/machine?tab=ssh' });
  assert.deepEqual(norm('#/projects/101/admin?tab=eval'), { hash: '#/projects/101/roles?tab=eval' });
  assert.deepEqual(norm('#/projects/101/admin?tab=skill-candidates'), { hash: '#/projects/101/roles?tab=skill-candidates' });
  assert.deepEqual(norm('#/projects/101/members?tab=account'), { hash: '#/projects/101/integrations' });
  assert.deepEqual(norm('#/projects/101/members?tab=board'), { hash: '#/projects/101/integrations?tab=board' });
  assert.equal(norm('#/projects/101/members?tab=external&client=c-1'), null);
  assert.deepEqual(norm('#/projects/101/workflows/review.pr'), { hash: '#/projects/101/automation', focus: 'automation-dispatch-prompt' });
  assert.deepEqual(norm('#/projects/101/workflows/rules.files'), { hash: '#/projects/101/roles?tab=library', focus: 'rule-sources' });
  assert.deepEqual(norm('#/projects/101/rules'), { hash: '#/projects/101/roles?tab=library', focus: 'rule-sources' });
  assert.deepEqual(norm('#/projects/101/roles?tab=manager'), { hash: '#/projects/101/automation', focus: 'automation-dispatch-prompt' });
  assert.deepEqual(norm('#/projects/101/roles?view=manager'), { hash: '#/projects/101/automation', focus: 'automation-dispatch-prompt' });
  assert.deepEqual(norm('#/projects/101/tasks'), { hash: '#/projects/101/roles' });
  assert.deepEqual(norm('#/projects/101/roles?view=skills'), { hash: '#/projects/101/roles?tab=library' });
  assert.deepEqual(norm('#/projects/101/roles?view=library'), { hash: '#/projects/101/roles?tab=library' });
  assert.deepEqual(
    norm('#/projects/101/roles/manager?dispatch=evt-1&dispatch_decision=create'),
    { hash: '#/projects/101/activity?dispatch=evt-1&dispatch_decision=create' },
  );
  assert.equal(norm('#/projects/101/basic'), null);
  assert.equal(norm('#/projects/101/automation'), null);
  assert.equal(norm('#/projects/101/integrations'), null);
});

test('cleanStandingRule normalizes structured rule payloads and strips create-only fields on continue/ignore actions', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const createRule = page.run(`cleanStandingRule({
    id: ' issue-opened ',
    event: 'issue.opened',
    action: 'create',
    writes: ['review', 'review'],
    role: 'reviewer',
    reason: ' Auto review ',
    enabled: true,
    when: { labels_any: [' bug ', ''], labels_none: [' hold '] },
  })`);
  assert.deepEqual(JSON.parse(JSON.stringify(createRule)), {
    id: 'issue-opened',
    event: 'issue.opened',
    action: 'create',
    role: 'reviewer',
    writes: ['review'],
    reason: 'Auto review',
    enabled: true,
    when: { labels_any: ['bug'], labels_none: ['hold'] },
  });

  const ignoreRule = page.run(`cleanStandingRule({
    id: 'skip-bot',
    event: 'issue.updated',
    action: 'ignore',
    writes: ['review'],
    role: 'reviewer',
    reason: 'Ignore noisy edits',
    enabled: false,
  })`);
  assert.deepEqual(JSON.parse(JSON.stringify(ignoreRule)), {
    id: 'skip-bot',
    event: 'issue.updated',
    action: 'ignore',
    reason: 'Ignore noisy edits',
    enabled: false,
  });

  // Legacy work-based rules normalize identically to src/dispatch/rules.ts.
  const legacyCases = [
    ['review.issue', 'reviewer', ['review']],
    ['reply', 'reviewer', ['github']],
    ['actions.failures', 'dev', ['actions_rerun', 'github']],
    ['release.notes', 'reviewer', []],
    ['custom.legacy', 'reviewer', []],
  ];
  for (const [work, role, writes] of legacyCases) {
    const mapped = page.run(`cleanStandingRule({ id: 'legacy', event: 'issue.opened', action: 'create', work: ${JSON.stringify(work)}, reason: 'Legacy' })`);
    assert.deepEqual(JSON.parse(JSON.stringify(mapped)), { id: 'legacy', event: 'issue.opened', action: 'create', role, writes, reason: 'Legacy' });
  }
  assert.throws(() => page.run('cleanStandingRule(null)'), /必须是对象/);
  assert.throws(() => page.run('cleanStandingRule([])'), /必须是对象/);
});

test('standingRulesCard rejects non-object JSON entries without corrupting rulesDraft and toggles rules in place', async () => {
  const saves = [];
  const page = loadConsole(scripts, (method, path, body) => {
    if (method === 'PUT' && path === '/api/repositories/101/manager') {
      saves.push(body);
      return [200, { saved: true }];
    }
    return [200, {}];
  });
  page.run(`
    globalThis.structuredClone = v => JSON.parse(JSON.stringify(v));
    globalThis.__standingRefreshed = 0;
    current = { id: '101', section: 'roles' };
    roleConfigName = r => r.name || r.role_id;
  `);
  const manager = {
    prompt: { revision: 3 },
    standing_rules: {
      source: 'saved',
      revision: 3,
      rules: [{ id: 'rule-1', event: 'issue.opened', action: 'create', writes: ['review'], reason: 'Auto review', enabled: true }],
    },
  };
  const card = page.run(`standingRulesCard(${JSON.stringify(manager)}, { configuration: { roles: [{ role_id: 'reviewer', name: '检视' }] } }, () => { globalThis.__standingRefreshed++; })`);
  const editor = card.querySelector('textarea');
  const form = card.querySelector('form');
  const message = card.querySelector('.view-error');
  const applyBtn = card.querySelectorAll('button').find(b => b.textContent === '应用 JSON 到列表');
  const initialToggle = card.querySelector('.standing-rule-toggle input');
  assert.ok(editor && form && message && applyBtn && initialToggle);

  initialToggle.checked = false;
  for (const fn of initialToggle.listeners.change || []) fn({ target: initialToggle });
  assert.equal(card.querySelector('.standing-rule-toggle input'), initialToggle);
  assert.equal(card.querySelector('.standing-rule-item').classList.contains('is-disabled'), true);
  assert.equal(card.querySelector('.standing-rule-summary').textContent.startsWith('（停用）'), true);

  editor.value = '[null]';
  for (const fn of editor.listeners.input || []) fn({ target: editor });
  applyBtn.click();
  assert.equal(message.textContent, '常设规则数组中的每一项都必须是对象。');
  assert.equal(card.querySelectorAll('.standing-rule-item').length, 1);

  await Promise.all((form.listeners.submit || []).map(fn => fn({ preventDefault() {} })));
  assert.equal(message.textContent, '常设规则数组中的每一项都必须是对象。');
  assert.equal(saves.length, 0);

  initialToggle.checked = true;
  for (const fn of initialToggle.listeners.change || []) fn({ target: initialToggle });
  assert.match(message.textContent, /此前未应用的手动 JSON 草稿已替换/);
  await Promise.all((form.listeners.submit || []).map(fn => fn({ preventDefault() {} })));
  assert.equal(saves.length, 1);
  assert.equal(saves[0].standing_rules.length, 1);
  assert.equal(saves[0].standing_rules[0].id, 'rule-1');
  assert.equal(saves[0].standing_rules[0].enabled, true);
  assert.equal(page.run('globalThis.__standingRefreshed'), 1);
});

test('machineSection renders 4 cohesive subtabs with in-place read-only resource overrides for non-super-admins and removes duplicate SSH summary card', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  assert.equal(page.run('typeof projectSshAliasesSummaryCard'), 'undefined');
  const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
  const envPayload = {
    can_configure: true,
    observation: { status: 'available', state: 'running', checked_at: '2026-12-12T00:00:00Z' },
    environment: {
      state: 'running',
      generation: 1,
      computer: {
        cpus: 2, memory_mb: 2048, pids: 256, tmp_mb: 512,
        network_policy: 'internet egress',
        inherited: ['cpus', 'memory_mb', 'pids', 'tmp_mb'],
        defaults: { cpus: 2, memory_mb: 2048, pids: 256, tmp_mb: 512 },
        bounds: { cpus: [0.5, 16], memory_mb: [256, 32768], pids: [32, 4096], tmp_mb: [64, 8192] },
      },
    },
    running_tasks: [],
    queued_tasks: [],
  };
  page.run(`
    me = { id: 'u-member', role: 'project_admin', csrf_token: 'csrf' };
    location.hash = '#/projects/101/machine';
    current = { id: '101', section: 'machine', canConfigure: true, concurrencyDefault: 2, policy: { task_concurrency: null }, rules: { computer: {} }, environment: ${JSON.stringify(envPayload)} };
  `);
  const nodes = page.run('machineSection()');
  const tabs = nodes[0].querySelectorAll('a').map(a => [a.textContent, a.href]);
  assert.deepEqual(tabs, [
    ['电脑与资源', '#/projects/101/machine'],
    ['构建与软件', '#/projects/101/machine?tab=build'],
    ['环境与密钥', '#/projects/101/machine?tab=secrets'],
    ['SSH 主机', '#/projects/101/machine?tab=ssh'],
  ]);
  const rendered = nodes.map(textOf).join(' ');
  assert.match(rendered, /容器资源与外网访问/);
  assert.match(rendered, /由超级管理员统一维护/);
});

test('a late project refresh cannot reopen Manager after switching to Dev', async () => {
  const page = loadConsole(scripts, () => [200, {}]);
  page.run(`
    current = { id: '101', section: 'roles', item: 'manager' };
    location.hash = '#/projects/101/roles/manager';
    const reads = Promise.withResolvers(), renderedItems = [];
    loadProject = () => reads.promise;
    renderProject = address => renderedItems.push(address.item);
  `);
  const saving = page.run("reloadWith('saved')");
  // The new route has started loading, but current.item still names the previous form.
  page.run("location.hash = '#/projects/101/roles/dev'; renderToken++; reads.resolve()");
  await saving;
  assert.equal(page.run('renderedItems.length'), 0);
  // A save finishing after navigation started must also use the URL, not the old form.
  await page.run('reloadProject()');
  assert.deepEqual(Array.from(page.run('renderedItems')), ['dev']);
});

test('#493: computeConcurrencyGuidance derives spec recommendations, split copy, and non-blocking advisories', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const runGuidance = args => JSON.parse(JSON.stringify(page.run(`computeConcurrencyGuidance(${JSON.stringify(args)})`)));

  const normal = runGuidance({ cpus: 4, memoryMb: 8192, pids: 1024, tmpMb: 2048, effectiveConcurrency: 4, reviewReserved: 1, platformConcurrency: 12 });
  assert.equal(normal.recommendedMin, 4);
  assert.equal(normal.recommendedMax, 5);
  assert.equal(normal.bottleneck, '内存');
  assert.equal(normal.validReserved, true);
  assert.match(normal.splitText, /总并发 4：非检视上限 3，检视保底 1 \/ 空闲时可用 4/);
  assert.deepEqual(normal.advisories, []);

  const overloaded = runGuidance({ cpus: 2, memoryMb: 4096, pids: 512, tmpMb: 1024, effectiveConcurrency: 12, reviewReserved: 6, platformConcurrency: 8 });
  assert.equal(overloaded.recommendedMax, 2);
  assert.match(overloaded.splitText, /总并发 12：非检视上限 6，检视保底 6 \/ 空闲时可用 12/);
  assert.deepEqual(overloaded.advisories.map(a => a.code), ['exceeds_computer_spec', 'exceeds_platform_guardrail']);

  const invalidR = runGuidance({ cpus: 2, memoryMb: 4096, pids: 512, tmpMb: 1024, effectiveConcurrency: 3, reviewReserved: 3, platformConcurrency: null });
  assert.equal(invalidR.validReserved, false);
  assert.match(invalidR.splitText, /最大可设 2/);
});

test('#493: project concurrencyForm renders computer specs, review_reserved_slots, and saves clamped updates cleanly', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
  const envPayload = {
    can_configure: true,
    observation: { status: 'available', state: 'running', checked_at: '2026-12-28T00:00:00Z' },
    environment: {
      state: 'running',
      generation: 1,
      computer: {
        cpus: 4, memory_mb: 8192, pids: 1024, tmp_mb: 2048,
        network_policy: 'internet egress',
      },
    },
    running_tasks: [],
    queued_tasks: [],
  };
  page.run(`
    me = { id: 'u-admin', role: 'super_admin', csrf_token: 'csrf' };
    location.hash = '#/projects/101/machine';
    current = {
      id: '101', section: 'machine', canConfigure: true,
      concurrencyDefault: 2, platformConcurrency: 6,
      policy: { task_concurrency: 10, review_reserved_slots: 4 },
      rules: { computer: {} },
      environment: ${JSON.stringify(envPayload)},
    };
  `);
  const card = page.run('concurrencyForm(true)');
  const rendered = textOf(card);
  assert.match(rendered, /4 CPU · 内存 8 GB · 进程 1024 个 · \/tmp 2 GB/);
  assert.match(rendered, /建议并发参考：4–5 个/);
  assert.match(rendered, /平台全局护栏/);
  assert.match(rendered, /总并发 10：非检视上限 6，检视保底 4 \/ 空闲时可用 10/);
  assert.match(rendered, /高于当前电脑规格建议上限（5/);
  assert.match(rendered, /高于平台全局总并发护栏（6）/);
});

test('basic settings carry the PR Steward switch with the other permissions and send it alone when it changes; the steward usage is asked for by project administrators alone', async () => {
  const calls = [];
  const page = loadConsole(scripts, (method, path, body) => {
    calls.push({ method, path, body });
    return path === '/api/repositories/101/steward' ? [200, { repository_id: '101', steward_enabled: true, budgets: { repository_pushes: { used: 1, limit: 10, exhausted: false } }, paused: [], actions: [] }] : [200, {}];
  });
  // The sandbox DOM has no form.elements; the permissions form reads its controls by name. Answer as a browser would.
  page.run(`
    globalThis.CustomEvent = class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } };
    const nativeCreateElement = document.createElement;
    document.createElement = tag => {
      const el = nativeCreateElement(tag);
      if (el.tagName === 'INPUT') el.checkValidity = () => true;
      el.dispatchEvent = event => { for (const listener of el.listeners[event.type] || []) listener(event); };
      if (el.tagName === 'FORM') Object.defineProperty(el, 'elements', { get() {
        const controls = el.querySelectorAll('input, select, textarea').filter(control => control.name);
        const named = Object.assign([...controls], {});
        for (const name of new Set(controls.map(control => control.name))) {
          const radios = controls.filter(control => control.name === name && control.type === 'radio');
          named[name] = radios.length ? { value: (radios.find(radio => radio.checked) || {}).value || '' } : controls.find(control => control.name === name);
        }
        return named;
      } });
      return el;
    };
  `);
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 5)); };
  const open = async canConfigure => {
    page.run(`repositories = []; me = { id: 'u-admin', role: 'project_admin', csrf_token: 'csrf' }; location.hash = '#/projects/101/basic';
      current = { id: '101', section: 'basic', canConfigure: ${canConfigure}, policy: { enabled: true, steward_enabled: 1 }, repository: { full_name: 'acme/app', id: '101' } };`);
    const nodes = page.run('basicSection()');
    await settle();
    return nodes[0];
  };
  const layout = await open(true);
  const usage = layout.querySelectorAll('[data-testid=project-steward-usage]');
  assert.equal(usage.length, 1, 'the administrator sees the steward usage of the project');
  assert.ok(page.requests.includes('GET /api/repositories/101/steward'), 'it reads the steward status of the project');
  const toggle = layout.querySelectorAll('.project-permissions-card input').find(input => input.name === 'steward_enabled');
  assert.equal(toggle.checked, true, 'it shows the saved switch');
  const submit = async checked => {
    const before = calls.length;
    toggle.checked = checked;
    const form = toggle.closest('form');
    for (const listener of form.listeners.submit || []) listener({ type: 'submit', target: form, preventDefault() {} });
    await settle();
    return calls.slice(before).filter(request => request.method === 'PATCH');
  };
  assert.deepEqual(await submit(true), [], 'nothing is sent while the switch keeps its saved state');
  const sent = await submit(false);
  assert.deepEqual(sent.map(request => `${request.method} ${request.path}`), ['PATCH /api/repositories/101/policy']);
  const patch = sent.filter(request => request.method === 'PATCH').at(-1).body;
  assert.deepEqual(patch, { steward_enabled: false }, 'only the switch that changed is sent');

  const before = page.requests.length;
  const readOnly = await open(false);
  assert.equal(readOnly.querySelectorAll('[data-testid=project-steward-usage]').length, 0, 'a member who cannot configure the project does not get the usage');
  assert.ok(!page.requests.slice(before).includes('GET /api/repositories/101/steward'), 'and nothing is asked for');
  const frozen = readOnly.querySelectorAll('.project-permissions-card input').find(input => input.name === 'steward_enabled');
  assert.equal(frozen.closest('fieldset').disabled, true, 'the switch is read-only with the rest of the form');
});
