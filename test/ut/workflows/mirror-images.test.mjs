// mirror.yml copies pinned third-party images into ghcr.io/thinkflowlab/mirror. The first tests read the workflow file;
// the last ones run its copy step the way Actions runs it, with docker replaced on PATH, so the skip, copy and digest
// checks are exercised without a registry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const read = name => parse(readFileSync(`.github/workflows/${name}`, 'utf8'));
const mirror = read('mirror.yml'), nightly = read('nightly.yml');
const job = mirror.jobs.mirror, entries = job.strategy.matrix.include;

test('the mirror is copied on main only: after a change to the pins, by hand, and from Nightly', () => {
  assert.deepEqual(Object.keys(mirror.on).sort(), ['push', 'workflow_call', 'workflow_dispatch']);
  assert.deepEqual(mirror.on.push, { branches: ['main'], paths: ['.github/workflows/mirror.yml'] });
  assert.equal(job.env.PUBLISH, "${{ github.ref == 'refs/heads/main' }}");
  assert.equal(job.env.TARGET, 'ghcr.io/thinkflowlab/mirror/${{ matrix.target }}');
  const login = job.steps.find(step => step.uses?.startsWith('docker/login-action@'));
  assert.equal(login.if, "env.PUBLISH == 'true'");
  // imagetools runs on the docker driver, so the job itself starts no BuildKit container from Docker Hub.
  assert.equal(job.steps.find(step => step.uses?.startsWith('docker/setup-buildx-action@')).with.driver, 'docker');
  assert.equal(nightly.jobs.mirror.uses, './.github/workflows/mirror.yml');
  assert.equal(nightly.jobs.mirror.permissions.packages, 'write');
});

test('every mirrored image pins a fully qualified upstream digest under the same tag', () => {
  assert.ok(entries.length > 0);
  for (const { target, source } of entries) {
    const upstream = /^(?:docker\.io|ghcr\.io)\/[a-z0-9._/-]+:([A-Za-z0-9._-]+)@sha256:[0-9a-f]{64}$/.exec(source);
    assert.ok(upstream, `${target}: ${source} names a registry, a tag and a digest`);
    assert.match(target, /^[a-z0-9._-]+:[A-Za-z0-9._-]+$/);
    assert.equal(target.split(':')[1], upstream[1], `${target} keeps the upstream tag`);
  }
  const names = entries.map(entry => entry.target.split(':')[0]);
  assert.equal(new Set(names).size, names.length, 'one pin per image');
});

const sha256 = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const upstream = '{"manifests":["upstream"]}';
const source = `docker.io/library/fixture:1.0@${sha256(upstream)}`, target = 'ghcr.io/thinkflowlab/mirror/fixture:1.0';
// inspect --raw prints the mirror's manifest (the file target) or fails when there is none; create copies the manifest
// named in copy (upstream unless a test changes it) to the mirror.
const fake = `#!/bin/sh
fake=$(dirname "$0")
printf 'docker %s\\n' "$*" >> "$fake/calls.log"
case "$1 $2 $3" in
  "buildx imagetools inspect") [ "$4 $5" = "--raw ${target}" ] && [ -e "$fake/target" ] && cat "$fake/target" ;;
  "buildx imagetools create") [ "$4 $5 $6" = "--tag ${target} ${source}" ] && cat "$fake/copy" > "$fake/target" ;;
  *) exit 2 ;;
esac
`;

function copy(t, { onMain = true, mirrored, copied = upstream } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mirror-copy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), script = join(root, 'copy.sh');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), fake); chmodSync(join(bin, 'docker'), 0o755);
  writeFileSync(join(bin, 'calls.log'), ''); writeFileSync(join(bin, 'copy'), copied);
  if (mirrored !== undefined) writeFileSync(join(bin, 'target'), mirrored);
  writeFileSync(script, job.steps.find(step => step.name === 'Copy the pinned image').run);
  // Actions runs a bash step as `bash --noprofile --norc -eo pipefail {0}`.
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], { encoding: 'utf8', timeout: 30_000,
    env: { PATH: `${bin}:${process.env.PATH}`, SOURCE: source, TARGET: target, PUBLISH: String(onMain) } });
  const calls = readFileSync(join(bin, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean);
  const mirror = existsSync(join(bin, 'target')) ? readFileSync(join(bin, 'target'), 'utf8') : undefined;
  return { status: result.status, log: `${result.stdout}${result.stderr}`, creates: calls.filter(call => call.includes(' create ')), mirror };
}

test('a mirror that already has the pinned digest is not copied again', t => {
  const run = copy(t, { mirrored: upstream });
  assert.equal(run.status, 0, run.log);
  assert.match(run.log, /already has sha256:/);
  assert.deepEqual(run.creates, []);
});

test('on main a missing or outdated mirror is copied from the pinned upstream digest', t => {
  for (const mirrored of [undefined, '{"manifests":["older pin"]}']) {
    const run = copy(t, { mirrored });
    assert.equal(run.status, 0, run.log);
    assert.deepEqual(run.creates, [`docker buildx imagetools create --tag ${target} ${source}`]);
    assert.equal(run.mirror, upstream);
  }
});

test('a copy that ends with another digest fails the job', t => {
  const run = copy(t, { copied: '{"manifests":["rewritten"]}' });
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, new RegExp(`::error title=${target.replaceAll('.', '\\.')} has another digest::`));
});

test('another ref copies nothing and fails while the mirror lacks the pin', t => {
  const run = copy(t, { onMain: false });
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /::error title=.* is not mirrored::.*Only a run of main copies it/);
  assert.deepEqual(run.creates, []);
  assert.equal(copy(t, { onMain: false, mirrored: upstream }).status, 0, 'a mirrored pin is fine on any ref');
});
