import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = [
  'static/app.js',
  'static/views.js',
  'static/project.js',
  'static/channel-console.js',
  'static/identity.js',
  'static/personal-delegates.js',
];

const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');

test('personal routes (#/me/skills, #/me/delegates, and #/identity/* aliases) resolve titles and active nav', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  page.run("me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 'csrf' };");

  assert.equal(page.run("unknownAddress('#/me/skills')"), false);
  assert.equal(page.run("unknownAddress('#/me/delegates')"), false);
  assert.equal(page.run("addressTab('#/me/skills')"), 'identity');
  assert.equal(page.run("addressTab('#/me/delegates')"), 'identity');

  page.run("tab = 'identity'; location.hash = '#/me/skills';");
  assert.equal(page.run('pageTitleFor(false, null)'), '我的 Skill');
  assert.equal(page.run('personalSettingsNav()').querySelector('a[aria-current=page]').textContent, '我的 Skill');

  page.run("tab = 'identity'; location.hash = '#/me/delegates';");
  assert.equal(page.run('pageTitleFor(false, null)'), '个人代理与授权');
  assert.equal(page.run('personalSettingsNav()').querySelector('a[aria-current=page]').textContent, '个人代理与授权');
});

test('#/me/skills renders owner skills and allows arbitrary user-defined delegate label helpers', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/me/skills') {
      return [200, {
        total: 1,
        skills: [{
          id: 'personal:u1:backend-review',
          slug: 'backend-review',
          name: 'Backend Review',
          description: 'Checks API contracts',
          latest_version: 2,
          file_count: 1,
          updated_at: '2026-12-21T10:00:00Z',
        }],
      }];
    }
    return [200, {}];
  });
  page.run("me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 'csrf' }; tab = 'identity'; location.hash = '#/me/skills';");
  await page.run('renderIdentity()');
  const panel = page.$('identity-panel');
  assert.ok(panel.querySelector('[data-testid=personal-skills-page]'));
  assert.ok(panel.querySelector('[data-testid=personal-skill-row-backend-review]'));
  assert.match(textOf(panel), /Backend Review/);

  // Allowed action helpers round-trip arbitrary custom labels with zero hardcoded names.
  const actions = JSON.parse(JSON.stringify(page.run(
    "pdNormalizeAllowedActionsFromForm({ 'review.approve': true, 'review.comment': true }, 'ship-ready, qa-ok', 'needs-work')",
  )));
  assert.deepEqual(actions, ['review.approve', 'review.comment', 'label.add:ship-ready', 'label.add:qa-ok', 'label.remove:needs-work']);
  const split = JSON.parse(JSON.stringify(page.run(`pdSplitAllowedActions(${JSON.stringify(actions)})`)));
  assert.equal(split.review['review.approve'], true);
  assert.deepEqual(split.addLabels, ['ship-ready', 'qa-ok']);
  assert.deepEqual(split.removeLabels, ['needs-work']);
});

test('#/me/delegates renders multi-App coverage, enforces interactive-only pr.merge in permission table, and lists delegates', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/me/identity') {
      return [200, {
        identity: {
          principal_id: 'u1',
          username: 'alice',
          active: true,
          github: { identity_id: 'gh-1', github_user_id: '5001', login: 'alice-gh', status: 'active', has_credentials: true },
          feishu: [{ identity_id: 'fs-1', connector: 'c1:cli_1', external_tenant: 't1', open_id: 'ou_1', display_name: 'Alice', status: 'active' }],
        },
        repositories: [
          { repository_id: 'r1', full_name: 'orgA/api', account_id: 'acc-a', owner_id: '10', github_role: 'maintain', is_org_owner: false, source: 'collaborators' },
          { repository_id: 'r2', full_name: 'orgB/web', account_id: 'acc-b', owner_id: '20', github_role: 'write', is_org_owner: false, source: 'collaborators' },
        ],
      }];
    }
    if (method === 'GET' && path.startsWith('/api/me/github-delegations')) {
      return [200, {
        groups: [
          {
            account_id: 'acc-a',
            account_name: 'OrgA Work App',
            app_id: '111',
            state: 'login_app_reusable',
            authorize_url: null,
            callback_url: 'https://bot.example/auth/github/callback',
            app_settings_url: null,
            delegation: null,
            repositories: [{ repository_id: 'r1', full_name: 'orgA/api', github_role: 'maintain', is_org_owner: false }],
          },
          {
            account_id: 'acc-b',
            account_name: 'OrgB Work App',
            app_id: '222',
            state: 'needs_working_app_oauth',
            authorize_url: 'https://bot.example/auth/github/delegate/start?account_id=acc-b',
            callback_url: 'https://bot.example/auth/github/callback',
            app_settings_url: null,
            delegation: null,
            repositories: [{ repository_id: 'r2', full_name: 'orgB/web', github_role: 'write', is_org_owner: false }],
          },
        ],
      }];
    }
    if (method === 'GET' && path === '/api/me/github-permissions') {
      return [200, { permissions: [] }];
    }
    if (method === 'GET' && path === '/api/me/delegates') {
      return [200, {
        delegates: [{
          id: 'del-1',
          name: 'My Codeowner Delegate',
          enabled: true,
          mode: 'shadow',
          repository_ids: ['r1'],
          skill_ids: [],
          trigger_events: ['pull_request.review_requested'],
          trigger_conditions: {},
          allowed_actions: ['review.approve'],
          human_only_paths: [],
          max_changed_lines: 600,
          notify_mode: 'escalations_only',
          max_runs_per_day: 50,
          revision: 1,
        }],
      }];
    }
    if (method === 'GET' && path === '/api/me/skills') return [200, { skills: [], total: 0 }];
    if (method === 'GET' && path === '/api/me/models') return [200, { models: [] }];
    return [200, {}];
  });

  page.run("me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 'csrf' }; tab = 'identity'; location.hash = '#/me/delegates';");
  await page.run('renderIdentity()');

  const panel = page.$('identity-panel');
  assert.ok(panel.querySelector('[data-testid=personal-delegates-page]'));
  assert.ok(panel.querySelector('[data-testid=working-app-group-acc-a]'));
  assert.ok(panel.querySelector('[data-testid=working-app-group-acc-b]'));
  assert.match(textOf(panel), /OrgA Work App/);
  assert.match(textOf(panel), /OrgB Work App/);
  assert.match(textOf(panel), /orgA\/api \(maintain\)/);
  assert.ok(panel.querySelector('[data-testid=personal-delegate-row-del-1]'));

  // Source personal permission table must NEVER offer autonomous mode for pr.merge.
  const mergeSelect = panel.querySelector('[data-testid=perm-mode-pr-merge]');
  assert.ok(mergeSelect);
  const mergeValues = mergeSelect.querySelectorAll('option').map(o => o.value);
  assert.deepEqual(mergeValues, ['disabled', 'interactive']);

  const approveSelect = panel.querySelector('[data-testid=perm-mode-pr-review-approve]');
  assert.ok(approveSelect);
  const approveValues = approveSelect.querySelectorAll('option').map(o => o.value);
  assert.deepEqual(approveValues, ['disabled', 'interactive', 'autonomous']);
});
