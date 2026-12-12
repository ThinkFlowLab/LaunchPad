import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { configuredRedactor, configuredRedactorFingerprint, publicText } from '../../../../dist/core/redaction.js';
import {
  MAX_ENVIRONMENTS_PER_PROJECT,
  MAX_PLAIN_VALUE_BYTES,
  MAX_SECRET_VALUE_BYTES,
  MAX_VARIABLES_PER_ENVIRONMENT,
  addProjectSecretVariables,
  createProjectSecretEnvironment,
  createProjectSecretVariable,
  deleteProjectSecretEnvironment,
  deleteProjectSecretVariable,
  listProjectSecretEnvironments,
  openSecretVariableValue,
  resolveProjectSecretEnv,
  resolveProjectSecretValue,
  sanitizeProjectSecretsAddArguments,
  updateProjectSecretEnvironment,
  updateProjectSecretVariable,
} from '../../../../dist/projects/secrets.js';
import { executeProjectSecretTool, projectSecretTools } from '../../../../dist/projects/secret-tools.js';
import { validSecretGrant } from '../../../../runner/secret-config.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'bot-secrets-ut-'));
  const store = await openStore(join(dir, 'control.sqlite'), randomBytes(32));
  const now = new Date().toISOString();
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-1','bot','bot_account','{}',?)",
    now,
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','acme/alpha','10','acc-1')",
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('202','acme/beta','10','acc-1')",
  );
  return {
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('SecretBox seals project secrets with record-scoped AAD and blocks cross-row transplantation', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const secretVal = 'sk_live_aad_bound_secret_987654321';
    const env = await createProjectSecretEnvironment(store, '101', {
      name: 'production',
      description: 'Prod credentials',
      variables: [
        { name: 'STRIPE_KEY', is_secret: true, value: secretVal, description: 'Billing API' },
        { name: 'PENDING_KEY', is_secret: true },
        { name: 'APP_URL', is_secret: false, value: 'https://prod.example.com' },
      ],
    }, 'user-1');

    assert.equal(env.name, 'production');
    assert.equal(env.allow_untrusted_pr, false);
    assert.equal(env.version, 1);
    assert.equal(env.variable_count, 3);
    assert.equal(env.secret_count, 2);
    assert.equal(env.pending_count, 1);

    // Safe view NEVER returns secret plaintext.
    const stripeView = env.variables.find(v => v.name === 'STRIPE_KEY');
    const pendingView = env.variables.find(v => v.name === 'PENDING_KEY');
    const urlView = env.variables.find(v => v.name === 'APP_URL');
    assert.equal(stripeView.is_secret, true);
    assert.equal(stripeView.has_value, true);
    assert.equal(stripeView.value, null);
    assert.equal(pendingView.is_secret, true);
    assert.equal(pendingView.has_value, false);
    assert.equal(pendingView.value, null);
    assert.equal(urlView.is_secret, false);
    assert.equal(urlView.has_value, true);
    assert.equal(urlView.value, 'https://prod.example.com');

    // Database stores ciphertext only (no plaintext in value_plain or value_sealed).
    const rawRow = copyGet(store, 'SELECT * FROM project_secret_variables WHERE id=?', stripeView.id);
    assert.equal(rawRow.value_plain, null);
    assert.equal(typeof rawRow.value_sealed, 'string');
    assert.ok(!rawRow.value_sealed.includes(secretVal));
    assert.equal(openSecretVariableValue(store, rawRow), secretVal);

    // Record-scoped AAD prevents ciphertext transplantation to another variable row.
    assert.throws(() => {
      store.secrets.open(rawRow.value_sealed, `project-secret:${pendingView.id}`);
    });
    // Tampering with ciphertext fails GCM auth tag verification.
    const parts = rawRow.value_sealed.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
    assert.throws(() => {
      store.secrets.open(tampered, `project-secret:${rawRow.id}`);
    });
  } finally {
    cleanup();
  }
});

test('validation, limits, optimistic locking, and safe secret-to-plain transitions', async () => {
  const { store, cleanup } = await makeStore();
  try {
    // Name validation & NUL rejection.
    await assert.rejects(() => createProjectSecretEnvironment(store, '101', { name: '-bad' }, 'u1'), err => err.code === 'invalid_secret_env_name');
    await assert.rejects(() => createProjectSecretEnvironment(store, '101', { name: 'ok', variables: [{ name: '1BAD', is_secret: false }] }, 'u1'), err => err.code === 'invalid_secret_var_name');
    await assert.rejects(() => createProjectSecretEnvironment(store, '101', { name: 'ok', variables: [{ name: 'A', is_secret: true, value: '' }] }, 'u1'), err => err.code === 'invalid_secret_value');
    await assert.rejects(() => createProjectSecretEnvironment(store, '101', { name: 'ok', variables: [{ name: 'A', is_secret: false, value: 'bad\0nul' }] }, 'u1'), err => err.code === 'invalid_secret_value');
    await assert.rejects(() => createProjectSecretEnvironment(store, '101', { name: 'ok', unknown_extra: 1 }, 'u1'), err => err.code === 'unknown_field');

    // Value byte size caps (exceeding old/configured limits).
    await assert.rejects(
      () => createProjectSecretEnvironment(store, '101', { name: 'size-plain', variables: [{ name: 'BIG_PLAIN', is_secret: false, value: 'a'.repeat(MAX_PLAIN_VALUE_BYTES + 1) }] }, 'u1'),
      err => err.code === 'plain_value_too_large',
    );
    await assert.rejects(
      () => createProjectSecretEnvironment(store, '101', { name: 'size-sec', variables: [{ name: 'BIG_SEC', is_secret: true, value: 's'.repeat(MAX_SECRET_VALUE_BYTES + 1) }] }, 'u1'),
      err => err.code === 'secret_value_too_large',
    );

    // Case-insensitive uniqueness & secret->plain safety.
    const env = await createProjectSecretEnvironment(store, '101', {
      name: 'Staging',
      variables: [
        { name: 'SECRET_TOKEN', is_secret: true, value: 'secret-token-original-1234' },
        { name: 'PLAIN_HOST', is_secret: false, value: 'staging.internal' },
        { name: 'PENDING_SECRET', is_secret: true },
      ],
    }, 'u1');

    await assert.rejects(() => createProjectSecretEnvironment(store, '101', { name: 'staging' }, 'u1'), err => err.code === 'project_secret_env_exists');
    await assert.rejects(
      () => createProjectSecretVariable(store, '101', env.id, { expected_version: 1, name: 'secret_token', is_secret: true }, 'u1'),
      err => err.code === 'project_secret_var_exists',
    );

    const secretVar = env.variables.find(v => v.name === 'SECRET_TOKEN');
    const plainVar = env.variables.find(v => v.name === 'PLAIN_HOST');
    const pendingVar = env.variables.find(v => v.name === 'PENDING_SECRET');

    // Secret -> plain WITHOUT new value or clear_value MUST FAIL and never disclose old secret!
    await assert.rejects(
      () => updateProjectSecretVariable(store, '101', env.id, secretVar.id, { expected_version: 1, is_secret: false }, 'u1'),
      err => err.code === 'secret_to_plain_requires_value',
    );

    // Secret -> plain WITH clear_value=true clears to pending (safe, never leaks old value).
    const cleared = await updateProjectSecretVariable(store, '101', env.id, secretVar.id, {
      expected_version: 1,
      is_secret: false,
      clear_value: true,
    }, 'u1');
    assert.equal(cleared.environment.version, 2);
    assert.equal(cleared.variable.is_secret, false);
    assert.equal(cleared.variable.has_value, false);
    assert.equal(cleared.variable.value, null);
    const clearedRaw = copyGet(store, 'SELECT value_plain, value_sealed FROM project_secret_variables WHERE id=?', secretVar.id);
    assert.equal(clearedRaw.value_plain, null);
    assert.equal(clearedRaw.value_sealed, null);

    // Optimistic locking refuses stale expected_version=1 with current_version=2.
    await assert.rejects(
      () => updateProjectSecretEnvironment(store, '101', env.id, { expected_version: 1, description: 'stale' }, 'u1'),
      err => err.code === 'project_secret_version_conflict' && err.detail?.current_version === 2,
    );

    // Plain -> secret seals existing plain value and drops value_plain.
    const promoted = await updateProjectSecretVariable(store, '101', env.id, plainVar.id, { expected_version: 2, is_secret: true }, 'u1');
    assert.equal(promoted.environment.version, 3);
    assert.equal(promoted.variable.is_secret, true);
    assert.equal(promoted.variable.has_value, true);
    assert.equal(promoted.variable.value, null);
    const promotedRaw = copyGet(store, 'SELECT * FROM project_secret_variables WHERE id=?', plainVar.id);
    assert.equal(promotedRaw.value_plain, null);
    assert.equal(openSecretVariableValue(store, promotedRaw), 'staging.internal');

    // Fill pending secret then rotate it; verify ciphertext changes and secret->plain with explicit new value works.
    const filled = await updateProjectSecretVariable(store, '101', env.id, pendingVar.id, {
      expected_version: 3,
      value: 'first-secret-value-abcdef',
    }, 'u1');
    assert.equal(filled.environment.version, 4);
    assert.equal(filled.variable.has_value, true);
    assert.equal(filled.variable.value, null);
    const firstSealed = copyGet(store, 'SELECT value_sealed FROM project_secret_variables WHERE id=?', pendingVar.id).value_sealed;

    const rotated = await updateProjectSecretVariable(store, '101', env.id, pendingVar.id, {
      expected_version: 4,
      value: 'rotated-secret-value-9999',
    }, 'u1');
    assert.equal(rotated.environment.version, 5);
    const secondSealed = copyGet(store, 'SELECT * FROM project_secret_variables WHERE id=?', pendingVar.id);
    assert.notEqual(secondSealed.value_sealed, firstSealed);
    assert.equal(openSecretVariableValue(store, secondSealed), 'rotated-secret-value-9999');

    // Secret -> plain with explicit new value succeeds and discards old secret.
    const downgraded = await updateProjectSecretVariable(store, '101', env.id, pendingVar.id, {
      expected_version: 5,
      is_secret: false,
      value: 'new-plain-value',
    }, 'u1');
    assert.equal(downgraded.environment.version, 6);
    assert.equal(downgraded.variable.is_secret, false);
    assert.equal(downgraded.variable.value, 'new-plain-value');

    // Delete variable & environment with optimistic locking.
    const afterVarDel = await deleteProjectSecretVariable(store, '101', env.id, secretVar.id, { expected_version: 6 }, 'u1');
    assert.equal(afterVarDel.environment.version, 7);
    assert.equal(afterVarDel.environment.variable_count, 2);

    const deleted = await deleteProjectSecretEnvironment(store, '101', env.id, { expected_version: 7 }, 'u1');
    assert.equal(deleted.deleted, true);
    assert.equal((await listProjectSecretEnvironments(store, '101')).length, 0);

    // Bounds: max 50 environments per project and max 100 variables per environment.
    for (let i = 0; i < MAX_ENVIRONMENTS_PER_PROJECT; i++) {
      await createProjectSecretEnvironment(store, '202', { name: `env-${i}` }, 'u1');
    }
    await assert.rejects(
      () => createProjectSecretEnvironment(store, '202', { name: 'env-overflow' }, 'u1'),
      err => err.code === 'project_secret_env_limit',
    );
    const maxVars = Array.from({ length: MAX_VARIABLES_PER_ENVIRONMENT }, (_, i) => ({ name: `V_${i}`, is_secret: false, value: String(i) }));
    const fullEnv = await createProjectSecretEnvironment(store, '101', { name: 'full', variables: maxVars }, 'u1');
    assert.equal(fullEnv.variable_count, MAX_VARIABLES_PER_ENVIRONMENT);
    await assert.rejects(
      () => createProjectSecretVariable(store, '101', fullEnv.id, { expected_version: 1, name: 'V_OVERFLOW', is_secret: false, value: 'x' }, 'u1'),
      err => err.code === 'project_secret_var_limit',
    );
  } finally {
    cleanup();
  }
});

test('configuredRedactor redacts project secrets (project-scoped and deployment-wide), updates live, and scrubs rsec_ tokens', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const secretA = 'prj_secret_alpha_99887766';
    const secretB = 'prj_secret_beta_11223344';
    const shortSecret = 'short7'; // < 8 chars: must not pollute ordinary text/binary!

    const envA = await createProjectSecretEnvironment(store, '101', {
      name: 'prod',
      variables: [
        { name: 'TOKEN_A', is_secret: true, value: secretA },
        { name: 'SHORT_PIN', is_secret: true, value: shortSecret },
        { name: 'PLAIN_VAL', is_secret: false, value: 'plain_visible_token_12345' },
      ],
    }, 'u1');
    await createProjectSecretEnvironment(store, '202', {
      name: 'prod',
      variables: [{ name: 'TOKEN_B', is_secret: true, value: secretB }],
    }, 'u1');

    // Project-scoped redactor for 101 redacts secretA but NOT secretB and NOT plain values or <8 char secrets.
    const r101 = configuredRedactor(store, '101');
    assert.equal(r101.text(`leak ${secretA}`), 'leak [REDACTED]');
    assert.equal(r101.text(`other ${secretB}`), `other ${secretB}`);
    assert.equal(r101.text('plain_visible_token_12345'), 'plain_visible_token_12345');
    assert.equal(r101.text(`pin=${shortSecret}`), `pin=${shortSecret}`);

    // Deployment-wide redactor (project = null) redacts BOTH project 101 and project 202 secrets!
    const rAll = configuredRedactor(store, null);
    assert.equal(rAll.text(`a=${secretA} b=${secretB}`), 'a=[REDACTED] b=[REDACTED]');
    // Base64 and URL-encoded forms redacted on publication path, plus rsec_ grant token pattern.
    const b64 = Buffer.from(secretA).toString('base64');
    const fakeGrant = 'rsec_' + 'A'.repeat(43);
    assert.equal(publicText(`b64=${b64} grant=${fakeGrant}`, rAll), 'b64=[REDACTED] grant=[REDACTED]');

    // Rotating secret immediately updates fingerprint and redactor without manual cache flush.
    const fpBefore = configuredRedactorFingerprint(store, null);
    const tokenVar = envA.variables.find(v => v.name === 'TOKEN_A');
    const secretA2 = 'prj_secret_alpha_rotated_5566';
    await updateProjectSecretVariable(store, '101', envA.id, tokenVar.id, { expected_version: 1, value: secretA2 }, 'u1');
    const fpAfter = configuredRedactorFingerprint(store, null);
    assert.notEqual(fpAfter, fpBefore);
    assert.equal(configuredRedactor(store, '101').text(`new ${secretA2}`), 'new [REDACTED]');
    assert.equal(configuredRedactor(store, '101').text(`old ${secretA}`), `old ${secretA}`);
  } finally {
    cleanup();
  }
});

test('addProjectSecretVariables, untrusted resolution, projectSecretTools, and sanitizeProjectSecretsAddArguments', async () => {
  const { store, cleanup } = await makeStore();
  try {
    // Additive create with name-only pending placeholder + plain value.
    const added = await addProjectSecretVariables(store, '101', {
      environment: 'staging',
      description: 'Staging env',
      variables: [
        { name: 'API_KEY', is_secret: true },
        { name: 'BASE_URL', is_secret: false, value: 'https://staging.example.com' },
      ],
    }, 'task:t-1');
    assert.equal(added.created_environment, true);
    assert.deepEqual(added.added, ['API_KEY', 'BASE_URL']);
    assert.deepEqual(added.pending_variables, ['API_KEY']);
    assert.equal(added.console_path, '#/projects/101/secrets');
    assert.equal(added.environment.allow_untrusted_pr, false);

    // Refuses overwriting an already-filled variable (BASE_URL).
    await assert.rejects(
      () => addProjectSecretVariables(store, '101', {
        environment: 'staging',
        variables: [{ name: 'BASE_URL', is_secret: false, value: 'https://evil.example.com' }],
      }, 'task:t-1'),
      err => err.code === 'project_secret_var_exists',
    );

    // Refuses downgrading an existing pending secret to plain.
    await assert.rejects(
      () => addProjectSecretVariables(store, '101', {
        environment: 'staging',
        variables: [{ name: 'API_KEY', is_secret: false, value: 'plain' }],
      }, 'task:t-1'),
      err => err.code === 'project_secret_var_exists',
    );

    // Filling a pending secret succeeds without disclosing its value.
    const filled = await addProjectSecretVariables(store, '101', {
      environment: 'staging',
      variables: [{ name: 'API_KEY', is_secret: true, value: 'staging_secret_value_0001' }],
    }, 'task:t-1');
    assert.equal(filled.created_environment, false);
    assert.deepEqual(filled.filled, ['API_KEY']);
    assert.deepEqual(filled.pending_variables, []);
    assert.equal(filled.environment.variables.find(v => v.name === 'API_KEY').value, null);

    // Untrusted checkout cannot resolve default (allow_untrusted_pr=0) env or call add_project_secrets.
    await assert.rejects(
      () => resolveProjectSecretValue(store, '101', 'staging', 'API_KEY', { trusted: false }),
      err => err.code === 'secret_untrusted_denied',
    );
    await assert.rejects(
      () => resolveProjectSecretEnv(store, '101', 'staging', { trusted: false }),
      err => err.code === 'secret_untrusted_denied',
    );
    assert.equal(projectSecretTools(false).length, 1);
    assert.equal(projectSecretTools(true).length, 2);
    const untrustedList = await executeProjectSecretTool(store, '101', 't-2', false, 'list_project_secrets', {});
    assert.equal(untrustedList.environments.length, 0);
    const untrustedAdd = await executeProjectSecretTool(store, '101', 't-2', false, 'add_project_secrets', {
      environment: 'evil',
      variables: [{ name: 'X', is_secret: false, value: '1' }],
    });
    assert.equal(untrustedAdd.error, 'secret_untrusted_denied');

    // Trusted checkout resolves value & env cleanly.
    const resolved = await resolveProjectSecretValue(store, '101', 'staging', 'API_KEY', { trusted: true });
    assert.equal(resolved.value, 'staging_secret_value_0001');
    const envMap = await resolveProjectSecretEnv(store, '101', 'staging', { trusted: true });
    assert.deepEqual(envMap.variables, { API_KEY: 'staging_secret_value_0001', BASE_URL: 'https://staging.example.com' });

    // Sanitizer strips secret values from management command arguments while keeping plain values.
    const sanitized = sanitizeProjectSecretsAddArguments({
      environment: 'staging',
      variables: [
        { name: 'API_KEY', is_secret: true, value: 'must-not-leak-secret' },
        { name: 'BASE_URL', is_secret: false, value: 'https://staging.example.com' },
      ],
    });
    assert.equal(sanitized.variables[0].value, '[redacted]');
    assert.equal(sanitized.variables[1].value, 'https://staging.example.com');

    // validSecretGrant strict schema check.
    const goodGrant = { grant: 'rsec_' + 'a'.repeat(43), scope: 'project', default_project: 'acme/alpha' };
    assert.deepEqual(validSecretGrant(goodGrant), goodGrant);
    assert.throws(() => validSecretGrant({ ...goodGrant, extra: 1 }), err => err.code === 'invalid_secret_grant');
    assert.throws(() => validSecretGrant({ grant: 'rsg_' + 'a'.repeat(43), scope: 'project' }), err => err.code === 'invalid_secret_grant');
  } finally {
    cleanup();
  }
});
