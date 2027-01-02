// #866: when the GitHub permission check ends, the console reads the projects the person may now manage. That read can
// fail — a 5xx from the control plane, a timeout — and the check is already answered, so the watch is over: nothing reads
// again, and the reader kept the old project list without a word. The line now says the list could not be read and offers
// to read it again; only that read is repeated, and a read that comes back draws the new projects and clears the notice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProjectScopeConsole } from '../../../fixtures/console-page.mjs';

const listed = [{ id: 101, full_name: 'fixture/project-101' }];
const load = respond => loadProjectScopeConsole((method, path) => {
  if (path === '/api/repositories') return respond();
  return [200, {}];
});
const refused = () => [500, { error: 'fixture_unavailable' }];
const served = () => [200, { repositories: listed }];
// The notice line as the reader sees it: whether it shows, the state that turns the spinner off, and its parts in order.
const line = page => page.run(`(() => { const el = $('github-verification');
  return JSON.stringify({ hidden: el.hidden, state: el.dataset.state, parts: [...el.children].map(node => node.textContent) }); })()`);
const notice = async page => JSON.parse(await line(page));

test('a project-list read that fails after the check says so on the line instead of ending silently', async () => {
  const page = load(refused);
  page.run("me = { id: 7 }; tab = 'settings';");
  // The rejection used to reach the caller's `.catch(error)`: the watch had already ended, so nothing read again.
  await page.run('finishGithubVerification({ id: 7 })');
  const read = await notice(page);
  assert.equal(read.hidden, false, 'the check no longer follows, but the failed list read stays visible');
  assert.equal(read.state, 'failed');
  assert.deepEqual(read.parts,
    [await page.run("t('verification.repositories_failed')"), await page.run("t('verification.repositories_retry')")],
    'the line says the read failed, beside a button that reads again');
});

test('the button reads the list again, and a read that comes back draws the new projects and clears the line', async () => {
  let failures = 1;
  const page = load(() => failures-- > 0 ? refused() : served());
  page.run("me = { id: 7 }; tab = 'settings';");
  await page.run('finishGithubVerification({ id: 7 })');
  assert.equal((await notice(page)).state, 'failed');
  assert.equal(await page.run("$('console-scope-list').querySelectorAll('[role=option]').filter(node => node.dataset.projectId).length"), 0, 'the failed read listed nothing');
  await page.run("$('github-verification').querySelector('button').listeners.click[0]()");
  const read = await notice(page);
  assert.equal(read.hidden, true, 'a read that came back takes the notice away');
  assert.deepEqual(JSON.parse(await page.run("JSON.stringify(repositories.map(project => project.full_name))")), ['fixture/project-101']);
  assert.deepEqual(JSON.parse(await page.run("JSON.stringify($('console-scope-list').querySelectorAll('[role=option]').filter(node => node.dataset.projectId).map(node => node.title))")),
    ['fixture/project-101'], 'and the project picker carries the projects it named');
});

test('a project-list read that works shows no notice at all', async () => {
  const page = load(served);
  page.run("me = { id: 7 }; tab = 'settings';");
  await page.run('finishGithubVerification({ id: 7 })');
  const read = await notice(page);
  assert.equal(read.hidden, true);
  assert.equal(read.state, undefined);
  assert.deepEqual(read.parts, []);
  assert.deepEqual(JSON.parse(await page.run("JSON.stringify(repositories.map(project => project.full_name))")), ['fixture/project-101']);
});

// 项目 reads the whole list as well, so a good read there is the same recovery: the notice goes and the picker follows.
test('a good read of the project list takes the notice away and fills the project picker', async () => {
  const sixty = Array.from({ length: 60 }, (_, index) => ({ id: String(100 + index), full_name: `fixture/project-${100 + index}` }));
  const picker = page => page.run("$('console-scope-list').querySelectorAll('[role=option]').filter(node => node.dataset.projectId).length");
  const page = load(refused), recover = () => page.run(`recoverGithubRepositories(${JSON.stringify(sixty)})`);
  page.run("me = { id: 7, role: 'project_admin', github_verification: null }; repositories = []; tab = 'projects'; showProjectsUnread = () => {};");
  recover();
  assert.equal(page.run('repositories.length'), 0, 'without a failed read the page leaves the list of the console alone');
  await page.run('finishGithubVerification({ id: 7 })');
  assert.deepEqual([(await notice(page)).state, page.run('repositoriesUnreadOwner'), picker(page)], ['failed', 7, 0]);
  recover();
  assert.deepEqual([(await notice(page)).hidden, page.run('repositoriesUnreadOwner'), page.run('repositories.length'), picker(page)], [true, null, 60, 60]);
});

test('a new session does not inherit the failed read of the session before it', async () => {
  const page = load(refused);
  page.run("me = { id: 7, role: 'project_admin', github_verification: null }; repositories = []; tab = 'settings';");
  await page.run('finishGithubVerification({ id: 7 })');
  assert.equal(await page.run('repositoriesUnreadOwner'), 7);
  page.run("me = { id: 8, role: 'project_admin', github_verification: null }; watchGithubVerification();");
  assert.equal(await page.run('repositoriesUnreadOwner'), null, 'the signed-out or switched session leaves no unread state behind');
});

// The redraw that puts the finished check on screen used to call route() on the project list, which reads the list again:
// a transient failure drew fresh rows beside a notice that said the read failed. The notice's button owns that read, and
// the page is only told about the failure (showProjectsUnread in workspace/projects.js).
test('the project list is told about the failed read without reading again', async () => {
  const page = load(refused);
  page.run("var told = []; showProjectsUnread = err => told.push(err.message); me = { id: 7 }; tab = 'projects';");
  await page.run('finishGithubVerification({ id: 7 })');
  assert.deepEqual(page.requests.filter(request => request === 'GET /api/repositories'), ['GET /api/repositories'], 'one failed read');
  assert.equal(page.run('told.join()'), '500 · fixture_unavailable');
  assert.equal((await notice(page)).state, 'failed');
  // The list of a super administrator is another read, so its rows stay.
  page.run("told.length = 0;");
  await page.run("finishGithubVerification({ id: 8, role: 'super_admin' })");
  assert.equal(page.run('told.length'), 0);
});
