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
          validation_mode: 'pr_checks_reverify',
          merge_method: 'squash',
          timeout_minutes: 60,
          reverify_workflow: 'pr-operations.yml',
          reverify_workflow_inputs: { pr_number: '{{pr_number}}' },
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
            is_fork: true, locked_head_sha: 'a'.repeat(40), validation_mode: 'pr_checks_reverify',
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
  assert.match(page.run("mqErrorMessage({ code: 'unverified_status_origin' })"), /Commit Status/);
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
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-resume-btn]')"), false, 'read-only user must not see resume button');
  assert.equal(page.run("!!mqCard.querySelector('[data-testid=mq-remove-88]')"), false, 'read-only user must not see remove button');
});
