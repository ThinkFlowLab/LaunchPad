// Console sandbox tests for the experimental skill-candidate surface (static/project/skill-candidates.js).
//
// The red line under test: the default-off flag keeps the console clean — no candidates tab, no candidate
// view, and not a single request to a candidate endpoint — while the persistent toggle card stays reachable
// for super admins inside「角色与工作流 → 技能」bottom experimental fold.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/manager.js', 'static/roles.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
const walk = (node, visit) => { visit(node); for (const child of node.children || []) walk(child, visit); };
const findByTestId = (node, testid) => {
  let hit = null;
  walk(node, current => { if (!hit && current.dataset?.testid === testid) hit = current; });
  return hit;
};

const sampleSkills = [
  { id: 'console:101:deploy-ops', slug: 'deploy-ops', name: '部署运维', origin: 'console', latest_version: 2 },
  { id: 'builtin:pr-checklist', slug: 'pr-checklist', name: 'PR 检查清单', origin: 'builtin', latest_version: 1 },
];
const sampleCandidates = [
  { id: 'cand-1', repository_id: '101', skill_id: 'console:101:deploy-ops', slug: 'deploy-ops', skill_origin: 'console',
    base_version_id: 'console:101:deploy-ops@2', base_version: 2, name: '部署运维', description: '提案描述',
    status: 'draft', rejection_reason: null, file_count: 1, total_bytes: 120, content_hash: 'ab'.repeat(32),
    created_at: '2026-12-10T00:00:00Z', created_by: 'u-1', updated_at: '2026-12-10T00:00:00Z', updated_by: 'u-1' },
];

function rolesCandidateConsole({ flagOn = false, hash = '#/projects/101/roles?tab=library', onApi = null } = {}) {
  const calls = [];
  const page = loadConsole(scripts, (method, path, body) => {
    calls.push({ method, path, body });
    const custom = onApi?.(method, path, body);
    if (custom) return custom;
    if (method === 'GET' && path === '/api/repositories/101/roles') {
      return [200, { configured: true, configuration: { revision: 1, controller: { role: 'manager' }, roles: [] }, models: [] }];
    }
    if (method === 'GET' && path === '/api/repositories/101/skills?limit=100') {
      return [200, { skills: sampleSkills, total: 2, next_offset: null }];
    }
    return [200, {}];
  });
  page.run(`
    globalThis.structuredClone = v => JSON.parse(JSON.stringify(v));
    me = { id: 'u-1', role: 'super_admin', csrf_token: 'csrf'${flagOn ? ', eval_skill_candidates_ui: true' : ''} };
    current = { id: '101', section: 'roles', repository: { id: '101', full_name: 'acme/alpha', owner_id: 'owner-1' },
      policy: { enabled: 1 }, account: null, installed: null, environment: null, rules: null };
    renderToken = 1;
    location.hash = ${JSON.stringify(hash)};
  `);
  return { page, calls };
}

const drawRoles = async page => {
  page.run(`(() => { const out = rolesConsole(); $('project-page').replaceChildren(...out); return out; })()`);
  await settle();
  return page.run("$('project-page')");
};

test('flag off: roles page keeps its baseline tabs, never asks a candidate endpoint, and the toggle card stays reachable in skills fold', async () => {
  const { page, calls } = rolesCandidateConsole({ flagOn: false, hash: '#/projects/101/roles?tab=library' });
  assert.equal(page.run('skillCandidatesUiEnabled()'), false);
  const root = await drawRoles(page);
  const testIds = root.querySelector('.project-subtabs').querySelectorAll('[data-testid]').map(node => node.getAttribute('data-testid'));
  assert.deepEqual(testIds, ['roles-tab-team', 'roles-tab-manager', 'roles-tab-library']);
  const flagCard = findByTestId(root, 'admin-skill-candidates-flag');
  assert.ok(flagCard, 'the toggle card stays reachable while off');
  assert.match(textOf(flagCard), /实验版 · 研发中/);
  assert.match(textOf(flagCard), /已关闭（默认关闭）/);
  assert.match(textOf(flagCard), /latest_version/);
  assert.equal(findByTestId(root, 'admin-skill-candidates'), null);
  assert.deepEqual(calls.filter(call => call.path.includes('/candidates')).map(call => call.path), []);
});

test('flag off: a stale ?tab=skill-candidates address falls back to the team tab without candidate content', async () => {
  const { page } = rolesCandidateConsole({ flagOn: false, hash: '#/projects/101/roles?tab=skill-candidates' });
  const root = await drawRoles(page);
  assert.equal(root.querySelector('.project-subtabs [aria-current=page]')?.getAttribute('data-testid'), 'roles-tab-team');
  assert.equal(findByTestId(root, 'admin-skill-candidates'), null);
});

test('flag on: the candidates tab renders with the experimental banner, the skill picker and the list', async () => {
  const { page, calls } = rolesCandidateConsole({
    flagOn: true,
    hash: '#/projects/101/roles?tab=skill-candidates',
    onApi: (method, path) => {
      if (method === 'GET' && path === '/api/repositories/101/skills?limit=100') return [200, { skills: sampleSkills, total: 2, next_offset: null }];
      if (method === 'GET' && path.startsWith('/api/repositories/101/skills/console%3A101%3Adeploy-ops/candidates')) {
        return [200, { skill_id: 'console:101:deploy-ops', candidates: sampleCandidates, total: 1, next_offset: null }];
      }
      return null;
    },
  });
  const root = await drawRoles(page);
  assert.equal(root.querySelector('.project-subtabs [aria-current=page]')?.getAttribute('data-testid'), 'roles-tab-skill-candidates');
  const tab = findByTestId(root, 'admin-skill-candidates');
  assert.ok(tab);
  assert.match(textOf(tab), /实验版 · 研发中/);
  await settle();
  const listing = textOf(findByTestId(root, 'admin-skill-candidates-list'));
  assert.ok(listing.includes('部署运维'), 'candidate name renders');
  assert.ok(listing.includes('草稿'), 'status label renders');
  assert.ok(listing.includes('v2'), 'baseline version renders');
  const listCall = calls.find(call => call.path.includes('/candidates?'));
  assert.match(listCall.path, /skills\/console%3A101%3Adeploy-ops\/candidates/);
  assert.match(listCall.path, /status=|limit=50/);
});
