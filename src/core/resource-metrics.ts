import type { Store } from '../storage/database.js';
import type { Manager } from '../projects/service.js';
import type { DispatchBacklogMonitor } from '../dispatch/backlog.js';
import type { RuntimeHealthMonitor } from './runtime-health.js';
import { activeStatusList, statusIn } from '../app/project-activity.js';
import { claimableStatuses } from '../tasks/priority.js';
import { fail, HttpError, type Json } from './security.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** How long one stored row covers, and how long rows are kept. */
export const RESOURCE_PERIOD_MS = 5 * MINUTE;
export const RESOURCE_RETENTION_MS = 7 * DAY;
/** The ranges the page offers and the width of one point in each. */
export const RESOURCE_RANGES: Record<string, { span: number; step: number }> = {
  '6h': { span: 6 * HOUR, step: RESOURCE_PERIOD_MS }, '24h': { span: DAY, step: RESOURCE_PERIOD_MS }, '7d': { span: 7 * DAY, step: 30 * MINUTE },
};
// After a longer stop than this the next period counts from its own start instead of from where the last one ended.
const MAX_COUNT_GAP_MS = HOUR;

/** What the manager answers for one node (manager/resource-usage.mjs); a node that could not be read has only its error. */
interface NodeUsage {
  node_id?: string; node_name?: string; error?: string;
  host?: { cpus: number | null; cpu_total: number | null; cpu_idle: number | null; memory_total_bytes: number; memory_available_bytes: number; load: number[] };
  containers: ContainerUsage[] | null;
  stopped_projects: string[] | null;
}
interface ContainerUsage {
  id: string; kind: 'project' | 'assistant' | 'service'; repository_id?: string; service?: string; cpu_limit?: number | null;
  cpu_ns: number; read_at: string; memory_bytes: number; memory_limit_bytes: number | null; pids: number | null;
}

export interface HostNow {
  cpus: number | null; cpu_percent: number | null; memory_used_bytes: number; memory_total_bytes: number; load: number[];
}
/** `key` names the series of this row; `cpu_cores` is null until a second reading of the same container. */
export interface ContainerNow {
  key: string; node_id: string; kind: ContainerUsage['kind']; repository_id: string | null; name: string; count: number;
  cpu_cores: number | null; cpu_limit: number | null; memory_bytes: number; memory_limit_bytes: number | null; pids: number | null;
}
/**
 * The last readings of one node. A node that cannot be read keeps them, with `error` and the time they were taken;
 * the containers have a time of their own because Docker can fail while the host still answers.
 */
export interface NodeNow {
  node_id: string; name: string; error: string | null; read_at: string | null; host: HostNow | null;
  containers_read_at: string | null; containers: ContainerNow[]; stopped_projects: string[];
}
/** The CPU counters of a node's host and containers, each with the time it was read. */
type Counters = Map<string, { value: number; at: number }>;
export type QueueName = 'webhook_inbox' | 'dispatch_events' | 'channel_inbox' | 'tasks';
/** The alert thresholds are those of the monitor that watches the queue; null where nothing alerts on that value. */
export interface QueueNow { length: number; oldest_age_ms: number; alert_length: number | null; alert_age_ms: number | null }

interface Cursor { at: number; webhook_seq: number }
interface Row { series: Record<string, [average: number, peak: number]>; counts: Record<string, number>; cursor: Cursor }
interface Stat { sum: number; count: number; peak: number }

const round = (value: number) => Number(value.toFixed(2));

export interface ResourceMetricsOptions {
  store: Store;
  manager?: Manager;
  runtimeHealth?: RuntimeHealthMonitor;
  dispatchBacklog?: DispatchBacklogMonitor;
  intervalMs?: number;
  now?: () => number;
}

/**
 * Monitoring samples of the storage page: the hosts and the platform's containers (read from the manager), the length
 * and the oldest wait of each queue, and what came in and was finished. A sample is taken every minute and kept as one
 * row per five minutes in `resource_samples`, so the charts survive a release. Counts are taken once per row, over the
 * time since the row before: production receives hundreds of thousands of deliveries a day, too many to count per page load.
 */
export class ResourceMetrics {
  readonly intervalMs: number;
  private readonly now: () => number;
  private nodes = new Map<string, { now: NodeNow; counters: Counters }>();
  private readonly stats = new Map<string, Stat>();
  private period: number | null = null;
  private lastSampleAt = 0;
  private cursor: Cursor | null = null;
  /** `manager_error` is the failure of the whole reading; the failure of one node stands with that node. */
  private current: { sampled_at: string; nodes: NodeNow[]; queues: Partial<Record<QueueName, QueueNow>>; running_tasks: number | null; manager_error: string | null } | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly options: ResourceMetricsOptions) {
    this.intervalMs = options.intervalMs ?? MINUTE;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.stopped || this.timers.length) return;
    const sample = () => void this.sample().catch(error => console.error('[resource-metrics] sampling failed:', error));
    sample();
    // CPU use is the difference of two readings: the second comes early, so a started service shows it within seconds.
    this.timers = [setTimeout(sample, Math.min(10_000, this.intervalMs / 2)), setInterval(sample, this.intervalMs)];
    for (const timer of this.timers) timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    await this.running?.catch(() => undefined);
    await this.flush().catch(error => console.error('[resource-metrics] saving the last samples failed:', error));
  }

  sample(): Promise<void> {
    if (this.stopped || this.options.store.isClosed) return Promise.resolve();
    return this.running ??= this.collect().finally(() => { this.running = null; });
  }

  private async collect(): Promise<void> {
    const now = this.now(), period = Math.floor(now / RESOURCE_PERIOD_MS);
    this.cursor ??= await this.firstCursor(now);
    if (this.period !== null && this.period !== period) await this.flush(now);
    this.period = period;
    this.lastSampleAt = now;
    const [usage, queues, running] = await Promise.all([this.readNodes(), this.readQueues(now), this.runningTasks()]), sampled_at = new Date(now).toISOString();
    this.updateNodes(usage, sampled_at);
    for (const [name, queue] of Object.entries(queues)) {
      this.add(`queue/${name}/length`, queue.length);
      this.add(`queue/${name}/age_ms`, queue.oldest_age_ms);
    }
    if (running !== null) this.add('tasks/running', running);
    this.current = { sampled_at, nodes: [...this.nodes.values()].map(node => node.now), queues, running_tasks: running, manager_error: usage.error };
  }

  private async readNodes(): Promise<{ nodes: NodeUsage[]; error: string | null }> {
    // As in StorageReport.refresh(): only the client's own codes leave the server.
    const codeOf = (code: unknown) => typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'manager_unavailable';
    if (!this.options.manager) return { nodes: [], error: 'manager_not_configured' };
    try {
      const answer = await this.options.manager.call('GET', '/v1/metrics', undefined, 20_000);
      // A cluster answers one entry per node; a single manager answers its own reading.
      const nodes = (Array.isArray(answer?.nodes) ? answer.nodes : [answer ?? {}]) as NodeUsage[];
      return { nodes: nodes.map(node => node.host ? node : { ...node, error: codeOf(node.error) }), error: null };
    } catch (error) {
      return { nodes: [], error: codeOf(error instanceof HttpError ? error.code : null) };
    }
  }

  /** Takes over what was read. What could not be read keeps its last values and counters; a node no longer named was removed. */
  private updateNodes(usage: { nodes: NodeUsage[]; error: string | null }, at: string): void {
    const before = this.nodes;
    if (usage.error) { for (const node of before.values()) node.now = { ...node.now, error: usage.error }; return; }
    this.nodes = new Map(usage.nodes.map(node => {
      const id = node.node_id ?? 'local', last = before.get(id), name = node.node_name ?? id;
      if (node.host) return [id, this.readNode(id, name, node, last, at)];
      const none: NodeNow = { node_id: id, name, error: null, read_at: null, host: null, containers_read_at: null, containers: [], stopped_projects: [] };
      return [id, { now: { ...last?.now ?? none, name, error: node.error! }, counters: last?.counters ?? new Map() }];
    }));
  }

  private readNode(id: string, name: string, node: NodeUsage, last: { now: NodeNow; counters: Counters } | undefined, read_at: string): { now: NodeNow; counters: Counters } {
    const host = node.host!, directory = this.options.store.directory;
    // Without a container list the counters stay for the next one; with it, those of containers that are gone are dropped.
    const counters: Counters = new Map(node.containers ? [] : last?.counters);
    // The increase of a counter per unit of time since its last reading; null for the first one and after a reset.
    const rate = (key: string, value: number, at: number) => {
      const previous = last?.counters.get(key);
      counters.set(key, { value, at });
      return previous && at > previous.at && value >= previous.value ? (value - previous.value) / (at - previous.at) : null;
    };
    const busy = host.cpu_total !== null && host.cpu_idle !== null ? rate('host', host.cpu_total - host.cpu_idle, host.cpu_total) : null;
    const used = Math.max(0, host.memory_total_bytes - host.memory_available_bytes);
    if (busy !== null) this.add(`host/${id}/cpu_percent`, busy * 100);
    this.add(`host/${id}/memory_bytes`, used);
    if (Number.isFinite(host.load[0])) this.add(`host/${id}/load`, host.load[0]!);
    const now: NodeNow = { node_id: id, name, error: null, read_at, containers_read_at: last?.now.containers_read_at ?? null, containers: last?.now.containers ?? [], stopped_projects: last?.now.stopped_projects ?? [],
      host: { cpus: host.cpus, cpu_percent: busy === null ? null : round(busy * 100), memory_used_bytes: used, memory_total_bytes: host.memory_total_bytes, load: host.load.map(round) } };
    if (!node.containers) return { now, counters };
    // Docker names the host's whole memory as the limit of a container that has none.
    const limit = (bytes: number | null) => bytes !== null && bytes < host.memory_total_bytes ? bytes : null, rows = new Map<string, ContainerNow>();
    for (const container of node.containers) {
      const cores = rate('container/' + container.id, container.cpu_ns / 1e6, Date.parse(container.read_at));
      const repository = container.kind === 'project' ? String(container.repository_id) : null;
      // Assistant computers belong to a person or a chat and live for minutes: they are shown as one row, never by owner.
      const key = `container/${id}/${container.kind}${repository ? '/' + repository : container.kind === 'service' ? '/' + container.service : ''}`;
      const row = rows.get(key);
      if (row) {
        row.count++; row.memory_bytes += container.memory_bytes; row.memory_limit_bytes = null; row.cpu_limit = null;
        row.cpu_cores = cores === null ? row.cpu_cores : (row.cpu_cores ?? 0) + cores;
        row.pids = row.pids === null || container.pids === null ? null : row.pids + container.pids;
      } else rows.set(key, { key, node_id: id, kind: container.kind, repository_id: repository, count: 1, cpu_cores: cores, cpu_limit: container.cpu_limit ?? null,
        name: repository ? directory.project(repository)?.full_name ?? repository : container.service ?? '', memory_bytes: container.memory_bytes,
        memory_limit_bytes: limit(container.memory_limit_bytes), pids: container.pids });
    }
    for (const row of rows.values()) {
      if (row.cpu_cores !== null) this.add(`${row.key}/cpu_cores`, row.cpu_cores = round(row.cpu_cores));
      this.add(`${row.key}/memory_bytes`, row.memory_bytes);
    }
    const stopped = (node.stopped_projects ?? []).flatMap(project => directory.project(project)?.full_name ?? []).map(String);
    return { now: { ...now, containers_read_at: read_at, containers: [...rows.values()], stopped_projects: stopped }, counters };
  }

  /** The queues' length and oldest wait. The first two were read within the last minute by the monitors that alert on them. */
  private async readQueues(now: number): Promise<Partial<Record<QueueName, QueueNow>>> {
    const { store, runtimeHealth, dispatchBacklog } = this.options, sql = store.pg.sql, queues: Partial<Record<QueueName, QueueNow>> = {};
    const fresh = <T extends { checked_at: string }>(snapshot: T | null | undefined) => snapshot && now - Date.parse(snapshot.checked_at) <= 3 * this.intervalMs ? snapshot : null;
    const inbox = runtimeHealth?.webhookInboxStatus(), backlog = dispatchBacklog?.status(), webhook = fresh(inbox?.snapshot), dispatch = fresh(backlog?.snapshot);
    // Its age alert looks at the oldest delivery that is due, which is a different reading from the wait shown here.
    if (inbox && webhook) queues.webhook_inbox = { length: webhook.pending_count, oldest_age_ms: webhook.oldest_pending_age_ms, alert_length: inbox.thresholds.pending_count, alert_age_ms: null };
    if (backlog && dispatch) queues.dispatch_events = { length: dispatch.pending_count, oldest_age_ms: dispatch.oldest_pending_age_ms,
      alert_length: backlog.thresholds.pending_count, alert_age_ms: backlog.thresholds.oldest_pending_age_ms };
    const age = (oldest: unknown) => oldest === null || oldest === undefined ? 0 : Math.max(0, now - Number(oldest));
    const [[messages], [tasks]] = await Promise.all([
      sql`SELECT count(*)::int AS n, min(created_at) AS oldest FROM channel_inbox WHERE state = 'queued'`,
      // The states the engine starts tasks from, a retry or a missing environment included. A task waits since it last
      // entered the queue: a retried or re-prioritised one, not since it was created.
      sql`SELECT count(*)::int AS n, extract(epoch FROM min(coalesce(entered.at, t.created_at))) * 1000 AS oldest FROM tasks t
        LEFT JOIN LATERAL (SELECT h.created_at AS at FROM task_history h WHERE h.task_id = t.id AND h.type = 'queue_entered' ORDER BY h.id DESC LIMIT 1) entered ON true
        WHERE ${statusIn(sql, 't.status', claimableStatuses)}`,
    ]);
    queues.channel_inbox = { length: Number(messages!.n), oldest_age_ms: age(messages!.oldest), alert_length: null, alert_age_ms: null };
    queues.tasks = { length: Number(tasks!.n), oldest_age_ms: age(tasks!.oldest), alert_length: null, alert_age_ms: null };
    return queues;
  }

  private async runningTasks(): Promise<number | null> {
    const [row] = await this.options.store.pg.sql`SELECT count(*)::int AS n FROM tasks WHERE ${statusIn(this.options.store.pg.sql, 'status', activeStatusList)}`;
    return row ? Number(row.n) : null;
  }

  private add(key: string, value: number): void {
    const stat = this.stats.get(key);
    if (!stat) this.stats.set(key, { sum: value, count: 1, peak: value });
    else { stat.sum += value; stat.count++; if (value > stat.peak) stat.peak = value; }
  }
  private series(): Row['series'] {
    return Object.fromEntries([...this.stats].map(([key, stat]) => [key, [round(stat.sum / stat.count), round(stat.peak)]]));
  }

  /** Where counting starts: the end of the last stored row, or now when there is none or it is too long ago. */
  private async firstCursor(now: number): Promise<Cursor> {
    const [last] = await this.options.store.pg.sql`SELECT data->'cursor' AS cursor FROM resource_samples ORDER BY at DESC LIMIT 1`;
    const saved = last?.cursor as Cursor | undefined;
    if (saved && saved.at <= now && now - saved.at <= MAX_COUNT_GAP_MS) return saved;
    return { at: now, webhook_seq: await this.webhookSeq() };
  }
  private async webhookSeq(): Promise<number> {
    const [row] = await this.options.store.pg.sql`SELECT coalesce(max(seq), 0) AS seq FROM webhook_inbox`;
    return Number(row!.seq);
  }

  /** What came in and was finished since the last row. Every count reads an index over that time only. */
  private async counts(since: Cursor, until: number): Promise<{ counts: Record<string, number>; cursor: Cursor }> {
    const sql = this.options.store.pg.sql, from = new Date(since.at), to = new Date(until), counts: Record<string, number> = {};
    // Queued deliveries have no index by time, but their numbers rise in arrival order.
    const seq = Math.max(since.webhook_seq, await this.webhookSeq());
    const [[received], [queued], processed, [messages], dispatched, [created], finished] = await Promise.all([
      sql`SELECT count(*)::int AS n FROM deliveries WHERE status = 'accepted' AND received_at >= ${from} AND received_at < ${to}`,
      sql`SELECT count(*)::int AS n FROM webhook_inbox WHERE seq > ${since.webhook_seq} AND seq <= ${seq}`,
      sql`SELECT state, count(*)::int AS n FROM webhook_inbox WHERE state IN ('completed', 'failed') AND updated_at >= ${since.at} AND updated_at < ${until} GROUP BY state`,
      sql`SELECT count(*)::int AS n FROM channel_inbox WHERE created_at >= ${since.at} AND created_at < ${until}`,
      sql`SELECT state, count(*)::int AS n FROM dispatch_events WHERE decided_at >= ${from.toISOString()} AND decided_at < ${to.toISOString()} GROUP BY state`,
      sql`SELECT count(*)::int AS n FROM tasks WHERE created_at >= ${from} AND created_at < ${to}`,
      sql`SELECT status, count(*)::int AS n, sum(runtime_ms) AS runtime_ms FROM tasks WHERE finished_at >= ${from} AND finished_at < ${to} GROUP BY status`,
    ]);
    const add = (key: string, value: unknown) => { counts[key] = (counts[key] ?? 0) + Number(value); };
    add('webhook_received', received!.n);
    add('webhook_queued', queued!.n);
    for (const row of processed) add(`webhook_${row.state}`, row.n);
    add('channel_received', messages!.n);
    for (const row of dispatched) add(row.state === 'filtered' ? 'dispatch_filtered' : 'dispatch_decided', row.n);
    add('tasks_created', created!.n);
    for (const row of finished) {
      const outcome = row.status === 'failed' ? 'failed' : ['cancelled', 'superseded'].includes(String(row.status)) ? 'cancelled' : 'succeeded';
      add(`tasks_${outcome}`, row.n);
      if (outcome === 'succeeded') add('tasks_succeeded_runtime_ms', row.runtime_ms ?? 0);
    }
    return { counts, cursor: { at: until, webhook_seq: seq } };
  }

  /** Stores the period being sampled as one row and removes the rows past their retention. */
  private async flush(now = this.now()): Promise<void> {
    if (!this.stats.size || !this.cursor || this.options.store.isClosed) return;
    const sql = this.options.store.pg.sql, { counts, cursor } = await this.counts(this.cursor, now);
    const row: Row = { series: this.series(), counts, cursor };
    await sql`INSERT INTO resource_samples (at, data) VALUES (${new Date(this.lastSampleAt)}, ${JSON.stringify(row)}::text::jsonb) ON CONFLICT (at) DO NOTHING`;
    this.cursor = cursor;
    this.stats.clear();
    await sql`DELETE FROM resource_samples WHERE at < ${new Date(now - RESOURCE_RETENTION_MS)}`;
  }

  /** The charts' data: `at` holds the start of each point; a series has null where nothing was sampled. */
  async view(range: string): Promise<Json> {
    const chosen = Object.hasOwn(RESOURCE_RANGES, range) ? RESOURCE_RANGES[range]! : fail(400, 'resource_range_invalid');
    const { span, step } = chosen, now = this.now(), points = span / step, first = (Math.floor(now / step) - points + 1) * step;
    const series: Record<string, { average: (number | null)[]; peak: (number | null)[] }> = {}, weights: Record<string, number[]> = {}, counts: Record<string, (number | null)[]> = {};
    const empty = () => new Array<null>(points).fill(null);
    const merge = (at: number, row: Pick<Row, 'series' | 'counts'>) => {
      const index = Math.floor((at - first) / step);
      if (index < 0 || index >= points) return;
      for (const [key, [average, peak]] of Object.entries(row.series)) {
        const line = series[key] ??= { average: empty(), peak: empty() }, weight = weights[key] ??= new Array<number>(points).fill(0), n = weight[index]!++;
        line.average[index] = round(((line.average[index] ?? 0) * n + average) / (n + 1));
        line.peak[index] = Math.max(line.peak[index] ?? peak, peak);
      }
      for (const [key, value] of Object.entries(row.counts)) {
        const line = counts[key] ??= empty();
        line[index] = (line[index] ?? 0) + value;
      }
    };
    // One day at a time: parsing a whole week of rows at once would hold up every other request.
    for (let from = first; from <= now; from += DAY) {
      const rows = await this.options.store.pg.sql<{ at: Date; data: Row }[]>`SELECT at, data FROM resource_samples WHERE at >= ${new Date(from)} AND at < ${new Date(from + DAY)} ORDER BY at`;
      for (const row of rows) merge(row.at.getTime(), row.data);
    }
    // The period still being sampled; its counts follow when it is stored.
    if (this.stats.size) merge(this.lastSampleAt, { series: this.series(), counts: {} });
    return { range, step_ms: step, interval_ms: this.intervalMs, retention_days: RESOURCE_RETENTION_MS / DAY, first_sample_at: await this.firstSampleAt(),
      at: Array.from({ length: points }, (_, index) => first + index * step), series, counts, current: this.current };
  }
  private async firstSampleAt(): Promise<string | null> {
    const [row] = await this.options.store.pg.sql`SELECT min(at) AS at FROM resource_samples`;
    return row?.at ? (row.at as Date).toISOString() : null;
  }
}
