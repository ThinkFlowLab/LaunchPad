import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = [
  'static/app.js',
  'static/views.js',
  'static/channel-console.js',
  'static/agent-tokens.js',
  'static/identity.js',
];

const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');

test('#/identity/agent-tokens streamlines token creation without scope pickers, supports repeatable reveal/select into one-click prompt, and places manual docs last', async () => {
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
      expires_at: '2027-01-01T00:00:00.000Z',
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
      scopes: ['read', 'tasks', 'knowledge', 'board', 'config'],
      project_ids: null,
      expires_at: '2027-01-02T00:00:00.000Z',
      last_used_at: null,
      revoked_at: null,
      created_at: '2026-12-04T00:00:00.000Z',
      status: 'active',
      viewable: true,
    },
  ];

  let lastPostBody = null;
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
        projects: [{ id: '101', full_name: 'owner/alpha' }],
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
        scopes: ['read', 'tasks', 'knowledge', 'board', 'config'],
        project_ids: null,
        expires_at: '2027-01-05T00:00:00.000Z',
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
  `);

  await page.run('renderIdentity()');
  const layout = page.$('identity-panel').querySelector('.agent-tokens-layout');
  // 1. Order: tokens list + create -> one-click copy prompt -> manual setup docs last
  assert.equal(layout.children.length, 4);
  assert.equal(layout.children[0].dataset.testid, 'agent-tokens-manage-card');
  assert.equal(layout.children[1].dataset.testid, 'agent-paste-prompt-card');
  assert.equal(layout.children[2].dataset.testid, 'personal-jobs');
  assert.equal(layout.children[3].dataset.testid, 'agent-manual-guide-card');

  // 2. No scope or project checkboxes in create form
  const formCheckboxes = page.run(`$('identity-panel').querySelector('.agent-token-form').querySelectorAll('input').filter(i => i.type === 'checkbox').length`);
  assert.equal(formCheckboxes, 0);

  // 3. Auto-selects the first active viewable token (tok1) and populates the one-click prompt
  assert.ok(page.requests.includes('GET /api/identity/tokens/tok1/secret'));
  const initialPrompt = page.run(`$('identity-panel').querySelector('.agent-prompt-preview').textContent`);
  assert.ok(initialPrompt.includes(token1Secret), 'prompt auto-fills first active viewable token');
  assert.match(initialPrompt, /https:\/\/bot\.example\.test\/docs\/agent-bootstrap\.md/);
  assert.match(initialPrompt, /https:\/\/bot\.example\.test\/api\/agent\/v1\/whoami/);

  // 4. Repeatable inline view/hide on existing token
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok1').querySelectorAll('button').find(b => b.dataset.tokenAction === 'toggle').click()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(page.run(`$('identity-panel').querySelector('.agent-token-secret-inline').textContent`), token1Secret);
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok1').querySelectorAll('button').find(b => b.dataset.tokenAction === 'toggle').click()`);
  assert.equal(page.run(`$('identity-panel').querySelector('.agent-token-secret-inline')`), null);

  // 5. Clicking another existing token (tok2) fetches its secret and swaps it into the one-click prompt
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok2').querySelectorAll('button').find(b => b.dataset.tokenAction === 'select').click()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(page.requests.includes('GET /api/identity/tokens/tok2/secret'));
  const tok2Prompt = page.run(`$('identity-panel').querySelector('.agent-prompt-preview').textContent`);
  assert.ok(tok2Prompt.includes(token2Secret), 'selecting existing token fills its secret into prompt');

  // Switch Chinese -> English -> Chinese
  page.run(`$('identity-panel').querySelectorAll('.agent-prompt-lang button').find(b => b.dataset.promptLang === 'en').click()`);
  const enPrompt = page.run(`$('identity-panel').querySelector('.agent-prompt-preview').textContent`);
  assert.match(enPrompt, /Please connect to and operate my Launchpad instance at https:\/\/bot\.example\.test/);
  assert.ok(enPrompt.includes(token2Secret));
  page.run(`$('identity-panel').querySelectorAll('.agent-prompt-lang button').find(b => b.dataset.promptLang === 'zh').click()`);

  // 6. Creating a new token omits scopes/project_ids, reveals inline, and fills into the prompt
  await page.run(`(async () => {
    const form = $('identity-panel').querySelector('.agent-token-form');
    form.querySelector('input').value = 'My Local Agent';
    await form.listeners.submit[0]({ preventDefault() {} });
  })()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(lastPostBody.name, 'My Local Agent');
  assert.equal(lastPostBody.scopes, undefined);
  assert.equal(lastPostBody.project_ids, undefined);
  const tok3Prompt = page.run(`$('identity-panel').querySelector('.agent-prompt-preview').textContent`);
  assert.ok(tok3Prompt.includes(token3Secret), 'newly created token fills prompt automatically');
  assert.equal(page.run(`$('identity-panel').querySelector('.agent-token-secret-inline').textContent`), token3Secret);

  // Unchecking include-token strips plaintext token to placeholder
  page.run(`(() => {
    const cb = $('identity-panel').querySelector('.agent-prompt-toggle input');
    cb.checked = false;
    cb.listeners.change[0]();
  })()`);
  const redactedPrompt = page.run(`$('identity-panel').querySelector('.agent-prompt-preview').textContent`);
  assert.ok(!redactedPrompt.includes(token3Secret));
  assert.match(redactedPrompt, /<请替换为你的 bpat_\.\.\. 个人令牌>/);

  // 7. Manual docs section at bottom keeps doc links & snippets
  const manualText = textOf(layout.children[3]);
  assert.match(manualText, /手动接入与文档说明/);
  assert.match(manualText, /看板 OIDC 上传发现 JSON/);
  assert.match(manualText, /https:\/\/bot\.example\.test\/api\/agent\/v1\/mcp/);
  assert.match(manualText, /docs\/agent-skill\/SKILL\.md/);

  // 8. Deleting tok3 removes it completely from the list and falls back cleanly to tok1
  page.run(`$('identity-panel').querySelectorAll('.agent-token-row').find(r => r.dataset.tokenId === 'tok3').querySelectorAll('button').find(b => b.dataset.tokenAction === 'delete').click()`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(page.requests.includes('DELETE /api/identity/tokens/tok3'));
  assert.equal(page.run(`$('identity-panel').querySelectorAll('.agent-token-row').some(r => r.dataset.tokenId === 'tok3')`), false);
  assert.doesNotMatch(textOf(page.$('identity-panel')), /已撤销/);
});
