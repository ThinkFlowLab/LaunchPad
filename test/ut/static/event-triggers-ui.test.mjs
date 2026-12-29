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
        if (op === 'list_automation_rules' || op === 'list_event_triggers') {
          return {
            revision: 'rev-1',
            rules: [{
              id: 'et_1',
              name: 'GAIA-165 Daily Diagnosis',
              state: 'active',
              revision: 1,
              priority: 100,
              rule_origin: 'custom',
              action_mode: 'task',
              spec: {
                name: 'GAIA-165 Daily Diagnosis',
                event: 'workflow_run',
                action_mode: 'task',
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
  assert.match(txt, /共 1 条统一规则/);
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
        if (op === 'list_automation_rules' || op === 'list_event_triggers') {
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
            rules: [{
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
    const newBtn = find(host, e => e.tagName === 'BUTTON' && e.getAttribute && e.getAttribute('data-testid') === 'automation-new-rule-btn');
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
        if (op === 'list_automation_rules' || op === 'list_event_triggers') {
          return {
            revision: 'rev-3',
            actor_write_tier: 'merge',
            project_capability_ceiling: 'merge',
            rules: [{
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
  assert.match(renderedText, /目标：关联 PR/);
  assert.match(renderedText, /未关联 PR 跳过/);

  const submitted = page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    const nodes = all(host);
    nodes.find(e => e.tagName === 'BUTTON' && e.textContent === '编辑').click();
    const formNodes = all(host);
    const form = formNodes.find(e => e.tagName === 'FORM');
    const modeSel = formNodes.find(e => e.dataset?.ladder === 'trigger_target_mode');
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
        if (op === 'list_automation_rules' || op === 'list_event_triggers') {
          return {
            revision: 'rev-4',
            actor_write_tier: 'merge',
            project_capability_ceiling: 'merge',
            rules: [{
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

test('event triggers UI supports status/check_run, action_mode script, explicit permission display, SDK viewer, and one-click script rollback', async () => {
  const { describeAutomationScriptSdk } = await import('../../../dist/events/action-script-sdk.js');
  const realSdkDoc = describeAutomationScriptSdk({ include_templates: true });
  let fetchedSdkUrl = '';
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/schedules.js', 'static/event-triggers.js'], (method, path) => {
    if (method === 'GET' && path === '/api/repositories/101/board/task-data-rules') return [200, { rules: [] }];
    if (method === 'GET' && path.startsWith('/api/events/automation-script-sdk')) {
      fetchedSdkUrl = path;
      return [200, realSdkDoc];
    }
    return [200, {}];
  });
  page.run(`(() => {
    const panel = element('div', '');
    $('project-page').replaceChildren(panel);
    confirmDialog = async () => true;
    lastCommand = null;
    renderEventTriggerEditor(panel, {
      project: '101',
      read: async (op, args) => {
        if (op === 'list_automation_rules' || op === 'list_event_triggers') {
          return {
            revision: 'rev-5',
            actor_write_tier: 'merge',
            project_capability_ceiling: 'merge',
            preflight: {
              account_type: 'github_app',
              workflow_run_webhook_ok: true,
              workflow_job_webhook_ok: true,
              status_webhook_ok: false,
              check_run_webhook_ok: true,
              warnings: [{ code: 'status_webhook_missing', event: 'status', message: '当前 GitHub App 未订阅 status Webhook 事件。' }],
            },
            rules: [{
              id: 'et_auto_merge',
              name: 'Gate Merge Script',
              state: 'active',
              revision: 3,
              script_revision: 2,
              permission_display: {
                github_write_tier: 'merge',
                github_write_tier_title: '自动合并',
                effective_github_write_tier: 'merge',
                effective_github_write_tier_title: '自动合并',
                capabilities: [],
                capability_titles: [],
                constraints: ['项目权限上限：自动合并 (merge)'],
                summary_zh: 'GitHub 写档位：自动合并 (merge)；专项能力：无；约束：项目权限上限：自动合并 (merge)',
              },
              spec: {
                name: 'Gate Merge Script',
                event: 'status',
                action_mode: 'script',
                filters: { context: 'Gate / Merge', states: ['success'] },
                permissions: { github_write_tier: 'merge', capabilities: [] },
                guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 50 },
                script: {
                  code: 'async function run(event, ctx) { return { outcome: "done", summary: "ok" }; }',
                  self_heal_mode: 'auto_apply',
                  max_auto_heals_per_day: 3,
                  fallback_role: 'dev',
                },
              },
              latest_run: { status: 'script_done', reason: 'merged PR #7', created_at: '2026-12-26T08:00:00Z' },
            }],
          };
        }
        if (op === 'list_event_trigger_script_revisions') {
          return {
            revisions: [
              { id: 'asr_2', script_revision: 2, status: 'applied', source_kind: 'auto_heal', summary: 'Fix null PR guard', created_at: '2026-12-26T07:00:00Z', script_code: 'async function run() { return { outcome: "done", summary: "v2" }; }' },
              { id: 'asr_1', script_revision: 1, status: 'applied', source_kind: 'manual', summary: 'Initial script', created_at: '2026-12-25T07:00:00Z', script_code: 'async function run() { return { outcome: "done", summary: "v1" }; }' },
            ],
          };
        }
        if (op === 'preview_event_trigger_script') {
          return {
            action_mode: 'script',
            window_days: 7,
            scanned_events: 1,
            structured_matched: 1,
            script_evaluated: 1,
            action_script_counts: { done: 1, skip: 0, escalate: 0, error: 0 },
            samples: [{
              event_type: 'status',
              dedup_key: 'status:1',
              title: 'Gate / Merge success',
              script_outcome: 'done',
              script_summary: 'merged PR #7',
              planned_writes: [{ kind: 'github.write', method: 'PUT', path: '/pulls/7/merge', key: 'merge:7:abc', allowed: true }],
            }],
          };
        }
        return {
          revision: 'rev-5',
          runs: [
            { id: 'r_done', event_type: 'status', status: 'script_done', reason: 'merged PR #7', created_at: '2026-12-26T08:00:00Z' },
            { id: 'r_fb', event_type: 'status', status: 'script_failed_fallback', task_id: 'task-fb-99', reason: 'TypeError', script_error_line: 3, created_at: '2026-12-26T07:50:00Z' },
          ],
        };
      },
      command: async (op, args) => { lastCommand = { op, args }; },
      busy: () => false,
      invalidate: () => false,
      active: () => true,
    });
  })()`);
  await settle();
  await settle();

  const initialTxt = textOf(page.run(`$('project-page')`));
  assert.match(initialTxt, /未订阅 status Webhook/);
  assert.match(initialTxt, /自动合并 \(merge\)/);
  assert.match(initialTxt, /确定性脚本/);
  assert.match(initialTxt, /脚本已完成/);
  assert.match(initialTxt, /脚本失败兜底任务/);

  // Open script revisions drawer and click one-click rollback to v1!
  page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    all(host).find(e => e.tagName === 'BUTTON' && e.textContent === '脚本版本').click();
  })()`);
  await settle();
  await settle();
  const revTxt = textOf(page.run(`$('project-page')`));
  assert.match(revTxt, /v2/);
  assert.match(revTxt, /Fix null PR guard/);

  page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    all(host).find(e => e.getAttribute && e.getAttribute('data-testid') === 'rollback-script-v1').click();
  })()`);
  await settle();
  await settle();
  const rollbackCmd = JSON.parse(JSON.stringify(page.run('lastCommand')));
  assert.equal(rollbackCmd.op, 'event_trigger.rollback_script');
  assert.equal(rollbackCmd.args.id, 'et_auto_merge');
  assert.equal(rollbackCmd.args.target_script_revision, 1);

  // Open edit form, expand SDK viewer, check explicit permission preview banner, and dry-run action script!
  page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    all(host).find(e => e.tagName === 'BUTTON' && e.textContent === '编辑').click();
    const nodes = all(host);
    const sdkFold = nodes.find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-sdk-viewer');
    sdkFold.open = true;
    for (const fn of sdkFold.listeners?.toggle || []) fn({ type: 'toggle' });
    const dryBtn = nodes.find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-action-dry-run-btn');
    dryBtn.onclick();
  })()`);
  await settle();
  await settle();
  assert.match(fetchedSdkUrl, /^\/api\/events\/automation-script-sdk/);
  // Inspect structured SDK items directly (excluding collapsed raw JSON <pre>) to prove real describeAutomationScriptSdk() fields render!
  const structuredSdkText = page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    const sdkFold = all(host).find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-sdk-viewer');
    const items = all(sdkFold).filter(e => String(e.className || '').includes('ar-sdk-item'));
    const txt = (n) => [n.textContent, ...(n.children || []).flatMap(txt)].join(' ');
    return items.map(txt).join('\\n');
  })()`);
  assert.match(structuredSdkText, /脚本入口签名/);
  assert.match(structuredSdkText, /async function run\(event, ctx\)/);
  assert.match(structuredSdkText, /await ctx\.github\.read\(method, path\)/);
  assert.match(structuredSdkText, /await ctx\.github\.graphql\(query, variables\?\)/);
  assert.match(structuredSdkText, /await ctx\.github\.write/);
  assert.match(structuredSdkText, /await ctx\.workflow\.dispatch/);
  assert.match(structuredSdkText, /await ctx\.board\.write/);
  assert.match(structuredSdkText, /返回值三态（outcome）/);
  assert.match(structuredSdkText, /done —/);
  assert.match(structuredSdkText, /escalate —/);
  assert.match(structuredSdkText, /fetch/);
  const formTxt = textOf(page.run(`$('project-page')`));
  assert.match(formTxt, /PUT \/pulls\/7\/merge/);
  assert.match(formTxt, /完整权限清单/);

  // Clicking "插入脚本模板" on a status rule populates the single-source server pr_gate_auto_merge template (Fork-PR-safe GraphQL + /search/issues).
  page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    all(host).find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-insert-action-template-btn').click();
  })()`);
  await settle();
  await settle();
  const insertedCode = page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    const ta = all(host).find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-action-script-input');
    return ta ? ta.value : '';
  })()`);
  const expectedTpl = realSdkDoc.templates.find(t => t.id === 'pr_gate_auto_merge').code;
  assert.equal(insertedCode, expectedTpl, 'console status template button must reuse single-source server pr_gate_auto_merge template');
  assert.match(insertedCode, /ctx\.github\.graphql/);
  assert.match(insertedCode, /\/search\/issues\?q=/);
});

test('event triggers async template insertion ignores stale SDK responses after event switch or user edits', async () => {
  const { describeAutomationScriptSdk } = await import('../../../dist/events/action-script-sdk.js');
  const realSdkDoc = describeAutomationScriptSdk({ include_templates: true });

  // Helper to mount a fresh script editor with a deferred /api/events/automation-script-sdk fetch.
  async function mountWithDeferredSdk() {
    let resolveSdk;
    const sdkPromise = new Promise(resolve => { resolveSdk = resolve; });
    const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/schedules.js', 'static/event-triggers.js'], (method, path) => {
      if (method === 'GET' && path === '/api/repositories/101/board/task-data-rules') return [200, { rules: [] }];
      if (method === 'GET' && path === '/api/events/automation-script-sdk') {
        return sdkPromise.then(() => [200, realSdkDoc]);
      }
      return [200, {}];
    });
    page.run(`(() => {
      const panel = element('div', '');
      $('project-page').replaceChildren(panel);
      renderEventTriggerEditor(panel, {
        project: '101',
        read: async (op) => {
          if (op === 'list_automation_rules' || op === 'list_event_triggers') {
            return {
              revision: 'rev-race-1',
              actor_write_tier: 'merge',
              project_capability_ceiling: 'merge',
              rules: [{
                id: 'et_race_1',
                name: 'Race Test Rule',
                state: 'active',
                revision: 1,
                action_mode: 'script',
                spec: {
                  name: 'Race Test Rule',
                  event: 'status',
                  action_mode: 'script',
                  permissions: { github_write_tier: 'merge', capabilities: [] },
                  script: { code: '// initial', self_heal_mode: 'disabled' },
                },
              }],
            };
          }
          return { revision: 'rev-race-1', runs: [] };
        },
        command: async () => {},
        busy: () => false,
        invalidate: () => false,
        active: () => true,
      });
    })()`);
    await settle();
    await settle();
    page.run(`(() => {
      const host = $('project-page');
      const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
      all(host).find(e => e.tagName === 'BUTTON' && e.textContent === '编辑').click();
    })()`);
    await settle();
    return { page, resolveSdk };
  }

  // Case 1: User clicks "插入脚本模板" on `status`, then switches event selector to `workflow_run` before SDK resolves.
  const c1 = await mountWithDeferredSdk();
  c1.page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    const nodes = all(host);
    nodes.find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-insert-action-template-btn').click();
    const evSel = nodes.find(e => e.tagName === 'SELECT' && e.value === 'status');
    evSel.value = 'workflow_run';
  })()`);
  c1.resolveSdk();
  await settle();
  await settle();
  const c1Val = c1.page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    return all(host).find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-action-script-input').value;
  })()`);
  assert.equal(c1Val, '// initial', 'stale status template response must not overwrite editor after switching event type');

  // Case 2: User clicks "插入脚本模板" on `status`, then manually edits the script before SDK resolves.
  const c2 = await mountWithDeferredSdk();
  c2.page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    const nodes = all(host);
    nodes.find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-insert-action-template-btn').click();
    const ta = nodes.find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-action-script-input');
    ta.value = '// user typed while loading';
  })()`);
  c2.resolveSdk();
  await settle();
  await settle();
  const c2Val = c2.page.run(`(() => {
    const host = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    return all(host).find(e => e.getAttribute && e.getAttribute('data-testid') === 'event-trigger-action-script-input').value;
  })()`);
  assert.equal(c2Val, '// user typed while loading', 'stale SDK template response must not overwrite manual edits');
});

test('automationSection renders offline suggestions with double-cap blocking, discuss handoff with suggestionId, anti-duplicate state, and permission boundaries', async () => {
  const mgmtCommands = [];
  let openedRequest = null;
  const page = loadConsole(
    ['static/i18n.js', 'static/app.js', 'static/views.js', 'static/project.js', 'static/manager.js', 'static/schedules.js', 'static/actions-schedule-guard.js', 'static/event-triggers.js'],
    (method, path, body) => {
      if (method === 'GET' && path === '/api/repositories/101/board/task-data-rules') return [200, { rules: [] }];
      if (method === 'GET' && path === '/api/repositories/101/manager') {
        return [200, {
          manager: {
            prompt: { content: 'Fallback AI dispatch policy', revision: 4 },
            mention_names: ['bot'],
            events: {
              'issue.opened': true, 'issue.updated': true, 'issue.mention': true, 'issue.development_label': true, 'review.published.issue': true,
              'pull_request.opened': true, 'pull_request.synchronize': true, 'pull_request.updated': true, 'pull_request.mention': true,
              'pull_request.checks_failed': true, 'review.published.pr': true, 'actions.run_failed': true,
              'issue.labels': [], 'pull_request.labels': [],
            },
            standing_rules: { source: 'builtin', revision: 4, rules: [] },
          },
        }];
      }
      if (method === 'POST' && path === '/api/management/query') {
        const op = body.operation;
        if (op === 'list_rule_suggestions') {
          return [200, {
            revision: 'rev-sug-1',
            can_write_config: true,
            can_manage_schedules: false,
            actor_write_tier: 'comment',
            project_capability_ceiling: 'issue',
            suggestions: [
              {
                id: 'ars_blocked',
                status: 'pending',
                event_type: 'actions.run_failed',
                pattern: { workflow: 'ci.yml' },
                decision_kind: 'create',
                suggested_role: 'dev',
                suggested_permissions: { github_write_tier: 'issue', capabilities: ['actions_rerun'] },
                permission_display: { github_write_tier: 'issue', effective_github_write_tier: 'issue', capabilities: ['actions_rerun'], summary_zh: 'GitHub 写档位：可提 Issue (issue)；专项能力：重跑失败 Actions' },
                double_cap: {
                  allowed: false,
                  requested_tier: 'issue',
                  required_tier: 'issue',
                  project_ceiling: 'issue',
                  actor_tier: 'comment',
                  exceeds_project_ceiling: false,
                  exceeds_actor_tier: true,
                  reason_zh: '建议写档位「可提 Issue (issue)」超过当前操作人自身 GitHub 写档位「可评论 (comment)」，禁止采纳。',
                },
                candidate_rule: { name: '重跑失败 CI', event: 'actions.run_failed', action_mode: 'task', filters: { workflow: 'ci.yml' }, reason: '自动重跑' },
                window_days: 14, total_matches: 15, consistent_matches: 15, consistency_ratio: 1,
                estimated_ai_calls_saved: 15, estimated_monthly_ai_calls_saved: 32,
                sample_events: [{ event_id: 'ev_1', event_type: 'actions.run_failed', object_type: 'issue', object_number: 12, summary: 'CI fail', url: 'https://github.com/org/repo/issues/12' }],
              },
              {
                id: 'ars_ok',
                status: 'pending',
                event_type: 'issue.labeled',
                pattern: { labels_any: ['wontfix'] },
                decision_kind: 'ignore',
                suggested_role: null,
                suggested_permissions: { github_write_tier: 'none', capabilities: [] },
                permission_display: { github_write_tier: 'none', effective_github_write_tier: 'none', capabilities: [], summary_zh: '静默忽略（无写入权限）' },
                double_cap: {
                  allowed: true,
                  requested_tier: 'none',
                  required_tier: 'none',
                  project_ceiling: 'issue',
                  actor_tier: 'comment',
                  exceeds_project_ceiling: false,
                  exceeds_actor_tier: false,
                  reason_zh: null,
                },
                candidate_rule: { name: '忽略 wontfix', event: 'issue.labeled', action_mode: 'ignore', filters: { labels_any: ['wontfix'] }, reason: '100% 忽略' },
                window_days: 14, total_matches: 12, consistent_matches: 12, consistency_ratio: 1,
                estimated_ai_calls_saved: 12, estimated_monthly_ai_calls_saved: 25,
                sample_events: [{ event_id: 'ev_2', event_type: 'issue.labeled', object_type: 'issue', object_number: 20, summary: 'wontfix', url: 'https://github.com/org/repo/issues/20' }],
              },
              {
                id: 'ars_adopted',
                status: 'adopted',
                adopted_rule_id: 'rule_promoted_1',
                adopted_at: '2026-12-26T00:00:00Z',
                event_type: 'issue.labeled',
                pattern: { labels_any: ['duplicate'] },
                decision_kind: 'ignore',
                suggested_permissions: { github_write_tier: 'none', capabilities: [] },
                candidate_rule: { name: '忽略 duplicate', event: 'issue.labeled', action_mode: 'ignore', filters: { labels_any: ['duplicate'] } },
                window_days: 14, total_matches: 11, consistent_matches: 11, consistency_ratio: 1,
                estimated_ai_calls_saved: 11, estimated_monthly_ai_calls_saved: 23,
                sample_events: [],
              },
            ],
          }];
        }
        if (op === 'list_automation_rules') {
          return [200, { revision: 'rev-sug-1', can_write_config: true, can_manage_schedules: false, actor_write_tier: 'comment', project_capability_ceiling: 'issue', rules: [] }];
        }
        if (op === 'list_automation_runs') return [200, { revision: 'rev-sug-1', runs: [] }];
        if (op === 'get_actions_schedule_guard') {
          return [200, { revision: 'rev-sug-1', settings: { enabled: true, grace_minutes: 15, cancel_late_duplicate: true }, preflight: { project_enabled: true, guard_enabled: true, ready_for_dispatch: true, blockers: [], warnings: [] }, scan: {}, summary: {}, workflows: [], dispatches: [], cancels: [] }];
        }
      }
      if (method === 'POST' && path === '/api/management/commands') {
        mgmtCommands.push(body);
        return [201, { id: 'cmd_1', state: 'succeeded', result: { permission_display: { summary_zh: '静默忽略（无写入权限）' } } }];
      }
      return [200, {}];
    },
  );
  page.run(`
    me = { id: 'u1', role: 'project_admin' };
    confirmDialog = async () => true;
    openManagementRequest = async (pid, prompt, opts) => { globalThis.__openedMgmt = { pid, prompt, opts }; };
    current = {
      id: '101',
      section: 'automation',
      canConfigure: true,
      canManageSchedules: false,
      actorWriteTier: 'comment',
      repository: { id: '101', full_name: 'org/repo' },
      policy: { enabled: true, capability_ceiling: 'issue', actions_failures_enabled: 0 },
    };
    renderToken = 1;
    const nodes = automationSection();
    $('project-page').replaceChildren(...nodes);
  `);
  await settle();
  await settle();
  await settle();

  const summary = page.run(`(() => {
    const root = $('project-page');
    const all = (el, out = []) => { out.push(el); for (const c of el.children || []) all(c, out); return out; };
    const nodes = all(root);
    const banner = nodes.find(e => e.getAttribute?.('data-testid') === 'automation-permission-banner');
    const cards = nodes.filter(e => e.getAttribute?.('data-testid') === 'rule-suggestion-card');
    const blockedCard = cards.find(c => c.dataset?.suggestionId === 'ars_blocked');
    const okCard = cards.find(c => c.dataset?.suggestionId === 'ars_ok');
    const adoptedCard = cards.find(c => c.dataset?.suggestionId === 'ars_adopted');
    const blockedAdopt = all(blockedCard).find(e => e.getAttribute?.('data-testid') === 'suggestion-adopt-btn');
    const blockedReason = all(blockedCard).find(e => e.getAttribute?.('data-testid') === 'suggestion-cap-reason');
    const okAdopt = all(okCard).find(e => e.getAttribute?.('data-testid') === 'suggestion-adopt-btn');
    const okDiscuss = all(okCard).find(e => e.getAttribute?.('data-testid') === 'suggestion-discuss-btn');
    const adoptedBtn = all(adoptedCard).find(e => e.getAttribute?.('data-testid') === 'suggestion-already-adopted-btn');
    okDiscuss.click();
    return {
      bannerText: banner?.textContent || '',
      blockedDisabled: blockedAdopt?.disabled,
      blockedReason: blockedReason?.textContent || '',
      okDisabled: okAdopt?.disabled,
      adoptedDisabled: adoptedBtn?.disabled,
      opened: globalThis.__openedMgmt || null,
    };
  })()`);

  assert.match(summary.bannerText, /缺少计划管理权限（schedules\.manage）/);
  assert.equal(summary.blockedDisabled, true, 'suggestion exceeding actor write tier must disable adopt');
  assert.match(summary.blockedReason, /超过当前操作人自身 GitHub 写档位/);
  assert.equal(summary.okDisabled, false, 'suggestion within double cap must allow adopt');
  assert.equal(summary.adoptedDisabled, true, 'already adopted suggestion must stay disabled to prevent duplicate adoption');
  assert.equal(summary.opened.pid, '101');
  assert.equal(summary.opened.opts.suggestionId, 'ars_ok');
  assert.equal(summary.opened.opts.topicKey, 'rule-suggestion:ars_ok');
  assert.match(summary.opened.prompt, /suggestion_id: ars_ok/);
});

test('managementReceiptBody displays structured GithubPermissionGrant and script self-heal notifications', async () => {
  const { formatPermissionGrantDisplay } = await import('../../../dist/projects/permission-grant.js');
  const realPermDisplay = formatPermissionGrantDisplay(
    { github_write_tier: 'comment', capabilities: ['workflow_dispatch'] },
    { ceiling: 'issue', allowedWorkflows: ['nightly.yml'] },
  );
  const page = loadConsole(['static/i18n.js', 'static/app.js', 'static/views.js', 'static/management.js'], () => [200, {}]);
  const res = page.run(`((realPerm) => {
    me = { id: 'u1', username: 'alice' };
    repositories = [{ id: '101', full_name: 'org/repo' }];
    const nodes = managementReceiptBody({
      id: 'cmd_heal_1',
      project_id: '101',
      principal_id: 'u1',
      channel: 'console',
      operation: 'event_trigger.rollback_script',
      state: 'succeeded',
      target: { project_id: '101' },
      arguments: { id: 'et_1', target_script_revision: 1 },
      idempotency_key: 'idem_1',
      created_at: '2026-12-26T00:00:00Z',
      updated_at: '2026-12-26T00:00:01Z',
      result: {
        permission_display: realPerm,
        self_heal_notification: {
          rule_id: 'et_1',
          rule_name: '门禁自动评论',
          previous_script_revision: 2,
          script_revision: 3,
          permissions_unchanged: true,
          summary: '回滚至 v1',
          summary_zh: '确定性脚本「门禁自动评论」已一键回滚生效（v2 → v3），规则权限未放宽。',
          console_path: '#/projects/101/automation',
          console_url: null,
        },
      },
    });
    const host = element('div', '');
    host.append(...nodes);
    const all = (n, out = []) => { out.push(n); for (const c of n.children || []) all(c, out); return out; };
    const out = (n) => [n.textContent, ...(n.children || []).flatMap(out)].join(' ');
    const links = all(host).filter(n => n.tagName === 'A').map(a => ({ href: a.href, text: a.textContent }));
    return { text: out(host), links };
  })(${JSON.stringify(realPermDisplay)})`);
  assert.match(res.text, /显式权限清单（GithubPermissionGrant）/);
  assert.match(res.text, /可评论 \(comment\)/);
  assert.match(res.text, /受控触发指定 Workflow（workflow_dispatch）/);
  assert.match(res.text, /脚本自愈与版本变更通知/);
  assert.match(res.text, /v2 → v3/);
  assert.match(res.text, /规则权限未放宽/);
  assert.ok(
    res.links.some(l => l.href === '#/projects/101/automation' && /打开自动化规则页查看版本 Diff/.test(l.text)),
    `expected clickable console_path link in receipt, got: ${JSON.stringify(res.links)}`,
  );
});
