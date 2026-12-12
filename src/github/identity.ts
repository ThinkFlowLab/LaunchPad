import type { Store } from '../storage/database.js';

export interface BotIdentity {
  bot_login: string | null;
  bot_actor_id: string | null;
}

const clean = (value: unknown) => value != null && String(value).trim() ? String(value).trim() : null;

/**
 * The configured GitHub bot identity (`bot_login` and numeric `bot_actor_id`) of each repository, from `github_actors`
 * in one PostgreSQL read; a repository whose account was never identified has nulls.
 */
export async function botIdentities(store: Store, repositoryIds: readonly string[]): Promise<Map<string, BotIdentity>> {
  const found = new Map<string, BotIdentity>(repositoryIds.map(id => [id, { bot_login: null, bot_actor_id: null }]));
  if (!repositoryIds.length) return found;
  for (const row of await store.pg.sql`SELECT r.id, a.login, a.actor_id FROM repositories r JOIN github_actors a ON a.account_id = r.account_id
    WHERE r.id = ANY(${[...new Set(repositoryIds)]}::text[])`)
    found.set(String(row.id), { bot_login: typeof row.login === 'string' ? clean(row.login) : null, bot_actor_id: clean(row.actor_id) });
  return found;
}

/**
 * Resolves the configured GitHub bot identity (`bot_login` and numeric `bot_actor_id`) for a repository
 * from `github_actors`, preferring live client facts when supplied.
 */
export async function resolveBotIdentity(
  store: Store,
  repositoryId: string,
  fallback?: { login?: string | null; actorId?: string | number | null },
): Promise<BotIdentity> {
  let login = typeof fallback?.login === 'string' ? clean(fallback.login) : null;
  let actorId = clean(fallback?.actorId);
  if (!login || !actorId) {
    const saved = (await botIdentities(store, [repositoryId])).get(repositoryId)!;
    login ??= saved.bot_login;
    actorId ??= saved.bot_actor_id;
  }
  return { bot_login: login, bot_actor_id: actorId };
}

/**
 * Determines whether a pull request belongs to this repository's configured bot account using
 * `bot_pull_requests` ownership or an exact `actor_id` match against `bot_actor_id`.
 * Never guesses ownership from display names or comment wording.
 */
export async function isBotPullRequest(
  store: Store,
  repositoryId: string,
  prNumber: number | null | undefined,
  options?: { prAuthorId?: string | number | null; botActorId?: string | null },
): Promise<boolean> {
  const num = Number(prNumber);
  if (Number.isSafeInteger(num) && num > 0
    && (await store.pg.sql`SELECT 1 FROM bot_pull_requests WHERE repository_id=${repositoryId} AND number=${num}`).length) return true;
  const prAuthor = clean(options?.prAuthorId);
  if (!prAuthor) return false;
  const botId = clean(options?.botActorId) ?? (await resolveBotIdentity(store, repositoryId)).bot_actor_id;
  return Boolean(botId && prAuthor === botId);
}
