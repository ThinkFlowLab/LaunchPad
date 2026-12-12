import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

// How many database statements one guard check or one model request costs (design/postgresql W2 §4.3). A measured call
// runs in a scope; each statement started in it counts for that scope and for every scope it runs in, so the guard
// checks of a model request count for the request too. Statements are counted where the driver starts them (its
// `tracing:postgres:query:start` channel publishes in the caller's async context). Each process sums its own calls; the
// storage overview shows the sums (`runtime.database_queries`).

interface Scope { pg: number; readonly parent: Scope | undefined }
export interface Measurement { kind: string; pg: number }
interface Totals { calls: number; pg: number; pg_max: number }

const scopes = new AsyncLocalStorage<Scope>();
const totals = new Map<string, Totals>();
const observers = new Set<(measurement: Measurement) => void>();

/** Counts a PostgreSQL statement for the running scopes. */
function countStatement(): void {
  for (let scope = scopes.getStore(); scope; scope = scope.parent) scope.pg++;
}
subscribe('tracing:postgres:query:start', () => countStatement());

/** Runs `fn` and records the statements it started under `kind`. */
export async function measured<T>(kind: string, fn: () => Promise<T>): Promise<T> {
  const scope: Scope = { pg: 0, parent: scopes.getStore() };
  try { return await scopes.run(scope, fn); }
  finally {
    let entry = totals.get(kind);
    if (!entry) totals.set(kind, entry = { calls: 0, pg: 0, pg_max: 0 });
    entry.calls++; entry.pg += scope.pg; entry.pg_max = Math.max(entry.pg_max, scope.pg);
    const measurement = { kind, pg: scope.pg };
    for (const observer of observers) observer(measurement);
  }
}

/** Calls `observer` with each measured call from now on (tests); returns the function that stops it. */
export function observeMeasurements(observer: (measurement: Measurement) => void): () => void {
  observers.add(observer);
  return () => { observers.delete(observer); };
}

/** The statements per call of each kind since the process started. */
export function queryStats(): Record<string, { calls: number; pg: { mean: number; max: number } }> {
  const mean = (total: number, calls: number) => Math.round(total / calls * 100) / 100;
  return Object.fromEntries([...totals].map(([kind, t]) => [kind, { calls: t.calls, pg: { mean: mean(t.pg, t.calls), max: t.pg_max } }]));
}
