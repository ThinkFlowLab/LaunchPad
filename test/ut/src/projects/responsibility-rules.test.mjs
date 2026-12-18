// The pure rules of project responsibilities (#55): what a component and an assignment may look like, which components
// an item's labels and paths put it in, and which people a decision goes to.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  componentMatches, foldKey, matchComponents, parseComponentsInput, parseOwnerInput, parseRolesInput, pathPrefixMatches, routeResponsibility,
} from '../../../../dist/projects/responsibility-rules.js';

const rejected = (fn, field, reason) => {
  try { fn(); assert.fail('accepted'); } catch (error) {
    assert.equal(error.status, 400); assert.equal(error.code, 'responsibility_invalid');
    assert.equal(error.field, field, reason); assert.equal(error.detail.reason, reason);
  }
};
const component = (overrides = {}) => ({ name: 'API', description: '', github_labels: [], path_prefixes: [], ...overrides });

test('a component draft is normalized, bounded and free of duplicates', () => {
  const parsed = parseComponentsInput({ revision: '3', components: [
    component({ name: '  API  ', description: '  the API  ', github_labels: [' API ', 'api', 'Bug'], path_prefixes: ['src/api/', 'src/api', 'docs/guide/'] }),
  ] });
  assert.equal(parsed.revision, '3');
  assert.deepEqual(parsed.components[0], {
    id: null, name: 'API', name_key: 'api', description: 'the API', github_labels: ['API', 'Bug'], path_prefixes: ['src/api', 'docs/guide'],
  });
  // The same name in another case is the same component; names that differ only by Unicode composition are the same name.
  assert.equal(foldKey('Cafe\u0301'), foldKey('café'));
  rejected(() => parseComponentsInput({ revision: '0', components: [component(), component({ name: 'api' })] }), 'components[1].name', 'duplicate_component_name');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ id: 'c1' }), component({ id: 'c1', name: 'Web' })] }), 'components[1].id', 'duplicate_component_id');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ name: '' })] }), 'components[0].name', 'name_length');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ name: 'x'.repeat(61) })] }), 'components[0].name', 'name_length');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ name: 'a\nb' })] }), 'components[0].name', 'name_control_character');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ description: 'x'.repeat(301) })] }), 'components[0].description', 'description_length');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ github_labels: Array(31).fill('l') })] }), 'components[0].github_labels', 'too_many_items');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ path_prefixes: Array(31).fill('p') })] }), 'components[0].path_prefixes', 'too_many_items');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ github_labels: ['x'.repeat(201)] })] }), 'components[0].github_labels[0]', 'label_length');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ path_prefixes: ['x'.repeat(201)] })] }), 'components[0].path_prefixes[0]', 'path_prefix_length');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ github_labels: ['  '] })] }), 'components[0].github_labels[0]', 'label_empty');
  rejected(() => parseComponentsInput({ revision: '0', components: [component({ color: 'red' })] }), 'components[0].color', 'unknown_field');
  rejected(() => parseComponentsInput({ revision: '0', components: Array(101).fill(component()) }), 'components', 'too_many_components');
  rejected(() => parseComponentsInput({ revision: '0', components: 'none' }), 'components', 'expected_array');
  rejected(() => parseComponentsInput({ revision: 0, components: [] }), 'revision', 'invalid_revision');
  rejected(() => parseComponentsInput({ revision: '01', components: [] }), 'revision', 'invalid_revision');
  rejected(() => parseComponentsInput({ revision: '0', components: [], extra: 1 }), 'extra', 'unknown_field');
});

test('a path prefix is a literal POSIX directory or file, matched at segment boundaries', () => {
  for (const [prefix, reason] of [['/etc', 'path_prefix_absolute'], ['src/../etc', 'path_prefix_segment'], ['./src', 'path_prefix_segment'],
    ['src//api', 'path_prefix_segment'], ['src/*', 'path_prefix_glob_or_regex'], ['src/[ab]', 'path_prefix_glob_or_regex'], ['src/a|b', 'path_prefix_glob_or_regex'],
    ['src/(a)', 'path_prefix_glob_or_regex'], ['src/a\\b', 'path_prefix_glob_or_regex'], ['src/^a', 'path_prefix_glob_or_regex'], ['', 'path_prefix_empty'], ['src/a\nb', 'path_prefix_control_character']]) {
    rejected(() => parseComponentsInput({ revision: '0', components: [component({ path_prefixes: [prefix] })] }), 'components[0].path_prefixes[0]', reason);
  }
  assert.equal(pathPrefixMatches('src/api', 'src/api'), true);
  assert.equal(pathPrefixMatches('src/api', 'src/api/handlers.ts'), true);
  assert.equal(pathPrefixMatches('src/api', './src/api/handlers.ts'), true);
  assert.equal(pathPrefixMatches('src/api', 'src/apiary/handlers.ts'), false);
  assert.equal(pathPrefixMatches('src/api', 'src'), false);
  assert.equal(pathPrefixMatches('src/api', 'other/src/api'), false);
  assert.equal(pathPrefixMatches('src/api', ''), false);
});

test('an item belongs to the components whose label it carries or whose path prefix it lies under', () => {
  const api = { id: 'c1', name: 'API', github_labels: ['api', 'Bug'], path_prefixes: ['src/api'] };
  const web = { id: 'c2', name: 'Web', github_labels: [], path_prefixes: ['web/'] };
  assert.equal(componentMatches(api, { labels: ['API'] }), true);
  assert.equal(componentMatches(api, { labels: ['bug'] }), true);
  assert.equal(componentMatches(api, { labels: ['bugfix'] }), false);
  assert.equal(componentMatches(api, { paths: ['src/api/x.ts'] }), true);
  assert.equal(componentMatches(web, { paths: ['web/app.js'] }), true);
  assert.equal(componentMatches(web, { paths: ['webapp/app.js'] }), false);
  assert.deepEqual(matchComponents([api, web], { labels: ['bug'], paths: ['web/app.js'] }).map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(matchComponents([api, web], { labels: [], paths: [] }), []);
  assert.deepEqual(matchComponents([api, web], {}), []);
});

test('roles and the Owner name people, not capabilities', () => {
  const roles = parseRolesInput({ revision: '1', architects: ['p2', 'p1', 'p2'], component_ses: [{ component_id: 'c1', principal_ids: ['p3'] }] });
  assert.deepEqual(roles.architects, ['p1', 'p2']);
  assert.deepEqual(roles.component_ses, [{ component_id: 'c1', principal_ids: ['p3'] }]);
  rejected(() => parseRolesInput({ revision: '1', architects: Array(21).fill('p') }), 'architects', 'too_many_items');
  rejected(() => parseRolesInput({ revision: '1', architects: [], component_ses: [{ component_id: 'c1', principal_ids: Array(21).fill('p') }] }), 'component_ses[0].principal_ids', 'too_many_items');
  rejected(() => parseRolesInput({ revision: '1', architects: [], component_ses: [{ component_id: 'c1' }, { component_id: 'c1', principal_ids: [] }] }), 'component_ses[1].component_id', 'duplicate_component_id');
  rejected(() => parseRolesInput({ revision: '1', architects: ['not a principal'] }), 'architects[0]', 'invalid_principal_id');
  rejected(() => parseRolesInput({ revision: '1', architects: [], component_ses: [{ component_id: 'c1', principal_ids: [], role: 'project_owner' }] }), 'component_ses[0].role', 'unknown_field');
  assert.deepEqual(parseOwnerInput({ revision: '7', principal_id: 'p1' }), { revision: '7', principal_id: 'p1' });
  rejected(() => parseOwnerInput({ revision: '7' }), 'principal_id', 'invalid_principal_id');
  rejected(() => parseOwnerInput({ revision: '7', principal_id: 'p1', clear: true }), 'clear', 'unknown_field');
});

test('routing takes the first layer with an eligible person, and that layer shares the item (#55 §3.3)', () => {
  const person = (principal_id, eligible = true) => ({ principal_id, eligible });
  const base = {
    explicit_assignee: null,
    components: [{ id: 'c1', name: 'API' }],
    architecture_required: false,
    component_ses: [{ component_id: 'c1', principal_id: 'se-2', eligible: true }, { component_id: 'c1', principal_id: 'se-1', eligible: true }, { component_id: 'c2', principal_id: 'se-3', eligible: true }],
    architects: [person('arch-1')],
    owner: person('owner'),
  };
  assert.deepEqual(routeResponsibility(base), { reason_code: 'component_se', principal_ids: ['se-1', 'se-2'], component_id: 'c1' });
  // An explicit assignee wins over everyone; an ineligible one is skipped, not a blocker.
  assert.deepEqual(routeResponsibility({ ...base, explicit_assignee: person('assignee') }), { reason_code: 'explicit_assignee', principal_ids: ['assignee'], component_id: null });
  assert.deepEqual(routeResponsibility({ ...base, explicit_assignee: person('assignee', false) }), { reason_code: 'component_se', principal_ids: ['se-1', 'se-2'], component_id: 'c1' });
  // SEs answer only for a single component and only outside an architecture decision.
  assert.deepEqual(routeResponsibility({ ...base, components: [{ id: 'c1', name: 'API' }, { id: 'c2', name: 'Web' }] }), { reason_code: 'architect', principal_ids: ['arch-1'], component_id: null });
  assert.deepEqual(routeResponsibility({ ...base, architecture_required: true }), { reason_code: 'architect', principal_ids: ['arch-1'], component_id: null });
  // An ineligible holder keeps the row but is never routed to.
  assert.deepEqual(routeResponsibility({ ...base, component_ses: [{ component_id: 'c1', principal_id: 'se-1', eligible: false }] }), { reason_code: 'architect', principal_ids: ['arch-1'], component_id: null });
  assert.deepEqual(routeResponsibility({ ...base, component_ses: [], architects: [person('arch-1', false), person('arch-2')] }), { reason_code: 'architect', principal_ids: ['arch-2'], component_id: null });
  assert.deepEqual(routeResponsibility({ ...base, component_ses: [], architects: [] }), { reason_code: 'owner_fallback', principal_ids: ['owner'], component_id: null });
  assert.deepEqual(routeResponsibility({ ...base, component_ses: [], architects: [], owner: person('owner', false) }), { reason_code: 'unassigned', principal_ids: [], component_id: null });
  assert.deepEqual(routeResponsibility({}), { reason_code: 'unassigned', principal_ids: [], component_id: null });
  // Everyone of a layer shares one item; nobody is listed twice.
  assert.deepEqual(routeResponsibility({ ...base, component_ses: [], architects: [person('arch-2'), person('arch-1'), person('arch-1')] }).principal_ids, ['arch-1', 'arch-2']);
});
