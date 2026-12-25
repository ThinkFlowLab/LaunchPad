import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const stored = {
  address: '小林', background: '后端', language: 'zh-CN', timezone: 'Europe/London', reporting: { detail: 'concise' },
  focus: { topics: ['发布流程'], repository_ids: ['101'] }, quiet_hours: [{ start: '22:00', end: '08:00', days: [1, 2] }],
};
const defaults = { language: 'zh-CN', timezone: 'Asia/Shanghai', reporting: { detail: 'standard' } };

/** Opens the page on `profile`, and returns its fields by test id with the body of every save. */
async function open(profile, answer = () => [200, { revision: '8', has_profile: true, profile, effective: { ...defaults, ...profile } }]) {
  const saves = [];
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/profile.js'], (method, path, body) => {
    if (method === 'PUT') { saves.push(body); return answer(); }
    return [200, { revision: '7', has_profile: !!profile, profile, effective: { ...defaults, ...profile }, unavailable_repository_count: 0 }];
  });
  page.run("me = { id: 'u1', role: 'user', username: 'lin', csrf_token: 'csrf' }; repositories = [{ id: '101', full_name: 'a/one' }, { id: '102', full_name: 'a/two' }]; var panel = $('identity-panel');");
  await page.run('renderProfilePage(panel, () => true)');
  const field = id => page.$('identity-panel').querySelector(`[data-testid=${id}]`);
  const emit = async (node, type) => { for (const listener of node.listeners[type] || []) await listener({ type, target: node, preventDefault() {} }); };
  return {
    field, saves, emit,
    type: (id, value) => { field(id).value = value; return emit(field(id), 'input'); },
    tick: (id, checked) => { const box = page.$('identity-panel').querySelectorAll('input').find(input => input.type === 'checkbox' && input.value === id); box.checked = checked; return emit(box, 'change'); },
    save: () => emit(field('profile-form'), 'submit'),
  };
}

test('a save sends only the changed fields, and an emptied field returns to its default', async () => {
  const cases = [
    ['text is trimmed', p => p.type('profile-address', ' 林 '), { address: '林' }],
    ['emptied text', p => p.type('profile-background', '  '), { background: null }],
    ['emptied time zone', p => p.type('profile-timezone', ''), { timezone: null }],
    ['topics by line or comma', p => p.type('profile-focus-topics', '发布流程\n接口，测试, 文档\n'), { focus: { topics: ['发布流程', '接口', '测试', '文档'] } }],
    ['another repository', p => p.tick('102', true), { focus: { repository_ids: ['101', '102'] } }],
    ['no repository', p => p.tick('101', false), { focus: { repository_ids: null } }],
    ['one more quiet day', p => p.tick('5', true), { quiet_hours: [{ start: '22:00', end: '08:00', days: [1, 2, 5] }] }],
  ];
  for (const [name, edit, patch] of cases) {
    const page = await open(stored);
    await edit(page); await page.save();
    assert.deepEqual(page.saves, [{ revision: '7', patch }], name);
  }
});

test('an edit that ends where it began is not a change', async () => {
  const page = await open(stored);
  await page.type('profile-address', '小林 '); await page.tick('102', true); await page.tick('102', false);
  assert.equal(page.field('console-save').disabled, true);
  await page.save();
  assert.deepEqual(page.saves, []);
});

test('after a conflict the next save uses the latest revision with the same edits', async () => {
  const answers = [[409, { error: 'profile_revision_conflict', detail: { current_revision: '9' } }], [200, { revision: '10', has_profile: true, profile: stored, effective: { ...defaults, ...stored } }]];
  const page = await open(stored, () => answers.shift());
  await page.type('profile-address', '林');
  await page.save();
  assert.equal(page.field('profile-address').value, '林');
  await page.save();
  assert.deepEqual(page.saves, [{ revision: '7', patch: { address: '林' } }, { revision: '9', patch: { address: '林' } }]);
});
