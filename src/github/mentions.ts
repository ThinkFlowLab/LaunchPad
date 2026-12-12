import type { Store } from '../storage/database.js';
import { onboardingObject } from '../onboarding/settings.js';

export const DEFAULT_BOT_MENTION_NAMES = 'bot,agent-ci-infra-bot';

export interface ResolvedMentionSpec {
  /** Deduplicated canonical mention names (without leading @). */
  names: string[];
  /** GitHub App slug (without [bot] suffix) for the repository's bound account, which also matches @<slug>[bot]. */
  appSlug: string | null;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Strips a trailing `[bot]` suffix (case-insensitive) from a GitHub App bot login to obtain the App slug. */
export function stripBotSuffix(login: string): string {
  return login.trim().replace(/\[bot\]$/i, '').trim();
}

export type ActorSummary = { actor_login: string | null; app_slug: string | null };

/** The GitHub login and App slug of an account from its recorded actor login, or the onboarding App before its first sync. */
function actorSummary(store: Store, id: string, type: string, login: unknown): ActorSummary {
  let actorLogin = typeof login === 'string' && login.trim() ? login.trim() : null;
  let appSlug: string | null = null;
  if (type === 'github_app') {
    if (actorLogin) {
      const stripped = stripBotSuffix(actorLogin);
      if (stripped) appSlug = stripped;
    }
    if (!appSlug) {
      const parsed = onboardingObject(store, 'app');
      if (String(parsed?.account_id || '') === id && typeof parsed?.slug === 'string' && parsed.slug.trim()) {
        appSlug = stripBotSuffix(parsed.slug);
        actorLogin ??= `${appSlug}[bot]`;
      }
    }
  }
  return { actor_login: actorLogin, app_slug: appSlug };
}

/** The persisted GitHub login and App slug of some accounts (their types as listed), read from PostgreSQL in one query. */
export async function accountActorSummaries(store: Store, accounts: readonly { id?: unknown; type?: unknown }[]): Promise<Map<string, ActorSummary>> {
  const ids = [...new Set(accounts.map(account => String(account.id || '').trim()).filter(Boolean))];
  const logins = new Map<string, unknown>();
  if (ids.length) for (const row of await store.pg.sql`SELECT account_id, login FROM github_actors WHERE account_id = ANY(${ids}::text[])`)
    logins.set(String(row.account_id), row.login);
  return new Map(accounts.map(account => {
    const id = String(account.id || '').trim();
    return [id, id ? actorSummary(store, id, String(account.type || ''), logins.get(id)) : { actor_login: null, app_slug: null }];
  }));
}

/** Resolves the persisted GitHub login and App slug for a single account. */
export async function accountActorSummary(store: Store, accountId: string, accountType?: string): Promise<ActorSummary> {
  const id = String(accountId || '').trim();
  if (!id) return { actor_login: null, app_slug: null };
  const [row] = await store.pg.sql`SELECT a.type, g.login FROM (VALUES (${id}::text)) AS k(id) LEFT JOIN accounts a ON a.id = k.id
    LEFT JOIN github_actors g ON g.account_id = k.id`;
  return actorSummary(store, id, accountType ?? String(row?.type || ''), row?.login);
}

/**
 * Resolves the effective `@` mention specification for a repository (or global default when no repository is supplied):
 * - `BOT_MENTION_NAMES=off` disables all mention triggers (including adaptive App slug).
 * - Otherwise preserves configured global mention names (default `bot,agent-ci-infra-bot`) and merges the repository's
 *   bound GitHub account handle (GitHub App slug without `[bot]`, or bot_account login), deduplicated case-insensitively.
 */
export async function resolveMentionSpec(store?: Store, repositoryId?: string): Promise<ResolvedMentionSpec> {
  const configured = process.env.BOT_MENTION_NAMES ?? DEFAULT_BOT_MENTION_NAMES;
  if (configured.trim().toLowerCase() === 'off') return { names: [], appSlug: null };
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined) => {
    const clean = String(value ?? '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    names.push(clean);
  };
  for (const part of configured.split(',')) add(part);

  let appSlug: string | null = null;
  if (store && repositoryId) {
    // The repository's account and its recorded actor, in one read.
    const [bound] = await store.pg.sql`SELECT r.account_id, a.type, g.login FROM repositories r JOIN accounts a ON a.id = r.account_id
      LEFT JOIN github_actors g ON g.account_id = r.account_id WHERE r.id = ${repositoryId}`;
    if (bound?.account_id) {
      const summary = actorSummary(store, String(bound.account_id), String(bound.type || ''), bound.login);
      if (String(bound.type) === 'github_app') {
        if (summary.app_slug) {
          appSlug = summary.app_slug;
          add(summary.app_slug);
        }
      } else if (summary.actor_login) {
        add(summary.actor_login);
      }
    }
  }
  return { names, appSlug };
}

/** Canonical list of `@` mention names active for a repository (shared by webhook matching and Manager UI). */
export async function resolveMentionNames(store?: Store, repositoryId?: string): Promise<string[]> {
  return (await resolveMentionSpec(store, repositoryId)).names;
}

/**
 * Checks whether comment text mentions the bot using literal, case-insensitive, boundary-safe matching.
 * For the bound GitHub App's slug, matches both `@<slug>` and `@<slug>[bot]` without matching `@<slug>[bot]extra`.
 */
export function bodyMentionsBot(body: string, spec: ResolvedMentionSpec): boolean {
  if (!spec.names.length) return false;
  const appSlugLower = spec.appSlug ? spec.appSlug.toLowerCase() : null;
  return spec.names.some(name => {
    const escaped = escapeRegex(name);
    if (appSlugLower && name.toLowerCase() === appSlugLower) {
      return new RegExp(`(^|[^a-z0-9])@${escaped}(?:\\[bot\\](?![a-z0-9-])|(?![a-z0-9-]|\\[bot\\]))`, 'i').test(body);
    }
    return new RegExp(`(^|[^a-z0-9])@${escaped}(?![a-z0-9-])`, 'i').test(body);
  });
}
