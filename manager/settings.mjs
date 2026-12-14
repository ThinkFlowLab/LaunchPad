// The manager's settings table (bot_manager): one jsonb value per key. Reads and writes go to PostgreSQL every time; a
// change that depends on the saved value holds the key's advisory lock for its transaction, so two saves at once never
// lose each other's keys.

/** The saved value of `key`, or null. */
export async function readSetting(db, key) {
  return (await db.sql`SELECT value FROM settings WHERE key = ${key}`)[0]?.value ?? null;
}

/** Several saved values in one round trip; missing keys are omitted. */
export async function readSettings(db, keys) {
  const list = [...new Set(keys)];
  if (!list.length) return {};
  const rows = await db.sql`SELECT key, value FROM settings WHERE key = ANY(${list}::text[])`;
  return Object.fromEntries(rows.map(row => [String(row.key), row.value]));
}

/** Saves `value` under `key`; null removes the key. */
export async function writeSetting(db, key, value) {
  if (value === null || value === undefined) await db.sql`DELETE FROM settings WHERE key = ${key}`;
  else await db.sql`INSERT INTO settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
}

/** Saves change(saved value) under `key` and returns it, with no other change of the key in between. */
export function updateSetting(db, key, change) {
  return db.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'manager-settings:' + key}, 0))`;
    const next = await change(await readSetting(db, key));
    await writeSetting(db, key, next);
    return next;
  });
}
