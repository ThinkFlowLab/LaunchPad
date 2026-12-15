import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readConsoleScriptSync } from '../../../dist/console/modules.js';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #800: a read that fails because the network is gone showed the browser's own English text on the page
// ("Failed to fetch" in Chrome, "NetworkError when attempting to fetch resource." in Firefox, "Load failed" in
// Safari), because read cards interpolate err.message directly. Every read card now goes through one helper, so the
// failure is told in the page's language and the raw browser text never reaches the screen.
const text = node => [node.textContent, ...node.children.flatMap(text)].join(' ');
const click = node => node.listeners.click[0]({ currentTarget: node });
const network = () => new TypeError('Failed to fetch');
const costData = { from: '2026-10-22', to: '2026-10-23', currency: 'USD', collection_started_at: null,
  summary: { cost: 0, requests: 0, unpriced_requests: 0, usage_missing_requests: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 }, prices: [], days: [] };

function costsPage(respond) {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/metrics.js', 'static/project.js', 'static/costs.js'], respond);
  page.run("me={id:'admin'};tab='costs';costState={from:'2026-10-22',to:'2026-10-23',currency:'USD'};document.createTextNode=text=>element('span',text);");
  return page;
}

test('a costs read that fails on the network says so in Chinese, keeps the warning and the retry', async () => {
  let offline = true;
  const page = costsPage((method, path) => { if (offline) throw network(); return [200, costData]; });
  await page.run('loadCosts(0)');
  const body = page.$('cost-body'), shown = text(body);
  assert.ok(!shown.includes('Failed to fetch'), `the browser's English never reaches the page: ${shown}`);
  assert.ok(shown.includes('网络连接失败，请稍后重试。'), shown);
  assert.ok(shown.includes('这不是空结果'), 'the failure still says the range is unknown, not empty');
  assert.equal(body.querySelector('[data-testid=console-state-error]').getAttribute('role'), 'alert');
  const retry = body.querySelectorAll('button').find(node => node.textContent === '重新加载');
  assert.ok(retry, 'the retry button survives');
  offline = false;
  await click(retry);
  assert.ok(!text(page.$('cost-body')).includes('统计未能读取'), 'a successful retry clears the card');
});

// Hold the response body even if the browser asks to abort. Each read can still finish out of order.
function holdCostReads(page) {
  return page.run(`(() => {
    const normalFetch = fetch, reads = [];
    fetch = async (path, { signal }) => {
      const { promise, resolve } = Promise.withResolvers();
      reads.push({ path, signal, resolve });
      return { ok: true, json: () => promise };
    };
    return { reads, restore() { fetch = normalFetch; } };
  })()`);
}

test('a stalled costs read times out, preserves scope on retry and ignores a late response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const hash of ['#/costs', '#/projects/101/costs']) {
    const page = costsPage(() => [200, { ...costData, currency: 'CNY' }]);
    page.run(`location.hash = '${hash}'; costState.currency = 'CNY';`);
    const { reads, restore } = holdCostReads(page);
    const pending = page.run('loadCosts(0)');
    const body = page.$('cost-body');
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(29999);
    assert.ok(text(body).includes('正在加载统计'));
    t.mock.timers.tick(1);
    assert.ok(reads[0].signal.aborted);
    await pending;
    assert.match(text(body), /超时/);
    assert.equal(body.querySelector('.cost-summary'), null);
    restore();
    await click(body.querySelector('[data-testid=console-state-retry]'));
    assert.equal(page.requests[0], 'GET ' + reads[0].path);
    const params = new URL(reads[0].path, 'http://local').searchParams;
    assert.equal(params.get('repository_id'), hash === '#/costs' ? null : '101');
    assert.equal(params.get('currency'), 'CNY');
    assert.equal(params.get('from'), costData.from);
    assert.equal(params.get('to'), costData.to);
    assert.match(text(body), /CNY 0.00/);
    reads[0].resolve(costData);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(text(body), /CNY 0.00/);
  }
});

test('editing valid filters or changing projects retires the old costs read without an error', async () => {
  const page = costsPage(() => [200, { ...costData, currency: 'CNY' }]);
  page.run('costState.owner = me.id');
  const { reads, restore } = holdCostReads(page);
  const body = page.$('cost-body'), panel = page.$('costs-panel');
  const initial = page.run('renderCosts(0)');
  const from = panel.querySelector('input');
  from.value = '2026-10-21';
  from.listeners.input[0]();
  assert.ok(reads[0].signal.aborted);
  await initial;
  assert.equal(page.$('count').textContent, '未查询');
  assert.equal(body.querySelector('[role=alert]'), null);

  const byDate = page.run('loadCosts(0)');
  const currency = panel.querySelector('select');
  currency.value = 'CNY';
  currency.listeners.change[0]();
  assert.ok(reads[1].signal.aborted);
  await byDate;
  assert.equal(page.$('count').textContent, '未查询');

  const globalRead = page.run('loadCosts(0)');
  restore();
  await page.run("location.hash = '#/projects/101/costs'; loadCosts(++renderVersion)");
  assert.ok(reads[2].signal.aborted);
  await globalRead;
  for (const read of reads) read.resolve(costData);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(text(body), /CNY 0.00/);
  assert.match(page.requests.at(-1), /repository_id=101/);
});

test('a cancelled read is not reported as a network failure', async () => {
  const page = costsPage(() => { throw Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' }); });
  await page.run('loadCosts(0)');
  const shown = text(page.$('cost-body'));
  assert.ok(!shown.includes('Failed to fetch'), shown);
  assert.ok(!shown.includes('网络连接失败'), `a page switch cancels reads on purpose: ${shown}`);
});

test('an HTTP error keeps its own message', async () => {
  const page = costsPage(() => { throw Object.assign(new Error('502 · gateway_error'), { status: 502, code: 'gateway_error' }); });
  await page.run('loadCosts(0)');
  const shown = text(page.$('cost-body'));
  assert.ok(shown.includes('502 · gateway_error'), shown);
  assert.ok(!shown.includes('网络连接失败'), 'an answered request is not a network failure');
});

test('an inbox read that fails on the network uses the same Chinese message and recovers on retry', async () => {
  let offline = true;
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
    if (path.startsWith('/api/workbench')) {
      if (offline) throw network();
      return [200, { decisions: [], human_reviews: [], blockers: [], counts: { total: 0 } }];
    }
    return [200, {}];
  });
  page.run(readConsoleScriptSync('static/shell.js').replace(/\ninitConsoleShell\(\);?\s*$/, '\n'));
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    var projectRoute = () => null;
    me = { id: 'admin', role: 'super_admin' };
    tab = 'inbox';
    renderVersion = 1;
    location.hash = '#/inbox';
  `);
  await page.run('renderConsoleInbox(1)');
  const inbox = () => page.$('console-page').querySelector('.console-inbox');
  const shown = text(inbox());
  assert.ok(shown.includes('待处理事项未能读取'), shown);
  assert.ok(shown.includes('网络连接失败，请稍后重试。'), shown);
  assert.ok(!shown.includes('Failed to fetch'), shown);
  assert.ok(shown.includes('尚不能判断'), shown);
  const retry = inbox().querySelectorAll('button').find(node => node.textContent === '重新加载');
  assert.ok(retry, 'expected retry button on inbox error card');
  offline = false;
  await click(retry);
  assert.ok(!text(inbox()).includes('待处理事项未能读取'), 'retry should clear the error card');
});

describe('project-unavailable', () => {
  // #614: a project page that cannot be read shows a plain state with a next step, never the bare status and code.
  test('project unavailable state: forbidden, missing (super administrator 404), expired login and other failures', () => {
    const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], () => [200, {}]);
    const kind = (status, code) => page.run(`projectUnavailableKind(Object.assign(new Error(''), { status: ${status}, code: ${JSON.stringify(code)} }))`);
    assert.equal(kind(403, 'repository_forbidden'), 'forbidden');
    assert.equal(kind(404, 'repository_not_found'), 'missing', 'only a super administrator is answered 404; a project administrator gets 403 either way');
    assert.equal(kind(401, 'login_required'), 'login');
    assert.equal(kind(500, 'internal_error'), 'failed');
    assert.equal(kind(502, 'response_not_json'), 'failed');
    const render = (status, code) => page.run(`projectUnavailable(Object.assign(new Error('${status} · ${code}'), { status: ${status}, code: '${code}' }), { id: '7', section: 'overview' })`);
    const forbidden = render(403, 'repository_forbidden');
    assert.equal(forbidden.querySelector('h2').textContent, '没有权限打开这个项目');
    assert.deepEqual(forbidden.querySelectorAll('.console-state-actions a').map(a => [a.textContent, a.href]), [['返回项目列表', '#/projects'], ['查看身份与权限', '#/identity']]);
    assert.match(forbidden.querySelector('.console-state-actions a').className, /btn-primary/);
    assert.equal(forbidden.querySelector('details code').textContent, '403 · repository_forbidden', 'the raw code is only under 详细信息');
    assert.ok(!forbidden.querySelector('p').textContent.includes('repository_forbidden'));
    const failed = render(500, 'internal_error');
    assert.equal(failed.querySelector('h2').textContent, '暂时打不开这个项目');
    assert.equal(failed.querySelector('.console-state-actions button').textContent, '重试');
    assert.deepEqual(failed.querySelectorAll('.console-state-actions a').map(a => [a.textContent, a.href]), [['返回项目列表', '#/projects']]);
    const missing = render(404, 'repository_not_found');
    assert.equal(missing.dataset.projectUnavailable, 'missing');
    assert.equal(missing.querySelector('h2').textContent, '找不到这个项目');
    assert.ok(!missing.textContent.includes('权限'), 'a project that does not exist is not reported as a permission problem');
    assert.deepEqual(missing.querySelectorAll('.console-state-actions a').map(a => [a.textContent, a.href]), [['返回项目列表', '#/projects']]);
    assert.equal(missing.querySelectorAll('.console-state-actions button').length, 0);
    const login = render(401, 'login_required');
    assert.equal(login.querySelector('h2').textContent, '登录已过期');
    assert.equal(login.querySelector('.console-state-actions button').textContent, '重新登录');
    assert.ok(!login.querySelector('p').textContent.includes('网络'), 'an expired session does not blame the network');
    assert.equal(login.querySelectorAll('.console-state-actions button').map(b => b.textContent).includes('重试'), false);
  });
});

describe('release-read-copy', () => {
  // #691: the release page's read clock and empty tag/release facts should match the rest of the console.
  const visible = node => [node.textContent, ...node.children.flatMap(visible)].filter(Boolean).join(' ');
  const all = node => [node, ...node.children.flatMap(all)];
  const statusLine = root => all(root).find(node => node.tagName === 'P' && node.getAttribute('role') === 'status');
  const factValue = (root, label) => {
    const dt = all(root).find(node => node.tagName === 'DT' && node.textContent === label);
    assert.ok(dt, `missing fact ${label} in: ${visible(root)}`);
    const dd = dt.parentElement.children[dt.parentElement.children.indexOf(dt) + 1];
    assert.equal(dd?.tagName, 'DD', `${label} should be followed by a dd`);
    return visible(dd);
  };
  const waitFor = (read, message) => new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      try {
        const value = read();
        if (value) return resolve(value);
      } catch (error) { return reject(error); }
      if (Date.now() - started > 2000) return reject(new Error(message()));
      setTimeout(tick, 10);
    };
    tick();
  });

  function releasePage(respond) {
    const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/release.js'], respond);
    page.run(`try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}`);
    return page;
  }

  function mountRelease(page, current = "{id:'101', section:'release'}") {
    page.run(`me={id:'admin'}; current=${current}; document.getElementById('project-page').replaceChildren(...releaseSection());`);
  }

  const emptyPreview = {
    available: false, version_valid: false, checks: [{ ok: true, message: '还没有上一枚版本标签，不比较版本号' }],
    target_sha: 'a'.repeat(40), target_url: 'https://github.com/fixture/project-101/commit/' + 'a'.repeat(40),
    target_title: 'seed', default_branch: 'main', prerelease: false, previous_tag: null, commit_count: 1,
    skill: { source: 'builtin', path: null, version: 'release-notes-v1' }, existing_tag: null, existing_release: null,
  };

  test('the release section formats the read time as YYYY-MM-DD HH:mm:ss and shows 暂无 for empty tag and Release facts', async () => {
    const page = releasePage((method, path) => {
      if (path.includes('/releases/preflight')) return [200, emptyPreview];
      if (path.includes('/releases')) return [200, { releases: [] }];
      return [200, {}];
    });
    mountRelease(page);
    try {
      const root = page.$('project-page');
      await waitFor(() => statusLine(root)?.textContent && all(root).some(node => node.className?.split(/\s+/).includes('facts')),
        () => `release section did not render: ${visible(root)}`);
      assert.match(statusLine(root).textContent, /^记录读取于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      assert.ok(!visible(root).includes('这是读取时间'), visible(root));
      assert.equal(factValue(root, '已有标签'), '暂无');
      assert.equal(factValue(root, '已有 Release'), '暂无');
      assert.equal(all(root).filter(node => node.tagName === 'BUTTON' && (node.textContent === '打开接入门禁' || node.textContent === '创建任务')).length, 0);
    } finally {
      page.run('if (typeof projectTimer !== "undefined") clearTimeout(projectTimer);');
    }
  });

  test('filled tag and Release facts keep their values instead of 暂无', async () => {
    const preview = {
      ...emptyPreview, version_valid: true,
      existing_tag: { commit: 'b'.repeat(40) },
      existing_release: { url: 'https://github.com/fixture/project-101/releases/tag/v1.2.3', draft: false },
    };
    const page = releasePage((method, path) => {
      if (path.includes('/releases/preflight')) return [200, preview];
      if (path.includes('/releases')) return [200, { releases: [] }];
      return [200, {}];
    });
    mountRelease(page, "{id:'101', section:'release', releaseVersion:'v1.2.3'}");
    try {
      const root = page.$('project-page');
      await waitFor(() => all(root).some(node => node.tagName === 'DT' && node.textContent === '已有标签'),
        () => `facts did not render: ${visible(root)}`);
      assert.equal(factValue(root, '已有标签'), 'b'.repeat(40));
      assert.equal(factValue(root, '已有 Release'), '已由仓库工作流／外部操作发布');
      assert.ok(![factValue(root, '已有标签'), factValue(root, '已有 Release')].includes('暂无'));
    } finally {
      page.run('if (typeof projectTimer !== "undefined") clearTimeout(projectTimer);');
    }
  });
});
