import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
const findAll = (node, predicate, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findAll(child, predicate, out);
  return out;
};

test('channel schedules UI renders one-shot schedules, completed state, error copy, and editing reactivation', async () => {
  const requests = [];
  const runAtActive = Date.UTC(2026, 11, 16, 6, 30, 0); // 2026-12-16 14:30:00 Asia/Shanghai
  const runAtDone = Date.UTC(2026, 11, 15, 2, 15, 30);  // 2026-12-15 10:15:30 Asia/Shanghai
  const schedules = [
    {
      id: 'sched-active', chat_id: 'chat-1', kind: 'group', name: '发版后复查', prompt: '检查发版是否稳定',
      timezone: 'Asia/Shanghai', cron: null, interval_minutes: null, run_at: runAtActive, state: 'active',
      reason: null, revision: 1, next_at: runAtActive, future: [runAtActive], runs: [], can_manage: true,
    },
    {
      id: 'sched-done', chat_id: 'chat-1', kind: 'group', name: '过点检查', prompt: '检查构建状态',
      timezone: 'Asia/Shanghai', cron: null, interval_minutes: null, run_at: runAtDone, state: 'completed',
      reason: 'channel_schedule_missed', revision: 2, next_at: null, future: [],
      runs: [{ id: 'run-1', trigger: 'timer', scheduled_at: runAtDone, state: 'skipped', error: 'channel_schedule_missed', created_at: runAtDone + 1200_000, updated_at: runAtDone + 1200_000 }],
      can_manage: true,
    },
  ];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/channels.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/channels/chats/chat-1/schedules') return [200, { can_manage: true, schedules }];
    if (method === 'POST' && path === '/api/channels/schedules/preview') return [200, { future: [runAtActive] }];
    if (method === 'PATCH' && path === '/api/channels/schedules/sched-done') return [200, { schedule: schedules[1] }];
    return [200, {}];
  });

  // Error copy and timezone-preserving datetime-local formatter.
  assert.equal(page.run("scheduleError('channel_schedule_run_at_past')"), '一次性触发时间必须晚于当前时间，请设置未来的触发时间。');
  assert.equal(page.run("scheduleError('channel_schedule_run_at_invalid')"), '一次性触发时间无效，请填写具体的日期与时间（或标准 ISO 8601 时间）。');
  assert.equal(page.run("scheduleError('channel_schedule_completed')"), '一次性定时任务已完成，请编辑设置新的未来触发时间或切换为循环节奏后再启用。');
  assert.equal(page.run("scheduleError('channel_schedule_run_inactive')"), '本次定时运行已结束或已停止');
  assert.equal(page.run("scheduleError('channel_stopped')"), '服务正在停止，本次运行已中止');
  assert.equal(page.run(`scheduleRunAtInput(${runAtActive}, 'Asia/Shanghai')`), '2026-12-16T14:30');
  assert.equal(page.run(`scheduleRunAtInput(${runAtDone}, 'Asia/Shanghai')`), '2026-12-15T10:15:30');

  const box = await page.run("channelSchedules('chat-1')");
  const articles = findAll(box, n => n.tagName === 'ARTICLE');
  assert.equal(articles.length, 2);

  const activeText = textOf(articles[0]);
  assert.match(activeText, /生效中 · 发版后复查/);
  assert.match(activeText, /一次性 2026-12-16 14:30:00（Asia\/Shanghai）/);
  assert.match(activeText, /接下来：2026-12-16 14:30:00/);
  assert.ok(findAll(articles[0], n => n.tagName === 'BUTTON' && n.textContent === '暂停').length === 1);

  const doneText = textOf(articles[1]);
  assert.match(doneText, /已完成 · 过点检查/);
  assert.match(doneText, /结束原因：服务未运行时错过了触发时间/);
  assert.match(doneText, /一次性任务已结束，不会再次自动触发/);
  // Completed schedules omit Pause/Resume and keep Edit to reactivate with a new time or recurrence.
  assert.equal(findAll(articles[1], n => n.tagName === 'BUTTON' && ['暂停', '恢复'].includes(n.textContent)).length, 0);

  // Clicking Edit on a completed one-shot timer selects 'once', fills run_at in its timezone, and checks 'enabled'.
  const editButton = findAll(articles[1], n => n.tagName === 'BUTTON' && n.textContent === '编辑')[0];
  editButton.click();
  const form = findAll(box, n => n.tagName === 'FORM')[0];
  const kind = findAll(form, n => n.dataset?.ladder === 'schedule_kind_chat-1')[0];
  const runAtInput = findAll(form, n => n.tagName === 'INPUT' && n.type === 'datetime-local')[0];
  const enabledInput = findAll(form, n => n.tagName === 'INPUT' && n.type === 'checkbox')[0];
  assert.equal(kind.value, 'once');
  assert.equal(runAtInput.value, '2026-12-15T10:15:30');
  assert.equal(runAtInput.step, '1');
  assert.equal(enabledInput.checked, true);

  // Update run_at to a future wall-clock time, preview, and submit PATCH.
  runAtInput.value = '2026-12-16T14:30';
  const previewButton = findAll(form, n => n.tagName === 'BUTTON' && n.textContent === '预览触发时间')[0];
  previewButton.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const previewReq = requests.find(r => r.path === '/api/channels/schedules/preview');
  assert.deepEqual(previewReq.body, { timezone: 'Asia/Shanghai', run_at: '2026-12-16T14:30' });

  await form.listeners.submit[0]({ preventDefault() {} });
  const patchReq = requests.find(r => r.method === 'PATCH' && r.path === '/api/channels/schedules/sched-done');
  assert.deepEqual(patchReq.body, {
    name: '过点检查', prompt: '检查构建状态', timezone: 'Asia/Shanghai',
    run_at: '2026-12-16T14:30', enabled: true, expected_revision: 2,
  });
});
