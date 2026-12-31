import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  serviceTools,
  createProjectTaskTool,
  GROUP_PLATFORM_ENDPOINT_EXAMPLES,
  manageProjectTaskTool,
} from '../../../../dist/channels/service-tool-catalog.js';
import { READ_ONLY_GROUP_SUBSCRIPTION_TOOLS } from '../../../../dist/channels/service-session.js';
import { groupBindingAllowsManagementOp } from '../../../../dist/channels/service-bindings.js';
import { GROUP_SYSTEM_PROMPT_CORE_BUDGET_BYTES, groupSystemPrompt } from '../../../../dist/channels/service-prompt.js';
import { FeishuCardTurn, feishuCardToolWithReplyTarget, makeFeishuCardTool } from '../../../../dist/channels/cards.js';
import { makeReplyTargetTool, replyTargetTool } from '../../../../dist/channels/reply-target.js';
import { feishuSendMessageTool, stageMessageAtomic } from '../../../../dist/service-roles/stage-messages.js';
import { builtinSkillFiles } from '../../../../dist/roles/builtin-skills.js';
import { conversationScheduleTool } from '../../../../dist/channels/schedules.js';
import { eventFilterScriptAssistTool, groupConversationSubscriptionTool } from '../../../../dist/channels/event-catalog.js';
import { preparePersonalPrMergeTool } from '../../../../dist/personal-delegates/feishu-merge.js';
import { ownTaskTools } from '../../../../dist/service-roles/own-tasks.js';
import { mediaWriteTools } from '../../../../dist/channels/media.js';
import { checkoutRepositoryTool } from '../../../../dist/service-roles/checkout.js';
import { makeCompactFeedbackGuidance, submitFeedbackTool } from '../../../../dist/feedback/tool.js';
import { scopedGithubWriteTool } from '../../../../dist/github/write-tools.js';
import { staySilentTool } from '../../../../dist/service-roles/stay-silent.js';
import {
  commands,
  describeManagementCommand,
  describeManagementQuery,
  managementTools,
  queries,
  validate,
  validateManagementCommand,
  validateManagementQuery,
} from '../../../../dist/management/catalog.js';
import { READ_ONLY_MANAGEMENT_SUBSCRIPTION_TOOLS } from '../../../../dist/management/agent.js';
import {
  buildManagementPlatformEndpoints,
  makePlatformCallTool,
  PLATFORM_CALL_TOOL_NAME,
  PlatformCallDispatcher,
  platformCallTool,
} from '../../../../dist/service-roles/platform-call.js';
import { HttpError } from '../../../../dist/core/security.js';
import { defaultServiceRoleSkillSlugs } from '../../../../dist/roles/builtin-bundles.js';
import { fullPermissions, normalizePermissions } from '../../../../dist/roles/permissions.js';
import { CARETAKING_GOAL_STATUSES } from '../../../../dist/caretaking/types.js';
import { RULE_SUGGESTION_STATUSES } from '../../../../dist/triggers/types.js';

test('group assistant serialized tools JSON Schema stays under 25 KB (>85% reduction vs ~187 KB baseline)', () => {
  const fullGroupTools = [...serviceTools, staySilentTool];
  const totalBytes = Buffer.byteLength(JSON.stringify(fullGroupTools), 'utf8');
  assert.ok(
    totalBytes < 25 * 1024,
    `Expected full group assistant tools JSON Schema to be < 25 KB (25600 bytes), got ${totalBytes} bytes across ${fullGroupTools.length} tools`,
  );

  const platformCallBytes = Buffer.byteLength(JSON.stringify(platformCallTool), 'utf8');
  assert.ok(
    platformCallBytes < 2500,
    `Expected platform_call resident schema to be < 2.5 KB, got ${platformCallBytes} bytes`,
  );

  const names = new Set(serviceTools.map(t => t.function.name));
  // High-frequency lightweight direct tools stay first-class.
  for (const direct of [
    'read_tool_result',
    'read_skill',
    'list_projects',
    'list_chat_members',
    'search_conversation_history',
    'read_conversation_summary',
    'read_conversation_message',
    'github_read',
    'github_search',
    'read_job_log',
    'list_open_pull_requests',
    'list_project_tasks',
    'read_project_task',
    'view_message_image',
    'view_workspace_image',
    PLATFORM_CALL_TOOL_NAME,
  ]) {
    assert.ok(names.has(direct), `direct tool ${direct} must remain in serviceTools`);
  }

  // Heavy & lower-frequency platform tools are consolidated behind platform_call.
  for (const consolidated of [
    'management_command',
    'management_query',
    'conversation_subscriptions',
    'conversation_schedules',
    'github_write',
    'set_feishu_card',
    'set_reply_target',
    'send_message',
    'create_project_task',
    'manage_project_task',
    'event_filter_script_assist',
    'submit_feedback',
    'prepare_personal_pr_merge',
    'checkout_repository',
    'start_own_task',
    'continue_own_task',
    'list_own_tasks',
    'read_own_task',
    'manage_own_task',
    'import_message_resource',
    'attach_message_resource',
    'attach_workspace_file',
    'create_reply_file',
  ]) {
    assert.ok(!names.has(consolidated), `consolidated tool ${consolidated} must not be exposed as a standalone schema in serviceTools`);
  }
  assert.ok(createProjectTaskTool.function.parameters.properties.contract, 'createProjectTaskTool schema stays exported for platform_call');
  assert.ok(manageProjectTaskTool.function.parameters.properties.operation, 'manageProjectTaskTool schema stays exported for platform_call');
});

test('managementTools eliminates inline anyOf bloat while keeping strict closed-schema validation', () => {
  const bytes = Buffer.byteLength(JSON.stringify(managementTools), 'utf8');
  assert.ok(bytes < 6 * 1024, `Expected de-bloated managementTools to be < 6 KB (was ~125 KB), got ${bytes} bytes`);
  assert.equal(managementTools[1].function.parameters.anyOf, undefined, 'management_command must not inline 70-command anyOf');

  validateManagementQuery({ operation: 'get_effective_config', target: { project_id: '101' }, arguments: {} });
  assert.throws(
    () => validateManagementQuery({ operation: 'get_effective_config', target: { project_id: '101' }, arguments: { unknown_arg: true } }),
    { code: 'unexpected_management_field' },
  );

  validateManagementCommand({
    operation: 'manager.update',
    target: { project_id: '101' },
    arguments: { prompt: 'Updated prompt' },
    expected_revision: 'rev-1',
  });
  assert.throws(
    () => validateManagementCommand({
      operation: 'manager.update',
      target: { project_id: '101' },
      arguments: { nonexistent_flag: true },
      expected_revision: 'rev-1',
    }),
    { code: 'unexpected_management_field' },
  );
  assert.throws(
    () => validateManagementCommand({
      operation: 'task.instructions',
      target: { project_id: '101', task_id: 't1' },
      arguments: {},
      expected_revision: 'rev-1',
    }),
    { code: 'invalid_management_arguments' },
  );

  for (const q of queries) {
    const described = describeManagementQuery(q);
    assert.ok(described && described.summary && described.schema && described.example, `query ${q} must be describable`);
    assert.doesNotThrow(
      () => validate(described.schema, described.example),
      `describeManagementQuery(${q}).example must satisfy its own schema`,
    );
    assert.doesNotThrow(
      () => validateManagementQuery({ operation: q, target: described.example.target, arguments: described.example.arguments }),
      `describeManagementQuery(${q}).example must satisfy validateManagementQuery()`,
    );

    const groupDescribed = describeManagementQuery(q, { requireProjectTarget: true });
    assert.ok(groupDescribed, `group query ${q} must be describable`);
    assert.ok(groupDescribed.schema.required.includes('target'), `group query ${q} must require target`);
    assert.ok(groupDescribed.schema.properties.target.required.includes('project_id'), `group query ${q} must require target.project_id`);
    assert.doesNotThrow(
      () => validate(groupDescribed.schema, groupDescribed.example),
      `group describeManagementQuery(${q}).example must satisfy its own schema`,
    );
    assert.doesNotThrow(
      () => validateManagementQuery({ operation: q, target: groupDescribed.example.target, arguments: groupDescribed.example.arguments }),
      `group describeManagementQuery(${q}).example must satisfy validateManagementQuery()`,
    );
  }
  for (const op of Object.keys(commands)) {
    const described = describeManagementCommand(op);
    assert.ok(described && described.summary && described.schema && described.example, `command ${op} must be describable`);
    assert.deepEqual(described.schema.properties.arguments, commands[op].arguments, `describe(${op}) must match commands[${op}].arguments`);
    assert.doesNotThrow(
      () => validate(described.schema, described.example),
      `describeManagementCommand(${op}).example must satisfy its own schema`,
    );
    assert.doesNotThrow(
      () => validateManagementCommand({
        operation: op,
        target: described.example.target,
        arguments: described.example.arguments,
        expected_revision: described.example.expected_revision,
      }),
      `describeManagementCommand(${op}).example must satisfy validateManagementCommand()`,
    );
  }
});

test('describeManagementQuery schemas stay faithful to real runtime query handlers', () => {
  const argKeys = op => Object.keys(describeManagementQuery(op).schema.properties.arguments.properties);
  const reqArgs = op => describeManagementQuery(op).schema.properties.arguments.required ?? [];

  assert.deepEqual(argKeys('list_tasks'), ['offset', 'limit']);
  assert.ok(argKeys('get_task').includes('source'));
  assert.deepEqual(argKeys('get_effective_config'), []);
  assert.ok(argKeys('list_skills').includes('query'));
  assert.ok(argKeys('get_skill').includes('include_content') && !argKeys('get_skill').includes('include_files'));
  assert.deepEqual(reqArgs('get_skill'), ['id']);
  assert.deepEqual(reqArgs('list_skill_versions'), ['id']);
  assert.ok(!argKeys('search_knowledge').includes('include_deleted'));
  assert.ok(!argKeys('read_knowledge').includes('path') && reqArgs('read_knowledge').includes('id'));
  assert.ok(!argKeys('knowledge_versions').includes('path') && reqArgs('knowledge_versions').includes('id'));
  assert.deepEqual(argKeys('list_board_scripts'), []);
  assert.deepEqual(argKeys('list_board_data'), ['prefix', 'offset', 'limit']);
  assert.deepEqual(argKeys('get_board_report'), ['period_key']);
  assert.deepEqual(argKeys('get_repo_overview'), []);
  assert.deepEqual(describeManagementQuery('list_repo_goals').schema.properties.arguments.properties.status.enum, [...CARETAKING_GOAL_STATUSES]);
  assert.deepEqual(argKeys('get_pr_metrics'), ['window', 'include_timeseries']);
  assert.ok(!argKeys('list_event_trigger_runs').includes('status'));
  assert.deepEqual(reqArgs('preview_event_trigger_script'), ['event']);
  assert.ok(!argKeys('preview_event_trigger_script').includes('window_days'));
  assert.ok(argKeys('list_automation_rules').includes('event_type') && !argKeys('list_automation_rules').includes('event'));
  assert.ok(argKeys('list_automation_rules').includes('action_mode') && argKeys('list_automation_rules').includes('status'));
  assert.ok(argKeys('list_automation_runs').includes('trigger_id') && argKeys('list_automation_runs').includes('status'));
  assert.ok(argKeys('list_rule_suggestions').includes('event_type'));
  assert.deepEqual(describeManagementQuery('list_rule_suggestions').schema.properties.arguments.properties.status.enum, [...RULE_SUGGESTION_STATUSES]);
  assert.deepEqual(argKeys('get_actions_schedule_guard'), ['limit']);
  assert.deepEqual(argKeys('get_delivery_weekly_report'), ['limit']);
  assert.ok(argKeys('list_subscriptions').includes('id'));
  assert.deepEqual(argKeys('list_occurrences'), ['offset', 'limit']);
  assert.deepEqual(argKeys('list_schedule_destinations'), []);
  assert.deepEqual(reqArgs('preview_schedule'), ['plan']);
  assert.ok(argKeys('preview_schedule').includes('schedule_id'));
  assert.deepEqual(reqArgs('preview_subscription'), ['subscription']);
  assert.ok(argKeys('preview_subscription').includes('include_dry_run'));
});

test('read-only allowlists and groupBindingAllowsManagementOp enforce strict isolation', () => {
  assert.ok(READ_ONLY_GROUP_SUBSCRIPTION_TOOLS.has(PLATFORM_CALL_TOOL_NAME));
  assert.ok(READ_ONLY_MANAGEMENT_SUBSCRIPTION_TOOLS.has(PLATFORM_CALL_TOOL_NAME));
  for (const retired of ['management_query', 'set_feishu_card', 'event_filter_script_assist', 'start_own_task']) {
    assert.ok(!READ_ONLY_GROUP_SUBSCRIPTION_TOOLS.has(retired), `READ_ONLY_GROUP_SUBSCRIPTION_TOOLS should not list retired standalone ${retired}`);
  }

  const full = fullPermissions();
  assert.equal(groupBindingAllowsManagementOp(full, 'get_board_config', false), false);
  assert.equal(groupBindingAllowsManagementOp(full, 'board.settings.update', true), false);
  assert.equal(groupBindingAllowsManagementOp(full, 'list_project_secrets', false), false);
  assert.equal(groupBindingAllowsManagementOp(full, 'project_secrets.add', true), false);
  for (const platformOnlyQuery of [
    'list_projects',
    'get_capabilities',
    'get_computer_defaults',
    'list_precompiled_images',
    'get_cross_repo_delivery_snapshot',
  ]) {
    assert.equal(groupBindingAllowsManagementOp(full, platformOnlyQuery, false), false, `group must not advertise ${platformOnlyQuery}`);
  }
  for (const platformOnlyCmd of ['computer.update_defaults', 'computer.cancel_build']) {
    assert.equal(groupBindingAllowsManagementOp(full, platformOnlyCmd, true), false, `group must not advertise ${platformOnlyCmd}`);
  }
  assert.equal(groupBindingAllowsManagementOp(full, 'get_effective_config', false), true);
  assert.equal(groupBindingAllowsManagementOp(full, 'project.update', true), true);

  const createOnly = normalizePermissions({ project_tasks: 'create', delegation: 'allow' }, true);
  assert.equal(groupBindingAllowsManagementOp(createOnly, 'list_tasks', false), true);
  assert.equal(groupBindingAllowsManagementOp(createOnly, 'task.create', true), true);
  assert.equal(groupBindingAllowsManagementOp(createOnly, 'task.cancel', true), true);
  assert.equal(groupBindingAllowsManagementOp(createOnly, 'task.instructions', true), true);
  assert.equal(groupBindingAllowsManagementOp(createOnly, 'task.pause', true), false);
  assert.equal(groupBindingAllowsManagementOp(createOnly, 'project.update', true), false);

  assert.ok(defaultServiceRoleSkillSlugs('group-assistant').includes('launchpad-tools'));
  assert.ok(defaultServiceRoleSkillSlugs('management-assistant').includes('launchpad-tools'));
});

test('PlatformCallDispatcher enforces live permissions on list/describe/call and returns self-explanatory validation errors', async () => {
  let allowWrite = false;
  let readOnly = false;
  const called = [];

  const dispatcher = new PlatformCallDispatcher([
    ...buildManagementPlatformEndpoints({
      allowQuery: op => op === 'get_effective_config',
      allowCommand: op => !readOnly && allowWrite && op === 'manager.update',
      executeQuery: async (op, target, args) => {
        called.push({ kind: 'query', op, target, args });
        return { revision: 'rev-1', ok: true };
      },
      executeCommand: async (op, target, args, expectedRevision) => {
        called.push({ kind: 'command', op, target, args, expectedRevision });
        return { state: 'succeeded', op };
      },
    }),
    {
      endpoint: 'github/write',
      domain: 'github',
      summary: 'Write to GitHub via scoped REST API.',
      schema: () => ({
        type: 'object',
        properties: { repository: { type: 'string' }, method: { type: 'string' }, path: { type: 'string' } },
        required: ['repository', 'method', 'path'],
        additionalProperties: false,
      }),
      example: () => ({ repository: 'owner/repo', method: 'POST', path: '/issues' }),
      available: ctx => !readOnly && allowWrite && !ctx.ownTaskId,
      validateSchema: false,
      execute: async args => {
        if (!args.repository || !args.path) throw new HttpError(400, 'invalid_arguments', undefined, 'repository and path required');
        called.push({ kind: 'github', args });
        return { status: 201 };
      },
    },
  ]);

  // 1. list only reveals authorized endpoints (live).
  const listBefore = await dispatcher.execute({ action: 'list' }, { key: 'k1' });
  assert.deepEqual(listBefore.endpoints.map(e => e.endpoint), ['query/get_effective_config']);
  assert.deepEqual(listBefore.domains, ['query']);

  // 2. describe refuses unauthorized endpoints without leaking schema.
  const deniedDescribe = await dispatcher.execute({ action: 'describe', endpoint: 'management/manager.update' }, { key: 'k2' });
  assert.equal(deniedDescribe.error, 'tool_not_allowed');
  assert.equal(deniedDescribe.arguments_schema, undefined);

  // 3. call refuses unauthorized endpoints.
  const deniedCall = await dispatcher.execute({
    action: 'call',
    endpoint: 'github/write',
    arguments: { repository: 'o/r', method: 'POST', path: '/issues' },
  }, { key: 'k3' });
  assert.equal(deniedCall.error, 'tool_not_allowed');
  assert.equal(called.length, 0);

  // 4. Enabling write dynamically unlocks management/manager.update and github/write; domain filtering works.
  allowWrite = true;
  const listAfter = await dispatcher.execute({ action: 'list', domain: 'management' }, { key: 'k4' });
  assert.deepEqual(listAfter.endpoints.map(e => e.endpoint), ['management/manager.update']);

  const described = await dispatcher.execute({ action: 'describe', endpoint: 'management/manager.update' }, { key: 'k5' });
  assert.equal(described.endpoint, 'management/manager.update');
  assert.deepEqual(described.arguments_schema.required, ['target', 'arguments', 'expected_revision']);
  assert.equal(described.example.endpoint, 'management/manager.update');

  // 5. Invalid arguments return self-explanatory expected_arguments schema + example for 1-step self-correction.
  const badCommand = await dispatcher.execute({
    action: 'call',
    endpoint: 'management/manager.update',
    arguments: { target: { project_id: '101' }, arguments: { unknown_key: 1 }, expected_revision: 'rev-1' },
  }, { key: 'k6' });
  assert.equal(badCommand.error, 'unexpected_management_field');
  assert.equal(badCommand.endpoint, 'management/manager.update');
  assert.ok(badCommand.expected_arguments?.schema?.properties?.arguments);
  assert.ok(badCommand.expected_arguments?.example);

  const missingArgs = await dispatcher.execute({ action: 'call', endpoint: 'github/write' }, { key: 'k7' });
  assert.equal(missingArgs.error, 'invalid_arguments');
  assert.deepEqual(missingArgs.expected_arguments.required, ['repository', 'method', 'path']);

  const partialGithub = await dispatcher.execute({ action: 'call', endpoint: 'github/write', arguments: { repository: 'o/r' } }, { key: 'k8' });
  assert.equal(partialGithub.error, 'invalid_arguments');
  assert.equal(partialGithub.endpoint, 'github/write');
  assert.ok(partialGithub.expected_arguments.schema);

  // 6. Valid calls route cleanly.
  const okQuery = await dispatcher.execute({
    action: 'call',
    endpoint: 'query/get_effective_config',
    arguments: { target: { project_id: '101' } },
  }, { key: 'k9' });
  assert.equal(okQuery.ok, true);

  const okCmd = await dispatcher.execute({
    action: 'call',
    endpoint: 'management/manager.update',
    arguments: { target: { project_id: '101' }, arguments: { prompt: 'Hello' }, expected_revision: 'rev-1' },
  }, { key: 'k10' });
  assert.equal(okCmd.state, 'succeeded');

  // 7. Own-task and read-only contexts immediately hide and refuse excluded endpoints.
  const ownDenied = await dispatcher.execute({ action: 'describe', endpoint: 'github/write' }, { key: 'k11', ownTaskId: 'own-1' });
  assert.equal(ownDenied.error, 'tool_not_allowed');

  readOnly = true;
  const roList = await dispatcher.execute({ action: 'list' }, { key: 'k12' });
  assert.deepEqual(roList.endpoints.map(e => e.endpoint), ['query/get_effective_config']);

  // 8. recordedStepName allowlists only registered endpoints and action="list".
  assert.equal(dispatcher.recordedStepName({ action: 'list' }), 'platform_call:list');
  assert.equal(dispatcher.recordedStepName({ action: 'call', endpoint: 'github/write', arguments: { secret: 'nope' } }), 'platform_call:github/write');
  assert.equal(dispatcher.recordedStepName({ action: 'call', endpoint: 'untrusted/injection' }), 'platform_call');
  assert.equal(dispatcher.recordedStepName(null), 'platform_call');

  // 9. Management surface platform_call tool accurately scopes to query/* and management/* only.
  const mgmtTool = makePlatformCallTool('management');
  assert.match(mgmtTool.function.description, /query\/\*.*management\/\*/);
  assert.doesNotMatch(mgmtTool.function.description, /own_tasks|feishu\/card|feedback/);
});

test('skills/launchpad-tools documents only real endpoints and schema-valid call examples', () => {
  const nonMgmtSchemas = new Map([
    ['github/write', scopedGithubWriteTool.function.parameters],
    ['tasks/create', createProjectTaskTool.function.parameters],
    ['tasks/manage', manageProjectTaskTool.function.parameters],
    ['feishu/card', feishuCardToolWithReplyTarget.function.parameters],
    ['feishu/reply_target', replyTargetTool.function.parameters],
    ['feishu/send_message', feishuSendMessageTool.function.parameters],
    ['feishu/schedules', conversationScheduleTool.function.parameters],
    ['feishu/subscriptions', groupConversationSubscriptionTool.function.parameters],
    ['feishu/script_assist', eventFilterScriptAssistTool.function.parameters],
    ['feishu/personal_pr_merge', preparePersonalPrMergeTool.function.parameters],
    ['own_tasks/start', ownTaskTools.find(t => t.function.name === 'start_own_task').function.parameters],
    ['own_tasks/continue', ownTaskTools.find(t => t.function.name === 'continue_own_task').function.parameters],
    ['own_tasks/list', ownTaskTools.find(t => t.function.name === 'list_own_tasks').function.parameters],
    ['own_tasks/read', ownTaskTools.find(t => t.function.name === 'read_own_task').function.parameters],
    ['own_tasks/manage', ownTaskTools.find(t => t.function.name === 'manage_own_task').function.parameters],
    ['media/import_resource', mediaWriteTools.find(t => t.function.name === 'import_message_resource').function.parameters],
    ['media/attach_resource', mediaWriteTools.find(t => t.function.name === 'attach_message_resource').function.parameters],
    ['media/attach_workspace_file', mediaWriteTools.find(t => t.function.name === 'attach_workspace_file').function.parameters],
    ['media/create_reply_file', mediaWriteTools.find(t => t.function.name === 'create_reply_file').function.parameters],
    ['computer/checkout', checkoutRepositoryTool.function.parameters],
    ['feedback/submit', submitFeedbackTool.function.parameters],
  ]);

  // Every runtime non-management group example in GROUP_PLATFORM_ENDPOINT_EXAMPLES must match its real schema.
  assert.deepEqual([...Object.keys(GROUP_PLATFORM_ENDPOINT_EXAMPLES)].sort(), [...nonMgmtSchemas.keys()].sort());
  for (const [ep, example] of Object.entries(GROUP_PLATFORM_ENDPOINT_EXAMPLES)) {
    assert.doesNotThrow(
      () => validate(nonMgmtSchemas.get(ep), example),
      `GROUP_PLATFORM_ENDPOINT_EXAMPLES[${ep}] must satisfy its tool schema`,
    );
  }

  const querySet = new Set(queries);
  const commandSet = new Set(Object.keys(commands));
  const skillDir = new URL('../../../../skills/launchpad-tools/', import.meta.url).pathname;
  const files = [
    join(skillDir, 'SKILL.md'),
    ...readdirSync(join(skillDir, 'references')).filter(f => f.endsWith('.md')).map(f => join(skillDir, 'references', f)),
  ];

  const endpointRefRe = /`((?:query|management|github|tasks|feishu|own_tasks|media|computer|feedback)\/[a-z0-9_.-]+)`/g;
  const jsonBlockRe = /```json\n([\s\S]*?)```/g;
  let checkedExamples = 0;

  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const match of content.matchAll(endpointRefRe)) {
      const ref = match[1];
      if (ref.endsWith('.*')) continue;
      const [domain, name] = ref.split('/');
      if (domain === 'query') assert.ok(querySet.has(name), `${file}: unknown query endpoint ${ref}`);
      else if (domain === 'management') assert.ok(commandSet.has(name), `${file}: unknown management endpoint ${ref}`);
      else assert.ok(nonMgmtSchemas.has(ref), `${file}: unknown platform_call endpoint ${ref}`);
    }

    for (const match of content.matchAll(jsonBlockRe)) {
      const raw = match[1];
      if (raw.includes('"<optional') || raw.includes('"..."')) continue;
      const parsed = JSON.parse(raw);
      if (parsed.action !== 'call' || !parsed.endpoint) continue;
      checkedExamples++;
      const [domain, name] = String(parsed.endpoint).split('/');
      if (domain === 'query') {
        assert.ok(querySet.has(name), `${file}: example references unknown query ${parsed.endpoint}`);
        const described = describeManagementQuery(name);
        validate(described.schema, parsed.arguments);
        validateManagementQuery({ operation: name, target: parsed.arguments.target ?? {}, arguments: parsed.arguments.arguments ?? {} });
      } else if (domain === 'management') {
        assert.ok(commandSet.has(name), `${file}: example references unknown command ${parsed.endpoint}`);
        const described = describeManagementCommand(name);
        validate(described.schema, parsed.arguments);
        validateManagementCommand({
          operation: name,
          target: parsed.arguments.target,
          arguments: parsed.arguments.arguments,
          expected_revision: parsed.arguments.expected_revision,
        });
      } else {
        const schema = nonMgmtSchemas.get(parsed.endpoint);
        assert.ok(schema, `${file}: example references unknown endpoint ${parsed.endpoint}`);
        validate(schema, parsed.arguments);
      }
    }
  }
  assert.ok(checkedExamples >= 8, `Expected to validate at least 8 call examples in skills/launchpad-tools, checked ${checkedExamples}`);
});

test('groupSystemPrompt, group-only skills, and group platform_call surfaces never leak retired standalone tool names', async () => {
  // Negative lookbehind for "/" ensures real platform_call endpoint paths like feishu/send_message or
  // media/create_reply_file are allowed while any standalone retired tool name fails immediately.
  const retiredToolRe = /(?<![/a-z0-9_])(github_write|create_project_task|manage_project_task|set_feishu_card|set_reply_target|send_message|conversation_schedules|conversation_subscriptions|start_own_task|continue_own_task|list_own_tasks|read_own_task|manage_own_task|import_message_resource|attach_message_resource|attach_workspace_file|create_reply_file|event_filter_script_assist|management_query|management_command|checkout_repository|submit_feedback|prepare_personal_pr_merge)\b/g;
  const full = fullPermissions();
  const base = {
    granted: full,
    mergeProjects: [{ full_name: 'acme/app', policy: 'disallow' }],
    participation: 'mentions',
    scheduled: false,
    taskResult: false,
    eventSubscription: false,
    allowSilence: true,
    replyTarget: true,
    media: true,
    nativeServiceSkills: false,
    skills: defaultServiceRoleSkillSlugs('group-assistant').map(slug => ({ slug })),
    computerOffered: true,
    projectTools: true,
    sshTargets: [],
    feedbackGuidance: makeCompactFeedbackGuidance('platform_call (feedback/submit)'),
  };
  const modes = [
    ['interactive', base],
    ['scheduled', { ...base, scheduled: true, replyTarget: false }],
    ['taskResult', { ...base, taskResult: true }],
    ['eventSubscription', { ...base, eventSubscription: true, replyTarget: false }],
    ['nativeSkills', { ...base, nativeServiceSkills: true }],
  ];
  for (const [label, ctx] of modes) {
    const rendered = groupSystemPrompt(ctx);
    assert.ok(
      Buffer.byteLength(rendered, 'utf8') <= GROUP_SYSTEM_PROMPT_CORE_BUDGET_BYTES,
      `${label} groupSystemPrompt must stay <= ${GROUP_SYSTEM_PROMPT_CORE_BUDGET_BYTES} bytes`,
    );
    const hits = [...rendered.matchAll(retiredToolRe)].map(m => m[1]);
    assert.deepEqual(hits, [], `${label} groupSystemPrompt must not mention retired standalone tools: ${hits.join(', ')}`);
  }

  // Group-only skills (and all their references) must never tell the group assistant to call retired standalone tools.
  for (const slug of ['automation-rules', 'feishu-schedules-and-events', 'feishu-github-and-media', 'launchpad-tools']) {
    for (const file of builtinSkillFiles(slug)) {
      if (!file.path.endsWith('.md')) continue;
      // Exclude the explicit management-assistant-only note in launchpad-tools/SKILL.md.
      const scanned = slug === 'launchpad-tools' && file.path === 'SKILL.md'
        ? file.content.replace(/> \*\*Note for Management Assistant[\s\S]*$/m, '')
        : file.content;
      const hits = [...scanned.matchAll(retiredToolRe)].map(m => m[1]);
      assert.deepEqual(hits, [], `skills/${slug}/${file.path} must not mention retired standalone tools: ${hits.join(', ')}`);
    }
  }

  // Group platform_call tool descriptions, parameter schemas, and error details use platform_call (<endpoint>) naming cleanly.
  const groupCardTool = makeFeishuCardTool(true, 'platform_call');
  const groupCardToolDesc = JSON.stringify({ description: groupCardTool.function.description, parameters: groupCardTool.function.parameters });
  assert.deepEqual([...groupCardToolDesc.matchAll(retiredToolRe)].map(m => m[1]), []);
  const groupReplyTool = makeReplyTargetTool('platform_call');
  const groupReplyToolDesc = JSON.stringify({ description: groupReplyTool.function.description, parameters: groupReplyTool.function.parameters });
  assert.deepEqual([...groupReplyToolDesc.matchAll(retiredToolRe)].map(m => m[1]), []);
  const cardTurn = new FeishuCardTurn('https://console.example.test', s => s, undefined, undefined, 'platform_call');
  const cardErr = await cardTurn.execute({ unknown_field: true });
  assert.match(cardErr.detail, /platform_call \(feishu\/card\)/);
  assert.deepEqual([...JSON.stringify(cardErr).matchAll(retiredToolRe)].map(m => m[1]), []);
  const stageErr = await stageMessageAtomic({}, () => ({ sequence: 1, remaining: 9 }), s => s, undefined, 'platform_call (feishu/send_message)');
  assert.deepEqual([...JSON.stringify(stageErr).matchAll(retiredToolRe)].map(m => m[1]), []);
  assert.match(stageErr.detail, /platform_call \(feishu\/send_message\)/);
});
