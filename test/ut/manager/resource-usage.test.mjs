import test from 'node:test';
import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { Docker } from '../../../manager/docker.mjs';
import { collectResourceUsage, parseHostCpu } from '../../../manager/resource-usage.mjs';

test('host CPU time counts waiting for the disk as idle and leaves guest time out of the total', () => {
  const stat = 'cpu  100 10 50 800 40 0 0 0 30 0\ncpu0 50 5 25 400 20 0 0 0 15 0\ncpu1 50 5 25 400 20 0 0 0 15 0\nintr 1\n';
  assert.deepEqual(parseHostCpu(stat), { cpus: 2, total: 1000, idle: 840 });
  assert.equal(parseHostCpu('intr 1\n'), null);
});

// A Docker API with the listing and stats this reading uses; `containers` maps an id to its labels and stats.
function dockerWith(containers) {
  const docker = new Docker('/nonexistent');
  docker.request = async (method, path) => {
    const url = new URL('http://docker' + path), id = decodeURIComponent(url.pathname.split('/')[2]);
    if (url.pathname === `/containers/${hostname()}/json`) return { Config: { Labels: { 'com.docker.compose.project': 'bot' } } };
    if (url.pathname === '/containers/json') {
      const [name, value] = JSON.parse(url.searchParams.get('filters')).label[0].split('=');
      return Object.entries(containers).filter(([, row]) => row.labels[name] === value).map(([Id, row]) => ({ Id, Labels: row.labels }));
    }
    if (url.pathname.endsWith('/stats')) { assert.equal(url.searchParams.get('one-shot'), 'true'); return containers[id].stats; }
    throw new Error('unexpected ' + method + ' ' + path);
  };
  return docker;
}
const stats = (cpu, usage, cache = 0) => ({ read: '2026-12-28T10:00:00.5Z', cpu_stats: { cpu_usage: { total_usage: cpu } }, memory_stats: { usage, limit: 4096, stats: { inactive_file: cache } }, pids_stats: { current: 7 } });

test('the reading lists project computers, assistant computers and the services of the same Compose project', async () => {
  const own = { 'department.bot.deployment': 'd1' };
  const docker = dockerWith({
    work: { labels: { ...own, 'department.bot.kind': 'container', 'department.bot.repository': '101' }, stats: stats(5e9, 1000, 400) },
    helper: { labels: { ...own, 'department.bot.kind': 'assistant' }, stats: stats(1e9, 500) },
    web: { labels: { 'com.docker.compose.project': 'bot', 'com.docker.compose.service': 'control-plane' }, stats: stats(2e9, 800) },
    // Another deployment on the same machine, a build helper of this one, and a container that stops during the reading.
    foreign: { labels: { 'com.docker.compose.project': 'other', 'com.docker.compose.service': 'control-plane' }, stats: stats(1, 1) },
    build: { labels: { ...own, 'department.bot.kind': 'build' }, stats: stats(1, 1) },
    gone: { labels: { ...own, 'department.bot.kind': 'container', 'department.bot.repository': '103' }, stats: null },
  });
  const usage = await collectResourceUsage({ docker, deployment: 'd1', projects: [{ repository_id: 101, state: 'busy', applied: { cpus: 4 } },
    { repository_id: 102, state: 'stopped' }, { repository_id: 103, state: 'idle' }, { repository_id: 104, state: 'deleted' }] });
  const read = { read_at: '2026-12-28T10:00:00.5Z', memory_limit_bytes: 4096, pids: 7 };
  assert.deepEqual(usage.containers, [
    { id: 'work', kind: 'project', repository_id: '101', cpu_limit: 4, cpu_ns: 5e9, memory_bytes: 600, ...read },
    { id: 'helper', kind: 'assistant', cpu_ns: 1e9, memory_bytes: 500, ...read },
    { id: 'web', kind: 'service', service: 'control-plane', cpu_ns: 2e9, memory_bytes: 800, ...read },
  ]);
  // The container of 103 was running when it was listed; that its use could not be read does not make it a stopped one.
  assert.deepEqual(usage.stopped_projects, ['102']);
  assert.ok(usage.host.memory_total_bytes >= usage.host.memory_available_bytes && usage.host.load.length === 3);
});

test('a Docker that cannot list containers still leaves the host reading', async () => {
  const docker = dockerWith({}), logged = [];
  docker.request = async () => { throw new Error('docker_timeout'); };
  const usage = await collectResourceUsage({ docker, deployment: 'd1', projects: [], log: message => logged.push(message) });
  assert.equal(usage.containers, null); assert.equal(usage.stopped_projects, null); assert.ok(usage.host.memory_total_bytes > 0); assert.equal(logged.length, 1);
});
