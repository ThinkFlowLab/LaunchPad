// Unit tests for #49 S1: read-only console task progress derivation (stages, readable action, file dedupe,
// local verification summary, sensitive-field exclusion and empty state).
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveTaskProgress } from '../../../../dist/tasks/progress.js';

const now = Date.parse('2026-12-18T10:00:00Z');
const baseTask = (over = {}) => ({ id: 't1', status: 'running', phase: 'model', runtime_ms: 5000, active_since: '2026-12-18T09:59:58Z', updated_at: '2026-12-18T09:59:59Z', ...over });
const log = (at, value) => ({ at, value });
const started = (at, call_id, name, args = {}) => ({ at, type: 'tool_started', data: { call_id, name, arguments: args } });
const observed = (at, call_id, name, observation = {}) => ({ at, type: 'tool_observation', data: { call_id, name, observation } });

test('stages advance from plan to code, local verification and independent QA with elapsed time', () => {
  const p = deriveTaskProgress({
    task: baseTask(),
    milestones: { plan: { at: '2026-12-18T09:59:00Z', conclusion: 'PRIVATE_PLAN_THOUGHT', changes: ['src/a.ts'], acceptance: ['npm test'] } },
    history: [
      started('2026-12-18T09:59:10Z', 'c1', 'write_file', { path: 'src/a.ts', content: 'PRIVATE_FILE_BODY' }),
      observed('2026-12-18T09:59:11Z', 'c1', 'write_file', { bytes: 120 }),
      started('2026-12-18T09:59:20Z', 'c2', 'run_command', { command: 'npm test' }),
      observed('2026-12-18T09:59:25Z', 'c2', 'run_command', { exit_code: 0, output: 'PRIVATE_TEST_OUTPUT' }),
      started('2026-12-18T09:59:30Z', 'c3', 'read_file', { path: 'src/a.ts' }),
    ],
    runs: [{ role: 'dev', status: 'running' }],
    now,
  });
  assert.equal(p.elapsed_ms, 7000);
  assert.equal(p.running, true);
  const state = Object.fromEntries(p.stages.map(s => [s.key, s.state]));
  assert.deepEqual(state, { understand: 'done', code: 'done', verify: 'active', qa: 'pending', publish: 'pending' });
  assert.deepEqual(p.stage, { key: 'verify', label: '本地验证' });
  assert.deepEqual(p.current_action, { kind: 'reading', text: '正在读取文件 src/a.ts', at: '2026-12-18T09:59:30.000Z' });
  assert.deepEqual(p.files, { proposed: [], changed: ['src/a.ts'] });
  assert.deepEqual(p.verification, { total: 1, passed: 1, failed: 0, running: 0, latest: [{ command: 'npm test', state: 'passed', exit_code: 0, at: '2026-12-18T09:59:25.000Z' }] });
  const text = JSON.stringify(p);
  assert.ok(!text.includes('PRIVATE_PLAN_THOUGHT') && !text.includes('PRIVATE_FILE_BODY') && !text.includes('PRIVATE_TEST_OUTPUT'));

  // An independent QA run moves the current stage to QA; publishing then settles it.
  const qa = deriveTaskProgress({
    task: baseTask(), milestones: { plan: { at: '2026-12-18T09:59:00Z', changes: ['src/a.ts'] } },
    history: [started('2026-12-18T09:59:10Z', 'c1', 'write_file', { path: 'src/a.ts' }), observed('2026-12-18T09:59:11Z', 'c1', 'write_file', {}),
      started('2026-12-18T09:59:20Z', 'c2', 'run_command', { command: 'npm test' }), observed('2026-12-18T09:59:25Z', 'c2', 'run_command', { exit_code: 0 })],
    runs: [{ role: 'dev', status: 'succeeded' }, { role: 'qa', status: 'running' }], now,
  });
  assert.equal(qa.stage.key, 'qa');
  assert.deepEqual(Object.fromEntries(qa.stages.map(s => [s.key, s.state])), { understand: 'done', code: 'done', verify: 'done', qa: 'active', publish: 'pending' });

  const published = deriveTaskProgress({
    task: { ...baseTask(), status: 'pr_opened', result: { pr_number: 12, pr_url: 'https://github.com/o/r/pull/12' } },
    milestones: { completed: { at: '2026-12-18T09:59:50Z', changes: ['fix'], tests: ['npm test'] } },
    runs: [{ role: 'qa', status: 'succeeded' }], now,
  });
  assert.equal(published.running, false);
  assert.equal(published.stage.key, 'publish');
  assert.deepEqual(Object.fromEntries(published.stages.map(s => [s.key, s.state])), { understand: 'done', code: 'skipped', verify: 'done', qa: 'done', publish: 'done' });
  assert.equal(published.current_action.kind, 'done');
});

test('readable actions redact commands and ignore model reasoning and raw tool output', () => {
  const seen = 'VERY_SECRET_VALUE_12345';
  const p = deriveTaskProgress({
    task: baseTask({ input: { secret: seen } }),
    logs: [
      log('2026-12-18T09:59:01Z', { type: 'model', content: 'PRIVATE_THOUGHT', tool_calls: [{ function: { name: 'run_command', arguments: `{"command":"echo ${seen}"}` } }] }),
      log('2026-12-18T09:59:02Z', { type: 'tool', name: 'run_command', arguments: { command: `GH_TOKEN=${seen} npm test --token abc123456789` }, result: { exit_code: 1, output: 'PRIVATE_OUTPUT' } }),
      log('2026-12-18T09:59:03Z', { type: 'fault', code: 'x', detail: seen }),
    ],
    history: [
      started('2026-12-18T09:59:04Z', 'r1', 'run_command', { command: 'curl -H "Authorization: Bearer abcdefghijklmnop" https://example.test && npm run build' }),
      observed('2026-12-18T09:59:05Z', 'r1', 'run_command', { error: 'PRIVATE_ERROR', output: seen }),
    ],
    now,
  }, { text: value => value.split(seen).join('[REDACTED]') });
  const text = JSON.stringify(p);
  for (const secret of [seen, 'PRIVATE_THOUGHT', 'PRIVATE_OUTPUT', 'PRIVATE_ERROR', 'abcdefghijklmnop', 'abc123456789', 'PRIVATE_PLAN']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  assert.match(p.current_action.text, /\[REDACTED\]/);
  assert.match(p.current_action.text, /运行命令/);
  assert.equal(p.current_action.kind, 'command');
  assert.equal(p.verification.total, 2);
  assert.equal(p.verification.failed, 2);
  assert.ok(p.verification.latest.every(item => Object.keys(item).sort().join(',') === 'at,command,exit_code,state'));
  assert.deepEqual(Object.keys(p).sort(), ['current_action', 'elapsed_ms', 'files', 'generated_at', 'running', 'stage', 'stages', 'task_id', 'verification']);
  assert.ok(p.stages.every(s => Object.keys(s).sort().join(',') === 'key,label,state'));
});

test('proposed and changed files dedupe by normalized path and changed wins', () => {
  const p = deriveTaskProgress({
    task: baseTask(),
    milestones: { plan: { at: '2026-12-18T09:59:00Z', changes: ['src/a.ts', 'src/b.ts', 'not a file path', 'README.md'] } },
    logs: [
      log('2026-12-18T09:59:20Z', { type: 'tool', name: 'write_file', arguments: { path: 'src/d.ts' }, result: { bytes: 20 } }),
      log('2026-12-18T09:59:21Z', { type: 'tool', name: 'write_file', arguments: { path: 'src/e.ts' }, result: { error: 'denied' } }),
    ],
    history: [
      started('2026-12-18T09:59:05Z', 'w1', 'write_file', { path: 'src/a.ts' }), observed('2026-12-18T09:59:06Z', 'w1', 'write_file', {}),
      started('2026-12-18T09:59:07Z', 'w2', 'write_file', { path: 'src/b.ts' }), observed('2026-12-18T09:59:08Z', 'w2', 'write_file', { error: 'read_only' }),
      started('2026-12-18T09:59:09Z', 'w3', 'edit', { path: 'src/c.ts' }),
      started('2026-12-18T09:59:10Z', 'w4', 'write_file', { path: './src/a.ts' }), observed('2026-12-18T09:59:11Z', 'w4', 'write_file', {}),
    ],
    now,
  });
  assert.deepEqual(p.files.changed, ['src/a.ts', 'src/d.ts']);
  assert.deepEqual([...p.files.proposed].sort(), ['README.md', 'src/b.ts', 'src/c.ts', 'src/e.ts']);
  assert.equal(new Set([...p.files.proposed, ...p.files.changed]).size, p.files.proposed.length + p.files.changed.length);
});

test('verification summary counts pass, fail and running commands and keeps only the latest five', () => {
  const history = [];
  for (let i = 0; i < 6; i++) {
    const call = 'c' + i, at = `2026-12-18T09:59:0${i}Z`;
    history.push(started(at, call, 'run_command', { command: 'npm test -- run ' + i }), observed(`2026-12-18T09:59:5${i}Z`, call, 'run_command', { exit_code: i === 2 ? 1 : 0, output: 'hidden' }));
  }
  history.push(started('2026-12-18T09:59:59Z', 'run', 'run_command', { command: 'npm run check' }));
  const p = deriveTaskProgress({
    task: baseTask(),
    logs: [
      log('2026-12-18T09:59:56Z', { type: 'command', command: 'npm run build', exit_code: 0, output: 'hidden' }),
      log('2026-12-18T09:59:57Z', { type: 'command', command: 'npm run lint', exit_code: 2, output: 'hidden' }),
    ],
    history, now,
  });
  assert.equal(p.verification.total, 9);
  assert.equal(p.verification.passed, 6);
  assert.equal(p.verification.failed, 2);
  assert.equal(p.verification.running, 1);
  assert.equal(p.verification.latest.length, 5);
  assert.equal(p.verification.latest[0].command, 'npm run check');
  assert.equal(p.verification.latest[0].state, 'running');
  assert.ok(p.verification.latest.some(item => item.command === 'npm run lint' && item.state === 'failed' && item.exit_code === 2));
  assert.ok(!JSON.stringify(p).includes('hidden'));
});

test('reading files and unrecorded commands are actions, not verification, and do not start the verify stage', () => {
  const history = [
    started('2026-12-18T09:59:01Z', 'a', 'run_command', { command: 'ls && cat file' }), observed('2026-12-18T09:59:02Z', 'a', 'run_command', { exit_code: 0 }),
    started('2026-12-18T09:59:03Z', 'b', 'bash', { command: 'git log --oneline -5' }), observed('2026-12-18T09:59:04Z', 'b', 'bash', { exit_code: 0 }),
    started('2026-12-18T09:59:05Z', 'c', 'bash', {}), observed('2026-12-18T09:59:06Z', 'c', 'bash', { exit_code: 0 }),
  ];
  const logs = [log('2026-12-18T09:59:00Z', { type: 'command', command: 'cat package.json', exit_code: 0 }), log('2026-12-18T09:59:00Z', { type: 'tool', name: 'run_command', arguments: {}, result: { exit_code: 0 } })];
  const read = deriveTaskProgress({ task: baseTask(), logs, history, now });
  assert.deepEqual(read.verification, { total: 0, passed: 0, failed: 0, running: 0, latest: [] });
  assert.equal(read.stages.find(stage => stage.key === 'verify').state, 'pending');
  assert.deepEqual(read.current_action, { kind: 'command', text: '运行命令：（未记录命令）', at: '2026-12-18T09:59:05.000Z' });
  // Still shown as what the task is doing, and one that is running is not a check in progress.
  const reading = deriveTaskProgress({ task: baseTask(), history: [started('2026-12-18T09:59:07Z', 'd', 'bash', { command: 'rg -n "npm test" docs' })], now });
  assert.equal(reading.current_action.text, '正在运行命令：rg -n "npm test" docs');
  assert.equal(reading.verification.running, 0);

  const checked = deriveTaskProgress({ task: baseTask(), logs, now, history: [...history,
    started('2026-12-18T09:59:07Z', 'd', 'bash', { command: 'cd repo && npm test' }), observed('2026-12-18T09:59:08Z', 'd', 'bash', { exit_code: 0 })] });
  assert.deepEqual(checked.verification.latest, [{ command: 'cd repo && npm test', state: 'passed', exit_code: 0, at: '2026-12-18T09:59:08.000Z' }]);
  assert.equal(checked.verification.total, 1);
  assert.equal(checked.stage.key, 'verify');
  assert.equal(checked.current_action.text, '运行命令通过：cd repo && npm test');
});

test('empty state has no stages, files or verification; a running task before its first event is understanding', () => {
  const queued = deriveTaskProgress({ task: { id: 't-empty', status: 'queued', phase: 'queued', runtime_ms: 0, active_since: null, updated_at: '2026-12-18T09:59:59Z' }, now });
  assert.equal(queued.running, false);
  assert.equal(queued.stage, null);
  assert.ok(queued.stages.every(s => s.state === 'pending'));
  assert.deepEqual(queued.files, { proposed: [], changed: [] });
  assert.deepEqual(queued.verification, { total: 0, passed: 0, failed: 0, running: 0, latest: [] });
  assert.equal(queued.current_action.kind, 'waiting');
  assert.equal(queued.elapsed_ms, 0);

  const running = deriveTaskProgress({ task: baseTask({ phase: 'model', runtime_ms: 0, active_since: '2026-12-18T09:59:59Z' }), now });
  assert.equal(running.stage.key, 'understand');
  assert.equal(running.stages[0].state, 'active');
  assert.equal(running.current_action.kind, 'working');
  assert.equal(running.current_action.text, '正在理解任务');

  const failed = deriveTaskProgress({ task: { id: 't-fail', status: 'failed', phase: 'model', runtime_ms: 3000, active_since: null, updated_at: '2026-12-18T09:59:59Z' }, now });
  assert.equal(failed.running, false);
  assert.equal(failed.current_action.kind, 'failed');
  assert.equal(failed.stage, null);
});
