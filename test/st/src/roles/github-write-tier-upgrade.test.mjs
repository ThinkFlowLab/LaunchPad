import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { defaultPermissions, githubWriteTier, tierFromTasksOnly } from '../../../../dist/roles/permissions.js';
import { ChannelServiceBindings } from '../../../../dist/channels/service-bindings.js';
import { serviceRole } from '../../../../dist/service-roles/roles.js';
import { roleConfiguration, liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { taskAuthorizationFence } from '../../../../dist/tasks/management.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { auditAll, copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';

// #1540: a database shaped like production when the ladder shipped (2026-12-03) moves onto it without rewriting what groups
// and roles saved. The bindings, service-role rows and ceilings below are production's saved values; names are neutral.
const bindings = [
  // Groups that create tasks: their tasks could open pull requests, so they read as develop.
  ['dispatch-issues-actions', '{"delegation":"allow","project_tasks":"create","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"write","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  ['dispatch-trial', '{"delegation":"allow","project_tasks":"create","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"write","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  ['dispatch-all-writes-admin', '{"delegation":"allow","project_tasks":"create","project_memory":"write","project_configuration":"write","schedules":"write","github_issues":"write","github_pull_requests":"write","github_actions":"write","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  ['dispatch-issues-only', '{"delegation":"allow","project_tasks":"create","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"read","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  ['dispatch-all-writes', '{"delegation":"allow","project_tasks":"create","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"write","github_actions":"write","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  // A group that files Issues and creates no tasks: issue. No group had Contents write, so none reads as merge.
  ['users-issues-only', '{"delegation":"deny","project_tasks":"none","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"read","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'issue'],
];
const serviceRoles = [
  ['management-assistant', 1, '{"computer":"allow","delegation":"allow","project_tasks":"write","project_memory":"write","project_configuration":"write","schedules":"write","github_issues":"write","github_pull_requests":"write","github_actions":"read","github_contents":"write","github_checks":"read","github_statuses":"read"}'],
  ['repository-assistant', 1, '{"computer":"deny","delegation":"deny","project_tasks":"none","project_memory":"none","project_configuration":"none","schedules":"none","github_issues":"read","github_pull_requests":"read","github_actions":"read","github_contents":"read","github_checks":"read","github_statuses":"read"}'],
  ['custom-issues', 0, '{"computer":"allow","delegation":"deny","project_tasks":"none","project_memory":"none","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"read","github_contents":"read","github_checks":"read","github_statuses":"read"}'],
];
const ceilings = [['p1', 'develop'], ['p2', 'read'], ['p3', 'develop'], ['p4', 'develop'], ['p5', 'develop'], ['p6', 'develop'], ['p7', 'comment'], ['p8', 'comment']];
// Running tasks a group and the Manager created before the upgrade, as [task, source kind, source role, source principal].
const tasks = [['group-task', 'group_assistant', null, 'principal-dispatch-trial'], ['manager-task', 'role', 'manager', null]];
const taskRoles = ['manager', 'dev', 'reviewer'];
// What main computed for this database before groups and roles saved tiers (52454890). A running group turn stops when its
// binding's fence() moves (roles/conversation.ts), and a running task rebuilds its role sessions when its
// taskAuthorizationFence() moves (roles/run.ts) and refuses a pending result callback (channels/service.ts): equal values
// mean both carry on across the upgrade. A later change that moves a fence on purpose updates these values.
// The binding fences include each binding's chat (its context revision), which the database holds with the binding.
const previousFences = {
  bindings: {
    'dispatch-issues-actions': 'f46f8d84c37357e7526657fa8aacd8b48fba297504061c23099cd22ecd3088a5',
    'dispatch-trial': 'ef072903ee2dcd12e776d5dcc51dca892a5d395aa520dec1d53cce3c3188f5c5',
    'dispatch-all-writes-admin': '1cdd5d92206b0a4205f61f1c2579adc065fceaf536146497529efa663b661898',
    'dispatch-issues-only': '83252c369f8bb5983fe09561a56f89c3446b14bcb6155b149f65352cebf637b6',
    'dispatch-all-writes': '79f5cd906faaeabdcc4996ebbe645d75d5d66d3b1d3d8aab8d828ea7e48a95c3',
    'users-issues-only': '5780b6069ecff2f44fa211d527b6b7c1cf2bf2bc071d7d94dc2e0d12514877e5',
  },
  // Per task, the fence for manager, dev and reviewer.
  tasks: ['98dfbae1885b1c617bba88884fe2ca203ad521ac4d54601149b59f573e09fcd8,ad91418e3f45667da8c13af0ffdbd0bfd4e10fd72fa408889def39b26710c7dd,ad91418e3f45667da8c13af0ffdbd0bfd4e10fd72fa408889def39b26710c7dd',
    'c4d37bdead2f212f784875f2e064418124d0b7799e420b6ee6bc3443589ed2be,d298942854cb1a413fc2d00a2bf713c2648c457e6e357747baa20c00c5b159b1,d298942854cb1a413fc2d00a2bf713c2648c457e6e357747baa20c00c5b159b1'].join(';'),
};

test('a change of a role\'s GitHub write tier is audited with its before and after tiers (#1540)', async t => {
  const s = await openStore(':memory:', randomBytes(32)); t.after(() => s.close());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  await seed(s, "INSERT INTO policies(repository_id,enabled) VALUES('r',1)");
  const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] }, url = new URL('http://local/api/repositories/r/roles');
  const current = (await roleApi(s, admin, 'GET', url, {})).configuration;
  const role = id => current.roles.find(r => r.role_id === id);
  await roleApi(s, admin, 'PUT', url, { expected_revision: current.revision, roles: [
    { role_id: 'manager', permissions: { ...role('manager').permissions, github_write: 'develop' } },
    { role_id: 'dev', permissions: { ...role('dev').permissions, github_write: 'comment' } }] });
  const audited = (await auditAll(s, "SELECT resource_id FROM audit WHERE action='roles.github_write'")).map(row => row.resource_id);
  assert.equal(audited.length, 1);
  assert.match(audited[0], /^1: /);
  assert.ok(audited[0].includes('manager merge -> develop') && audited[0].includes('dev read -> comment'), audited[0]);
});
