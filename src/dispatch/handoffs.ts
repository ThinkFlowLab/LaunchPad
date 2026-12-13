import { randomId } from '../core/security.js';
import type { Row, Store } from '../storage/database.js';

type DecisionAction =
  | { kind: 'created'; hook: string; taskId: string; ref: any; event: Row }
  | { kind: 'declined'; hook: string; reason: string; ref: any; event: Row }
  | { kind: 'subscriptions'; ids: string[]; event: Row; at: string }
  | { kind: 'review_round'; taskId: string; attempt: number }
  | { kind: 'development_round'; taskId: string; attempt: number; repositoryId: string; workspaceId: string };

type ReviewAction =
  | { kind: 'bot_pr_requests'; repositoryId: string; number: number; taskId: string; at: string; requests: any[]; updateDate: boolean }
  | { kind: 'bot_pr_outcome'; event: Row; decision: any; created: string[]; continued: string[]; at: string };
export type DispatchHookAction = Extract<DecisionAction, { kind: 'created' | 'declined' }>;

export type DispatchHandoff = DecisionAction | ReviewAction | { kind: 'carry_updates'; task: Row; parsedInput: any; updates: any[]; head: string | null };

export async function enqueueDispatchHandoff(store: Store, key: string, action: DispatchHandoff): Promise<void> {
  if (!store.pg.inTransaction) throw new Error('A dispatch handoff must be recorded in the source transaction');
  const sql = store.pg.sql;
  await sql`INSERT INTO dispatch_handoffs (key,kind,data) VALUES (${key},${action.kind},${sql.json(action as never)}) ON CONFLICT (key) DO NOTHING`;
}

// The initial dispatch plus three retries. A final in-flight lease still fences task claims until it ends.
export const dispatchHandoffMaxAttempts = 4;

/**
 * Delivers the due handoffs, each once: a carried update, a bot PR's requests or outcome, or what a PostgreSQL hook
 * (`postgresHook`) makes of an action, in a transaction that also marks the handoff done. An action no hook takes (a
 * hook no longer registered) is marked done.
 */
export async function deliverDispatchHandoffs(
  store: Store,
  carry: (action: Extract<DispatchHandoff, { kind: 'carry_updates' }>) => Promise<void>,
  review: (action: ReviewAction) => Promise<void>,
  postgresHook: (action: DispatchHandoff) => (() => Promise<void>) | undefined,
  prefix?: string,
): Promise<void> {
  const sql = store.pg.sql;
  const token = randomId(), now = sql`(extract(epoch FROM statement_timestamp())*1000)::bigint`;
  const rows = await sql`WITH due AS (
      SELECT key FROM dispatch_handoffs WHERE done_at IS NULL AND attempts<${dispatchHandoffMaxAttempts} AND next_run_at<=${now}
        ${prefix ? sql`AND starts_with(key, ${prefix})` : sql``}
      ORDER BY next_run_at,key LIMIT 200 FOR UPDATE SKIP LOCKED
    )
    UPDATE dispatch_handoffs h SET lease=${token},next_run_at=(extract(epoch FROM clock_timestamp())*1000)::bigint+60000,attempts=h.attempts+1
    FROM due WHERE h.key=due.key RETURNING h.key,h.data,h.attempts`;
  for (const row of rows.sort((a, b) => String(a.key).localeCompare(String(b.key)))) {
    const action = row.data as DispatchHandoff;
    try {
      const delivery = postgresHook(action);
      if (action.kind === 'carry_updates') await carry(action);
      else if (delivery || action.kind === 'bot_pr_requests' || action.kind === 'bot_pr_outcome') {
        await store.pg.transaction(async tx => {
          const [current] = await tx`SELECT key FROM dispatch_handoffs WHERE key=${row.key} AND lease=${token}
            AND next_run_at>(extract(epoch FROM clock_timestamp())*1000)::bigint FOR UPDATE`;
          if (!current) return;
          if (delivery) await delivery();
          else if (action.kind === 'bot_pr_requests' || action.kind === 'bot_pr_outcome') await review(action);
          await tx`UPDATE dispatch_handoffs SET done_at=now(),lease=NULL WHERE key=${row.key}`;
        });
        continue;
      }
      await sql`UPDATE dispatch_handoffs SET done_at=now(),lease=NULL WHERE key=${row.key} AND lease=${token}`;
    } catch (error) {
      const exhausted = row.attempts >= dispatchHandoffMaxAttempts;
      const delay = exhausted ? 0 : 1000 * row.attempts;
      await sql`UPDATE dispatch_handoffs SET lease=NULL,next_run_at=${now}+${delay} WHERE key=${row.key} AND lease=${token}`;
      console.error(exhausted ? '[dispatch] handoff attempts exhausted:' : '[dispatch] handoff failed:', row.key, error);
    }
  }
}
