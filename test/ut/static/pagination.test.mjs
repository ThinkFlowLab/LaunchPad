import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #747: the shared list renderer asked for `limit=50` and treated a full page as "there is more", so a total that is a
// multiple of 50 enabled 下一页 and the next click drew an empty page. The list APIs only slice, so the probe has to ask
// for one row beyond the page; these tests answer with the slice the real API would return, for whatever limit is asked.
const repository = n => ({ id: String(n), full_name: `fixture/project-${n}`, owner_id: '10', owner_login: 'fixture', private: false,
  installed: true, registered: true, enabled: true, review_enabled: true, development_enabled: false, model_id: 'm',
  running_tasks: 0, queued_tasks: 0, permission: 'admin' });

test('the hidden-repositories fold in System Settings -> 组织与用户 pages by the probe row too', async () => {
  const build = total => {
    const rows = Array.from({ length: total }, (_, index) => repository(2000 + index));
    const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'], (method, path) => {
      const url = new URL('http://console' + path);
      if (method === 'GET' && url.pathname === '/api/installations/hidden') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
        return [200, { syncs: [], repositories: rows.slice(offset, offset + limit) }];
      }
      return [404, { error: 'not_found' }];
    });
    page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; renderVersion = 1;");
    return page;
  };
  const openFold = async page => {
    const fold = page.run('(() => { const f = hiddenRepositoriesFold(1, true); f.isConnected = true; return f; })()');
    await new Promise(resolve => setTimeout(resolve, 25));
    return fold;
  };
  const itemsOf = fold => fold.querySelectorAll('.row');
  const pagerButtons = fold => fold.querySelectorAll('nav button').map(b => b.textContent);

  const fifty = await openFold(build(50));
  assert.equal(itemsOf(fifty).length, 50, 'the probe row is not listed');
  assert.deepEqual(pagerButtons(fifty), [], '总数正好 50 时不应出现下一页按钮');

  const fiftyOneFold = await openFold(build(51));
  assert.equal(itemsOf(fiftyOneFold).length, 50);
  assert.deepEqual(pagerButtons(fiftyOneFold), ['下一页']);
  fiftyOneFold.querySelectorAll('nav button')[0].click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(itemsOf(fiftyOneFold).length, 1, 'the last page holds only the row that exists');
  assert.deepEqual(pagerButtons(fiftyOneFold), ['上一页']);
});
