import type { Store } from '../storage/database.js';

// What a cumulative role budget counts (`instanceUsage`), kept in memory for the role instances this process runs
// (design/postgresql W2 §4.3). `instanceUsage` aggregates every model request, tool observation and usage report of the
// instance's runs, a group of queries whose cost grows with the events (one of them about quadratically); the budget
// guard asks for it at every check. A counter instead reads those facts once and then adds what this process writes:
//
// - timeline rows (`task_history`: tool observations, harness usage and turn events, external usage snapshots), fed by
//   `appendHistory` once their transaction commits and told apart by id, so a row both read and fed counts once;
// - model ledger rows (`model_requests`): every writer names the rows it wrote (`changedModelRequests`), which are read
//   again once its transaction commits; the counter keeps each row's share, so a request counts once it is written and
//   its tokens once they are known, and a row read twice replaces its share rather than adding to it.
//
// The rules are `usageOf`'s; the counter covers what `budgetExceeded` compares: requests, tokens, tool calls, wall time.
// A role instance runs in one process at a time, which writes all of its runs' rows.

export interface CountedUsage { model_requests: number; input_tokens: number; output_tokens: number; total_tokens: number; tool_calls: number; wall_ms: number }

const receiptSources = new Set(['provider_requests', 'codex_events']);
const countedTurnPhases = new Set(['started', 'answered', 'start_unconfirmed']);

interface RunCount {
  started: number; ended: number | null;
  /** Ledger rows not from provider receipts or Codex events: requests and their known tokens. */
  ledger: { n: number; i: number; o: number };
  tools: number;
  /** Harness usage reports (Codex), counted for a run without ledger rows. */
  reported: { n: number; i: number; o: number };
  usageTurns: Set<string>;
  /** Phases each turn id was seen in, and turns seen ended. */
  turns: Map<string, Set<string>>; endedTurns: Set<string>;
  /** Unconfirmed turn starts without an id. */
  unconfirmed: number;
  /** The latest external usage snapshot and its row id. */
  external: { id: number; value: Record<string, unknown> } | null;
}
const newRun = (started: number, ended: number | null): RunCount => ({ started, ended, ledger: { n: 0, i: 0, o: 0 }, tools: 0, reported: { n: 0, i: 0, o: 0 },
  usageTurns: new Set(), turns: new Map(), endedTurns: new Set(), unconfirmed: 0, external: null });

/** A timeline row as the counter reads it. */
interface Fact { id: number; run_id: string; type: string; kind: string | null; turn: string | null; phase: string | null; input: number | null; output: number | null; data?: string }

export class InstanceUsageCounter {
  readonly runs = new Map<string, RunCount>();
  private readonly seen = new Set<number>();
  holders = 0;
  /** Resolves once the facts written before the counter started are read. */
  ready: Promise<void> = Promise.resolve();

  constructor(readonly instanceId: string) {}

  /** The usage `instanceUsage` would report now, for the fields a budget compares. */
  usage(at = Date.now()): CountedUsage {
    let n = 0, i = 0, o = 0, tools = 0, wall = 0, reported = 0;
    const usageTurns = new Set<string>(), unreported = new Set<string>();
    let unconfirmed = 0, external = { n: 0, i: 0, o: 0 };
    for (const run of this.runs.values()) for (const turn of run.usageTurns) usageTurns.add(turn);
    for (const run of this.runs.values()) {
      n += run.ledger.n; i += run.ledger.i; o += run.ledger.o; tools += run.tools;
      wall += Math.max(0, (run.ended ?? at) - run.started);
      if (run.external) {
        const value = run.external.value, num = (key: string) => Number(value[key] ?? 0);
        external = { n: external.n + num('model_requests'), i: external.i + num('input_tokens'), o: external.o + num('output_tokens') };
      }
      // A run whose requests went through the platform's gateway is counted by its ledger rows only.
      if (run.ledger.n > 0) continue;
      reported += run.reported.n; i += run.reported.i; o += run.reported.o;
      unconfirmed += run.unconfirmed;
      for (const [turn, phases] of run.turns) {
        if (usageTurns.has(turn)) continue;
        if ([...phases].some(phase => phase !== 'started' || run.ended !== null || run.endedTurns.has(turn))) unreported.add(turn);
      }
    }
    i += external.i; o += external.o;
    return { model_requests: n + external.n + reported + unreported.size + unconfirmed, input_tokens: i, output_tokens: o, total_tokens: i + o, tool_calls: tools, wall_ms: wall };
  }

  /** Adds a timeline row of one of the runs, unless it was counted already. */
  fact(fact: Fact): void {
    const run = this.runs.get(fact.run_id);
    if (!run || this.seen.has(fact.id)) return;
    this.seen.add(fact.id);
    if (fact.type === 'tool_observation') run.tools++;
    else if (fact.type === 'external_model_usage') {
      if (!run.external || run.external.id < fact.id) run.external = { id: fact.id, value: JSON.parse(String(fact.data)) };
    } else if (fact.kind === 'usage') {
      run.reported.n++; run.reported.i += fact.input ?? 0; run.reported.o += fact.output ?? 0;
      if (fact.turn !== null) run.usageTurns.add(fact.turn);
    } else if (fact.kind === 'turn') {
      if (fact.phase === 'ended' && fact.turn !== null) run.endedTurns.add(fact.turn);
      if (fact.phase === 'start_unconfirmed' && fact.turn === null) run.unconfirmed++;
      else if (fact.turn !== null && fact.phase !== null && countedTurnPhases.has(fact.phase)) {
        let phases = run.turns.get(fact.turn);
        if (!phases) run.turns.set(fact.turn, phases = new Set());
        phases.add(fact.phase);
      }
    }
  }

  /** Adds (`sign` 1) or takes away (-1) a ledger row's share. */
  ledger(runId: unknown, source: unknown, input: unknown, output: unknown, sign: 1 | -1): void {
    const run = typeof runId === 'string' ? this.runs.get(runId) : undefined;
    // SQL's `accounting_source NOT IN (…)` leaves out a row without a source as well.
    if (!run || source === null || receiptSources.has(String(source))) return;
    run.ledger.n += sign; run.ledger.i += sign * Number(input ?? 0); run.ledger.o += sign * Number(output ?? 0);
  }
}

/** A field of a timeline body as `task_history_field` reads it. */
const field = (value: unknown): string | null => value === null || value === undefined ? null : typeof value === 'string' ? value : JSON.stringify(value);
const tokens = (delta: any, key: string): number | null => typeof delta?.[key] === 'number' ? delta[key] : null;
/** The timeline types a counter follows. */
const counted = new Set(['tool_observation', 'harness_event', 'external_model_usage']);

/** A ledger row as the counter reads it. */
interface LedgerRow { id: unknown; run_id: unknown; accounting_source: unknown; input_tokens: unknown; output_tokens: unknown }
/** The share a ledger row added to a counter, taken away again when the row changes or goes. */
interface Share { counter: InstanceUsageCounter; row: LedgerRow }

class UsageCounters {
  private readonly counters = new Map<string, InstanceUsageCounter>();
  /** The counter each run's timeline rows and ledger rows go to; a run is followed by both once the counter read it. */
  private readonly timeline = new Map<string, InstanceUsageCounter>();
  private readonly ledgers = new Map<string, InstanceUsageCounter>();
  /** What each counted ledger row added, by row id. */
  private readonly shares = new Map<string, Share>();
  /**
   * Ledger reads, one after another: a read starts after the previous one applied, so a row read twice is applied in the
   * order of its commits and the later values win.
   */
  private reads: Promise<void> = Promise.resolve();

  constructor(private readonly store: Store) {}

  /** Reads the ledger rows `query` returns (rows of `ids`, or all of `ids` when given) and applies them after the reads before. */
  private readLedger(query: () => Promise<readonly LedgerRow[]>, ids?: readonly string[]): Promise<void> {
    const read = this.reads.then(async () => {
      const rows = await this.store.pg.outside(query);
      const found = new Map(rows.map(row => [String(row.id), row]));
      for (const id of ids ?? found.keys()) {
        const held = this.shares.get(id), row = found.get(id);
        if (held) { this.shares.delete(id); held.counter.ledger(held.row.run_id, held.row.accounting_source, held.row.input_tokens, held.row.output_tokens, -1); }
        const counter = row ? this.ledgers.get(String(row.run_id)) : undefined;
        if (!row || !counter) continue;
        counter.ledger(row.run_id, row.accounting_source, row.input_tokens, row.output_tokens, 1);
        this.shares.set(id, { counter, row });
      }
    });
    this.reads = read.catch(() => {});
    return read;
  }

  /** Reads ledger rows a writer changed (`changedModelRequests`), once its transaction committed, while any counter lives. */
  async ledgerChanged(ids: readonly string[]): Promise<void> {
    if (!this.counters.size || !ids.length) return;
    try {
      await this.readLedger(() => this.store.pg.sql<LedgerRow[]>`SELECT id, run_id, accounting_source, input_tokens, output_tokens FROM model_requests
        WHERE id = ANY(${ids as string[]})`, ids);
    } catch (error) {
      // A row whose change was missed would leave the usage short: the budget checks of every live counter fail instead,
      // as a failed `instanceUsage` failed them.
      for (const counter of this.counters.values()) { counter.ready = Promise.reject(error); counter.ready.catch(() => {}); }
    }
  }

  /** The counter of `instanceId` with its run `runId`, kept until `release`; a new counter reads what was written before. */
  hold(instanceId: string, runId: string): { counter: InstanceUsageCounter; release: () => void } {
    let counter = this.counters.get(instanceId);
    if (!counter) {
      this.counters.set(instanceId, counter = new InstanceUsageCounter(instanceId));
      // The run's timeline rows are fed from now on; those already written are read with the rest.
      counter.runs.set(runId, newRun(Date.now(), null));
      this.timeline.set(runId, counter);
      counter.ready = this.load(counter);
      // A failed read fails every budget check of the run, as a failed `instanceUsage` did.
      counter.ready.catch(() => {});
    } else if (!counter.runs.has(runId)) {
      // A run that starts after the counter read the instance: it has written nothing yet.
      counter.runs.set(runId, newRun(Date.now(), null));
      this.timeline.set(runId, counter); this.ledgers.set(runId, counter);
    }
    counter.holders++;
    let released = false;
    const held = counter;
    return { counter, release: () => {
      if (released) return;
      released = true;
      if (--held.holders > 0 || this.counters.get(instanceId) !== held) return;
      this.counters.delete(instanceId);
      for (const run of held.runs.keys()) {
        if (this.timeline.get(run) === held) this.timeline.delete(run);
        if (this.ledgers.get(run) === held) this.ledgers.delete(run);
      }
      for (const [id, share] of this.shares) if (share.counter === held) this.shares.delete(id);
    } };
  }

  /** Called by `appendHistory` once a row commits. */
  history(id: number, runId: string, type: string, data: string): void {
    const counter = this.timeline.get(runId);
    if (!counter) return;
    let body: any;
    try { body = JSON.parse(data); } catch { body = null; }
    const kind = type === 'harness_event' ? field(body?.type) : null;
    if (type === 'harness_event' && kind !== 'usage' && kind !== 'turn') return;
    counter.fact({ id, run_id: runId, type, kind, turn: field(body?.turnId), phase: field(body?.phase),
      input: tokens(body?.delta, 'input_tokens'), output: tokens(body?.delta, 'output_tokens'), data });
  }

  private async load(counter: InstanceUsageCounter): Promise<void> {
    const sql = this.store.pg.sql, time = (value: unknown) => value === null || value === undefined ? null : new Date(value as string | Date).getTime();
    const runs = await sql`SELECT id, started_at, ended_at FROM task_runs WHERE role_instance_id = ${counter.instanceId}`;
    // release may have discarded this generation, or a retry may already own the same run.
    if (this.counters.get(counter.instanceId) !== counter) return;
    const ids = runs.map(run => String(run.id));
    for (const row of runs) {
      const id = String(row.id), run = counter.runs.get(id);
      if (run) { run.started = time(row.started_at)!; run.ended = time(row.ended_at); }
      else counter.runs.set(id, newRun(time(row.started_at)!, time(row.ended_at)));
      this.timeline.set(id, counter);
    }
    // The runs' ledger rows are followed first, then read: a row a writer changes in between is read again after it.
    for (const id of counter.runs.keys()) this.ledgers.set(id, counter);
    if (!ids.length) return;
    await this.readLedger(() => sql<LedgerRow[]>`SELECT id, run_id, accounting_source, input_tokens, output_tokens FROM model_requests
      WHERE run_id = ANY(${ids})`);
    if (this.counters.get(counter.instanceId) !== counter) return;
    // Rows fed since the runs were followed are read here as well; their ids tell them apart.
    const facts = await sql`SELECT id, run_id, type, task_history_field(data, 'type') AS kind, task_history_field(data, 'turnId') AS turn,
        task_history_field(data, 'phase') AS phase,
        CASE WHEN jsonb_typeof(task_history_json(data) -> 'delta' -> 'input_tokens') = 'number' THEN (task_history_json(data) -> 'delta' ->> 'input_tokens')::float8 END AS input,
        CASE WHEN jsonb_typeof(task_history_json(data) -> 'delta' -> 'output_tokens') = 'number' THEN (task_history_json(data) -> 'delta' ->> 'output_tokens')::float8 END AS output,
        CASE WHEN type = 'external_model_usage' THEN data END AS data
      FROM task_history WHERE run_id = ANY(${ids}) AND (type IN ('tool_observation', 'external_model_usage')
        OR (type = 'harness_event' AND task_history_field(data, 'type') IN ('usage', 'turn'))) ORDER BY id`;
    if (this.counters.get(counter.instanceId) !== counter) return;
    for (const fact of facts) counter.fact({ id: Number(fact.id), run_id: String(fact.run_id), type: String(fact.type), kind: fact.kind ?? null, turn: fact.turn ?? null,
      phase: fact.phase ?? null, input: fact.input ?? null, output: fact.output ?? null, data: fact.data ?? undefined });
  }
}

const all = new WeakMap<Store, UsageCounters>();
function counters(store: Store): UsageCounters {
  let found = all.get(store);
  if (!found) all.set(store, found = new UsageCounters(store));
  return found;
}

/** Keeps the usage of role instance `instanceId` counted in memory while its run `runId` runs here; `release` when it ends. */
export function holdInstanceUsage(store: Store, instanceId: string, runId: string): { usage: (at?: number) => Promise<CountedUsage>; release: () => void } {
  const { counter, release } = counters(store).hold(instanceId, runId);
  return { usage: async (at = Date.now()) => { await counter.ready; return counter.usage(at); }, release };
}

/** Called by `changedModelRequests` for the ledger rows a writer changed, once its transaction commits. */
export async function ledgerRowsChanged(store: Store, ids: readonly string[]): Promise<void> {
  await all.get(store)?.ledgerChanged(ids);
}

/** Called by `appendHistory` for each row once it commits. */
export function historyAppended(store: Store, id: number, runId: string | null, type: string, data: string): void {
  if (runId && counted.has(type)) all.get(store)?.history(id, runId, type, data);
}
