// Starts the pinned PostgreSQL test image where Docker is not available: the arm64 runner pods of checks.yml, through
// .github/actions/bare-runner. It downloads the image's layers by digest, unpacks them and runs the server in a chroot as
// the image's own postgres user, so it needs root, but no installed npm package. It prints the URL to use as
// BOT_TEST_DATABASE_URL. The server runs until the pod goes away: use this only on throwaway CI machines.
//
//   node test/framework/postgres-without-docker.mjs <new directory> [port]
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { postgresImage, postgresSettings } from './images.mjs';

const [directory, port = '5432'] = process.argv.slice(2);
if (!directory) throw new Error('usage: node test/framework/postgres-without-docker.mjs <new directory> [port]');
const root = resolve(directory);
const [, registry, repository, index] = /^([^/]+)\/([^@:]+)(?::[^@]+)?@(sha256:[0-9a-f]{64})$/.exec(postgresImage);
const manifestTypes = ['application/vnd.oci.image.index.v1+json', 'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json', 'application/vnd.docker.distribution.manifest.v2+json'].join(', ');

// Connections from the pods to ghcr.io are often reset, so mirrors of the same official image come first. Every object is
// named by its SHA-256: checking it makes a download from any of them as trustworthy as docker pull by digest.
const official = `library/${repository.split('/').at(-1)}`;
const sources = [
  { registry: 'public.ecr.aws', repository: `docker/${official}`, tokens: 'https://public.ecr.aws/token/?' },
  { registry: 'docker.m.daocloud.io', repository: official, tokens: 'https://m.daocloud.io/auth/token?service=docker.m.daocloud.io&' },
  { registry, repository, tokens: `https://${registry}/token?` },
];

async function get(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(90_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const digestOf = body => 'sha256:' + createHash('sha256').update(body).digest('hex');

// The runner image may already hold these objects, as files named by their digest. They are checked like a download, and
// whatever is missing, because the image is older than the pinned digest, is downloaded.
const preinstalled = '/opt/ci-cache/oci/blobs/sha256';

async function download(kind, digest) {
  const file = join(preinstalled, digest.slice('sha256:'.length));
  if (existsSync(file)) {
    const body = readFileSync(file);
    if (digestOf(body) === digest) return body;
  }
  for (let attempt = 1; ; attempt++) {
    const source = sources[(attempt - 1) % sources.length];
    try {
      source.token ??= get(`${source.tokens}scope=repository:${source.repository}:pull`).then(body => JSON.parse(body).token);
      const body = await get(`https://${source.registry}/v2/${source.repository}/${kind}/${digest}`,
        { authorization: `Bearer ${await source.token}`, accept: manifestTypes });
      const actual = digestOf(body);
      if (actual !== digest) throw new Error(`the content is ${actual}`);
      return body;
    } catch (error) {
      source.token = undefined;
      const problem = `${kind} ${digest} from ${source.registry}: ${error.cause?.code ?? error.message}`;
      if (attempt === 4 * sources.length) throw new Error(problem, { cause: error });
      console.error(`${problem}, retrying`);
      await new Promise(done => setTimeout(done, attempt * 1000));
    }
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed: ${result.error?.message || result.stderr || result.stdout}`);
  return result.stdout;
}

const architecture = { x64: 'amd64' }[process.arch] ?? process.arch;
const { manifests } = JSON.parse(await download('manifests', index));
const { digest } = manifests.find(item => item.platform.os === 'linux' && item.platform.architecture === architecture);
const { layers } = JSON.parse(await download('manifests', digest));
const archives = await Promise.all(layers.map(layer => download('blobs', layer.digest)));
mkdirSync(root);
for (const input of archives) run('tar', ['-xzpf', '-', '-C', root, '--exclude=.wh.*'], { input });

// The image has no device nodes; PostgreSQL needs these two.
for (const [name, minor] of [['null', '3'], ['urandom', '9']]) run('mknod', ['-m', '666', join(root, 'dev', name), 'c', '1', minor]);
const [, uid, gid] = /^postgres:[^:]*:(\d+):(\d+):/m.exec(readFileSync(join(root, 'etc/passwd'), 'utf8'));
const inImage = (...command) => run('chroot', [`--userspec=${uid}:${gid}`, '--groups=', root, ...command],
  { cwd: '/', env: { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin', LANG: 'en_US.utf8' } });
const home = '/var/lib/postgresql', data = `${home}/ci`, passwordFile = `${home}/password`;
// Passwords are checked as in the Docker container: tests expect a wrong one to be refused.
writeFileSync(join(root, passwordFile), 'postgres\n');
run('chown', ['-R', `${uid}:${gid}`, join(root, home)]);
inImage('initdb', '-D', data, '-U', 'postgres', '--auth=scram-sha-256', `--pwfile=${passwordFile}`, '--no-sync');
// Pods often have only 64 MB of /dev/shm, and the chroot has none: shared memory segments go to the data directory.
writeFileSync(join(root, data, 'postgresql.auto.conf'), [`port=${port}`, "listen_addresses='127.0.0.1'", "unix_socket_directories=''",
  'dynamic_shared_memory_type=mmap', ...postgresSettings].join('\n') + '\n');
inImage('pg_ctl', '-D', data, '-l', `${home}/ci.log`, '-w', '-t', '60', 'start');
console.log(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`);
