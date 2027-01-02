import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const REPO = '101';

test('merge-queue UI formats domain error codes in clear Simplified Chinese and renders read-only vs editable controls cleanly', async () => {
  const requests = [];
  const page = loadConsole(['static/i18n.js', 'static/app.js', 'static/project/catalog.js', 'static/project/merge-queue.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path.startsWith(`/api/repositories/${REPO}/merge-queue`)) {
      return [200, {
        repository_id: REPO,
        base_branch: 'main',
        configs: [],
        config: {
          repository_id: REPO,
          base_branch: 'main',
          enabled: true,
          validation_mode: 'temp_branch',
          merge_method: 'squash',
          build_concurrency: 5,
          timeout_minutes: 60,
          paused: true,
          paused_reason: '合入后树哈希不一致：已自动暂停队列。',
        },
        required_checks: [{ check_key: 'status:Gate / Merge', display_name: 'Gate / Merge', source: 'manual' }],
        check_candidates: [
          { check_key: 'status:Gate / Merge', display_name: 'Gate / Merge', kind: 'status', last_status: 'completed', last_conclusion: 'success' },
          { check_key: 'check:unit', display_name: 'unit', kind: 'check', last_status: 'completed', last_conclusion: 'success' },
        ],
        active_entries: [
          {
            id: 'e1', pr_number: 88, pr_title: 'Fork fix', pr_url: 'https://github.invalid/acme/r/pull/88',
            is_fork: true, locked_head_sha: 'a'.repeat(40), validation_mode: 'temp_branch',
            merge_method: 'squash', state: 'queued', enqueued_source: 'github_write',
          },
        ],
        recent_entries: [
          {
            id: 'e0', pr_number: 87, pr_title: 'Earlier broken PR', pr_url: 'https://github.invalid/acme/r/pull/87',
            is_fork: false, locked_head_sha: 'b'.repeat(40), state: 'removed',
            failure_reason: '必需检查未通过：unit', finished_at: '2027-01-01T12:00:00Z',
          },
        ],
        probe: {
          ok: true,
          native_queue_state: 'disabled',
          allowed_methods: ['squash'],
          unrestricted_push_workflows: ['deploy.yml'],
        },
      }];
    }
    return [200, {}];
  });

  // Verify user-friendly error code mapping directly.
  assert.match(page.run("mqErrorMessage({ code: 'required_checks_empty' })"), /至少选择 1 个必需检查/);
  assert.match(page.run("mqErrorMessage({ code: 'temp_branch_workflow_trigger_missing' })"), /launchpad-queue/);
  assert.match(page.run("mqErrorMessage({ code: 'github_workflow_write_forbidden' })"), /\.github\/workflows\//);
  assert.match(page.run("mqErrorMessage({ code: 'fork_pr_maintainer_approval_required' })"), /Fork PR/);
  assert.match(page.run("mqErrorMessage({ code: 'merge_queue_unknown' })"), /安全策略拒绝/);
  assert.match(page.run("mqErrorMessage({ code: 'merge_queue_entry_merging' })"), /正在执行合入/);
  assert.match(page.run("mqErrorMessage({ code: 'merge_queue_entry_in_flight' })"), /仅支持调整等待中/);
  assert.equal(page.run("mqEntrySourceLabel({ enqueued_source: 'github_write', merge_request_ref: 'github_comment:42' })"), 'GitHub 评论入队');
  assert.equal(page.run("mqEntrySourceLabel({ enqueued_source: 'github_write', merge_request_ref: 'bot_repair_reenqueue:e1' })"), 'Bot 修复重入队');
  assert.equal(page.run("mqEntrySourceLabel({ enqueued_source: 'approval_gate' })"), '审批策略自动入队');
  assert.match(
    page.run("mqErrorMessage({ code: 'merge_method_not_allowed', field: '当前 GitHub 仓库未启用 rebase 合入方式', detail: { allowed_methods: ['squash'] } })"),
    /未启用 rebase 合入方式/,
  );

  // Mount in read-only mode (canConfigure: false) and confirm write controls are withheld.
  page.run(`
    me = { id: 'u2', role: 'user', csrf_token: 'c' };
    renderToken = 1;
    current = { id: '${REPO}', section: 'basic', canConfigure: false, policy: { base_branch: 'main' } };
    badge = (caption, tone) => element('span', caption, 'status' + (tone ? ' status-' + tone : ''));
    button = (caption, onClick, className = 'quiet') => { const b = element('button', caption, className); b.type = 'button'; b.addEventListener('click', onClick); return b; };
    note = text => element('p', text, 'muted');
    field = (labelText, control) => { const l = element('label', labelText); l.append(control); return l; };
    input = (name, value) => { const i = document.createElement('input'); i.name = name; i.value = value || ''; return i; };
    checkbox = (name, checked, labelText) => { const l = element('label', labelText); const i = document.createElement('input'); i.type = 'checkbox'; i.name = name; i.checked = !!checked; l.prepend(i); return l; };
    link = (href, text, cls) => { const a = element('a', text, cls || ''); a.href = href; return a; };
    Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { for (let n = this; n; n = n.parentElement) if (n === document.body) return true; return false; } });
    var mqCard = projectMergeQueueCard();
    document.body.append(mqCard);
  `);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(requests.some(r => r.method === 'GET' && r.path.includes('/merge-queue')), true);
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-paused-banner]')"), true);
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-unrestricted-push-warning]')"), true);
  assert.match(page.run("mqCard.querySelector('[data-testid=mq-unrestricted-push-warning] span').textContent"), /deploy\.yml/);
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-entry-88]')"), true);
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-save-btn]')"), false, 'read-only user must not see save button');
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-pause-btn]')"), false, 'read-only user must not see pause button');
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-resume-btn]')"), false, 'read-only user must not see resume button');
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-remove-88]')"), false, 'read-only user must not see remove button');
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-reorder-top-88]')"), false, 'read-only user must not see reorder buttons');
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-edit-required-checks-btn]').textContent"), '查看上方必需检查 ↑');
});

test('saving projectRequiredChecksCard and then saving projectMergeQueueCard in sequence preserves required checks and syncs live without overwriting', async () => {
  const requests = [];
  let syncedChecks = [{ repository_id: REPO, base_branch: 'main', check_key: 'unit', display_name: 'unit', source: 'github_ruleset' }];
  let manualChecks = [];
  let mqConfig = {
    repository_id: REPO,
    base_branch: 'main',
    enabled: false,
    validation_mode: 'temp_branch',
    merge_method: 'squash',
    build_concurrency: 5,
    timeout_minutes: 60,
    paused: false,
    paused_reason: null,
  };
  const allChecks = () => [...syncedChecks, ...manualChecks];

  const page = loadConsole(
    ['static/i18n.js', 'static/app.js', 'static/project/catalog.js', 'static/project/basic.js', 'static/project/merge-queue.js'],
    (method, path, body) => {
      requests.push({ method, path, body });
      if (method === 'GET' && path.startsWith(`/api/repositories/${REPO}/required-checks`)) {
        return [200, {
          repository_id: REPO,
          base_branch: 'main',
          default_branch: 'main',
          configured: allChecks().length > 0,
          source: syncedChecks.length ? 'github_ruleset' : manualChecks.length ? 'manual' : 'unconfigured',
          items: allChecks(),
          candidates: [
            { check_key: 'status:Gate / Merge', name: 'Gate / Merge', kind: 'status', seen_count: 5 },
            { check_key: 'check:security', name: 'security', kind: 'check', seen_count: 3 },
          ],
          can_configure: true,
        }];
      }
      if (method === 'PUT' && path === `/api/repositories/${REPO}/required-checks`) {
        manualChecks = (body.checks || []).map(c => ({
          repository_id: REPO,
          base_branch: body.base_branch || 'main',
          check_key: c.check_key,
          display_name: c.check_key.replace(/^(?:status|check):/, ''),
          source: 'manual',
        }));
        return [200, {
          repository_id: REPO,
          base_branch: body.base_branch || 'main',
          default_branch: 'main',
          configured: allChecks().length > 0,
          source: syncedChecks.length ? 'github_ruleset' : 'manual',
          items: allChecks(),
          candidates: [
            { check_key: 'status:Gate / Merge', name: 'Gate / Merge', kind: 'status', seen_count: 5 },
            { check_key: 'check:security', name: 'security', kind: 'check', seen_count: 3 },
          ],
          can_configure: true,
        }];
      }
      if (method === 'GET' && path.startsWith(`/api/repositories/${REPO}/merge-queue`)) {
        return [200, {
          repository_id: REPO,
          base_branch: 'main',
          configs: [],
          config: mqConfig,
          required_checks: allChecks(),
          check_candidates: [],
          active_entries: [],
          recent_entries: [],
        }];
      }
      if (method === 'PUT' && path === `/api/repositories/${REPO}/merge-queue/config`) {
        mqConfig = { ...mqConfig, ...body };
        return [200, {
          repository_id: REPO,
          base_branch: 'main',
          configs: [],
          config: mqConfig,
          required_checks: allChecks(),
          check_candidates: [],
          active_entries: [],
          recent_entries: [],
        }];
      }
      return [200, {}];
    },
  );

  page.run(`
    me = { id: 'u1', role: 'admin', csrf_token: 'c' };
    renderToken = 1;
    current = { id: '${REPO}', section: 'basic', canConfigure: true, policy: { base_branch: 'main' } };
    card = title => { const s = element('section', '', 'card'); s.append(element('h2', title)); return s; };
    badge = (caption, tone) => element('span', caption, 'status' + (tone ? ' status-' + tone : ''));
    button = (caption, onClick, className = 'quiet') => { const b = element('button', caption, className); b.type = 'button'; b.addEventListener('click', onClick); return b; };
    note = text => element('p', text, 'muted');
    field = (labelText, control) => { const l = element('label', labelText); l.append(control); return l; };
    input = (name, value) => { const i = document.createElement('input'); i.name = name; i.value = value || ''; return i; };
    checkbox = (name, checked, labelText) => { const l = element('label', labelText); const i = document.createElement('input'); i.type = 'checkbox'; i.name = name; i.checked = !!checked; l.prepend(i); return l; };
    link = (href, text, cls) => { const a = element('a', text, cls || ''); a.href = href; return a; };
    Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { for (let n = this; n; n = n.parentElement) if (n === document.body) return true; return false; } });
    const listeners = new Set();
    var bridge = {
      onUpdated(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      notifyUpdated(detail) { for (const fn of [...listeners]) fn(detail); },
      focusBranch: null,
    };
    var reqCard = projectRequiredChecksCard(true, bridge);
    var mqCard = projectMergeQueueCard(bridge);
    document.body.append(reqCard, mqCard);
  `);
  await new Promise(resolve => setTimeout(resolve, 15));

  // Initial state: both cards show GitHub-synced `unit`.
  assert.deepEqual(
    page.run("mqCard.querySelectorAll('[data-testid=mq-selected-checks] li').map(li => li.dataset.checkKey)"),
    ['unit'],
  );

  // User starts editing build_concurrency (8) and timeout (45) in the queue card, then adds `check:security` in the required-checks card and saves.
  page.run(`
    const cConc = mqCard.querySelector('[data-testid=mq-build-concurrency]');
    cConc.value = '8';
    for (const fn of cConc.listeners.input || []) fn({ target: cConc });
    const tInput = mqCard.querySelector('[data-testid=mq-timeout-minutes]');
    tInput.value = '45';
    for (const fn of tInput.listeners.input || []) fn({ target: tInput });
    const cInput = reqCard.querySelector('[data-testid=required-checks-custom-input]');
    cInput.value = 'check:security';
    reqCard.querySelector('[data-testid=required-checks-add-btn]').click();
    reqCard.querySelector('[data-testid=required-checks-save-btn]').click();
  `);
  await new Promise(resolve => setTimeout(resolve, 15));

  // Queue card immediately mirrors BOTH `unit` and `check:security`, and preserves the unsaved concurrency/timeout drafts.
  assert.deepEqual(
    page.run("mqCard.querySelectorAll('[data-testid=mq-selected-checks] li').map(li => li.dataset.checkKey)"),
    ['unit', 'check:security'],
  );
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-build-concurrency]').value"), '8');
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-timeout-minutes]').value"), '45');

  // Now submit the queue card form (saving concurrency + timeout) -> MUST NOT send `required_checks` or remove `check:security`!
  page.run(`
    const form = mqCard.querySelector('[data-testid=mq-config-form]');
    form.elements = {
      base_branch: mqCard.querySelector('[data-testid=mq-base-branch-input]'),
      mq_enabled: mqCard.querySelector('[data-testid=mq-enabled-checkbox]'),
      merge_method: mqCard.querySelector('[data-testid=mq-merge-method]'),
      build_concurrency: mqCard.querySelector('[data-testid=mq-build-concurrency]'),
      timeout_minutes: mqCard.querySelector('[data-testid=mq-timeout-minutes]'),
    };
    for (const fn of form.listeners.submit || []) fn({ preventDefault() {} });
  `);
  await new Promise(resolve => setTimeout(resolve, 15));

  const mqPut = requests.find(r => r.method === 'PUT' && r.path.endsWith('/merge-queue/config'));
  assert.ok(mqPut, 'merge-queue config PUT issued');
  assert.equal(Object.prototype.hasOwnProperty.call(mqPut.body, 'required_checks'), false, 'queue card must never send required_checks');
  assert.equal(mqPut.body.build_concurrency, 8);
  assert.equal(mqPut.body.timeout_minutes, 45);
  assert.deepEqual(
    page.run("mqCard.querySelectorAll('[data-testid=mq-selected-checks] li').map(li => li.dataset.checkKey)"),
    ['unit', 'check:security'],
  );

  // Client-side guard in required-checks card rejects `workflow:` prefix before saving.
  page.run(`
    const wfInput = reqCard.querySelector('[data-testid=required-checks-custom-input]');
    wfInput.value = 'workflow:CI';
    reqCard.querySelector('[data-testid=required-checks-add-btn]').click();
  `);
  assert.match(page.run("reqCard.querySelector('.required-checks-feedback').textContent"), /不支持 workflow:/);
});

test('merge-queue UI renders pause button, queued-only reorder buttons, and disables remove during merging for editable users', async () => {
  const requests = [];
  const page = loadConsole(['static/i18n.js', 'static/app.js', 'static/project/catalog.js', 'static/project/merge-queue.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path.startsWith(`/api/repositories/${REPO}/merge-queue`)) {
      return [200, {
        repository_id: REPO,
        base_branch: 'main',
        configs: [],
        config: {
          repository_id: REPO,
          base_branch: 'main',
          enabled: true,
          validation_mode: 'temp_branch',
          merge_method: 'squash',
          build_concurrency: 5,
          timeout_minutes: 60,
          paused: false,
          paused_reason: null,
        },
        required_checks: [{ check_key: 'check:unit', display_name: 'unit', source: 'manual' }],
        check_candidates: [],
        active_entries: [
          {
            id: 'e-merge', pr_number: 90, pr_title: 'Merging head', pr_url: 'https://github.invalid/acme/r/pull/90',
            is_fork: false, locked_head_sha: 'a'.repeat(40), validation_mode: 'temp_branch',
            merge_method: 'squash', state: 'merging', checks_passed: true, enqueued_source: 'github_write', merge_request_ref: 'github_comment:7',
          },
          {
            id: 'e-spec', pr_number: 905, pr_title: 'Speculative green child', pr_url: 'https://github.invalid/acme/r/pull/905',
            is_fork: false, locked_head_sha: 'd'.repeat(40), validation_mode: 'temp_branch',
            merge_method: 'squash', state: 'verifying', checks_passed: true, speculative_parent_entry_id: 'e-merge',
            enqueued_source: 'api',
          },
          {
            id: 'e-q1', pr_number: 91, pr_title: 'First queued', pr_url: 'https://github.invalid/acme/r/pull/91',
            is_fork: false, locked_head_sha: 'b'.repeat(40), validation_mode: 'temp_branch',
            merge_method: 'squash', state: 'queued', enqueued_source: 'personal_delegate',
          },
          {
            id: 'e-q2', pr_number: 92, pr_title: 'Second queued', pr_url: 'https://github.invalid/acme/r/pull/92',
            is_fork: false, locked_head_sha: 'c'.repeat(40), validation_mode: 'temp_branch',
            merge_method: 'squash', state: 'queued', enqueued_source: 'github_write', merge_request_ref: 'bot_repair_reenqueue:old',
          },
        ],
        recent_entries: [],
      }];
    }
    return [200, {}];
  });

  page.run(`
    me = { id: 'u1', role: 'super_admin', csrf_token: 'c' };
    renderToken = 1;
    current = { id: '${REPO}', section: 'basic', canConfigure: true, policy: { base_branch: 'main' } };
    badge = (caption, tone) => element('span', caption, 'status' + (tone ? ' status-' + tone : ''));
    button = (caption, onClick, className = 'quiet') => { const b = element('button', caption, className); b.type = 'button'; b.addEventListener('click', onClick); return b; };
    note = text => element('p', text, 'muted');
    field = (labelText, control) => { const l = element('label', labelText); l.append(control); return l; };
    input = (name, value) => { const i = document.createElement('input'); i.name = name; i.value = value || ''; return i; };
    checkbox = (name, checked, labelText) => { const l = element('label', labelText); const i = document.createElement('input'); i.type = 'checkbox'; i.name = name; i.checked = !!checked; l.prepend(i); return l; };
    link = (href, text, cls) => { const a = element('a', text, cls || ''); a.href = href; return a; };
    Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { for (let n = this; n; n = n.parentElement) if (n === document.body) return true; return false; } });
    var mqCard = projectMergeQueueCard();
    document.body.append(mqCard);
  `);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-pause-btn]')"), true, 'editable user sees pause button when enabled and active');
  assert.match(page.run("mqCard.querySelector('.mq-header-title .status').textContent"), /已启用 · 并发 5/);
  assert.match(page.run("mqCard.querySelector('[data-testid=mq-entry-905] .mq-entry-side .status').textContent"), /检查已通过 · 待合入/);
  assert.match(page.run("mqCard.querySelectorAll('[data-testid=mq-entry-905] .mq-entry-meta span').map(el => el.textContent).join(' ')"), /并行叠加验证/);
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-reorder-top-90]')"), false, 'in-flight merging head must not show reorder buttons');
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-remove-90]').disabled"), true, 'merging head remove button must be disabled');
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-reorder-top-91]').disabled"), true, 'first queued entry cannot move up/top');
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-reorder-down-91]').disabled"), false, 'first queued entry can move down');
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-reorder-top-92]').disabled"), false, 'second queued entry can move top');
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-reorder-up-92]').disabled"), false, 'second queued entry can move up');
  assert.equal(page.run("mqCard.querySelector('[data-testid=mq-reorder-down-92]').disabled"), true, 'last queued entry cannot move down');
});
