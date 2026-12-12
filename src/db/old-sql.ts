import type { Queryable } from './database.js';
import type { Row, Store } from '../storage/database.js';

// Statements and rows in the shape of the SQLite tables they replaced (design/postgresql W9b). Code written against those
// tables kept its statements in SQLite's placeholder style: `?` becomes `$n` and every value still travels as a
// parameter. Rows come back in the old shape (ISO text for times, 0/1 for booleans, JSON text), so the code that reads
// them did not change. The statements run on the connection of the caller's transaction, or the pool outside one.

/** A value as an old SQLite column held it. */
export type OldValue = null | number | bigint | string | Uint8Array;
export type OldRow = Record<string, OldValue>;

/** A PostgreSQL value as the old SQLite column held it. */
export function oldValue(value: unknown): OldValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || value instanceof Uint8Array) return value;
  return JSON.stringify(value);
}
/** Rows of a query in the old shape. */
export const oldShape = (rows: readonly Record<string, unknown>[]): OldRow[] =>
  rows.map(row => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, oldValue(value)])));

export interface OldSql {
  get(text: string, ...params: OldValue[]): Promise<OldRow | undefined>;
  all(text: string, ...params: OldValue[]): Promise<OldRow[]>;
  run(text: string, ...params: OldValue[]): Promise<{ changes: number }>;
}

/** The statements of `db` (a `Database`, read at each call so a transaction's connection is used). */
export function oldSql(db: { readonly sql: Queryable }): OldSql {
  const query = (text: string, params: OldValue[]) => {
    let n = 0;
    // The statements hold no other question marks (no jsonb `?` operators).
    return db.sql.unsafe(text.replace(/\?/g, () => '$' + ++n), params as never[]);
  };
  return {
    get: async (text, ...params) => oldShape(await query(text, params))[0],
    all: async (text, ...params) => oldShape(await query(text, params)),
    run: async (text, ...params) => ({ changes: (await query(text, params)).count }),
  };
}

/** The SQLite statement text as PostgreSQL text: `?` → `$n`, OR IGNORE, IS [NOT] with values, scalar max/min. */
export function pgText(text: string): string {
  let out = '', n = 0, ignore = false;
  // Rewrites only outside quoted strings and identifiers.
  for (const [part, quoted] of split(text)) {
    if (quoted) { out += part; continue; }
    let piece = part.replace(/\?/g, () => `$${++n}`);
    if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(piece)) { ignore = true; piece = piece.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO'); }
    piece = piece.replace(/\bIS\s+NOT\s+(?!NULL\b|DISTINCT\b)/gi, 'IS DISTINCT FROM ').replace(/\bIS\s+(?!NOT\b|NULL\b|DISTINCT\b|TRUE\b|FALSE\b)/gi, 'IS NOT DISTINCT FROM ');
    out += piece;
  }
  out = scalarExtremes(out);
  if (ignore && !/\bON\s+CONFLICT\b/i.test(out)) {
    const returning = out.search(/\bRETURNING\b/i);
    out = returning < 0 ? `${out} ON CONFLICT DO NOTHING` : `${out.slice(0, returning)} ON CONFLICT DO NOTHING ${out.slice(returning)}`;
  }
  return out;
}
/** Splits SQL into unquoted and quoted ('…' or "…") parts. */
function split(text: string): [string, boolean][] {
  const parts: [string, boolean][] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const quote = text[i];
    if (quote !== "'" && quote !== '"') continue;
    let end = i + 1;
    for (; end < text.length; end++) if (text[end] === quote) { if (text[end + 1] === quote) end++; else break; }
    parts.push([text.slice(start, i), false], [text.slice(i, end + 1), true]);
    start = i = end + 1;
    i--;
  }
  parts.push([text.slice(start), false]);
  return parts;
}
/** SQLite's max(a,b)/min(a,b) with two or more arguments are PostgreSQL's greatest/least; one argument stays an aggregate. */
function scalarExtremes(text: string): string {
  const pattern = /\b(max|min)\s*\(/gi;
  let result = '', last = 0, match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    let depth = 0, commas = 0, i = match.index + match[0].length - 1;
    for (; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')' && --depth === 0) break;
      else if (text[i] === ',' && depth === 1) commas++;
    }
    if (!commas) continue;
    result += text.slice(last, match.index) + (match[1]!.toLowerCase() === 'max' ? 'greatest(' : 'least(');
    last = match.index + match[0].length;
  }
  return result + text.slice(last);
}

const writeTarget = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z_]+)/i;
const values = (params: readonly unknown[]) => params.map(value => value === undefined ? null : typeof value === 'bigint' ? value.toString() : value);

/**
 * A table whose writes an in-memory view follows: `changed` gets the keys of the rows each write touched, in the
 * writer's transaction, and reads them back once it commits.
 */
export interface FollowedTable { key: string[]; changed(store: Store, keys: OldValue[][]): Promise<void> }
export interface OldSqlTables {
  /** Runs one write of a table of the domain; the views that follow the written rows read them back after the commit. */
  run(store: Store, text: string, ...params: unknown[]): Promise<{ changes: number; rows: Row[] }>;
  /** PostgreSQL rows of a read, in the old shape. */
  all(store: Store, text: string, ...params: unknown[]): Promise<Row[]>;
  get(store: Store, text: string, ...params: unknown[]): Promise<Row | undefined>;
}

/** The SQLite-dialect statements of one domain, whose tables are `tables` and the keys of `followed`. */
export function oldSqlTables(domain: string, tables: readonly string[], followed: Record<string, FollowedTable> = {}): OldSqlTables {
  const all = async (store: Store, text: string, ...params: unknown[]) => oldShape(await store.pg.sql.unsafe(pgText(text), values(params) as never)) as Row[];
  return {
    async run(store, text, ...params) {
      const table = writeTarget.exec(text)?.[1];
      if (!table || (!tables.includes(table) && !followed[table])) throw new Error(`not a ${domain} table write: ${text.slice(0, 80)}`);
      let statement = pgText(text);
      const key = followed[table]?.key, returning = /\bRETURNING\b/i.test(statement);
      if (key) statement += (returning ? ', ' : ' RETURNING ') + key.map((column, i) => `"${column}" AS "__k${i}"`).join(',');
      const result = await store.pg.sql.unsafe(statement, values(params) as never);
      const rows = oldShape(result);
      if (key && rows.length) {
        await followed[table]!.changed(store, rows.map(row => key.map((_, i) => row[`__k${i}`] ?? null)));
        for (const row of rows) for (let i = 0; i < key.length; i++) delete row[`__k${i}`];
      }
      return { changes: key ? rows.length : result.count, rows: rows as Row[] };
    },
    all,
    async get(store, text, ...params) { return (await all(store, text, ...params))[0]; },
  };
}
