import test from 'node:test';
import assert from 'node:assert/strict';
import { isDirtyPath } from '../../../../dist/github/git-push.js';

test('isDirtyPath exempts single- and multi-segment .env template filenames and normal paths', () => {
  for (const allowed of [
    '.env.example',
    '.env.sample',
    '.env.template',
    '.env.docker.example',
    '.env.local.example',
    '.env.prod.template',
    'deploy/.env.prod.template',
    'apps/desktop/.env.ci.sample',
    'infra/staging/.env.us-east_1.docker.example',
    '.ENV.Docker.Example',
    '/.env.docker.example',
    'src/app.ts',
    '.envrc',
    '.environment',
    'docs/env.example.md',
    'ssh/id_rsa.pub',
    'ssh/id_ed25519.pub',
    'src/pem_utils.ts',
    'src/key_store.ts',
    '',
  ]) {
    assert.equal(isDirtyPath(allowed), false, `expected allowed path: ${JSON.stringify(allowed)}`);
  }
});

test('isDirtyPath blocks real .env files, non-template .env variants, directory bypasses, and other dirty segments', () => {
  for (const blocked of [
    // Real .env files and non-template variants
    '.env',
    'deploy/.env',
    '.ENV',
    '.env.',
    '.env.local',
    '.env.docker',
    '.env.production',
    '.env.development',
    '.env.example.bak',
    '.env.example.local',
    '.env.docker.example.local',
    '.env.docker.example.bak',
    '.env.sample.secret',
    '.env.template.prod',
    '.env..example',
    '.env.docker..example',
    '.env. .example',
    '.env.foo@bar.example',
    '.env.example ',
    '.env.example\n',
    // Directory segment bypasses (POSIX and backslash-separated)
    '.env/secret',
    '.env.example/secret',
    '.env.docker.example/secret',
    'config/.env.prod.template/db.txt',
    '.env.docker.example/',
    '.env.docker.example/.',
    '.env.docker.example/.env.example',
    '.env.docker.example\\secret',
    'config\\.env.local\\a.txt',
    // Always-blocked segments at any path depth (including combined with allowed templates)
    '.DS_Store',
    'src/.DS_Store',
    '.DS_Store/foo',
    '.ds_store',
    'node_modules',
    'node_modules/pkg/index.js',
    'apps/web/node_modules/.env.docker.example',
    'id_rsa',
    '.ssh/id_rsa',
    'id_ed25519',
    'keys/ID_ED25519',
    'id_rsa/.env.example',
    'deploy/key.pem',
    'tls/server.key',
    'certs.pem/readme.md',
    'certs.key/.env.docker.example',
    '.env.key',
    '.env.pem',
  ]) {
    assert.equal(isDirtyPath(blocked), true, `expected blocked dirty path: ${JSON.stringify(blocked)}`);
  }
});
