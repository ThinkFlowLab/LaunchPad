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
  assert.ok(shown.includes('创建群绑定 · 新项目群'), shown);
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

test('a linked group busy with another check asks for a retry, not a raw code', async () => {
  const page = load((method, path) => {
    if (path === '/api/channels/service-bindings') return [200, { ...base }];
    if (path.startsWith('/api/channels/service-bindings/candidates?')) return [429, { error: 'channel_candidate_check_busy' }];
    return [200, {}];
  });
  const shown = text(await open(page));
  assert.ok(shown.includes('正在核验其他群的成员'), shown);
  assert.ok(shown.includes('重新核验群成员'), shown);
  assert.ok(!shown.includes('channel_candidate_check_busy'), shown);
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

test('a membership change during the check names that step instead of the generic fallback', async () => {
  const page = load((method, path) => {
    if (path === '/api/channels/service-bindings') return [200, { ...base }];
    if (path.startsWith('/api/channels/service-bindings/candidates?'))
      return [200, { chats: [], errors: ['channel_employee_member_required'], status: 'checked', next_after: null }];
    return [200, {}];
  });
  const shown = text(await open(page));
  assert.ok(shown.includes('你当前不在这个群中'), shown);
});

test('a linked group whose name has not synced still opens its editor with a note', async () => {
  const unnamed = { ...candidate, display_name: '' };
  const page = load((method, path) => {
    if (path === '/api/channels/service-bindings') return [200, { ...base }];
    if (path.startsWith('/api/channels/service-bindings/candidates?'))
      return [200, { chats: [unnamed], errors: [], status: 'checked', next_after: null }];
    return [200, {}];
  });
  const panel = await open(page);
  const shown = text(panel);
  assert.ok(shown.includes('这个群的名称还没有同步'), shown);
  assert.ok(shown.includes('创建群绑定'), shown);
  assert.equal(panel.querySelector('select')?.options[0].value, chatId);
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

// #21 review & #112: the sign-in screen's GitHub link only preserves Feishu group binding links and personal ?bind=<id>
// links; arbitrary addresses (like settings pages) are never restored into the next session.
test('the sign-in link keeps group and ?bind= deep links, never settings pages or malformed bind queries', () => {
  const page = load(() => [200, {}]);
  page.run(`globalThis.__store = new Map();
    globalThis.sessionStorage = { getItem: k => __store.get(k) ?? null, setItem: (k, v) => __store.set(k, v), removeItem: k => __store.delete(k) };`);
  page.run("location.hash = '#/settings/onboarding/2'");
  page.run("$('github-login').click()");
  assert.equal(page.run("__store.get('launchpad.session_return_hash') ?? null"), null, 'a settings page is not restored after sign-in');
  page.run("location.hash = '#/identity/feishu?bind=not-a-hex-id'");
  page.run("$('github-login').click()");
  assert.equal(page.run("__store.get('launchpad.session_return_hash') ?? null"), null, 'malformed ?bind= is not restored');
  const bindHash = '#/identity/feishu?bind=' + 'b'.repeat(48);
  page.run('location.hash = ' + JSON.stringify(bindHash));
  page.run("$('github-login').click()");
  assert.equal(page.run("__store.get('launchpad.session_return_hash')"), bindHash);
  page.run('location.hash = ' + JSON.stringify('#/identity/feishu/groups/' + chatId));
  page.run("$('github-login').click()");
  assert.equal(page.run("__store.get('launchpad.session_return_hash')"), '#/identity/feishu/groups/' + chatId);
});

test('a linked group missing personal binding shows an inline 8-char code and re-verifies automatically once bound', async () => {
  const connectorId = 'c'.repeat(48), requestId = 'd'.repeat(64);
  let candidateCalls = 0, statusCalls = 0;
  const page = load((method, path) => {
    if (path === '/api/channels/service-bindings') return [200, { ...base }];
    if (path.startsWith('/api/channels/service-bindings/candidates?')) {
      candidateCalls++;
      if (candidateCalls === 1) {
        return [200, {
          chats: [], errors: [], status: 'binding_required', next_after: null,
          binding_application: {
            connector_id: connectorId, app_id: 'cli_inline', app_name: '项目协作机器人', tenant_name: '示例企业',
            organization: 'acme-org', has_org_projects: false, github_proof_state: null,
            chat_url: 'https://applink.feishu.cn/client/bot/open?appId=cli_inline',
          },
        }];
      }
      return [200, { chats: [candidate], errors: [], status: 'checked', next_after: null }];
    }
    if (method === 'POST' && path === '/api/channels/bindings/issue') {
      return [201, { request_id: requestId, code: 'K7M9-P2XR', expires_at: Date.now() + 300_000 }];
    }
    if (path === '/api/channels/bindings/requests/' + requestId) {
      statusCalls++;
      return [200, statusCalls === 1 ? { request_id: requestId, state: 'pending', expires_at: Date.now() + 300_000 }
        : { request_id: requestId, state: 'completed', identity_id: 'id-1', expires_at: Date.now() + 300_000 }];
    }
    return [200, {}];
  });
  let scheduledPoll = null;
  page.run('setTimeout = fn => { globalThis.__poll = fn; return 1; };');
  const panel = await open(page);
  // Flush the microtasks from POST /issue and the first poll read.
  await new Promise(resolve => setTimeout(resolve, 10));
  const beforeBind = text(panel);
  assert.ok(beforeBind.includes('先完成个人飞书绑定，再继续配置此群'), beforeBind);
  assert.ok(beforeBind.includes('K7M9-P2XR'), beforeBind);
  assert.ok(beforeBind.includes('打开机器人私聊'), beforeBind);
  assert.ok(beforeBind.includes('仅限 acme-org 组织内权限'), beforeBind);
  assert.ok(beforeBind.includes('尚无可访问的项目'), beforeBind);
  assert.equal(page.requests.includes('POST /api/channels/bindings/issue'), true);
  // Active binding code pauses background GitHub verification redraws.
  page.run("$('identity-panel').replaceChildren(panel); location.hash = " + JSON.stringify('#/identity/feishu/groups/' + chatId));
  assert.equal(page.run('identityFormBeingEdited()'), true);
  // Second poll returns completed -> automatically re-checks candidates?chat= and opens the group editor.
  scheduledPoll = page.run('globalThis.__poll');
  assert.equal(typeof scheduledPoll, 'function');
  await scheduledPoll();
  await new Promise(resolve => setTimeout(resolve, 10));
  const afterBind = text(panel);
  assert.equal(candidateCalls, 2);
  assert.ok(afterBind.includes('创建群绑定 · 新项目群'), afterBind);
});
