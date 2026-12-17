import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWorkflowRecommendations,
  isWorkflowFilePath,
  nextActionsCronTick,
  normalizeGuardWorkflowPath,
  parseActionsCron,
  parseScheduledWorkflowYaml,
  previousActionsCronTick,
  resolveDueWorkflowCycle,
  resolveWorkflowCycle,
} from '../../../../dist/actions/schedule-guard-parser.js';

test('workflow path helpers enforce top-level .github/workflows/*.yml(yaml) paths', () => {
  assert.equal(isWorkflowFilePath('.github/workflows/nightly.yml'), true);
  assert.equal(isWorkflowFilePath('.github/workflows/nightly.YAML'), true);
  assert.equal(isWorkflowFilePath('.github/workflows/sub/nightly.yml'), false);
  assert.equal(isWorkflowFilePath('.github/workflows/../evil.yml'), false);
  assert.equal(isWorkflowFilePath('.bot/schedule.yml'), false);
  assert.equal(normalizeGuardWorkflowPath('nightly.yml'), '.github/workflows/nightly.yml');
  assert.equal(normalizeGuardWorkflowPath('/.github/workflows/ci.yaml'), '.github/workflows/ci.yaml');
  assert.equal(normalizeGuardWorkflowPath('sub/nightly.yml'), null);
});

test('parseActionsCron supports standard 5-field UTC crons, Sunday 0/7, named months/weekdays, and rejects invalid expressions', () => {
  const daily = parseActionsCron('0 16 * * *');
  assert.ok(daily);
  assert.deepEqual(daily.minutes, [0]);
  assert.deepEqual(daily.hours, [16]);

  const sundaySeven = parseActionsCron('30 2 * * 7');
  assert.ok(sundaySeven);
  assert.equal(sundaySeven.dowSet.has(0), true);
  assert.equal(sundaySeven.dowSet.has(7), false);

  const friToSun = parseActionsCron('0 8 * JAN,DEC FRI-SUN');
  assert.ok(friToSun);
  assert.equal(friToSun.monthSet.has(1), true);
  assert.equal(friToSun.monthSet.has(12), true);
  assert.deepEqual([...friToSun.dowSet].sort((a, b) => a - b), [0, 5, 6]);

  const stepFromOffset = parseActionsCron('5/15 * * * *');
  assert.ok(stepFromOffset);
  assert.deepEqual(stepFromOffset.minutes, [5, 20, 35, 50]);

  assert.equal(parseActionsCron('0 0 * *'), null);
  assert.equal(parseActionsCron('60 0 * * *'), null);
  assert.equal(parseActionsCron('0 24 * * *'), null);
  assert.equal(parseActionsCron('*/0 * * * *'), null);
  assert.equal(parseActionsCron('0 0 * FOO *'), null);
});

test('previousActionsCronTick, nextActionsCronTick, and resolveWorkflowCycle compute exact UTC logical cycles', () => {
  const cron = parseActionsCron('0 2 * * *');
  assert.ok(cron);
  const exact = Date.parse('2026-12-08T02:00:00.000Z');
  assert.equal(previousActionsCronTick(cron, exact), exact);
  assert.equal(previousActionsCronTick(cron, exact + 15 * 60_000), exact);
  assert.equal(nextActionsCronTick(cron, exact), Date.parse('2026-12-09T02:00:00.000Z'));

  // Multi-cron union merges ticks into contiguous logical windows.
  const cycle = resolveWorkflowCycle(['0 2 * * *', '0 14 * * *'], Date.parse('2026-12-08T14:20:00.000Z'));
  assert.deepEqual(cycle, {
    cycleAtMs: Date.parse('2026-12-08T14:00:00.000Z'),
    nextCycleAtMs: Date.parse('2026-12-09T02:00:00.000Z'),
    cycleKey: '2026-12-08T14:00:00.000Z',
  });
});

test('resolveDueWorkflowCycle enforces grace period, baseline, staleness bound, and handles sub-grace crons', () => {
  const graceMs = 15 * 60_000;
  const baseline = Date.parse('2026-12-08T01:00:00.000Z');

  // Daily workflow at 02:00 UTC: not due at 02:14:59, due at 02:15:00.
  assert.equal(
    resolveDueWorkflowCycle(['0 2 * * *'], Date.parse('2026-12-08T02:14:59.000Z'), graceMs, baseline),
    null,
  );
  const due = resolveDueWorkflowCycle(['0 2 * * *'], Date.parse('2026-12-08T02:15:00.000Z'), graceMs, baseline);
  assert.deepEqual(due, {
    cycleAtMs: Date.parse('2026-12-08T02:00:00.000Z'),
    nextCycleAtMs: Date.parse('2026-12-09T02:00:00.000Z'),
    cycleKey: '2026-12-08T02:00:00.000Z',
    subGrace: false,
  });

  // Baseline after 02:00 prevents retroactive firing of pre-enablement cycle.
  assert.equal(
    resolveDueWorkflowCycle(['0 2 * * *'], Date.parse('2026-12-08T02:20:00.000Z'), graceMs, Date.parse('2026-12-08T02:10:00.000Z')),
    null,
  );

  // Stale lag cap stops multi-day backfill after extended outage.
  assert.equal(
    resolveDueWorkflowCycle(['0 2 * * *'], Date.parse('2026-12-08T12:00:00.000Z'), graceMs, baseline, 3 * 3600_000),
    null,
  );

  // High-frequency cron (every 5 minutes) with 15-minute grace resolves the due window at now - grace.
  const sub = resolveDueWorkflowCycle(
    ['*/5 * * * *'],
    Date.parse('2026-12-08T02:15:00.000Z'),
    graceMs,
    Date.parse('2026-12-08T02:00:00.000Z'),
  );
  assert.deepEqual(sub, {
    cycleAtMs: Date.parse('2026-12-08T02:00:00.000Z'),
    nextCycleAtMs: Date.parse('2026-12-08T02:05:00.000Z'),
    cycleKey: '2026-12-08T02:00:00.000Z',
    subGrace: true,
  });
});

test('parseScheduledWorkflowYaml extracts schedule, workflow_dispatch, required inputs, concurrency, and guard hints', () => {
  assert.equal(
    parseScheduledWorkflowYaml('.github/workflows/pr.yml', 'name: PR CI\non:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n'),
    null,
  );

  const ready = parseScheduledWorkflowYaml(
    '.github/workflows/nightly.yml',
    `name: Nightly Suite
on:
  schedule:
    - cron: '0 16 * * *'
  workflow_dispatch:
    inputs:
      dry_run:
        type: boolean
        required: true
        default: false
      env:
        type: choice
        required: true
        default: staging
concurrency:
  group: nightly-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  guard:
    steps:
      - run: 'if [ "\${{ github.event_name }}" = "schedule" ]; then echo skip; fi'
`,
  );
  assert.ok(ready);
  assert.equal(ready.workflow_name, 'Nightly Suite');
  assert.deepEqual(ready.crons, ['0 16 * * *']);
  assert.equal(ready.has_workflow_dispatch, true);
  assert.deepEqual(ready.required_inputs_missing_default, []);
  assert.equal(ready.has_concurrency, true);
  assert.equal(ready.cancel_in_progress, 'false');
  assert.equal(ready.has_schedule_guard, true);
  assert.deepEqual(buildWorkflowRecommendations(ready), []);

  const missingDefaults = parseScheduledWorkflowYaml(
    '.github/workflows/release-nightly.yml',
    `name: Release Nightly
on:
  schedule:
    - cron: '0 3 * * *'
  workflow_dispatch:
    inputs:
      target_env:
        required: true
      empty_default:
        required: true
        default: ''
      optional_tag:
        required: false
concurrency:
  group: release
  cancel-in-progress: true
jobs:
  run:
    runs-on: ubuntu-latest
`,
  );
  assert.ok(missingDefaults);
  assert.equal(missingDefaults.has_workflow_dispatch, true);
  assert.deepEqual(missingDefaults.required_inputs_missing_default, ['empty_default', 'target_env']);
  assert.equal(missingDefaults.cancel_in_progress, 'true');
  const recs = buildWorkflowRecommendations(missingDefaults).map(r => r.code);
  assert.ok(recs.includes('required_inputs_missing_default'));
  assert.ok(recs.includes('concurrency_cancel_in_progress_true'));

  const noDispatch = parseScheduledWorkflowYaml(
    '.github/workflows/cleanup.yml',
    `on:
  schedule:
    - cron: '30 4 * * 1'
jobs:
  clean:
    runs-on: ubuntu-latest
`,
  );
  assert.ok(noDispatch);
  assert.equal(noDispatch.has_workflow_dispatch, false);
  assert.equal(noDispatch.has_concurrency, false);
  const noDispatchRecs = buildWorkflowRecommendations(noDispatch).map(r => r.code);
  assert.ok(noDispatchRecs.includes('missing_workflow_dispatch'));
  assert.ok(noDispatchRecs.includes('concurrency_missing'));

  const broken = parseScheduledWorkflowYaml('.github/workflows/broken.yml', 'on:\n  schedule:\n    - cron: [unclosed\n');
  assert.ok(broken);
  assert.ok(broken.parse_error);
  assert.equal(buildWorkflowRecommendations(broken)[0]?.code, 'invalid_yaml');
  assert.equal(broken.concurrency_queue, 'unset');
});

test('detects top-level concurrency.queue and recommends dropping queue: max next to the cancel-in-progress advice', () => {
  const withConcurrency = (name, concurrency) => parseScheduledWorkflowYaml(`.github/workflows/${name}.yml`, `on:
  schedule:
    - cron: '0 16 * * *'
  workflow_dispatch:
${concurrency}
jobs:
  guard:
    steps:
      - run: 'if [ "\${{ github.event_name }}" = "schedule" ]; then echo skip; fi'
`);
  const codes = wf => buildWorkflowRecommendations(wf).map(r => r.code);

  // The DigitalMate nightly shape: a per-branch group with queue: max and no cancel-in-progress.
  const queueMax = withConcurrency('nightly', 'concurrency:\n  group: nightly-${{ github.ref_name }}\n  queue: max');
  assert.deepEqual(
    [queueMax.has_concurrency, queueMax.concurrency_group, queueMax.cancel_in_progress, queueMax.concurrency_queue],
    [true, 'nightly-${{ github.ref_name }}', 'false', 'max'],
  );
  assert.deepEqual(codes(queueMax), ['concurrency_queue_max']);
  const [advice] = buildWorkflowRecommendations(queueMax);
  assert.equal(advice.severity, 'warn');
  // The message says what to do, why, and where queue: max does belong.
  assert.match(advice.message, /去掉 queue: max/);
  assert.match(advice.message, /耗时超过定时周期时会越积越多/);
  assert.match(advice.message, /cancel-in-progress: false/);
  assert.match(advice.message, /部署、发布、改状态/);

  const explicitFalse = withConcurrency('nightly-false', 'concurrency:\n  group: nightly\n  cancel-in-progress: false\n  queue: MAX');
  assert.deepEqual([explicitFalse.cancel_in_progress, explicitFalse.concurrency_queue], ['false', 'max']);
  assert.deepEqual(codes(explicitFalse), ['concurrency_queue_max']);

  // GitHub rejects queue: max with cancel-in-progress: true; both problems are reported.
  const both = withConcurrency('both', 'concurrency:\n  group: nightly\n  cancel-in-progress: true\n  queue: max');
  assert.deepEqual([both.cancel_in_progress, both.concurrency_queue], ['true', 'max']);
  assert.deepEqual(codes(both), ['concurrency_cancel_in_progress_true', 'concurrency_queue_max']);

  // An expression may evaluate to max, like a cancel-in-progress expression.
  const expression = withConcurrency('dynamic', "concurrency:\n  group: nightly\n  queue: ${{ github.event_name == 'push' && 'max' || 'single' }}");
  assert.equal(expression.concurrency_queue, 'expression');
  assert.deepEqual(codes(expression), ['concurrency_queue_max']);

  // The default and the string form keep one pending run per group: nothing to recommend.
  const single = withConcurrency('single', 'concurrency:\n  group: nightly\n  cancel-in-progress: false\n  queue: single');
  assert.equal(single.concurrency_queue, 'single');
  assert.deepEqual(codes(single), []);
  const unset = withConcurrency('unset', 'concurrency:\n  group: nightly\n  cancel-in-progress: false');
  assert.equal(unset.concurrency_queue, 'unset');
  assert.deepEqual(codes(unset), []);
  const stringForm = withConcurrency('string-form', 'concurrency: nightly');
  assert.deepEqual([stringForm.has_concurrency, stringForm.concurrency_queue], [true, 'unset']);
  assert.deepEqual(codes(stringForm), []);
  const none = withConcurrency('none', '');
  assert.equal(none.concurrency_queue, 'unset');
  assert.deepEqual(codes(none), ['concurrency_missing']);
});

test('detects schedule vs empty-input workflow_dispatch job-level event branch divergence without false positives', () => {
  // 1. Multi-purpose operations workflow (mirrors DigitalMate/ci-operations.yml):
  //    - automation-limits-audit runs ONLY on schedule (schedule_only)
  //    - arkts-lint runs on empty-input workflow_dispatch (dispatch_only)
  //    - merge-gate-rehearsal / report / review-subject / protected-review-refresh are skipped in BOTH scenarios -> NOT flagged!
  const ciOps = parseScheduledWorkflowYaml(
    '.github/workflows/ci-operations.yml',
    `name: CI Operations
on:
  schedule:
    - cron: '*/30 * * * *'
  workflow_dispatch:
    inputs:
      rehearse_merge:
        type: boolean
        default: false
      pr_number:
        type: string
        required: false
      review_pr_number:
        type: string
        required: false
      architecture_review_pr_number:
        type: string
        required: false
jobs:
  arkts-lint:
    name: 2 · ArkTS Lint
    if: \${{ github.event_name == 'workflow_dispatch' && !inputs.rehearse_merge && inputs.pr_number == '' && inputs.review_pr_number == '' && inputs.architecture_review_pr_number == '' }}
    runs-on: ubuntu-latest
  merge-gate-rehearsal:
    if: \${{ github.event_name == 'workflow_dispatch' && inputs.rehearse_merge && inputs.pr_number == '' }}
    runs-on: ubuntu-latest
  report:
    if: \${{ github.event_name == 'workflow_dispatch' && inputs.pr_number != '' }}
    runs-on: ubuntu-latest
  automation-limits-audit:
    name: Automation Limits periodic audit
    if: \${{ github.event_name == 'schedule' && vars.DM_CI_AUTOMATION_LIMITS_ENABLED == 'true' }}
    runs-on: ubuntu-latest
  review-subject:
    if: \${{ github.event_name == 'workflow_run' && vars.DM_CI_PROTECTED_CHANGES_ENABLED == 'true' }}
    runs-on: ubuntu-latest
  protected-review-refresh:
    if: \${{ always() && vars.DM_CI_PROTECTED_CHANGES_ENABLED == 'true' && ((github.event_name == 'workflow_dispatch' && !inputs.rehearse_merge && inputs.architecture_review_pr_number == '' && ((inputs.review_pr_number != '' && inputs.pr_number == '') || (inputs.review_pr_number == '' && inputs.pr_number != '' && needs.merge-gate.result == 'success'))) || (github.event_name == 'workflow_run' && needs.review-subject.result == 'success')) }}
    runs-on: ubuntu-latest
`,
  );
  assert.ok(ciOps);
  assert.equal(ciOps.has_schedule_guard, false);
  assert.deepEqual(ciOps.event_branch_mismatch_jobs, [
    { job_id: 'arkts-lint', job_name: '2 · ArkTS Lint', kind: 'dispatch_only' },
    { job_id: 'automation-limits-audit', job_name: 'Automation Limits periodic audit', kind: 'schedule_only' },
  ]);
  const ciOpsRecs = buildWorkflowRecommendations(ciOps).map(r => r.code);
  assert.ok(ciOpsRecs.includes('event_branch_mismatch'));
  assert.ok(!ciOpsRecs.includes('schedule_guard_recommended'));

  // 2. Benchmark workflow whose default input selects a different job than schedule (mirrors DigitalMate/bench.yml):
  const bench = parseScheduledWorkflowYaml(
    '.github/workflows/bench.yml',
    `name: Bench
on:
  schedule:
    - cron: '30 20 * * *'
  workflow_dispatch:
    inputs:
      profile:
        type: choice
        options: [pi-bench, gaia-release, gaia-main]
        default: pi-bench
jobs:
  bench:
    name: Bench (\${{ inputs.profile }})
    if: github.event_name != 'schedule' && inputs.profile != 'gaia-release' && inputs.profile != 'gaia-main'
    runs-on: ubuntu-latest
  gaia-release:
    if: github.repository == 'openJiuwen-ai/DigitalMate' && inputs.profile == 'gaia-release'
    runs-on: ubuntu-latest
  gaia-main:
    name: Bench Nullius GAIA (main)
    if: github.repository == 'openJiuwen-ai/DigitalMate' && (inputs.profile == 'gaia-main' || github.event_name == 'schedule')
    runs-on: ubuntu-latest
`,
  );
  assert.ok(bench);
  assert.equal(bench.has_schedule_guard, false);
  assert.deepEqual(bench.event_branch_mismatch_jobs, [
    { job_id: 'bench', job_name: 'Bench (${{ inputs.profile }})', kind: 'dispatch_only' },
    { job_id: 'gaia-main', job_name: 'Bench Nullius GAIA (main)', kind: 'schedule_only' },
  ]);

  // 3. Equivalent empty-input workflow_dispatch (mirrors DigitalMate/nightly.yml): MUST NOT false-positive!
  const nightly = parseScheduledWorkflowYaml(
    '.github/workflows/nightly.yml',
    `name: Nightly
on:
  schedule:
    - cron: '0 18 * * *'
  workflow_dispatch:
    inputs:
      skip_st:
        type: boolean
        default: false
      skip_image:
        type: boolean
        default: false
      resource_receipt_run:
        type: string
        default: ''
concurrency:
  group: nightly-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  case-review:
    if: github.event_name == 'workflow_dispatch' && inputs.resource_receipt_run != ''
    runs-on: ubuntu-latest
  digitalmate-image:
    if: vars.ENABLE_DEVICE_ST == 'true' && (github.event_name != 'workflow_dispatch' || inputs.skip_image != true) && inputs.resource_receipt_run == ''
    runs-on: ubuntu-latest
  digitalmate-st:
    if: vars.ENABLE_DIGITALMATE_ST == 'true' && (github.event_name != 'workflow_dispatch' || inputs.skip_st != true) && inputs.resource_receipt_run == '' && !cancelled() && (needs.digitalmate-image.result == 'success' || needs.digitalmate-image.result == 'skipped')
    runs-on: ubuntu-latest
  report:
    if: always() && inputs.resource_receipt_run == ''
    runs-on: ubuntu-latest
`,
  );
  assert.ok(nightly);
  assert.deepEqual(nightly.event_branch_mismatch_jobs, []);
  assert.ok(!buildWorkflowRecommendations(nightly).some(r => r.code === 'event_branch_mismatch'));

  // 4. Standard dedup guard job with job-level if: github.event_name == 'schedule' (or step $GITHUB_EVENT_NAME) MUST NOT false-positive!
  const withGuardJobIf = parseScheduledWorkflowYaml(
    '.github/workflows/guarded.yml',
    `name: Guarded Nightly
on:
  schedule:
    - cron: '0 2 * * *'
  workflow_dispatch:
concurrency:
  group: guarded
  cancel-in-progress: false
jobs:
  guard:
    if: github.event_name == 'schedule'
    outputs:
      skip: \${{ steps.check.outputs.skip }}
    steps:
      - id: check
        run: gh run list -w guarded.yml -e workflow_dispatch -s success
  run:
    needs: guard
    if: always() && needs.guard.outputs.skip != 'true'
    runs-on: ubuntu-latest
`,
  );
  assert.ok(withGuardJobIf);
  assert.equal(withGuardJobIf.has_schedule_guard, true);
  assert.deepEqual(withGuardJobIf.event_branch_mismatch_jobs, []);

  const withEnvGuard = parseScheduledWorkflowYaml(
    '.github/workflows/env-guarded.yml',
    `name: Env Guarded Nightly
on:
  schedule:
    - cron: '0 16 * * *'
  workflow_dispatch:
concurrency:
  group: nightly-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  guard:
    outputs:
      run: \${{ steps.check.outputs.run }}
    steps:
      - id: check
        run: |
          if [[ "\${GITHUB_EVENT_NAME}" == "schedule" ]]; then
            echo "run=false" >> "\${GITHUB_OUTPUT}"
          fi
  gate:
    needs: guard
    if: needs.guard.outputs.run == 'true'
    runs-on: ubuntu-latest
`,
  );
  assert.ok(withEnvGuard);
  assert.equal(withEnvGuard.has_schedule_guard, true);
  assert.deepEqual(withEnvGuard.event_branch_mismatch_jobs, []);
  assert.deepEqual(buildWorkflowRecommendations(withEnvGuard), []);

  // 5. Equivalent default input aligning with schedule branch -> NO mismatch.
  const alignedDefault = parseScheduledWorkflowYaml(
    '.github/workflows/aligned.yml',
    `on:
  schedule:
    - cron: '0 4 * * *'
  workflow_dispatch:
    inputs:
      profile:
        type: choice
        default: gaia-main
jobs:
  gaia-main:
    if: inputs.profile == 'gaia-main' || github.event_name == 'schedule'
    runs-on: ubuntu-latest
  both-events:
    if: contains(fromJSON('["schedule", "workflow_dispatch"]'), github.event_name)
    runs-on: ubuntu-latest
`,
  );
  assert.ok(alignedDefault);
  assert.deepEqual(alignedDefault.event_branch_mismatch_jobs, []);

  // 6. github.event.schedule, contains(fromJSON(...)), boolean default=true divergence, and fail-closed parse fallback.
  const subtle = parseScheduledWorkflowYaml(
    '.github/workflows/subtle.yml',
    `on:
  schedule:
    - cron: '0 2 * * *'
    - cron: '0 14 * * *'
  workflow_dispatch:
    inputs:
      run_extra:
        type: boolean
        default: true
jobs:
  cron-split:
    if: github.event.schedule == '0 2 * * *'
    runs-on: ubuntu-latest
  extra-default-true:
    if: inputs.run_extra
    runs-on: ubuntu-latest
  contains-schedule-only:
    if: contains(fromJSON('["push", "schedule"]'), github.event_name)
    runs-on: ubuntu-latest
  unparseable-event-expr:
    if: github.event_name == 'schedule' ??? broken
    runs-on: ubuntu-latest
`,
  );
  assert.ok(subtle);
  assert.deepEqual(subtle.event_branch_mismatch_jobs, [
    { job_id: 'contains-schedule-only', job_name: 'contains-schedule-only', kind: 'schedule_only' },
    { job_id: 'cron-split', job_name: 'cron-split', kind: 'schedule_only' },
    { job_id: 'extra-default-true', job_name: 'extra-default-true', kind: 'dispatch_only' },
    { job_id: 'unparseable-event-expr', job_name: 'unparseable-event-expr', kind: 'event_divergent' },
  ]);
});
