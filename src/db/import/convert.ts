import type { DatabaseSync } from 'node:sqlite';

// Conversions every import step shares (design/postgresql, W1 §5): a value that does not convert is never guessed.

export function hasSourceTable(source: DatabaseSync, table: string): boolean {
  return Boolean(source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

/** The last SQLite version moved large payloads to disk and marked each completed pass in settings. */
export function requirePayloadMigration(source: DatabaseSync, phases: readonly [phase: string, table: string][]): void {
  const row = source.prepare("SELECT value FROM settings WHERE key='trajectory_migration'").get();
  const state = importJson(row?.value)?.value as { phases?: Record<string, { finished_at?: unknown }> } | null | undefined;
  const unfinished = phases.filter(([phase, table]) => !state?.phases?.[phase]?.finished_at
    && hasSourceTable(source, table) && source.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get());
  if (unfinished.length)
    throw new Error(`the payload migration of the last SQLite version has not finished ${unfinished.map(([phase]) => phase).join(', ')}: let it finish before the import`);
}

/** A time as SQLite kept it (ISO text, UTC when it names no zone, or milliseconds), or undefined for anything else. */
export function importTime(value: unknown): Date | undefined {
  if (typeof value === 'number' || typeof value === 'bigint') return Number.isSafeInteger(Number(value)) && Math.abs(Number(value)) <= 8.64e15 ? new Date(Number(value)) : undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim(), match = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (!match) return undefined;
  const date = new Date(match[1] ? text.replace(' ', 'T') : text.length === 10 ? `${text}T00:00:00Z` : `${text.replace(' ', 'T')}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

type Converted<T> = { value: T } | undefined;
/** JSON text as its value (SQL NULL as null), or undefined when it does not parse. */
export const importJson = (value: unknown): Converted<unknown> => {
  if (value === null || value === undefined) return { value: null };
  try { return { value: JSON.parse(String(value)) }; } catch { return undefined; }
};
export const importBool = (value: unknown) => value === 1 || value === 1n || value === true;
/** An optional time: empty stays null, anything else must be a time. */
export const importOptionalTime = (value: unknown): Converted<Date | null> => {
  if (value === null || value === undefined || value === '') return { value: null };
  const time = importTime(value);
  return time ? { value: time } : undefined;
};
export const notTime = (column: string, value: unknown) => `${column} is not a time: ${JSON.stringify(value)}`;
export const notJson = (column: string) => `${column} is not JSON`;

// Inspect decoded keys and values: a literal backslash followed by "u0000" is valid code, not a NUL.
export function jsonNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0');
  return value !== null && typeof value === 'object' &&
    Object.entries(value).some(([key, inner]) => key.includes('\0') || jsonNul(inner));
}
