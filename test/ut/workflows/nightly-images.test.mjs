// Docker images are built only by Nightly: pull requests, the merge queue and pushes to main build none. A Nightly run of
// main publishes the sha-<12-character commit> images and then moves latest; release.yml only tags images Nightly
// already published. The first tests read the workflow files; the last ones run the release job's wait step the way
// Actions runs it, with git, gh, docker and sleep replaced on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const dir = '.github/workflows', read = name => parse(readFileSync(`${dir}/${name}`, 'utf8'));
const images = read('images.yml'), nightly = read('nightly.yml'), release = read('release.yml');
const onMain = "github.ref == 'refs/heads/main'";
// Workspace tests have no GITHUB_REPOSITORY; Actions sets it to the current owner/repository, so a future repository
// rename or move fails here instead of only in the Nightly image push.
const [repositoryOwner, repositoryName] = (process.env.GITHUB_REPOSITORY || 'ThinkFlowLab/LaunchPad').split('/');
if (!repositoryOwner || !repositoryName) throw new Error(`GITHUB_REPOSITORY must be owner/repository, got ${process.env.GITHUB_REPOSITORY}`);
const namespace = `ghcr.io/${repositoryOwner.toLowerCase()}`, sourceUrl = `https://github.com/${repositoryOwner}/${repositoryName}`;

test('only Nightly builds the images, and only a run of main publishes them', () => {
  assert.deepEqual(Object.keys(images.on), ['workflow_call'], 'images.yml has no push, pull_request or merge_group trigger');
  const input = images.on.workflow_call.inputs.publish;
  assert.equal(input.type, 'boolean'); assert.equal(input.default, false, 'a caller that says nothing only builds');
  const callers = readdirSync(dir).filter(name => /\.ya?ml$/.test(name))
    .filter(name => Object.values(read(name).jobs ?? {}).some(job => job.uses === './.github/workflows/images.yml'));
  assert.deepEqual(callers, ['nightly.yml']);
  assert.equal(nightly.jobs.images.with.publish, `\${{ ${onMain} }}`, 'Nightly publishes on main only');
  assert.equal(nightly.jobs.images.needs, 'mirror', 'publishing waits for the mirror of its base images, not for the Nightly checks');
  // images.yml refuses another ref even when a caller asks it to publish.
  assert.equal(images.jobs.image.env.PUBLISH, `\${{ inputs.publish && ${onMain} }}`);
  assert.equal(images.jobs.latest.if, `inputs.publish && ${onMain}`);
});

test('bot-project-computer is pushed only after its smoke step, and latest moves only after every image', () => {
  const steps = images.jobs.image.steps, at = name => steps.findIndex(step => step.name === name);
  const build = steps[at('Build')], publish = steps[at('Publish the smoke-tested image')];
  assert.ok(at('Build') < at('Smoke the Chromium and virtual desktop wrappers') && at('Smoke the Chromium and virtual desktop wrappers') < at('Publish the smoke-tested image'));
  // The smoke-tested image is loaded, never pushed, by the first build; the other three push from it directly.
  assert.equal(build.with.load, "${{ steps.tags.outputs.smoke == 'true' }}");
  assert.equal(build.with.push, "${{ env.PUBLISH == 'true' && steps.tags.outputs.smoke != 'true' }}");
  assert.equal(publish.if, "env.PUBLISH == 'true' && steps.tags.outputs.smoke == 'true'");
  assert.equal(publish.with.push, true);
  // Only the first build writes the layer cache, and only on main.
  assert.equal(build.with['cache-to'], `\${{ ${onMain} && format('type=gha,scope={0}', matrix.name) || '' }}`);
  assert.equal(publish.with['cache-to'], undefined);
  // latest is a tag of the sha- images, moved once all four matrix legs succeeded.
  const names = images.jobs.image.strategy.matrix.include.map(entry => entry.name);
  assert.equal(images.jobs.latest.needs, 'image');
  assert.deepEqual(images.jobs.latest.env.IMAGES.split(' '), names);
  assert.deepEqual(release.env.IMAGES.split(' '), names);
});

test('the release job logs in to GHCR before it looks for the images', () => {
  const steps = release.jobs.release.steps;
  const login = steps.findIndex(step => step.uses?.startsWith('docker/login-action@')), wait = steps.findIndex(step => step.name === 'Wait for the images of the tagged commit');
  assert.ok(login > -1 && login < wait);
});

test('image publishing, release tagging, compose and docs all use the current repository namespace', () => {
  const owner = repositoryOwner.toLowerCase();
  const files = ['.github/workflows/images.yml', '.github/workflows/release.yml', 'docker/compose.yaml',
    'docker/compose.node.yaml', 'docs/features/deployment-and-operations.md'];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const owners = [...text.matchAll(/ghcr\.io\/([a-z0-9-]+)\//gi)].map(match => match[1].toLowerCase());
    assert.ok(owners.includes(owner), `${file} references ${namespace}`);
    assert.deepEqual([...new Set(owners.filter(name => name !== owner && name !== 'searxng'))], [],
      `${file} has no GHCR namespace other than ${owner} (except third-party searxng)`);
  }
  assert.equal(images.jobs.image.env.IMAGE, `${namespace}/\${{ matrix.name }}`);
  const sourceLine = `org.opencontainers.image.source=${sourceUrl}`;
  assert.ok(images.jobs.image.env.LABELS.split('\n').includes(sourceLine), `images.yml labels the package with ${sourceUrl}`);
  const latest = images.jobs.latest.steps.find(step => step.name === 'Move latest to this commit').run;
  assert.ok(latest.includes(`--tag "${namespace}/$name:latest" "${namespace}/$name:sha-\${GITHUB_SHA::12}"`),
    'latest retags the sha- image in the current namespace');
  const releaseSteps = release.jobs.release.steps;
  const waitRun = releaseSteps.find(step => step.name === 'Wait for the images of the tagged commit').run;
  assert.ok(waitRun.includes(`imagetools inspect "${namespace}/$name:sha-$short"`), 'release waits for the current namespace');
  const tagRun = releaseSteps.find(step => step.name === 'Tag the images').run;
  assert.ok(tagRun.includes(`--tag "${namespace}/$name:$TAG" "${namespace}/$name:sha-$SHORT"`), 'release tags images in the current namespace');
  const notesRun = releaseSteps.find(step => step.name === 'Create the GitHub release').run;
  assert.ok(notesRun.includes('- \\`' + namespace + '/$name:$TAG\\`'), 'release notes name the current namespace');
  const compose = readFileSync('docker/compose.yaml', 'utf8'), nodeCompose = readFileSync('docker/compose.node.yaml', 'utf8');
  const docs = readFileSync('docs/features/deployment-and-operations.md', 'utf8');
  for (const name of release.env.IMAGES.split(' ')) {
    assert.ok(compose.includes(`image: ${namespace}/${name}:`), `compose.yaml pulls ${namespace}/${name}`);
    assert.ok(docs.includes(`\`${namespace}/${name}\``), `deployment docs list ${namespace}/${name}`);
  }
  for (const name of ['bot-computer-manager', 'bot-project-computer'])
    assert.ok(nodeCompose.includes(`image: ${namespace}/${name}:`), `compose.node.yaml pulls ${namespace}/${name}`);
});

const sha = '0123456789abcdef0123456789abcdef01234567', short = sha.slice(0, 12);
const all = release.env.IMAGES.split(' ');
const fakes = {
  git: '#!/bin/sh\ncat "$(dirname "$0")/sha"\n',
  // gh applies --jq itself, so the fake prints the filtered value: the compare status, or the count of Nightly runs of
  // the commit that are not completed.
  gh: `#!/bin/sh
fake=$(dirname "$0")
printf 'gh %s\\n' "$*" >> "$fake/calls.log"
case "$1 $2" in
  "api "*) cat "$fake/compare" ;;
  "run list") cat "$fake/running" ;;
  *) exit 2 ;;
esac
`,
  // imagetools inspect succeeds for an image named in published, under this commit's sha- tag.
  docker: `#!/bin/sh
fake=$(dirname "$0")
printf 'docker %s\\n' "$*" >> "$fake/calls.log"
[ "$1 $2 $3" = "buildx imagetools inspect" ] || exit 2
name=\${4#${namespace}/}
[ "\${name#*:}" = "sha-$(cat "$fake/short")" ] && grep -qx "\${name%%:*}" "$fake/published"
`,
  // A Nightly run that is going publishes the names in arrive during the first wait, then completes.
  sleep: `#!/bin/sh
fake=$(dirname "$0")
echo sleep >> "$fake/calls.log"
if [ -e "$fake/arrive" ]; then cat "$fake/arrive" >> "$fake/published"; echo 0 > "$fake/running"; rm "$fake/arrive"; fi
`,
};

function wait(t, { compare = 'ahead', published = [], running = 0, arrive } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-wait-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), script = join(root, 'wait.sh'), output = join(root, 'output');
  mkdirSync(bin);
  for (const [name, body] of Object.entries(fakes)) { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); }
  const files = { sha, short, compare, running: String(running), published: published.map(name => `${name}\n`).join(''), 'calls.log': '' };
  if (arrive) files.arrive = arrive.map(name => `${name}\n`).join('');
  for (const [name, body] of Object.entries(files)) writeFileSync(join(bin, name), body);
  writeFileSync(script, release.jobs.release.steps.find(step => step.name === 'Wait for the images of the tagged commit').run);
  writeFileSync(output, '');
  // Actions runs a bash step as `bash --noprofile --norc -eo pipefail {0}`.
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], { encoding: 'utf8', timeout: 60_000,
    env: { PATH: `${bin}:${process.env.PATH}`, IMAGES: release.env.IMAGES, TAG: 'v1.2.3', GH_REPO: 'fixture/bot', GITHUB_OUTPUT: output } });
  const calls = readFileSync(join(bin, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean);
  return { status: result.status, log: `${result.stdout}${result.stderr}`, output: readFileSync(output, 'utf8'), calls,
    sleeps: calls.filter(call => call === 'sleep').length, runLists: calls.filter(call => call.startsWith('gh run list')) };
}

test('a commit whose four images Nightly published is released at once', t => {
  const run = wait(t, { published: all });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.output, `short=${short}\n`);
  assert.deepEqual(run.calls.filter(call => call.startsWith('docker')), all.map(name => `docker buildx imagetools inspect ${namespace}/${name}:sha-${short}`));
  assert.deepEqual([run.sleeps, run.runLists.length], [0, 0]);
});

test('a missing image without a Nightly run of the commit in progress fails at once and says what to tag', t => {
  const run = wait(t, { published: all.filter(name => name !== 'bot-project-computer') });
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, new RegExp(`::error title=No images for v1\\.2\\.3::GHCR has no sha-${short} image of: bot-project-computer, and no Nightly run`));
  assert.match(run.log, /Tag a commit whose images Nightly published, or run Nightly manually on main/);
  assert.equal(run.output, '');
  assert.equal(run.sleeps, 0);
  assert.deepEqual(run.runLists, [`gh run list --workflow nightly.yml --branch main --commit ${sha} --json status --jq map(select(.status != "completed")) | length`]);
});

test('while a Nightly run of the commit is going, the release waits for its images', t => {
  const run = wait(t, { running: 1, arrive: all });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.output, `short=${short}\n`);
  assert.equal(run.sleeps, 1);
});

test('a Nightly run that does not publish within 30 minutes fails the release', t => {
  const run = wait(t, { running: 1 });
  assert.equal(run.status, 1, run.log);
  assert.equal(run.sleeps, 60, '60 rounds of 30 seconds');
  assert.match(run.log, /::error title=No images for v1\.2\.3::The Nightly run of [0-9a-f]{40} did not publish the images of: bot-control-plane bot-computer-manager bot-project-computer bot-cloudflare-tunnel within 30 minutes/);
});

test('a tag on a commit that main does not contain fails before looking for images', t => {
  const run = wait(t, { compare: 'diverged', published: all });
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /::error title=v1\.2\.3 is not on main::/);
  assert.equal(run.calls.some(call => call.startsWith('docker') || call.startsWith('gh run')), false);
});
