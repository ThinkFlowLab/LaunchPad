import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');

test('event triggers UI renders triggers, guardrails, and run ledger with #/tasks/:id links', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/schedules.js', 'static/event-triggers.js'], (method, path) => {
    if (method === 'GET' && path === '/api/repositories/101/board/task-data-rules') {
      return [200, { rules: [{ id: 'btdr_1', name: 'GAIA AI', path_prefix: 'gaia-analysis' }] }];
    }
    return [200, {}];
  });
  const host = page.run(`(() => {
    const panel = element('div', '');
    $('project-page').replaceChildren(panel);
    renderEventTriggerEditor(panel, {
      project: '101',
      read: async (op) => {
        if (op === 'list_event_triggers') {
          return {
            revision: 'rev-1',
            triggers: [{
              id: 'et_1',
              name: 'GAIA-165 Daily Diagnosis',
              state: 'active',
              revision: 1,
              spec: {
                name: 'GAIA-165 Daily Diagnosis',
                event: 'workflow_run',
                filters: { workflow: 'bench.yml', branch: 'bench-nullius', conclusions: ['success', 'failure'] },
                guardrails: { exclude_bot_dispatched: true, cooldown_ms: 60000, max_runs_per_day: 10 },
                task: { instruction: 'Analyze GAIA', writes: ['workflow_dispatch', 'board_data'] },
              },
              latest_run: { status: 'created', reason: null, created_at: '2026-12-06T08:00:00Z' },
            }],
          };
        }
        return {
          revision: 'rev-1',
          runs: [
            { id: 'etr_1', event_type: 'workflow_run', status: 'created', task_id: 'task-12345678', reason: null, created_at: '2026-12-06T08:00:00Z' },
            { id: 'etr_2', event_type: 'workflow_run', status: 'skipped_bot_dispatched', task_id: null, reason: 'bot_dispatched', created_at: '2026-12-06T08:05:00Z' },
          ],
        };
      },
      command: async () => {},
      busy: () => false,
      invalidate: () => false,
      active: () => true,
    });
    return panel;
  })()`);
  await settle();
  await settle();
  const txt = textOf(host);
  assert.match(txt, /事件触发 AI 任务/);
  assert.match(txt, /GAIA-165 Daily Diagnosis/);
  assert.match(txt, /已防递归跳过/);
  assert.match(txt, /查看任务 task-123/);
});

test('event triggers UI renders webhook preflight warnings and live editor warning for unsubscribed workflow_job', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/schedules.js', 'static/event-triggers.js'], (method, path) => {
    if (method === 'GET' && path === '/api/repositories/101/board/task-data-rules') {
      return [200, { rules: [] }];
    }
    return [200, {}];
  });
  const host = page.run(`(() => {
    const panel = element('div', '');
    $('project-page').replaceChildren(panel);
    renderEventTriggerEditor(panel, {
      project: '101',
      read: async (op) => {
        if (op === 'list_event_triggers') {
          return {
            revision: 'rev-2',
            preflight: {
              account_type: 'github_app',
              workflow_run_webhook_ok: true,
              workflow_job_webhook_ok: false,
              warnings: [{
                code: 'workflow_job_webhook_missing',
                event: 'workflow_job',
                message: '当前 GitHub App 未订阅 workflow_job（Workflow job）Webhook 事件，workflow_job 事件触发器将无法收到 GitHub 回调。',
              }],
            },
            triggers: [{
              id: 'et_job_1',
              name: 'GAIA Nightly Job',
              state: 'active',
              revision: 1,
              spec: {
                name: 'GAIA Nightly Job',
                event: 'workflow_job',
                filters: { workflow: '.github/workflows/nightly.yml', job_name: 'Bench Nullius*' },
                guardrails: { exclude_bot_dispatched: true, cooldown_ms: 60000, max_runs_per_day: 10 },
                task: { instruction: 'Analyze GAIA job', writes: [] },
              },
            }],
          };
        }
        return { revision: 'rev-2', runs: [] };
      },
      command: async () => {},
      busy: () => false,
      invalidate: () => false,
      active: () => true,
    });
    return panel;
  })()`);
  await settle();
  await settle();
  assert.match(textOf(host), /Webhook 订阅提示/);
  assert.match(textOf(host), /未订阅 workflow_job/);

  // Open new trigger form and switch between workflow_run (ok) and workflow_job (missing).
  const formState = page.run(`(() => {
    const host = $('project-page');
    const find = (el, pred) => {
      if (pred(el)) return el;
      for (const c of el.children || []) { const r = find(c, pred); if (r) return r; }
      return null;
    };
    const newBtn = find(host, e => e.tagName === 'BUTTON' && e.textContent === '新建事件触发器');
    newBtn.click();
    const sel = find(find(host, e => e.tagName === 'FORM'), e => e.tagName === 'SELECT');
    const warn = find(host, e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-form-webhook-warning');
    const initialHidden = warn.hidden;
    sel.value = 'workflow_job';
    sel.onchange();
    const jobHidden = warn.hidden;
    const jobText = warn.textContent;
    sel.value = 'workflow_run';
    sel.onchange();
    const runHidden = warn.hidden;
    return { initialHidden, jobHidden, jobText, runHidden };
  })()`);
  assert.equal(formState.initialHidden, true);
  assert.equal(formState.jobHidden, false);
  assert.match(formState.jobText, /未订阅 workflow_job/);
  assert.equal(formState.runHidden, true);
});

test('event triggers UI supports pull_request target_mode, review write, and skipped_no_pr run status', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/schedules.js', 'static/event-triggers.js'], (method, path) => {
    if (method === 'GET' && path === '/api/repositories/101/board/task-data-rules') return [200, { rules: [] }];
    return [200, {}];
  });
  page.run(`(() => {
    const panel = element('div', '');
    $('project-page').replaceChildren(panel);
    savedCommand = null;
    renderEventTriggerEditor(panel, {
      project: '101',
      read: async (op) => {
        if (op === 'list_event_triggers') {
          return {
            revision: 'rev-3',
            triggers: [{
              id: 'et_pr_1',
              name: 'L1 -> PR Review',
              state: 'active',
              revision: 1,
              spec: {
                name: 'L1 -> PR Review',
                event: 'workflow_run',
                filters: { workflow: 'lint-l1.yml', conclusions: ['success'], trigger_events: ['pull_request'] },
                guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 20 },
                task: { instruction: 'Run review', target_mode: 'pull_request', writes: ['review'] },
              },
              latest_run: { status: 'skipped_no_pr', reason: 'no_associated_pr', created_at: '2026-12-21T08:00:00Z' },
            }],
          };
        }
        return {
          revision: 'rev-3',
          runs: [{ id: 'etr_nopr', event_type: 'workflow_run', status: 'skipped_no_pr', task_id: null, reason: 'no_associated_pr', created_at: '2026-12-21T08:00:00Z' }],
        };
      },
      command: async (op, args) => { savedCommand = { op, args }; },
      busy: () => false,
      invalidate: () => false,
      active: () => true,
    });
  })()`);
  await settle();
  await settle();
  const renderedText = textOf(page.run(`$('project-page')`));
  assert.match(renderedText, /目标: 关联 PR/);
  assert.match(renderedText, /未关联 PR 跳过/);

  const submitted = page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    const nodes = all(host);
    nodes.find(e => e.tagName === 'BUTTON' && e.textContent === '编辑').click();
    const formNodes = all(host);
    const form = formNodes.find(e => e.tagName === 'FORM');
    const modeSel = formNodes.find(e => e.tagName === 'SELECT' && e.getAttribute('aria-label') === '任务目标模式');
    const modeValue = modeSel.value;
    form.onsubmit({ preventDefault() {} });
    return { modeValue, savedCommand };
  })()`);
  assert.equal(submitted.modeValue, 'pull_request');
  const saved = JSON.parse(JSON.stringify(submitted.savedCommand));
  assert.equal(saved.op, 'event_trigger.save');
  assert.equal(saved.args.task.target_mode, 'pull_request');
  assert.equal(saved.args.task.target_branch, undefined);
  assert.deepEqual(saved.args.task.writes, ['review']);
});

test('event triggers UI supports filter_script editor, Schema viewer, 7-day four-state dry-run, and script skip statuses', async () => {
  let fetchedSchemaUrl = '';
  let previewArgs = null;
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/schedules.js', 'static/event-triggers.js'], (method, path) => {
    if (method === 'GET' && path === '/api/repositories/101/board/task-data-rules') return [200, { rules: [] }];
    if (method === 'GET' && path.startsWith('/api/events/schemas')) {
      fetchedSchemaUrl = path;
      return [200, {
        schema_version: '1.0',
        contract: { helpers: { 'helpers.includesAny(text, keywords)': '关键词匹配' } },
        events: [{
          event_type: 'workflow_run.completed',
          label: 'Actions 工作流完成',
          description: 'Workflow 完成事件',
          schema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            properties: { data: { properties: { conclusion: { type: ['string', 'null'], description: '运行结论' } } } },
          },
          example: { event_type: 'workflow_run.completed' },
        }],
      }];
    }
    return [200, {}];
  });
  page.run(`(() => {
    const panel = element('div', '');
    $('project-page').replaceChildren(panel);
    savedScriptCommand = null;
    lastPreviewArgs = null;
    renderEventTriggerEditor(panel, {
      project: '101',
      read: async (op, args) => {
        if (op === 'preview_event_trigger_script') {
          lastPreviewArgs = args;
          return {
            window_days: 7,
            scanned_events: 5,
            stage1_matched: 4,
            script_counts: { match: 1, ignore: 1, unknown: 1, error: 1 },
            script_dependencies: [],
            estimated_triggers: 3,
            samples: [
              { event_type: 'workflow_run.completed', decision: 'error', reason: 'boom', line: 4, tags: ['ci'] },
            ],
          };
        }
        if (op === 'list_event_triggers') {
          return {
            revision: 'rev-4',
            triggers: [{
              id: 'et_scr_1',
              name: 'Scripted Trigger',
              state: 'active',
              revision: 2,
              spec: {
                name: 'Scripted Trigger',
                event: 'workflow_run',
                filters: { workflow: 'bench.yml' },
                filter_script: 'function filter(e) { return { decision: "match", reason: "ok" }; }',
                max_script_error_escalations_per_day: 4,
                guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 20 },
                task: { instruction: 'Analyze CI', writes: [] },
              },
              latest_run: { status: 'skipped_script', script_decision: 'ignore', reason: 'noise', created_at: '2026-12-22T08:00:00Z' },
            }],
          };
        }
        return {
          revision: 'rev-4',
          runs: [
            { id: 'r1', event_type: 'workflow_run', status: 'skipped_script', script_decision: 'ignore', reason: 'noise', created_at: '2026-12-22T08:00:00Z' },
            { id: 'r2', event_type: 'workflow_run', status: 'skipped_script_error_folded', script_decision: 'error', script_error_line: 6, reason: 'boom', created_at: '2026-12-22T08:01:00Z' },
            { id: 'r3', event_type: 'workflow_run', status: 'skipped_script_error_circuit_open', script_decision: 'error', script_error_line: 9, reason: 'boom2', created_at: '2026-12-22T08:02:00Z' },
          ],
        };
      },
      command: async (op, args) => { savedScriptCommand = { op, args }; },
      busy: () => false,
      invalidate: () => false,
      active: () => true,
    });
  })()`);
  await settle();
  await settle();
  const rendered = textOf(page.run(`$('project-page')`));
  assert.match(rendered, /筛选脚本/);
  assert.match(rendered, /脚本已忽略/);
  assert.match(rendered, /脚本同错已折叠跳过/);
  assert.match(rendered, /脚本报错超限已熔断跳过/);
  assert.match(rendered, /第 6 行/);

  // Open edit form, expand Schema viewer, insert template, run 7-day dry-run, and submit!
  page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    all(host).find(e => e.tagName === 'BUTTON' && e.textContent === '编辑').click();
    const nodes = all(host);
    const tplBtn = nodes.find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-insert-template-btn');
    tplBtn.click();
    const schemaFold = nodes.find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-schema-viewer');
    schemaFold.open = true;
    for (const fn of schemaFold.listeners?.toggle || []) fn({ type: 'toggle' });
    const dryBtn = nodes.find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-dry-run-btn');
    dryBtn.onclick();
  })()`);
  await settle();
  await settle();
  assert.match(fetchedSchemaUrl, /surface=project_trigger/);
  assert.match(fetchedSchemaUrl, /workflow_run\.completed/);
  const afterTxt = textOf(page.run(`$('project-page')`));
  assert.match(afterTxt, /event\.data\.conclusion/);
  assert.match(afterTxt, /helpers\.includesAny/);
  assert.match(afterTxt, /第 4 行/);
  previewArgs = JSON.parse(JSON.stringify(page.run('lastPreviewArgs')));
  assert.equal(previewArgs.event, 'workflow_run');
  assert.match(previewArgs.filter_script, /function filter\(event, helpers\)/);

  const submitted = JSON.parse(JSON.stringify(page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    const form = all(host).find(e => e.tagName === 'FORM');
    form.onsubmit({ preventDefault() {} });
    return savedScriptCommand;
  })()`)));
  assert.equal(submitted.op, 'event_trigger.save');
  assert.match(submitted.args.filter_script, /function filter\(event, helpers\)/);
  assert.equal(submitted.args.max_script_error_escalations_per_day, 4);
});
