import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #21: a group's join card links to that one group's binding page. The page asks for exactly that group; a refusal
// names the missing step, and the answer never turns into a list of other groups the reader may configure.
const chatId = 'a'.repeat(48);
const candidate = { id: chatId, chat_id: 'oc_join', display_name: '新项目群', organization: null,
  app_name: '', tenant_name: '', organization_name: '', can_refresh_name: false };
const base = { bindings: [], chats: [], projects: [], organizations: [], available_models: [], permission_items: [],
  participation_options: [], web_search_available: true, web_read_available: true };
const text = node => [node.textContent, ...node.children.flatMap(text)].join(' ');
const SCRIPT = ['static/app.js', 'static/views.js', 'static/project.js', 'static/channels.js'];
const load = respond => loadConsole(SCRIPT, (method, path, body) => respond(method, path, body));
async function open(page, id = chatId) {
  page.run('var panel = element("div")');
  await page.run('renderFeishuGroupEditorView(panel, () => true, ' + JSON.stringify(id) + ')');
  return page.run('panel');
}
const asked = page => page.requests.filter(request => request.includes('/service-bindings/candidates'));

test('a join-card link resolves exactly its group and opens the binding editor for it', async () => {
  const page = load((method, path) => {
    if (path === '/api/channels/service-bindings') return [200, { ...base }];
    if (path.startsWith('/api/channels/service-bindings/candidates?'))
      return [200, { chats: [candidate], errors: [], status: 'checked', next_after: null }];
    return [200, {}];
  });
  const panel = await open(page);
  // One narrowing read, never the paged list: a forwarded link cannot become a way to browse other groups.
  assert.deepEqual(asked(page), ['GET /api/channels/service-bindings/candidates?chat=' + chatId]);
  const shown = text(panel);
  assert.ok(shown.includes('创建群绑定'), shown);
  assert.ok(shown.includes('新项目群'), shown);
  const chatPicker = panel.querySelector('select');
  assert.equal(chatPicker?.options.length, 1, 'the chat picker offers only the linked group');
  assert.equal(chatPicker.options[0].value, chatId);
});

test('a refusal for the linked group names that step and offers a retry', async () => {
  const page = load((method, path) => {
    if (path === '/api/channels/service-bindings') return [200, { ...base }];
    if (path.startsWith('/api/channels/service-bindings/candidates?')) return [403, { error: 'channel_bot_not_in_chat' }];
    return [200, {}];
  });
  const shown = text(await open(page));
  assert.ok(shown.includes('机器人当前不在这个群中'), shown);
  assert.ok(shown.includes('重新核验群成员'), shown);
  assert.ok(!shown.includes('创建群绑定'), 'a refused link never renders the editor');
});

test('a linked group with no eligible identity says so instead of falling back to the candidate list', async () => {
  const page = load((method, path) => {
    if (path === '/api/channels/service-bindings') return [200, { ...base }];
    if (path.startsWith('/api/channels/service-bindings/candidates?'))
      return [200, { chats: [], errors: [], status: 'binding_required', next_after: null }];
    return [200, {}];
  });
  const shown = text(await open(page));
  assert.ok(shown.includes('请先在「飞书身份绑定」完成这个机器人的个人飞书绑定'), shown);
  assert.deepEqual(asked(page), ['GET /api/channels/service-bindings/candidates?chat=' + chatId]);
});

test('a binding saved between the list read and the link is reported, never silently opened', async () => {
  let lists = 0;
  const page = load((method, path) => {
    if (path === '/api/channels/service-bindings') { lists++; return [200, { ...base }]; }
    if (path.startsWith('/api/channels/service-bindings/candidates?')) return [409, { error: 'channel_service_binding_exists' }];
    return [200, {}];
  });
  const shown = text(await open(page));
  assert.ok(shown.includes('这个群已经有群绑定，但你没有查看权限'), shown);
  // The second read decides whether the saved binding may be opened for this reader.
  assert.equal(lists, 2);
});

// #21 review: the sign-in screen's GitHub link must not carry an arbitrary address into the next session. A reader who
// signs out of a settings page and signs in as someone without that permission must land on the identity page, not on
// the settings page they cannot open. Only a group's binding address is kept.
test('signing in from the screen keeps a group link, never the settings page it was opened over', () => {
  const page = load(() => [200, {}]);
  page.run(`globalThis.__store = new Map();
    globalThis.sessionStorage = { getItem: k => __store.get(k) ?? null, setItem: (k, v) => __store.set(k, v), removeItem: k => __store.delete(k) };`);
  page.run("location.hash = '#/settings/onboarding/2'");
  page.run('rememberGroupDeepLink()');
  assert.equal(page.run("__store.get('launchpad.session_return_hash') ?? null"), null, 'a settings page is not restored after sign-in');
  page.run('location.hash = ' + JSON.stringify('#/identity/feishu/groups/' + chatId));
  page.run('rememberGroupDeepLink()');
  assert.equal(page.run("__store.get('launchpad.session_return_hash')"), '#/identity/feishu/groups/' + chatId);
});
