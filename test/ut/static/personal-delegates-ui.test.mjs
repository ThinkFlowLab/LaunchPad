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

// Coverage groups exactly as GET /api/me/github-delegations returns them (WorkingAppDelegationGroup in src/personal-delegates/auth.ts).
const coverageGroup = (accountId, name, state, extra = {}) => ({
  account_id: accountId,
  account_name: name,
  account_type: state === 'unsupported_token_account' ? 'bot_account' : 'github_app',
  app_id: state === 'unsupported_token_account' ? null : accountId.replace(/\D/g, '') || '1',
  scope_owner_id: null,
  is_login_app: false,
  state,
  delegation: null,
  oauth_configured: state === 'oauth_required' || state === 'ready',
  settings_url: null,
  expected_callback_url: 'https://bot.example/auth/github/callback',
  auth_start_url: null,
  repositories: [],
  permissions: [],
  ...extra,
});

const delegatesIdentity = repositories => [200, {
  identity: {
    principal_id: 'u1',
    username: 'alice',
    active: true,
    github: { identity_id: 'gh-1', github_user_id: '5001', login: 'alice-gh', status: 'active', has_credentials: true },
    feishu: [{ identity_id: 'fs-1', connector: 'c1:cli_1', external_tenant: 't1', open_id: 'ou_1', display_name: 'Alice', status: 'active' }],
  },
  repositories,
}];

function delegatesPage({ groups, permissions = [], delegates = [], onRequest = () => null }) {
  const repositories = groups.flatMap(g => g.repositories.map(r => ({ ...r, account_id: g.account_id, owner_id: '10', source: 'collaborators' })));
  const state = { permissions };
  const page = loadConsole(scripts, (method, path, body) => {
    const custom = onRequest(method, path, body, state);
    if (custom) return custom;
    if (method === 'GET' && path === '/api/me/identity') return delegatesIdentity(repositories);
    if (method === 'GET' && path.startsWith('/api/me/github-delegations')) return [200, { github_bound: true, groups, uncovered_repository_ids: [] }];
    if (method === 'GET' && path === '/api/me/github-permissions') return [200, { permissions: state.permissions }];
    if (method === 'GET' && path === '/api/me/delegates') return [200, { delegates }];
    if (method === 'GET' && path === '/api/me/skills') return [200, { skills: [], total: 0 }];
    if (method === 'GET' && path === '/api/me/models') return [200, { models: [] }];
    return [200, {}];
  });
  page.run("me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 'csrf' }; tab = 'identity'; location.hash = '#/me/delegates';");
  return { page, state };
}

const radios = ladder => ladder.querySelectorAll('input');
const checkedMode = ladder => radios(ladder).find(r => r.checked)?.value;
// Picks a segment the way a browser does: one radio checked, then its change event.
function choose(ladder, value) {
  const target = radios(ladder).find(r => r.value === value);
  assert.ok(target, `segment ${value}`);
  for (const r of radios(ladder)) r.checked = r === target;
  for (const fn of target.listeners.change || []) fn({ type: 'change', target });
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('#/me/delegates authorization card renders the action of every backend coverage state and lists delegates', async () => {
  let enabledBody = null;
  const repo = (id, fullName, role = 'write') => ({ repository_id: id, full_name: fullName, github_role: role, is_org_owner: false });
  const { page } = delegatesPage({
    groups: [
      coverageGroup('acc-1', 'Login App', 'login_app_available', { is_login_app: true, repositories: [repo('r1', 'orgA/api', 'maintain')] }),
      coverageGroup('acc-2', 'OrgB Work App', 'oauth_required', {
        auth_start_url: '/auth/github/delegate/start?account_id=acc-2&return_to=%2F%23%2Fme%2Fdelegates',
        repositories: [repo('r2', 'orgB/web')],
      }),
      coverageGroup('acc-3', 'Legacy App', 'oauth_unconfigured', {
        settings_url: 'https://github.com/organizations/orgC/settings/apps/legacy',
        repositories: [repo('r3', 'orgC/legacy', 'admin')],
      }),
      coverageGroup('acc-4', 'Bot PAT', 'unsupported_token_account', { repositories: [repo('r4', 'orgD/pat')] }),
      coverageGroup('acc-5', 'Ready App', 'ready', {
        delegation: { id: 'pgd_1', auth_kind: 'working_app_oauth', github_user_id: '5001', github_login: 'alice-gh', status: 'active', expires_at: null, updated_at: '2026-12-21T10:00:00Z' },
        repositories: [repo('r5', 'orgE/ready')],
      }),
    ],
    delegates: [{
      id: 'del-1', name: 'My Codeowner Delegate', enabled: true, mode: 'shadow', repository_ids: ['r1'], skill_ids: [],
      trigger_events: ['pull_request.review_requested'], trigger_conditions: {}, allowed_actions: ['review.approve'],
      human_only_paths: [], max_changed_lines: 600, notify_mode: 'escalations_only', max_runs_per_day: 50, revision: 1,
    }],
    onRequest: (method, path, body) => {
      if (method === 'POST' && path === '/api/me/github-delegations/enable-login-app') { enabledBody = body; return [201, { delegation: {} }]; }
      return null;
    },
  });
  await page.run('renderIdentity()');
  const panel = page.$('identity-panel');
  const group = id => panel.querySelector(`[data-testid=working-app-group-${id}]`);

  // login_app_available: reuse the login App's authorization in place.
  assert.match(textOf(group('acc-1')), /可直接复用登录 App/);
  const reuse = group('acc-1').querySelector('[data-testid=working-app-enable-login]');
  assert.ok(reuse, 'login App reuse button');
  reuse.click();
  await settle();
  assert.deepEqual(enabledBody, { account_id: 'acc-1' });

  // oauth_required: go to that working App's OAuth flow.
  const authorize = group('acc-2').querySelector('[data-testid=working-app-authorize]');
  assert.ok(authorize, 'authorize link');
  assert.equal(authorize.href, '/auth/github/delegate/start?account_id=acc-2&return_to=%2F%23%2Fme%2Fdelegates');

  // oauth_unconfigured: no authorize action; the callback URL to register and the App settings page instead.
  assert.equal(group('acc-3').querySelector('[data-testid=working-app-authorize]'), null);
  assert.match(textOf(group('acc-3').querySelector('[data-testid=working-app-oauth-setup]')), /https:\/\/bot\.example\/auth\/github\/callback/);
  assert.equal(group('acc-3').querySelector('[data-testid=working-app-settings]').href, 'https://github.com/organizations/orgC/settings/apps/legacy');

  // unsupported_token_account: says it is not supported and offers nothing.
  assert.match(textOf(group('acc-4')), /令牌账号/);
  assert.equal(group('acc-4').querySelectorAll('button, a').length, 0);

  // ready: shows how it was authorized and can be revoked.
  assert.match(textOf(group('acc-5')), /授权方式：工作 App OAuth/);
  assert.ok(group('acc-5').querySelectorAll('button').some(b => b.textContent === '撤销个人授权'));

  assert.match(textOf(panel), /orgA\/api \(maintain\)/);
  assert.ok(panel.querySelector('[data-testid=personal-delegate-row-del-1]'));

  // Source permission table ONLY renders authorized, usable working Apps (`state === 'ready'`).
  // Unauthorized working Apps (login_app_available, oauth_required, oauth_unconfigured) and token accounts are excluded.
  assert.equal(panel.querySelector('[data-testid=perm-app-acc-1]'), null);
  assert.equal(panel.querySelector('[data-testid=perm-app-acc-2]'), null);
  assert.equal(panel.querySelector('[data-testid=perm-app-acc-3]'), null);
  assert.equal(panel.querySelector('[data-testid=perm-app-acc-4]'), null);
  const readyBlock = panel.querySelector('[data-testid=perm-app-acc-5]');
  assert.ok(readyBlock, 'ready working App renders in permission table');
  assert.equal(readyBlock.tagName, 'DETAILS');
  assert.equal(readyBlock.open, false, 'permission block is collapsed by default');
  assert.match(textOf(readyBlock.querySelector('[data-testid=perm-app-summary-acc-5]')), /Ready App.*已授权.*1 个仓库.*全部默认关闭/);
  const general = panel.querySelector('[data-testid=perm-general-acc-5]');
  // pr.merge never offers autonomous; the App policy has no "inherit" segment.
  assert.deepEqual(radios(general.querySelector('[data-testid=perm-mode-pr-merge]')).map(r => r.value), ['disabled', 'interactive']);
  assert.deepEqual(radios(general.querySelector('[data-testid=perm-mode-pr-review-approve]')).map(r => r.value), ['disabled', 'interactive', 'autonomous']);
  // The page no longer claims the console writes GitHub through this table.
  assert.match(textOf(panel.querySelector('[data-testid=personal-permissions-card]')), /控制台目前没有按这张表代你写 GitHub 的入口/);
});

test('source permission table hides save bar and renders guidance when no working App is authorized yet', async () => {
  const repo = (id, fullName) => ({ repository_id: id, full_name: fullName, github_role: 'write', is_org_owner: false });

  // Case 1: pending unauthorized working Apps exist -> guidance tells user to finish authorization above first.
  const pending = delegatesPage({
    groups: [
      coverageGroup('acc-1', 'Login App', 'login_app_available', { is_login_app: true, repositories: [repo('r1', 'orgA/api')] }),
      coverageGroup('acc-2', 'OrgB Work App', 'oauth_required', { repositories: [repo('r2', 'orgB/web')] }),
    ],
  });
  await pending.page.run('renderIdentity()');
  const pendingCard = pending.page.$('identity-panel').querySelector('[data-testid=personal-permissions-card]');
  assert.equal(pendingCard.querySelector('[data-testid=perm-save-bar]'), null);
  assert.equal(pendingCard.querySelector('.pd-perm-app'), null);
  assert.match(textOf(pendingCard), /当前还没有已完成个人授权的可用工作 App/);

  // Case 2: only token accounts (or no working App repos at all) -> original onboarding guidance.
  const tokenOnly = delegatesPage({
    groups: [coverageGroup('acc-pat', 'Bot PAT', 'unsupported_token_account', { repositories: [repo('r4', 'orgD/pat')] })],
  });
  await tokenOnly.page.run('renderIdentity()');
  const tokenCard = tokenOnly.page.$('identity-panel').querySelector('[data-testid=personal-permissions-card]');
  assert.equal(tokenCard.querySelector('[data-testid=perm-save-bar]'), null);
  assert.match(textOf(tokenCard), /绑定 GitHub 并接入至少一个由工作 GitHub App 管理的仓库后，即可在此配置/);
});

test('effective personal permissions follow repository override > App policy > default disabled, and only changed rows are saved', () => {
  const { page } = delegatesPage({ groups: [] });
  const rows = JSON.stringify([
    { account_id: 'acc', repository_id: null, capability: 'pr.review.approve', grant_mode: 'autonomous', constraints: {} },
    { account_id: 'acc', repository_id: 'r1', capability: 'pr.review.approve', grant_mode: 'disabled', constraints: {} },
    { account_id: 'acc', repository_id: 'r1', capability: 'pr.label.write', grant_mode: 'autonomous', constraints: { label_allowlist: ['ready'] } },
  ]);
  const effective = (repo, cap) => JSON.parse(JSON.stringify(page.run(`pdEffectivePermission(pdPermissionRows(${rows}), 'acc', ${JSON.stringify(repo)}, ${JSON.stringify(cap)})`)));
  assert.deepEqual(effective('r1', 'pr.review.approve'), { mode: 'disabled', source: 'repository_override', label_allowlist: [] });
  assert.deepEqual(effective('r2', 'pr.review.approve'), { mode: 'autonomous', source: 'account_default', label_allowlist: [] });
  assert.deepEqual(effective('r2', 'pr.review.comment'), { mode: 'disabled', source: 'default_disabled', label_allowlist: [] });
  assert.deepEqual(effective('r1', 'pr.label.write'), { mode: 'autonomous', source: 'repository_override', label_allowlist: ['ready'] });

  const changes = JSON.parse(JSON.stringify(page.run(`(() => {
    const saved = pdPermissionRows(${rows});
    const draft = new Map(saved);
    draft.delete(pdPermissionKey('acc', 'r1', 'pr.review.approve'));                                 // back to inherit
    draft.set(pdPermissionKey('acc', 'r2', 'pr.merge'), { grant_mode: 'interactive', label_allowlist: [] }); // new override
    draft.set(pdPermissionKey('acc', '', 'pr.review.comment'), { grant_mode: 'disabled', label_allowlist: [] }); // same as no row
    // A new repository row that turns the App's autonomous approve off must be written: no row there means inherit.
    draft.set(pdPermissionKey('acc', 'r2', 'pr.review.approve'), { grant_mode: 'disabled', label_allowlist: [] });
    return pdPermissionChanges(saved, draft);
  })()`)));
  assert.deepEqual(changes, [
    { account_id: 'acc', repository_id: 'r1', capability: 'pr.review.approve', grant_mode: 'inherit' },
    { account_id: 'acc', repository_id: 'r2', capability: 'pr.merge', grant_mode: 'interactive', constraints: {} },
    { account_id: 'acc', repository_id: 'r2', capability: 'pr.review.approve', grant_mode: 'disabled', constraints: {} },
  ]);
});

test('permission table folds each ready App by default, shows live summary, ignores hidden App rows, and preserves open state across edits and saves', async () => {
  const puts = [];
  const lockedDuringSave = [];
  let panelRef = null;
  const repo = (id, fullName) => ({ repository_id: id, full_name: fullName, github_role: 'write', is_org_owner: false });
  const toggleDetails = (node, open) => {
    node.open = open;
    for (const fn of node.listeners?.toggle || []) fn({ type: 'toggle', target: node });
  };
  const { page, state } = delegatesPage({
    groups: [
      coverageGroup('acc-1', 'Work App', 'ready', { repositories: [repo('r1', 'org/api'), repo('r2', 'org/web')] }),
      coverageGroup('acc-2', 'Second Ready App', 'ready', { repositories: [repo('r3', 'org2/cli')] }),
      coverageGroup('acc-hidden', 'Unauth App', 'oauth_required', { repositories: [repo('r4', 'org3/hidden')] }),
    ],
    permissions: [
      { id: 'p1', account_id: 'acc-1', repository_id: null, capability: 'pr.review.comment', grant_mode: 'autonomous', constraints: {} },
      { id: 'p2', account_id: 'acc-1', repository_id: 'r1', capability: 'pr.review.approve', grant_mode: 'interactive', constraints: {} },
      // Historical permission row on a currently unauthorized App must NOT pollute dirty state or save requests.
      { id: 'p-stale', account_id: 'acc-hidden', repository_id: null, capability: 'pr.review.comment', grant_mode: 'autonomous', constraints: {} },
    ],
    onRequest: (method, path, body, current) => {
      if (method === 'PUT' && path === '/api/me/github-permissions') {
        puts.push(body.permissions);
        lockedDuringSave.push(panelRef.querySelector('.pd-perm-apps').inert === true);
        current.permissions = [
          current.permissions[0],
          { id: 'p3', account_id: 'acc-1', repository_id: 'r1', capability: 'pr.review.comment', grant_mode: 'interactive', constraints: {} },
          current.permissions[2],
        ];
        return [200, { permissions: [], inherited: [] }];
      }
      return null;
    },
  });
  await page.run('renderIdentity()');
  const panel = page.$('identity-panel');
  panelRef = panel;
  const app = (id = 'acc-1') => panel.querySelector(`[data-testid=perm-app-${id}]`);
  const override = id => app().querySelector(`[data-testid=perm-override-${id}]`);
  const row = (scope, cap) => scope.querySelectorAll('.pd-perm-row').find(r => r.dataset.capability === cap);
  const cell = (repoId, cap) => app().querySelectorAll('tr').find(tr => tr.dataset.repository === repoId).querySelectorAll('td').find(td => td.dataset.capability === cap);
  const saveBar = panel.querySelector('[data-testid=perm-save-bar]');

  // Unauthorized App is omitted; both ready Apps render as default-collapsed <details> with live summaries.
  assert.equal(app('acc-hidden'), null);
  assert.equal(app('acc-1').tagName, 'DETAILS');
  assert.equal(app('acc-1').open, false);
  assert.equal(app('acc-2').tagName, 'DETAILS');
  assert.equal(app('acc-2').open, false);
  assert.equal(app('acc-1').querySelector('[data-testid=perm-app-digest-acc-1]').textContent, '通用已开 1 项 · 1 个单仓覆盖');
  assert.equal(app('acc-2').querySelector('[data-testid=perm-app-digest-acc-2]').textContent, '全部默认关闭');
  assert.equal(saveBar.saveButton.disabled, true);

  // Expand acc-1 while keeping acc-2 collapsed.
  toggleDetails(app('acc-1'), true);
  assert.equal(app('acc-1').open, true);
  assert.equal(app('acc-2').open, false);

  // The saved override for r1 sits under the App policy; unset capabilities there inherit and say what they inherit.
  assert.ok(app().querySelector('[data-testid=perm-overrides-acc-1]').contains(override('r1')));
  assert.equal(override('r2'), null);
  const comment = row(override('r1'), 'pr-review-comment');
  assert.deepEqual(radios(comment.querySelector('[data-testid=perm-mode-pr-review-comment]')).map(r => r.value), ['inherit', 'disabled', 'interactive', 'autonomous']);
  assert.equal(checkedMode(comment.querySelector('[data-testid=perm-mode-pr-review-comment]')), 'inherit');
  assert.match(textOf(comment.querySelector('[data-testid=perm-effective]')), /自动代理.*来自App 通用策略/);
  assert.equal(checkedMode(row(override('r1'), 'pr-review-approve').querySelector('[data-testid=perm-mode-pr-review-approve]')), 'interactive');
  assert.deepEqual(radios(row(override('r1'), 'pr-merge').querySelector('[data-testid=perm-mode-pr-merge]')).map(r => r.value), ['inherit', 'disabled', 'interactive']);

  // Effective matrix: every repository, every capability, with its source.
  assert.match(textOf(cell('r1', 'pr-review-approve')), /本人确认.*单仓覆盖/);
  assert.match(textOf(cell('r2', 'pr-review-approve')), /关闭.*默认关闭/);
  assert.match(textOf(cell('r2', 'pr-review-comment')), /自动代理.*App 通用策略/);
  assert.equal(saveBar.saveButton.disabled, true);

  // Pin comment explicitly in r1 and send approve back to inherit: effective values move before saving.
  choose(comment.querySelector('[data-testid=perm-mode-pr-review-comment]'), 'interactive');
  assert.match(textOf(comment.querySelector('[data-testid=perm-effective]')), /本人确认.*来自单仓覆盖/);
  assert.match(textOf(cell('r1', 'pr-review-comment')), /本人确认.*单仓覆盖/);
  choose(row(override('r1'), 'pr-review-approve').querySelector('[data-testid=perm-mode-pr-review-approve]'), 'inherit');
  assert.match(textOf(cell('r1', 'pr-review-approve')), /关闭.*默认关闭/);
  assert.equal(saveBar.saveButton.disabled, false);

  saveBar.saveButton.click();
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(puts)), [[
    { account_id: 'acc-1', repository_id: 'r1', capability: 'pr.review.approve', grant_mode: 'inherit' },
    { account_id: 'acc-1', repository_id: 'r1', capability: 'pr.review.comment', grant_mode: 'interactive', constraints: {} },
  ]]);
  assert.equal(state.permissions.length, 3);
  assert.equal(panel.querySelector('[data-testid=perm-save-bar]').saveButton.disabled, true);
  // Edits are locked out while the request runs (the response replaces the draft) and allowed again afterwards.
  assert.deepEqual(lockedDuringSave, [true]);
  assert.equal(panel.querySelector('.pd-perm-apps').inert, false);
  // Open state is preserved after saving: acc-1 remains expanded, acc-2 remains collapsed.
  assert.equal(app('acc-1').open, true);
  assert.equal(app('acc-2').open, false);

  // Adding an override offers only this App's repositories without one; an empty override changes nothing and preserves open state.
  const pick = app().querySelector('[data-testid=perm-override-repo]');
  assert.deepEqual(pick.querySelectorAll('option').map(o => o.value), ['r2']);
  pick.value = 'r2';
  app().querySelector('[data-testid=perm-override-add]').click();
  assert.equal(app('acc-1').open, true);
  assert.ok(override('r2'));
  assert.equal(checkedMode(row(override('r2'), 'pr-review-comment').querySelector('[data-testid=perm-mode-pr-review-comment]')), 'inherit');
  assert.equal(panel.querySelector('[data-testid=perm-save-bar]').saveButton.disabled, true);

  // Removing the r1 override returns all of its rows to inherit, updates live summary, and preserves open state.
  override('r1').querySelector('[data-testid=perm-override-remove]').click();
  assert.equal(app('acc-1').open, true);
  assert.equal(override('r1'), null);
  assert.equal(app('acc-1').querySelector('[data-testid=perm-app-digest-acc-1]').textContent, '通用已开 1 项');
  assert.match(textOf(cell('r1', 'pr-review-comment')), /自动代理.*App 通用策略/);

  // Discarding resets the draft & summary while keeping acc-1 open and acc-2 collapsed.
  panel.querySelector('[data-testid=perm-save-bar]').discardButton.click();
  assert.equal(app('acc-1').open, true);
  assert.equal(app('acc-2').open, false);
  assert.ok(override('r1'));
  assert.equal(app('acc-1').querySelector('[data-testid=perm-app-digest-acc-1]').textContent, '通用已开 1 项 · 1 个单仓覆盖');
  assert.equal(panel.querySelector('[data-testid=perm-save-bar]').saveButton.disabled, true);

  // Remove again and persist to server.
  override('r1').querySelector('[data-testid=perm-override-remove]').click();
  assert.equal(app('acc-1').open, true);
  panel.querySelector('[data-testid=perm-save-bar]').saveButton.click();
  await settle();
  assert.equal(app('acc-1').open, true);
  assert.deepEqual(JSON.parse(JSON.stringify(puts.at(-1))), [
    { account_id: 'acc-1', repository_id: 'r1', capability: 'pr.review.comment', grant_mode: 'inherit' },
  ]);
});

test('an inherited label capability shows the policy allowlist and only an explicit override edits its own', async () => {
  const repo = { repository_id: 'r1', full_name: 'org/api', github_role: 'write', is_org_owner: false };
  const { page } = delegatesPage({
    groups: [coverageGroup('acc-1', 'Work App', 'ready', { repositories: [repo] })],
    permissions: [
      { id: 'p1', account_id: 'acc-1', repository_id: null, capability: 'pr.label.write', grant_mode: 'autonomous', constraints: { label_allowlist: ['ready', 'qa-ok'] } },
      { id: 'p2', account_id: 'acc-1', repository_id: 'r1', capability: 'pr.review.comment', grant_mode: 'interactive', constraints: {} },
    ],
  });
  await page.run('renderIdentity()');
  const panel = page.$('identity-panel');
  const labelRow = panel.querySelector('[data-testid=perm-override-r1]').querySelectorAll('.pd-perm-row').find(r => r.dataset.capability === 'pr-label-write');
  const input = labelRow.querySelector('[data-testid=perm-label-allowlist]');
  assert.equal(input.hidden, true);
  assert.match(textOf(labelRow.querySelector('[data-testid=perm-effective]')), /标签：ready、qa-ok/);
  choose(labelRow.querySelector('[data-testid=perm-mode-pr-label-write]'), 'autonomous');
  assert.equal(input.hidden, false);
  assert.match(textOf(labelRow.querySelector('[data-testid=perm-effective]')), /标签不限/);
});

test('#/me/delegates editor supports filter_script, Event JSON Schema viewer, 7-day dry-run preview, and submits filter_script', async () => {
  let schemaPath = '';
  let previewBody = null;
  let savedBody = null;
  const page = loadConsole(scripts, (method, path, body) => {
    if (method === 'GET' && path === '/api/me/identity') {
      return [200, {
        identity: { principal_id: 'u1', username: 'alice', active: true, github: { github_user_id: '5001', login: 'alice-gh' }, feishu: [] },
        repositories: [{ repository_id: 'r1', full_name: 'orgA/api', account_id: 'acc-a', owner_id: '10', github_role: 'maintain', is_org_owner: false }],
      }];
    }
    if (method === 'GET' && path.startsWith('/api/me/github-delegations')) return [200, { groups: [] }];
    if (method === 'GET' && path === '/api/me/github-permissions') return [200, { permissions: [] }];
    if (method === 'GET' && path === '/api/me/skills') return [200, { skills: [], total: 0 }];
    if (method === 'GET' && path === '/api/me/models') return [200, { models: [] }];
    if (method === 'GET' && path === '/api/me/delegates') {
      return [200, {
        delegates: [{
          id: 'del-scripted',
          name: 'Scripted Delegate',
          enabled: true,
          mode: 'shadow',
          repository_ids: ['r1'],
          skill_ids: [],
          trigger_events: ['pull_request.review_requested', 'issue_comment.created'],
          trigger_conditions: {
            rebuttal_require_mention_owner: true,
            rebuttal_require_prior_delegate_review: true,
            rebuttal_max_rounds_per_head: 3,
          },
          allow_comment_rebuttal_override: false,
          filter_script: 'function filter(e) { return { decision: "match", reason: "ok" }; }',
          max_script_error_escalations_per_day: 3,
          allowed_actions: ['review.comment'],
          human_only_paths: [],
          max_changed_lines: null,
          notify_mode: 'escalations_only',
          max_runs_per_day: 50,
          revision: 1,
        }],
      }];
    }
    if (method === 'GET' && path.startsWith('/api/events/schemas')) {
      schemaPath = path;
      return [200, {
        schema_version: '1.0',
        contract: { helpers: { 'helpers.anyPathMatch(paths, patterns)': '路径 glob 匹配' } },
        events: [{
          event_type: 'pull_request.review_requested',
          label: 'PR 请求审校',
          description: '个人委托 PR 审校事件',
          optional_dependencies: [{ key: 'pr.changed_files', fields: ['data.changed_files'], note: 'PR 改动文件列表' }],
          schema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            properties: { data: { properties: { changed_files: { type: 'array', items: { type: 'string' }, description: '改动文件列表' } } } },
          },
          example: { event_type: 'pull_request.review_requested' },
        }],
      }];
    }
    if (method === 'POST' && path === '/api/me/delegates/preview-script') {
      previewBody = body;
      return [200, {
        window_days: 7,
        scanned_events: 4,
        truncated: false,
        script_evaluated: 4,
        script_counts: { match: 2, ignore: 1, unknown: 0, error: 1 },
        script_dependencies: ['pr.changed_files'],
        estimated_triggers: 3,
        samples: [
          { event_type: 'pull_request.review_requested', repository: 'orgA/api', decision: 'error', reason: 'ref err', line: 7, tags: ['core'] },
        ],
      }];
    }
    if (method === 'PATCH' && path === '/api/me/delegates/del-scripted') {
      savedBody = body;
      return [200, { delegate: { id: 'del-scripted', revision: 2 } }];
    }
    return [200, {}];
  });

  page.run("me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 'csrf' }; tab = 'identity'; location.hash = '#/me/delegates';");
  await page.run('renderIdentity()');
  const panel = page.$('identity-panel');
  assert.match(textOf(panel), /筛选脚本/);
  assert.match(textOf(panel), /评论复议（仅评论\/转人工）/);

  // Open edit form, insert template, open Schema viewer, run 7-day dry-run, and submit!
  const editBtn = panel.querySelector('[data-testid=personal-delegate-row-del-scripted]').querySelectorAll('button').find(b => b.textContent === '编辑');
  editBtn.click();
  assert.ok(panel.querySelector('[data-testid=personal-delegate-rebuttal-section]'));
  const mentionCb = panel.querySelector('[data-testid=pd-rebuttal-mention-owner]');
  const priorCb = panel.querySelector('[data-testid=pd-rebuttal-prior-review]');
  const overrideCb = panel.querySelector('[data-testid=pd-rebuttal-allow-override]');
  const roundsInput = panel.querySelector('[data-testid=pd-rebuttal-max-rounds]');
  assert.equal(mentionCb.checked, true);
  assert.equal(priorCb.checked, true);
  assert.equal(overrideCb.checked, false);
  assert.equal(roundsInput.value, '3');
  const tplBtn = panel.querySelector('[data-testid=personal-delegate-insert-template-btn]');
  assert.ok(tplBtn);
  tplBtn.click();
  const schemaViewer = panel.querySelector('[data-testid=personal-delegate-schema-viewer]');
  schemaViewer.open = true;
  for (const fn of schemaViewer.listeners?.toggle || []) fn({ type: 'toggle' });
  const dryRunBtn = panel.querySelector('[data-testid=personal-delegate-dry-run-btn]');
  dryRunBtn.click();
  await new Promise(r => setTimeout(r, 30));

  assert.match(schemaPath, /surface=personal_delegate/);
  assert.match(textOf(panel), /event\.data\.changed_files/);
  assert.match(textOf(panel), /pr\.changed_files/);
  assert.equal(textOf(panel).includes('[object Object]'), false);
  assert.match(textOf(panel), /第 7 行/);
  assert.match(previewBody.filter_script, /@requires pr\.changed_files/);

  const form = panel.querySelector('[data-testid=personal-delegate-form]');
  for (const fn of form.listeners?.submit || []) await fn({ type: 'submit', preventDefault() {} });
  await new Promise(r => setTimeout(r, 30));
  assert.match(savedBody.filter_script, /@requires pr\.changed_files/);
  assert.equal(savedBody.max_script_error_escalations_per_day, 3);
  assert.equal(savedBody.allow_comment_rebuttal_override, false);
  assert.equal(savedBody.trigger_conditions.rebuttal_require_mention_owner, true);
  assert.equal(savedBody.trigger_conditions.rebuttal_require_prior_delegate_review, true);
  assert.equal(savedBody.trigger_conditions.rebuttal_max_rounds_per_head, 3);
});
