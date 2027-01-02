import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';
import { readConsoleScriptSync } from '../../../dist/console/modules.js';

const scripts = [
  'static/app.js',
  'static/views.js',
  'static/channel-console.js',
  'static/agent-tokens.js',
  'static/identity.js',
];

const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');

test('#/identity/agent-tokens displays repositories and scopes when creating and viewing tokens, and supports inline permission edits and renewal', async () => {
  const token1Secret = 'bpat_111122223333.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const token2Secret = 'bpat_444455556666.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const token3Secret = 'bpat_aaaabbbbcccc.0123456789abcdef0123456789abcdef0123456789abcdef';
  const secretsById = new Map([
    ['tok1', token1Secret],
    ['tok2', token2Secret],
  ]);
  const tokens = [
    {
      id: 'tok1',
      name: 'Existing Claude Code',
      token_prefix: 'bpat_111122223333',
      scopes: ['read', 'tasks', 'knowledge', 'board', 'config'],
      project_ids: null,
      expires_at: new Date(Date.now() + 20 * 24 * 3600_000).toISOString(),
      last_used_at: null,
      revoked_at: null,
      created_at: '2026-12-05T00:00:00.000Z',
      status: 'active',
      viewable: true,
    },
    {
      id: 'tok2',
      name: 'Secondary Cursor',
      token_prefix: 'bpat_444455556666',
      scopes: ['read'],
      project_ids: ['101'],
      expires_at: new Date(Date.now() - 2 * 24 * 3600_000).toISOString(),
      last_used_at: null,
      revoked_at: null,
      created_at: '2026-12-04T00:00:00.000Z',
      status: 'expired',
      viewable: true,
    },
  ];

  let lastPostBody = null;
  let lastPatch = null;
  const page = loadConsole(scripts, (method, path, body) => {
    if (method === 'GET' && path === '/api/identity/tokens') {
      return [200, {
        tokens,
        scopes: [
          { id: 'read', summary: 'Read access' },
          { id: 'tasks', summary: 'Tasks access' },
          { id: 'knowledge', summary: 'Knowledge access' },
          { id: 'board', summary: 'Board access' },
          { id: 'config', summary: 'Config access' },
        ],
        projects: [
          { id: '101', full_name: 'owner/alpha' },
          { id: '102', full_name: 'owner/beta' },
        ],
        endpoints: {
          base_url: 'https://bot.example.test/api/agent/v1',
          mcp_url: 'https://bot.example.test/api/agent/v1/mcp',
          bootstrap_url: 'https://bot.example.test/docs/agent-bootstrap.md',
          docs_url: 'https://bot.example.test/docs/agent-api.md',
          skill_url: 'https://bot.example.test/docs/agent-skill/SKILL.md',
          skill_manifest_url: 'https://bot.example.test/docs/agent-skill/manifest.json',
          tools_reference_url: 'https://bot.example.test/docs/agent-skill/references/tools.md',
          workflows_reference_url: 'https://bot.example.test/docs/agent-skill/references/workflows.md',
          board_ingest_url: 'https://bot.example.test/api/board-ingest/v1',
        },
      }];
    }
    const secretMatch = /^\/api\/identity\/tokens\/([^/]+)\/secret$/.exec(path);
    if (method === 'GET' && secretMatch) {
      const id = secretMatch[1];
      const tok = tokens.find(t => t.id === id);
      if (!tok || tok.status === 'revoked') return [410, { error: 'agent_token_revoked' }];
      return [200, { ok: true, token: secretsById.get(id), record: tok }];
    }
    if (method === 'POST' && path === '/api/identity/tokens') {
      lastPostBody = body;
      const rec = {
        id: 'tok3',
        name: body.name,
        token_prefix: 'bpat_aaaabbbbcccc',
        scopes: body.scopes || ['read', 'tasks', 'knowledge', 'board', 'config'],
        project_ids: body.project_ids ?? null,
        expires_at: new Date(Date.now() + (body.expires_in_days || 30) * 24 * 3600_000).toISOString(),
        last_used_at: null,
        revoked_at: null,
        created_at: '2026-12-05T01:00:00.000Z',
        status: 'active',
        viewable: true,
      };
      tokens.unshift(rec);
      secretsById.set('tok3', token3Secret);
      return [201, { token: token3Secret, record: rec }];
    }
    const patchMatch = /^\/api\/identity\/tokens\/([^/]+)$/.exec(path);
    if (method === 'PATCH' && patchMatch) {
      const id = patchMatch[1];
      lastPatch = { id, body };
      const tok = tokens.find(t => t.id === id);
      if (body.name !== undefined) tok.name = body.name;
      if (body.scopes !== undefined) tok.scopes = body.scopes;
      if (body.project_ids !== undefined) tok.project_ids = body.project_ids;
      if (body.extend_days !== undefined) {
        const base = Math.max(Date.parse(tok.expires_at), Date.now());
        tok.expires_at = new Date(base + body.extend_days * 24 * 3600_000).toISOString();
        tok.status = 'active';
      } else if (body.expires_in_days !== undefined) {
        tok.expires_at = new Date(Date.now() + body.expires_in_days * 24 * 3600_000).toISOString();
        tok.status = 'active';
      }
      return [200, { ok: true, record: tok }];
    }
    const delMatch = /^\/api\/identity\/tokens\/([^/]+)$/.exec(path);
    if (method === 'DELETE' && delMatch) {
      const idx = tokens.findIndex(t => t.id === delMatch[1]);
      const [removed] = tokens.splice(idx, 1);
      secretsById.delete(removed.id);
      return [200, { ok: true, deleted: true, id: removed.id, record: { ...removed, status: 'revoked', viewable: false } }];
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });

  page.run(`
    me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 'csrf' };
    tab = 'identity';
    location.hash = '#/identity/agent-tokens';
    confirm = () => true;
    navigator.clipboard = { writeText: async text => { globalThis.copied = text; } };
  `);
  const secretReads = () => page.requests.filter(request => request.endsWith('/secret'));
  const preview = () => page.run(`$('identity-panel').querySelector('.agent-prompt-preview').textContent`);
  const copyPrompt = async () => {
    await page.run(`$('identity-panel').querySelector('[data-testid=agent-copy-prompt]').listeners.click[0]()`);
    return page.run('globalThis.copied');
  };

  await page.run('renderIdentity()');
  const layout = page.$('identity-panel').querySelector('.agent-tokens-layout');
  // 1. Order: tokens list + create -> one-click copy prompt -> personal jobs -> manual setup docs last
  assert.equal(layout.children.length, 4);
  assert.equal(layout.children[0].dataset.testid, 'agent-tokens-manage-card');
  assert.equal(layout.children[1].dataset.testid, 'agent-paste-prompt-card');
  assert.equal(layout.children[2].dataset.testid, 'personal-jobs');
  assert.equal(layout.children[3].dataset.testid, 'agent-manual-guide-card');

  // 2. Create form displays all 5 scopes (all checked by default) and lists accessible repositories
  const createScopeCheckboxes = page.run(`$('identity-panel').querySelector('[data-testid=agent-token-create-scopes]').querySelectorAll('input').filter(i => i.type === 'checkbox')`);
  assert.equal(createScopeCheckboxes.length, 5);
  assert.ok(createScopeCheckboxes.every(cb => cb.checked === true));
  // Image upload has no scope of its own, so the `tasks` option must name it and say links are public.
  const tasksScopeText = textOf(page.run(`$('identity-panel').querySelector('[data-testid=agent-token-create-scopes] [data-scope-option=tasks]')`));
  assert.match(tasksScopeText, /上传可贴进 Issue\/PR 的图片（拿到链接的人都能查看）/);
  const createRepoPreview = textOf(page.run(`$('identity-panel').querySelector('[data-testid=agent-token-create-projects]')`));
  assert.match(createRepoPreview, /owner\/alpha/);
  assert.match(createRepoPreview, /owner\/beta/);

  // 3. Existing token rows display both scopes and repositories (for full-access AND narrowed tokens)
  const tok1RowText = textOf(page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok1')`));
  assert.match(tok1RowText, /全部 5 项/);
  assert.match(tok1RowText, /只读与个人事件 \(read\)/);
  assert.match(tok1RowText, /全部已授权（2 个）/);
  assert.match(tok1RowText, /owner\/alpha/);
  assert.match(tok1RowText, /owner\/beta/);

  const tok2RowText = textOf(page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok2')`));
  assert.match(tok2RowText, /1 \/ 5 项/);
  assert.match(tok2RowText, /仅指定（1 个）/);
  assert.match(tok2RowText, /owner\/alpha/);
  assert.match(tok2RowText, /已过期/);

  // 4. Auto-selects the first active viewable token (tok1); its full value stays on the server until it is asked for
  assert.deepEqual(secretReads(), [], 'opening the page reads no token');
  const initialPrompt = preview();
  assert.ok(initialPrompt.includes('bpat_111122223333.••••••••'), 'the preview names the first active viewable token, masked');
  assert.match(initialPrompt, /https:\/\/bot\.example\.test\/docs\/agent-bootstrap\.md/);
  assert.match(initialPrompt, /https:\/\/bot\.example\.test\/api\/agent\/v1\/whoami/);

  // Copying is what reads it: the copied text is the preview with the full token in place of the masked one.
  assert.equal(await copyPrompt(), initialPrompt.replace('bpat_111122223333.••••••••', token1Secret));
  assert.deepEqual(secretReads(), ['GET /api/identity/tokens/tok1/secret']);
  assert.equal(preview(), initialPrompt, 'the preview stays masked after a copy');

  // 5. Repeatable inline view/hide on existing token
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok1').querySelectorAll('button').find(b => b.dataset.tokenAction === 'toggle').click()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(page.run(`$('identity-panel').querySelector('.agent-token-secret-inline').textContent`), token1Secret);
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok1').querySelectorAll('button').find(b => b.dataset.tokenAction === 'toggle').click()`);
  assert.equal(page.run(`$('identity-panel').querySelector('.agent-token-secret-inline')`), null);

  // 6. Creating a narrowed token (read-only + selected repo owner/beta) sends scopes & project_ids
  await page.run(`(async () => {
    const form = $('identity-panel').querySelector('.agent-token-form');
    form.querySelector('input').value = 'Read-Only Beta Watcher';
    form.querySelector('[data-testid=agent-token-create-scopes] button[data-scope-preset=read]').click();
    const selRadio = form.querySelector('[data-testid=agent-token-create-projects]').querySelectorAll('input').find(i => i.value === 'selected');
    selRadio.checked = true;
    selRadio.listeners.change[0]();
    const betaCb = form.querySelector('[data-testid=agent-token-create-projects] [data-project-option=102] input');
    betaCb.checked = true;
    betaCb.listeners.change[0]();
    await form.listeners.submit[0]({ preventDefault() {} });
  })()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(lastPostBody.name, 'Read-Only Beta Watcher');
  assert.deepEqual(lastPostBody.scopes, ['read']);
  assert.deepEqual(lastPostBody.project_ids, ['102']);
  const tok3Prompt = preview();
  assert.ok(tok3Prompt.includes('bpat_aaaabbbbcccc.••••••••'), 'newly created token fills prompt automatically');
  assert.match(tok3Prompt, /授权范围：read；项目范围：owner\/beta/);
  assert.ok(!textOf(page.$('identity-panel')).includes(token3Secret), 'a new token is not shown until its owner asks');
  assert.ok((await copyPrompt()).includes(token3Secret));

  // 7. Editing tok3 inline: add `tasks` scope, switch to all authorized projects, and extend by 30 days
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok3').querySelectorAll('button').find(b => b.dataset.tokenAction === 'edit').click()`);
  await page.run(`(async () => {
    const editForm = $('identity-panel').querySelector('[data-testid=agent-token-edit-form]');
    const tasksCb = editForm.querySelector('[data-testid=agent-token-edit-scopes] [data-scope-option=tasks] input');
    tasksCb.checked = true;
    tasksCb.listeners.change[0]();
    const projField = editForm.querySelector('[data-testid=agent-token-edit-projects]');
    for (const r of projField.querySelectorAll('input').filter(i => i.type === 'radio')) r.checked = r.value === 'all';
    projField.querySelectorAll('input').find(i => i.value === 'all').listeners.change[0]();
    const renewField = editForm.querySelector('[data-testid=agent-token-edit-renewal]');
    for (const r of renewField.querySelectorAll('input').filter(i => i.type === 'radio')) r.checked = r.value === 'extend:30';
    renewField.querySelectorAll('input').find(i => i.value === 'extend:30').listeners.change[0]();
    await editForm.listeners.submit[0]({ preventDefault() {} });
  })()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(lastPatch.id, 'tok3');
  assert.deepEqual(lastPatch.body, {
    scopes: ['read', 'tasks'],
    project_ids: null,
    extend_days: 30,
  });
  const tok3AfterEditPrompt = page.run(`$('identity-panel').querySelector('.agent-prompt-preview').textContent`);
  assert.match(tok3AfterEditPrompt, /授权范围：read, tasks；项目范围：全部已授权项目/);

  // 8. Extending an expired token (tok2) reactivates it via PATCH
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok2').querySelectorAll('button').find(b => b.dataset.tokenAction === 'edit').click()`);
  await page.run(`(async () => {
    const editForm = $('identity-panel').querySelector('[data-testid=agent-token-edit-form]');
    const renewField = editForm.querySelector('[data-testid=agent-token-edit-renewal]');
    for (const r of renewField.querySelectorAll('input').filter(i => i.type === 'radio')) r.checked = r.value === 'extend:7';
    renewField.querySelectorAll('input').find(i => i.value === 'extend:7').listeners.change[0]();
    await editForm.listeners.submit[0]({ preventDefault() {} });
  })()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(lastPatch.id, 'tok2');
  assert.deepEqual(lastPatch.body, { extend_days: 7 });
  const tok2ReactivatedText = textOf(page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok2')`));
  assert.match(tok2ReactivatedText, /有效/);

  // Switch Chinese -> English -> Chinese
  page.run(`$('identity-panel').querySelectorAll('.agent-prompt-lang button').find(b => b.dataset.promptLang === 'en').click()`);
  const enPrompt = page.run(`$('identity-panel').querySelector('.agent-prompt-preview').textContent`);
  assert.match(enPrompt, /Please connect to and operate my Launchpad instance at https:\/\/bot\.example\.test/);
  assert.ok(enPrompt.includes('bpat_aaaabbbbcccc.••••••••'));
  assert.ok((await copyPrompt()).includes(token3Secret));
  page.run(`$('identity-panel').querySelectorAll('.agent-prompt-lang button').find(b => b.dataset.promptLang === 'zh').click()`);

  // Unchecking include-token strips plaintext token to placeholder
  page.run(`(() => {
    const cb = $('identity-panel').querySelector('.agent-prompt-toggle input');
    cb.checked = false;
    cb.listeners.change[0]();
  })()`);
  const redactedPrompt = preview();
  assert.match(redactedPrompt, /<请替换为你的 bpat_\.\.\. 个人令牌>/);
  assert.equal(await copyPrompt(), redactedPrompt);

  // 9. Manual docs section at bottom keeps doc links & snippets
  const manualText = textOf(layout.children[3]);
  assert.match(manualText, /手动接入与文档说明/);
  assert.match(manualText, /看板 OIDC 上传发现 JSON/);
  assert.match(manualText, /https:\/\/bot\.example\.test\/api\/agent\/v1\/mcp/);
  assert.match(manualText, /docs\/agent-skill\/SKILL\.md/);

  // 10. Deleting tok3 removes it completely from the list and falls back cleanly to tok1
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok3').querySelectorAll('button').find(b => b.dataset.tokenAction === 'delete').click()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(page.requests.includes('DELETE /api/identity/tokens/tok3'));
  assert.equal(page.run(`$('identity-panel').querySelectorAll('.agent-token-row').some(r => r.dataset.tokenId === 'tok3')`), false);
  assert.doesNotMatch(textOf(page.$('identity-panel')), /已撤销/);
  assert.match(textOf(page.$('identity-panel').querySelector('.agent-prompt-selected')), /bpat_111122223333/);

  // Nothing above but the first copy and the first reveal of tok1 read a token, and both used one read.
  assert.deepEqual(secretReads(), ['GET /api/identity/tokens/tok1/secret']);

  // 11. Choosing another token reads nothing; when the browser refuses the clipboard, a second click copies it.
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok2').querySelectorAll('button').find(b => b.dataset.tokenAction === 'select').click()`);
  assert.ok(preview().includes('bpat_444455556666.••••••••'));
  assert.equal(secretReads().length, 1);
  page.run(`navigator.clipboard.writeText = async text => { globalThis.copied = null; navigator.clipboard.writeText = async text => { globalThis.copied = text; }; throw new Error('NotAllowedError'); }`);
  assert.equal(await copyPrompt(), null);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(page.run(`$('identity-panel').querySelector('[data-testid=agent-copy-prompt]').textContent`), '已取到令牌，请再点一次');
  assert.ok((await copyPrompt()).includes(token2Secret));
  assert.deepEqual(secretReads(), ['GET /api/identity/tokens/tok1/secret', 'GET /api/identity/tokens/tok2/secret']);
  assert.ok(!textOf(page.$('identity-panel')).includes(token2Secret), 'the page itself never shows the token that was copied');
});

test('Agent API & Skill stays permanently pinned in the desktop sidebar footer across all scopes, roles, and locales, and highlights exclusively on #/identity/agent-tokens', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'], () => [200, {}]);
  page.run(`
    class ResizeObserver { observe() {} }
    this.ResizeObserver = ResizeObserver;
    var initScopePicker = () => {};
    var scopePickerButton = id => Object.assign(element('button', '', 'console-scope-trigger'), { id });
    var syncProjectAiCounts = () => {};
    const htmlRoot = $('tabs').parentElement;
    htmlRoot.append(document.body);
    const header = document.createElement('header');
    const brand = element('div', 'launchpad', 'brand');
    brand.cloneNode = () => element('div', 'launchpad', 'brand');
    header.append(brand);
    const skip = element('a', 'skip', 'skip-link');
    document.body.append(header, skip);
  `);
  page.run(readConsoleScriptSync('static/shell.js'));

  const readPinned = () => JSON.parse(page.run(`JSON.stringify(
    [...document.querySelectorAll('.console-settings-nav a')].map(a => ({
      key: a.dataset.consoleNav,
      caption: (a.querySelector('span')?.textContent || a.textContent || '').trim(),
      href: a.href,
      current: a.getAttribute('aria-current'),
    }))
  )`));

  const readActiveNavKeys = () => JSON.parse(page.run(`JSON.stringify(
    [...document.querySelectorAll('#console-sidebar [data-console-nav][aria-current=page]')].map(a => a.dataset.consoleNav)
  )`));

  for (const role of ['super_admin', 'project_admin', 'member']) {
    page.run(`me = { id: 'u-${role}', role: '${role}', username: '${role}', csrf_token: 'csrf' };`);
    for (const [scopeLabel, repoExpr, routeHash, routeTab, expectedActive] of [
      ['all-projects overview', 'null', '#/projects', 'projects', ['projects']],
      ['all-projects agent-tokens', 'null', '#/identity/agent-tokens', 'identity', ['agent-tokens']],
      ['all-projects personal settings', 'null', '#/identity', 'identity', ['preferences']],
      ['single-project overview', "{ id: '101', full_name: 'owner/alpha' }", '#/projects/101/overview', 'project', ['overview']],
      ['single-project retained agent-tokens', "{ id: '101', full_name: 'owner/alpha' }", '#/identity/agent-tokens', 'identity', ['agent-tokens']],
      ['single-project retained personal settings', "{ id: '101', full_name: 'owner/alpha' }", '#/identity', 'identity', ['preferences']],
    ]) {
      page.run(`
        location.hash = ${JSON.stringify(routeHash)};
        tab = ${JSON.stringify(routeTab)};
        syncConsoleNavigation(${repoExpr});
      `);
      const pinned = readPinned();
      assert.deepEqual(
        pinned.map(({ key, caption, href }) => ({ key, caption, href })),
        [
          { key: 'agent-tokens', caption: 'Agent API 与 Skill', href: '#/identity/agent-tokens' },
          { key: 'preferences', caption: '个人设置', href: '#/identity' },
          { key: 'settings', caption: '系统设置', href: role === 'super_admin' ? '#/settings/access' : '#/settings/storage' },
        ],
        `${role} / ${scopeLabel} keeps Agent API 与 Skill permanently pinned above 个人设置 and 系统设置`,
      );
      assert.deepEqual(readActiveNavKeys(), expectedActive, `${role} / ${scopeLabel} highlights exact nav entry`);
    }
  }

  // English locale updates pinned labels in single-project scope without dropping the shortcut.
  page.run(`
    applyLocale('en', { persist: false, notify: false });
    location.hash = '#/identity/agent-tokens';
    tab = 'identity';
    syncConsoleNavigation({ id: '101', full_name: 'owner/alpha' });
  `);
  assert.deepEqual(
    readPinned().map(({ key, caption, current }) => ({ key, caption, current })),
    [
      { key: 'agent-tokens', caption: 'Agent API & Skill', current: 'page' },
      { key: 'preferences', caption: 'Personal settings', current: null },
      { key: 'settings', caption: 'System settings', current: null },
    ],
  );
});
