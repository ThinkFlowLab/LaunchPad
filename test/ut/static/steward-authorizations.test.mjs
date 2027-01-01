import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #47: "我的授权" (#/me/steward-authorizations), the page where a person says what the steward may do with their own
// pull requests, project by project. It is the console face of /api/me/steward-authorizations alone: it lists, sets and
// withdraws consents, and says what each request came to.

const text = node => [node.textContent, ...node.children.map(text)].filter(Boolean).join('\n');
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 5)); };
const PATH = '/api/me/steward-authorizations';
const row = (repository_id, capabilities) => ({
  repository_id, updated_by: 'u-1', updated_at: '2027-01-01T05:00:00.000Z',
  ci_failure_watch: capabilities.includes('ci_failure_watch'), conflict_sync: capabilities.includes('conflict_sync'), simple_review_fix: capabilities.includes('simple_review_fix'),
});

/** The console with the consent API and the project list answered. `consent` is the error a save is refused with. */
function consentPage({ authorizations = [], consent = null, fail = false } = {}) {
  const requests = [], store = new Map(authorizations.map(authorization => [authorization.repository_id, authorization]));
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/identity.js', 'static/steward-authorizations.js'], (method, path, body) => {
    requests.push({ method, path, body });
    if (fail) return [500, { error: 'internal_error' }];
    if (path === PATH && method === 'GET') return [200, { authorizations: [...store.values()] }];
    if (path === PATH && method === 'POST') {
      if (consent) return [409, { error: consent }];
      const saved = row(body.repository_id, body.capabilities);
      store.set(saved.repository_id, saved);
      return [200, { authorization: saved }];
    }
    if (path.startsWith(`${PATH}/`) && method === 'DELETE') {
      const repository_id = decodeURIComponent(path.slice(PATH.length + 1));
      return [200, { repository_id, revoked: store.delete(repository_id) }];
    }
    if (path === '/api/repositories') return [200, { repositories: [{ id: '301', full_name: 'acme/app' }, { id: '302', full_name: 'acme/other' }] }];
    return [404, {}];
  });
  return { page, requests, store };
}

const open = async page => {
  page.run('window.__consentHost = document.createElement("div")');
  await page.run('renderStewardAuthorizationsPage(window.__consentHost, () => true)');
  return page.run('window.__consentHost');
};
const panel = host => host.children[0];
const click = async (host, caption) => { const target = host.querySelectorAll('button').find(node => node.textContent === caption); assert.ok(target, caption); target.click(); await settle(); };
const status = host => host.querySelectorAll('.sa-status')[0].textContent;

test('the page lists what is authorized on each project, and saving a project posts exactly the capabilities that are checked', async () => {
  const { page, requests } = consentPage({ authorizations: [row('302', ['conflict_sync'])] });
  const host = await open(page);
  assert.equal(panel(host).dataset.testid, 'steward-authorizations-page');
  assert.deepEqual(requests.map(request => `${request.method} ${request.path}`).sort(), ['GET /api/me/steward-authorizations', 'GET /api/repositories']);
  assert.deepEqual(host.querySelectorAll('.sa-item').map(item => [item.dataset.repositoryId, item.querySelectorAll('span').map(node => node.textContent)]),
    [['302', ['acme/other', '同步冲突', '1 / 3 项能力']]]);

  // The editor starts on the first project and shows what is authorized there.
  const [project, ...checks] = [host.querySelectorAll('select')[0], ...host.querySelectorAll('input')];
  assert.deepEqual([project.value, checks.map(input => [input.dataset.capability, input.checked])], ['301', [['ci_failure_watch', false], ['conflict_sync', false], ['simple_review_fix', false]]]);
  assert.deepEqual(project.children.map(option => [option.value, option.textContent]), [['301', 'acme/app'], ['302', 'acme/other']]);
  checks[0].checked = true; checks[2].checked = true;
  await click(host, '保存授权');
  assert.deepEqual(requests[2], { method: 'POST', path: PATH, body: { repository_id: '301', capabilities: ['ci_failure_watch', 'simple_review_fix'] } });
  assert.equal(status(host), '已保存：steward 可以在「acme/app」处理你的 PR（看 CI 失败、落实简单的检视意见）。');
  assert.deepEqual(host.querySelectorAll('.sa-item').map(item => item.dataset.repositoryId).sort(), ['301', '302']);

  // Choosing the other project shows its own authorization.
  project.value = '302';
  for (const listener of project.listeners.change || []) listener({ type: 'change' });
  assert.deepEqual(host.querySelectorAll('input').map(input => input.checked), [false, true, false]);
});

test('withdrawing everything on a project goes through the withdrawal, from the list or from the editor', async () => {
  const { page, requests } = consentPage({ authorizations: [row('301', ['ci_failure_watch']), row('302', ['conflict_sync', 'simple_review_fix'])] });
  const host = await open(page);
  await click(host, '撤销全部授权');
  assert.deepEqual([requests[2].method, requests[2].path], ['DELETE', `${PATH}/301`]);
  assert.equal(status(host), '已撤销在「acme/app」的全部授权。');
  assert.deepEqual(host.querySelectorAll('.sa-item').map(item => item.dataset.repositoryId), ['302']);

  // The editor is on the first project that is left; unchecking its capability and saving withdraws it the same way.
  const project = host.querySelectorAll('select')[0];
  project.value = '302';
  for (const listener of project.listeners.change || []) listener({ type: 'change' });
  for (const input of host.querySelectorAll('input')) input.checked = false;
  await click(host, '保存授权');
  assert.deepEqual([requests[3].method, requests[3].path], ['DELETE', `${PATH}/302`]);
  assert.ok(text(host).includes('还没有任何授权。steward 不会改动你的任何 PR。'));
  assert.equal(host.querySelectorAll('.sa-item').length, 0);
  // Nothing is sent for a project that has no authorization and gets none.
  await click(host, '保存授权');
  assert.equal(requests.length, 4);
});

test('a save that the service refuses is said in the page, and the list does not change', async () => {
  const refused = consentPage({ authorizations: [row('301', ['ci_failure_watch'])], consent: 'github_identity_required' });
  const host = await open(refused.page);
  const input = host.querySelectorAll('input')[1];
  input.checked = true;
  await click(host, '保存授权');
  assert.equal(status(host), '没有保存：设定授权需要已验证的 GitHub 身份，请先在「身份与权限」里绑定 GitHub。');
  assert.ok(host.querySelectorAll('.sa-status')[0].classList.contains('view-error'));
  assert.deepEqual(host.querySelectorAll('.sa-item').map(item => item.dataset.repositoryId), ['301']);

  const other = consentPage({ authorizations: [row('301', ['ci_failure_watch'])], consent: 'invalid_capabilities' });
  const otherHost = await open(other.page);
  otherHost.querySelectorAll('input')[1].checked = true;
  await click(otherHost, '保存授权');
  assert.ok(status(otherHost).startsWith('没有保存：'), status(otherHost));
});

test('a list that cannot be read is an error state that can be read again', async () => {
  let reads = 0;
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/identity.js', 'static/steward-authorizations.js'], (method, path) => {
    if (path === PATH && ++reads > 1) return [200, { authorizations: [] }];
    return [500, { error: 'internal_error' }];
  });
  const host = await open(page);
  assert.equal(host.querySelectorAll('.console-state-error').length, 1);
  assert.ok(text(host).includes('无法载入我的授权'));
  await click(host, '重新加载');
  assert.ok(text(host).includes('还没有任何授权'), 'the retry read the list');
});

test('the address of the page is a known console address, so opening it shows the page and not 找不到这个页面', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/identity.js', 'static/steward-authorizations.js'], () => [200, {}]);
  assert.equal(page.run("unknownAddress('#/me/steward-authorizations')"), false);
  assert.equal(page.run("addressTab('#/me/steward-authorizations')"), 'identity');
  // The address before the page moved under 个人设置 still opens it.
  assert.equal(page.run("unknownAddress('#/identity/steward-authorizations')"), false);
  // An address that merely looks like it still names no page.
  assert.equal(page.run("unknownAddress('#/me/steward-authorizations-other')"), true);
});
