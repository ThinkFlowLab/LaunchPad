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
  // A tag may be pinned once; two tags of one image can overlap while consumers move from one to the other.
  const targets = entries.map(entry => entry.target);
  assert.equal(new Set(targets).size, targets.length, 'one pin per tag');
});

const mirrored = 'ghcr.io/thinkflowlab/mirror/', pins = new Map(entries.map(({ target, source }) => [mirrored + target, source.split('@')[1]]));
// A mirror reference with its digest, as consumers must write it.
const pinned = ref => { const [name, digest] = ref.split('@'); return pins.has(name) && pins.get(name) === digest; };

test('the Dockerfiles build only on mirrored bases, at the digests mirror.yml copies', () => {
  for (const file of ['control-plane', 'manager', 'project-computer', 'tunnel'].map(name => `docker/${name}.Dockerfile`)) {
    const text = readFileSync(file, 'utf8'), stages = new Set(), args = new Map();
    for (const [, name, value] of text.matchAll(/^ARG (\w+_IMAGE)=(\S+)$/gm)) {
      assert.ok(pinned(value), `${file}: ${name}=${value}`); args.set(name, value);
    }
    for (const [, from, stage] of text.matchAll(/^FROM (\S+)(?: AS (\S+))?$/gm)) {
      const arg = /^\$\{(\w+)\}$/.exec(from)?.[1];
      assert.ok(args.has(arg) || stages.has(from), `${file}: FROM ${from} is a pinned base or an earlier stage`);
      if (stage) stages.add(stage);
    }
    assert.ok(args.size > 0, `${file} names its bases`);
  }
});

test('Compose, the image builds and the tests pull third-party images only from the mirror', () => {
  const own = /^ghcr\.io\/thinkflowlab\/bot-[a-z-]+:(?:\$\{BOT_IMAGE_TAG:-latest\}|\$\{BOT_(?:WEBHOOK|TUNNEL)_IMAGE_TAG:-\$\{BOT_IMAGE_TAG:-latest\}\})$/;
  for (const file of ['docker/compose.yaml', 'docker/compose.node.yaml']) {
    for (const [name, service] of Object.entries(parse(readFileSync(file, 'utf8')).services))
      if (service.image) assert.ok(own.test(service.image) || pinned(service.image), `${file}: ${name} runs ${service.image}`);
  }
  // The BuildKit daemon of the image builds; jobs that only run imagetools start none.
  const images = read('images.yml'), release = read('release.yml');
  const buildx = steps => steps.find(step => step.uses?.startsWith('docker/setup-buildx-action@'));
  assert.ok(pinned(/^image=(\S+)$/.exec(buildx(images.jobs.image.steps).with['driver-opts'])?.[1] ?? ''), 'images.yml builds with the mirrored BuildKit');
  assert.equal(buildx(images.jobs.latest.steps).with.driver, 'docker');
  assert.equal(buildx(release.jobs.release.steps).with.driver, 'docker');
  assert.equal(nightly.jobs.images.needs, 'mirror', 'Nightly mirrors a new pin before it builds on it');
  // The tests' PostgreSQL and Node.js containers, including the Docker acceptance scripts.
  const exported = [...readFileSync('test/framework/images.mjs', 'utf8').matchAll(/^export const \w+ = '(\S+)';$/gm)].map(match => match[1]);
  assert.ok(exported.length >= 2 && exported.every(pinned), `test/framework/images.mjs: ${exported}`);
  for (const file of ['agent/pi-controller-docker', 'agent/review-dev-docker', 'identity/github-identity-docker', 'identity/installation-archive-docker'].map(name => `test/docker/${name}.mjs`))
    for (const [, image] of readFileSync(file, 'utf8').matchAll(/\bimage: *(\$\{[^}]*\}|[^\s,}]+)/g))
      assert.match(image, /^(?:\$\{\w+(?:\('[a-z-]+'\))?\}|image|nodeImage|postgresImage)$/, `${file}: image ${image}`);
});

const sha256 = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const upstream = '{"manifests":["upstream"]}';
const source = `docker.io/library/fixture:1.0@${sha256(upstream)}`, target = 'ghcr.io/thinkflowlab/mirror/fixture:1.0';
// inspect --raw prints the mirror's manifest (the file target) or fails when there is none; create copies the manifest
// named in copy (upstream unless a test changes it) to the mirror, after refusing as many times as the file refusals
// says. sleep only records its call.
const fake = `#!/bin/sh
fake=$(dirname "$0")
printf 'docker %s\\n' "$*" >> "$fake/calls.log"
case "$1 $2 $3" in
  "buildx imagetools inspect") [ "$4 $5" = "--raw ${target}" ] && [ -e "$fake/target" ] && cat "$fake/target" ;;
  "buildx imagetools create")
    left=$(cat "$fake/refusals")
    if [ "$left" -gt 0 ]; then echo $((left - 1)) > "$fake/refusals"; echo 'denied: permission_denied: write_package' >&2; exit 1; fi
    [ "$4 $5 $6" = "--tag ${target} ${source}" ] && cat "$fake/copy" > "$fake/target" ;;
  *) exit 2 ;;
esac
`;
const fakeSleep = `#!/bin/sh
printf 'sleep %s\\n' "$*" >> "$(dirname "$0")/calls.log"
`;

function copy(t, { onMain = true, mirrored, copied = upstream, refusals = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mirror-copy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), script = join(root, 'copy.sh');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), fake); chmodSync(join(bin, 'docker'), 0o755);
  writeFileSync(join(bin, 'sleep'), fakeSleep); chmodSync(join(bin, 'sleep'), 0o755);
  writeFileSync(join(bin, 'refusals'), String(refusals));
  writeFileSync(join(bin, 'calls.log'), ''); writeFileSync(join(bin, 'copy'), copied);
  if (mirrored !== undefined) writeFileSync(join(bin, 'target'), mirrored);
  writeFileSync(script, job.steps.find(step => step.name === 'Copy the pinned image').run);
  // Actions runs a bash step as `bash --noprofile --norc -eo pipefail {0}`.
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], { encoding: 'utf8', timeout: 30_000,
    env: { PATH: `${bin}:${process.env.PATH}`, SOURCE: source, TARGET: target, PUBLISH: String(onMain) } });
  const calls = readFileSync(join(bin, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean);
  const mirror = existsSync(join(bin, 'target')) ? readFileSync(join(bin, 'target'), 'utf8') : undefined;
  return { status: result.status, log: `${result.stdout}${result.stderr}`, creates: calls.filter(call => call.includes(' create ')),
    sleeps: calls.filter(call => call.startsWith('sleep ')), mirror };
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

// GHCR refused the first push to three new packages at once (write_package) while it linked them to the repository.
test('a refused copy is tried three times before the job fails', t => {
  const create = `docker buildx imagetools create --tag ${target} ${source}`;
  const retried = copy(t, { refusals: 2 });
  assert.equal(retried.status, 0, retried.log);
  assert.deepEqual(retried.creates, [create, create, create]);
  assert.deepEqual(retried.sleeps, ['sleep 20', 'sleep 40']);
  assert.equal(retried.mirror, upstream);
  const refused = copy(t, { refusals: 3 });
  assert.equal(refused.status, 1, refused.log);
  assert.equal(refused.creates.length, 3);
  assert.equal(refused.mirror, undefined);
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
