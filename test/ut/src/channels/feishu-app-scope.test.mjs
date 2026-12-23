import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applicationAllowsTenant,
  applicationTenants,
  normalizeOwnerTenants,
} from '../../../../dist/channels/applications.js';
import { multiTenantScope } from '../../../../dist/identity/authorization.js';

test('normalizeOwnerTenants trims, deduplicates and sorts tenant IDs', () => {
  assert.deepEqual(
    normalizeOwnerTenants([' github.com:20 ', 'github.com:10', '', '   ', 'github.com:20']),
    ['github.com:10', 'github.com:20'],
  );
  assert.deepEqual(normalizeOwnerTenants([]), []);
});

test('applicationTenants resolves platform-wide, single-org, multi-org and legacy fallback cleanly', () => {
  assert.deepEqual(applicationTenants(null), []);
  assert.deepEqual(applicationTenants({ owner_tenant: '', owner_tenants: '[]' }), []);
  assert.deepEqual(applicationTenants({ owner_tenant: 'github.com:10', owner_tenants: '[]' }), ['github.com:10']);
  assert.deepEqual(
    applicationTenants({ owner_tenant: 'github.com:10', owner_tenants: '["github.com:20","github.com:10","github.com:20"]' }),
    ['github.com:10', 'github.com:20'],
  );
  assert.deepEqual(
    applicationTenants({ owner_tenant: '', owner_tenants: ['github.com:30', 'github.com:10'] }),
    ['github.com:10', 'github.com:30'],
  );
});

test('applicationTenants fails closed on malformed or invalid owner_tenants instead of degrading to platform-wide', () => {
  for (const bad of ['not-json', '{}', '[123]', '[""]', '["github.com:10",""]', 'null']) {
    const tenants = applicationTenants({ owner_tenant: '', owner_tenants: bad });
    assert.ok(tenants.length > 0, `expected non-empty fail-closed result for ${bad}`);
    assert.equal(applicationAllowsTenant({ owner_tenant: '', owner_tenants: bad }, 'github.com:10'), false);
    assert.equal(applicationAllowsTenant({ owner_tenant: '', owner_tenants: bad }, ''), false);
    assert.equal(applicationAllowsTenant({ owner_tenant: '', owner_tenants: bad }, null), false);
    // When legacy owner_tenant is also present, falls back to that tenant instead of platform-wide.
    assert.deepEqual(applicationTenants({ owner_tenant: 'github.com:10', owner_tenants: bad }), ['github.com:10']);
    assert.equal(applicationAllowsTenant({ owner_tenant: 'github.com:10', owner_tenants: bad }, 'github.com:10'), true);
    assert.equal(applicationAllowsTenant({ owner_tenant: 'github.com:10', owner_tenants: bad }, 'github.com:20'), false);
  }
});

test('applicationAllowsTenant enforces allowlist membership', () => {
  const platform = { owner_tenant: '', owner_tenants: '[]' };
  assert.equal(applicationAllowsTenant(platform, 'github.com:10'), true);
  assert.equal(applicationAllowsTenant(platform, null), true);

  const multi = { owner_tenant: 'github.com:10', owner_tenants: '["github.com:10","github.com:20"]' };
  assert.equal(applicationAllowsTenant(multi, 'github.com:10'), true);
  assert.equal(applicationAllowsTenant(multi, 'github.com:20'), true);
  assert.equal(applicationAllowsTenant(multi, 'github.com:30'), false);
  assert.equal(applicationAllowsTenant(multi, ''), false);
  assert.equal(applicationAllowsTenant(multi, null), false);
});

test('multiTenantScope returns a stable order-independent scope key', () => {
  const a = multiTenantScope(['github.com:20', 'github.com:10', 'github.com:20']);
  const b = multiTenantScope(['github.com:10', 'github.com:20']);
  const c = multiTenantScope(['github.com:10', 'github.com:30']);
  assert.match(a, /^tenants:[a-f0-9]{16,}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});
