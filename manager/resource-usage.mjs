import { hostname, freemem, loadavg, totalmem } from 'node:os';
import { readFile } from 'node:fs/promises';

const CALL_TIMEOUT_MS = 10_000;

/** Total and idle CPU time of the whole host from /proc/stat, in clock ticks since boot; null when it cannot be read. */
export function parseHostCpu(text) {
  const fields = /^cpu\s+(.+)$/m.exec(text)?.[1].trim().split(/\s+/).map(Number);
  if (!fields || fields.length < 5 || fields.some(value => !Number.isFinite(value))) return null;
  // user nice system idle iowait irq softirq steal; guest time is already part of user time.
  return { cpus: (text.match(/^cpu\d+\s/gm) ?? []).length || null, total: fields.slice(0, 8).reduce((sum, value) => sum + value, 0), idle: fields[3] + fields[4] };
}

// /proc/stat, /proc/meminfo and /proc/loadavg describe the host in a container too, so the manager needs no host mount.
async function hostUsage() {
  const cpu = await readFile('/proc/stat', 'utf8').then(parseHostCpu, () => null);
  return { cpus: cpu?.cpus ?? null, cpu_total: cpu?.total ?? null, cpu_idle: cpu?.idle ?? null,
    memory_total_bytes: totalmem(), memory_available_bytes: freemem(), load: loadavg() };
}

/**
 * What the host and the platform's running containers use now: project computers, assistant computers and the services
 * of the same Compose project. CPU is a counter (`cpu_ns` read at `read_at`): the caller keeps the previous reading and
 * gets the average over the whole time between two calls, where Docker's own percentage would cover one second.
 * `containers` is null when Docker could not list them; a container that stops in between is left out.
 * `stopped_projects` are the projects without a running container.
 */
export async function collectResourceUsage({ docker, deployment, projects, log = () => {} }) {
  const get = path => docker.request('GET', path, undefined, false, CALL_TIMEOUT_MS);
  const running = async label => await get('/containers/json?filters=' + encodeURIComponent(JSON.stringify({ label: [label], status: ['running'] }))) ?? [];
  const host = await hostUsage();
  let listed;
  try {
    const own = await get(`/containers/${encodeURIComponent(hostname())}/json`), compose = own?.Config?.Labels?.['com.docker.compose.project'];
    listed = (await Promise.all([running(`department.bot.deployment=${deployment}`), compose ? running(`com.docker.compose.project=${compose}`) : []])).flat();
  } catch (error) { log('listing containers for resource usage failed', error); return { sampled_at: new Date().toISOString(), host, containers: null, stopped_projects: null }; }
  const applied = new Map(projects.map(project => [String(project.repository_id), project]));
  const started = new Set(listed.map(row => row.Labels?.['department.bot.repository']));
  const containers = await Promise.all([...new Map(listed.map(row => [row.Id, row])).values()].map(async row => {
    const labels = row.Labels ?? {}, kind = labels['department.bot.kind'], repository = labels['department.bot.repository'], service = labels['com.docker.compose.service'];
    const known = kind === 'container' && repository ? { kind: 'project', repository_id: repository, cpu_limit: applied.get(repository)?.applied?.cpus ?? null }
      : kind === 'assistant' ? { kind: 'assistant' } : !kind && service ? { kind: 'service', service } : null;
    if (!known) return null;
    const usage = await docker.usage(row.Id, CALL_TIMEOUT_MS).catch(error => { log('reading container resource usage failed', error); return null; });
    return usage && { id: String(row.Id), ...known, ...usage };
  }));
  return { sampled_at: new Date().toISOString(), host, containers: containers.filter(Boolean),
    stopped_projects: projects.filter(project => project.state !== 'deleted').map(project => String(project.repository_id)).filter(id => !started.has(id)) };
}
