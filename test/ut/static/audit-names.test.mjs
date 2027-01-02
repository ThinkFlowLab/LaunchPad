import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { loadConsole } from '../../fixtures/console-page.mjs';
import { eachCall, sourceFile, sourceProgram, stringValues } from '../../fixtures/source-tree.mjs';
import { automaticAuditActor, routineAuditActions } from '../../../dist/app/audit-routine.js';

// The functions that end in a row of the audit table, by where they are declared: which argument holds the action, and
// what the function puts in front of it.
const writers = {
  'src/storage/database.ts audit': { at: 1 },
  'src/storage/database.ts auditCommitted': { at: 1 },
  'src/tasks/trace.ts auditTask': { at: 2 },
  'src/core/platform-alerts.ts recordAudit': { at: 0 },
  'src/eval/service.ts audit': { at: 2 },
  'src/projects/secrets.ts audit': { at: 1 },
  'src/projects/secret-access.ts audit': { at: 1 },
  'src/projects/ssh-access.ts audit': { at: 1, prefix: 'ssh_target.' },
  'src/channels/schedules.ts insert': { at: 3 },
  'src/app/account-scope.ts deleteAccountRecord': { at: 3 },
};
// Actions whose text is put together at run time. A route's words are read from its own pattern, so a new one shows up here.
const words = (file, pattern) => {
  const found = pattern.exec(readFileSync(file, 'utf8'));
  assert.ok(found, `${file}: ${pattern}`);
  return found[1].split('|');
};
const builtAtRunTime = {
  "src/tasks/commands.ts 'task.'+action": () => words('src/tasks/commands.ts', /\(\[\^\/\]\+\)\\\/\((pause\|[a-z|-]+)\)\$\//).map(action => 'task.' + action),
  "src/dispatch/manager.ts 'task.' + action": () => ['task.pause', 'task.cancel', 'task.instructions'],
  "src/projects/service.ts 'environment.' + match[2]": () => words('src/projects/service.ts', /\((start\|[a-z|-]+)\)\)\?\$\//).filter(action => action !== 'stats').map(action => 'environment.' + action),
  "src/management/service.ts 'environment.'+action": () => ['environment.start', 'environment.stop', 'environment.reset'],
  "src/agent-api/personal-jobs.ts 'personal_job.' + action": () => ['claim', 'progress', 'complete', 'fail', 'cancel'].map(action => 'personal_job.' + action),
  'src/projects/secret-access.ts `project_secret.${route}.denied`': () => words('src/projects/secret-access.ts', /secrets\\\/\((list\|[a-z|]+)\)\$\//).filter(route => route !== 'list').map(route => `project_secret.${route}.denied`),
  "src/projects/ssh-access.ts route + '.denied'": () => words('src/projects/ssh-access.ts', /ssh\\\/\((check\|[a-z|]+)\)\$\//).map(route => `ssh_target.${route}.denied`),
  'src/public-board/data.ts action': () => ['repository.board.data_saved'],
};
// A writer passing on the action it was given, and the alerts and branch cleanup that carry theirs in a field named
// audit…Action: those fields are collected wherever they are set.
const passedOn = new Set(['src/tasks/trace.ts action', 'src/core/platform-alerts.ts action', 'src/eval/service.ts action', 'src/projects/secrets.ts action',
  'src/projects/secret-access.ts action', "src/projects/ssh-access.ts 'ssh_target.' + action", 'src/channels/schedules.ts action', 'src/app/account-scope.ts auditAction',
  'src/storage/database.ts action', 'src/core/platform-alerts.ts this.auditAlertAction', 'src/core/platform-alerts.ts this.auditRecoveredAction',
  'src/review/bot-pr-branch-cleanup.ts action', 'src/review/bot-pr-branch-cleanup.ts audit']);

/** Every action src/ can write, with a place that writes it; `unlisted` are expressions nobody has given values for. */
function writtenActions() {
  const { checker, sources } = sourceProgram(), actions = new Map(), unlisted = new Set(), used = new Set();
  const add = (values, file) => { for (const value of values) actions.set(value, file); };
  const read = (expression, file, prefix = '') => {
    const { values, unknown } = stringValues(expression);
    add(values.map(value => prefix + value), file);
    for (const text of unknown) {
      const key = `${file} ${text}`;
      if (Object.hasOwn(builtAtRunTime, key)) { add(builtAtRunTime[key](), file); used.add(key); } else if (passedOn.has(key)) used.add(key); else unlisted.add(key);
    }
  };
  eachCall((call, name, source) => {
    const callee = call.expression, found = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
    // An imported function's own symbol is the import; the writer is the declaration behind it.
    const declared = (found && found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found)?.declarations?.[0];
    const writer = declared && writers[`${sourceFile(declared.getSourceFile())} ${name}`];
    const action = writer && call.arguments[writer.at];
    if (action) read(action, sourceFile(source), writer.prefix);
  });
  for (const source of sources) {
    const walk = node => {
      if (ts.isPropertyAssignment(node) && /^audit\w*Action$/.test(node.name.getText(source))) read(node.initializer, sourceFile(source));
      if (ts.isParameter(node) && node.initializer && /^(auditAction|action)$/.test(node.name.getText(source))) read(node.initializer, sourceFile(source));
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
  return { actions, unlisted: [...unlisted], stale: [...Object.keys(builtAtRunTime), ...passedOn].filter(key => !used.has(key)) };
}

const console_ = () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], async () => [200, {}]);
  page.run("me = { id: 'me' }");
  return page;
};

test('every action the server writes to the audit has a name of its own', () => {
  const { actions, unlisted, stale } = writtenActions(), page = console_();
  assert.deepEqual(unlisted, [], 'list what these expressions can write');
  assert.deepEqual(stale, [], 'no longer in the source');
  assert.ok(actions.size > 450, `found only ${actions.size} actions`);
  for (const known of ['review.pruning.inspected', 'agent_media.upload', 'actions_schedule_guard.late_cancelled', 'github.write.sent', 'task.adopt-config', 'ssh_target.tunnel.failed', 'bot_pr.branch_deleted', 'org_github_app.deleted', 'runtime.stall.alert'])
    assert.ok(actions.has(known), known);
  const unnamed = [...actions].filter(([action]) => /其他操作$/.test(page.run(`auditActionName(${JSON.stringify(action)})`)));
  assert.deepEqual(unnamed, [], 'name these in static/project/audit-names.js');
  // An action of an older version still falls back to its group, never to the code.
  assert.equal(page.run("auditActionName('github.retired_action')"), 'GitHub · 其他操作');
  assert.equal(page.run("auditActionName('unheard.of')"), '其他操作');
  assert.deepEqual(routineAuditActions.filter(action => !actions.has(action)), [], 'routine actions the server no longer writes');
});

test('a row names the platform, a role or an integration as its author, and only a person as another member', () => {
  const page = console_(), name = id => page.run(`auditActorName({ user_id: ${JSON.stringify(id)} }, new Map([['u1', 'alice']]))`);
  for (const id of ['system', 'framework', 'system:actions_schedule_guard', 'system:auto-rollover', 'migration:1257']) assert.equal(name(id), '系统', id);
  assert.deepEqual(['role:manager', 'github:octocat', 'task:t1', 'service:s1', 'script:x', 'oidc:1', 'node:n1', 'feishu:ou', 'management:m1'].map(name),
    ['角色 manager', 'GitHub 用户 octocat', '任务中的角色', '自动化规则', '自动化脚本', 'GitHub Actions', '计算节点', '飞书用户', '管理助手']);
  assert.deepEqual(['me', 'u1', 'u2'].map(name), ['你', 'alice', '其他成员']);
  // Every fixed author in src/ that is not an account.
  const { checker } = sourceProgram(), authors = new Set();
  eachCall((call, called) => {
    const callee = call.expression, found = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
    // An imported function's own symbol is the import; the writer is the declaration behind it.
    const declared = (found && found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found)?.declarations?.[0];
    if (!declared || `${sourceFile(declared.getSourceFile())} ${called}` !== 'src/storage/database.ts audit') return;
    for (const value of stringValues(call.arguments[0]).values) authors.add(value);
  });
  assert.ok(authors.has('system') && authors.has('framework'));
  assert.deepEqual([...authors].filter(author => name(author) === '其他成员'), []);
  for (const author of ['system', 'framework', 'system:actions_schedule_guard', 'service:s1', 'task:t1']) assert.match(author, new RegExp(automaticAuditActor));
  for (const author of ['u1', 'systemd-user', 'github:octocat', 'feishu:ou']) assert.doesNotMatch(author, new RegExp(automaticAuditActor));
});
