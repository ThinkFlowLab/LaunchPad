import test from 'node:test';
import assert from 'node:assert/strict';
import {
  commands,
  commandSchema,
  describeManagementCommand,
  managementTools,
  validate,
  validateManagementCommand,
} from '../../../../dist/management/catalog.js';
import { BOARD_MANAGEMENT_COMMANDS } from '../../../../dist/public-board/config.js';

test('the management API and assistant expose the same ordered board commands and arguments', () => {
  const boardNames = names => names.filter(name => name.startsWith('board.'));
  assert.deepEqual(boardNames(commandSchema.properties.operation.enum), BOARD_MANAGEMENT_COMMANDS);

  const tool = managementTools.find(tool => tool.function.name === 'management_command');
  assert.deepEqual(boardNames(tool.function.parameters.properties.operation.enum), BOARD_MANAGEMENT_COMMANDS);
  for (const name of BOARD_MANAGEMENT_COMMANDS) {
    assert.equal(commands[name].capability, 'config.write', name);
    const described = describeManagementCommand(name);
    assert.ok(described, name);
    assert.deepEqual(described.schema.properties.arguments, commands[name].arguments, name);
  }
  assert.throws(
    () => validateManagementCommand({ operation: 'board.extension.delete', target: { project_id: '101' }, arguments: { slug: 'metrics', unknown: true }, expected_revision: 'rev-1' }),
    { code: 'unexpected_management_field' },
  );
});

test('board extension dry runs accept a draft but reject undeclared runtime permissions', () => {
  const schema = commands['board.extension.run'].arguments;
  const input = { slug: 'metrics', mode: 'dry_run', draft: { runtime: { github_read: true } } };
  validate(schema, input);
  input.draft.runtime.github_write = true;
  assert.throws(() => validate(schema, input), { code: 'unexpected_management_field' });
});

test('board upload rules distinguish workflow events from task data file extensions', () => {
  const workflow = commands['board.oidc_rule.save'].arguments;
  const task = commands['board.task_data_rule.save'].arguments;
  validate(workflow, { events: ['push'] });
  validate(task, { allowed_extensions: ['.json'] });
  assert.throws(() => validate(workflow, { events: ['pull_request'] }), { code: 'invalid_management_arguments' });
  assert.throws(() => validate(task, { allowed_extensions: ['.js'] }), { code: 'invalid_management_arguments' });
  assert.throws(() => validate(task, { events: ['push'] }), { code: 'unexpected_management_field' });
});

test('board report schemas validate filter_groups, embedded_widgets, legacy_issues, quality_tasks, and ecosystem_section cleanly', () => {
  const roadmapSchema = commands['board.report.roadmap.save'].arguments;
  validate(roadmapSchema, {
    defaults: {
      show_roadmap: true,
      default_window: '7d',
      embedded_widgets: [{
        slug: 'ci-health',
        title: 'CI 定时测试日历',
        entry: 'index.html?view=card',
        placement: 'replace_scheduled_ci',
        height: 480,
      }],
    },
    filter_groups: {
      prs: [{
        title: '高优缺陷 PR',
        scope: 'open',
        rule: { op: 'and', rules: [{ op: 'label', label: 'type/bug' }, { op: 'not', rule: { op: 'label', label: 'wip' } }] },
        max_items: 20,
      }],
      issues: [{
        title: '开放安全项',
        scope: 'all',
        rule: { op: 'or', rules: [{ op: 'label', label: 'security' }, { op: 'label', label: 'priority/p0' }] },
      }],
    },
  });
  assert.throws(() => validate(roadmapSchema, {
    defaults: {
      embedded_widgets: [{ slug: 'ci-health', placement: 'invalid_slot' }],
    },
  }), { code: 'invalid_management_arguments' });
  const periodSchema = commands['board.report.period.save'].arguments;
  validate(periodSchema, {
    period_key: '2026-W53',
    legacy_issues: [{ title: '跨区超时遗留', status: 'at_risk', progress: 40, owner: '内核组', refs: ['#29'] }],
    quality_tasks: [{ title: '补齐长稳内存压测', status: 'in_progress', progress: 60, owner: '质量组', refs: ['#30'] }],
    ecosystem_section: {
      layout: 'items',
      badges: [{ text: '2 家试点', tone: 'info' }],
      items: [{ title: '完成金融客户 PoC 验收', status_label: '已完成', tone: 'good', owner: '生态组' }],
    },
  });
  validate(periodSchema, {
    period_key: '2026-W53',
    cycle_state: 'draft',
    weekly_plan: [{ title: '拆解自里程碑任务', roadmap_id: 'rm_m1', status: 'in_progress', progress: 20 }],
    ecosystem_section: {
      layout: 'markdown',
      markdown: '| 客户 | 阶段 |\n| --- | --- |\n| 试点 A | 已上线 |',
    },
    custom_sections: [{
      title: '专项矩阵',
      carry_forward: false,
      layout: 'markdown',
      markdown: '- 仅本期',
    }],
  });

  // Cycle start & incremental inherited sync schemas
  const startSchema = commands['board.report.cycle.start'].arguments;
  validate(startSchema, { period_key: '2027-W01', provision_next_draft: true });
  assert.throws(() => validate(startSchema, { period_key: '2027-W01', unknown_key: 1 }), { code: 'unexpected_management_field' });

  const syncSchema = commands['board.report.cycle.sync_inherited'].arguments;
  validate(syncSchema, { period_key: '2027-W02', source_period_key: '2027-W01', include_defer_weekly_ids: ['wp_1'] });
  assert.throws(() => validate(syncSchema, { period_key: '2027-W02', bad_field: true }), { code: 'unexpected_management_field' });
});
